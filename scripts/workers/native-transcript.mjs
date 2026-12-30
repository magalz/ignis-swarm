import fs from "node:fs";
import {
  MAX_DIFF_PREVIEW_BYTES,
  MAX_NATIVE_TEXT_BYTES,
  MAX_NATIVE_TOOL_BYTES,
  MAX_NATIVE_TRANSCRIPT_BYTES,
  endHeldText,
  redactSecretValues,
  splitRedactedText,
  truncateUtf8,
} from "./constants.mjs";

const NOTE = "From the file edits of this worker. Changes made through the terminal are not included.";
const MAX_STATES = 8;
const TAIL_BYTES = 256;
const NEWLINE = 0x0a;
const HIDDEN_TOOLS = new Set(["post_message", "update_focus", "update_steps"]);
const EDIT_TOOLS = new Set(["edit_file", "write_file"]);
const RESULT_STATUS = new Map([
  ["DONE", "completed"],
  ["RUNNING", "background"],
  ["ERROR", "failed"],
  ["CANCELED", "cancelled"],
]);
const RESULT_TIMES_RE = /^(?:\s*(?:Created|Completed) At:[^\n]*(?:\n|$))+/;

const states = new Map();

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function textOf(value) {
  return typeof value === "string" ? value : "";
}

function cutText(text, maxBytes) {
  const kept = truncateUtf8(text, maxBytes);
  return kept.length < text.length ? `${kept}...` : text;
}

function redactorOf(entry, secrets) {
  const values = secrets.flatMap((secret) =>
    typeof secret === "string" ? [secret, JSON.stringify(secret).slice(1, -1)] : [secret],
  );
  if (!(entry.truncated_fields?.length > 0)) return (text) => redactSecretValues(text, values);
  return (text) => {
    const { shown, held } = splitRedactedText(text, values);
    return shown + endHeldText(held, values);
  };
}

function redactDeep(value, redact) {
  if (typeof value === "string") return redact(value);
  if (Array.isArray(value)) return value.map((item) => redactDeep(item, redact));
  if (isRecord(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [redact(key), redactDeep(item, redact)]));
  }
  const text = String(value);
  return redact(text) === text ? value : redact(text);
}

function decodeArg(raw, redact) {
  if (typeof raw !== "string") return redactDeep(raw, redact);
  let value;
  try {
    value = JSON.parse(raw);
  } catch {
    return redact(raw);
  }
  return typeof value === "string" || (value !== null && typeof value === "object") ? redactDeep(value, redact) : redact(raw);
}

function cutArgs(args) {
  const sizes = Object.entries(args)
    .map(([key, value]) => {
      const text = typeof value === "string" ? value : JSON.stringify(value);
      return { key, value, text, bytes: Buffer.byteLength(text) };
    })
    .sort((a, b) => a.bytes - b.bytes);
  const cut = new Map();
  let left = MAX_NATIVE_TOOL_BYTES;
  sizes.forEach(({ key, value, text, bytes }, i) => {
    const share = Math.floor(left / (sizes.length - i));
    cut.set(key, bytes <= share ? value : cutText(text, share));
    left -= Math.min(bytes, share);
  });
  return Object.fromEntries(Object.keys(args).map((key) => [key, cut.get(key)]));
}

function markedLines(mark, text) {
  if (typeof text !== "string" || text === "") return [];
  return text.replace(/\r?\n$/, "").split(/\r?\n/).map((line) => mark + line);
}

function patchLines(name, args) {
  if (name === "write_file") {
    const title = isTrue(args.Append) ? "@@ added at the end @@" : "@@ the whole file @@";
    return [title, ...markedLines("+", args.Content)];
  }
  const edits = Array.isArray(args.Edits) ? args.Edits.filter(isRecord) : [args];
  return edits.flatMap((edit) => ["@@ edit @@", ...markedLines("-", edit.Target), ...markedLines("+", edit.Replacement)]);
}

function isTrue(value) {
  return String(value) === "true";
}

function editOf(name, args, isCut, isHostFile) {
  const filePath = textOf(args.Path).trim();
  if (!EDIT_TOOLS.has(name) || !filePath || args.ArtifactMetadata !== undefined || isHostFile(filePath)) return null;
  const patch = [`--- ${filePath}`, `+++ ${filePath}`, ...patchLines(name, args), ""].join("\n");
  return {
    path: filePath,
    canCreate: name === "write_file" && !isTrue(args.Overwrite),
    patch: truncateUtf8(patch, MAX_DIFF_PREVIEW_BYTES),
    bytes: Buffer.byteLength(patch),
    isCut,
  };
}

function callOf(call, isCut, redact, isHostFile) {
  const name = redact(textOf(call?.name));
  if (!name || HIDDEN_TOOLS.has(name)) return null;
  const args = isRecord(call.args)
    ? Object.fromEntries(Object.entries(call.args).map(([key, raw]) => [redact(key), decodeArg(raw, redact)]))
    : {};
  const filePath = textOf(args.Path).trim();
  const target = filePath ? "" : textOf(args.CommandLine) || textOf(args.Query);
  return {
    shown: {
      title: cutText([name, target].filter(Boolean).join(" "), MAX_NATIVE_TOOL_BYTES),
      kind: EDIT_TOOLS.has(name) ? "edit" : null,
      locations: filePath ? [{ path: cutText(filePath, MAX_NATIVE_TOOL_BYTES) }] : [],
    },
    rawInput: cutArgs(args),
    edit: editOf(name, args, isCut, isHostFile),
  };
}

function resultOf(entry, redact) {
  const content = redact(textOf(entry.content)).replace(RESULT_TIMES_RE, "");
  const error = entry.error ? redactDeep(entry.error, redact) : "";
  const text = [typeof error === "string" ? error : JSON.stringify(error), content].filter(Boolean).join("\n");
  const status = textOf(entry.status);
  return {
    status: RESULT_STATUS.get(status) ?? redact(status).toLowerCase(),
    content: cutText(text, MAX_NATIVE_TOOL_BYTES),
    isCreated: /^\s*Created file\b/.test(content),
  };
}

function stepOf(entry, { secrets, isHostFile }) {
  const redact = redactorOf(entry, secrets);
  const ms = Date.parse(entry.created_at);
  const step = { ms: Number.isFinite(ms) ? ms : null, texts: [], calls: null, result: null };
  const addText = (type, value, more = {}) => {
    const text = textOf(value);
    if (text.trim()) step.texts.push({ type, ...more, data: { text: cutText(redact(text), MAX_NATIVE_TEXT_BYTES) } });
  };
  if (entry.type === "USER_INPUT") addText("message", entry.content, { agent: "user" });
  if (entry.type === "GENERIC") step.result = resultOf(entry, redact);
  if (entry.type === "PLANNER_RESPONSE") {
    addText("thought", entry.thinking);
    addText("message", entry.content);
    const isCut = entry.truncated_fields?.length > 0;
    const calls = Array.isArray(entry.tool_calls) ? entry.tool_calls : [];
    step.calls = calls.map((call) => callOf(call, isCut, redact, isHostFile));
  }
  return step;
}

function readRange(fd, start, end) {
  const chunk = Buffer.allocUnsafe(end - start);
  let length = 0;
  while (length < chunk.length) {
    const count = fs.readSync(fd, chunk, length, chunk.length - length, start + length);
    if (count <= 0) break;
    length += count;
  }
  return chunk.subarray(0, length);
}

function takeLines(state, chunk, context) {
  const end = chunk.lastIndexOf(NEWLINE) + 1;
  if (end === 0) return;
  for (const line of chunk.toString("utf8", 0, end).split("\n")) {
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(entry) || !Number.isInteger(entry.step_index)) continue;
    state.steps.delete(entry.step_index);
    state.steps.set(entry.step_index, { ...stepOf(entry, context), order: state.lines++ });
  }
  state.offset += end;
  state.tail = Buffer.from(chunk.subarray(Math.max(0, end - TAIL_BYTES), end));
}

function readAppended(fd, state, size, context) {
  if (size < state.offset || size - state.offset > MAX_NATIVE_TRANSCRIPT_BYTES) return false;
  const { length } = state.tail;
  const chunk = readRange(fd, state.offset - length, size);
  if (!chunk.subarray(0, length).equals(state.tail)) return false;
  takeLines(state, chunk.subarray(length), context);
  return true;
}

function readState(filePath, context) {
  const secretsKey = JSON.stringify(context.secrets);
  const known = states.get(filePath);
  states.delete(filePath);
  const fd = fs.openSync(filePath, "r");
  try {
    const { size, ino } = fs.fstatSync(fd);
    let state = known;
    if (known?.ino !== ino || known.secretsKey !== secretsKey || !readAppended(fd, known, size, context)) {
      const offset = Math.max(0, size - MAX_NATIVE_TRANSCRIPT_BYTES);
      state = { ino, secretsKey, offset, isIncomplete: offset > 0, tail: Buffer.alloc(0), steps: new Map(), lines: 0 };
      takeLines(state, readRange(fd, offset, size), context);
    }
    states.set(filePath, state);
    if (states.size > MAX_STATES) states.delete(states.keys().next().value);
    return state;
  } finally {
    fs.closeSync(fd);
  }
}

function resultsOf(steps, index, step) {
  const results = [];
  for (let n = 0; n < step.calls.length; n += 1) {
    const next = steps.get(index + 1 + n);
    if (next?.calls) break;
    results[n] = next?.result && next.order > step.order ? next : null;
  }
  return results;
}

function addEdit(diff, files, edit, isCreated) {
  const key = edit.path.replace(/\\/g, "/").replace(/^\/?[a-z]:\/.*/i, (whole) => whole.replace(/^\//, "").toLowerCase());
  if (!files.has(key)) files.set(key, { path: edit.path, status: edit.canCreate && isCreated ? "A" : "M" });
  if (diff.bytes < MAX_DIFF_PREVIEW_BYTES) diff.patch += edit.patch;
  diff.bytes += edit.bytes;
  diff.truncated ||= edit.isCut;
}

export function readNativeTranscript(filePath, { secrets, isHostFile }) {
  const { steps, isIncomplete } = readState(filePath, { secrets: [secrets ?? []].flat(), isHostFile });
  const events = [];
  const files = new Map();
  const diff = { files: [], stat: "", patch: "", truncated: isIncomplete, bytes: 0, note: NOTE };
  let lastMs = 0;
  for (const [index, step] of steps) {
    const ms = step.ms ?? lastMs;
    lastMs = ms;
    const add = (id, atMs, event) => events.push({ id: `step-${index}-${id}`, ts: new Date(atMs).toISOString(), ...event });
    step.texts.forEach((event, n) => add(`text-${n}`, ms, event));
    if (!step.calls) continue;
    const results = resultsOf(steps, index, step);
    step.calls.forEach((call, n) => {
      if (!call) return;
      const toolCallId = `step-${index}-${n}`;
      add(`${n}-call`, ms, { type: "tool_call", data: { toolCallId, ...call.shown, status: "in_progress", rawInput: call.rawInput } });
      if (!results[n]) return;
      const { status, content, isCreated } = results[n].result;
      add(`${n}-result`, Math.max(ms, results[n].ms ?? ms), { type: "tool_update", data: { toolCallId, ...call.shown, status, content } });
      if (call.edit && status === "completed") addEdit(diff, files, call.edit, isCreated);
    });
  }
  diff.files = [...files.values()];
  diff.truncated ||= diff.bytes > MAX_DIFF_PREVIEW_BYTES;
  diff.patch = truncateUtf8(diff.patch, MAX_DIFF_PREVIEW_BYTES);
  return { events, diff };
}
