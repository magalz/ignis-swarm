import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { spawn } from "node:child_process";
import path from "node:path";
import { BROKER_VERSION } from "../scripts/broker/config.mjs";
import { ensureDaemon, isPidAlive, probeHealth, readDaemonInfo, stopDaemon } from "../scripts/broker/lifecycle.mjs";
import { ACCENTED, BIN, FAKE_DAEMON, MUTE_DAEMON, brokerArgs, endChild, isRunning, runAsync, startMuteDaemonIn, stopDaemonFor, waitFor, waitForEnd } from "./broker-daemon-helpers.mjs";
import { describeRun, isolatedEnv, killIfOwn, runNode } from "./helpers.mjs";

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

for (const name of ACCENTED) {
  test(`ensureDaemon ends the hung daemon it replaces in the folder ${name}`, async (t) => {
    const { iso, dataDir, child } = await startMuteDaemonIn(t, name);
    const fresh = await ensureDaemon(iso.dirs.brokerHome, dataDir, BIN);
    await waitFor(() => !isRunning(child), 5000, "the hung daemon to exit");
    assert.notEqual(fresh.pid, child.pid);
    assert.equal(await stopDaemon(dataDir), true);
  });
}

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
