import test from "node:test";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { resolveConfig, BROKER_VERSION } from "../scripts/broker/config.mjs";
import {
  MODEL_SLUG_RE,
  VALID_PLAN_REVIEW_EFFORTS,
  VALID_PLAN_REVIEW_STRATEGIES,
  VALID_REVIEW_EFFORTS,
  VALID_REVIEW_STRATEGIES,
  defaultOnboardingState,
  loadOnboardingState,
  loadOnboardingWithDiagnostics,
  parseOnboardingInput,
  probeAgyModels,
  probeEnvironment,
  saveOnboardingInput,
  saveOnboardingState,
  storedLegacyPlanReviewStrategy,
  storedLegacyReviewRoutingStrategy,
} from "../scripts/broker/onboarding.mjs";
import { resolveEffectiveChain } from "../scripts/lib/review-chain.mjs";
import { DEEPSEEK_MODELS } from "../scripts/workers/constants.mjs";
import { chooseWorkerModel, findWorkerModel } from "../scripts/workers/provider-models.mjs";
import { PROVIDER_KEY_NAMES, READY_PROVIDER_IDS } from "../scripts/workers/providers/index.mjs";
import { BROKER_ENTRY as BROKER_BIN, initGitRepo, isolatedEnv, listServer, mk, runNode, runNodeAsync, writeOnboardingState } from "./helpers.mjs";
import { FAKE_CLAUDE, writeConfig } from "./helpers/claude-setup.mjs";

const T = { timeoutMs: 30_000 };
const ISO_STAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

function cli(iso, args, opts = {}) {
  return runNode(BROKER_BIN, args, { env: iso.env, ...T, ...opts });
}

function cliJson(iso, args, opts) {
  const res = cli(iso, args, opts);
  assert.equal(res.status, 0, res.stderr);
  return JSON.parse(res.stdout);
}

function withIso(fn) {
  const iso = isolatedEnv();
  try {
    return fn(iso);
  } finally {
    iso.cleanup();
  }
}

function writeServers(iso, servers) {
  fs.writeFileSync(path.join(iso.dirs.brokerHome, "servers.json"), JSON.stringify({ version: 1, servers }));
}

function readServers(iso) {
  return JSON.parse(fs.readFileSync(path.join(iso.dirs.brokerHome, "servers.json"), "utf8")).servers;
}

function writeMcpConfig(iso, mcpServers) {
  const file = path.join(iso.dirs.root, "mcp_config.json");
  fs.writeFileSync(file, JSON.stringify({ mcpServers }));
  return file;
}

const LINEAR_TOKEN = "super-secret-linear-token";
const SQLITE_SECRET = "top-secret-db-pass";

function discover(iso) {
  writeServers(iso, { linear: { transport: "http", url: "https://mcp.linear.app/mcp" } });
  const from = writeMcpConfig(iso, {
    linear: { serverUrl: "https://mcp.linear.app/mcp", headers: { Authorization: `Bearer ${LINEAR_TOKEN}` } },
    sqlite: { command: "node", args: ["sqlite-mcp.mjs"], env: { DB_SECRET: SQLITE_SECRET } },
    disabledSrv: { command: "node", args: ["off.mjs"], disabled: true },
    "ignis-broker": { command: "node", args: ["ignis-broker.mjs", "mcp-bridge"] },
  });
  const res = cli(iso, ["discover-mcp", "--from", from, "--json"]);
  assert.equal(res.status, 0, res.stderr);
  return res.stdout;
}

test("discover-mcp --json leaks no secret value", () => {
  withIso((iso) => {
    const out = discover(iso);
    assert.equal(out.includes(LINEAR_TOKEN), false);
    assert.equal(out.includes(SQLITE_SECRET), false);
  });
});

test("discover-mcp --json lists every candidate except the broker's own bridge", () => {
  withIso((iso) => {
    const names = JSON.parse(discover(iso)).map((x) => x.name);
    assert.deepEqual(names.sort(), ["disabledSrv", "linear", "sqlite"]);
  });
});

test("discover-mcp --json marks a server the broker already manages", () => {
  withIso((iso) => {
    const linear = JSON.parse(discover(iso)).find((x) => x.name === "linear");
    assert.equal(linear.transport, "http");
    assert.equal(linear.alreadyManaged, true);
    assert.equal(linear.disabled, false);
  });
});

test("discover-mcp --json suggests per-workspace for a new stdio server", () => {
  withIso((iso) => {
    const sqlite = JSON.parse(discover(iso)).find((x) => x.name === "sqlite");
    assert.equal(sqlite.transport, "stdio");
    assert.equal(sqlite.alreadyManaged, false);
    assert.equal(sqlite.suggestedPerWorkspace, true);
  });
});

test("discover-mcp --json reports a disabled server as disabled", () => {
  withIso((iso) => {
    assert.equal(JSON.parse(discover(iso)).find((x) => x.name === "disabledSrv").disabled, true);
  });
});

function registerB(iso) {
  writeServers(iso, { a: { transport: "stdio", command: "node", args: ["a.mjs"], perWorkspace: false, enabled: true } });
  const from = writeMcpConfig(iso, {
    b: { command: "node", args: ["b.mjs"] },
    c: { serverUrl: "https://c.example.com/mcp" },
  });
  const res = cli(iso, ["register-mcp", "--servers", "b", "--from", from, "--per-workspace", "b", "--cli-fallback", "b=linear"]);
  assert.equal(res.status, 0, res.stderr);
  return res.stdout;
}

test("register-mcp --servers b prints the registered list including pre-existing server a", () => {
  withIso((iso) => {
    const out = registerB(iso);
    assert.match(out, /Registered 2 server\(s\)/);
    assert.match(out, /- a \[stdio\]/);
    assert.match(out, /- b \[stdio\] \(perWorkspace, cliFallback=linear\)/);
  });
});

test("register-mcp --servers b keeps server a, adds b with its flags and does not add c", () => {
  withIso((iso) => {
    registerB(iso);
    const servers = readServers(iso);
    assert.deepEqual(Object.keys(servers).sort(), ["a", "b"]);
    assert.equal(servers.b.perWorkspace, true);
    assert.equal(servers.b.cliFallback, "linear");
  });
});

test("register-mcp --cli-fallback b=linear resolves for b only", () => {
  withIso((iso) => {
    registerB(iso);
    const resolved = resolveConfig(iso.dirs.brokerHome, null);
    assert.equal(resolved.candidates.get("a")[0].config.cliFallback, null);
    assert.equal(resolved.candidates.get("b")[0].config.cliFallback, "linear");
  });
});

function addItsaplan(iso) {
  const res = cli(iso, ["add-http-mcp", "itsaplan", "https://api.itsaplan.dev/mcp", "--auth-env", "ITSAPLAN_TOKEN", "--header-name", "Authorization"]);
  assert.equal(res.status, 0, res.stderr);
  return res.stdout;
}

test("add-http-mcp stores the server with ${VAR} header indirection", () => {
  withIso((iso) => {
    assert.match(addItsaplan(iso), /Added HTTP server itsaplan/);
    const saved = readServers(iso).itsaplan;
    assert.equal(saved.transport, "http");
    assert.equal(saved.url, "https://api.itsaplan.dev/mcp");
    assert.deepEqual(saved.headers, { Authorization: "Bearer ${ITSAPLAN_TOKEN}" });
  });
});

test("unregister-mcp removes a server it knows", () => {
  withIso((iso) => {
    addItsaplan(iso);
    const rm = cli(iso, ["unregister-mcp", "itsaplan"]);
    assert.equal(rm.status, 0, rm.stderr);
    assert.match(rm.stdout, /Removed server itsaplan/);
    assert.equal(readServers(iso).itsaplan, undefined);
  });
});

test("unregister-mcp reports a server it does not know as not found", () => {
  withIso((iso) => {
    addItsaplan(iso);
    cli(iso, ["unregister-mcp", "itsaplan"]);
    const again = cli(iso, ["unregister-mcp", "itsaplan"]);
    assert.equal(again.status, 0, again.stderr);
    assert.match(again.stdout, /not found/);
  });
});

function probeWithPath(iso, pathValue) {
  const mcpPath = writeMcpConfig(iso, {});
  return cliJson(iso, ["onboarding", "--probe", "--from", mcpPath], { env: { ...iso.env, PATH: pathValue } });
}

function probeWithCodexFiles(iso) {
  fs.writeFileSync(
    path.join(iso.dirs.codexHome, "models_cache.json"),
    JSON.stringify({
      models: [
        { slug: "gpt-6.1-sol", visibility: "list" },
        { slug: "gpt-6.2-sol", visibility: "list" },
        { slug: "old-sol", visibility: "hide" },
        { slug: "o4-mini", visibility: "list" },
      ],
    })
  );
  fs.writeFileSync(
    path.join(iso.dirs.codexHome, "config.toml"),
    ["# root config", 'model = "gpt-6.2-sol"', "", "[profiles.fast]", 'model = "o4-mini"'].join("\n")
  );
  const emptyBin = path.join(iso.dirs.root, "empty-bin");
  fs.mkdirSync(emptyBin);
  return probeWithPath(iso, emptyBin);
}

test("onboarding --probe lists the visible Sol models of the Codex models cache, newest first", () => {
  withIso((iso) => {
    assert.deepEqual(probeWithCodexFiles(iso).codex.solModels, ["gpt-6.2-sol", "gpt-6.1-sol"]);
  });
});

const RELEASED_CODEX_MODELS = [
  "gpt-6.3-astra",
  "gpt-6.2-astra",
  "gpt-6.2-sol",
  "gpt-6.1-sol",
  "gpt-6.1-terra",
  "gpt-5.6-terra",
  "gpt-6-luna",
  "gpt-5.6-luna",
];

function probeWithCodexCache(iso, cache) {
  fs.writeFileSync(path.join(iso.dirs.codexHome, "models_cache.json"), JSON.stringify(cache));
  return probeWithPath(iso, iso.dirs.root).codex.models;
}

test("onboarding --probe offers the Codex models of this release when the Codex list is older or missing", () => {
  withIso((iso) => {
    const models = ["gpt-6-luna", "gpt-5.6-terra", "gpt-5.6-luna"].map((slug) => ({ slug, visibility: "list" }));
    assert.deepEqual(probeWithPath(iso, iso.dirs.root).codex.models, RELEASED_CODEX_MODELS);
    for (const fetched_at of ["2026-11-20T11:58:47.009484300Z", "2026-12-24T23:59:59.999Z", "soon", undefined]) {
      assert.deepEqual(probeWithCodexCache(iso, { fetched_at, models }), RELEASED_CODEX_MODELS, fetched_at);
    }
    const newer = [...models, { slug: "gpt-6.4-astra", visibility: "list" }];
    assert.deepEqual(probeWithCodexCache(iso, { models: newer }).slice(0, 2), ["gpt-6.4-astra", "gpt-6.3-astra"]);
    assert.deepEqual(probeWithCodexCache(iso, { fetched_at: "2027-01-01T00:00:00Z", models: [] }), RELEASED_CODEX_MODELS);
  });
});

test("onboarding --probe offers the newest two versions of each visible model of a current Codex list, and no other", () => {
  withIso((iso) => {
    const names = ["gpt-6-luna", "gpt-5.6-terra", "gpt-5.6-luna", "gpt-5.5-luna", "gpt-5.10-sol", "gpt-6-sol", "gpt-5.9-sol"];
    const refused = ["", " ", "gpt 7", "g".repeat(65), "pro", "gemini-4-helium"];
    const visible = [...names, ...refused].map((slug) => ({ slug, visibility: "list" }));
    const models = [...visible, { slug: "gpt-7-sol", visibility: "hide" }];
    assert.deepEqual(probeWithCodexCache(iso, { fetched_at: "2026-12-25T00:00:00.000000000Z", models }), [
      "gpt-6-sol",
      "gpt-5.10-sol",
      "gpt-5.6-terra",
      "gpt-6-luna",
      "gpt-5.6-luna",
    ]);
  });
});

function probeWithClaudeFile(iso, content, env = {}) {
  fs.writeFileSync(path.join(iso.dirs.home, ".claude.json"), content);
  const mcpPath = writeMcpConfig(iso, {});
  return cliJson(iso, ["onboarding", "--probe", "--from", mcpPath], { env: { ...iso.env, PATH: iso.dirs.root, ...env } });
}

const RELEASED_CLAUDE_MODELS = [
  "claude-opus-5-6",
  "claude-opus-5-5",
  "claude-sonnet-5-6",
  "claude-sonnet-5-5",
  "claude-fable-5-2",
  "claude-fable-5-1",
];

function claudeFile(names) {
  return JSON.stringify({ oauthAccount: { emailAddress: "hidden-address" }, additionalModelCostsCache: Object.fromEntries(names.map((name) => [name, {}])) });
}

test("onboarding --probe offers the newest two versions of each Claude model that Claude Code knows", () => {
  withIso((iso) => {
    const known = ["claude-opus-5-10", "claude-opus-6", "claude-opus-4-5-20251101", "claude-haiku-4-5-20251001", "claude-haiku-5-5", "claude-haiku-3-5", "other", "claude-opus-6 --flag"];
    const probed = probeWithClaudeFile(iso, claudeFile(known));
    assert.deepEqual(probed.claude, {
      models: [
        "claude-opus-6",
        "claude-opus-5-10",
        "claude-sonnet-5-6",
        "claude-sonnet-5-5",
        "claude-fable-5-2",
        "claude-fable-5-1",
        "claude-haiku-5-5",
        "claude-haiku-4-5-20251001",
      ],
    });
    assert.ok(!JSON.stringify(probed).includes("hidden-address"), "the account of the user is in the answer");
  });
});

test("onboarding --probe prefers the Claude name without a date, then the newest date", () => {
  withIso((iso) => {
    const known = ["claude-opus-7-20260101", "claude-opus-7", "claude-opus-6-20260101", "claude-opus-6-20260601"];
    const { models } = probeWithClaudeFile(iso, claudeFile(known)).claude;
    assert.deepEqual(models.slice(0, 2), ["claude-opus-7", "claude-opus-6-20260601"]);
  });
});

test("onboarding --probe leaves out a Claude name that a review step refuses", () => {
  withIso((iso) => {
    const known = ["claude-" + "x".repeat(70) + "-9", "claude-helium-9"];
    assert.deepEqual(probeWithClaudeFile(iso, claudeFile(known)).claude.models, RELEASED_CLAUDE_MODELS);
  });
});

test("onboarding --probe offers the Claude models of this release when Claude Code has no list", () => {
  withIso((iso) => {
    for (const content of ["not json", "[]", "{}", '{"additionalModelCostsCache":[]}', '{"additionalModelCostsCache":null}']) {
      assert.deepEqual(probeWithClaudeFile(iso, content).claude.models, RELEASED_CLAUDE_MODELS, content);
    }
    fs.rmSync(path.join(iso.dirs.home, ".claude.json"));
    assert.deepEqual(probeWithPath(iso, iso.dirs.root).claude.models, RELEASED_CLAUDE_MODELS);
  });
});

test("onboarding --probe reads the list of Claude Code in CLAUDE_CONFIG_DIR", () => {
  withIso((iso) => {
    const dir = path.join(iso.dirs.root, "claude-config");
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, ".claude.json"), claudeFile(["claude-opus-7"]));
    const { models } = probeWithClaudeFile(iso, claudeFile(["claude-opus-8"]), { CLAUDE_CONFIG_DIR: dir }).claude;
    assert.deepEqual(models.slice(0, 2), ["claude-opus-7", "claude-opus-5-6"]);
  });
});

test("onboarding --probe lists the other visible Codex models", () => {
  withIso((iso) => {
    assert.deepEqual(probeWithCodexFiles(iso).codex.otherModels, ["o4-mini"]);
  });
});

test("onboarding --probe reads the root model of the Codex config.toml", () => {
  withIso((iso) => {
    assert.equal(probeWithCodexFiles(iso).codex.configDefaultModel, "gpt-6.2-sol");
  });
});

test("onboarding --probe reports codex unavailable when no codex CLI is on PATH", () => {
  withIso((iso) => {
    const probed = probeWithCodexFiles(iso);
    assert.equal(probed.clis.codex.available, false);
    assert.equal(probed.clis.codex.path, null);
  });
});

test("onboarding --probe reports a fresh state as not completed", () => {
  withIso((iso) => {
    assert.equal(probeWithCodexFiles(iso).onboarding.completed, false);
  });
});

/** The env of iso with an IGNIS_AGY_CMD that names no file, so that a probe does not start the agy of this machine. */
const noAgyEnv = (iso) => ({ ...iso.env, IGNIS_AGY_CMD: path.join(iso.dirs.root, "no-agy") });

function onb(iso, args, opts = {}) {
  return cli(iso, ["onboarding", ...args], { env: noAgyEnv(iso), ...opts });
}

function onbJson(iso, args, opts) {
  return cliJson(iso, ["onboarding", ...args], { env: noAgyEnv(iso), ...opts });
}

test("onboarding --get on a fresh install returns the defaults", () => {
  withIso((iso) => {
    const initial = onbJson(iso, ["--get"]);
    assert.equal(initial.version, 1);
    assert.equal(initial.completed, false);
    assert.equal(initial.skipped, false);
    assert.equal(initial.tracker.kind, "none");
    assert.deepEqual(initial.reviewRouting, {
      strategy: "chain",
      fallbackChain: [{ provider: "agy", model: "gemini-4-neon-high", effort: null }],
      headlessBackend: null,
      headlessModel: null,
      effort: "medium",
    });
    assert.equal(initial.compaction.transcriptThresholdKb, 550);
    assert.deepEqual(initial.planReview, {
      strategy: "disabled",
      fallbackChain: null,
      headlessBackend: null,
      headlessModel: null,
      effort: "medium",
    });
    assert.deepEqual(initial.executionModes, { paidPlan: null });
    assert.deepEqual(initial.updateAlerts, { enabled: false });
    assert.deepEqual(initial.externalCli, { planOnly: false });
    assert.deepEqual(initial.codeIntelligence, { server: null });
    assert.deepEqual(initial.workers, {
      enabled: false,
      provider: "deepseek",
      defaultModel: "deepseek-flash",
      maxWorkers: 4,
      sandbox: true,
      allowExtraUsage: false,
    });
  });
});

const FULL_SAVE = {
  completed: true,
  brokerManagedServers: ["linear", "sqlite"],
  tracker: { kind: "linear", mcpServer: "linear" },
  memtrace: { enabled: true },
  reviewRouting: { strategy: "antigravity_first", headlessBackend: "codex", headlessModel: "gpt-6.2-sol", effort: "high" },
  compaction: { transcriptThresholdKb: 600 },
};

test("onboarding --save persists every field it is given and stamps completedAt", () => {
  withIso((iso) => {
    const saved = onbJson(iso, ["--save", JSON.stringify(FULL_SAVE)]);
    assert.equal(saved.completed, true);
    assert.match(saved.completedAt, ISO_STAMP);
    assert.deepEqual(saved.brokerManagedServers, ["linear", "sqlite"]);
    assert.deepEqual(saved.tracker, { kind: "linear", mcpServer: "linear" });
    assert.deepEqual(saved.memtrace, { enabled: true });
    assert.equal(saved.reviewRouting.strategy, "antigravity_first");
    assert.equal(saved.compaction.transcriptThresholdKb, 600);
  });
});

test("onboarding --skip marks the state skipped and not completed", () => {
  withIso((iso) => {
    onbJson(iso, ["--save", JSON.stringify(FULL_SAVE)]);
    const skipped = onbJson(iso, ["--skip"]);
    assert.equal(skipped.skipped, true);
    assert.equal(skipped.completed, false);
    assert.equal(skipped.completedAt, null);
  });
});

test("onboarding --save completed true after --skip clears skipped and stamps completedAt", () => {
  withIso((iso) => {
    onbJson(iso, ["--skip"]);
    const done = onbJson(iso, ["--save", JSON.stringify({ completed: true })]);
    assert.equal(done.completed, true);
    assert.equal(done.skipped, false);
    assert.match(done.completedAt, ISO_STAMP);
  });
});

test("onboarding --reset returns a completed state to the defaults", () => {
  withIso((iso) => {
    onbJson(iso, ["--save", JSON.stringify(FULL_SAVE)]);
    const reset = onbJson(iso, ["--reset"]);
    assert.equal(reset.completed, false);
    assert.equal(reset.skipped, false);
    assert.equal(reset.completedAt, null);
    assert.deepEqual(reset.brokerManagedServers, []);
    assert.equal(reset.tracker.kind, "none");
    assert.deepEqual(reset.trackers, []);
  });
});

test("onboarding --save keeps trackers in order, drops kind none and mirrors the first one into tracker", () => {
  withIso((iso) => {
    const multi = onbJson(iso, [
      "--save",
      JSON.stringify({
        completed: true,
        trackers: [
          { kind: "itsaplan", mcpServer: "itsaplan" },
          { kind: "github", mcpServer: null },
          { kind: "none", mcpServer: null },
        ],
      }),
    ]);
    assert.deepEqual(multi.trackers, [
      { kind: "itsaplan", mcpServer: "itsaplan" },
      { kind: "github", mcpServer: null },
    ]);
    assert.deepEqual(multi.tracker, { kind: "itsaplan", mcpServer: "itsaplan" });
  });
});

function windowsCliDirs(iso) {
  const posixDir = path.join(iso.dirs.root, "posix-bin");
  const cmdDir = path.join(iso.dirs.root, "cmd-bin");
  fs.mkdirSync(posixDir);
  fs.mkdirSync(cmdDir);
  fs.writeFileSync(path.join(posixDir, "claude"), "#!/bin/sh\necho posix\n");
  fs.writeFileSync(path.join(cmdDir, "claude.cmd"), "@echo off\r\necho win\r\n");
  return { posixDir, cmdDir };
}

test("detectCli on Windows prefers .cmd over an extensionless POSIX shim on PATH", { skip: process.platform !== "win32" }, () => {
  withIso((iso) => {
    const { posixDir, cmdDir } = windowsCliDirs(iso);
    const probed = probeWithPath(iso, `${posixDir}${path.delimiter}${cmdDir}`);
    assert.equal(probed.clis.claude.available, true);
    assert.equal(probed.clis.claude.path.toLowerCase(), path.join(cmdDir, "claude.cmd").toLowerCase());
  });
});

test("detectCli on Windows ignores an extensionless POSIX shim alone on PATH", { skip: process.platform !== "win32" }, () => {
  withIso((iso) => {
    const { posixDir } = windowsCliDirs(iso);
    const probed = probeWithPath(iso, posixDir);
    assert.equal(probed.clis.claude.available, false);
    assert.equal(probed.clis.claude.path, null);
  });
});

test("BROKER_VERSION matches plugin.json", () => {
  const plugin = JSON.parse(fs.readFileSync(new URL("../plugin.json", import.meta.url), "utf8"));
  assert.equal(BROKER_VERSION, plugin.version);
});

const SAMPLE_STATE = {
  brokerManagedServers: ["linear"],
  tracker: { kind: "linear", mcpServer: "linear" },
  memtrace: { enabled: true },
  reviewRouting: { strategy: "antigravity_first", headlessBackend: "codex", headlessModel: "m", effort: "high" },
};

function stateFile(iso) {
  return path.join(iso.dirs.brokerData, "onboarding.json");
}

function withoutStamp(state) {
  const { completedAt, ...rest } = state;
  assert.match(completedAt, ISO_STAMP);
  return rest;
}

test("onboarding --save and --reset write the state file atomically, leaving no temp file", () => {
  withIso((iso) => {
    onbJson(iso, ["--save", JSON.stringify(SAMPLE_STATE)]);
    onbJson(iso, ["--reset"]);
    assert.deepEqual(fs.readdirSync(iso.dirs.brokerData).filter((n) => n.endsWith(".tmp")), []);
    assert.equal(onbJson(iso, ["--get"]).completed, false);
  });
});

test("onboarding --save sets completed true and persists it", () => {
  withIso((iso) => {
    const saved = onbJson(iso, ["--save", JSON.stringify(SAMPLE_STATE)]);
    assert.equal(saved.completed, true);
    assert.match(saved.completedAt, ISO_STAMP);
    assert.equal(onbJson(iso, ["--get"]).completed, true);
  });
});

test("onboarding --save with skipped true leaves completed false", () => {
  withIso((iso) => {
    onbJson(iso, ["--save", JSON.stringify(SAMPLE_STATE)]);
    const skipped = onbJson(iso, ["--save", JSON.stringify({ skipped: true })]);
    assert.equal(skipped.skipped, true);
    assert.equal(skipped.completed, false);
    assert.equal(skipped.completedAt, null);
  });
});

test("onboarding --save honours an explicit completed false", () => {
  withIso((iso) => {
    const explicit = onbJson(iso, ["--save", JSON.stringify({ completed: false })]);
    assert.equal(explicit.completed, false);
    assert.equal(explicit.skipped, false);
  });
});

test("onboarding --save-file saves the same state as --save, byte-order mark included", () => {
  withIso((iso) => {
    const json = JSON.stringify(SAMPLE_STATE);
    const viaFlag = withoutStamp(onbJson(iso, ["--save", json]));
    assert.equal(viaFlag.completed, true);
    const file = path.join(iso.dirs.root, "input.json");
    fs.writeFileSync(file, `﻿${json}`);
    onbJson(iso, ["--reset"]);
    assert.deepEqual(withoutStamp(onbJson(iso, ["--save-file", file])), viaFlag);
  });
});

test("onboarding --stdin saves the same state as --save", () => {
  withIso((iso) => {
    const json = JSON.stringify(SAMPLE_STATE);
    const viaFlag = withoutStamp(onbJson(iso, ["--save", json]));
    onbJson(iso, ["--reset"]);
    assert.deepEqual(withoutStamp(onbJson(iso, ["--stdin"], { input: json })), viaFlag);
  });
});

test("onboarding --save-file with a missing file fails and writes nothing", () => {
  withIso((iso) => {
    const missing = onb(iso, ["--save-file", path.join(iso.dirs.root, "nope.json")]);
    assert.notEqual(missing.status, 0);
    assert.match(missing.stderr, /cannot read/);
    assert.equal(fs.existsSync(stateFile(iso)), false);
  });
});

test("onboarding --save-file with a directory fails and writes nothing", () => {
  withIso((iso) => {
    const dir = onb(iso, ["--save-file", iso.dirs.root]);
    assert.notEqual(dir.status, 0);
    assert.match(dir.stderr, /cannot read/);
    assert.equal(fs.existsSync(stateFile(iso)), false);
  });
});

test("onboarding --stdin with empty input fails and writes nothing", () => {
  withIso((iso) => {
    const empty = onb(iso, ["--stdin"], { input: "  \n" });
    assert.notEqual(empty.status, 0);
    assert.match(empty.stderr, /empty/);
    assert.equal(fs.existsSync(stateFile(iso)), false);
  });
});

const REJECTED = [
  ["memtrace not an object", { memtrace: true }, /memtrace.*object/],
  ["memtrace.enabled not a boolean", { memtrace: { enabled: "yes" } }, /memtrace\.enabled.*boolean/],
  ["tracker kind outside the known kinds", { tracker: { kind: "jira" } }, /tracker\.kind.*one of/],
  ["tracker kind in the wrong case", { tracker: { kind: "Linear" } }, /tracker\.kind.*one of/],
  ["trackers entry with an unknown kind", { trackers: [{ kind: "nope" }] }, /trackers\[0\]\.kind.*one of/],
  ["reviewRouting.headlessBackend not a known backend", { reviewRouting: { headlessBackend: "gemini" } }, /reviewRouting\.headlessBackend.*one of/],
  ["reviewRouting.strategy not a known strategy", { reviewRouting: { strategy: "sometimes" } }, /reviewRouting\.strategy.*one of/],
  ["reviewRouting unknown nested key", { reviewRouting: { effort: "high", efort: "low" } }, /unknown key reviewRouting\.efort \(known keys: strategy, /],
  ["brokerManagedServers not an array of strings", { brokerManagedServers: ["a", 3] }, /brokerManagedServers.*array of strings/],
  ["brokerManagedServers a plain string", { brokerManagedServers: "linear" }, /brokerManagedServers.*array of strings/],
  ["completed not a boolean", { completed: "true" }, /completed.*boolean/],
  ["compaction.transcriptThresholdKb not a number", { compaction: { transcriptThresholdKb: "big" } }, /transcriptThresholdKb.*number/],
  ["unknown top-level key", { completd: true }, /unknown key.*completd/],
  ["planReview not an object", { planReview: true }, /planReview.*object/],
  ["planReview.strategy not a known strategy", { planReview: { strategy: "sometimes" } }, /planReview\.strategy.*one of/],
  ["planReview.headlessBackend not a known backend", { planReview: { headlessBackend: "gemini" } }, /planReview\.headlessBackend.*one of/],
  ["planReview.effort not a known effort", { planReview: { effort: "turbo" } }, /planReview\.effort.*one of/],
  ["planReview.headlessModel unsafe shell characters", { planReview: { headlessModel: "opus; rm -rf" } }, /planReview\.headlessModel/],
  ["planReview.headlessModel empty string", { planReview: { headlessModel: "" } }, /planReview\.headlessModel/],
  ["planReview.headlessModel over 64 chars", { planReview: { headlessModel: "a".repeat(65) } }, /planReview\.headlessModel/],
  ["planReview unknown nested key", { planReview: { enabled: true } }, /unknown key.*planReview\.enabled/],
  ["executionModes not an object", { executionModes: "paid" }, /executionModes.*object/],
  ["executionModes.paidPlan not a boolean or null", { executionModes: { paidPlan: "yes" } }, /executionModes\.paidPlan/],
  ["executionModes unknown nested key", { executionModes: { foo: 1 } }, /unknown key.*executionModes\.foo/],
  ["updateAlerts not an object", { updateAlerts: true }, /updateAlerts.*object/],
  ["updateAlerts.enabled not a boolean", { updateAlerts: { enabled: "yes" } }, /updateAlerts\.enabled.*boolean/],
  ["updateAlerts unknown nested key", { updateAlerts: { enabled: true, extra: 1 } }, /unknown key.*updateAlerts\.extra/],
  ["externalCli not an object", { externalCli: true }, /externalCli.*object/],
  ["externalCli null", { externalCli: null }, /externalCli.*object/],
  ["externalCli.planOnly not a boolean", { externalCli: { planOnly: "yes" } }, /externalCli\.planOnly.*boolean/],
  ["externalCli unknown nested key", { externalCli: { planOnly: true, extra: 1 } }, /unknown key.*externalCli\.extra/],
  ["codeIntelligence not an object", { codeIntelligence: "serena" }, /codeIntelligence.*object/],
  ["codeIntelligence null", { codeIntelligence: null }, /codeIntelligence.*object/],
  ["codeIntelligence.server not a string", { codeIntelligence: { server: true } }, /codeIntelligence\.server.*name or null/],
  ["codeIntelligence.server empty", { codeIntelligence: { server: " " } }, /codeIntelligence\.server.*name or null/],
  ["codeIntelligence unknown nested key", { codeIntelligence: { server: null, extra: 1 } }, /unknown key.*codeIntelligence\.extra/],
  ["workers not an object", { workers: true }, /workers.*object/],
  ["workers.enabled not a boolean", { workers: { enabled: "yes" } }, /workers\.enabled.*boolean/],
  ["workers.provider not a ready provider", { workers: { provider: "openai", defaultModel: "gpt-4" } }, /workers\.provider must be one of: deepseek, openrouter, opencode, commandcode, anthropic, claude-code/],
  ["workers.defaultModel not a model id", { workers: { defaultModel: "a b" } }, /workers\.defaultModel must be a model id/],
  ["workers.defaultModel null", { workers: { defaultModel: null } }, /workers\.defaultModel must be a model id/],
  ["workers.defaultModel a retired model", { workers: { defaultModel: "deepseek-chat" } }, /workers\.defaultModel "deepseek-chat" is retired.*deepseek-flash, deepseek-v4-pro/],
  ["workers.defaultEffort not a plain word", { workers: { defaultEffort: "very high" } }, /workers\.defaultEffort must be/],
  ["workers.defaultEffort not a string", { workers: { defaultEffort: 3 } }, /workers\.defaultEffort must be/],
  ["a new workers.provider without a model", { workers: { provider: "openrouter" } }, /workers\.defaultModel.*openrouter/],
  ["a new workers.provider with an effort and no model", { workers: { provider: "opencode", defaultEffort: "low" } }, /workers\.defaultModel.*opencode/],
  ["workers.maxWorkers above limit", { workers: { maxWorkers: 9 } }, /workers\.maxWorkers/],
  ["workers.maxWorkers below 1", { workers: { maxWorkers: 0 } }, /workers\.maxWorkers/],
  ["workers.maxWorkers non-integer", { workers: { maxWorkers: 2.5 } }, /workers\.maxWorkers/],
  ["workers.maxWorkers non-number", { workers: { maxWorkers: "4" } }, /workers\.maxWorkers/],
  ["workers.sandbox not a boolean", { workers: { sandbox: "true" } }, /workers\.sandbox.*boolean/],
  ["workers.allowExtraUsage a string", { workers: { allowExtraUsage: "true" } }, /workers.allowExtraUsage must be a boolean/],
  ["workers.allowExtraUsage a number", { workers: { allowExtraUsage: 1 } }, /workers.allowExtraUsage must be a boolean/],
  ["workers.allowExtraUsage null", { workers: { allowExtraUsage: null } }, /workers.allowExtraUsage must be a boolean/],
  ["the provider claude-code without a model", { workers: { provider: "claude-code" } }, /workers.defaultModel.*claude-code/],
  ["workers unknown nested key", { workers: { enabled: true, extra: 1 } }, /unknown key.*workers\.extra/],
];

for (const [label, bad, pattern] of REJECTED) {
  test(`onboarding --save rejects ${label} and leaves the state file unchanged`, () => {
    withIso((iso) => {
      const file = writeOnboardingState(iso.dirs.brokerData);
      const before = fs.readFileSync(file, "utf8");
      const res = onb(iso, ["--save", JSON.stringify(bad)]);
      assert.notEqual(res.status, 0);
      assert.match(res.stderr, pattern);
      assert.equal(fs.readFileSync(file, "utf8"), before);
    });
  });
}

function stateWithBackup(iso) {
  const file = writeOnboardingState(iso.dirs.brokerData);
  return { file, before: fs.readFileSync(file, "utf8") };
}

test("onboarding --save-file runs the same validation as --save", () => {
  withIso((iso) => {
    const { file, before } = stateWithBackup(iso);
    const input = path.join(iso.dirs.root, "bad.json");
    fs.writeFileSync(input, JSON.stringify({ memtrace: true }));
    const res = onb(iso, ["--save-file", input]);
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /memtrace.*object/);
    assert.equal(fs.readFileSync(file, "utf8"), before);
  });
});

test("onboarding --stdin runs the same validation as --save", () => {
  withIso((iso) => {
    const { file, before } = stateWithBackup(iso);
    const res = onb(iso, ["--stdin"], { input: JSON.stringify({ memtrace: true }) });
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /memtrace.*object/);
    assert.equal(fs.readFileSync(file, "utf8"), before);
  });
});

test("onboarding --save reports invalid JSON by position and does not quote it back", () => {
  withIso((iso) => {
    const { file, before } = stateWithBackup(iso);
    const marker = ["leak", "me", String(Date.now())].join("-");
    const broken = onb(iso, ["--save", `{"note": "${marker}" "x"`]);
    assert.notEqual(broken.status, 0);
    assert.match(broken.stderr, /invalid JSON at line 1, column \d+/);
    assert.equal(broken.stderr.includes(marker), false);
    assert.equal(fs.readFileSync(file, "utf8"), before);
  });
});

test("onboarding --save rejects a JSON array", () => {
  withIso((iso) => {
    const array = onb(iso, ["--save", "[]"]);
    assert.notEqual(array.status, 0);
    assert.match(array.stderr, /JSON object/);
  });
});

test("a legacy onboarding state file with odd types still loads through --get", () => {
  withIso((iso) => {
    fs.mkdirSync(iso.dirs.brokerData, { recursive: true });
    fs.writeFileSync(
      stateFile(iso),
      JSON.stringify({
        version: "1",
        completed: "yes",
        memtrace: true,
        brokerManagedServers: "linear",
        compaction: { transcriptThresholdKb: "big" },
        reviewRouting: { headlessBackend: 7 },
        legacyKey: 1,
      })
    );
    const state = onbJson(iso, ["--get"]);
    assert.equal(state.completed, true);
    assert.deepEqual(state.memtrace, { enabled: false });
    assert.deepEqual(state.brokerManagedServers, []);
    assert.equal(state.reviewRouting.headlessBackend, null);
    assert.equal(state.compaction.transcriptThresholdKb, 550);
  });
});

const LOCAL_SECRET = ["sek", "ret", String(process.pid), String(Date.now())].join("-");

function repoWithLocalConfig(iso) {
  const repo = initGitRepo(path.join(iso.dirs.root, "repo"), { env: iso.env });
  fs.mkdirSync(path.join(repo, ".agents"));
  const configFile = path.join(repo, ".agents", "ignis-broker.json");
  fs.writeFileSync(
    configFile,
    JSON.stringify({
      servers: {
        local: { command: "node", args: ["srv.mjs"], env: { API_TOKEN: LOCAL_SECRET } },
        remote: { url: `https://mcp.example.test/mcp?key=${LOCAL_SECRET}`, headers: { Authorization: `Bearer ${LOCAL_SECRET}` } },
      },
    })
  );
  return { repo, configFile };
}

test("onboarding --probe reports no localBrokerConfig outside a repository", () => {
  withIso((iso) => {
    const plainDir = path.join(iso.dirs.root, "plain");
    fs.mkdirSync(plainDir);
    const none = onbJson(iso, ["--probe"], { cwd: plainDir });
    assert.equal(none.localBrokerConfig, null);
  });
});

test("onboarding --probe reports no localBrokerConfig in a repository without one", () => {
  withIso((iso) => {
    const repo = initGitRepo(path.join(iso.dirs.root, "repo"), { env: iso.env });
    assert.equal(onbJson(iso, ["--probe"], { cwd: repo }).localBrokerConfig, null);
  });
});

test("onboarding --probe reports an untrusted local config with its path", () => {
  withIso((iso) => {
    const { repo, configFile } = repoWithLocalConfig(iso);
    const local = onbJson(iso, ["--probe"], { cwd: repo }).localBrokerConfig;
    assert.equal(local.trusted, false);
    assert.equal(fs.realpathSync.native(local.path).toLowerCase(), fs.realpathSync.native(configFile).toLowerCase());
  });
});

test("onboarding --probe redacts the env and headers of local config servers", () => {
  withIso((iso) => {
    const { repo } = repoWithLocalConfig(iso);
    const res = onb(iso, ["--probe"], { cwd: repo });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout.includes(LOCAL_SECRET), false);
    const local = JSON.parse(res.stdout).localBrokerConfig;
    assert.deepEqual(local.servers.map((s) => s.name).sort(), ["local", "remote"]);
    assert.deepEqual(local.servers.find((s) => s.name === "local").env, { API_TOKEN: "***REDACTED***" });
    assert.deepEqual(local.servers.find((s) => s.name === "remote").headers, { Authorization: "***REDACTED***" });
    assert.equal(local.servers.find((s) => s.name === "remote").url, "https://mcp.example.test/mcp");
  });
});

test("onboarding --probe reports the local config trusted after `trust`, still without secrets", () => {
  withIso((iso) => {
    const { repo } = repoWithLocalConfig(iso);
    const trust = cli(iso, ["trust", "--cwd", repo]);
    assert.equal(trust.status, 0, trust.stderr);
    const trusted = onb(iso, ["--probe"], { cwd: repo });
    assert.equal(trusted.stdout.includes(LOCAL_SECRET), false);
    assert.equal(JSON.parse(trusted.stdout).localBrokerConfig.trusted, true);
  });
});

test("onboarding --probe reports the local config untrusted again after it changes", () => {
  withIso((iso) => {
    const { repo, configFile } = repoWithLocalConfig(iso);
    const trust = cli(iso, ["trust", "--cwd", repo]);
    assert.equal(trust.status, 0, trust.stderr);
    fs.appendFileSync(configFile, "\n");
    assert.equal(onbJson(iso, ["--probe"], { cwd: repo }).localBrokerConfig.trusted, false);
  });
});

test("probeEnvironment without a cwd reports localBrokerConfig null and does not throw", () => {
  withIso((iso) => {
    const prev = process.env.IGNIS_AGY_CMD;
    process.env.IGNIS_AGY_CMD = noAgyEnv(iso).IGNIS_AGY_CMD;
    try {
      const probed = probeEnvironment(iso.dirs.brokerHome, iso.dirs.brokerData, path.join(iso.dirs.root, "none.json"), iso.dirs.codexHome);
      assert.equal(probed.localBrokerConfig, null);
    } finally {
      if (prev === undefined) delete process.env.IGNIS_AGY_CMD;
      else process.env.IGNIS_AGY_CMD = prev;
    }
  });
});

test("onboarding schema exports frozen planReview constants and model slug regex", () => {
  assert.deepEqual(
    [...VALID_REVIEW_STRATEGIES],
    ["chain", "antigravity_gemini_only", "antigravity_first", "headless_always"]
  );
  assert.deepEqual(
    [...VALID_PLAN_REVIEW_STRATEGIES],
    ["disabled", "chain", "native_subagent", "headless_always"]
  );
  assert.equal(VALID_PLAN_REVIEW_EFFORTS, VALID_REVIEW_EFFORTS);
  assert.deepEqual(
    [...VALID_PLAN_REVIEW_EFFORTS],
    ["low", "medium", "high", "xhigh", "max"]
  );
  assert.equal(MODEL_SLUG_RE.test("claude-opus-4.6:2026/01_a"), true);
  assert.equal(MODEL_SLUG_RE.test("opus; rm -rf"), false);
  assert.equal(MODEL_SLUG_RE.test("--flag"), false);
});

test("loadOnboardingState populates exact planReview and executionModes defaults for v1.1.0 files", () => {
  withIso((iso) => {
    fs.mkdirSync(iso.dirs.brokerData, { recursive: true });
    fs.writeFileSync(
      stateFile(iso),
      JSON.stringify({
        version: 1,
        completed: true,
        skipped: false,
        completedAt: "2026-01-01T00:00:00.000Z",
        brokerManagedServers: ["linear"],
        tracker: { kind: "linear", mcpServer: "linear" },
        trackers: [{ kind: "linear", mcpServer: "linear" }],
        memtrace: { enabled: true },
        reviewRouting: {
          strategy: "antigravity_first",
          headlessBackend: "codex",
          headlessModel: "gpt-6.2-sol",
          effort: "high",
        },
        compaction: { transcriptThresholdKb: 550 },
      })
    );
    const state = loadOnboardingState(iso.dirs.brokerData);
    assert.deepEqual(state.planReview, {
      strategy: "disabled",
      fallbackChain: null,
      headlessBackend: null,
      headlessModel: null,
      effort: "medium",
    });
    assert.deepEqual(state.executionModes, {
      paidPlan: null,
    });
  });
});

test("loadOnboardingState drops unknown nested keys and normalizes invalid planReview and executionModes fields", () => {
  withIso((iso) => {
    fs.mkdirSync(iso.dirs.brokerData, { recursive: true });
    fs.writeFileSync(
      stateFile(iso),
      JSON.stringify({
        version: 1,
        planReview: {
          strategy: "native_subagent",
          headlessBackend: "gemini",
          headlessModel: "opus; rm -rf",
          effort: "turbo",
          enabled: true,
        },
        executionModes: {
          paidPlan: "yes",
          extraFlag: 1,
        },
      })
    );
    const state = loadOnboardingState(iso.dirs.brokerData);
    assert.deepEqual(state.planReview, {
      strategy: "native_subagent",
      fallbackChain: null,
      headlessBackend: null,
      headlessModel: null,
      effort: "medium",
    });
    assert.deepEqual(state.executionModes, {
      paidPlan: null,
    });
  });
});

test("loadOnboardingState degrades an unknown stored planReview.strategy to disabled and keeps every other section", () => {
  withIso((iso) => {
    fs.mkdirSync(iso.dirs.brokerData, { recursive: true });
    fs.writeFileSync(
      stateFile(iso),
      JSON.stringify({
        version: 1,
        planReview: {
          strategy: "unsupported_mode",
          headlessBackend: "claude",
          headlessModel: "claude-opus-4-6",
          effort: "xhigh",
        },
        reviewRouting: {
          strategy: "headless_always",
          headlessBackend: "codex",
          headlessModel: "gpt-6.2-sol",
          effort: "high",
        },
      })
    );
    const state = loadOnboardingState(iso.dirs.brokerData);
    assert.deepEqual(state.planReview, {
      strategy: "disabled",
      fallbackChain: null,
      headlessBackend: null,
      headlessModel: null,
      effort: "medium",
    });
    assert.deepEqual(state.reviewRouting, {
      strategy: "headless_always",
      fallbackChain: null,
      headlessBackend: "codex",
      headlessModel: "gpt-6.2-sol",
      effort: "high",
    });
  });
});

test("loadOnboardingState maps a stored v1.2.0 native_first strategy to native_subagent and keeps every other field", () => {
  withIso((iso) => {
    const reviewRouting = {
      strategy: "headless_always",
      headlessBackend: "codex",
      headlessModel: "gpt-6.2-sol",
      effort: "high",
    };
    writeOnboardingState(iso.dirs.brokerData, {
      planReview: {
        strategy: "native_first",
        headlessBackend: "claude",
        headlessModel: "claude-opus-4-6",
        effort: "xhigh",
      },
      reviewRouting,
    });
    const state = loadOnboardingState(iso.dirs.brokerData);
    assert.deepEqual(state.planReview, {
      strategy: "native_subagent",
      fallbackChain: null,
      headlessBackend: "claude",
      headlessModel: "claude-opus-4-6",
      effort: "xhigh",
    });
    assert.deepEqual(state.reviewRouting, { ...reviewRouting, fallbackChain: null });
  });
});

test("loadOnboardingState degrades a non-string stored planReview.strategy to disabled", () => {
  withIso((iso) => {
    fs.mkdirSync(iso.dirs.brokerData, { recursive: true });
    fs.writeFileSync(
      stateFile(iso),
      JSON.stringify({
        version: 1,
        planReview: { strategy: 42 },
      })
    );
    assert.equal(loadOnboardingState(iso.dirs.brokerData).planReview.strategy, "disabled");
  });
});

test("loadOnboardingState degrades an unknown stored reviewRouting.strategy fail-closed while saveOnboardingState still rejects it", () => {
  withIso((iso) => {
    writeOnboardingState(iso.dirs.brokerData, {
      reviewRouting: {
        strategy: "unsupported_mode",
        headlessBackend: null,
        headlessModel: null,
        effort: "high",
      },
    });
    const state = loadOnboardingState(iso.dirs.brokerData);
    assert.deepEqual(state.reviewRouting, {
      strategy: "chain",
      fallbackChain: null,
      headlessBackend: null,
      headlessModel: null,
      effort: "medium",
    });
    assert.equal(resolveEffectiveChain(state.reviewRouting, { phase: "phase4" }).mode, "unconfigured");
    assert.throws(
      () => saveOnboardingState(iso.dirs.brokerData, { reviewRouting: { strategy: "unsupported_mode" } }),
      /invalid reviewRouting\.strategy/
    );
  });
});

test("saveOnboardingState rejects an unknown planReview.strategy and leaves the file bytes unchanged", () => {
  withIso((iso) => {
    const file = writeOnboardingState(iso.dirs.brokerData);
    const before = fs.readFileSync(file, "utf8");
    assert.throws(
      () => saveOnboardingState(iso.dirs.brokerData, { planReview: { strategy: "unsupported_mode" } }),
      /invalid planReview\.strategy/
    );
    assert.equal(fs.readFileSync(file, "utf8"), before);
  });
});

test("saveOnboardingState rejects native_first and leaves the file bytes unchanged", () => {
  withIso((iso) => {
    const file = writeOnboardingState(iso.dirs.brokerData);
    const before = fs.readFileSync(file, "utf8");
    assert.throws(
      () => saveOnboardingState(iso.dirs.brokerData, { planReview: { strategy: "native_first" } }),
      /invalid planReview\.strategy: native_first/
    );
    assert.equal(fs.readFileSync(file, "utf8"), before);
  });
});

test("onboarding --stdin rejects native_first, names the three valid strategies and leaves the state unchanged", () => {
  withIso((iso) => {
    const file = writeOnboardingState(iso.dirs.brokerData);
    const before = fs.readFileSync(file, "utf8");
    const res = onb(iso, ["--stdin"], {
      input: JSON.stringify({ planReview: { strategy: "native_first" } }),
    });
    assert.notEqual(res.status, 0);
    assert.match(
      res.stderr,
      /planReview\.strategy must be one of: disabled, chain, native_subagent, headless_always/
    );
    assert.equal(fs.readFileSync(file, "utf8"), before);
  });
});

test("a partial save over a stored native_first repairs it to native_subagent and keeps every other field", () => {
  withIso((iso) => {
    writeOnboardingState(iso.dirs.brokerData, {
      planReview: {
        strategy: "native_first",
        headlessBackend: "claude",
        headlessModel: "claude-opus-4-6",
        effort: "xhigh",
      },
    });
    const saved = onbJson(iso, ["--stdin"], {
      input: JSON.stringify({ compaction: { transcriptThresholdKb: 600 } }),
    });
    assert.deepEqual(saved.planReview, {
      strategy: "native_subagent",
      fallbackChain: null,
      headlessBackend: "claude",
      headlessModel: "claude-opus-4-6",
      effort: "xhigh",
    });
    assert.equal(saved.compaction.transcriptThresholdKb, 600);
    const onDisk = JSON.parse(fs.readFileSync(stateFile(iso), "utf8"));
    assert.deepEqual(onDisk.planReview, saved.planReview);
    assert.equal(onDisk.compaction.transcriptThresholdKb, 600);
  });
});

test("storedLegacyPlanReviewStrategy reports only an exact stored native_first", () => {
  withIso((iso) => {
    assert.equal(storedLegacyPlanReviewStrategy(iso.dirs.brokerData), null);

    const writeRaw = (content) => {
      fs.mkdirSync(iso.dirs.brokerData, { recursive: true });
      fs.writeFileSync(stateFile(iso), content);
    };

    writeRaw(
      JSON.stringify({
        version: 1,
        planReview: {
          strategy: "native_first",
          headlessBackend: "claude",
          headlessModel: "claude-opus-4-6",
          effort: "xhigh",
        },
      })
    );
    assert.equal(storedLegacyPlanReviewStrategy(iso.dirs.brokerData), "native_first");
    const loaded = loadOnboardingState(iso.dirs.brokerData);
    assert.deepEqual(loaded.planReview, {
      strategy: "native_subagent",
      fallbackChain: null,
      headlessBackend: "claude",
      headlessModel: "claude-opus-4-6",
      effort: "xhigh",
    });
    assert.deepEqual(Object.keys(loaded.planReview).sort(), [
      "effort",
      "fallbackChain",
      "headlessBackend",
      "headlessModel",
      "strategy",
    ]);

    writeRaw("{ not json");
    assert.equal(storedLegacyPlanReviewStrategy(iso.dirs.brokerData), null);

    writeRaw("[]");
    assert.equal(storedLegacyPlanReviewStrategy(iso.dirs.brokerData), null);

    writeRaw(JSON.stringify({ version: 1 }));
    assert.equal(storedLegacyPlanReviewStrategy(iso.dirs.brokerData), null);

    writeRaw(JSON.stringify({ planReview: { strategy: "native_subagent" } }));
    assert.equal(storedLegacyPlanReviewStrategy(iso.dirs.brokerData), null);

    writeRaw(JSON.stringify({ planReview: { strategy: 42 } }));
    assert.equal(storedLegacyPlanReviewStrategy(iso.dirs.brokerData), null);
  });
});

test("a partial save over an unknown stored planReview.strategy repairs it to disabled and keeps reviewRouting", () => {
  withIso((iso) => {
    writeOnboardingState(iso.dirs.brokerData, {
      reviewRouting: {
        strategy: "headless_always",
        headlessBackend: "codex",
        headlessModel: "gpt-6.2-sol",
        effort: "high",
      },
      planReview: { strategy: "unsupported_mode" },
    });
    const saved = onbJson(iso, ["--stdin"], {
      input: JSON.stringify({ compaction: { transcriptThresholdKb: 600 } }),
    });
    assert.equal(saved.planReview.strategy, "disabled");
    assert.equal(saved.compaction.transcriptThresholdKb, 600);
    assert.deepEqual(saved.reviewRouting, {
      strategy: "headless_always",
      fallbackChain: null,
      headlessBackend: "codex",
      headlessModel: "gpt-6.2-sol",
      effort: "high",
    });
    const onDisk = JSON.parse(fs.readFileSync(stateFile(iso), "utf8"));
    assert.equal(onDisk.planReview.strategy, "disabled");
    assert.equal(onDisk.compaction.transcriptThresholdKb, 600);
    assert.deepEqual(onDisk.reviewRouting, saved.reviewRouting);
  });
});

test("onboarding --get on a stored unknown planReview.strategy exits 0 and keeps reviewRouting", () => {
  withIso((iso) => {
    writeOnboardingState(iso.dirs.brokerData, {
      reviewRouting: {
        strategy: "headless_always",
        headlessBackend: "codex",
        headlessModel: "gpt-6.2-sol",
        effort: "high",
      },
      planReview: { strategy: "unsupported_mode" },
    });
    const state = onbJson(iso, ["--get"]);
    assert.equal(state.planReview.strategy, "disabled");
    assert.equal(state.reviewRouting.strategy, "headless_always");
  });
});

test("onboarding --save-file and --stdin persist planReview and executionModes and preserve untouched fields on partial patch", () => {
  withIso((iso) => {
    const initialInput = path.join(iso.dirs.root, "plan-review.json");
    fs.writeFileSync(
      initialInput,
      JSON.stringify({
        planReview: {
          strategy: "native_subagent",
          headlessBackend: "claude",
          headlessModel: "claude-opus-4-6",
          effort: "xhigh",
        },
        executionModes: {
          paidPlan: true,
        },
      })
    );
    const saved = onbJson(iso, ["--save-file", initialInput]);
    assert.deepEqual(saved.planReview, {
      strategy: "native_subagent",
      fallbackChain: null,
      headlessBackend: "claude",
      headlessModel: "claude-opus-4-6",
      effort: "xhigh",
    });
    assert.deepEqual(saved.executionModes, { paidPlan: true });

    const patched = onbJson(iso, ["--stdin"], {
      input: JSON.stringify({
        planReview: { effort: "max" },
      }),
    });
    assert.deepEqual(patched.planReview, {
      strategy: "native_subagent",
      fallbackChain: null,
      headlessBackend: "claude",
      headlessModel: "claude-opus-4-6",
      effort: "max",
    });
    assert.deepEqual(patched.executionModes, { paidPlan: true });

    const reloaded = onbJson(iso, ["--get"]);
    assert.deepEqual(reloaded.planReview, patched.planReview);
    assert.deepEqual(reloaded.executionModes, { paidPlan: true });
  });
});

test("parseOnboardingInput accepts valid planReview and executionModes and rejects unknown nested keys or invalid values", () => {
  const valid = parseOnboardingInput(
    JSON.stringify({
      planReview: {
        strategy: "headless_always",
        headlessBackend: "codex",
        headlessModel: "gpt-5.4",
        effort: "low",
      },
      executionModes: { paidPlan: false },
    })
  );
  assert.equal(valid.planReview.strategy, "headless_always");
  assert.equal(valid.executionModes.paidPlan, false);

  const nullable = parseOnboardingInput(
    JSON.stringify({
      planReview: {
        strategy: "native_subagent",
        headlessBackend: null,
        headlessModel: null,
        effort: "medium",
      },
      executionModes: { paidPlan: null },
    })
  );
  assert.equal(nullable.planReview.headlessBackend, null);
  assert.equal(nullable.executionModes.paidPlan, null);

  assert.throws(
    () => parseOnboardingInput(JSON.stringify({ planReview: { enabled: true } })),
    /unknown key.*planReview\.enabled/
  );
  assert.throws(
    () => parseOnboardingInput(JSON.stringify({ executionModes: { foo: 1 } })),
    /unknown key.*executionModes\.foo/
  );
});

test("onboarding --save-file without tracker or trackers keeps the stored global tracker", () => {
  withIso((iso) => {
    const stored = { kind: "linear", mcpServer: "linear" };
    writeOnboardingState(iso.dirs.brokerData, { trackers: [stored], tracker: stored });
    const input = path.join(iso.dirs.root, "partial.json");
    fs.writeFileSync(input, JSON.stringify({ memtrace: { enabled: true } }));

    onbJson(iso, ["--save-file", input]);

    const loaded = loadOnboardingState(iso.dirs.brokerData);
    assert.deepEqual(loaded.trackers, [stored]);
    assert.deepEqual(loaded.tracker, stored);
    assert.deepEqual(loaded.memtrace, { enabled: true });
  });
});

test("loadOnboardingState normalizes a v1.4.0 file lacking updateAlerts to { enabled: false }", () => {
  withIso((iso) => {
    fs.mkdirSync(iso.dirs.brokerData, { recursive: true });
    fs.writeFileSync(
      stateFile(iso),
      JSON.stringify({
        version: 1,
        completed: true,
        skipped: false,
        completedAt: "2026-04-01T00:00:00.000Z",
        brokerManagedServers: ["linear"],
        tracker: { kind: "linear", mcpServer: "linear" },
        trackers: [{ kind: "linear", mcpServer: "linear" }],
        memtrace: { enabled: true },
        reviewRouting: {
          strategy: "antigravity_first",
          headlessBackend: "codex",
          headlessModel: "gpt-6.2-sol",
          effort: "high",
        },
        compaction: { transcriptThresholdKb: 550 },
        planReview: {
          strategy: "native_subagent",
          headlessBackend: null,
          headlessModel: null,
          effort: "medium",
        },
        executionModes: { paidPlan: true },
      })
    );
    const state = loadOnboardingState(iso.dirs.brokerData);
    assert.deepEqual(state.updateAlerts, { enabled: false });
    assert.equal(state.completed, true);
    assert.deepEqual(state.memtrace, { enabled: true });
    assert.deepEqual(state.executionModes, { paidPlan: true });
  });
});

test("parseOnboardingInput and saveOnboardingInput persist updateAlerts.enabled and preserve unrelated fields", () => {
  withIso((iso) => {
    writeOnboardingState(iso.dirs.brokerData, {
      completed: true,
      memtrace: { enabled: false },
      tracker: { kind: "linear", mcpServer: "linear" },
      trackers: [{ kind: "linear", mcpServer: "linear" }],
      executionModes: { paidPlan: true },
    });

    const parsed = parseOnboardingInput(JSON.stringify({ updateAlerts: { enabled: true } }));
    assert.deepEqual(parsed, { updateAlerts: { enabled: true } });

    const saved = saveOnboardingInput(iso.dirs.brokerData, parsed);
    assert.deepEqual(saved.updateAlerts, { enabled: true });
    assert.deepEqual(saved.tracker, { kind: "linear", mcpServer: "linear" });
    assert.deepEqual(saved.executionModes, { paidPlan: true });

    const onDisk = JSON.parse(fs.readFileSync(stateFile(iso), "utf8"));
    assert.deepEqual(onDisk.updateAlerts, { enabled: true });
    assert.deepEqual(onDisk.tracker, { kind: "linear", mcpServer: "linear" });
    assert.deepEqual(onDisk.executionModes, { paidPlan: true });

    const patched = saveOnboardingInput(
      iso.dirs.brokerData,
      parseOnboardingInput(JSON.stringify({ memtrace: { enabled: true } }))
    );
    assert.deepEqual(patched.memtrace, { enabled: true });
    assert.deepEqual(patched.updateAlerts, { enabled: true });
    assert.deepEqual(loadOnboardingState(iso.dirs.brokerData).updateAlerts, { enabled: true });
  });
});

test("parseOnboardingInput rejects non-boolean updateAlerts.enabled and unknown updateAlerts keys", () => {
  assert.throws(
    () => parseOnboardingInput(JSON.stringify({ updateAlerts: { enabled: "yes" } })),
    /updateAlerts\.enabled.*boolean/
  );
  assert.throws(
    () => parseOnboardingInput(JSON.stringify({ updateAlerts: { enabled: true, extra: 1 } })),
    /unknown key.*updateAlerts\.extra/
  );
  assert.throws(
    () => parseOnboardingInput(JSON.stringify({ updateAlerts: null })),
    /updateAlerts.*object/
  );
});

test("saveOnboardingState preserves updateAlerts when patched with an empty or non-plain-object updateAlerts", () => {
  withIso((iso) => {
    saveOnboardingState(iso.dirs.brokerData, { updateAlerts: { enabled: true } });
    assert.deepEqual(saveOnboardingState(iso.dirs.brokerData, { updateAlerts: {} }).updateAlerts, { enabled: true });
    assert.deepEqual(saveOnboardingState(iso.dirs.brokerData, { updateAlerts: null }).updateAlerts, { enabled: true });
    assert.deepEqual(saveOnboardingState(iso.dirs.brokerData, { updateAlerts: [] }).updateAlerts, { enabled: true });
    assert.deepEqual(saveOnboardingState(iso.dirs.brokerData, { updateAlerts: { enabled: false } }).updateAlerts, {
      enabled: false,
    });
  });
});

test("legacy onboarding.json without workers loads and validates with default workers config", () => {
  withIso((iso) => {
    const legacy = {
      version: 1,
      completed: true,
      skipped: false,
      completedAt: "2026-04-01T00:00:00.000Z",
      brokerManagedServers: ["linear"],
      tracker: { kind: "linear", mcpServer: "linear" },
      trackers: [{ kind: "linear", mcpServer: "linear" }],
      memtrace: { enabled: true },
      reviewRouting: {
        strategy: "antigravity_first",
        headlessBackend: "codex",
        headlessModel: "gpt-6.2-sol",
        effort: "high",
      },
      compaction: { transcriptThresholdKb: 550 },
      planReview: {
        strategy: "native_subagent",
        headlessBackend: null,
        headlessModel: null,
        effort: "medium",
      },
      executionModes: { paidPlan: true },
      updateAlerts: { enabled: false },
    };
    const parsed = parseOnboardingInput(JSON.stringify(legacy));
    assert.equal(parsed.workers, undefined);
    fs.mkdirSync(iso.dirs.brokerData, { recursive: true });
    fs.writeFileSync(stateFile(iso), JSON.stringify(legacy));
    const state = loadOnboardingState(iso.dirs.brokerData);
    assert.deepEqual(state.workers, {
      enabled: false,
      provider: "deepseek",
      defaultModel: "deepseek-flash",
      maxWorkers: 4,
      sandbox: true,
      allowExtraUsage: false,
    });
  });
});

test("parseOnboardingInput and saveOnboardingInput persist workers config and preserve untouched fields on partial patch", () => {
  withIso((iso) => {
    const parsed = parseOnboardingInput(
      JSON.stringify({
        workers: {
          enabled: true,
          provider: "deepseek",
          defaultModel: "deepseek-flash",
          maxWorkers: 6,
          sandbox: false,
        },
      })
    );
    const saved = saveOnboardingInput(iso.dirs.brokerData, parsed);
    assert.deepEqual(saved.workers, {
      enabled: true,
      provider: "deepseek",
      defaultModel: "deepseek-flash",
      maxWorkers: 6,
      sandbox: false,
      allowExtraUsage: false,
    });

    const patched = saveOnboardingInput(
      iso.dirs.brokerData,
      parseOnboardingInput(JSON.stringify({ workers: { maxWorkers: 2 } }))
    );
    assert.deepEqual(patched.workers, {
      enabled: true,
      provider: "deepseek",
      defaultModel: "deepseek-flash",
      maxWorkers: 2,
      sandbox: false,
      allowExtraUsage: false,
    });
  });
});

test("parseOnboardingInput rejects invalid workers values and unknown keys", () => {
  assert.throws(
    () => parseOnboardingInput(JSON.stringify({ workers: { maxWorkers: 9 } })),
    /workers\.maxWorkers/
  );
  assert.throws(
    () => parseOnboardingInput(JSON.stringify({ workers: { defaultModel: "gpt 4" } })),
    /workers\.defaultModel/
  );
  assert.throws(
    () => parseOnboardingInput(JSON.stringify({ workers: { unknownFlag: true } })),
    /unknown key.*workers\.unknownFlag/
  );
  assert.throws(
    () => parseOnboardingInput(JSON.stringify({ workers: null })),
    /workers.*object/
  );
});

test("the saved worker provider, model and effort load as they are for every provider", () => {
  const load = (workers) => {
    let loaded;
    withIso((iso) => {
      fs.mkdirSync(iso.dirs.brokerData, { recursive: true });
      fs.writeFileSync(stateFile(iso), JSON.stringify({ version: 1, workers }));
      const { provider, defaultModel, defaultEffort } = loadOnboardingState(iso.dirs.brokerData).workers;
      loaded = [provider, defaultModel, defaultEffort];
    });
    return loaded;
  };
  const saved = { provider: "openrouter", defaultModel: "maker/any:free", defaultEffort: "low" };
  assert.deepEqual(load(saved), ["openrouter", "maker/any:free", "low"]);
  assert.deepEqual(load({ ...saved, defaultModel: "a b", defaultEffort: "a b" }), ["openrouter", null, undefined]);
  assert.deepEqual(load({ ...saved, defaultModel: "a b" }), ["openrouter", null, undefined]);
  assert.deepEqual(load({ ...saved, defaultModel: "deepseek-chat" }), ["openrouter", "deepseek-chat", "low"]);
  assert.deepEqual(load({ ...saved, provider: "deepseek" }), ["deepseek", "maker/any:free", "low"]);
  assert.deepEqual(load({ ...saved, provider: "deepseek", defaultModel: "deepseek-chat" }), ["deepseek", "deepseek-flash", undefined]);
  assert.deepEqual(load({ ...saved, provider: "deepseek", defaultModel: "a b" }), ["deepseek", "deepseek-flash", undefined]);
  assert.deepEqual(load({ enabled: true }), [null, "deepseek-flash", undefined]);
});

const OPENROUTER_WORKERS = {
  enabled: true,
  provider: "openrouter",
  defaultModel: "~maker/any:free",
  defaultEffort: "low",
  maxWorkers: 3,
  sandbox: false,
  allowExtraUsage: false,
};

for (const provider of READY_PROVIDER_IDS) {
  test(`onboarding --save keeps a model id and an effort for workers on ${provider}, without a key`, () => {
    withIso((iso) => {
      const workers = { ...OPENROUTER_WORKERS, provider };
      assert.deepEqual(onbJson(iso, ["--save", JSON.stringify({ workers })]).workers, workers);
      assert.deepEqual(loadOnboardingState(iso.dirs.brokerData).workers, workers);
    });
  });
}

test("extra usage is allowed only when the stored value is exactly true, and the rest loads as before", () => {
  const { allowExtraUsage, ...older } = OPENROUTER_WORKERS;
  assert.equal(allowExtraUsage, false);
  for (const [stored, expected] of [
    [older, false],
    ...["yes", "true", 1, null, {}, false].map((value) => [{ ...older, allowExtraUsage: value }, false]),
    [{ ...older, allowExtraUsage: true }, true],
  ]) {
    withIso((iso) => {
      writeOnboardingState(iso.dirs.brokerData, { workers: stored });
      const { workers } = loadOnboardingState(iso.dirs.brokerData);
      assert.deepEqual(workers, { ...older, allowExtraUsage: expected }, JSON.stringify(stored));
    });
  }
});

test("Claude Code loads as the saved provider, and without a model when its own is damaged", () => {
  withIso((iso) => {
    const workers = { ...OPENROUTER_WORKERS, provider: "claude-code", defaultModel: "model-fast" };
    writeOnboardingState(iso.dirs.brokerData, { workers });
    assert.deepEqual(loadOnboardingState(iso.dirs.brokerData).workers, workers);
    writeOnboardingState(iso.dirs.brokerData, { workers: { ...workers, defaultModel: "a b" } });
    const { provider, defaultModel } = loadOnboardingState(iso.dirs.brokerData).workers;
    assert.deepEqual([provider, defaultModel], ["claude-code", null]);
  });
});

test("onboarding --save asks the installed Claude Code before it saves the choice, and the probe lists no key for it", (t) => {
  withIso((iso) => {
    const bin = mk(t, "ignis-onboarding-claude-");
    const script = path.join(bin, "claude.mjs");
    fs.copyFileSync(FAKE_CLAUDE, script);
    const env = { ...noAgyEnv(iso), IGNIS_CLAUDE_CMD: script };
    const file = writeOnboardingState(iso.dirs.brokerData);
    const before = fs.readFileSync(file, "utf8");
    const choice = JSON.stringify({ workers: { provider: "claude-code", defaultModel: "model-fast", defaultEffort: "high" } });

    writeConfig(bin, { account: { tokenSource: "none", apiProvider: "firstParty" } });
    const refused = onb(iso, ["--save", choice], { env });
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /Claude Code is not signed in. Run `claude` in a terminal and sign in./);
    assert.equal(fs.readFileSync(file, "utf8"), before);

    writeConfig(bin, {});
    const { provider, defaultModel, defaultEffort } = onbJson(iso, ["--save", choice], { env }).workers;
    assert.deepEqual([provider, defaultModel, defaultEffort], ["claude-code", "model-fast", "high"]);
    const probe = onbJson(iso, ["--probe"], { env });
    assert.deepEqual(Object.keys(probe.workers.keys), [...READY_PROVIDER_IDS]);
    assert.equal(probe.onboarding.workers.provider, "claude-code");
  });
});

test("a save of another section keeps the worker settings, a provider of none included", () => {
  for (const [stored, expected] of [
    [KEPT_WORKERS, KEPT_WORKERS],
    [OPENROUTER_WORKERS, OPENROUTER_WORKERS],
    [{ ...KEPT_WORKERS, defaultModel: "deepseek-later" }, { ...KEPT_WORKERS, defaultModel: "deepseek-later" }],
    [{ ...KEPT_WORKERS, provider: "openai" }, { ...KEPT_WORKERS, provider: null }],
  ]) {
    withIso((iso) => {
      const file = writeOnboardingState(iso.dirs.brokerData, { workers: stored });
      for (const enabled of [true, false]) saveOnboardingState(iso.dirs.brokerData, { memtrace: { enabled } });
      assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).workers, expected);
    });
  }
});

test("a new worker model without an effort drops the old effort, and null clears it", () => {
  const save = (iso, workers) =>
    saveOnboardingInput(iso.dirs.brokerData, parseOnboardingInput(JSON.stringify({ workers }))).workers;
  for (const [patch, effort] of [
    [{ maxWorkers: 2 }, "low"],
    [{ provider: "openrouter", defaultModel: "~maker/any:free" }, "low"],
    [{ defaultModel: "maker/other" }, undefined],
    [{ provider: "opencode", defaultModel: "~maker/any:free" }, undefined],
    [{ defaultModel: "maker/other", defaultEffort: "high" }, "high"],
    [{ defaultEffort: null }, undefined],
  ]) {
    withIso((iso) => {
      save(iso, OPENROUTER_WORKERS);
      const saved = save(iso, patch);
      assert.equal(saved.defaultEffort, effort, JSON.stringify(patch));
      assert.equal(saved.defaultModel, patch.defaultModel ?? OPENROUTER_WORKERS.defaultModel);
    });
  }
});

test("a saved model that its provider does not list stays saved, and a spawn on it is refused by name", async () => {
  const listModels = async () => ({ models: Object.values(DEEPSEEK_MODELS), source: "live", error: null });
  for (const provider of ["deepseek", "openrouter"]) {
    const iso = isolatedEnv();
    try {
      writeOnboardingState(iso.dirs.brokerData, { workers: { ...KEPT_WORKERS, provider, defaultModel: "gone-model" } });
      const choice = chooseWorkerModel({}, loadOnboardingState(iso.dirs.brokerData).workers);
      await assert.rejects(findWorkerModel(choice, listModels, {}), /has no model "gone-model"/);
    } finally {
      iso.cleanup();
    }
  }
});

test("loadOnboardingState normalizes invalid stored workers fields back to defaults, and an unknown provider to none", () => {
  withIso((iso) => {
    fs.mkdirSync(iso.dirs.brokerData, { recursive: true });
    fs.writeFileSync(
      stateFile(iso),
      JSON.stringify({
        version: 1,
        workers: {
          enabled: "yes",
          provider: "openai",
          defaultModel: "gpt-4",
          maxWorkers: 9,
          sandbox: "nope",
          extraKey: 123,
        },
      })
    );
    const state = loadOnboardingState(iso.dirs.brokerData);
    assert.deepEqual(state.workers, {
      enabled: false,
      provider: null,
      defaultModel: "gpt-4",
      maxWorkers: 4,
      sandbox: true,
      allowExtraUsage: false,
    });
  });
});

test("stored retired worker models load as deepseek-flash without a diagnostic and keep the other worker settings", () => {
  withIso((iso) => {
    fs.mkdirSync(iso.dirs.brokerData, { recursive: true });
    fs.writeFileSync(
      stateFile(iso),
      JSON.stringify({
        version: 1,
        workers: {
          enabled: true,
          provider: "deepseek",
          defaultModel: "deepseek-chat",
          maxWorkers: 6,
          sandbox: false,
        },
      })
    );
    const migrated = {
      enabled: true,
      provider: "deepseek",
      defaultModel: "deepseek-flash",
      maxWorkers: 6,
      sandbox: false,
      allowExtraUsage: false,
    };
    const loaded = loadOnboardingWithDiagnostics(iso.dirs.brokerData);
    assert.deepEqual(loaded.state.workers, migrated);
    assert.deepEqual(loaded.warnings, []);

    saveOnboardingInput(iso.dirs.brokerData, parseOnboardingInput(JSON.stringify({ workers: { maxWorkers: 2 } })));
    assert.deepEqual(JSON.parse(fs.readFileSync(stateFile(iso), "utf8")).workers, { ...migrated, maxWorkers: 2 });
  });
});

test("a stored retired worker model maps to deepseek-flash and deepseek-v4-pro stays", () => {
  for (const [defaultModel, expected] of [
    ["deepseek-reasoner", "deepseek-flash"],
    ["deepseek-chat", "deepseek-flash"],
    ["deepseek-v4-pro", "deepseek-v4-pro"],
    ["constructor", "constructor"],
  ]) {
    withIso((iso) => {
      fs.mkdirSync(iso.dirs.brokerData, { recursive: true });
      fs.writeFileSync(stateFile(iso), JSON.stringify({ version: 1, workers: { defaultModel } }));
      assert.equal(loadOnboardingState(iso.dirs.brokerData).workers.defaultModel, expected);
    });
  }
});

for (const [flag, argsFor] of [
  ["--save", (json) => [["--save", json]]],
  ["--save-file", (json, file) => (fs.writeFileSync(file, json), [["--save-file", file]])],
  ["--stdin", (json) => [["--stdin"], { input: json }]],
]) {
  test(`onboarding ${flag} keeps extra usage or turns it off, and never turns it on`, () => {
    withIso((iso) => {
      const save = (state) => onb(iso, ...argsFor(JSON.stringify(state), path.join(iso.dirs.root, "input.json")));
      const refused = (res) => {
        assert.equal(res.status, 1);
        assert.match(res.stderr, /Extra usage can be turned on only in Settings of the panel\. Nothing was changed\./);
      };
      refused(save({ workers: { allowExtraUsage: true } }));
      assert.equal(fs.existsSync(stateFile(iso)), false);

      const file = writeOnboardingState(iso.dirs.brokerData, { workers: OPENROUTER_WORKERS });
      const before = fs.readFileSync(file);
      refused(save({ workers: { allowExtraUsage: true, maxWorkers: 2 } }));
      assert.deepEqual(fs.readFileSync(file), before);

      const on = { ...OPENROUTER_WORKERS, allowExtraUsage: true };
      writeOnboardingState(iso.dirs.brokerData, { workers: on });
      for (const state of [{ workers: on }, { workers: OPENROUTER_WORKERS }, { workers: OPENROUTER_WORKERS }]) {
        const res = save(state);
        assert.equal(res.status, 0, res.stderr);
        assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).workers, state.workers);
      }
    });
  });
}

const KEPT_WORKERS = { enabled: true, provider: "deepseek", defaultModel: "deepseek-v4-pro", maxWorkers: 6, sandbox: false, allowExtraUsage: false };

for (const [label, reasoningModel] of [
  ["a valid model", "deepseek-v4-pro"],
  ["a retired model", "deepseek-reasoner"],
  ["an unknown model", "o3"],
  ["a number", 7],
  ["null", null],
  ["an object", { model: "deepseek-flash" }],
]) {
  const workers = { ...KEPT_WORKERS, reasoningModel };

  test(`a stored workers.reasoningModel with ${label} loads without a warning and keeps every other setting`, () => {
    withIso((iso) => {
      const file = writeOnboardingState(iso.dirs.brokerData, { ...SAMPLE_STATE, workers: KEPT_WORKERS });
      const expected = loadOnboardingWithDiagnostics(iso.dirs.brokerData);
      assert.deepEqual(expected.state.workers, KEPT_WORKERS);
      assert.deepEqual(expected.warnings, []);
      fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), workers }));
      assert.deepEqual(loadOnboardingWithDiagnostics(iso.dirs.brokerData), expected);
    });
  });

  test(`the next save drops a stored workers.reasoningModel with ${label}`, () => {
    withIso((iso) => {
      const file = writeOnboardingState(iso.dirs.brokerData, { workers });
      saveOnboardingInput(iso.dirs.brokerData, parseOnboardingInput(JSON.stringify({ memtrace: { enabled: true } })));
      const stored = JSON.parse(fs.readFileSync(file, "utf8"));
      assert.deepEqual(stored.memtrace, { enabled: true });
      assert.deepEqual(stored.workers, KEPT_WORKERS);
    });
  });

  test(`onboarding --save accepts workers.reasoningModel with ${label} and does not save it`, () => {
    withIso((iso) => {
      const saved = onbJson(iso, ["--save", JSON.stringify({ workers })]);
      assert.deepEqual(saved.workers, KEPT_WORKERS);
      assert.deepEqual(JSON.parse(fs.readFileSync(stateFile(iso), "utf8")).workers, KEPT_WORKERS);
    });
  });
}

test("an input with workers.reasoningModel is still refused for another unknown workers key", () => {
  assert.throws(
    () => parseOnboardingInput(JSON.stringify({ workers: { reasoningModel: "deepseek-flash", extra: 1 } })),
    (err) => /unknown key workers\.extra/.test(err.message) && !err.message.includes("reasoningModel")
  );
});

test("only the onboarding input reader mentions reasoningModel in scripts, hooks and skills", () => {
  const root = path.resolve(import.meta.dirname, "..");
  const mentions = ["scripts", "hooks", "skills"]
    .flatMap((dir) => fs.readdirSync(path.join(root, dir), { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name))
    .filter((file) => fs.readFileSync(file, "utf8").includes("reasoningModel"))
    .map((file) => path.relative(root, file).replaceAll("\\", "/"));
  assert.deepEqual(mentions, ["scripts/broker/onboarding.mjs"]);
});

const withoutProviderKeys = (env) =>
  Object.fromEntries(Object.entries(env).filter(([name]) => !PROVIDER_KEY_NAMES.includes(name.toUpperCase())));

test("onboarding --probe reports clis.agy and workers.deepseekKeySet false when unset", () => {
  withIso((iso) => {
    const emptyBin = path.join(iso.dirs.root, "empty-bin-agy");
    fs.mkdirSync(emptyBin);
    const mcpPath = writeMcpConfig(iso, {});
    const env = withoutProviderKeys({ ...iso.env, PATH: emptyBin });
    const probed = cliJson(iso, ["onboarding", "--probe", "--from", mcpPath], { env });
    assert.deepEqual(probed.clis.agy, { available: false, path: null });
    assert.deepEqual(probed.workers, {
      deepseekKeySet: false,
      keys: { deepseek: false, openrouter: false, opencode: false, commandcode: false, anthropic: false },
    });
  });
});

test("onboarding --probe reports workers.deepseekKeySet true from env without leaking the secret", () => {
  withIso((iso) => {
    const secret = ["sk", "ds", "env", String(process.pid), String(Date.now())].join("-");
    const mcpPath = writeMcpConfig(iso, {});
    const res = cli(iso, ["onboarding", "--probe", "--from", mcpPath], {
      env: { ...withoutProviderKeys(noAgyEnv(iso)), DEEPSEEK_API_KEY: secret, OPENCODE_API_KEY: secret },
    });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout.includes(secret), false);
    assert.equal(res.stderr.includes(secret), false);
    const probed = JSON.parse(res.stdout);
    assert.deepEqual(probed.workers, {
      deepseekKeySet: true,
      keys: { deepseek: true, openrouter: false, opencode: true, commandcode: false, anthropic: false },
    });
    assert.equal(typeof probed.clis.agy.available, "boolean");
  });
});

test("onboarding --probe reports workers.deepseekKeySet true from brokerHome .env without leaking the secret", () => {
  withIso((iso) => {
    const secret = ["sk", "ds", "dotenv", String(process.pid), String(Date.now())].join("-");
    fs.writeFileSync(path.join(iso.dirs.brokerHome, ".env"), `DEEPSEEK_API_KEY=${secret}\n`);
    const mcpPath = writeMcpConfig(iso, {});
    const env = withoutProviderKeys(noAgyEnv(iso));
    const res = cli(iso, ["onboarding", "--probe", "--from", mcpPath], { env });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout.includes(secret), false);
    assert.equal(res.stderr.includes(secret), false);
    const probed = JSON.parse(res.stdout);
    assert.deepEqual(probed.workers, {
      deepseekKeySet: true,
      keys: { deepseek: true, openrouter: false, opencode: false, commandcode: false, anthropic: false },
    });
  });
});

const STEP_KEY = "sk-onboarding-step-0123456789";
const DEEPSEEK_LIST = {
  data: [
    { id: "deepseek-next", effort: { supported_levels: ["low", "max"], default_level: "low" } },
    { id: "deepseek-plain" },
  ],
};

async function providerSave(t, answer = { json: DEEPSEEK_LIST }) {
  const iso = isolatedEnv();
  t.after(() => iso.cleanup());
  const server = await listServer(t, () => answer);
  const env = { ...withoutProviderKeys(noAgyEnv(iso)), DEEPSEEK_API_KEY: STEP_KEY, DEEPSEEK_BASE_URL: server.url };
  const save = async (input, flag = "--save") => {
    let value = JSON.stringify(input);
    if (flag === "--save-file") {
      const file = path.join(iso.dirs.root, "input.json");
      fs.writeFileSync(file, value);
      value = file;
    }
    const res = await runNodeAsync(BROKER_BIN, ["onboarding", flag, value], { env });
    assert.equal(`${res.stdout}${res.stderr}`.includes(STEP_KEY), false, "the key is in the output");
    return res;
  };
  return { iso, server, save };
}

const chainOf = (...steps) => ({ strategy: "chain", fallbackChain: steps });
const NEXT_STEP = { provider: "deepseek", model: "deepseek-next", effort: "max" };
const AGY_STEP = { provider: "agy", model: "gemini-4-neon-high", effort: null };

test("a save checks the provider steps of both chains with one request and saves them", async (t) => {
  const { iso, server, save } = await providerSave(t);
  const reviewRouting = chainOf(AGY_STEP, NEXT_STEP, { ...NEXT_STEP, model: "deepseek-plain", effort: null });
  const planReview = chainOf({ ...NEXT_STEP, effort: "low" });
  const res = await save({ reviewRouting, planReview });
  assert.equal(res.status, 0, res.stderr);
  const { notices, ...state } = JSON.parse(res.stdout);
  assert.equal(notices, undefined);
  assert.deepEqual(state.reviewRouting.fallbackChain, reviewRouting.fallbackChain);
  assert.deepEqual(state.planReview.fallbackChain, planReview.fallbackChain);
  assert.deepEqual(JSON.parse(fs.readFileSync(stateFile(iso), "utf8")), state);
  assert.deepEqual(server.requests.map((r) => [r.url, r.authorization]), [["/models", `Bearer ${STEP_KEY}`]]);
});

for (const [label, input, pattern] of [
  [
    "a model that the provider does not have",
    { reviewRouting: chainOf({ ...NEXT_STEP, model: "deepseek-gone" }) },
    /reviewRouting\.fallbackChain\[0\]: DeepSeek has no model "deepseek-gone".*ignis-workers\.mjs" models --provider deepseek/,
  ],
  [
    "an effort that the model does not have",
    { planReview: chainOf(AGY_STEP, { ...NEXT_STEP, effort: "high" }) },
    /planReview\.fallbackChain\[1\]: .*no effort "high" \(accepted levels: low, max\)/,
  ],
  [
    "an effort for a model without known levels",
    { reviewRouting: chainOf({ ...NEXT_STEP, model: "deepseek-plain" }) },
    /reviewRouting\.fallbackChain\[0\]: .*"deepseek-plain" has no known effort levels/,
  ],
  [
    "no effort for a model that has levels",
    { reviewRouting: chainOf({ ...NEXT_STEP, effort: null }) },
    /reviewRouting\.fallbackChain\[0\]: .*accepted levels: low, max; default: low/,
  ],
  [
    "no effort for a built-in model",
    { reviewRouting: chainOf({ provider: "deepseek", model: "deepseek-flash" }) },
    /reviewRouting\.fallbackChain\[0\]: .*accepted levels: low, high, max; default: high/,
  ],
]) {
  test(`a save refuses a provider step with ${label} and changes nothing`, async (t) => {
    const { iso, save } = await providerSave(t);
    const { file, before } = stateWithBackup(iso);
    for (const flag of ["--save", "--save-file"]) {
      const res = await save({ memtrace: { enabled: true }, ...input }, flag);
      assert.equal(res.status, 1, res.stderr);
      assert.match(res.stderr, pattern);
      assert.equal(res.stdout, "");
      assert.equal(fs.readFileSync(file, "utf8"), before);
    }
  });
}

for (const [label, answer, reason] of [
  ["is down", { status: 503 }, /HTTP 503/],
  ["refuses the key", { status: 401, json: { error: STEP_KEY } }, /refused the key/],
]) {
  test(`a save keeps a step that was not checked because the provider ${label}, and says so`, async (t) => {
    const { iso, server, save } = await providerSave(t, answer);
    const steps = [NEXT_STEP, { ...NEXT_STEP, effort: "low" }];
    const res = await save({ reviewRouting: chainOf(...steps) });
    assert.equal(res.status, 0, res.stderr);
    const { notices } = JSON.parse(res.stdout);
    assert.equal(notices?.length, 2);
    for (const [i, notice] of notices.entries()) {
      assert.ok(notice.startsWith(`reviewRouting.fallbackChain[${i}] was not checked: `), notice);
      assert.match(notice, reason);
    }
    const stored = JSON.parse(fs.readFileSync(stateFile(iso), "utf8"));
    assert.deepEqual(stored.reviewRouting.fallbackChain, steps);
    assert.equal(Object.hasOwn(stored, "notices"), false);
    assert.equal(server.requests.length, 1);
  });
}

test("a save keeps a step of a provider without a key and gives the command that saves the key", () => {
  withIso((iso) => {
    const step = { provider: "commandcode", model: "maker/any", effort: "high" };
    const carbon = { provider: "agy", model: "gemini-4-carbon-high", effort: null };
    const env = withoutProviderKeys(noAgyEnv(iso));
    const saved = onbJson(iso, ["--stdin"], { env, input: JSON.stringify({ planReview: chainOf(carbon, step) }) });
    assert.deepEqual(saved.planReview.fallbackChain, [carbon, step]);
    assert.equal(saved.notices.length, 2);
    assert.match(saved.notices[0], /^Gemini Carbon/);
    assert.match(
      saved.notices[1],
      /^planReview\.fallbackChain\[1\] was not checked: COMMANDCODE_API_KEY.*ignis-workers\.mjs" key set commandcode$/,
    );
  });
});

test("a save of another section does not check the provider steps that were saved before", async (t) => {
  const { iso, server, save } = await providerSave(t);
  const { fallbackChain } = chainOf({ ...NEXT_STEP, model: "deepseek-gone" });
  writeOnboardingState(iso.dirs.brokerData, { reviewRouting: { strategy: "chain", fallbackChain } });
  const res = await save({ reviewRouting: { effort: "high" }, planReview: chainOf(AGY_STEP) });
  assert.equal(res.status, 0, res.stderr);
  const { notices, reviewRouting } = JSON.parse(res.stdout);
  assert.equal(notices, undefined);
  assert.deepEqual(reviewRouting.fallbackChain, fallbackChain);
  assert.deepEqual(server.requests, []);
});

test("loadOnboardingState requires strict boolean true for updateAlerts.enabled", () => {
  const falsyOrNonTrue = [
    ["string false", { updateAlerts: { enabled: "false" } }],
    ["string true", { updateAlerts: { enabled: "true" } }],
    ["number 1", { updateAlerts: { enabled: 1 } }],
    ["empty object", { updateAlerts: { enabled: {} } }],
    ["boolean false", { updateAlerts: { enabled: false } }],
    ["null", { updateAlerts: { enabled: null } }],
    ["omitted enabled", { updateAlerts: {} }],
    ["omitted updateAlerts", {}],
  ];
  for (const [label, payload] of falsyOrNonTrue) {
    withIso((iso) => {
      fs.mkdirSync(iso.dirs.brokerData, { recursive: true });
      fs.writeFileSync(stateFile(iso), JSON.stringify({ version: 1, ...payload }));
      assert.deepEqual(loadOnboardingState(iso.dirs.brokerData).updateAlerts, { enabled: false }, label);
    });
  }
  withIso((iso) => {
    fs.mkdirSync(iso.dirs.brokerData, { recursive: true });
    fs.writeFileSync(stateFile(iso), JSON.stringify({ version: 1, updateAlerts: { enabled: true } }));
    assert.deepEqual(loadOnboardingState(iso.dirs.brokerData).updateAlerts, { enabled: true });
  });
});

test("loadOnboardingState reads externalCli.planOnly as true only when it is the boolean true", () => {
  for (const [stored, planOnly] of [
    [{ externalCli: { planOnly: true } }, true],
    [{ externalCli: { planOnly: false } }, false],
    [{ externalCli: { planOnly: "true" } }, false],
    [{ externalCli: { planOnly: 1 } }, false],
    [{ externalCli: {} }, false],
    [{ externalCli: null }, false],
    [{ externalCli: "planOnly" }, false],
    [{}, false],
  ]) {
    withIso((iso) => {
      fs.writeFileSync(stateFile(iso), JSON.stringify({ version: 1, ...stored }));
      assert.deepEqual(loadOnboardingState(iso.dirs.brokerData).externalCli, { planOnly }, JSON.stringify(stored));
    });
  }
});

test("loadOnboardingState reads codeIntelligence.server, and an older file with Memtrace on as memtrace", () => {
  const on = { memtrace: { enabled: true } };
  for (const [stored, server] of [
    [{ codeIntelligence: { server: "serena" } }, "serena"],
    [{ codeIntelligence: { server: null } }, null],
    [{ codeIntelligence: { server: 1 } }, null],
    [{ codeIntelligence: { server: "" } }, null],
    [{ codeIntelligence: "serena" }, null],
    [{}, null],
    [{ memtrace: { enabled: false } }, null],
    [on, "memtrace"],
    [{ ...on, codeIntelligence: { server: null } }, null],
    [{ ...on, codeIntelligence: { server: "serena" } }, "serena"],
  ]) {
    withIso((iso) => {
      fs.writeFileSync(stateFile(iso), JSON.stringify({ version: 1, ...stored }));
      assert.deepEqual(loadOnboardingState(iso.dirs.brokerData).codeIntelligence, { server }, JSON.stringify(stored));
    });
  }
});

test("a saved codeIntelligence.server sets memtrace.enabled, unless the same patch names memtrace", () => {
  withIso((iso) => {
    const { brokerData: dataDir } = iso.dirs;
    for (const [patch, server, enabled] of [
      [{ memtrace: { enabled: true } }, "memtrace", true],
      [{ codeIntelligence: { server: "serena" } }, "serena", false],
      [{ updateAlerts: { enabled: true } }, "serena", false],
      [{ codeIntelligence: {} }, "serena", false],
      [{ codeIntelligence: { server: "my-memtrace" } }, "my-memtrace", true],
      [{ codeIntelligence: null }, "my-memtrace", true],
      [{ codeIntelligence: { server: null } }, null, false],
      [{ memtrace: { enabled: true } }, "memtrace", true],
      [{ memtrace: { enabled: false } }, null, false],
      [{ codeIntelligence: { server: "my-memtrace" } }, "my-memtrace", true],
      [{ memtrace: { enabled: true } }, "my-memtrace", true],
      [{ codeIntelligence: { server: "serena" } }, "serena", false],
      [{ memtrace: { enabled: true } }, "serena", true],
      [{ memtrace: { enabled: false } }, "serena", false],
      [{ codeIntelligence: { server: "serena" }, memtrace: { enabled: true } }, "serena", true],
      [{ codeIntelligence: { server: "memtrace" }, memtrace: { enabled: false } }, "memtrace", false],
      [{ memtrace: { enabled: false } }, "memtrace", false],
      [{ codeIntelligence: { server: null }, memtrace: { enabled: true } }, null, true],
      [{ memtrace: { enabled: true } }, null, true],
    ]) {
      const { codeIntelligence, memtrace } = saveOnboardingState(dataDir, patch);
      assert.deepEqual([codeIntelligence, memtrace], [{ server }, { enabled }], JSON.stringify(patch));
      assert.deepEqual(loadOnboardingState(dataDir).codeIntelligence, { server });
    }
  });
});

test("discover-mcp suggests per-workspace for mcpls and for a language server", () => {
  withIso((iso) => {
    const from = writeMcpConfig(iso, { mcpls: { command: "a" }, "go-language-server": { command: "b" }, notes: { command: "c" } });
    const suggested = cliJson(iso, ["discover-mcp", "--from", from, "--json"]).filter((x) => x.suggestedPerWorkspace);
    assert.deepEqual(suggested.map((x) => x.name), ["mcpls", "go-language-server"]);
  });
});

test("a saved externalCli.planOnly stays when other answers are saved, and can be turned off", () => {
  withIso((iso) => {
    const dataDir = iso.dirs.brokerData;
    saveOnboardingState(dataDir, { externalCli: { planOnly: true } });
    for (const patch of [{ memtrace: { enabled: true } }, { externalCli: {} }, { externalCli: null }, { externalCli: [] }]) {
      assert.deepEqual(saveOnboardingState(dataDir, patch).externalCli, { planOnly: true }, JSON.stringify(patch));
    }
    assert.deepEqual(saveOnboardingState(dataDir, { externalCli: { planOnly: false } }).externalCli, { planOnly: false });
    assert.deepEqual(JSON.parse(fs.readFileSync(stateFile(iso), "utf8")).externalCli, { planOnly: false });
  });
});

test("fresh install defaults reviewRouting to chain with gemini-4-neon-high and storedLegacyReviewRoutingStrategy returns null", () => {
  withIso((iso) => {
    const state = loadOnboardingState(iso.dirs.brokerData);
    assert.deepEqual(state.reviewRouting, {
      strategy: "chain",
      fallbackChain: [{ provider: "agy", model: "gemini-4-neon-high", effort: null }],
      headlessBackend: null,
      headlessModel: null,
      effort: "medium",
    });
    assert.deepEqual(state.planReview, {
      strategy: "disabled",
      fallbackChain: null,
      headlessBackend: null,
      headlessModel: null,
      effort: "medium",
    });
    assert.equal(storedLegacyReviewRoutingStrategy(iso.dirs.brokerData), null);
  });
});

const CHAIN_CASES = [
  [
    "preset 1 (Claude CLI -> agy Claude -> agy Gemini)",
    [
      { provider: "claude", model: "opus", effort: "medium" },
      { provider: "agy", model: "claude-opus-5-5-medium", effort: null },
      { provider: "agy", model: "gemini-4-neon-high", effort: null },
    ],
  ],
  [
    "preset 2 (Codex -> agy Claude -> agy Gemini)",
    [
      { provider: "codex", model: "gpt-6.2-sol", effort: null },
      { provider: "agy", model: "claude-opus-5-5-medium", effort: null },
      { provider: "agy", model: "gemini-4-neon-high", effort: null },
    ],
  ],
  [
    "preset 3 (agy Gemini only)",
    [{ provider: "agy", model: "gemini-4-neon-high", effort: null }],
  ],
  [
    "Codex with each effort",
    ["low", "medium", "high", "xhigh", "max"].map((effort) => ({ provider: "codex", model: "gpt-6.2-sol", effort })),
  ],
  [
    "custom 5-step chain",
    [
      { provider: "claude", model: "opus", effort: "high" },
      { provider: "codex", model: "gpt-6.2-sol", effort: null },
      { provider: "agy", model: "claude-opus-5-5-medium", effort: null },
      { provider: "agy", model: "claude-sonnet-4-6", effort: null },
      { provider: "agy", model: "gemini-4-neon-high", effort: null },
    ],
  ],
];

for (const [label, chain] of CHAIN_CASES) {
  test(`onboarding --save persists ${label} for reviewRouting and planReview and round-trips through --get`, () => {
    withIso((iso) => {
      const saved = onbJson(iso, [
        "--save",
        JSON.stringify({
          reviewRouting: { strategy: "chain", fallbackChain: chain, effort: "medium" },
          planReview: { strategy: "chain", fallbackChain: chain, effort: "medium" },
        }),
      ]);
      assert.equal(saved.reviewRouting.strategy, "chain");
      assert.deepEqual(saved.reviewRouting.fallbackChain, chain);
      assert.equal(saved.planReview.strategy, "chain");
      assert.deepEqual(saved.planReview.fallbackChain, chain);
      assert.deepEqual(fs.readdirSync(iso.dirs.brokerData).filter((n) => n.endsWith(".tmp")), []);

      const reloaded = onbJson(iso, ["--get"]);
      assert.deepEqual(reloaded.reviewRouting.fallbackChain, chain);
      assert.deepEqual(reloaded.planReview.fallbackChain, chain);
      assert.equal(storedLegacyReviewRoutingStrategy(iso.dirs.brokerData), null);
    });
  });
}

const REJECTED_CHAIN_CASES = [
  ["reviewRouting strategy chain with null fallbackChain", { reviewRouting: { strategy: "chain", fallbackChain: null } }, /reviewRouting\.fallbackChain/],
  ["reviewRouting strategy chain with empty fallbackChain", { reviewRouting: { strategy: "chain", fallbackChain: [] } }, /reviewRouting\.fallbackChain/],
  ["reviewRouting strategy chain with omitted fallbackChain", { reviewRouting: { strategy: "chain" } }, /reviewRouting\.fallbackChain/],
  ["planReview strategy chain with null fallbackChain", { planReview: { strategy: "chain", fallbackChain: null } }, /planReview\.fallbackChain/],
  ["planReview strategy chain with empty fallbackChain", { planReview: { strategy: "chain", fallbackChain: [] } }, /planReview\.fallbackChain/],
  ["planReview strategy chain with omitted fallbackChain", { planReview: { strategy: "chain" } }, /planReview\.fallbackChain/],
  [
    "planReview strategy disabled with non-null fallbackChain",
    { planReview: { strategy: "disabled", fallbackChain: [{ provider: "agy", model: "gemini-4-neon-high", effort: null }] } },
    /planReview\.fallbackChain/,
  ],
  [
    "planReview strategy native_subagent with non-null fallbackChain",
    { planReview: { strategy: "native_subagent", fallbackChain: [{ provider: "agy", model: "gemini-4-neon-high", effort: null }] } },
    /planReview\.fallbackChain/,
  ],
  [
    "fallbackChain with disallowed pro model",
    { reviewRouting: { strategy: "chain", fallbackChain: [{ provider: "agy", model: "pro", effort: null }] } },
    /disallowed/i,
  ],
  [
    "fallbackChain with disallowed Hydrogen model",
    { reviewRouting: { strategy: "chain", fallbackChain: [{ provider: "agy", model: "gemini-hydrogen-1", effort: null }] } },
    /disallowed/i,
  ],
  [
    "fallbackChain with disallowed Orchestrator model",
    { reviewRouting: { strategy: "chain", fallbackChain: [{ provider: "agy", model: "gemini-pro-orchestrator", effort: null }] } },
    /disallowed/i,
  ],
  [
    "fallbackChain with disallowed Helium model",
    { reviewRouting: { strategy: "chain", fallbackChain: [{ provider: "agy", model: "gemini-helium-high", effort: null }] } },
    /"gemini-helium-high" is disallowed/,
  ],
  [
    "planReview fallbackChain with disallowed Gemini Pro model",
    { planReview: { strategy: "chain", fallbackChain: [{ provider: "agy", model: "gemini-3-pro-high", effort: null }] } },
    /"gemini-3-pro-high" is disallowed/,
  ],
  [
    "fallbackChain with leading-dash model",
    { reviewRouting: { strategy: "chain", fallbackChain: [{ provider: "agy", model: "--flag", effort: null }] } },
    /fallbackChain\[0\]\.model/,
  ],
  [
    "fallbackChain with an unknown Codex effort",
    { reviewRouting: { strategy: "chain", fallbackChain: [{ provider: "codex", model: null, effort: "ultra" }] } },
    /fallbackChain\[0\]\.effort must be one of low, medium, high, xhigh, max/,
  ],
  [
    "fallbackChain exceeding 5 steps",
    {
      reviewRouting: {
        strategy: "chain",
        fallbackChain: Array.from({ length: 6 }, () => ({ provider: "agy", model: "gemini-4-neon-high", effort: null })),
      },
    },
    /between 1 and 5/,
  ],
  ["reviewRouting.headlessModel matching pro", { reviewRouting: { headlessModel: "pro" } }, /reviewRouting\.headlessModel/],
  ["reviewRouting.headlessModel matching Hydrogen", { reviewRouting: { headlessModel: "hydrogen-v2" } }, /reviewRouting\.headlessModel/],
  ["reviewRouting.headlessModel matching Orchestrator", { reviewRouting: { headlessModel: "gemini-pro-orchestrator" } }, /reviewRouting\.headlessModel/],
  ["reviewRouting.headlessModel leading dash", { reviewRouting: { headlessModel: "--flag" } }, /reviewRouting\.headlessModel/],
  ["planReview.headlessModel matching pro", { planReview: { headlessModel: "google/pro" } }, /planReview\.headlessModel/],
  ["planReview.headlessModel matching Hydrogen", { planReview: { headlessModel: "Hydrogen-1" } }, /planReview\.headlessModel/],
  ["planReview.headlessModel matching Orchestrator", { planReview: { headlessModel: "gemini-pro-orchestrator" } }, /planReview\.headlessModel/],
  ["planReview.headlessModel leading dash", { planReview: { headlessModel: "--flag" } }, /planReview\.headlessModel/],
  ["reviewRouting.effort invalid value", { reviewRouting: { effort: "turbo" } }, /reviewRouting\.effort/],
];

for (const [label, bad, pattern] of REJECTED_CHAIN_CASES) {
  test(`parseOnboardingInput and saveOnboardingState reject ${label} and leave disk untouched`, () => {
    withIso((iso) => {
      const file = writeOnboardingState(iso.dirs.brokerData);
      const before = fs.readFileSync(file, "utf8");
      assert.throws(() => parseOnboardingInput(JSON.stringify(bad)), pattern);
      assert.throws(() => saveOnboardingState(iso.dirs.brokerData, bad), pattern);
      assert.equal(fs.readFileSync(file, "utf8"), before);
    });
  });
}

test("saveOnboardingState clears stale planReview.fallbackChain when switching to disabled or native_subagent without specifying fallbackChain", () => {
  for (const nextStrategy of ["disabled", "native_subagent"]) {
    withIso((iso) => {
      const chain = [{ provider: "agy", model: "gemini-4-neon-high", effort: null }];
      const seeded = saveOnboardingState(iso.dirs.brokerData, {
        planReview: { strategy: "chain", fallbackChain: chain, effort: "medium" },
      });
      assert.deepEqual(seeded.planReview.fallbackChain, chain);

      const updated = saveOnboardingState(iso.dirs.brokerData, {
        planReview: { strategy: nextStrategy },
      });
      assert.equal(updated.planReview.strategy, nextStrategy);
      assert.equal(updated.planReview.fallbackChain, null);
      const onDisk = JSON.parse(fs.readFileSync(stateFile(iso), "utf8"));
      assert.equal(onDisk.planReview.fallbackChain, null);
    });
  }
});

test("legacy v1.5 onboarding files load cleanly and storedLegacyReviewRoutingStrategy detects only legacy strategies without valid fallbackChain", () => {
  for (const legacyStrategy of ["antigravity_first", "headless_always", "antigravity_gemini_only"]) {
    withIso((iso) => {
      writeOnboardingState(iso.dirs.brokerData, {
        reviewRouting: {
          strategy: legacyStrategy,
          headlessBackend: "codex",
          headlessModel: "gpt-6.2-sol",
          effort: "high",
        },
        planReview: {
          strategy: "native_first",
          headlessBackend: null,
          headlessModel: null,
          effort: "medium",
        },
      });
      const loaded = loadOnboardingState(iso.dirs.brokerData);
      assert.equal(loaded.reviewRouting.strategy, legacyStrategy);
      assert.equal(loaded.reviewRouting.fallbackChain, null);
      assert.equal(loaded.planReview.strategy, "native_subagent");
      assert.equal(storedLegacyReviewRoutingStrategy(iso.dirs.brokerData), legacyStrategy);
    });
  }

  withIso((iso) => {
    assert.equal(storedLegacyReviewRoutingStrategy(iso.dirs.brokerData), null);

    const writeRaw = (content) => {
      fs.mkdirSync(iso.dirs.brokerData, { recursive: true });
      fs.writeFileSync(stateFile(iso), content);
    };

    writeRaw("{ corrupt json");
    assert.equal(storedLegacyReviewRoutingStrategy(iso.dirs.brokerData), null);

    writeRaw("[]");
    assert.equal(storedLegacyReviewRoutingStrategy(iso.dirs.brokerData), null);

    writeRaw(
      JSON.stringify({
        version: 1,
        reviewRouting: {
          strategy: "chain",
          fallbackChain: [{ provider: "agy", model: "gemini-4-neon-high", effort: null }],
        },
      })
    );
    assert.equal(storedLegacyReviewRoutingStrategy(iso.dirs.brokerData), null);

    writeRaw(
      JSON.stringify({
        version: 1,
        reviewRouting: {
          strategy: "antigravity_first",
          fallbackChain: [{ provider: "agy", model: "gemini-4-neon-high", effort: null }],
        },
      })
    );
    assert.equal(storedLegacyReviewRoutingStrategy(iso.dirs.brokerData), null);
  });
});

test("loadOnboardingState drops a whole damaged fallbackChain on corrupt files without throwing", () => {
  withIso((iso) => {
    fs.mkdirSync(iso.dirs.brokerData, { recursive: true });
    fs.writeFileSync(
      stateFile(iso),
      JSON.stringify({
        version: 1,
        reviewRouting: {
          strategy: "chain",
          fallbackChain: [
            { provider: "agy", model: "gemini-4-neon-high", effort: null },
            { provider: "agy", model: "--flag", effort: null },
            { provider: "unknown", model: "x" },
            "not-an-object",
          ],
          headlessModel: "--flag",
          effort: "turbo",
        },
        planReview: {
          strategy: "chain",
          fallbackChain: [{ provider: "agy", model: "pro" }, 42],
        },
      })
    );
    const loaded = loadOnboardingState(iso.dirs.brokerData);
    assert.equal(loaded.reviewRouting.fallbackChain, null);
    assert.equal(loaded.reviewRouting.headlessModel, null);
    assert.equal(loaded.reviewRouting.effort, "medium");
    assert.equal(loaded.planReview.fallbackChain, null);
  });
});

for (const [section, other] of [
  ["reviewRouting", "planReview"],
  ["planReview", "reviewRouting"],
]) {
  test(`a stored ${section}.fallbackChain with a refused model is dropped with a warning and the other sections survive`, () => {
    withIso((iso) => {
      const neon = { provider: "agy", model: "gemini-4-neon-high", effort: null };
      const refused = { provider: "agy", model: "gemini-helium-high", effort: null };
      fs.mkdirSync(iso.dirs.brokerData, { recursive: true });
      const raw = JSON.stringify({
        version: 1,
        completed: true,
        memtrace: { enabled: true },
        [section]: { strategy: "chain", fallbackChain: [neon, refused], effort: "high" },
        [other]: { strategy: "chain", fallbackChain: [neon], effort: "low" },
      });
      fs.writeFileSync(stateFile(iso), raw);

      const { state, warnings } = loadOnboardingWithDiagnostics(iso.dirs.brokerData);
      assert.equal(state[section].strategy, "chain");
      assert.equal(state[section].fallbackChain, null);
      assert.equal(state[section].effort, "high");
      assert.deepEqual(state[other].fallbackChain, [neon]);
      assert.equal(state[other].effort, "low");
      assert.equal(state.completed, true);
      assert.deepEqual(state.memtrace, { enabled: true });
      assert.deepEqual(warnings, [
        {
          code: "disallowed_review_model",
          message: `${section}.fallbackChain model "gemini-helium-high" is disallowed for review; the stored chain is ignored until /ignis-onboarding is run`,
        },
      ]);

      assert.throws(
        () => saveOnboardingState(iso.dirs.brokerData, { memtrace: { enabled: false } }),
        new RegExp(`${section}\\.fallbackChain`)
      );
      assert.equal(fs.readFileSync(stateFile(iso), "utf8"), raw);
    });
  });
}

test("the refused model warning bounds and escapes the stored value", () => {
  withIso((iso) => {
    fs.mkdirSync(iso.dirs.brokerData, { recursive: true });
    const model = `gemini\n${"x".repeat(80)}`;
    fs.writeFileSync(
      stateFile(iso),
      JSON.stringify({ version: 1, reviewRouting: { strategy: "chain", fallbackChain: [{ provider: "agy", model }] } })
    );
    const { warnings } = loadOnboardingWithDiagnostics(iso.dirs.brokerData);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0].message, /model "gemini\\nx{57}\.\.\." is disallowed/);
  });
});

const NEON_STEP = { provider: "agy", model: "gemini-4-neon-high", effort: null };
const UNCONFIGURED = { mode: "unconfigured", steps: [], isLegacy: false };

function writeRawState(iso, text) {
  fs.mkdirSync(iso.dirs.brokerData, { recursive: true });
  fs.writeFileSync(stateFile(iso), text);
}

function loadRaw(iso, sections) {
  writeRawState(iso, JSON.stringify({ version: 1, completed: true, memtrace: { enabled: true }, ...sections }));
  const diag = loadOnboardingWithDiagnostics(iso.dirs.brokerData);
  assert.equal(diag.state.completed, true);
  assert.deepEqual(diag.state.memtrace, { enabled: true });
  return diag;
}

const RESET_HINT = '; correct the file, or run "ignis-broker onboarding --reset" to discard every saved choice';

function assertSaveRefused(iso, warnings) {
  const before = fs.readFileSync(stateFile(iso), "utf8");
  const res = onb(iso, ["--save", JSON.stringify({ memtrace: { enabled: false } })]);
  assert.notEqual(res.status, 0);
  assert.ok(res.stderr.includes(`not saved: ${warnings[0].message}`), res.stderr);
  assert.equal(fs.readFileSync(stateFile(iso), "utf8"), before);
}

for (const text of ["null", "[]", '["s3cret-marker"]', '"s3cret-marker"', "5"]) {
  test(`an onboarding.json that holds ${text} is refused as not a JSON object without quoting it`, () => {
    withIso((iso) => {
      writeRawState(iso, text);
      for (const load of [loadOnboardingWithDiagnostics, loadOnboardingState]) {
        assert.throws(() => load(iso.dirs.brokerData), { message: `onboarding.json must be a JSON object${RESET_HINT}` });
      }
    });
  });
}

test("a data folder that is a file counts as no stored onboarding", () => {
  const iso = isolatedEnv();
  try {
    const dataFile = path.join(iso.dirs.root, "data-as-file");
    fs.writeFileSync(dataFile, "");
    const missing = loadOnboardingWithDiagnostics(path.join(iso.dirs.root, "absent"));
    assert.deepEqual(loadOnboardingWithDiagnostics(dataFile), missing);
  } finally {
    iso.cleanup();
  }
});

test("an onboarding.json with invalid JSON is reported by position without quoting it", () => {
  for (const [text, where] of [
    ["s3cret-marker {not json", "line 1, column 1"],
    ['{\n  "tracker": s3cret-marker\n}', "line 2, column 14"],
    ['{ "s3cret-marker": "s3cret-marker"', "line 1, column 35"],
  ]) {
    withIso((iso) => {
      writeRawState(iso, text);
      assert.throws(() => loadOnboardingWithDiagnostics(iso.dirs.brokerData), {
        message: `invalid onboarding.json JSON: invalid JSON at ${where}${RESET_HINT}`,
      });
    });
  }
});

for (const value of [5, null, [], "x"]) {
  const label = JSON.stringify(value);

  test(`a stored reviewRouting of ${label} leaves Phase 4 unconfigured with one warning`, () => {
    withIso((iso) => {
      const { state, warnings } = loadRaw(iso, {
        reviewRouting: value,
        planReview: { strategy: "chain", fallbackChain: [NEON_STEP] },
      });
      assert.deepEqual(resolveEffectiveChain(state.reviewRouting, { phase: "phase4" }), UNCONFIGURED);
      assert.deepEqual(state.planReview.fallbackChain, [NEON_STEP]);
      assert.deepEqual(warnings, [
        {
          code: "invalid_review_routing",
          message: "reviewRouting is not an object; Phase 4 review is unconfigured until /ignis-onboarding is run",
        },
      ]);
      assertSaveRefused(iso, warnings);
    });
  });

  test(`a stored planReview of ${label} disables Phase 0 with one warning`, () => {
    withIso((iso) => {
      const { state, warnings } = loadRaw(iso, {
        planReview: value,
        reviewRouting: { strategy: "chain", fallbackChain: [NEON_STEP] },
      });
      assert.deepEqual(state.planReview, defaultOnboardingState().planReview);
      assert.deepEqual(state.reviewRouting.fallbackChain, [NEON_STEP]);
      assert.deepEqual(warnings, [
        {
          code: "invalid_plan_review",
          message: "planReview is not an object; Phase 0 review is disabled until /ignis-onboarding is run",
        },
      ]);
    });
  });
}

const DAMAGED_CHAIN_CASES = [
  ["an unknown provider", [NEON_STEP, { provider: "cluade" }, NEON_STEP], "[1].provider must be one of claude, codex, agy, deepseek, openrouter, opencode, commandcode, anthropic"],
  ["agy without a model", [{ provider: "agy" }, NEON_STEP], "[0].model must be a non-empty model slug"],
  ["a step that is not an object", [NEON_STEP, NEON_STEP, "s3cret-marker"], "[2] must be a plain object"],
  [
    "an effort that is not allowed",
    [NEON_STEP, { provider: "claude", effort: "turbo" }],
    "[1].effort must be one of low, medium, high, xhigh, max",
  ],
  ["more than 5 steps", Array(6).fill(NEON_STEP), " must contain between 1 and 5 steps"],
  ["a value that is not a list", "s3cret-marker", " must be an array"],
];
const EMPTY_CHAIN_CASE = ["an empty list", [], " must contain between 1 and 5 steps"];

for (const [section, phase, strategy, cases] of [
  ["reviewRouting", "phase4", "chain", [...DAMAGED_CHAIN_CASES, EMPTY_CHAIN_CASE]],
  ["reviewRouting", "phase4", "antigravity_gemini_only", DAMAGED_CHAIN_CASES],
  ["reviewRouting", "phase4", "antigravity_first", DAMAGED_CHAIN_CASES],
  ["reviewRouting", "phase4", "headless_always", DAMAGED_CHAIN_CASES],
  ["planReview", "phase0", "chain", [...DAMAGED_CHAIN_CASES, EMPTY_CHAIN_CASE]],
  ["planReview", "phase0", "headless_always", DAMAGED_CHAIN_CASES],
]) {
  test(`a stored ${section} with strategy ${strategy} and a damaged chain is unconfigured, warns once and refuses a partial save`, () => {
    for (const [label, fallbackChain, reason] of cases) {
      withIso((iso) => {
        const diag = loadRaw(iso, { [section]: { strategy, fallbackChain, headlessBackend: "codex" } });
        assert.deepEqual(resolveEffectiveChain(diag.state[section], { phase }), UNCONFIGURED, label);
        assert.equal(diag.state[section].strategy, "chain", label);
        assert.equal(diag.state[section].fallbackChain, null, label);
        assert.deepEqual(
          diag.warnings,
          [
            {
              code: "invalid_review_chain",
              message: `invalid stored chain: "${section}.fallbackChain${reason}"; it is ignored until /ignis-onboarding is run`,
            },
          ],
          label
        );
        assert.equal(diag.legacyReviewRoutingStrategy, null, label);
        assertSaveRefused(iso, diag.warnings);
      });
    }
  });
}

test("a refused model in the chain of a legacy strategy is unconfigured, warns once and drops the legacy notice", () => {
  const refused = { provider: "agy", model: "gemini-helium-high" };
  for (const [section, phase, strategy] of [
    ["reviewRouting", "phase4", "antigravity_first"],
    ["planReview", "phase0", "headless_always"],
  ]) {
    withIso((iso) => {
      const diag = loadRaw(iso, { [section]: { strategy, fallbackChain: [refused], headlessBackend: "codex" } });
      assert.deepEqual(resolveEffectiveChain(diag.state[section], { phase }), UNCONFIGURED, section);
      assert.deepEqual(diag.warnings.map((w) => w.code), ["disallowed_review_model"]);
      assert.equal(diag.legacyReviewRoutingStrategy, null);
      assertSaveRefused(iso, diag.warnings);
    });
  }
});

test("the damaged chain warning bounds and escapes a stored property name", () => {
  withIso((iso) => {
    const { warnings } = loadRaw(iso, {
      reviewRouting: { strategy: "chain", fallbackChain: [{ ...NEON_STEP, [`bad\n${"x".repeat(500)}`]: 1 }] },
    });
    assert.equal(warnings.length, 1);
    assert.match(
      warnings[0].message,
      /^invalid stored chain: "reviewRouting\.fallbackChain\[0\]\.bad\\nx+\.\.\."; it is ignored until \/ignis-onboarding is run$/
    );
    assert.ok(warnings[0].message.length < 260, warnings[0].message);
  });
});

test("a file without review sections or with a legacy strategy without a chain loads as before and does not warn", () => {
  const defaultChain = { mode: "chain", steps: [NEON_STEP], isLegacy: false };
  for (const [sections, expected, legacy] of [
    [{}, defaultChain, null],
    [{ reviewRouting: {} }, defaultChain, null],
    ...[undefined, null, []].map((fallbackChain) => [
      { reviewRouting: { strategy: "antigravity_gemini_only", fallbackChain } },
      { ...defaultChain, isLegacy: true },
      "antigravity_gemini_only",
    ]),
  ]) {
    withIso((iso) => {
      const diag = loadRaw(iso, sections);
      assert.deepEqual(resolveEffectiveChain(diag.state.reviewRouting, { phase: "phase4" }), expected);
      assert.equal(diag.state.planReview.strategy, "disabled");
      assert.deepEqual(diag.warnings, []);
      assert.equal(diag.legacyReviewRoutingStrategy, legacy);
    });
  }
  withIso((iso) => {
    writeRawState(iso, "{}");
    const diag = loadOnboardingWithDiagnostics(iso.dirs.brokerData);
    assert.deepEqual(diag.state, defaultOnboardingState());
    assert.deepEqual(diag.warnings, []);
  });
});

test("a planReview strategy that runs no chain ignores a damaged fallbackChain without a warning", () => {
  for (const strategy of ["disabled", "native_subagent"]) {
    withIso((iso) => {
      const { state, warnings } = loadRaw(iso, { planReview: { strategy, fallbackChain: [{ provider: "cluade" }] } });
      assert.equal(state.planReview.strategy, strategy);
      assert.deepEqual(warnings, []);
    });
  }
});

test("a refused save names the damaged stored section, or the bad value when the patch holds it", () => {
  const damaged = { strategy: "chain", fallbackChain: [{ provider: "cluade" }, NEON_STEP] };
  const storedReason = (section) => new RegExp(`^Error: not saved: invalid stored chain: "${section}\\.fallbackChain\\[0\\]\\.provider must be`);
  for (const [stored, patch, expected] of [
    [{ reviewRouting: damaged }, { reviewRouting: { effort: "high" } }, storedReason("reviewRouting")],
    [{ planReview: damaged }, { reviewRouting: { effort: "high" } }, storedReason("planReview")],
    [{ reviewRouting: damaged, planReview: damaged }, { memtrace: { enabled: false } }, storedReason("reviewRouting")],
    [
      { reviewRouting: damaged, planReview: damaged },
      { reviewRouting: { strategy: "chain", fallbackChain: [NEON_STEP] } },
      storedReason("planReview"),
    ],
    [{ reviewRouting: damaged }, { reviewRouting: { fallbackChain: null } }, /^Error: reviewRouting\.fallbackChain must be an array$/],
    [
      { reviewRouting: damaged },
      { reviewRouting: { fallbackChain: [NEON_STEP, { provider: "other" }] } },
      /^Error: reviewRouting\.fallbackChain\[1\]\.provider must be/,
    ],
    [{ planReview: damaged }, { reviewRouting: { strategy: "bogus" } }, /^Error: invalid reviewRouting\.strategy: bogus$/],
    [
      { reviewRouting: { strategy: "chain", fallbackChain: null } },
      { memtrace: { enabled: false } },
      /^Error: reviewRouting\.fallbackChain must be an array$/,
    ],
    [
      { planReview: { strategy: "bogus" } },
      { planReview: { strategy: "chain" } },
      /^Error: planReview\.fallbackChain must be an array$/,
    ],
  ]) {
    withIso((iso) => {
      loadRaw(iso, stored);
      const before = fs.readFileSync(stateFile(iso), "utf8");
      assert.throws(() => saveOnboardingState(iso.dirs.brokerData, patch), expected);
      assert.equal(fs.readFileSync(stateFile(iso), "utf8"), before);
    });
  }
});

test("an invalid stored tracker.kind is bounded and escaped in the load error", () => {
  const kind = `bad\n${"x".repeat(500)}`;
  for (const sections of [{ tracker: { kind } }, { trackers: [{ kind }] }]) {
    withIso((iso) => {
      writeRawState(iso, JSON.stringify(sections));
      assert.throws(() => loadOnboardingState(iso.dirs.brokerData), {
        message: `invalid tracker.kind: "bad\\n${"x".repeat(60)}..."`,
      });
    });
  }
});

test("a save that replaces a damaged reviewRouting with a valid chain works", () => {
  for (const damaged of [5, { strategy: "chain", fallbackChain: [{ provider: "cluade" }] }]) {
    withIso((iso) => {
      loadRaw(iso, { reviewRouting: damaged });
      const saved = onbJson(iso, [
        "--save",
        JSON.stringify({ reviewRouting: { strategy: "chain", fallbackChain: [NEON_STEP] } }),
      ]);
      assert.deepEqual(saved.reviewRouting.fallbackChain, [NEON_STEP]);
      assert.deepEqual(saved.memtrace, { enabled: true });
      const diag = loadOnboardingWithDiagnostics(iso.dirs.brokerData);
      assert.deepEqual(diag.warnings, []);
      assert.equal(resolveEffectiveChain(diag.state.reviewRouting, { phase: "phase4" }).mode, "chain");
    });
  }
});

test("onboarding --save reports the Carbon notice once and never stores it", () => {
  const carbon = [{ provider: "agy", model: "gemini-4-carbon-high", effort: null }];
  const neon = [{ provider: "agy", model: "gemini-4-neon-high", effort: null }];
  for (const [reviewChain, planChain] of [
    [carbon, neon],
    [neon, carbon],
    [carbon, carbon],
  ]) {
    withIso((iso) => {
      const { notices, ...state } = onbJson(iso, [
        "--save",
        JSON.stringify({
          reviewRouting: { strategy: "chain", fallbackChain: reviewChain },
          planReview: { strategy: "chain", fallbackChain: planChain },
        }),
      ]);
      assert.equal(Array.isArray(notices), true);
      assert.equal(notices.length, 1);
      assert.match(notices[0], /^Gemini Carbon reviews about as well as Neon/);
      assert.deepEqual(state.reviewRouting.fallbackChain, reviewChain);
      assert.deepEqual(state.planReview.fallbackChain, planChain);
      assert.deepEqual(JSON.parse(fs.readFileSync(stateFile(iso), "utf8")), state);
    });
  }
});

test("onboarding --save without a Carbon step has no notices key", () => {
  withIso((iso) => {
    const saved = onbJson(iso, ["--save", JSON.stringify({ memtrace: { enabled: true } })]);
    assert.equal(Object.hasOwn(saved, "notices"), false);
  });
});

function writeFakeAgyShim(dir, { exitCode = 0, lines = [], delayMs = 0 } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const body = [
    `const lines = ${JSON.stringify(lines)};`,
    "setTimeout(() => {",
    '  for (const l of lines) process.stdout.write(l + "\\n");',
    `  process.exitCode = ${exitCode};`,
    `}, ${delayMs});`,
    "",
  ].join("\n");
  if (process.platform === "win32") {
    const file = path.join(dir, "fake-agy.cmd");
    const script = path.join(dir, "fake-agy.mjs");
    fs.writeFileSync(script, body);
    fs.writeFileSync(file, `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`);
    return file;
  }
  const file = path.join(dir, "fake-agy");
  fs.writeFileSync(file, `#!/usr/bin/env node\n${body}`);
  fs.chmodSync(file, 0o755);
  return file;
}

test("onboarding --probe populates agy models via IGNIS_AGY_CMD and filters Hydrogen and Orchestrator", () => {
  withIso((iso) => {
    const shim = writeFakeAgyShim(path.join(iso.dirs.root, "agy-ok"), {
      exitCode: 0,
      lines: [
        "claude-opus-5-5-medium\tClaude Opus 5.5 Medium",
        "gemini-4-neon-high\tGemini 4 Neon High",
        "gemini-hydrogen-1\tGemini Hydrogen",
        "gemini-pro-orchestrator\tGemini Pro Orchestrator",
        "gemini-4-carbon-high\tGemini 4 Carbon High",
        "gemini-helium-high\tGemini Helium High",
        "gpt-5.4\tGPT 5.4",
      ],
    });
    const mcpPath = writeMcpConfig(iso, {});
    const probed = cliJson(iso, ["onboarding", "--probe", "--from", mcpPath], {
      env: { ...iso.env, IGNIS_AGY_CMD: shim },
    });
    assert.deepEqual(probed.agy, {
      cliAvailable: true,
      available: true,
      claudeModels: ["claude-opus-5-5-medium"],
      geminiNeonModels: ["gemini-4-neon-high"],
      geminiCarbonModels: ["gemini-4-carbon-high"],
      geminiHeliumModels: ["gemini-helium-high"],
      otherModels: ["gpt-5.4"],
      allModels: ["claude-opus-5-5-medium", "gemini-4-neon-high", "gemini-4-carbon-high", "gpt-5.4"],
      error: null,
      reviewNotice: null,
      workerNotice: null,
    });
  });
});

test("onboarding --probe reports agy cliAvailable true and available false when agy models exits non-zero", () => {
  withIso((iso) => {
    const shim = writeFakeAgyShim(path.join(iso.dirs.root, "agy-fail"), {
      exitCode: 1,
      lines: ["claude-opus-5-5-medium\tClaude Opus 5.5 Medium"],
    });
    const mcpPath = writeMcpConfig(iso, {});
    const probed = cliJson(iso, ["onboarding", "--probe", "--from", mcpPath], {
      env: { ...iso.env, IGNIS_AGY_CMD: shim },
    });
    assert.deepEqual(probed.agy, {
      cliAvailable: true,
      available: false,
      claudeModels: [],
      geminiNeonModels: [],
      geminiCarbonModels: [],
      geminiHeliumModels: [],
      otherModels: [],
      allModels: [],
      error: "agy models exited with code 1",
      reviewNotice: null,
      workerNotice: null,
    });
  });
});

test("onboarding --probe reports agy cliAvailable false and available false when agy is missing without throwing", () => {
  withIso((iso) => {
    const emptyBin = path.join(iso.dirs.root, "empty-bin-agy-probe");
    fs.mkdirSync(emptyBin);
    const mcpPath = writeMcpConfig(iso, {});
    const probed = cliJson(iso, ["onboarding", "--probe", "--from", mcpPath], {
      env: { ...iso.env, PATH: emptyBin },
    });
    assert.deepEqual(probed.agy, {
      cliAvailable: false,
      available: false,
      claudeModels: [],
      geminiNeonModels: [],
      geminiCarbonModels: [],
      geminiHeliumModels: [],
      otherModels: [],
      allModels: [],
      error: null,
      reviewNotice: null,
      workerNotice: null,
    });

    const prev = process.env.IGNIS_AGY_CMD;
    process.env.IGNIS_AGY_CMD = path.join(iso.dirs.root, "does-not-exist-agy");
    try {
      assert.deepEqual(probeAgyModels(), {
        cliAvailable: false,
        available: false,
        claudeModels: [],
        geminiNeonModels: [],
        geminiCarbonModels: [],
        geminiHeliumModels: [],
        otherModels: [],
        allModels: [],
        error: null,
      });
    } finally {
      if (prev === undefined) delete process.env.IGNIS_AGY_CMD;
      else process.env.IGNIS_AGY_CMD = prev;
    }
  });
});

function probeAgyWith(shimOptions) {
  return withIso((iso) => {
    const shim = writeFakeAgyShim(path.join(iso.dirs.root, "agy-shim"), shimOptions);
    const mcpPath = writeMcpConfig(iso, {});
    return cliJson(iso, ["onboarding", "--probe", "--from", mcpPath], { env: { ...iso.env, IGNIS_AGY_CMD: shim } }).agy;
  });
}

test("onboarding --probe waits for an `agy models` that answers after 3.5 s", () => {
  const agy = probeAgyWith({ lines: ["gemini-4-neon-high\tGemini 4 Neon High"], delayMs: 3500 });
  assert.equal(agy.available, true);
  assert.deepEqual(agy.allModels, ["gemini-4-neon-high"]);
  assert.equal(agy.error, null);
});

test("probeAgyModels reports a timeout as the reason the list is missing", () => {
  withIso((iso) => {
    const shim = writeFakeAgyShim(path.join(iso.dirs.root, "agy-slow"), { lines: ["gemini-4-neon-high"], delayMs: 1500 });
    const prev = process.env.IGNIS_AGY_CMD;
    process.env.IGNIS_AGY_CMD = shim;
    try {
      const agy = probeAgyModels({ timeoutMs: 200 });
      assert.equal(agy.cliAvailable, true);
      assert.equal(agy.available, false);
      assert.equal(agy.error, "agy models timed out after 200 ms");
    } finally {
      if (prev === undefined) delete process.env.IGNIS_AGY_CMD;
      else process.env.IGNIS_AGY_CMD = prev;
    }
  });
});

function probeAgyFile(content, mode) {
  return withIso((iso) => {
    const file = path.join(iso.dirs.root, "agy.exe");
    fs.writeFileSync(file, content, { mode });
    const mcpPath = writeMcpConfig(iso, {});
    return cliJson(iso, ["onboarding", "--probe", "--from", mcpPath], { env: { ...iso.env, IGNIS_AGY_CMD: file } }).agy;
  });
}

test("onboarding --probe reports why an agy CLI file that exists cannot start", () => {
  const agy = probeAgyFile("not a program\n", 0o644);
  assert.equal(agy.cliAvailable, true);
  assert.equal(agy.available, false);
  assert.match(agy.error, /^agy models failed: "spawnSync .+"$/);
});

test("onboarding --probe reports the signal that stopped `agy models`", { skip: process.platform === "win32" && "POSIX signals only" }, () => {
  const agy = probeAgyFile("#!/bin/sh\nkill -9 $$\n", 0o755);
  assert.equal(agy.available, false);
  assert.equal(agy.error, "agy models was stopped by SIGKILL");
});

const NO_GEMINI_REVIEWER =
  "This account lists no Gemini reviewer (Neon or Carbon), so the default review chain (agy/gemini-4-neon-high) cannot run on it. The review needs a Claude or Codex step.";
const REFUSED_GEMINI_LINES = [
  "gemini-4-helium-high\tGemini 4 Helium High",
  "gemini-4-hydrogen-high\tGemini 4 Hydrogen High",
  "gpt-oss-120b\tGPT-OSS 120B",
];

for (const [label, options, expected] of [
  ["only Helium, Hydrogen and GPT-OSS", { lines: REFUSED_GEMINI_LINES }, NO_GEMINI_REVIEWER],
  ["a Neon model", { lines: [...REFUSED_GEMINI_LINES, "gemini-4-neon-low\tGemini 4 Neon Low"] }, null],
  ["a Carbon model", { lines: [...REFUSED_GEMINI_LINES, "gemini-4-carbon-high\tGemini 4 Carbon High"] }, null],
  ["no Gemini reviewer in a failed probe", { lines: REFUSED_GEMINI_LINES, exitCode: 1 }, null],
]) {
  test(`onboarding --probe sets reviewNotice for ${label}`, () => {
    assert.equal(probeAgyWith(options).reviewNotice, expected);
  });
}

const NO_HELIUM_WORKER =
  "This account lists no Gemini Helium model, so coding workers use the fallback model gemini-4-neon-medium.";
const NEON_LINE = "gemini-4-neon-medium\tGemini Neon (Medium)";
const HELIUM_LINE = "gemini-helium-medium\tGemini Helium (Medium)";

for (const [label, options, expected] of [
  ["a list without Helium", { lines: [NEON_LINE, "gemini-4-hydrogen-low\tGemini Hydrogen (Low)"] }, NO_HELIUM_WORKER],
  ["a list with Helium", { lines: [NEON_LINE, HELIUM_LINE] }, null],
  ["a list that failed with an exit code", { lines: [NEON_LINE], exitCode: 1 }, null],
]) {
  test(`onboarding --probe sets workerNotice for ${label}`, () => {
    assert.equal(probeAgyWith(options).workerNotice, expected);
  });
}

test("probeEnvironment gives no workerNotice when `agy models` times out", (t) => {
  withIso((iso) => {
    const shim = writeFakeAgyShim(path.join(iso.dirs.root, "agy-timeout"), { lines: [NEON_LINE] });
    const prev = process.env.IGNIS_AGY_CMD;
    process.env.IGNIS_AGY_CMD = shim;
    const original = childProcess.spawnSync;
    t.mock.method(childProcess, "spawnSync", (command, args, options) =>
      options?.timeout === 15_000
        ? { error: Object.assign(new Error("timed out"), { code: "ETIMEDOUT" }), status: null, signal: "SIGTERM", stdout: "" }
        : original(command, args, options)
    );
    syncBuiltinESMExports();
    try {
      const { agy } = probeEnvironment(iso.dirs.brokerHome, iso.dirs.brokerData, path.join(iso.dirs.root, "none.json"), iso.dirs.codexHome);
      assert.equal(agy.error, "agy models timed out after 15000 ms");
      assert.equal(agy.workerNotice, null);
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
      if (prev === undefined) delete process.env.IGNIS_AGY_CMD;
      else process.env.IGNIS_AGY_CMD = prev;
    }
  });
});

test("loadOnboardingWithDiagnostics degrades unknown reviewRouting.strategy fail-closed, preserves other sections, and emits structured warning", () => {
  withIso((iso) => {
    fs.mkdirSync(iso.dirs.brokerData, { recursive: true });
    fs.writeFileSync(
      stateFile(iso),
      JSON.stringify({
        version: 1,
        completed: true,
        memtrace: { enabled: true },
        planReview: {
          strategy: "native_subagent",
          fallbackChain: null,
          headlessBackend: null,
          headlessModel: null,
          effort: "high",
        },
        reviewRouting: {
          strategy: "unsupported_mode",
          fallbackChain: [{ provider: "agy", model: "gemini-4-neon-high", effort: null }],
          headlessBackend: "codex",
          headlessModel: "gpt-6.2-sol",
          effort: "high",
        },
      })
    );
    const diag = loadOnboardingWithDiagnostics(iso.dirs.brokerData);
    assert.equal(diag.state.completed, true);
    assert.deepEqual(diag.state.memtrace, { enabled: true });
    assert.deepEqual(diag.state.planReview, {
      strategy: "native_subagent",
      fallbackChain: null,
      headlessBackend: null,
      headlessModel: null,
      effort: "high",
    });
    assert.deepEqual(diag.state.reviewRouting, {
      strategy: "chain",
      fallbackChain: null,
      headlessBackend: null,
      headlessModel: null,
      effort: "medium",
    });
    assert.equal(resolveEffectiveChain(diag.state.reviewRouting, { phase: "phase4" }).mode, "unconfigured");
    assert.deepEqual(diag.warnings, [
      {
        code: "unknown_review_routing_strategy",
        message: 'unknown reviewRouting.strategy "unsupported_mode" ignored; Phase 4 review is unconfigured until /ignis-onboarding is run',
      },
    ]);
    assert.equal(diag.legacyPlanReviewStrategy, null);
    assert.equal(diag.legacyReviewRoutingStrategy, null);

    const stateOnly = loadOnboardingState(iso.dirs.brokerData);
    assert.deepEqual(stateOnly, diag.state);
    assert.deepEqual(Object.keys(stateOnly).sort(), Object.keys(defaultOnboardingState()).sort());
  });
});

test("saveOnboardingState throws and leaves disk bytes untouched on partial save over unknown stored reviewRouting.strategy", () => {
  withIso((iso) => {
    fs.mkdirSync(iso.dirs.brokerData, { recursive: true });
    const raw = JSON.stringify({
      version: 1,
      completed: true,
      memtrace: { enabled: false },
      reviewRouting: {
        strategy: "unsupported_mode",
        headlessBackend: "codex",
        effort: "high",
      },
    });
    fs.writeFileSync(stateFile(iso), raw);
    assert.throws(
      () => saveOnboardingState(iso.dirs.brokerData, { memtrace: { enabled: true } }),
      /^Error: not saved: unknown reviewRouting\.strategy "unsupported_mode" ignored; .+\/ignis-onboarding is run$/
    );
    assert.equal(fs.readFileSync(stateFile(iso), "utf8"), raw);
  });
});

test("loadOnboardingWithDiagnostics degrades unknown planReview.strategy with boundedEcho warning and preserves reviewRouting", () => {
  withIso((iso) => {
    fs.mkdirSync(iso.dirs.brokerData, { recursive: true });
    const longStrategy = `bad\n${"x".repeat(80)}`;
    fs.writeFileSync(
      stateFile(iso),
      `\uFEFF${JSON.stringify({
        version: 1,
        completed: true,
        memtrace: { enabled: true },
        planReview: {
          strategy: longStrategy,
          headlessBackend: "claude",
          headlessModel: "claude-opus-4-6",
          effort: "xhigh",
        },
        reviewRouting: {
          strategy: "chain",
          fallbackChain: [{ provider: "agy", model: "gemini-4-neon-high", effort: null }],
          effort: "high",
        },
      })}`
    );
    const diag = loadOnboardingWithDiagnostics(iso.dirs.brokerData);
    assert.deepEqual(diag.state.planReview, {
      strategy: "disabled",
      fallbackChain: null,
      headlessBackend: null,
      headlessModel: null,
      effort: "medium",
    });
    assert.deepEqual(diag.state.reviewRouting.fallbackChain, [
      { provider: "agy", model: "gemini-4-neon-high", effort: null },
    ]);
    assert.deepEqual(diag.state.memtrace, { enabled: true });
    assert.equal(diag.warnings.length, 1);
    assert.equal(diag.warnings[0].code, "unknown_plan_review_strategy");
    assert.match(diag.warnings[0].message, /^unknown planReview\.strategy "bad\\nx{60}\.\.\." replaced with disabled$/);
  });
});

test("loadOnboardingWithDiagnostics never warns on legacy reviewRouting or legacy native_first planReview strategies", () => {
  for (const legacyStrategy of ["antigravity_first", "headless_always", "antigravity_gemini_only"]) {
    withIso((iso) => {
      writeOnboardingState(iso.dirs.brokerData, {
        reviewRouting: {
          strategy: legacyStrategy,
          headlessBackend: "codex",
          headlessModel: "gpt-6.2-sol",
          effort: "high",
        },
        planReview: {
          strategy: "native_first",
          headlessBackend: null,
          headlessModel: null,
          effort: "medium",
        },
      });
      const diag = loadOnboardingWithDiagnostics(iso.dirs.brokerData);
      assert.deepEqual(diag.warnings, []);
      assert.equal(diag.legacyReviewRoutingStrategy, legacyStrategy);
      assert.equal(diag.legacyPlanReviewStrategy, "native_first");
      assert.equal(diag.state.planReview.strategy, "native_subagent");
    });
  }
});

test("loadOnboardingWithDiagnostics reads onboarding.json at most once and returns clean defaults when missing", () => {
  withIso((iso) => {
    const missing = loadOnboardingWithDiagnostics(iso.dirs.brokerData);
    assert.deepEqual(missing.state, defaultOnboardingState());
    assert.deepEqual(missing.warnings, []);
    assert.equal(missing.legacyPlanReviewStrategy, null);
    assert.equal(missing.legacyReviewRoutingStrategy, null);

    writeOnboardingState(iso.dirs.brokerData, {
      reviewRouting: { strategy: "antigravity_first", headlessBackend: "codex", effort: "high" },
      planReview: { strategy: "native_first", effort: "medium" },
    });
    const target = stateFile(iso);
    const origReadFileSync = fs.readFileSync;
    let reads = 0;
    fs.readFileSync = function (...args) {
      if (typeof args[0] === "string" && path.resolve(args[0]) === path.resolve(target)) {
        reads += 1;
      }
      return origReadFileSync.apply(this, args);
    };
    try {
      const diag = loadOnboardingWithDiagnostics(iso.dirs.brokerData);
      assert.equal(reads, 1);
      assert.equal(diag.legacyReviewRoutingStrategy, "antigravity_first");
      assert.equal(diag.legacyPlanReviewStrategy, "native_first");
    } finally {
      fs.readFileSync = origReadFileSync;
    }
  });
});

test("onboarding --get surfaces warnings for unknown planReview or reviewRouting strategies and omits warnings when clean", () => {
  withIso((iso) => {
    const clean = onbJson(iso, ["--get"]);
    assert.equal(Object.hasOwn(clean, "warnings"), false);

    fs.mkdirSync(iso.dirs.brokerData, { recursive: true });
    fs.writeFileSync(
      stateFile(iso),
      JSON.stringify({
        version: 1,
        completed: true,
        planReview: { strategy: "mystery_plan" },
        reviewRouting: { strategy: "mystery_review" },
      })
    );
    const warned = onbJson(iso, ["--get"]);
    assert.ok(Array.isArray(warned.warnings));
    assert.equal(warned.warnings.length, 2);
    assert.ok(warned.warnings.some((m) => /reviewRouting\.strategy/.test(m)));
    assert.ok(warned.warnings.some((m) => /planReview\.strategy/.test(m)));
  });
});

const KNOWN_REVIEW_KEYS = "known keys: strategy, fallbackChain, headlessBackend, headlessModel, effort";
const UNCONFIGURED_UNTIL = "the review is unconfigured until /ignis-onboarding is run";

for (const [label, section, damaged, field, expected] of [
  [
    "a headlessModel that is no slug, with headless_always",
    "reviewRouting",
    { strategy: "headless_always", headlessBackend: "claude", headlessModel: "gpt 5" },
    "headlessModel",
    'invalid reviewRouting.headlessModel "gpt 5" ignored; opus is used',
  ],
  [
    "a headlessModel that is no slug, with codex",
    "reviewRouting",
    { strategy: "antigravity_first", headlessBackend: "codex", headlessModel: "gpt 5" },
    "headlessModel",
    'invalid reviewRouting.headlessModel "gpt 5" ignored; codex uses its own default model',
  ],
  [
    "a refused headlessModel, with headless_always",
    "planReview",
    { strategy: "headless_always", headlessBackend: "claude", headlessModel: "gemini-helium-high" },
    "headlessModel",
    'invalid planReview.headlessModel "gemini-helium-high" ignored; opus is used',
  ],
  [
    "a misspelled headlessBackend, with antigravity_first",
    "reviewRouting",
    { strategy: "antigravity_first", headlessBackend: "cluade" },
    "headlessBackend",
    'invalid reviewRouting.headlessBackend "cluade" ignored; the external review step is dropped',
  ],
  ...["reviewRouting", "planReview"].map((section) => [
    "a misspelled headlessBackend, with headless_always",
    section,
    { strategy: "headless_always", headlessBackend: "cluade" },
    "headlessBackend",
    `invalid ${section}.headlessBackend "cluade" ignored; ${UNCONFIGURED_UNTIL}`,
  ]),
  ...["reviewRouting", "planReview"].flatMap((section) => [
    [
      "a misspelled effort, without a strategy",
      section,
      { effort: "hgih" },
      "effort",
      `invalid ${section}.effort "hgih" ignored; it loads as medium`,
    ],
    [
      "a misspelled effort, with a valid chain",
      section,
      { strategy: "chain", fallbackChain: [NEON_STEP], effort: "hgih" },
      "effort",
      `invalid ${section}.effort "hgih" ignored; it loads as medium`,
    ],
    [
      "an effort that is not text",
      section,
      { effort: { toString: 1, valueOf: 1 } },
      "effort",
      `invalid ${section}.effort (not a string) ignored; it loads as medium`,
    ],
    [
      "a misspelled key, with a strategy",
      section,
      { strategy: "chain", fallbackChian: [NEON_STEP] },
      "fallbackChian",
      `unknown key "fallbackChian" in ${section} ignored (${KNOWN_REVIEW_KEYS})`,
    ],
  ]),
  [
    "a misspelled key, without a strategy",
    "reviewRouting",
    { fallbackChian: [{ provider: "codex" }] },
    "fallbackChian",
    `unknown key "fallbackChian" in reviewRouting ignored; the default strategy "chain" is used (${KNOWN_REVIEW_KEYS})`,
  ],
  [
    "a misspelled key, without a strategy",
    "planReview",
    { fallbackChian: [{ provider: "codex" }] },
    "fallbackChian",
    `unknown key "fallbackChian" in planReview ignored; the default strategy "disabled" is used (${KNOWN_REVIEW_KEYS})`,
  ],
]) {
  test(`a stored ${section} with ${label} loads as if the field were missing and warns once`, () => {
    withIso((iso) => {
      const { [field]: _dropped, ...without } = damaged;
      const clean = loadRaw(iso, { [section]: without });
      const diag = loadRaw(iso, { [section]: damaged });
      assert.deepEqual(diag.state, clean.state);
      assert.deepEqual(clean.warnings, []);
      assert.deepEqual(diag.warnings, [
        { code: field === "fallbackChian" ? "unknown_review_key" : "invalid_review_field", message: expected },
      ]);
    });
  });
}

test("each damaged review field gets its own warning, after the warning of a damaged chain, at --get too", () => {
  withIso((iso) => {
    const { warnings } = loadRaw(iso, {
      reviewRouting: { strategy: "antigravity_first", headlessBackend: "claude", headlessModel: "gpt 5", effort: "hgih", efort: "low" },
      planReview: { strategy: "chain", fallbackChain: [{ provider: "cluade" }], effort: "hgih" },
    });
    assert.deepEqual(
      warnings.map((w) => [w.code, /(reviewRouting|planReview)/.exec(w.message)[1]]),
      [
        ["invalid_review_chain", "planReview"],
        ["unknown_review_key", "reviewRouting"],
        ["invalid_review_field", "reviewRouting"],
        ["invalid_review_field", "reviewRouting"],
        ["invalid_review_field", "planReview"],
      ]
    );
    assert.deepEqual(onbJson(iso, ["--get"]).warnings, warnings.map((w) => w.message));
  });
});

test("the damaged review field warnings bound and escape stored text", () => {
  const long = `bad\n${"x".repeat(500)}`;
  withIso((iso) => {
    const { warnings } = loadRaw(iso, {
      reviewRouting: { strategy: "antigravity_first", headlessBackend: long, effort: long, [long]: 1 },
      planReview: { strategy: "headless_always", headlessBackend: "claude", headlessModel: long },
    });
    assert.equal(warnings.length, 4);
    for (const { message } of warnings) {
      assert.ok(message.includes(`"bad\\n${"x".repeat(60)}..."`), message);
      assert.equal(message.includes("\n"), false);
      assert.ok(message.length < 260, message);
    }
  });
});

test("damaged headless fields that the strategy does not read, and unknown keys elsewhere, do not warn", () => {
  const headless = { headlessBackend: "cluade", headlessModel: "gpt 5" };
  for (const sections of [
    { reviewRouting: { strategy: "chain", fallbackChain: [NEON_STEP], ...headless } },
    { reviewRouting: { strategy: "antigravity_gemini_only", ...headless } },
    { reviewRouting: { strategy: "antigravity_first", fallbackChain: [NEON_STEP], ...headless } },
    { reviewRouting: { strategy: "headless_always", headlessModel: "gpt 5" } },
    { planReview: { strategy: "disabled", ...headless } },
    { planReview: { strategy: "native_subagent", ...headless } },
    { planReview: { strategy: "headless_always", fallbackChain: [NEON_STEP], ...headless } },
    { memtrace: { enabled: true, extra: 1 }, workers: { extra: 1 }, extra: 1 },
  ]) {
    withIso((iso) => assert.deepEqual(loadRaw(iso, sections).warnings, [], JSON.stringify(sections)));
  }
});

test("missing, null and empty review fields do not warn", () => {
  for (const strategy of ["antigravity_first", "headless_always"]) {
    for (const empty of [undefined, null, ""]) {
      withIso((iso) => {
        const section = { strategy, headlessBackend: empty, headlessModel: empty, effort: empty };
        assert.deepEqual(loadRaw(iso, { reviewRouting: section }).warnings, []);
        assert.deepEqual(loadRaw(iso, { planReview: { ...section, strategy: "headless_always" } }).warnings, []);
      });
    }
  }
});

test("review sections as v1.0.0 to v1.4.0 wrote them do not warn", () => {
  const external = [
    { headlessBackend: null, headlessModel: null },
    { headlessBackend: "claude", headlessModel: null },
    { headlessBackend: "claude", headlessModel: "claude-opus-4-6" },
    { headlessBackend: "codex", headlessModel: "gpt-6.2-sol" },
  ];
  for (const fields of external) {
    for (const strategy of ["antigravity_gemini_only", "antigravity_first", "headless_always"]) {
      for (const planStrategy of [null, "disabled", "native_subagent", "native_first", "headless_always"]) {
        withIso((iso) => {
          const { warnings } = loadRaw(iso, {
            reviewRouting: { strategy, ...fields, effort: "high" },
            ...(planStrategy ? { planReview: { strategy: planStrategy, ...fields, effort: "medium" } } : {}),
          });
          assert.deepEqual(warnings, [], `${strategy} ${planStrategy} ${JSON.stringify(fields)}`);
        });
      }
    }
  }
});

test("a file that the current save writes does not warn", () => {
  const legacy = { fallbackChain: null, headlessBackend: "claude", headlessModel: "opus", effort: "max" };
  for (const patch of [
    {},
    ...CHAIN_CASES.map(([, fallbackChain]) => ({
      reviewRouting: { strategy: "chain", fallbackChain, effort: "low" },
      planReview: { strategy: "chain", fallbackChain, effort: "xhigh" },
    })),
    { reviewRouting: { strategy: "antigravity_first", ...legacy }, planReview: { strategy: "headless_always", ...legacy } },
    { reviewRouting: { strategy: "headless_always", ...legacy }, planReview: { strategy: "native_subagent" } },
  ]) {
    withIso((iso) => {
      saveOnboardingInput(iso.dirs.brokerData, parseOnboardingInput(JSON.stringify(patch)));
      assert.deepEqual(loadOnboardingWithDiagnostics(iso.dirs.brokerData).warnings, [], JSON.stringify(patch));
    });
  }
});

test("a save over damaged review fields works and leaves a file without warnings", () => {
  const damaged = { strategy: "chain", fallbackChain: [NEON_STEP], effort: "hgih", efort: "low" };
  for (const patch of [{ memtrace: { enabled: false } }, { reviewRouting: { effort: "high" }, planReview: { effort: "high" } }]) {
    withIso((iso) => {
      assert.equal(loadRaw(iso, { reviewRouting: damaged, planReview: damaged }).warnings.length, 4);
      const saved = saveOnboardingState(iso.dirs.brokerData, patch);
      for (const section of ["reviewRouting", "planReview"]) {
        assert.deepEqual(saved[section].fallbackChain, [NEON_STEP]);
        assert.equal(saved[section].effort, patch[section]?.effort ?? "medium");
      }
      assert.deepEqual(loadOnboardingWithDiagnostics(iso.dirs.brokerData).warnings, []);
    });
  }
});

test("onboarding --save of another section works on a file with an unknown reviewRouting key", () => {
  withIso((iso) => {
    const file = writeOnboardingState(iso.dirs.brokerData, {
      reviewRouting: { strategy: "chain", fallbackChain: [NEON_STEP], effort: "high", efort: "low" },
    });
    onbJson(iso, ["--save", JSON.stringify({ memtrace: { enabled: true } })]);
    const stored = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.deepEqual(stored.memtrace, { enabled: true });
    assert.deepEqual(stored.reviewRouting, {
      strategy: "chain",
      fallbackChain: [NEON_STEP],
      headlessBackend: null,
      headlessModel: null,
      effort: "high",
    });
  });
});

test("a refused save does not blame a damaged review field for a missing chain", () => {
  withIso((iso) => {
    loadRaw(iso, { reviewRouting: { strategy: "chain", fallbackChian: [NEON_STEP], effort: "hgih" } });
    assert.throws(
      () => saveOnboardingState(iso.dirs.brokerData, { memtrace: { enabled: false } }),
      /^Error: reviewRouting\.fallbackChain must be an array$/
    );
  });
});
