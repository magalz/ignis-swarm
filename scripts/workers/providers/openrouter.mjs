const CHAT_PATH = "/api/v1/chat/completions";

const LIMIT_SENTENCES = new Map([
  ["openrouter_key_limit", "The spending limit of the OpenRouter key is used up; raise it or use another key."],
  ["openrouter_in_flight_budget", "OpenRouter has too much unfinished work of this account; wait a moment, then try again."],
  ["openrouter_guardrail_budget", "A budget that the organization set in OpenRouter is used up; ask its admin to raise it."],
  ["openrouter_workspace_budget", "A budget that the organization set in OpenRouter is used up; ask its admin to raise it."],
]);

function positiveInt(value) {
  return Number.isInteger(value) && value > 0 ? value : null;
}

function smallerLimit(...values) {
  const limits = values.map(positiveInt).filter((value) => value !== null);
  return limits.length > 0 ? Math.min(...limits) : null;
}

function usdPer1M(price) {
  const value = typeof price === "string" && price.trim() ? Number(price) : NaN;
  return Number.isFinite(value) && value >= 0 ? Number((value * 1_000_000).toPrecision(12)) : null;
}

function readPrices(pricing) {
  const { prompt, completion, input_cache_read: cached, overrides, request, internal_reasoning: thinking } = pricing ?? {};
  const inputUsdPer1M = usdPer1M(prompt);
  const outputUsdPer1M = usdPer1M(completion);
  const cachedReadUsdPer1M = usdPer1M(cached);
  const hasExtraCharge = [request, thinking].some((price) => (price ?? null) !== null && usdPer1M(price) !== 0);
  const hasOddCachedPrice = (cached ?? null) !== null && cachedReadUsdPer1M === null;
  const hasCostlyCacheWrite = [pricing?.input_cache_write, pricing?.input_cache_write_1h].some((price) => {
    const usd = usdPer1M(price);
    return (price ?? null) !== null && (usd === null || usd > inputUsdPer1M);
  });
  if (inputUsdPer1M === null || outputUsdPer1M === null || hasOddCachedPrice || hasExtraCharge || hasCostlyCacheWrite || overrides) {
    return null;
  }
  return Object.freeze({ inputUsdPer1M, cachedReadUsdPer1M, outputUsdPer1M });
}

function includes(list, value) {
  return Array.isArray(list) && list.includes(value);
}

function readModel(entry) {
  if (typeof entry?.id !== "string" || !entry.id) return null;
  if (!includes(entry.supported_parameters, "tools") || !includes(entry.architecture?.output_modalities, "text")) return null;
  if (Array.isArray(entry.endpoints) && !entry.endpoints.includes(CHAT_PATH)) return null;
  const levels = entry.reasoning?.supported_efforts;
  const efforts = Array.isArray(levels) ? levels.filter((level) => typeof level === "string" && level) : [];
  return Object.freeze({
    id: entry.id,
    name: typeof entry.name === "string" && entry.name ? entry.name : entry.id,
    contextWindow: smallerLimit(entry.context_length, entry.top_provider?.context_length),
    maxOutputTokens: positiveInt(entry.top_provider?.max_completion_tokens),
    efforts: efforts.length > 0 ? Object.freeze(efforts) : null,
    defaultEffort: efforts.includes(entry.reasoning?.default_effort) ? entry.reasoning.default_effort : null,
    format: "chat",
    prices: readPrices(entry.pricing),
  });
}

function readModels({ models }) {
  const entries = Array.isArray(models?.data) ? models.data : [];
  const specs = entries.map(readModel).filter(Boolean);
  if (specs.length === 0) {
    throw new Error("OpenRouter gave no usable model list");
  }
  return specs;
}

function adaptRequest({ reasoning_effort: _effort, reasoning: _reasoning, ...body }, { effort }) {
  return effort === null ? body : { ...body, reasoning: { effort } };
}

function readKeyCheck({ status, json }) {
  if (status === 401) return "refused";
  if (status !== 200) return "unavailable";
  const { limit_remaining: left, is_free_tier: neverPaid } = json?.data ?? {};
  if (neverPaid === true) return "no_balance";
  if (left === null) return "ok";
  if (!Number.isFinite(left)) return "unavailable";
  return left > 0 ? "ok" : "no_balance";
}

function explainError({ status, json }) {
  if (status === 402 || status === 403) {
    const sentence = LIMIT_SENTENCES.get(json?.error?.metadata?.limit_source);
    if (sentence) return sentence;
  }
  if (status === 401) return "OpenRouter refused the key; check OPENROUTER_API_KEY.";
  if (status === 402) return "The OpenRouter account has no credit; add credit to it.";
  if (status === 404) return "OpenRouter does not offer this model for this request any more; choose another model.";
  if (status === 429) return "OpenRouter got too many requests; wait a moment, then try again.";
  return null;
}

export const provider = Object.freeze({
  id: "openrouter",
  label: "OpenRouter",
  keyName: "OPENROUTER_API_KEY",
  baseUrl: "https://openrouter.ai",
  baseUrlEnv: null,
  ready: true,
  builtinModels: Object.freeze([]),
  listRequests: Object.freeze([Object.freeze({ name: "models", path: "/api/v1/models" })]),
  readModels,
  chatPath: CHAT_PATH,
  headers: () => ({}),
  authHeaders: (key) => ({ Authorization: `Bearer ${key}` }),
  adaptRequest,
  retryRequest: () => null,
  keepsReasoning: false,
  keyCheck: () => ({ method: "GET", path: "/api/v1/key", body: null }),
  readKeyCheck,
  explainError,
  priceFactor: () => 1,
});
