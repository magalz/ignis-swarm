import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { mk, writeOnboardingState } from "./helpers.mjs";
import {
  CHAT_OK,
  GO_CHAT,
  GO_LIST,
  HAS_GO,
  KEY,
  MONDAY,
  NEXT_MONTH,
  NO_BALANCE,
  NO_GO,
  PAID_CHAT,
  PAID_LIST,
  PLAN,
  SOON,
  USAGE_PATH,
  listOf,
  openCode,
  reached,
  usageOf,
} from "./helpers/opencode-server.mjs";
import { DeepSeekGateway } from "../scripts/workers/deepseek-gateway.mjs";
import { saveProviderKey } from "../scripts/workers/provider-keys.mjs";
import { findWorkerModel } from "../scripts/workers/provider-models.mjs";
import { providerOf } from "../scripts/workers/providers/index.mjs";
import { openReviewGateway } from "../scripts/workers/review-gateway.mjs";

const { version } = JSON.parse(fs.readFileSync(new URL("../plugin.json", import.meta.url), "utf8"));
const PRICES = { inputUsdPer1M: 1, cachedReadUsdPer1M: null, outputUsdPer1M: 2 };

const UNCLEAR = [
  ["a 500", { status: 500, json: { error: { message: `SECRET ${KEY}` } } }],
  ["a timeout", "hang"],
  ["a dropped connection", "drop"],
  ["a 403 of another type", { status: 403, json: { error: { type: "Blocked", message: `SECRET ${KEY}` } } }],
  ["a 200 that is not JSON", { raw: `SECRET ${KEY}` }],
  ["a 200 without the usage", { json: { ok: true } }],
];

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

const usageReads = (server) => server.urls().filter((url) => url === USAGE_PATH).length;
const LIMIT_ERROR = { error: { message: "Rate limit exceeded" } };
const sse = (...events) => events.map((json) => `data: ${JSON.stringify(json)}

`).join("");

for (const [label, answer] of [
  ["a 400", { status: 400, json: LIMIT_ERROR }],
  ["a 404", { status: 404, json: LIMIT_ERROR }],
  ["a 500 that is not JSON", { status: 500, raw: "down" }],
  ["a 503", { status: 503, json: LIMIT_ERROR }],
  ["an error inside a JSON answer of 200", { json: LIMIT_ERROR }],
  ["an error with the code 401 inside a JSON answer of 200", { json: { error: { code: 401, message: "no" } } }],
  ["an error inside a stream of 200", { type: "text/event-stream", raw: sse(LIMIT_ERROR) }],
  ["two errors inside a stream of 200", { type: "text/event-stream", raw: sse(LIMIT_ERROR, LIMIT_ERROR) }],
]) {
  test(`${label} on Go names a reached limit, and stays as it is without one, after one read of the usage`, async (t) => {
    const server = await openCode(t);
    const { start } = await openWorkers(t, server);
    const send = await start("in-both");
    server.current[GO_CHAT] = answer;
    const before = usageReads(server);
    const plain = await send();
    assert.doesNotMatch(plain.text, /limit of your/);
    if (answer.json === LIMIT_ERROR && answer.status !== 404) assert.match(plain.text, /Rate limit exceeded/);
    assert.equal(usageReads(server) - before, 1);
    server.current[USAGE_PATH] = usageOf({ weekly: reached(MONDAY) });
    const limited = await send();
    assert.ok(limited.text.includes(limitText("weekly", MONDAY)), limited.text);
    assert.doesNotMatch(limited.text, /Rate limit exceeded/);
    assert.equal(usageReads(server) - before, 2);
    assert.deepEqual(server.chats(), [GO_CHAT, GO_CHAT]);
  });
}

test("the usage is not read for a refused key, nor for a model outside the plan", async (t) => {
  const server = await openCode(t, { [GO_CHAT]: { status: 401 }, [PAID_CHAT]: { status: 429 } });
  const { start } = await openWorkers(t, server);
  await (await start("in-both"))();
  await (await start("only-paid"))();
  assert.equal(usageReads(server), 1);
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
