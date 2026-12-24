import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { execFile, spawn } from "node:child_process";
import "../lib/program-lookup.mjs";
import { killProcessTree } from "./adapters.mjs";
import { BROKER_VERSION } from "./config.mjs";

export function daemonInfoPath(dataDir) {
  return path.join(dataDir, "daemon.json");
}

export function daemonLockPath(dataDir) {
  return path.join(dataDir, "daemon.lock");
}

export function generateToken() {
  return crypto.randomBytes(32).toString("hex");
}

function ensurePrivateDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform === "win32") return;
  try {
    if (fs.statSync(dir).mode & 0o077) fs.chmodSync(dir, 0o700);
  } catch {}
}

function realPath(dir) {
  if (!path.isAbsolute(dir)) return null;
  try {
    return fs.realpathSync.native(dir);
  } catch {
    return null;
  }
}

function normalizePath(value) {
  return process.platform === "win32" ? value.replace(/\\/g, "/").toLowerCase() : value;
}

function folderId(dir) {
  if (!path.isAbsolute(dir)) return null;
  try {
    const { dev, ino } = fs.statSync(dir, { bigint: true });
    return ino === 0n ? null : `${dev}:${ino}`;
  } catch {
    return null;
  }
}

function isSameFolder(a, b) {
  if (normalizePath(realPath(a) ?? a) === normalizePath(realPath(b) ?? b)) return true;
  const id = folderId(a);
  return id !== null && id === folderId(b);
}

function recordsFolder(info) {
  return typeof info.dataDir === "string" && info.dataDir !== "";
}

function namesOtherFolder(info, dataDir) {
  return recordsFolder(info) && realPath(info.dataDir) !== null && !isSameFolder(info.dataDir, path.resolve(dataDir));
}

export function writeDaemonInfoAtomic(dataDir, info) {
  ensurePrivateDir(dataDir);
  const target = daemonInfoPath(dataDir);
  const tmp = path.join(dataDir, `daemon.${process.pid}.tmp`);
  fs.writeFileSync(tmp, JSON.stringify({ ...info, dataDir: realPath(dataDir) ?? path.resolve(dataDir) }, null, 2), { encoding: "utf8", mode: 0o600 });
  try {
    fs.renameSync(tmp, target);
  } catch {
    try {
      fs.rmSync(target, { force: true });
    } catch {}
    fs.renameSync(tmp, target);
  }
}

export function readDaemonInfo(dataDir) {
  try {
    const raw = fs.readFileSync(daemonInfoPath(dataDir), "utf8");
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export function removeDaemonInfoIfOwner(dataDir, pid) {
  const info = readDaemonInfo(dataDir);
  if (info && info.pid === pid) {
    try {
      fs.rmSync(daemonInfoPath(dataDir), { force: true });
    } catch {}
  }
}

export async function probeHealth(info, timeoutMs = HEALTH_PROBE_MS) {
  if (!info?.port || !info?.token) return null;
  try {
    const resp = await fetch(`http://127.0.0.1:${info.port}/health`, {
      method: "GET",
      headers: { Authorization: `Bearer ${info.token}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!resp.ok) return null;
    return await resp.json();
  } catch {
    return null;
  }
}

export async function requestShutdown(info) {
  if (!info?.port || !info?.token) return false;
  try {
    const resp = await fetch(`http://127.0.0.1:${info.port}/admin/shutdown`, {
      method: "POST",
      headers: { Authorization: `Bearer ${info.token}` },
      signal: AbortSignal.timeout(SHUTDOWN_REQUEST_MS),
    });
    return resp.ok;
  } catch {
    return false;
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export function isPidAlive(pid) {
  if (!pid || typeof pid !== "number") return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const HEALTH_PROBE_MS = 400;
const BUSY_HEALTH_PROBE_MS = 5000;
const SHUTDOWN_REQUEST_MS = 1500;
const SHUTDOWN_WAIT_MS = 3000;
const TERM_GRACE_MS = 1500;
const KILL_WAIT_MS = 1500;
const SPAWN_WAIT_MS = 6000;
const TREE_KILL_MS = 4000;
const STATE_QUERY_MS = 1000;
const IDENTITY_QUERY_MS = process.platform === "win32" ? 15_000 : 5000;
const LOCK_MAX_HOLD_MS =
  HEALTH_PROBE_MS +
  BUSY_HEALTH_PROBE_MS +
  2 * IDENTITY_QUERY_MS +
  SHUTDOWN_REQUEST_MS +
  SHUTDOWN_WAIT_MS +
  TERM_GRACE_MS +
  TREE_KILL_MS +
  KILL_WAIT_MS +
  SPAWN_WAIT_MS;
const LOCK_STALE_MS = LOCK_MAX_HOLD_MS + 15_000;
const LOCK_WAIT_MS = LOCK_STALE_MS + LOCK_MAX_HOLD_MS;
const LOCK_POLL_MS = 30;
const LOCK_DENIED_LIMIT = 50;
const MARKER_ABANDONED_MS = 10_000;

function readLockRaw(lockPath) {
  try {
    return fs.readFileSync(lockPath, "utf8");
  } catch {
    return null;
  }
}

function isLockHolderAlive(pid) {
  if (!pid || typeof pid !== "number") return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function isLockStale(lockPath, raw) {
  try {
    const parsed = JSON.parse(raw);
    return !isLockHolderAlive(parsed.pid) || Date.now() - (parsed.ts || 0) > LOCK_STALE_MS;
  } catch {
    try {
      return Date.now() - fs.statSync(lockPath).mtimeMs > LOCK_STALE_MS;
    } catch {
      return false;
    }
  }
}

function removeQuietly(file) {
  try {
    fs.rmSync(file, { force: true });
  } catch {}
}

function claimLockRemoval(lockPath, content) {
  const hash = crypto.createHash("sha256").update(content).digest("hex").slice(0, 16);
  const markers = [];
  for (;;) {
    const marker = `${lockPath}.evict-${hash}-${markers.length}`;
    try {
      fs.closeSync(fs.openSync(marker, "wx"));
      return [...markers, marker];
    } catch (err) {
      if (err?.code !== "EEXIST") return null;
    }
    try {
      if (Date.now() - fs.statSync(marker).mtimeMs <= MARKER_ABANDONED_MS) return null;
    } catch {
      return null;
    }
    markers.push(marker);
  }
}

function removeLock(lockPath, content, mayRemove = () => true) {
  const markers = claimLockRemoval(lockPath, content);
  if (!markers) return false;
  let removed = false;
  try {
    if (readLockRaw(lockPath) === content && mayRemove()) {
      fs.rmSync(lockPath, { force: true });
      removed = true;
    }
  } catch {}
  for (const marker of removed ? markers : markers.slice(-1)) removeQuietly(marker);
  return removed;
}

function isPendingDelete(err) {
  return process.platform === "win32" && err?.code === "EPERM";
}

export async function acquireLock(lockPath, timeoutMs = LOCK_WAIT_MS) {
  const deadline = Date.now() + timeoutMs;
  let denied = 0;
  while (Date.now() < deadline) {
    const content = JSON.stringify({ pid: process.pid, ts: Date.now(), nonce: crypto.randomBytes(8).toString("hex") });
    try {
      const fd = fs.openSync(lockPath, "wx");
      try {
        fs.writeSync(fd, content);
      } finally {
        fs.closeSync(fd);
      }
      return () => {
        removeLock(lockPath, content);
      };
    } catch (err) {
      if (isPendingDelete(err) && denied < LOCK_DENIED_LIMIT) {
        denied += 1;
      } else if (err?.code !== "EEXIST") {
        throw err;
      } else {
        denied = 0;
        const raw = readLockRaw(lockPath);
        if (raw !== null && isLockStale(lockPath, raw) && removeLock(lockPath, raw, () => isLockStale(lockPath, raw))) continue;
      }
      await sleep(LOCK_POLL_MS);
    }
  }
  throw new Error("timed out acquiring ignis-broker daemon lock");
}

function runQuery(command, args, timeout, env = process.env) {
  return new Promise((resolve) => {
    execFile(command, args, { env, timeout, windowsHide: true, encoding: "utf8" }, (err, stdout) => {
      resolve(err ? null : stdout.trim() || null);
    });
  });
}

function readProcessState(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2);
  } catch {
    return null;
  }
}

async function isZombie(pid) {
  if (process.platform === "win32") return false;
  const state = process.platform === "linux" ? readProcessState(pid) : await runQuery("ps", ["-o", "state=", "-p", String(pid)], STATE_QUERY_MS);
  return /^[ZX]/.test(state ?? "");
}

async function hasEnded(pid) {
  return !isPidAlive(pid) || (await isZombie(pid));
}

async function waitUntilGone(pid, ms) {
  const deadline = Date.now() + ms;
  while (isPidAlive(pid)) {
    const late = Date.now() >= deadline;
    if ((late || process.platform === "linux") && (await isZombie(pid))) return true;
    if (late) return false;
    await sleep(40);
  }
  return true;
}

function taskkillFailed(pid) {
  return new Error(`taskkill could not end ignis-broker daemon pid ${pid}: it or a server that it started may still run`);
}

async function killAndWait(pid) {
  if (process.platform === "win32") {
    const treeEnded = await killProcessTree(pid);
    const gone = await waitUntilGone(pid, KILL_WAIT_MS);
    if (treeEnded) return gone ? "stopped" : "alive";
    if (!gone) throw taskkillFailed(pid);
    return "servers-unknown";
  }
  try {
    process.kill(pid, "SIGTERM");
  } catch {}
  if (await waitUntilGone(pid, TERM_GRACE_MS)) return "stopped";
  try {
    process.kill(pid, "SIGKILL");
  } catch {}
  return (await waitUntilGone(pid, KILL_WAIT_MS)) ? "stopped" : "alive";
}

const BROKER_COMMAND = /ignis-broker\.mjs["']?\s+daemon(?:\s|$)/;
const DATA_DIR_FLAG = /(?:^|\s)(?:--data-dir\s+(["']?)|("?)--data-dir=(["']?))/g;
const DATA_DIR_PREFIX = "--data-dir=";
const PATH_END = /\s+-|$/g;

function readArguments(pid) {
  try {
    return fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
  } catch {
    return null;
  }
}

function foldersInArguments(args) {
  const command = args.findIndex((arg, i) => arg.endsWith("ignis-broker.mjs") && args[i + 1] === "daemon");
  if (command === -1) return null;
  return args.slice(command + 2).flatMap((arg, i, rest) => {
    if (rest[i - 1] === "--data-dir") return [arg];
    return arg.startsWith(DATA_DIR_PREFIX) ? [arg.slice(DATA_DIR_PREFIX.length)] : [];
  });
}

function queryCommandLine(pid) {
  const [command, args] =
    process.platform === "win32"
      ? ["powershell", ["-NoProfile", "-NonInteractive", "-Command", `[Console]::OutputEncoding = [Text.Encoding]::UTF8; (Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CommandLine`]]
      : ["ps", ["-ww", "-o", "command=", "-p", String(pid)]];
  const env = process.platform === "darwin" ? { ...process.env, LC_ALL: "en_US.UTF-8" } : process.env;
  return runQuery(command, args, IDENTITY_QUERY_MS, env);
}

function foldersInCommandLine(line) {
  const command = BROKER_COMMAND.exec(line);
  if (!command) return null;
  const rest = line.slice(command.index + command[0].length);
  return [...rest.matchAll(DATA_DIR_FLAG)].flatMap((flag) => {
    const after = rest.slice(flag.index + flag[0].length);
    const quote = flag[1] || flag[2] || flag[3];
    if (quote) return after.split(quote, 1);
    return [...after.matchAll(PATH_END)].map((end) => after.slice(0, end.index)).reverse();
  });
}

function folderIdentity(folders, dataDir) {
  if (folders === null) return "other";
  if (folders.length === 0) return "unknown";
  const existing = folders.find((folder) => realPath(folder) !== null);
  if (existing !== undefined) return isSameFolder(existing, dataDir) ? "broker" : "elsewhere";
  return folders.some((folder) => isSameFolder(folder, dataDir)) ? "broker" : "gone";
}

async function pidIdentity(pid, dataDir) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return "other";
  if (await hasEnded(pid)) return "dead";
  const linux = process.platform === "linux";
  const command = linux ? readArguments(pid) : await queryCommandLine(pid);
  if (command === null) return (await hasEnded(pid)) ? "dead" : "unknown";
  return folderIdentity((linux ? foldersInArguments : foldersInCommandLine)(command), path.resolve(dataDir));
}

async function confirmedIdentity(info, dataDir) {
  const { pid } = info;
  const identity = await pidIdentity(pid, dataDir);
  if (identity === "unknown" || (identity === "gone" && recordsFolder(info))) {
    throw new Error(
      `cannot confirm that pid ${pid} is an ignis-broker daemon of this data dir, so it was left running: if it is one, end it yourself; if it is another program, delete ${path.resolve(daemonInfoPath(dataDir))}`
    );
  }
  return identity;
}

function notExited(pid) {
  return new Error(`ignis-broker daemon pid ${pid} did not exit`);
}

async function shutdownAndKill(info, dataDir) {
  if (namesOtherFolder(info, dataDir)) return "other";
  if (!recordsFolder(info) && (await pidIdentity(info.pid, dataDir)) === "elsewhere") return "other";
  await requestShutdown(info);
  if (await waitUntilGone(info.pid, SHUTDOWN_WAIT_MS)) return "stopped";
  const identity = await confirmedIdentity(info, dataDir);
  if (identity === "dead") return "stopped";
  if (identity !== "broker") return "other";
  return killAndWait(info.pid);
}

async function stopRegisteredDaemon(dataDir) {
  const info = readDaemonInfo(dataDir);
  if (!info) return false;
  const running = !(await hasEnded(info.pid));
  const outcome = await shutdownAndKill(info, dataDir);
  if (outcome === "alive") throw notExited(info.pid);
  if (outcome === "servers-unknown") throw taskkillFailed(info.pid);
  removeDaemonInfoIfOwner(dataDir, info.pid);
  return running && outcome === "stopped";
}

export async function stopDaemon(dataDir) {
  const lockPath = daemonLockPath(dataDir);
  if (!fs.existsSync(lockPath) && !readDaemonInfo(dataDir)) return false;
  const release = await acquireLock(lockPath);
  try {
    return await stopRegisteredDaemon(dataDir);
  } finally {
    release();
  }
}

export function parseSemver(version) {
  if (typeof version !== "string") return null;
  const match = version.trim().match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function isDaemonVersionAcceptable(daemonVersion, clientVersion = BROKER_VERSION) {
  if (daemonVersion === clientVersion) return true;
  const d = parseSemver(daemonVersion);
  const c = parseSemver(clientVersion);
  if (!d || !c) return false;
  if (d[0] !== c[0]) return false;
  if (d[1] !== c[1]) return d[1] > c[1];
  return d[2] >= c[2];
}

function isReusable(info, health) {
  if (!health?.ok) return false;
  if (isDaemonVersionAcceptable(health.version, BROKER_VERSION)) return true;
  const daemon = parseSemver(health.version);
  const client = parseSemver(BROKER_VERSION);
  if (daemon && client && daemon[0] > client[0]) {
    throw new Error(
      `ignis-broker daemon ${health.version} (pid ${info.pid}) is newer than this client ${BROKER_VERSION}, so it was left running: restart the session so it loads the installed plugin, or update ignis-swarm`
    );
  }
  return false;
}

async function findReusable(dataDir) {
  const info = readDaemonInfo(dataDir);
  if (!info || namesOtherFolder(info, dataDir)) return null;
  return isReusable(info, await probeHealth(info)) ? info : null;
}

export async function ensureDaemon(home, dataDir, entryScript) {
  home = path.resolve(home);
  dataDir = path.resolve(dataDir);
  const existing = await findReusable(dataDir);
  if (existing) return existing;

  ensurePrivateDir(dataDir);
  const release = await acquireLock(daemonLockPath(dataDir));

  try {
    const recheck = readDaemonInfo(dataDir);
    if (recheck && !namesOtherFolder(recheck, dataDir)) {
      let h = await probeHealth(recheck);
      const silentBroker = !h && (await confirmedIdentity(recheck, dataDir)) === "broker";
      if (silentBroker) h = await probeHealth(recheck, BUSY_HEALTH_PROBE_MS);
      if (isReusable(recheck, h)) return recheck;
      if (h) {
        if ((await shutdownAndKill(recheck, dataDir)) === "alive") {
          throw new Error(`could not stop the outdated ignis-broker daemon pid ${recheck.pid}`);
        }
      } else if (silentBroker && (await killAndWait(recheck.pid)) === "alive") {
        throw notExited(recheck.pid);
      }
    }
    if (recheck) removeDaemonInfoIfOwner(dataDir, recheck.pid);

    const child = spawn(process.execPath, [entryScript, "daemon", "--data-dir", dataDir], {
      cwd: dataDir,
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env: {
        ...process.env,
        IGNIS_BROKER_HOME: home,
        IGNIS_BROKER_DATA: dataDir,
      },
    });
    child.unref();

    const deadline = Date.now() + SPAWN_WAIT_MS;
    while (Date.now() < deadline) {
      const info = await findReusable(dataDir);
      if (info) return info;
      await sleep(35);
    }

    throw new Error("timed out waiting for detached ignis-broker daemon to become healthy");
  } finally {
    release();
  }
}
