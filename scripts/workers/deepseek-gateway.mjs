import crypto from "node:crypto";
import http from "node:http";
import { MessagesStream, readMessagesUsage, toChatAnswer, toMessagesRequest } from "./anthropic-format.mjs";
import { DEEPSEEK_MODELS, redactSecretValues } from "./constants.mjs";
import { ANTHROPIC_VERSION } from "./providers/anthropic.mjs";
import { provider as deepseek, reasoningKeys } from "./providers/deepseek.mjs";
import { providerOf as registeredProviderOf } from "./providers/index.mjs";

const MAX_BODY_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_REASONING_ENTRIES = 8192;
const DEFAULT_REASONING_TTL_MS = 7_200_000;
const SIDE_CALL_MAX_TOKENS = 1024;
const PLAN_CHECK_TIMEOUT_MS = 15_000;
const LINE_END = 0x0a;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
const REASONING_EFFORTS = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "ultra", "max"]);

class PayloadTooLargeError extends Error {
  constructor() {
    super("Request body exceeds 16 MiB limit");
    this.statusCode = 413;
  }
}

class UntranslatableRequestError extends Error {}

class ReasoningCache {
  #entries = new Map();
  #maxEntries;
  #ttlMs;
  #counters;

  constructor({ maxEntries, ttlMs, counters }) {
    this.#counters = counters;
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

  clear() {
    this.#entries.clear();
  }

  recordHit() {
    this.#counters.hits += 1;
  }

  recordMiss() {
    this.#counters.misses += 1;
  }

  get size() {
    return this.#entries.size;
  }
}

export function normalizeUpstreamBaseUrl(raw) {
  if (raw === undefined || raw === null) {
    return deepseek.baseUrl;
  }
  if (typeof raw !== "string") {
    throw new Error("Upstream base URL must be a string");
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return deepseek.baseUrl;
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

function builtinSpec(model) {
  return typeof model === "string" && Object.hasOwn(DEEPSEEK_MODELS, model) ? DEEPSEEK_MODELS[model] : null;
}

export function translateChatRequest(body, reasoningCache = null) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return body;
  }
  return deepseek.adaptRequest(body, {
    spec: builtinSpec(body.model),
    effort: REASONING_EFFORTS.has(body.reasoning_effort) ? body.reasoning_effort : null,
    reasoning: reasoningCache,
  });
}

function isSideCall({ tools, max_completion_tokens: limit }) {
  const hasTools = Array.isArray(tools) && tools.length > 0;
  return !hasTools || (typeof limit === "number" && limit <= SIDE_CALL_MAX_TOKENS);
}

function routeRequest(route, { reasoning_effort: _effort, ...body }) {
  const { spec } = route;
  return route.entry.adaptRequest(
    { ...body, model: spec.id },
    { spec, effort: isSideCall(body) ? null : route.effort, reasoning: route.reasoning },
  );
}

function prepareChat(route, body) {
  const request = route.spec ? routeRequest(route, body) : translateChatRequest(body, route.reasoning);
  const isKnownModel = Boolean(route.spec ?? builtinSpec(request.model));
  return { request, retryAfter: (status) => (isKnownModel ? route.entry.retryRequest(request, { status }) : null) };
}

function prepareMessages(route, body) {
  const { spec, effort } = route;
  const translate = (reasoning) => {
    try {
      return toMessagesRequest(body, { spec, effort, isSideCall: isSideCall(body), reasoning });
    } catch (err) {
      throw new UntranslatableRequestError(err.message);
    }
  };
  const { request, carriesThinking } = translate(route.reasoning);
  const retryAfter = (status) => {
    if (status !== 400 || !carriesThinking) return null;
    route.reasoning.clear();
    return translate(null).request;
  };
  return { request, retryAfter };
}

function requireKey(apiKey) {
  if (typeof apiKey !== "string" || !apiKey.trim()) {
    throw new Error("DeepSeekGateway requires a non-empty apiKey");
  }
  return apiKey.trim();
}

function endpointUrl(baseUrl, path) {
  return `${baseUrl}${baseUrl.endsWith("/v1") && path.startsWith("/v1/") ? path.slice(3) : path}`;
}

export async function readPlanUsage({ entry, baseUrl, apiKey, sessionId, fetchImpl = fetch, signal = null }) {
  const timeout = AbortSignal.timeout(PLAN_CHECK_TIMEOUT_MS);
  try {
    const resp = await fetchImpl(endpointUrl(baseUrl, entry.planCheck.path), {
      headers: { ...entry.headers({ sessionId }), ...entry.authHeaders(apiKey) },
      redirect: "error",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    return { status: resp.status, json: parseJsonSafe(await resp.text()) };
  } catch {
    return { status: null, json: null };
  }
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

function sendText(res, status, contentType, text) {
  if (res.headersSent || res.writableEnded || res.destroyed) return;
  res.writeHead(status, {
    "Content-Type": contentType,
    "Content-Length": Buffer.byteLength(text),
  });
  res.end(text);
}

function sendJson(res, status, payload) {
  sendText(res, status, "application/json", JSON.stringify(payload));
}

function startEventStream(res, status, contentType) {
  res.writeHead(status, {
    "Content-Type": contentType,
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });
  res.flushHeaders?.();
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

function failureStatus(status, { error }) {
  return Number.isInteger(error.code) ? error.code : status;
}

function isTokenCount(value) {
  return Number.isFinite(value) && value >= 0;
}

function readChatUsage(usage) {
  const promptTokens = usage?.prompt_tokens;
  const outputTokens = usage?.completion_tokens;
  const cachedReadTokens = usage?.prompt_tokens_details?.cached_tokens ?? usage?.prompt_cache_hit_tokens ?? 0;
  if (![promptTokens, outputTokens, cachedReadTokens].every(isTokenCount)) return null;
  return {
    inputTokens: Math.max(0, promptTokens - cachedReadTokens),
    cachedReadTokens,
    cacheWriteTokens: 0,
    outputTokens,
  };
}

function trackUsage({ onUsage }, signal) {
  let usage = null;
  let reported = false;
  const report = () => {
    if (reported) return;
    reported = true;
    try {
      onUsage?.({ usage });
    } catch {}
  };
  signal.addEventListener("abort", report, { once: true });
  return {
    keep(latest) {
      usage = latest ?? usage;
    },
    report,
  };
}

function buildModelsPayload(route) {
  const specs = route.spec ? [route.spec] : Object.values(DEEPSEEK_MODELS);
  return {
    object: "list",
    data: specs.map((spec) => ({
      id: spec.id,
      object: "model",
      owned_by: route.provider,
      context_window: spec.contextWindow ?? undefined,
      max_output_tokens: spec.maxOutputTokens ?? undefined,
    })),
  };
}

export class DeepSeekGateway {
  #providerOf;
  #ownRoute = null;
  #routes = new Map();
  #usedSecrets = new Set();
  #upstreamBaseUrl;
  #requestedPort;
  #onUsage;
  #fetchImpl;
  #reasoningLimits;
  #reasoningCounters = { hits: 0, misses: 0 };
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
    providerOf = registeredProviderOf,
  } = {}) {
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      throw new Error(`Invalid gateway port: ${String(port)}`);
    }
    this.#upstreamBaseUrl = normalizeUpstreamBaseUrl(upstreamBaseUrl);
    this.#requestedPort = port;
    this.#onUsage = typeof onUsage === "function" ? onUsage : null;
    this.#fetchImpl = fetchImpl;
    this.#reasoningLimits = { maxEntries: maxReasoningEntries, ttlMs: reasoningTtlMs };
    this.#providerOf = providerOf;
    if (apiKey !== undefined) this.setApiKey(apiKey);
    this.url = null;
    this.port = null;
    this.token = null;
  }

  setApiKey(apiKey) {
    this.#ownRoute ??= this.#makeRoute({ provider: deepseek.id, apiKey });
    this.setProviderKey(deepseek.id, apiKey);
  }

  addRoute({ provider, spec, effort, apiKey, sessionId, onUsage }) {
    const { ready, label } = this.#providerOf(provider);
    if (!ready) {
      throw new Error(`The provider ${label} is not ready`);
    }
    if (typeof spec?.id !== "string" || !spec.id.trim()) {
      throw new Error("A route needs the spec of its model, with an id");
    }
    if (effort !== null && !spec.efforts?.includes(effort)) {
      throw new Error(`The model ${spec.id} has no effort "${String(effort)}"`);
    }
    const route = this.#makeRoute({ provider, spec, effort, apiKey, sessionId, onUsage });
    const token = this.#newToken();
    this.#routes.set(token, route);
    return { token };
  }

  removeRoute(token) {
    this.#routes.delete(token);
  }

  setProviderKey(providerId, apiKey) {
    const key = this.#useKey(apiKey);
    for (const route of this.#allRoutes()) {
      if (route.provider === providerId) route.apiKey = key;
    }
  }

  #makeRoute({ provider, spec = null, effort = null, apiKey, sessionId, onUsage }) {
    const entry = this.#providerOf(provider);
    const baseUrl = provider === deepseek.id ? this.#upstreamBaseUrl : normalizeUpstreamBaseUrl(entry.baseUrl);
    const usesMessages = spec?.format === "messages";
    return {
      provider,
      entry,
      spec,
      effort,
      sessionId,
      onUsage,
      usesMessages,
      baseUrl,
      url: endpointUrl(baseUrl, usesMessages ? entry.messagesPath : (spec?.chatPath ?? entry.chatPath)),
      apiKey: this.#useKey(apiKey),
      reasoning: usesMessages || entry.keepsReasoning
        ? new ReasoningCache({ ...this.#reasoningLimits, counters: this.#reasoningCounters })
        : null,
    };
  }

  #allRoutes() {
    return [this.#ownRoute, ...this.#routes.values()].filter(Boolean);
  }

  #useKey(apiKey) {
    const key = requireKey(apiKey);
    this.#usedSecrets.add(key);
    return key;
  }

  #newToken() {
    const token = crypto.randomBytes(32).toString("hex");
    this.#usedSecrets.add(token);
    return token;
  }

  #findRoute(authHeader) {
    if (this.#ownRoute && isAuthorized(authHeader, this.token)) return this.#ownRoute;
    for (const [token, route] of this.#routes) {
      if (isAuthorized(authHeader, token)) return route;
    }
    return null;
  }

  async start() {
    if (this.#running && this.#server) {
      return { url: this.url, port: this.port, token: this.token };
    }
    const token = this.#newToken();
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
    this.#routes.clear();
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
      reasoningCacheSize: this.#allRoutes().reduce((sum, route) => sum + (route.reasoning?.size ?? 0), 0),
      reasoningCacheHits: this.#reasoningCounters.hits,
      reasoningCacheMisses: this.#reasoningCounters.misses,
    };
  }

  #redact(text) {
    return redactSecretValues(String(text ?? ""), this.#usedSecrets);
  }

  #explain(route, status, json, planUsage = null) {
    const { entry, spec } = route;
    const sentence = spec ? entry.explainError({ status, json, spec, planUsage }) : null;
    return sentence === null ? null : this.#redact(sentence);
  }

  async #readPlanUsage({ entry, spec, baseUrl, apiKey, sessionId }, status, json, signal) {
    if (!spec?.plan || !entry.planCheck?.mayBeLimit({ status, json })) return null;
    return readPlanUsage({ entry, baseUrl, apiKey, sessionId, fetchImpl: this.#fetchImpl, signal });
  }

  async #planFailure(route, status, answer, signal) {
    const planUsage = await this.#readPlanUsage(route, failureStatus(status, answer), answer, signal);
    return this.#safeFailure(route, status, answer, planUsage);
  }

  #safeFailure(route, status, answer, planUsage = null) {
    const { id, object, created, model, choices, error } = answer;
    const { code } = error;
    const sentence = this.#explain(route, failureStatus(status, answer), answer, planUsage);
    if (sentence === null) return this.#redact(JSON.stringify(answer));
    const shownChoices = Array.isArray(choices)
      ? choices.map((choice) => ({
          index: choice?.index,
          delta: choice?.delta,
          message: choice?.message,
          finish_reason: choice?.finish_reason,
        }))
      : undefined;
    return this.#redact(
      JSON.stringify({ id, object, created, model, choices: shownChoices, error: { code, message: sentence } }),
    );
  }

  #handleUnexpectedError(res, err) {
    if (res.headersSent) {
      res.destroy();
      return;
    }
    const isRefused = err instanceof UntranslatableRequestError;
    sendJson(res, isRefused ? 400 : 500, {
      error: {
        message: this.#redact(err instanceof Error ? err.message : err),
        type: isRefused ? "invalid_request_error" : "internal_error",
      },
    });
  }

  #rememberReasoning(route, message) {
    if (!route.reasoning) return;
    const reasoning = typeof message.reasoning_content === "string" ? message.reasoning_content : "";
    for (const key of reasoningKeys(message)) {
      route.reasoning.set(key, reasoning);
    }
  }

  #emitUsage(model, usage) {
    if (!usage || typeof usage !== "object" || !this.#onUsage) return;
    try {
      this.#onUsage({ model, usage });
    } catch {}
  }

  async #handleRequest(req, res) {
    this.#requests += 1;

    const route = this.#findRoute(req.headers.authorization);
    if (!route) {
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
      sendJson(res, 200, buildModelsPayload(route));
      return;
    }

    if (pathname === "/v1/chat/completions" || pathname === "/chat/completions") {
      if (req.method !== "POST") {
        sendJson(res, 405, {
          error: { message: "Method not allowed", type: "invalid_request_error" },
        });
        return;
      }
      await this.#handleChatCompletions(route, req, res);
      return;
    }

    sendJson(res, 404, {
      error: { message: "Not found", type: "invalid_request_error" },
    });
  }

  async #handleChatCompletions(route, req, res) {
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

    const { request, retryAfter } = (route.usesMessages ? prepareMessages : prepareChat)(route, parsedBody);
    const requestedModel = typeof request.model === "string" ? request.model : undefined;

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
      if (route.usesMessages) headers["anthropic-version"] = ANTHROPIC_VERSION;

      const callUpstream = (upstreamRequest) =>
        this.#fetchImpl(route.url, {
          method: "POST",
          headers: {
            ...headers,
            ...route.entry.headers({ sessionId: route.sessionId }),
            ...route.entry.authHeaders(route.apiKey),
          },
          redirect: "error",
          body: JSON.stringify(upstreamRequest),
          signal: controller.signal,
        });

      let upstreamRes = await callUpstream(request);
      const fallback = retryAfter(upstreamRes.status);
      if (fallback) {
        await upstreamRes.body?.cancel().catch(() => {});
        controller.signal.throwIfAborted();
        upstreamRes = await callUpstream(fallback);
      }

      if (!upstreamRes.ok) {
        const errText = await upstreamRes.text();
        const errJson = parseJsonSafe(errText);
        const planUsage = await this.#readPlanUsage(route, upstreamRes.status, errJson, controller.signal);
        const sentence = this.#explain(route, upstreamRes.status, errJson, planUsage);
        if (sentence !== null) {
          sendJson(res, upstreamRes.status, { error: { message: sentence, type: "upstream_error" } });
          return;
        }
        const contentType = upstreamRes.headers.get("content-type") || "application/json";
        sendText(res, upstreamRes.status, contentType, this.#redact(errText));
        return;
      }

      const contentType = upstreamRes.headers.get("content-type") || "";
      const isStream = contentType.includes("text/event-stream") && upstreamRes.body;
      const routeUsage = trackUsage(route, controller.signal);
      try {
        if (route.usesMessages) {
          await (isStream
            ? this.#streamMessagesResponse(route, upstreamRes, res, routeUsage)
            : this.#forwardMessagesResponse(route, upstreamRes, res, routeUsage));
          return;
        }

        if (isStream) {
          await this.#streamSseResponse(route, upstreamRes, res, contentType, requestedModel, routeUsage, controller.signal);
          return;
        }

        await this.#forwardJsonResponse(route, upstreamRes, res, contentType, requestedModel, routeUsage, controller.signal);
      } finally {
        routeUsage.report();
      }
    } catch (err) {
      if (controller.signal.aborted) {
        return;
      }
      const message = this.#redact(err instanceof Error ? err.message : String(err));
      if (!res.headersSent && !res.writableEnded && !res.destroyed) {
        sendJson(res, 502, {
          error: { message, type: "upstream_error" },
        });
      } else if (!res.writableEnded) {
        res.destroy();
      }
    } finally {
      res.off("close", onClose);
      this.#activeControllers.delete(controller);
    }
  }

  async #streamSseResponse(route, upstreamRes, res, contentType, requestedModel, routeUsage, signal) {
    startEventStream(res, upstreamRes.status, contentType);

    const answer = { reasoning_content: "", content: "", tool_calls: [] };
    let pending = Buffer.alloc(0);
    let failed = false;
    let lastUsage = null;
    let responseModel = requestedModel;

    const handleSsePayload = (data) => {
      if (data === "[DONE]") {
        if (!failed) this.#rememberReasoning(route, answer);
        routeUsage.report();
        return null;
      }
      const parsed = parseJsonSafe(data);
      if (!parsed || typeof parsed !== "object") return null;
      if (typeof parsed.model === "string") {
        responseModel = parsed.model;
      }
      if (parsed.usage && typeof parsed.usage === "object") {
        lastUsage = parsed.usage;
        routeUsage.keep(readChatUsage(parsed.usage));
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
      if (!parsed.error) return null;
      failed = true;
      return parsed;
    };

    const forwardLines = async (bytes) => {
      if (bytes.length === 0) return;
      let replaced = false;
      const lines = bytes.toString("utf8").split("\n");
      for (const [i, line] of lines.entries()) {
        const data = line.startsWith("data:") ? line.slice(5).trim() : "";
        const failure = data ? handleSsePayload(data) : null;
        if (failure === null) continue;
        replaced = true;
        lines[i] = `data: ${await this.#planFailure(route, upstreamRes.status, failure, signal)}`;
      }
      if (!res.writableEnded && !res.destroyed) {
        res.write(replaced ? lines.join("\n") : bytes);
      }
    };

    const reader = upstreamRes.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        pending = Buffer.concat([pending, value]);
        const end = pending.lastIndexOf(LINE_END) + 1;
        await forwardLines(pending.subarray(0, end));
        pending = pending.subarray(end);
      }
      await forwardLines(pending);
    } finally {
      reader.releaseLock();
      routeUsage.report();
    }

    this.#emitUsage(responseModel, lastUsage);

    if (!res.writableEnded && !res.destroyed) {
      res.end();
    }
  }

  async #forwardJsonResponse(route, upstreamRes, res, contentType, requestedModel, routeUsage, signal) {
    const rawText = await upstreamRes.text();
    const parsed = parseJsonSafe(rawText);
    routeUsage.keep(readChatUsage(parsed?.usage));
    routeUsage.report();
    if (parsed && typeof parsed === "object") {
      const responseModel = typeof parsed.model === "string" ? parsed.model : requestedModel;
      const choices = Array.isArray(parsed.choices) && !parsed.error ? parsed.choices : [];
      for (const choice of choices) {
        const msg = choice?.message;
        if (!msg || typeof msg !== "object") continue;
        this.#rememberReasoning(route, msg);
      }
      this.#emitUsage(responseModel, parsed.usage);
    }

    const text = parsed?.error ? await this.#planFailure(route, upstreamRes.status, parsed, signal) : rawText;
    sendText(res, upstreamRes.status, contentType || "application/json", text);
  }

  #answerText(route, status, answer) {
    return answer.error ? this.#safeFailure(route, status, answer) : JSON.stringify(answer);
  }

  async #streamMessagesResponse(route, upstreamRes, res, routeUsage) {
    startEventStream(res, upstreamRes.status, "text/event-stream");
    const model = route.spec.id;
    const stream = new MessagesStream({ model, reasoning: route.reasoning });
    const decoder = new TextDecoder();

    const forward = (chunks) => {
      routeUsage.keep(stream.usage);
      const lines = chunks.map((chunk) => `data: ${this.#answerText(route, upstreamRes.status, chunk)}\n\n`);
      const isLast = chunks.some(({ error, choices }) => error || choices[0]?.finish_reason);
      if (isLast) {
        routeUsage.report();
        this.#emitUsage(model, chunks.at(-1).usage);
        lines.push("data: [DONE]\n\n");
      }
      if (!res.writableEnded && !res.destroyed) {
        if (lines.length > 0) res.write(lines.join(""));
        if (isLast) res.end();
      }
      return isLast;
    };

    for await (const bytes of upstreamRes.body) {
      if (forward(stream.push(decoder.decode(bytes, { stream: true })))) return;
    }
    if (forward(stream.push(decoder.decode()))) return;
    forward(stream.end());
  }

  async #forwardMessagesResponse(route, upstreamRes, res, routeUsage) {
    const json = parseJsonSafe(await upstreamRes.text());
    routeUsage.keep(readMessagesUsage(json?.usage));
    routeUsage.report();
    const answer = toChatAnswer(json, { reasoning: route.reasoning });
    this.#emitUsage(answer.model, answer.usage);
    sendText(res, upstreamRes.status, "application/json", this.#answerText(route, upstreamRes.status, answer));
  }
}
