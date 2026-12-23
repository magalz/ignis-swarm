import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { Supervisor } from "../scripts/broker/supervisor.mjs";
import { isPidAlive } from "../scripts/broker/lifecycle.mjs";
import { killIfOwn, mkTemp, removeTree, waitUntil } from "./helpers.mjs";

function writeMock(dir, name, { releaseFile = null, listReleaseFile = null, startLog, holdFile } = {}) {
  const script = path.join(dir, `${name}.mjs`);
  fs.writeFileSync(
    script,
    `
import fs from "node:fs";
import readline from "node:readline";
const releaseFile = ${JSON.stringify(releaseFile)};
const listReleaseFile = ${JSON.stringify(listReleaseFile)};
const holdFile = ${JSON.stringify(holdFile)};
const stubborn = process.env.MOCK_STUBBORN === "1";
if (stubborn) {
  process.on("SIGTERM", () => {});
  setInterval(() => {}, 1000);
}
fs.appendFileSync(${JSON.stringify(startLog)}, process.pid + "\\n");
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const timers = new Set();
const whenFile = (file, fn) => when(() => !file || fs.existsSync(file), fn);
const when = (ready, fn) => {
  if (ready()) {
    fn();
    return;
  }
  const timer = setInterval(() => {
    if (ready()) {
      clearInterval(timer);
      timers.delete(timer);
      fn();
    }
  }, 20);
  timers.add(timer);
};
const rl = readline.createInterface({ input: process.stdin });
rl.on("close", () => {
  if (stubborn) return;
  for (const timer of timers) clearInterval(timer);
  timers.clear();
});
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    when(() => !fs.existsSync(holdFile), () => send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} } } }));
  } else if (msg.method === "tools/list") {
    const reply = () => send({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "slow", inputSchema: { type: "object" } }, { name: "fast", inputSchema: { type: "object" } }] } });
    whenFile(listReleaseFile, reply);
  } else if (msg.method === "tools/call") {
    const reply = () => send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: msg.params.name + ":" + process.pid }], isError: false } });
    if (msg.params.name === "slow") whenFile(releaseFile, reply);
    else reply();
  }
});
`
  );
  return script;
}

function setup(t, { servers, defaults = {}, gateList = false }) {
  const home = mkTemp("ignis-pool-home-");
  const data = mkTemp("ignis-pool-data-");
  const repos = [];
  const releaseFile = path.join(home, "release-slow");
  const listReleaseFile = gateList ? path.join(home, "release-list") : null;
  const startLog = path.join(home, "started.log");
  const holdFile = path.join(home, "hold-initialize");
  const started = () => (fs.existsSync(startLog) ? fs.readFileSync(startLog, "utf8").trim().split("\n").map(Number) : []);
  const saved = { h: process.env.IGNIS_BROKER_HOME, d: process.env.IGNIS_BROKER_DATA };
  process.env.IGNIS_BROKER_HOME = home;
  process.env.IGNIS_BROKER_DATA = data;
  const sup = new Supervisor(home, data, 0);
  t.after(async () => {
    await sup.shutdown();
    for (const pid of started()) killIfOwn(pid, home);
    if (saved.h === undefined) delete process.env.IGNIS_BROKER_HOME;
    else process.env.IGNIS_BROKER_HOME = saved.h;
    if (saved.d === undefined) delete process.env.IGNIS_BROKER_DATA;
    else process.env.IGNIS_BROKER_DATA = saved.d;
    for (const dir of [home, data, ...repos]) removeTree(dir);
  });
  const script = writeMock(home, "mock", { releaseFile, listReleaseFile, startLog, holdFile });
  const entries = {};
  for (const [name, extra] of Object.entries(servers)) {
    entries[name] = {
      transport: "stdio",
      command: process.execPath,
      args: [script],
      perWorkspace: true,
      startupTimeoutMs: 10_000,
      requestTimeoutMs: 10_000,
      ...extra,
    };
  }
  fs.writeFileSync(path.join(home, "servers.json"), JSON.stringify({ version: 1, defaults, servers: entries }));
  const repo = () => {
    const dir = fs.realpathSync.native(mkTemp("ignis-pool-repo-"));
    fs.mkdirSync(path.join(dir, ".git"), { recursive: true });
    repos.push(dir);
    return dir;
  };
  const call = (server, cwd, tool = "fast") => sup.call({ server, tool, arguments: {}, cwd });
  const rewrite = (mutate) => {
    const file = path.join(home, "servers.json");
    const cfg = JSON.parse(fs.readFileSync(file, "utf8"));
    mutate(cfg);
    fs.writeFileSync(file, JSON.stringify(cfg));
  };
  const release = () => fs.writeFileSync(releaseFile, "1");
  const releaseList = () => {
    if (listReleaseFile) fs.writeFileSync(listReleaseFile, "1");
  };
  const hold = () => fs.writeFileSync(holdFile, "1");
  const letIn = () => fs.rmSync(holdFile);
  return { sup, repo, call, home, rewrite, release, releaseList, started, hold, letIn };
}

test("case variants of one workspace path share one pool entry", { skip: process.platform !== "win32" }, async (t) => {
  const { sup, repo, call } = setup(t, { servers: { demo: {} } });
  const dir = repo();
  const swapped = dir.replace(/[a-z]/gi, (c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase()));
  assert.notEqual(swapped, dir);
  await call("demo", dir);
  await call("demo", swapped);
  assert.equal(sup.pool.size, 1);
});

test("maxWorkspaceInstances is per server: B does not evict A", async (t) => {
  const { sup, repo, call } = setup(t, {
    servers: { a: {}, b: {} },
    defaults: { maxWorkspaceInstances: 1 },
  });
  const dir = repo();
  await call("a", dir);
  await call("b", dir);
  const servers = [...sup.pool.values()].map((e) => e.server).sort();
  assert.deepEqual(servers, ["a", "b"]);
  for (const e of sup.pool.values()) assert.equal(await e.adapter.isAlive(), true);
});

test("an entry with a call in flight is not evicted by the LRU limit", async (t) => {
  const { sup, repo, call, release } = setup(t, {
    servers: { a: {} },
    defaults: { maxWorkspaceInstances: 1 },
  });
  const w1 = repo();
  const w2 = repo();
  const slow = call("a", w1, "slow").then(
    (value) => ({ value }),
    (error) => ({ error })
  );
  await waitUntil("w1 call in flight", () => sup.pool.size === 1 && [...sup.pool.values()][0].inFlight > 0);
  await call("a", w2);
  const scopes = [...sup.pool.values()].map((e) => e.scope);
  assert.ok(scopes.includes(w1), `w1 entry evicted while busy: ${scopes.join(",")}`);
  release();
  const outcome = await slow;
  assert.equal(outcome.error, undefined);
  assert.match(outcome.value.content[0].text, /^slow:/);
});

test("a failing shutdown does not stop the sweep and is reported redacted", async (t) => {
  const token = `${"sweep"}-${"sec"}ret-${Date.now() % 100000}`;
  const secret = `Bearer ${token}`;
  const { sup, repo, call } = setup(t, {
    servers: { a: { headers: { Authorization: secret } }, b: {} },
    defaults: { idleTimeoutSecs: 1 },
  });
  const dir = repo();
  await call("a", dir);
  await call("b", dir);
  const [first, second] = [...sup.pool.values()];
  const realShutdown = first.adapter.shutdown.bind(first.adapter);
  let shutdownCalls = 0;
  let failing = true;
  first.adapter.shutdown = async () => {
    shutdownCalls += 1;
    if (failing) throw new Error(`shutdown failed with ${secret} and ${token}`);
    await realShutdown();
  };
  try {
    for (const e of sup.pool.values()) e.lastUsed = Date.now() - 60_000;
    await sup.maintenanceSweep();
    assert.equal(sup.pool.has(second.key), false);
    const status = await sup.status({});
    assert.ok(Array.isArray(status.sweepErrors));
    assert.equal(status.sweepErrors.length, 1);
    const message = status.sweepErrors[0].message;
    assert.match(message, /shutdown failed/);
    assert.equal(message.includes(token), false);
    assert.equal(sup.retiredEntries.has(first), true, "failed entry no longer tracked");
    failing = false;
    const before = shutdownCalls;
    await sup.shutdown();
    assert.equal(shutdownCalls, before + 1, "shutdown was not retried");
    assert.equal(await first.adapter.isAlive(), false);
  } finally {
    await realShutdown();
  }
});

test("a failed shutdown leaves the entry tracked and the next sweep retries it", async (t) => {
  const { sup, repo, call } = setup(t, { servers: { a: {} }, defaults: { idleTimeoutSecs: 1 } });
  await call("a", repo());
  const [entry] = [...sup.pool.values()];
  const realShutdown = entry.adapter.shutdown.bind(entry.adapter);
  let failing = true;
  entry.adapter.shutdown = async () => {
    if (failing) throw new Error("boom");
    await realShutdown();
  };
  entry.lastUsed = Date.now() - 60_000;
  await sup.maintenanceSweep();
  assert.equal(sup.retiredEntries.has(entry), true, "failed entry no longer tracked");
  failing = false;
  await sup.maintenanceSweep();
  assert.equal(await entry.adapter.isAlive(), false);
  assert.equal(sup.retiredEntries.has(entry), false);
});

test("a tools/list request counts as busy and is not evicted by the LRU limit", async (t) => {
  const { sup, repo, call, releaseList } = setup(t, {
    servers: { a: {} },
    defaults: { maxWorkspaceInstances: 1 },
    gateList: true,
  });
  const w1 = repo();
  const w2 = repo();
  const listing = sup.list({ server: "a", cwd: w1 }).then(
    (value) => ({ value }),
    (error) => ({ error })
  );
  await waitUntil("w1 tools/list in flight", () => sup.pool.size > 0 && [...sup.pool.values()][0].inFlight > 0);
  const [first] = [...sup.pool.values()];
  await call("a", w2);
  assert.equal(sup.pool.get(first.key), first, "w1 entry evicted during tools/list");
  releaseList();
  const outcome = await listing;
  assert.equal(outcome.error, undefined);
  assert.equal(outcome.value.meta.retried, false);
  assert.deepEqual(outcome.value.tools.map((x) => x.name), ["slow", "fast"]);
});

test("an entry being handed out is busy before its request starts", async (t) => {
  const { sup, repo, call } = setup(t, {
    servers: { a: {} },
    defaults: { maxWorkspaceInstances: 1 },
  });
  const w1 = repo();
  const w2 = repo();
  await call("a", w1);
  const [entry] = [...sup.pool.values()];
  const realAlive = entry.adapter.isAlive.bind(entry.adapter);
  let releaseGate;
  const gate = new Promise((resolve) => {
    releaseGate = resolve;
  });
  let markAliveCalled;
  const aliveCalled = new Promise((resolve) => {
    markAliveCalled = resolve;
  });
  entry.adapter.isAlive = async () => {
    markAliveCalled();
    await gate;
    return realAlive();
  };
  const handedOut = call("a", w1);
  await aliveCalled;
  await call("a", w2);
  assert.equal(sup.pool.get(entry.key), entry, "entry being handed out was evicted");
  assert.equal(await realAlive(), true);
  releaseGate();
  const res = await handedOut;
  assert.match(res.content[0].text, /^fast:/);
  assert.equal(entry.inFlight, 0);
});

test("concurrent callers sharing one connect each count once", async (t) => {
  const { sup, repo, call, release } = setup(t, { servers: { a: {} } });
  const w1 = repo();
  const calls = [call("a", w1, "slow"), call("a", w1, "slow"), call("a", w1, "slow")];
  await waitUntil("3 calls in flight", () => sup.pool.size === 1 && [...sup.pool.values()][0].inFlight === 3);
  const [entry] = [...sup.pool.values()];
  assert.equal(entry.inFlight, 3);
  release();
  await Promise.all(calls);
  assert.equal(entry.inFlight, 0);
  assert.equal(sup.pool.size, 1);
});

test("a config change does not kill an entry with a call in flight", async (t) => {
  const { sup, repo, call, rewrite, release } = setup(t, { servers: { a: {} } });
  const w1 = repo();
  const slow = call("a", w1, "slow").then(
    (value) => ({ value }),
    (error) => ({ error })
  );
  await waitUntil("w1 call in flight", () => sup.pool.size === 1 && [...sup.pool.values()][0].inFlight > 0);
  const [old] = [...sup.pool.values()];
  rewrite((cfg) => {
    cfg.servers.a.requestTimeoutMs = 10_001;
  });
  const fresh = await call("a", w1);
  const [current] = [...sup.pool.values()];
  assert.notEqual(current, old);
  assert.match(fresh.content[0].text, /^fast:/);
  assert.equal(await old.adapter.isAlive(), true, "old entry shut down while busy");
  release();
  const outcome = await slow;
  assert.equal(outcome.error, undefined);
  assert.match(outcome.value.content[0].text, /^slow:/);
  await waitUntil("old child to exit", () => !sup.retiredEntries.has(old));
  assert.equal(await old.adapter.isAlive(), false);
  assert.equal(await current.adapter.isAlive(), true);
});

test("Supervisor.shutdown also shuts down retired entries that are still draining", async (t) => {
  const { sup, repo, call, rewrite, release } = setup(t, { servers: { a: {} } });
  const w1 = repo();
  const slow = call("a", w1, "slow").then(
    (value) => ({ value }),
    (error) => ({ error })
  );
  await waitUntil("w1 call in flight", () => sup.pool.size === 1 && [...sup.pool.values()][0].inFlight > 0);
  const [old] = [...sup.pool.values()];
  rewrite((cfg) => {
    cfg.servers.a.requestTimeoutMs = 10_001;
  });
  await call("a", w1);
  assert.equal(await old.adapter.isAlive(), true);
  await sup.shutdown();
  assert.equal(await old.adapter.isAlive(), false, "retired entry survived Supervisor.shutdown");
  release();
  await slow;
});

test("an explicit restart stops a busy entry right away instead of waiting for its call", async (t) => {
  const { sup, repo, call, release } = setup(t, { servers: { a: {} } });
  const w1 = repo();
  const slow = call("a", w1, "slow").then(
    (value) => ({ value }),
    (error) => ({ error })
  );
  await waitUntil("a call in flight", () => [...sup.pool.values()].some((e) => e.inFlight > 0));
  const [busy] = [...sup.pool.values()];

  const res = await sup.restart({ server: "a" });

  assert.deepEqual(res, { evicted: 1 });
  assert.equal(await busy.adapter.isAlive(), false, "restart left the busy child running");
  assert.equal(sup.retiredEntries.has(busy), false);
  release();
  await slow;
});

test("sweepErrors never carry config file content", async (t) => {
  const { sup, home } = setup(t, { servers: { a: {} } });
  const secret = `${"sec"}${"ret"}-${Math.floor(Math.random() * 1e9)}`;
  fs.writeFileSync(
    path.join(home, "servers.json"),
    `{"version":1,"servers":{"a":{"headers":{"Authorization":"Bearer ${secret}"}}} oops`
  );
  await sup.maintenanceSweep();
  fs.writeFileSync(path.join(home, "servers.json"), JSON.stringify({ version: 1, servers: {} }));
  const { sweepErrors } = await sup.status({});
  assert.equal(sweepErrors.length >= 1, true);
  assert.match(sweepErrors[0].message, /line \d+, column \d+/);
  assert.equal(JSON.stringify(sweepErrors).includes(secret), false);
});

test("Supervisor.shutdown stops the servers at the same time", async (t) => {
  const { sup, repo, call, home } = setup(t, { servers: { a: {}, b: {}, c: {} } });
  const script = path.join(home, "mock.mjs");
  fs.appendFileSync(script, 'process.on("SIGTERM", () => {});\nsetInterval(() => {}, 1000);\n');
  const dir = repo();
  for (const name of ["a", "b", "c"]) await call(name, dir);
  const procs = [...sup.pool.values()].map((entry) => entry.adapter.proc);
  const startedAt = performance.now();
  await sup.shutdown();
  const elapsedMs = performance.now() - startedAt;
  assert.ok(elapsedMs < 3 * 1500, `three servers took ${Math.round(elapsedMs)} ms, each one takes at least 1500 ms`);
  await waitUntil("the servers to end", () => procs.every((proc) => proc.exitCode !== null || proc.signalCode !== null), 5000);
});

test("a server whose shutdown fails late does not keep the others from stopping, and the error is reported", async (t) => {
  const { sup, repo, call } = setup(t, { servers: { a: {}, b: {}, c: {} } });
  const dir = repo();
  for (const name of ["a", "b", "c"]) await call(name, dir);
  const [first, ...others] = [...sup.pool.values()];
  const procs = others.map((entry) => entry.adapter.proc);
  const realShutdown = first.adapter.shutdown.bind(first.adapter);
  first.adapter.shutdown = async () => {
    await waitUntil("the other servers to end", () => procs.every((proc) => proc.exitCode !== null || proc.signalCode !== null), 8000);
    throw new Error("shutdown failed");
  };
  try {
    await sup.shutdown();
    assert.deepEqual(sup.sweepErrors.map(({ server, message }) => ({ server, message })), [{ server: "a", message: "shutdown failed" }]);
    assert.deepEqual([...sup.retiredEntries], [first]);
  } finally {
    first.adapter.shutdown = realShutdown;
  }
});

const STUBBORN = { env: { MOCK_STUBBORN: "1" } };
const isStopping = (err) => /broker is stopping/.test(err.message);
const textOf = (res) => res.content[0].text;

test("Supervisor.shutdown ends a server that is still being opened and refuses new connects", async (t) => {
  const { sup, repo, call, started, hold } = setup(t, { servers: { a: {} } });
  hold();
  const w1 = repo();
  const waiting = Promise.all([call("a", w1), call("a", w1)].map((promise) => assert.rejects(promise, isStopping)));
  waiting.catch(() => {});
  await waitUntil("the server to start", () => started().length === 1);

  await sup.shutdown();
  await waitUntil("the server to end", () => !isPidAlive(started()[0]), 1000);
  await waiting;
  await assert.rejects(call("a", w1), isStopping);
  await assert.rejects(sup.list({ server: "a", cwd: repo() }), isStopping);

  assert.equal(started().length, 1);
  assert.equal(sup.pool.size, 0);
  assert.equal(sup.retiredEntries.size, 0);
  assert.deepEqual(sup.sweepErrors, []);
});

test("a server that answers while it is being ended is not pooled, and a second shutdown waits for its end", async (t) => {
  const { sup, repo, call, started, hold, letIn } = setup(t, { servers: { a: STUBBORN } });
  hold();
  const waiting = assert.rejects(call("a", repo()), isStopping);
  waiting.catch(() => {});
  await waitUntil("the server to start", () => started().length === 1);

  const first = sup.shutdown();
  letIn();
  await sup.shutdown({ atOnce: true });
  await waitUntil("the server to end", () => !isPidAlive(started()[0]), 700);
  await Promise.all([first, waiting]);
  assert.equal(sup.pool.size, 0);
});

test("Supervisor.shutdown waits for a server whose connect has just failed", async (t) => {
  const { sup, repo, call, started, hold } = setup(t, { servers: { a: { ...STUBBORN, startupTimeoutMs: 1500 } } });
  hold();
  const waiting = assert.rejects(call("a", repo()), isStopping);
  waiting.catch(() => {});
  await waitUntil("the server to start", () => started().length === 1);
  const [{ adapter }] = [...sup.pendingConnects.values()];
  await waitUntil("the failed connect to end its server", () => adapter.proc === null);
  assert.equal(isPidAlive(started()[0]), true);

  await sup.shutdown();
  await waitUntil("the server to end", () => !isPidAlive(started()[0]), 700);
  await waiting;
});

test("a connect that still makes room in the pool starts no server after shutdown began", async (t) => {
  const { sup, repo, call, started } = setup(t, { servers: { a: {} }, defaults: { maxWorkspaceInstances: 1 } });
  await call("a", repo());
  const [entry] = [...sup.pool.values()];
  const realShutdown = entry.adapter.shutdown.bind(entry.adapter);
  let open;
  const gate = new Promise((resolve) => (open = resolve));
  entry.adapter.shutdown = async (options) => {
    await gate;
    await realShutdown(options);
  };
  const waiting = assert.rejects(call("a", repo()), isStopping);
  waiting.catch(() => {});
  await waitUntil("the eviction", () => sup.retiredEntries.has(entry));

  const stopping = sup.shutdown();
  open();
  await Promise.all([stopping, waiting]);
  assert.equal(started().length, 1);
  assert.equal(sup.pool.size, 0);
});

test("restart ends a matching server that is still being opened, and its callers get one opened afterwards", async (t) => {
  const { sup, repo, call, started, hold, letIn } = setup(t, { servers: { a: {} } });
  hold();
  const w1 = repo();
  const calls = Promise.all([call("a", w1), call("a", w1)]);
  calls.catch(() => {});
  await waitUntil("the server to start", () => started().length === 1);

  assert.deepEqual(await sup.restart({ server: "a", cwd: w1 }), { evicted: 1 });
  await waitUntil("the first server to end", () => !isPidAlive(started()[0]), 1000);
  letIn();
  const results = await calls;

  const [first, second, ...more] = started();
  assert.notEqual(first, second);
  assert.deepEqual(more, []);
  assert.deepEqual(results.map(textOf), [`fast:${second}`, `fast:${second}`]);
  assert.deepEqual([...sup.pool.values()].map((entry) => entry.inFlight), [0]);
  assert.equal(sup.retiredEntries.size, 0);
});

test("restart leaves a server of another name or workspace that is still being opened", async (t) => {
  const { sup, repo, call, started, hold, letIn } = setup(t, { servers: { a: {}, b: {} } });
  hold();
  const pending = call("a", repo());
  pending.catch(() => {});
  await waitUntil("the server to start", () => started().length === 1);

  assert.deepEqual(await sup.restart({ server: "b" }), { evicted: 0 });
  assert.deepEqual(await sup.restart({ server: "a", cwd: repo() }), { evicted: 0 });
  letIn();

  assert.equal(textOf(await pending), `fast:${started()[0]}`);
  assert.equal(started().length, 1);
});

test("restart stops the servers at the same time", async (t) => {
  const { sup, repo, call, started } = setup(t, { servers: { a: STUBBORN, b: STUBBORN, c: STUBBORN } });
  const dir = repo();
  for (const name of ["a", "b", "c"]) await call(name, dir);
  const startedAt = performance.now();
  assert.deepEqual(await sup.restart(), { evicted: 3 });
  const elapsedMs = performance.now() - startedAt;
  assert.ok(elapsedMs < 3 * 1500, `three servers took ${Math.round(elapsedMs)} ms, each one takes at least 1500 ms`);
  await waitUntil("the servers to end", () => !started().some(isPidAlive), 5000);
});

test("restart reports the first failure and still ends the other servers", async (t) => {
  const { sup, repo, call, started } = setup(t, { servers: { a: {}, b: {}, c: {} } });
  const dir = repo();
  for (const name of ["a", "b", "c"]) await call(name, dir);
  const [a, , c] = [...sup.pool.values()];
  const real = [a, c].map((entry) => entry.adapter.shutdown);
  a.adapter.shutdown = async () => {
    await waitUntil("server b to end", () => !isPidAlive(started()[1]), 5000);
    throw new Error("a failed");
  };
  c.adapter.shutdown = async () => {
    throw new Error("c failed");
  };
  try {
    await assert.rejects(sup.restart(), /a failed/);
    assert.deepEqual([...sup.retiredEntries], [a, c]);
  } finally {
    [a.adapter.shutdown, c.adapter.shutdown] = real;
  }
});
