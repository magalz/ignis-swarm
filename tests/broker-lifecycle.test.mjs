import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { BROKER_VERSION } from "../scripts/broker/config.mjs";
import { acquireLock, ensureDaemon, isPidAlive, probeHealth, readDaemonInfo, stopDaemon } from "../scripts/broker/lifecycle.mjs";
import { truncateContentBlocks } from "../scripts/broker/spill.mjs";
import { describeRun, isolatedEnv, killIfOwn, mkTemp, runNode } from "./helpers.mjs";

const BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "scripts", "ignis-broker.mjs");
const POSIX = process.platform !== "win32";
const brokerArgs = (dataDir) => [BIN, "daemon", "--data-dir", path.resolve(dataDir)];

const NO_PROC = `
import fs from "node:fs";
const read = fs.readFileSync;
fs.readFileSync = (file, ...rest) => {
  if (String(file).startsWith("/proc/")) throw Object.assign(new Error("EACCES"), { code: "EACCES" });
  return read(file, ...rest);
};
`;

// An env where `ps` and `powershell` cannot be found and /proc cannot be read, so the identity query fails.
// Windows env names are case-insensitive: drop every PATH variant, or `Path` wins.
function envWithoutTools(env, emptyBin) {
  const kept = Object.fromEntries(Object.entries(env).filter(([key]) => key.toUpperCase() !== "PATH"));
  return { ...kept, PATH: emptyBin, NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(NO_PROC)}` };
}

function stopDaemonFor({ env, dataDir }) {
  const info = readDaemonInfo(dataDir);
  runNode(BIN, ["stop"], { env, timeoutMs: 15_000 });
  if (killIfOwn(info?.pid, dataDir)) {
    const deadline = Date.now() + 5000;
    while (isPidAlive(info.pid) && Date.now() < deadline) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  }
}

test("a lazily started daemon does not hold the folder it was started from", (t) => {
  const iso = isolatedEnv();
  const start = mkTemp("ignis-life-cwd-");
  t.after(() => {
    stopDaemonFor({ env: iso.env, dataDir: iso.dirs.brokerData });
    iso.cleanup();
    fs.rmSync(start, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const res = runNode(BIN, ["list"], { env: iso.env, cwd: start, timeoutMs: 30_000 });
  assert.equal(res.timedOut, false);
  const info = readDaemonInfo(iso.dirs.brokerData);
  assert.ok(info?.pid, `daemon.json missing after list: ${res.stderr}`);

  if (process.platform === "win32") {
    fs.rmSync(start, { recursive: true });
    assert.equal(fs.existsSync(start), false);
  } else if (process.platform === "linux") {
    assert.equal(fs.readlinkSync(`/proc/${info.pid}/cwd`), fs.realpathSync(iso.dirs.brokerData));
  } else {
    t.skip("daemon cwd assertion needs /proc, which this platform lacks");
  }
});

test("the data dir is created private and an existing open one is tightened", { skip: !POSIX && "POSIX modes only" }, (t) => {
  const iso = isolatedEnv();
  t.after(() => {
    stopDaemonFor({ env: iso.env, dataDir: iso.dirs.brokerData });
    iso.cleanup();
  });
  fs.chmodSync(iso.dirs.brokerData, 0o755);
  const res = runNode(BIN, ["list"], { env: iso.env, timeoutMs: 30_000 });
  assert.equal(res.timedOut, false);
  assert.equal(fs.statSync(iso.dirs.brokerData).mode & 0o777, 0o700);
});

test("a fresh data dir created by the broker is 0700", { skip: !POSIX && "POSIX modes only" }, (t) => {
  const iso = isolatedEnv();
  const fresh = path.join(iso.dirs.root, "fresh-data");
  const env = { ...iso.env, IGNIS_BROKER_DATA: fresh };
  t.after(() => {
    stopDaemonFor({ env, dataDir: fresh });
    iso.cleanup();
  });
  const res = runNode(BIN, ["list"], { env, timeoutMs: 30_000 });
  assert.equal(res.timedOut, false);
  assert.equal(fs.statSync(fresh).mode & 0o777, 0o700);
});

test("the spill dir is created 0700", { skip: !POSIX && "POSIX modes only" }, (t) => {
  const root = mkTemp("ignis-life-spill-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const spillDir = path.join(root, "spill");
  const out = truncateContentBlocks([{ type: "text", text: "x\n".repeat(50) }], 20, 5, spillDir, false);
  assert.ok(out.spillPath, "spill file was written");
  assert.equal(fs.statSync(spillDir).mode & 0o777, 0o700);
});

test("relative IGNIS_BROKER_HOME and DATA still start the daemon from another cwd", (t) => {
  const iso = isolatedEnv();
  const work = mkTemp("ignis-life-rel-");
  const env = { ...iso.env, IGNIS_BROKER_HOME: "bh", IGNIS_BROKER_DATA: "bd" };
  const dataDir = path.join(work, "bd");
  const absEnv = { ...iso.env, IGNIS_BROKER_HOME: path.join(work, "bh"), IGNIS_BROKER_DATA: dataDir };
  t.after(() => {
    stopDaemonFor({ env: absEnv, dataDir });
    iso.cleanup();
    fs.rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const res = runNode(BIN, ["list"], { env, cwd: work, timeoutMs: 30_000 });
  assert.equal(res.timedOut, false);
  assert.equal(res.status, 0, res.stderr);
  assert.ok(readDaemonInfo(dataDir)?.pid, "daemon.json is in <cwd>/bd");
  assert.equal(fs.existsSync(path.join(dataDir, "bd")), false);
});

const LIFECYCLE_URL = new URL("../scripts/broker/lifecycle.mjs", import.meta.url).href;

const FAKE_DAEMON = `
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
const [dataDir, version] = process.argv.slice(2);
const server = http.createServer((req, res) => {
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify({ ok: true, version }));
});
server.listen(0, "127.0.0.1", () => {
  const info = { pid: process.pid, port: server.address().port, token: "fake-token", version };
  fs.writeFileSync(path.join(dataDir, "daemon.json"), JSON.stringify(info));
});
setInterval(() => {}, 1000);
`;

const LOCK_RACER = `
import fs from "node:fs";
import { acquireLock } from ${JSON.stringify(LIFECYCLE_URL)};
const [lockPath, marker] = process.argv.slice(2);
const release = await acquireLock(lockPath);
try {
  fs.writeFileSync(marker, String(process.pid), { flag: "wx" });
} catch {
  console.error("overlap");
  process.exit(3);
}
await new Promise((r) => setTimeout(r, 200));
fs.rmSync(marker);
release();
`;

async function waitFor(check, timeoutMs, what) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** A child of this process that has ended keeps its number until Node collects it, a moment after stop has returned. */
const waitForEnd = (pid, what = "the end of the daemon") => waitFor(() => !isPidAlive(pid), 5000, what);

const isRunning = (child) => child.exitCode === null && child.signalCode === null;

/** Kill `child` and wait for its exit: until then its number counts as alive on Linux and macOS, and the cleanup would stop it again. */
async function endChild(child) {
  if (!child || !isRunning(child)) return;
  const exited = once(child, "exit");
  child.kill("SIGKILL");
  await exited;
}

function startFakeDaemon(root, dataDir, version, source = FAKE_DAEMON) {
  const script = path.join(root, "fake-daemon.mjs");
  fs.writeFileSync(script, source);
  return spawn(process.execPath, [script, dataDir, version, ...brokerArgs(dataDir)], { stdio: "ignore", windowsHide: true });
}

test("a waiter outlasts a holder that keeps the lock past the old 6 s budget", async (t) => {
  const root = mkTemp("ignis-life-lock-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const lockPath = path.join(root, "daemon.lock");
  const release = await acquireLock(lockPath);
  const started = Date.now();
  const holding = new Promise((r) => setTimeout(r, 7000)).then(release);
  let releaseWaiter;
  try {
    releaseWaiter = await acquireLock(lockPath);
  } finally {
    await holding;
  }
  releaseWaiter();
  assert.ok(Date.now() - started >= 6900, "the waiter got the lock only after the holder released it");
});

test("racing evictors of a stale lock never both hold it", async (t) => {
  const root = mkTemp("ignis-life-race-");
  const children = [];
  t.after(() => {
    children.forEach((c) => c.kill("SIGKILL"));
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const lockPath = path.join(root, "daemon.lock");
  const marker = path.join(root, "held");
  const probe = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8", windowsHide: true, timeout: 10_000 });
  const deadPid = Number(probe.stdout);
  assert.ok(deadPid > 0 && !isPidAlive(deadPid));
  fs.writeFileSync(lockPath, JSON.stringify({ pid: deadPid, ts: Date.now() - 120_000 }));
  const racer = path.join(root, "racer.mjs");
  fs.writeFileSync(racer, LOCK_RACER);
  const results = [];
  for (let i = 0; i < 3; i += 1) {
    const child = spawn(process.execPath, [racer, lockPath, marker], { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
    children.push(child);
    let stderr = "";
    child.stderr.on("data", (d) => (stderr += d));
    results.push(
      new Promise((resolve) => {
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          resolve({ code: "timeout", stderr });
        }, 20_000);
        child.on("exit", (code) => {
          clearTimeout(timer);
          resolve({ code, stderr });
        });
      })
    );
  }
  for (const outcome of await Promise.all(results)) assert.equal(outcome.code, 0, `racer failed: ${outcome.code} ${outcome.stderr}`);
});

test("stopDaemon kills a daemon that ignores the shutdown request", async (t) => {
  const iso = isolatedEnv();
  const dataDir = iso.dirs.brokerData;
  const child = startFakeDaemon(iso.dirs.root, dataDir, BROKER_VERSION);
  t.after(async () => {
    await endChild(child);
    iso.cleanup();
  });
  const info = await waitFor(() => readDaemonInfo(dataDir), 10_000, "fake daemon.json");
  assert.equal(info.pid, child.pid);
  assert.equal(await stopDaemon(dataDir), true);
  await waitForEnd(info.pid, "the end of the stubborn daemon");
  assert.equal(fs.existsSync(path.join(dataDir, "daemon.json")), false);
});

test("ensureDaemon kills an old-version daemon that ignores shutdown and starts a real one", async (t) => {
  const iso = isolatedEnv();
  const dataDir = iso.dirs.brokerData;
  const old = startFakeDaemon(iso.dirs.root, dataDir, "0.0.1");
  t.after(async () => {
    await endChild(old);
    killIfOwn(readDaemonInfo(dataDir)?.pid, dataDir);
    iso.cleanup();
  });
  const oldInfo = await waitFor(() => readDaemonInfo(dataDir), 10_000, "fake daemon.json");
  const fresh = await ensureDaemon(iso.dirs.brokerHome, dataDir, BIN);
  await waitForEnd(oldInfo.pid, "the end of the old daemon");
  assert.notEqual(fresh.pid, oldInfo.pid);
  assert.equal(isPidAlive(fresh.pid), true);
  assert.equal(await stopDaemon(dataDir), true);
  await waitForEnd(fresh.pid);
});

const SLOW_DAEMON = `
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
const [dataDir, marker] = process.argv.slice(2);
const server = http.createServer((req, res) => {
  res.setHeader("content-type", "application/json");
  if (req.url.includes("shutdown")) {
    fs.writeFileSync(marker + ".stopping", "");
    res.end("{}");
    server.close();
    setTimeout(() => {
      fs.writeFileSync(marker, "cleaned");
      process.exit(0);
    }, 2200);
    return;
  }
  res.end(JSON.stringify({ ok: true, version: "0.0.1" }));
});
server.listen(0, "127.0.0.1", () => {
  const info = { pid: process.pid, port: server.address().port, token: "fake-token", version: "0.0.1" };
  fs.writeFileSync(path.join(dataDir, "daemon.json"), JSON.stringify(info));
});
setInterval(() => {}, 1000);
`;

test("stopDaemon lets a cooperative daemon finish its slow cleanup before escalating", async (t) => {
  const iso = isolatedEnv();
  const dataDir = iso.dirs.brokerData;
  const script = path.join(iso.dirs.root, "slow-daemon.mjs");
  const marker = path.join(iso.dirs.root, "cleaned.txt");
  fs.writeFileSync(script, SLOW_DAEMON);
  const child = spawn(process.execPath, [script, dataDir, marker, ...brokerArgs(dataDir)], { stdio: "ignore", windowsHide: true });
  t.after(async () => {
    await endChild(child);
    iso.cleanup();
  });
  await waitFor(() => readDaemonInfo(dataDir), 10_000, "slow daemon.json");
  assert.equal(await stopDaemon(dataDir), true);
  assert.equal(fs.readFileSync(marker, "utf8"), "cleaned", "the daemon finished its own cleanup before it was killed");
  await waitForEnd(child.pid);
  assert.equal(fs.existsSync(path.join(dataDir, "daemon.json")), false);
});

const MUTE_DAEMON = `
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
const [dataDir] = process.argv.slice(2);
const server = http.createServer(() => {});
server.listen(0, "127.0.0.1", () => {
  const info = { pid: process.pid, port: server.address().port, token: "fake-token", version: "0.0.1" };
  fs.writeFileSync(path.join(dataDir, "daemon.json"), JSON.stringify(info));
});
setInterval(() => {}, 1000);
`;

const OBEDIENT_MUTE_DAEMON = MUTE_DAEMON.replace("() => {}", '(req) => { if (req.url === "/admin/shutdown") process.exit(0); }');

function pinPid(pid) {
  const original = process.kill;
  process.kill = (target, signal) => {
    if (target === pid && signal !== 0 && signal !== undefined) return true;
    return original.call(process, target, signal);
  };
  return () => {
    process.kill = original;
  };
}

const UNPINNABLE = { skip: !POSIX && "win32 kills through taskkill, which a signal pin cannot intercept" };

test("stopDaemon throws and keeps daemon.json when the pid survives every kill", UNPINNABLE, async (t) => {
  const iso = isolatedEnv();
  const dataDir = iso.dirs.brokerData;
  const child = startFakeDaemon(iso.dirs.root, dataDir, BROKER_VERSION);
  let unpin = () => {};
  t.after(async () => {
    unpin();
    await endChild(child);
    iso.cleanup();
  });
  const info = await waitFor(() => readDaemonInfo(dataDir), 10_000, "fake daemon.json");
  unpin = pinPid(info.pid);
  await assert.rejects(stopDaemon(dataDir), new RegExp(`daemon pid ${info.pid} did not exit`));
  assert.equal(fs.existsSync(path.join(dataDir, "daemon.json")), true, "daemon.json still points at the live pid");
});

test("ignis-broker stop exits non-zero and names the pid when the daemon cannot be killed", UNPINNABLE, async (t) => {
  const iso = isolatedEnv();
  const dataDir = iso.dirs.brokerData;
  const child = startFakeDaemon(iso.dirs.root, dataDir, BROKER_VERSION);
  t.after(async () => {
    await endChild(child);
    iso.cleanup();
  });
  const info = await waitFor(() => readDaemonInfo(dataDir), 10_000, "fake daemon.json");
  const harness = path.join(iso.dirs.root, "stop-harness.mjs");
  fs.writeFileSync(
    harness,
    `
const pid = Number(process.argv[2]);
const original = process.kill;
process.kill = (target, signal) => (target === pid && signal !== 0 && signal !== undefined ? true : original.call(process, target, signal));
process.argv = [process.argv[0], ${JSON.stringify(BIN)}, "stop"];
await import(${JSON.stringify(pathToFileURL(BIN).href)});
`
  );
  const res = runNode(harness, [String(info.pid)], { env: iso.env, timeoutMs: 20_000 });
  assert.equal(res.timedOut, false);
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, new RegExp(`error: ignis-broker daemon pid ${info.pid} did not exit`));
  assert.doesNotMatch(res.stdout, /stopped/);
  assert.equal(isPidAlive(info.pid), true);
});

test("ensureDaemon kills a hung daemon that no longer answers health before it spawns a new one", async (t) => {
  const iso = isolatedEnv();
  const dataDir = iso.dirs.brokerData;
  const script = path.join(iso.dirs.root, "mute-daemon.mjs");
  fs.writeFileSync(script, MUTE_DAEMON);
  const hung = spawn(process.execPath, [script, dataDir, ...brokerArgs(dataDir)], { stdio: "ignore", windowsHide: true });
  t.after(async () => {
    await endChild(hung);
    killIfOwn(readDaemonInfo(dataDir)?.pid, dataDir);
    iso.cleanup();
  });
  const oldInfo = await waitFor(() => readDaemonInfo(dataDir), 10_000, "mute daemon.json");
  const fresh = await ensureDaemon(iso.dirs.brokerHome, dataDir, BIN);
  await waitForEnd(oldInfo.pid, "the end of the hung daemon");
  assert.notEqual(fresh.pid, oldInfo.pid);
  assert.equal(isPidAlive(fresh.pid), true);
  assert.equal(await stopDaemon(dataDir), true);
});

// Blocks its only thread for 1.5 s at the first request, as a long git call or a removal does.
const BUSY_DAEMON = FAKE_DAEMON.replace(
  "(req, res) => {",
  "(req, res) => {\n  globalThis.blocked ??= Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500);"
);

for (const [name, version, check] of [
  ["reuses a daemon", BROKER_VERSION, async (call, pid) => assert.equal((await call).pid, pid)],
  ["leaves a newer daemon", "99.0.0", (call) => assert.rejects(call, (err) => assertNewerMessage(err.message) ?? true)],
]) {
  test(`ensureDaemon ${name} that is blocked for 1.5 s and does not end it`, async (t) => {
    const iso = isolatedEnv();
    const dataDir = iso.dirs.brokerData;
    const busy = startFakeDaemon(iso.dirs.root, dataDir, version, BUSY_DAEMON);
    t.after(async () => {
      await endChild(busy);
      killIfOwn(readDaemonInfo(dataDir)?.pid, dataDir);
      iso.cleanup();
    });
    const { pid } = await waitFor(() => readDaemonInfo(dataDir), 10_000, "busy daemon.json");
    await check(ensureDaemon(iso.dirs.brokerHome, dataDir, BIN), pid);
    assert.equal(isRunning(busy), true, "the busy daemon was ended");
    assert.equal(readDaemonInfo(dataDir)?.pid, pid);
  });
}

test("ensureDaemon throws instead of spawning a second daemon when the hung pid survives", UNPINNABLE, async (t) => {
  const iso = isolatedEnv();
  const dataDir = iso.dirs.brokerData;
  const script = path.join(iso.dirs.root, "mute-daemon.mjs");
  fs.writeFileSync(script, MUTE_DAEMON);
  const hung = spawn(process.execPath, [script, dataDir, ...brokerArgs(dataDir)], { stdio: "ignore", windowsHide: true });
  let unpin = () => {};
  t.after(async () => {
    unpin();
    await endChild(hung);
    killIfOwn(readDaemonInfo(dataDir)?.pid, dataDir);
    iso.cleanup();
  });
  const oldInfo = await waitFor(() => readDaemonInfo(dataDir), 10_000, "mute daemon.json");
  unpin = pinPid(oldInfo.pid);
  await assert.rejects(ensureDaemon(iso.dirs.brokerHome, dataDir, BIN), new RegExp(`daemon pid ${oldInfo.pid} did not exit`));
  assert.equal(readDaemonInfo(dataDir)?.pid, oldInfo.pid, "daemon.json was not replaced by a second daemon");
});

const TERM_IGNORING_DAEMON = FAKE_DAEMON.replace("setInterval", 'process.on("SIGTERM", () => {});\nsetInterval');

test("stopDaemon escalates from SIGTERM to SIGKILL for a daemon that traps SIGTERM", { skip: !POSIX && "SIGTERM semantics are POSIX-only" }, async (t) => {
  const iso = isolatedEnv();
  const dataDir = iso.dirs.brokerData;
  const script = path.join(iso.dirs.root, "term-daemon.mjs");
  fs.writeFileSync(script, TERM_IGNORING_DAEMON);
  const child = spawn(process.execPath, [script, dataDir, BROKER_VERSION, ...brokerArgs(dataDir)], { stdio: "ignore", windowsHide: true });
  const exited = new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
  t.after(async () => {
    await endChild(child);
    iso.cleanup();
  });
  const info = await waitFor(() => readDaemonInfo(dataDir), 10_000, "term daemon.json");
  assert.equal(await stopDaemon(dataDir), true);
  assert.equal((await exited).signal, "SIGKILL", "ended by SIGKILL after it ignored SIGTERM");
  await waitForEnd(info.pid);
  assert.equal(fs.existsSync(path.join(dataDir, "daemon.json")), false);
});

test("ensureDaemon never kills an unrelated live pid recorded in daemon.json and starts a real daemon", async (t) => {
  const iso = isolatedEnv();
  const dataDir = iso.dirs.brokerData;
  const script = path.join(iso.dirs.root, "decoy-mute.mjs");
  fs.writeFileSync(script, MUTE_DAEMON);
  const decoy = spawn(process.execPath, [script, dataDir], { stdio: "ignore", windowsHide: true });
  t.after(async () => {
    await endChild(decoy);
    killIfOwn(readDaemonInfo(dataDir)?.pid, dataDir);
    iso.cleanup();
  });
  const oldInfo = await waitFor(() => readDaemonInfo(dataDir), 10_000, "decoy daemon.json");
  const fresh = await ensureDaemon(iso.dirs.brokerHome, dataDir, BIN);
  assert.equal(isPidAlive(oldInfo.pid), true, "the unrelated process was killed");
  assert.notEqual(fresh.pid, oldInfo.pid);
  assert.equal(isPidAlive(fresh.pid), true);
  assert.equal(await stopDaemon(dataDir), true);
});

test("stopDaemon stops a healthy daemon through /admin/shutdown even when its identity cannot be queried", async (t) => {
  const iso = isolatedEnv();
  const dataDir = iso.dirs.brokerData;
  t.after(() => {
    killIfOwn(readDaemonInfo(dataDir)?.pid, dataDir);
    iso.cleanup();
  });
  // Start it through the CLI, not in this process: on POSIX a daemon whose parent is
  // blocked in spawnSync stays a zombie after it exits, and still looks alive.
  const started = runNode(BIN, ["status"], { env: iso.env, timeoutMs: 30_000 });
  assert.equal(started.status, 0, started.stderr);
  const info = readDaemonInfo(dataDir);
  assert.ok(isPidAlive(info?.pid), "the CLI started a daemon");
  const emptyBin = path.join(iso.dirs.root, "empty-bin");
  fs.mkdirSync(emptyBin);
  const harness = path.join(iso.dirs.root, "stop-harness.mjs");
  fs.writeFileSync(
    harness,
    `
import { stopDaemon } from ${JSON.stringify(LIFECYCLE_URL)};
try {
  console.log(String(await stopDaemon(process.argv[2])));
} catch (err) {
  console.error(err.message);
  process.exit(2);
}
`
  );
  const res = runNode(harness, [dataDir], { env: envWithoutTools(iso.env, emptyBin), timeoutMs: 30_000 });
  assert.equal(res.timedOut, false);
  assert.equal(res.status, 0, `a healthy daemon must stop without an identity query: ${res.stderr}`);
  assert.equal(res.stdout.trim(), "true");
  await waitFor(() => !isPidAlive(info.pid), 10_000, "the daemon to exit");
  assert.equal(readDaemonInfo(dataDir), null);
});

test("ensureDaemon refuses to spawn when it cannot confirm what the hung pid is", async (t) => {
  const iso = isolatedEnv();
  const dataDir = iso.dirs.brokerData;
  const script = path.join(iso.dirs.root, "mute-daemon.mjs");
  fs.writeFileSync(script, MUTE_DAEMON);
  const hung = spawn(process.execPath, [script, dataDir, ...brokerArgs(dataDir)], { stdio: "ignore", windowsHide: true });
  t.after(async () => {
    await endChild(hung);
    iso.cleanup();
  });
  const oldInfo = await waitFor(() => readDaemonInfo(dataDir), 10_000, "mute daemon.json");
  const emptyBin = path.join(iso.dirs.root, "empty-bin");
  fs.mkdirSync(emptyBin);
  const harness = path.join(iso.dirs.root, "ensure-harness.mjs");
  fs.writeFileSync(
    harness,
    `
import { ensureDaemon } from ${JSON.stringify(LIFECYCLE_URL)};
try {
  await ensureDaemon(process.argv[2], process.argv[3], ${JSON.stringify(BIN)});
  console.log("spawned");
} catch (err) {
  console.error(err.message);
  process.exit(2);
}
`
  );
  const res = runNode(harness, [iso.dirs.brokerHome, dataDir], { env: envWithoutTools(iso.env, emptyBin), timeoutMs: 30_000 });
  assert.equal(res.timedOut, false);
  assert.equal(res.status, 2, `expected a refusal: ${res.stdout} ${res.stderr}`);
  assert.match(res.stderr, new RegExp(`${oldInfo.pid}`));
  assert.equal(isPidAlive(oldInfo.pid), true, "an unconfirmed pid was killed");
  assert.equal(readDaemonInfo(dataDir)?.pid, oldInfo.pid, "daemon.json was replaced by a second daemon");
});

const NOT_OK_DAEMON = FAKE_DAEMON.replace('JSON.stringify({ ok: true, version })', 'JSON.stringify({ ok: false, version })');

test("ensureDaemon does not drop daemon.json while a pid that answers ok:false is alive", async (t) => {
  const iso = isolatedEnv();
  const dataDir = iso.dirs.brokerData;
  const script = path.join(iso.dirs.root, "not-ok-daemon.mjs");
  fs.writeFileSync(script, NOT_OK_DAEMON);
  const sick = spawn(process.execPath, [script, dataDir, BROKER_VERSION, ...brokerArgs(dataDir)], { stdio: "ignore", windowsHide: true });
  t.after(async () => {
    await endChild(sick);
    killIfOwn(readDaemonInfo(dataDir)?.pid, dataDir);
    iso.cleanup();
  });
  const oldInfo = await waitFor(() => readDaemonInfo(dataDir), 10_000, "not-ok daemon.json");
  const fresh = await ensureDaemon(iso.dirs.brokerHome, dataDir, BIN);
  await waitForEnd(oldInfo.pid, "the end of the ok:false daemon whose daemon.json was dropped");
  assert.notEqual(fresh.pid, oldInfo.pid);
  assert.equal(isPidAlive(fresh.pid), true);
  assert.equal(await stopDaemon(dataDir), true);
});

const TREE_DAEMON = FAKE_DAEMON.replace(
  "setInterval",
  `import { spawn } from "node:child_process";
const kid = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", dataDir], { stdio: "ignore", windowsHide: true, detached: true });
fs.writeFileSync(path.join(dataDir, "child.pid"), String(kid.pid));
setInterval`
);

test("the win32 hard kill takes the daemon's child process down too", { skip: POSIX && "taskkill /T is win32-only; POSIX escalation signals the pid directly" }, async (t) => {
  const iso = isolatedEnv();
  const dataDir = iso.dirs.brokerData;
  const script = path.join(iso.dirs.root, "tree-daemon.mjs");
  fs.writeFileSync(script, TREE_DAEMON);
  const daemon = spawn(process.execPath, [script, dataDir, BROKER_VERSION, ...brokerArgs(dataDir)], { stdio: "ignore", windowsHide: true });
  let kidPid;
  t.after(async () => {
    await endChild(daemon);
    killIfOwn(kidPid, dataDir);
    iso.cleanup();
  });
  const info = await waitFor(() => readDaemonInfo(dataDir), 10_000, "tree daemon.json");
  kidPid = Number(await waitFor(() => {
    try {
      return fs.readFileSync(path.join(dataDir, "child.pid"), "utf8");
    } catch {
      return null;
    }
  }, 10_000, "child.pid"));
  assert.ok(isPidAlive(kidPid));
  assert.equal(await stopDaemon(dataDir), true);
  await waitForEnd(info.pid);
  await waitFor(() => !isPidAlive(kidPid), 10_000, "the daemon's child to die with it");
});

test("stopDaemon and ensureDaemon never kill the broker daemon of another data dir that reused the recorded pid", async (t) => {
  const isoA = isolatedEnv();
  const isoB = isolatedEnv();
  const dataA = isoA.dirs.brokerData;
  const dataB = isoB.dirs.brokerData;
  t.after(() => {
    killIfOwn(readDaemonInfo(dataB)?.pid, dataB);
    killIfOwn(readDaemonInfo(dataA)?.pid, dataA);
    isoA.cleanup();
    isoB.cleanup();
  });
  const started = runNode(BIN, ["status"], { env: isoB.env, timeoutMs: 30_000 });
  assert.equal(started.status, 0, started.stderr);
  const infoB = readDaemonInfo(dataB);
  assert.ok(isPidAlive(infoB?.pid), "the CLI started daemon B");
  const staleA = { pid: infoB.pid, port: 1, token: "dead-token", version: BROKER_VERSION };
  fs.mkdirSync(dataA, { recursive: true });
  fs.writeFileSync(path.join(dataA, "daemon.json"), JSON.stringify(staleA));

  assert.equal(await stopDaemon(dataA), false);
  assert.equal(isPidAlive(infoB.pid), true, "stopDaemon(A) killed the daemon of data dir B");
  assert.equal(readDaemonInfo(dataA), null, "A's stale daemon.json was kept");

  fs.writeFileSync(path.join(dataA, "daemon.json"), JSON.stringify(staleA));
  const freshA = await ensureDaemon(isoA.dirs.brokerHome, dataA, BIN);
  assert.equal(isPidAlive(infoB.pid), true, "ensureDaemon(A) killed the daemon of data dir B");
  assert.notEqual(freshA.pid, infoB.pid);
  assert.equal(isPidAlive(freshA.pid), true, "A's own daemon is running");
  assert.equal(readDaemonInfo(dataB)?.pid, infoB.pid, "B's daemon.json is untouched");
  assert.equal(await stopDaemon(dataA), true);
  assert.equal(isPidAlive(infoB.pid), true, "stopping A's daemon left B running");
});

test("a broker daemon whose --data-dir only starts with this data dir counts as another daemon", async (t) => {
  const iso = isolatedEnv();
  const dataDir = iso.dirs.brokerData;
  const script = path.join(iso.dirs.root, "prefix-daemon.mjs");
  fs.writeFileSync(script, MUTE_DAEMON);
  const decoy = spawn(process.execPath, [script, dataDir, BIN, "daemon", "--data-dir", `${path.resolve(dataDir)}2`], {
    stdio: "ignore",
    windowsHide: true,
  });
  t.after(async () => {
    await endChild(decoy);
    killIfOwn(readDaemonInfo(dataDir)?.pid, dataDir);
    iso.cleanup();
  });
  const oldInfo = await waitFor(() => readDaemonInfo(dataDir), 10_000, "prefix daemon.json");
  const fresh = await ensureDaemon(iso.dirs.brokerHome, dataDir, BIN);
  assert.equal(isPidAlive(oldInfo.pid), true, "the daemon of the prefix-sharing data dir was killed");
  assert.notEqual(fresh.pid, oldInfo.pid);
  assert.equal(isPidAlive(fresh.pid), true);
  assert.equal(await stopDaemon(dataDir), true);
});

// Without a UTF-8 locale ps replaces characters outside ASCII: the daemon must be recognized all the same (AGYSWM-261).
if (POSIX) process.env.LC_ALL = "C";

/** Start a daemon that never answers in the new folder `name`; its command line names the folder `owner`, or none when `oldVersion` is set. `joined` writes --data-dir=<dir>, `quoted` --data-dir="<dir>" as a Windows shell passes it on. */
async function startMuteDaemonIn(t, name, { owner = name, oldVersion = false, joined = false, quoted = false, source = MUTE_DAEMON } = {}) {
  const iso = isolatedEnv();
  const dataDir = path.join(iso.dirs.root, name);
  fs.mkdirSync(dataDir, { recursive: true });
  const script = path.join(iso.dirs.root, "mute-daemon.mjs");
  fs.writeFileSync(script, source);
  const folder = path.join(iso.dirs.root, owner);
  const args = joined ? [BIN, "daemon", `--data-dir=${folder}`] : brokerArgs(folder).slice(0, oldVersion ? 2 : undefined);
  const child = quoted
    ? spawn(process.execPath, [`"${script}" "${dataDir}" "${BIN}" daemon --data-dir="${folder}"`], {
        argv0: `"${process.execPath}"`,
        stdio: "ignore",
        windowsHide: true,
        windowsVerbatimArguments: true,
      })
    : spawn(process.execPath, [script, dataDir, ...args], { stdio: "ignore", windowsHide: true });
  t.after(async () => {
    await endChild(child);
    killIfOwn(readDaemonInfo(dataDir)?.pid, iso.dirs.root);
    iso.cleanup();
  });
  const info = await waitFor(() => readDaemonInfo(dataDir), 10_000, "mute daemon.json");
  assert.equal(info.pid, child.pid);
  return { iso, dataDir, child };
}

// "é" is in the usual console code pages of Western Windows, "日本" is not.
const ACCENTED = ["José", "日本"];

for (const name of ACCENTED) {
  test(`ensureDaemon ends the hung daemon it replaces in the folder ${name}`, async (t) => {
    const { iso, dataDir, child } = await startMuteDaemonIn(t, name);
    const fresh = await ensureDaemon(iso.dirs.brokerHome, dataDir, BIN);
    await waitFor(() => !isRunning(child), 5000, "the hung daemon to exit");
    assert.notEqual(fresh.pid, child.pid);
    assert.equal(await stopDaemon(dataDir), true);
  });
}

const onlyOnLinux = { skip: process.platform !== "linux" && "only Linux has /proc/<pid>/cmdline" };

function denyRead(code) {
  throw Object.assign(new Error(code), { code });
}

// At the same time: each stop waits some seconds for its daemon.
test("stop with a process that does not answer or is not confirmed", { concurrency: 8 }, async (t) => {
  const readFileSync = fs.readFileSync;
  const commandLines = new Map();
  t.mock.method(fs, "readFileSync", (file, ...rest) => (commandLines.has(file) ? commandLines.get(file)() : readFileSync(file, ...rest)));
  const mockCommandLine = (pid, answer) => commandLines.set(`/proc/${pid}/cmdline`, answer);

  const assertEnded = async ({ dataDir, child }) => {
    await waitFor(() => !isRunning(child), 5000, "the hung daemon to exit");
    assert.equal(readDaemonInfo(dataDir), null, "daemon.json was kept");
  };
  const assertStale = ({ dataDir, child }) => {
    assert.equal(isRunning(child), true, "the process of another program was ended");
    assert.equal(readDaemonInfo(dataDir), null, "the stale daemon.json was kept");
  };
  const assertLeft = ({ dataDir, child }) => {
    assert.equal(isRunning(child), true, "an unconfirmed process was ended");
    assert.equal(readDaemonInfo(dataDir)?.pid, child.pid, "daemon.json of an unconfirmed process was dropped");
  };

  const runs = ["data", ...ACCENTED].flatMap((name) => [
    t.test(`stopDaemon ends the hung daemon of the folder ${name}`, async (t) => {
      const daemon = await startMuteDaemonIn(t, name);
      assert.equal(await stopDaemon(daemon.dataDir), true);
      await assertEnded(daemon);
    }),
    t.test(`ignis-broker stop without a console ends the hung daemon of the folder ${name}`, async (t) => {
      const daemon = await startMuteDaemonIn(t, name);
      // Detached: on Windows this process has no console, like the daemon.
      const res = await runAsync([BIN, "stop"], { env: { ...daemon.iso.env, IGNIS_BROKER_DATA: daemon.dataDir }, detached: true });
      assert.equal(res.status, 0, res.stderr);
      assert.match(res.stdout, /daemon stopped/);
      await assertEnded(daemon);
    }),
  ]);

  runs.push(
    t.test("stopDaemon matches its own daemon when the data dir has a trailing separator", async (t) => {
      const daemon = await startMuteDaemonIn(t, "data");
      assert.equal(await stopDaemon(daemon.dataDir + path.sep), true);
      await assertEnded(daemon);
    }),
    t.test("a daemon of an old version that obeys the shutdown request is stopped", async (t) => {
      const daemon = await startMuteDaemonIn(t, "data", { oldVersion: true, source: OBEDIENT_MUTE_DAEMON });
      assert.equal(await stopDaemon(daemon.dataDir), true);
      await assertEnded(daemon);
    })
  );

  for (const [name, options, skip] of [
    ["data", { joined: true }, false],
    ["data dir", { joined: true }, false],
    ["日本", { joined: true }, false],
    ["data dir", { quoted: true }, POSIX && "only Windows passes the quotes on"],
  ]) {
    runs.push(
      t.test(`stopDaemon ends the hung daemon of the folder ${name} started with ${JSON.stringify(options)}`, { skip }, async (t) => {
        const daemon = await startMuteDaemonIn(t, name, options);
        assert.equal(await stopDaemon(daemon.dataDir), true);
        await assertEnded(daemon);
      })
    );
  }
  runs.push(
    t.test("a daemon started with --data-dir=<another folder> is not taken for the one of this folder", async (t) => {
      const daemon = await startMuteDaemonIn(t, "data", { owner: "data2", joined: true });
      assert.equal(await stopDaemon(daemon.dataDir), false);
      assertStale(daemon);
    })
  );

  for (const [name, owner, skip] of [
    ["日本", "日木", false],
    ["data", "data's", false],
    ["data", 'data"x', !POSIX && "Windows allows no double quote in a name"],
    ["a/b", "a\\b", !POSIX && "on Windows both name the same folder"],
    ["data", "data -x", process.platform === "darwin" && "ps does not separate the arguments"],
  ]) {
    runs.push(
      t.test(`a daemon of the folder ${owner} is not taken for the one of ${name}`, { skip }, async (t) => {
        const daemon = await startMuteDaemonIn(t, name, { owner });
        assert.equal(await stopDaemon(daemon.dataDir), false);
        assertStale(daemon);
      })
    );
  }

  runs.push(
    t.test("stopDaemon fails and names the pid when /proc cannot be read", onlyOnLinux, async (t) => {
      const daemon = await startMuteDaemonIn(t, "data");
      mockCommandLine(daemon.child.pid, () => denyRead("EACCES"));
      await assert.rejects(stopDaemon(daemon.dataDir), new RegExp(`cannot confirm that pid ${daemon.child.pid} `));
      assertLeft(daemon);
    }),
    t.test("a daemon that ends while its command line is read counts as stopped", onlyOnLinux, async (t) => {
      const daemon = await startMuteDaemonIn(t, "data");
      mockCommandLine(daemon.child.pid, () => {
        const { kill } = process;
        kill.call(process, daemon.child.pid, "SIGKILL");
        // The number stays taken until the event loop has collected the child.
        t.mock.method(process, "kill", (pid, signal) => (pid === daemon.child.pid ? denyRead("ESRCH") : kill.call(process, pid, signal)));
        denyRead("ENOENT");
      });
      assert.equal(await stopDaemon(daemon.dataDir), true);
      await assertEnded(daemon);
    }),
    t.test("a process with an empty command line counts as another program", onlyOnLinux, async (t) => {
      const daemon = await startMuteDaemonIn(t, "data");
      mockCommandLine(daemon.child.pid, () => "");
      assert.equal(await stopDaemon(daemon.dataDir), false);
      assertStale(daemon);
    }),
    t.test("ignis-broker stop fails, names the pid and gives the whole path when it cannot read what the process is", async (t) => {
      const daemon = await startMuteDaemonIn(t, "data");
      const emptyBin = path.join(daemon.iso.dirs.root, "empty-bin");
      fs.mkdirSync(emptyBin);
      const env = { ...envWithoutTools(daemon.iso.env, emptyBin), IGNIS_BROKER_DATA: "data" };
      const res = await runAsync([BIN, "stop"], { env, cwd: daemon.iso.dirs.root });
      assert.equal(res.status, 1, res.stdout);
      assert.match(res.stderr, new RegExp(`cannot confirm that pid ${daemon.child.pid} `));
      const files = [daemon.dataDir, fs.realpathSync(daemon.dataDir)].map((dir) => path.join(dir, "daemon.json"));
      assert.ok(files.some((file) => res.stderr.includes(file)), res.stderr);
      assertLeft(daemon);
    }),
    t.test("ignis-broker stop says that nothing ran when daemon.json names another program or no process", async (t) => {
      const daemon = await startMuteDaemonIn(t, "data", { owner: "other" });
      for (const pid of [daemon.child.pid, DEAD_PID]) {
        fs.writeFileSync(path.join(daemon.dataDir, "daemon.json"), JSON.stringify({ pid, port: 1, token: "old-token", version: BROKER_VERSION }));
        const res = await runAsync([BIN, "stop"], { env: { ...daemon.iso.env, IGNIS_BROKER_DATA: daemon.dataDir } });
        assert.equal(res.status, 0, res.stderr);
        assert.match(res.stdout, /was not running/);
        assertStale(daemon);
      }
    })
  );
  runs.push(
    t.test("stopDaemon never kills a pid that answers health but is not a broker daemon", async (t) => {
      const iso = isolatedEnv();
      const dataDir = iso.dirs.brokerData;
      const script = path.join(iso.dirs.root, "decoy-daemon.mjs");
      fs.writeFileSync(script, FAKE_DAEMON);
      const decoy = spawn(process.execPath, [script, dataDir, BROKER_VERSION], { stdio: "ignore", windowsHide: true });
      t.after(async () => {
        await endChild(decoy);
        iso.cleanup();
      });
      const info = await waitFor(() => readDaemonInfo(dataDir), 10_000, "decoy daemon.json");
      assert.equal(await stopDaemon(dataDir), false);
      assert.equal(isPidAlive(info.pid), true, "the unrelated process is still running");
      assert.equal(fs.existsSync(path.join(dataDir, "daemon.json")), false, "the stale daemon.json was removed");
    }),
    t.test("stopDaemon never kills an unrelated pid that does not answer health and drops the stale daemon.json", async (t) => {
      const iso = isolatedEnv();
      const dataDir = iso.dirs.brokerData;
      const script = path.join(iso.dirs.root, "decoy-mute.mjs");
      fs.writeFileSync(script, MUTE_DAEMON);
      const decoy = spawn(process.execPath, [script, dataDir], { stdio: "ignore", windowsHide: true });
      t.after(async () => {
        await endChild(decoy);
        iso.cleanup();
      });
      const info = await waitFor(() => readDaemonInfo(dataDir), 10_000, "decoy daemon.json");
      assert.equal(await stopDaemon(dataDir), false);
      assert.equal(isPidAlive(info.pid), true, "the unrelated process is still running");
      assert.equal(fs.existsSync(path.join(dataDir, "daemon.json")), false, "the stale daemon.json was removed");
    }),
    t.test("a broker command line without --data-dir is never killed and never replaced", async (t) => {
      const iso = isolatedEnv();
      const dataDir = iso.dirs.brokerData;
      const script = path.join(iso.dirs.root, "old-daemon.mjs");
      fs.writeFileSync(script, MUTE_DAEMON);
      const old = spawn(process.execPath, [script, dataDir, BIN, "daemon"], { stdio: "ignore", windowsHide: true });
      t.after(async () => {
        await endChild(old);
        killIfOwn(readDaemonInfo(dataDir)?.pid, dataDir);
        iso.cleanup();
      });
      const oldInfo = await waitFor(() => readDaemonInfo(dataDir), 10_000, "old daemon.json");
      await assert.rejects(ensureDaemon(iso.dirs.brokerHome, dataDir, BIN), new RegExp(`cannot confirm that pid ${oldInfo.pid} `));
      assert.equal(isPidAlive(oldInfo.pid), true, "an unconfirmable daemon was killed");
      assert.equal(readDaemonInfo(dataDir)?.pid, oldInfo.pid, "daemon.json was replaced by a second daemon");
      await assert.rejects(stopDaemon(dataDir), (err) => {
        assert.match(err.message, new RegExp(`cannot confirm that pid ${oldInfo.pid} `));
        assert.ok(err.message.includes(path.join(dataDir, "daemon.json")), `the message does not say what to do: ${err.message}`);
        return true;
      });
      assert.equal(isPidAlive(oldInfo.pid), true);
      assert.equal(readDaemonInfo(dataDir)?.pid, oldInfo.pid, "stopDaemon dropped the daemon.json of an unconfirmable daemon");
    }),
    t.test("a data dir with spaces is matched", async (t) => {
      const iso = isolatedEnv();
      const dataDir = path.join(iso.dirs.root, "data dir with spaces");
      fs.mkdirSync(dataDir, { recursive: true });
      const script = path.join(iso.dirs.root, "spaced-daemon.mjs");
      fs.writeFileSync(script, FAKE_DAEMON);
      const child = spawn(process.execPath, [script, dataDir, BROKER_VERSION, ...brokerArgs(dataDir)], { stdio: "ignore", windowsHide: true });
      t.after(async () => {
        await endChild(child);
        iso.cleanup();
      });
      const info = await waitFor(() => readDaemonInfo(dataDir), 10_000, "spaced daemon.json");
      assert.equal(await stopDaemon(dataDir), true);
      await waitForEnd(info.pid, "the end of the daemon of a data dir with spaces");
    })
  );
  await Promise.all(runs);
});

const LOCK_TIMED_OUT = /timed out acquiring ignis-broker daemon lock/;
const DEAD_PID = 999_999_999;

function mkLock(t) {
  const root = mkTemp("ignis-life-marker-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return { root, lockPath: path.join(root, "daemon.lock") };
}

function lockContent(pid, ts = Date.now()) {
  return JSON.stringify({ pid, ts, nonce: crypto.randomBytes(8).toString("hex") });
}

function markerPath(lockPath, content, n = 0) {
  return `${lockPath}.evict-${crypto.createHash("sha256").update(content).digest("hex").slice(0, 16)}-${n}`;
}

function age(file, ms) {
  const at = new Date(Date.now() - ms);
  fs.utimesSync(file, at, at);
}

test("a waiter that read a stale lock never touches the lock a third process acquired meanwhile", async (t) => {
  const { root, lockPath } = mkLock(t);
  const stale = lockContent(DEAD_PID);
  const live = lockContent(process.pid);
  fs.writeFileSync(lockPath, stale);
  const readFileSync = fs.readFileSync;
  const seen = [];
  t.mock.method(fs, "readFileSync", (file, ...rest) => {
    if (seen.length > 0) {
      seen.push(fs.existsSync(lockPath));
      return readFileSync(file, ...rest);
    }
    const raw = readFileSync(file, ...rest);
    fs.writeFileSync(lockPath, live);
    seen.push(true);
    return raw;
  });
  await assert.rejects(acquireLock(lockPath, 200), LOCK_TIMED_OUT);
  t.mock.restoreAll();
  assert.ok(seen.length > 1, "the waiter read the lock again");
  assert.equal(seen.includes(false), false, "the new lock was moved away from its path");
  assert.equal(fs.readFileSync(lockPath, "utf8"), live);
  assert.deepEqual(fs.readdirSync(root), ["daemon.lock"]);
});

test("a waiter waits while a young marker claims the stale lock and takes over once the marker is old", async (t) => {
  const { root, lockPath } = mkLock(t);
  const stale = lockContent(DEAD_PID);
  fs.writeFileSync(lockPath, stale);
  fs.writeFileSync(markerPath(lockPath, stale), "");
  await assert.rejects(acquireLock(lockPath, 200), LOCK_TIMED_OUT);
  assert.equal(fs.readFileSync(lockPath, "utf8"), stale);

  age(markerPath(lockPath, stale), 11_000);
  fs.writeFileSync(markerPath(lockPath, stale, 1), "");
  await assert.rejects(acquireLock(lockPath, 200), LOCK_TIMED_OUT);
  assert.equal(fs.readFileSync(lockPath, "utf8"), stale);

  age(markerPath(lockPath, stale, 1), 11_000);
  const release = await acquireLock(lockPath, 2000);
  assert.deepEqual(fs.readdirSync(root), ["daemon.lock"], "a marker was left behind");
  release();
  assert.deepEqual(fs.readdirSync(root), []);
});

test("release leaves the lock to a process that holds a young marker of it", async (t) => {
  const { root, lockPath } = mkLock(t);
  const release = await acquireLock(lockPath, 2000);
  const content = fs.readFileSync(lockPath, "utf8");
  const marker = markerPath(lockPath, content);
  fs.writeFileSync(marker, "");
  release();
  assert.equal(fs.existsSync(lockPath) && fs.readFileSync(lockPath, "utf8"), content);
  age(marker, 11_000);
  release();
  assert.deepEqual(fs.readdirSync(root), []);
});

test("an empty lock file is evicted only when it is older than the stale limit", async (t) => {
  const { root, lockPath } = mkLock(t);
  fs.writeFileSync(lockPath, "");
  await assert.rejects(acquireLock(lockPath, 200), LOCK_TIMED_OUT);
  assert.equal(fs.readFileSync(lockPath, "utf8"), "");
  age(lockPath, 10 * 60_000);
  const release = await acquireLock(lockPath, 2000);
  release();
  assert.deepEqual(fs.readdirSync(root), []);
});

test("an old empty lock replaced by a fresh empty one is not evicted", async (t) => {
  const { root, lockPath } = mkLock(t);
  fs.writeFileSync(lockPath, "");
  age(lockPath, 10 * 60_000);
  const openSync = fs.openSync;
  let replaced = false;
  t.mock.method(fs, "openSync", (file, ...rest) => {
    const fd = openSync(file, ...rest);
    if (!replaced && String(file) === markerPath(lockPath, "")) {
      replaced = true;
      age(lockPath, 0);
    }
    return fd;
  });
  await assert.rejects(acquireLock(lockPath, 200), LOCK_TIMED_OUT);
  t.mock.restoreAll();
  assert.equal(replaced, true);
  assert.deepEqual(fs.readdirSync(root), ["daemon.lock"]);
});

function denySignals(t, pid) {
  const original = process.kill;
  t.mock.method(process, "kill", (target, signal) => {
    if (target !== pid) return original.call(process, target, signal);
    throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
  });
}

test("a fresh lock of a live process that may not be signalled is not taken, and an old one is", async (t) => {
  const { root, lockPath } = mkLock(t);
  denySignals(t, DEAD_PID);
  const fresh = lockContent(DEAD_PID);
  fs.writeFileSync(lockPath, fresh);
  await assert.rejects(acquireLock(lockPath, 200), LOCK_TIMED_OUT);
  assert.equal(fs.readFileSync(lockPath, "utf8"), fresh);

  fs.writeFileSync(lockPath, lockContent(DEAD_PID, Date.now() - 10 * 60_000));
  const release = await acquireLock(lockPath, 2000);
  release();
  assert.deepEqual(fs.readdirSync(root), []);
});

const ROUND_RACER = `
import fs from "node:fs";
import path from "node:path";
import { acquireLock } from ${JSON.stringify(LIFECYCLE_URL)};
const [root, start, rounds, period] = [process.argv[2], ...process.argv.slice(3).map(Number)];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
for (let k = 0; k < rounds; k += 1) {
  const at = start + k * period;
  await sleep(Math.max(0, at - Date.now() - 10));
  while (Date.now() < at);
  const dir = path.join(root, String(k));
  const release = await acquireLock(path.join(dir, "daemon.lock"), 10_000);
  const held = path.join(dir, "held");
  try {
    fs.writeFileSync(held, "", { flag: "wx" });
  } catch {
    console.error("overlap in round " + k);
    process.exit(3);
  }
  await sleep(5);
  fs.rmSync(held);
  release();
}
`;

function runAsync(args, { env, cwd, input, detached = false, timeoutMs = 40_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { env, cwd, stdio: ["pipe", "pipe", "pipe"], detached, windowsHide: true, timeout: timeoutMs });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
    child.stdin.end(input ?? "");
  });
}

test("several waiters of a stale lock hold it one at a time in every round", async (t) => {
  const { root } = mkLock(t);
  const rounds = 25;
  for (let k = 0; k < rounds; k += 1) {
    fs.mkdirSync(path.join(root, String(k)));
    fs.writeFileSync(path.join(root, String(k), "daemon.lock"), lockContent(DEAD_PID));
  }
  const racer = path.join(root, "round-racer.mjs");
  fs.writeFileSync(racer, ROUND_RACER);
  const start = String(Date.now() + 500);
  const results = await Promise.all(Array.from({ length: 3 }, () => runAsync([racer, root, start, String(rounds), "60"])));
  for (const res of results) assert.equal(res.status, 0, res.stderr);
  for (let k = 0; k < rounds; k += 1) assert.deepEqual(fs.readdirSync(path.join(root, String(k))), []);
});

function startSlowDaemon(t) {
  const iso = isolatedEnv();
  const dataDir = iso.dirs.brokerData;
  const script = path.join(iso.dirs.root, "slow-daemon.mjs");
  const marker = path.join(iso.dirs.root, "cleaned.txt");
  fs.writeFileSync(script, SLOW_DAEMON);
  const child = spawn(process.execPath, [script, dataDir, marker, ...brokerArgs(dataDir)], { stdio: "ignore", windowsHide: true });
  t.after(async () => {
    await endChild(child);
    killIfOwn(readDaemonInfo(dataDir)?.pid, dataDir);
    iso.cleanup();
  });
  return { iso, dataDir, marker, child };
}

test("a daemon started while a stop is waiting starts after the stop and stays registered", async (t) => {
  const { iso, dataDir, marker, child } = startSlowDaemon(t);
  await waitFor(() => readDaemonInfo(dataDir), 10_000, "slow daemon.json");
  const stopping = stopDaemon(dataDir);
  await waitFor(() => fs.existsSync(`${marker}.stopping`), 10_000, "the shutdown request");
  const started = await runAsync([BIN, "status"], { env: iso.env });
  assert.equal(await stopping, true);
  assert.equal(started.status, 0, started.stderr);
  assert.equal(fs.existsSync(marker), true, "the second client killed the daemon that the stop was waiting for");
  const fresh = readDaemonInfo(dataDir);
  assert.ok(isPidAlive(fresh?.pid), "the new daemon is registered and alive");
  assert.notEqual(fresh.pid, child.pid);
  assert.equal(await stopDaemon(dataDir), true);
});

test("stopDaemon keeps a registration another daemon wrote while it was stopping", async (t) => {
  const { dataDir, marker } = startSlowDaemon(t);
  await waitFor(() => readDaemonInfo(dataDir), 10_000, "slow daemon.json");
  const stopping = stopDaemon(dataDir);
  await waitFor(() => fs.existsSync(`${marker}.stopping`), 10_000, "the shutdown request");
  const other = { pid: DEAD_PID, port: 1, token: "other-token", version: BROKER_VERSION };
  fs.writeFileSync(path.join(dataDir, "daemon.json"), JSON.stringify(other));
  assert.equal(await stopping, true);
  assert.deepEqual(readDaemonInfo(dataDir), other);
});

test("stopDaemon waits for a start in progress and then stops the daemon it registered", async (t) => {
  const iso = isolatedEnv();
  const dataDir = iso.dirs.brokerData;
  let child;
  t.after(async () => {
    await endChild(child);
    iso.cleanup();
  });
  const release = await acquireLock(path.join(dataDir, "daemon.lock"));
  const stopping = stopDaemon(dataDir);
  child = startFakeDaemon(iso.dirs.root, dataDir, BROKER_VERSION);
  await waitFor(() => readDaemonInfo(dataDir), 10_000, "fake daemon.json");
  release();
  assert.equal(await stopping, true);
  await waitForEnd(child.pid);
  assert.deepEqual(fs.readdirSync(dataDir), []);
});

test("stop without a broker and without a data folder reports it and creates nothing", (t) => {
  const iso = isolatedEnv();
  t.after(() => iso.cleanup());
  const home = path.join(iso.dirs.root, "no-home");
  const data = path.join(iso.dirs.root, "no-data");
  const res = runNode(BIN, ["stop"], { env: { ...iso.env, IGNIS_BROKER_HOME: home, IGNIS_BROKER_DATA: data } });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /was not running/);
  assert.equal(fs.existsSync(home), false);
  assert.equal(fs.existsSync(data), false);
});

function assertNewerMessage(message) {
  assert.match(message, /99\.0\.0/);
  assert.ok(message.includes(BROKER_VERSION), message);
  assert.match(message, /restart the session/);
  assert.match(message, /update ignis-swarm/);
}

function assertLeftRunning(dataDir, pid, registration) {
  assert.equal(isPidAlive(pid), true, "the newer daemon was stopped");
  assert.equal(fs.readFileSync(path.join(dataDir, "daemon.json"), "utf8"), registration);
  assert.deepEqual(fs.readdirSync(dataDir), ["daemon.json"]);
}

function isolatedNewer(t) {
  const iso = isolatedEnv();
  const dataDir = iso.dirs.brokerData;
  let child;
  t.after(async () => {
    await endChild(child);
    killIfOwn(readDaemonInfo(dataDir)?.pid, dataDir);
    iso.cleanup();
  });
  const start = async () => {
    child = startFakeDaemon(iso.dirs.root, dataDir, "99.0.0");
    await waitFor(() => readDaemonInfo(dataDir), 10_000, "newer daemon.json");
    return { pid: child.pid, registration: fs.readFileSync(path.join(dataDir, "daemon.json"), "utf8") };
  };
  return { iso, dataDir, start };
}

test("ensureDaemon leaves a healthy daemon of a newer major version running and says what to do", async (t) => {
  const { iso, dataDir, start } = isolatedNewer(t);
  const { pid, registration } = await start();
  await assert.rejects(ensureDaemon(iso.dirs.brokerHome, dataDir, BIN), (err) => {
    assertNewerMessage(err.message);
    return true;
  });
  assertLeftRunning(dataDir, pid, registration);
});

test("ensureDaemon leaves a newer daemon that registered while it waited for the lock", async (t) => {
  const { iso, dataDir, start } = isolatedNewer(t);
  const release = await acquireLock(path.join(dataDir, "daemon.lock"));
  const outcome = ensureDaemon(iso.dirs.brokerHome, dataDir, BIN).then(
    () => "",
    (err) => err.message
  );
  const { pid, registration } = await start();
  release();
  assertNewerMessage(await outcome);
  assertLeftRunning(dataDir, pid, registration);
});

test("the MCP bridge and both CLIs report a newer daemon once and leave it running", async (t) => {
  const { iso, dataDir, start } = isolatedNewer(t);
  const { pid, registration } = await start();
  const workers = path.join(path.dirname(BIN), "ignis-workers.mjs");
  const request = JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/list" });
  const [bridge, broker, pool] = await Promise.all([
    runAsync([BIN, "mcp-bridge"], { env: iso.env, input: `${request}\n` }),
    runAsync([BIN, "status"], { env: iso.env }),
    runAsync([workers, "status"], { env: iso.env }),
  ]);
  const replies = bridge.stdout.trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(replies.length, 1);
  assert.equal(replies[0].id, 7);
  assertNewerMessage(replies[0].error?.message ?? "");
  for (const cli of [broker, pool]) {
    assert.equal(cli.status, 1, cli.stdout);
    assert.match(cli.stderr, /^error: /);
    assertNewerMessage(cli.stderr);
  }
  assertLeftRunning(dataDir, pid, registration);
});

const WINDOWS_ONLY = { skip: POSIX && "only Windows answers EPERM for a file that is being deleted" };

function denyLock(t, lockPath, times) {
  const openSync = fs.openSync;
  let left = times;
  t.mock.method(fs, "openSync", (file, ...rest) => {
    if (file !== lockPath || left === 0) return openSync(file, ...rest);
    left -= 1;
    throw Object.assign(new Error("EPERM: operation not permitted, open"), { code: "EPERM" });
  });
}

test("acquireLock waits while Windows still deletes the previous lock file", WINDOWS_ONLY, async (t) => {
  const { root, lockPath } = mkLock(t);
  denyLock(t, lockPath, 3);
  const release = await acquireLock(lockPath, 10_000);
  release();
  assert.deepEqual(fs.readdirSync(root), []);
});

test("acquireLock reports a folder that denies the lock instead of waiting for the whole timeout", WINDOWS_ONLY, async (t) => {
  const { lockPath } = mkLock(t);
  denyLock(t, lockPath, Infinity);
  await assert.rejects(acquireLock(lockPath, 15_000), { code: "EPERM" });
});

const REGISTERING_ENTRY = (version) => `
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
const dataDir = process.argv[4];
const file = path.join(dataDir, "daemon.json");
if (fs.existsSync(file)) fs.copyFileSync(file, path.join(path.dirname(process.argv[1]), "found.json"));
const server = http.createServer((req, res) => {
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify({ ok: true, version: ${JSON.stringify(version)} }));
});
server.listen(0, "127.0.0.1", () => {
  const info = { pid: process.pid, port: server.address().port, token: "fake-token", version: ${JSON.stringify(version)} };
  fs.writeFileSync(file, JSON.stringify(info));
});
setInterval(() => {}, 1000);
`;

function writeEntry(root, version) {
  const entry = path.join(root, "entry.mjs");
  fs.writeFileSync(entry, REGISTERING_ENTRY(version));
  return entry;
}

test("ensureDaemon reports a newer version at once when the daemon it started is newer", async (t) => {
  const { iso, dataDir } = isolatedNewer(t);
  const entry = writeEntry(iso.dirs.root, "99.0.0");
  await assert.rejects(ensureDaemon(iso.dirs.brokerHome, dataDir, entry), (err) => {
    assertNewerMessage(err.message);
    return true;
  });
});

test("ensureDaemon keeps a registration another daemon wrote while it stopped the outdated one", async (t) => {
  const { iso, dataDir, marker } = startSlowDaemon(t);
  await waitFor(() => readDaemonInfo(dataDir), 10_000, "slow daemon.json");
  const entry = writeEntry(iso.dirs.root, BROKER_VERSION);
  const starting = ensureDaemon(iso.dirs.brokerHome, dataDir, entry);
  await waitFor(() => fs.existsSync(`${marker}.stopping`), 10_000, "the shutdown request");
  const other = JSON.stringify({ pid: DEAD_PID, port: 1, token: "other-token", version: BROKER_VERSION });
  fs.writeFileSync(path.join(dataDir, "daemon.json"), other);
  const info = await starting;
  assert.equal(fs.readFileSync(path.join(iso.dirs.root, "found.json"), "utf8"), other);
  assert.equal(info.version, BROKER_VERSION);
});

test("ensureDaemon starts a daemon when daemon.json names a pid that may not be signalled and health is silent", async (t) => {
  const { iso, dataDir } = isolatedNewer(t);
  denySignals(t, DEAD_PID);
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, "daemon.json"), JSON.stringify({ pid: DEAD_PID, port: 1, token: "old-token", version: BROKER_VERSION }));
  const info = await ensureDaemon(iso.dirs.brokerHome, dataDir, writeEntry(iso.dirs.root, BROKER_VERSION));
  assert.notEqual(info.pid, DEAD_PID);
  assert.equal(isPidAlive(info.pid), true);
});

const ZOMBIE_PARENT = `
import { spawn } from "node:child_process";
spawn(process.execPath, process.argv.slice(2), { stdio: "ignore", windowsHide: true });
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
`;

/** Start a daemon whose parent never collects it: once it has ended it stays as a zombie. */
async function startUncollectedDaemon(t, source) {
  const iso = isolatedEnv();
  const dataDir = iso.dirs.brokerData;
  const script = path.join(iso.dirs.root, "daemon.mjs");
  const parentScript = path.join(iso.dirs.root, "parent.mjs");
  fs.writeFileSync(script, source);
  fs.writeFileSync(parentScript, ZOMBIE_PARENT);
  const parent = spawn(process.execPath, [parentScript, script, dataDir, ...brokerArgs(dataDir)], { stdio: "ignore", windowsHide: true });
  let info;
  t.after(async () => {
    killIfOwn(info?.pid, dataDir);
    await endChild(parent);
    iso.cleanup();
  });
  info = await waitFor(() => readDaemonInfo(dataDir), 10_000, "daemon.json");
  return { dataDir, info };
}

const ZOMBIES = { skip: !POSIX && "Windows has no zombies" };

for (const [name, source] of [
  ["that stop has to kill", MUTE_DAEMON],
  ["that obeys the shutdown request", OBEDIENT_MUTE_DAEMON],
]) {
  test(`a daemon ${name} and that stays as a zombie counts as stopped`, ZOMBIES, async (t) => {
    const { dataDir, info } = await startUncollectedDaemon(t, source);
    assert.equal(await stopDaemon(dataDir), true);
    assert.equal(isPidAlive(info.pid), true, "the daemon was collected, so this test proves nothing");
    assert.equal(readDaemonInfo(dataDir), null, "daemon.json was kept");
  });
}

test("a daemon that was a zombie before the stop counts as not running", ZOMBIES, async (t) => {
  const { dataDir, info } = await startUncollectedDaemon(t, OBEDIENT_MUTE_DAEMON);
  await fetch(`http://127.0.0.1:${info.port}/admin/shutdown`, { method: "POST" }).catch(() => {});
  await waitFor(() => spawnSync("ps", ["-o", "state=", "-p", String(info.pid)], { encoding: "utf8", timeout: 5000, windowsHide: true }).stdout.trim().startsWith("Z"), 10_000, "the zombie");
  assert.equal(await stopDaemon(dataDir), false);
  assert.equal(readDaemonInfo(dataDir), null, "daemon.json was kept");
});

/** Start a real daemon in its own folder and copy that folder while it runs. */
function startCopiedDaemon(t) {
  const iso = isolatedEnv();
  const original = iso.dirs.brokerData;
  const copy = path.join(iso.dirs.root, "copy");
  t.after(async () => {
    try {
      for (const dir of [copy, original]) await stopDaemon(dir);
    } finally {
      iso.cleanup();
    }
  });
  const started = runNode(BIN, ["status"], { env: iso.env, timeoutMs: 30_000 });
  assert.equal(started.status, 0, started.stderr);
  const info = readDaemonInfo(original);
  fs.cpSync(original, copy, { recursive: true });
  assert.deepEqual(readDaemonInfo(copy), info);
  const assertOriginalAnswers = async () => {
    const health = await waitFor(() => probeHealth(info), 5000, "the answer of the daemon of the original folder");
    assert.equal(health.pid, info.pid);
    assert.deepEqual(readDaemonInfo(original), info);
  };
  return { iso, original, copy, info, assertOriginalAnswers };
}

test("stop in a copied data folder leaves the daemon of the original alone and clears the way for a new one", async (t) => {
  const { iso, original, copy, info, assertOriginalAnswers } = startCopiedDaemon(t);
  const env = { ...iso.env, IGNIS_BROKER_DATA: copy };
  const res = await runAsync([BIN, "stop"], { env });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /was not running/);
  assert.equal(readDaemonInfo(copy), null, "the stale daemon.json of the copy was kept");
  await assertOriginalAnswers();

  const started = await runAsync([BIN, "status"], { env });
  assert.equal(started.status, 0, started.stderr);
  assert.notEqual(readDaemonInfo(copy).pid, info.pid);
  assert.equal(await stopDaemon(copy), true);
  await assertOriginalAnswers();
  assert.equal(await stopDaemon(original), true);
});

test("ensureDaemon in a copied data folder starts its own daemon and leaves the one of the original alone", async (t) => {
  const { iso, copy, info, assertOriginalAnswers } = startCopiedDaemon(t);
  const fresh = await ensureDaemon(iso.dirs.brokerHome, copy, BIN);
  assert.notEqual(fresh.pid, info.pid);
  await assertOriginalAnswers();
  assert.equal(await stopDaemon(copy), true);
  await assertOriginalAnswers();
});

const OBEDIENT_OLD_DAEMON = FAKE_DAEMON.replace("(req, res) => {", '(req, res) => {\n  if (req.url === "/admin/shutdown") process.exit(0);').replace(
  "const [dataDir, version] = process.argv.slice(2);",
  'const [dataDir, version] = [process.argv[2], "0.0.1"];'
);

for (const [name, act] of [
  ["stopDaemon", async (iso, copy) => assert.equal(await stopDaemon(copy), false)],
  ["ensureDaemon", (iso, copy) => ensureDaemon(iso.dirs.brokerHome, copy, BIN)],
]) {
  test(`${name} in a copied data folder does not end a daemon of an old version that runs in the original`, async (t) => {
    const { iso, dataDir, child } = await startMuteDaemonIn(t, "broker-data", { source: OBEDIENT_OLD_DAEMON });
    const copy = path.join(iso.dirs.root, "copy");
    fs.cpSync(dataDir, copy, { recursive: true });
    try {
      await act(iso, copy);
      assert.equal(isRunning(child), true, "the daemon of the original folder was ended");
      assert.notEqual(readDaemonInfo(copy)?.pid, child.pid, "the stale daemon.json of the copy was kept");
    } finally {
      await stopDaemon(copy);
    }
  });
}

/** Create `<root>/real` and a link (a junction on Windows) `<root>/link` to it. */
function linkedFolders(root) {
  const real = path.join(root, "real");
  const link = path.join(root, "link");
  fs.mkdirSync(real);
  fs.symlinkSync(real, link, "junction");
  return { real, link };
}

for (const [from, to] of [
  ["link", "real"],
  ["real", "link"],
]) {
  for (const [name, act] of [
    ["stopDaemon", async (iso, dir) => assert.equal(await stopDaemon(dir), true)],
    ["ensureDaemon", (iso, dir) => ensureDaemon(iso.dirs.brokerHome, dir, BIN)],
  ]) {
    test(`${name} with the ${to} path ends a hung daemon that was started with the ${from} path`, async (t) => {
      const iso = isolatedEnv();
      const folders = linkedFolders(iso.dirs.root);
      const script = path.join(iso.dirs.root, "mute-daemon.mjs");
      fs.writeFileSync(script, MUTE_DAEMON);
      const hung = spawn(process.execPath, [script, folders[from], ...brokerArgs(folders[from])], { stdio: "ignore", windowsHide: true });
      t.after(async () => {
        await endChild(hung);
        killIfOwn(readDaemonInfo(folders.real)?.pid, iso.dirs.root);
        iso.cleanup();
      });
      await waitFor(() => readDaemonInfo(folders.real), 10_000, "mute daemon.json");
      await act(iso, folders[to]);
      await waitFor(() => !isRunning(hung), 5000, "the hung daemon to exit");
      assert.notEqual(readDaemonInfo(folders.real)?.pid, hung.pid, "daemon.json was kept");
      await stopDaemon(folders.real);
    });
  }

  test(`a healthy daemon that was started with the ${from} path is reused and stopped with the ${to} path`, async (t) => {
    const iso = isolatedEnv();
    const folders = linkedFolders(iso.dirs.root);
    t.after(() => {
      killIfOwn(readDaemonInfo(folders.real)?.pid, iso.dirs.root);
      iso.cleanup();
    });
    const { pid } = await ensureDaemon(iso.dirs.brokerHome, folders[from], BIN);
    assert.equal((await ensureDaemon(iso.dirs.brokerHome, folders[to], BIN)).pid, pid);
    assert.equal(await stopDaemon(folders[to]), true);
    assert.equal(readDaemonInfo(folders.real), null);
  });
}

for (const [owner, skip] of [
  ["data2", false],
  ["data -x", false],
  ["DATA", process.platform !== "linux" && "only Linux tells the two names apart"],
]) {
  test(`the hung daemon of the existing folder ${owner} is not taken for the one of data`, { skip }, async (t) => {
    const { iso, dataDir, child } = await startMuteDaemonIn(t, "data", { owner });
    fs.mkdirSync(path.join(iso.dirs.root, owner));
    assert.equal(await stopDaemon(dataDir), false);
    assert.equal(isRunning(child), true, "the daemon of another folder was ended");
    assert.equal(readDaemonInfo(dataDir), null, "the stale daemon.json was kept");
  });
}

/** Stop the daemon registered in `dataDir`, and kill it when stop leaves it running. */
async function endRegistered(dataDir, root) {
  const pid = readDaemonInfo(dataDir)?.pid;
  try {
    await stopDaemon(dataDir);
  } finally {
    killIfOwn(pid, root);
  }
}

/** Give the folder two real paths, as a bind mount or a UNC path to a local folder does: no link is resolved in this process. */
function keepBothPaths(t) {
  t.mock.method(fs.realpathSync, "native", (dir) => {
    fs.statSync(dir);
    return path.resolve(dir);
  });
}

for (const [name, act] of [
  ["stopDaemon stops", async (iso, dir) => assert.equal(await stopDaemon(dir), true)],
  ["ensureDaemon reuses", async (iso, dir, pid) => assert.equal((await ensureDaemon(iso.dirs.brokerHome, dir, BIN)).pid, pid)],
]) {
  test(`${name} a healthy daemon through another real path of its folder`, async (t) => {
    const iso = isolatedEnv();
    const { real, link } = linkedFolders(iso.dirs.root);
    const env = { ...iso.env, IGNIS_BROKER_DATA: real };
    let pid;
    t.after(async () => {
      try {
        await endRegistered(real, iso.dirs.root);
        killIfOwn(pid, iso.dirs.root);
      } finally {
        iso.cleanup();
      }
    });
    const started = await runAsync([BIN, "status"], { env });
    assert.equal(started.status, 0, started.stderr);
    pid = readDaemonInfo(real).pid;
    keepBothPaths(t);
    await act(iso, link, pid);
  });
}

for (const [name, act] of [
  ["stopDaemon", async (iso, dir) => assert.equal(await stopDaemon(dir), true)],
  ["ensureDaemon", (iso, dir) => ensureDaemon(iso.dirs.brokerHome, dir, BIN)],
]) {
  test(`${name} ends a hung daemon through another real path of its folder`, async (t) => {
    const { iso, dataDir, child } = await startMuteDaemonIn(t, "data");
    const link = path.join(iso.dirs.root, "link");
    fs.symlinkSync(dataDir, link, "junction");
    keepBothPaths(t);
    try {
      await act(iso, link);
      await waitFor(() => !isRunning(child), 5000, "the hung daemon to exit");
    } finally {
      await endRegistered(link, iso.dirs.root);
    }
  });
}

function recordFolder(dataDir, folder) {
  fs.writeFileSync(path.join(dataDir, "daemon.json"), JSON.stringify({ ...readDaemonInfo(dataDir), dataDir: folder }));
}

for (const [name, act] of [
  ["stopDaemon", (iso, dir) => stopDaemon(dir)],
  ["ensureDaemon", (iso, dir) => ensureDaemon(iso.dirs.brokerHome, dir, BIN)],
]) {
  test(`${name} fails and names a hung daemon registered for this folder whose command line names a deleted one`, async (t) => {
    const { iso, dataDir, child } = await startMuteDaemonIn(t, "data", { owner: "deleted-link" });
    recordFolder(dataDir, fs.realpathSync.native(dataDir));
    try {
      await assert.rejects(act(iso, dataDir), new RegExp(`cannot confirm that pid ${child.pid} `));
      assert.equal(isRunning(child), true, "an unconfirmed process was ended");
      assert.equal(readDaemonInfo(dataDir)?.pid, child.pid, "daemon.json was dropped or replaced");
    } finally {
      await endChild(child);
      await endRegistered(dataDir, iso.dirs.root);
    }
  });
}

for (const [name, act] of [
  ["stopDaemon stops", async (iso, dir) => assert.equal(await stopDaemon(dir), true)],
  ["ensureDaemon reuses", async (iso, dir, pid) => assert.equal((await ensureDaemon(iso.dirs.brokerHome, dir, BIN)).pid, pid)],
]) {
  test(`${name} a healthy daemon registered for a folder that does not exist here`, async (t) => {
    const iso = isolatedEnv();
    const dataDir = iso.dirs.brokerData;
    let pid;
    t.after(async () => {
      try {
        await endRegistered(dataDir, iso.dirs.root);
        killIfOwn(pid, iso.dirs.root);
      } finally {
        iso.cleanup();
      }
    });
    const started = await runAsync([BIN, "status"], { env: iso.env });
    assert.equal(started.status, 0, started.stderr);
    pid = readDaemonInfo(dataDir).pid;
    recordFolder(dataDir, path.join(iso.dirs.root, "path-in-another-system"));
    await act(iso, dataDir, pid);
  });
}

test("an empty folder name in daemon.json counts as none", async (t) => {
  const { dataDir, child } = await startMuteDaemonIn(t, "data");
  recordFolder(dataDir, "");
  assert.equal(await stopDaemon(dataDir), true);
  await waitFor(() => !isRunning(child), 5000, "the hung daemon to exit");
});

const CRASH_ON_TRIGGER = `
import fs from "node:fs";
setInterval(() => {
  if (fs.existsSync(process.env.CRASH_TRIGGER)) throw new Error("crash-boom data=" + process.env.IGNIS_BROKER_DATA + ";");
}, 50).unref();
`;

for (const [name, flag] of [
  ["--data-dir <dir>", (dir) => ["--data-dir", dir]],
  ["--data-dir=<dir>", (dir) => [`--data-dir=${dir}`]],
]) {
  test(`daemon ${name} keeps its files there and leaves the folder of the environment alone`, async (t) => {
    const iso = isolatedEnv();
    const root = fs.realpathSync.native(iso.dirs.root);
    const dataDir = path.join(root, "chosen data");
    const trigger = path.join(root, "go");
    const child = spawn(process.execPath, [BIN, "daemon", ...flag(dataDir)], {
      cwd: root,
      env: { ...iso.env, CRASH_TRIGGER: trigger, NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(CRASH_ON_TRIGGER)}` },
      stdio: "ignore",
      windowsHide: true,
    });
    t.after(async () => {
      await endChild(child);
      iso.cleanup();
    });
    const { brokerHome, brokerData } = iso.dirs;
    await waitFor(() => readDaemonInfo(dataDir) ?? readDaemonInfo(brokerData), 15_000, "daemon.json");
    assert.equal(readDaemonInfo(dataDir)?.pid, child.pid, "daemon.json is not in the folder of --data-dir");
    fs.writeFileSync(trigger, "1");
    await waitFor(() => !isRunning(child), 15_000, "the crash of the daemon");
    const log = fs.readFileSync(path.join(dataDir, "daemon.log"), "utf8");
    assert.ok(log.includes(`crash-boom data=${dataDir};`), log);
    assert.deepEqual([...fs.readdirSync(brokerHome), ...fs.readdirSync(brokerData)], []);
  });
}

test("ignis-broker stop ends a daemon that was started by hand with --data-dir", async (t) => {
  const iso = isolatedEnv();
  const dataDir = path.join(iso.dirs.root, "chosen");
  const child = spawn(process.execPath, [BIN, "daemon", "--data-dir", dataDir], { env: iso.env, stdio: "ignore", windowsHide: true });
  t.after(async () => {
    await endChild(child);
    iso.cleanup();
  });
  await waitFor(() => readDaemonInfo(dataDir) ?? readDaemonInfo(iso.dirs.brokerData), 15_000, "daemon.json");
  const res = await runAsync([BIN, "stop"], { env: { ...iso.env, IGNIS_BROKER_DATA: dataDir } });
  assert.match(res.stdout, /daemon stopped/, res.stderr);
  await waitFor(() => !isRunning(child), 5000, "the end of the daemon");
});

test("status and stop --data-dir act on that folder and leave the daemon of the environment running", async (t) => {
  const iso = isolatedEnv();
  const other = path.join(iso.dirs.root, "other");
  t.after(() => {
    stopDaemonFor({ env: { ...iso.env, IGNIS_BROKER_DATA: other }, dataDir: other });
    iso.cleanup();
  });
  const run = async (...args) => {
    const res = await runAsync([BIN, ...args], { env: iso.env });
    assert.equal(res.status, 0, res.stderr);
    return res.stdout;
  };
  await run("status");
  const mine = readDaemonInfo(iso.dirs.brokerData).pid;
  await run("status", "--data-dir", other);
  const theirs = readDaemonInfo(other)?.pid;
  assert.ok(theirs, "no daemon was started for the folder of --data-dir");
  assert.match(await run("stop", "--data-dir", other), /daemon stopped/);
  await waitForEnd(theirs);
  assert.equal(isPidAlive(mine), true, "stop --data-dir ended the daemon of the environment");
  assert.equal(readDaemonInfo(iso.dirs.brokerData)?.pid, mine);
});

for (const args of [
  ["daemon", "--data-dir"],
  ["daemon", "--data-dir", ""],
  ["daemon", "--data-dir", " "],
  ["daemon", "--data-dir="],
  ["daemon", "--data-dir", "--port", "0"],
  ["daemon", "--data-dir", "relative"],
  ["status", "--data-dir=relative"],
  ...(process.platform === "win32" ? [["daemon", "--data-dir", "\\no-drive"], ["status", "--data-dir=/no-drive"]] : []),
  ["onboarding", "--skip", "--data-dir", "relative"],
]) {
  test(`${JSON.stringify(args)} is refused, starts nothing and writes nothing`, (t) => {
    const iso = isolatedEnv();
    t.after(iso.cleanup);
    const before = fs.readdirSync(iso.dirs.root);
    const res = runNode(BIN, args, { env: iso.env, cwd: iso.dirs.root, timeoutMs: 5000 });
    assert.equal(res.status, 1, describeRun(res));
    assert.match(res.stderr, /--data-dir needs an absolute folder/);
    assert.deepEqual([...fs.readdirSync(iso.dirs.brokerHome), ...fs.readdirSync(iso.dirs.brokerData)], []);
    assert.deepEqual(fs.readdirSync(iso.dirs.root), before);
  });
}

test("stop with a --data-dir that is refused stops nothing", async (t) => {
  const { iso, child } = await startMuteDaemonIn(t, "broker-data");
  for (const args of [["--data-dir"], ["--data-dir", "broker-data"]]) {
    const res = await runAsync([BIN, "stop", ...args], { env: iso.env, cwd: iso.dirs.root });
    assert.equal(res.status, 1, res.stdout);
    assert.match(res.stderr, /--data-dir needs an absolute folder/);
  }
  assert.equal(isRunning(child), true);
  assert.equal(readDaemonInfo(iso.dirs.brokerData)?.pid, child.pid);
});
