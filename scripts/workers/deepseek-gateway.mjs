import crypto from "node:crypto";
import http from "node:http";
import { DEEPSEEK_MODELS, redactSecretValues } from "./constants.mjs";

const DEFAULT_UPSTREAM_BASE_URL = "https://api.deepseek.com";
const MAX_BODY_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_REASONING_ENTRIES = 8192;
const DEFAULT_REASONING_TTL_MS = 7_200_000;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
const REASONING_EFFORTS = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "ultra", "max"]);

class PayloadTooLargeError extends Error {
  constructor() {
    super("Request body exceeds 16 MiB limit");
    this.statusCode = 413;
  }
}

class ReasoningCache {
  #entries = new Map();
  #maxEntries;
  #ttlMs;
  #hits = 0;
  #misses = 0;

  constructor({ maxEntries = DEFAULT_MAX_REASONING_ENTRIES, ttlMs = DEFAULT_REASONING_TTL_MS } = {}) {
    this.#maxEntries = Math.max(0, Math.trunc(Number(maxEntries) || 0));
    this.#ttlMs = Math.max(0, Number(ttlMs) || 0);
  }

  get(key) {
    if (typeof key !== "string" || !key) return undefined;
    const entry = this.#entries.get(key);
    if (!entry) return undefined;
    if (Date.now() > entry.expiresAt) {
      this.#entries.delete(key);
      return undefined;
    }
    this.set(key, entry.value);
    return entry.value;
  }

  set(key, value) {
    if (typeof key !== "string" || !key || typeof value !== "string") return;
    if (this.#maxEntries <= 0) return;
    const expiresAt = Date.now() + this.#ttlMs;
    if (this.#entries.has(key)) {
      this.#entries.delete(key);
    }
    this.#entries.set(key, { value, expiresAt });
    while (this.#entries.size > this.#maxEntries) {
      const oldestKey = this.#entries.keys().next().value;
      this.#entries.delete(oldestKey);
    }
  }

  recordHit() {
    this.#hits += 1;
  }

  recordMiss() {
    this.#misses += 1;
  }

  get hits() {
    return this.#hits;
  }

  get misses() {
    return this.#misses;
  }

  get size() {
    return this.#entries.size;
  }
}

export function normalizeUpstreamBaseUrl(raw) {
  if (raw === undefined || raw === null) {
    return DEFAULT_UPSTREAM_BASE_URL;
  }
  if (typeof raw !== "string") {
    throw new Error("Upstream base URL must be a string");
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return DEFAULT_UPSTREAM_BASE_URL;
  }
  const parsed = new URL(trimmed);
  if (parsed.protocol === "https:") {
    const cleanPath = parsed.pathname.replace(/\/+$/, "");
    return `${parsed.origin}${cleanPath}`;
  }
  if (parsed.protocol === "http:") {
    const host = parsed.hostname.toLowerCase();
    if (!LOOPBACK_HOSTS.has(host)) {
      throw new Error(
        `Non-HTTPS upstream URL is only permitted for loopback hosts (127.0.0.1, localhost, [::1]), got: ${parsed.hostname}`,
      );
    }
    const cleanPath = parsed.pathname.replace(/\/+$/, "");
    return `${parsed.origin}${cleanPath}`;
  }
  throw new Error(`Unsupported upstream URL protocol: ${parsed.protocol}`);
}

function clampTokens(value, maxOutputTokens) {
  const num = Number(value);
  if (!Number.isFinite(num)) return undefined;
  const intVal = Math.trunc(num);
  if (Number.isFinite(maxOutputTokens) && maxOutputTokens > 0) {
    return Math.min(Math.max(1, intVal), maxOutputTokens);
  }
  return Math.max(1, intVal);
}

function messageText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => (typeof part?.text === "string" ? part.text : "")).join("");
}

function reasoningKeys(message) {
  const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
  const keys = toolCalls.map((tc) => tc?.id).filter((id) => typeof id === "string" && id);
  const text = messageText(message.content).trim();
  if (text) {
    keys.push(`text:${crypto.createHash("sha256").update(text).digest("hex")}`);
  }
  return keys;
}

function findReasoning(message, reasoningCache) {
  for (const key of reasoningKeys(message)) {
    const found = reasoningCache?.get(key);
    if (typeof found === "string") return found;
  }
  return undefined;
}

export function translateChatRequest(body, reasoningCache) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return body;
  }
  const out = { ...body };
  const modelSpec = typeof out.model === "string" ? DEEPSEEK_MODELS[out.model] : undefined;

  if (out.max_completion_tokens !== undefined) {
    if (out.max_completion_tokens !== null) {
      const clamped = clampTokens(out.max_completion_tokens, modelSpec?.maxOutputTokens);
      if (clamped !== undefined) {
        out.max_tokens = clamped;
      }
    }
    delete out.max_completion_tokens;
  } else if (out.max_tokens !== undefined && out.max_tokens !== null && modelSpec) {
    const clamped = clampTokens(out.max_tokens, modelSpec.maxOutputTokens);
    if (clamped !== undefined) {
      out.max_tokens = clamped;
    }
  }

  if (!REASONING_EFFORTS.has(out.reasoning_effort)) {
    delete out.reasoning_effort;
  }

  if (modelSpec && Array.isArray(out.messages)) {
    out.messages = out.messages.map((msg) => {
      if (!msg || typeof msg !== "object" || msg.role !== "assistant" || msg.reasoning_content !== undefined) {
        return msg;
      }
      const reasoning = findReasoning(msg, reasoningCache);
      if (reasoning === undefined) {
        reasoningCache?.recordMiss?.();
        return msg;
      }
      reasoningCache.recordHit?.();
      return { ...msg, reasoning_content: reasoning };
    });
  }

  return out;
}

function withoutThinking(request) {
  const hasTools = Array.isArray(request.tools) && request.tools.length > 0;
  const thinkingIsOff = request.thinking?.type === "disabled" || request.reasoning_effort === "none";
  const hasUnknownReasoning =
    Array.isArray(request.messages) &&
    request.messages.some((msg) => msg?.role === "assistant" && msg.reasoning_content === undefined);
  if (!DEEPSEEK_MODELS[request.model] || !hasTools || thinkingIsOff || !hasUnknownReasoning) {
    return null;
  }
  const out = { ...request, thinking: { type: "disabled" } };
  delete out.reasoning_effort;
  return out;
}

function isAuthorized(authHeader, token) {
  if (typeof authHeader !== "string" || typeof token !== "string" || !token) {
    return false;
  }
  const expected = `Bearer ${token}`;
  const actualBuf = Buffer.from(authHeader, "utf8");
  const expectedBuf = Buffer.from(expected, "utf8");
  if (actualBuf.length !== expectedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

function sendJson(res, status, payload) {
  if (res.headersSent || res.writableEnded || res.destroyed) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

function readRequestBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const contentLength = Number(req.headers["content-length"]);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      req.resume();
      reject(new PayloadTooLargeError());
      return;
    }
    const chunks = [];
    let total = 0;
    let settled = false;

    req.on("data", (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        reject(new PayloadTooLargeError());
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function parseJsonSafe(raw) {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function consumeSseLines(buffer, onData) {
  let idx = buffer.indexOf("\n");
  while (idx !== -1) {
    const line = buffer.slice(0, idx).replace(/\r$/, "");
    buffer = buffer.slice(idx + 1);
    if (line.startsWith("data:")) {
      const payload = line.slice(5).trim();
      if (payload) {
        onData(payload);
      }
    }
    idx = buffer.indexOf("\n");
  }
  return buffer;
}

function buildModelsPayload() {
  return {
    object: "list",
    data: Object.values(DEEPSEEK_MODELS).map((spec) => ({
      id: spec.id,
      object: "model",
      owned_by: "deepseek",
      context_window: spec.contextWindow,
      max_output_tokens: spec.maxOutputTokens,
    })),
  };
}

export class DeepSeekGateway {
  #apiKey;
  #usedApiKeys = new Set();
  #upstreamBaseUrl;
  #requestedPort;
  #onUsage;
  #fetchImpl;
  #reasoningCache;
  #server = null;
  #running = false;
  #requests = 0;
  #activeControllers = new Set();

  constructor({
    apiKey,
    upstreamBaseUrl,
    port = 0,
    onUsage,
    maxReasoningEntries = DEFAULT_MAX_REASONING_ENTRIES,
    reasoningTtlMs = DEFAULT_REASONING_TTL_MS,
    fetchImpl = fetch,
  } = {}) {
    this.setApiKey(apiKey);
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      throw new Error(`Invalid gateway port: ${String(port)}`);
    }
    this.#upstreamBaseUrl = normalizeUpstreamBaseUrl(upstreamBaseUrl);
    this.#requestedPort = port;
    this.#onUsage = typeof onUsage === "function" ? onUsage : null;
    this.#fetchImpl = fetchImpl;
    this.#reasoningCache = new ReasoningCache({
      maxEntries: maxReasoningEntries,
      ttlMs: reasoningTtlMs,
    });
    this.url = null;
    this.port = null;
    this.token = null;
  }

  setApiKey(apiKey) {
    if (typeof apiKey !== "string" || !apiKey.trim()) {
      throw new Error("DeepSeekGateway requires a non-empty apiKey");
    }
    this.#apiKey = apiKey.trim();
    this.#usedApiKeys.add(this.#apiKey);
  }

  async start() {
    if (this.#running && this.#server) {
      return { url: this.url, port: this.port, token: this.token };
    }
    const token = crypto.randomBytes(32).toString("hex");
    const server = http.createServer((req, res) => {
      this.#handleRequest(req, res).catch((err) => this.#handleUnexpectedError(res, err));
    });
    await new Promise((resolve, reject) => {
      const onError = (err) => {
        server.off("listening", onListening);
        reject(err);
      };
      const onListening = () => {
        server.off("error", onError);
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(this.#requestedPort, "127.0.0.1");
    });
    const addr = server.address();
    this.token = token;
    this.#server = server;
    this.port = addr.port;
    this.url = `http://127.0.0.1:${this.port}`;
    this.#running = true;
    return { url: this.url, port: this.port, token: this.token };
  }

  async close() {
    if (!this.#server) {
      this.#running = false;
      return;
    }
    for (const controller of this.#activeControllers) {
      controller.abort();
    }
    this.#activeControllers.clear();
    const server = this.#server;
    this.#server = null;
    this.#running = false;
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(() => resolve()));
  }

  stats() {
    return {
      running: this.#running,
      url: this.url,
      port: this.port,
      requests: this.#requests,
      reasoningCacheSize: this.#reasoningCache.size,
      reasoningCacheHits: this.#reasoningCache.hits,
      reasoningCacheMisses: this.#reasoningCache.misses,
    };
  }

  #secrets() {
    return [...this.#usedApiKeys, this.token].filter(Boolean);
  }

  #redact(text) {
    return redactSecretValues(String(text ?? ""), this.#secrets());
  }

  #handleUnexpectedError(res, err) {
    if (res.headersSent) {
      res.destroy();
      return;
    }
    sendJson(res, 500, {
      error: { message: this.#redact(err instanceof Error ? err.message : err), type: "internal_error" },
    });
  }

  #rememberReasoning(message) {
    const reasoning = typeof message.reasoning_content === "string" ? message.reasoning_content : "";
    for (const key of reasoningKeys(message)) {
      this.#reasoningCache.set(key, reasoning);
    }
  }

  #emitUsage(model, usage) {
    if (!usage || typeof usage !== "object" || !this.#onUsage) return;
    try {
      this.#onUsage({ model, usage });
    } catch {}
  }

  #chatCompletionsUrl() {
    if (this.#upstreamBaseUrl.endsWith("/v1")) {
      return `${this.#upstreamBaseUrl}/chat/completions`;
    }
    return `${this.#upstreamBaseUrl}/v1/chat/completions`;
  }

  async #handleRequest(req, res) {
    this.#requests += 1;

    if (!isAuthorized(req.headers.authorization, this.token)) {
      sendJson(res, 401, {
        error: { message: "Unauthorized", type: "authentication_error" },
      });
      return;
    }

    const target = req.url || "/";
    if (!URL.canParse(target, "http://127.0.0.1")) {
      sendJson(res, 400, {
        error: { message: "Invalid request target", type: "invalid_request_error" },
      });
      return;
    }
    const { pathname } = new URL(target, "http://127.0.0.1");

    if (pathname === "/v1/models" || pathname === "/models") {
      if (req.method !== "GET") {
        sendJson(res, 405, {
          error: { message: "Method not allowed", type: "invalid_request_error" },
        });
        return;
      }
      sendJson(res, 200, buildModelsPayload());
      return;
    }

    if (pathname === "/v1/chat/completions" || pathname === "/chat/completions") {
      if (req.method !== "POST") {
        sendJson(res, 405, {
          error: { message: "Method not allowed", type: "invalid_request_error" },
        });
        return;
      }
      await this.#handleChatCompletions(req, res);
      return;
    }

    sendJson(res, 404, {
      error: { message: "Not found", type: "invalid_request_error" },
    });
  }

  async #handleChatCompletions(req, res) {
    let rawBody;
    try {
      rawBody = await readRequestBody(req, MAX_BODY_BYTES);
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        sendJson(res, 413, {
          error: { message: err.message, type: "invalid_request_error" },
        });
        return;
      }
      sendJson(res, 400, {
        error: { message: this.#redact(err.message), type: "invalid_request_error" },
      });
      return;
    }

    const parsedBody = parseJsonSafe(rawBody);
    if (!parsedBody || typeof parsedBody !== "object" || Array.isArray(parsedBody)) {
      sendJson(res, 400, {
        error: { message: "Invalid JSON request body", type: "invalid_request_error" },
      });
      return;
    }

    const translated = translateChatRequest(parsedBody, this.#reasoningCache);
    const requestedModel = typeof translated.model === "string" ? translated.model : undefined;

    const controller = new AbortController();
    this.#activeControllers.add(controller);
    const onClose = () => {
      if (!res.writableEnded) {
        controller.abort();
      }
    };
    res.once("close", onClose);

    try {
      const headers = { "Content-Type": "application/json" };
      if (typeof req.headers.accept === "string" && req.headers.accept) {
        headers.Accept = req.headers.accept;
      }

      const callUpstream = (request) =>
        this.#fetchImpl(this.#chatCompletionsUrl(), {
          method: "POST",
          headers: { ...headers, Authorization: `Bearer ${this.#apiKey}` },
          body: JSON.stringify(request),
          signal: controller.signal,
        });

      let upstreamRes = await callUpstream(translated);
      const fallback = upstreamRes.status === 400 ? withoutThinking(translated) : null;
      if (fallback) {
        await upstreamRes.body?.cancel().catch(() => {});
        controller.signal.throwIfAborted();
        upstreamRes = await callUpstream(fallback);
      }

      if (!upstreamRes.ok) {
        const errText = await upstreamRes.text();
        const redacted = this.#redact(errText);
        const contentType = upstreamRes.headers.get("content-type") || "application/json";
        if (!res.headersSent && !res.writableEnded && !res.destroyed) {
          res.writeHead(upstreamRes.status, {
            "Content-Type": contentType,
            "Content-Length": Buffer.byteLength(redacted),
          });
          res.end(redacted);
        }
        return;
      }

      const contentType = upstreamRes.headers.get("content-type") || "";
      if (contentType.includes("text/event-stream") && upstreamRes.body) {
        await this.#streamSseResponse(upstreamRes, res, contentType, requestedModel);
        return;
      }

      await this.#forwardJsonResponse(upstreamRes, res, contentType, requestedModel);
    } catch (err) {
      if (controller.signal.aborted) {
        return;
      }
      const message = this.#redact(err instanceof Error ? err.message : String(err));
      if (!res.headersSent && !res.writableEnded && !res.destroyed) {
        sendJson(res, 502, {
          error: { message, type: "upstream_error" },
        });
      } else if (!res.writableEnded && !res.destroyed) {
        res.end();
      }
    } finally {
      res.off("close", onClose);
      this.#activeControllers.delete(controller);
    }
  }

  async #streamSseResponse(upstreamRes, res, contentType, requestedModel) {
    res.writeHead(upstreamRes.status, {
      "Content-Type": contentType,
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    res.flushHeaders?.();

    const answer = { reasoning_content: "", content: "", tool_calls: [] };
    let sseBuffer = "";
    let lastUsage = null;
    let responseModel = requestedModel;
    const decoder = new TextDecoder();

    const handleSsePayload = (data) => {
      if (data === "[DONE]") {
        this.#rememberReasoning(answer);
        return;
      }
      const parsed = parseJsonSafe(data);
      if (!parsed || typeof parsed !== "object") return;
      if (typeof parsed.model === "string") {
        responseModel = parsed.model;
      }
      if (parsed.usage && typeof parsed.usage === "object") {
        lastUsage = parsed.usage;
      }
      const choices = Array.isArray(parsed.choices) ? parsed.choices : [];
      for (const choice of choices) {
        const delta = choice?.delta;
        if (!delta || typeof delta !== "object") continue;
        if (typeof delta.reasoning_content === "string") {
          answer.reasoning_content += delta.reasoning_content;
        }
        if (typeof delta.content === "string") {
          answer.content += delta.content;
        }
        if (Array.isArray(delta.tool_calls)) {
          answer.tool_calls.push(...delta.tool_calls.filter((tc) => tc?.id));
        }
      }
    };

    const reader = upstreamRes.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        sseBuffer += decoder.decode(value, { stream: true });
        sseBuffer = consumeSseLines(sseBuffer, handleSsePayload);
        if (!res.writableEnded && !res.destroyed) {
          res.write(value);
        }
      }
      const trailing = decoder.decode();
      if (trailing) {
        sseBuffer += trailing;
      }
      if (sseBuffer.trim()) {
        consumeSseLines(`${sseBuffer}\n`, handleSsePayload);
      }
    } finally {
      reader.releaseLock();
    }

    this.#emitUsage(responseModel, lastUsage);

    if (!res.writableEnded && !res.destroyed) {
      res.end();
    }
  }

  async #forwardJsonResponse(upstreamRes, res, contentType, requestedModel) {
    const rawText = await upstreamRes.text();
    const parsed = parseJsonSafe(rawText);
    if (parsed && typeof parsed === "object") {
      const responseModel = typeof parsed.model === "string" ? parsed.model : requestedModel;
      const choices = Array.isArray(parsed.choices) ? parsed.choices : [];
      for (const choice of choices) {
        const msg = choice?.message;
        if (!msg || typeof msg !== "object") continue;
        this.#rememberReasoning(msg);
      }
      this.#emitUsage(responseModel, parsed.usage);
    }

    if (!res.headersSent && !res.writableEnded && !res.destroyed) {
      res.writeHead(upstreamRes.status, {
        "Content-Type": contentType || "application/json",
        "Content-Length": Buffer.byteLength(rawText),
      });
      res.end(rawText);
    }
  }
}
