import { provider as deepseek } from "./deepseek.mjs";

const LIST_PATH = "/inference/v1/models";
const CHAT_PATH = "/inference/openai/v1/chat/completions";

function positiveInt(value) {
  return Number.isInteger(value) && value > 0 ? value : null;
}

function isPrice(value) {
  return Number.isFinite(value) && value >= 0;
}

function isTokenPrice(side) {
  return isPrice(side?.price) && side.overrides === undefined && (side.unit ?? "token") === "token";
}

function isOne(factor) {
  if (!factor || typeof factor !== "object") return factor === 1;
  const parts = Object.values(factor);
  return parts.length > 0 && parts.every(isOne);
}

function readPrices(cost) {
  const { input, output } = cost?.text ?? {};
  const multipliers = cost?.multipliers ?? [];
  const cachedRead = input?.cache?.read ?? null;
  const cacheWrite = input?.cache?.write ?? null;
  const isKnown =
    isTokenPrice(input) &&
    isTokenPrice(output) &&
    (cachedRead === null || isPrice(cachedRead)) &&
    (cacheWrite === null || (isPrice(cacheWrite) && cacheWrite <= input.price)) &&
    Array.isArray(multipliers) &&
    multipliers.every((multiplier) => isOne(multiplier?.factor));
  if (!isKnown) return null;
  return Object.freeze({ inputUsdPer1M: input.price, cachedReadUsdPer1M: cachedRead, outputUsdPer1M: output.price });
}

function isOffered(entry) {
  const outputs = entry?.modalities?.output;
  const text = entry?.cost?.text;
  return (
    typeof entry?.id === "string" &&
    entry.id !== "" &&
    entry.type === "chat" &&
    Boolean(entry.api?.["chat-completions"]) &&
    entry.capabilities?.tools?.supported === true &&
    Array.isArray(outputs) &&
    outputs.includes("text") &&
    !(text?.input?.price === 0 && text?.output?.price === 0)
  );
}

function readModel(entry) {
  const { effort, default: preset } = entry.capabilities.reasoning ?? {};
  const efforts = Array.isArray(effort) ? effort.filter((level) => typeof level === "string" && level) : [];
  return Object.freeze({
    id: entry.id,
    name: typeof entry.name === "string" && entry.name ? entry.name : entry.id,
    contextWindow: positiveInt(entry.limit?.context),
    maxOutputTokens: positiveInt(entry.limit?.output),
    efforts: efforts.length > 0 ? Object.freeze(efforts) : null,
    defaultEffort: efforts.includes(preset?.value) ? preset.value : null,
    format: "chat",
    prices: readPrices(entry.cost),
  });
}

function readModels({ models }) {
  const entries = Array.isArray(models?.data) ? models.data : [];
  const specs = entries.filter(isOffered).map(readModel);
  if (specs.length === 0) {
    throw new Error("OpenCode gave no usable model list");
  }
  return specs;
}

function adaptRequest(body, options) {
  const out = deepseek.adaptRequest(body, options);
  if (!Array.isArray(out.messages) || out.messages.some((message) => message?.reasoning_content)) {
    return out;
  }
  return { ...out, messages: body.messages };
}

function turnPrice({ prices }) {
  return prices ? prices.inputUsdPer1M + prices.outputUsdPer1M : Number.MAX_VALUE;
}

function keyCheck({ models }) {
  if (!models?.length) return { method: "GET", path: LIST_PATH, body: null };
  const cheapest = models.reduce((best, spec) => (turnPrice(spec) < turnPrice(best) ? spec : best));
  return {
    method: "POST",
    path: CHAT_PATH,
    body: { model: cheapest.id, messages: [{ role: "user", content: "Hi" }], max_tokens: 1, stream: false },
  };
}

function isFreeLimit(json) {
  return json?.error?.type === "FreeUsageLimitError";
}

function isEmptyBalance(json) {
  const message = json?.error?.message;
  return typeof message === "string" && /balance is empty/i.test(message);
}

function readKeyCheck({ status, json }) {
  if (status === 401) return "refused";
  if (status === 402 || isFreeLimit(json) || isEmptyBalance(json)) return "no_balance";
  const isAnswer = json !== null && typeof json === "object" && !Array.isArray(json) && !json.error;
  return status === 200 && isAnswer ? "ok" : "unavailable";
}

function explainError({ status, json }) {
  if (isFreeLimit(json)) return "The free models of OpenCode work only inside OpenCode; choose a paid model.";
  if (status === 402 || isEmptyBalance(json)) {
    return "The OpenCode balance is empty; add balance in the OpenCode console, or choose another provider.";
  }
  if (status === 401) return "OpenCode refused the key; check OPENCODE_API_KEY.";
  if (status === 404) return "OpenCode no longer has this model; choose another model.";
  if (status === 429) return "OpenCode got too many requests; wait a little and try again.";
  return null;
}

export const provider = Object.freeze({
  id: "opencode",
  label: "OpenCode",
  keyName: "OPENCODE_API_KEY",
  baseUrl: "https://opencode.ai",
  baseUrlEnv: null,
  ready: true,
  builtinModels: Object.freeze([]),
  listRequests: Object.freeze([Object.freeze({ name: "models", path: LIST_PATH })]),
  readModels,
  chatPath: CHAT_PATH,
  headers: () => ({}),
  authHeaders: (key) => ({ Authorization: `Bearer ${key}` }),
  adaptRequest,
  retryRequest: () => null,
  keepsReasoning: true,
  keyCheck,
  readKeyCheck,
  explainError,
  priceFactor: () => 1,
});
