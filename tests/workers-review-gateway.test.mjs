import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { WorkerError } from "../scripts/workers/constants.mjs";
import { DeepSeekGateway } from "../scripts/workers/deepseek-gateway.mjs";
import { providerOf } from "../scripts/workers/providers/index.mjs";
import { openReviewGateway } from "../scripts/workers/review-gateway.mjs";
import { mk } from "./helpers.mjs";

const KEY = "sk-review-secret-1234";
const MODEL = "deepseek/deepseek-v4.1-flash";
const STEP = { provider: "commandcode", model: MODEL, effort: "max" };
const SPEC = Object.freeze({
  id: MODEL,
  name: "Flash",
  contextWindow: 1_000_000,
  maxOutputTokens: 384_000,
  efforts: ["low", "high", "max"],
  defaultEffort: "high",
  format: "chat",
  prices: { inputUsdPer1M: 1, cachedReadUsdPer1M: 0.1, outputUsdPer1M: 2 },
});
const USAGE = { prompt_tokens: 1000, completion_tokens: 200, prompt_tokens_details: { cached_tokens: 400 } };
const TOOLS = [{ type: "function", function: { name: "read", parameters: { type: "object" } } }];
const OFF_PEAK = new Date("2026-12-26T12:00:00Z");
const PEAK = new Date("2026-12-28T02:00:00Z");

function answer(usage) {
  return (res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content: "ok" } }], usage }));
  };
}

async function startProvider(t, respond) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({ url: req.url, headers: req.headers, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
    respond(res, requests.length);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  return { requests, url: `http://127.0.0.1:${server.address().port}` };
}

function sendTo(gateway, body = {}, signal = AbortSignal.timeout(5000)) {
  return fetch(`${gateway.env.AGY_LLM_GATEWAY_URL}/v1/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${gateway.env.AGY_LLM_GATEWAY_API_KEY}` },
    body: JSON.stringify({ model: "from-agy", messages: [{ role: "user", content: "go" }], tools: TOOLS, ...body }),
    signal,
  });
}

async function setup(t, { step = STEP, spec = SPEC, respond = answer(USAGE), env, fetchImpl, now = () => OFF_PEAK } = {}) {
  const provider = await startProvider(t, respond);
  const gateway = await openReviewGateway({
    step,
    home: mk(t, "ignis-review-gateway-"),
    env: { PATH: "/bin", COMMANDCODE_API_KEY: KEY, DEEPSEEK_API_KEY: KEY, ...env },
    listModels: async () => ({ models: [spec], error: null }),
    createGateway: (options) =>
      new DeepSeekGateway({
        ...options,
        upstreamBaseUrl: provider.url,
        fetchImpl,
        providerOf: (id) => (id === "deepseek" ? providerOf(id) : { ...providerOf(id), baseUrl: provider.url }),
      }),
    now,
  });
  t.after(() => gateway.close());
  const ask = async () => {
    const res = await sendTo(gateway);
    assert.equal(res.status, 200);
    await res.text();
  };
  return { provider, gateway, ask };
}

test("a request of the reviewer reaches the provider with the model, the effort and the real key of the step", async (t) => {
  const { provider, ask } = await setup(t);
  await ask();
  await ask();
  const [first, second] = provider.requests;
  assert.equal(first.url, "/provider/v1/chat/completions");
  assert.equal(first.headers.authorization, `Bearer ${KEY}`);
  assert.deepEqual([first.body.model, first.body.reasoning_effort], [MODEL, "max"]);
  const sessionId = first.headers["commandcode-session-id"];
  assert.match(sessionId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(second.headers["commandcode-session-id"], sessionId);
});

for (const effort of [undefined, null]) {
  test(`a step with the effort ${effort} uses the default effort of the model`, async (t) => {
    const { provider, ask } = await setup(t, { step: { provider: "commandcode", model: MODEL, effort } });
    await ask();
    assert.equal(provider.requests[0].body.reasoning_effort, "high");
  });
}

test("the reviewer gets a token and never the key", async (t) => {
  const { gateway } = await setup(t, { env: { OPENAI_API_KEY: "sk-foreign" } });
  const token = gateway.env.AGY_LLM_GATEWAY_API_KEY;
  assert.match(token, /^[0-9a-f]{64}$/);
  assert.deepEqual(gateway.secrets, [token, KEY]);
  assert.deepEqual(gateway.env, {
    PATH: "/bin",
    AGY_LLM_GATEWAY_URL: gateway.env.AGY_LLM_GATEWAY_URL,
    AGY_LLM_GATEWAY_API_KEY: token,
    AGY_LLM_GATEWAY_WIRE_PROTOCOL: "openai",
    IGNIS_SWARM_WORKER: "1",
  });
  assert.equal(JSON.stringify(gateway.usage()).includes(KEY), false);
});

test("the usage and the cost are the sum over the requests", async (t) => {
  const { gateway, ask } = await setup(t);
  assert.deepEqual(gateway.usage(), {
    inputTokens: 0,
    outputTokens: 0,
    cachedReadTokens: 0,
    totalTokens: 0,
    estimatedCostUsd: 0,
    costIncomplete: false,
  });
  await ask();
  await ask();
  assert.deepEqual(gateway.usage(), {
    inputTokens: 1200,
    outputTokens: 400,
    cachedReadTokens: 800,
    totalTokens: 2400,
    estimatedCostUsd: 0.00208,
    costIncomplete: false,
  });
});

test("the cost follows the price factor of the provider at the time of the request", async (t) => {
  const usage = { prompt_tokens: 1_000_000, completion_tokens: 0, prompt_cache_hit_tokens: 0 };
  const step = { provider: "deepseek", model: "deepseek-flash" };
  let at = OFF_PEAK;
  const { gateway, ask } = await setup(t, { step, respond: answer(usage), now: () => at });
  await ask();
  assert.equal(gateway.usage().estimatedCostUsd, 0.15);
  at = PEAK;
  await ask();
  assert.equal(gateway.usage().estimatedCostUsd, 0.45);
});

test("what a request writes to the cache counts at its own price", async (t) => {
  const usage = { input_tokens: 1000, cache_read_input_tokens: 0, cache_creation_input_tokens: 27_000, output_tokens: 100 };
  const { gateway, ask } = await setup(t, {
    spec: { ...SPEC, format: "messages", prices: { ...SPEC.prices, cacheWriteUsdPer1M: 1.25 } },
    respond: (res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ role: "assistant", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage }));
    },
  });
  await ask();
  const { totalTokens, estimatedCostUsd } = gateway.usage();
  assert.deepEqual([totalTokens, estimatedCostUsd], [28_100, 0.03495]);
});

test("a request without usage makes the cost incomplete and keeps what is known", async (t) => {
  const { gateway, ask } = await setup(t, { respond: (res, count) => answer(count === 1 ? USAGE : undefined)(res) });
  await ask();
  await ask();
  const { totalTokens, estimatedCostUsd, costIncomplete } = gateway.usage();
  assert.deepEqual([totalTokens, estimatedCostUsd, costIncomplete], [1200, 0.00104, true]);
});

test("a model without known prices has tokens and no cost", async (t) => {
  const { gateway, ask } = await setup(t, { spec: { ...SPEC, prices: null } });
  assert.equal(gateway.usage().estimatedCostUsd, null);
  await ask();
  const { totalTokens, estimatedCostUsd } = gateway.usage();
  assert.deepEqual([totalTokens, estimatedCostUsd], [1200, null]);
});

test("after close the token is refused, the usage stays, and a second close is harmless", async (t) => {
  const { provider, gateway, ask } = await setup(t);
  await ask();
  await gateway.close();
  await gateway.close();
  await assert.rejects(sendTo(gateway), { name: "TypeError" });
  assert.equal(provider.requests.length, 1);
  assert.equal(gateway.usage().totalTokens, 1200);
});

test("an answer that close cuts off counts as a request without usage", async (t) => {
  const { gateway } = await setup(t, {
    respond: (res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write('data: {"choices":[{"index":0,"delta":{"content":"Half"}}]}\n\n');
    },
  });
  const res = await sendTo(gateway, { stream: true });
  await res.body.getReader().read();
  await gateway.close();
  assert.equal(gateway.usage().costIncomplete, true);
});

for (const [label, { step = STEP, spec = SPEC, env = { COMMANDCODE_API_KEY: KEY }, message }] of [
  ["without a key", { env: {}, message: /^COMMANDCODE_API_KEY not configured/ }],
  ["with an unknown provider", { step: { ...STEP, provider: "nobody" }, message: /^Unknown provider: nobody/ }],
  [
    "with Claude Code, which has no key",
    {
      step: { ...STEP, provider: "claude-code" },
      env: {},
      message:
        /^Unknown provider: claude-code \(accepted providers: deepseek, openrouter, opencode, commandcode, anthropic\)$/,
    },
  ],
  ["with an unknown model", { step: { ...STEP, model: "maker/none" }, message: /^Command Code has no model "maker\/none"/ }],
  [
    "with an effort the model does not have",
    { step: { ...STEP, effort: "ultra" }, message: /has no effort "ultra" \(accepted levels: low, high, max\)/ },
  ],
  ["with an effort for a model without levels", { spec: { ...SPEC, efforts: null }, message: /has no known effort levels/ }],
]) {
  test(`a step ${label} gives a WorkerError and starts no gateway`, async (t) => {
    let created = 0;
    const opening = openReviewGateway({
      step,
      home: mk(t, "ignis-review-gateway-"),
      env,
      listModels: async () => ({ models: [spec], error: null }),
      createGateway: () => {
        created += 1;
        throw new Error("no gateway expected");
      },
    });
    await assert.rejects(opening, (err) => {
      assert.ok(err instanceof WorkerError);
      assert.match(err.message, message);
      assert.equal(err.message.includes(KEY), false);
      return true;
    });
    assert.equal(created, 0);
  });
}

test("a gateway that cannot start is closed, and the error does not show the key", async (t) => {
  let closed = 0;
  const opening = openReviewGateway({
    step: STEP,
    home: mk(t, "ignis-review-gateway-"),
    env: { COMMANDCODE_API_KEY: KEY },
    listModels: async () => ({ models: [SPEC], error: null }),
    createGateway: () => ({
      start: async () => {
        throw new Error(`no port for ${KEY}`);
      },
      close: async () => {
        closed += 1;
      },
    }),
  });
  await assert.rejects(opening, { name: "WorkerError", message: "The gateway of the reviewer did not start: no port for ***" });
  assert.equal(closed, 1);
});

for (const [kind, model] of [["a built-in model", "deepseek-flash"], ["a model of the list", "deepseek-other"]]) {
  test(`a refused DEEPSEEK_BASE_URL gives a WorkerError for ${kind} of DeepSeek`, async (t) => {
    const opening = openReviewGateway({
      step: { provider: "deepseek", model },
      home: mk(t, "ignis-review-gateway-"),
      env: { DEEPSEEK_API_KEY: KEY, DEEPSEEK_BASE_URL: "http://example.com" },
    });
    await assert.rejects(opening, {
      name: "WorkerError",
      kind: "config",
      message: /^The gateway of the reviewer did not start: Non-HTTPS upstream URL/,
    });
  });
}

test("a refused DEEPSEEK_BASE_URL does not stop a step of another provider", async (t) => {
  const gateway = await openReviewGateway({
    step: STEP,
    home: mk(t, "ignis-review-gateway-"),
    env: { COMMANDCODE_API_KEY: KEY, DEEPSEEK_BASE_URL: "http://example.com" },
    listModels: async () => ({ models: [SPEC], error: null }),
  });
  await gateway.close();
});

test("an unexpected error of the model list becomes a WorkerError that does not show the key", async (t) => {
  const opening = openReviewGateway({
    step: STEP,
    home: mk(t, "ignis-review-gateway-"),
    env: { COMMANDCODE_API_KEY: KEY },
    listModels: async () => {
      throw new Error(`no list for ${KEY}`);
    },
  });
  await assert.rejects(opening, {
    name: "WorkerError",
    kind: "config",
    message: "The gateway of the reviewer did not start: no list for ***",
  });
});

const HALF = 'data: {"choices":[{"index":0,"delta":{"content":"Half"}}]}\n\n';

for (const [label, contentType, parts, tokens, costIncomplete] of [
  ["a stream that gave its usage", "text/event-stream", [HALF, `data: ${JSON.stringify({ choices: [], usage: USAGE })}\n\n`], 1200, false],
  ["a stream that gave no usage", "text/event-stream", [HALF], 0, true],
  ["a JSON answer that never ends", "application/json", ['{"usage":'], 0, true],
]) {
  for (const clientLeaves of [false, true]) {
    test(`usage is complete after close ${clientLeaves ? "when the client left" : "during"} ${label}`, async (t) => {
      const waiting = Promise.withResolvers();
      const left = [...parts];
      const body = new ReadableStream(
        {
          pull(controller) {
            if (left.length > 0) return controller.enqueue(Buffer.from(left.shift()));
            waiting.resolve();
            return new Promise(() => {});
          },
        },
        { highWaterMark: 0 },
      );
      const fetchImpl = async () => new Response(body, { headers: { "Content-Type": contentType } });
      const { gateway } = await setup(t, { fetchImpl });
      const client = new AbortController();
      const asked = sendTo(gateway, { stream: true }, client.signal)
        .then((res) => res.text())
        .catch(() => {});
      await waiting.promise;
      if (clientLeaves) client.abort();
      await gateway.close();
      const usage = gateway.usage();
      assert.deepEqual([usage.totalTokens, usage.costIncomplete], [tokens, costIncomplete]);
      await asked;
      assert.deepEqual(gateway.usage(), usage);
    });
  }
}

test("the key saved in the home and the address of DEEPSEEK_BASE_URL are used", async (t) => {
  const provider = await startProvider(t, answer(USAGE));
  const home = mk(t, "ignis-review-gateway-");
  fs.writeFileSync(path.join(home, ".env"), `DEEPSEEK_API_KEY=${KEY}\n`);
  const gateway = await openReviewGateway({
    step: { provider: "deepseek", model: "deepseek-flash", effort: "max" },
    home,
    env: { DEEPSEEK_BASE_URL: provider.url },
  });
  t.after(() => gateway.close());
  assert.equal((await sendTo(gateway)).status, 200);
  assert.equal(provider.requests[0].headers.authorization, `Bearer ${KEY}`);
});
