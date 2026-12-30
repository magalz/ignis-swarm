import { BROKER_VERSION } from "../../broker/config.mjs";
import { provider as deepseek } from "./deepseek.mjs";

const LIST_PATH = "/inference/v1/models";
const CHAT_PATH = "/inference/openai/v1/chat/completions";
const GO_USAGE_PATH = "/inference/go/v1/usage";
const GO_LIST_PATH = "/inference/go/v1/models";
const GO_CHAT_PATH = "/inference/go/openai/v1/chat/completions";
const GO_PLAN = Object.freeze({ id: "opencode-go", label: "OpenCode Go" });
const GO_LIMITS = Object.freeze([
  ["rolling", "5-hour"],
  ["weekly", "weekly"],
  ["monthly", "monthly"],
]);
const LIMIT_STATUSES = new Set([402, 403, 429]);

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

function readList(list) {
  return (Array.isArray(list?.data) ? list.data : []).filter(isOffered).map(readModel);
}

function readModels({ models, planModels }) {
  const inPlan = readList(planModels).map((spec) => Object.freeze({ ...spec, prices: null, plan: GO_PLAN, chatPath: GO_CHAT_PATH }));
  const planIds = new Set(inPlan.map(({ id }) => id));
  const others = readList(models).filter(({ id }) => !planIds.has(id));
  const specs = inPlan.length > 0 ? [...inPlan, ...others.map((spec) => Object.freeze({ ...spec, outsidePlan: true }))] : others;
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
  if (!models?.length) return null;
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

function readUsage({ status, json }) {
  const usage = status === 200 ? json?.usage : null;
  return usage && typeof usage === "object" && !Array.isArray(usage) ? usage : null;
}

function readPlan(answer) {
  const { status, json } = answer;
  if (readUsage(answer)) return "active";
  if (status === 401) return "refused";
  return status === 403 && json?.error?.type === "EntitlementError" ? "none" : "unknown";
}

function mayBePlanLimit({ status, json }) {
  return LIMIT_STATUSES.has(status) || isEmptyBalance(json);
}

function explainLimit(usageAnswer) {
  const usage = readUsage(usageAnswer);
  const [last] = GO_LIMITS.filter(([name]) => usage?.[name]?.status === "rate-limited")
    .map(([name, label]) => ({ label, resetsAt: Date.parse(usage[name].resetsAt) || 0 }))
    .sort((a, b) => b.resetsAt - a.resetsAt);
  if (!last) return null;
  const reset = last.resetsAt ? `; it resets at ${new Date(last.resetsAt).toISOString()}` : "";
  return `The ${last.label} limit of your OpenCode Go plan is reached${reset}. Wait, or choose another model or provider in Settings.`;
}

function explainError({ status, json, spec, planUsage }) {
  const limit = planUsage ? explainLimit(planUsage) : null;
  if (limit) return limit;
  if (isFreeLimit(json)) return "The free models of OpenCode work only inside OpenCode; choose a paid model.";
  if (status === 402 || isEmptyBalance(json)) {
    if (spec?.plan) {
      return "OpenCode did not accept this request on your OpenCode Go plan; check the plan in the OpenCode console, or choose another model or provider in Settings.";
    }
    if (spec?.outsidePlan) {
      return "The OpenCode balance is empty, and this model is not part of your OpenCode Go plan; add balance in the OpenCode console, or choose another model or provider.";
    }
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
  planCheck: Object.freeze({
    path: GO_USAGE_PATH,
    listRequests: Object.freeze([Object.freeze({ name: "planModels", path: GO_LIST_PATH })]),
    read: readPlan,
    unknownMessage: "OpenCode did not say whether this key has the Go plan; try again later.",
    mayBeLimit: mayBePlanLimit,
  }),
  readModels,
  chatPath: CHAT_PATH,
  headers: ({ sessionId }) => ({ "x-opencode-session": sessionId, "User-Agent": `ignis-swarm/${BROKER_VERSION}` }),
  authHeaders: (key) => ({ Authorization: `Bearer ${key}` }),
  adaptRequest,
  retryRequest: () => null,
  keepsReasoning: true,
  keyCheck,
  readKeyCheck,
  explainError,
  priceFactor: () => 1,
});
