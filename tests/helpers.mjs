// Shared test helpers. Importing this module has no side effects.
// Not a test file: `node --test tests/*.test.mjs` does not run it.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isPidAlive } from "../scripts/broker/lifecycle.mjs";
import { spawnSyncWithInput } from "../scripts/lib/spawn-input.mjs";

export const BROKER_ENTRY = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "scripts", "ignis-broker.mjs");

const TEST_GIT_NAME = "Ignis Test";
const TEST_GIT_EMAIL = "ignis-test@example.invalid";

const REPO_GIT_CONFIG = `[user]
\tname = ${TEST_GIT_NAME}
\temail = ${TEST_GIT_EMAIL}
[commit]
\tgpgsign = false
[maintenance]
\tauto = false
[gc]
\tauto = 0
[core]
\tfsmonitor = false
`;

const ISOLATED_GIT_CONFIG = `${REPO_GIT_CONFIG}[init]
\tdefaultBranch = main
[core]
\tautocrlf = false
`;

// Variables a test must never inherit: the plugin's own settings, the keys that
// the review CLIs would use, and the git
// variables that point at another repository, override the commit identity or
// inject config ahead of GIT_CONFIG_GLOBAL (set when the suite runs from inside
// a git hook or under a parent `git -c`).
const STRIPPED_ENV =
  /^(IGNIS_.*|CLAUDE_CONFIG_DIR|ANTHROPIC_(API_KEY|AUTH_TOKEN)|CODEX_API_KEY|GIT_(DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|PREFIX|CONFIG_(PARAMETERS|COUNT|KEY_\d+|VALUE_\d+)|(AUTHOR|COMMITTER)_(NAME|EMAIL|DATE)))$/i;

function withoutStrippedEnv(source) {
  return Object.fromEntries(Object.entries(source).filter(([key]) => !STRIPPED_ENV.test(key)));
}

export function mkTemp(prefix = "ignis-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function mk(t, prefix) {
  const dir = mkTemp(prefix);
  t.after(() => removeTree(dir));
  return dir;
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export async function waitUntil(label, predicate, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

function waitForExit(pid, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (isPidAlive(pid) && Date.now() < deadline) sleepSync(50);
  return !isPidAlive(pid);
}

/** The command line of a live process in comparable form; when it cannot be read, a warning and "". */
function commandLineOf(pid) {
  const query =
    process.platform === "win32"
      ? spawnSync("powershell", ["-NoProfile", "-Command", `[Console]::OutputEncoding = [Text.Encoding]::UTF8; (Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CommandLine`], { encoding: "utf8", timeout: 20_000, windowsHide: true })
      : spawnSync("ps", ["-ww", "-o", "command=", "-p", String(pid)], { encoding: "utf8", timeout: 10_000, windowsHide: true });
  const text = comparablePath(query.stdout ?? "").trim();
  if (!text) process.emitWarning(`could not read the command line of pid ${pid}, so it is left running`);
  return text;
}

function comparablePath(text) {
  const forward = text.replaceAll("\\", "/");
  return process.platform === "win32" ? forward.toLowerCase() : forward;
}

/** Whether the comparable command line `text` holds `marker`, as given or as the real path of an existing file or folder. */
function holdsMarker(text, marker) {
  if (!marker) return false;
  if (text.includes(comparablePath(marker))) return true;
  try {
    return text.includes(comparablePath(fs.realpathSync.native(marker)));
  } catch {
    return false;
  }
}

// Only a daemon started from this checkout's broker entry, with a folder of this test
// on its command line, counts: the user's own daemon and the daemon of another test
// run the same program and must never be stopped.
function isBrokerDaemon(pid, root) {
  const text = commandLineOf(pid);
  return holdsMarker(text, BROKER_ENTRY) && holdsMarker(text, root) && /\bdaemon\b/.test(text);
}

// The broker spawns each stdio MCP child detached, so every child leads its own
// process group. Collect the whole tree first: once the daemon dies its children
// are re-parented and the link to them is lost.
function descendantsOf(pid) {
  const res = spawnSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8", timeout: 10_000, windowsHide: true });
  const children = new Map();
  for (const line of (res.stdout ?? "").split("\n")) {
    const [child, parent] = line.trim().split(/\s+/).map(Number);
    if (!Number.isInteger(child) || !Number.isInteger(parent)) continue;
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent).push(child);
  }
  const found = [];
  const queue = [pid];
  while (queue.length > 0) {
    for (const child of children.get(queue.shift()) ?? []) {
      found.push(child);
      queue.push(child);
    }
  }
  return found;
}

/**
 * Whether `pid` is a live process whose command line holds `marker`, a text that only a process
 * of the calling test has (a path in its temp folder): the system may have given the number of
 * a process that ended to another program.
 */
export function isOwnProcess(pid) {
  return isPidAlive(pid);
}

/**
 * End the process `pid` only when its command line holds `marker`, a text that only a process
 * of the calling test has (a path in its temp folder): the system may have given the number of
 * a process that ended to another program.
 * @returns {boolean} whether the process was killed
 */
export function killIfOwn(pid, marker) {
  if (!Number.isInteger(pid) || pid <= 0 || !isPidAlive(pid) || !holdsMarker(commandLineOf(pid), marker)) return false;
  try {
    process.kill(pid, "SIGKILL");
    return true;
  } catch {
    return false;
  }
}

function killTree(pid) {
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { timeout: 20_000, windowsHide: true });
    return;
  }
  for (const target of [pid, ...descendantsOf(pid)]) {
    try {
      process.kill(-target, "SIGKILL");
      continue;
    } catch {}
    try {
      process.kill(target, "SIGKILL");
    } catch {}
  }
}

/**
 * Stop the broker daemon an isolated test left behind: its daemon.json is in one of
 * the iso folders. "ignis-broker stop" checks by itself that the process is the daemon of
 * that folder. A pid that is still alive after it is killed only when it runs the broker's
 * daemon entry for this root, so a daemon from any other folder is never reached.
 */
function stopLeftoverDaemons(dirs, env) {
  const seen = new Set();
  for (const dir of [dirs.brokerData, dirs.brokerHome, dirs.home, dirs.root]) {
    let pid;
    try {
      pid = JSON.parse(fs.readFileSync(path.join(dir, "daemon.json"), "utf8")).pid;
    } catch {
      continue;
    }
    if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid || seen.has(pid) || !isPidAlive(pid)) continue;
    seen.add(pid);
    // Aimed at the folder that holds this daemon.json: `env` may name the data folder of another test.
    spawnSync(process.execPath, [BROKER_ENTRY, "stop"], { env: { ...env, IGNIS_BROKER_DATA: dir }, timeout: 15_000, windowsHide: true });
    if (!isPidAlive(pid) || !isBrokerDaemon(pid, dirs.root)) continue;
    killTree(pid);
    waitForExit(pid, 5000);
  }
}

/**
 * Remove `root` recursively, with retries for 3 to 5 s; a folder that stays busy only warns, it never throws.
 * On Windows the maxRetries of rmSync does not retry every folder in use: Node 22 and 26 give up at once on the
 * working folder of a process.
 */
export function removeTree(root) {
  for (let retriesLeft = 15; ; retriesLeft -= 1) {
    try {
      fs.rmSync(root, { recursive: true, force: true });
      return;
    } catch (err) {
      if (retriesLeft === 0) {
        process.emitWarning(`could not remove ${root}: ${err.message}`);
        return;
      }
    }
    sleepSync(200);
  }
}

/**
 * Environment for a child process that cannot see the developer's machine:
 * no IGNIS_* variables, temp broker/codex/home directories and a temp global
 * git config. `overrides` are applied last.
 * @returns {{ env: Record<string, string>, dirs: { root: string, home: string, brokerHome: string, brokerData: string, codexHome: string }, cleanup: () => void }}
 */
export function isolatedEnv(overrides = {}) {
  const root = mkTemp("ignis-iso-");
  const dirs = {
    root,
    home: path.join(root, "home"),
    brokerHome: path.join(root, "broker-home"),
    brokerData: path.join(root, "broker-data"),
    codexHome: path.join(root, "codex-home"),
  };
  for (const dir of Object.values(dirs)) fs.mkdirSync(dir, { recursive: true });
  const gitConfig = path.join(root, "gitconfig");
  fs.writeFileSync(gitConfig, ISOLATED_GIT_CONFIG);

  const isolated = {
    IGNIS_BROKER_HOME: dirs.brokerHome,
    IGNIS_BROKER_DATA: dirs.brokerData,
    CODEX_HOME: dirs.codexHome,
    GIT_CONFIG_GLOBAL: gitConfig,
    GIT_CONFIG_NOSYSTEM: "1",
    HOME: dirs.home,
    USERPROFILE: dirs.home,
  };
  // Windows environment names are case-insensitive: drop case variants too.
  const replaced = new Set(Object.keys(isolated).map((key) => key.toUpperCase()));
  const env = Object.fromEntries(
    Object.entries(withoutStrippedEnv(process.env)).filter(([key]) => !replaced.has(key.toUpperCase()))
  );
  Object.assign(env, isolated, overrides);

  return {
    env,
    dirs,
    cleanup() {
      try {
        stopLeftoverDaemons(dirs, env);
      } catch (err) {
        process.emitWarning(`could not stop a daemon in ${root}: ${err.message}`);
      }
      removeTree(root);
    },
  };
}

/** `name` in `dir`, doing something else than the real program of that name: on Windows a copy of whoami.exe. */
export function plant(dir, name) {
  fs.mkdirSync(dir, { recursive: true });
  if (process.platform === "win32") {
    fs.copyFileSync(path.join(process.env.SystemRoot, "System32", "whoami.exe"), path.join(dir, `${name}.exe`));
    return;
  }
  fs.writeFileSync(path.join(dir, name), "#!/bin/sh\necho planted\n", { mode: 0o755 });
}

export const pathKey = (env) => Object.keys(env).find((key) => key.toUpperCase() === "PATH");

/**
 * Run git in `cwd`; returns trimmed stdout and throws with the command and stderr on any failure.
 * Without `env`, git inherits process.env minus the variables that would aim it at another repository.
 * No windowsHide here and in runNode: the program uses the console of the test file. With it, Windows makes a new
 * console for each start (ADR-056).
 */
export function runGit(cwd, args, { env } = {}) {
  const res = spawnSync("git", args, { cwd, env: env ?? withoutStrippedEnv(process.env), encoding: "utf8" });
  if (res.error || res.status !== 0) {
    const detail = [res.error?.message, res.stderr?.trim()].filter(Boolean).join(": ");
    throw new Error(`git ${args.join(" ")} failed (exit ${res.status}): ${detail}`);
  }
  return res.stdout.trim();
}

// The filter makes Node copy in JavaScript: on Windows the native copy of Node 22 writes to
// another folder when the path has a character outside ASCII.
function copyTree(from, to) {
  fs.cpSync(from, to, { recursive: true, filter: () => true });
}

/** Call `fn` with `env` plus a git trace folder; returns its result and the number of git processes, those that git starts itself included. */
export function countGit(env, fn) {
  const trace = mkTemp("ignis-git-trace-");
  try {
    const result = fn({ ...env, GIT_TRACE2_EVENT: trace });
    return { result, count: fs.readdirSync(trace).length };
  } finally {
    removeTree(trace);
  }
}

let templates;

/** The .git folders that initGitRepo copies: one without a commit, and in `committed` one per templateKey. They are removed when the process ends. */
function gitTemplates() {
  if (templates) return templates;
  const root = mkTemp("ignis-git-template-");
  process.once("exit", () => removeTree(root));
  const gitConfig = path.join(root, "gitconfig");
  fs.writeFileSync(gitConfig, ISOLATED_GIT_CONFIG);
  const env = { ...withoutStrippedEnv(process.env), GIT_CONFIG_GLOBAL: gitConfig, GIT_CONFIG_NOSYSTEM: "1" };
  runGit(root, ["init", "--initial-branch=main"], { env });
  const unborn = path.join(root, ".git");
  fs.appendFileSync(path.join(unborn, "config"), REPO_GIT_CONFIG);
  templates = { root, unborn, committed: new Map() };
  return templates;
}

/** What decides the commit of `files`: the paths, the exact bytes, and the text of the global git config, which can convert or ignore files. A file that this config names is not part of it. */
function templateKey(files, env = process.env) {
  const config = env.GIT_CONFIG_GLOBAL;
  const settings = fs.existsSync(config ?? "") ? fs.readFileSync(config, "utf8") : [config, env.HOME, env.USERPROFILE];
  const contents = Object.entries(files).map(([relPath, content]) => [relPath, createHash("sha256").update(content).digest("hex")]);
  return JSON.stringify([settings, env.GIT_CONFIG_NOSYSTEM, contents.sort(([a], [b]) => (a < b ? -1 : 1))]);
}

/**
 * Create a git repository in `dir` on branch main, write `files` (relative path
 * to content) and, unless `commit` is false, record them in one commit. The repo
 * carries its own identity and commit.gpgsign=false, so it commits even when
 * `env` is not isolated. Automatic maintenance is off (maintenance.auto=false,
 * gc.auto=0) and so is core.fsmonitor, so git starts no extra process. The .git folder is a copy
 * of a template; git runs only for the first repository with these files, when
 * `dir` already holds something, or when `env` sets git variables of its own.
 * Repositories with the same files have the same commit id, and the index of a copy
 * holds other file times: `git diff-index`, `git diff-files` and `git apply --index` need a
 * `git update-index -q --refresh` first. Throws when `dir` is already a repository.
 */
export function initGitRepo(dir, { env, commit = true, files = {} } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const ownGitEnv = Object.keys(env ?? {}).some((key) => /^GIT_/i.test(key) && STRIPPED_ENV.test(key));
  const key = commit && !ownGitEnv && fs.readdirSync(dir).length === 0 ? templateKey(files, env) : null;
  const { root, unborn, committed } = gitTemplates();
  const template = committed.get(key);
  const gitDir = path.join(dir, ".git");
  fs.mkdirSync(gitDir);
  copyTree(template ?? unborn, gitDir);
  for (const [relPath, content] of Object.entries(files)) {
    const target = path.join(dir, relPath);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  if (commit && !template) {
    runGit(dir, ["add", "-A"], { env });
    runGit(dir, ["commit", "--allow-empty", "-m", "initial commit"], { env });
    if (key) {
      const copy = path.join(root, String(committed.size));
      copyTree(gitDir, copy);
      committed.set(key, copy);
    }
  }
  return dir;
}

let mockServerCount = 0;

/**
 * Write a newline-delimited JSON-RPC MCP server script into `dir` and return its path.
 * It answers initialize, tools/list (one tool, "echo") and tools/call; echo returns
 * `${label}:${process.cwd()}` as content[0] and the JSON-encoded arguments as content[1].
 * The tool description has two sentences on purpose: the supervisor's compactSummary keeps
 * only the first, and a test of that needs the second to be there.
 * - banner: print a non-JSON line on stdout at startup
 * - crashOnFirstCallMarker: path of a marker file; the first tools/call that finds
 *   no marker creates it and exits 1
 * - logPidFile: append the process pid to this file at startup
 */
export function writeMockStdioServer(dir, { label = "mock", crashOnFirstCallMarker, banner = true, logPidFile, callLogFile } = {}) {
  const config = {
    label,
    marker: crashOnFirstCallMarker ?? null,
    banner: Boolean(banner),
    pidFile: logPidFile ?? null,
    callLogFile: callLogFile ?? null,
  };
  const script = path.join(dir, `mock-stdio-${label.replace(/[^\w.-]/g, "_")}-${++mockServerCount}.mjs`);
  fs.writeFileSync(
    script,
    `import fs from "node:fs";
import readline from "node:readline";
const config = ${JSON.stringify(config)};
if (config.pidFile) fs.appendFileSync(config.pidFile, process.pid + "\\n");
if (config.banner) process.stdout.write("non-json startup banner\\n");
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\\n");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (msg.method === "initialize") {
    send({ id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} } } });
  } else if (msg.method === "tools/list") {
    send({ id: msg.id, result: { tools: [{ name: "echo", description: "Echo the label and cwd. Extra detail.", inputSchema: { type: "object" } }] } });
  } else if (msg.method === "tools/call") {
    if (config.marker && !fs.existsSync(config.marker)) {
      fs.writeFileSync(config.marker, "1");
      process.exit(1);
    }
    if (config.callLogFile) fs.appendFileSync(config.callLogFile, process.pid + "\\n");
    if (msg.params?.name !== "echo") {
      send({ id: msg.id, error: { code: -32602, message: "Unknown tool: " + msg.params?.name } });
      return;
    }
    const text = config.label + ":" + process.cwd();
    send({ id: msg.id, result: { content: [{ type: "text", text }, { type: "text", text: JSON.stringify(msg.params.arguments ?? {}) }], isError: false } });
  } else if (msg.id !== undefined) {
    send({ id: msg.id, error: { code: -32601, message: "Method not found: " + msg.method } });
  }
});
`
  );
  return script;
}

/**
 * Run a node script synchronously. A child that outlives `timeoutMs` is killed:
 * status is null, signal names the signal and timedOut is true. Any other spawn failure throws.
 */
export function runNode(scriptPath, args = [], { input, env, cwd, timeoutMs = 15_000 } = {}) {
  const res = spawnSyncWithInput(process.execPath, [scriptPath, ...args], {
    input,
    env,
    cwd,
    encoding: "utf8",
    timeout: timeoutMs,
  });
  const timedOut = res.error?.code === "ETIMEDOUT";
  if (res.error && !timedOut) throw res.error;
  return { status: res.status, signal: res.signal, stdout: res.stdout ?? "", stderr: res.stderr ?? "", timedOut };
}

/** Like runNode, but this process can answer requests of the script while it runs. */
export function runNodeAsync(scriptPath, args = [], { env, cwd, timeoutMs = 60_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath, ...args], { env, cwd, timeout: timeoutMs, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    const out = { stdout: "", stderr: "" };
    for (const name of Object.keys(out)) {
      child[name].setEncoding("utf8");
      child[name].on("data", (text) => {
        out[name] += text;
      });
    }
    child.on("error", reject);
    child.on("close", (status, signal) => resolve({ status, signal, ...out }));
  });
}

/**
 * A stand-in of DeepSeek on loopback and one of agy, for a review that runs a provider step. The provider gives
 * `answers` in turn, { text } or { status } of an error, and repeats the last one; each text answer reports 600 new and
 * 400 cached input tokens and 200 output tokens. The agy sends its message to the gateway of the step and prints the
 * answer, or the error with exit code 1; without a gateway it is a plain agy step that answers `agyText`.
 * `runs()` lists what each agy saw. `env` has no claude and no codex. Give it to the review, which must run in another process (runNodeAsync).
 */
export async function providerStandIn(t, { answers = [{ text: "Looks fine.\nStatus: PASS" }], agyText = "agy ran.\nStatus: PASS" } = {}) {
  const key = "sk-stand-in-secret-1234";
  const dir = mk(t, "ignis-provider-stand-in-");
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const { text, status = 200 } = answers[Math.min(requests.length, answers.length - 1)];
    requests.push({ authorization: req.headers.authorization, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
    const usage = { prompt_tokens: 1000, completion_tokens: 200, prompt_cache_hit_tokens: 400, prompt_cache_miss_tokens: 600 };
    const answer =
      status === 200
        ? { choices: [{ index: 0, message: { role: "assistant", content: text } }], usage }
        : { error: { message: `refused ${key}` } };
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(answer));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });

  const runsFile = path.join(dir, "runs.jsonl");
  const agy = path.join(dir, "agy.mjs");
  fs.writeFileSync(
    agy,
    `import fs from "node:fs";
const argv = process.argv.slice(2);
const { AGY_LLM_GATEWAY_URL: url, AGY_LLM_GATEWAY_API_KEY: token } = process.env;
const settings = JSON.parse(fs.readFileSync(argv[argv.indexOf("--settings") + 1], "utf8"));
const { message } = JSON.parse(fs.readFileSync(0, "utf8"));
const seen = { argv, env: process.env, settings, cwd: process.cwd(), files: fs.readdirSync("."), content: message.content };
fs.appendFileSync(${JSON.stringify(runsFile)}, JSON.stringify(seen) + "\\n");
let response = ${JSON.stringify(agyText)};
if (url) {
  const res = await fetch(url + "/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
    body: JSON.stringify({
      model: "from-agy",
      messages: [{ role: "user", content: message.content }],
      tools: [{ type: "function", function: { name: "read", parameters: { type: "object" } } }],
    }),
  });
  const answer = await res.json();
  response = answer.choices?.[0].message.content;
  if (!res.ok) process.stderr.write("error: " + answer.error.message);
}
if (response === undefined) process.exitCode = 1;
else process.stdout.write(JSON.stringify({ event: "result", result: { status: "SUCCESS", response } }) + "\\n");
`
  );
  const readRuns = () => fs.readFileSync(runsFile, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  return {
    key,
    requests,
    runs: () => (fs.existsSync(runsFile) ? readRuns() : []),
    env: {
      IGNIS_AGY_CMD: agy,
      IGNIS_CLAUDE_CMD: "ignis-stand-in-no-claude",
      IGNIS_CODEX_CMD: "ignis-stand-in-no-codex",
      DEEPSEEK_API_KEY: key,
      DEEPSEEK_BASE_URL: `http://127.0.0.1:${server.address().port}`,
    },
  };
}

/**
 * Add a preload to NODE_OPTIONS of `box`: in the hook, `answer` is the body of the function that answers a git call.
 * It can use command, args, options, fs, native (the real spawnSync) and timedOut (the result of a git that did not
 * answer in time), and what `setup` declares. A preload that is added later gets the call first.
 */
export function withGitPreload(box, name, answer, setup = "") {
  const file = path.join(box.root, `${name}.mjs`);
  fs.writeFileSync(
    file,
    `import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const native = childProcess.spawnSync;
const timedOut = () => {
  const error = Object.assign(new Error("spawnSync git ETIMEDOUT"), { code: "ETIMEDOUT" });
  return { error, status: null, signal: "SIGTERM", stdout: "", stderr: "" };
};
${setup}
childProcess.spawnSync = (command, args, options) => {
  if (command !== "git") return native(command, args, options);
  ${answer}
};
syncBuiltinESMExports();
`
  );
  const imports = [box.env.NODE_OPTIONS, `--import ${pathToFileURL(file).href}`];
  return { ...box, env: { ...box.env, NODE_OPTIONS: imports.filter(Boolean).join(" ") } };
}

/** An `answer` for withGitPreload: the call as the hook made it, with 30 s in place of the limit that the hook set. */
export const PATIENT_GIT = "return native(command, args, { ...options, timeout: 30_000 });";

/** The outcome of a child process as text, for the message of a failed assertion. */
export function describeRun({ status, signal, stdout, stderr }) {
  return `status ${status}, signal ${signal}\nstdout: ${stdout}\nstderr: ${stderr}`;
}

/** Write `<dataDir>/onboarding.json` as a completed onboarding, with `state` merged over the defaults. Returns the file path. */
export function writeOnboardingState(dataDir, state = {}) {
  const merged = {
    version: 1,
    completed: true,
    skipped: false,
    completedAt: "2026-01-01T00:00:00.000Z",
    brokerManagedServers: [],
    tracker: { kind: "none", mcpServer: null },
    memtrace: { enabled: false },
    reviewRouting: {
      strategy: "antigravity_gemini_only",
      headlessBackend: null,
      headlessModel: null,
      effort: "high",
    },
    compaction: { transcriptThresholdKb: 550 },
    ...state,
  };
  fs.mkdirSync(dataDir, { recursive: true });
  const file = path.join(dataDir, "onboarding.json");
  fs.writeFileSync(file, JSON.stringify(merged, null, 2), "utf8");
  return file;
}

/** A provider on loopback: `answerOf(url)` gives { status, json, headers }, or { raw } for a body as it is, or "hang". It ends with the test. */
export async function listServer(t, answerOf) {
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push({ method: req.method, url: req.url, authorization: req.headers.authorization });
    const answer = answerOf(req.url);
    if (answer === "hang") return;
    res.writeHead(answer.status ?? 200, { "Content-Type": "application/json", ...answer.headers });
    res.end(answer.raw ?? JSON.stringify(answer.json ?? {}));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  return { requests, url: `http://127.0.0.1:${server.address().port}` };
}

export function addNestedRepo({ repo, iso }) {
  return initGitRepo(path.join(repo, "vendored"), { env: iso.env, files: { "inner.txt": "inner\n" } });
}

export function extractFencedBlocks(markdown, lang) {
  const normalized = markdown.replace(/\r\n/g, "\n");
  const pattern = new RegExp(`^[ \\t]*\`\`\`${lang}[ \\t]*\\n([\\s\\S]*?)\\n[ \\t]*\`\`\`[ \\t]*$`, "gm");
  const blocks = [];
  let match;
  while ((match = pattern.exec(normalized)) !== null) {
    blocks.push(match[1]);
  }
  return blocks;
}
