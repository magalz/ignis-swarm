import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";
import * as bridgeModule from "../scripts/broker/bridge.mjs";
import { BROKER_VERSION } from "../scripts/broker/config.mjs";
import { readDaemonInfo, writeDaemonInfoAtomic } from "../scripts/broker/lifecycle.mjs";
import { saveOnboardingState } from "../scripts/broker/onboarding.mjs";
import { AcpWorkerClient } from "../scripts/workers/acp-client.mjs";
import { ClaudeCodeWorkerClient } from "../scripts/workers/claude-code-client.mjs";
import { handleWorkerToolCall, workerToolsCatalog } from "../scripts/workers/mcp-tools.mjs";
import * as poolModule from "../scripts/workers/pool.mjs";
import { BROKER_ENTRY, isolatedEnv, mk, waitUntil } from "./helpers.mjs";
import { FAKE_CLAUDE, writeConfig } from "./helpers/claude-setup.mjs";

const { WorkerPool } = poolModule;
const ROOT = path.resolve(path.dirname(BROKER_ENTRY), "..");
const moduleUrl = (...parts) => JSON.stringify(pathToFileURL(path.join(ROOT, "scripts", ...parts)).href);
const API_KEY = "sk-test-worker-wait-key";
const RESTARTED = /broker was restarted.*workers ended with it.*worker_status.*start them again/is;
const LATE = Symbol("late");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const within = (promise, ms) => Promise.race([promise, sleep(ms).then(() => LATE)]);

/** A pool whose workers run on fake clients; `clients` has the controls of each one by id. */
function startPool(t, options = {}) {
  const dir = mk(t, "ignis-wait-pool-");
  saveOnboardingState(dir, { workers: { enabled: true, maxWorkers: 8 } });
  const clients = new Map();
  const counts = { diffs: 0 };
  let startGate = null;
  let removal = () => true;
  const pool = new WorkerPool({
    home: dir,
    dataDir: dir,
    env: { DEEPSEEK_API_KEY: API_KEY },
    listModels: async () => ({ models: [] }),
    gatewayFactory: () => ({
      start: async () => ({ url: "http://127.0.0.1:1" }),
      close: async () => {},
      addRoute: () => ({ token: "gw-token-of-the-wait-test" }),
      removeRoute() {},
      setProviderKey() {},
      stats: () => ({ running: true }),
    }),
    worktreeOps: {
      createWorktree: ({ repoRoot, workerId }) => ({ worktreePath: fs.mkdtempSync(path.join(dir, `${workerId}-`)), repoRoot, baseSha: "abc1234" }),
      diffWorktree: () => {
        counts.diffs += 1;
        return { files: [], patch: "" };
      },
      removeWorktree: () => removal(),
    },
    acpFactory: ({ workerId, onEvent, onExit }) => {
      const turn = {};
      const client = {
        start: async () => startGate,
        prompt: () => new Promise((resolve, reject) => Object.assign(turn, { resolve, reject })),
        cancel: async () => turn.resolve({ stopReason: "cancelled", usage: null, text: "" }),
        close: async () => turn.reject?.(new Error("closed")),
        answer: (text, stopReason = "end_turn") => turn.resolve({ stopReason, usage: null, text }),
        fail: (message) => turn.reject(new Error(message)),
        emit: (type, data) => onEvent({ type, data }),
        exit: onExit,
      };
      clients.set(workerId, client);
      return client;
    },
    ...options,
  });
  t.after(() => pool.shutdown());
  const call = async (name, args, context) => {
    try {
      const out = await handleWorkerToolCall(pool, name, args, context);
      return { isError: out.isError, text: out.content[0].text };
    } catch (err) {
      return { isError: true, text: err.message, kind: err.kind };
    }
  };
  const wait = async (ids, context) => {
    const out = await within(call("worker_wait", { ids }, context), 5000);
    assert.notEqual(out, LATE, "the wait did not end");
    assert.equal(out.isError, false, out.text);
    return JSON.parse(out.text);
  };
  const start = (id) => pool.spawn({ id, task: "Do it", cwd: dir });
  const hold = (gate) => (startGate = gate);
  const onRemoval = (fn) => (removal = fn);
  return { dir, hold, pool, clients, counts, call, wait, start, onRemoval };
}

const outcomes = ({ finished, working }) => [finished.map(({ id, outcome }) => [id, outcome]), working];

test("a wait for a worker at work ends with its answer, and gives the summary of worker_status", async (t) => {
  const h = startPool(t);
  await h.start("w1");
  const waiting = h.wait(["w1"]);
  assert.equal(await within(waiting, 50), LATE, "the wait ended while the worker was at work");
  h.clients.get("w1").answer(`All done with ${API_KEY}`);
  const out = await waiting;
  assert.deepEqual(outcomes(out), [[["w1", "answered"]], []]);
  assert.equal(out.finished[0].lastResponsePreview, "All done with ***");
  const status = JSON.parse((await h.call("worker_status", { id: "w1", includeEvents: false })).text);
  const { outcome, stopReason, refusedPermission, worktreeRemoved, ...summary } = out.finished[0];
  assert.deepEqual([stopReason, refusedPermission, worktreeRemoved], ["end_turn", null, false]);
  assert.deepEqual(summary, status);
});

test("a wait for a worker that already waits for a message answers at once and reads no diff", async (t) => {
  const h = startPool(t);
  await h.start("w1");
  h.clients.get("w1").answer("Done");
  await sleep(10);
  const { diffs } = h.counts;
  assert.deepEqual(outcomes(await h.wait(["w1"])), [[["w1", "answered"]], []]);
  assert.equal(h.counts.diffs, diffs);
});

test("a wait for several workers ends at the first, and lists every one that has ended", async (t) => {
  const h = startPool(t);
  for (const id of ["w1", "w2", "w3"]) await h.start(id);
  const waiting = h.wait(["w1", "w2", "w3"]);
  h.clients.get("w2").answer("Second");
  assert.deepEqual(outcomes(await waiting), [[["w2", "answered"]], ["w1", "w3"]]);
  h.clients.get("w3").answer("Third");
  await sleep(10);
  assert.deepEqual(outcomes(await h.wait(["w1", "w2", "w3"])), [[["w2", "answered"], ["w3", "answered"]], ["w1"]]);
});

test("the end of another worker does not end a wait", async (t) => {
  const h = startPool(t);
  await h.start("w1");
  await h.start("other");
  const waiting = h.wait(["w1"]);
  h.clients.get("other").answer("Not asked");
  assert.equal(await within(waiting, 50), LATE);
  h.clients.get("w1").answer("Done");
  assert.deepEqual(outcomes(await waiting), [[["w1", "answered"]], []]);
});

test("a wait ends with failed and the reason when the turn fails", async (t) => {
  const h = startPool(t);
  await h.start("w1");
  const waiting = h.wait(["w1"]);
  h.clients.get("w1").fail("The Claude plan limit is reached.");
  const out = await waiting;
  assert.deepEqual(outcomes(out), [[["w1", "failed"]], []]);
  assert.equal(out.finished[0].lastError, "The Claude plan limit is reached.");
});

test("a wait ends with failed when the program of the worker breaks down", async (t) => {
  const h = startPool(t);
  await h.start("w1");
  const waiting = h.wait(["w1"]);
  h.clients.get("w1").exit({ code: 3, signal: null });
  const out = await waiting;
  assert.deepEqual(outcomes(out), [[["w1", "failed"]], []]);
  assert.match(out.finished[0].lastError, /code=3/);
});

test("a wait ends with cancelled when the turn is cancelled, and the next turn counts anew", async (t) => {
  const h = startPool(t);
  await h.start("w1");
  const waiting = h.wait(["w1"]);
  await h.pool.cancel({ id: "w1" });
  assert.deepEqual(outcomes(await waiting), [[["w1", "cancelled"]], []]);
  await h.pool.send({ id: "w1", message: "Again" });
  const next = h.wait(["w1"]);
  h.clients.get("w1").answer("Done");
  assert.deepEqual(outcomes(await next), [[["w1", "answered"]], []]);
});

test("a wait ends with stopped when the worker is stopped or its program ends by itself", async (t) => {
  const h = startPool(t);
  await h.start("w1");
  await h.start("w2");
  const stopped = h.wait(["w1"]);
  await h.pool.stop({ id: "w1" });
  assert.deepEqual(outcomes(await stopped), [[["w1", "stopped"]], []]);
  const ended = h.wait(["w2"]);
  h.clients.get("w2").exit({ code: 0, signal: null });
  assert.deepEqual(outcomes(await ended), [[["w2", "stopped"]], []]);
});

async function startSlowStop(t, options) {
  let release;
  const closed = new Promise((resolve) => (release = resolve));
  t.after(() => release());
  const h = startPool(t, options);
  await h.pool.spawn({ id: "w1", task: "Do it", cwd: h.dir, isolation: "worktree" });
  h.clients.get("w1").close = () => closed;
  return { ...h, release, stop: () => h.pool.stop({ id: "w1", removeWorktree: true }) };
}

for (const isRemoved of [true, false]) {
  for (const order of ["before", "after"]) {
    test("stop: a wait asked " + order + " the stop answers when the stop is finished, with a removal that " + (isRemoved ? "worked" : "failed"), async (t) => {
      const h = await startSlowStop(t);
      h.onRemoval(() => isRemoved);
      const early = order === "before" ? h.wait(["w1"]) : null;
      const stopped = h.stop();
      const waiting = early ?? h.wait(["w1"]);
      assert.equal(await within(waiting, 50), LATE, "the wait ended before the stop");
      h.release();
      const [entry] = (await waiting).finished;
      const done = await stopped;
      assert.deepEqual(
        [entry.outcome, entry.worktreeRemoved, entry.worktreeError],
        ["stopped", isRemoved, done.worktreeError],
      );
      assert.equal(entry.worktreeError === null, isRemoved);
    });
  }
}

test("stop: a stop that throws still ends the wait", async (t) => {
  const h = await startSlowStop(t);
  h.onRemoval(() => {
    throw new Error("the removal broke");
  });
  const waiting = h.wait(["w1"]);
  const refused = assert.rejects(h.stop(), /the removal broke/);
  assert.equal(await within(waiting, 50), LATE, "the wait ended before the stop");
  h.release();
  await refused;
  assert.deepEqual(outcomes(await waiting), [[["w1", "stopped"]], []]);
});

test("stop: the time limit ends a wait during a stop, and the worker is not finished yet", async (t) => {
  const h = await startSlowStop(t, { waitSliceMs: 60 });
  const waiting = h.wait(["w1"]);
  void h.stop();
  assert.deepEqual(outcomes(await waiting), [[], ["w1"]]);
});

test("stop: the end of its request ends a wait during a stop at once", async (t) => {
  const h = await startSlowStop(t);
  const request = new AbortController();
  void h.stop();
  const waiting = h.wait(["w1"], { signal: request.signal });
  assert.equal(await within(waiting, 30), LATE);
  request.abort();
  assert.notEqual(await within(waiting, 50), LATE);
});

test("stop: another worker that is finished ends the wait during a stop", async (t) => {
  const h = await startSlowStop(t);
  await h.start("w2");
  void h.stop();
  const waiting = h.wait(["w1", "w2"]);
  h.clients.get("w2").answer("Done");
  assert.deepEqual(outcomes(await waiting), [[["w2", "answered"]], ["w1"]]);
});

test("stop: a second stop of the same worker does not end the wait before the first is finished", async (t) => {
  const h = await startSlowStop(t);
  const first = h.stop();
  const waiting = h.wait(["w1"]);
  await h.pool.stop({ id: "w1" });
  assert.equal(await within(waiting, 50), LATE);
  h.release();
  await first;
  assert.deepEqual(outcomes(await waiting), [[["w1", "stopped"]], []]);
});

test("stop: the shutdown of the broker ends a wait during a stop at once", async (t) => {
  const h = await startSlowStop(t);
  void h.stop();
  const waiting = h.call("worker_wait", { ids: ["w1"] });
  const down = h.pool.shutdown();
  const late = h.call("worker_wait", { ids: ["w1"] });
  for (const out of [await within(waiting, 50), await within(late, 50)]) assert.match(String(out.text), RESTARTED);
  h.release();
  await down;
});

test("an answered turn with a refused permission says so, and the next turn does not", async (t) => {
  const h = startPool(t);
  await h.start("w1");
  const waiting = h.wait(["w1"]);
  const permission = { event: "permission", kind: "execute", optionId: "no" };
  h.clients.get("w1").emit("info", { ...permission, decision: "deny", reason: `denied for ${API_KEY}` });
  h.clients.get("w1").emit("info", { ...permission, decision: "allow", kind: "edit", reason: "fine" });
  h.clients.get("w1").answer("I could not run the tests");
  const out = await waiting;
  assert.deepEqual(outcomes(out), [[["w1", "answered"]], []]);
  assert.deepEqual(out.finished[0].refusedPermission, { kind: "execute", reason: "denied for ***" });
  await h.pool.send({ id: "w1", message: "Again" });
  const next = h.wait(["w1"]);
  h.clients.get("w1").answer("Done");
  assert.equal((await next).finished[0].refusedPermission, null);
});

test("a finished worker shows why its turn stopped, and a failed turn does not show the reason of the turn before", async (t) => {
  const h = startPool(t);
  await h.start("w1");
  h.clients.get("w1").answer("Half of it", "max_tokens");
  await sleep(10);
  const cut = await h.wait(["w1"]);
  assert.deepEqual([cut.finished[0].outcome, cut.finished[0].stopReason], ["answered", "max_tokens"]);
  await h.pool.send({ id: "w1", message: "Again" });
  h.clients.get("w1").fail("The gateway failed");
  const failed = await h.wait(["w1"]);
  assert.deepEqual([failed.finished[0].outcome, failed.finished[0].stopReason], ["failed", null]);
});

for (const [name, end, endAgain] of [
  ["an answer", (h) => h.clients.get("w1").answer("Done"), async (h) => {
    await h.pool.send({ id: "w1", message: "Again" });
    h.clients.get("w1").answer("Done again");
  }],
  ["a failure", (h) => h.clients.get("w1").fail("Broken"), (h) => h.pool.stop({ id: "w1" })],
  ["a cancel", (h) => h.pool.cancel({ id: "w1" }), (h) => h.pool.stop({ id: "w1" })],
  ["a stop", (h) => h.pool.stop({ id: "w1" }), (h) => h.pool.stop({ id: "w1" })],
  ["its slice", () => sleep(80), (h) => h.pool.stop({ id: "w1" })],
  ["the end of its request", (h, request) => request.abort(), (h) => h.pool.stop({ id: "w1" })],
]) {
  test(`the pool forgets a wait that ended by ${name}`, async (t) => {
    const h = startPool(t, { waitSliceMs: 60 });
    await h.start("w1");
    const request = new AbortController();
    const { signal } = request;
    let wakes = 0;
    signal.removeEventListener = (...args) => {
      wakes += 1;
      AbortSignal.prototype.removeEventListener.apply(signal, args);
    };
    const waiting = h.wait(["w1"], { signal });
    await end(h, request);
    await waiting;
    assert.equal(wakes, 1);
    await endAgain(h);
    await sleep(80);
    assert.equal(wakes, 1, "a later end of the worker still reached the wait");
  });
}

const REFUSING_AGY = `
import readline from "node:readline";
const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\\n");
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method } = JSON.parse(line);
  if (method === "initialize") send({ id, result: {} });
  if (method === "session/new") send({ id, result: { sessionId: "s1" } });
  if (method === "session/set_model") send({ id, error: { code: 1, message: "this model is refused" } });
});
`;
const EXITING_AGY = 'console.error("no licence");\nprocess.exitCode = 1;\n';
const PLAN_STATUS = {
  available: true,
  models: [{ id: "model-fast", label: "Fast", efforts: [], needsCredits: false }],
};
const PLAN_CHOICE = { provider: "claude-code", model: "model-fast" };
const claudeModel = (id) => ({ value: id, resolvedModel: id, displayName: id, description: id });

for (const [name, { agy, claude, reason }] of [
  ["agy refuses the model", { agy: REFUSING_AGY, reason: /^this model is refused$/ }],
  ["agy exits", { agy: EXITING_AGY, reason: /code=1.*no licence/ }],
  ["Claude Code exits", { claude: { exitAtStart: { code: 1, stderr: "no licence" } }, reason: /^no licence$/ }],
  ["Claude Code does not offer the model", { claude: { models: [claudeModel("model-other")] }, reason: /does not offer this model/ }],
]) {
  test(`a wait for a worker that is starting ends with the real reason when ${name}`, { timeout: 60_000 }, async (t) => {
    const programs = mk(t, "ignis-wait-programs-");
    const program = path.join(programs, "program.mjs");
    if (agy) fs.writeFileSync(program, agy);
    else {
      fs.copyFileSync(FAKE_CLAUDE, program);
      writeConfig(programs, claude);
    }
    let waiting;
    const open = (Client, command) => (options) => {
      queueMicrotask(() => {
        waiting = h.wait(["w1"]);
      });
      return new Client({ ...options, ...command });
    };
    const h = startPool(t, {
      acpFactory: open(AcpWorkerClient, { agyCmd: program }),
      claudeFactory: open(ClaudeCodeWorkerClient, { claudeCmd: program }),
      readClaude: async () => PLAN_STATUS,
    });
    await assert.rejects(h.pool.spawn({ id: "w1", task: "Do it", cwd: h.dir, ...(claude ? PLAN_CHOICE : {}) }), { message: reason });
    const { finished } = await waiting;
    assert.deepEqual([finished[0].outcome, finished[0].turns], ["failed", 0]);
    assert.match(finished[0].lastError ?? "", reason);
  });
}

for (const info of [{ code: 1, signal: null }, { code: null, signal: "SIGTERM", error: null }]) {
  test(`the exit of a program (code ${info.code}) does not end a worker that is starting`, async (t) => {
    const h = startPool(t);
    let failStart;
    const startGate = new Promise((resolve, reject) => {
      failStart = reject;
    });
    h.hold(startGate);
    const spawned = h.start("w1");
    spawned.catch(() => {});
    await waitUntil("the client", () => h.clients.has("w1"));
    const waiting = h.wait(["w1"]);
    h.clients.get("w1").exit(info);
    assert.equal(await within(waiting, 50), LATE, "the exit ended the wait before the reason was known");
    failStart(new Error("the real reason"));
    const { finished } = await waiting;
    assert.deepEqual([finished[0].outcome, finished[0].lastError], ["failed", "the real reason"]);
  });
}

test("a wait refuses an unknown id and a wrong list at once", async (t) => {
  const h = startPool(t);
  await h.start("w1");
  const refused = async (args) => {
    const out = await within(h.call("worker_wait", args), 1000);
    assert.notEqual(out, LATE, "the wait did not refuse at once");
    assert.equal(out.isError, true);
    return out;
  };
  const unknown = await refused({ ids: ["w1", "ghost"] });
  const status = await h.call("worker_status", { id: "ghost" });
  assert.deepEqual([unknown.text, unknown.kind], [status.text, "not_found"]);
  assert.match((await refused({ ids: ["w1", "w1"] })).text, /more than once/);
  const tooMany = Array.from({ length: 21 }, (_, i) => `w${i}`);
  for (const args of [{}, { ids: [] }, { ids: tooMany }, { ids: "w1" }, { ids: { 0: "w1" } }]) {
    assert.match((await refused(args)).text, /"ids" must be a list of 1 to 20 worker ids/);
  }
  for (const id of [7, "", "a/b"]) assert.match((await refused({ ids: [id] })).text, /worker id/i);
});

test("a wait ends after its slice with every worker still at work", async (t) => {
  const h = startPool(t, { waitSliceMs: 50 });
  await h.start("w1");
  await h.start("w2");
  assert.deepEqual(await h.wait(["w1", "w2"]), { finished: [], working: ["w1", "w2"] });
});

test("a wait whose request goes away is dropped", async (t) => {
  const h = startPool(t);
  await h.start("w1");
  const request = new AbortController();
  const waiting = h.wait(["w1"], { signal: request.signal });
  request.abort();
  assert.notEqual(await within(waiting, 1000), LATE);
  assert.deepEqual(outcomes(await h.wait(["w1"], { signal: request.signal })), [[], ["w1"]]);
});

test("a wait ends with the message about the restart when the broker stops its workers", async (t) => {
  const h = startPool(t);
  await h.start("w1");
  const waiting = within(h.call("worker_wait", { ids: ["w1"] }), 5000);
  await h.pool.shutdown();
  const out = await waiting;
  assert.equal(out.isError, true);
  assert.match(out.text, RESTARTED);
});

test("the catalog has 11 worker tools, 8 of them for the model, and mcp_config.json runs worker_wait in the background", () => {
  const tools = workerToolsCatalog();
  const forModel = tools.filter((tool) => !tool._meta?.ui?.visibility);
  assert.deepEqual([tools.length, forModel.length], [11, 8]);
  assert.ok(forModel.some(({ name }) => name === "worker_wait"));
  const { broker } = JSON.parse(fs.readFileSync(path.join(ROOT, "mcp_config.json"), "utf8")).mcpServers;
  assert.deepEqual(broker.tools, { worker_wait: { background: "always" } });
  assert.equal(broker.timeoutSeconds, 3600);
});

test("a slice ends before the request of the bridge, and the whole wait before the time limit of the host", () => {
  const { WAIT_LIMIT_MS, WAIT_REQUEST_TIMEOUT_MS } = bridgeModule;
  const { broker } = JSON.parse(fs.readFileSync(path.join(ROOT, "mcp_config.json"), "utf8")).mcpServers;
  assert.ok(poolModule.WAIT_SLICE_MS < WAIT_REQUEST_TIMEOUT_MS);
  assert.ok(WAIT_LIMIT_MS + WAIT_REQUEST_TIMEOUT_MS < broker.timeoutSeconds * 1000);
});

function startProcess(iso, args, env) {
  const child = spawn(process.execPath, args, { env, stdio: ["pipe", "pipe", "ignore"], windowsHide: true, timeout: 90_000 });
  const exited = new Promise((resolve) => child.once("close", resolve));
  iso.ends.push(async () => {
    child.kill("SIGKILL");
    await exited;
  });
  return { child, exited };
}

/** The real bridge, or one with the shorter times in `waitTimes`. */
function startBridge(iso, waitTimes) {
  let args = [BROKER_ENTRY, "mcp-bridge"];
  if (waitTimes) {
    const script = path.join(iso.dirs.root, "bridge.mjs");
    const folders = [iso.dirs.brokerHome, iso.dirs.brokerData, BROKER_ENTRY].map((dir) => JSON.stringify(dir)).join(", ");
    fs.writeFileSync(script, `import { runMcpBridge } from ${moduleUrl("broker", "bridge.mjs")};\nawait runMcpBridge(${folders}, undefined, ${JSON.stringify(waitTimes)});\n`);
    args = [script];
  }
  const { child, exited } = startProcess(iso, args, iso.env);
  const answers = [];
  let open = "";
  child.stdout.on("data", (chunk) => {
    const lines = (open + chunk).split("\n");
    open = lines.pop();
    answers.push(...lines.map((line) => JSON.parse(line)));
  });
  const write = (message) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  const answerOf = async (id) => {
    await waitUntil(`the answer to ${id}`, () => answers.some((answer) => answer.id === id));
    return answers.find((answer) => answer.id === id);
  };
  return {
    answers,
    answerOf,
    write,
    call: (id, name, args_) => write({ id, method: "tools/call", params: { name, arguments: args_ } }),
    async close() {
      const from = Date.now();
      child.stdin.end();
      assert.notEqual(await within(exited, 10_000), LATE, "the bridge did not end");
      return Date.now() - from;
    },
  };
}

/** A daemon of this process: `answer(body, res, count)` serves each tool call of worker_wait. */
async function startFakeDaemon(iso, answer) {
  const waits = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const send = (payload) => res.end(JSON.stringify(payload));
    if (req.url === "/health") return send({ ok: true, version: BROKER_VERSION });
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (body.params?.name !== "worker_wait") return send({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: "other" }] } });
    waits.push(body);
    answer(body, res, waits.length);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const close = () => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  };
  iso.ends.push(close);
  writeDaemonInfoAtomic(iso.dirs.brokerData, { pid: process.pid, port: server.address().port, token: "fake", version: BROKER_VERSION });
  return { waits, server, close };
}

const reply = (body, res, answer, isError = false) => {
  const text = isError ? answer : JSON.stringify(answer);
  res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text }], isError } }));
};
const AT_WORK = { finished: [], working: ["w1"] };
const ENDED = { finished: [{ id: "w1", outcome: "answered" }], working: [] };

/** An isolated environment whose programs, in `ends`, stop before its folder goes. */
function isolated(t) {
  const iso = { ...isolatedEnv(), ends: [] };
  t.after(async () => {
    for (const end of iso.ends) await end();
    iso.cleanup();
  });
  return iso;
}

test("the bridge asks again after each slice, and the host sees one answer", { timeout: 100_000 }, async (t) => {
  const iso = isolated(t);
  const daemon = await startFakeDaemon(iso, (body, res, count) => reply(body, res, count < 4 ? AT_WORK : ENDED));
  const bridge = startBridge(iso);
  bridge.call(1, "worker_wait", { ids: ["w1"] });
  assert.deepEqual(JSON.parse((await bridge.answerOf(1)).result.content[0].text), ENDED);
  await bridge.close();
  assert.equal(daemon.waits.length, 4);
  assert.equal(bridge.answers.length, 1);
});

test("the whole wait ends by itself with the ids at work and a note", { timeout: 100_000 }, async (t) => {
  const iso = isolated(t);
  await startFakeDaemon(iso, (body, res) => setTimeout(() => reply(body, res, AT_WORK), 60));
  const bridge = startBridge(iso, { waitLimitMs: 200 });
  bridge.call(1, "worker_wait", { ids: ["w1"] });
  const { result } = await bridge.answerOf(1);
  assert.equal(result.isError, false);
  const { note, ...answer } = JSON.parse(result.content[0].text);
  assert.deepEqual(answer, AT_WORK);
  assert.match(note, /call worker_wait again/i);
});

test("an error of the daemon ends the wait at once and reaches the host as it is", { timeout: 100_000 }, async (t) => {
  const iso = isolated(t);
  const daemon = await startFakeDaemon(iso, (body, res) => reply(body, res, "Worker not found: w1", true));
  const bridge = startBridge(iso);
  bridge.call(1, "worker_wait", { ids: ["w1"] });
  assert.deepEqual((await bridge.answerOf(1)).result, { content: [{ type: "text", text: "Worker not found: w1" }], isError: true });
  assert.equal(daemon.waits.length, 1);
});

for (const [name, end] of [
  ["is gone at the next slice", (body, res, daemon) => {
    daemon.server.close();
    reply(body, res, AT_WORK);
  }],
  ["breaks the connection in the first slice", (body, res) => res.destroy()],
  ["was replaced by another one on the same port", (body, res, daemon, count) => {
    if (count === 1) return reply(body, res, AT_WORK);
    res.writeHead(401);
    res.end("unauthorized");
  }],
]) {
  test(`a wait ends with the message about the restart when the broker ${name}`, { timeout: 100_000 }, async (t) => {
    const iso = isolated(t);
    const daemon = await startFakeDaemon(iso, (body, res, count) => end(body, res, daemon, count));
    const bridge = startBridge(iso);
    bridge.call(1, "worker_wait", { ids: ["w1"] });
    const { result } = await bridge.answerOf(1);
    assert.equal(result?.isError, true);
    assert.match(result.content[0].text, RESTARTED);
    assert.equal(readDaemonInfo(iso.dirs.brokerData).pid, process.pid, "the wait started another daemon");
  });
}

test("notifications/cancelled ends only the wait of that request, without an answer", { timeout: 100_000 }, async (t) => {
  const iso = isolated(t);
  const open = new Map();
  const daemon = await startFakeDaemon(iso, (body, res) => {
    open.set(body.id, res);
    res.on("close", () => open.delete(body.id));
  });
  const bridge = startBridge(iso);
  bridge.call(1, "worker_wait", { ids: ["w1"] });
  bridge.call("1", "worker_wait", { ids: ["w1"] });
  await waitUntil("both waits", () => open.size === 2);
  bridge.write({ method: "notifications/cancelled", params: { requestId: 1 } });
  await waitUntil("the end of the cancelled wait", () => open.size === 1);
  const [body] = daemon.waits.filter(({ id }) => id === "1");
  reply(body, open.get("1"), ENDED);
  await bridge.answerOf("1");
  await bridge.close();
  assert.deepEqual(bridge.answers.map(({ id }) => id), ["1"]);
  assert.equal(daemon.waits.length, 2);
});

test("a daemon that hangs ends the wait with the text about no answer in time", { timeout: 100_000 }, async (t) => {
  const iso = isolated(t);
  const daemon = await startFakeDaemon(iso, (body, res, count) => {
    if (count === 1) reply(body, res, AT_WORK);
  });
  const bridge = startBridge(iso, { waitRequestTimeoutMs: 300 });
  bridge.call(1, "worker_wait", { ids: ["w1"] });
  const { result } = await bridge.answerOf(1);
  assert.equal(result?.isError, true);
  assert.match(result.content[0].text, /no answer in time.*worker_status.*worker_wait again/i);
  assert.equal(daemon.waits.length, 2);
});

test("two waits with the same id both end when stdin closes", { timeout: 100_000 }, async (t) => {
  const iso = isolated(t);
  const daemon = await startFakeDaemon(iso, () => {});
  const bridge = startBridge(iso);
  bridge.call(1, "worker_wait", { ids: ["w1"] });
  bridge.call(1, "worker_wait", { ids: ["w2"] });
  await waitUntil("both waits", () => daemon.waits.length === 2);
  const ms = await bridge.close();
  assert.ok(ms < 2000, `the bridge ended after ${ms} ms`);
  assert.deepEqual(bridge.answers, []);
});

test("the bridge ends soon after stdin closes while a wait is open, and other calls still get their answer meanwhile", { timeout: 100_000 }, async (t) => {
  const iso = isolated(t);
  const daemon = await startFakeDaemon(iso, () => {});
  const bridge = startBridge(iso);
  bridge.call(1, "worker_wait", { ids: ["w1"] });
  await waitUntil("the wait", () => daemon.waits.length === 1);
  bridge.call(2, "worker_status", {});
  await bridge.answerOf(2);
  const ms = await bridge.close();
  assert.ok(ms < 2000, `the bridge ended after ${ms} ms`);
  assert.deepEqual(bridge.answers.map(({ id }) => id), [2]);
});

const HOLDING_AGY = `
import fs from "node:fs";
import readline from "node:readline";
const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\\n");
const results = {
  initialize: { protocolVersion: 1, agentInfo: { name: "mock-agy" } },
  "session/new": { sessionId: "s1", modes: { availableModes: [{ id: "accept-edits" }] } },
};
const lines = readline.createInterface({ input: process.stdin });
lines.on("close", () => process.exit(0));
lines.on("line", (line) => {
  const { id, method } = JSON.parse(line);
  if (method !== "session/prompt") {
    if (id !== undefined) send({ id, result: results[method] ?? {} });
    return;
  }
  const poll = setInterval(() => {
    if (!fs.existsSync("release")) return;
    clearInterval(poll);
    fs.rmSync("release");
    send({ method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { text: "held-answer" } } } });
    send({ id, result: { stopReason: "end_turn" } });
  }, 20);
});
`;

const DAEMON = `
import fs from "node:fs";
import { runDaemon } from ${moduleUrl("broker", "server.mjs")};
import { WorkerPool } from ${moduleUrl("workers", "pool.mjs")};
const [home, dataDir, log, slice] = process.argv.slice(2);
const { wait } = WorkerPool.prototype;
WorkerPool.prototype.wait = function (options) {
  fs.appendFileSync(log, "wait\\n");
  options.signal?.addEventListener("abort", () => fs.appendFileSync(log, "gone\\n"));
  return wait.call(this, options);
};
await runDaemon(home, dataDir, 0, { waitSliceMs: Number(slice) });
`;

/** The real daemon and the real bridge, with worker w1 at work until release(). */
async function startReal(t, { sliceMs }) {
  const iso = isolated(t);
  const at = (name) => path.join(iso.dirs.root, name);
  const upstream = http.createServer((req, res) => res.writeHead(503).end());
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  iso.ends.push(() => upstream.close());
  fs.writeFileSync(at("agy.mjs"), HOLDING_AGY);
  fs.writeFileSync(at("daemon.mjs"), DAEMON);
  fs.writeFileSync(at("log"), "");
  fs.mkdirSync(at("work"));
  saveOnboardingState(iso.dirs.brokerData, { workers: { enabled: true } });
  const env = {
    ...iso.env,
    DEEPSEEK_API_KEY: API_KEY,
    DEEPSEEK_BASE_URL: `http://127.0.0.1:${upstream.address().port}`,
    IGNIS_AGY_CMD: at("agy.mjs"),
  };
  const daemon = startProcess(iso, [at("daemon.mjs"), iso.dirs.brokerHome, iso.dirs.brokerData, at("log"), String(sliceMs)], env);
  await waitUntil("the daemon", () => readDaemonInfo(iso.dirs.brokerData));
  const bridge = startBridge(iso);
  bridge.call("spawn", "worker_spawn", { id: "w1", task: "Hold", cwd: at("work"), isolation: "shared" });
  const spawned = (await bridge.answerOf("spawn")).result;
  assert.equal(spawned.isError, false, spawned.content[0].text);
  return {
    iso,
    bridge,
    daemon,
    info: readDaemonInfo(iso.dirs.brokerData),
    logged: (word) => fs.readFileSync(at("log"), "utf8").split("\n").filter((line) => line === word).length,
    release: () => fs.writeFileSync(at("work/release"), ""),
  };
}

test("e2e a turn longer than some slices ends one wait, and worker_status answers meanwhile", { timeout: 100_000 }, async (t) => {
  const h = await startReal(t, { sliceMs: 100 });
  h.bridge.call(1, "worker_wait", { ids: ["w1"] });
  await waitUntil("three slices", () => h.logged("wait") >= 3);
  h.bridge.call(2, "worker_status", { id: "w1", includeEvents: false });
  assert.equal(JSON.parse((await h.bridge.answerOf(2)).result.content[0].text).state, "working");
  h.release();
  const out = JSON.parse((await h.bridge.answerOf(1)).result.content[0].text);
  assert.deepEqual(outcomes(out), [[["w1", "answered"]], []]);
  assert.equal(out.finished[0].lastResponsePreview, "held-answer");
  await h.bridge.close();
  assert.equal(h.bridge.answers.filter(({ id }) => id === 1).length, 1);
});

test("e2e the daemon drops a wait whose bridge is gone", { timeout: 100_000 }, async (t) => {
  const h = await startReal(t, { sliceMs: 60_000 });
  h.bridge.call(1, "worker_wait", { ids: ["w1"] });
  await waitUntil("the wait", () => h.logged("wait") === 1);
  assert.equal(h.logged("gone"), 0);
  const ms = await h.bridge.close();
  assert.ok(ms < 2000, `the bridge ended after ${ms} ms`);
  await waitUntil("the drop of the wait", () => h.logged("gone") === 1, 5000);
});

for (const [name, end] of [
  ["is killed", (h) => h.daemon.child.kill("SIGKILL")],
  ["is told to stop", (h) => fetch(`http://127.0.0.1:${h.info.port}/admin/shutdown`, { method: "POST", headers: { Authorization: `Bearer ${h.info.token}` } })],
]) {
  test(`e2e a wait ends with the message about the restart when the daemon ${name}`, { timeout: 100_000 }, async (t) => {
    const h = await startReal(t, { sliceMs: 60_000 });
    h.bridge.call(1, "worker_wait", { ids: ["w1"] });
    await waitUntil("the wait", () => h.logged("wait") === 1);
    await end(h);
    const { result } = await h.bridge.answerOf(1);
    assert.equal(result?.isError, true);
    assert.match(result.content[0].text, RESTARTED);
  });
}
