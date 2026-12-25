import { describe, it } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import {
  DeepSeekGateway,
  normalizeUpstreamBaseUrl,
  translateChatRequest,
} from "../scripts/workers/deepseek-gateway.mjs";
import { providerOf } from "../scripts/workers/providers/index.mjs";

async function startMockUpstream(handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

describe("normalizeUpstreamBaseUrl", () => {
  it("defaults to https://api.deepseek.com when omitted or blank", () => {
    assert.equal(normalizeUpstreamBaseUrl(), "https://api.deepseek.com");
    assert.equal(normalizeUpstreamBaseUrl(""), "https://api.deepseek.com");
    assert.equal(normalizeUpstreamBaseUrl("   "), "https://api.deepseek.com");
  });

  it("accepts https URLs and loopback http URLs and strips trailing slashes", () => {
    assert.equal(normalizeUpstreamBaseUrl("https://api.deepseek.com/"), "https://api.deepseek.com");
    assert.equal(normalizeUpstreamBaseUrl("https://api.deepseek.com/v1/"), "https://api.deepseek.com/v1");
    assert.equal(normalizeUpstreamBaseUrl("http://127.0.0.1:8080/"), "http://127.0.0.1:8080");
    assert.equal(normalizeUpstreamBaseUrl("http://localhost:3000"), "http://localhost:3000");
    assert.equal(normalizeUpstreamBaseUrl("http://[::1]:9000/"), "http://[::1]:9000");
  });

  it("rejects non-loopback http URLs and unsupported protocols", () => {
    assert.throws(() => normalizeUpstreamBaseUrl("http://api.deepseek.com"), /https|loopback/i);
    assert.throws(() => normalizeUpstreamBaseUrl("http://example.com:8080"), /https|loopback/i);
    assert.throws(() => normalizeUpstreamBaseUrl("ftp://127.0.0.1:21"), /protocol|https/i);
    assert.throws(() => normalizeUpstreamBaseUrl("not-a-url"), Error);
  });
});

describe("translateChatRequest", () => {
  for (const model of ["deepseek-flash", "deepseek-v4-pro"]) {
    it(`converts and clamps max_completion_tokens for ${model}`, () => {
      for (const [requested, expected] of [
        [0, 1],
        [65_535, 65_535],
        [384_000, 384_000],
        [384_001, 384_000],
      ]) {
        const original = {
          model,
          max_completion_tokens: requested,
          messages: [{ role: "user", content: "hi" }],
        };
        const translated = translateChatRequest(original);
        assert.equal(translated.max_tokens, expected);
        assert.equal("max_completion_tokens" in translated, false);
        assert.equal(original.max_completion_tokens, requested);
      }
    });

    it(`passes the sampling params for ${model}`, () => {
      const body = {
        model,
        temperature: 0.5,
        top_p: 0.9,
        presence_penalty: 0.1,
        frequency_penalty: 0.2,
        logprobs: true,
        top_logprobs: 5,
        messages: [{ role: "user", content: "solve" }],
      };
      assert.deepEqual(translateChatRequest(body), body);
    });

    it(`passes only the known values of reasoning_effort for ${model}`, () => {
      for (const effort of ["none", "minimal", "low", "medium", "high", "xhigh", "ultra", "max"]) {
        assert.equal(translateChatRequest({ model, reasoning_effort: effort }).reasoning_effort, effort);
      }
      for (const effort of ["bogus", "MAX", "", 3, null, ["max"]]) {
        assert.equal("reasoning_effort" in translateChatRequest({ model, reasoning_effort: effort }), false);
      }
    });
  }

  it("keeps the sampling params of a model outside DEEPSEEK_MODELS", () => {
    const translated = translateChatRequest({
      model: "unknown-model",
      temperature: 0.7,
      messages: [{ role: "user", content: "hi" }],
    });
    assert.equal(translated.temperature, 0.7);
  });

  it("re-injects reasoning_content using fallback across tool_calls[].id and does not fabricate empty string on miss", () => {
    const cache = new Map([["call_2", "step by step reasoning"]]);
    const hitReq = translateChatRequest(
      {
        model: "deepseek-v4-pro",
        messages: [
          {
            role: "assistant",
            content: null,
            tool_calls: [{ id: "call_1" }, { id: "call_2" }],
          },
        ],
      },
      cache,
    );
    assert.equal(hitReq.messages[0].reasoning_content, "step by step reasoning");

    const missReq = translateChatRequest(
      {
        model: "deepseek-v4-pro",
        messages: [
          {
            role: "assistant",
            content: null,
            tool_calls: [{ id: "call_missing" }],
          },
        ],
      },
      cache,
    );
    assert.equal("reasoning_content" in missReq.messages[0], false);
    assert.equal(missReq.messages[0].reasoning_content, undefined);

    const existingReq = translateChatRequest(
      {
        model: "deepseek-v4-pro",
        max_tokens: 999999,
        messages: [
          {
            role: "assistant",
            content: null,
            reasoning_content: "already-present",
            tool_calls: [{ id: "call_2" }],
          },
        ],
      },
      cache,
    );
    assert.equal(existingReq.max_tokens, 384_000);
    assert.equal(existingReq.messages[0].reasoning_content, "already-present");
  });
});

describe("DeepSeekGateway", () => {
  it("rejects non-loopback http upstream URL or missing apiKey in constructor", () => {
    assert.throws(
      () => new DeepSeekGateway({ apiKey: "sk-test-1234", upstreamBaseUrl: "http://evil.example.com" }),
      /https|loopback/i,
    );
    assert.throws(() => new DeepSeekGateway({ apiKey: "" }), /apiKey/i);
  });

  it("enforces Bearer auth via timingSafeEqual and returns 401 on missing/wrong token", async () => {
    const upstream = await startMockUpstream((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    const gw = new DeepSeekGateway({ apiKey: "sk-test-1234", upstreamBaseUrl: upstream.url });
    try {
      const { url, token } = await gw.start();
      assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/);
      assert.equal(gw.stats().running, true);

      const noAuth = await fetch(`${url}/v1/models`);
      assert.equal(noAuth.status, 401);

      const wrongAuth = await fetch(`${url}/v1/models`, {
        headers: { Authorization: `Bearer ${token.slice(0, -1)}x` },
      });
      assert.equal(wrongAuth.status, 401);

      const okRes = await fetch(`${url}/v1/models`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(okRes.status, 200);
    } finally {
      await gw.close();
      await upstream.close();
    }
    assert.equal(gw.stats().running, false);
  });

  it("serves GET /v1/models with deepseek-flash first and deepseek-v4-pro second", async () => {
    const upstream = await startMockUpstream((_req, res) => res.end());
    const gw = new DeepSeekGateway({ apiKey: "sk-test-1234", upstreamBaseUrl: upstream.url });
    try {
      const { url, token } = await gw.start();
      const res = await fetch(`${url}/v1/models`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.object, "list");
      assert.equal(body.data.length, 2);
      assert.equal(body.data[0].id, "deepseek-flash");
      assert.equal(body.data[0].context_window, 1_000_000);
      assert.equal(body.data[0].max_output_tokens, 384_000);
      assert.equal(body.data[1].id, "deepseek-v4-pro");
      assert.equal(body.data[1].context_window, 1_000_000);
      assert.equal(body.data[1].max_output_tokens, 384_000);
    } finally {
      await gw.close();
      await upstream.close();
    }
  });

  it("clamps max_completion_tokens for deepseek-flash and forwards clean JSON request", async () => {
    let seenBody = null;
    let seenAuth = null;
    const upstream = await startMockUpstream(async (req, res) => {
      seenAuth = req.headers.authorization;
      seenBody = await readJsonBody(req);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          id: "chatcmpl-1",
          model: "deepseek-flash",
          choices: [{ index: 0, message: { role: "assistant", content: "ok" } }],
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        }),
      );
    });
    const usages = [];
    const gw = new DeepSeekGateway({
      apiKey: "sk-upstream-secret-9999",
      upstreamBaseUrl: upstream.url,
      onUsage: (u) => usages.push(u),
    });
    try {
      const { url, token } = await gw.start();
      const res = await fetch(`${url}/v1/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          model: "deepseek-flash",
          max_completion_tokens: 500_000,
          reasoning_effort: "high",
          messages: [{ role: "user", content: "hello" }],
        }),
      });
      assert.equal(res.status, 200);
      assert.equal(seenAuth, "Bearer sk-upstream-secret-9999");
      assert.equal(seenBody.max_tokens, 384_000);
      assert.equal("max_completion_tokens" in seenBody, false);
      assert.equal(seenBody.reasoning_effort, "high");
      assert.deepEqual(usages, [{ model: "deepseek-flash", usage: { prompt_tokens: 10, completion_tokens: 5 } }]);
    } finally {
      await gw.close();
      await upstream.close();
    }
  });

  it("caches Turn 1 SSE reasoning_content under all emitted tool_calls[].id and replays on Turn 2 with the params of the caller", async () => {
    const receivedRequests = [];
    let turn = 0;
    const upstream = await startMockUpstream(async (req, res) => {
      const body = await readJsonBody(req);
      receivedRequests.push(body);
      turn += 1;
      if (turn === 1) {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        const events = [
          {
            id: "chatcmpl-t1",
            model: "deepseek-v4-pro",
            choices: [{ index: 0, delta: { reasoning_content: "First thought. " } }],
          },
          {
            id: "chatcmpl-t1",
            model: "deepseek-v4-pro",
            choices: [
              {
                index: 0,
                delta: {
                  reasoning_content: "Second thought.",
                  tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "a", arguments: "{}" } }],
                },
              },
            ],
          },
          {
            id: "chatcmpl-t1",
            model: "deepseek-v4-pro",
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [{ index: 1, id: "call_2", type: "function", function: { name: "b", arguments: "{}" } }],
                },
              },
            ],
            usage: { prompt_tokens: 100, completion_tokens: 40 },
          },
        ];
        for (const ev of events) {
          res.write(`data: ${JSON.stringify(ev)}\n\n`);
        }
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }

      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(
        `data: ${JSON.stringify({
          id: "chatcmpl-t2",
          model: "deepseek-v4-pro",
          choices: [{ index: 0, delta: { content: "Done!" } }],
        })}\n\n`,
      );
      res.write("data: [DONE]\n\n");
      res.end();
    });

    const usages = [];
    const gw = new DeepSeekGateway({
      apiKey: "sk-reasoner-secret",
      upstreamBaseUrl: upstream.url,
      onUsage: (u) => usages.push(u),
    });
    try {
      const { url, token } = await gw.start();
      const headers = {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      };

      const res1 = await fetch(`${url}/v1/chat/completions`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          model: "deepseek-v4-pro",
          stream: true,
          messages: [{ role: "user", content: "use two tools" }],
        }),
      });
      assert.equal(res1.status, 200);
      const sseText1 = await res1.text();
      assert.match(sseText1, /First thought\./);
      assert.match(sseText1, /\[DONE\]/);

      const res2 = await fetch(`${url}/v1/chat/completions`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          model: "deepseek-v4-pro",
          stream: true,
          temperature: 0.7,
          reasoning_effort: "high",
          messages: [
            { role: "user", content: "use two tools" },
            {
              role: "assistant",
              content: null,
              tool_calls: [{ id: "call_2", type: "function", function: { name: "b", arguments: "{}" } }],
            },
            { role: "tool", tool_call_id: "call_2", content: "ok" },
          ],
        }),
      });
      assert.equal(res2.status, 200);
      await res2.text();

      assert.equal(receivedRequests.length, 2);
      const turn2Req = receivedRequests[1];
      assert.equal(turn2Req.temperature, 0.7);
      assert.equal(turn2Req.reasoning_effort, "high");
      assert.equal(turn2Req.messages[1].reasoning_content, "First thought. Second thought.");

      const st = gw.stats();
      assert.equal(st.reasoningCacheHits, 1);
      assert.equal(st.reasoningCacheMisses, 0);
      assert.deepEqual(usages, [{ model: "deepseek-v4-pro", usage: { prompt_tokens: 100, completion_tokens: 40 } }]);
    } finally {
      await gw.close();
      await upstream.close();
    }
  });

  it("tracks reasoningCacheMisses without fabricating empty reasoning_content", async () => {
    let seenBody = null;
    const upstream = await startMockUpstream(async (req, res) => {
      seenBody = await readJsonBody(req);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id: "c", model: "deepseek-v4-pro", choices: [] }));
    });
    const gw = new DeepSeekGateway({ apiKey: "sk-miss-secret", upstreamBaseUrl: upstream.url });
    try {
      const { url, token } = await gw.start();
      const res = await fetch(`${url}/v1/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          model: "deepseek-v4-pro",
          messages: [
            {
              role: "assistant",
              content: null,
              tool_calls: [{ id: "call_unknown_1" }],
            },
          ],
        }),
      });
      assert.equal(res.status, 200);
      assert.equal("reasoning_content" in seenBody.messages[0], false);
      assert.equal(gw.stats().reasoningCacheMisses, 1);
      assert.equal(gw.stats().reasoningCacheHits, 0);
    } finally {
      await gw.close();
      await upstream.close();
    }
  });

  it("evicts LRU entries beyond maxReasoningEntries and expires entries after reasoningTtlMs", async () => {
    let seenBodies = [];
    const upstream = await startMockUpstream(async (req, res) => {
      const body = await readJsonBody(req);
      seenBodies.push(body);
      const id = body.messages[0]?.content;
      if (id === "seed-1" || id === "seed-2") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            id: "c",
            model: "deepseek-v4-pro",
            choices: [
              {
                index: 0,
                message: {
                  role: "assistant",
                  reasoning_content: `reason-${id}`,
                  tool_calls: [{ id: `tc-${id}` }],
                },
              },
            ],
          }),
        );
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id: "c", model: "deepseek-v4-pro", choices: [] }));
    });

    const gw = new DeepSeekGateway({
      apiKey: "sk-lru-secret",
      upstreamBaseUrl: upstream.url,
      maxReasoningEntries: 1,
      reasoningTtlMs: 40,
    });
    try {
      const { url, token } = await gw.start();
      const headers = { "Content-Type": "application/json", Authorization: `Bearer ${token}` };

      await fetch(`${url}/v1/chat/completions`, {
        method: "POST",
        headers,
        body: JSON.stringify({ model: "deepseek-v4-pro", messages: [{ role: "user", content: "seed-1" }] }),
      });
      await fetch(`${url}/v1/chat/completions`, {
        method: "POST",
        headers,
        body: JSON.stringify({ model: "deepseek-v4-pro", messages: [{ role: "user", content: "seed-2" }] }),
      });

      await fetch(`${url}/v1/chat/completions`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          model: "deepseek-v4-pro",
          messages: [{ role: "assistant", content: null, tool_calls: [{ id: "tc-seed-1" }] }],
        }),
      });
      assert.equal("reasoning_content" in seenBodies[2].messages[0], false);

      await new Promise((r) => setTimeout(r, 60));
      await fetch(`${url}/v1/chat/completions`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          model: "deepseek-v4-pro",
          messages: [{ role: "assistant", content: null, tool_calls: [{ id: "tc-seed-2" }] }],
        }),
      });
      assert.equal("reasoning_content" in seenBodies[3].messages[0], false);
    } finally {
      await gw.close();
      await upstream.close();
    }
  });

  it("redacts apiKey and gateway token from upstream errors and fetch failures", async () => {
    const apiKey = "sk-super-secret-deepseek-key";
    const upstream = await startMockUpstream((_req, res) => {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: `Invalid key ${apiKey}` } }));
    });
    const gw = new DeepSeekGateway({ apiKey, upstreamBaseUrl: upstream.url });
    try {
      const { url, token } = await gw.start();
      const res = await fetch(`${url}/v1/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ model: "deepseek-flash", messages: [{ role: "user", content: "hi" }] }),
      });
      assert.equal(res.status, 401);
      const text = await res.text();
      assert.equal(text.includes(apiKey), false);
      assert.equal(text.includes("***"), true);
    } finally {
      await gw.close();
      await upstream.close();
    }

    const gwFail = new DeepSeekGateway({
      apiKey,
      upstreamBaseUrl: "http://127.0.0.1:9",
      fetchImpl: async () => {
        throw new Error(`Connection refused with ${apiKey}`);
      },
    });
    try {
      const { url, token } = await gwFail.start();
      const res = await fetch(`${url}/v1/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ model: "deepseek-flash", messages: [{ role: "user", content: "hi" }] }),
      });
      assert.equal(res.status, 502);
      const text = await res.text();
      assert.equal(text.includes(apiKey), false);
      assert.equal(text.includes(token), false);
      assert.equal(text.includes("***"), true);
    } finally {
      await gwFail.close();
    }
  });

  it("uses a changed apiKey from the next upstream request on and keeps both keys redacted", async () => {
    const oldKey = ["sk", "old", "a1b2c3d4"].join("-");
    const newKey = ["sk", "new", "e5f6a7b8"].join("-");
    const seen = [];
    const gw = new DeepSeekGateway({
      apiKey: oldKey,
      fetchImpl: async (_url, init) => {
        seen.push(init.headers.Authorization);
        if (seen.length === 1) gw.setApiKey(` ${newKey} `);
        return new Response(`refused ${oldKey} ${newKey}`, { status: 400 });
      },
    });
    try {
      const { url, token } = await gw.start();
      const ask = async () => {
        const res = await fetch(`${url}/v1/chat/completions`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
          body: JSON.stringify({
            model: "deepseek-flash",
            tools: [{ type: "function", function: { name: "a" } }],
            messages: [{ role: "assistant", content: "no reasoning known" }],
          }),
        });
        return res.text();
      };
      assert.equal(await ask(), "refused *** ***");
      assert.deepEqual(seen, [`Bearer ${oldKey}`, `Bearer ${newKey}`]);
      assert.throws(() => gw.setApiKey("  "), /non-empty apiKey/);
      assert.equal(await ask(), "refused *** ***");
      assert.equal(seen[2], `Bearer ${newKey}`);
    } finally {
      await gw.close();
    }
  });

  it("returns 413 when request body exceeds 16 MiB", async () => {
    const upstream = await startMockUpstream((_req, res) => res.end());
    const gw = new DeepSeekGateway({ apiKey: "sk-limit-secret", upstreamBaseUrl: upstream.url });
    try {
      const { url, token } = await gw.start();
      const oversized = "a".repeat(16 * 1024 * 1024 + 1024);
      const res = await fetch(`${url}/v1/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: oversized,
      });
      assert.equal(res.status, 413);
    } finally {
      await gw.close();
      await upstream.close();
    }
  });

  it("streams SSE chunks live and aborts upstream fetch on client disconnect", async () => {
    let upstreamAborted = false;
    let firstChunkReceived = false;
    let resolveAborted;
    const abortedPromise = new Promise((resolve) => {
      resolveAborted = resolve;
    });

    const upstream = await startMockUpstream((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write('data: {"choices":[{"delta":{"content":"chunk1"}}]}\n\n');
    });

    const gw = new DeepSeekGateway({
      apiKey: "sk-stream-secret",
      upstreamBaseUrl: upstream.url,
      fetchImpl: (input, init) => {
        init.signal?.addEventListener("abort", () => {
          upstreamAborted = true;
          resolveAborted();
        });
        return fetch(input, init);
      },
    });
    try {
      const { url, token } = await gw.start();
      const clientAbort = new AbortController();
      const res = await fetch(`${url}/v1/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ model: "deepseek-flash", stream: true, messages: [{ role: "user", content: "go" }] }),
        signal: clientAbort.signal,
      });
      assert.equal(res.status, 200);
      const reader = res.body.getReader();
      const { value } = await reader.read();
      const chunkText = new TextDecoder().decode(value);
      assert.match(chunkText, /chunk1/);
      firstChunkReceived = true;

      clientAbort.abort();
      await Promise.race([
        abortedPromise,
        new Promise((_, reject) => setTimeout(() => reject(new Error("Upstream was not aborted")), 3000)),
      ]);
      assert.equal(firstChunkReceived, true);
      assert.equal(upstreamAborted, true);
    } finally {
      await gw.close();
      await upstream.close();
    }
  });

  it("handles 400 invalid JSON, 404 unknown route, 405 wrong method, and /v1 upstream base URL without duplicating /v1", async () => {
    let seenPath = null;
    const upstream = await startMockUpstream((req, res) => {
      seenPath = req.url;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id: "c", model: "deepseek-flash", choices: [] }));
    });
    const gw = new DeepSeekGateway({
      apiKey: "sk-route-secret",
      upstreamBaseUrl: `${upstream.url}/v1`,
    });
    try {
      const { url, token } = await gw.start();
      const auth = { Authorization: `Bearer ${token}` };

      const badJson = await fetch(`${url}/v1/chat/completions`, {
        method: "POST",
        headers: { ...auth, "Content-Type": "application/json" },
        body: "{bad-json",
      });
      assert.equal(badJson.status, 400);

      const notFound = await fetch(`${url}/v1/unknown`, { headers: auth });
      assert.equal(notFound.status, 404);

      const wrongMethod = await fetch(`${url}/v1/models`, { method: "POST", headers: auth });
      assert.equal(wrongMethod.status, 405);

      const ok = await fetch(`${url}/v1/chat/completions`, {
        method: "POST",
        headers: { ...auth, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "deepseek-flash", messages: [{ role: "user", content: "hi" }] }),
      });
      assert.equal(ok.status, 200);
      assert.equal(seenPath, "/v1/chat/completions");
    } finally {
      await gw.close();
      await upstream.close();
    }
  });

  it("binds to an explicit free port when port > 0 is provided", async () => {
    const probe = http.createServer();
    await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const freePort = probe.address().port;
    await new Promise((resolve) => probe.close(resolve));

    const gw = new DeepSeekGateway({ apiKey: "sk-port-test", port: freePort });
    try {
      const started = await gw.start();
      assert.equal(started.port, freePort);
      assert.equal(started.url, `http://127.0.0.1:${freePort}`);
      assert.equal(gw.port, freePort);
      assert.equal(gw.url, `http://127.0.0.1:${freePort}`);

      const res = await fetch(`http://127.0.0.1:${freePort}/v1/models`, {
        headers: { Authorization: `Bearer ${started.token}` },
      });
      assert.equal(res.status, 200);
    } finally {
      await gw.close();
    }
  });

  it("validates port synchronously in constructor and rejects invalid values", () => {
    const invalidPorts = [-1, 65536, 1.5, "8080", null, true, Infinity, Number.NaN];
    for (const invalid of invalidPorts) {
      assert.throws(
        () => new DeepSeekGateway({ apiKey: "sk-port-invalid", port: invalid }),
        new RegExp(`Invalid gateway port: ${String(invalid).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`),
      );
    }
  });

  it("rejects start() cleanly on EADDRINUSE without mutating gateway state", async () => {
    const blocker = http.createServer();
    await new Promise((resolve) => blocker.listen(0, "127.0.0.1", resolve));
    const occupiedPort = blocker.address().port;

    const gw = new DeepSeekGateway({ apiKey: "sk-port-busy", port: occupiedPort });
    try {
      await assert.rejects(
        () => gw.start(),
        (err) => err && err.code === "EADDRINUSE",
      );
      assert.equal(gw.port, null);
      assert.equal(gw.url, null);
      assert.equal(gw.stats().running, false);
    } finally {
      await gw.close();
      blocker.closeAllConnections?.();
      await new Promise((resolve) => blocker.close(resolve));
    }
  });
});

const TOOLS = [{ type: "function", function: { name: "read", parameters: { type: "object" } } }];
const FIRST_TURN = [{ role: "user", content: "go" }];

function answerJson(res, message) {
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(
    JSON.stringify({
      id: "c",
      model: "deepseek-flash",
      choices: [{ index: 0, message: { role: "assistant", ...message } }],
    }),
  );
}

function writeSseDeltas(res, deltas) {
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  for (const delta of deltas) {
    res.write(`data: ${JSON.stringify({ id: "c", model: "deepseek-flash", choices: [{ index: 0, delta }] })}\n\n`);
  }
}

function answerSse(res, deltas) {
  writeSseDeltas(res, deltas);
  res.end("data: [DONE]\n\n");
}

async function withGateway({ respond, options = {} }, run) {
  const seen = [];
  const upstream = await startMockUpstream(async (req, res) => {
    const body = await readJsonBody(req);
    seen.push(body);
    respond(res, body);
  });
  const gw = new DeepSeekGateway({ apiKey: "sk-reasoning-secret", upstreamBaseUrl: upstream.url, ...options });
  try {
    const { url, port, token } = await gw.start();
    const send = (body, signal = AbortSignal.timeout(5000)) =>
      fetch(`${url}/v1/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ model: "deepseek-flash", ...body }),
        signal,
      });
    const ask = async (body) => {
      const res = await send(body);
      assert.equal(res.status, 200);
      await res.text();
      return seen.at(-1);
    };
    await run({ gw, seen, port, token, send, ask });
  } finally {
    await gw.close();
    await upstream.close();
  }
}

describe("DeepSeekGateway end of a streamed answer", () => {
  it("fails the read of the client when the upstream breaks after the first piece", async () => {
    const respond = (res) => {
      writeSseDeltas(res, [{ content: "Half an ans" }]);
      setTimeout(() => res.destroy(), 50);
    };
    await withGateway({ respond }, async ({ send }) => {
      const res = await send({ stream: true, messages: FIRST_TURN });
      assert.equal(res.status, 200);
      await assert.rejects(res.text(), { name: "TypeError" });
    });
  });

  it("gives the client the whole answer when the upstream ends normally", async () => {
    const respond = (res) => answerSse(res, [{ content: "Half an ans" }, { content: "wer" }]);
    await withGateway({ respond }, async ({ send }) => {
      const res = await send({ stream: true, messages: FIRST_TURN });
      const text = await res.text();
      assert.match(text, /Half an ans[^]*wer/);
      assert.ok(text.endsWith("data: [DONE]\n\n"));
    });
  });
});

describe("DeepSeekGateway reasoning of every assistant message", () => {
  const answers = {
    streamed: (res) =>
      answerSse(res, [
        { role: "assistant", content: null, reasoning_content: "Think " },
        { reasoning_content: "hard." },
        { content: "The answer " },
        { content: "is 42.\n" },
      ]),
    JSON: (res) => answerJson(res, { reasoning_content: "Think hard.", content: "The answer is 42.\n" }),
  };
  const contents = {
    "a string": "The answer is 42.",
    "an array of parts": [
      { type: "text", text: "The answer " },
      { type: "text", text: "is 42." },
    ],
  };
  for (const [answerKind, respond] of Object.entries(answers)) {
    for (const [contentKind, content] of Object.entries(contents)) {
      it(`restores the reasoning of a ${answerKind} answer without tool calls when its content is ${contentKind}`, async () => {
        await withGateway({ respond }, async ({ gw, ask }) => {
          await ask({ tools: TOOLS, messages: FIRST_TURN });
          const seen = await ask({
            tools: TOOLS,
            reasoning_effort: "high",
            messages: [...FIRST_TURN, { role: "assistant", content }, { role: "user", content: "more" }],
          });
          assert.deepEqual(seen.messages[1], { role: "assistant", content, reasoning_content: "Think hard." });
          assert.equal("thinking" in seen, false);
          assert.equal(seen.reasoning_effort, "high");
          const stats = gw.stats();
          assert.equal(stats.reasoningCacheHits, 1);
          assert.equal(stats.reasoningCacheMisses, 0);
          assert.equal(JSON.stringify(stats).includes("Think"), false);
        });
      });
    }
  }

  it("restores the reasoning of a streamed answer whose characters are split between chunks", async () => {
    const delta = { reasoning_content: "Reflexão ✓", content: "Ação concluída 🚀" };
    const bytes = Buffer.from(`data: ${JSON.stringify({ choices: [{ index: 0, delta }] })}\n\ndata: [DONE]\n\n`);
    let turn = 0;
    const fetchImpl = (url, init) => {
      turn += 1;
      if (turn > 1) return fetch(url, init);
      const body = new ReadableStream({
        start(controller) {
          for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
          controller.close();
        },
      });
      return Promise.resolve(new Response(body, { headers: { "Content-Type": "text/event-stream" } }));
    };
    await withGateway({ respond: (res) => answerJson(res, { content: "ok" }), options: { fetchImpl } }, async ({ ask }) => {
      await ask({ stream: true, tools: TOOLS, messages: FIRST_TURN });
      const seen = await ask({ tools: TOOLS, messages: [{ role: "assistant", content: delta.content }] });
      assert.equal(seen.messages[0].reasoning_content, delta.reasoning_content);
    });
  });

  it("finds the reasoning by tool call id before the text", async () => {
    let turn = 0;
    const respond = (res) => {
      turn += 1;
      answerJson(res, {
        reasoning_content: `reason ${turn}`,
        content: "Reading.",
        tool_calls: [{ id: `call_${turn}`, type: "function", function: { name: "read", arguments: "{}" } }],
      });
    };
    await withGateway({ respond }, async ({ ask }) => {
      await ask({ tools: TOOLS, messages: FIRST_TURN });
      await ask({ tools: TOOLS, messages: FIRST_TURN });
      const seen = await ask({
        tools: TOOLS,
        messages: [
          { role: "assistant", content: "Reading.", tool_calls: [{ id: "call_1" }] },
          { role: "assistant", content: "Reading.", tool_calls: [{ id: "call_2" }] },
        ],
      });
      assert.deepEqual(
        seen.messages.map((message) => message.reasoning_content),
        ["reason 1", "reason 2"],
      );
    });
  });

  it("restores all 600 assistant messages of a long conversation", async () => {
    const respond = (res, body) => {
      const n = body.messages[0].content;
      answerJson(res, { reasoning_content: `reason ${n}`, content: `answer ${n}` });
    };
    await withGateway({ respond }, async ({ gw, ask }) => {
      const messages = [];
      for (let n = 0; n < 600; n += 1) {
        await ask({ messages: [{ role: "user", content: `${n}` }] });
        messages.push({ role: "assistant", content: `answer ${n}` });
      }
      const seen = await ask({ tools: TOOLS, messages });
      assert.deepEqual(
        seen.messages.map((message) => message.reasoning_content),
        messages.map((_, n) => `reason ${n}`),
      );
      assert.equal(gw.stats().reasoningCacheHits, 600);
    });
  });

  it("renews the time to live of an entry when it is read", async () => {
    const respond = (res, body) =>
      answerJson(
        res,
        body.messages[0].role === "user"
          ? { reasoning_content: "kept", tool_calls: [{ id: "call_ttl" }] }
          : { content: "ok" },
      );
    await withGateway({ respond, options: { reasoningTtlMs: 1000 } }, async ({ ask }) => {
      const readLater = async () => {
        await new Promise((resolve) => setTimeout(resolve, 600));
        const seen = await ask({ messages: [{ role: "assistant", content: null, tool_calls: [{ id: "call_ttl" }] }] });
        return seen.messages[0].reasoning_content;
      };
      await ask({ messages: FIRST_TURN });
      assert.equal(await readLater(), "kept");
      assert.equal(await readLater(), "kept");
    });
  });

  const unknownTurn = [{ role: "assistant", content: "from before the restart" }];
  const refuse = (res, text = "first refusal") => {
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { message: text } }));
  };

  it("sends an unknown message once and as it is when the upstream accepts it", async () => {
    await withGateway({ respond: (res) => answerJson(res, { content: "ok" }) }, async ({ gw, seen, ask }) => {
      const body = { model: "deepseek-flash", tools: TOOLS, reasoning_effort: "high", messages: unknownTurn };
      assert.deepEqual(await ask(body), body);
      assert.equal(seen.length, 1);
      assert.equal(gw.stats().reasoningCacheMisses, 1);
    });
  });

  for (const [kind, answer] of Object.entries({
    streamed: (res) => answerSse(res, [{ content: "second answer" }]),
    JSON: (res) => answerJson(res, { content: "second answer" }),
  })) {
    it(`retries without thinking after a 400 for an unknown message and gives the ${kind} second answer`, async () => {
      const respond = (res, body) => (body.thinking?.type === "disabled" ? answer(res) : refuse(res));
      await withGateway({ respond }, async ({ seen, send }) => {
        const body = {
          model: "deepseek-flash",
          tools: TOOLS,
          thinking: { type: "enabled" },
          reasoning_effort: "high",
          messages: unknownTurn,
        };
        const res = await send(body);
        assert.equal(res.status, 200);
        const text = await res.text();
        assert.match(text, /second answer/);
        assert.equal(text.includes("first refusal"), false);
        assert.deepEqual(seen, [
          body,
          { model: "deepseek-flash", tools: TOOLS, thinking: { type: "disabled" }, messages: unknownTurn },
        ]);
      });
    });
  }

  it("releases the body of the first 400 before the second request", async () => {
    const events = [];
    const fetchImpl = (url, init) => {
      if (events.length > 0) {
        events.push("second request");
        return fetch(url, init);
      }
      events.push("first request");
      const body = new ReadableStream({ cancel: () => void events.push("body released") });
      return Promise.resolve(new Response(body, { status: 400 }));
    };
    await withGateway({ respond: (res) => answerJson(res, { content: "ok" }), options: { fetchImpl } }, async ({ ask }) => {
      await ask({ tools: TOOLS, messages: unknownTurn });
      assert.deepEqual(events, ["first request", "body released", "second request"]);
    });
  });

  it("tries again when the body of the first 400 breaks off", async () => {
    let calls = 0;
    const fetchImpl = (url, init) => {
      calls += 1;
      if (calls > 1) return fetch(url, init);
      const body = new ReadableStream({ start: (controller) => controller.error(new Error("socket terminated")) });
      return Promise.resolve(new Response(body, { status: 400 }));
    };
    await withGateway({ respond: (res) => answerJson(res, { content: "ok" }), options: { fetchImpl } }, async ({ send }) => {
      const res = await send({ tools: TOOLS, messages: unknownTurn });
      assert.equal(res.status, 200);
      assert.equal(calls, 2);
    });
  });

  it("gives the second 400 to the client without a third request", async () => {
    const respond = (res, body) => refuse(res, body.thinking ? "second refusal" : "first refusal");
    await withGateway({ respond }, async ({ seen, send }) => {
      const res = await send({ tools: TOOLS, messages: unknownTurn });
      assert.equal(res.status, 400);
      assert.equal((await res.json()).error.message, "second refusal");
      assert.equal(seen.length, 2);
    });
  });

  for (const [kind, body] of Object.entries({
    "every message is known": {
      tools: TOOLS,
      messages: [{ role: "assistant", content: "known", reasoning_content: "" }],
    },
    "there are no tools": { messages: unknownTurn },
    "tools is empty": { tools: [], messages: unknownTurn },
    "the caller disabled thinking": { tools: TOOLS, thinking: { type: "disabled" }, messages: unknownTurn },
    "the caller sent the effort none": { tools: TOOLS, reasoning_effort: "none", messages: unknownTurn },
    "the model is not a DeepSeek model": { model: "unknown-model", tools: TOOLS, messages: unknownTurn },
  })) {
    it(`does not retry a 400 when ${kind}`, async () => {
      await withGateway({ respond: (res) => refuse(res) }, async ({ seen, send }) => {
        const res = await send(body);
        assert.equal(res.status, 400);
        assert.equal((await res.json()).error.message, "first refusal");
        assert.deepEqual(seen, [{ model: "deepseek-flash", ...body }]);
      });
    });
  }

  it("does not retry other upstream errors", async () => {
    const respond = (res) => {
      res.writeHead(422, { "Content-Type": "application/json" });
      res.end("{}");
    };
    await withGateway({ respond }, async ({ seen, send }) => {
      assert.equal((await send({ tools: TOOLS, messages: unknownTurn })).status, 422);
      assert.equal(seen.length, 1);
    });
  });

  it("sends no second request when the client left before the 400 arrived", async () => {
    const client = new AbortController();
    let calls = 0;
    let settled;
    const firstCall = new Promise((resolve) => {
      settled = resolve;
    });
    const fetchImpl = async (_url, { signal }) => {
      calls += 1;
      client.abort();
      if (!signal.aborted) {
        await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
      }
      setTimeout(settled, 50);
      return new Response("{}", { status: 400 });
    };
    await withGateway({ respond: (res) => refuse(res), options: { fetchImpl } }, async ({ send }) => {
      await assert.rejects(send({ tools: TOOLS, messages: unknownTurn }, client.signal), { name: "AbortError" });
      await firstCall;
      assert.equal(calls, 1);
    });
  });

  for (const [kind, finish] of [
    ["loses its connection", (res) => setTimeout(() => res.destroy(), 50)],
    ["ends without [DONE]", (res) => res.end()],
    ["has an error before [DONE]", (res) =>
      res.end(`data: ${JSON.stringify({ error: { code: 429, message: "slow down" }, choices: [] })}\n\ndata: [DONE]\n\n`)],
  ]) {
    it(`does not store the reasoning of a stream that ${kind}`, async () => {
      const toolCall = { index: 0, id: "call_cut", type: "function", function: { name: "read", arguments: "{}" } };
      let turn = 0;
      const respond = (res) => {
        turn += 1;
        if (turn > 1) {
          answerJson(res, { content: "ok" });
          return;
        }
        writeSseDeltas(res, [{ reasoning_content: "Half a thou" }, { content: "Partial", tool_calls: [toolCall] }]);
        finish(res);
      };
      await withGateway({ respond }, async ({ gw, ask, send }) => {
        const cut = await send({ stream: true, tools: TOOLS, messages: FIRST_TURN });
        await cut.text().catch(() => {});
        const seen = await ask({
          tools: TOOLS,
          messages: [{ role: "assistant", content: "Partial", tool_calls: [{ id: "call_cut" }] }],
        });
        assert.equal("reasoning_content" in seen.messages[0], false);
        assert.equal("thinking" in seen, false);
        assert.equal(gw.stats().reasoningCacheMisses, 1);
      });
    });
  }

  it("does not store the reasoning of an answer that is no stream and has an error", async () => {
    let turn = 0;
    const respond = (res) => {
      turn += 1;
      if (turn > 1) {
        answerJson(res, { content: "ok" });
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        error: { code: 429, message: "slow down" },
        choices: [{ index: 0, message: { role: "assistant", reasoning_content: "Half a thou", content: "Partial" } }],
      }));
    };
    await withGateway({ respond }, async ({ ask }) => {
      await ask({ tools: TOOLS, messages: FIRST_TURN });
      const seen = await ask({ tools: TOOLS, messages: [{ role: "assistant", content: "Partial" }] });
      assert.equal("reasoning_content" in seen.messages[0], false);
    });
  });

  it("stores a complete stream when the client leaves right after [DONE]", async () => {
    let turn = 0;
    const respond = (res) => {
      turn += 1;
      if (turn > 1) {
        answerJson(res, { content: "ok" });
        return;
      }
      writeSseDeltas(res, [{ reasoning_content: "whole" }, { content: "Complete" }]);
      res.write("data: [DONE]\n\n");
    };
    await withGateway({ respond }, async ({ ask, send }) => {
      const res = await send({ stream: true, tools: TOOLS, messages: FIRST_TURN });
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let text = "";
      while (!text.includes("[DONE]")) {
        const { done, value } = await reader.read();
        assert.equal(done, false);
        text += decoder.decode(value, { stream: true });
      }
      await reader.cancel();
      const seen = await ask({ tools: TOOLS, messages: [{ role: "assistant", content: "Complete" }] });
      assert.equal(seen.messages[0].reasoning_content, "whole");
    });
  });

  for (const [kind, respond] of Object.entries({
    streamed: (res) => answerSse(res, [{ content: "No thoughts", reasoning_content: null }]),
    JSON: (res) => answerJson(res, { content: "No thoughts" }),
  })) {
    it(`sends an empty reasoning back for a ${kind} answer that had none`, async () => {
      await withGateway({ respond }, async ({ ask }) => {
        await ask({ tools: TOOLS, messages: FIRST_TURN });
        const seen = await ask({ tools: TOOLS, messages: [{ role: "assistant", content: "No thoughts" }] });
        assert.equal(seen.messages[0].reasoning_content, "");
        assert.equal("thinking" in seen, false);
      });
    });
  }

  it("answers 400 to the target // and keeps serving", async () => {
    await withGateway({ respond: (res) => answerJson(res, { content: "ok" }) }, async ({ port, token, ask }) => {
      const answer = await new Promise((resolve, reject) => {
        const socket = net.connect(port, "127.0.0.1");
        let received = "";
        socket.setEncoding("utf8");
        socket.setTimeout(3000, () => socket.destroy(new Error("The gateway did not answer")));
        socket.on("data", (chunk) => {
          received += chunk;
        });
        socket.on("end", () => resolve(received));
        socket.on("error", reject);
        socket.write(
          `GET // HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${token}\r\nConnection: close\r\n\r\n`,
        );
      });
      assert.match(answer, /^HTTP\/1\.1 400 /);
      await ask({ messages: FIRST_TURN });
    });
  });

  it("answers 500 to an unexpected error and keeps serving", async () => {
    await withGateway({ respond: (res) => answerJson(res, { content: "ok" }) }, async ({ send, ask }) => {
      const res = await send({ max_tokens: { valueOf: 1, toString: 1 }, messages: FIRST_TURN });
      assert.equal(res.status, 500);
      assert.equal((await res.json()).error.type, "internal_error");
      await ask({ messages: FIRST_TURN });
    });
  });

  it("redacts the secrets from the message of an unexpected error", async (t) => {
    await withGateway({ respond: (res) => answerJson(res, { content: "ok" }) }, async ({ port, token }) => {
      const canParse = URL.canParse;
      t.mock.method(URL, "canParse", (target, base) => {
        if (target === "/unexpected") throw new Error(`failed with sk-reasoning-secret and ${token}`);
        return canParse.call(URL, target, base);
      });
      const res = await fetch(`http://127.0.0.1:${port}/unexpected`, { headers: { Authorization: `Bearer ${token}` } });
      assert.equal(res.status, 500);
      const { message } = (await res.json()).error;
      assert.match(message, /^failed with /);
      assert.equal(message.includes("sk-reasoning-secret"), false);
      assert.equal(message.includes(token), false);
    });
  });
});

const OTHER_SPEC = Object.freeze({
  id: "maker/other-model:fast",
  name: "Other",
  contextWindow: 200_000,
  maxOutputTokens: 32_000,
  efforts: ["low", "high"],
  defaultEffort: "low",
  prices: null,
});
const FLASH = providerOf("deepseek").builtinModels[0];

function makeStandIn(baseUrl, extra = {}) {
  return {
    id: "openrouter",
    label: "Stand-in",
    ready: true,
    baseUrl,
    chatPath: "/api/v1/chat/completions",
    headers: () => ({}),
    authHeaders: (key) => ({ Authorization: `Bearer ${key}` }),
    adaptRequest: (body, { effort }) => (effort === null ? body : { ...body, reasoning_effort: effort }),
    retryRequest: () => null,
    keepsReasoning: true,
    explainError: () => null,
    ...extra,
  };
}

async function withRoutes({ respond = (res) => answerJson(res, { content: "ok" }), standIn = {}, options = {} }, run) {
  const seen = { deepseek: [], openrouter: [] };
  const listen = (id) =>
    startMockUpstream(async (req, res) => {
      const body = await readJsonBody(req);
      seen[id].push({ url: req.url, headers: req.headers, body });
      respond(res, body, id);
    });
  const upstreams = { deepseek: await listen("deepseek"), openrouter: await listen("openrouter") };
  const other = makeStandIn(upstreams.openrouter.url, standIn);
  let gw;
  try {
    gw = new DeepSeekGateway({
      apiKey: "sk-main-secret-0000",
      upstreamBaseUrl: upstreams.deepseek.url,
      providerOf: (id) => (id === other.id ? other : providerOf(id)),
      ...options,
    });
    const { url } = await gw.start();
    const request = (token, path, init = {}) =>
      fetch(`${url}${path}`, {
        ...init,
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(5000),
      });
    const send = (token, body = {}) =>
      request(token, "/v1/chat/completions", {
        method: "POST",
        body: JSON.stringify({ model: "from-the-body", messages: FIRST_TURN, ...body }),
      });
    await run({
      gw,
      seen,
      send,
      models: (token) => request(token, "/v1/models"),
      addDeepSeek: (extra) =>
        gw.addRoute({ provider: "deepseek", spec: FLASH, effort: null, apiKey: "sk-deepseek-1111", ...extra }).token,
      addOther: (extra) =>
        gw.addRoute({ provider: "openrouter", spec: OTHER_SPEC, effort: null, apiKey: "sk-other-2222", ...extra }).token,
    });
  } finally {
    await gw?.close();
    await Promise.all(Object.values(upstreams).map((upstream) => upstream.close()));
  }
}

describe("DeepSeekGateway routes", () => {
  it("sends each request to the address of its provider with that key and the session headers", async () => {
    const standIn = { headers: ({ sessionId }) => ({ "X-Session": sessionId }) };
    await withRoutes({ standIn }, async ({ seen, send, addDeepSeek, addOther }) => {
      const [first, second] = [addDeepSeek(), addOther({ sessionId: "session-1" })];
      assert.notEqual(first, second);
      assert.equal((await send(first)).status, 200);
      assert.equal((await send(second)).status, 200);
      const sent = (id) => seen[id].map(({ url, headers }) => [url, headers.authorization, headers["x-session"]]);
      assert.deepEqual(sent("deepseek"), [["/v1/chat/completions", "Bearer sk-deepseek-1111", undefined]]);
      assert.deepEqual(sent("openrouter"), [["/api/v1/chat/completions", "Bearer sk-other-2222", "session-1"]]);
    });
  });

  it("sends the key in the authentication headers of the provider", async () => {
    await withRoutes({ standIn: { authHeaders: (key) => ({ "x-api-key": key }) } }, async ({ seen, send, addOther }) => {
      assert.equal((await send(addOther())).status, 200);
      const [{ headers }] = seen.openrouter;
      assert.deepEqual([headers["x-api-key"], headers.authorization], ["sk-other-2222", undefined]);
    });
  });

  it("lists only the model of the route, with the limits that are known", async () => {
    await withRoutes({}, async ({ models, addDeepSeek, addOther }) => {
      const list = async (token) => (await (await models(token)).json()).data;
      assert.deepEqual(await list(addOther()), [
        { id: OTHER_SPEC.id, object: "model", owned_by: "openrouter", context_window: 200_000, max_output_tokens: 32_000 },
      ]);
      assert.deepEqual((await list(addDeepSeek())).map((model) => model.id), ["deepseek-flash"]);
      const unknown = addOther({ spec: { ...OTHER_SPEC, contextWindow: null, maxOutputTokens: null } });
      assert.deepEqual(await list(unknown), [{ id: OTHER_SPEC.id, object: "model", owned_by: "openrouter" }]);
    });
  });

  it("sends the model of the route, whatever the body names", async () => {
    await withRoutes({}, async ({ seen, send, addDeepSeek, addOther }) => {
      await send(addDeepSeek(), { model: "deepseek-v4-pro" });
      await send(addOther(), { model: "deepseek-flash" });
      assert.equal(seen.deepseek[0]?.body.model, "deepseek-flash");
      assert.equal(seen.openrouter[0]?.body.model, OTHER_SPEC.id);
    });
  });

  for (const [kind, body, effort] of [
    ["a request with tools", { tools: TOOLS, max_completion_tokens: 1025 }, "high"],
    ["a request with tools and no limit", { tools: TOOLS }, "high"],
    ["a request with tools and an effort of its own", { tools: TOOLS, reasoning_effort: "low" }, "high"],
    ["a side call without tools", { reasoning_effort: "low" }, undefined],
    ["a side call with an empty list of tools", { tools: [], reasoning_effort: "low" }, undefined],
    ["a side call with a small limit", { tools: TOOLS, max_completion_tokens: 1024, reasoning_effort: "low" }, undefined],
  ]) {
    it(`sends ${effort ? "the effort of the route" : "no effort"} with ${kind}`, async () => {
      await withRoutes({}, async ({ seen, send, addDeepSeek, addOther }) => {
        await send(addDeepSeek({ effort: "high" }), body);
        await send(addOther({ effort: "high" }), body);
        const sent = [...seen.deepseek, ...seen.openrouter].map((request) => request.body.reasoning_effort);
        assert.deepEqual(sent, [effort, effort]);
      });
    });
  }

  it("sends no effort for a route without one, even if the body carries one", async () => {
    await withRoutes({}, async ({ seen, send, addDeepSeek, addOther }) => {
      for (const token of [addDeepSeek(), addOther()]) await send(token, { tools: TOOLS, reasoning_effort: "high" });
      const sent = [...seen.deepseek, ...seen.openrouter].map((request) => request.body.reasoning_effort);
      assert.deepEqual(sent, [undefined, undefined]);
    });
  });

  it("refuses a route with an unknown provider, without a key, or with an effort its model does not have", async () => {
    await withRoutes({}, async ({ addOther }) => {
      assert.throws(() => addOther({ provider: "nobody" }), /Unknown provider: nobody/);
      assert.throws(() => addOther({ apiKey: " " }), /non-empty apiKey/);
      assert.throws(() => addOther({ effort: "max" }), /maker\/other-model:fast has no effort "max"/);
      assert.throws(() => addOther({ effort: "low", spec: { ...OTHER_SPEC, efforts: null } }), /has no effort "low"/);
    });
  });

  it("refuses a route to a provider that is not ready", async () => {
    await withRoutes({ standIn: { ready: false } }, async ({ addOther }) => {
      assert.throws(() => addOther(), { name: "Error", message: "The provider Stand-in is not ready" });
    });
  });

  for (const [label, spec] of [["no spec", undefined], ["a null spec", null], ["a spec without an id", {}], ["a spec with a blank id", { id: " " }]]) {
    it(`refuses a route with ${label}`, async () => {
      await withRoutes({}, async ({ addOther }) => {
        for (const effort of [null, "high"]) {
          assert.throws(() => addOther({ spec, effort }), { name: "Error", message: "A route needs the spec of its model, with an id" });
        }
      });
    });
  }

  it("forgets its routes when it closes, and keeps their tokens and keys masked", async () => {
    let raw = "";
    const respond = (res) => {
      res.writeHead(400, { "Content-Type": "text/plain" });
      res.end(raw);
    };
    await withRoutes({ respond }, async ({ gw, addOther }) => {
      const old = addOther();
      raw = `refused ${old} sk-other-2222`;
      await gw.close();
      const { url } = await gw.start();
      const send = (token) =>
        fetch(`${url}/v1/chat/completions`, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}` },
          body: JSON.stringify({ messages: FIRST_TURN }),
          signal: AbortSignal.timeout(5000),
        });
      assert.equal((await send(old)).status, 401);
      assert.equal(await (await send(gw.token)).text(), "refused *** ***");
    });
  });

  it("answers 401 for a removed route and leaves the others alone", async () => {
    await withRoutes({}, async ({ gw, seen, send, models, addDeepSeek }) => {
      const [removed, kept] = [addDeepSeek(), addDeepSeek()];
      gw.removeRoute(removed);
      assert.equal((await send(removed)).status, 401);
      assert.equal((await models(removed)).status, 401);
      assert.equal(seen.deepseek.length, 0);
      assert.equal((await send(kept)).status, 200);
    });
  });

  it("masks the token of a removed route and every key once used in errors", async () => {
    const used = ["sk-other-2222", "sk-other-3333", "sk-other-4444", "sk-main-secret-0000"];
    const respond = (res) => {
      res.writeHead(400, { "Content-Type": "text/plain" });
      res.end(`refused ${used.join(" ")}`);
    };
    await withRoutes({ respond }, async ({ gw, send, addOther }) => {
      const removed = addOther();
      used.push(removed);
      gw.removeRoute(removed);
      const token = addOther({ apiKey: "sk-other-3333" });
      gw.setProviderKey("openrouter", "sk-other-4444");
      assert.equal(await (await send(token)).text(), "refused *** *** *** *** ***");
    });
  });

  it("changes the key of the running routes of one provider only", async () => {
    await withRoutes({}, async ({ gw, seen, send, addDeepSeek, addOther }) => {
      const [deepseek, first, second] = [addDeepSeek(), addOther(), addOther()];
      gw.setProviderKey("openrouter", " sk-other-3333 ");
      for (const token of [deepseek, first, second]) await send(token);
      const keys = (id) => seen[id].map(({ headers }) => headers.authorization);
      assert.deepEqual(keys("deepseek"), ["Bearer sk-deepseek-1111"]);
      assert.deepEqual(keys("openrouter"), ["Bearer sk-other-3333", "Bearer sk-other-3333"]);
      assert.throws(() => gw.setProviderKey("openrouter", ""), /non-empty apiKey/);
    });
  });

  it("never brings the reasoning of one route into another for the same short answer", async () => {
    let thought = 0;
    const respond = (res) => answerJson(res, { content: "ok", reasoning_content: `thought ${(thought += 1)}` });
    await withRoutes({ respond }, async ({ gw, seen, send, addDeepSeek }) => {
      const [first, second, silent] = [addDeepSeek(), addDeepSeek(), addDeepSeek()];
      await send(first);
      await send(second);
      const messages = [...FIRST_TURN, { role: "assistant", content: "ok" }, { role: "user", content: "more" }];
      for (const token of [first, second, silent]) await send(token, { messages });
      assert.deepEqual(
        seen.deepseek.slice(2).map(({ body }) => body.messages[1].reasoning_content),
        ["thought 1", "thought 2", undefined],
      );
      gw.removeRoute(first);
      const { reasoningCacheHits, reasoningCacheMisses } = gw.stats();
      assert.deepEqual([reasoningCacheHits, reasoningCacheMisses], [2, 1]);
    });
  });

  it("gives no reasoning cache to a provider that does not keep reasoning", async () => {
    const caches = [];
    const standIn = {
      keepsReasoning: false,
      adaptRequest: (body, { reasoning }) => {
        caches.push(reasoning);
        return body;
      },
    };
    const respond = (res) => answerJson(res, { content: "ok", reasoning_content: "thought" });
    await withRoutes({ respond, standIn }, async ({ gw, send, addOther }) => {
      assert.equal((await send(addOther())).status, 200);
      assert.deepEqual(caches, [null]);
      assert.equal(gw.stats().reasoningCacheSize, 0);
    });
  });

  it("gives an upstream error for a redirect and sends nothing to the second address", async () => {
    let reached = 0;
    const second = await startMockUpstream((_req, res) => {
      reached += 1;
      res.end("{}");
    });
    try {
      const respond = (res) => {
        res.writeHead(302, { Location: `${second.url}/elsewhere` });
        res.end();
      };
      await withRoutes({ respond }, async ({ gw, send, addDeepSeek, addOther }) => {
        for (const token of [gw.token, addDeepSeek(), addOther()]) {
          const res = await send(token);
          assert.equal(res.status, 502);
          assert.equal((await res.json()).error.type, "upstream_error");
        }
        assert.equal(reached, 0);
      });
    } finally {
      await second.close();
    }
  });

  it("leaves max_completion_tokens to the provider: DeepSeek gets max_tokens, the other gets it as it is", async () => {
    await withRoutes({}, async ({ seen, send, addDeepSeek, addOther }) => {
      for (const token of [addDeepSeek(), addOther()]) await send(token, { max_completion_tokens: 500_000 });
      const limits = ([request]) => [request?.body.max_tokens, request?.body.max_completion_tokens];
      assert.deepEqual(limits(seen.deepseek), [384_000, undefined]);
      assert.deepEqual(limits(seen.openrouter), [undefined, 500_000]);
    });
  });

  it("asks the provider for the second try after a refusal", async () => {
    const respond = (res, body) => {
      if (body.again) return answerJson(res, { content: "second answer" });
      res.writeHead(409, { "Content-Type": "application/json" });
      res.end("{}");
    };
    const standIn = { retryRequest: (body, { status }) => (status === 409 ? { ...body, again: true } : null) };
    await withRoutes({ respond, standIn }, async ({ seen, send, addOther }) => {
      const res = await send(addOther());
      assert.equal(res.status, 200);
      assert.match(await res.text(), /second answer/);
      assert.equal(seen.openrouter.length, 2);
    });
  });

  it("gives agy the sentence of explainError with the status of the provider, and other errors as they are", async () => {
    const respond = (res, body, id) => {
      res.writeHead(id === "deepseek" ? 402 : 418, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "raw text for account acc-77" } }));
    };
    await withRoutes({ respond }, async ({ send, addDeepSeek, addOther }) => {
      const known = await send(addDeepSeek());
      assert.equal(known.status, 402);
      assert.deepEqual(await known.json(), {
        error: { message: "The DeepSeek account has no balance; add credit to it.", type: "upstream_error" },
      });
      const unknown = await send(addOther());
      assert.equal(unknown.status, 418);
      assert.equal((await unknown.json()).error.message, "raw text for account acc-77");
    });
  });

  it("starts without a key of its own and then serves the routes only", async () => {
    const seenKeys = [];
    const fetchImpl = async (_url, init) => {
      seenKeys.push(init.headers.Authorization);
      return new Response("{}", { headers: { "Content-Type": "application/json" } });
    };
    await withRoutes({ options: { apiKey: undefined, fetchImpl } }, async ({ gw, send, addDeepSeek }) => {
      assert.equal((await send(gw.token)).status, 401);
      assert.equal((await send(addDeepSeek())).status, 200);
      gw.setApiKey("sk-main-late-5555");
      assert.equal((await send(gw.token)).status, 200);
      assert.deepEqual(seenKeys, ["Bearer sk-deepseek-1111", "Bearer sk-main-late-5555"]);
    });
  });
});

describe("DeepSeekGateway errors inside an answer of 200", () => {
  const RATE_SENTENCE = "Too many requests; wait and try again.";
  const failure = (code) => ({
    id: "c",
    error: { code, message: "raw sk-other-2222 for acc-77", metadata: { raw: "acc-77" } },
    metadata: { workspace: "acc-77" },
    choices: [{ index: 0, delta: { content: "" }, finish_reason: "error", error: { code, message: "for acc-77" } }],
  });
  const standIn = {
    explainError: ({ status, json }) => (status === 429 && json?.error ? RATE_SENTENCE : null),
  };
  const dataLines = (text) =>
    text.split("\n").filter((line) => line.startsWith("data: {")).map((line) => JSON.parse(line.slice(6)));

  for (const [ending, tail] of [["a complete last line", "\n\ndata: [DONE]\n\n"], ["a last line without its end", ""]]) {
    for (const [code, shown] of [[500, "raw *** for acc-77"], [429, RATE_SENTENCE]]) {
      it(`shows "${shown}" for the code ${code} in a stream with ${ending}`, async () => {
        const respond = (res) => {
          writeSseDeltas(res, [{ content: "Ação ✓" }]);
          const line = Buffer.from(`data: ${JSON.stringify(failure(code))}${tail}`);
          const cut = line.indexOf("2222");
          res.write(line.subarray(0, cut));
          setTimeout(() => res.end(line.subarray(cut)), 30);
        };
        await withRoutes({ respond, standIn }, async ({ send, addOther }) => {
          const res = await send(addOther(), { stream: true });
          assert.equal(res.status, 200);
          const text = await res.text();
          const [answer, error] = dataLines(text);
          assert.equal(answer.choices[0].delta.content, "Ação ✓");
          assert.deepEqual([error.error.code, error.error.message], [code, shown]);
          assert.equal(error.choices[0].finish_reason, "error");
          assert.equal(text.includes("sk-other-2222"), false);
          assert.equal(text.includes("acc-77"), code !== 429);
          assert.equal(text.endsWith(tail), true);
        });
      });
    }
  }

  it("adds no choices to an error that came without them", async () => {
    const respond = (res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { code: 429, message: "for acc-77" } }));
    };
    await withRoutes({ respond, standIn }, async ({ send, addOther }) => {
      assert.deepEqual(await (await send(addOther())).json(), { error: { code: 429, message: RATE_SENTENCE } });
    });
  });

  it("does the same for an answer that is no stream", async () => {
    const respond = (res, body) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(failure(body.code)));
    };
    await withRoutes({ respond, standIn }, async ({ send, addOther }) => {
      const token = addOther();
      for (const [code, shown] of [[500, "raw *** for acc-77"], [429, RATE_SENTENCE]]) {
        const text = await (await send(token, { code })).text();
        const answer = JSON.parse(text);
        assert.deepEqual([answer.id, answer.error.message, answer.choices.length], ["c", shown, 1]);
        assert.equal(text.includes("acc-77"), code !== 429);
      }
    });
  });
});

describe("DeepSeekGateway usage of a route", () => {
  const REPORTED = { prompt_tokens: 100, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 30 } };
  const READ = { inputTokens: 70, cachedReadTokens: 30, cacheWriteTokens: 0, outputTokens: 20 };
  const answerUsage = (usage) => (res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content: "ok" } }], usage }));
  };
  const usageLine = (usage) => `data: ${JSON.stringify({ choices: [], usage })}\n\n`;
  const answerStream = (...usages) => (res) => {
    writeSseDeltas(res, [{ content: "ok" }]);
    res.end(`${usages.map(usageLine).join("")}data: [DONE]\n\n`);
  };
  const withReports = (setup, run) =>
    withRoutes(setup, (tools) => {
      const reports = [];
      return run({ ...tools, reports, onUsage: (report) => reports.push(report) });
    });

  for (const [label, usage, expected] of [
    ["the cached tokens of prompt_tokens_details", REPORTED, READ],
    ["the cached tokens of prompt_cache_hit_tokens", { prompt_tokens: 100, completion_tokens: 20, prompt_cache_hit_tokens: 30 }, READ],
    ["no cached tokens", { prompt_tokens: 100, completion_tokens: 20 }, { ...READ, inputTokens: 100, cachedReadTokens: 0 }],
    [
      "more cached tokens than prompt tokens",
      { prompt_tokens: 10, completion_tokens: 20, prompt_cache_hit_tokens: 30 },
      { ...READ, inputTokens: 0 },
    ],
    ["a usage object without numbers", { prompt_tokens: null, completion_tokens: "20" }, null],
    ["an empty usage object", {}, null],
    ["no usage", undefined, null],
  ]) {
    for (const [kind, respond] of [["a JSON answer", answerUsage(usage)], ["a stream", answerStream(usage)]]) {
      it(`reports ${label} of ${kind} once`, async () => {
        await withReports({ respond }, async ({ send, addOther, reports, onUsage }) => {
          await (await send(addOther({ onUsage }))).text();
          assert.deepEqual(reports, [{ usage: expected }]);
        });
      });
    }
  }

  it("reports the last usage of a stream that gives it several times", async () => {
    const respond = answerStream({ prompt_tokens: 100, completion_tokens: 1 }, REPORTED, {});
    await withReports({ respond }, async ({ send, addOther, reports, onUsage }) => {
      await (await send(addOther({ onUsage }))).text();
      assert.deepEqual(reports, [{ usage: READ }]);
    });
  });

  it("reports the usage of a stream before the client can see [DONE]", async () => {
    let end;
    const respond = (res) => {
      writeSseDeltas(res, [{ content: "ok" }]);
      res.write(`${usageLine(REPORTED)}data: [DONE]\n\n`);
      end = () => res.end();
    };
    await withReports({ respond }, async ({ send, addOther, reports, onUsage }) => {
      const res = await send(addOther({ onUsage }));
      const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
      let text = "";
      while (!text.includes("[DONE]")) text += (await reader.read()).value;
      assert.deepEqual(reports, [{ usage: READ }]);
      end();
      while (!(await reader.read()).done);
      assert.equal(reports.length, 1);
    });
  });

  for (const [label, line, expected] of [
    ["before its usage", ": waiting\n\n", null],
    ["after its usage", usageLine(REPORTED), READ],
  ]) {
    it(`reports a stream that is cut ${label} once`, async () => {
      const respond = (res) => {
        writeSseDeltas(res, [{ content: "Half" }]);
        res.write(line);
        setTimeout(() => res.destroy(), 50);
      };
      await withReports({ respond }, async ({ send, addOther, reports, onUsage }) => {
        const res = await send(addOther({ onUsage }));
        await assert.rejects(res.text(), { name: "TypeError" });
        assert.deepEqual(reports, [{ usage: expected }]);
      });
    });
  }

  it("reports a JSON answer that is cut as an answer without usage", async () => {
    const respond = (res) => {
      res.writeHead(200, { "Content-Type": "application/json", "Content-Length": 500 });
      res.write('{"usage":');
      setTimeout(() => res.destroy(), 50);
    };
    await withReports({ respond }, async ({ send, addOther, reports, onUsage }) => {
      assert.equal((await send(addOther({ onUsage }))).status, 502);
      assert.deepEqual(reports, [{ usage: null }]);
    });
  });

  it("reports nothing for an error status", async () => {
    const respond = (res) => {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "broken" }, usage: REPORTED }));
    };
    await withReports({ respond }, async ({ send, addOther, reports, onUsage }) => {
      assert.equal((await send(addOther({ onUsage }))).status, 500);
      assert.deepEqual(reports, []);
    });
  });

  it("reports once when DeepSeek is asked a second time", async () => {
    const respond = (res, body) => {
      if (body.thinking?.type === "disabled") return answerUsage(REPORTED)(res);
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end("{}");
    };
    await withReports({ respond }, async ({ seen, send, addDeepSeek, reports, onUsage }) => {
      const messages = [...FIRST_TURN, { role: "assistant", content: "unknown" }, { role: "user", content: "more" }];
      const res = await send(addDeepSeek({ onUsage }), { tools: TOOLS, messages });
      assert.equal(res.status, 200);
      assert.equal(seen.deepseek.length, 2);
      assert.deepEqual(reports, [{ usage: READ }]);
    });
  });

  for (const [kind, respond] of [["a JSON answer", answerUsage(REPORTED)], ["a stream", answerStream(REPORTED)]]) {
    it(`gives ${kind} whole when the callback of the route fails`, async () => {
      let calls = 0;
      const onUsage = () => {
        calls += 1;
        throw new Error("callback failed");
      };
      await withRoutes({ respond }, async ({ send, addOther }) => {
        const res = await send(addOther({ onUsage }));
        assert.equal(res.status, 200);
        assert.match(await res.text(), /ok/);
        assert.equal(calls, 1);
      });
    });
  }

  it("tells each route only about its own answers, and the gateway about all of them as before", async () => {
    const all = [];
    const options = { onUsage: (report) => all.push(report) };
    await withReports({ respond: answerUsage(REPORTED), options }, async ({ send, addDeepSeek, addOther, reports, onUsage }) => {
      for (const token of [addDeepSeek({ onUsage }), addOther()]) await send(token);
      assert.deepEqual(reports, [{ usage: READ }]);
      assert.deepEqual(all, ["deepseek-flash", OTHER_SPEC.id].map((model) => ({ model, usage: REPORTED })));
    });
  });
});

describe("DeepSeekGateway routes of the messages format", () => {
  const CLAUDE = Object.freeze({ ...OTHER_SPEC, id: "claude-test", format: "messages" });
  const NEXT = { role: "user", content: "more" };
  const USAGE = { input_tokens: 10, cache_read_input_tokens: 30, cache_creation_input_tokens: 5, output_tokens: 20 };
  const READ = { inputTokens: 10, cachedReadTokens: 30, cacheWriteTokens: 5, outputTokens: 20 };
  const CHAT_USAGE = {
    prompt_tokens: 45,
    prompt_tokens_details: { cached_tokens: 30 },
    completion_tokens: 20,
    total_tokens: 65,
  };
  const REJECTED = { type: "error", error: { type: "invalid_request_error", message: "The provider rejected this request" } };

  const thinking = (name) => ({ type: "thinking", thinking: `about ${name}`, signature: `sig-${name}` });
  const toolUse = (id) => ({ type: "tool_use", id, name: "read", input: { path: "Ação ✓" } });
  const calls = (id) => ({
    role: "assistant",
    content: "",
    tool_calls: [{ id, type: "function", function: { name: "read", arguments: '{"path":"Ação ✓"}' } }],
  });
  const result = (id) => ({ role: "tool", tool_call_id: id, content: "file text" });

  const event = (data) => `event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`;
  const deltasOf = (block) =>
    ({
      thinking: [
        { type: "thinking_delta", thinking: block.thinking },
        { type: "signature_delta", signature: block.signature },
      ],
      text: [{ type: "text_delta", text: block.text }],
      tool_use: [{ type: "input_json_delta", partial_json: JSON.stringify(block.input) }],
    })[block.type];
  const emptyBlock = ({ type, id, name }) =>
    ({ thinking: { type, thinking: "", signature: "" }, text: { type, text: "" }, tool_use: { type, id, name, input: {} } })[type];
  const startOf = (blocks) =>
    [
      { type: "message_start", message: { id: "msg_1", model: "claude-test", usage: { ...USAGE, output_tokens: 1 } } },
      ...blocks.flatMap((block, index) => [
        { type: "content_block_start", index, content_block: emptyBlock(block) },
        ...deltasOf(block).map((delta) => ({ type: "content_block_delta", index, delta })),
        { type: "content_block_stop", index },
      ]),
    ].map(event).join("");
  const stopReason = (blocks) => (blocks.some(({ type }) => type === "tool_use") ? "tool_use" : "end_turn");
  const endOf = (blocks) =>
    [{ type: "message_delta", delta: { stop_reason: stopReason(blocks) }, usage: USAGE }, { type: "message_stop" }].map(event).join("");
  const openStream = (res) => res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
  const answerStream = (res, blocks) => {
    openStream(res);
    res.end(startOf(blocks) + endOf(blocks));
  };
  const answerWith = (res, status, json) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(json));
  };
  const answerBlocks = (res, blocks) =>
    answerWith(res, 200, { id: "msg_1", model: "claude-test", content: blocks, stop_reason: stopReason(blocks), usage: USAGE });
  const answerAny = (res, body, blocks) => (body.stream ? answerStream : answerBlocks)(res, blocks);
  const hasThinking = (body) => body.messages.some(({ content }) => content.some(({ type }) => type === "thinking"));
  const chunksOf = (text) =>
    text.split("\n").filter((line) => line.startsWith("data: {")).map((line) => JSON.parse(line.slice(6)));

  const withClaude = ({ respond, standIn, options }, run) =>
    withRoutes({ respond, options, standIn: { messagesPath: "/api/v1/messages", ...standIn } }, (tools) => {
      const reports = [];
      const onUsage = (report) => reports.push(report);
      return run({ ...tools, reports, sent: tools.seen.openrouter, addClaude: (extra) => tools.addOther({ spec: CLAUDE, onUsage, ...extra }) });
    });

  it("sends the key, the version and the session to the messages address", async () => {
    const standIn = { headers: ({ sessionId }) => ({ "X-Session": sessionId }) };
    const respond = (res) => answerBlocks(res, [{ type: "text", text: "ok" }]);
    await withClaude({ respond, standIn }, async ({ sent, send, addClaude }) => {
      assert.equal((await send(addClaude({ sessionId: "session-1" }))).status, 200);
      const [{ url, headers, body }] = sent;
      assert.equal(url, "/api/v1/messages");
      assert.deepEqual(
        [headers.authorization, headers["anthropic-version"], headers["x-session"], headers["x-api-key"]],
        ["Bearer sk-other-2222", "2026-10-21", "session-1", undefined],
      );
      assert.equal(body.model, "claude-test");
      assert.deepEqual(body.messages[0].content.map(({ type, text }) => [type, text]), [["text", "go"]]);
    });
  });

  for (const [label, effort, body, expected] of [
    ["the effort of the route", "high", { tools: TOOLS, reasoning_effort: "low" }, { effort: "high" }],
    ["no effort for a route without one", null, { tools: TOOLS, reasoning_effort: "high" }, undefined],
    ["the lowest effort with a call without tools", "high", {}, { effort: "low" }],
    ["the lowest effort with a call of a small limit", "high", { tools: TOOLS, max_completion_tokens: 1024 }, { effort: "low" }],
  ]) {
    it(`sends ${label}`, async () => {
      const respond = (res) => answerBlocks(res, [{ type: "text", text: "ok" }]);
      await withClaude({ respond }, async ({ sent, send, addClaude }) => {
        await send(addClaude({ effort }), body);
        assert.deepEqual(sent[0].body.output_config, expected);
        assert.equal("reasoning_effort" in sent[0].body, false);
      });
    });
  }

  for (const stream of [true, false]) {
    it(`sends the blocks of ${stream ? "a stream" : "a JSON answer"} back with the results of the tools, whatever keepsReasoning says`, async () => {
      const blocks = [thinking("a"), toolUse("call_a")];
      const respond = (res, body) => answerAny(res, body, blocks);
      await withClaude({ respond, standIn: { keepsReasoning: false } }, async ({ sent, send, addClaude }) => {
        const token = addClaude();
        const first = await send(token, { stream, tools: TOOLS });
        assert.match(first.headers.get("content-type"), stream ? /^text\/event-stream/ : /^application\/json/);
        const text = await first.text();
        assert.match(text, /"tool_calls"/);
        assert.equal(text.endsWith("data: [DONE]\n\n"), stream);
        await (await send(token, { stream, tools: TOOLS, messages: [...FIRST_TURN, calls("call_a"), result("call_a")] })).text();
        const [, assistant, results] = sent[1].body.messages;
        assert.deepEqual(assistant, { role: "assistant", content: blocks });
        assert.deepEqual([results.role, results.content[0].tool_use_id], ["user", "call_a"]);
      });
    });
  }

  it("keeps the characters of a stream that comes byte by byte", async () => {
    const respond = async (res) => {
      openStream(res);
      const blocks = [{ type: "text", text: "Ação ✓ 😀" }];
      res.write(startOf([]));
      const bytes = Buffer.from(startOf(blocks).slice(startOf([]).length) + endOf(blocks));
      for (const byte of bytes) {
        res.write(Buffer.from([byte]));
        await new Promise(setImmediate);
      }
      res.end();
    };
    await withClaude({ respond }, async ({ send, addClaude }) => {
      const chunks = chunksOf(await (await send(addClaude(), { stream: true })).text());
      assert.equal(chunks.map(({ choices }) => choices[0]?.delta.content ?? "").join(""), "Ação ✓ 😀");
    });
  });

  it("does not bring the blocks of one route into another", async () => {
    const respond = (res, body) => answerAny(res, body, [thinking("a"), { type: "text", text: "ok" }]);
    await withClaude({ respond }, async ({ sent, send, addClaude }) => {
      const [first, second] = [addClaude(), addClaude()];
      await send(first);
      const messages = [...FIRST_TURN, { role: "assistant", content: "ok" }, NEXT];
      for (const token of [first, second]) await send(token, { messages });
      assert.deepEqual(sent.slice(1).map(({ body }) => hasThinking(body)), [true, false]);
    });
  });

  it("asks once more without thinking after a 400, then sends only the blocks of newer answers", async () => {
    const answers = [
      [thinking("a"), toolUse("call_a")],
      REJECTED,
      [thinking("b"), toolUse("call_b")],
      [{ type: "text", text: "ok" }],
    ];
    const respond = (res, body) => {
      const answer = answers.shift();
      if (Array.isArray(answer)) return answerAny(res, body, answer);
      answerWith(res, 400, answer);
    };
    const all = [];
    const options = { onUsage: (report) => all.push(report) };
    await withClaude({ respond, options }, async ({ sent, send, addClaude, reports }) => {
      const token = addClaude();
      const messages = [...FIRST_TURN];
      for (const id of ["call_a", "call_b", null]) {
        const res = await send(token, { stream: true, tools: TOOLS, messages });
        assert.equal(res.status, 200);
        await res.text();
        messages.push(calls(id), result(id));
      }
      assert.deepEqual(sent.map(({ body }) => hasThinking(body)), [false, true, false, true]);
      const [, old, , newer] = sent[3].body.messages;
      assert.deepEqual(old.content, [toolUse("call_a")]);
      assert.deepEqual(newer.content, [thinking("b"), toolUse("call_b")]);
      assert.deepEqual(reports, Array(3).fill({ usage: READ }));
      assert.deepEqual(all, Array(3).fill({ model: "claude-test", usage: CHAT_USAGE }));
    });
  });

  it("gives the second 400 as it is, without a third request", async () => {
    const respond = (res, body) =>
      body.messages.length === 1 ? answerBlocks(res, [thinking("a"), toolUse("call_a")]) : answerWith(res, 400, REJECTED);
    await withClaude({ respond }, async ({ sent, send, addClaude, reports }) => {
      const token = addClaude();
      await send(token, { tools: TOOLS });
      const res = await send(token, { tools: TOOLS, messages: [...FIRST_TURN, calls("call_a"), result("call_a")] });
      assert.equal(res.status, 400);
      assert.deepEqual(await res.json(), REJECTED);
      assert.equal(sent.length, 3);
      assert.equal(reports.length, 1);
    });
  });

  for (const [label, status, message, expected] of [
    ["a 400 without old blocks as it is", 400, "Invalid option", { type: "error", error: { type: "invalid_request_error", message: "Invalid option" } }],
    ["a known 400 explained", 400, "known", { error: { message: "Do something else.", type: "upstream_error" } }],
    ["another status as it is and masked", 500, "raw sk-other-2222", { type: "error", error: { type: "invalid_request_error", message: "raw ***" } }],
  ]) {
    it(`gives ${label}, after one request`, async () => {
      const respond = (res) => answerWith(res, status, { type: "error", error: { type: "invalid_request_error", message } });
      const standIn = { explainError: ({ json }) => (json?.error?.message === "known" ? "Do something else." : null) };
      await withClaude({ respond, standIn }, async ({ sent, send, addClaude, reports }) => {
        const res = await send(addClaude(), { tools: TOOLS });
        assert.equal(res.status, status);
        assert.deepEqual(await res.json(), expected);
        assert.equal(sent.length, 1);
        assert.deepEqual(reports, []);
      });
    });
  }

  for (const stream of [true, false]) {
    for (const [type, shown] of [["overloaded_error", "raw *** for acc-77"], ["rate_limit_error", "Wait and try again."]]) {
      it(`shows "${shown}" for the error ${type} inside ${stream ? "a stream" : "a JSON answer"}`, async () => {
        const failure = { type: "error", error: { type, message: "raw sk-other-2222 for acc-77" } };
        const respond = (res) => {
          if (!stream) return answerWith(res, 200, failure);
          openStream(res);
          res.end(startOf([{ type: "text", text: "Half" }]) + event(failure));
        };
        const standIn = { explainError: ({ json }) => (json?.error?.code === "rate_limit_error" ? "Wait and try again." : null) };
        await withClaude({ respond, standIn }, async ({ send, addClaude, reports }) => {
          const text = await (await send(addClaude(), { stream })).text();
          const answer = stream ? chunksOf(text).at(-1) : JSON.parse(text);
          assert.deepEqual(answer, { error: { code: type, message: shown } });
          assert.equal(text.endsWith("data: [DONE]\n\n"), stream);
          assert.deepEqual(reports, [{ usage: null }]);
        });
      });
    }
  }

  it("gives an error for a stream that ends in the middle", async () => {
    const respond = (res) => {
      openStream(res);
      res.end(startOf([{ type: "text", text: "Half" }]));
    };
    await withClaude({ respond }, async ({ send, addClaude, reports }) => {
      const text = await (await send(addClaude(), { stream: true })).text();
      assert.equal(chunksOf(text).at(-1)?.error?.code, "incomplete_answer");
      assert.ok(text.endsWith("data: [DONE]\n\n"));
      assert.deepEqual(reports, [{ usage: null }]);
    });
  });

  it("fails the read of agy when the connection of a stream breaks", async () => {
    const respond = (res) => {
      openStream(res);
      res.write(startOf([{ type: "text", text: "Half" }]));
      setTimeout(() => res.destroy(), 50);
    };
    await withClaude({ respond }, async ({ send, addClaude, reports }) => {
      const res = await send(addClaude(), { stream: true });
      await assert.rejects(res.text(), { name: "TypeError" });
      assert.deepEqual(reports, [{ usage: null }]);
    });
  });

  it("ends a complete answer, reports it and closes a call that the provider leaves open", async () => {
    let isClosed = false;
    const respond = (res) => {
      res.on("close", () => {
        isClosed = true;
      });
      openStream(res);
      const blocks = [{ type: "text", text: "ok" }];
      res.write(startOf(blocks) + endOf(blocks));
    };
    await withClaude({ respond }, async ({ send, addClaude, reports }) => {
      const text = await (await send(addClaude(), { stream: true })).text();
      assert.ok(text.endsWith("data: [DONE]\n\n"));
      assert.deepEqual(chunksOf(text).at(-1).usage, CHAT_USAGE);
      assert.deepEqual(reports, [{ usage: READ }]);
      for (let tries = 0; tries < 100 && !isClosed; tries += 1) await new Promise((resolve) => setTimeout(resolve, 20));
      assert.ok(isClosed, "the call to the provider stayed open");
    });
  });

  it("stops the call to the provider when agy leaves, and reports once without usage", { timeout: 10_000 }, async () => {
    let markClosed;
    const closed = new Promise((resolve) => {
      markClosed = resolve;
    });
    const respond = (res) => {
      res.on("close", markClosed);
      openStream(res);
      res.write(startOf([{ type: "text", text: "Half" }]));
    };
    await withClaude({ respond }, async ({ send, addClaude, reports }) => {
      const res = await send(addClaude(), { stream: true });
      const reader = res.body.getReader();
      await reader.read();
      await reader.cancel();
      await closed;
      assert.deepEqual(reports, [{ usage: null }]);
    });
  });

  it("refuses a part that it cannot translate with a 400 and sends nothing", async () => {
    await withClaude({}, async ({ sent, send, addClaude }) => {
      const messages = [{ role: "user", content: [{ type: "input_audio", input_audio: {} }] }];
      const res = await send(addClaude(), { messages });
      assert.equal(res.status, 400);
      assert.deepEqual(await res.json(), {
        error: { message: "A message has a part that cannot be sent to this model: input_audio", type: "invalid_request_error" },
      });
      assert.equal(sent.length, 0);
    });
  });
});
