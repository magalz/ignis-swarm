const LIST_PATH = "/v1/models?limit=1000";
export const ANTHROPIC_VERSION = "2026-10-21";
const EFFORT_LEVELS = Object.freeze(["low", "medium", "high", "xhigh", "max"]);

const NO_CREDIT = "The Anthropic account has no credit or a billing problem; add credit to it in the Claude Console.";
const SPEND_LIMIT = "The spend limit of the Anthropic account is reached; raise it in the Claude Console, or choose another provider.";
const SENTENCES = Object.freeze([
  [401, "authentication_error", "Anthropic refused the key; check ANTHROPIC_API_KEY."],
  [402, "billing_error", NO_CREDIT],
  [403, "permission_error", "Anthropic did not allow the request; check the access of the key in the Claude Console."],
  [404, "not_found_error", "Anthropic does not offer this model to your account; choose another model."],
  [429, "rate_limit_error", "Anthropic got too many requests; wait a moment, then try again."],
  [529, "overloaded_error", "Anthropic is overloaded; wait a moment, then try again."],
]);

function positiveInt(value) {
  return Number.isInteger(value) && value > 0 ? value : null;
}

function readEfforts({ effort, thinking } = {}) {
  if (thinking?.types?.adaptive?.supported !== true) return null;
  const levels = EFFORT_LEVELS.filter((level) => effort?.[level]?.supported === true);
  return levels.length > 0 ? Object.freeze(levels) : null;
}

function readModel(entry) {
  return Object.freeze({
    id: entry.id,
    name: typeof entry.display_name === "string" && entry.display_name ? entry.display_name : entry.id,
    contextWindow: positiveInt(entry.max_input_tokens),
    maxOutputTokens: positiveInt(entry.max_tokens),
    efforts: readEfforts(entry.capabilities ?? undefined),
    defaultEffort: null,
    format: "messages",
    prices: null,
  });
}

function readModels({ models }) {
  const entries = Array.isArray(models?.data) ? models.data : [];
  const specs = entries.filter((entry) => typeof entry?.id === "string" && entry.id).map(readModel);
  if (specs.length === 0) {
    throw new Error("Anthropic gave no usable model list");
  }
  return specs;
}

function readKeyCheck({ status, json }) {
  if (status === 401) return "refused";
  return status === 200 && Array.isArray(json?.data) ? "ok" : "unavailable";
}

function explainError({ status, json }) {
  const { type, code, message, details } = json?.error ?? {};
  const text = typeof message === "string" ? message : "";
  if (text.includes("credit balance is too low")) return NO_CREDIT;
  if (details?.error_code === "enforced_spend_limit_reached" || text.startsWith("You have reached your specified")) {
    return SPEND_LIMIT;
  }
  const known =
    SENTENCES.find(([, name]) => name === type || name === code) ?? SENTENCES.find(([number]) => number === status);
  return known ? known[2] : null;
}

export const provider = Object.freeze({
  id: "anthropic",
  label: "Anthropic",
  keyName: "ANTHROPIC_API_KEY",
  baseUrl: "https://api.anthropic.com",
  baseUrlEnv: null,
  ready: true,
  builtinModels: Object.freeze([]),
  listRequests: Object.freeze([Object.freeze({ name: "models", path: LIST_PATH })]),
  readModels,
  messagesPath: "/v1/messages",
  headers: () => ({ "anthropic-version": ANTHROPIC_VERSION }),
  authHeaders: (key) => ({ "x-api-key": key }),
  keyCheck: () => ({ method: "GET", path: LIST_PATH, body: null }),
  readKeyCheck,
  explainError,
  priceFactor: () => 1,
});
