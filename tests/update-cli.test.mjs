import test from "node:test";
import assert from "node:assert/strict";
import childProcess, { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { initGitRepo, isolatedEnv, killIfOwn, runGit, runNode, BROKER_ENTRY, waitUntil } from "./helpers.mjs";
import { classifyInstallLocation, resolveInstallTarget } from "../scripts/ignis-update.mjs";
import { writeUpdateState, updateStatePath, PLUGIN_REPO_URL } from "../scripts/lib/update-check.mjs";
import { loadOnboardingState } from "../scripts/broker/onboarding.mjs";
import { ensureDaemon, readDaemonInfo, isPidAlive } from "../scripts/broker/lifecycle.mjs";

const UPDATE_CLI = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "scripts",
  "ignis-update.mjs"
);

function runNodeAsync(scriptPath, args = [], { env, cwd, timeoutMs = 15_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath, ...args], {
      env,
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr, timedOut });
    });
  });
}

function trySymlink(target, linkPath, type = "file") {
  try {
    fs.symlinkSync(target, linkPath, type);
    return true;
  } catch (err) {
    if (err?.code === "EPERM" || err?.code === "EACCES") return false;
    throw err;
  }
}

async function withMockReleaseServer(t, handler) {
  let requests = 0;
  const server = http.createServer((req, res) => {
    requests += 1;
    handler(req, res);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}/magalz/ignis-swarm/releases/latest`,
    getRequests: () => requests,
  };
}

function setupManagedPlugin(dirs, version = "1.4.0") {
  const pluginsDir = path.join(dirs.home, ".gemini", "config", "plugins");
  const pluginRoot = path.join(pluginsDir, "ignis-swarm");
  fs.mkdirSync(pluginRoot, { recursive: true });
  if (version !== null) {
    fs.writeFileSync(
      path.join(pluginRoot, "plugin.json"),
      JSON.stringify({ name: "ignis-swarm", version }, null, 2),
      "utf8"
    );
  }
  return { pluginsDir, pluginRoot };
}

function createFakeAgy(dir, config) {
  const binDir = path.join(dir, "fake-bin");
  fs.mkdirSync(binDir, { recursive: true });
  const logFile = path.join(binDir, "agy-calls.jsonl");
  const scriptPath = path.join(binDir, "fake-agy.mjs");
  fs.writeFileSync(
    scriptPath,
    `import fs from "node:fs";
import path from "node:path";
const cfg = ${JSON.stringify({ ...config, logFile })};
const args = process.argv.slice(2);
fs.appendFileSync(cfg.logFile, JSON.stringify({ args, cwd: process.cwd() }) + "\\n", "utf8");
if (args[0] === "plugin" && args[1] === "list") {
  if (cfg.listExitCode) {
    process.stderr.write(cfg.listStderr || "list failed\\n");
    process.exit(cfg.listExitCode);
  }
  process.stdout.write(typeof cfg.listOutput === "string" ? cfg.listOutput : JSON.stringify(cfg.listJson ?? []));
  process.exit(0);
}
if (args[0] === "plugin" && args[1] === "install") {
  if (cfg.installExitCode) {
    process.stderr.write(cfg.installStderr || "install failed\\n");
    process.exit(cfg.installExitCode);
  }
  if (cfg.afterInstallPluginJson !== undefined && cfg.pluginRoot) {
    const file = path.join(cfg.pluginRoot, "plugin.json");
    if (cfg.afterInstallPluginJson === null) {
      fs.rmSync(file, { force: true });
    } else {
      fs.writeFileSync(file, cfg.afterInstallPluginJson, "utf8");
    }
  }
  if (cfg.stateDuringInstall) fs.writeFileSync(cfg.stateDuringInstall.file, JSON.stringify(cfg.stateDuringInstall.state), "utf8");
  process.stdout.write(cfg.installStdout || "installed\\n");
  process.exit(0);
}
process.stderr.write("unexpected args: " + JSON.stringify(args) + "\\n");
process.exit(2);
`,
    "utf8"
  );

  if (process.platform === "win32") {
    const cmdPath = path.join(binDir, "agy.cmd");
    fs.writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "%~dp0fake-agy.mjs" %*\r\n`, "utf8");
    return { agyCmd: cmdPath, logFile };
  }
  const shPath = path.join(binDir, "agy");
  fs.writeFileSync(shPath, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, "utf8");
  fs.chmodSync(shPath, 0o755);
  return { agyCmd: shPath, logFile };
}

function readAgyCalls(logFile) {
  if (!fs.existsSync(logFile)) return [];
  return fs
    .readFileSync(logFile, "utf8")
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

test("help, unknown commands, and bad flags return expected exit codes", (t) => {
  const iso = isolatedEnv();
  t.after(() => iso.cleanup());

  const helpRes = runNode(UPDATE_CLI, ["--help"], { env: iso.env });
  assert.equal(helpRes.status, 0);
  assert.match(helpRes.stdout, /usage: ignis-update/i);

  const noCmdRes = runNode(UPDATE_CLI, [], { env: iso.env });
  assert.equal(noCmdRes.status, 2);
  assert.match(noCmdRes.stderr, /usage: ignis-update/i);

  const unknownCmd = runNode(UPDATE_CLI, ["bogus"], { env: iso.env });
  assert.equal(unknownCmd.status, 2);
  assert.match(unknownCmd.stderr, /unknown command/i);
  assert.match(unknownCmd.stderr, /usage: ignis-update/i);

  const badFlag = runNode(UPDATE_CLI, ["status", "--nope"], { env: iso.env });
  assert.equal(badFlag.status, 2);
  assert.match(badFlag.stderr, /usage: ignis-update/i);

  const disallowedFlag = runNode(UPDATE_CLI, ["status", "--hours", "12"], { env: iso.env });
  assert.equal(disallowedFlag.status, 2);
  assert.match(disallowedFlag.stderr, /usage: ignis-update/i);
});

test("status reads local state without network and rejects corrupt or symlinked update-state.json", (t) => {
  const iso = isolatedEnv();
  t.after(() => iso.cleanup());
  const { pluginRoot } = setupManagedPlugin(iso.dirs, "1.4.0");
  const env = { ...iso.env, IGNIS_PLUGIN_ROOT: pluginRoot };

  const initial = runNode(UPDATE_CLI, ["status", "--json"], { env });
  assert.equal(initial.status, 0);
  const data = JSON.parse(initial.stdout);
  assert.equal(data.currentVersion, "1.4.0");
  assert.equal(data.latestVersion, null);
  assert.equal(data.updateAvailable, false);
  assert.equal(data.alertsEnabled, false);
  assert.equal(data.shouldNotify, false);

  fs.writeFileSync(updateStatePath(iso.dirs.brokerData), "{corrupt", "utf8");
  const corruptRes = runNode(UPDATE_CLI, ["status", "--json"], { env });
  assert.equal(corruptRes.status, 1);

  fs.rmSync(updateStatePath(iso.dirs.brokerData), { force: true });
  const target = path.join(iso.dirs.root, "real-state.json");
  fs.writeFileSync(target, JSON.stringify({ version: 1, lastCheckedAt: null, lastErrorAt: null, latestVersion: null, snoozeUntil: null, skippedVersions: [] }), "utf8");
  if (trySymlink(target, updateStatePath(iso.dirs.brokerData), "file")) {
    const symRes = runNode(UPDATE_CLI, ["status", "--json"], { env });
    assert.equal(symRes.status, 1);
  }
});

test("check fetches latest version via 302 redirect, persists state, and respects IGNIS_DISABLE_UPDATE_CHECK=1", async (t) => {
  const iso = isolatedEnv();
  t.after(() => iso.cleanup());
  const { pluginRoot } = setupManagedPlugin(iso.dirs, "1.4.0");

  const mock = await withMockReleaseServer(t, (_req, res) => {
    res.writeHead(302, { Location: "/magalz/ignis-swarm/releases/tag/v1.5.0" });
    res.end();
  });

  const disabledEnv = {
    ...iso.env,
    IGNIS_PLUGIN_ROOT: pluginRoot,
    IGNIS_UPDATE_URL: mock.url,
    IGNIS_DISABLE_UPDATE_CHECK: "1",
  };
  const disabledRes = await runNodeAsync(UPDATE_CLI, ["check", "--json"], { env: disabledEnv });
  assert.equal(disabledRes.status, 1);
  const disabledJson = JSON.parse(disabledRes.stdout);
  assert.deepEqual(disabledJson, { ok: false, disabledByEnv: true, reason: "disabled_by_env" });
  assert.equal(mock.getRequests(), 0);

  const liveEnv = {
    ...iso.env,
    IGNIS_PLUGIN_ROOT: pluginRoot,
    IGNIS_UPDATE_URL: mock.url,
  };
  const okRes = await runNodeAsync(UPDATE_CLI, ["check", "--json"], { env: liveEnv });
  assert.equal(okRes.status, 0);
  const okJson = JSON.parse(okRes.stdout);
  assert.equal(okJson.ok, true);
  assert.equal(okJson.currentVersion, "1.4.0");
  assert.equal(okJson.latestVersion, "1.5.0");
  assert.equal(okJson.updateAvailable, true);
  assert.equal(mock.getRequests(), 1);

  const failingMock = await withMockReleaseServer(t, (_req, res) => {
    res.writeHead(500);
    res.end();
  });
  const failRes = await runNodeAsync(UPDATE_CLI, ["check", "--json"], {
    env: { ...liveEnv, IGNIS_UPDATE_URL: failingMock.url },
  });
  assert.equal(failRes.status, 1);
  const failJson = JSON.parse(failRes.stdout);
  assert.equal(failJson.ok, false);
  assert.equal(failJson.reason, "http_500");
  assert.ok(failJson.lastErrorAt);
});

test("snooze supports default 24h, explicit --hours, and rejects invalid --hours with exit 2", (t) => {
  const iso = isolatedEnv();
  t.after(() => iso.cleanup());
  const { pluginRoot } = setupManagedPlugin(iso.dirs, "1.4.0");
  const env = { ...iso.env, IGNIS_PLUGIN_ROOT: pluginRoot };

  const defRes = runNode(UPDATE_CLI, ["snooze", "--json"], { env });
  assert.equal(defRes.status, 0);
  const defJson = JSON.parse(defRes.stdout);
  assert.equal(defJson.hours, 24);
  assert.ok(Date.parse(defJson.snoozeUntil) > Date.now() + 23 * 3_600_000);

  const customRes = runNode(UPDATE_CLI, ["snooze", "--hours", "48", "--json"], { env });
  assert.equal(customRes.status, 0);
  const customJson = JSON.parse(customRes.stdout);
  assert.equal(customJson.hours, 48);
  assert.ok(Date.parse(customJson.snoozeUntil) > Date.now() + 47 * 3_600_000);

  for (const bad of ["0", "721", "-5", "12.5", "abc", "1e2"]) {
    const badRes = runNode(UPDATE_CLI, ["snooze", "--hours", bad], { env });
    assert.equal(badRes.status, 2, `expected exit 2 for --hours ${bad}`);
  }
});

test("skip adds semver, clears snoozeUntil, and validates positional argument", (t) => {
  const iso = isolatedEnv();
  t.after(() => iso.cleanup());
  const { pluginRoot } = setupManagedPlugin(iso.dirs, "1.4.0");
  const env = { ...iso.env, IGNIS_PLUGIN_ROOT: pluginRoot };

  assert.equal(runNode(UPDATE_CLI, ["snooze"], { env }).status, 0);

  const skipRes = runNode(UPDATE_CLI, ["skip", "v1.5.0", "--json"], { env });
  assert.equal(skipRes.status, 0);
  const skipJson = JSON.parse(skipRes.stdout);
  assert.equal(skipJson.snoozeUntil, null);
  assert.deepEqual(skipJson.skippedVersions, ["1.5.0"]);

  assert.equal(runNode(UPDATE_CLI, ["skip"], { env }).status, 2);
  assert.equal(runNode(UPDATE_CLI, ["skip", "1.5.0-rc.1"], { env }).status, 2);
  assert.equal(runNode(UPDATE_CLI, ["skip", "1.5.0", "1.6.0"], { env }).status, 2);
});

test("enable clears snoozeUntil and refuses corrupt state; disable succeeds even with corrupt state", (t) => {
  const iso = isolatedEnv();
  t.after(() => iso.cleanup());
  const { pluginRoot } = setupManagedPlugin(iso.dirs, "1.4.0");
  const env = { ...iso.env, IGNIS_PLUGIN_ROOT: pluginRoot };

  assert.equal(runNode(UPDATE_CLI, ["snooze"], { env }).status, 0);
  const enRes = runNode(UPDATE_CLI, ["enable", "--json"], { env });
  assert.equal(enRes.status, 0);
  assert.equal(loadOnboardingState(iso.dirs.brokerData).updateAlerts.enabled, true);

  const statusAfterEnable = JSON.parse(runNode(UPDATE_CLI, ["status", "--json"], { env }).stdout);
  assert.equal(statusAfterEnable.snoozeUntil, null);
  assert.equal(statusAfterEnable.alertsEnabled, true);

  fs.writeFileSync(updateStatePath(iso.dirs.brokerData), "not valid json", "utf8");
  const enCorrupt = runNode(UPDATE_CLI, ["enable", "--json"], { env });
  assert.equal(enCorrupt.status, 1);

  const disCorrupt = runNode(UPDATE_CLI, ["disable", "--json"], { env });
  assert.equal(disCorrupt.status, 0);
  assert.equal(loadOnboardingState(iso.dirs.brokerData).updateAlerts.enabled, false);
});

test("install refuses local_checkout for outside dir, missing plugins dir, symlink, .git dir, and .git file", (t) => {
  const iso = isolatedEnv();
  t.after(() => iso.cleanup());

  const outsideDir = path.join(iso.dirs.root, "outside-plugin");
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.writeFileSync(path.join(outsideDir, "plugin.json"), JSON.stringify({ version: "1.4.0" }), "utf8");

  const missingPluginsRes = runNode(UPDATE_CLI, ["install", "--json"], {
    env: { ...iso.env, IGNIS_PLUGIN_ROOT: outsideDir },
  });
  assert.equal(missingPluginsRes.status, 1);
  assert.equal(JSON.parse(missingPluginsRes.stdout).status, "local_checkout");

  const { pluginsDir, pluginRoot } = setupManagedPlugin(iso.dirs, "1.4.0");
  const outsideWithPluginsDir = runNode(UPDATE_CLI, ["install", "--json"], {
    env: { ...iso.env, IGNIS_PLUGIN_ROOT: outsideDir },
  });
  assert.equal(outsideWithPluginsDir.status, 1);
  const outJson = JSON.parse(outsideWithPluginsDir.stdout);
  assert.equal(outJson.status, "local_checkout");
  assert.equal(outJson.installed, false);
  assert.equal(outJson.manualCommand, `agy plugin install ${PLUGIN_REPO_URL}`);

  const gitDirPlugin = path.join(pluginsDir, "git-dir-plugin");
  fs.mkdirSync(path.join(gitDirPlugin, ".git"), { recursive: true });
  fs.writeFileSync(path.join(gitDirPlugin, "plugin.json"), JSON.stringify({ version: "1.4.0" }), "utf8");
  const gitDirRes = runNode(UPDATE_CLI, ["install", "--json"], {
    env: { ...iso.env, IGNIS_PLUGIN_ROOT: gitDirPlugin },
  });
  assert.equal(gitDirRes.status, 1);
  assert.equal(JSON.parse(gitDirRes.stdout).status, "local_checkout");

  const gitFilePlugin = path.join(pluginsDir, "git-file-plugin");
  fs.mkdirSync(gitFilePlugin, { recursive: true });
  fs.writeFileSync(path.join(gitFilePlugin, ".git"), "gitdir: /tmp/worktree\n", "utf8");
  fs.writeFileSync(path.join(gitFilePlugin, "plugin.json"), JSON.stringify({ version: "1.4.0" }), "utf8");
  const gitFileRes = runNode(UPDATE_CLI, ["install", "--json"], {
    env: { ...iso.env, IGNIS_PLUGIN_ROOT: gitFilePlugin },
  });
  assert.equal(gitFileRes.status, 1);
  assert.equal(JSON.parse(gitFileRes.stdout).status, "local_checkout");

  const symPlugin = path.join(pluginsDir, "sym-plugin");
  if (trySymlink(pluginRoot, symPlugin, "dir")) {
    const symRes = runNode(UPDATE_CLI, ["install", "--json"], {
      env: { ...iso.env, IGNIS_PLUGIN_ROOT: symPlugin },
    });
    assert.equal(symRes.status, 1);
    assert.equal(JSON.parse(symRes.stdout).status, "local_checkout");
  }
});

test("install accepts a clean clone of the official repository and refuses a dirty, ahead, foreign or unverifiable one", (t) => {
  const iso = isolatedEnv();
  t.after(() => iso.cleanup());
  const { pluginsDir } = setupManagedPlugin(iso.dirs, "1.4.0");

  const clone = (name, origin = `${PLUGIN_REPO_URL}.git`) => {
    const root = path.join(pluginsDir, name);
    initGitRepo(root, { env: iso.env, files: { "plugin.json": JSON.stringify({ name: "ignis-swarm", version: "1.4.0" }) } });
    runGit(root, ["remote", "add", "origin", origin], { env: iso.env });
    runGit(root, ["update-ref", "refs/remotes/origin/main", "HEAD"], { env: iso.env });
    return root;
  };
  const install = (pluginRoot) => {
    const { agyCmd, logFile } = createFakeAgy(path.join(iso.dirs.root, path.basename(pluginRoot)), {
      pluginRoot,
      listJson: [{ name: "ignis-swarm", source: "antigravity" }],
      afterInstallPluginJson: JSON.stringify({ name: "ignis-swarm", version: "1.5.0" }),
    });
    const res = runNode(UPDATE_CLI, ["install", "--json"], {
      env: { ...iso.env, IGNIS_PLUGIN_ROOT: pluginRoot, IGNIS_AGY_CMD: agyCmd },
    });
    return { res, data: JSON.parse(res.stdout), calls: readAgyCalls(logFile) };
  };

  const clean = install(clone("clean"));
  assert.equal(clean.res.status, 0, clean.res.stderr || clean.res.stdout);
  assert.equal(clean.data.status, "installed");
  assert.deepEqual(clean.calls[1].args, ["plugin", "install", PLUGIN_REPO_URL]);

  const dirtyRoot = clone("dirty");
  fs.writeFileSync(path.join(dirtyRoot, "local-edit.txt"), "work in progress");
  const aheadRoot = clone("ahead");
  runGit(aheadRoot, ["commit", "--allow-empty", "-m", "local work"], { env: iso.env });
  const otherBranchRoot = clone("other-branch");
  runGit(otherBranchRoot, ["checkout", "-b", "wip"], { env: iso.env });
  runGit(otherBranchRoot, ["commit", "--allow-empty", "-m", "wip commit"], { env: iso.env });
  runGit(otherBranchRoot, ["checkout", "main"], { env: iso.env });
  const stashedRoot = clone("stashed");
  fs.writeFileSync(path.join(stashedRoot, "plugin.json"), JSON.stringify({ name: "ignis-swarm", version: "1.4.1" }), "utf8");
  runGit(stashedRoot, ["stash", "push", "-m", "wip"], { env: iso.env });
  const taggedRoot = clone("tagged");
  runGit(taggedRoot, ["checkout", "--detach"], { env: iso.env });
  runGit(taggedRoot, ["commit", "--allow-empty", "-m", "tagged work"], { env: iso.env });
  runGit(taggedRoot, ["tag", "local-wip"], { env: iso.env });
  runGit(taggedRoot, ["checkout", "main"], { env: iso.env });
  const resetRoot = clone("reset");
  runGit(resetRoot, ["commit", "--allow-empty", "-m", "dropped work"], { env: iso.env });
  runGit(resetRoot, ["reset", "--hard", "origin/main"], { env: iso.env });
  const customRefRoot = clone("custom-ref");
  runGit(customRefRoot, ["commit", "--allow-empty", "-m", "kept under a ref"], { env: iso.env });
  runGit(customRefRoot, ["update-ref", "refs/wip/x", "HEAD"], { env: iso.env });
  runGit(customRefRoot, ["reset", "--hard", "origin/main"], { env: iso.env });
  runGit(customRefRoot, ["reflog", "expire", "--expire=now", "--all"], { env: iso.env });
  const hiddenEdit = (flag) => {
    const root = clone(flag);
    runGit(root, ["update-index", `--${flag}`, "plugin.json"], { env: iso.env });
    fs.writeFileSync(path.join(root, "plugin.json"), JSON.stringify({ name: "ignis-swarm", version: "1.4.2" }), "utf8");
    return root;
  };
  const foreignRoot = clone("foreign", "https://github.com/someone-else/ignis-swarm.git");
  const noOriginRoot = path.join(pluginsDir, "no-origin");
  initGitRepo(noOriginRoot, { env: iso.env, files: { "plugin.json": JSON.stringify({ version: "1.4.0" }) } });

  for (const [pluginRoot, reason] of [
    [dirtyRoot, /local changes/],
    [aheadRoot, /local commits/],
    [otherBranchRoot, /local commits/],
    [stashedRoot, /local commits/],
    [taggedRoot, /local commits/],
    [resetRoot, /local commits/],
    [customRefRoot, /local commits/],
    [hiddenEdit("assume-unchanged"), /local changes/],
    [hiddenEdit("skip-worktree"), /local changes/],
    [foreignRoot, /not a clone of/],
    [noOriginRoot, /not a clone of/],
  ]) {
    const refused = install(pluginRoot);
    assert.equal(refused.res.status, 1, path.basename(pluginRoot));
    assert.equal(refused.data.status, "local_checkout", path.basename(pluginRoot));
    assert.match(refused.data.reason, reason, path.basename(pluginRoot));
    assert.equal(refused.calls.length, 0, path.basename(pluginRoot));
  }

  const emptyPath = path.join(iso.dirs.root, "empty-path");
  fs.mkdirSync(emptyPath);
  const envWithoutPath = Object.fromEntries(Object.entries(iso.env).filter(([key]) => !/^path$/i.test(key)));
  const withoutGit = runNode(UPDATE_CLI, ["install", "--json"], {
    env: { ...envWithoutPath, IGNIS_PLUGIN_ROOT: clone("git-missing"), PATH: emptyPath },
  });
  assert.equal(withoutGit.status, 1);
  const withoutGitData = JSON.parse(withoutGit.stdout);
  assert.equal(withoutGitData.status, "local_checkout");
  assert.match(withoutGitData.reason, /could not be verified/);
});

test("install accepts a shallow clone of the official repository", (t) => {
  const iso = isolatedEnv();
  t.after(() => iso.cleanup());
  const { pluginsDir } = setupManagedPlugin(iso.dirs, "1.4.0");
  const upstream = path.join(iso.dirs.root, "upstream");
  initGitRepo(upstream, { env: iso.env, files: { "plugin.json": JSON.stringify({ name: "ignis-swarm", version: "1.4.0" }) } });
  runGit(upstream, ["commit", "--allow-empty", "-m", "second"], { env: iso.env });
  const shallowRoot = path.join(pluginsDir, "shallow");
  runGit(iso.dirs.root, ["clone", "--depth", "1", pathToFileURL(upstream).href, shallowRoot], { env: iso.env });
  runGit(shallowRoot, ["remote", "set-url", "origin", `${PLUGIN_REPO_URL}.git`], { env: iso.env });
  assert.deepEqual(classifyInstallLocation(shallowRoot, iso.dirs.home), { kind: "managed_global", reason: null });
});

test("install keeps a relative data folder where the update started", (t) => {
  const iso = isolatedEnv();
  t.after(() => iso.cleanup());
  const { pluginRoot } = setupManagedPlugin(iso.dirs, "1.4.0");
  const { agyCmd } = createFakeAgy(iso.dirs.root, {
    pluginRoot,
    listJson: [{ name: "ignis-swarm", source: "antigravity" }],
    afterInstallPluginJson: JSON.stringify({ name: "ignis-swarm", version: "1.5.0" }),
  });
  const start = path.join(iso.dirs.root, "start");
  fs.mkdirSync(start);
  const res = runNode(UPDATE_CLI, ["install", "--json"], {
    env: { ...iso.env, IGNIS_PLUGIN_ROOT: pluginRoot, IGNIS_AGY_CMD: agyCmd, IGNIS_BROKER_DATA: "relative-data" },
    cwd: start,
  });
  assert.equal(res.status, 0, res.stderr || res.stdout);
  assert.equal(fs.existsSync(updateStatePath(path.join(start, "relative-data"))), true);
  assert.equal(fs.existsSync(path.join(iso.dirs.home, "relative-data")), false);
});

test("install returns manual_required when agy CLI is missing", (t) => {
  const iso = isolatedEnv();
  t.after(() => iso.cleanup());
  const { pluginRoot } = setupManagedPlugin(iso.dirs, "1.4.0");

  const res = runNode(UPDATE_CLI, ["install", "--json"], {
    env: {
      ...iso.env,
      IGNIS_PLUGIN_ROOT: pluginRoot,
      IGNIS_AGY_CMD: "nonexistent-agy-cli-for-test-99999",
    },
  });
  assert.equal(res.status, 1);
  const data = JSON.parse(res.stdout);
  assert.equal(data.status, "manual_required");
  assert.equal(data.installed, false);
  assert.equal(data.manualCommand, `agy plugin install ${PLUGIN_REPO_URL}`);
});

test("install stops before agy and says what to do when it cannot confirm a daemon that does not answer", async (t) => {
  const iso = isolatedEnv();
  const { pluginRoot } = setupManagedPlugin(iso.dirs, "1.4.0");
  const { agyCmd, logFile } = createFakeAgy(iso.dirs.root, {
    pluginRoot,
    listJson: [{ name: "ignis-swarm", source: "antigravity" }],
    afterInstallPluginJson: JSON.stringify({ name: "ignis-swarm", version: "1.5.0" }),
  });
  const old = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", BROKER_ENTRY, "daemon"], { stdio: "ignore", windowsHide: true });
  t.after(() => {
    old.kill("SIGKILL");
    iso.cleanup();
  });
  await once(old, "spawn");
  const registration = path.join(iso.dirs.brokerData, "daemon.json");
  fs.writeFileSync(registration, JSON.stringify({ pid: old.pid, port: 1, token: "old-token", version: "0.0.1" }));

  const res = await runNodeAsync(UPDATE_CLI, ["install", "--json"], {
    env: { ...iso.env, IGNIS_PLUGIN_ROOT: pluginRoot, IGNIS_AGY_CMD: agyCmd },
    timeoutMs: 30_000,
  });
  assert.equal(res.status, 1, res.stdout);
  const data = JSON.parse(res.stdout);
  assert.equal(data.status, "daemon_stop_failed");
  assert.match(data.error, new RegExp(`cannot confirm that pid ${old.pid} `));
  assert.ok(data.error.includes(registration), data.error);
  assert.equal(data.manualCommand, `agy plugin install ${PLUGIN_REPO_URL}`);
  assert.equal(readAgyCalls(logFile).length, 1, "agy was asked to install");
  assert.equal(old.exitCode === null && old.signalCode === null, true, "the unconfirmed process was ended");
});

test("install stops live broker daemon, runs from os.tmpdir() with GitHub target, and updates state", async (t) => {
  const iso = isolatedEnv();
  t.after(() => iso.cleanup());
  const { pluginRoot } = setupManagedPlugin(iso.dirs, "1.4.0");

  writeUpdateState(iso.dirs.brokerData, {
    version: 1,
    lastCheckedAt: "2026-11-30T10:00:00.000Z",
    lastErrorAt: "2026-11-30T11:00:00.000Z",
    latestVersion: "1.5.0",
    snoozeUntil: "2026-12-05T00:00:00.000Z",
    skippedVersions: ["1.5.0", "1.4.9"],
  });

  await ensureDaemon(iso.dirs.brokerHome, iso.dirs.brokerData, BROKER_ENTRY);
  const daemonBefore = readDaemonInfo(iso.dirs.brokerData);
  assert.ok(daemonBefore?.pid && isPidAlive(daemonBefore.pid));

  const { agyCmd, logFile } = createFakeAgy(iso.dirs.root, {
    pluginRoot,
    listJson: [{ name: "ignis-swarm", source: "antigravity" }],
    afterInstallPluginJson: JSON.stringify({ name: "ignis-swarm", version: "1.5.0" }),
  });

  const res = await runNodeAsync(UPDATE_CLI, ["install", "--json"], {
    env: { ...iso.env, IGNIS_PLUGIN_ROOT: pluginRoot, IGNIS_AGY_CMD: agyCmd },
    cwd: pluginRoot,
  });
  assert.equal(res.status, 0, res.stderr || res.stdout);
  const data = JSON.parse(res.stdout);
  assert.equal(data.status, "installed");
  assert.equal(data.installed, true);
  assert.equal(data.previousVersion, "1.4.0");
  assert.equal(data.installedVersion, "1.5.0");
  assert.equal(data.daemonStopped, true);
  assert.equal(data.installSource, "github");
  assert.equal(data.installTarget, PLUGIN_REPO_URL);
  assert.equal(data.releaseUrl, "https://github.com/magalz/ignis-swarm/releases/tag/v1.5.0");
  assert.ok(data.nextStep);

  await waitUntil("daemon stopped", () => !isPidAlive(daemonBefore.pid), 5000);

  const calls = readAgyCalls(logFile);
  assert.equal(calls.length, 2);
  const expectedTmp = fs.realpathSync.native(os.tmpdir());
  for (const call of calls) {
    const actualCwd = fs.realpathSync.native(call.cwd);
    if (process.platform === "win32") {
      assert.equal(actualCwd.toLowerCase(), expectedTmp.toLowerCase());
    } else {
      assert.equal(actualCwd, expectedTmp);
    }
  }
  assert.deepEqual(calls[0].args, ["plugin", "list", "--json"]);
  assert.deepEqual(calls[1].args, ["plugin", "install", PLUGIN_REPO_URL]);

  const statusAfter = JSON.parse(
    runNode(UPDATE_CLI, ["status", "--json"], {
      env: { ...iso.env, IGNIS_PLUGIN_ROOT: pluginRoot },
    }).stdout
  );
  assert.equal(statusAfter.snoozeUntil, null);
  assert.equal(statusAfter.lastErrorAt, null);
  assert.equal(statusAfter.latestVersion, "1.5.0");
  assert.deepEqual(statusAfter.skippedVersions, ["1.4.9"]);
});

test("install uses Marketplace target when agy plugin list reports a safe marketplace source and falls back for unsafe source", (t) => {
  const iso = isolatedEnv();
  t.after(() => iso.cleanup());
  const { pluginRoot } = setupManagedPlugin(iso.dirs, "1.4.0");

  const mp = createFakeAgy(path.join(iso.dirs.root, "mp"), {
    pluginRoot,
    listJson: [{ name: "ignis-swarm", source: "antigravity-plugins-partners" }],
    afterInstallPluginJson: JSON.stringify({ name: "ignis-swarm", version: "1.5.0" }),
  });

  const mpRes = runNode(UPDATE_CLI, ["install", "--json"], {
    env: { ...iso.env, IGNIS_PLUGIN_ROOT: pluginRoot, IGNIS_AGY_CMD: mp.agyCmd },
  });
  assert.equal(mpRes.status, 0, mpRes.stderr || mpRes.stdout);
  const mpData = JSON.parse(mpRes.stdout);
  assert.equal(mpData.status, "installed");
  assert.equal(mpData.installSource, "antigravity-plugins-partners");
  assert.equal(mpData.installTarget, "ignis-swarm@antigravity-plugins-partners");
  const mpCalls = readAgyCalls(mp.logFile);
  assert.deepEqual(mpCalls[1].args, ["plugin", "install", "ignis-swarm@antigravity-plugins-partners"]);

  const unsafe = createFakeAgy(path.join(iso.dirs.root, "unsafe"), {
    pluginRoot,
    listJson: [{ name: "ignis-swarm", source: "bad;source/../../evil" }],
    afterInstallPluginJson: JSON.stringify({ name: "ignis-swarm", version: "1.5.1" }),
  });

  const unsafeRes = runNode(UPDATE_CLI, ["install", "--json"], {
    env: { ...iso.env, IGNIS_PLUGIN_ROOT: pluginRoot, IGNIS_AGY_CMD: unsafe.agyCmd },
  });
  assert.equal(unsafeRes.status, 0, unsafeRes.stderr || unsafeRes.stdout);
  const unsafeData = JSON.parse(unsafeRes.stdout);
  assert.equal(unsafeData.installSource, "github");
  assert.equal(unsafeData.installTarget, PLUGIN_REPO_URL);
});

const KNOWN_UPDATE = {
  version: 1,
  lastCheckedAt: "2026-11-30T10:00:00.000Z",
  lastErrorAt: null,
  latestVersion: "1.5.0",
  snoozeUntil: "2026-12-05T00:00:00.000Z",
  skippedVersions: ["1.4.9"],
};

const readState = (dataDir) => JSON.parse(fs.readFileSync(updateStatePath(dataDir), "utf8"));

for (const { title, latestVersion, exitCode, text } of [
  { title: "a newer version is known", latestVersion: "1.5.0", exitCode: 1, text: /1\.4\.0; 1\.5\.0 is the latest\nmanual command: / },
  { title: "no newer version is known", latestVersion: "1.4.0", exitCode: 0, text: /1\.4\.0; no newer version is known\nrelease: / },
]) {
  test(`install says that the version did not change and leaves the update state alone when ${title}`, (t) => {
    const iso = isolatedEnv();
    t.after(() => iso.cleanup());
    const { pluginRoot } = setupManagedPlugin(iso.dirs, "1.4.0");
    const known = { ...KNOWN_UPDATE, latestVersion };
    writeUpdateState(iso.dirs.brokerData, known);
    const { agyCmd } = createFakeAgy(iso.dirs.root, { pluginRoot, listJson: [] });
    const env = { ...iso.env, IGNIS_PLUGIN_ROOT: pluginRoot, IGNIS_AGY_CMD: agyCmd };

    const res = runNode(UPDATE_CLI, ["install", "--json"], { env });
    const data = JSON.parse(res.stdout);
    assert.equal(data.status, "unchanged");
    assert.equal(data.installed, false);
    assert.equal(data.previousVersion, "1.4.0");
    assert.equal(data.installedVersion, "1.4.0");
    assert.equal(data.latestVersion, latestVersion);
    assert.equal(data.manualCommand, `agy plugin install ${PLUGIN_REPO_URL}`);
    assert.equal(res.status, exitCode);
    assert.deepEqual(readState(iso.dirs.brokerData), known);

    const plain = runNode(UPDATE_CLI, ["install"], { env });
    assert.equal(plain.status, exitCode);
    assert.match(plain.stdout.replaceAll("\r\n", "\n"), text);
  });
}

test("a skip or a snooze made while check waits for the network is kept", async (t) => {
  const iso = isolatedEnv();
  t.after(() => iso.cleanup());
  const { pluginRoot } = setupManagedPlugin(iso.dirs, "1.4.0");
  const snoozeUntil = "2027-01-05T00:00:00.000Z";
  writeUpdateState(iso.dirs.brokerData, { ...KNOWN_UPDATE, snoozeUntil: null });
  const server = await withMockReleaseServer(t, (_req, res) => {
    writeUpdateState(iso.dirs.brokerData, { ...KNOWN_UPDATE, snoozeUntil, skippedVersions: ["1.4.9", "1.5.0"] });
    res.writeHead(302, { Location: "/magalz/ignis-swarm/releases/tag/v1.6.0" });
    res.end();
  });
  const res = await runNodeAsync(UPDATE_CLI, ["check", "--json"], {
    env: { ...iso.env, IGNIS_PLUGIN_ROOT: pluginRoot, IGNIS_UPDATE_URL: server.url },
  });
  assert.equal(res.status, 0, res.stderr || res.stdout);
  const state = readState(iso.dirs.brokerData);
  assert.equal(state.latestVersion, "1.6.0");
  assert.equal(state.snoozeUntil, snoozeUntil);
  assert.deepEqual(state.skippedVersions, ["1.4.9", "1.5.0"]);
  assert.deepEqual(JSON.parse(res.stdout).skippedVersions, ["1.4.9", "1.5.0"]);
});

test("a skip or a snooze made while agy installs is kept", (t) => {
  const iso = isolatedEnv();
  t.after(() => iso.cleanup());
  const { pluginRoot } = setupManagedPlugin(iso.dirs, "1.4.0");
  const snoozeUntil = "2027-01-05T00:00:00.000Z";
  writeUpdateState(iso.dirs.brokerData, KNOWN_UPDATE);
  const { agyCmd } = createFakeAgy(iso.dirs.root, {
    pluginRoot,
    listJson: [],
    afterInstallPluginJson: JSON.stringify({ name: "ignis-swarm", version: "1.5.0" }),
    stateDuringInstall: {
      file: updateStatePath(iso.dirs.brokerData),
      state: { ...KNOWN_UPDATE, latestVersion: "1.6.0", snoozeUntil, skippedVersions: ["1.4.9", "1.6.0"] },
    },
  });
  const res = runNode(UPDATE_CLI, ["install", "--json"], {
    env: { ...iso.env, IGNIS_PLUGIN_ROOT: pluginRoot, IGNIS_AGY_CMD: agyCmd },
  });
  assert.equal(res.status, 0, res.stderr || res.stdout);
  assert.equal(JSON.parse(res.stdout).status, "installed");
  const state = readState(iso.dirs.brokerData);
  assert.equal(state.latestVersion, "1.6.0");
  assert.equal(state.snoozeUntil, snoozeUntil);
  assert.deepEqual(state.skippedVersions, ["1.4.9", "1.6.0"]);
});

test("an unchanged install names the latest version recorded meanwhile, in the version and in the address", (t) => {
  const iso = isolatedEnv();
  t.after(() => iso.cleanup());
  const { pluginRoot } = setupManagedPlugin(iso.dirs, "1.4.0");
  writeUpdateState(iso.dirs.brokerData, KNOWN_UPDATE);
  const { agyCmd } = createFakeAgy(iso.dirs.root, {
    pluginRoot,
    listJson: [],
    stateDuringInstall: { file: updateStatePath(iso.dirs.brokerData), state: { ...KNOWN_UPDATE, latestVersion: "1.6.0" } },
  });
  const res = runNode(UPDATE_CLI, ["install", "--json"], {
    env: { ...iso.env, IGNIS_PLUGIN_ROOT: pluginRoot, IGNIS_AGY_CMD: agyCmd },
  });
  const data = JSON.parse(res.stdout);
  assert.equal(data.latestVersion, "1.6.0");
  assert.match(data.releaseUrl, /\/v1\.6\.0$/);
});

test("an unchanged install with a state damaged meanwhile still knows the newer version", (t) => {
  const iso = isolatedEnv();
  t.after(() => iso.cleanup());
  const { pluginRoot } = setupManagedPlugin(iso.dirs, "1.4.0");
  writeUpdateState(iso.dirs.brokerData, KNOWN_UPDATE);
  const { agyCmd } = createFakeAgy(iso.dirs.root, {
    pluginRoot,
    listJson: [],
    stateDuringInstall: { file: updateStatePath(iso.dirs.brokerData), state: "damaged" },
  });
  const res = runNode(UPDATE_CLI, ["install", "--json"], {
    env: { ...iso.env, IGNIS_PLUGIN_ROOT: pluginRoot, IGNIS_AGY_CMD: agyCmd },
  });
  assert.equal(res.status, 1);
  assert.equal(JSON.parse(res.stdout).latestVersion, "1.5.0");
  assert.equal(readState(iso.dirs.brokerData), "damaged");
});

test("check leaves an update state alone that was damaged while it waited", async (t) => {
  const iso = isolatedEnv();
  t.after(() => iso.cleanup());
  const { pluginRoot } = setupManagedPlugin(iso.dirs, "1.4.0");
  writeUpdateState(iso.dirs.brokerData, KNOWN_UPDATE);
  const file = updateStatePath(iso.dirs.brokerData);
  const server = await withMockReleaseServer(t, (_req, res) => {
    fs.writeFileSync(file, "{damaged");
    res.writeHead(302, { Location: "/magalz/ignis-swarm/releases/tag/v1.6.0" });
    res.end();
  });
  const res = await runNodeAsync(UPDATE_CLI, ["check", "--json"], {
    env: { ...iso.env, IGNIS_PLUGIN_ROOT: pluginRoot, IGNIS_UPDATE_URL: server.url },
  });
  assert.equal(res.status, 1);
  assert.equal(JSON.parse(res.stdout).invalidState, true);
  assert.equal(fs.readFileSync(file, "utf8"), "{damaged");
});

test("an update state damaged while agy installs is left alone, and the install is reported", (t) => {
  const iso = isolatedEnv();
  t.after(() => iso.cleanup());
  const { pluginRoot } = setupManagedPlugin(iso.dirs, "1.4.0");
  writeUpdateState(iso.dirs.brokerData, KNOWN_UPDATE);
  const { agyCmd } = createFakeAgy(iso.dirs.root, {
    pluginRoot,
    listJson: [],
    afterInstallPluginJson: JSON.stringify({ name: "ignis-swarm", version: "1.5.0" }),
    stateDuringInstall: { file: updateStatePath(iso.dirs.brokerData), state: "damaged" },
  });
  const res = runNode(UPDATE_CLI, ["install", "--json"], {
    env: { ...iso.env, IGNIS_PLUGIN_ROOT: pluginRoot, IGNIS_AGY_CMD: agyCmd },
  });
  assert.equal(res.status, 0, res.stderr || res.stdout);
  assert.equal(JSON.parse(res.stdout).status, "installed");
  assert.equal(readState(iso.dirs.brokerData), "damaged");
});

test("install reports verify_failed when plugin.json is missing or invalid after exit 0 and does not mark state updated", (t) => {
  const iso = isolatedEnv();
  t.after(() => iso.cleanup());
  const { pluginRoot } = setupManagedPlugin(iso.dirs, "1.4.0");
  writeUpdateState(iso.dirs.brokerData, {
    version: 1,
    lastCheckedAt: "2026-11-30T10:00:00.000Z",
    lastErrorAt: null,
    latestVersion: "1.5.0",
    snoozeUntil: "2026-12-05T00:00:00.000Z",
    skippedVersions: [],
  });

  const { agyCmd } = createFakeAgy(iso.dirs.root, {
    pluginRoot,
    listJson: [],
    afterInstallPluginJson: "{broken json",
  });

  const res = runNode(UPDATE_CLI, ["install", "--json"], {
    env: { ...iso.env, IGNIS_PLUGIN_ROOT: pluginRoot, IGNIS_AGY_CMD: agyCmd },
  });
  assert.equal(res.status, 1);
  const data = JSON.parse(res.stdout);
  assert.equal(data.status, "verify_failed");
  assert.equal(data.installed, false);
  assert.equal(data.previousVersion, "1.4.0");
  assert.equal(data.installedVersion, null);

  const statusAfter = JSON.parse(
    runNode(UPDATE_CLI, ["status", "--json"], {
      env: { ...iso.env, IGNIS_PLUGIN_ROOT: pluginRoot },
    }).stdout
  );
  assert.equal(statusAfter.snoozeUntil, "2026-12-05T00:00:00.000Z");
});

test("install reports install_failed when agy plugin install exits non-zero", (t) => {
  const iso = isolatedEnv();
  t.after(() => iso.cleanup());
  const { pluginRoot } = setupManagedPlugin(iso.dirs, "1.4.0");

  const { agyCmd } = createFakeAgy(iso.dirs.root, {
    pluginRoot,
    listJson: [],
    installExitCode: 42,
    installStderr: "network unreachable",
  });

  const res = runNode(UPDATE_CLI, ["install", "--json"], {
    env: { ...iso.env, IGNIS_PLUGIN_ROOT: pluginRoot, IGNIS_AGY_CMD: agyCmd },
  });
  assert.equal(res.status, 1);
  const data = JSON.parse(res.stdout);
  assert.equal(data.status, "install_failed");
  assert.equal(data.installed, false);
  assert.equal(data.exitCode, 42);
  assert.match(data.error, /network unreachable/);
  assert.equal(data.installSource, "github");
  assert.equal(data.installTarget, PLUGIN_REPO_URL);
});

test("install handles missing plugin.json after exit 0 and falls back to GitHub when agy plugin list fails", (t) => {
  const iso = isolatedEnv();
  t.after(() => iso.cleanup());
  const { pluginRoot } = setupManagedPlugin(iso.dirs, "1.4.0");

  const { agyCmd } = createFakeAgy(iso.dirs.root, {
    pluginRoot,
    listExitCode: 1,
    afterInstallPluginJson: null,
  });

  const res = runNode(UPDATE_CLI, ["install", "--json"], {
    env: { ...iso.env, IGNIS_PLUGIN_ROOT: pluginRoot, IGNIS_AGY_CMD: agyCmd },
  });
  assert.equal(res.status, 1);
  const data = JSON.parse(res.stdout);
  assert.equal(data.status, "verify_failed");
  assert.equal(data.installedVersion, null);
  assert.equal(data.installSource, "github");
  assert.equal(data.installTarget, PLUGIN_REPO_URL);
});

test("corrupt update-state.json is refused by check, snooze, skip, and install; plain text output works", (t) => {
  const iso = isolatedEnv();
  t.after(() => iso.cleanup());
  const { pluginRoot } = setupManagedPlugin(iso.dirs, "1.4.0");
  const env = { ...iso.env, IGNIS_PLUGIN_ROOT: pluginRoot };

  const textStatus = runNode(UPDATE_CLI, ["status"], { env });
  assert.equal(textStatus.status, 0);
  assert.match(textStatus.stdout, /currentVersion: 1\.4\.0/);

  fs.writeFileSync(updateStatePath(iso.dirs.brokerData), "{corrupt", "utf8");
  for (const args of [["check"], ["snooze"], ["skip", "1.5.0"], ["install"]]) {
    const res = runNode(UPDATE_CLI, args, { env });
    assert.equal(res.status, 1, `expected exit 1 for ${args.join(" ")} with corrupt state`);
    assert.match(res.stderr, /error:/i);
  }
});

for (const stays of [false, true]) {
  test(`a plugin list that times out ends on time when agy ${stays ? "still runs" : "has exited and its child holds the output"}`, async (t) => {
    const iso = isolatedEnv();
    const { agyCmd } = createFakeAgy(iso.dirs.root, {});
    fs.writeFileSync(
      path.join(path.dirname(agyCmd), "fake-agy.mjs"),
      `import { spawn } from "node:child_process"; import fs from "node:fs"; import os from "node:os";
      const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)", ${JSON.stringify(iso.dirs.root)}], {
        cwd: os.tmpdir(), stdio: ["ignore", "inherit", "inherit"], windowsHide: true, detached: process.platform === "win32",
      });
      fs.writeSync(1, String(child.pid));
      ${stays ? "" : "process.exit(0);"}`
    );
    let left;
    const { mock } = t.mock.method(childProcess, "spawn");
    syncBuiltinESMExports();
    t.after(() => {
      mock.restore();
      syncBuiltinESMExports();
      killIfOwn(left, iso.dirs.root);
      iso.cleanup();
    });
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const call = resolveInstallTarget(agyCmd);
    const program = mock.calls[0].result;
    const exited = once(program, "exit");
    left = Number((await once(program.stdout, "data"))[0]);
    if (!stays) await exited;
    t.mock.timers.tick(15_000);
    assert.equal((await call).installTarget, PLUGIN_REPO_URL);
    assert.deepEqual([program.stdout.destroyed, program.stderr.destroyed], [true, true], "a pipe stays open and keeps the updater running");
    t.mock.timers.tick(1);
    t.mock.timers.reset();
    if (stays) await exited;
    if (stays || process.platform !== "win32") {
      await waitUntil("the child of agy to end", () => !isPidAlive(left), 8000);
    } else {
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.deepEqual(mock.calls.slice(1).map((entry) => entry.arguments[0]), []);
    }
  });
}

const STOP_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"];

for (const signal of STOP_SIGNALS) {
  test(`${signal} to the updater alone also ends agy and its child, and the updater ends by it`, { skip: process.platform === "win32" }, async (t) => {
    const iso = isolatedEnv();
    const { pluginRoot } = setupManagedPlugin(iso.dirs);
    const { agyCmd } = createFakeAgy(iso.dirs.root, {});
    const pidFile = path.join(iso.dirs.root, "agy.pids");
    fs.writeFileSync(
      path.join(path.dirname(agyCmd), "fake-agy.mjs"),
      `import { spawn } from "node:child_process"; import fs from "node:fs";
      if (process.argv[3] === "install") {
        const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)", ${JSON.stringify(iso.dirs.root)}], { stdio: "inherit", windowsHide: true });
        fs.writeFileSync(${JSON.stringify(`${pidFile}.tmp`)}, process.pid + " " + child.pid);
        fs.renameSync(${JSON.stringify(`${pidFile}.tmp`)}, ${JSON.stringify(pidFile)});
      }`
    );
    let pids = [];
    const updater = spawn(process.execPath, [UPDATE_CLI, "install", "--json"], {
      env: { ...iso.env, IGNIS_PLUGIN_ROOT: pluginRoot, IGNIS_AGY_CMD: agyCmd },
      stdio: "ignore",
      windowsHide: true,
    });
    const exited = once(updater, "exit");
    t.after(() => {
      updater.kill("SIGKILL");
      for (const pid of pids) killIfOwn(pid, iso.dirs.root);
      iso.cleanup();
    });
    await waitUntil("agy to install", () => fs.existsSync(pidFile), 15_000);
    pids = fs.readFileSync(pidFile, "utf8").split(" ").map(Number);
    updater.kill(signal);
    assert.deepEqual(await exited, [null, signal]);
    await waitUntil("agy and its child to end", () => !pids.some(isPidAlive), 5000);
  });
}

test("a command of the updater leaves no signal handler behind", async (t) => {
  const iso = isolatedEnv();
  t.after(() => iso.cleanup());
  const { agyCmd } = createFakeAgy(iso.dirs.root, {});
  const handlers = () => STOP_SIGNALS.map((signal) => process.listenerCount(signal));
  const before = handlers();
  const call = resolveInstallTarget(agyCmd);
  assert.deepEqual(handlers(), before.map((count) => count + (process.platform === "win32" ? 0 : 1)));
  await call;
  assert.deepEqual(handlers(), before);
});
