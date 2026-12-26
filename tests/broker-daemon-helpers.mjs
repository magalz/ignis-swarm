import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isPidAlive, readDaemonInfo } from "../scripts/broker/lifecycle.mjs";
import { isolatedEnv, killIfOwn, runNode } from "./helpers.mjs";

export const BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "scripts", "ignis-broker.mjs");
export const POSIX = process.platform !== "win32";
export const brokerArgs = (dataDir) => [BIN, "daemon", "--data-dir", path.resolve(dataDir)];

export function stopDaemonFor({ env, dataDir }) {
  const info = readDaemonInfo(dataDir);
  runNode(BIN, ["stop"], { env, timeoutMs: 15_000 });
  if (killIfOwn(info?.pid, dataDir)) {
    const deadline = Date.now() + 5000;
    while (isPidAlive(info.pid) && Date.now() < deadline) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  }
}

export const FAKE_DAEMON = `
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

export async function waitFor(check, timeoutMs, what) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** A child of this process that has ended keeps its number until Node collects it, a moment after stop has returned. */
export const waitForEnd = (pid, what = "the end of the daemon") => waitFor(() => !isPidAlive(pid), 5000, what);

export const isRunning = (child) => child.exitCode === null && child.signalCode === null;

/** Kill `child` and wait for its exit: until then its number counts as alive on Linux and macOS, and the cleanup would stop it again. */
export async function endChild(child) {
  if (!child || !isRunning(child)) return;
  const exited = once(child, "exit");
  child.kill("SIGKILL");
  await exited;
}

export const MUTE_DAEMON = `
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

// Without a UTF-8 locale ps replaces characters outside ASCII: the daemon must be recognized all the same (AGYSWM-261).
if (POSIX) process.env.LC_ALL = "C";

/** Start a daemon that never answers in the new folder `name`; its command line names the folder `owner`, or none when `oldVersion` is set. `joined` writes --data-dir=<dir>, `quoted` --data-dir="<dir>" as a Windows shell passes it on. */
export async function startMuteDaemonIn(t, name, { owner = name, oldVersion = false, joined = false, quoted = false, source = MUTE_DAEMON } = {}) {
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
export const ACCENTED = ["José", "日本"];

export function runAsync(args, { env, cwd, input, detached = false, timeoutMs = 40_000 } = {}) {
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
