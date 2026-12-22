import { describe, it } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import {
  DeepSeekGateway,
  normalizeUpstreamBaseUrl,
  translateChatRequest,
} from "../scripts/workers/deepseek-gateway.mjs";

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
    it(`converts and clamps max_completion_tokens for ${model} and deletes reasoning_effort`, () => {
      for (const [requested, expected] of [
        [0, 1],
        [65_535, 65_535],
        [384_000, 384_000],
        [384_001, 384_000],
      ]) {
        const original = {
          model,
          max_completion_tokens: requested,
          reasoning_effort: "high",
          messages: [{ role: "user", content: "hi" }],
        };
        const translated = translateChatRequest(original);
        assert.equal(translated.max_tokens, expected);
        assert.equal("max_completion_tokens" in translated, false);
        assert.equal("reasoning_effort" in translated, false);
        assert.equal(original.max_completion_tokens, requested);
      }
    });

    it(`strips the unsupported sampling params for ${model}`, () => {
      const translated = translateChatRequest({
        model,
        temperature: 0.5,
        top_p: 0.9,
        presence_penalty: 0.1,
        frequency_penalty: 0.2,
        logprobs: true,
        top_logprobs: 5,
        messages: [{ role: "user", content: "solve" }],
      });
      assert.deepEqual(translated, { model, messages: [{ role: "user", content: "solve" }] });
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
      assert.equal("reasoning_effort" in seenBody, false);
      assert.deepEqual(usages, [{ model: "deepseek-flash", usage: { prompt_tokens: 10, completion_tokens: 5 } }]);
    } finally {
      await gw.close();
      await upstream.close();
    }
  });

  it("caches Turn 1 SSE reasoning_content under all emitted tool_calls[].id and replays on Turn 2 while stripping params", async () => {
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
      assert.equal("temperature" in turn2Req, false);
      assert.equal("reasoning_effort" in turn2Req, false);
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
