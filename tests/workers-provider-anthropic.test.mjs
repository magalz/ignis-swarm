import assert from "node:assert/strict";
import http from "node:http";
import { describe, it } from "node:test";
import { mk } from "./helpers.mjs";
import { DeepSeekGateway } from "../scripts/workers/deepseek-gateway.mjs";
import { runKeyCommand } from "../scripts/workers/provider-keys.mjs";
import { listProviderModels } from "../scripts/workers/provider-models.mjs";
import { provider as anthropic } from "../scripts/workers/providers/anthropic.mjs";
import { READY_PROVIDER_IDS } from "../scripts/workers/providers/index.mjs";

const KEY = "sk-ant-test-0123456789";
const VERSION = "2026-10-21";
const LIST_PATH = "/v1/models?limit=1000";
const LEVELS = ["low", "medium", "high", "xhigh", "max"];

const capabilities = ({ levels = LEVELS, adaptive = true, enabled = false } = {}) => ({
  effort: {
    ...Object.fromEntries(LEVELS.toReversed().map((level) => [level, { supported: levels.includes(level) }])),
    supported: levels.length > 0,
  },
  thinking: { supported: adaptive || enabled, types: { adaptive: { supported: adaptive }, enabled: { supported: enabled } } },
});
const OPUS = {
  type: "model",
  id: "claude-opus-5-6",
  display_name: "Claude Opus 5.6",
  max_input_tokens: 1000000,
  max_tokens: 128000,
  capabilities: capabilities(),
};
const BUDGET_ONLY = { ...OPUS, id: "claude-opus-4-5", capabilities: capabilities({ levels: ["low", "medium", "high"], adaptive: false, enabled: true }) };

const read = (...data) => anthropic.readModels({ models: { data, has_more: false } });
const effortsOf = (change) => read({ ...OPUS, ...change })[0]?.efforts;
const errorOf = (type, message = "org_EXAMPLE did it", details) => ({
  type: "error",
  error: { type, message, ...(details && { details }) },
  request_id: "req_EXAMPLE",
});
const NO_CREDIT = errorOf("invalid_request_error", "Your credit balance is too low to access the Anthropic API. org_EXAMPLE");

async function standIn(t, answer) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    requests.push({ method: req.method, url: req.url, headers: req.headers, body: body && JSON.parse(body) });
    res.writeHead(answer.status ?? 200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(answer.json));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  const entry = { ...anthropic, baseUrl: `http://127.0.0.1:${server.address().port}` };
  return { requests, entryOf: () => entry };
}

function assertSent({ headers }) {
  assert.deepEqual([headers["x-api-key"], headers["anthropic-version"], headers.authorization], [KEY, VERSION, undefined]);
}

describe("Anthropic entry", () => {
  it("is a ready provider of messages models, without a chat address", () => {
    assert.ok(READY_PROVIDER_IDS.includes("anthropic"));
    assert.deepEqual(
      [anthropic.id, anthropic.label, anthropic.keyName, anthropic.baseUrl, anthropic.baseUrlEnv, anthropic.ready],
      ["anthropic", "Anthropic", "ANTHROPIC_API_KEY", "https://api.anthropic.com", null, true],
    );
    assert.equal(anthropic.messagesPath, "/v1/messages");
    assert.equal(Object.hasOwn(anthropic, "chatPath"), false);
    assert.deepEqual(anthropic.builtinModels, []);
    assert.equal(anthropic.priceFactor(new Date("2026-12-21T02:00:00Z")), 1);
  });

  it("sends the key as x-api-key only, with the version of the API", () => {
    assert.deepEqual(anthropic.authHeaders(KEY), { "x-api-key": KEY });
    assert.deepEqual(anthropic.headers({ sessionId: "s" }), { "anthropic-version": VERSION });
  });
});

describe("Anthropic model list", () => {
  it("is asked for in one request, with the key and the version", async (t) => {
    const { requests, entryOf } = await standIn(t, { json: { data: [OPUS], has_more: false } });
    const { models, source } = await listProviderModels("anthropic", { apiKey: KEY, env: {}, entryOf });
    assert.deepEqual([source, models.map((spec) => spec.id)], ["live", [OPUS.id]]);
    assert.deepEqual(requests.map(({ method, url }) => [method, url]), [["GET", LIST_PATH]]);
    assertSent(requests[0]);
  });

  it("gives the limits and the levels, without prices and without a default effort", () => {
    const specs = read(OPUS);
    assert.deepEqual(specs, [
      {
        id: OPUS.id,
        name: "Claude Opus 5.6",
        contextWindow: 1000000,
        maxOutputTokens: 128000,
        efforts: LEVELS,
        defaultEffort: null,
        format: "messages",
        prices: null,
      },
    ]);
    for (const part of [specs[0], specs[0].efforts]) assert.equal(Object.isFrozen(part), true);
  });

  it("gives only the supported levels, from low to max", () => {
    assert.deepEqual(effortsOf({ capabilities: capabilities({ levels: ["max", "low", "high"] }) }), ["low", "high", "max"]);
  });

  it("offers a model that thinks only with a token budget without effort", () => {
    assert.deepEqual(read(OPUS, BUDGET_ONLY).map(({ id, efforts }) => [id, efforts]), [[OPUS.id, LEVELS], [BUDGET_ONLY.id, null]]);
  });

  it("has no levels when the entry states none", () => {
    const { thinking, effort } = capabilities();
    for (const odd of [undefined, null, "x", {}, { thinking }, { effort }, { thinking, effort: null }, capabilities({ levels: [] })]) {
      assert.equal(effortsOf({ capabilities: odd }), null, JSON.stringify(odd));
    }
    const texts = { ...effort, low: { supported: "true" }, max: null };
    assert.deepEqual(effortsOf({ capabilities: { thinking, effort: texts } }), ["medium", "high", "xhigh"]);
  });

  it("gives the id as the name and null limits when the entry does not state them", () => {
    const [bare] = read({ id: "claude-new" });
    assert.deepEqual([bare?.name, bare?.contextWindow, bare?.maxOutputTokens], ["claude-new", null, null]);
    const [odd] = read({ ...OPUS, display_name: 7, max_input_tokens: 0, max_tokens: "many" });
    assert.deepEqual([odd?.name, odd?.contextWindow, odd?.maxOutputTokens], [OPUS.id, null, null]);
  });

  it("skips an odd entry", () => {
    assert.deepEqual(read(null, "x", {}, { ...OPUS, id: 7 }, { ...OPUS, id: "" }, OPUS).map((spec) => spec.id), [OPUS.id]);
  });

  it("throws when the list is missing, has a wrong shape or holds no model", () => {
    for (const models of [undefined, null, [], { data: {} }, { data: [] }, { data: [{ id: 7 }] }, NO_CREDIT]) {
      assert.throws(() => anthropic.readModels({ models }), /Anthropic.*model list/, JSON.stringify(models));
    }
  });
});

describe("Anthropic requests", () => {
  const tools = [{ type: "function", function: { name: "read", parameters: { type: "object", properties: {} } } }];
  const answer = {
    id: "msg_1",
    type: "message",
    role: "assistant",
    model: OPUS.id,
    content: [{ type: "text", text: "Done" }],
    stop_reason: "end_turn",
    usage: { input_tokens: 5, output_tokens: 2 },
  };

  async function ask(t, { model, effort, upstream = { json: answer } }) {
    const { requests, entryOf } = await standIn(t, upstream);
    const gateway = new DeepSeekGateway({ providerOf: entryOf });
    const { url } = await gateway.start();
    t.after(() => gateway.close());
    const [spec] = read(model);
    const { token } = gateway.addRoute({ provider: "anthropic", spec, effort, apiKey: KEY, sessionId: "s" });
    const res = await fetch(`${url}/v1/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ model: "any", temperature: 0.5, messages: [{ role: "user", content: "Hi" }], tools }),
    });
    return { requests, status: res.status, json: await res.json() };
  }

  it("go through the gateway to the messages address with the key, the version and the effort", async (t) => {
    const { requests, status, json } = await ask(t, { model: OPUS, effort: "xhigh" });
    assert.deepEqual([status, json.choices[0].message.content], [200, "Done"]);
    assert.deepEqual(requests.map(({ method, url }) => [method, url]), [["POST", "/v1/messages"]]);
    assertSent(requests[0]);
    const { body } = requests[0];
    assert.deepEqual([body.model, body.output_config, body.thinking?.type], [OPUS.id, { effort: "xhigh" }, "adaptive"]);
    assert.equal(Object.hasOwn(body, "temperature"), false);
  });

  it("carry neither an effort nor thinking for a model that thinks only with a token budget", async (t) => {
    const { requests } = await ask(t, { model: BUDGET_ONLY, effort: null });
    assert.deepEqual([requests[0].body.output_config, requests[0].body.thinking], [undefined, undefined]);
  });

  it("give a sentence instead of the text of the provider when they fail", async (t) => {
    const { status, json } = await ask(t, { model: OPUS, effort: null, upstream: { status: 400, json: NO_CREDIT } });
    assert.equal(status, 400);
    assert.match(json.error.message, /no credit/);
    assert.doesNotMatch(JSON.stringify(json), /org_|req_/);
  });
});

describe("Anthropic key check", () => {
  it("asks for the list, which costs nothing", () => {
    assert.deepEqual(anthropic.keyCheck({ models: null }), { method: "GET", path: LIST_PATH, body: null });
  });

  it("sends the key and the version, and says nothing about the balance", async (t) => {
    const { requests, entryOf } = await standIn(t, { json: { data: [OPUS] } });
    let text = "";
    const stdout = { write: (chunk) => (text += chunk) };
    await runKeyCommand({
      home: mk(t, "ignis-anthropic-"),
      positional: ["status", "anthropic"],
      flags: { check: true },
      terminal: { stdout },
      env: { ANTHROPIC_API_KEY: KEY },
      entryOf,
    });
    assert.equal(text, "Anthropic (anthropic): set (environment); the key works\n");
    assert.deepEqual([...new Set(requests.map(({ method, url }) => `${method} ${url}`))], [`GET ${LIST_PATH}`]);
    for (const request of requests) assertSent(request);
  });

  for (const [label, answer, expected] of [
    ["ok on a 200 with a list", { status: 200, json: { data: [OPUS] } }, "ok"],
    ["unavailable on a 200 without JSON", { status: 200, json: null }, "unavailable"],
    ["unavailable on a 200 without a list", { status: 200, json: errorOf("api_error") }, "unavailable"],
    ["refused on a 401", { status: 401, json: errorOf("authentication_error") }, "refused"],
    ["unavailable on a 403", { status: 403, json: errorOf("permission_error") }, "unavailable"],
    ["unavailable on a 429", { status: 429, json: errorOf("rate_limit_error") }, "unavailable"],
    ["unavailable on a 529", { status: 529, json: errorOf("overloaded_error") }, "unavailable"],
  ]) {
    it(`is ${label}`, () => {
      assert.equal(anthropic.readKeyCheck(answer), expected);
    });
  }
});

describe("Anthropic errors", () => {
  const SPEND_CAP = { error_code: "enforced_spend_limit_reached" };
  const OWN_LIMIT = "You have reached your specified workspace API usage limits. org_EXAMPLE";
  const streamError = (code, message = "org_EXAMPLE did it") => ({ error: { code, message } });

  for (const [label, answer, expected] of [
    ["a refused key", { status: 401, json: errorOf("authentication_error") }, /refused the key; check ANTHROPIC_API_KEY/],
    ["a billing problem", { status: 402, json: errorOf("billing_error") }, /no credit.*add credit/],
    ["an empty balance as a 400", { status: 400, json: NO_CREDIT }, /no credit.*add credit/],
    ["an empty balance inside a stream", { status: 200, json: streamError("invalid_request_error", NO_CREDIT.error.message) }, /no credit/],
    ["a request that is not allowed", { status: 403, json: errorOf("permission_error") }, /did not allow.*Claude Console/],
    ["a model that is gone", { status: 404, json: errorOf("not_found_error") }, /choose another model/],
    ["too many requests", { status: 429, json: errorOf("rate_limit_error") }, /too many requests; wait/],
    ["the monthly spend cap", { status: 429, json: errorOf("rate_limit_error", "org_EXAMPLE", SPEND_CAP) }, /spend limit.*raise it/],
    ["a spend limit of the user", { status: 400, json: errorOf("invalid_request_error", OWN_LIMIT) }, /spend limit.*raise it/],
    ["an overload", { status: 529, json: errorOf("overloaded_error") }, /overloaded; wait/],
    ["an overload with another status", { status: 503, json: errorOf("overloaded_error") }, /overloaded; wait/],
    ["an overload inside a stream", { status: 200, json: streamError("overloaded_error") }, /overloaded; wait/],
    ["the rate inside a stream", { status: 200, json: streamError("rate_limit_error") }, /too many requests; wait/],
    ["a refused key without JSON", { status: 401, json: null }, /refused the key/],
  ]) {
    it(`explains ${label} in one sentence without the text of the provider`, () => {
      const sentence = anthropic.explainError(answer) ?? "";
      assert.match(sentence, expected);
      assert.match(sentence, /^[^.]+\.$/);
      assert.doesNotMatch(sentence, /org_|req_/);
    });
  }

  it("has nothing to say about another error", () => {
    for (const json of [null, "x", {}, { error: "x" }, { error: { message: ["credit balance is too low"] } }, errorOf("invalid_request_error")]) {
      for (const status of [200, 400, 500]) assert.equal(anthropic.explainError({ status, json }), null, JSON.stringify(json));
    }
  });
});
