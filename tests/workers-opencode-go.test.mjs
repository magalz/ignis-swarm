import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import { mk, writeOnboardingState } from "./helpers.mjs";
import { DeepSeekGateway } from "../scripts/workers/deepseek-gateway.mjs";
import { saveProviderKey } from "../scripts/workers/provider-keys.mjs";
import { findWorkerModel, listProviderModels } from "../scripts/workers/provider-models.mjs";
import { providerOf } from "../scripts/workers/providers/index.mjs";
import { openReviewGateway } from "../scripts/workers/review-gateway.mjs";

const KEY = "sk-invented-go-key-0123456789";
const { version } = JSON.parse(fs.readFileSync(new URL("../plugin.json", import.meta.url), "utf8"));
const USAGE_PATH = "/inference/go/v1/usage";
const GO_LIST = "/inference/go/v1/models";
const PAID_LIST = "/inference/v1/models";
const GO_CHAT = "/inference/go/openai/v1/chat/completions";
const PAID_CHAT = "/inference/openai/v1/chat/completions";
const PLAN = { id: "opencode-go", label: "OpenCode Go" };
const PRICES = { inputUsdPer1M: 1, cachedReadUsdPer1M: null, outputUsdPer1M: 2 };

const listed = (id) => ({
  id,
  name: id,
  type: "chat",
  modalities: { output: ["text"] },
  capabilities: { tools: { supported: true } },
  cost: { text: { input: { price: 1 }, output: { price: 2 } } },
  api: { "chat-completions": {} },
});
const listOf = (...ids) => ({ json: { object: "list", data: ids.map(listed) } });

const ok = (resetsAt) => ({ status: "ok", percent: 30, resetsAt });
const reached = (resetsAt) => ({ status: "rate-limited", percent: 100, resetsAt });
const SOON = "2026-11-21T15:00:00.000Z";
const MONDAY = "2026-11-23T00:00:00.000Z";
const NEXT_MONTH = "2026-12-01T00:00:00.000Z";
const usageOf = (patch) => ({ json: { usage: { rolling: ok(SOON), weekly: ok(MONDAY), monthly: ok(NEXT_MONTH), ...patch } } });
const HAS_GO = usageOf();
const NO_GO = { status: 403, json: { type: "error", error: { type: "EntitlementError", message: "OpenCode Go subscription required." } } };
const NO_BALANCE = { error: { type: "invalid_request_error", message: "Your balance is empty. Add balance at https://opencode.ai/console/org_EXAMPLE" } };
const CHAT_OK = { json: { choices: [{ index: 0, message: { role: "assistant", content: "ok" } }] } };

const UNCLEAR = [
  ["a 500", { status: 500, json: { error: { message: `SECRET ${KEY}` } } }],
  ["a timeout", "hang"],
  ["a dropped connection", "drop"],
  ["a 403 of another type", { status: 403, json: { error: { type: "Blocked", message: `SECRET ${KEY}` } } }],
  ["a 200 that is not JSON", { raw: `SECRET ${KEY}` }],
  ["a 200 without the usage", { json: { ok: true } }],
];

async function openCode(t, answers = {}) {
  const requests = [];
  const current = {
    [USAGE_PATH]: HAS_GO,
    [GO_LIST]: listOf("only-go", "in-both"),
    [PAID_LIST]: listOf("in-both", "only-paid"),
    [GO_CHAT]: CHAT_OK,
    [PAID_CHAT]: CHAT_OK,
    ...answers,
  };
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({ method: req.method, url: req.url, headers: req.headers });
    const answer = current[req.url] ?? { status: 404 };
    if (answer === "hang") return;
    if (answer === "drop") {
      req.socket.destroy();
      return;
    }
    res.writeHead(answer.status ?? 200, { "Content-Type": answer.type ?? "application/json" });
    res.end(answer.raw ?? JSON.stringify(answer.json ?? {}));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  const entry = { ...providerOf("opencode"), baseUrl: `http://127.0.0.1:${server.address().port}` };
  const entryOf = () => entry;
  return {
    current,
    entry,
    entryOf,
    requests,
    urls: () => requests.map(({ url }) => url),
    chats: () => requests.map(({ url }) => url).filter((url) => url.endsWith("/chat/completions")),
    list: (options = {}) => listProviderModels("opencode", { apiKey: KEY, env: {}, entryOf, ...options }),
  };
}

function shortTimeouts(t) {
  const { timeout } = AbortSignal;
  t.mock.method(AbortSignal, "timeout", (ms) => timeout.call(AbortSignal, ms === 15_000 ? 100 : ms));
}

async function openWorkers(t, server) {
  const gateway = new DeepSeekGateway({ providerOf: server.entryOf });
  const { url } = await gateway.start();
  t.after(() => gateway.close());
  const start = async (model, sessionId = "session-1") => {
    const { spec, effort } = await findWorkerModel({ provider: "opencode", model }, () => server.list(), {});
    const { token } = gateway.addRoute({ provider: "opencode", spec, effort, apiKey: KEY, sessionId });
    return () => ask(url, token);
  };
  return { start };
}

async function ask(url, token) {
  const res = await fetch(`${url}/v1/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ model: "from-agy", messages: [{ role: "user", content: "go" }] }),
    signal: AbortSignal.timeout(5000),
  });
  const text = await res.text();
  assert.equal(text.includes(KEY), false, "the key is in the answer");
  return { status: res.status, text, message: () => JSON.parse(text).error?.message };
}

test("a key with Go lists the models of the plan first, then the others", async (t) => {
  const server = await openCode(t);
  const { models, incomplete } = await server.list();
  assert.deepEqual(models.map(({ id, plan, chatPath, prices }) => [id, plan, chatPath, prices]), [
    ["only-go", PLAN, GO_CHAT, null],
    ["in-both", PLAN, GO_CHAT, null],
    ["only-paid", undefined, undefined, PRICES],
  ]);
  assert.equal(Object.isFrozen(models[0].plan), true);
  assert.equal("plan" in models[2], false);
  assert.equal(incomplete, undefined);
  await server.list();
  assert.deepEqual(server.urls().sort(), [GO_LIST, USAGE_PATH, PAID_LIST].sort(), "the list was not kept");
});

test("a key without Go has the list and the address of before", async (t) => {
  const server = await openCode(t, { [USAGE_PATH]: NO_GO });
  const { models } = await server.list();
  assert.deepEqual(models, providerOf("opencode").readModels({ models: listOf("in-both", "only-paid").json }));
  assert.equal(server.urls().includes(GO_LIST), false);
  const { start } = await openWorkers(t, server);
  assert.equal((await (await start("in-both"))()).status, 200);
  assert.deepEqual(server.chats(), [PAID_CHAT]);
});

for (const [model, address] of [["only-go", GO_CHAT], ["in-both", GO_CHAT], ["only-paid", PAID_CHAT]]) {
  test(`a worker and a review step on ${model} reach ${address}`, async (t) => {
    const server = await openCode(t);
    const { start } = await openWorkers(t, server);
    assert.equal((await (await start(model))()).status, 200);
    const review = await openReviewGateway({
      step: { provider: "opencode", model },
      home: mk(t, "ignis-go-"),
      env: { OPENCODE_API_KEY: KEY },
      listModels: () => server.list(),
      createGateway: (options) => new DeepSeekGateway({ ...options, providerOf: server.entryOf }),
    });
    t.after(() => review.close());
    assert.equal((await ask(review.env.AGY_LLM_GATEWAY_URL, review.env.AGY_LLM_GATEWAY_API_KEY)).status, 200);
    assert.deepEqual(server.chats(), [address, address]);
  });
}

for (const [label, answer] of UNCLEAR) {
  test(`${label} to the question about Go is a plain error, and the next call asks again`, async (t) => {
    shortTimeouts(t);
    const server = await openCode(t, { [USAGE_PATH]: answer });
    const { start } = await openWorkers(t, server);
    await assert.rejects(start("in-both"), (err) => {
      assert.equal(err.kind, "config");
      assert.match(err.message, /^OpenCode did not say whether this key has the Go plan/);
      assert.doesNotMatch(err.message, /SECRET|sk-/);
      return true;
    });
    assert.deepEqual(server.chats(), []);
    server.current[USAGE_PATH] = HAS_GO;
    assert.equal((await server.list()).models[0].id, "only-go");
  });
}

test("a refused key gives no list", async (t) => {
  const server = await openCode(t, { [USAGE_PATH]: { status: 401, json: {} } });
  await assert.rejects(server.list(), { kind: "config", message: /OpenCode could not be read: the provider refused the key$/ });
  assert.deepEqual(server.urls(), [USAGE_PATH]);
});

test("without the pay-as-you-go list the models of the plan still run, and the list is not kept", async (t) => {
  const server = await openCode(t, { [PAID_LIST]: { status: 500 } });
  const { models, incomplete } = await server.list();
  assert.deepEqual([models.map(({ id }) => id), incomplete], [["only-go", "in-both"], "HTTP 500"]);
  const { start } = await openWorkers(t, server);
  await (await start("in-both"))();
  assert.deepEqual(server.chats(), [GO_CHAT]);
  assert.equal(server.urls().filter((url) => url === GO_LIST).length, 2);
});

for (const [label, answer] of [["that fails", { status: 500 }], ["without models", listOf()]]) {
  test(`a list of Go ${label} never sends a model to the balance`, async (t) => {
    const server = await openCode(t, { [GO_LIST]: answer });
    const { models, incomplete } = await server.list();
    assert.deepEqual(models.map(({ id }) => id), ["in-both", "only-paid"]);
    assert.ok(incomplete);
    const { start } = await openWorkers(t, server);
    await assert.rejects(start("in-both"), {
      kind: "config",
      message: /A part of the model list of OpenCode could not be read: .*whether the plan has the model "in-both" cannot be checked; try again later$/,
    });
    assert.deepEqual(server.chats(), []);
  });
}

const limitText = (name, at) =>
  `The ${name} limit of your OpenCode Go plan is reached; it resets at ${at}. Wait, or choose another model or provider in Settings.`;

for (const [label, usage, expected] of [
  ["5-hour", { rolling: reached(SOON) }, limitText("5-hour", SOON)],
  ["weekly", { weekly: reached(MONDAY) }, limitText("weekly", MONDAY)],
  ["monthly", { monthly: reached(NEXT_MONTH) }, limitText("monthly", NEXT_MONTH)],
  ["last of two", { rolling: reached(SOON), weekly: reached(MONDAY) }, limitText("weekly", MONDAY)],
  [
    "weekly, without a usable time,",
    { weekly: reached(`soon ${KEY}`) },
    "The weekly limit of your OpenCode Go plan is reached. Wait, or choose another model or provider in Settings.",
  ],
]) {
  test(`the ${label} limit of the plan is named when it is reached`, async (t) => {
    const server = await openCode(t);
    const { start } = await openWorkers(t, server);
    const send = await start("in-both");
    server.current[USAGE_PATH] = usageOf(usage);
    for (const status of [402, 403, 429]) {
      server.current[GO_CHAT] = { status, json: NO_BALANCE };
      const answer = await send();
      assert.deepEqual([answer.status, answer.message()], [status, expected]);
    }
    assert.deepEqual(server.chats(), [GO_CHAT, GO_CHAT, GO_CHAT]);
  });
}

for (const [label, type, wrap] of [
  ["a JSON answer", "application/json", (json) => JSON.stringify(json)],
  ["a stream", "text/event-stream", (json) => `data: ${JSON.stringify(json)}\n\n`],
]) {
  test(`a reached limit is named for an error inside ${label} of 200`, async (t) => {
    const server = await openCode(t, { [GO_CHAT]: { type, raw: wrap(NO_BALANCE) } });
    const { start } = await openWorkers(t, server);
    const send = await start("in-both");
    server.current[USAGE_PATH] = usageOf({ weekly: reached(MONDAY) });
    const { text } = await send();
    assert.ok(text.includes(limitText("weekly", MONDAY)), text);
  });
}

for (const [label, usage] of [["shows no reached limit", HAS_GO], ["says that the plan ended", NO_GO], ...UNCLEAR.map(([name, answer]) => [`is ${name}`, answer])]) {
  test(`a failed request on Go never blames the balance when the usage ${label}`, async (t) => {
    const server = await openCode(t);
    const { start } = await openWorkers(t, server);
    const send = await start("in-both");
    shortTimeouts(t);
    server.current[USAGE_PATH] = usage;
    for (const [status, json, expected] of [
      [402, NO_BALANCE, /^OpenCode did not accept this request on your OpenCode Go plan/],
      [403, { error: { message: "not allowed" } }, /^not allowed$/],
      [429, {}, /^OpenCode got too many requests/],
    ]) {
      server.current[GO_CHAT] = { status, json };
      const answer = await send();
      assert.equal(answer.status, status);
      assert.match(answer.message(), expected);
      assert.doesNotMatch(answer.text, /balance is empty|limit of your/i);
    }
    assert.deepEqual(server.chats(), [GO_CHAT, GO_CHAT, GO_CHAT]);
  });
}

test("the usage is not read for another error, nor for a model outside the plan", async (t) => {
  const server = await openCode(t, { [GO_CHAT]: { status: 500 }, [PAID_CHAT]: { status: 429 } });
  const { start } = await openWorkers(t, server);
  await (await start("in-both"))();
  await (await start("only-paid"))();
  assert.equal(server.urls().filter((url) => url === USAGE_PATH).length, 1);
});

test("an empty balance says that the model is not part of the plan only when the key has Go", async (t) => {
  for (const [usage, mentionsPlan] of [[HAS_GO, true], [NO_GO, false]]) {
    const server = await openCode(t, { [USAGE_PATH]: usage, [PAID_CHAT]: { status: 402, json: NO_BALANCE } });
    const { start } = await openWorkers(t, server);
    const message = (await (await start("only-paid"))()).message();
    assert.match(message, /^The OpenCode balance is empty/);
    assert.equal(/this model is not part of your OpenCode Go plan/.test(message), mentionsPlan, message);
  }
});

test("each worker keeps one session, and every request names the plugin", async (t) => {
  const server = await openCode(t);
  const { start } = await openWorkers(t, server);
  const first = await start("in-both", "session-1");
  const second = await start("only-paid", "session-2");
  await first();
  await first();
  await second();
  const chats = server.requests.filter(({ url }) => url.endsWith("/chat/completions"));
  assert.deepEqual(chats.map(({ headers }) => headers["x-opencode-session"]), ["session-1", "session-1", "session-2"]);
  for (const { url, headers } of server.requests) {
    assert.equal(headers["user-agent"], `ignis-swarm/${version}`, url);
    assert.ok(headers["x-opencode-session"], url);
    assert.equal(headers.authorization, `Bearer ${KEY}`);
  }
});

async function checkKey(t, answers) {
  const server = await openCode(t, answers);
  const home = mk(t, "ignis-go-key-");
  writeOnboardingState(home, { workers: { enabled: true } });
  const result = await saveProviderKey({ entry: server.entry, key: KEY, home, dataDir: home, env: {} });
  assert.equal(JSON.stringify(result).includes(KEY), false);
  assert.equal(fs.existsSync(path.join(home, ".env")), result.saved);
  return { ...result, server };
}

test("a key with Go is good without a paid request", async (t) => {
  const { check, saved, server } = await checkKey(t);
  assert.deepEqual([check, saved], ["ok", true]);
  assert.deepEqual(server.requests.filter(({ method }) => method !== "GET"), []);
});

test("a key that the question about Go refuses is not saved, although the lists are public", async (t) => {
  const { check, saved, server } = await checkKey(t, { [USAGE_PATH]: { status: 401, json: {} } });
  assert.deepEqual([check, saved, server.chats()], ["refused", false, []]);
});

test("a key without Go is checked with a small request, as before", async (t) => {
  for (const [chat, expected] of [[CHAT_OK, "ok"], [{ status: 402, json: NO_BALANCE }, "no_balance"], [{ status: 401 }, "refused"]]) {
    const { check, server } = await checkKey(t, { [USAGE_PATH]: NO_GO, [PAID_CHAT]: chat });
    assert.deepEqual([check, server.chats()], [expected, [PAID_CHAT]]);
  }
});

test("a key without Go is not good because the public list answers", async (t) => {
  const { check, saved, server } = await checkKey(t, { [USAGE_PATH]: NO_GO, [PAID_LIST]: listOf() });
  assert.deepEqual([check, saved, server.chats()], ["unavailable", false, []]);
});

for (const [label, answer] of UNCLEAR) {
  test(`a key is not saved without a yes after ${label} to the question about Go`, async (t) => {
    shortTimeouts(t);
    const { check, saved, server } = await checkKey(t, { [USAGE_PATH]: answer });
    assert.deepEqual([check, saved, server.chats()], ["unavailable", false, []]);
  });
}
