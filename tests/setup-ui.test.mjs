import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { parseOnboardingInput } from "../scripts/broker/onboarding.mjs";
import { buildPanelHtml } from "../scripts/workers/panel-html.mjs";
import { PANEL_PATH, bootPanelSandbox } from "./helpers/mock-dom.mjs";

const TOKEN = "panel-token-1";
const SECRET = "sk-plain-text-secret-42";
const BROWSER = { crypto: globalThis.crypto, btoa, atob, TextEncoder };
const NO_LEGACY = { headlessBackend: null, headlessModel: null, effort: "medium" };

const PROVIDERS = [
  { id: "deepseek", label: "DeepSeek", keyName: "DEEPSEEK_API_KEY", key: "file", keyCommand: "workers key set deepseek" },
  { id: "openrouter", label: "OpenRouter", keyName: "OPENROUTER_API_KEY", key: "none", keyCommand: "workers key set openrouter" },
  { id: "anthropic", label: "Anthropic", keyName: "ANTHROPIC_API_KEY", key: "environment", keyCommand: "workers key set anthropic" },
];

const INSTALL = { command: "install-mcpls | run", note: "It runs the installer of the project." };
const NOTHING_FOUND = { server: null, kind: null, managed: false, mcpls: { available: false, path: null, install: INSTALL, isSetUp: false }, found: [] };
const SERENA_AND_MEMTRACE = [{ name: "serena", kind: "serena" }, { name: "memtrace", kind: "memtrace" }];

const FRESH = {
  completed: false,
  skipped: false,
  brokerManagedServers: [],
  memtrace: { enabled: false },
  reviewRouting: { strategy: "chain", fallbackChain: [{ provider: "agy", model: "gemini-4-neon-high", effort: null }], ...NO_LEGACY },
  compaction: { transcriptThresholdKb: 550 },
  planReview: { strategy: "disabled", fallbackChain: null, ...NO_LEGACY },
  executionModes: { paidPlan: null },
  updateAlerts: { enabled: false },
  externalCli: { planOnly: false },
  codeIntelligence: { server: null },
  workers: { enabled: false, provider: "deepseek", defaultModel: "deepseek-flash", maxWorkers: 4, sandbox: true },
};

const DONE = {
  ...FRESH,
  completed: true,
  brokerManagedServers: ["context7", "serena", "notion"],
  memtrace: { enabled: true },
  reviewRouting: {
    ...FRESH.reviewRouting,
    effort: "high",
    fallbackChain: [
      { provider: "claude", model: null, effort: "high" },
      { provider: "agy", model: "gemini-4-neon-high", effort: null },
    ],
  },
  planReview: { ...FRESH.planReview, strategy: "chain", fallbackChain: [{ provider: "codex", model: null, effort: null }] },
  executionModes: { paidPlan: false },
  updateAlerts: { enabled: true },
  externalCli: { planOnly: true },
  codeIntelligence: { server: "memtrace" },
  workers: { enabled: true, provider: "deepseek", defaultModel: "deepseek-flash", defaultEffort: "high", maxWorkers: 2, sandbox: false },
};

const DETECTED = {
  clis: { claude: true, codex: true, memtrace: false, agy: true },
  agy: {
    available: true,
    error: null,
    reviewNotice: null,
    workerNotice: null,
    claudeModels: ["claude-opus-5-5-medium", "claude-opus-5-5-high"],
    geminiNeonModels: ["gemini-4-neon-medium", "gemini-4-neon-high"],
    geminiCarbonModels: ["gemini-4-carbon-high"],
  },
  claude: { models: ["claude-opus-5-6", "claude-opus-5-5"] },
  codex: { models: ["gpt-6-sol"], configDefaultModel: "gpt-6-sol" },
  mcps: [
    { name: "context7", transport: "stdio", alreadyManaged: true, disabled: false, suggestedPerWorkspace: false },
    { name: "serena", transport: "stdio", alreadyManaged: false, disabled: false, suggestedPerWorkspace: true },
    { name: "notion", transport: "http", alreadyManaged: false, disabled: false, suggestedPerWorkspace: false },
  ],
};
const NO_SERVERS = { ...DETECTED, mcps: DETECTED.mcps.slice(0, 1) };

const MODELS = [
  {
    id: "vendor/model-a",
    contextWindow: 1_000_000,
    maxOutputTokens: 8192,
    efforts: ["low", "high"],
    defaultEffort: null,
    prices: { inputUsdPer1M: 0.14, cachedReadUsdPer1M: 0.01, outputUsdPer1M: 0.28 },
  },
];

/** `answers[action]` gives the structuredContent, throws the sentence of a refusal, or gives undefined for no answer. */
function bootSetup({ settings = FRESH, code = {}, answers = {}, globals = BROWSER } = {}) {
  const { server } = settings.codeIntelligence;
  const state = {
    settings: structuredClone(settings),
    providers: structuredClone(PROVIDERS),
    opened: 0,
    code: { ...NOTHING_FOUND, server, kind: server, found: server ? [{ name: server, kind: server }] : [], ...code },
  };
  const choose = (name, changes = {}) => {
    state.code = { ...state.code, server: name, kind: name, ...changes };
    const brokerManagedServers = [...new Set([...state.settings.brokerManagedServers, name].filter(Boolean))];
    state.settings = { ...state.settings, codeIntelligence: { server: name }, brokerManagedServers };
    return { ...state.code, message: `Agents use ${name} now.`, settings: state.settings };
  };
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
    models: ({ provider }) => ({ id: provider, label: provider, source: "live", error: null, incomplete: null, models: MODELS }),
    save: ({ patch }) => {
      state.settings = { ...state.settings, ...patch, workers: { ...state.settings.workers, ...patch.workers } };
      return { settings: state.settings, notices: [] };
    },
    key_open: () => {
      const ecdh = crypto.createECDH("prime256v1");
      ecdh.generateKeys();
      return { boxId: "box-1", publicKey: ecdh.getPublicKey("base64") };
    },
    key_save: ({ provider }) => {
      state.providers = state.providers.map((entry) => (entry.id === provider ? { ...entry, key: "file" } : entry));
      return { saved: true, check: "ok", message: "The key is saved.", warnings: [], providers: state.providers };
    },
    register_mcps: ({ servers }) => {
      state.settings = { ...state.settings, brokerManagedServers: [...state.settings.brokerManagedServers, ...servers] };
      return { registered: servers, settings: state.settings };
    },
    code_status: () => state.code,
    code_use: ({ server: name }) => choose(name),
    code_set_up: () => {
      const found = [...state.code.found.filter(({ name }) => name !== "mcpls"), { name: "mcpls", kind: "mcpls" }];
      return choose("mcpls", { managed: true, mcpls: { ...state.code.mcpls, isSetUp: true }, found });
    },
    ...answers,
  };
  const panel = bootPanelSandbox({
    html: buildPanelHtml({ htmlPath: PANEL_PATH, token: TOKEN }),
    globals,
    onPost: (msg) => {
      if (msg.method !== "tools/call" || msg.params.name !== "worker_ui_settings") return;
      setImmediate(() => {
        let result;
        try {
          const structuredContent = all[msg.params.arguments.action](msg.params.arguments, state);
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
      .filter((args) => args.action === action);
  const answerLate = (action, structuredContent) => {
    const { id } = panel.postedMessages.find(({ msg }) => msg.params?.arguments?.action === action).msg;
    panel.deliverFromHost({ jsonrpc: "2.0", id, result: { structuredContent } });
  };
  return { ...panel, state, calls, answerLate };
}

async function until(what, predicate) {
  for (let i = 0; i < 150; i += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail(`did not happen: ${what}`);
}

const isShown = (node) => {
  for (let at = node; at; at = at.parentNode) if (at.hidden) return false;
  return true;
};
const rootOf = (panel) => panel.byId.get("setup-root");
const settingsOf = (panel) => panel.byId.get("settings-root");
const textOf = (panel) => rootOf(panel).textContent;
const nameOf = (node) => node.getAttribute("aria-label") ?? node.textContent;
const buttons = (scope) => scope.querySelectorAll("button").filter(isShown);
const buttonNames = (panel) => buttons(rootOf(panel)).map(nameOf);
const button = (scope, name) => {
  const found = buttons(scope).find((node) => nameOf(node) === name);
  assert.ok(found, `the button "${name}" is shown; there are: ${buttons(scope).map(nameOf).join(" | ")}`);
  return found;
};
const press = (panel, name) => {
  const node = button(rootOf(panel), name);
  assert.equal(node.disabled, false, `"${name}" can be pressed`);
  node.click();
};
const option = (panel, name) => {
  const labels = rootOf(panel).querySelectorAll("label").filter(isShown);
  const label = labels.find((node) => node.textContent === name) ?? labels.find((node) => node.textContent.startsWith(name));
  assert.ok(label, `the option "${name}" is shown; there are: ${labels.map((node) => node.textContent).join(" | ")}`);
  return label.querySelector("input") ?? label.querySelector("select");
};
const pick = (panel, name, checked = true) => {
  const input = option(panel, name);
  input.checked = checked;
  input.dispatchEvent({ type: "change" });
};
const type = (panel, name, value) => {
  const input = option(panel, name);
  input.value = value;
  input.dispatchEvent({ type: "input" });
};
const titleOf = (panel) => rootOf(panel).querySelector("h3")?.textContent;
const countOf = (panel) => panel.byId.get("setup-count")?.textContent;
const onStep = (panel, title) => {
  const headings = rootOf(panel).querySelectorAll("h3");
  assert.deepEqual(headings.map((node) => node.textContent), [title], "one step is on the page");
  assert.equal(panel.document.activeElement, headings[0], "its heading has the focus");
};
const isNextOff = (panel) => button(rootOf(panel), "Next").disabled;

async function startSetup(options) {
  const panel = bootSetup(options);
  panel.completeHandshake();
  panel.byId.get("nav-settings").click();
  const name = options?.settings?.completed ? "Run the setup again" : "Start setup";
  await until("the settings are read", () => buttons(settingsOf(panel)).some((node) => nameOf(node) === name));
  button(settingsOf(panel), name).click();
  onStep(panel, "Set up Ignis Swarm");
  return panel;
}

async function startFound(options) {
  const panel = await startSetup(options);
  await until("this computer was looked at", () => /Found: /.test(textOf(panel)));
  return panel;
}

const answer = (panel, title, name) => {
  onStep(panel, title);
  assert.equal(isNextOff(panel), true, `${title}: nothing is chosen before`);
  pick(panel, name);
  press(panel, "Next");
};

async function answerCode(panel, name = "None") {
  onStep(panel, "Code intelligence");
  await until("the options are there", () => /None/.test(textOf(panel)));
  assert.equal(isNextOff(panel), true, "nothing is chosen before");
  pick(panel, name);
  press(panel, "Next");
}

async function toReview(panel, { workers = "No" } = {}) {
  press(panel, "Next");
  if (titleOf(panel) === "MCP servers") press(panel, "Next");
  await answerCode(panel);
  answer(panel, "Provider workers", workers);
}

async function toSummary(panel) {
  await toReview(panel);
  answer(panel, "Code review", "Gemini Neon in Antigravity only");
  answer(panel, "Plan review", "Off");
  answer(panel, "/boost and /teamwork", "No");
  answer(panel, "Update alerts", "No");
  onStep(panel, "Check your answers");
}

const rowText = (panel, id) => rootOf(panel).querySelector(`[data-step="${id}"]`)?.textContent;
/** The actions that change something, in the order in which the panel asked for them. */
const changesOf = (panel) => panel.postedMessages.map(({ msg }) => msg.params?.arguments).filter((args) => args?.token).map(({ action }) => action);
const lastPatch = (panel) => panel.calls("save").at(-1)?.patch;

async function save(panel) {
  press(panel, "Save");
  await until("the save is answered", () => titleOf(panel) === "Setup saved" || buttonNames(panel).includes("Go to the step"));
}

const OFF_PATCH = {
  completed: true,
  reviewRouting: FRESH.reviewRouting,
  planReview: FRESH.planReview,
  executionModes: { paidPlan: false },
  updateAlerts: { enabled: false },
  workers: { enabled: false },
};

test("a first run with everything off shows one step at a time and sends one patch at the end", async () => {
  const panel = await startFound();
  assert.equal(settingsOf(panel).hidden, true);
  assert.equal(buttonNames(panel).includes("Back"), false, "the first step has nothing before it");
  assert.match(textOf(panel), /Found: Antigravity, Claude Code, Codex\..*2 MCP servers to add/);
  assert.doesNotMatch(textOf(panel), /Not found|Memtrace/);
  await toSummary(panel);
  assert.equal(panel.calls("save").length, 0);
  assert.equal(panel.calls("register_mcps").length, 0);
  assert.deepEqual(
    rootOf(panel).querySelectorAll("[data-step]").map((node) => node.getAttribute("data-step")),
    ["mcp", "code", "workers", "review", "plan", "modes", "updates"],
  );
  assert.match(rowText(panel, "code"), /None/);
  assert.deepEqual(changesOf(panel), [], "no answer is saved before the end");
  await save(panel);
  assert.deepEqual(panel.calls("save"), [{ action: "save", token: TOKEN, patch: OFF_PATCH }]);
  assert.deepEqual(panel.calls("code_use"), [{ action: "code_use", token: TOKEN, server: null }]);
  assert.deepEqual(changesOf(panel), ["save", "code_use"]);
  onStep(panel, "Setup saved");
  assert.doesNotMatch(textOf(panel), /no key/);
});

test("a first run with everything sends every answer", async () => {
  const panel = await startFound({ code: { found: SERENA_AND_MEMTRACE } });
  press(panel, "Next");
  onStep(panel, "MCP servers");
  assert.deepEqual(rootOf(panel).querySelectorAll(".mcp-row").map((node) => node.getAttribute("data-server")), ["serena", "notion"]);
  pick(panel, "serena");
  press(panel, "Register and continue");
  await until("the server is registered", () => titleOf(panel) === "Code intelligence");
  assert.deepEqual(panel.calls("register_mcps"), [{ action: "register_mcps", token: TOKEN, servers: ["serena"], perWorkspace: ["serena"] }]);
  await answerCode(panel, "Use what I have: serena");
  answer(panel, "Provider workers", "Yes");
  answer(panel, "Provider", "DeepSeek");
  onStep(panel, "Model and effort");
  assert.equal(isNextOff(panel), true);
  await until("the models are listed", () => rootOf(panel).querySelectorAll(".model-row").length === 1);
  rootOf(panel).querySelector(".model-row").click();
  pick(panel, "high");
  press(panel, "Next");

  onStep(panel, "Code review");
  pick(panel, "Claude Code or Codex, then Claude in Antigravity, then Gemini Neon in Antigravity");
  assert.equal(isNextOff(panel), true, "the program and the Claude model are not chosen yet");
  pick(panel, "Codex");
  pick(panel, "gpt-6-sol");
  assert.equal(isNextOff(panel), true, "the Claude model is not chosen yet");
  pick(panel, "claude-opus-5-5-medium");
  pick(panel, "Claude Code");
  assert.match(textOf(panel), /Model of Claude Code.*The latest Opus.*Latest.*claude-opus-5-6.*Older versions.*claude-opus-5-5/);
  assert.equal(option(panel, "The latest Opus").checked, true);
  assert.match(textOf(panel), /Claude Code medium/);
  assert.equal(isNextOff(panel), false, "the latest Opus is chosen beforehand");
  pick(panel, "claude-opus-5-5");
  assert.match(textOf(panel), /Claude Code claude-opus-5-5 medium/);
  assert.doesNotMatch(textOf(panel), /Effort of Codex/);
  pick(panel, "Codex");
  pick(panel, "gpt-6-sol");
  assert.match(textOf(panel), /Effort of Codex/);
  assert.equal(option(panel, "The effort of its own settings").checked, true);
  assert.match(textOf(panel), /Codex gpt-6-solAntigravity/);
  pick(panel, "xhigh");
  const chain = [
    { provider: "codex", model: "gpt-6-sol", effort: "xhigh" },
    { provider: "agy", model: "claude-opus-5-5-medium", effort: null },
    { provider: "agy", model: "gemini-4-neon-high", effort: null },
  ];
  assert.match(textOf(panel), /Codex gpt-6-sol xhigh.*Antigravity claude-opus-5-5-medium.*Antigravity gemini-4-neon-high/);
  press(panel, "Next");
  answer(panel, "Plan review", "The same steps as the code review");
  answer(panel, "/boost and /teamwork", "Not sure");
  answer(panel, "Update alerts", "Yes");
  assert.match(rowText(panel, "mcp"), /Registered: serena/);
  assert.match(rowText(panel, "code"), /serena/);
  assert.match(rowText(panel, "model"), /vendor\/model-a high/);
  await save(panel);
  assert.deepEqual(changesOf(panel), ["register_mcps", "save", "code_use"]);
  assert.equal(panel.calls("code_use")[0].server, "serena");
  assert.deepEqual(lastPatch(panel), {
    completed: true,
    reviewRouting: { strategy: "chain", fallbackChain: chain, ...NO_LEGACY },
    planReview: { strategy: "chain", fallbackChain: chain, ...NO_LEGACY },
    executionModes: { paidPlan: null },
    updateAlerts: { enabled: true },
    workers: { enabled: true, provider: "deepseek", defaultModel: "vendor/model-a", defaultEffort: "high" },
  });
});

test("a second run starts from the saved answers and sends them back unchanged", async () => {
  const panel = await startFound({ settings: DONE });
  assert.equal(countOf(panel), "Step 1 of 10");
  for (const title of ["Code intelligence", "Provider workers", "Provider", "Model and effort", "Code review", "Plan review", "/boost and /teamwork", "Update alerts", "Check your answers"]) {
    press(panel, "Next");
    onStep(panel, title);
  }
  await save(panel);
  assert.deepEqual(changesOf(panel), ["save"], "the same choice of code intelligence is not saved again");
  const { strategy, fallbackChain, ...rest } = DONE.planReview;
  assert.deepEqual(lastPatch(panel), {
    completed: true,
    reviewRouting: DONE.reviewRouting,
    planReview: { strategy, fallbackChain, ...rest },
    executionModes: DONE.executionModes,
    updateAlerts: DONE.updateAlerts,
    workers: { enabled: true, provider: "deepseek", defaultModel: "deepseek-flash", defaultEffort: "high" },
  });
});

test("a second run knows a plan review with the steps of the code review, and they change together", async () => {
  const chain = [{ provider: "claude", model: null, effort: "medium" }];
  const settings = {
    ...DONE,
    reviewRouting: { ...DONE.reviewRouting, fallbackChain: chain },
    planReview: { ...DONE.planReview, fallbackChain: chain },
  };
  const panel = await startFound({ settings });
  for (let i = 0; i < 9; i += 1) press(panel, "Next");
  assert.match(rowText(panel, "plan"), /The same steps as the code review/);
  press(panel, "Change Code review");
  pick(panel, "Gemini Neon in Antigravity only");
  press(panel, "Next");
  await save(panel);
  assert.deepEqual(lastPatch(panel).planReview.fallbackChain, FRESH.reviewRouting.fallbackChain);
});

test("a plan review is the same only with the exact steps of the code review, and a saved effort never changes in silence", async () => {
  const claude = (effort) => [{ provider: "claude", model: null, effort }];
  for (const [effort, expected] of [["high", /The same steps as the code review/], ["medium", /Claude Code medium/], ["low", /Claude Code low/]]) {
    const settings = {
      ...DONE,
      reviewRouting: { ...DONE.reviewRouting, fallbackChain: claude("high") },
      planReview: { ...DONE.planReview, fallbackChain: claude(effort) },
    };
    const panel = await startFound({ settings });
    for (let i = 0; i < 9; i += 1) press(panel, "Next");
    assert.match(rowText(panel, "plan"), expected);
    await save(panel);
    assert.deepEqual(lastPatch(panel).planReview.fallbackChain, claude(effort));
  }
});

const CLAUDE_FIRST = "Claude Code or Codex, then Gemini Neon in Antigravity";
const effortCards = (panel) => {
  const group = rootOf(panel).querySelectorAll("fieldset").find((node) => node.querySelector("legend").textContent === "Effort of Claude Code");
  return group?.querySelectorAll("label").map((node) => node.textContent);
};

test("the effort of Claude Code is offered with medium as the default, and not for Codex", async () => {
  const panel = await startFound();
  await toReview(panel);
  onStep(panel, "Code review");
  pick(panel, CLAUDE_FIRST);
  assert.equal(effortCards(panel), undefined, "no program is chosen yet");
  pick(panel, "Claude Code");
  assert.deepEqual(effortCards(panel), ["low", "medium (default)", "high", "xhigh", "max"]);
  assert.equal(option(panel, "medium (default)").checked, true);
  pick(panel, "Codex");
  assert.equal(effortCards(panel), undefined);
  assert.match(textOf(panel), /Effort of Codex/);
});

for (const [name, chosen, effort] of [["the default effort", null, "medium"], ["another effort", "max", "max"]]) {
  test(`${name} of Claude Code is kept, shown and saved for the code and the plans`, async () => {
    const panel = await startFound();
    await toReview(panel);
    pick(panel, CLAUDE_FIRST);
    pick(panel, "Claude Code");
    if (chosen) pick(panel, chosen);
    const listed = new RegExp(`Claude Code ${effort}Antigravity`);
    assert.match(textOf(panel), listed);
    press(panel, "Next");
    press(panel, "Back");
    assert.equal(option(panel, chosen ?? "medium (default)").checked, true);
    assert.match(textOf(panel), listed);
    press(panel, "Next");
    assert.doesNotMatch(textOf(panel), /medium effort/);
    pick(panel, "The same steps as the code review");
    assert.match(textOf(panel), listed);
    press(panel, "Next");
    answer(panel, "/boost and /teamwork", "No");
    answer(panel, "Update alerts", "No");
    assert.match(rowText(panel, "review"), new RegExp(`Claude Code ${effort}, then`));
    await save(panel);
    const chain = [{ provider: "claude", model: null, effort }, ...FRESH.reviewRouting.fallbackChain];
    const patch = lastPatch(panel);
    assert.deepEqual(patch.reviewRouting.fallbackChain, chain);
    assert.deepEqual(patch.planReview.fallbackChain, chain);
    assert.doesNotThrow(() => parseOnboardingInput(JSON.stringify(patch)));
  });
}

test("the total counts only the steps that apply, and changes with the answer", async () => {
  const panel = await startFound();
  assert.equal(countOf(panel), "Step 1 of 9");
  press(panel, "Next");
  press(panel, "Next");
  await answerCode(panel);
  assert.equal(countOf(panel), "Step 4 of 9");
  pick(panel, "Yes");
  assert.equal(countOf(panel), "Step 4 of 11");
  press(panel, "Next");
  pick(panel, "OpenRouter");
  assert.equal(countOf(panel), "Step 5 of 12", "a provider without a key has one more step");
  press(panel, "Back");
  pick(panel, "No");
  assert.equal(countOf(panel), "Step 4 of 9");
});

test("without other servers there is no step for them", async () => {
  const panel = await startFound({ answers: { detect: () => NO_SERVERS } });
  assert.equal(countOf(panel), "Step 1 of 8");
  press(panel, "Next");
  onStep(panel, "Code intelligence");
});

test("Back and Next keep the answers, also when a snapshot of the workers arrives", async () => {
  const panel = await startFound();
  press(panel, "Next");
  pick(panel, "notion");
  press(panel, "Back");
  press(panel, "Next");
  assert.equal(option(panel, "notion").checked, true);
  pick(panel, "notion", false);
  press(panel, "Next");
  await until("the options are there", () => /None/.test(textOf(panel)));
  pick(panel, "None");
  const input = option(panel, "None");
  panel.deliverFromHost({
    jsonrpc: "2.0",
    method: "ui/notifications/tool-result",
    params: { structuredContent: { version: 1, totals: {}, workers: [], selected: null } },
  });
  panel.tickIntervals();
  assert.equal(option(panel, "None"), input);
  assert.equal(input.checked, true);
  press(panel, "Next");
  await until("the choice is saved", () => titleOf(panel) === "Provider workers");
  press(panel, "Back");
  assert.equal(option(panel, "None").checked, true);
  assert.equal(isNextOff(panel), false);
});

test("the welcome step can be left while this computer is looked at, and the servers arrive later", async () => {
  const panel = await startSetup({ answers: { detect: () => undefined } });
  assert.match(textOf(panel), /Looking for programs and MCP servers/);
  press(panel, "Next");
  onStep(panel, "MCP servers");
  assert.match(textOf(panel), /Looking for programs and MCP servers/);
  await until("detect is asked", () => panel.calls("detect").length === 1);
  panel.answerLate("detect", DETECTED);
  const spoken = () => rootOf(panel).querySelectorAll(".settings-live").map((node) => node.textContent);
  assert.ok(spoken().some((text) => /Looking for programs/.test(text)));
  await until("the servers are listed", () => /serena/.test(textOf(panel)));
  onStep(panel, "MCP servers");
  assert.ok(spoken().includes("2 MCP servers to add."));
  const rows = rootOf(panel).querySelectorAll(".mcp-row");
  assert.deepEqual(rows.map((row) => [row.getAttribute("role"), row.getAttribute("aria-label")]), [["group", "serena"], ["group", "notion"]]);
});

test("programs that are found during the code review add their options and keep the choice", async () => {
  const panel = await startSetup({ answers: { detect: () => undefined } });
  await toReview(panel);
  onStep(panel, "Code review");
  pick(panel, "My own steps");
  option(panel, "My own steps").focus();
  panel.answerLate("detect", DETECTED);
  await until("the options are there", () => /Gemini Neon in Antigravity only/.test(textOf(panel)));
  assert.equal(option(panel, "My own steps").checked, true);
  assert.equal(panel.document.activeElement, option(panel, "My own steps"));
});

test("programs that are found during the code review keep the focus on an option that is not chosen yet", async () => {
  const panel = await startSetup({ answers: { detect: () => undefined } });
  await toReview(panel);
  option(panel, "My own steps").focus();
  panel.answerLate("detect", DETECTED);
  await until("the options are there", () => /Gemini Neon in Antigravity only/.test(textOf(panel)));
  assert.equal(option(panel, "My own steps").checked, false);
  assert.equal(panel.document.activeElement, option(panel, "My own steps"));
});

test("a look without an answer does not speak of a change", async () => {
  const panel = await startSetup({ answers: { detect: () => undefined } });
  await until("detect is asked", () => panel.calls("detect").length === 1);
  panel.advanceTime(120_000);
  await until("the end is reported", () => /no answer within/.test(textOf(panel)));
  assert.doesNotMatch(textOf(panel), /may still have/);
});

test("a look that fails is shown, does not stop the setup and can be repeated", async () => {
  let isFirst = true;
  const detect = () => {
    if (!isFirst) return DETECTED;
    isFirst = false;
    throw new Error("The probe took too long.");
  };
  const panel = await startSetup({ answers: { detect } });
  await until("the failure is shown", () => /The probe took too long\./.test(textOf(panel)));
  assert.equal(isNextOff(panel), false);
  press(panel, "Try again");
  await until("this computer was looked at", () => /Found: /.test(textOf(panel)));
});

test("servers that could not be registered keep the step and the choice", async () => {
  const refuse = () => {
    throw new Error("servers.json cannot be read.");
  };
  const panel = await startFound({ answers: { register_mcps: refuse } });
  press(panel, "Next");
  pick(panel, "notion");
  press(panel, "Register and continue");
  await until("the refusal is shown", () => /servers\.json cannot be read\./.test(textOf(panel)));
  assert.equal(titleOf(panel), "MCP servers");
  assert.equal(option(panel, "notion").checked, true);
  pick(panel, "notion", false);
  press(panel, "Next");
  onStep(panel, "Code intelligence");
});

test("a provider without a key: Later says what is missing, and the end repeats it", async () => {
  const panel = await startFound();
  await toReview(panel, { workers: "Yes" });
  assert.match(option(panel, "OpenRouter").parentNode.textContent, /No key\. Not tested with a real account\./);
  answer(panel, "Provider", "OpenRouter");
  onStep(panel, "Key for OpenRouter");
  assert.match(textOf(panel), /No worker can start until a key is saved\./);
  press(panel, "Later");
  onStep(panel, "Model and effort");
  assert.equal(panel.calls("models").length, 0);
  assert.equal(isNextOff(panel), true);
  type(panel, "Model id", " vendor/some-model ");
  press(panel, "Next");
  answer(panel, "Code review", "Gemini Neon in Antigravity only");
  answer(panel, "Plan review", "Native subagent");
  answer(panel, "/boost and /teamwork", "Yes");
  answer(panel, "Update alerts", "No");
  assert.match(rowText(panel, "key"), /No key/);
  await save(panel);
  assert.deepEqual(lastPatch(panel).workers, { enabled: true, provider: "openrouter", defaultModel: "vendor/some-model", defaultEffort: null });
  assert.deepEqual(lastPatch(panel).planReview, { ...FRESH.planReview, strategy: "native_subagent" });
  assert.match(textOf(panel), /OpenRouter has no key yet\. No worker can start/);
});

test("DeepSeek without a key offers its two models", async () => {
  const providers = PROVIDERS.map((entry) => ({ ...entry, key: "none" }));
  const read = (_, state) => ({
    version: 1,
    settings: state.settings,
    warnings: [],
    damaged: null,
    providers,
    limits: { maxWorkers: 8, chainSteps: 5, reviewEfforts: ["medium"] },
  });
  const panel = await startFound({ answers: { read } });
  await toReview(panel, { workers: "Yes" });
  answer(panel, "Provider", "DeepSeek");
  press(panel, "Later");
  assert.equal(option(panel, "deepseek-flash").checked, false);
  answer(panel, "Model and effort", "deepseek-v4-pro");
  onStep(panel, "Code review");
});

test("the saved DeepSeek model is apart when the list has a newer version of it", async () => {
  const settings = { ...DONE, workers: { ...DONE.workers, defaultModel: "deepseek-v3-pro" } };
  const read = (_, state) => ({
    version: 1,
    settings: state.settings,
    warnings: [],
    damaged: null,
    providers: PROVIDERS.map((entry) => ({ ...entry, key: "none" })),
    limits: { maxWorkers: 8, chainSteps: 5, reviewEfforts: ["medium"] },
  });
  const panel = await startFound({ settings, answers: { read } });
  for (let i = 0; i < 12 && !/Which model\?/.test(textOf(panel)); i += 1) {
    press(panel, buttonNames(panel).includes("Later") ? "Later" : "Next");
  }
  assert.deepEqual(rootOf(panel).querySelectorAll(".model-group").map((node) => node.textContent), ["Latest", "Older versions"]);
  assert.equal(option(panel, "deepseek-v3-pro").checked, true);
});

test("a key that is typed in the setup is in no message, no text and no answer", async () => {
  const panel = await startFound();
  await toReview(panel, { workers: "Yes" });
  answer(panel, "Provider", "OpenRouter");
  type(panel, "Key for OpenRouter", SECRET);
  press(panel, "Save key");
  await until("the key is saved", () => /The key is saved\./.test(textOf(panel)));
  assert.equal(countOf(panel), "Step 6 of 12", "the step stays after its key is saved");
  press(panel, "Next");
  await until("the live list is shown", () => rootOf(panel).querySelectorAll(".model-row").length === 1);
  press(panel, "Back");
  assert.match(textOf(panel), /OpenRouter has a key\./);
  const posted = JSON.stringify(panel.postedMessages);
  for (const text of [SECRET, Buffer.from(SECRET).toString("base64")]) assert.equal(posted.includes(text), false);
  const walk = (node) => {
    for (const text of [node._textContent, node.value, ...node.attributes.values()]) assert.equal(String(text).includes(SECRET), false);
    node.children.forEach(walk);
  };
  walk(panel.document.documentElement);
});

test("the step of the key stays until the answer about the key is there", async () => {
  const panel = await startFound({ answers: { key_save: () => undefined } });
  await toReview(panel, { workers: "Yes" });
  answer(panel, "Provider", "OpenRouter");
  type(panel, "Key for OpenRouter", SECRET);
  press(panel, "Save key");
  const isOff = (name) => button(rootOf(panel), name).disabled;
  assert.deepEqual(["Later", "Back", "Skip setup"].map(isOff), [true, true, true]);
  await until("the key is sent", () => panel.calls("key_save").length === 1);
  const providers = panel.state.providers;
  panel.answerLate("key_save", { saved: false, check: "unavailable", message: "The provider did not answer.", warnings: [], providers });
  await until("the answer is shown", () => /The provider did not answer\./.test(textOf(panel)));
  assert.deepEqual(["Later", "Back", "Skip setup"].map(isOff), [false, false, false]);
  assert.match(textOf(panel), /No worker can start until a key is saved\./);
});

test("the step of the key does not ask for a key that is saved", async () => {
  const panel = await startFound();
  await toReview(panel, { workers: "Yes" });
  answer(panel, "Provider", "OpenRouter");
  type(panel, "Key for OpenRouter", SECRET);
  press(panel, "Save key");
  await until("the key is saved", () => /The key is saved\./.test(textOf(panel)));
  assert.doesNotMatch(textOf(panel), /No worker can start/);
  press(panel, "Next");
  press(panel, "Back");
  assert.doesNotMatch(textOf(panel), /No worker can start/);
});

test("Back from a step that was opened with Change goes on step by step", async () => {
  const panel = await startFound();
  await toSummary(panel);
  press(panel, "Change Code intelligence");
  press(panel, "Back");
  onStep(panel, "MCP servers");
  press(panel, "Next");
  onStep(panel, "Code intelligence");
});

test("the presets of the code review need the programs and models that were found", async () => {
  const labels = (panel) => rootOf(panel).querySelectorAll(".settings-choice-card").map((node) => node.textContent);
  const onlyCodex = { ...NO_SERVERS, clis: { ...DETECTED.clis, claude: false }, agy: { ...DETECTED.agy, claudeModels: [], geminiCarbonModels: [] } };
  const panel = await startFound({ answers: { detect: () => onlyCodex } });
  await toReview(panel);
  assert.deepEqual(labels(panel), [
    "Codex, then Gemini Neon in Antigravity",
    "Gemini Neon in Antigravity only",
    "My own steps1 to 5 steps that you choose.",
  ]);
  assert.doesNotMatch(textOf(panel), /Carbon/);

  const notice = "The account has no Gemini reviewer.";
  const none = { ...onlyCodex, agy: { ...onlyCodex.agy, geminiNeonModels: [], reviewNotice: notice } };
  const bare = await startFound({ answers: { detect: () => none } });
  await toReview(bare);
  assert.deepEqual(labels(bare), ["My own steps1 to 5 steps that you choose."]);
  assert.ok(textOf(bare).includes(notice));

  const all = await startFound();
  await toReview(all);
  assert.match(textOf(all), /Neon \(high\) matches Carbon \(high\) at less than half the cost/);
  assert.doesNotMatch(textOf(all), /recommended|default/i);
});

test("own steps are ready when each one has what it needs", async () => {
  const panel = await startFound();
  await toReview(panel);
  pick(panel, "My own steps");
  assert.equal(isNextOff(panel), true);
  press(panel, "Add a step");
  assert.equal(isNextOff(panel), true, "a step of Antigravity needs a model");
  press(panel, "gemini-4-carbon-high");
  press(panel, "Next");
  onStep(panel, "Plan review");
  pick(panel, "My own steps");
  press(panel, "Add a step");
  press(panel, "gemini-4-neon-medium");
  press(panel, "Next");
  answer(panel, "/boost and /teamwork", "No");
  answer(panel, "Update alerts", "No");
  await save(panel);
  assert.deepEqual(lastPatch(panel).reviewRouting.fallbackChain, [{ provider: "agy", model: "gemini-4-carbon-high", effort: null }]);
  assert.deepEqual(lastPatch(panel).planReview, {
    ...FRESH.planReview,
    strategy: "chain",
    fallbackChain: [{ provider: "agy", model: "gemini-4-neon-medium", effort: null }],
  });
});

test("own steps can be made while this computer is looked at, and get the models later", async () => {
  const panel = await startSetup({ answers: { detect: () => undefined } });
  await toReview(panel);
  pick(panel, "My own steps");
  press(panel, "Add a step");
  assert.equal(panel.calls("detect").length, 1);
  assert.equal(buttonNames(panel).includes("gemini-4-neon-high"), false);
  panel.answerLate("detect", DETECTED);
  await until("the models are offered", () => buttonNames(panel).includes("gemini-4-neon-high"));
  press(panel, "gemini-4-neon-high");
  assert.equal(isNextOff(panel), false);
});

test("an own step on a provider is ready only with the effort level that its model needs", async () => {
  const panel = await startFound();
  await toReview(panel);
  pick(panel, "My own steps");
  press(panel, "Add a step");
  const chooseProvider = (id) => {
    const select = option(panel, "Provider");
    select.value = id;
    select.dispatchEvent({ type: "change" });
  };
  chooseProvider("deepseek");
  await until("the live list is shown", () => rootOf(panel).querySelectorAll(".model-row").length === 1);
  rootOf(panel).querySelector(".model-row").click();
  assert.match(textOf(panel), /Choose an effort level\./);
  assert.equal(isNextOff(panel), true);
  chooseProvider("claude");
  assert.equal(isNextOff(panel), false, "the question of the old provider is gone");
  chooseProvider("deepseek");
  await until("the live list is shown again", () => rootOf(panel).querySelectorAll(".model-row").length === 1);
  rootOf(panel).querySelector(".model-row").click();
  pick(panel, "high");
  assert.equal(isNextOff(panel), false);
});

test("a step without a level that its model needs blocks Next also after Back and on a second run", async () => {
  const step = { provider: "deepseek", model: "vendor/model-a", effort: null };
  for (const effort of [null, "gone"]) {
    const settings = { ...DONE, reviewRouting: { ...DONE.reviewRouting, fallbackChain: [{ ...step, effort }] } };
    const panel = await startFound({ settings });
    while (titleOf(panel) !== "Code review") press(panel, "Next");
    const isAsked = () => rootOf(panel).querySelectorAll("p").some((node) => isShown(node) && node.textContent === "Choose an effort level.");
    await until("the level is asked for", isAsked);
    assert.equal(isNextOff(panel), true);
    press(panel, "Add a step");
    press(panel, "gemini-4-neon-high");
    await until("the level is asked for again", isAsked);
    assert.equal(isNextOff(panel), true, "another step does not answer the question");
    press(panel, "Back");
    press(panel, "Next");
    await until("the level is asked for after Back", isAsked);
    assert.equal(isNextOff(panel), true);
    pick(panel, "high");
    assert.equal(isNextOff(panel), false);
  }
});

test("a list that answers an editor that is gone does not block the steps of the new one", async () => {
  const step = { provider: "deepseek", model: "vendor/model-a", effort: null };
  const settings = { ...DONE, reviewRouting: { ...DONE.reviewRouting, fallbackChain: [step] } };
  const panel = await startFound({ settings, answers: { models: () => undefined } });
  while (titleOf(panel) !== "Code review") press(panel, "Next");
  await until("the list is asked", () => panel.calls("models").length === 1);
  press(panel, "Back");
  press(panel, "Next");
  const select = option(panel, "Provider");
  select.value = "claude";
  select.dispatchEvent({ type: "change" });
  assert.equal(isNextOff(panel), false);
  panel.answerLate("models", { id: "deepseek", label: "DeepSeek", source: "live", error: null, incomplete: null, models: MODELS });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(isNextOff(panel), false);
});

test("a list that comes after the user closed it still asks for the level", async () => {
  const step = { provider: "deepseek", model: "vendor/model-a", effort: null };
  const settings = { ...DONE, reviewRouting: { ...DONE.reviewRouting, fallbackChain: [step] } };
  const panel = await startFound({ settings, answers: { models: () => undefined } });
  while (titleOf(panel) !== "Code review") press(panel, "Next");
  await until("the list is asked", () => panel.calls("models").length === 1);
  press(panel, "Change the model");
  press(panel, "Close the list of models");
  panel.answerLate("models", { id: "deepseek", label: "DeepSeek", source: "live", error: null, incomplete: null, models: MODELS });
  await until("the level is asked for", () => /Choose an effort level\./.test(textOf(panel)));
  assert.equal(isNextOff(panel), true);
  assert.equal(rootOf(panel).querySelectorAll(".model-row").length, 0);
});

test("a key that is typed as the model leads back to that step and is not sent", async () => {
  const panel = await startFound();
  await toReview(panel, { workers: "Yes" });
  answer(panel, "Provider", "OpenRouter");
  press(panel, "Later");
  type(panel, "Model id", "sk-or-v1-0123456789abcdef0123456789abcdef");
  press(panel, "Next");
  answer(panel, "Code review", "Gemini Neon in Antigravity only");
  answer(panel, "Plan review", "Off");
  answer(panel, "/boost and /teamwork", "No");
  answer(panel, "Update alerts", "No");
  press(panel, "Save");
  await until("the refusal is shown", () => /workers\.defaultModel looks like a key/.test(textOf(panel)));
  assert.equal(panel.calls("save").length, 0);
  press(panel, "Go to the step");
  onStep(panel, "Model and effort");
});

test("Change goes to one step, and Next there asks only what is missing before the summary", async () => {
  const panel = await startFound({ code: { found: SERENA_AND_MEMTRACE } });
  await toSummary(panel);
  press(panel, "Change Code intelligence");
  onStep(panel, "Code intelligence");
  pick(panel, "Use what I have: memtrace");
  press(panel, "Next");
  onStep(panel, "Check your answers");
  assert.match(rowText(panel, "code"), /memtrace/);

  press(panel, "Change Provider workers");
  pick(panel, "Yes");
  press(panel, "Next");
  answer(panel, "Provider", "OpenRouter");
  onStep(panel, "Key for OpenRouter");
  press(panel, "Later");
  type(panel, "Model id", "vendor/x");
  press(panel, "Next");
  onStep(panel, "Check your answers");
  assert.match(rowText(panel, "provider"), /OpenRouter/);
});

test("a refusal leads to the step of its field, and the next save can pass", async () => {
  const refusal = "invalid onboarding state: reviewRouting.fallbackChain[0].model is not a model of Antigravity";
  let isFirst = true;
  const panel = await startFound({
    answers: {
      save: (_, state) => {
        if (!isFirst) return { settings: { ...state.settings, completed: true }, notices: ["The step was not checked."] };
        isFirst = false;
        throw new Error(refusal);
      },
    },
  });
  await toSummary(panel);
  await save(panel);
  assert.equal(titleOf(panel), "Check your answers");
  assert.ok(textOf(panel).includes(refusal));
  press(panel, "Go to the step");
  onStep(panel, "Code review");
  assert.ok(textOf(panel).includes(refusal));
  press(panel, "Next");
  onStep(panel, "Check your answers");
  await save(panel);
  onStep(panel, "Setup saved");
  assert.match(textOf(panel), /The step was not checked\./);
});

test("each refused field leads to its own step", async () => {
  const cases = [
    ["not saved: planReview.fallbackChain[1] has no model", "Plan review"],
    ["invalid onboarding state: workers.defaultModel must be a model id", "Model and effort"],
    ["invalid onboarding state: workers.provider must be one of: deepseek", "Provider"],
    ["invalid onboarding state: workers.enabled must be a boolean", "Provider workers"],
    ["OpenRouter has no key; run ignis-workers.mjs key set openrouter", null],
    ["This model needs usage credits. Choose another model, or allow extra usage in settings.", "Model and effort"],
    ['Claude Code (your plan) has no model "***" for workers; choose one of: claude-one-5', "Model and effort"],
    ['The model "***" has no effort "***" (accepted levels: low, high)', "Model and effort"],
    ['The model "***" has no known effort levels, so no effort can be asked for; leave it out', "Model and effort"],
    ['reviewRouting.fallbackChain[0]: OpenRouter has no model "***" for workers; list the models', "Code review"],
    ["Claude Code is not signed in. Run `claude` in a terminal and sign in.", null],
  ];
  for (const [refusal, title] of cases) {
    const save = () => {
      throw new Error(refusal);
    };
    const panel = await startFound({ settings: DONE, answers: { save } });
    for (let i = 0; i < 9; i += 1) press(panel, "Next");
    press(panel, "Save");
    await until("the refusal is shown", () => textOf(panel).includes(refusal));
    assert.equal(buttonNames(panel).includes("Go to the step"), title !== null, refusal);
    if (!title) continue;
    press(panel, "Go to the step");
    onStep(panel, title);
  }
});

test("a save without an answer says that it may still have worked, and keeps the answers", async () => {
  const panel = await startFound({ answers: { save: () => undefined } });
  await toSummary(panel);
  press(panel, "Save");
  assert.equal(button(rootOf(panel), "Save").disabled, true);
  await until("the save is posted", () => panel.calls("save").length === 1);
  panel.advanceTime(120_000);
  await until("the end is reported", () => /no answer within .* may still have/.test(textOf(panel)));
  assert.equal(button(rootOf(panel), "Save").disabled, false);
});

test("Skip setup asks once and saves only that", async () => {
  const panel = await startFound();
  assert.equal(buttonNames(panel).includes("Close"), false);
  press(panel, "Skip setup");
  assert.match(textOf(panel), /Skip the setup\?/);
  const keep = button(rootOf(panel), "Keep going");
  assert.equal(panel.document.activeElement, keep);
  assert.match(panel.byId.get(keep.getAttribute("aria-describedby"))?.textContent ?? "", /Skip the setup\?/);
  press(panel, "Keep going");
  assert.doesNotMatch(textOf(panel), /Skip the setup\?/);
  assert.equal(panel.document.activeElement, button(rootOf(panel), "Skip setup"));
  assert.equal(panel.calls("save").length, 0);
  press(panel, "Skip setup");
  press(panel, "Skip");
  await until("Settings is back", () => settingsOf(panel).hidden === false);
  assert.deepEqual(panel.calls("save"), [{ action: "save", token: TOKEN, patch: { completed: false, skipped: true } }]);
  assert.equal(rootOf(panel).hidden, true);
  assert.equal(rootOf(panel).children.length, 0);
});

test("a second run is closed without a save, and starts from the saved answers again", async () => {
  const panel = await startFound({ settings: DONE });
  assert.equal(buttonNames(panel).includes("Skip setup"), false);
  press(panel, "Next");
  pick(panel, "None");
  press(panel, "Close");
  press(panel, "Close without saving");
  assert.equal(settingsOf(panel).hidden, false);
  assert.equal(panel.calls("save").length, 0);
  button(settingsOf(panel), "Run the setup again").click();
  await until("this computer was looked at", () => /Found: /.test(textOf(panel)));
  press(panel, "Next");
  assert.equal(option(panel, "Use what I have: memtrace").checked, true);
  assert.equal(panel.calls("code_use").length, 0);
});

test("the end leads to Settings or to Workers", async () => {
  for (const [name, view] of [["Go to Settings", "view-settings"], ["Go to Workers", "view-workers"]]) {
    const panel = await startFound();
    await toSummary(panel);
    await save(panel);
    press(panel, name);
    assert.equal(panel.byId.get(view).hidden, false);
    assert.equal(settingsOf(panel).hidden, false);
    assert.equal(rootOf(panel).hidden, true);
    assert.equal(panel.byId.get("settings-title").textContent, "Settings");
    assert.ok(buttons(settingsOf(panel)).some((node) => nameOf(node) === "Run the setup again") || view === "view-workers");
  }
});

async function atCode(options) {
  const panel = await startFound({ ...options, answers: { detect: () => NO_SERVERS, ...options?.answers } });
  press(panel, "Next");
  onStep(panel, "Code intelligence");
  await until("the status is read", () => panel.calls("code_status").length > 0 && !/Looking for/.test(textOf(panel)));
  return panel;
}
const cards = (panel) => rootOf(panel).querySelectorAll(".settings-choice-card").map((node) => node.textContent);
const isSetUpDone = (panel) => /Agents use mcpls now\./.test(textOf(panel));

test("code intelligence: nothing found gives no 'Use what I have', and no option is recommended", async () => {
  const panel = await atCode();
  assert.deepEqual(cards(panel).map((text) => text.match(/^(Install mcpls|None)/)?.[0]), ["Install mcpls", "None"]);
  assert.doesNotMatch(textOf(panel), /Use what I have|recommended/i);
  assert.deepEqual(panel.calls("code_status"), [{ action: "code_status" }], "looking needs no token");
  assert.equal(isNextOff(panel), true);
});

test("code intelligence: the servers that were found are named, and Next keeps the chosen one without saving it", async () => {
  const panel = await atCode({ code: { found: SERENA_AND_MEMTRACE } });
  assert.match(cards(panel).join(), /Use what I have: serena.*Use what I have: memtrace/);
  pick(panel, "Use what I have: serena");
  press(panel, "Next");
  onStep(panel, "Provider workers");
  press(panel, "Back");
  assert.equal(option(panel, "Use what I have: serena").checked, true);
  press(panel, "Next");
  onStep(panel, "Provider workers");
  assert.deepEqual(changesOf(panel), []);
});

test("code intelligence: a choice that cannot be saved at the end is reported on the last screen, and the setup is done", async () => {
  const refuse = () => {
    throw new Error("The server serena is turned off.");
  };
  const panel = await startFound({ settings: DONE, code: { found: SERENA_AND_MEMTRACE }, answers: { code_use: refuse } });
  press(panel, "Next");
  pick(panel, "Use what I have: serena");
  while (titleOf(panel) !== "Check your answers") press(panel, "Next");
  assert.match(rowText(panel, "code"), /serena/);
  await save(panel);
  onStep(panel, "Setup saved");
  assert.deepEqual(changesOf(panel), ["save", "code_use"]);
  assert.match(textOf(panel), /code intelligence was not saved: The server serena is turned off\..*in Settings/);
});

test("code intelligence: a choice that was changed and changed back is not saved", async () => {
  const panel = await atCode({ settings: DONE });
  pick(panel, "None");
  press(panel, "Next");
  press(panel, "Back");
  pick(panel, "Use what I have: memtrace");
  while (titleOf(panel) !== "Check your answers") press(panel, "Next");
  await save(panel);
  assert.deepEqual(changesOf(panel), ["save"]);
});

test("a damaged stored review chain does not stop the setup: the steps that repair it are saved first", async () => {
  const refusal = "not saved: reviewRouting.fallbackChain is damaged";
  let isDamaged = true;
  const panel = await startFound({
    settings: { ...FRESH, reviewRouting: { ...FRESH.reviewRouting, fallbackChain: null } },
    answers: {
      save: ({ patch }, state) => {
        if (!patch.reviewRouting?.fallbackChain) throw new Error(refusal);
        isDamaged = false;
        state.settings = { ...state.settings, ...patch };
        return { settings: state.settings, notices: [] };
      },
      code_use: ({ server }, state) => {
        if (isDamaged) throw new Error(refusal);
        return { ...state.code, server, message: "Saved.", settings: { ...state.settings, codeIntelligence: { server } } };
      },
    },
  });
  await toSummary(panel);
  assert.deepEqual(changesOf(panel), []);
  await save(panel);
  onStep(panel, "Setup saved");
  assert.deepEqual(changesOf(panel), ["save", "code_use"]);
  assert.doesNotMatch(textOf(panel), /not saved/);
});

const onStepTitle = (panel, title) => assert.equal(titleOf(panel), title);

test("code intelligence: mcpls is installed by the user, checked again and set up once", async () => {
  const copied = [];
  const globals = { ...BROWSER, navigator: { clipboard: { writeText: async (text) => copied.push(text) } } };
  const panel = await atCode({ globals });
  pick(panel, "Install mcpls");
  assert.ok(textOf(panel).includes(INSTALL.command) && textOf(panel).includes(INSTALL.note));
  assert.match(textOf(panel), /can run code of the project/);
  assert.match(textOf(panel), /later, in each project/);
  assert.equal(buttonNames(panel).includes("Set up"), false);
  assert.equal(isNextOff(panel), true);
  press(panel, "Copy");
  await until("the command is copied", () => copied.length === 1);
  assert.deepEqual(copied, [INSTALL.command]);

  press(panel, "Check again");
  await until("the second look is reported", () => /mcpls was not found yet\./.test(textOf(panel)));
  panel.state.code = { ...panel.state.code, mcpls: { ...panel.state.code.mcpls, available: true } };
  press(panel, "Check again");
  await until("mcpls is found", () => buttonNames(panel).includes("Set up"));
  assert.equal(textOf(panel).includes(INSTALL.command), false);
  assert.equal(panel.document.activeElement, button(rootOf(panel), "Set up"));

  const setUp = button(rootOf(panel), "Set up");
  setUp.click();
  setUp.click();
  assert.equal(setUp.disabled, true);
  assert.match(textOf(panel), /Setting up mcpls/);
  assert.equal(button(rootOf(panel), "Back").disabled, true);
  await until("mcpls is set up", () => isSetUpDone(panel));
  assert.deepEqual(panel.calls("code_set_up"), [{ action: "code_set_up", token: TOKEN }]);
  assert.equal(option(panel, "mcpls, set up by Ignis").checked, true);
  press(panel, "Next");
  onStep(panel, "Provider workers");
  assert.equal(panel.calls("code_use").length, 0);
});

test("code intelligence: a set-up that fails is shown as text, stays open and can be repeated", async () => {
  let isFirst = true;
  const panel = await atCode({
    code: { mcpls: { ...NOTHING_FOUND.mcpls, available: true } },
    answers: {
      code_set_up: (_, state) => {
        if (!isFirst) return { ...state.code, server: "mcpls", kind: "mcpls", managed: true, mcpls: { ...state.code.mcpls, isSetUp: true }, message: "Agents use mcpls now.", settings: state.settings };
        isFirst = false;
        throw new Error("mcpls could not be set up: <b>bad</b>");
      },
    },
  });
  pick(panel, "Install mcpls");
  press(panel, "Set up");
  await until("the failure is shown", () => /mcpls could not be set up: <b>bad<\/b>/.test(textOf(panel)));
  onStepTitle(panel, "Code intelligence");
  assert.equal(isNextOff(panel), true);
  assert.equal(option(panel, "Install mcpls").checked, true);
  press(panel, "Set up");
  await until("mcpls is set up", () => isSetUpDone(panel));
  assert.equal(isNextOff(panel), false);
});

test("code intelligence: with an mcpls of the user there is nothing to set up", async () => {
  const panel = await atCode({ code: { found: [{ name: "MCPLS", kind: "mcpls" }], mcpls: { ...NOTHING_FOUND.mcpls, available: true } } });
  assert.deepEqual(cards(panel).map((text) => text.match(/^(Use what I have: MCPLS|None)/)?.[0]), ["Use what I have: MCPLS", "None"]);
});

test("code intelligence: a set-up mcpls whose program is gone can be installed again", async () => {
  const settings = { ...DONE, codeIntelligence: { server: "mcpls" } };
  const panel = await atCode({ settings, code: { managed: true } });
  assert.equal(option(panel, "mcpls, set up by Ignis").checked, true);
  assert.match(cards(panel).join(), /mcpls, set up by Ignis.*must be set up again/);
  pick(panel, "Install mcpls");
  assert.ok(textOf(panel).includes(INSTALL.command));
  panel.state.code = { ...panel.state.code, mcpls: { ...panel.state.code.mcpls, available: true } };
  press(panel, "Check again");
  await until("the program is found at another place", () => buttonNames(panel).includes("Set up"));
  assert.match(cards(panel).join(), /must be set up again/);
  press(panel, "Set up");
  await until("mcpls is set up", () => isSetUpDone(panel));
  assert.doesNotMatch(cards(panel).join(), /Install mcpls|must be set up again/);
});

test("code intelligence: an old setup with Memtrace on shows it, also when it is not found now", async () => {
  const panel = await atCode({ settings: DONE, code: { found: [] } });
  assert.equal(option(panel, "Use what I have: memtrace").checked, true);
  assert.match(cards(panel).join(), /memtrace.*It was not found now\./);
  press(panel, "Next");
  onStep(panel, "Provider workers");
  assert.equal(panel.calls("code_use").length, 0);
});

test("code intelligence: a finished setup without a server shows None", async () => {
  const panel = await atCode({ settings: { ...DONE, codeIntelligence: { server: null } } });
  assert.equal(option(panel, "None").checked, true);
  assert.equal(isNextOff(panel), false);
});

test("code intelligence: a status that cannot be read does not stop the setup and can be repeated", async () => {
  let isFirst = true;
  const code_status = (_, state) => {
    if (!isFirst) return state.code;
    isFirst = false;
    throw new Error("servers.json cannot be read.");
  };
  const panel = await atCode({ answers: { code_status } });
  assert.match(textOf(panel), /servers\.json cannot be read\./);
  assert.equal(isNextOff(panel), false);
  press(panel, "Try again");
  await until("the options are there", () => /None/.test(textOf(panel)));
  assert.equal(isNextOff(panel), true);
});

test("the first screen names Memtrace when it is found and never as missing", async () => {
  const found = await startFound({ answers: { detect: () => ({ ...DETECTED, clis: { ...DETECTED.clis, memtrace: true, codex: false } }) } });
  assert.match(textOf(found), /Found: Antigravity, Claude Code, Memtrace\..*Not found: Codex\./);
});

for (const [label, change, picked, said] of [
  ["the mcpls that Ignis set up is back", { managed: true, mcpls: { ...NOTHING_FOUND.mcpls, available: true, isSetUp: true } }, "mcpls, set up by Ignis", /mcpls was found on this computer\./],
  ["the user added a server of their own", { found: [{ name: "MCPLS", kind: "mcpls" }] }, "Use what I have: MCPLS", /Your own server MCPLS was found\./],
]) {
  test(`code intelligence: Check again picks what replaced the option to install: ${label}`, async () => {
    const settings = change.managed ? { ...DONE, codeIntelligence: { server: "mcpls" } } : FRESH;
    const panel = await atCode({ settings, code: { managed: Boolean(change.managed) } });
    pick(panel, "Install mcpls");
    panel.state.code = { ...panel.state.code, ...change };
    press(panel, "Check again");
    await until("the look is reported", () => said.test(textOf(panel)));
    assert.equal(option(panel, picked).checked, true);
    assert.equal(isNextOff(panel), false);
    assert.doesNotMatch(cards(panel).join() + buttonNames(panel).join(), /Install mcpls|Set up|Check again/);
    let at = panel.document.activeElement;
    while (at && at !== rootOf(panel)) at = at.parentNode;
    assert.equal(at, rootOf(panel), "the focus is on the page");
    assert.equal(panel.calls("code_use").length, 0);
  });
}

test("code intelligence: a second look without an answer does not speak of a change", async () => {
  let isFirst = true;
  const code_status = (_, state) => {
    if (!isFirst) return undefined;
    isFirst = false;
    return state.code;
  };
  const panel = await atCode({ answers: { code_status } });
  pick(panel, "Install mcpls");
  press(panel, "Check again");
  await until("the look is asked", () => panel.calls("code_status").length === 2);
  panel.advanceTime(120_000);
  await until("the end is reported", () => /no answer within/.test(textOf(panel)));
  assert.doesNotMatch(textOf(panel), /may still have/);
});

async function atWaitingCode() {
  const panel = await startFound({ answers: { detect: () => NO_SERVERS, code_status: () => undefined } });
  press(panel, "Next");
  onStep(panel, "Code intelligence");
  assert.match(textOf(panel), /Looking for programs on this computer/);
  assert.equal(isNextOff(panel), true);
  return { panel, step: rootOf(panel).querySelector(".setup-step") };
}
const lateCode = async (panel) => {
  panel.answerLate("code_status", NOTHING_FOUND);
  await new Promise((resolve) => setTimeout(resolve, 20));
};

test("code intelligence: a late status is shown on its step", async () => {
  const { panel } = await atWaitingCode();
  await lateCode(panel);
  assert.equal(option(panel, "None").checked, false);
});

test("code intelligence: a late status after Back changes no screen and is there on the return", async () => {
  const { panel, step } = await atWaitingCode();
  press(panel, "Back");
  await lateCode(panel);
  onStep(panel, "Set up Ignis Swarm");
  assert.match(step.textContent, /Looking for programs on this computer/, "the step that is gone is not drawn");
  press(panel, "Next");
  assert.equal(option(panel, "None").checked, false);
});

test("code intelligence: a late status after the setup was closed shows nothing", async () => {
  const { panel, step } = await atWaitingCode();
  press(panel, "Skip setup");
  press(panel, "Skip");
  await until("Settings is back", () => settingsOf(panel).hidden === false);
  const focused = panel.document.activeElement;
  await lateCode(panel);
  assert.equal(rootOf(panel).children.length, 0);
  assert.match(step.textContent, /Looking for programs on this computer/);
  assert.equal(panel.document.activeElement, focused);
});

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
const PLAN_MODELS = [planModel("claude-one-5"), planModel("claude-two-5", { needsCredits: true })];
const planAnswers = (answers = {}) => ({
  read: (_, state) => ({
    version: 1,
    settings: state.settings,
    warnings: [],
    damaged: null,
    providers: state.providers,
    planProviders: [{ id: "claude-code", label: PLAN_NAME }],
    limits: { maxWorkers: 8, chainSteps: 5, reviewEfforts: ["low", "medium", "high"] },
  }),
  models: ({ provider }) => ({ id: provider, label: provider, source: "live", error: null, incomplete: null, models: PLAN_MODELS }),
  ...answers,
});
const PLAN_NAME = "Claude Code (your plan)";
const listed = (panel) => rootOf(panel).querySelectorAll(".model-row");

test("Claude Code is chosen in the setup without a key, and extra usage stays off", async () => {
  const notice = "A notice of the save.";
  const saveWithNotice = ({ patch }, state) => ({ settings: { ...state.settings, ...patch }, notices: [notice] });
  const panel = await startFound({ answers: planAnswers({ save: saveWithNotice }) });
  await toReview(panel, { workers: "Yes" });
  assert.match(option(panel, PLAN_NAME).parentNode.textContent, /No key needed\./);
  pick(panel, PLAN_NAME);
  assert.doesNotMatch(rootOf(panel).querySelector(".setup-lines").textContent, /your own key/);
  press(panel, "Next");
  onStep(panel, "Model and effort");
  await until("the models are listed", () => listed(panel).length === 2);
  assert.deepEqual(listed(panel).map((node) => node.textContent), [
    "claude-one-5effort low, high",
    "claude-two-5needs usage credits · effort low, high",
  ]);
  assert.doesNotMatch(textOf(panel), /key|costs more/);
  listed(panel)[0].click();
  pick(panel, "high");
  press(panel, "Next");
  answer(panel, "Code review", "Gemini Neon in Antigravity only");
  answer(panel, "Plan review", "Off");
  answer(panel, "/boost and /teamwork", "No");
  answer(panel, "Update alerts", "No");
  assert.equal(rowText(panel, "key"), undefined);
  assert.ok(rowText(panel, "provider").includes(PLAN_NAME));
  assert.match(textOf(panel), /Extra usage is off.*You can change it in Settings\./);
  await save(panel);
  assert.deepEqual(lastPatch(panel).workers, { enabled: true, provider: "claude-code", defaultModel: "claude-one-5", defaultEffort: "high" });
  onStep(panel, "Setup saved");
  assert.doesNotMatch(textOf(panel), /no key/);
  assert.ok(textOf(panel).includes(notice));
});

for (const [allowExtraUsage, said] of [[true, /Extra usage is on.*You can change it in Settings\./], [false, /Extra usage is off/]]) {
  test(`a second run with Claude Code saved fills the answers in and keeps extra usage ${allowExtraUsage ? "on" : "off"}`, async () => {
    const workers = { ...DONE.workers, provider: "claude-code", defaultModel: "claude-one-5", defaultEffort: "high", allowExtraUsage };
    const panel = await startFound({ settings: { ...DONE, workers }, answers: planAnswers() });
    assert.equal(countOf(panel), "Step 1 of 10");
    for (let i = 0; i < 3; i += 1) press(panel, "Next");
    onStep(panel, "Provider");
    assert.equal(option(panel, PLAN_NAME).checked, true);
    pick(panel, "DeepSeek");
    pick(panel, PLAN_NAME);
    press(panel, "Next");
    onStep(panel, "Model and effort");
    assert.match(textOf(panel), /claude-one-5.*Effort: high/);
    for (let i = 0; i < 5; i += 1) press(panel, "Next");
    onStep(panel, "Check your answers");
    assert.match(textOf(panel), said);
    await save(panel);
    assert.deepEqual(lastPatch(panel).workers, { enabled: true, provider: "claude-code", defaultModel: "claude-one-5", defaultEffort: "high" });
  });
}

test("a status error of Claude Code in the setup shows its message and Try again, without a free field", async () => {
  const problem = "Claude Code was not found.";
  const models = () => {
    throw new Error(problem);
  };
  const panel = await startFound({ answers: planAnswers({ models }) });
  await toReview(panel, { workers: "Yes" });
  answer(panel, "Provider", PLAN_NAME);
  await until("the problem is shown", () => textOf(panel).includes(problem));
  assert.equal(rootOf(panel).querySelectorAll("input").length, 0);
  assert.equal(isNextOff(panel), true);
  press(panel, "Try again");
  await until("it is asked again", () => panel.calls("models").length === 2);
});

test("workers without Antigravity: the setup names Claude Code as the exception only when it is offered", async () => {
  const detect = () => ({ ...DETECTED, clis: { ...DETECTED.clis, agy: false } });
  const atWorkers = async (answers) => {
    const panel = await startFound({ settings: DONE, answers: { ...answers, detect } });
    for (let i = 0; i < 2; i += 1) press(panel, "Next");
    onStep(panel, "Provider workers");
    return textOf(panel);
  };
  assert.match(await atWorkers(planAnswers()), /Workers need it, except the ones on Claude Code\./);
  assert.match(await atWorkers({}), /Workers need it\./);
});

test("the setup speaks of a plan and of extra usage only when they matter", async () => {
  const panel = await startFound({ settings: DONE, answers: planAnswers() });
  for (let i = 0; i < 9; i += 1) press(panel, "Next");
  onStep(panel, "Check your answers");
  assert.doesNotMatch(textOf(panel), /[Ee]xtra usage/);

  const old = await startFound({ settings: DONE });
  for (let i = 0; i < 2; i += 1) press(old, "Next");
  onStep(old, "Provider workers");
  assert.doesNotMatch(textOf(old), /plan/);
  press(old, "Next");
  assert.equal(rootOf(old).querySelectorAll(".settings-choice-card").length, PROVIDERS.length);
  assert.match(textOf(old), /It bills your own key, under its own terms\./);
});

test("the own steps of a review in the setup do not offer Claude Code on the plan", async () => {
  const panel = await startFound({ answers: planAnswers() });
  await toReview(panel);
  pick(panel, "My own steps");
  press(panel, "Add a step");
  assert.deepEqual(option(panel, "Provider").options.map((entry) => entry.textContent), ["Antigravity", "Claude Code", "Codex", "DeepSeek", "Anthropic"]);
});

test("the summary is silent about extra usage when Claude Code is saved but workers are off", async () => {
  const workers = { ...DONE.workers, provider: "claude-code", defaultModel: "claude-one-5", allowExtraUsage: true };
  const panel = await startFound({ settings: { ...DONE, workers }, answers: planAnswers() });
  press(panel, "Next");
  press(panel, "Next");
  onStep(panel, "Provider workers");
  pick(panel, "No");
  for (let i = 0; i < 5; i += 1) press(panel, "Next");
  onStep(panel, "Check your answers");
  assert.doesNotMatch(textOf(panel), /[Ee]xtra usage/);
});

for (const [label, plan] of [["with Go", { id: "opencode-go", label: "OpenCode Go" }], ["without Go", null]]) {
  test(`the setup is true for an OpenCode key ${label}`, async () => {
    const listed = MODELS.map((spec) => (plan ? { ...spec, plan, prices: null } : spec));
    const answers = planAnswers({
      models: ({ provider }) => ({ id: provider, label: provider, source: "live", error: null, incomplete: null, models: listed }),
    });
    const read = (_, state) => {
      const answer = answers.read(_, state);
      const entry = { id: "opencode", label: "OpenCode", keyName: "OPENCODE_API_KEY", key: "file", keyCommand: "workers key set opencode", mayHavePlan: true };
      return { ...answer, providers: [...answer.providers, entry] };
    };
    const panel = await startFound({ answers: { ...answers, read } });
    press(panel, "Next");
    press(panel, "Next");
    await answerCode(panel);
    assert.match(textOf(panel), /The provider bills your own key, or counts the use against the plan of that key\./);
    answer(panel, "Provider workers", "Yes");
    onStep(panel, "Provider");
    pick(panel, "OpenCode");
    const lines = () => rootOf(panel).querySelector(".setup-lines").textContent;
    if (plan) await until("the plan is said", () => lines().includes("Your key has the OpenCode Go plan."));
    assert.match(lines(), /It uses your own key, under its own terms: the plan of the key, when the model is on it, or its balance\./);
    assert.equal(/OpenCode Go/.test(lines()), Boolean(plan));
    press(panel, "Next");
    onStep(panel, "Model and effort");
    await until("the models are listed", () => rootOf(panel).querySelectorAll(".model-row").length === 1);
    assert.match(textOf(panel), /A higher effort thinks longer, and costs more or uses more of your plan\./);
    const shown = rootOf(panel).querySelector(".model-row").textContent;
    assert.match(shown, plan ? /on your plan/ : /[$]0\.14 in/);
    assert.equal(textOf(panel).includes("Your key has the OpenCode Go plan."), Boolean(plan));
  });
}
