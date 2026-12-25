import crypto from "node:crypto";

export const PEAK_PRICE_FACTOR = 2;

function builtinModel(id, name, prices) {
  return Object.freeze({
    id,
    name,
    contextWindow: 1_000_000,
    maxOutputTokens: 384_000,
    efforts: Object.freeze(["low", "high", "max"]),
    defaultEffort: "high",
    format: "chat",
    prices: Object.freeze(prices),
  });
}

const BUILTIN_MODELS = Object.freeze([
  builtinModel("deepseek-flash", "DeepSeek-V4.1-Flash", {
    inputUsdPer1M: 0.15,
    cachedReadUsdPer1M: 0.003,
    outputUsdPer1M: 0.6,
  }),
  builtinModel("deepseek-v4-pro", "DeepSeek-V4-Pro", {
    inputUsdPer1M: 0.66,
    cachedReadUsdPer1M: 0.022,
    outputUsdPer1M: 1.98,
  }),
]);

export function isPeakHour(at) {
  const day = at.getUTCDay();
  const hour = at.getUTCHours();
  return day >= 1 && day <= 5 && ((hour >= 1 && hour < 4) || (hour >= 6 && hour < 10));
}

function positiveInt(value) {
  return Number.isInteger(value) && value > 0 ? value : null;
}

function readModel(entry) {
  if (typeof entry?.id !== "string" || !entry.id) return null;
  const levels = entry.effort?.supported_levels;
  const efforts = Array.isArray(levels) ? levels.filter((level) => typeof level === "string" && level) : [];
  return Object.freeze({
    id: entry.id,
    name: typeof entry.name === "string" && entry.name ? entry.name : entry.id,
    contextWindow: positiveInt(entry.context_window),
    maxOutputTokens: positiveInt(entry.max_output_tokens),
    efforts: efforts.length > 0 ? Object.freeze(efforts) : null,
    defaultEffort: efforts.includes(entry.effort?.default_level) ? entry.effort.default_level : null,
    format: "chat",
    prices: BUILTIN_MODELS.find((spec) => spec.id === entry.id)?.prices ?? null,
  });
}

function readModels({ models }) {
  const entries = Array.isArray(models?.data) ? models.data : [];
  const specs = entries.map(readModel).filter(Boolean);
  if (specs.length === 0) {
    throw new Error("DeepSeek gave no usable model list");
  }
  return specs;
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

export function reasoningKeys(message) {
  const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
  const keys = toolCalls.map((tc) => tc?.id).filter((id) => typeof id === "string" && id);
  const text = messageText(message.content).trim();
  if (text) {
    keys.push(`text:${crypto.createHash("sha256").update(text).digest("hex")}`);
  }
  return keys;
}

function findReasoning(message, reasoning) {
  for (const key of reasoningKeys(message)) {
    const found = reasoning?.get(key);
    if (typeof found === "string") return found;
  }
  return undefined;
}

function adaptRequest(body, { spec, effort, reasoning }) {
  const out = { ...body };

  if (out.max_completion_tokens !== undefined) {
    if (out.max_completion_tokens !== null) {
      const clamped = clampTokens(out.max_completion_tokens, spec?.maxOutputTokens);
      if (clamped !== undefined) {
        out.max_tokens = clamped;
      }
    }
    delete out.max_completion_tokens;
  } else if (out.max_tokens !== undefined && out.max_tokens !== null && spec) {
    const clamped = clampTokens(out.max_tokens, spec.maxOutputTokens);
    if (clamped !== undefined) {
      out.max_tokens = clamped;
    }
  }

  if (effort === null) {
    delete out.reasoning_effort;
  } else {
    out.reasoning_effort = effort;
  }

  if (spec && Array.isArray(out.messages)) {
    out.messages = out.messages.map((msg) => {
      if (!msg || typeof msg !== "object" || msg.role !== "assistant" || msg.reasoning_content !== undefined) {
        return msg;
      }
      const found = findReasoning(msg, reasoning);
      if (found === undefined) {
        reasoning?.recordMiss?.();
        return msg;
      }
      reasoning.recordHit?.();
      return { ...msg, reasoning_content: found };
    });
  }

  return out;
}

function retryRequest(body, { status }) {
  const hasTools = Array.isArray(body.tools) && body.tools.length > 0;
  const thinkingIsOff = body.thinking?.type === "disabled" || body.reasoning_effort === "none";
  const hasUnknownReasoning =
    Array.isArray(body.messages) &&
    body.messages.some((msg) => msg?.role === "assistant" && msg.reasoning_content === undefined);
  if (status !== 400 || !hasTools || thinkingIsOff || !hasUnknownReasoning) {
    return null;
  }
  const out = { ...body, thinking: { type: "disabled" } };
  delete out.reasoning_effort;
  return out;
}

function readKeyCheck({ status, json }) {
  if (status === 401) return "refused";
  if (status !== 200) return "unavailable";
  if (json?.is_available === true) return "ok";
  return json?.is_available === false ? "no_balance" : "unavailable";
}

function explainError({ status }) {
  if (status === 401) return "DeepSeek refused the key; check DEEPSEEK_API_KEY.";
  if (status === 402) return "The DeepSeek account has no balance; add credit to it.";
  return null;
}

export const provider = Object.freeze({
  id: "deepseek",
  label: "DeepSeek",
  keyName: "DEEPSEEK_API_KEY",
  baseUrl: "https://api.deepseek.com",
  baseUrlEnv: "DEEPSEEK_BASE_URL",
  ready: true,
  builtinModels: BUILTIN_MODELS,
  listRequests: Object.freeze([Object.freeze({ name: "models", path: "/models" })]),
  readModels,
  chatPath: "/v1/chat/completions",
  headers: () => ({}),
  authHeaders: (key) => ({ Authorization: `Bearer ${key}` }),
  adaptRequest,
  retryRequest,
  keepsReasoning: true,
  keyCheck: () => ({ method: "GET", path: "/user/balance", body: null }),
  readKeyCheck,
  explainError,
  priceFactor: (at) => (isPeakHour(at) ? PEAK_PRICE_FACTOR : 1),
});
