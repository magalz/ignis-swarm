import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DeepSeekGateway } from "../scripts/workers/deepseek-gateway.mjs";
import { READY_PROVIDER_IDS, providerOf } from "../scripts/workers/providers/index.mjs";

const commandcode = providerOf("commandcode");
const CHAT_PATH = "/provider/v1/chat/completions";
const SESSION_ID = "0b8f8a52-6a0e-4c0e-9a57-3c1b2f4d5e6f";

const GLM = {
  id: "z-ai/glm-5.3-flash",
  name: "GLM 5.3 Flash",
  context_length: 1048576,
  supported_endpoints: ["/chat/completions", "/messages"],
};
const GLM_CLIENT = {
  id: GLM.id,
  name: GLM.name,
  context_length: 1048576,
  maxOutputTokens: 131072,
  minimumPlan: "individual-go",
  pricing: { cacheReadCost: 0.03, inputCost: 0.15, outputCost: 0.5 },
  reasoningEfforts: ["low", "high", "max"],
};
const MIMO = {
  id: "xiaomi/mimo-v2.6-flash",
  name: "MiMo V2.6 Flash",
  context_length: 1048576,
  supported_endpoints: ["/chat/completions", "/responses"],
};
const MIMO_CLIENT = {
  ...GLM_CLIENT,
  id: MIMO.id,
  name: MIMO.name,
  maxOutputTokens: null,
  pricing: { cacheReadCost: 0.0028, inputCost: 0.14, outputCost: 0.28 },
  reasoningEfforts: ["off", "high"],
};
const HAIKU = {
  id: "claude-haiku-4-5-20251001",
  name: "Claude Haiku 4.5",
  context_length: 200000,
  supported_endpoints: ["/messages"],
};
const CLAUDE_PRICING = { cacheReadCost: 0.1, cacheWriteCost: 1.25, cacheWrite1hCost: 2, inputCost: 1, outputCost: 5 };
const HAIKU_CLIENT = {
  id: HAIKU.id,
  name: HAIKU.name,
  context_length: 200000,
  maxOutputTokens: 64000,
  pricing: CLAUDE_PRICING,
  reasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
};
const RESPONSES_ONLY = { ...HAIKU, id: "maker/responses-only", supported_endpoints: ["/responses"] };
const QWEN_MAX_PRICING = { cacheReadCost: 0.075, cacheWriteCost: 1.875, inputCost: 1.5, outputCost: 4.5 };
const GROK_PRICING = {
  cacheReadCost: 0.5,
  contextTiers: [
    { maxContext: 200000, rates: { cacheReadCost: 0.5, inputCost: 2, outputCost: 6 } },
    { rates: { cacheReadCost: 1, inputCost: 4, outputCost: 12 } },
  ],
  inputCost: 2,
  outputCost: 6,
};

const NOT_IN_PLAN = {
  error: {
    message: "MODEL_NOT_IN_PLAN: Gemini 3.1 Flash Lite available in Pro and above plans or extra on demand usage",
    type: "permission_error",
    code: "FORBIDDEN",
  },
};
const messagesError = (type, message = "user_EXAMPLE did it") => ({ type: "error", error: { type, message } });
const streamError = (code) => ({ error: { code, message: "user_EXAMPLE did it" } });
const CLAUDE_NOT_IN_PLAN = messagesError("permission_error", NOT_IN_PLAN.error.message);
const FORBIDDEN = { error: { message: "user_EXAMPLE may not do this", type: "permission_error", code: "FORBIDDEN" } };

const read = (plain, client) => commandcode.readModels({ models: { data: plain }, client: client && { data: client } });
const idsOf = (specs) => specs.map((spec) => spec.id);
const readGlm = (change) => read([GLM], [{ ...GLM_CLIENT, ...change }])[0];
const pricesOf = (pricing) => readGlm({ pricing }).prices;

describe("Command Code entry", () => {
  it("is ready, with two lists and the paths of both formats", () => {
    assert.equal(commandcode.ready, true);
    assert.ok(READY_PROVIDER_IDS.includes("commandcode"));
    assert.deepEqual(commandcode.listRequests, [
      { name: "models", path: "/provider/v1/models" },
      { name: "client", path: "/provider/v1/models?view=client" },
    ]);
    assert.equal(commandcode.chatPath, CHAT_PATH);
    assert.equal(commandcode.messagesPath, "/provider/v1/messages");
    assert.deepEqual(commandcode.builtinModels, []);
  });
});

describe("Command Code model list", () => {
  it("gives the limits, levels and prices of the fuller view", () => {
    const specs = read([GLM, MIMO], [MIMO_CLIENT, GLM_CLIENT]);
    assert.deepEqual(specs, [
      {
        id: GLM.id,
        name: "GLM 5.3 Flash",
        contextWindow: 1048576,
        maxOutputTokens: 131072,
        efforts: ["low", "high", "max"],
        defaultEffort: null,
        format: "chat",
        prices: { inputUsdPer1M: 0.15, cachedReadUsdPer1M: 0.03, outputUsdPer1M: 0.5 },
      },
      {
        id: MIMO.id,
        name: "MiMo V2.6 Flash",
        contextWindow: 1048576,
        maxOutputTokens: null,
        efforts: ["off", "high"],
        defaultEffort: null,
        format: "chat",
        prices: { inputUsdPer1M: 0.14, cachedReadUsdPer1M: 0.0028, outputUsdPer1M: 0.28 },
      },
    ]);
    for (const part of [specs[0], specs[0].efforts, specs[0].prices]) assert.equal(Object.isFrozen(part), true);
  });

  it("offers a model that accepts chat, else messages, as the plain list says", () => {
    const onlyInClient = { ...GLM_CLIENT, id: "xiaomi/mimo-v2.5" };
    const specs = read([HAIKU, RESPONSES_ONLY, GLM, MIMO], [onlyInClient, HAIKU_CLIENT, GLM_CLIENT]);
    assert.deepEqual(specs.map(({ id, format }) => [id, format]), [
      [HAIKU.id, "messages"],
      [GLM.id, "chat"],
      [MIMO.id, "chat"],
    ]);
  });

  it("gives the limits, levels and prices of a messages model", () => {
    assert.deepEqual(read([HAIKU], [HAIKU_CLIENT]), [
      {
        id: HAIKU.id,
        name: "Claude Haiku 4.5",
        contextWindow: 200000,
        maxOutputTokens: 64000,
        efforts: ["low", "medium", "high", "xhigh", "max"],
        defaultEffort: null,
        format: "messages",
        prices: { inputUsdPer1M: 1, cachedReadUsdPer1M: 0.1, cacheWriteUsdPer1M: 1.25, outputUsdPer1M: 5 },
      },
    ]);
  });

  for (const [label, change, expected] of [
    ["no price of a cache write", { cacheWriteCost: undefined }, null],
    ["a strange price of a cache write for an hour", { cacheWrite1hCost: "x" }, 1.25],
  ]) {
    it(`keeps the prices of a messages model with ${label}`, () => {
      const [spec] = read([GLM, HAIKU], [{ ...HAIKU_CLIENT, pricing: { ...CLAUDE_PRICING, ...change } }]).slice(1);
      assert.deepEqual(spec?.prices, { inputUsdPer1M: 1, cachedReadUsdPer1M: 0.1, cacheWriteUsdPer1M: expected, outputUsdPer1M: 5 });
    });
  }

  for (const [label, change] of [
    ["prices by size", { contextTiers: GROK_PRICING.contextTiers }],
    ["a cache write price that is no number", { cacheWriteCost: "1.25" }],
    ["no input price", { inputCost: undefined }],
  ]) {
    it(`has unknown prices for a messages model with ${label}`, () => {
      const [spec] = read([GLM, HAIKU], [{ ...HAIKU_CLIENT, pricing: { ...CLAUDE_PRICING, ...change } }]).slice(1);
      assert.deepEqual([spec?.id, spec?.prices], [HAIKU.id, null]);
    });
  }

  it("does not offer a hidden model", () => {
    assert.deepEqual(idsOf(read([GLM, MIMO], [{ ...GLM_CLIENT, hidden: true }, { ...MIMO_CLIENT, hidden: false }])), [MIMO.id]);
  });

  it("gives the same models without levels and prices when the fuller view is missing or has another shape", () => {
    const bare = { maxOutputTokens: null, efforts: null, defaultEffort: null, format: "chat", prices: null };
    const expected = [GLM, MIMO].map(({ id, name, context_length: contextWindow }) => ({ id, name, contextWindow, ...bare }));
    for (const client of [undefined, null, [], "x", { data: {} }, { models: [GLM_CLIENT] }, { data: [] }]) {
      assert.deepEqual(commandcode.readModels({ models: { data: [GLM, RESPONSES_ONLY, MIMO] }, client }), expected, JSON.stringify(client));
    }
  });

  it("uses the context of the fuller view, else the one of the plain list", () => {
    assert.equal(readGlm({ context_length: 200000 }).contextWindow, 200000);
    assert.equal(readGlm({ context_length: null }).contextWindow, 1048576);
    assert.equal(read([{ ...GLM, context_length: "big" }])[0].contextWindow, null);
  });

  it("has no levels when the entry states none", () => {
    for (const reasoningEfforts of [undefined, null, [], "high", [7, ""]]) {
      assert.equal(readGlm({ reasoningEfforts }).efforts, null, JSON.stringify(reasoningEfforts));
    }
  });

  it("keeps the prices without a cached price, with prices of zero and with a cache write up to the input price", () => {
    assert.deepEqual(pricesOf({ inputCost: 0.15, outputCost: 0.5 }), { inputUsdPer1M: 0.15, cachedReadUsdPer1M: null, outputUsdPer1M: 0.5 });
    assert.deepEqual(pricesOf({ cacheReadCost: 0, inputCost: 0, outputCost: 0 }), { inputUsdPer1M: 0, cachedReadUsdPer1M: 0, outputUsdPer1M: 0 });
    for (const price of [0, 0.15, null]) {
      const pricing = { ...GLM_CLIENT.pricing, cacheWriteCost: price, cacheWrite1hCost: price };
      assert.deepEqual(pricesOf(pricing), { inputUsdPer1M: 0.15, cachedReadUsdPer1M: 0.03, outputUsdPer1M: 0.5 });
    }
  });

  for (const [label, pricing] of [
    ["prices by size", GROK_PRICING],
    ["a cache write above the input price", QWEN_MAX_PRICING],
    ["a cache write for an hour above the input price", { ...GLM_CLIENT.pricing, cacheWrite1hCost: 0.3 }],
    ["a cache write price that is no number", { ...GLM_CLIENT.pricing, cacheWriteCost: "0.1" }],
    ["a negative cache write price", { ...GLM_CLIENT.pricing, cacheWriteCost: -1 }],
    ["a cached price that is no number", { ...GLM_CLIENT.pricing, cacheReadCost: "0.03" }],
    ["a negative input price", { ...GLM_CLIENT.pricing, inputCost: -1 }],
    ["no input price", { outputCost: 0.5 }],
    ["no output price", { inputCost: 0.15 }],
    ["no pricing", undefined],
    ["a null pricing", null],
  ]) {
    it(`has unknown prices with ${label}`, () => {
      const spec = readGlm({ pricing });
      assert.deepEqual([spec.id, spec.prices], [GLM.id, null]);
    });
  }

  it("skips an odd entry in either list", () => {
    const odd = [null, "x", {}, { ...GLM, id: 7 }, { ...GLM, id: "" }, { ...GLM, id: "odd", supported_endpoints: "/chat/completions" }];
    const specs = read([...odd, GLM], [null, "x", {}, GLM_CLIENT]);
    assert.deepEqual(idsOf(specs), [GLM.id]);
    assert.equal(specs[0].maxOutputTokens, 131072);
  });

  it("throws when the plain list is missing, has a wrong shape or holds no model to offer", () => {
    const client = { data: [GLM_CLIENT] };
    for (const models of [undefined, null, [], { data: {} }, { data: [] }, { data: [RESPONSES_ONLY] }]) {
      assert.throws(() => commandcode.readModels({ models, client }), /Command Code.*model list/, JSON.stringify(models));
    }
  });
});

describe("Command Code requests", () => {
  it("sends the effort as reasoning_effort, and none when it is null, without changing the body", () => {
    const rest = { model: GLM.id, max_completion_tokens: 600 };
    const body = Object.freeze({ ...rest, reasoning_effort: "low" });
    assert.deepEqual(commandcode.adaptRequest(body, { spec: null, effort: "high", reasoning: null }), { ...rest, reasoning_effort: "high" });
    assert.deepEqual(commandcode.adaptRequest(body, { spec: null, effort: null, reasoning: null }), rest);
  });

  it("has no second try, no remembered reasoning and one price for all hours", () => {
    assert.equal(commandcode.retryRequest({ model: GLM.id }, { status: 400 }), null);
    assert.equal(commandcode.keepsReasoning, false);
    assert.equal(commandcode.priceFactor(new Date("2026-12-21T02:00:00Z")), 1);
  });

  it("goes through the gateway to the chat address, with the same session id in all requests of the route", async () => {
    const sent = [];
    const gateway = new DeepSeekGateway({
      fetchImpl: async (url, init) => {
        sent.push({ url, session: new Headers(init.headers).get("CommandCode-Session-Id"), body: JSON.parse(init.body) });
        return new Response("data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
      },
    });
    const { url } = await gateway.start();
    try {
      const { token } = gateway.addRoute({
        provider: "commandcode",
        spec: read([GLM], [GLM_CLIENT])[0],
        effort: "high",
        apiKey: "cc-test",
        sessionId: SESSION_ID,
      });
      const body = { model: "any", stream: true, messages: [], tools: [{ type: "function", function: { name: "read" } }] };
      for (let turn = 0; turn < 2; turn += 1) {
        const res = await fetch(`${url}/v1/chat/completions`, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}` },
          body: JSON.stringify(body),
        });
        await res.text();
      }
      const expected = {
        url: `https://api.commandcode.ai${CHAT_PATH}`,
        session: SESSION_ID,
        body: { ...body, model: GLM.id, reasoning_effort: "high" },
      };
      assert.deepEqual(sent, [expected, expected]);
    } finally {
      await gateway.close();
    }
  });
});

describe("Command Code key check", () => {
  const asks = (models) => commandcode.keyCheck({ models });
  const wordFor = (model) => ({
    method: "POST",
    path: CHAT_PATH,
    body: { model, messages: [{ role: "user", content: "Hi" }], max_completion_tokens: 16, stream: false },
  });

  it("asks the cheapest model with known prices for one word", () => {
    const [glm, mimo] = read([GLM, MIMO], [GLM_CLIENT, MIMO_CLIENT]);
    const unpriced = { ...glm, id: "unpriced", prices: null };
    assert.deepEqual(asks([unpriced, glm, mimo]), wordFor(MIMO.id));
    assert.deepEqual(asks([mimo, glm, unpriced]), wordFor(MIMO.id));
  });

  it("does not ask a free model, which may answer without a balance", () => {
    const [glm] = read([GLM], [GLM_CLIENT]);
    const free = { ...glm, id: "small:free", prices: { inputUsdPer1M: 0, cachedReadUsdPer1M: null, outputUsdPer1M: 0 } };
    assert.deepEqual(asks([free, glm]), wordFor(GLM.id));
    assert.deepEqual(asks([free]), wordFor("deepseek/deepseek-v4-flash-fast"));
  });

  it("does not ask a messages model, even a cheaper one", () => {
    const cheap = { ...HAIKU_CLIENT, pricing: { inputCost: 0.01, outputCost: 0.01 } };
    assert.deepEqual(asks(read([HAIKU, GLM], [cheap, GLM_CLIENT])), wordFor(GLM.id));
    assert.deepEqual(asks(read([HAIKU], [cheap])), wordFor("deepseek/deepseek-v4-flash-fast"));
  });

  it("asks a fixed small model when no model or no price is known", () => {
    for (const models of [null, [], read([GLM])]) {
      assert.deepEqual(asks(models), wordFor("deepseek/deepseek-v4-flash-fast"));
    }
  });

  for (const [label, answer, expected] of [
    ["ok on a 200", { status: 200, json: { choices: [] } }, "ok"],
    ["unavailable on a 200 without JSON", { status: 200, json: null }, "unavailable"],
    ["unavailable on a 200 with a text", { status: 200, json: "ok" }, "unavailable"],
    ["unavailable on a 200 with an array", { status: 200, json: [] }, "unavailable"],
    ["unavailable on an error inside a 200", { status: 200, json: { error: { message: "x" } } }, "unavailable"],
    ["no_plan on a refusal by the plan inside a 200", { status: 200, json: NOT_IN_PLAN }, "no_plan"],
    ["refused on a 401", { status: 401, json: { error: {} } }, "refused"],
    ["no_plan on a 403", { status: 403, json: FORBIDDEN }, "no_plan"],
    ["no_plan on a 403 without JSON", { status: 403, json: null }, "no_plan"],
    ["no_balance on a 402", { status: 402, json: null }, "no_balance"],
    ["no_plan on a messages model above the plan", { status: 403, json: CLAUDE_NOT_IN_PLAN }, "no_plan"],
    ["refused on a refused key inside a 200", { status: 200, json: messagesError("authentication_error") }, "refused"],
    ["no_balance on a missing balance inside a 200", { status: 200, json: messagesError("billing_error") }, "no_balance"],
    ["no_plan on a missing permission inside a 200", { status: 200, json: messagesError("permission_error") }, "no_plan"],
    ["unavailable on a 400", { status: 400, json: { error: {} } }, "unavailable"],
    ["unavailable on a 429", { status: 429, json: null }, "unavailable"],
    ["unavailable on a 500", { status: 500, json: null }, "unavailable"],
  ]) {
    it(`is ${label}`, () => {
      assert.equal(commandcode.readKeyCheck(answer), expected);
    });
  }
});

describe("Command Code errors", () => {
  const other = { error: { message: "user_EXAMPLE did it" } };
  for (const [label, answer, expected] of [
    ["a model above the plan", { status: 403, json: NOT_IN_PLAN }, /choose another model or raise the plan/],
    ["a model above the plan inside an answer", { status: 200, json: NOT_IN_PLAN }, /choose another model or raise the plan/],
    ["a plan without the API", { status: 403, json: FORBIDDEN }, /plan.*access to the API/],
    ["a plan without the API inside an answer", { status: 200, json: FORBIDDEN }, /plan.*access to the API/],
    ["a 403 without JSON", { status: 403, json: null }, /plan.*access to the API/],
    ["a refused key", { status: 401, json: other }, /refused the key; check COMMANDCODE_API_KEY/],
    ["no balance", { status: 402, json: other }, /no balance/],
    ["a messages model above the plan", { status: 403, json: CLAUDE_NOT_IN_PLAN }, /choose another model or raise the plan/],
    ["a refused key inside a stream", { status: 200, json: streamError("authentication_error") }, /refused the key/],
    ["no balance inside a stream", { status: 200, json: streamError("billing_error") }, /no balance/],
    ["no permission inside a stream", { status: 200, json: streamError("permission_error") }, /plan.*access to the API/],
    ["the rate inside a stream", { status: 200, json: streamError("rate_limit_error") }, /too many requests/],
    ["the rate inside a messages answer", { status: 200, json: messagesError("rate_limit_error") }, /too many requests/],
    ["the rate", { status: 429, json: other }, /too many requests/],
  ]) {
    it(`explains ${label} in one sentence without the text of the provider`, () => {
      const sentence = commandcode.explainError(answer);
      assert.match(sentence, expected);
      assert.match(sentence, /^[^.]+\.$/);
      assert.doesNotMatch(sentence, /user_|MODEL_NOT_IN_PLAN|Gemini/);
    });
  }

  it("has nothing to say about another error", () => {
    for (const json of [null, "x", other, messagesError("invalid_request_error"), streamError("overloaded_error"), { error: "x" }, { error: { message: ["MODEL_NOT_IN_PLAN"] } }]) {
      for (const status of [200, 400, 500]) assert.equal(commandcode.explainError({ status, json }), null);
    }
  });
});
