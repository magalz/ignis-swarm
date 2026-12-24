import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { listServer, mk } from "./helpers.mjs";
import { listProviderModels, modelLines, readProviderModels } from "../scripts/workers/provider-models.mjs";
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
  assert.deepEqual(await list(), { models: [SPEC], source: "live", error: null });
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
  ["another shape", { json: { data: null } }, /no usable model/],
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
