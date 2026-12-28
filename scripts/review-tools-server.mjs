#!/usr/bin/env node
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { setTimeout as delay } from "node:timers/promises";
import { EMPTY_SEARCH_PATH, entryFolder, splitSearchPath } from "./lib/program-lookup.mjs";
import { endChildTree, killProcessTree, resolvePlatformCommand } from "./broker/adapters.mjs";
import { BROKER_VERSION } from "./broker/config.mjs";
import { CONTROL_CHARS_RE, boundedEcho, isPlainObject } from "./lib/common.mjs";
import { gitEnv } from "./lib/git-changes.mjs";
import { jsonLine, readLines } from "./lib/json-lines.mjs";
import { REVIEW_TOOLS_SERVER_NAME, appendReviewToolsEvent, readReviewToolsConfig } from "./lib/review-tools.mjs";
import { CHILD_ENV_ALLOWLIST, collectBrokerSecrets, redactSecretValues, splitRedactedText } from "./workers/constants.mjs";

const WINDOWS = process.platform === "win32";
const MAX_ANSWER_CHARS = 50_000;
const NOTE_CHARS = 700;
const MAX_BODY_CHARS = MAX_ANSWER_CHARS - NOTE_CHARS;
const MAX_GIT_BYTES = 64 * 1024 * 1024;
const GIT_TIMEOUT_MS = 30_000;
const CLOSE_GRACE_MS = 2000;
const HASH_RE = /^[0-9a-f]{40,64}$/;
const WINDOWS_FOLDER_ENV = new Set(["PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMDATA", "SYSTEMDRIVE"]);
const GIT_OPTIONS = ["--no-pager", "-c", "core.quotePath=false", "-c", "core.fsmonitor=false", "-c", "log.showRoot=true"];
const HISTORY_FLAGS = ["--no-show-signature", "--no-color", "--encoding=UTF-8"];
const PATCH_FLAGS = [
  "--no-ext-diff",
  "--no-textconv",
  "--submodule=short",
  "--ignore-submodules=none",
  "--diff-merges=first-parent",
  "--src-prefix=a/",
  "--dst-prefix=b/",
];

const { root, checks, reportPath } = readReviewToolsConfig(process.argv[2]);
const running = new Set();
const openRequests = new Map();
const never = new Promise(() => {});
let stopping = false;
let readyReported = false;
let checkQueue = Promise.resolve();

class Refusal extends Error {}

const redact = (text) => redactSecretValues(text, collectBrokerSecrets());
const echo = (value) => boundedEcho(redact(String(value)));

function realPathOrNull(dir) {
  try {
    return fs.realpathSync.native(dir);
  } catch {
    return null;
  }
}

function gitSearchPath() {
  const realRoot = fs.realpathSync.native(root);
  const isOutside = (dir) => {
    const real = realPathOrNull(dir);
    if (real === null) return false;
    const relative = path.relative(realRoot, real);
    return relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
  };
  return splitSearchPath(process.env.PATH ?? "").filter((entry) => isOutside(entryFolder(entry))).join(path.delimiter);
}

function signalProcessGroup(pid, signal) {
  try {
    process.kill(-pid, signal);
    return true;
  } catch {
    return false;
  }
}

async function stopTree(child) {
  await endChildTree(child);
  child.kill("SIGKILL");
}

function spawnInRoot(command, args, env) {
  const hasFolder = /[\\/]/.test(command);
  if (!hasFolder && [undefined, EMPTY_SEARCH_PATH].includes(process.env.PATH)) throw new Error("PATH has no absolute folder to look the program up in");
  const program = hasFolder ? path.resolve(root, command) : command;
  const resolved = resolvePlatformCommand(program, args, env);
  if (WINDOWS && !path.isAbsolute(resolved.command)) throw new Error("the program is not in PATH");
  return spawn(resolved.command, resolved.args, {
    cwd: root,
    env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    detached: !WINDOWS,
    ...resolved.options,
  });
}

async function run(command, args, { env, timeoutMs, maxBytes = Infinity, onData, signal }) {
  if (stopping) await never;
  const startedAt = performance.now();
  const outcome = { exitCode: null, timedOut: false, error: null };
  const finish = () => ({ ...outcome, durationMs: Math.round(performance.now() - startedAt) });
  let child;
  try {
    child = spawnInRoot(command, args, env);
  } catch (error) {
    outcome.error = error;
    return finish();
  }
  running.add(child);
  let closed = false;
  const closing = new Promise((resolve) => {
    child.on("close", () => {
      closed = true;
      resolve();
    });
  });
  let timer;
  let bytes = 0;
  let exitCode = null;
  await new Promise((resolve) => {
    timer = setTimeout(() => {
      outcome.timedOut = true;
      resolve();
    }, timeoutMs);
    signal?.addEventListener("abort", resolve);
    for (const stream of ["stdout", "stderr"]) {
      child[stream].on("data", (data) => {
        bytes += data.length;
        if (bytes <= maxBytes) {
          onData(stream, data);
          return;
        }
        outcome.error ??= new Error(`the output is larger than ${maxBytes} bytes`);
        resolve();
      });
    }
    child.on("error", (error) => {
      outcome.error ??= error;
      resolve();
    });
    child.on("exit", (code, signal) => {
      exitCode = code ?? 128 + os.constants.signals[signal];
      resolve();
    });
  });
  clearTimeout(timer);
  if (signal?.aborted || outcome.timedOut || outcome.error) await stopTree(child);
  await Promise.race([closing, delay(CLOSE_GRACE_MS, undefined, { ref: false })]);
  if (!closed) {
    child.stdout.destroy();
    child.stderr.destroy();
  }
  if (!WINDOWS && child.pid && signalProcessGroup(child.pid, 0)) await killProcessTree(child.pid);
  if (stopping) await never;
  running.delete(child);
  if (!outcome.timedOut && !outcome.error) outcome.exitCode = exitCode;
  return finish();
}

async function git(...args) {
  const searchPath = gitSearchPath();
  if (!searchPath) throw new Refusal("Git cannot be used: PATH has no folder outside the repository under review.");
  const chunks = { stdout: [], stderr: [] };
  const { exitCode, timedOut, error } = await run("git", [...GIT_OPTIONS, ...args], {
    env: {
      ...Object.fromEntries(Object.entries(gitEnv()).filter(([key]) => key.toUpperCase() !== "PATH")),
      PATH: searchPath,
      LC_ALL: "C",
      LANGUAGE: "C",
      GIT_OPTIONAL_LOCKS: "0",
      GIT_LITERAL_PATHSPECS: "1",
      GIT_NO_LAZY_FETCH: "1",
      GIT_NO_REPLACE_OBJECTS: "1",
      GIT_ALLOW_PROTOCOL: "none",
    },
    timeoutMs: GIT_TIMEOUT_MS,
    maxBytes: MAX_GIT_BYTES,
    onData: (stream, data) => chunks[stream].push(data),
  });
  if (timedOut) throw new Refusal(`git ${args[0]} did not end in ${GIT_TIMEOUT_MS} ms.`);
  if (error) throw new Refusal(`git ${args[0]} could not run: ${echo(error.message)}.`);
  return {
    ok: exitCode === 0,
    stdout: Buffer.concat(chunks.stdout),
    failure: Buffer.concat(chunks.stderr).toString("utf8").trim().split(/\r?\n/)[0],
  };
}

async function gitOutput(...args) {
  const { ok, stdout, failure } = await git(...args);
  if (!ok) throw new Refusal(`git ${args[0]} failed: ${echo(failure)}.`);
  return stdout;
}

async function resolveCommit(rev) {
  if (rev === "" || rev.startsWith("-") || CONTROL_CHARS_RE.test(rev)) {
    throw new Refusal(`The revision ${echo(rev)} is not allowed: it is empty, starts with "-" or holds a control character.`);
  }
  const { ok, stdout, failure } = await git("rev-parse", "--verify", "--quiet", "--end-of-options", `${rev}^{commit}`);
  const hash = stdout.toString("utf8").trim();
  if (ok && HASH_RE.test(hash)) return hash;
  throw new Refusal(`The revision ${echo(rev)} does not name a commit${failure ? `: ${echo(failure)}` : ""}.`);
}

function relativePath(given) {
  const normalized = path.posix.normalize(WINDOWS ? given.replaceAll("\\", "/") : given).replace(/\/$/, "");
  const refused =
    given === "" ||
    CONTROL_CHARS_RE.test(given) ||
    given.split(/[\\/]/).includes("..") ||
    [given, normalized].some((form) => /^(?:[-:\\/]|[A-Za-z]:)/.test(form));
  if (refused) throw new Refusal(`The path ${echo(given)} is not allowed: give a path inside the repository, relative to its root.`);
  return normalized;
}

function cutText(text, firstLine = 1) {
  let start = 0;
  for (let line = 1; line < firstLine; line += 1) {
    const end = text.indexOf("\n", start);
    if (end === -1 || end + 1 === text.length) throw new Refusal(`The text has only ${line} lines.`);
    start = end + 1;
  }
  const limit = start + MAX_BODY_CHARS;
  if (text.length <= limit) return { body: text.slice(start), next: null, cutLine: false };
  const lineEnd = text.lastIndexOf("\n", limit - 1);
  if (lineEnd >= start) {
    const body = text.slice(start, lineEnd + 1);
    return { body, next: firstLine + body.split("\n").length - 1, cutLine: false };
  }
  const following = text.indexOf("\n", limit);
  const isLast = following === -1 || following + 1 === text.length;
  return { body: text.slice(start, limit), next: isLast ? null : firstLine + 1, cutLine: true };
}

function pagedAnswer(text, offset = 1) {
  const { body, next, cutLine } = cutText(redact(text), offset);
  const notes = [];
  if (cutLine) notes.push(`Line ${offset} is longer than the limit of one answer and was cut.`);
  if (next !== null) notes.push(`The text goes on: call again with offset ${next}.`);
  return notes.length > 0 ? [body, notes.join(" ")] : [body];
}

async function gitLog({ rev = "HEAD", path: given, maxCount = 30 }) {
  const only = given === undefined ? [] : [relativePath(given)];
  const range = rev.indexOf("..");
  const ends = range === -1 ? [rev] : [rev.slice(range + 2), rev.slice(0, range)];
  const [tip, base] = await Promise.all(ends.map(resolveCommit));
  const listed = await gitOutput(
    "log",
    ...HISTORY_FLAGS,
    `--max-count=${maxCount}`,
    "--format=%H%x09%aI%x09%an%x09%s",
    tip,
    ...(base ? [`^${base}`] : []),
    "--",
    ...only
  );
  if (listed.length === 0) return ["No commit matches."];
  const { body, next, cutLine } = cutText(redact(listed.toString("utf8")));
  return next !== null || cutLine ? [body, "The list was cut: ask for fewer commits."] : [body];
}

function leftOutNote(commit) {
  return `Where the patch says "Binary files ... differ", the changed lines are left out: the file is binary or a Git attribute marks it as binary. To read a marked text file, call git_show with path (the name without a/ or b/), once with rev ${commit} and once with rev ${commit}^ for the file before the change (the first commit has none).`;
}

async function gitShow({ rev, path: given, offset }) {
  const target = given === undefined ? null : relativePath(given);
  const commit = await resolveCommit(rev);
  if (target === null) {
    const format = "--format=commit %H%nAuthor: %an <%ae>%nDate: %aI%n%n%B";
    const shown = await gitOutput("show", ...HISTORY_FLAGS, ...PATCH_FLAGS, format, commit, "--");
    const parts = pagedAnswer(shown.toString("utf8"), offset);
    return `\n${parts[0]}`.includes("\nBinary files ") ? [...parts, leftOutNote(commit)] : parts;
  }
  const found = await git("rev-parse", "--verify", "--quiet", "--end-of-options", `${commit}:./${target === "." ? "" : target}`);
  const object = found.stdout.toString("utf8").trim();
  if (!found.ok || !HASH_RE.test(object)) throw new Refusal(`The path ${echo(given)} does not exist at that revision.`);
  const type = (await gitOutput("cat-file", "-t", object)).toString("utf8").trim();
  if (type === "tree") {
    return pagedAnswer((await gitOutput("ls-tree", "--full-tree", "--name-only", object)).toString("utf8"), offset);
  }
  if (type !== "blob") throw new Refusal(`The path ${echo(given)} is neither a file nor a folder at that revision.`);
  const content = await gitOutput("cat-file", "blob", object);
  if (content.length === 0) return ["The file is empty."];
  if (content.includes(0)) return [`The file is binary (${content.length} bytes) and is not shown.`];
  return pagedAnswer(content.toString("utf8"), offset);
}

function checkEnv() {
  const allowed = Object.entries(process.env).filter(([key]) => {
    const name = key.toUpperCase();
    return CHILD_ENV_ALLOWLIST.has(name) || (WINDOWS && WINDOWS_FOLDER_ENV.has(name));
  });
  return Object.fromEntries(allowed);
}

function tailCollector() {
  const secrets = collectBrokerSecrets();
  const streams = {
    stdout: { decoder: new StringDecoder("utf8"), held: "" },
    stderr: { decoder: new StringDecoder("utf8"), held: "" },
  };
  let tail = "";
  let cut = false;
  const append = (text) => {
    tail += text;
    if (tail.length <= MAX_BODY_CHARS) return;
    tail = tail.slice(-MAX_BODY_CHARS);
    cut = true;
  };
  return {
    push(name, data) {
      const stream = streams[name];
      const { shown, held } = splitRedactedText(stream.held + stream.decoder.write(data), secrets);
      stream.held = held;
      append(shown);
    },
    end() {
      for (const { decoder, held } of Object.values(streams)) append(redactSecretValues(held + decoder.end(), secrets));
      return { tail, cut };
    },
  };
}

async function runCheck({ name }, signal) {
  if (stopping) await never;
  if (signal.aborted) return [];
  const { command, timeoutMs } = checks.find((check) => check.name === name);
  const output = tailCollector();
  appendReviewToolsEvent(reportPath, { event: "started", name });
  const { exitCode, timedOut, error, durationMs } = await run(command[0], command.slice(1), {
    env: checkEnv(),
    timeoutMs,
    onData: output.push,
    signal,
  });
  if (signal.aborted) return [];
  appendReviewToolsEvent(reportPath, { event: "check", name, exitCode, timedOut, durationMs });
  if (error) throw new Refusal(`${name}: could not start, ${durationMs} ms: ${echo(error.message)}.`);
  const { tail, cut } = output.end();
  const result = timedOut ? `timed out after ${timeoutMs} ms` : `exit code ${exitCode}`;
  const note = cut ? `(the start of the output was cut; these are the last ${tail.length} characters)\n` : "";
  return [`${name}: ${result}, ${durationMs} ms\n${note}${tail}`];
}

function queueCheck(args, signal) {
  const result = checkQueue.then(() => runCheck(args, signal));
  checkQueue = result.catch(() => {});
  return result;
}

const PATH_SCHEMA = { type: "string", description: "Path relative to the repository root, taken literally." };

const TOOLS = [
  {
    name: "git_log",
    description:
      "List commits, newest first: hash, author date, author name, subject. Use it to find the commit that changed something, or what a range holds.",
    inputSchema: {
      type: "object",
      properties: {
        rev: { type: "string", description: "A revision, or a range A..B. Default HEAD." },
        path: PATH_SCHEMA,
        maxCount: { type: "integer", minimum: 1, maximum: 100, description: "Default 30." },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
    handler: gitLog,
  },
  {
    name: "git_show",
    description:
      "Use it to read a commit, or a file as it was. Without path: the message and the patch of a commit; a merge is shown as its diff against the first parent. With path: the content of that file at that revision, or the names in that folder.",
    inputSchema: {
      type: "object",
      properties: {
        rev: { type: "string", description: "A revision." },
        path: PATH_SCHEMA,
        offset: { type: "integer", minimum: 1, description: "Line to start from, counted from 1." },
      },
      required: ["rev"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
    handler: gitShow,
  },
];

if (checks.length > 0) {
  const names = checks.map(({ name }) => name);
  TOOLS.push({
    name: "run_check",
    description: `Run one of the project's checks and return its exit code and output. Use it to confirm a finding or that the change passes. Checks: ${names.join(", ")}.`,
    inputSchema: {
      type: "object",
      properties: { name: { type: "string", enum: names, description: "Name of the check." } },
      required: ["name"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false },
    handler: queueCheck,
  });
}

function validateArguments({ properties, required = [] }, args) {
  if (!isPlainObject(args)) throw new Refusal("The arguments must be an object.");
  const missing = required.find((key) => !Object.hasOwn(args, key));
  if (missing) throw new Refusal(`The argument "${missing}" is required.`);
  for (const [key, value] of Object.entries(args)) {
    if (!Object.hasOwn(properties, key)) throw new Refusal(`The argument ${echo(key)} is not known.`);
    const { type, minimum, maximum = Number.MAX_SAFE_INTEGER, enum: values } = properties[key];
    if (type === "string" && typeof value !== "string") throw new Refusal(`The argument "${key}" must be text.`);
    if (type === "integer" && !(Number.isInteger(value) && value >= minimum && value <= maximum)) {
      throw new Refusal(`The argument "${key}" must be a whole number from ${minimum} to ${maximum}.`);
    }
    if (values && !values.includes(value)) throw new Refusal(`The argument "${key}" must be one of: ${values.join(", ")}.`);
  }
}

async function callTool(params, signal) {
  try {
    const tool = TOOLS.find(({ name }) => name === params?.name);
    if (!tool) throw new Refusal(`The tool ${echo(params?.name)} does not exist.`);
    const args = params.arguments ?? {};
    validateArguments(tool.inputSchema, args);
    const parts = await tool.handler(args, signal);
    return { content: parts.map((text) => ({ type: "text", text: text.toWellFormed() })), isError: false };
  } catch (err) {
    if (!(err instanceof Refusal)) throw err;
    return { content: [{ type: "text", text: err.message.toWellFormed() }], isError: true };
  }
}

const METHODS = {
  initialize: () => ({
    protocolVersion: "2025-06-18",
    capabilities: { tools: {} },
    serverInfo: { name: REVIEW_TOOLS_SERVER_NAME, version: BROKER_VERSION },
  }),
  ping: () => ({}),
  "tools/list": () => ({
    tools: TOOLS.map(({ handler, ...tool }) => ({
      ...tool,
      _meta: { "anthropic/maxResultSizeChars": MAX_ANSWER_CHARS },
    })),
  }),
  "tools/call": callTool,
};

async function answer({ id, method, params }) {
  const request = new AbortController();
  if (method !== "initialize") openRequests.set(id, request);
  let reply;
  try {
    reply = Object.hasOwn(METHODS, method)
      ? { result: await METHODS[method](params, request.signal) }
      : { error: { code: -32601, message: "Method not found" } };
  } catch (err) {
    reply = { error: { code: -32603, message: redact(String(err?.message ?? err)) } };
  }
  if (openRequests.get(id) === request) openRequests.delete(id);
  if (request.signal.aborted) return;
  process.stdout.write(jsonLine({ jsonrpc: "2.0", id, ...reply }));
  if (method === "tools/list" && !readyReported) {
    readyReported = true;
    appendReviewToolsEvent(reportPath, { event: "ready" });
  }
}

function parseLine(line) {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

function receive(line) {
  const msg = parseLine(line);
  if (!isPlainObject(msg) || typeof msg.method !== "string") return;
  if (msg.id !== undefined && msg.id !== null) void answer(msg);
  else if (msg.id === undefined && msg.method === "notifications/cancelled") openRequests.get(msg.params?.requestId)?.abort();
}

async function stop() {
  if (stopping) return;
  stopping = true;
  if (!WINDOWS) {
    for (const { pid } of running) {
      if (pid) signalProcessGroup(pid, "SIGKILL");
    }
  }
  await Promise.allSettled([...running].map(stopTree));
  process.exit(0);
}

process.on("SIGTERM", stop);
process.on("SIGINT", stop);
process.stdout.on("error", stop);
process.stdin.on("error", stop);
readLines(process.stdin, receive, stop);
