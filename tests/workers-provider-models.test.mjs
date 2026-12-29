import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { listServer, mk } from "./helpers.mjs";
import { withIsolatedEnv } from "./helpers/claude-setup.mjs";
import { validateModelId } from "../scripts/workers/constants.mjs";
import { checkProviderSteps, findPlanModel, findWorkerModel, listProviderModels, modelLines, readProviderModels } from "../scripts/workers/provider-models.mjs";
import { providerOf } from "../scripts/workers/providers/index.mjs";

const KEY = "sk-list-key-0123456789";
const SPEC = {
  id: "maker/one",
  name: "One",
  contextWindow: 1000,
  maxOutputTokens: 200,
  efforts: ["low", "high"],
  defaultEffort: "high",
  prices: { inputUsdPer1M: 1, cachedReadUsdPer1M: 0.1, outputUsdPer1M: 2 },
};

const PAID = { id: "model-paid", efforts: [], needsCredits: true };
const REFUSED_IDS = ["sonnet[1m]", "-flag"].map((id) => ({ id, efforts: [], needsCredits: false }));
const NEEDS_EXTRA_USAGE = /for workers; none is usable without extra usage$/;
const OFFERS_NONE = /for workers; Claude Code offers no model that workers can use$/;

for (const [name, models, allowExtraUsage, pattern] of [
  ["only a model that needs credits", [PAID], false, NEEDS_EXTRA_USAGE],
  ["a model that needs credits and ids of another shape", [PAID, ...REFUSED_IDS], false, NEEDS_EXTRA_USAGE],
  ["no model", [], false, OFFERS_NONE],
  ["no model, with extra usage", [], true, OFFERS_NONE],
  ["only ids of another shape", REFUSED_IDS, false, OFFERS_NONE],
  ["only ids of another shape, with extra usage", REFUSED_IDS, true, OFFERS_NONE],
]) {
  test(`a missing plan model is refused with the reason when Claude Code offers ${name}`, () => {
    const status = { available: true, message: null, models };
    assert.throws(() => findPlanModel({ model: "model-other" }, status, { allowExtraUsage }), { kind: "validation", message: pattern });
  });
}

test("a model id of another shape is refused before a worker starts, also when Claude Code offers it", () => {
  for (const { id } of REFUSED_IDS) {
    assert.throws(() => validateModelId(id), { kind: "validation", message: `Invalid worker model: ${id}` });
  }
});

const noClaude = async () => ({ available: false, reason: "missing", message: "Claude Code was not found.", models: [] });

const readData = ({ models }) => {
  if (!models) throw new Error("no list, says the provider");
  return models.data;
};

async function setup(t, { answerOf = () => ({ json: { data: [SPEC] } }), ...patch } = {}) {
  const server = await listServer(t, answerOf);
  const entry = {
    ...providerOf("openrouter"),
    baseUrl: server.url,
    listRequests: [{ name: "models", path: "/list" }],
    readModels: readData,
    headers: () => ({}),
    ...patch,
  };
  const list = (options = {}) => listProviderModels("openrouter", { apiKey: KEY, env: {}, entryOf: () => entry, ...options });
  return { server, list };
}

test("every list of the provider is asked for with the key, and one that failed is given as null", async (t) => {
  let seen;
  const { server, list } = await setup(t, {
    answerOf: (url) => (url === "/list" ? { json: { data: [SPEC] } } : { status: 500 }),
    listRequests: [{ name: "models", path: "/list" }, { name: "plan", path: "/plan" }],
    readModels: (lists) => {
      seen = lists;
      return lists.models.data;
    },
  });
  assert.deepEqual(await list(), { models: [SPEC], source: "live", error: null, incomplete: "HTTP 500" });
  assert.deepEqual(seen, { models: { data: [SPEC] }, plan: null });
  assert.deepEqual(server.requests.map((r) => [r.method, r.url, r.authorization]).sort(), [
    ["GET", "/list", `Bearer ${KEY}`],
    ["GET", "/plan", `Bearer ${KEY}`],
  ]);
  await list();
  assert.equal(server.requests.length, 4, "a list with a part missing was kept");
});

test("a list is asked for with the authentication headers of its provider", async (t) => {
  const { server, list } = await setup(t, { authHeaders: (key) => ({ Authorization: `Token ${key}` }) });
  await list();
  assert.deepEqual(server.requests.map((r) => r.authorization), [`Token ${KEY}`]);
});

test("a list is kept for 10 minutes per key", async (t) => {
  const { server, list } = await setup(t);
  let at = 1_000_000;
  const now = () => at;
  await list({ now });
  at += 10 * 60_000 - 1;
  await list({ now });
  assert.equal(server.requests.length, 1);
  await list({ now, apiKey: "sk-another-key" });
  assert.equal(server.requests.length, 2);
  at += 1;
  await list({ now });
  assert.equal(server.requests.length, 3);
});

for (const [label, answer, reason] of [
  ["an error", { status: 503, json: { error: "SECRET TEXT" } }, /HTTP 503/],
  ["a refused key", { status: 401, json: { error: "SECRET TEXT" } }, /refused the key/],
  ["no JSON", { raw: "SECRET TEXT" }, /not valid JSON/],
  ["another shape", { json: { data: null } }, /no model list/],
  ["only ids that no spawn accepts", { json: { data: [{ ...SPEC, id: "SECRET TEXT" }] } }, /no usable model/],
  ["too much", { raw: `"${"x".repeat(8 * 1024 * 1024)}"` }, /8 MB/],
]) {
  test(`a provider that answers with ${label} gives one short sentence, and nothing is kept`, async (t) => {
    let current = answer;
    const { list } = await setup(t, { answerOf: () => current });
    await assert.rejects(list(), (err) => {
      assert.match(err.message, /^The model list of OpenRouter could not be read: /);
      assert.match(err.message, reason);
      assert.doesNotMatch(err.message, /SECRET|says the provider/);
      assert.ok(err.message.length < 200);
      return true;
    });
    current = { json: { data: [SPEC] } };
    assert.equal((await list()).source, "live");
  });
}

test("a second list without models counts as missing, and the rest is not kept", async (t) => {
  const { server, list } = await setup(t, {
    answerOf: (url) => ({ json: url === "/list" ? { data: [SPEC] } : { error: { message: "later" } } }),
    listRequests: [{ name: "models", path: "/list" }, { name: "plan", path: "/plan" }],
  });
  assert.equal((await list()).incomplete, "the answer has no model list");
  await list();
  assert.equal(server.requests.length, 4);
});

test("the key never follows a redirect", async (t) => {
  const other = await listServer(t, () => ({ json: { data: [SPEC] } }));
  const { list } = await setup(t, { answerOf: () => ({ status: 302, headers: { Location: `${other.url}/list` } }) });
  await assert.rejects(list(), /could not be read/);
  assert.deepEqual(other.requests, []);
});

test("a list ends after 15 seconds without an answer", async (t) => {
  const { list } = await setup(t, { answerOf: () => "hang" });
  const limits = [];
  t.mock.method(AbortSignal, "timeout", (ms) => {
    limits.push(ms);
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException("late", "TimeoutError")), 50);
    return controller.signal;
  });
  await assert.rejects(list(), /could not be read.*15 seconds/);
  assert.deepEqual(limits, [15_000]);
});

test("a provider with built-in models gives them with the reason", async (t) => {
  const { builtinModels } = providerOf("deepseek");
  const { list } = await setup(t, { answerOf: () => ({ status: 503 }), builtinModels, label: "DeepSeek" });
  const { models, source, error } = await list();
  assert.deepEqual([models.map((spec) => spec.id), source], [["deepseek-flash", "deepseek-v4-pro"], "builtin"]);
  assert.match(error, /DeepSeek could not be read.*HTTP 503/);
});

test("the list of DeepSeek comes from the address in the environment", async (t) => {
  const server = await listServer(t, () => ({ json: { data: [{ id: "deepseek-new" }] } }));
  const { models } = await listProviderModels("deepseek", { apiKey: KEY, env: { DEEPSEEK_BASE_URL: `${server.url}/v1/` } });
  assert.deepEqual([models.map((spec) => spec.id), server.requests[0]?.url], [["deepseek-new"], "/models"]);
});

test("a level or an id that no spawn accepts is left out", async (t) => {
  const odd = { ...SPEC, id: "maker/odd", efforts: ["\u001b[31m"], defaultEffort: "\u001b[31m" };
  const some = { ...SPEC, id: "maker/some", efforts: ["low", "a b"], defaultEffort: "a b" };
  const { list } = await setup(t, { answerOf: () => ({ json: { data: [odd, some, { ...SPEC, id: "a\nb" }] } }) });
  assert.deepEqual((await list()).models.map((spec) => [spec.id, spec.efforts, spec.defaultEffort]), [
    ["maker/odd", null, null],
    ["maker/some", ["low"], null],
  ]);
});

test("the report has every ready provider with a key, and one that fails does not stop the others", async (t) => {
  const home = mk(t, "ignis-models-");
  fs.writeFileSync(path.join(home, ".env"), "OPENROUTER_API_KEY=sk-from-file\n");
  const asked = [];
  const report = await readProviderModels({
    home,
    env: { DEEPSEEK_API_KEY: "sk-deepseek" },
    listModels: async (id, { apiKey }) => {
      asked.push([id, apiKey]);
      if (id === "openrouter") throw new Error("The model list of OpenRouter could not be read: HTTP 503");
      return { models: [SPEC], source: "live", error: null };
    },
    readClaude: noClaude,
  });
  assert.deepEqual(asked, [["deepseek", "sk-deepseek"], ["openrouter", "sk-from-file"]]);
  assert.deepEqual(report, [
    { id: "deepseek", label: "DeepSeek", source: "live", error: null, models: [SPEC] },
    { id: "openrouter", label: "OpenRouter", source: null, error: "The model list of OpenRouter could not be read: HTTP 503", models: [] },
  ]);
  const lines = modelLines(report);
  assert.equal(lines.length, 3);
  assert.match(lines[1], /maker\/one.*1000.*200.*low, high.*default high.*1.*0\.1.*2/);
  assert.match(lines[2], /OpenRouter.*HTTP 503/);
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

test("the models of Claude Code come from the installed program, without a key", async (t) => {
  const { signal } = new AbortController();
  const asked = [];
  const report = await readProviderModels({
    home: mk(t, "ignis-models-"),
    env: {},
    provider: "claude-code",
    listModels: () => assert.fail("a provider with a key was asked"),
    readClaude: async (options) => {
      asked.push(options.signal);
      return PLAN_STATUS;
    },
    signal,
  });
  const unknown = { contextWindow: null, maxOutputTokens: null, defaultEffort: null, prices: null };
  const models = [
    { id: "model-fast", label: "Fast", efforts: ["low", "high"], needsCredits: false, ...unknown },
    { id: "model-paid", label: "Paid", efforts: null, needsCredits: true, ...unknown },
  ];
  assert.deepEqual(report, [{ id: "claude-code", label: "Claude Code (your plan)", source: "live", error: null, models }]);
  assert.deepEqual(asked, [signal]);
});

test("a Claude Code that cannot be used gives its own message instead of a list", async (t) => {
  const message = "Claude Code is not signed in. Run `claude` in a terminal and sign in.";
  const readClaude = async () => ({ ...PLAN_STATUS, available: false, reason: "signed_out", message, models: [] });
  await assert.rejects(readProviderModels({ home: mk(t, "ignis-models-"), env: {}, provider: "claude-code", readClaude }), {
    name: "WorkerError",
    kind: "config",
    message,
  });
});

test("a report of every provider has Claude Code last, and reads it side by side with the lists", { timeout: 10_000 }, async (t) => {
  const { signal } = new AbortController();
  const asked = [];
  let listAsked;
  const listing = new Promise((resolve) => (listAsked = resolve));
  const report = await readProviderModels({
    home: mk(t, "ignis-models-"),
    env: { OPENROUTER_API_KEY: KEY },
    listModels: async () => {
      listAsked();
      await new Promise((resolve) => setImmediate(resolve));
      asked.push("list answered");
      return listOf(SPEC);
    },
    readClaude: async (options) => {
      asked.push(options.signal);
      await listing;
      return PLAN_STATUS;
    },
    signal,
  });
  assert.deepEqual(asked, [signal, "list answered"]);
  assert.deepEqual(report.map(({ id, source, models }) => [id, source, models.map((model) => model.id)]), [
    ["openrouter", "live", [SPEC.id]],
    ["claude-code", "live", ["model-fast", "model-paid"]],
  ]);
});

test("the list of a provider with a key does not start Claude Code", async (t) => {
  const report = await readProviderModels({
    home: mk(t, "ignis-models-"),
    env: { OPENROUTER_API_KEY: KEY },
    provider: "openrouter",
    listModels: async () => listOf(SPEC),
    readClaude: () => assert.fail("Claude Code was started"),
  });
  assert.deepEqual(report.map(({ id }) => id), ["openrouter"]);
});

test("a temp folder that cannot be used does not cost the lists of the other providers", async (t) => {
  const home = mk(t, "ignis-models-");
  const missing = path.join(home, "missing");
  withIsolatedEnv(t, { TEMP: missing, TMP: missing, TMPDIR: missing, IGNIS_CLAUDE_CMD: "ignis-missing-claude" });
  const report = await readProviderModels({ home, env: { OPENROUTER_API_KEY: KEY }, listModels: async () => listOf(SPEC) });
  assert.deepEqual(report.map(({ id, source }) => [id, source]), [["openrouter", "live"], ["claude-code", null]]);
});

test("a model of Claude Code with an id that no spawn accepts is left out", async (t) => {
  const [model] = PLAN_STATUS.models;
  const models = [{ ...model, id: "a\u001b[31m\nb" }, model, { ...model, id: "a b" }];
  const [{ models: listed }] = await readProviderModels({
    home: mk(t, "ignis-models-"),
    env: {},
    provider: "claude-code",
    readClaude: async () => ({ ...PLAN_STATUS, models }),
  });
  assert.deepEqual(listed.map(({ id }) => id), ["model-fast"]);
});

test("a report of every provider needs no key when Claude Code can be used", async (t) => {
  const report = await readProviderModels({ home: mk(t, "ignis-models-"), env: {}, readClaude: async () => PLAN_STATUS });
  assert.deepEqual(report.map(({ id }) => id), ["claude-code"]);
});

test("a report of every provider leaves out a Claude Code that is not installed", async (t) => {
  const options = { home: mk(t, "ignis-models-"), listModels: async () => listOf(SPEC), readClaude: noClaude };
  const report = await readProviderModels({ ...options, env: { OPENROUTER_API_KEY: KEY } });
  assert.deepEqual(report.map(({ id }) => id), ["openrouter"]);
  await assert.rejects(readProviderModels({ ...options, env: {} }), { kind: "config", message: /^No provider has a key; save one with: / });
});

for (const reason of ["signed_out", "too_old", "not_plan", "limits", "failed"]) {
  test(`a report of every provider says why Claude Code cannot be used: ${reason}`, async (t) => {
    const message = `Invented message of ${reason}.`;
    const report = await readProviderModels({
      home: mk(t, "ignis-models-"),
      env: { OPENROUTER_API_KEY: KEY },
      listModels: async () => listOf(SPEC),
      readClaude: async () => ({ ...PLAN_STATUS, available: false, reason, message, models: [] }),
    });
    assert.deepEqual(report.slice(1), [{ id: "claude-code", label: "Claude Code (your plan)", source: null, error: message, models: [] }]);
    assert.equal(modelLines(report).at(-1), `Claude Code (your plan) (claude-code): ${message}`);
  });
}

test("the text of a plan model says that the plan includes it, without a price and without what is not known", async (t) => {
  const report = await readProviderModels({
    home: mk(t, "ignis-models-"),
    env: {},
    provider: "claude-code",
    readClaude: async () => PLAN_STATUS,
  });
  assert.deepEqual(modelLines(report), [
    "Claude Code (your plan) (claude-code): 2 models",
    "  model-fast: effort low, high; included in your plan",
    "  model-paid: no known effort levels; included in your plan; needs usage credits",
  ]);
});

const BARE_SPEC = { ...SPEC, id: "maker/bare", efforts: null, defaultEffort: null };
const STEP = { provider: "openrouter", model: SPEC.id, effort: "low" };
const TWO_KEYS = { OPENROUTER_API_KEY: KEY, OPENCODE_API_KEY: "sk-other" };
const listOf = (...models) => ({ models, source: "live", error: null });

async function checkSteps(t, steps, listModels = () => listOf(SPEC, BARE_SPEC)) {
  const asked = [];
  const notices = await checkProviderSteps(
    steps.map((step, i) => ({ where: `chain[${i}]`, step })),
    {
      home: mk(t, "ignis-steps-"),
      env: TWO_KEYS,
      listModels: async (id, { apiKey }) => {
        asked.push([id, apiKey]);
        return listModels(id);
      },
    },
  );
  return { notices, asked };
}

test("steps that their provider can run give no notice, and each provider is asked once", async (t) => {
  const { notices, asked } = await checkSteps(t, [
    STEP,
    { ...STEP, effort: "high" },
    { provider: "opencode", model: BARE_SPEC.id, effort: null },
    { provider: "openrouter", model: BARE_SPEC.id },
  ]);
  assert.deepEqual(notices, []);
  assert.deepEqual(asked, [["openrouter", KEY], ["opencode", "sk-other"]]);
});

const HALF_LIST = { ...listOf(BARE_SPEC), incomplete: "HTTP 500" };

for (const [name, model, effort] of [
  ["an effort that a half list cannot confirm", BARE_SPEC.id, "low"],
  ["a model that a half list does not have", "maker/none", undefined],
]) {
  test(`${name} is refused because of the list, not of the model`, async () => {
    await assert.rejects(findWorkerModel({ provider: "openrouter", model, effort }, async () => HALF_LIST, {}), (err) => {
      assert.equal(err.kind, "config");
      assert.match(err.message, /A part of the model list of OpenRouter could not be read: HTTP 500/);
      assert.ok(err.message.includes(model));
      return true;
    });
  });
}

test("a model of a half list runs when no effort is asked for", async () => {
  const found = await findWorkerModel({ provider: "openrouter", model: BARE_SPEC.id }, async () => HALF_LIST, {});
  assert.deepEqual(found, { spec: BARE_SPEC, effort: null });
});

test("the report says that a part of a list is missing", async (t) => {
  const report = await readProviderModels({
    home: mk(t, "ignis-models-"),
    env: { OPENROUTER_API_KEY: KEY },
    listModels: async () => HALF_LIST,
    readClaude: noClaude,
  });
  assert.equal(report[0].incomplete, "HTTP 500");
  assert.match(modelLines(report)[0], /1 models\. A part of the model list of OpenRouter could not be read: HTTP 500$/);
});

test("a step is not checked against a list with a part missing", async (t) => {
  const { notices } = await checkSteps(
    t,
    [{ ...STEP, effort: "high" }, STEP, { ...STEP, model: "maker/none" }],
    () => ({ ...listOf({ ...SPEC, efforts: null, defaultEffort: null }), incomplete: "HTTP 500" }),
  );
  assert.deepEqual(
    notices,
    [0, 1, 2].map((i) => `chain[${i}] was not checked: A part of the model list of OpenRouter could not be read: HTTP 500`),
  );
});

test("a step without an effort is refused with the levels of its model, and with the default when there is one", async (t) => {
  const steps = [STEP, { ...STEP, effort: null }];
  await assert.rejects(checkSteps(t, steps), /chain\[1\]: .*"maker\/one".*accepted levels: low, high; default: high/);
  await assert.rejects(checkSteps(t, steps, () => listOf({ ...SPEC, defaultEffort: null })), (err) => {
    assert.match(err.message, /^chain\[1\]: .*accepted levels: low, high/);
    assert.doesNotMatch(err.message, /default|null/);
    return true;
  });
});

test("the first step that is refused is named, also when a later one is refused sooner", async (t) => {
  const steps = [{ ...STEP, model: "maker/gone" }, { ...STEP, provider: "opencode", model: "maker/lost" }];
  const listModels = async (id) => {
    if (id === "openrouter") await new Promise((resolve) => setTimeout(resolve, 30));
    return listOf(SPEC);
  };
  await assert.rejects(
    checkSteps(t, steps, listModels),
    /chain\[0\]: OpenRouter has no model "maker\/gone".*models --provider openrouter/,
  );
});

test("a list that cannot be read gives a notice per step after one request, and does not hide a refused step", async (t) => {
  const problem = "The model list of OpenRouter could not be read: HTTP 503";
  const listModels = (id) => {
    if (id === "openrouter") throw new Error(problem);
    return listOf(SPEC);
  };
  const { notices, asked } = await checkSteps(t, [STEP, { ...STEP, model: "maker/other" }], listModels);
  assert.deepEqual(notices, [`chain[0] was not checked: ${problem}`, `chain[1] was not checked: ${problem}`]);
  assert.equal(asked.length, 1);
  await assert.rejects(
    checkSteps(t, [STEP, { ...STEP, provider: "opencode", effort: "max" }], listModels),
    /chain\[1\]: .*accepted levels: low, high/,
  );
});

test("the text says what is not known, and has at most 200 lines per provider", () => {
  const bare = { ...SPEC, contextWindow: null, maxOutputTokens: null, efforts: null, defaultEffort: null, prices: null };
  const linesOf = (count) =>
    modelLines([
      { id: "openrouter", label: "OpenRouter", source: "live", error: null, models: Array.from({ length: count }, (_, i) => ({ ...bare, id: `m-${i}` })) },
    ]);
  assert.match(linesOf(1)[1] ?? "", /m-0.*context unknown.*output unknown.*no known effort levels.*no estimate/);
  assert.equal(linesOf(199).length, 200);
  assert.match(linesOf(199).at(-1), /m-198/);
  const long = linesOf(200);
  assert.equal(long.length, 200);
  assert.match(long.at(-1), /2 more.*--json/);
});
