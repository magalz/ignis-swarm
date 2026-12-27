import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { isPidAlive, readDaemonInfo } from "../scripts/broker/lifecycle.mjs";
import { onboardingPath } from "../scripts/broker/onboarding.mjs";
import { workersCommand } from "../scripts/lib/common.mjs";
import { panelToken } from "../scripts/workers/panel-token.mjs";
import { PROVIDER_KEY_NAMES, READY_PROVIDER_IDS } from "../scripts/workers/providers/index.mjs";
import { createSettingsService } from "../scripts/workers/settings-service.mjs";
import { mcplsInstall } from "../scripts/lib/code-intelligence.mjs";
import { BROKER_ENTRY, isolatedEnv, listServer, mk, pathKey, waitUntil, writeOnboardingState } from "./helpers.mjs";
import { FAKE_CLAUDE, ownTemp, tryRecord, withIsolatedEnv, writeConfig } from "./helpers/claude-setup.mjs";

const { subtle } = globalThis.crypto;
const KEY = "sk-panel-typed-0123456789";
const OLD = "sk-panel-saved-9876543210";
const NOT_FROM_PANEL = "This change did not come from the panel. Close the panel and open it again.";
const FAILED_KEY = "The key could not be read. Type it again.";
const SETTINGS = [
  "completed",
  "skipped",
  "brokerManagedServers",
  "reviewRouting",
  "compaction",
  "planReview",
  "executionModes",
  "updateAlerts",
  "externalCli",
  "codeIntelligence",
  "workers",
];
const MODELS = {
  json: {
    data: [
      { id: "deepseek-next", effort: { supported_levels: ["low", "max"], default_level: "low" } },
      { id: "deepseek-plain" },
    ],
  },
};
const BALANCE = { json: { is_available: true } };
const working = (url) => (url === "/models" ? MODELS : BALANCE);
const AGY_STEP = { provider: "agy", model: "gemini-4-neon-high", effort: null };
const NEXT_STEP = { provider: "deepseek", model: "deepseek-next", effort: "max" };
const chainOf = (...fallbackChain) => ({ strategy: "chain", fallbackChain });

const base64 = (bytes) => Buffer.from(bytes).toString("base64");
const utf8 = (text) => new TextEncoder().encode(text);

/** Seals as the panel does, with crypto.subtle only. */
async function seal({ boxId, publicKey }, text, provider = "deepseek") {
  const p256 = { name: "ECDH", namedCurve: "P-256" };
  const brokerPoint = Buffer.from(publicKey, "base64");
  const pair = await subtle.generateKey(p256, false, ["deriveBits"]);
  const panelPoint = new Uint8Array(await subtle.exportKey("raw", pair.publicKey));
  const broker = await subtle.importKey("raw", brokerPoint, p256, false, []);
  const secret = await subtle.deriveBits({ name: "ECDH", public: broker }, pair.privateKey, 256);
  const key = await subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: Buffer.concat([brokerPoint, panelPoint]), info: utf8("ignis-panel-key/1") },
    await subtle.importKey("raw", secret, "HKDF", false, ["deriveKey"]),
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt"],
  );
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const data = await subtle.encrypt({ name: "AES-GCM", iv, additionalData: utf8(`${boxId}|${provider}`) }, key, utf8(text));
  return { provider, boxId, panelKey: base64(panelPoint), iv: base64(iv), data: base64(data) };
}

function filesUnder(dir) {
  return fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name));
}

/** A service on folders of its own; `ask` checks what holds for every answer, and `state` is all that a change could write. */
async function setup(t, { answerOf = working, dotenv, mcps, env = {}, readClaude } = {}) {
  const iso = isolatedEnv();
  t.after(() => iso.cleanup());
  const { brokerHome: home, brokerData: dataDir, root } = iso.dirs;
  const provider = await listServer(t, (url) => answerOf(url));
  const mcpSourcePath = path.join(root, "mcp_config.json");
  if (mcps) fs.writeFileSync(mcpSourcePath, JSON.stringify({ mcpServers: mcps }));
  if (dotenv) fs.writeFileSync(path.join(home, ".env"), dotenv);
  const base = Object.fromEntries(Object.entries(iso.env).filter(([name]) => !PROVIDER_KEY_NAMES.includes(name)));
  const service = createSettingsService({
    home,
    dataDir,
    env: { ...base, DEEPSEEK_BASE_URL: provider.url, ...env },
    mcpSourcePath,
    readClaude,
  });
  const token = panelToken(dataDir);
  const ask = async (action, args = {}) => {
    const answer = await service.handle({ action, ...args });
    const shown = JSON.stringify(answer);
    for (const secret of [KEY, OLD, token]) assert.ok(!shown.includes(secret), `a secret is in the answer of ${action}`);
    assert.equal(answer.content.length, 1);
    assert.equal(answer.content[0].type, "text");
    return { error: answer.isError ? answer.content[0].text : null, said: answer.content[0].text, data: answer.structuredContent };
  };
  const change = (action, args) => ask(action, { token, ...args });
  const state = () =>
    Object.fromEntries([home, dataDir].flatMap(filesUnder).map((file) => [path.relative(root, file), fs.readFileSync(file, "utf8")]));
  const dotenvText = () => state()[path.join("broker-home", ".env")] ?? null;
  return { service, iso, home, dataDir, provider, mcpSourcePath, token, ask, change, state, dotenvText };
}

test("read gives the settings, the providers and the limits, and no part of them in the text", async (t) => {
  const { ask, dataDir } = await setup(t, { dotenv: `DEEPSEEK_API_KEY="${OLD}"\n`, env: { OPENROUTER_API_KEY: KEY } });
  writeOnboardingState(dataDir, {
    trackers: [{ kind: "linear", mcpServer: "linear" }],
    reviewRouting: chainOf(AGY_STEP),
    workers: { enabled: true, maxWorkers: 3 },
  });
  const { error, said, data } = await ask("read");
  assert.equal(error, null);
  assert.deepEqual(Object.keys(data).sort(), ["damaged", "limits", "planProviders", "providers", "settings", "version", "warnings"]);
  assert.equal(data.version, 1);
  assert.equal(data.damaged, null);
  assert.deepEqual(data.warnings, []);
  assert.deepEqual(Object.keys(data.settings).sort(), [...SETTINGS].sort());
  assert.deepEqual(data.settings.reviewRouting.fallbackChain, [AGY_STEP]);
  assert.equal(data.settings.workers.maxWorkers, 3);
  assert.deepEqual(data.limits, { maxWorkers: 8, chainSteps: 5, reviewEfforts: ["low", "medium", "high", "xhigh", "max"] });
  assert.deepEqual(data.providers.map(({ id }) => id), READY_PROVIDER_IDS);
  assert.deepEqual(data.planProviders, [{ id: "claude-code", label: "Claude Code (your plan)" }]);
  assert.deepEqual(data.providers.find(({ id }) => id === "deepseek"), {
    id: "deepseek",
    label: "DeepSeek",
    keyName: "DEEPSEEK_API_KEY",
    key: "file",
    keyCommand: workersCommand("key set deepseek"),
  });
  assert.equal(data.providers.find(({ id }) => id === "openrouter").key, "environment");
  assert.equal(data.providers.find(({ id }) => id === "anthropic").key, "none");
  assert.ok(said.length < 100 && !/neon|agy/i.test(said), said);
});

test("read gives the defaults without a file and the warnings of a file with a wrong part", async (t) => {
  const { ask, dataDir } = await setup(t);
  assert.equal((await ask("read")).data?.settings?.completed, false);
  writeOnboardingState(dataDir, { reviewRouting: { strategy: "nothing" } });
  const { warnings, damaged } = (await ask("read")).data;
  assert.equal(damaged, null);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /unknown reviewRouting\.strategy/);
});

test("a damaged file is reported by read, and every change of the settings is refused", async (t) => {
  const { ask, change, dataDir, home } = await setup(t, { mcps: { linear: { command: "x" } } });
  fs.writeFileSync(onboardingPath(dataDir), "{ broken");
  const { error, data } = await ask("read");
  assert.equal(error, null);
  assert.equal(data.settings, null);
  assert.equal(data.damaged.path, onboardingPath(dataDir));
  assert.match(data.damaged.message, /invalid onboarding\.json JSON/);
  assert.match(data.damaged.resetCommand, /^node ".*ignis-broker\.mjs" onboarding --reset$/);
  assert.equal(data.providers.length, READY_PROVIDER_IDS.length);
  assert.match((await change("save", { patch: { updateAlerts: { enabled: true } } })).error ?? "", /onboarding\.json/);
  assert.match((await change("register_mcps", { servers: ["linear"], perWorkspace: [] })).error ?? "", /onboarding\.json/);
  assert.equal(fs.readFileSync(onboardingPath(dataDir), "utf8"), "{ broken");
  assert.equal(fs.existsSync(path.join(home, "servers.json")), false);
});

test("every action that changes something needs the token of the panel", async (t) => {
  const { ask, state, token, provider } = await setup(t, {
    dotenv: `DEEPSEEK_API_KEY="${OLD}"\n`,
    mcps: { linear: { command: "x" } },
  });
  const before = state();
  for (const [action, args] of [
    ["save", { patch: { updateAlerts: { enabled: true } } }],
    ["key_open", { provider: "deepseek" }],
    ["key_save", { provider: "deepseek", boxId: "x", panelKey: "x", iv: "x", data: "x" }],
    ["key_remove", { provider: "deepseek" }],
    ["register_mcps", { servers: ["linear"], perWorkspace: [] }],
    ["code_use", { server: null }],
    ["code_set_up", {}],
  ]) {
    for (const given of [{}, { token: "" }, { token: null }, { token: `${token}x` }, { token: `A${token.slice(1)}B` }, { token: [1] }]) {
      const { error, data } = await ask(action, { ...args, ...given });
      assert.equal(error, NOT_FROM_PANEL, action);
      assert.equal(data, undefined);
    }
  }
  assert.deepEqual(state(), before);
  assert.deepEqual(provider.requests, []);
});

test("an unknown action or argument is refused without repeating it", async (t) => {
  const { ask, change, state } = await setup(t);
  const before = state();
  for (const action of [KEY, undefined, null, 7, "constructor", "Read"]) assert.ok((await ask(action)).error, String(action));
  assert.ok((await change("save", { patch: { completed: true }, key: KEY })).error);
  assert.ok((await change("save", { patch: { completed: true }, [KEY]: 1 })).error);
  assert.ok((await change("key_open", { provider: KEY })).error);
  assert.ok((await ask("models", { provider: KEY })).error);
  assert.ok((await ask("models")).error);
  assert.deepEqual(state(), before);
  assert.equal((await ask("read", { cwd: "D:/any" })).error, null, "the bridge adds cwd to every call");
});

test("arguments that are not an object are refused", async (t) => {
  const { iso } = await setup(t);
  const service = createSettingsService({ home: iso.dirs.brokerHome, dataDir: iso.dirs.brokerData, env: {} });
  for (const args of [null, undefined, [], KEY]) {
    const answer = await service.handle(args);
    assert.equal(answer.isError, true);
    assert.ok(!JSON.stringify(answer).includes(KEY));
  }
});

test("a save from Settings leaves the setup unfinished until completed is sent", async (t) => {
  const { change, dataDir } = await setup(t);
  const stored = () => JSON.parse(fs.readFileSync(onboardingPath(dataDir), "utf8"));
  const first = await change("save", { patch: { workers: { enabled: true, maxWorkers: 2 } } });
  assert.equal(first.error, null);
  assert.deepEqual(first.data.notices, []);
  assert.deepEqual(Object.keys(first.data.settings).sort(), [...SETTINGS].sort());
  assert.equal(first.data.settings.completed, false);
  assert.equal(first.data.settings.workers.maxWorkers, 2);
  assert.equal(stored().completed, false);
  assert.equal(stored().completedAt, null);
  assert.equal((await change("save", { patch: { completed: true } })).data.settings.completed, true);
  const { completedAt } = stored();
  assert.ok(completedAt);
  const { settings } = (await change("save", { patch: { updateAlerts: { enabled: true } } })).data;
  assert.equal(settings.completed, true);
  assert.equal(settings.workers.maxWorkers, 2);
  assert.equal(stored().completedAt, completedAt);
});

test("a save from Settings turns the use of the plan only on, and a wrong value changes nothing", async (t) => {
  const { change, state, dataDir } = await setup(t);
  const { error, data } = await change("save", { patch: { externalCli: { planOnly: true } } });
  assert.equal(error, null);
  assert.deepEqual(data.settings.externalCli, { planOnly: true });
  assert.deepEqual(JSON.parse(fs.readFileSync(onboardingPath(dataDir), "utf8")).externalCli, { planOnly: true });
  const before = state();
  assert.match((await change("save", { patch: { externalCli: { planOnly: "no" } } })).error ?? "", /externalCli\.planOnly must be a boolean/);
  assert.deepEqual(state(), before);
});

test("a save checks the provider steps and gives the notices", async (t) => {
  const { change, provider } = await setup(t, { dotenv: `DEEPSEEK_API_KEY="${OLD}"\n` });
  const carbon = { provider: "agy", model: "gemini-4-carbon-high", effort: null };
  const unchecked = { provider: "openrouter", model: "maker/any", effort: null };
  const { error, data } = await change("save", {
    patch: { reviewRouting: chainOf(carbon, NEXT_STEP), planReview: chainOf(unchecked) },
  });
  assert.equal(error, null);
  assert.deepEqual(data.settings.reviewRouting.fallbackChain, [carbon, NEXT_STEP]);
  assert.equal(data.notices.length, 2);
  assert.match(data.notices[0], /^Gemini Carbon/);
  assert.match(data.notices[1], /^planReview\.fallbackChain\[0\] was not checked: OPENROUTER_API_KEY/);
  assert.deepEqual(provider.requests.map(({ url }) => url), ["/models"]);
});

test("a refused save says where the problem is and changes nothing", async (t) => {
  const { change, state, dataDir } = await setup(t, { dotenv: `DEEPSEEK_API_KEY="${OLD}"\n` });
  writeOnboardingState(dataDir, { workers: { enabled: true } });
  const before = state();
  for (const [patch, said] of [
    [{ workers: { maxWorkers: 9 } }, /workers\.maxWorkers must be an integer between 1 and 8/],
    [{ reviewRouting: chainOf({ provider: "nobody" }) }, /reviewRouting\.fallbackChain\[0\]\.provider must be one of/],
    [{ reviewRouting: chainOf() }, /reviewRouting\.fallbackChain must contain between 1 and 5 steps/],
    [{ reviewRouting: chainOf({ ...NEXT_STEP, model: "deepseek-gone" }) }, /reviewRouting\.fallbackChain\[0\]: DeepSeek has no model/],
    [{ planReview: chainOf(AGY_STEP, { ...NEXT_STEP, effort: "high" }) }, /planReview\.fallbackChain\[1\]: .*accepted levels: low, max/],
    [{ workers: { provider: "openrouter" } }, /a new workers\.provider needs workers\.defaultModel/],
    [{ trackers: [] }, /Settings cannot change/],
    [{ tracker: { kind: "none" } }, /Settings cannot change/],
    [{ brokerManagedServers: [] }, /Settings cannot change/],
    [{ completedAt: "2026-01-01" }, /Settings cannot change/],
    [{ version: 2 }, /Settings cannot change/],
    [{ codeIntelligence: { server: null } }, /Settings cannot change/],
    [{ [KEY]: true }, /Settings cannot change/],
    [{ workers: { [KEY]: true } }, /Settings cannot change/],
    [{ memtrace: { enabled: true } }, /Settings cannot change/],
    [{ updateAlerts: { enabled: true, [KEY]: 1 } }, /Settings cannot change/],
    [{ reviewRouting: chainOf({ ...AGY_STEP, [KEY]: 1 }) }, /Settings cannot change/],
    [{ reviewRouting: chainOf({ ...NEXT_STEP, model: KEY }) }, /reviewRouting\.fallbackChain\[0\]: DeepSeek has no model/],
    [{ reviewRouting: chainOf({ ...AGY_STEP, model: `${KEY}-flash-helium` }) }, /reviewRouting\.fallbackChain\[0\]\.model .*disallowed/],
    [{ reviewRouting: chainOf({ ...NEXT_STEP, effort: KEY }) }, /reviewRouting\.fallbackChain\[0\]: .*accepted levels: low, max/],
    [undefined, /patch/],
    [[], /patch/],
    [KEY, /patch/],
  ]) {
    const { error } = await change("save", { patch });
    assert.match(error ?? "", said);
    assert.doesNotMatch(error, /invalid onboarding state/);
  }
  assert.deepEqual(state(), before);
});

test("models gives the list of one provider with the fields of the contract", async (t) => {
  let answer = working;
  const { ask } = await setup(t, { dotenv: `DEEPSEEK_API_KEY="${OLD}"\n`, answerOf: (url) => answer(url) });
  const { error, data } = await ask("models", { provider: "deepseek" });
  assert.equal(error, null);
  assert.deepEqual(Object.keys(data).sort(), ["error", "id", "incomplete", "label", "models", "source"]);
  assert.deepEqual([data.id, data.label, data.source, data.error, data.incomplete], ["deepseek", "DeepSeek", "live", null, null]);
  assert.deepEqual(data.models.map(({ id, efforts, defaultEffort }) => [id, efforts, defaultEffort]), [
    ["deepseek-next", ["low", "max"], "low"],
    ["deepseek-plain", null, null],
  ]);
  const fields = ["contextWindow", "defaultEffort", "efforts", "id", "label", "maxOutputTokens", "needsCredits", "prices", "review"];
  assert.deepEqual(Object.keys(data.models[0]).sort(), fields);
  assert.deepEqual([data.models[0].label, data.models[0].needsCredits], [null, false]);
  assert.equal(data.models[0].review, true);
  answer = () => ({ json: { data: [{ id: "deepseek-flash" }, { id: "gemini-helium-high" }] } });
  const mixed = (await (await setup(t, { dotenv: `DEEPSEEK_API_KEY="${OLD}"\n`, answerOf: answer })).ask("models", { provider: "deepseek" })).data;
  assert.deepEqual(mixed.models.map(({ id, review }) => [id, review]), [["deepseek-flash", true], ["gemini-helium-high", false]]);

  answer = () => ({ status: 503 });
  const down = await setup(t, { dotenv: `DEEPSEEK_API_KEY="${OLD}"\n`, answerOf: answer });
  const builtin = (await down.ask("models", { provider: "deepseek" })).data;
  assert.equal(builtin.source, "builtin");
  assert.match(builtin.error, /HTTP 503/);
  const prices = ["cachedReadUsdPer1M", "inputUsdPer1M", "outputUsdPer1M"];
  for (const model of builtin.models) assert.deepEqual(Object.keys(model.prices).sort(), prices);
  assert.match((await ask("models", { provider: "openrouter" })).error ?? "", /OPENROUTER_API_KEY not configured/);
});

const PLAN_STATUS = {
  available: true,
  reason: null,
  message: null,
  version: "2.1.358",
  plan: "Example Plan",
  models: [
    { id: "model-fast", label: "Fast", efforts: ["low", "high"], needsCredits: false },
    { id: "model-paid", label: "Paid", efforts: [], needsCredits: true },
  ],
};
const PLAN_CHOICE = { provider: "claude-code", defaultModel: "model-fast", defaultEffort: "high" };

test("models gives the models of the plan without a key and marks those that need credits", async (t) => {
  const { ask } = await setup(t, { readClaude: async () => PLAN_STATUS });
  const { error, data } = await ask("models", { provider: "claude-code" });
  assert.equal(error, null);
  const unknown = { contextWindow: null, maxOutputTokens: null, defaultEffort: null, prices: null, review: false };
  assert.deepEqual(data, {
    id: "claude-code",
    label: "Claude Code (your plan)",
    source: "live",
    error: null,
    incomplete: null,
    models: [
      { id: "model-fast", label: "Fast", efforts: ["low", "high"], needsCredits: false, ...unknown },
      { id: "model-paid", label: "Paid", efforts: null, needsCredits: true, ...unknown },
    ],
  });
});

test("a key action for Claude Code is refused and changes nothing", async (t) => {
  const { change, state } = await setup(t, { readClaude: () => assert.fail("Claude Code was started") });
  const before = state();
  for (const [action, args] of [
    ["key_open", {}],
    ["key_save", { boxId: "x", panelKey: "x", iv: "x", data: "x" }],
    ["key_remove", {}],
  ]) {
    const { error } = await change(action, { provider: "claude-code", ...args });
    assert.equal(error, `The provider must be one of: ${READY_PROVIDER_IDS.join(", ")}.`, action);
  }
  assert.deepEqual(state(), before);
});

test("a save from Settings keeps the choice of Claude Code and the extra usage, and refuses what the plan does not have", async (t) => {
  let status = PLAN_STATUS;
  const { ask, change, state } = await setup(t, { readClaude: async () => status });
  const saved = await change("save", { patch: { workers: { ...PLAN_CHOICE, allowExtraUsage: true } } });
  assert.equal(saved.error, null);
  const { provider, defaultModel, defaultEffort, allowExtraUsage } = saved.data.settings.workers;
  assert.deepEqual({ provider, defaultModel, defaultEffort }, PLAN_CHOICE);
  assert.equal(allowExtraUsage, true);
  assert.equal(saved.data.notices.length, 1);
  assert.deepEqual((await ask("read")).data.providers.map(({ id }) => id), READY_PROVIDER_IDS);

  const before = state();
  for (const [workers, said] of [
    [{ defaultModel: "model-gone" }, /has no model .*model-fast, model-paid/],
    [{ defaultEffort: "max" }, /has no effort .*accepted levels: low, high/],
    [{ allowExtraUsage: "no" }, /workers.allowExtraUsage must be a boolean/],
  ]) {
    assert.match((await change("save", { patch: { workers } })).error ?? "", said);
  }
  status = { ...PLAN_STATUS, available: false, reason: "missing", message: "Claude Code was not found.", models: [] };
  assert.equal((await change("save", { patch: { workers: { defaultEffort: null } } })).error, "Claude Code was not found.");
  assert.deepEqual(state(), before);
});

for (const [action, args] of [
  ["models", { provider: "claude-code" }],
  ["save", { patch: { workers: PLAN_CHOICE } }],
]) {
  test(`shutdown during ${action} ends a Claude Code that never answers, and a later call is refused`, async (t) => {
    const { service, ask, token, dataDir, state } = await setup(t);
    const call = () => ask(action, action === "save" ? { token, ...args } : args);
    writeOnboardingState(dataDir);
    const before = state();
    const bin = mk(t, "ignis-settings-claude-");
    const script = path.join(bin, "claude.mjs");
    fs.copyFileSync(FAKE_CLAUDE, script);
    writeConfig(bin, { hangInitialize: true });
    const temp = ownTemp(t);
    withIsolatedEnv(t, { ...temp.env, IGNIS_CLAUDE_CMD: script });

    const running = call();
    const started = waitUntil("the handshake", () => tryRecord(bin)?.stdin.length === 1, 10_000).then(() => "started");
    started.catch(() => {});
    assert.equal(await Promise.race([running.then(({ error }) => error), started]), "started");
    const from = Date.now();
    await service.shutdown();
    assert.ok(Date.now() - from < 10_000, "the shutdown waited for the time limit of the read");
    const { pid } = tryRecord(bin);
    assert.equal(isPidAlive(pid), false);
    assert.deepEqual(temp.names().filter((name) => name.startsWith("ignis-claude-")), []);
    assert.ok((await running).error);

    assert.match((await call()).error ?? "", /stopping/);
    assert.equal(tryRecord(bin).pid, pid, "Claude Code was started after the shutdown");
    assert.deepEqual(state(), before);
  });
}

test("shutdown waits for the read of a save, which writes nothing also when the read gave its answer", async (t) => {
  let answer = null;
  const { service, change, state } = await setup(t, { readClaude: () => new Promise((resolve) => (answer = resolve)) });
  const before = state();
  const saving = change("save", { patch: { workers: PLAN_CHOICE } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(answer, "the save did not read the state of Claude Code");
  let isDown = false;
  const down = service.shutdown().then(() => (isDown = true));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(isDown, false);
  answer(PLAN_STATUS);
  await down;
  assert.match((await saving).error ?? "", /stopping/);
  assert.deepEqual(state(), before);
});

test("a save that still checks a provider when the broker stops asks no Claude Code and writes nothing", async (t) => {
  let service = null;
  const made = await setup(t, {
    dotenv: `DEEPSEEK_API_KEY="${OLD}"
`,
    answerOf: () => (void service.shutdown(), MODELS),
    readClaude: () => assert.fail("Claude Code was started"),
  });
  service = made.service;
  const before = made.state();
  const patch = { reviewRouting: chainOf(NEXT_STEP), workers: PLAN_CHOICE };
  assert.match((await made.change("save", { patch })).error ?? "", /stopping/);
  assert.deepEqual(made.state(), before);
});

test("a sealed key is opened once, checked and saved", async (t) => {
  const { change, dotenvText, dataDir } = await setup(t);
  writeOnboardingState(dataDir, { workers: { enabled: true } });
  const box = (await change("key_open", { provider: "deepseek" })).data;
  assert.deepEqual(Object.keys(box).sort(), ["boxId", "publicKey"]);
  const sealed = await seal(box, ` ${KEY}\n`);
  const { error, data } = await change("key_save", sealed);
  assert.equal(error, null);
  const { providers, ...rest } = data;
  assert.deepEqual(rest, { saved: true, check: "ok", message: "The DeepSeek key was saved.", warnings: [] });
  assert.equal(providers.find(({ id }) => id === "deepseek").key, "file");
  assert.equal(dotenvText(), `DEEPSEEK_API_KEY="${KEY}"\n`);
  assert.equal((await change("key_save", sealed)).error, FAILED_KEY);
});

test("a key that cannot be used is not saved", async (t) => {
  let answer = working;
  const { change, dotenvText, provider } = await setup(t, { answerOf: (url) => answer(url) });
  const send = async (text, extra = {}, name = "deepseek") => {
    const { data } = await change("key_open", { provider: "deepseek" });
    return change("key_save", { ...(await seal(data, text)), provider: name, ...extra });
  };
  for (const text of ["", "  ", `${KEY} more`, `"${KEY}"`, `${KEY}\nOTHER=1`]) assert.ok((await send(text)).error, "accepted");
  assert.equal((await send(KEY, {}, "openrouter")).error, FAILED_KEY);
  assert.equal((await send(KEY, { data: "AAAA" })).error, FAILED_KEY);
  assert.deepEqual(provider.requests, []);

  answer = () => ({ status: 401, json: { error: { message: `bad key ${KEY}` } } });
  const refused = await send(KEY);
  assert.equal(refused.error, null);
  assert.deepEqual([refused.data.saved, refused.data.check], [false, "refused"]);
  answer = () => ({ status: 503 });
  for (const extra of [{}, { unchecked: false }, { unchecked: "yes" }]) {
    const { data } = await send(KEY, extra);
    assert.deepEqual([data.saved, data.check], [false, "unavailable"]);
    assert.equal(data.providers.find(({ id }) => id === "deepseek").key, "none");
  }
  assert.equal(dotenvText(), null);
  const { data } = await send(KEY, { unchecked: true });
  assert.deepEqual([data.saved, data.check], [true, "skipped"]);
  assert.equal(dotenvText(), `DEEPSEEK_API_KEY="${KEY}"\n`);
});

test("key_remove removes the saved key and says when there was none", async (t) => {
  const { change, dotenvText } = await setup(t, { dotenv: `A=1\nDEEPSEEK_API_KEY="${OLD}"\n` });
  const first = (await change("key_remove", { provider: "deepseek" })).data;
  assert.deepEqual(Object.keys(first).sort(), ["message", "providers", "removed", "warnings"]);
  assert.equal(first.removed, true);
  assert.equal(first.providers.find(({ id }) => id === "deepseek").key, "none");
  assert.equal(dotenvText(), "A=1\n");
  assert.equal((await change("key_remove", { provider: "deepseek" })).data.removed, false);
});

const MCPS = {
  linear: { serverUrl: "https://mcp.example.invalid/hidden-path", headers: { Authorization: `Bearer ${OLD}` } },
  memtrace: { command: "hidden-command", args: ["mcp"] },
  serena: { command: "hidden-command", env: { TOKEN: OLD }, cwd: "/hidden-folder" },
  "ignis-broker": { command: "x" },
};

test("register_mcps registers the servers, keeps the old ones and leaves the setup as it is", async (t) => {
  const { change, dataDir, home, mcpSourcePath, dotenvText } = await setup(t, { mcps: MCPS });
  writeOnboardingState(dataDir, { completed: false, completedAt: null, brokerManagedServers: ["older"] });
  const source = fs.readFileSync(mcpSourcePath, "utf8");
  const { error, data } = await change("register_mcps", { servers: ["memtrace", "linear", "linear"], perWorkspace: ["memtrace"] });
  assert.equal(error, null);
  assert.deepEqual(data.registered, ["memtrace", "linear"]);
  assert.deepEqual(data.settings.brokerManagedServers, ["older", "memtrace", "linear"]);
  assert.equal(data.settings.completed, false);
  const { servers } = JSON.parse(fs.readFileSync(path.join(home, "servers.json"), "utf8"));
  assert.deepEqual(Object.keys(servers).sort(), ["linear", "memtrace"]);
  assert.deepEqual([servers.memtrace.cliFallback, servers.memtrace.perWorkspace], ["memtrace", true]);
  assert.deepEqual([servers.linear.cliFallback, servers.linear.perWorkspace], [undefined, false]);
  assert.match(dotenvText(), /IGNIS_LINEAR_AUTHORIZATION/);
  assert.equal(fs.readFileSync(mcpSourcePath, "utf8"), source);
  const again = (await change("register_mcps", { servers: ["linear"], perWorkspace: [] })).data;
  assert.deepEqual(again.settings.brokerManagedServers, ["older", "memtrace", "linear"]);
});

test("register_mcps refuses a wrong list before it writes anything", async (t) => {
  const { change, state, dataDir } = await setup(t, { mcps: MCPS });
  writeOnboardingState(dataDir);
  let before = state();
  for (const args of [
    { servers: ["linear", KEY], perWorkspace: [] },
    { servers: ["linear"], perWorkspace: ["serena"] },
    { servers: ["linear"], perWorkspace: [KEY] },
    { servers: ["ignis-broker"], perWorkspace: [] },
    { servers: ["constructor"], perWorkspace: [] },
    { servers: [], perWorkspace: [] },
    { servers: "linear", perWorkspace: [] },
    { servers: [["linear"]], perWorkspace: [] },
    { servers: ["linear"], perWorkspace: "linear" },
    { perWorkspace: [] },
  ]) {
    assert.ok((await change("register_mcps", args)).error, JSON.stringify(Object.keys(args)));
    assert.deepEqual(state(), before);
  }
  writeOnboardingState(dataDir, { reviewRouting: chainOf({ provider: "nobody" }) });
  before = state();
  assert.match((await change("register_mcps", { servers: ["linear"], perWorkspace: [] })).error ?? "", /not saved/);
  assert.deepEqual(state(), before);
});

/** An agy that adds a line to `log`, waits and lists two models. */
function slowAgy(dir, delayMs) {
  const log = path.join(dir, "agy-runs.log");
  const script = path.join(dir, "slow-agy.mjs");
  const body = `import fs from "node:fs";
fs.appendFileSync(${JSON.stringify(log)}, "run\\n");
setTimeout(() => process.stdout.write("claude-opus-5-5-medium\\tOpus\\ngemini-4-neon-high\\tNeon\\n"), ${delayMs});
`;
  fs.writeFileSync(script, `#!/usr/bin/env node\n${body}`, { mode: 0o755 });
  let command = script;
  if (process.platform === "win32") {
    command = path.join(dir, "slow-agy.cmd");
    fs.writeFileSync(command, `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`);
  }
  return { command, runs: () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").length : 0) };
}

test("detect runs one child for two calls, and another call is answered while it runs", async (t) => {
  const holder = isolatedEnv();
  t.after(() => holder.cleanup());
  const agy = slowAgy(holder.dirs.root, 1500);
  const { ask } = await setup(t, { mcps: MCPS, env: { IGNIS_AGY_CMD: agy.command } });
  const order = [];
  const noted = (name, call) => call.then((answer) => (order.push(name), answer));
  const both = [noted("detect", ask("detect")), noted("detect", ask("detect"))];
  await waitUntil("the start of agy", () => agy.runs() > 0);
  assert.equal((await noted("read", ask("read"))).error, null);
  const [first, second] = await Promise.all(both);
  assert.deepEqual(order, ["read", "detect", "detect"]);
  assert.equal(first.error, null);
  assert.deepEqual(first, second);
  assert.equal(agy.runs(), 1);

  const { clis, agy: found, claude, codex, mcps, ...rest } = first.data;
  assert.deepEqual(rest, {});
  assert.deepEqual(Object.keys(clis).sort(), ["agy", "claude", "codex", "memtrace"]);
  for (const present of Object.values(clis)) assert.equal(typeof present, "boolean");
  assert.deepEqual(found, {
    available: true,
    error: null,
    reviewNotice: null,
    workerNotice: found.workerNotice,
    claudeModels: ["claude-opus-5-5-medium"],
    geminiNeonModels: ["gemini-4-neon-high"],
    geminiCarbonModels: [],
  });
  assert.match(found.workerNotice, /no Gemini Helium/);
  assert.deepEqual(Object.keys(codex), ["models", "configDefaultModel"]);
  assert.equal(codex.models[0], "gpt-6.3-astra");
  assert.equal(codex.configDefaultModel, null);
  assert.deepEqual(Object.keys(claude), ["models"]);
  assert.equal(claude.models[0], "claude-opus-5-6");
  assert.deepEqual(mcps, [
    { name: "linear", transport: "http", alreadyManaged: false, disabled: false, suggestedPerWorkspace: false },
    { name: "memtrace", transport: "stdio", alreadyManaged: false, disabled: false, suggestedPerWorkspace: true },
    { name: "serena", transport: "stdio", alreadyManaged: false, disabled: false, suggestedPerWorkspace: true },
  ]);
  assert.ok(!JSON.stringify(first).includes("hidden-"), "a command, address or folder of a server is in the answer");

  assert.equal((await ask("detect")).error, null);
  assert.equal(agy.runs(), 2, "a later call looks again");
});

test("shutdown ends a detection that still runs", async (t) => {
  const holder = isolatedEnv();
  t.after(() => holder.cleanup());
  const agy = slowAgy(holder.dirs.root, 20_000);
  const { ask, service } = await setup(t, { env: { IGNIS_AGY_CMD: agy.command } });
  const running = ask("detect");
  await waitUntil("the start of agy", () => agy.runs() > 0);
  const before = Date.now();
  let isAnswered = false;
  void running.then(() => (isAnswered = true));
  await service.shutdown();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(isAnswered, true, "the shutdown did not wait for the end of the detection");
  assert.match((await running).error ?? "", /could not be looked up/);
  assert.ok(Date.now() - before < 10_000, "the detection was not ended");
});

test("after a shutdown detect, models and save are refused before they start or ask anything", async (t) => {
  const holder = isolatedEnv();
  t.after(() => holder.cleanup());
  const agy = slowAgy(holder.dirs.root, 0);
  const { ask, change, service, provider, state } = await setup(t, {
    dotenv: `DEEPSEEK_API_KEY="${OLD}"\n`,
    env: { IGNIS_AGY_CMD: agy.command },
  });
  const before = state();
  await service.shutdown();
  for (const answer of [
    await ask("detect"),
    await ask("models", { provider: "deepseek" }),
    await change("save", { patch: { reviewRouting: chainOf(NEXT_STEP) } }),
  ]) {
    assert.equal(answer.error, "The broker is stopping. Nothing was changed.");
  }
  assert.equal(agy.runs(), 0);
  assert.deepEqual(provider.requests, []);
  assert.deepEqual(state(), before);
});

test("detect that fails says so without the output of the child, and the next call can work", async (t) => {
  const { ask, dataDir } = await setup(t, { env: { IGNIS_AGY_CMD: "ignis-stand-in-no-agy" } });
  fs.writeFileSync(onboardingPath(dataDir), "{ broken");
  const { error } = await ask("detect");
  assert.match(error ?? "", /could not be looked up/);
  assert.doesNotMatch(error, /onboarding\.json|Command failed/);
  fs.rmSync(onboardingPath(dataDir));
  const { data } = await ask("detect");
  assert.equal(data.agy.available, false);
});

test("a key typed in the panel is only in .env: not in an answer, another file or stderr of the daemon", { timeout: 90_000 }, async (t) => {
  let answer = working;
  const { iso, home, dataDir, provider, token } = await setup(t, { answerOf: (url) => answer(url) });
  const env = Object.fromEntries(Object.entries(iso.env).filter(([name]) => !PROVIDER_KEY_NAMES.includes(name)));
  const daemon = spawn(process.execPath, [BROKER_ENTRY, "daemon", "--data-dir", dataDir], {
    env: { ...env, DEEPSEEK_BASE_URL: provider.url },
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(() => daemon.kill("SIGKILL"));
  let printed = "";
  for (const stream of [daemon.stdout, daemon.stderr]) stream.on("data", (text) => (printed += text));
  await waitUntil("the daemon", () => Boolean(readDaemonInfo(dataDir)));
  const info = readDaemonInfo(dataDir);

  let answers = "";
  const post = async (route, body) => {
    const res = await fetch(`http://127.0.0.1:${info.port}${route}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${info.token}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
    const text = await res.text();
    answers += text;
    return JSON.parse(text);
  };
  const call = async (args) => {
    const params = { name: "worker_ui_settings", arguments: { token, cwd: home, ...args } };
    return (await post("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params })).result;
  };
  const send = async (text) => {
    const box = (await call({ action: "key_open", provider: "deepseek" })).structuredContent;
    assert.ok(box?.publicKey, "no box");
    return call({ action: "key_save", ...(await seal(box, text)) });
  };

  answer = () => ({ status: 401, json: { error: { message: `bad key ${KEY}` } } });
  assert.equal((await send(KEY)).structuredContent.check, "refused");
  answer = () => ({ status: 503, json: { error: KEY } });
  assert.equal((await send(KEY)).structuredContent.check, "unavailable");
  assert.equal((await send(`${KEY} more`)).isError, true);
  assert.equal((await call({ action: "save", patch: { workers: { [KEY]: 1 } } })).isError, true);
  assert.equal((await call({ action: "key_save", provider: "deepseek", key: KEY })).isError, true);
  assert.equal(fs.existsSync(path.join(home, ".env")), false);
  answer = working;
  const saved = await send(KEY);
  assert.equal(saved.isError, false);
  assert.equal(saved.structuredContent.saved, true);
  assert.equal((await call({ action: "read" })).structuredContent.providers.find(({ id }) => id === "deepseek").key, "file");
  assert.equal(provider.requests.some(({ authorization }) => authorization === `Bearer ${KEY}`), true);

  const exited = new Promise((resolve) => daemon.once("close", resolve));
  await post("/admin/shutdown", {});
  await exited;
  assert.ok(!answers.includes(KEY), "the key is in an answer");
  assert.ok(!answers.includes(token), "the token is in an answer");
  assert.ok(!printed.includes(KEY), "the key is in the output of the daemon");
  const holders = filesUnder(iso.dirs.root).filter((file) => fs.readFileSync(file).includes(KEY));
  assert.deepEqual(holders, [path.join(home, ".env")]);
});

/** The service on a computer with an empty PATH and only `settings` as the MCP servers of the user. */
async function setupCode(t, settings = {}) {
  const made = await setup(t);
  const { home: userHome, root } = made.iso.dirs;
  const file = path.join(userHome, ".gemini", "config", "mcp_config.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ mcpServers: settings }));
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  const changed = { HOME: userHome, USERPROFILE: userHome, [pathKey(process.env)]: bin };
  const before = Object.fromEntries(Object.keys(changed).map((name) => [name, process.env[name]]));
  Object.assign(process.env, changed);
  t.after(() => {
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  return { ...made, bin };
}

const CODE_SETTINGS = {
  serena: { command: "hidden-command", args: ["--key", OLD], env: { TOKEN: OLD } },
  "my-lsp": { serverUrl: "https://mcp.example.invalid/hidden-path", headers: { Authorization: `Bearer ${OLD}` } },
  notes: { command: "hidden-command" },
};

test("code_status gives the choice and the servers by name and kind only, and reads an old setup with Memtrace on", async (t) => {
  const { ask, dataDir } = await setupCode(t, CODE_SETTINGS);
  const { error, said, data } = await ask("code_status");
  assert.equal(error, null);
  assert.deepEqual(data, {
    server: null,
    kind: null,
    managed: false,
    mcpls: { available: false, path: null, install: mcplsInstall(), isSetUp: false },
    found: [{ name: "serena", kind: "serena" }, { name: "my-lsp", kind: "other" }],
  });
  assert.doesNotMatch(JSON.stringify([said, data]), /hidden-/);
  fs.writeFileSync(onboardingPath(dataDir), JSON.stringify({ version: 1, completed: true, memtrace: { enabled: true } }));
  assert.deepEqual([(await ask("code_status")).data.server, (await ask("read")).data.settings.codeIntelligence], ["memtrace", { server: "memtrace" }]);
});

test("code_use saves a server or none and gives the new settings", async (t) => {
  const { change, home } = await setupCode(t, CODE_SETTINGS);
  const used = await change("code_use", { server: "serena" });
  assert.equal(used.error, null);
  assert.deepEqual([used.data.server, used.data.kind], ["serena", "serena"]);
  assert.match(used.data.message, /serena/);
  assert.deepEqual([used.data.settings.codeIntelligence, used.data.settings.brokerManagedServers], [{ server: "serena" }, ["serena"]]);
  assert.doesNotMatch(JSON.stringify(used), /hidden-/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(home, "servers.json"), "utf8")).servers.serena.perWorkspace, true);
  const none = (await change("code_use", { server: null })).data;
  assert.deepEqual([none.server, none.settings.codeIntelligence], [null, { server: null }]);
});

test("code_use refuses a wrong server, and code_set_up without mcpls says how to install it; nothing changes", async (t) => {
  const { change, state } = await setupCode(t, CODE_SETTINGS);
  const before = state();
  for (const args of [{}, { server: 7 }, { server: ["serena"] }, { server: { name: "serena" } }, { server: true }]) {
    assert.match((await change("code_use", args)).error ?? "", /The server must be a name or null/);
  }
  assert.match((await change("code_use", { server: "nothing-here" })).error ?? "", /No code-intelligence server named/);
  assert.ok((await change("code_set_up")).error?.includes(mcplsInstall().command));
  assert.deepEqual(state(), before);
});

const MCPLS_STAND_IN = `import fs from "node:fs";
import readline from "node:readline";
const names = JSON.parse(/enabled = (\\[[^\\]]*\\])/.exec(fs.readFileSync(process.argv[3], "utf8"))[1]);
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method } = JSON.parse(line);
  if (id === undefined) return;
  const tools = names.map((name) => ({ name, inputSchema: { type: "object" } }));
  const result = method === "initialize" ? { protocolVersion: "2025-06-18", capabilities: { tools: {} } } : { tools };
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
});
`;

test("code_set_up in the daemon sets up mcpls through the daemon itself", { timeout: 90_000 }, async (t) => {
  const { iso, home, dataDir, token } = await setup(t);
  const bin = path.join(iso.dirs.root, "bin");
  const script = path.join(bin, "mcpls.mjs");
  const isWindows = process.platform === "win32";
  fs.mkdirSync(bin);
  fs.writeFileSync(script, MCPLS_STAND_IN);
  if (isWindows) fs.writeFileSync(path.join(bin, "mcpls.cmd"), `@"${process.execPath}" "%~dp0mcpls.mjs" %*\r\n`);
  else fs.writeFileSync(path.join(bin, "mcpls"), `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
  const system = isWindows ? [path.join(process.env.SystemRoot, "System32")] : [];
  const env = { ...iso.env, [pathKey(iso.env)]: [bin, ...system].join(path.delimiter) };
  const daemon = spawn(process.execPath, [BROKER_ENTRY, "daemon", "--data-dir", dataDir], { env, windowsHide: true, stdio: "ignore" });
  t.after(() => daemon.kill("SIGKILL"));
  await waitUntil("the daemon", () => Boolean(readDaemonInfo(dataDir)));
  const info = readDaemonInfo(dataDir);
  const post = async (route, body) => {
    const res = await fetch(`http://127.0.0.1:${info.port}${route}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${info.token}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    });
    return res.json();
  };
  const params = { name: "worker_ui_settings", arguments: { action: "code_set_up", token, cwd: home } };
  const { result } = await post("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params });
  assert.equal(result.isError, false, result.content[0].text);
  const { server, managed, mcpls, settings } = result.structuredContent;
  assert.deepEqual([server, managed, mcpls.isSetUp, settings.codeIntelligence], ["mcpls", true, true, { server: "mcpls" }]);
  assert.equal(readDaemonInfo(dataDir).pid, info.pid, "the same daemon answers");
  const exited = new Promise((resolve) => daemon.once("close", resolve));
  await post("/admin/shutdown", {});
  await exited;
});

test("while mcpls is set up a second set-up and a choice are refused, and after a failure a new one is accepted", async (t) => {
  const { change } = await setupCode(t, CODE_SETTINGS);
  const [first, second, use] = await Promise.all([change("code_set_up"), change("code_set_up"), change("code_use", { server: null })]);
  const busy = "mcpls is already being set up. Wait until it finishes.";
  assert.match(first.error ?? "", /mcpls was not found/);
  assert.deepEqual([second.error, use.error], [busy, busy]);
  assert.match((await change("code_set_up")).error ?? "", /mcpls was not found/);
  assert.equal((await change("code_use", { server: null })).error, null);
});
