import test from "node:test";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { endChildTree, killProcessTree } from "../scripts/broker/adapters.mjs";
import { ensureDaemon, isPidAlive, stopDaemon, writeDaemonInfoAtomic } from "../scripts/broker/lifecycle.mjs";
import { BROKER_ENTRY, isolatedEnv, killIfOwn, mk, mkTemp, runNode, waitUntil } from "./helpers.mjs";

const ADAPTERS_URL = pathToFileURL(path.resolve(import.meta.dirname, "..", "scripts", "broker", "adapters.mjs")).href;

test("awaiting killProcessTree settles even when nothing else keeps the event loop alive", (t) => {
  const dir = mkTemp("ignis-kill-tree-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const script = path.join(dir, "kill.mjs");
  fs.writeFileSync(
    script,
    `
import { spawn } from "node:child_process";
import { killProcessTree } from ${JSON.stringify(ADAPTERS_URL)};
const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
  stdio: "ignore",
  detached: process.platform !== "win32",
  windowsHide: true,
});
await new Promise((resolve) => child.once("spawn", resolve));
await killProcessTree(child.pid);
console.log("settled");
`
  );

  const res = runNode(script, [], { timeoutMs: 20_000 });

  assert.equal(res.timedOut, false);
  assert.equal(res.stdout.trim(), "settled", `killProcessTree never settled (exit ${res.status}): ${res.stderr}`);
  assert.equal(res.status, 0);
});

const WIN = process.platform === "win32";
const FOREVER = "setInterval(() => {}, 1000)";

/** Record the programs that this process starts, until the test ends. */
function watchSpawn(t) {
  const { mock } = t.mock.method(childProcess, "spawn");
  syncBuiltinESMExports();
  t.after(() => {
    mock.restore();
    syncBuiltinESMExports();
  });
  return { taskkills: () => mock.calls.filter((call) => call.arguments[0] === "taskkill").length };
}

function start(t, source, args = []) {
  const child = childProcess.spawn(process.execPath, ["-e", source, ...args], {
    stdio: ["pipe", "pipe", "ignore"],
    detached: !WIN,
    windowsHide: true,
  });
  t.after(() => child.kill("SIGKILL"));
  return child;
}

/** A program that starts a child of its own, prints its number and then runs `then`. */
async function startWithChild(t, then) {
  const dir = mk(t, "ignis-end-tree-");
  const child = start(
    t,
    `const child = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)", process.argv[1]], { stdio: "ignore", detached: process.platform === "win32", windowsHide: true });
    child.unref();
    require("node:fs").writeSync(1, String(child.pid));
    ${then}`,
    [dir]
  );
  const exited = once(child, "exit");
  const [line] = await once(child.stdout, "data");
  const left = Number(line);
  t.after(() => killIfOwn(left, dir));
  return { child, left, exited };
}

test("endChildTree does nothing for a child that never started", async (t) => {
  const child = childProcess.spawn(path.join(mk(t), "no-such-program"), { stdio: "ignore", windowsHide: true });
  await once(child, "error");
  const { taskkills } = watchSpawn(t);
  assert.equal(await endChildTree(child), undefined);
  assert.equal(await endChildTree(null), undefined);
  assert.equal(taskkills(), 0);
});

test("endChildTree starts no taskkill for a child that has exited", { skip: !WIN }, async (t) => {
  const { taskkills } = watchSpawn(t);
  const child = start(t, "");
  await once(child, "exit");
  await endChildTree(child);
  await endChildTree(child, { graceMs: 5000 });
  assert.equal(taskkills(), 0);
});

test("endChildTree starts no taskkill for a child that ends within the grace", { skip: !WIN }, async (t) => {
  const { taskkills } = watchSpawn(t);
  const child = start(t, 'process.stdout.write("ready"); process.stdin.resume();');
  await once(child.stdout, "data");
  const startedAt = performance.now();
  child.stdin.end();
  await endChildTree(child, { graceMs: 20_000 });
  assert.equal(taskkills(), 0);
  assert.equal(child.exitCode, 0);
  assert.ok(performance.now() - startedAt < 10_000, "it waited for the full grace");
});

test("endChildTree starts no taskkill for a child whose exit is not delivered yet", { skip: !WIN }, async (t) => {
  const { taskkills } = watchSpawn(t);
  const child = start(t, "");
  const block = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  const deadline = Date.now() + 30_000;
  while (isPidAlive(child.pid) && Date.now() < deadline) block(25);
  block(200);
  assert.equal(child.exitCode, null, "the exit was delivered too early for this test");
  // The timer of the wait is due before the event loop can deliver the exit.
  const ended = endChildTree(child);
  block(50);
  await ended;
  assert.equal(taskkills(), 0);
});

for (const graceMs of [0, 300]) {
  test(`endChildTree ends a running child and its tree with a grace of ${graceMs} ms`, async (t) => {
    const { child, left, exited } = await startWithChild(t, FOREVER);
    const startedAt = performance.now();
    await endChildTree(child, { graceMs });
    if (WIN) assert.ok(performance.now() - startedAt >= graceMs - 20, "it did not wait for the grace");
    await exited;
    await waitUntil("the child of the child to end", () => !isPidAlive(left), 5000);
  });
}

test("endChildTree ends what an exited child left in its group on Linux and macOS", { skip: WIN }, async (t) => {
  const { child, left, exited } = await startWithChild(t, "process.exit(0);");
  await exited;
  await endChildTree(child);
  await waitUntil("the child of the child to end", () => !isPidAlive(left), 5000);
});

/** Let another program run in place of taskkill, until the test ends; `onStart` runs before it. */
function replaceTaskkill(t, [command, ...args], { limit, onStart } = {}) {
  const original = childProcess.spawn;
  const { mock } = t.mock.method(childProcess, "spawn", (program, given, options) => {
    if (program !== "taskkill") return original(program, given, options);
    onStart?.();
    return original(command, args, { ...options, timeout: limit ?? options.timeout });
  });
  syncBuiltinESMExports();
  t.after(() => {
    mock.restore();
    syncBuiltinESMExports();
  });
}

const exitsWith = (code) => [process.execPath, "-e", `process.exit(${code})`];

for (const [what, program, expected, limit] of [
  ["ends the tree", exitsWith(0), true],
  ["finds no such process", exitsWith(128), true],
  ["fails", exitsWith(1), false],
  ["is missing", ["ignis-no-such-program"], false],
  ["runs out of time", [process.execPath, "-e", FOREVER], false, 300],
]) {
  test(`killProcessTree resolves to ${expected} when taskkill ${what}`, { skip: !WIN }, async (t) => {
    const child = start(t, FOREVER);
    replaceTaskkill(t, program, { limit });
    assert.equal(await killProcessTree(child.pid), expected);
  });
}

test("killProcessTree resolves to true for a child that runs and for one that has ended", async (t) => {
  const child = start(t, FOREVER);
  const exited = once(child, "exit");
  assert.equal(await killProcessTree(child.pid), true);
  await exited;
  if (!WIN) assert.equal(await killProcessTree(child.pid), true);
});

/** A daemon of the folder `dir` that answers nothing, recorded in its daemon.json. */
async function startSilentDaemon(t, dir) {
  const script = path.join(dir, "ignis-broker.mjs");
  fs.writeFileSync(script, `process.stdout.write("ready"); ${FOREVER}`);
  const daemon = childProcess.spawn(process.execPath, [script, "daemon", `--data-dir=${dir}`], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
  const exited = once(daemon, "exit");
  t.after(async () => {
    daemon.kill("SIGKILL");
    await exited;
  });
  await once(daemon.stdout, "data");
  writeDaemonInfoAtomic(dir, { pid: daemon.pid });
  return daemon;
}

const taskkillFailed = (pid) => ({ message: `taskkill could not end ignis-broker daemon pid ${pid}: it or a server that it started may still run` });

for (const ends of [false, true]) {
  test(`ensureDaemon ${ends ? "starts a new daemon" : "ends with an error"} when taskkill failed and the old one ${ends ? "ended meanwhile" : "still runs"}`, { skip: !WIN }, async (t) => {
    const iso = isolatedEnv();
    t.after(() => iso.cleanup());
    const dir = iso.dirs.brokerData;
    const old = await startSilentDaemon(t, dir);
    replaceTaskkill(t, exitsWith(1), { onStart: () => ends && old.kill("SIGKILL") });
    const call = ensureDaemon(iso.dirs.brokerHome, dir, BROKER_ENTRY);
    if (!ends) return assert.rejects(call, taskkillFailed(old.pid));
    const { pid } = await call;
    assert.notEqual(pid, old.pid);
    assert.equal(isPidAlive(pid), true);
  });
}

for (const [when, refusedCall] of [["the first signal", 1], ["the question whether it still runs", 2], ["the last signal", 3]]) {
  test(`killProcessTree resolves to false when the system refuses ${when}`, { skip: WIN }, async (t) => {
    const child = { pid: 4242 };
    let asked = 0;
    let last;
    t.mock.method(process, "kill", (pid, signal) => {
      if (pid < 0) {
        if (signal !== last) asked += 1;
        last = signal;
      }
      if (asked >= refusedCall) throw Object.assign(new Error("refused"), { code: "EPERM" });
      return true;
    });
    assert.equal(await killProcessTree(child.pid), false);
  });
}

for (const ends of [false, true]) {
  test(`stopDaemon reports no success when taskkill failed and the daemon ${ends ? "ended meanwhile" : "still runs"}`, { skip: !WIN }, async (t) => {
    const dir = mk(t, "ignis-stop-");
    const daemon = await startSilentDaemon(t, dir);
    replaceTaskkill(t, exitsWith(1), { onStart: () => ends && daemon.kill("SIGKILL") });
    await assert.rejects(stopDaemon(dir), taskkillFailed(daemon.pid));
  });
}
