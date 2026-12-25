import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DeepSeekGateway } from "../scripts/workers/deepseek-gateway.mjs";
import { providerOf } from "../scripts/workers/providers/index.mjs";

const openrouter = providerOf("openrouter");
const CHAT_ENDPOINTS = ["/api/v1/chat/completions", "/api/v1/completions", "/api/v1/messages", "/api/v1/responses"];

const HY = {
  id: "tencent/hy4.1-flash",
  name: "Tencent: Hy4.1 flash",
  context_length: 1048576,
  architecture: { output_modalities: ["text"] },
  pricing: { prompt: "0.000000035", completion: "0.0000001405", input_cache_read: "0.0000000015" },
  top_provider: { context_length: 1048576, max_completion_tokens: 65536 },
  supported_parameters: ["max_tokens", "reasoning", "tool_choice", "tools"],
  endpoints: CHAT_ENDPOINTS,
  expiration_date: null,
  reasoning: { mandatory: false, default_enabled: true, supported_efforts: ["high", "none"], default_effort: "high" },
};
const QWEN = {
  ...HY,
  id: "qwen/qwen4-35b-a3b",
  name: "Qwen: Qwen4 35B A3B",
  pricing: { prompt: "0.00000002", completion: "0.00000015" },
  top_provider: { context_length: 500000, max_completion_tokens: 65536 },
  reasoning: { mandatory: false, default_enabled: true, supported_efforts: ["xhigh", "high", "low", "none"], default_effort: "high" },
};
const FREE_ROUTER = {
  ...HY,
  id: "openrouter/free",
  name: "Free Models Router",
  context_length: 200000,
  pricing: { prompt: "0", completion: "0" },
  top_provider: { context_length: null, max_completion_tokens: null },
  reasoning: undefined,
};
const AUTO_ROUTER = {
  ...FREE_ROUTER,
  id: "openrouter/auto",
  architecture: { output_modalities: ["text", "image"] },
  pricing: { prompt: "-1", completion: "-1" },
};
const TIERED_PRICING = {
  prompt: "0.000008",
  completion: "0.00004",
  input_cache_read: "0.0000004",
  overrides: [{ min_prompt_tokens: 272000, prompt: "0.000016", completion: "0.00006", input_cache_read: "0.0000008" }],
};
const GEMINI_PRICING = {
  prompt: "0.0000015",
  completion: "0.0000075",
  internal_reasoning: "0.0000075",
  input_cache_read: "0.000000075",
};

const read = (...data) => openrouter.readModels({ models: { data } });
const pricesOf = (pricing) => read({ ...HY, pricing })[0].prices;

describe("OpenRouter model list", () => {
  it("is ready and asked with one request", () => {
    assert.equal(openrouter.ready, true);
    assert.deepEqual(openrouter.listRequests, [{ name: "models", path: "/api/v1/models" }]);
  });

  it("gives a model with its limits, levels and prices per million", () => {
    const [spec] = read(HY);
    assert.deepEqual(spec, {
      id: "tencent/hy4.1-flash",
      name: "Tencent: Hy4.1 flash",
      contextWindow: 1048576,
      maxOutputTokens: 65536,
      efforts: ["high", "none"],
      defaultEffort: "high",
      format: "chat",
      prices: { inputUsdPer1M: 0.035, cachedReadUsdPer1M: 0.0015, outputUsdPer1M: 0.1405 },
    });
    for (const part of [spec, spec.efforts, spec.prices]) assert.equal(Object.isFrozen(part), true);
  });

  it("takes the smaller context, in either order, and the stated one when the other is null", () => {
    const swapped = { ...HY, context_length: 32000 };
    assert.deepEqual(read(QWEN, swapped, FREE_ROUTER).map((spec) => spec.contextWindow), [500000, 32000, 200000]);
    assert.equal(read({ ...HY, context_length: null, top_provider: null })[0].contextWindow, null);
  });

  it("gives null for an output limit, levels or a default that the entry does not state", () => {
    assert.equal(read(FREE_ROUTER)[0].maxOutputTokens, null);
    for (const reasoning of [undefined, null, { mandatory: false }, { mandatory: true, supported_efforts: [], default_effort: "high" }]) {
      const [spec] = read({ ...HY, reasoning });
      assert.deepEqual([spec.efforts, spec.defaultEffort], [null, null], JSON.stringify(reasoning));
    }
    const [spec] = read({ ...HY, reasoning: { supported_efforts: ["low"], default_effort: "medium" } });
    assert.deepEqual([spec.efforts, spec.defaultEffort], [["low"], null]);
  });

  it("leaves out a model without tools, without text or without the chat endpoint", () => {
    const noTools = { ...HY, id: "openai/gpt-6.2-cyber", supported_parameters: ["max_tokens", "reasoning"] };
    const noText = { ...HY, id: "some/image", architecture: { output_modalities: ["image"] } };
    const batch = { ...HY, id: "openai/gpt-6.3-astra:batch", endpoints: ["/api/v1/batches"] };
    assert.deepEqual(read(noTools, noText, batch, HY, AUTO_ROUTER).map((spec) => spec.id), [HY.id, AUTO_ROUTER.id]);
  });

  it("has no cached price when the entry states none, and keeps a price of zero", () => {
    assert.deepEqual(pricesOf(QWEN.pricing), { inputUsdPer1M: 0.02, cachedReadUsdPer1M: null, outputUsdPer1M: 0.15 });
    assert.deepEqual(pricesOf(FREE_ROUTER.pricing), { inputUsdPer1M: 0, cachedReadUsdPer1M: null, outputUsdPer1M: 0 });
    assert.notEqual(pricesOf({ ...HY.pricing, request: "0", internal_reasoning: "0" }), null);
  });

  it("keeps the prices when writing the cache costs no more than the input", () => {
    for (const price of ["0", HY.pricing.prompt]) {
      assert.deepEqual(pricesOf({ ...HY.pricing, input_cache_write: price, input_cache_write_1h: price }), pricesOf(HY.pricing));
    }
    assert.notEqual(pricesOf(HY.pricing), null);
  });

  for (const [label, pricing] of [
    ["prices by size", TIERED_PRICING],
    ["the negative price of a router", AUTO_ROUTER.pricing],
    ["a negative cached price", { ...HY.pricing, input_cache_read: "-1" }],
    ["no input price", { completion: "0.1" }],
    ["no output price", { prompt: "0.1" }],
    ["an empty price", { ...HY.pricing, prompt: "" }],
    ["a price that is no number", { ...HY.pricing, completion: "free" }],
    ["a price for each request", { ...HY.pricing, request: "0.04" }],
    ["a price for the reasoning", GEMINI_PRICING],
    ["a price for writing the cache above the input price", { ...HY.pricing, input_cache_write: "0.00000004" }],
    ["a price for writing the cache for an hour above the input price", { ...HY.pricing, input_cache_write_1h: "0.00000007" }],
    ["a negative price for writing the cache", { ...HY.pricing, input_cache_write: "-1" }],
    ["a price for writing the cache that is no number", { ...HY.pricing, input_cache_write_1h: "free" }],
    ["no pricing", undefined],
  ]) {
    it(`has unknown prices with ${label}`, () => {
      assert.equal(pricesOf(pricing), null);
    });
  }

  it("skips an odd entry", () => {
    const odd = [null, "x", {}, { ...HY, id: 7 }, { ...HY, id: "" }, { ...HY, supported_parameters: "tools" }, { ...HY, architecture: null }];
    assert.deepEqual(read(...odd, QWEN).map((spec) => spec.id), [QWEN.id]);
  });

  it("throws when the list is missing, has a wrong shape or holds no usable model", () => {
    for (const lists of [{}, { models: null }, { models: [] }, { models: { data: {} } }, { models: { data: [] } }, { models: { data: [{ id: 7 }] } }]) {
      assert.throws(() => openrouter.readModels(lists), /OpenRouter.*model list/, JSON.stringify(lists));
    }
  });
});

describe("OpenRouter requests", () => {
  it("sends the effort as reasoning.effort, and none when it is null, without changing the body", () => {
    const body = Object.freeze({ model: HY.id, stream: true, reasoning_effort: "low", reasoning: { effort: "low" } });
    const rest = { model: HY.id, stream: true };
    assert.deepEqual(openrouter.adaptRequest(body, { spec: null, effort: "high", reasoning: null }), { ...rest, reasoning: { effort: "high" } });
    assert.deepEqual(openrouter.adaptRequest(body, { spec: null, effort: null, reasoning: null }), rest);
  });

  it("has no extra header, no second try, no remembered reasoning and one price for all hours", () => {
    assert.deepEqual(openrouter.headers({ sessionId: "s" }), {});
    assert.equal(openrouter.retryRequest({ model: HY.id }, { status: 400 }), null);
    assert.equal(openrouter.keepsReasoning, false);
    assert.equal(openrouter.priceFactor(new Date("2026-12-21T02:00:00Z")), 1);
  });

  it("goes through the gateway to the chat address, and the usage of the stream is counted", async () => {
    const sent = [];
    const counted = [];
    const usage = { prompt_tokens: 10, completion_tokens: 2 };
    const gateway = new DeepSeekGateway({
      onUsage: (event) => counted.push(event.usage),
      fetchImpl: async (url, init) => {
        sent.push({ url, body: JSON.parse(init.body) });
        return new Response(`data: ${JSON.stringify({ choices: [], usage })}\n\ndata: [DONE]\n\n`, {
          headers: { "content-type": "text/event-stream" },
        });
      },
    });
    const { url } = await gateway.start();
    try {
      const { token } = gateway.addRoute({ provider: "openrouter", spec: read(HY)[0], effort: "high", apiKey: "sk-or-test", sessionId: "s" });
      const body = { model: "any", stream: true, messages: [], tools: [{ type: "function", function: { name: "read" } }] };
      const res = await fetch(`${url}/v1/chat/completions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
      });
      await res.text();
      assert.deepEqual(sent, [
        { url: "https://openrouter.ai/api/v1/chat/completions", body: { ...body, model: HY.id, reasoning: { effort: "high" } } },
      ]);
      assert.deepEqual(counted, [usage]);
    } finally {
      await gateway.close();
    }
  });
});

describe("OpenRouter key check", () => {
  it("asks for the key, with or without a list of models", () => {
    for (const models of [null, []]) {
      assert.deepEqual(openrouter.keyCheck({ models }), { method: "GET", path: "/api/v1/key", body: null });
    }
  });

  const answer = (data) => ({ status: 200, json: { data } });
  for (const [label, given, expected] of [
    ["ok without a limit", answer({ limit_remaining: null, is_free_tier: false }), "ok"],
    ["ok with something left of the limit", answer({ limit_remaining: 0.5, is_free_tier: false }), "ok"],
    ["no_balance with nothing left", answer({ limit_remaining: 0, is_free_tier: false }), "no_balance"],
    ["no_balance below zero", answer({ limit_remaining: -0.1, is_free_tier: false }), "no_balance"],
    ["no_balance when credits were never bought", answer({ limit_remaining: null, is_free_tier: true }), "no_balance"],
    ["refused on a 401", { status: 401, json: { error: { code: 401 } } }, "refused"],
    ["unavailable on a 500", { status: 500, json: null }, "unavailable"],
    ["unavailable when a 200 has no JSON", { status: 200, json: null }, "unavailable"],
    ["unavailable when a 200 does not state the limit", answer({ is_free_tier: false }), "unavailable"],
  ]) {
    it(`is ${label}`, () => {
      assert.equal(openrouter.readKeyCheck(given), expected);
    });
  }
});

describe("OpenRouter errors", () => {
  const explain = (status, metadata) =>
    openrouter.explainError({ status, json: { error: { code: status, message: "user org_123 spent it", metadata } } });

  for (const [label, status, limitSource, expected] of [
    ["a refused key", 401, undefined, /refused the key; check OPENROUTER_API_KEY/],
    ["no credit", 402, "openrouter_credits", /no credit/],
    ["no credit without a stated source", 402, undefined, /no credit/],
    ["the limit of the key", 402, "openrouter_key_limit", /limit of the OpenRouter key/],
    ["the limit of the key as a 403", 403, "openrouter_key_limit", /limit of the OpenRouter key/],
    ["the budget in flight", 402, "openrouter_in_flight_budget", /wait.*try again/i],
    ["the budget of a guardrail", 403, "openrouter_guardrail_budget", /budget.*organization/],
    ["the budget of the workspace", 403, "openrouter_workspace_budget", /budget.*organization/],
    ["the rate", 429, undefined, /too many requests/],
    ["a model that is gone", 404, undefined, /choose another model/],
  ]) {
    it(`explains ${label} in one sentence without the text of the provider`, () => {
      const sentence = explain(status, limitSource && { limit_source: limitSource, scope: "org_123" });
      assert.match(sentence, expected);
      assert.match(sentence, /^[^.]+\.$/);
      assert.equal(sentence.includes("org_123"), false);
    });
  }

  it("explains by the status alone when the answer has no JSON", () => {
    assert.match(openrouter.explainError({ status: 402, json: null }), /no credit/);
    assert.equal(openrouter.explainError({ status: 403, json: null }), null);
  });

  it("says nothing for a moderated input or for another error", () => {
    assert.equal(explain(403, { reasons: ["violence"], flagged_input: "text" }), null);
    for (const status of [200, 400, 500, 502]) assert.equal(explain(status), null, String(status));
  });
});
