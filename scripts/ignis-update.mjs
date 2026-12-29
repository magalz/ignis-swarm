#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import "./lib/program-lookup.mjs";
import { assertAllowedFlags, output, parseFlags } from "./lib/cli-args.mjs";
import { isMainModule, leaveCurrentFolder, lstatOrNull } from "./lib/common.mjs";
import {
  CLI_CHECK_TIMEOUT_MS,
  PLUGIN_REPO_URL,
  SNOOZE_DEFAULT_HOURS,
  SNOOZE_MAX_HOURS,
  applyCheckResult,
  applySkipVersion,
  applySnooze,
  compareSemver,
  fetchLatestVersion,
  isUpdateCheckDisabledByEnv,
  parseStableSemver,
  readInstalledVersion,
  readUpdateState,
  resolveReleaseUrl,
  shouldNotifyUpdate,
  writeUpdateState,
} from "./lib/update-check.mjs";
import { endChildTree, resolvePlatformCommand } from "./broker/adapters.mjs";
import { brokerDataDir, brokerHome } from "./broker/config.mjs";
import { stopDaemon } from "./broker/lifecycle.mjs";
import { gitEnv } from "./lib/git-changes.mjs";
import { detectCli, loadOnboardingState, saveOnboardingState } from "./broker/onboarding.mjs";
import { parseJsonSafely } from "./broker/trust.mjs";

const BOOLEAN_FLAGS = new Set(["json", "help"]);
const VALUE_FLAGS = new Set(["hours"]);
const COMMAND_FLAGS = {
  status: new Set(["json", "help"]),
  check: new Set(["json", "help"]),
  snooze: new Set(["hours", "json", "help"]),
  skip: new Set(["json", "help"]),
  enable: new Set(["json", "help"]),
  disable: new Set(["json", "help"]),
  install: new Set(["json", "help"]),
};

const LIST_TIMEOUT_MS = 15_000;
const INSTALL_TIMEOUT_MS = 120_000;
const MAX_CAPTURE_BYTES = 65_536;
const STOP_SIGNALS = process.platform === "win32" ? [] : ["SIGINT", "SIGTERM", "SIGHUP"];
const SAFE_MARKETPLACE_SOURCE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const DEFAULT_MANUAL_COMMAND = `agy plugin install ${PLUGIN_REPO_URL}`;
const GIT_PROBE_TIMEOUT_MS = 5000;
const OFFICIAL_ORIGIN_RE = /^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)magalz\/ignis-swarm(?:\.git)?\/?$/i;

const USAGE = [
  "usage: ignis-update <command> [options]",
  "commands:",
  "  status [--json]",
  "  check [--json]",
  `  snooze [--hours <1..${SNOOZE_MAX_HOURS}>] [--json]`,
  "  skip <version> [--json]",
  "  enable [--json]",
  "  disable [--json]",
  "  install [--json]",
].join("\n");

function resolvePluginRoot() {
  return path.resolve((process.env.IGNIS_PLUGIN_ROOT || "").trim() || path.join(path.dirname(fileURLToPath(import.meta.url)), ".."));
}

function resolveDataDir() {
  return brokerDataDir(brokerHome());
}

function emitInvalidState(asJson, read) {
  const payload = {
    ok: false,
    error: read.error || "invalid update state",
    invalidState: true,
    isSymlink: Boolean(read.isSymlink),
  };
  if (asJson) {
    output(true, payload, []);
  } else {
    process.stderr.write(`error: ${payload.error}\n`);
  }
  return 1;
}

function buildStatusPayload({ pluginRoot, dataDir, state }) {
  const currentVersion = readInstalledVersion(pluginRoot);
  const onboarding = loadOnboardingState(dataDir);
  const alertsEnabled = Boolean(onboarding.updateAlerts?.enabled);
  const disabledByEnv = isUpdateCheckDisabledByEnv();
  const updateAvailable = Boolean(
    currentVersion && state.latestVersion && compareSemver(state.latestVersion, currentVersion) > 0
  );
  const notification = shouldNotifyUpdate({
    enabled: alertsEnabled,
    currentVersion,
    state,
    disabledByEnv,
  });
  return {
    currentVersion,
    latestVersion: state.latestVersion,
    updateAvailable,
    alertsEnabled,
    disabledByEnv,
    shouldNotify: Boolean(notification),
    lastCheckedAt: state.lastCheckedAt,
    lastErrorAt: state.lastErrorAt,
    snoozeUntil: state.snoozeUntil,
    skippedVersions: state.skippedVersions,
    releaseUrl: resolveReleaseUrl(state.latestVersion, null),
  };
}

function formatStatusLines(payload) {
  const lines = [
    `currentVersion: ${payload.currentVersion ?? "unknown"}`,
    `latestVersion: ${payload.latestVersion ?? "unknown"}`,
    `updateAvailable: ${payload.updateAvailable ? "yes" : "no"}`,
    `alertsEnabled: ${payload.alertsEnabled ? "yes" : "no"}`,
    `disabledByEnv: ${payload.disabledByEnv ? "yes" : "no"}`,
    `shouldNotify: ${payload.shouldNotify ? "yes" : "no"}`,
    `lastCheckedAt: ${payload.lastCheckedAt ?? "never"}`,
    `lastErrorAt: ${payload.lastErrorAt ?? "none"}`,
    `snoozeUntil: ${payload.snoozeUntil ?? "none"}`,
    `skippedVersions: ${payload.skippedVersions.length === 0 ? "none" : payload.skippedVersions.join(", ")}`,
    `releaseUrl: ${payload.releaseUrl}`,
  ];
  return lines;
}

export function classifyInstallLocation(pluginRoot, homeDir = os.homedir()) {
  const rootStat = lstatOrNull(pluginRoot, { missingCodes: ["ENOENT", "ENOTDIR"] });
  if (rootStat?.isSymbolicLink()) {
    return { kind: "local_checkout", reason: "plugin root is a symbolic link" };
  }
  const gitStat = lstatOrNull(path.join(pluginRoot, ".git"), { missingCodes: ["ENOENT", "ENOTDIR"] });
  if (gitStat !== null && !gitStat.isDirectory()) {
    return { kind: "local_checkout", reason: "plugin root contains a .git file of a worktree or submodule" };
  }
  const managedPluginsDir = path.join(homeDir, ".gemini", "config", "plugins");
  if (!fs.existsSync(managedPluginsDir)) {
    return { kind: "local_checkout", reason: "managed plugins directory does not exist" };
  }
  let canonicalManagedDir;
  let canonicalPluginParent;
  try {
    canonicalManagedDir = fs.realpathSync.native(managedPluginsDir);
    canonicalPluginParent = fs.realpathSync.native(path.dirname(path.resolve(pluginRoot)));
  } catch {
    return { kind: "local_checkout", reason: "unable to resolve canonical plugin directory" };
  }
  const same =
    process.platform === "win32"
      ? canonicalPluginParent.toLowerCase() === canonicalManagedDir.toLowerCase()
      : canonicalPluginParent === canonicalManagedDir;
  if (!same) {
    return { kind: "local_checkout", reason: "plugin root is outside the managed Antigravity plugins directory" };
  }
  if (gitStat !== null) {
    const cloneProblem = officialCloneProblem(pluginRoot);
    if (cloneProblem) return { kind: "local_checkout", reason: cloneProblem };
  }
  return { kind: "managed_global", reason: null };
}

function probeGit(cwd, args) {
  const res = spawnSync("git", ["-c", "core.fsmonitor=false", ...args], {
    cwd,
    env: { ...gitEnv(), LC_ALL: "C", LANGUAGE: "C", GIT_OPTIONAL_LOCKS: "0" },
    encoding: "utf8",
    timeout: GIT_PROBE_TIMEOUT_MS,
    windowsHide: true,
  });
  if (res.error || res.status !== 0) return null;
  return res.stdout.trim();
}

function officialCloneProblem(pluginRoot) {
  const unverified = "plugin root is a git checkout that could not be verified";
  const inside = probeGit(pluginRoot, ["rev-parse", "--is-inside-work-tree"]);
  if (inside === null) return unverified;
  const top = probeGit(pluginRoot, ["rev-parse", "--show-toplevel"]);
  if (inside !== "true" || top === null || !sameDir(top, pluginRoot)) return unverified;
  const origin = probeGit(pluginRoot, ["config", "--local", "--get-all", "remote.origin.url"]);
  const origins = origin ? origin.split(/\r?\n/).filter(Boolean) : [];
  if (origins.length !== 1 || !OFFICIAL_ORIGIN_RE.test(origins[0])) {
    return `plugin root is a git checkout that is not a clone of ${PLUGIN_REPO_URL}`;
  }
  const changes = probeGit(pluginRoot, ["status", "--porcelain", "--untracked-files=normal"]);
  if (changes === null) return unverified;
  const tracked = probeGit(pluginRoot, ["ls-files", "-v"]);
  if (tracked === null) return unverified;
  if (changes !== "" || /^[a-zS] /m.test(tracked)) return "plugin root is a git checkout with local changes";
  const ahead = probeGit(pluginRoot, ["rev-list", "--count", "HEAD", "--all", "--reflog", "--not", "--remotes=origin"]);
  if (ahead === null) return unverified;
  if (ahead !== "0") return "plugin root is a git checkout with local commits";
  return null;
}

function sameDir(a, b) {
  try {
    const left = fs.realpathSync.native(a);
    const right = fs.realpathSync.native(b);
    return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
  } catch {
    return false;
  }
}

function appendBounded(state, chunk) {
  const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
  const remaining = MAX_CAPTURE_BYTES - state.bytes;
  if (remaining <= 0) return;
  const slice = buf.length > remaining ? buf.subarray(0, remaining) : buf;
  state.chunks.push(slice);
  state.bytes += slice.length;
}

function runCommandBounded(command, args, { timeoutMs, cwd = os.tmpdir(), env = process.env }) {
  let resolved;
  try {
    resolved = resolvePlatformCommand(command, args, env);
  } catch (err) {
    return Promise.resolve({
      ok: false,
      exitCode: null,
      timedOut: false,
      stdout: "",
      stderr: "",
      error: err instanceof Error ? err.message : String(err),
    });
  }

  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(resolved.command, resolved.args, {
        cwd,
        env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        detached: process.platform !== "win32",
        ...resolved.options,
      });
    } catch (err) {
      resolve({
        ok: false,
        exitCode: null,
        timedOut: false,
        stdout: "",
        stderr: "",
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    const stdoutBuf = { chunks: [], bytes: 0 };
    const stderrBuf = { chunks: [], bytes: 0 };
    let settled = false;
    let timedOut = false;

    const passOn = (signal) => {
      try {
        process.kill(-child.pid, signal);
      } catch {}
      process.kill(process.pid, signal);
    };
    for (const signal of STOP_SIGNALS) process.once(signal, passOn);

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      for (const signal of STOP_SIGNALS) process.off(signal, passOn);
      resolve(result);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      void endChildTree(child);
      child.stdout.destroy();
      child.stderr.destroy();
      finish({
        ok: false,
        exitCode: null,
        timedOut: true,
        stdout: Buffer.concat(stdoutBuf.chunks).toString("utf8"),
        stderr: Buffer.concat(stderrBuf.chunks).toString("utf8"),
        error: `command timed out after ${timeoutMs}ms`,
      });
    }, timeoutMs);

    child.stdout?.on("data", (chunk) => appendBounded(stdoutBuf, chunk));
    child.stderr?.on("data", (chunk) => appendBounded(stderrBuf, chunk));

    child.on("error", (err) => {
      finish({
        ok: false,
        exitCode: null,
        timedOut,
        stdout: Buffer.concat(stdoutBuf.chunks).toString("utf8"),
        stderr: Buffer.concat(stderrBuf.chunks).toString("utf8"),
        error: err instanceof Error ? err.message : String(err),
      });
    });

    child.on("close", (code, signal) => {
      const stdout = Buffer.concat(stdoutBuf.chunks).toString("utf8");
      const stderr = Buffer.concat(stderrBuf.chunks).toString("utf8");
      if (code === 0) {
        finish({ ok: true, exitCode: 0, timedOut: false, stdout, stderr, error: null });
      } else {
        const detail =
          stderr.trim() ||
          stdout.trim() ||
          (signal ? `terminated by signal ${signal}` : `exited with code ${code}`);
        finish({ ok: false, exitCode: code, timedOut, stdout, stderr, error: detail });
      }
    });
  });
}

export async function resolveInstallTarget(agyCmd, pluginName = "ignis-swarm") {
  const fallback = {
    installSource: "github",
    installTarget: PLUGIN_REPO_URL,
    manualCommand: DEFAULT_MANUAL_COMMAND,
  };
  const res = await runCommandBounded(agyCmd, ["plugin", "list", "--json"], {
    timeoutMs: LIST_TIMEOUT_MS,
    cwd: os.tmpdir(),
    env: process.env,
  });
  if (!res.ok) return fallback;
  let parsed;
  try {
    parsed = parseJsonSafely(res.stdout);
  } catch {
    return fallback;
  }
  if (!Array.isArray(parsed)) return fallback;
  const entry = parsed.find((item) => item?.name === pluginName);
  if (
    typeof entry?.source === "string" &&
    entry.source !== "antigravity" &&
    SAFE_MARKETPLACE_SOURCE_RE.test(entry.source)
  ) {
    const installTarget = `${pluginName}@${entry.source}`;
    return {
      installSource: entry.source,
      installTarget,
      manualCommand: `agy plugin install ${installTarget}`,
    };
  }
  return fallback;
}

function cmdStatus(flags) {
  const asJson = Boolean(flags.json);
  const dataDir = resolveDataDir();
  const read = readUpdateState(dataDir);
  if (read.invalid) return emitInvalidState(asJson, read);
  const payload = buildStatusPayload({ pluginRoot: resolvePluginRoot(), dataDir, state: read.state });
  output(asJson, payload, formatStatusLines(payload));
  return 0;
}

async function cmdCheck(flags) {
  const asJson = Boolean(flags.json);
  if (isUpdateCheckDisabledByEnv()) {
    const payload = { ok: false, disabledByEnv: true, reason: "disabled_by_env" };
    output(asJson, payload, ["update check disabled by IGNIS_DISABLE_UPDATE_CHECK"]);
    return 1;
  }
  const dataDir = resolveDataDir();
  const read = readUpdateState(dataDir);
  if (read.invalid) return emitInvalidState(asJson, read);

  const result = await fetchLatestVersion({ timeoutMs: CLI_CHECK_TIMEOUT_MS });
  const current = readUpdateState(dataDir);
  if (current.invalid) return emitInvalidState(asJson, current);
  const nextState = applyCheckResult(current.state, result);
  writeUpdateState(dataDir, nextState);

  const statusPayload = buildStatusPayload({ pluginRoot: resolvePluginRoot(), dataDir, state: nextState });
  const payload = result.ok
    ? { ok: true, ...statusPayload }
    : { ok: false, reason: result.reason, ...statusPayload };
  const lines = [
    `check: ${result.ok ? "ok" : `failed (${result.reason})`}`,
    ...formatStatusLines(statusPayload),
  ];
  output(asJson, payload, lines);
  return result.ok ? 0 : 1;
}

function cmdSnooze(flags) {
  const asJson = Boolean(flags.json);
  let hours = SNOOZE_DEFAULT_HOURS;
  if (flags.hours !== undefined) {
    if (typeof flags.hours !== "string" || !/^\d+$/.test(flags.hours)) {
      process.stderr.write(`invalid --hours value: must be an integer between 1 and ${SNOOZE_MAX_HOURS}\n${USAGE}\n`);
      return 2;
    }
    const parsed = Number(flags.hours);
    if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > SNOOZE_MAX_HOURS) {
      process.stderr.write(`invalid --hours value: must be an integer between 1 and ${SNOOZE_MAX_HOURS}\n${USAGE}\n`);
      return 2;
    }
    hours = parsed;
  }
  const dataDir = resolveDataDir();
  const read = readUpdateState(dataDir);
  if (read.invalid) return emitInvalidState(asJson, read);

  const nextState = applySnooze(read.state, { hours });
  writeUpdateState(dataDir, nextState);
  const payload = { ok: true, hours, snoozeUntil: nextState.snoozeUntil };
  output(asJson, payload, [`snoozed update alerts for ${hours}h until ${nextState.snoozeUntil}`]);
  return 0;
}

function cmdSkip(positional, flags) {
  const asJson = Boolean(flags.json);
  if (positional.length !== 2) {
    process.stderr.write(`skip requires exactly one semver version argument\n${USAGE}\n`);
    return 2;
  }
  const version = parseStableSemver(positional[1]);
  if (!version) {
    process.stderr.write(`invalid semver version: ${positional[1]}\n${USAGE}\n`);
    return 2;
  }
  const dataDir = resolveDataDir();
  const read = readUpdateState(dataDir);
  if (read.invalid) return emitInvalidState(asJson, read);

  const nextState = applySkipVersion(read.state, version);
  writeUpdateState(dataDir, nextState);
  const payload = {
    ok: true,
    skippedVersion: version,
    snoozeUntil: nextState.snoozeUntil,
    skippedVersions: nextState.skippedVersions,
  };
  output(asJson, payload, [`skipped version ${version}`]);
  return 0;
}

function cmdEnable(flags) {
  const asJson = Boolean(flags.json);
  const dataDir = resolveDataDir();
  const read = readUpdateState(dataDir);
  if (read.invalid) return emitInvalidState(asJson, read);

  saveOnboardingState(dataDir, { updateAlerts: { enabled: true } });
  if (read.exists) {
    writeUpdateState(dataDir, { ...read.state, snoozeUntil: null });
  }
  const payload = { ok: true, alertsEnabled: true, snoozeUntil: null };
  output(asJson, payload, ["update alerts enabled"]);
  return 0;
}

function cmdDisable(flags) {
  const asJson = Boolean(flags.json);
  const dataDir = resolveDataDir();
  saveOnboardingState(dataDir, { updateAlerts: { enabled: false } });
  const payload = { ok: true, alertsEnabled: false };
  output(asJson, payload, ["update alerts disabled"]);
  return 0;
}

async function cmdInstall(flags) {
  const asJson = Boolean(flags.json);
  const pluginRoot = resolvePluginRoot();
  const dataDir = resolveDataDir();
  const read = readUpdateState(dataDir);
  if (read.invalid) return emitInvalidState(asJson, read);

  const state = read.state;
  const fallbackUrl = resolveReleaseUrl(state.latestVersion, null);
  const previousVersion = readInstalledVersion(pluginRoot);

  const location = classifyInstallLocation(pluginRoot, os.homedir());
  if (location.kind === "local_checkout") {
    const payload = {
      status: "local_checkout",
      installed: false,
      reason: location.reason,
      manualCommand: DEFAULT_MANUAL_COMMAND,
      releaseUrl: fallbackUrl,
    };
    output(asJson, payload, [
      `refusing to install over local checkout: ${location.reason}`,
      `manual command: ${payload.manualCommand}`,
      `release: ${payload.releaseUrl}`,
    ]);
    return 1;
  }

  const agyCmd = (process.env.IGNIS_AGY_CMD || "").trim() || "agy";
  const detected = detectCli(agyCmd);
  if (!detected.available) {
    const payload = {
      status: "manual_required",
      installed: false,
      reason: "agy CLI not found on PATH",
      manualCommand: DEFAULT_MANUAL_COMMAND,
      releaseUrl: fallbackUrl,
    };
    output(asJson, payload, [
      "agy CLI not found on PATH",
      `manual command: ${payload.manualCommand}`,
      `release: ${payload.releaseUrl}`,
    ]);
    return 1;
  }

  const { installSource, installTarget, manualCommand } = await resolveInstallTarget(agyCmd, "ignis-swarm");

  let daemonStopped;
  try {
    daemonStopped = await stopDaemon(dataDir);
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    const payload = {
      status: "daemon_stop_failed",
      installed: false,
      error,
      installSource,
      installTarget,
      manualCommand,
      releaseUrl: fallbackUrl,
    };
    output(asJson, payload, [
      `failed to stop ignis-broker daemon: ${error}`,
      `manual command: ${manualCommand}`,
      `release: ${fallbackUrl}`,
    ]);
    return 1;
  }

  leaveCurrentFolder();

  const installRes = await runCommandBounded(agyCmd, ["plugin", "install", installTarget], {
    timeoutMs: INSTALL_TIMEOUT_MS,
    cwd: os.tmpdir(),
    env: process.env,
  });

  if (!installRes.ok) {
    const payload = {
      status: "install_failed",
      installed: false,
      exitCode: installRes.exitCode,
      error: installRes.error,
      installSource,
      installTarget,
      manualCommand,
      releaseUrl: fallbackUrl,
    };
    output(asJson, payload, [
      `install failed (exit ${installRes.exitCode ?? "unknown"}): ${installRes.error}`,
      `manual command: ${manualCommand}`,
      `release: ${fallbackUrl}`,
    ]);
    return 1;
  }

  const installedVersion = readInstalledVersion(pluginRoot);
  if (installedVersion === null) {
    const payload = {
      status: "verify_failed",
      installed: false,
      previousVersion,
      installedVersion: null,
      daemonStopped,
      installSource,
      installTarget,
      error: "installed plugin.json is missing or has an invalid version",
      manualCommand,
      releaseUrl: fallbackUrl,
    };
    output(asJson, payload, [
      payload.error,
      `manual command: ${manualCommand}`,
      `release: ${fallbackUrl}`,
    ]);
    return 1;
  }

  const current = readUpdateState(dataDir);
  const { latestVersion, snoozeUntil, skippedVersions } = current.invalid ? state : current.state;
  const isAtLeastLatest = !latestVersion || compareSemver(installedVersion, latestVersion) >= 0;

  if (installedVersion === previousVersion) {
    const known = isAtLeastLatest ? "no newer version is known" : `${latestVersion} is the latest`;
    const reason = `agy reported success, but the installed version is still ${installedVersion}; ${known}`;
    const releaseUrl = resolveReleaseUrl(latestVersion, null);
    const payload = {
      status: "unchanged",
      installed: false,
      reason,
      previousVersion,
      installedVersion,
      latestVersion,
      daemonStopped,
      installSource,
      installTarget,
      manualCommand,
      releaseUrl,
    };
    output(asJson, payload, [
      reason,
      ...(isAtLeastLatest ? [] : [`manual command: ${manualCommand}`]),
      `release: ${releaseUrl}`,
    ]);
    return isAtLeastLatest ? 0 : 1;
  }

  if (!current.invalid) {
    writeUpdateState(dataDir, {
      version: 1,
      lastCheckedAt: new Date().toISOString(),
      lastErrorAt: null,
      latestVersion: isAtLeastLatest ? installedVersion : latestVersion,
      snoozeUntil: snoozeUntil === state.snoozeUntil ? null : snoozeUntil,
      skippedVersions: isAtLeastLatest
        ? skippedVersions.filter((entry) => entry !== installedVersion)
        : [...skippedVersions],
    });
  }

  const payload = {
    status: "installed",
    installed: true,
    previousVersion,
    installedVersion,
    daemonStopped,
    installSource,
    installTarget,
    releaseUrl: resolveReleaseUrl(installedVersion, latestVersion),
    nextStep: "Restart Antigravity or reload plugins to activate the updated version.",
  };
  output(asJson, payload, [
    `installed ignis-swarm ${installedVersion} (from ${installSource})`,
    `release: ${payload.releaseUrl}`,
    payload.nextStep,
  ]);
  return 0;
}

export async function main(argv = process.argv.slice(2)) {
  let parsed;
  try {
    parsed = parseFlags(argv, { booleanFlags: BOOLEAN_FLAGS, valueFlags: VALUE_FLAGS });
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n${USAGE}\n`);
    return 2;
  }

  const { positional, flags } = parsed;
  const command = positional[0];
  if (flags.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  if (!command) {
    process.stderr.write(`${USAGE}\n`);
    return 2;
  }
  if (!Object.hasOwn(COMMAND_FLAGS, command)) {
    process.stderr.write(`unknown command: ${command}\n${USAGE}\n`);
    return 2;
  }
  try {
    assertAllowedFlags(COMMAND_FLAGS, command, flags);
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n${USAGE}\n`);
    return 2;
  }

  if (command !== "skip" && positional.length > 1) {
    process.stderr.write(`unexpected argument: ${positional[1]}\n${USAGE}\n`);
    return 2;
  }

  if (command === "status") return cmdStatus(flags);
  if (command === "check") return cmdCheck(flags);
  if (command === "snooze") return cmdSnooze(flags);
  if (command === "skip") return cmdSkip(positional, flags);
  if (command === "enable") return cmdEnable(flags);
  if (command === "disable") return cmdDisable(flags);
  return cmdInstall(flags);
}

if (isMainModule(import.meta.url)) {
  try {
    process.exitCode = await main();
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  }
}
