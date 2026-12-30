import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import { buildPanelHtml } from "../scripts/workers/panel-html.mjs";
import { PANEL_PATH, bootPanelSandbox } from "./helpers/mock-dom.mjs";

const TOKEN = "panel-token-1";
const SECRET = "sk-plain-text-secret-42";
const BROWSER = { crypto: globalThis.crypto, btoa, atob, TextEncoder };

const PROVIDERS = [
  { id: "deepseek", label: "DeepSeek", keyName: "DEEPSEEK_API_KEY", key: "file", keyCommand: "workers key set deepseek" },
  { id: "openrouter", label: "OpenRouter", keyName: "OPENROUTER_API_KEY", key: "none", keyCommand: "workers key set openrouter" },
  { id: "anthropic", label: "Anthropic", keyName: "ANTHROPIC_API_KEY", key: "environment", keyCommand: "workers key set anthropic" },
];

function sampleSettings(changes = {}) {
  return {
    completed: true,
    skipped: false,
    brokerManagedServers: ["context7"],
    memtrace: { enabled: false },
    reviewRouting: {
      strategy: "chain",
      fallbackChain: [
        { provider: "claude", model: null, effort: "medium" },
        { provider: "agy", model: "gemini-4-neon-high", effort: null },
      ],
      headlessBackend: null,
      headlessModel: null,
      effort: "medium",
    },
    compaction: { transcriptThresholdKb: 550 },
    planReview: { strategy: "disabled", fallbackChain: null, headlessBackend: null, headlessModel: null, effort: "medium" },
    executionModes: { paidPlan: null },
    updateAlerts: { enabled: false },
    externalCli: { planOnly: false },
    codeIntelligence: { server: null },
    workers: { enabled: true, provider: "deepseek", defaultModel: "deepseek-flash", defaultEffort: "high", maxWorkers: 4, sandbox: true },
    ...changes,
  };
}

const model = (id, changes = {}) => ({
  id,
  contextWindow: 1_000_000,
  maxOutputTokens: 8192,
  efforts: ["high", "max"],
  defaultEffort: "high",
  prices: { inputUsdPer1M: 0.14, cachedReadUsdPer1M: 0.01, outputUsdPer1M: 0.28 },
  ...changes,
});

const DETECTED = {
  clis: { claude: true, codex: false, memtrace: false, agy: true },
  agy: {
    available: true,
    error: null,
    reviewNotice: null,
    workerNotice: null,
    claudeModels: ["claude-opus-5-5-medium"],
    geminiNeonModels: ["gemini-4-neon-high"],
    geminiCarbonModels: [],
  },
  claude: { models: ["claude-opus-5-6", "claude-opus-5-5"] },
  codex: { models: ["gpt-6-sol"], configDefaultModel: "gpt-6-sol" },
  mcps: [
    { name: "context7", transport: "stdio", alreadyManaged: true, disabled: false, suggestedPerWorkspace: false },
    { name: "serena", transport: "stdio", alreadyManaged: false, disabled: false, suggestedPerWorkspace: true },
    { name: "notion", transport: "http", alreadyManaged: false, disabled: false, suggestedPerWorkspace: false },
  ],
};

/** The broker side of the contract: `answers[action]` gives the structuredContent, throws the sentence of a refusal, or gives undefined for no answer. */
function fakeBroker(answers = {}) {
  const state = {
    settings: sampleSettings(),
    providers: structuredClone(PROVIDERS),
    boxes: new Map(),
    opened: [],
  };
  const withKey = (id, key) => (state.providers = state.providers.map((entry) => (entry.id === id ? { ...entry, key } : entry)));
  const all = {
    read: () => ({
      version: 1,
      settings: state.settings,
      warnings: [],
      damaged: null,
      providers: state.providers,
      limits: { maxWorkers: 8, chainSteps: 5, reviewEfforts: ["low", "medium", "high", "xhigh", "max"] },
    }),
    detect: () => DETECTED,
    models: ({ provider }) => ({
      id: provider,
      label: provider,
      source: "live",
      error: null,
      incomplete: null,
      models: [model("deepseek-flash"), model("deepseek-plain", { efforts: null, defaultEffort: null, prices: null, contextWindow: 131_072 })],
    }),
    save: ({ patch }) => {
      state.settings = { ...state.settings, ...patch, workers: { ...state.settings.workers, ...patch.workers } };
      return { settings: state.settings, notices: [] };
    },
    key_open: ({ provider }) => {
      const ecdh = crypto.createECDH("prime256v1");
      const boxId = crypto.randomBytes(16).toString("hex");
      state.boxes.set(boxId, { ecdh, point: ecdh.generateKeys(), provider });
      return { boxId, publicKey: ecdh.getPublicKey("base64") };
    },
    key_save: (args) => {
      state.opened.push(unseal(state.boxes, args));
      withKey(args.provider, "file");
      return { saved: true, check: args.unchecked ? "skipped" : "ok", message: "The key is saved.", warnings: [], providers: state.providers };
    },
    key_remove: ({ provider }) => {
      withKey(provider, "none");
      return { removed: true, message: "The key is removed.", warnings: [], providers: state.providers };
    },
    register_mcps: ({ servers }) => {
      state.settings = { ...state.settings, brokerManagedServers: [...state.settings.brokerManagedServers, ...servers] };
      return { registered: servers, settings: state.settings };
    },
    ...answers,
  };
  return { state, answer: (args) => all[args.action](args, state) };
}

function unseal(boxes, { provider, boxId, panelKey, iv, data }) {
  const { ecdh, point } = boxes.get(boxId);
  boxes.delete(boxId);
  const panelPoint = Buffer.from(panelKey, "base64");
  const sealed = Buffer.from(data, "base64");
  const key = crypto.hkdfSync("sha256", ecdh.computeSecret(panelPoint), Buffer.concat([point, panelPoint]), "ignis-panel-key/1", 32);
  const decipher = crypto.createDecipheriv("aes-256-gcm", Buffer.from(key), Buffer.from(iv, "base64"));
  decipher.setAAD(Buffer.from(`${boxId}|${provider}`));
  decipher.setAuthTag(sealed.subarray(-16));
  return Buffer.concat([decipher.update(sealed.subarray(0, -16)), decipher.final()]).toString("utf8");
}

function bootSettings({ answers, globals = BROWSER } = {}) {
  const broker = fakeBroker(answers);
  const panel = bootPanelSandbox({
    html: buildPanelHtml({ htmlPath: PANEL_PATH, token: TOKEN }),
    globals,
    onPost: (msg) => {
      if (msg.method !== "tools/call" || msg.params.name !== "worker_ui_settings") return;
      setImmediate(() => {
        let result;
        try {
          const structuredContent = broker.answer(msg.params.arguments);
          if (structuredContent === undefined) return;
          result = { content: [{ type: "text", text: "Done." }], structuredContent };
        } catch (err) {
          result = { isError: true, content: [{ type: "text", text: err.message }] };
        }
        panel.deliverFromHost({ jsonrpc: "2.0", id: msg.id, result });
      });
    },
  });
  const calls = (action) =>
    panel.postedMessages
      .filter(({ msg }) => msg.method === "tools/call" && msg.params.name === "worker_ui_settings")
      .map(({ msg }) => msg.params.arguments)
      .filter((args) => !action || args.action === action);
  return { ...panel, broker, calls };
}

async function until(what, predicate) {
  for (let i = 0; i < 150; i += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail(`did not happen: ${what}`);
}

async function openSettings(options) {
  const panel = bootSettings(options);
  panel.completeHandshake();
  assert.ok(panel.byId.get("nav-settings"), "the header has a Settings tab");
  panel.byId.get("nav-settings").click();
  await until("the settings are read", () => panel.calls("read").length === 1 && !/Reading the settings/.test(textOf(panel)));
  return panel;
}

const rootOf = (panel) => panel.byId.get("settings-root");
const textOf = (panel) => rootOf(panel)?.textContent ?? "";
const section = (panel, id) => {
  const card = rootOf(panel)?.querySelector(`[data-section="${id}"]`);
  assert.ok(card, `the section ${id} is on the page`);
  return card;
};
const row = (panel, id) => section(panel, "keys").querySelector(`[data-provider="${id}"]`);
const bar = (panel) => rootOf(panel).querySelector(".settings-bar");
const isShown = (node) => {
  for (let at = node; at; at = at.parentNode) if (at.hidden) return false;
  return true;
};
const buttons = (scope) => scope.querySelectorAll("button").filter(isShown);
const button = (scope, name) => {
  const found = buttons(scope).find((node) => (node.getAttribute("aria-label") ?? node.textContent) === name);
  assert.ok(found, `the button "${name}" is shown; there are: ${buttons(scope).map((node) => node.getAttribute("aria-label") ?? node.textContent).join(" | ")}`);
  return found;
};
const labelled = (scope, name) => {
  const label = scope.querySelectorAll("label").filter(isShown).find((node) => node.textContent.startsWith(name));
  assert.ok(label, `the field "${name}" is shown; there are: ${scope.querySelectorAll("label").map((node) => node.textContent).join(" | ")}`);
  return label.querySelector("input") ?? label.querySelector("select");
};
const type = (input, value) => {
  input.value = value;
  input.dispatchEvent({ type: "input" });
};
const pick = (select, value) => {
  select.value = value;
  select.dispatchEvent({ type: "change" });
};
const check = (input, checked = true) => {
  input.checked = checked;
  input.dispatchEvent({ type: "change" });
};
const steps = (scope) => scope.querySelectorAll(".chain-edit-step");
const lastPatch = (panel) => panel.calls("save").at(-1)?.patch;

async function save(panel) {
  const before = panel.calls("save").length;
  button(bar(panel), "Save").click();
  await until("the save is answered", () => panel.calls("save").length > before && !/Saving/.test(bar(panel).textContent));
}

test("the page reads the settings once at the start, without the token, and again when the view is opened again", async () => {
  const panel = bootSettings();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(panel.calls().length, 0, "nothing before the host has answered");
  panel.completeHandshake();
  panel.byId.get("nav-settings").click();
  await until("the settings are read", () => /Provider keys/.test(textOf(panel)));
  assert.deepEqual(panel.calls(), [{ action: "read" }]);

  check(labelled(section(panel, "more"), "Update alerts"));
  panel.broker.state.settings = sampleSettings({ compaction: { transcriptThresholdKb: 900 } });
  const visit = async () => {
    panel.byId.get("nav-workers").click();
    panel.byId.get("nav-settings").click();
    await new Promise((resolve) => setTimeout(resolve, 30));
  };
  await visit();
  assert.equal(labelled(section(panel, "more"), "Update alerts").checked, true, "a draft stays");
  button(bar(panel), "Discard").click();
  const before = section(panel, "more");
  await visit();
  assert.equal(labelled(section(panel, "more"), "Transcript size").value, "900", "a change from outside is shown");
  assert.notEqual(section(panel, "more"), before);
  const shown = section(panel, "more");
  await visit();
  assert.equal(section(panel, "more"), shown, "without a change the page stays as it is");
});

test("the first screen offers the setup until it is done or skipped", async () => {
  for (const [changes, isOffered] of [[{ completed: false }, true], [{ completed: false, skipped: true }, false], [{}, false]]) {
    const started = [];
    const panel = bootSettings({
      answers: { read: (_, state) => ({ ...fakeBroker().answer({ action: "read" }), settings: { ...state.settings, ...changes } }) },
      globals: { ...BROWSER, IgnisSetup: { start: () => started.push(true) } },
    });
    panel.window.IgnisSetup = { start: () => started.push(true) };
    panel.completeHandshake();
    await until("the settings are read", () => panel.calls("read").length === 1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const notice = panel.byId.get("setup-notice");
    assert.equal(notice.hidden, !isOffered);
    if (!isOffered) continue;
    button(notice, "Start setup").click();
    assert.equal(started.length, 1);
    assert.equal(panel.byId.get("view-settings").hidden, false);
    assert.equal(panel.byId.get("setup-root").hidden, false);
    assert.equal(rootOf(panel).hidden, true);
  }
});

test("the offer on the first screen goes back to a setup that is open, and does not throw a draft away", async () => {
  const started = [];
  const panel = await openSettings({
    answers: { read: (_, state) => ({ ...fakeBroker().answer({ action: "read" }), settings: { ...state.settings, completed: false } }) },
  });
  panel.window.IgnisSetup = { start: () => started.push(true) };
  const offer = () => {
    panel.byId.get("nav-workers").click();
    button(panel.byId.get("setup-notice"), "Start setup").click();
    assert.equal(panel.byId.get("view-settings").hidden, false);
  };
  check(labelled(section(panel, "more"), "Update alerts"));
  offer();
  assert.equal(started.length, 0);
  assert.equal(labelled(section(panel, "more"), "Update alerts").checked, true);
  assert.match(bar(panel).textContent, /Save or discard your changes first\./);
  button(bar(panel), "Discard").click();
  offer();
  assert.equal(started.length, 1);
  offer();
  assert.equal(started.length, 1, "the open setup is shown again, not started again");
  assert.equal(panel.byId.get("setup-root").hidden, false);
});

test("a view opened before the host has answered is read after the handshake", async () => {
  const panel = bootSettings();
  assert.ok(panel.byId.get("nav-settings"), "the header has a Settings tab");
  panel.byId.get("nav-settings").click();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(panel.calls().length, 0);
  panel.completeHandshake();
  await until("the settings are read", () => /Provider keys/.test(textOf(panel)));
});

test("Settings hides the parts of Workers and stops their polling, and Workers brings both back", async () => {
  const panel = bootSettings();
  panel.completeHandshake();
  await new Promise((resolve) => setImmediate(resolve));
  const parts = ["telemetry-bar", "filter-toolbar", "view-workers", "action-bar", "header-controls"].map((id) => {
    assert.ok(panel.byId.get(id), `#${id} is in the page`);
    return panel.byId.get(id);
  });
  assert.equal(panel.byId.get("view-settings").hidden, true);
  assert.equal(panel.intervals.size, 1);

  panel.byId.get("nav-settings").click();
  assert.deepEqual(parts.map((part) => part.hidden), parts.map(() => true));
  assert.equal(panel.byId.get("view-settings").hidden, false);
  assert.equal(panel.byId.get("nav-settings").getAttribute("aria-selected"), "true");
  assert.equal(panel.byId.get("nav-workers").getAttribute("aria-selected"), "false");
  assert.equal(panel.document.activeElement, panel.byId.get("settings-title"));
  assert.equal(panel.intervals.size, 0);

  panel.byId.get("nav-workers").click();
  assert.deepEqual(parts.map((part) => part.hidden), parts.map(() => false));
  assert.equal(panel.byId.get("view-settings").hidden, true);
  assert.equal(panel.byId.get("nav-workers").getAttribute("aria-selected"), "true");
  assert.equal(panel.intervals.size, 1);
});

test("the raw page without the script of the settings says that they could not be loaded", () => {
  const panel = bootPanelSandbox();
  panel.completeHandshake();
  assert.ok(panel.byId.get("nav-settings"), "the header has a Settings tab");
  panel.byId.get("nav-settings").click();
  assert.equal(textOf(panel), "The settings could not be loaded.");
});

test("the answer of read is shown in its sections, and nothing is changed yet", async () => {
  const panel = await openSettings();
  assert.match(row(panel, "deepseek").textContent, /DeepSeek.*Key saved/);
  assert.match(row(panel, "openrouter").textContent, /OpenRouter.*No key/);
  assert.match(row(panel, "anthropic").textContent, /Anthropic.*Key set in the environment/);
  const workers = section(panel, "workers");
  assert.equal(labelled(workers, "Use plugin workers").checked, true);
  assert.equal(labelled(workers, "Provider").value, "deepseek");
  assert.match(workers.textContent, /deepseek-flash/);
  assert.match(workers.textContent, /Effort: high/);
  assert.equal(labelled(workers, "Workers at once").value, "4");
  assert.match(section(panel, "review").textContent, /Claude Code.*medium.*Antigravity.*gemini-4-neon-high/);
  assert.equal(labelled(section(panel, "plan"), "Off").checked, true);
  assert.match(section(panel, "mcp").textContent, /context7/);
  assert.equal(labelled(section(panel, "more"), "Not sure").checked, true);
  assert.equal(labelled(section(panel, "more"), "Transcript size").value, "550");
  assert.equal(bar(panel).hidden, true);
  assert.deepEqual(panel.calls().map(({ action }) => action), ["read"]);
  assert.doesNotMatch(textOf(panel), /not set up yet/);
});

test("the warnings of read are shown as text", async () => {
  const base = fakeBroker().answer({ action: "read" });
  const panel = await openSettings({ answers: { read: () => ({ ...base, warnings: ["<b>one</b> stored chain is ignored"] }) } });
  assert.match(textOf(panel), /<b>one<\/b> stored chain is ignored/);
});

test("a read that fails is shown and can be repeated", async () => {
  const base = fakeBroker().answer({ action: "read" });
  let isFirst = true;
  const panel = await openSettings({
    answers: {
      read: () => {
        if (!isFirst) return base;
        isFirst = false;
        throw new Error("The broker is busy.");
      },
    },
  });
  assert.match(textOf(panel), /The broker is busy\./);
  button(rootOf(panel), "Try again").click();
  await until("the settings are read", () => /Provider keys/.test(textOf(panel)));
});

test("damaged settings show only the message, the path and the command, with Copy", async () => {
  const copied = [];
  const damaged = { path: "C:/data/onboarding.json", message: "onboarding.json is not valid JSON", resetCommand: "broker onboarding --reset" };
  const base = fakeBroker().answer({ action: "read" });
  const panel = await openSettings({
    answers: { read: () => ({ ...base, settings: null, damaged }) },
    globals: { ...BROWSER, navigator: { clipboard: { writeText: async (text) => copied.push(text) } } },
  });
  for (const text of Object.values(damaged)) assert.ok(textOf(panel).includes(text), text);
  assert.equal(rootOf(panel).querySelectorAll("[data-section]").length, 0);
  assert.deepEqual(buttons(rootOf(panel)).map((node) => node.textContent), ["Copy"]);
  button(rootOf(panel), "Copy").click();
  await until("the copy is reported", () => /Copied\./.test(textOf(panel)));
  assert.deepEqual(copied, [damaged.resetCommand]);
});

test("the setup is offered at the top before it is done and at the end after it, only when its script is there", async (t) => {
  const { default: fs } = await import("node:fs");
  const { existsSync } = fs;
  t.mock.method(fs, "existsSync", (file) => !String(file).endsWith("setup.js") && existsSync(file));
  const unfinished = { read: (_, state) => ({ ...fakeBroker().answer({ action: "read" }), settings: { ...state.settings, completed: false } }) };
  const without = await openSettings({ answers: unfinished });
  assert.match(textOf(without), /Ignis Swarm is not set up yet\./);
  assert.equal(buttons(rootOf(without)).some((node) => node.textContent === "Start setup"), false);

  const started = [];
  const IgnisSetup = { start: () => started.push(true) };
  const first = await openSettings({ answers: unfinished, globals: { ...BROWSER, IgnisSetup } });
  button(rootOf(first), "Start setup").click();
  assert.equal(started.length, 1);
  assert.equal(rootOf(first).hidden, true);
  assert.equal(first.byId.get("setup-root").hidden, false);
  first.window.IgnisSettings.open();
  assert.equal(rootOf(first).hidden, false);
  assert.equal(first.byId.get("setup-root").hidden, true);

  const done = await openSettings({ globals: { ...BROWSER, IgnisSetup } });
  check(labelled(section(done, "more"), "Update alerts"));
  button(rootOf(done), "Run the setup again").click();
  assert.equal(started.length, 1, "an unsaved change is not thrown away");
  assert.match(bar(done).textContent, /Save or discard your changes first\./);
  button(bar(done), "Discard").click();
  button(rootOf(done), "Run the setup again").click();
  assert.equal(started.length, 2);
});

test("only the changed sections are sent, and the answer is the new base", async () => {
  const notices = ["The step was not checked."];
  const panel = await openSettings({
    answers: { save: ({ patch }, state) => ({ settings: { ...state.settings, ...patch }, notices }) },
  });
  const more = section(panel, "more");
  check(labelled(more, "Update alerts"));
  assert.match(bar(panel).textContent, /1 section changed/);
  check(labelled(more, "Yes"));
  type(labelled(more, "Transcript size"), "700");
  assert.match(bar(panel).textContent, /1 section changed/);
  check(labelled(section(panel, "plan"), "Native subagent"));
  assert.match(bar(panel).textContent, /2 sections changed/);
  await save(panel);
  assert.deepEqual(panel.calls("save"), [
    {
      action: "save",
      token: TOKEN,
      patch: {
        planReview: { ...sampleSettings().planReview, strategy: "native_subagent" },
        updateAlerts: { enabled: true },
        executionModes: { paidPlan: true },
        compaction: { transcriptThresholdKb: 700 },
      },
    },
  ]);
  assert.match(bar(panel).textContent, /Saved\..*The step was not checked\./);
  assert.equal(buttons(bar(panel)).some((node) => node.textContent === "Save"), false);

  check(labelled(section(panel, "more"), "No"));
  await save(panel);
  assert.deepEqual(lastPatch(panel), { executionModes: { paidPlan: false } });
});

test("the code review has a toggle to use the plan only, saved with its section", async () => {
  const panel = await openSettings();
  const planOnly = () => labelled(section(panel, "review"), "Use my plan only");
  assert.equal(planOnly().checked, false);
  assert.ok(
    section(panel, "review").textContent.includes(
      "Claude Code and Codex steps ignore API keys set on this computer, so a review never bills them.",
    ),
  );
  check(planOnly());
  assert.match(bar(panel).textContent, /1 section changed/);
  await save(panel);
  assert.deepEqual(lastPatch(panel), { externalCli: { planOnly: true } });
  assert.equal(planOnly().checked, true);
  check(planOnly(), false);
  await save(panel);
  assert.deepEqual(lastPatch(panel), { externalCli: { planOnly: false } });
});

test("a refused externalCli value is shown in the section of the code review", async () => {
  const panel = await openSettings({
    answers: {
      save: () => {
        throw new Error("externalCli.planOnly must be a boolean");
      },
    },
  });
  check(labelled(section(panel, "review"), "Use my plan only"));
  await save(panel);
  assert.match(section(panel, "review").textContent, /externalCli\.planOnly must be a boolean/);
});

test("Discard brings back what was read, and a change taken back is no change", async () => {
  const panel = await openSettings();
  const maximum = () => labelled(section(panel, "workers"), "Workers at once");
  pick(maximum(), "6");
  assert.equal(bar(panel).hidden, false);
  pick(maximum(), "4");
  assert.equal(bar(panel).hidden, true);
  pick(maximum(), "6");
  button(bar(panel), "Discard").click();
  assert.equal(maximum().value, "4");
  assert.equal(bar(panel).hidden, true);
  assert.equal(panel.calls("save").length, 0);
});

test("the workers send only their changed fields, and provider, model and effort always together", async () => {
  const panel = await openSettings();
  const workers = () => section(panel, "workers");
  assert.deepEqual(
    labelled(workers(), "Workers at once").options.map((option) => option.textContent),
    ["1", "2", "3", "4", "5", "6", "7", "8"],
  );
  check(labelled(workers(), "Sandbox"), false);
  pick(labelled(workers(), "Workers at once"), "2");
  await save(panel);
  assert.deepEqual(lastPatch(panel), { workers: { maxWorkers: 2, sandbox: false } });

  button(workers(), "Change the model").click();
  await until("the effort levels are there", () => /Let the model decide/.test(workers().textContent));
  check(labelled(workers(), "Let the model decide"));
  await save(panel);
  assert.deepEqual(lastPatch(panel), { workers: { provider: "deepseek", defaultModel: "deepseek-flash", defaultEffort: null } });
});

test("a new provider empties the model, and the saved one brings the saved model back", async () => {
  const panel = await openSettings();
  const workers = () => section(panel, "workers");
  pick(labelled(workers(), "Provider"), "anthropic");
  assert.match(workers().textContent, /No model chosen/);
  assert.doesNotMatch(workers().textContent, /Effort: high/);
  await until("the list is open", () => buttons(workers()).some((node) => /deepseek-plain/.test(node.textContent)));
  buttons(workers()).find((node) => /deepseek-plain/.test(node.textContent)).click();
  await save(panel);
  assert.deepEqual(lastPatch(panel), { workers: { provider: "anthropic", defaultModel: "deepseek-plain", defaultEffort: null } });

  pick(labelled(workers(), "Provider"), "deepseek");
  pick(labelled(workers(), "Provider"), "anthropic");
  assert.equal(buttons(bar(panel)).some((node) => node.textContent === "Save"), false);
});

test("a provider without a key says so and takes the key there", async () => {
  const saved = ({ provider }, state) => {
    state.providers = state.providers.map((entry) => (entry.id === provider ? { ...entry, key: "file" } : entry));
    return { saved: true, check: "no_balance", message: "The key is saved. ", warnings: ["The account has no balance."], providers: state.providers };
  };
  const panel = await openSettings({ answers: { key_save: saved } });
  const workers = () => section(panel, "workers");
  pick(labelled(workers(), "Provider"), "openrouter");
  assert.match(workers().textContent, /OpenRouter has no key/);
  type(labelled(workers(), "Key for OpenRouter"), SECRET);
  button(workers(), "Save key").click();
  await until("the key is saved", () => /The key is saved\. The account has no balance\./.test(workers().textContent));
  assert.doesNotMatch(workers().textContent, /OpenRouter has no key/);
  assert.equal(buttons(workers()).some((node) => node.textContent === "Save key"), false, "the form of the key is gone");
  assert.match(panel.document.activeElement.textContent, /The account has no balance\./, "the answer has the focus");
  assert.match(row(panel, "openrouter").textContent, /Key saved/);
  assert.equal(labelled(workers(), "Provider").value, "openrouter");
});

test("the answer about a key does not appear under another provider that was chosen meanwhile", async () => {
  const panel = await openSettings({ answers: { key_save: () => undefined } });
  const workers = () => section(panel, "workers");
  pick(labelled(workers(), "Provider"), "openrouter");
  type(labelled(workers(), "Key for OpenRouter"), SECRET);
  button(workers(), "Save key").click();
  await until("the key is sent", () => panel.calls("key_save").length === 1);
  pick(labelled(workers(), "Provider"), "deepseek");
  const { id } = panel.postedMessages.find(({ msg }) => msg.params?.arguments?.action === "key_save").msg;
  const providers = panel.broker.state.providers.map((entry) => (entry.id === "openrouter" ? { ...entry, key: "file" } : entry));
  const structuredContent = { saved: true, check: "ok", message: "The key is saved.", warnings: [], providers };
  panel.deliverFromHost({ jsonrpc: "2.0", id, result: { structuredContent } });
  await until("the key row knows it", () => /Key saved/.test(row(panel, "openrouter").textContent));
  assert.doesNotMatch(workers().textContent, /The key is saved\./);
});

test("a key that is typed as a model or an effort is not sent", async () => {
  const panel = await openSettings();
  const review = section(panel, "review");
  button(review, "Edit the steps").click();
  for (const value of ["sk-abcdefghijklmnopqrst", "user_a1B2c3D4e5F6g7H8i9J0", "oc-aB3dE6gH9jK2mN5pQ8-xY1zA4"]) {
    type(labelled(steps(review).at(-1), "Model"), value);
    button(bar(panel), "Save").click();
    await until("the refusal is shown", () => /looks like a key/.test(bar(panel).textContent));
    assert.equal(rootOf(panel).textContent.includes(value), false);
  }
  assert.match(review.textContent, /reviewRouting\.fallbackChain\[\d\]\.model looks like a key/);
  assert.equal(panel.calls("save").length, 0);
});

test("an edited chain drops the old single program and model", async () => {
  const old = { headlessBackend: "claude", headlessModel: "claude-old" };
  const panel = await openSettings({
    answers: {
      read: (_, state) => ({
        ...fakeBroker().answer({ action: "read" }),
        settings: { ...state.settings, reviewRouting: { ...state.settings.reviewRouting, ...old } },
      }),
    },
  });
  const review = section(panel, "review");
  button(review, "Edit the steps").click();
  button(review, "Add a step").click();
  type(labelled(steps(review).at(-1), "Model"), "gemini-4-neon-high");
  await save(panel);
  const { headlessBackend, headlessModel } = lastPatch(panel).reviewRouting;
  assert.deepEqual({ headlessBackend, headlessModel }, { headlessBackend: null, headlessModel: null });
});

test("a refusal is in the bar and in the section that it names, and the draft stays", async () => {
  const refusal = "invalid onboarding state: workers.maxWorkers must be an integer between 1 and 8";
  const panel = await openSettings({
    answers: {
      save: () => {
        throw new Error(refusal);
      },
    },
  });
  pick(labelled(section(panel, "workers"), "Workers at once"), "7");
  check(labelled(section(panel, "more"), "Update alerts"));
  await save(panel);
  assert.ok(bar(panel).textContent.includes(refusal));
  panel.advanceTime(SAVED_BAR_MS * 2);
  assert.ok(bar(panel).textContent.includes(refusal), "a refusal stays in the bar");
  assert.ok(section(panel, "workers").textContent.includes(refusal));
  assert.equal(section(panel, "more").textContent.includes(refusal), false);
  assert.equal(labelled(section(panel, "workers"), "Workers at once").value, "7");
  assert.match(bar(panel).textContent, /2 sections changed/);
  button(bar(panel), "Discard").click();
  assert.equal(section(panel, "workers").textContent.includes(refusal), false);
});

test("a save without an answer says that it may still have worked, and keeps the draft", async () => {
  const panel = await openSettings({ answers: { save: () => undefined } });
  check(labelled(section(panel, "more"), "Update alerts"));
  button(bar(panel), "Save").click();
  await until("the save is posted", () => panel.calls("save").length === 1);
  panel.advanceTime(120_000);
  await until("the end is reported", () => /no answer within .* may still have/.test(bar(panel).textContent));
  assert.equal(button(bar(panel), "Save").disabled, false);
});

test("a snapshot of the workers does not touch the form", async () => {
  const panel = await openSettings();
  const field = labelled(section(panel, "more"), "Transcript size");
  type(field, "7");
  panel.deliverFromHost({
    jsonrpc: "2.0",
    method: "ui/notifications/tool-result",
    params: { structuredContent: { version: 1, totals: {}, workers: [], selected: null } },
  });
  panel.tickIntervals();
  assert.equal(labelled(section(panel, "more"), "Transcript size"), field);
  assert.equal(field.value, "7");
  assert.equal(panel.byId.get("view-settings").hidden, false);
  assert.equal(panel.byId.get("telemetry-bar").hidden, true);
});

test("the model list is searched, shows 100 rows with context and prices, and counts the others", async () => {
  const models = Array.from({ length: 120 }, (_, i) => model(`vendor/model-n${String(i).padStart(3, "0")}x`));
  const panel = await openSettings({ answers: { models: () => ({ id: "deepseek", label: "DeepSeek", source: "live", error: null, incomplete: null, models }) } });
  const workers = section(panel, "workers");
  button(workers, "Change the model").click();
  await until("the list is open", () => workers.querySelectorAll(".model-row").length > 0);
  assert.equal(workers.querySelectorAll(".model-row").length, 100);
  assert.match(workers.textContent, /20 more models match/);
  assert.match(workers.querySelector(".model-row").textContent, /vendor\/model-n000x.*1M context.*\$0\.14 in, \$0\.28 out per 1M.*high, max/);
  type(labelled(workers, "Search"), "MODEL-N11");
  assert.equal(workers.querySelectorAll(".model-row").length, 10);
  assert.doesNotMatch(workers.textContent, /more models match/);
  type(labelled(workers, "Search"), "nothing like it");
  assert.match(workers.textContent, /No model matches\./);
  assert.equal(panel.calls("models").length, 1);
});

test("a model without levels gets no effort, and one with levels asks for it", async () => {
  const panel = await openSettings();
  const chosen = [];
  const { modelPicker } = panel.window.IgnisSettings.parts;
  const picker = modelPicker({ providerId: "deepseek", model: null, effort: null, needsEffort: true, onChange: (choice) => chosen.push({ ...choice }) });
  await until("the list is open", () => picker.querySelectorAll(".model-row").length === 2);
  picker.querySelectorAll(".model-row")[1].click();
  assert.match(picker.textContent, /This model has no effort levels/);
  button(picker, "Change the model").click();
  await until("the list is open again", () => picker.querySelectorAll(".model-row").length === 2);
  picker.querySelectorAll(".model-row")[0].click();
  assert.match(picker.textContent, /Choose an effort level\./);
  assert.doesNotMatch(picker.textContent, /Let the model decide/);
  check(labelled(picker, "max"));
  assert.deepEqual(chosen, [
    { model: "deepseek-plain", effort: null },
    { model: "deepseek-flash", effort: null },
    { model: "deepseek-flash", effort: "max" },
  ]);
});

test("a list that cannot be read leaves a free field for the model and the effort", async () => {
  const panel = await openSettings({
    answers: {
      models: () => {
        throw new Error("The provider refused the key.");
      },
    },
  });
  const workers = section(panel, "workers");
  button(workers, "Change the model").click();
  await until("the failure is shown", () => /The provider refused the key\./.test(workers.textContent));
  type(labelled(workers, "Model id"), " my-model ");
  type(labelled(workers, "Effort level"), "");
  await save(panel);
  assert.deepEqual(lastPatch(panel), { workers: { provider: "deepseek", defaultModel: "my-model", defaultEffort: null } });
});

test("a list that the provider did not give leaves the free fields, and is asked again", async () => {
  let isDown = true;
  const panel = await openSettings({
    answers: {
      models: ({ provider }) =>
        isDown
          ? { id: provider, label: provider, source: null, error: "The provider did not answer.", incomplete: null, models: [] }
          : { id: provider, label: provider, source: "live", error: null, incomplete: null, models: [model("deepseek-flash")] },
    },
  });
  const workers = section(panel, "workers");
  button(workers, "Change the model").click();
  await until("the failure is shown", () => /The provider did not answer\./.test(workers.textContent));
  assert.equal(labelled(workers, "Model id").value, "deepseek-flash");
  isDown = false;
  button(workers, "Try again").click();
  await until("the list is there", () => workers.querySelectorAll(".model-row").length === 1);
  assert.equal(workers.querySelector(".model-row").getAttribute("aria-pressed"), "true");
});

test("a list that comes after a newer one is not shown", async () => {
  const panel = await openSettings();
  const { store, modelPicker } = panel.window.IgnisSettings.parts;
  const waiting = [];
  store.models = () => new Promise((resolve) => waiting.push(resolve));
  const picker = modelPicker({ providerId: "deepseek", model: "old", effort: null, needsEffort: false, onChange() {} });
  button(picker, "Change the model").click();
  assert.equal(panel.document.activeElement, button(picker, "Close the list of models"));
  button(picker, "Close the list of models").click();
  button(picker, "Change the model").click();
  waiting[1]({ error: null, incomplete: null, models: [model("new-list")] });
  await until("the new list is there", () => /new-list/.test(picker.textContent));
  waiting[0]({ error: null, incomplete: null, models: [model("old-list")] });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.match(picker.textContent, /new-list/);
  assert.doesNotMatch(picker.textContent, /old-list/);
});

test("a saved step without a level that it needs asks for it at once, with the list closed", async () => {
  const step = { provider: "deepseek", model: "deepseek-flash", effort: null };
  const panel = await openSettings({
    answers: {
      read: (_, state) => ({
        ...fakeBroker().answer({ action: "read" }),
        settings: { ...state.settings, reviewRouting: { ...state.settings.reviewRouting, fallbackChain: [step] } },
      }),
      models: ({ provider }) => ({ id: provider, label: provider, source: "live", error: null, incomplete: null, models: [model("deepseek-flash")] }),
    },
  });
  const review = section(panel, "review");
  button(review, "Edit the steps").click();
  const asks = () => review.querySelectorAll("p").some((node) => isShown(node) && node.textContent === "Choose an effort level.");
  await until("the level is asked for", asks);
  assert.equal(review.querySelectorAll(".model-row").length, 0);
});

test("a saved step without a level says nothing about its model when the list cannot be read", async () => {
  const step = { provider: "openrouter", model: "vendor/a", effort: null };
  const panel = await openSettings({
    answers: {
      read: (_, state) => ({
        ...fakeBroker().answer({ action: "read" }),
        settings: { ...state.settings, reviewRouting: { ...state.settings.reviewRouting, fallbackChain: [step] } },
      }),
      models: ({ provider }) => ({ id: provider, label: provider, source: null, error: "No network.", incomplete: null, models: [] }),
    },
  });
  const review = section(panel, "review");
  button(review, "Edit the steps").click();
  await until("the list is asked", () => panel.calls("models").length === 1);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.doesNotMatch(review.textContent, /not in this list/);
});

test("a review step offers only the models that can review, and asks again for a level that is gone", async () => {
  const step = { provider: "deepseek", model: "deepseek-flash", effort: "gone" };
  const panel = await openSettings({
    answers: {
      read: (_, state) => ({
        ...fakeBroker().answer({ action: "read" }),
        settings: { ...state.settings, reviewRouting: { ...state.settings.reviewRouting, fallbackChain: [step] } },
      }),
      models: ({ provider }) => ({
        id: provider, label: provider, source: "live", error: null, incomplete: null,
        models: [model("deepseek-flash", { review: true }), model("gemini-helium-high", { review: false })],
      }),
    },
  });
  const review = section(panel, "review");
  button(review, "Edit the steps").click();
  button(review, "Change the model").click();
  await until("the list is there", () => review.querySelectorAll(".model-row").length > 0);
  assert.deepEqual(review.querySelectorAll(".model-row").map((node) => node.querySelector("code").textContent), ["deepseek-flash"]);
  assert.ok(review.querySelectorAll("p").some((node) => isShown(node) && node.textContent === "Choose an effort level."));
});

test("a step of Antigravity says that it needs a model only while it has none", async () => {
  const panel = await openSettings();
  const review = section(panel, "review");
  button(review, "Edit the steps").click();
  await until("the models are there", () => review.querySelectorAll(".chain-suggestion").length > 0);
  assert.doesNotMatch(review.textContent, /The step needs a model\./);
  const field = review.querySelectorAll("input").find((node) => node.value === "gemini-4-neon-high");
  type(field, "");
  assert.match(review.textContent, /The step needs a model\./);
  button(review, "gemini-4-neon-high").click();
  assert.doesNotMatch(review.textContent, /The step needs a model\./);
});

test("a new key leaves an open editor and an open question alone, and offers its provider there", async () => {
  const panel = await openSettings();
  const review = section(panel, "review");
  button(review, "Edit the steps").click();
  const heading = review.querySelector("h4");
  const deepseek = row(panel, "deepseek");
  button(deepseek, "Remove the key of DeepSeek").click();
  const openrouter = row(panel, "openrouter");
  button(openrouter, "Add the key of OpenRouter").click();
  type(labelled(openrouter, "Key for OpenRouter"), SECRET);
  button(openrouter, "Save key").click();
  await until("the key is saved", () => /The key is saved\./.test(openrouter.textContent));
  assert.equal(review.querySelector("h4"), heading);
  const offered = labelled(review, "Provider").children.map((node) => node.textContent);
  assert.ok(offered.includes("OpenRouter"), offered.join(", "));
  assert.equal(labelled(review, "Provider").value, "claude");
  assert.deepEqual(buttons(deepseek).map((node) => node.textContent), ["Remove", "Keep"]);
  button(openrouter, "Close the key of OpenRouter").click();
  assert.equal(panel.document.activeElement, button(openrouter, "Replace the key of OpenRouter"));
});

function assertNoSecret(panel) {
  assert.equal(JSON.stringify(panel.postedMessages).includes(SECRET), false, "the key is in no message");
  assert.equal(JSON.stringify(panel.postedMessages).includes(Buffer.from(SECRET).toString("base64")), false, "nor as base64");
  const walk = (node) => {
    assert.equal(node._textContent.includes(SECRET), false, "the key is in no text");
    for (const value of node.attributes.values()) assert.equal(value.includes(SECRET), false, "the key is in no attribute");
    for (const name of ["value", "title", "placeholder"]) assert.equal(String(node[name]).includes(SECRET), false, `the key is in no ${name}`);
    node.children.forEach(walk);
  };
  walk(panel.document.documentElement);
}

test("a key leaves the page only in its sealed box, and the field is emptied at once", async () => {
  const panel = await openSettings();
  button(row(panel, "openrouter"), "Add the key of OpenRouter").click();
  const field = labelled(row(panel, "openrouter"), "Key for OpenRouter");
  assert.equal(field.type, "password");
  assert.equal(field.getAttribute("autocomplete"), "off");
  assert.equal(field.getAttribute("spellcheck"), "false");
  type(field, SECRET);
  button(row(panel, "openrouter"), "Save key").click();
  assert.equal(field.value, "");
  await until("the key is saved", () => /The key is saved\./.test(row(panel, "openrouter").textContent));
  assert.deepEqual(panel.broker.state.opened, [SECRET]);
  assert.deepEqual(Object.keys(panel.calls("key_save")[0]).sort(), ["action", "boxId", "data", "iv", "panelKey", "provider", "token"]);
  assert.match(row(panel, "openrouter").textContent, /Key saved/);
  assertNoSecret(panel);
});

test("a refused key and a failed call leave an empty field and no trace of the key", async () => {
  let isRefused = true;
  const panel = await openSettings({
    answers: {
      key_save: (_, state) => {
        if (!isRefused) throw new Error("The key could not be read. Type it again.");
        isRefused = false;
        return { saved: false, check: "refused", message: "DeepSeek refused the key.", warnings: [], providers: state.providers };
      },
    },
  });
  const deepseek = row(panel, "deepseek");
  button(deepseek, "Replace the key of DeepSeek").click();
  for (const expected of [/DeepSeek refused the key\./, /The key could not be read\. Type it again\./]) {
    type(labelled(deepseek, "Key for DeepSeek"), SECRET);
    button(deepseek, "Save key").click();
    assert.equal(labelled(deepseek, "Key for DeepSeek").value, "");
    await until(`${expected}`, () => expected.test(deepseek.textContent));
    assertNoSecret(panel);
  }
  assert.equal(buttons(deepseek).some((node) => node.textContent === "Save without a check"), false);
});

test("an empty key is not sent", async () => {
  const panel = await openSettings();
  button(row(panel, "openrouter"), "Add the key of OpenRouter").click();
  type(labelled(row(panel, "openrouter"), "Key for OpenRouter"), "  ");
  button(row(panel, "openrouter"), "Save key").click();
  await until("the field asks for a key", () => /Type the key first\./.test(row(panel, "openrouter").textContent));
  assert.equal(panel.calls("key_open").length, 0);
});

test("a key that cannot be checked is saved after a question, in a new box", async () => {
  const panel = await openSettings({
    answers: {
      key_save: (args, state) => {
        state.opened.push(unseal(state.boxes, args));
        return args.unchecked
          ? { saved: true, check: "skipped", message: "The key is saved without a check.", warnings: ["Check it later."], providers: state.providers }
          : { saved: false, check: "unavailable", message: "OpenRouter did not answer.", warnings: [], providers: state.providers };
      },
    },
  });
  const openrouter = row(panel, "openrouter");
  button(openrouter, "Add the key of OpenRouter").click();
  type(labelled(openrouter, "Key for OpenRouter"), SECRET);
  button(openrouter, "Save key").click();
  await until("the question is there", () => /OpenRouter did not answer\..*Save it without a check\?/.test(openrouter.textContent));
  assertNoSecret(panel);
  type(labelled(openrouter, "Key for OpenRouter"), SECRET);
  button(openrouter, "Save without a check").click();
  await until("the key is saved", () => /The key is saved without a check\..*Check it later\./.test(openrouter.textContent));
  const [first, second] = panel.calls("key_save");
  assert.equal(first.unchecked, undefined);
  assert.equal(second.unchecked, true);
  assert.notEqual(first.boxId, second.boxId);
  assert.deepEqual(panel.broker.state.opened, [SECRET, SECRET]);
  assertNoSecret(panel);
});

test("without crypto.subtle there is no field but the command", async () => {
  const panel = await openSettings({ globals: { ...BROWSER, crypto: {} } });
  button(row(panel, "openrouter"), "Add the key of OpenRouter").click();
  assert.match(row(panel, "openrouter").textContent, /workers key set openrouter/);
  assert.equal(row(panel, "openrouter").querySelectorAll("input").length, 0);
  button(row(panel, "openrouter"), "Copy").click();
  await until("a copy that fails is reported", () => /Could not copy/.test(row(panel, "openrouter").textContent));
});

test("a key is removed after one question, and a key of the environment cannot be removed", async () => {
  const panel = await openSettings();
  assert.equal(buttons(row(panel, "anthropic")).some((node) => /Remove/.test(node.textContent)), false);
  assert.match(row(panel, "anthropic").textContent, /The environment wins over a key that is saved here\. Change the key where it is set\./);
  assert.deepEqual(buttons(row(panel, "anthropic")), [], "a key saved here would have no effect");
  const deepseek = row(panel, "deepseek");
  button(deepseek, "Remove the key of DeepSeek").click();
  assert.match(deepseek.textContent, /Remove the key\?/);
  button(deepseek, "Keep").click();
  assert.equal(panel.calls("key_remove").length, 0);
  button(deepseek, "Remove the key of DeepSeek").click();
  button(deepseek, "Remove").click();
  await until("the key is removed", () => /The key is removed\./.test(deepseek.textContent));
  assert.deepEqual(panel.calls("key_remove"), [{ action: "key_remove", token: TOKEN, provider: "deepseek" }]);
  assert.match(deepseek.textContent, /No key/);
});

test("the models are asked once per provider, and again after its key changed", async () => {
  const panel = await openSettings();
  const { store } = panel.window.IgnisSettings.parts;
  await Promise.all([store.models("deepseek"), store.models("deepseek")]);
  assert.equal(panel.calls("models").length, 1);
  const deepseek = row(panel, "deepseek");
  button(deepseek, "Replace the key of DeepSeek").click();
  type(labelled(deepseek, "Key for DeepSeek"), SECRET);
  button(deepseek, "Save key").click();
  await until("the key is saved", () => /The key is saved\./.test(deepseek.textContent));
  await store.models("deepseek");
  assert.equal(panel.calls("models").length, 2);
});

test("a chain is edited step by step, and looks for models only when it is opened", async () => {
  const panel = await openSettings();
  const review = section(panel, "review");
  assert.equal(panel.calls("detect").length, 0);
  button(review, "Edit the steps").click();
  assert.match(review.textContent, /Looking for the programs and models/);
  await until("the models are found", () => /claude-opus-5-5-medium/.test(review.textContent));
  assert.equal(panel.calls("detect").length, 1);
  assert.equal(steps(review).length, 2);

  button(review, "Add a step").click();
  button(review, "Move step 3 up").click();
  pick(labelled(steps(review)[1], "Provider"), "codex");
  assert.match(steps(review)[1].textContent, /Codex was not found on this computer\./);
  assert.match(steps(review)[1].textContent, /gpt-6-sol/);
  type(labelled(steps(review)[1], "Model"), "gpt-6-sol");
  button(review, "Move step 1 down").click();
  button(review, "Remove step 3").click();
  check(labelled(steps(review)[1], "max"));
  await save(panel);
  assert.deepEqual(lastPatch(panel), {
    reviewRouting: {
      ...sampleSettings().reviewRouting,
      fallbackChain: [
        { provider: "codex", model: "gpt-6-sol", effort: null },
        { provider: "claude", model: null, effort: "max" },
      ],
    },
  });
});

test("a Codex step has an effort to choose, or leaves it to Codex", async () => {
  const panel = await openSettings();
  const review = section(panel, "review");
  button(review, "Edit the steps").click();
  button(review, "Remove step 2").click();
  pick(labelled(steps(review)[0], "Provider"), "codex");
  const isLeftToCodex = () => labelled(steps(review)[0], "Of its own settings").checked;
  assert.equal(isLeftToCodex(), true);
  check(labelled(steps(review)[0], "xhigh"));
  await save(panel);
  assert.deepEqual(lastPatch(panel).reviewRouting.fallbackChain, [{ provider: "codex", model: null, effort: "xhigh" }]);
  button(review, "Edit the steps").click();
  assert.equal(labelled(steps(review)[0], "xhigh").checked, true);
  pick(labelled(steps(review)[0], "Provider"), "agy");
  pick(labelled(steps(review)[0], "Provider"), "codex");
  assert.equal(isLeftToCodex(), true, "another provider does not keep the effort");
});

const SAVED_BAR_MS = 5000;

async function changeWorkers(panel, count) {
  pick(labelled(section(panel, "workers"), "Workers at once"), count);
}

test("the bar of a save goes away by itself after some seconds", async () => {
  const panel = await openSettings();
  await changeWorkers(panel, "2");
  await save(panel);
  assert.match(bar(panel).textContent, /Saved\./);
  panel.advanceTime(SAVED_BAR_MS - 1);
  assert.equal(bar(panel).hidden, false);
  panel.advanceTime(1);
  assert.equal(bar(panel).hidden, true);
  const title = panel.document.activeElement;
  assert.equal(title.id, "settings-title", "the focus does not stay in a hidden bar");
  assert.equal(title.focusOptions?.preventScroll, true);
});

test("the bar goes away without taking the focus from another control", async () => {
  const panel = await openSettings();
  await changeWorkers(panel, "2");
  await save(panel);
  const field = labelled(section(panel, "workers"), "Workers at once");
  field.focus();
  panel.advanceTime(SAVED_BAR_MS);
  assert.equal(bar(panel).hidden, true);
  assert.equal(panel.document.activeElement, field);
});

test("a second save keeps its own bar for the whole time", async () => {
  const panel = await openSettings();
  await changeWorkers(panel, "2");
  await save(panel);
  panel.advanceTime(SAVED_BAR_MS - 1000);
  await changeWorkers(panel, "3");
  await save(panel);
  panel.advanceTime(SAVED_BAR_MS - 1);
  assert.match(bar(panel).textContent, /Saved\./);
  assert.equal(bar(panel).hidden, false);
  panel.advanceTime(1);
  assert.equal(bar(panel).hidden, true);
});

test("damaged settings read right after a save show their message, and the old bar does nothing", async () => {
  const damaged = { path: "C:/data/onboarding.json", message: "onboarding.json is not valid JSON", resetCommand: "broker onboarding --reset" };
  let isDamaged = false;
  const read = (_, state) => ({ ...fakeBroker().answer({ action: "read" }), settings: state.settings, ...(isDamaged ? { settings: null, damaged } : {}) });
  const panel = await openSettings({ answers: { read } });
  await changeWorkers(panel, "2");
  await save(panel);
  isDamaged = true;
  panel.byId.get("nav-workers").click();
  panel.byId.get("nav-settings").click();
  await until("the damage is shown", () => textOf(panel).includes(damaged.message));
  panel.advanceTime(SAVED_BAR_MS);
  assert.ok(textOf(panel).includes(damaged.resetCommand));
});

function groupsOf(node, itemClass) {
  const groups = [];
  for (const child of node.children) {
    if (child.className.includes("model-group")) groups.push([child.textContent]);
    else if (child.className.includes(itemClass)) (groups.at(-1) ?? groups[groups.push([]) - 1]).push((child.querySelector("code") ?? child).textContent);
  }
  return groups;
}

const listOf = (ids) => ({ id: "deepseek", label: "DeepSeek", source: "live", error: null, incomplete: null, models: ids.map((id) => model(id)) });

const LATEST = [
  "claude-opus-5-6",
  "claude-haiku-4-5-20251001",
  "deepseek/deepseek-v4-pro",
  "deepseek/deepseek-v4.1-flash",
  "deepseek/deepseek-v4.1-flash-1017",
  "moonshotai/kimi-k3",
  "meta-llama/llama-3.3-70b-instruct",
  "meta-llama/llama-3-8b-instruct",
  "openai/gpt-oss-20b",
  "openai/gpt-oss-120b",
  "openai/gpt-5.2",
  "x-ai/grok-4.7",
  "vendor/plain",
  "vendor/plain-1",
  "other/deepseek-v4-flash",
  "cohere/command-r",
  "cohere/command-r-08-2024",
  "cohere/command-r-03-2025",
  "vendor/model-4",
  "vendor/model-4.0",
  "vendor/dated-11",
  "mistralai/mixtral-4x7b-instruct",
  "mistralai/mixtral-8x7b-instruct",
];
const OLDER = [
  "claude-opus-5-20260514",
  "claude-3.7-opus",
  "claude-opus-4-20250514",
  "deepseek/deepseek-v4-flash",
  "deepseek/deepseek-v3-flash-0324",
  "moonshotai/Kimi-K2.6",
  "meta-llama/llama-3-70b-instruct",
  "openai/gpt-5-2025-08-07",
  "x-ai/grok-4.20",
  "vendor/dated-10-2025-12-01",
];

test("a list of models has the newest version of each model first, and the older versions apart", async () => {
  const ids = [...OLDER, ...LATEST];
  const panel = await openSettings({ answers: { models: () => listOf(ids) } });
  const workers = section(panel, "workers");
  button(workers, "Change the model").click();
  await until("the list is open", () => workers.querySelectorAll(".model-row").length > 0);
  const rows = () => groupsOf(workers.querySelector(".model-rows"), "model-row");
  assert.deepEqual(rows(), [["Latest", ...LATEST], ["Older versions", ...OLDER]]);
  type(labelled(workers, "Search"), "v4 flash");
  assert.deepEqual(rows(), [
    ["Latest", "deepseek/deepseek-v4.1-flash", "deepseek/deepseek-v4.1-flash-1017", "other/deepseek-v4-flash"],
    ["Older versions", "deepseek/deepseek-v4-flash"],
  ]);
  type(labelled(workers, "Search"), "grok-4.20");
  assert.deepEqual(rows(), [["Older versions", "x-ai/grok-4.20"]]);
});

test("a list without older versions has no group titles", async () => {
  const panel = await openSettings({ answers: { models: () => listOf(["a-1", "b-2"]) } });
  const workers = section(panel, "workers");
  button(workers, "Change the model").click();
  await until("the list is open", () => workers.querySelectorAll(".model-row").length > 0);
  assert.deepEqual(groupsOf(workers.querySelector(".model-rows"), "model-row"), [["a-1", "b-2"]]);
});

test("a save with a notice keeps the bar until it is closed", async () => {
  const panel = await openSettings({
    answers: { save: ({ patch }, state) => ({ settings: { ...state.settings, ...patch }, notices: ["The step was not checked."] }) },
  });
  check(labelled(section(panel, "more"), "Update alerts"));
  await save(panel);
  panel.advanceTime(SAVED_BAR_MS * 2);
  assert.equal(bar(panel).hidden, false);
  assert.match(bar(panel).textContent, /The step was not checked\./);
  button(bar(panel), "Close").click();
  assert.equal(bar(panel).hidden, true);
});

test("a change made after a save keeps the bar", async () => {
  const panel = await openSettings();
  await changeWorkers(panel, "2");
  await save(panel);
  await changeWorkers(panel, "3");
  panel.advanceTime(SAVED_BAR_MS * 2);
  assert.equal(bar(panel).hidden, false);
  assert.match(bar(panel).textContent, /1 section changed/);
});

test("a step on Claude Code offers its models, and an empty field means the latest Opus", async () => {
  const panel = await openSettings();
  const review = section(panel, "review");
  button(review, "Edit the steps").click();
  await until("the models are found", () => /claude-opus-5-5-medium/.test(review.textContent));
  const at = steps(review).findIndex((step) => /Empty: the latest Opus\./.test(step.textContent));
  assert.notEqual(at, -1, "no step says what an empty model means");
  const chips = steps(review)[at].querySelector(".chain-suggestions");
  assert.deepEqual(groupsOf(chips, "chain-suggestion"), [["Latest", "claude-opus-5-6"], ["Older versions", "claude-opus-5-5"]]);
  button(steps(review)[at], "claude-opus-5-5").click();
  assert.equal(labelled(steps(review)[at], "Model").value, "claude-opus-5-5");
  await save(panel);
  assert.equal(lastPatch(panel).reviewRouting.fallbackChain[at].model, "claude-opus-5-5");
});

test("the bar hides the page behind it when the app gives translucent colors", () => {
  const css = fs.readFileSync(new URL("../ui/settings.css", import.meta.url), "utf8");
  const [, rules] = /\n\.settings-bar \{([^}]*)\}/.exec(css);
  assert.match(rules, /background:[^;]*, var\(--bg-opaque\);/);
  const colors = fs.readFileSync(PANEL_PATH, "utf8").match(/--bg-opaque: [^;]+;/g);
  assert.equal(colors.length, 2, "one color for each theme");
  for (const color of colors) assert.match(color, /--bg-opaque: #[0-9A-F]{6};/);
});

test("a chain has 1 to 5 steps", async () => {
  const panel = await openSettings();
  const review = section(panel, "review");
  button(review, "Edit the steps").click();
  for (let i = 0; i < 3; i += 1) button(review, "Add a step").click();
  assert.equal(steps(review).length, 5);
  assert.equal(button(review, "Add a step").disabled, true);
  assert.equal(button(review, "Move step 1 up").disabled, true);
  assert.equal(button(review, "Move step 5 down").disabled, true);
  for (let i = 0; i < 4; i += 1) button(review, "Remove step 1").click();
  assert.equal(steps(review).length, 1);
  assert.equal(button(review, "Remove step 1").disabled, true);
});

test("another provider of a step clears its model and its effort, and offers only providers with a key", async () => {
  const changes = [];
  const panel = await openSettings();
  const { chainEditor } = panel.window.IgnisSettings.parts;
  const editor = chainEditor({
    steps: [{ provider: "openrouter", model: "vendor/a", effort: "high" }],
    providers: PROVIDERS,
    detected: DETECTED,
    startsOpen: true,
    onChange: (next) => changes.push(structuredClone(next)),
  });
  const provider = () => labelled(steps(editor)[0], "Provider");
  assert.deepEqual(provider().options.map((option) => option.value), ["agy", "claude", "codex", "deepseek", "openrouter", "anthropic"]);
  assert.match(editor.textContent, /vendor\/a/);
  pick(provider(), "claude");
  assert.deepEqual(changes, [[{ provider: "claude", model: null, effort: null }]]);
  assert.deepEqual(provider().options.map((option) => option.value), ["agy", "claude", "codex", "deepseek", "anthropic"]);
  pick(provider(), "deepseek");
  await until("the list is open", () => editor.querySelectorAll(".model-row").length === 2);
  editor.querySelectorAll(".model-row")[0].click();
  assert.match(editor.textContent, /Choose an effort level\./);
  check(labelled(editor, "high"));
  assert.deepEqual(changes.at(-1), [{ provider: "deepseek", model: "deepseek-flash", effort: "high" }]);
});

test("models that arrive while a step is typed do not replace its field", async () => {
  const waiting = [];
  const panel = await openSettings({ answers: { detect: () => void waiting.push(true) } });
  const review = section(panel, "review");
  button(review, "Edit the steps").click();
  const field = labelled(steps(review)[1], "Model");
  type(field, "gemini-");
  await until("detect is asked", () => waiting.length === 1);
  const { id } = panel.postedMessages.find(({ msg }) => msg.params?.arguments?.action === "detect").msg;
  panel.deliverFromHost({ jsonrpc: "2.0", id, result: { structuredContent: DETECTED } });
  await until("the models are found", () => /claude-opus-5-5-medium/.test(review.textContent));
  assert.equal(labelled(steps(review)[1], "Model"), field);
  assert.equal(field.value, "gemini-");
  button(steps(review)[1], "claude-opus-5-5-medium").click();
  assert.equal(field.value, "claude-opus-5-5-medium");
});

test("the plan review takes the steps of the code review, and no chain when it is off", async () => {
  const panel = await openSettings();
  const plan = section(panel, "plan");
  check(labelled(plan, "Steps of its own"));
  button(plan, "Copy the steps of the code review").click();
  await save(panel);
  assert.deepEqual(lastPatch(panel), {
    planReview: { ...sampleSettings().planReview, strategy: "chain", fallbackChain: sampleSettings().reviewRouting.fallbackChain },
  });
  check(labelled(section(panel, "plan"), "Off"));
  await save(panel);
  assert.deepEqual(lastPatch(panel), { planReview: sampleSettings().planReview });
});

test("a changed plan review drops the old single program and model", async () => {
  const old = { strategy: "headless_always", headlessBackend: "claude", headlessModel: "claude-old" };
  const read = (_, state) => ({
    ...fakeBroker().answer({ action: "read" }),
    settings: { ...state.settings, planReview: { ...state.settings.planReview, ...old } },
  });
  for (const change of [
    (plan) => check(labelled(plan, "Native subagent")),
    (plan) => {
      check(labelled(plan, "Steps of its own"));
      button(plan, "Copy the steps of the code review").click();
    },
  ]) {
    const panel = await openSettings({ answers: { read } });
    change(section(panel, "plan"));
    await save(panel);
    const { headlessBackend, headlessModel } = lastPatch(panel).planReview;
    assert.deepEqual({ headlessBackend, headlessModel }, { headlessBackend: null, headlessModel: null });
  }
});

test("servers are looked for on request, and Register acts at once and leaves the draft", async () => {
  const panel = await openSettings();
  check(labelled(section(panel, "more"), "Update alerts"));
  const mcp = section(panel, "mcp");
  button(mcp, "Look for MCP servers").click();
  await until("the servers are listed", () => /serena/.test(mcp.textContent));
  const rows = mcp.querySelectorAll(".mcp-row");
  assert.deepEqual(rows.map((node) => node.getAttribute("data-server")), ["serena", "notion"]);
  assert.equal(labelled(rows[0], "One per workspace").getAttribute("aria-label"), "One per workspace: serena");
  assert.deepEqual(rows.map((node) => labelled(node, "One per workspace").checked), [true, false]);
  assert.equal(button(mcp, "Register").disabled, true);
  check(labelled(rows[0], "serena"));
  button(mcp, "Register").click();
  check(labelled(rows[1], "notion"));
  assert.equal(button(mcp, "Register").disabled, true, "one registration at a time");
  await until("the server is managed", () => /Registered: serena/.test(mcp.textContent));
  assert.deepEqual(panel.calls("register_mcps"), [{ action: "register_mcps", token: TOKEN, servers: ["serena"], perWorkspace: ["serena"] }]);
  assert.deepEqual(mcp.querySelectorAll(".mcp-row").map((node) => node.getAttribute("data-server")), ["notion"]);
  assert.match(bar(panel).textContent, /1 section changed/);
  assert.equal(labelled(section(panel, "more"), "Update alerts").checked, true);
});

const HOSTILE = '<img src=x onerror="alert(1)">-lsp';
const CODE = {
  server: "serena",
  kind: "serena",
  managed: false,
  mcpls: { available: true, path: "mcpls", install: { command: "install-mcpls", note: "A note." }, isSetUp: false },
  found: [{ name: "serena", kind: "serena" }, { name: HOSTILE, kind: "other" }],
};

async function openCode(answers = {}) {
  const chosen = (server, state) => {
    state.settings = { ...state.settings, codeIntelligence: { server }, brokerManagedServers: ["context7", server].filter(Boolean) };
    const mcpls = { ...CODE.mcpls, isSetUp: server === "mcpls" };
    return { ...CODE, server, managed: server === "mcpls", mcpls, message: `Agents use ${server} now.`, settings: state.settings };
  };
  const base = fakeBroker().answer({ action: "read" });
  const settings = sampleSettings({ codeIntelligence: { server: "serena" } });
  const panel = await openSettings({
    answers: {
      read: () => ({ ...base, settings }),
      code_status: () => CODE,
      code_use: ({ server }, state) => chosen(server, state),
      code_set_up: (_, state) => chosen("mcpls", state),
      ...answers,
    },
  });
  const code = section(panel, "code");
  assert.match(code.textContent, /In use: serena/);
  button(code, "Change code intelligence").click();
  return { panel, code };
}

test("Settings shows the code intelligence in use and changes it at once, with names as text", async () => {
  const { panel, code } = await openCode();
  await until("the options are there", () => /None/.test(code.textContent));
  assert.equal(labelled(code, "Use what I have: serena").checked, true);
  assert.equal(button(code, "Use this choice").disabled, true);
  assert.ok(code.textContent.includes(`Use what I have: ${HOSTILE}`));
  assert.equal(code.querySelectorAll("img").length, 0);

  check(labelled(section(panel, "more"), "Update alerts"));
  check(labelled(code, `Use what I have: ${HOSTILE}`));
  button(code, "Use this choice").click();
  await until("the choice is saved", () => code.textContent.includes(`In use: ${HOSTILE}`));
  assert.deepEqual(panel.calls("code_use"), [{ action: "code_use", token: TOKEN, server: HOSTILE }]);
  assert.ok(section(panel, "mcp").textContent.includes(HOSTILE), "the list of managed servers follows");
  assert.match(bar(panel).textContent, /1 section changed/, "a draft stays");
  assert.equal(panel.calls("save").length, 0);

  check(labelled(code, "None"));
  button(code, "Use this choice").click();
  await until("none is saved", () => /In use: none/.test(code.textContent));
  assert.equal(panel.calls("code_use").at(-1).server, null);
  button(code, "Close code intelligence").click();
  assert.equal(code.querySelectorAll("input").length, 0);
});

test("Settings sets up mcpls once and does not start the setup meanwhile", async () => {
  const { panel, code } = await openCode();
  await until("the options are there", () => /None/.test(code.textContent));
  check(labelled(code, "Install mcpls"));
  const setUp = button(code, "Set up");
  setUp.click();
  setUp.click();
  button(rootOf(panel), "Run the setup again").click();
  assert.equal(rootOf(panel).hidden, false);
  assert.match(bar(panel).textContent, /Wait until the code intelligence is saved\./);
  await until("mcpls is in use", () => /In use: mcpls/.test(code.textContent));
  assert.equal(panel.calls("code_set_up").length, 1);
  assert.equal(labelled(code, "mcpls, set up by Ignis").checked, true);
});

test("Settings offers to set up mcpls again when its registration does not work any more", async () => {
  const moved = { ...CODE, server: "mcpls", kind: "mcpls", managed: true, found: [{ name: "mcpls", kind: "mcpls" }] };
  const { panel, code } = await openCode({ code_status: () => moved });
  await until("the options are there", () => /None/.test(code.textContent));
  assert.match(code.textContent, /mcpls, set up by Ignis.*must be set up again/);
  check(labelled(code, "Install mcpls"));
  button(code, "Set up").click();
  await until("mcpls is set up", () => /Agents use mcpls now\./.test(code.textContent));
  assert.equal(panel.calls("code_set_up").length, 1);
  assert.equal(labelled(code, "mcpls, set up by Ignis").checked, true);
  assert.doesNotMatch(code.textContent, /Install mcpls|must be set up again/);
});

test("a status or a choice that fails is shown in the section of code intelligence", async () => {
  let isFirst = true;
  const refuse = (text) => {
    throw new Error(text);
  };
  const { code } = await openCode({
    code_status: () => {
      if (!isFirst) return CODE;
      isFirst = false;
      return refuse("servers.json cannot be read.");
    },
    code_use: () => refuse("The choice was not saved."),
  });
  await until("the failure is shown", () => /servers\.json cannot be read\./.test(code.textContent));
  button(code, "Change code intelligence").click();
  await until("the options are there", () => /None/.test(code.textContent));
  check(labelled(code, "None"));
  button(code, "Use this choice").click();
  await until("the refusal is shown", () => /The choice was not saved\./.test(code.textContent));
  assert.match(code.textContent, /In use: serena/);
  assert.equal(button(code, "Use this choice").disabled, false);
});

test("Change shows the server that is in use now and moves the focus into the choice and back", async () => {
  const fresh = { ...CODE, server: HOSTILE, kind: "other" };
  const { panel, code } = await openCode({ code_status: () => fresh });
  await until("the options are there", () => /None/.test(code.textContent));
  assert.ok(code.textContent.includes(`In use: ${HOSTILE}`));
  const inUse = labelled(code, `Use what I have: ${HOSTILE}`);
  assert.equal(inUse.checked, true);
  assert.equal(panel.document.activeElement, inUse);
  button(code, "Close code intelligence").click();
  assert.equal(panel.document.activeElement, button(code, "Change code intelligence"));
});

test("a status that cannot be read gets the focus", async () => {
  const code_status = () => {
    throw new Error("servers.json cannot be read.");
  };
  const { panel, code } = await openCode({ code_status });
  await until("the failure is shown", () => /servers\.json cannot be read\./.test(code.textContent));
  assert.equal(panel.document.activeElement.textContent, "servers.json cannot be read.");
  assert.equal(button(code, "Change code intelligence").disabled, false);
});

const EXTRA_HINT = "Off: a worker stops when the limits of your plan are reached. On: it goes on, and your Claude account pays for it.";
const NO_TERMINAL = "These workers edit files in a worktree of their own and have no terminal.";
const planModel = (id, changes = {}) => ({
  id,
  label: id,
  contextWindow: null,
  maxOutputTokens: null,
  efforts: ["low", "high"],
  defaultEffort: null,
  prices: null,
  needsCredits: false,
  review: false,
  ...changes,
});
const PLAN_MODELS = [planModel("claude-one-5"), planModel("claude-two-5", { needsCredits: true }), planModel("claude-three-5", { efforts: null })];
const planAnswers = (workers = {}, answers = {}) => ({
  read: (_, state) => {
    state.settings = { ...state.settings, workers: { ...state.settings.workers, allowExtraUsage: false, ...workers } };
    return {
      ...fakeBroker().answer({ action: "read" }),
      settings: state.settings,
      providers: state.providers,
      planProviders: [{ id: "claude-code", label: "Claude Code (your plan)" }],
    };
  },
  models: ({ provider }) => ({
    id: provider,
    label: provider,
    source: "live",
    error: null,
    incomplete: null,
    models: provider === "claude-code" ? PLAN_MODELS : [model("deepseek-flash")],
  }),
  ...answers,
});
const SAVED_PLAN = { provider: "claude-code", defaultModel: "claude-one-5", defaultEffort: "high" };
const hasField = (scope, name) => scope.querySelectorAll("label").filter(isShown).some((node) => node.textContent.startsWith(name));
const modelRows = (scope) => scope.querySelectorAll(".model-row");
const providerNames = (scope) => labelled(scope, "Provider").options.map((option) => option.textContent);

test("Claude Code is chosen without a key, with its models, efforts and extra usage", async () => {
  const panel = await openSettings({ answers: planAnswers() });
  const workers = () => section(panel, "workers");
  assert.deepEqual(providerNames(workers()), ["DeepSeek", "OpenRouter", "Anthropic", "Claude Code (your plan)"]);
  assert.equal(hasField(workers(), "Allow extra usage"), false);
  assert.equal(row(panel, "claude-code"), null, "it has no row for a key");

  pick(labelled(workers(), "Provider"), "claude-code");
  await until("the models are listed", () => modelRows(workers()).length === 3);
  assert.doesNotMatch(workers().textContent, /[Kk]ey/);
  assert.deepEqual(modelRows(workers()).map((node) => node.textContent), [
    "claude-one-5effort low, high",
    "claude-two-5needs usage credits · effort low, high",
    "claude-three-5",
  ]);
  assert.equal(labelled(workers(), "Allow extra usage").checked, false);
  assert.ok(workers().textContent.includes(EXTRA_HINT));
  assert.equal(hasField(workers(), "Sandbox"), false);
  assert.ok(workers().textContent.includes(NO_TERMINAL));

  modelRows(workers())[1].click();
  check(labelled(workers(), "high"));
  check(labelled(workers(), "Allow extra usage"));
  await save(panel);
  assert.deepEqual(lastPatch(panel), {
    workers: { provider: "claude-code", defaultModel: "claude-two-5", defaultEffort: "high", allowExtraUsage: true },
  });
  assert.equal(labelled(workers(), "Allow extra usage").checked, true);
  assert.equal(panel.broker.state.settings.workers.sandbox, true);
});

test("the switch of extra usage is saved alone, in both directions", async () => {
  const panel = await openSettings({ answers: planAnswers(SAVED_PLAN) });
  const extra = () => labelled(section(panel, "workers"), "Allow extra usage");
  check(extra());
  await save(panel);
  assert.deepEqual(lastPatch(panel), { workers: { allowExtraUsage: true } });
  check(extra(), false);
  await save(panel);
  assert.deepEqual(lastPatch(panel), { workers: { allowExtraUsage: false } });
  assert.equal(panel.calls("models").length, 0, "Claude Code is not asked for it");
});

test("a change of provider takes back what the new one does not show, and the saved one brings its model back", async () => {
  const panel = await openSettings({ answers: planAnswers(SAVED_PLAN) });
  const workers = () => section(panel, "workers");
  check(labelled(workers(), "Allow extra usage"));
  pick(labelled(workers(), "Provider"), "deepseek");
  assert.equal(hasField(workers(), "Allow extra usage"), false);
  assert.doesNotMatch(workers().textContent, /have no terminal/);
  check(labelled(workers(), "Sandbox"), false);
  pick(labelled(workers(), "Provider"), "claude-code");
  assert.match(workers().textContent, /claude-one-5.*Effort: high/);
  assert.equal(labelled(workers(), "Allow extra usage").checked, false);
  assert.equal(bar(panel).hidden, true, "nothing is left to save");

  check(labelled(workers(), "Allow extra usage"));
  pick(labelled(workers(), "Provider"), "deepseek");
  await until("the models are listed", () => modelRows(workers()).length === 1);
  modelRows(workers())[0].click();
  await save(panel);
  assert.deepEqual(lastPatch(panel), { workers: { provider: "deepseek", defaultModel: "deepseek-flash", defaultEffort: null } });
});

test("a status error of Claude Code shows its message and Try again, without a free field", async () => {
  const problem = "Claude Code is not signed in. Run `claude` in a terminal and sign in. <b>now</b>";
  let isSignedIn = false;
  const { models } = planAnswers();
  const answers = planAnswers({}, {
    models: (args) => {
      if (!isSignedIn) throw new Error(problem);
      return models(args);
    },
  });
  const panel = await openSettings({ answers });
  const workers = section(panel, "workers");
  pick(labelled(workers, "Provider"), "claude-code");
  await until("the problem is shown", () => workers.textContent.includes(problem));
  assert.equal(hasField(workers, "Model id"), false);
  assert.equal(hasField(workers, "Effort level"), false);
  button(workers, "Try again").click();
  await until("it is asked again", () => panel.calls("models").length === 2 && workers.textContent.includes(problem));
  isSignedIn = true;
  button(workers, "Try again").click();
  await until("the models are listed", () => modelRows(workers).length === 3);
  assert.equal(workers.textContent.includes(problem), false);
});

test("the models of Claude Code that come after another provider was chosen are not shown", async () => {
  const { models } = planAnswers();
  const panel = await openSettings({ answers: planAnswers({}, { models: (args) => (args.provider === "claude-code" ? undefined : models(args)) }) });
  const workers = section(panel, "workers");
  pick(labelled(workers, "Provider"), "claude-code");
  await until("the models are asked", () => panel.calls("models").length === 1);
  pick(labelled(workers, "Provider"), "deepseek");
  const { id } = panel.postedMessages.find(({ msg }) => msg.params?.arguments?.action === "models").msg;
  panel.deliverFromHost({ jsonrpc: "2.0", id, result: { structuredContent: models({ provider: "claude-code" }) } });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.doesNotMatch(workers.textContent, /claude-|usage credits/);
  assert.match(workers.textContent, /deepseek-flash/);
});

test("a review step does not offer Claude Code on the plan as a provider", async () => {
  const panel = await openSettings({ answers: planAnswers(SAVED_PLAN) });
  const review = section(panel, "review");
  button(review, "Edit the steps").click();
  assert.deepEqual(providerNames(steps(review)[0]), ["Antigravity", "Claude Code", "Codex", "DeepSeek", "Anthropic"]);
});

test("without planProviders the workers offer only the providers with a key", async () => {
  const panel = await openSettings();
  const workers = section(panel, "workers");
  assert.deepEqual(providerNames(workers), ["DeepSeek", "OpenRouter", "Anthropic"]);
  assert.equal(hasField(workers, "Sandbox"), true);
  assert.equal(hasField(workers, "Allow extra usage"), false);
});

test("extra usage that is saved as on stays in sight with another provider, and is turned off alone", async () => {
  const saved = { allowExtraUsage: true };
  const panel = await openSettings({ answers: planAnswers(saved) });
  const workers = () => section(panel, "workers");
  const extra = () => labelled(workers(), "Allow extra usage");
  assert.equal(extra().checked, true);
  assert.ok(workers().textContent.includes(`For Claude Code workers. ${EXTRA_HINT}`));
  assert.equal(hasField(workers(), "Sandbox"), true);

  check(extra(), false);
  assert.equal(extra().checked, false, "it stays until the save");
  check(extra());
  assert.equal(bar(panel).hidden, true, "it can be turned on again");

  check(extra(), false);
  pick(labelled(workers(), "Provider"), "claude-code");
  assert.equal(extra().checked, false, "a toggle that stays keeps its change");
  assert.doesNotMatch(workers().textContent, /For Claude Code workers\./);
  pick(labelled(workers(), "Provider"), "deepseek");
  assert.equal(extra().checked, false);
  await save(panel);
  assert.deepEqual(lastPatch(panel), { workers: { allowExtraUsage: false } });
  assert.equal(hasField(workers(), "Allow extra usage"), false, "saved as off, it is only for Claude Code");
});

const UNKNOWN = /It is not known if your last save was made\. Save again to set what this page shows\./;
const LANDED = /The settings were read again: the change is saved\./;

/** `mode.save` is "land" (saved, the answer is lost), "lose" (not saved, no answer), "refuse" or "ok"; `mode.isDown` makes every read fail. */
async function openUnsteady(workers = {}) {
  const mode = { save: "land", isDown: false };
  const apply = ({ patch }, state) => {
    state.settings = { ...state.settings, ...patch, workers: { ...state.settings.workers, ...patch.workers } };
  };
  const panel = await openSettings({
    answers: planAnswers({}, {
      read: (_, state) => {
        if (mode.isDown) throw new Error("The broker is busy.");
        if (state.settings.workers.allowExtraUsage === undefined) apply({ patch: { workers: { allowExtraUsage: false, ...workers } } }, state);
        return {
          ...fakeBroker().answer({ action: "read" }),
          settings: state.settings,
          planProviders: [{ id: "claude-code", label: "Claude Code (your plan)" }],
        };
      },
      save: (args, state) => {
        if (mode.save === "refuse") throw new Error("workers.maxWorkers was refused");
        if (mode.save !== "lose") apply(args, state);
        return mode.save === "ok" ? { settings: state.settings, notices: [] } : undefined;
      },
    }),
  });
  const saveLost = async () => {
    const before = panel.calls("save").length;
    const reads = panel.calls("read").length;
    button(bar(panel), "Save").click();
    await until("the save is posted", () => panel.calls("save").length > before);
    await new Promise((resolve) => setTimeout(resolve, 10));
    panel.advanceTime(120_000);
    await until("the settings are read again", () => panel.calls("read").length > reads && !/Saving/.test(bar(panel).textContent));
  };
  const extra = () => labelled(section(panel, "workers"), "Allow extra usage");
  const hasSave = () => !bar(panel).hidden && buttons(bar(panel)).some((node) => node.textContent === "Save");
  return { panel, mode, saveLost, extra, hasSave };
}

test("a save whose answer is lost is read again, and what it saved counts as saved", async () => {
  const { panel, mode, saveLost, extra, hasSave } = await openUnsteady(SAVED_PLAN);
  check(extra());
  await saveLost();
  assert.match(bar(panel).textContent, LANDED);
  assert.equal(extra().checked, true);
  assert.equal(hasSave(), false);

  check(extra(), false);
  assert.equal(hasSave(), true, "the way back is a change to save");
  button(bar(panel), "Discard").click();
  assert.equal(extra().checked, true, "Discard goes back to what is saved");
  pick(labelled(section(panel, "workers"), "Provider"), "deepseek");
  assert.equal(extra().checked, true, "it is in sight with another provider");
  pick(labelled(section(panel, "workers"), "Provider"), "claude-code");
  check(extra(), false);
  mode.save = "ok";
  await save(panel);
  assert.deepEqual(lastPatch(panel), { workers: { allowExtraUsage: false } });
});

test("while it is not known what is saved, the page says so, keeps Save and sends the shown value", async () => {
  const { panel, mode, saveLost, extra, hasSave } = await openUnsteady(SAVED_PLAN);
  check(extra());
  mode.isDown = true;
  await saveLost();
  assert.match(bar(panel).textContent, UNKNOWN);
  check(extra(), false);
  assert.equal(hasSave(), true);
  assert.match(bar(panel).textContent, UNKNOWN);

  button(bar(panel), "Discard").click();
  await until("Discard has read", () => panel.calls("read").length === 3 && panel.document.activeElement.id === "settings-title");
  assert.equal(hasSave(), true, "Discard does not hide it");
  assert.match(bar(panel).textContent, UNKNOWN);
  pick(labelled(section(panel, "workers"), "Provider"), "deepseek");
  assert.equal(extra().checked, false, "the toggle stays in sight");
  pick(labelled(section(panel, "workers"), "Provider"), "claude-code");

  mode.save = "ok";
  await save(panel);
  assert.deepEqual(lastPatch(panel), { workers: { allowExtraUsage: false } });
  assert.equal(hasSave(), false);
  assert.doesNotMatch(bar(panel).textContent, UNKNOWN);
});

test("Discard reads again after a lost save and shows what is saved", async () => {
  const { panel, mode, saveLost, extra } = await openUnsteady(SAVED_PLAN);
  check(extra());
  mode.isDown = true;
  await saveLost();
  check(extra(), false);
  mode.isDown = false;
  button(bar(panel), "Discard").click();
  await until("the bar is gone", () => bar(panel).hidden);
  assert.equal(extra().checked, true);
});

test("a save that lands after the second read can still be taken back", async () => {
  const { panel, mode, saveLost, extra, hasSave } = await openUnsteady(SAVED_PLAN);
  check(extra());
  mode.save = "lose";
  await saveLost();
  assert.match(bar(panel).textContent, UNKNOWN);
  const { state } = panel.broker;
  state.settings = { ...state.settings, workers: { ...state.settings.workers, allowExtraUsage: true } };
  check(extra(), false);
  assert.equal(hasSave(), true);
  mode.save = "ok";
  await save(panel);
  assert.deepEqual(lastPatch(panel), { workers: { allowExtraUsage: false } });
  assert.equal(state.settings.workers.allowExtraUsage, false);
});

test("a refused save shows what was changed elsewhere, keeps the draft and does not undo the other change", async () => {
  const { panel, mode, extra } = await openUnsteady({ ...SAVED_PLAN, allowExtraUsage: true });
  const { state } = panel.broker;
  state.settings = { ...state.settings, workers: { ...state.settings.workers, allowExtraUsage: false } };
  pick(labelled(section(panel, "workers"), "Workers at once"), "7");
  mode.save = "refuse";
  await save(panel);
  assert.match(section(panel, "workers").textContent, /workers\.maxWorkers was refused/);
  assert.doesNotMatch(bar(panel).textContent, UNKNOWN);
  assert.equal(extra().checked, false);
  assert.equal(labelled(section(panel, "workers"), "Workers at once").value, "7");
  mode.save = "ok";
  await save(panel);
  assert.deepEqual(lastPatch(panel), { workers: { maxWorkers: 7 } });
});

test("a change from elsewhere that came with another answer is shown when the view is opened again", async () => {
  const panel = await openSettings();
  const mcp = section(panel, "mcp");
  button(mcp, "Look for MCP servers").click();
  await until("the servers are listed", () => /serena/.test(mcp.textContent));
  panel.broker.state.settings = { ...panel.broker.state.settings, compaction: { transcriptThresholdKb: 900 } };
  check(labelled(mcp.querySelectorAll(".mcp-row")[0], "serena"));
  button(mcp, "Register").click();
  await until("the server is managed", () => /Registered: serena/.test(mcp.textContent));
  panel.byId.get("nav-workers").click();
  panel.byId.get("nav-settings").click();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(labelled(section(panel, "more"), "Transcript size").value, "900");
});

test("the choice of the user stays when the save that takes a lost one back is lost too", async () => {
  const { panel, mode, saveLost, extra } = await openUnsteady(SAVED_PLAN);
  check(extra());
  mode.isDown = true;
  await saveLost();
  check(extra(), false);
  mode.isDown = false;
  mode.save = "lose";
  await saveLost();
  assert.equal(extra().checked, false);
  assert.match(bar(panel).textContent, UNKNOWN);
  mode.save = "ok";
  await save(panel);
  assert.deepEqual(lastPatch(panel), { workers: { allowExtraUsage: false } });
});

test("a key that was typed as a model leaves no doubt about what is saved", async () => {
  const { panel, mode } = await openUnsteady();
  mode.isDown = true;
  const review = section(panel, "review");
  button(review, "Edit the steps").click();
  type(labelled(steps(review).at(-1), "Model"), "sk-abcdefghijklmnopqrst");
  button(bar(panel), "Save").click();
  await until("the refusal is shown", () => /looks like a key/.test(bar(panel).textContent));
  assert.doesNotMatch(bar(panel).textContent, UNKNOWN);
});

const setWorkers = (panel, changes) => {
  const { state } = panel.broker;
  state.settings = { ...state.settings, workers: { ...state.settings.workers, ...changes } };
};
const pickProvider = (panel, id) => pick(labelled(section(panel, "workers"), "Provider"), id);
const DEEPSEEK = { provider: "deepseek", defaultModel: "deepseek-flash", defaultEffort: "high" };

for (const second of ["lose", "refuse"]) {
  test(`a second save that fails (${second}) does not end the doubt about an older one`, async () => {
    const { panel, mode, saveLost, extra, hasSave } = await openUnsteady(SAVED_PLAN);
    check(extra());
    mode.save = "lose";
    await saveLost();
    check(extra(), false);
    mode.save = second;
    if (second === "refuse") await save(panel);
    else await saveLost();
    assert.match(bar(panel).textContent, UNKNOWN);
    assert.doesNotMatch(bar(panel).textContent, LANDED);
    assert.equal(hasSave(), true);
    setWorkers(panel, { allowExtraUsage: true });
    mode.save = "ok";
    await save(panel);
    assert.deepEqual(lastPatch(panel), { workers: { allowExtraUsage: false } });
    assert.equal(hasSave(), false);
  });
}

test("a refused save of another field does not end an earlier doubt", async () => {
  const { panel, mode, saveLost, extra } = await openUnsteady(SAVED_PLAN);
  check(extra());
  mode.save = "lose";
  await saveLost();
  check(extra(), false);
  pick(labelled(section(panel, "workers"), "Workers at once"), "7");
  mode.save = "refuse";
  await save(panel);
  assert.match(bar(panel).textContent, UNKNOWN);
  mode.save = "ok";
  await save(panel);
  assert.deepEqual(lastPatch(panel), { workers: { maxWorkers: 7, allowExtraUsage: false } });
});

for (const [label, reply] of [
  ["an error of the host", { error: { code: -32001, message: "Request timed out" } }],
  ["an answer without content", { result: {} }],
]) {
  test(`${label} is not a refusal: the doubt stays when the old value is read`, async () => {
    const { panel, mode, extra, hasSave } = await openUnsteady(SAVED_PLAN);
    check(extra());
    mode.save = "lose";
    button(bar(panel), "Save").click();
    await until("the save is posted", () => panel.calls("save").length === 1);
    await new Promise((resolve) => setTimeout(resolve, 10));
    const { id } = panel.postedMessages.find(({ msg }) => msg.params?.arguments?.action === "save").msg;
    panel.deliverFromHost({ jsonrpc: "2.0", id, ...reply });
    await until("the failure is shown", () => /Request timed out|has no content/.test(bar(panel).textContent));
    assert.match(bar(panel).textContent, UNKNOWN);
    check(extra(), false);
    assert.equal(hasSave(), true);
  });
}

test("a refusal is a refusal also when the read after it fails", async () => {
  const { panel, mode, hasSave } = await openUnsteady(SAVED_PLAN);
  pick(labelled(section(panel, "workers"), "Workers at once"), "7");
  mode.save = "refuse";
  mode.isDown = true;
  await save(panel);
  assert.match(bar(panel).textContent, /was refused/);
  assert.doesNotMatch(bar(panel).textContent, UNKNOWN);
  assert.doesNotMatch(bar(panel).textContent, LANDED);
  pick(labelled(section(panel, "workers"), "Workers at once"), "4");
  assert.equal(hasSave(), false);
});

test("Discard with a read ends every doubt but the one about extra usage", async () => {
  const { panel, mode, saveLost, extra, hasSave } = await openUnsteady(DEEPSEEK);
  const workers = section(panel, "workers");
  pickProvider(panel, "claude-code");
  await until("the models are listed", () => modelRows(workers).length === 3);
  modelRows(workers)[0].click();
  mode.save = "lose";
  await saveLost();
  assert.match(bar(panel).textContent, UNKNOWN);
  button(bar(panel), "Discard").click();
  await until("the bar is gone", () => bar(panel).hidden);
  assert.equal(labelled(workers, "Provider").value, "deepseek");

  pickProvider(panel, "claude-code");
  await until("the models are listed", () => modelRows(workers).length === 3);
  modelRows(workers)[0].click();
  check(extra());
  await saveLost();
  button(bar(panel), "Discard").click();
  await until("the draft is gone", () => labelled(workers, "Provider").value === "deepseek");
  assert.equal(hasSave(), true);
  mode.save = "ok";
  await save(panel);
  assert.deepEqual(lastPatch(panel), { workers: { allowExtraUsage: false } });
});

test("Discard locks the page while it reads, and unlocks it", async () => {
  const { panel, mode, saveLost, extra } = await openUnsteady(SAVED_PLAN);
  check(extra());
  mode.isDown = true;
  await saveLost();
  button(bar(panel), "Discard").click();
  assert.equal(rootOf(panel).inert, true);
  await until("the read is answered", () => panel.document.activeElement.id === "settings-title");
  assert.equal(rootOf(panel).inert, false);
});

test("a sandbox in doubt keeps the choice of the user when Claude Code is chosen", async () => {
  const { panel, mode, saveLost } = await openUnsteady({ ...DEEPSEEK, sandbox: false });
  const workers = section(panel, "workers");
  check(labelled(workers, "Sandbox"));
  mode.save = "lose";
  await saveLost();
  pickProvider(panel, "claude-code");
  await until("the models are listed", () => modelRows(workers).length === 3);
  modelRows(workers)[0].click();
  mode.save = "ok";
  await save(panel);
  assert.equal(lastPatch(panel).workers.sandbox, true);
});

test("a failed save shows the MCP servers and the code intelligence that were read, and keeps the data", async () => {
  const { panel, mode } = await openUnsteady(SAVED_PLAN);
  const { state } = panel.broker;
  state.settings = { ...state.settings, brokerManagedServers: ["context7", "notion"], codeIntelligence: { server: "serena" } };
  pick(labelled(section(panel, "workers"), "Workers at once"), "7");
  mode.save = "refuse";
  await save(panel);
  assert.match(section(panel, "mcp").textContent, /Managed now: context7, notion/);
  assert.match(section(panel, "code").textContent, /In use: serena/);
  assert.deepEqual(panel.window.IgnisSettings.parts.store.data.settings.brokerManagedServers, ["context7", "notion"]);
});

test("a refused save keeps the MCP servers that were picked but not registered", async () => {
  const { panel, mode } = await openUnsteady(SAVED_PLAN);
  const mcp = section(panel, "mcp");
  button(mcp, "Look for MCP servers").click();
  await until("the servers are listed", () => /serena/.test(mcp.textContent));
  check(labelled(mcp.querySelectorAll(".mcp-row")[0], "serena"));
  pick(labelled(section(panel, "workers"), "Workers at once"), "7");
  mode.save = "refuse";
  await save(panel);
  assert.equal(labelled(mcp.querySelectorAll(".mcp-row")[0], "serena").checked, true);
});

test("provider, model and effort stay together when the provider changes elsewhere, and nothing is drawn again without news", async () => {
  const { panel, mode } = await openUnsteady(SAVED_PLAN);
  const workers = () => section(panel, "workers");
  button(workers(), "Change the model").click();
  await until("the effort levels are there", () => /Let the model decide/.test(workers().textContent));
  check(labelled(workers(), "low"));
  const shown = labelled(workers(), "Provider");
  mode.save = "refuse";
  await save(panel);
  assert.equal(labelled(workers(), "Provider"), shown, "the same field is on the page");

  setWorkers(panel, DEEPSEEK);
  await save(panel);
  assert.equal(labelled(workers(), "Provider").value, "claude-code");
  mode.save = "ok";
  await save(panel);
  assert.deepEqual(lastPatch(panel), { workers: { ...SAVED_PLAN, defaultEffort: "low" } });
});

for (const before of [SAVED_PLAN, DEEPSEEK]) {
  test(`extra usage that a lost save turned off leaves the page of another provider (before: ${before.provider})`, async () => {
    const { panel, saveLost, extra } = await openUnsteady({ ...before, allowExtraUsage: true });
    check(extra(), false);
    setWorkers(panel, DEEPSEEK);
    await saveLost();
    assert.match(bar(panel).textContent, LANDED);
    assert.equal(labelled(section(panel, "workers"), "Provider").value, "deepseek");
    assert.equal(hasField(section(panel, "workers"), "Allow extra usage"), false);
  });
}

test("a drafted extra usage goes back to the saved value when a refused save shows another provider", async () => {
  const { panel, mode, extra } = await openUnsteady(SAVED_PLAN);
  check(extra());
  setWorkers(panel, DEEPSEEK);
  mode.save = "refuse";
  await save(panel);
  assert.equal(labelled(section(panel, "workers"), "Provider").value, "deepseek");
  assert.equal(hasField(section(panel, "workers"), "Allow extra usage"), false);
  pick(labelled(section(panel, "workers"), "Workers at once"), "7");
  mode.save = "ok";
  await save(panel);
  assert.deepEqual(lastPatch(panel), { workers: { maxWorkers: 7 } });
});

test("a refusal of the tool is marked, and an error of the host is not", async () => {
  const panel = await openSettings({
    answers: {
      models: () => {
        throw new Error("The provider refused the key.");
      },
      detect: () => undefined,
    },
  });
  const { callSettings } = panel.window.IgnisPanel;
  const refused = await callSettings("models", { provider: "deepseek" }).catch((err) => err);
  assert.deepEqual([refused.message, refused.isRefusal], ["The provider refused the key.", true]);
  const waiting = callSettings("detect", {}).catch((err) => err);
  const { id } = panel.postedMessages.find(({ msg }) => msg.params?.arguments?.action === "detect").msg;
  panel.deliverFromHost({ jsonrpc: "2.0", id, error: { code: -32001, message: "Request timed out" } });
  assert.equal((await waiting).isRefusal, undefined);
});

test("Discard ends the doubt about extra usage when what was sent is read", async () => {
  const { panel, mode, saveLost, extra } = await openUnsteady(SAVED_PLAN);
  check(extra());
  mode.isDown = true;
  await saveLost();
  mode.isDown = false;
  pick(labelled(section(panel, "workers"), "Workers at once"), "7");
  mode.save = "lose";
  await saveLost();
  assert.match(bar(panel).textContent, UNKNOWN);
  button(bar(panel), "Discard").click();
  await until("the bar is gone", () => bar(panel).hidden);
  assert.equal(extra().checked, true);
  assert.equal(labelled(section(panel, "workers"), "Workers at once").value, "4");
});

const GO_PLAN = { id: "opencode-go", label: "OpenCode Go" };
const GO_SENTENCE = "Your key has the OpenCode Go plan.";
const MIXED_MODELS = [
  model("kimi-4", { plan: GO_PLAN, prices: null }),
  model("kimi-3", { plan: GO_PLAN, prices: null }),
  model("kimi-5"),
  model("glm-6"),
  model("glm-5"),
];
const openCodeAnswers = (models, { key = "file" } = {}) => ({
  read: (_, state) => ({
    version: 1,
    settings: { ...state.settings, workers: { ...state.settings.workers, provider: "opencode", defaultModel: null, defaultEffort: null } },
    warnings: [],
    damaged: null,
    providers: [
      ...state.providers,
      { id: "opencode", label: "OpenCode", keyName: "OPENCODE_API_KEY", key, keyCommand: "workers key set opencode", mayHavePlan: true },
    ],
    limits: { maxWorkers: 8, chainSteps: 5, reviewEfforts: ["low", "medium", "high"] },
  }),
  models,
});
const listAnswer = (models, changes = {}) => () => ({ id: "opencode", label: "OpenCode", source: "live", error: null, incomplete: null, models, ...changes });

test("with a key that has Go, OpenCode says the plan, and its models come first without a price", async () => {
  const panel = await openSettings({ answers: openCodeAnswers(listAnswer(MIXED_MODELS)) });
  const workers = section(panel, "workers");
  await until("the list is open", () => workers.querySelectorAll(".model-row").length === 5);
  await until("the row of the key says the plan", () => row(panel, "opencode").textContent.includes(GO_SENTENCE));
  assert.ok(workers.textContent.includes(GO_SENTENCE));
  const rows = workers.querySelectorAll(".model-row");
  assert.deepEqual(rows.map((node) => node.querySelector("code").textContent), ["kimi-4", "kimi-3", "kimi-5", "glm-6", "glm-5"]);
  for (const node of rows.slice(0, 2)) {
    assert.match(node.textContent, /on your plan/);
    assert.doesNotMatch(node.textContent, /[$]|price|included/);
  }
  for (const node of rows.slice(2)) {
    assert.match(node.textContent, /[$]0\.14 in/);
    assert.doesNotMatch(node.textContent, /plan/);
  }
  assert.equal(panel.calls("models").length, 1, "the list is asked for once");
  assert.doesNotMatch(row(panel, "deepseek").textContent, /plan/);
});

test("with a key without Go, OpenCode says nothing of a plan", async () => {
  const panel = await openSettings({ answers: openCodeAnswers(listAnswer(MIXED_MODELS.slice(2))) });
  const workers = section(panel, "workers");
  await until("the list is open", () => workers.querySelectorAll(".model-row").length === 3);
  assert.doesNotMatch(row(panel, "opencode").textContent + workers.querySelector(".model-picker").textContent, /plan/i);
});

test("without a key the row of OpenCode asks for no list, and a removed key takes its plan away", async () => {
  const none = await openSettings({ answers: openCodeAnswers(listAnswer(MIXED_MODELS), { key: "none" }) });
  assert.doesNotMatch(row(none, "opencode").textContent, /plan/);

  const answers = openCodeAnswers(listAnswer(MIXED_MODELS));
  const removed = (_, state) => ({ removed: true, message: "The key is removed.", warnings: [], providers: answers.read(_, state).providers.map((entry) => ({ ...entry, key: "none" })) });
  const panel = await openSettings({ answers: { ...answers, key_remove: removed } });
  await until("the plan is there", () => row(panel, "opencode").textContent.includes(GO_SENTENCE));
  button(row(panel, "opencode"), "Remove the key of OpenCode").click();
  button(row(panel, "opencode"), "Remove").click();
  await until("the key is gone", () => /The key is removed/.test(row(panel, "opencode").textContent));
  const shown = row(panel, "opencode").querySelectorAll("span, p").filter(isShown).map((node) => node.textContent).join(" ");
  assert.equal(shown.includes(GO_SENTENCE), false);
});

for (const said of [
  "OpenCode did not say whether this key has the Go plan; try again later.",
  "The model list of OpenCode could not be read: the provider refused the key",
]) {
  test(`Settings shows the message of OpenCode unchanged: ${said}`, async () => {
    const panel = await openSettings({ answers: openCodeAnswers(listAnswer([], { source: null, error: said })) });
    await until("the message is there", () => section(panel, "workers").textContent.includes(said));
    assert.equal(row(panel, "opencode").textContent.includes(GO_SENTENCE), false);
  });
}

test("what Settings says of the bill of a key is true with a plan and without one", async () => {
  const panel = await openSettings({ answers: openCodeAnswers(listAnswer(MIXED_MODELS)) });
  assert.match(section(panel, "keys").textContent, /Each provider bills its key, or counts the use against the plan of that key\./);
  const review = section(panel, "review");
  button(review, "Edit the steps").click();
  button(review, "Add a step").click();
  const added = steps(review).at(-1);
  pick(added.querySelector("select"), "opencode");
  await until("the models are listed", () => steps(review).at(-1).querySelectorAll(".model-row").length > 0);
  const text = steps(review).at(-1).textContent;
  assert.match(text, /Each review uses your key: its plan, when the model is on it, or its balance\./);
  assert.doesNotMatch(text, /bills each review/);
});
