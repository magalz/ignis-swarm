import fs from "node:fs";
import {
  MAX_DIFF_PREVIEW_BYTES,
  MAX_EVENTS_PER_WORKER,
  MAX_NATIVE_TEXT_BYTES,
  MAX_NATIVE_TOOL_BYTES,
  MAX_NATIVE_TRANSCRIPT_BYTES,
  NATIVE_TRANSCRIPT_SLACK_BYTES,
  redactSecretValues,
  splitRedactedText,
  truncateUtf8,
} from "./constants.mjs";

const NOTE = "From the file edits of this worker. Changes made through the terminal are not included.";
const CUT_MARK = "[cut by the host]";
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
const EDIT_DONE_RE = /^\s*(?:Made \d+ replacement|Applied \d+ edit|Created file)/m;
const TASK_START_RE = /running as a background task with task id: ([^\s"]+\/task-\d+)/;
const TASK_END_RE = /Task id "([^"\n]+)" finished with result:\n?/g;
const AFTER_TASK_RE = /\n\[Message\] timestamp=|\n?<\/SYSTEM_MESSAGE>\s*$/;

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

function redactorsOf(entry, secrets) {
  const values = secrets.flatMap((secret) =>
    typeof secret === "string" ? [secret, JSON.stringify(secret).slice(1, -1)] : [secret],
  );
  const whole = (text) => redactSecretValues(text, values);
  const cut = (text) => {
    const { shown, held } = splitRedactedText(text, values);
    return held ? `${shown}***` : shown;
  };
  const isCut = entry.truncated_fields?.length > 0;
  return { whole, cut, isCut, stored: isCut ? cut : whole };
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

function decodeCutString(raw) {
  const tail = /(\\+)(?:u[0-9a-f]{0,3})?$/i.exec(raw);
  const end = tail && tail[1].length % 2 === 1 ? tail.index + tail[1].length - 1 : raw.length;
  try {
    return JSON.parse(`${raw.slice(0, end)}"`);
  } catch {
    return null;
  }
}

function decodeCutArg(raw, { cut, stored }) {
  if (/^\s*[[{]/.test(raw)) return CUT_MARK;
  if (!raw.startsWith('"')) return stored(raw);
  const text = decodeCutString(raw);
  return text === null ? CUT_MARK : cut(text);
}

function decodeArg(raw, redactors) {
  if (typeof raw !== "string") return redactDeep(raw, redactors.stored);
  let value;
  try {
    value = JSON.parse(raw);
  } catch {
    return decodeCutArg(raw, redactors);
  }
  const isScalar = typeof value !== "string" && (value === null || typeof value !== "object");
  return isScalar ? redactors.stored(raw) : redactDeep(value, redactors.whole);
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

function pathKeyOf(filePath) {
  const slashed = filePath.replace(/\\/g, "/");
  return /^\/?[a-z]:\//i.test(slashed) ? slashed.replace(/^\//, "").toLowerCase() : slashed;
}

function editOf(name, args, isCut, isHostFile) {
  const filePath = textOf(args.Path).trim();
  if (!EDIT_TOOLS.has(name) || !filePath || args.ArtifactMetadata !== undefined || isHostFile(filePath)) return null;
  const patch = [`--- ${filePath}`, `+++ ${filePath}`, ...patchLines(name, args), ""].join("\n");
  return {
    path: filePath,
    canCreate: name === "write_file" && !isTrue(args.Append),
    patch: truncateUtf8(patch, MAX_DIFF_PREVIEW_BYTES),
    bytes: Buffer.byteLength(patch),
    isCut,
  };
}

function callOf(call, redactors, isHostFile) {
  const { whole, isCut } = redactors;
  const name = whole(textOf(call?.name));
  if (!name || HIDDEN_TOOLS.has(name)) return null;
  const args = isRecord(call.args)
    ? Object.fromEntries(Object.entries(call.args).map(([key, raw]) => [whole(key), decodeArg(raw, redactors)]))
    : {};
  const filePath = textOf(args.Path).trim();
  const target = filePath ? "" : textOf(args.CommandLine) || textOf(args.Query);
  return {
    shown: {
      title: cutText([name, target].filter(Boolean).join(" "), MAX_NATIVE_TOOL_BYTES),
      kind: EDIT_TOOLS.has(name) ? "edit" : null,
      locations: filePath ? [{ path: cutText(filePath, MAX_NATIVE_TOOL_BYTES) }] : [],
    },
    pathKey: filePath && pathKeyOf(filePath),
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
    taskId: status === "RUNNING" ? (TASK_START_RE.exec(content)?.[1] ?? null) : null,
  };
}

function taskEndsOf(content) {
  const starts = [...content.matchAll(TASK_END_RE)];
  return starts.map((start, i) => {
    const text = content.slice(start.index + start[0].length, starts[i + 1]?.index);
    const end = text.search(AFTER_TASK_RE);
    const result = end === -1 ? text : text.slice(0, end);
    return { taskId: start[1], content: cutText(result, MAX_NATIVE_TOOL_BYTES), isEditDone: EDIT_DONE_RE.test(result) };
  });
}

function stepOf(entry, { secrets, isHostFile }) {
  const redactors = redactorsOf(entry, secrets);
  const redact = redactors.stored;
  const ms = Date.parse(entry.created_at);
  const step = { ms: Number.isFinite(ms) ? ms : null, texts: [], calls: null, result: null, taskEnds: [] };
  const addText = (type, value, more = {}) => {
    const text = textOf(value);
    if (text.trim()) step.texts.push({ type, ...more, data: { text: cutText(redact(text), MAX_NATIVE_TEXT_BYTES) } });
  };
  if (entry.type === "USER_INPUT") addText("message", entry.content, { agent: "user" });
  if (entry.type === "SYSTEM_MESSAGE") step.taskEnds = taskEndsOf(redact(textOf(entry.content)));
  if (entry.type === "GENERIC") step.result = resultOf(entry, redact);
  if (entry.type === "PLANNER_RESPONSE") {
    addText("thought", entry.thinking);
    addText("message", entry.content);
    const calls = Array.isArray(entry.tool_calls) ? entry.tool_calls : [];
    step.calls = calls.map((call) => callOf(call, redactors, isHostFile));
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
  state.built = null;
  state.offset += end;
  state.tail = Buffer.from(chunk.subarray(Math.max(0, end - TAIL_BYTES), end));
}

function readAppended(fd, state, size, context) {
  const limit = MAX_NATIVE_TRANSCRIPT_BYTES + (state.isIncomplete ? NATIVE_TRANSCRIPT_SLACK_BYTES : 0);
  if (size < state.offset || size - state.start > limit) return false;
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
      const start = Math.max(0, size - MAX_NATIVE_TRANSCRIPT_BYTES);
      const tail = Buffer.alloc(0);
      state = { ino, secretsKey, start, offset: start, isIncomplete: start > 0, tail, steps: new Map(), lines: 0, built: null };
      takeLines(state, readRange(fd, start, size), context);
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

function addEdit(diff, files, { edit, pathKey }, isNew) {
  if (!files.has(pathKey)) files.set(pathKey, { path: edit.path, status: edit.canCreate && isNew ? "A" : "M" });
  if (diff.bytes < MAX_DIFF_PREVIEW_BYTES) diff.patch += edit.patch;
  diff.bytes += edit.bytes;
  diff.truncated ||= edit.isCut;
}

function build({ steps, isIncomplete }, isStopped) {
  const events = [];
  const files = new Map();
  const namedPaths = new Set();
  const taskEnds = new Map();
  for (const { taskEnds: ends, ms, order } of steps.values()) {
    for (const end of ends) taskEnds.set(end.taskId, { ...end, ms, order });
  }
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
      const isNew = !isIncomplete && !namedPaths.has(call.pathKey);
      namedPaths.add(call.pathKey);
      const openStatus = isStopped && !results[n] ? "cancelled" : "in_progress";
      const addUpdate = (id, atMs, status, content) =>
        add(`${n}-${id}`, atMs, { type: "tool_update", data: { toolCallId, ...call.shown, status, content } });
      add(`${n}-call`, ms, { type: "tool_call", data: { toolCallId, ...call.shown, status: openStatus, rawInput: call.rawInput } });
      if (!results[n]) return;
      const { status, content, taskId } = results[n].result;
      const resultMs = Math.max(ms, results[n].ms ?? ms);
      addUpdate("result", resultMs, status, content);
      const lastEnd = taskEnds.get(taskId);
      const end = lastEnd?.order > results[n].order ? lastEnd : null;
      if (end) addUpdate("end", Math.max(resultMs, end.ms ?? resultMs), "completed", end.content);
      if (call.edit && (status === "completed" || end?.isEditDone)) addEdit(diff, files, call, isNew);
    });
  }
  diff.files = [...files.values()];
  diff.truncated ||= diff.bytes > MAX_DIFF_PREVIEW_BYTES;
  diff.patch = truncateUtf8(diff.patch, MAX_DIFF_PREVIEW_BYTES);
  events.sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
  return { events: events.slice(-MAX_EVENTS_PER_WORKER), diff };
}

export function readNativeTranscript(filePath, { secrets, isHostFile, isStopped }) {
  const state = readState(filePath, { secrets: [secrets ?? []].flat(), isHostFile });
  if (!state.built || state.built.isStopped !== isStopped) state.built = { isStopped, ...build(state, isStopped) };
  const { events, diff } = state.built;
  return { events, diff: { ...diff } };
}
