const LIST_PATH = "/provider/v1/models";
const CHAT_PATH = "/provider/v1/chat/completions";
const MESSAGES_PATH = "/provider/v1/messages";
const FORMAT_BY_ENDPOINT = Object.freeze([
  ["/chat/completions", "chat"],
  ["/messages", "messages"],
]);
const STATUS_OF_ERROR = new Map([
  ["authentication_error", 401],
  ["billing_error", 402],
  ["permission_error", 403],
  ["rate_limit_error", 429],
]);
const SMALL_MODEL = "deepseek/deepseek-v4-flash-fast";

function positiveInt(value) {
  return Number.isInteger(value) && value > 0 ? value : null;
}

function isPrice(value) {
  return Number.isFinite(value) && value >= 0;
}

function readBasePrices({ inputCost, outputCost, cacheReadCost, contextTiers }) {
  const cachedRead = cacheReadCost ?? null;
  const isKnown =
    isPrice(inputCost) && isPrice(outputCost) && (cachedRead === null || isPrice(cachedRead)) && !contextTiers;
  return isKnown ? { inputUsdPer1M: inputCost, cachedReadUsdPer1M: cachedRead, outputUsdPer1M: outputCost } : null;
}

function readChatPrices(pricing) {
  const prices = readBasePrices(pricing);
  const writes = [pricing.cacheWriteCost ?? 0, pricing.cacheWrite1hCost ?? 0];
  return prices && writes.every((price) => isPrice(price) && price <= prices.inputUsdPer1M) ? Object.freeze(prices) : null;
}

function readMessagesPrices(pricing) {
  const prices = readBasePrices(pricing);
  const cacheWriteUsdPer1M = pricing.cacheWriteCost ?? null;
  const isKnown = prices && (cacheWriteUsdPer1M === null || isPrice(cacheWriteUsdPer1M));
  return isKnown ? Object.freeze({ ...prices, cacheWriteUsdPer1M }) : null;
}

function formatOf(entry) {
  if (typeof entry?.id !== "string" || !entry.id || !Array.isArray(entry.supported_endpoints)) return null;
  return FORMAT_BY_ENDPOINT.find(([endpoint]) => entry.supported_endpoints.includes(endpoint))?.[1] ?? null;
}

function readModel(entry, details) {
  const format = formatOf(entry);
  const pricing = details?.pricing ?? {};
  const levels = details?.reasoningEfforts;
  const efforts = Array.isArray(levels) ? levels.filter((level) => typeof level === "string" && level) : [];
  return Object.freeze({
    id: entry.id,
    name: typeof entry.name === "string" && entry.name ? entry.name : entry.id,
    contextWindow: positiveInt(details?.context_length) ?? positiveInt(entry.context_length),
    maxOutputTokens: positiveInt(details?.maxOutputTokens),
    efforts: efforts.length > 0 ? Object.freeze(efforts) : null,
    defaultEffort: null,
    format,
    prices: format === "messages" ? readMessagesPrices(pricing) : readChatPrices(pricing),
  });
}

function readModels({ models, client }) {
  const entries = Array.isArray(models?.data) ? models.data : [];
  const details = new Map((Array.isArray(client?.data) ? client.data : []).map((entry) => [entry?.id, entry]));
  const specs = entries
    .filter((entry) => formatOf(entry) && !details.get(entry.id)?.hidden)
    .map((entry) => readModel(entry, details.get(entry.id)));
  if (specs.length === 0) {
    throw new Error("Command Code gave no usable model list");
  }
  return specs;
}

function adaptRequest({ reasoning_effort: _effort, ...body }, { effort }) {
  return effort === null ? body : { ...body, reasoning_effort: effort };
}

function turnPrice({ prices }) {
  return prices ? prices.inputUsdPer1M + prices.outputUsdPer1M : 0;
}

function keyCheck({ models }) {
  const [cheapest] = (models ?? [])
    .filter((spec) => spec.format === "chat" && turnPrice(spec) > 0)
    .sort((a, b) => turnPrice(a) - turnPrice(b));
  return {
    method: "POST",
    path: CHAT_PATH,
    body: {
      model: cheapest?.id ?? SMALL_MODEL,
      messages: [{ role: "user", content: "Hi" }],
      max_completion_tokens: 16,
      stream: false,
    },
  };
}

function isModelAbovePlan(json) {
  const message = json?.error?.message;
  return typeof message === "string" && message.startsWith("MODEL_NOT_IN_PLAN");
}

function isForbidden({ status, json }) {
  return status === 403 || json?.error?.code === "FORBIDDEN" || isModelAbovePlan(json);
}

function statusOf({ status, json }) {
  if (status !== 200) return status;
  return STATUS_OF_ERROR.get(json?.error?.code) ?? STATUS_OF_ERROR.get(json?.error?.type) ?? status;
}

function readKeyCheck(answer) {
  const { json } = answer;
  const status = statusOf(answer);
  if (status === 401) return "refused";
  if (status === 402) return "no_balance";
  if (isForbidden({ status, json })) return "no_plan";
  const isAnswer = json !== null && typeof json === "object" && !Array.isArray(json) && !json.error;
  return status === 200 && isAnswer ? "ok" : "unavailable";
}

function explainError(answer) {
  const { json } = answer;
  const status = statusOf(answer);
  if (isModelAbovePlan(json)) return "This model is above your Command Code plan; choose another model or raise the plan.";
  if (status === 401) return "Command Code refused the key; check COMMANDCODE_API_KEY.";
  if (status === 402) return "The Command Code account has no balance; add credit to it.";
  if (status === 429) return "Command Code got too many requests; wait a moment, then try again.";
  if (isForbidden({ status, json })) return "Command Code did not allow the request; check that your plan has access to the API.";
  return null;
}

export const provider = Object.freeze({
  id: "commandcode",
  label: "Command Code",
  keyName: "COMMANDCODE_API_KEY",
  baseUrl: "https://api.commandcode.ai",
  baseUrlEnv: null,
  ready: true,
  builtinModels: Object.freeze([]),
  listRequests: Object.freeze([
    Object.freeze({ name: "models", path: LIST_PATH }),
    Object.freeze({ name: "client", path: `${LIST_PATH}?view=client` }),
  ]),
  readModels,
  chatPath: CHAT_PATH,
  messagesPath: MESSAGES_PATH,
  headers: ({ sessionId }) => ({ "CommandCode-Session-Id": sessionId }),
  authHeaders: (key) => ({ Authorization: `Bearer ${key}` }),
  adaptRequest,
  retryRequest: () => null,
  keepsReasoning: false,
  keyCheck,
  readKeyCheck,
  explainError,
  priceFactor: () => 1,
});
