import assert from "node:assert/strict";
import fs from "node:fs";
import { describe, it } from "node:test";
import { READY_PROVIDER_IDS } from "../scripts/workers/providers/index.mjs";
import { provider as opencode } from "../scripts/workers/providers/opencode.mjs";

const { version } = JSON.parse(fs.readFileSync(new URL("../plugin.json", import.meta.url), "utf8"));
const LISTED_ADDRESS = "https://opencode.ai/inference/openai/v1";
const LIST_PATH = "/inference/v1/models";
const CHAT_PATH = "/inference/openai/v1/chat/completions";

const chatApi = { "chat-completions": { base_url: LISTED_ADDRESS, compatibility: { reasoning_field: "reasoning_content" } } };
const FLASH = {
  id: "deepseek-v4.1-flash",
  name: "DeepSeek V4.1 Flash",
  type: "chat",
  modalities: { input: ["text"], output: ["text"] },
  capabilities: { tools: { supported: true }, reasoning: { supported: true, toggle: true, effort: ["low", "high", "max"] } },
  limit: { context: 1000000, output: 384000 },
  cost: { text: { input: { price: 0.12, cache: { read: 0.0024 } }, output: { price: 0.48 } } },
  api: chatApi,
};
const KIMI = {
  ...FLASH,
  id: "kimi-k3.1-pro",
  name: "Kimi K3.1 Pro",
  capabilities: {
    tools: { supported: true },
    reasoning: { supported: true, default: { type: "effort", value: "max" }, effort: ["low", "high", "max"] },
  },
  limit: { context: 1048576, output: 1048576 },
  cost: { text: { input: { price: 2, cache: { read: 0.2, write: 2 } }, output: { price: 10 } } },
};
const BIG_PICKLE = {
  ...FLASH,
  id: "big-pickle",
  name: "Big Pickle",
  capabilities: { tools: { supported: true }, reasoning: { supported: true } },
  limit: { context: 200000, input: 160000, output: 32000 },
  cost: { text: { input: { price: 0, cache: { read: 0, write: 0 } }, output: { price: 0 } } },
};
const HAIKU = {
  ...FLASH,
  id: "claude-haiku-5-5",
  name: "Claude Haiku 5.5",
  api: { messages: { base_url: "https://opencode.ai/inference/anthropic/v1" } },
};
const EMBEDDING = {
  id: "text-embedding-3-small",
  name: "text-embedding-3-small",
  type: "embedding",
  modalities: { input: ["text"], output: ["embedding"] },
  capabilities: { tools: { supported: false }, reasoning: { supported: false } },
  limit: { context: 8192, output: 0 },
  cost: { text: { input: { price: 0.02 }, output: { price: 0 } } },
  api: { embeddings: { base_url: LISTED_ADDRESS } },
};

const NO_BALANCE = {
  error: {
    type: "invalid_request_error",
    message:
      "This model is from OpenCode API, which is billed from your balance. Your balance is empty. Add balance at https://opencode.ai/console/org_EXAMPLE/billing?credits=1, or switch to an OpenCode Go or free model.",
  },
  metadata: { workspace: "org_EXAMPLE", source: "balance" },
};
const FREE_LIMIT = {
  type: "error",
  error: {
    type: "FreeUsageLimitError",
    message: "Free usage limit reached. Free models work in OpenCode (https://opencode.ai); subscribe to OpenCode Go to keep going: https://opencode.ai/go",
  },
};

const listOf = (...data) => ({ models: { object: "list", data } });
const read = (...data) => opencode.readModels(listOf(...data));
const idsOf = (specs) => specs.map((spec) => spec.id);
const withText = (text, cost = {}) => ({ ...FLASH, cost: { text, ...cost } });

describe("OpenCode entry", () => {
  it("is ready, with fixed paths, and names the session and the plugin", () => {
    assert.equal(opencode.ready, true);
    assert.ok(READY_PROVIDER_IDS.includes("opencode"));
    assert.deepEqual(opencode.listRequests, [{ name: "models", path: LIST_PATH }]);
    assert.equal(opencode.chatPath, CHAT_PATH);
    assert.deepEqual(opencode.headers({ sessionId: "s" }), { "x-opencode-session": "s", "User-Agent": `ignis-swarm/${version}` });
    assert.equal(opencode.priceFactor(new Date("2026-12-21T02:00:00Z")), 1);
  });

  it("never uses an address of the list", () => {
    const moved = { ...FLASH, api: { "chat-completions": { base_url: "https://elsewhere.example/v1" } } };
    const models = read(moved);
    const used = JSON.stringify([models, opencode.listRequests, opencode.chatPath, opencode.keyCheck({ models })]);
    assert.equal(used.includes("elsewhere"), false);
    assert.equal(opencode.keyCheck({ models }).path, CHAT_PATH);
  });
});

describe("OpenCode model list", () => {
  it("gives the limits, levels, default and prices of each model", () => {
    const specs = read(FLASH, KIMI);
    assert.deepEqual(specs, [
      {
        id: "deepseek-v4.1-flash",
        name: "DeepSeek V4.1 Flash",
        contextWindow: 1000000,
        maxOutputTokens: 384000,
        efforts: ["low", "high", "max"],
        defaultEffort: null,
        format: "chat",
        prices: { inputUsdPer1M: 0.12, cachedReadUsdPer1M: 0.0024, outputUsdPer1M: 0.48 },
      },
      {
        id: "kimi-k3.1-pro",
        name: "Kimi K3.1 Pro",
        contextWindow: 1048576,
        maxOutputTokens: 1048576,
        efforts: ["low", "high", "max"],
        defaultEffort: "max",
        format: "chat",
        prices: { inputUsdPer1M: 2, cachedReadUsdPer1M: 0.2, outputUsdPer1M: 10 },
      },
    ]);
    for (const spec of specs) assert.equal(Object.isFrozen(spec), true);
  });

  it("offers only chat models with the chat endpoint, tools and text", () => {
    const others = [
      EMBEDDING,
      HAIKU,
      { ...FLASH, type: "decision" },
      { ...FLASH, capabilities: { tools: { supported: false } } },
      { ...FLASH, modalities: { output: ["image/png"] } },
    ];
    assert.deepEqual(idsOf(read(...others, KIMI)), ["kimi-k3.1-pro"]);
  });

  it("never offers a model whose two prices are zero, whatever its name", () => {
    const paidWithFreeName = { ...FLASH, id: "paid-free" };
    const freeInput = { ...withText({ input: { price: 0 }, output: { price: 1 } }), id: "free-input" };
    assert.deepEqual(idsOf(read(BIG_PICKLE, paidWithFreeName, freeInput)), ["paid-free", "free-input"]);
  });

  it("gives null for limits and levels that the entry does not state", () => {
    const [spec] = read({ ...FLASH, name: "", limit: undefined, capabilities: { tools: { supported: true } } });
    assert.deepEqual(
      [spec.name, spec.contextWindow, spec.maxOutputTokens, spec.efforts, spec.defaultEffort],
      [FLASH.id, null, null, null, null],
    );
    const empty = { tools: { supported: true }, reasoning: { effort: [], default: { type: "effort", value: "high" } } };
    const [none] = read({ ...FLASH, capabilities: empty });
    assert.deepEqual([none.efforts, none.defaultEffort], [null, null]);
  });

  const input = { price: 0.1, cache: { read: 0.01 } };
  const output = { price: 0.5 };
  const overrides = [{ when: { context: { gt: 100000 } }, price: 0.5 }];
  const batch = { when: { batch: { equals: true } } };
  for (const [label, entry] of [
    ["an input price by size", withText({ input: { ...input, overrides }, output })],
    ["an output price by size", withText({ input, output: { ...output, overrides } })],
    ["a multiplier", withText({ input, output }, { multipliers: [{ ...batch, factor: { text: 0.5 } }] })],
    ["a plain multiplier", withText({ input, output }, { multipliers: [{ ...batch, factor: 2 }] })],
    ["a nested multiplier", withText({ input, output }, { multipliers: [{ factor: { text: { input: { price: 1 }, output: 0.5 } } }] })],
    ["a multiplier without a factor", withText({ input, output }, { multipliers: [batch] })],
    ["no output price", withText({ input })],
    ["a negative price", withText({ input: { price: -1 }, output })],
    ["a price that is not a number", withText({ input, output: { price: "0.5" } })],
    ["a cached price that is not a number", withText({ input: { price: 0.1, cache: { read: "x" } }, output })],
    ["a cache write above the input price", withText({ input: { price: 1.1, cache: { read: 0.033, write: 1.375 } }, output })],
    ["cache writes priced by lifetime", withText({ input: { price: 5, cache: { read: 0.5, write: { "30m": 2.5, "12h": 5 } } }, output })],
    ["a cache write price that is not a number", withText({ input: { price: 0.1, cache: { write: "0.1" } }, output })],
    ["an input price by character", withText({ input: { ...input, unit: "character" }, output })],
    ["an output price by character", withText({ input, output: { ...output, unit: "character" } })],
    ["no cost", { ...FLASH, cost: undefined }],
  ]) {
    it(`has no known prices with ${label}`, () => {
      const [spec] = read(entry);
      assert.equal(spec.id, FLASH.id);
      assert.equal(spec.prices, null);
    });
  }

  it("keeps the prices with multipliers of 1, and without a cached price", () => {
    const [spec] = read(withText({ input: { price: 0.1 }, output }, { multipliers: [{ factor: 1 }, { factor: { text: 1 } }] }));
    assert.deepEqual(spec.prices, { inputUsdPer1M: 0.1, cachedReadUsdPer1M: null, outputUsdPer1M: 0.5 });
  });

  it("keeps the prices with the unit token, and with a cache write at the input price", () => {
    const [spec] = read(withText({ input: { price: 0.1, unit: "token", cache: { write: 0.1 } }, output: { ...output, unit: "token" } }));
    assert.deepEqual(spec.prices, { inputUsdPer1M: 0.1, cachedReadUsdPer1M: null, outputUsdPer1M: 0.5 });
  });

  it("skips an odd entry", () => {
    const odd = [null, "x", {}, { ...FLASH, id: 7 }, { ...FLASH, id: "" }, { ...FLASH, modalities: { output: 5 } }];
    assert.deepEqual(idsOf(read(...odd, FLASH)), [FLASH.id]);
  });

  it("throws when the list is missing, has a wrong shape or holds no model to offer", () => {
    for (const lists of [{}, { models: null }, { models: [] }, { models: { data: {} } }, listOf(), listOf(BIG_PICKLE)]) {
      assert.throws(() => opencode.readModels(lists), /OpenCode.*model list/, JSON.stringify(lists));
    }
  });
});

describe("OpenCode requests", () => {
  const spec = { id: FLASH.id, maxOutputTokens: 1000 };
  const adapt = (body, options) => opencode.adaptRequest(body, { spec, effort: null, reasoning: null, ...options });
  const cacheOf = (known) => ({ get: (key) => known[key], set() {}, recordHit() {}, recordMiss() {} });
  const called = (id) => ({ role: "assistant", content: null, tool_calls: [{ id }] });

  it("sends the given effort, and none when it is null, without changing the body", () => {
    const body = Object.freeze({ model: FLASH.id, reasoning_effort: "high" });
    assert.deepEqual(adapt(body, { effort: "max" }), { model: FLASH.id, reasoning_effort: "max" });
    assert.deepEqual(adapt(body), { model: FLASH.id });
  });

  it("asks for no more tokens than the model gives", () => {
    assert.deepEqual(adapt({ max_completion_tokens: 5000 }), { max_tokens: 1000 });
  });

  it("gives the remembered reasoning back to a model that uses reasoning_content", () => {
    const messages = Object.freeze([called("a"), called("b"), called("c")]);
    const out = adapt({ messages }, { reasoning: cacheOf({ a: "because", b: "" }) });
    assert.deepEqual(out.messages, [{ ...called("a"), reasoning_content: "because" }, { ...called("b"), reasoning_content: "" }, called("c")]);
    assert.equal(opencode.keepsReasoning, true);
  });

  it("adds no reasoning_content for a model that never used it", () => {
    const messages = [{ role: "user", content: "hi" }, called("a"), called("b")];
    assert.deepEqual(adapt({ messages }, { reasoning: cacheOf({ a: "", b: "" }) }).messages, messages);
  });

  it("does not try a refused request again", () => {
    const body = { tools: [{ type: "function" }], messages: [called("a")] };
    assert.equal(opencode.retryRequest(body, { status: 400 }), null);
  });
});

describe("OpenCode key check", () => {
  const priced = (id, inputUsdPer1M, outputUsdPer1M) => ({ id, prices: { inputUsdPer1M, cachedReadUsdPer1M: null, outputUsdPer1M } });
  const unpriced = { id: "unpriced", prices: null };

  it("asks the cheapest model for one token", () => {
    const models = [unpriced, priced("dear", 2, 10), priced("cheap", 0.12, 0.48), priced("middle", 0.1, 3)];
    const { method, path, body } = opencode.keyCheck({ models });
    assert.deepEqual([method, path], ["POST", CHAT_PATH]);
    assert.deepEqual(body, { model: "cheap", messages: [{ role: "user", content: "Hi" }], max_tokens: 1, stream: false });
    assert.equal(opencode.keyCheck({ models: [unpriced] }).body.model, "unpriced");
  });

  it("has no check when no model is known, because the list may be public", () => {
    for (const models of [null, []]) {
      assert.equal(opencode.keyCheck({ models }), null);
    }
  });

  for (const [label, answer, expected] of [
    ["ok on a 200", { status: 200, json: { choices: [] } }, "ok"],
    ["ok on the answer of the list", { status: 200, json: listOf(FLASH).models }, "ok"],
    ["no_balance on an empty balance inside a 200", { status: 200, json: NO_BALANCE }, "no_balance"],
    ["no_balance on the free limit inside a 200", { status: 200, json: FREE_LIMIT }, "no_balance"],
    ["unavailable on another error inside a 200", { status: 200, json: { error: { message: "x" } } }, "unavailable"],
    ["unavailable on a 200 without JSON", { status: 200, json: null }, "unavailable"],
    ["unavailable on a 200 with a text", { status: 200, json: "ok" }, "unavailable"],
    ["unavailable on a 200 with an array", { status: 200, json: [] }, "unavailable"],
    ["refused on a 401", { status: 401, json: { error: {} } }, "refused"],
    ["no_balance on a 402", { status: 402, json: NO_BALANCE }, "no_balance"],
    ["no_balance when only free use is left", { status: 429, json: FREE_LIMIT }, "no_balance"],
    ["unavailable on another 429", { status: 429, json: null }, "unavailable"],
    ["unavailable on a 500", { status: 500, json: null }, "unavailable"],
  ]) {
    it(`is ${label}`, () => {
      assert.equal(opencode.readKeyCheck(answer), expected);
    });
  }
});

describe("OpenCode errors", () => {
  for (const [label, answer, expected] of [
    ["a refused key", { status: 401, json: null }, /OPENCODE_API_KEY/],
    ["an empty balance", { status: 402, json: NO_BALANCE }, /add balance in the OpenCode console, or choose another provider/i],
    ["an empty balance inside an answer", { status: 200, json: NO_BALANCE }, /add balance in the OpenCode console/i],
    ["a free model", { status: 429, json: FREE_LIMIT }, /free models.*only inside OpenCode/i],
    ["a free model inside an answer", { status: 200, json: FREE_LIMIT }, /free models.*only inside OpenCode/i],
    ["too many requests", { status: 429, json: { error: { message: "org_EXAMPLE" } } }, /too many requests/i],
    ["a model that is gone", { status: 404, json: { error: { message: "org_EXAMPLE" } } }, /no longer.*choose another model/i],
  ]) {
    it(`explains ${label} without the text or link of the provider`, () => {
      const sentence = opencode.explainError(answer);
      assert.match(sentence, expected);
      assert.doesNotMatch(sentence, /org_|https?:|billing/);
    });
  }

  it("has nothing to say about another error", () => {
    for (const json of [null, "x", { error: "x" }, { error: { message: 7 } }, { error: { message: ["Your balance is empty"] } }]) {
      assert.equal(opencode.explainError({ status: 500, json }), null);
    }
  });
});
