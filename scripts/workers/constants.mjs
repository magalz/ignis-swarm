import { brokerHome, loadDotenv } from "../broker/config.mjs";
import { EFFORT_RE, MODEL_ID_RE, PROVIDER_KEY_NAMES, WORKER_PROVIDERS, providerOf } from "./providers/index.mjs";

export { EFFORT_RE, MODEL_ID_RE };

export const DEEPSEEK_MODELS = Object.freeze(
  Object.fromEntries(providerOf("deepseek").builtinModels.map((spec) => [spec.id, spec])),
);

export const DEFAULT_WORKER_MODEL = "deepseek-flash";

export const WORKER_ID_RE = /^(?!user$)[a-z0-9][a-z0-9_-]{0,31}$/;
export const SWARM_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
export const NATIVE_MEMBER_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
export const REVIEW_RUN_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const VALID_WORKER_MODELS = new Set(Object.keys(DEEPSEEK_MODELS));
export const VALID_PERMISSION_MODES = new Set(["accept-edits", "sandbox", "full"]);
export const VALID_ISOLATION_MODES = new Set(["worktree", "shared"]);
export const VALID_DIFF_MODES = new Set(["diff", "check", "apply"]);
export const VALID_WORKER_STATES = new Set(["starting", "working", "waiting", "error", "stopped"]);
export const VALID_UI_ACTIONS = new Set(["cancel", "stop", "send"]);
export const VALID_WORKER_ERROR_KINDS = new Set(["validation", "config", "not_found", "conflict"]);
export const VALID_WORKER_SOURCES = new Set(["deepseek", "native", "reviewer"]);
export const VALID_SOURCE_FILTERS = new Set(["all", "deepseek", "native", "reviewer"]);
export const VALID_REVIEW_RUN_ROLES = new Set(["plan", "blind", "acceptance"]);
export const VALID_REVIEW_RUN_STATES = new Set(["running", "passed", "issues", "blocked", "handoff", "cancelled"]);

export class WorkerError extends Error {
  constructor(kind, message) {
    if (!VALID_WORKER_ERROR_KINDS.has(kind)) {
      throw new Error(`Invalid WorkerError kind: ${String(kind)}`);
    }
    super(message);
    this.name = "WorkerError";
    this.kind = kind;
  }
}

export const DEFAULT_MAX_WORKERS = 4;
export const MAX_WORKERS_LIMIT = 8;
export const MAX_EVENTS_PER_WORKER = 250;
export const MAX_DIFF_PREVIEW_BYTES = 128 * 1024;
export const MAX_SNAPSHOT_BYTES = 512 * 1024;
export const MAX_BOARD_MESSAGES = 100;
export const MAX_REVIEW_RUNS = 20;
export const MAX_REVIEW_EVENTS = 100;
export const MAX_REVIEW_EVENT_BYTES = 4096;
export const MAX_REVIEW_OUTPUT_PREVIEW_CHARS = 8000;
export const MAX_TRANSCRIPT_TAIL_BYTES = 512 * 1024;
export const MAX_NATIVE_TRANSCRIPT_BYTES = 16 * 1024 * 1024;
export const NATIVE_TRANSCRIPT_SLACK_BYTES = 4 * 1024 * 1024;
export const MAX_NATIVE_TEXT_BYTES = 4096;
export const MAX_NATIVE_TOOL_BYTES = 1024;
export const MAX_POSTS_PER_WORKER = 40;
export const MAX_POST_BYTES = 16 * 1024;
export const MASKED_HELD_CHARS = 8;
export const COORDINATOR_ID = "native:coordinator";
export const PANEL_USER_ID = "user";
export const REVIEW_RUN_TTL_MS = 24 * 60 * 60 * 1000;

export const WORKERS_UI_URI = "ui://ignis-swarm/workers.html";
export const WORKERS_UI_MIME = "text/html;profile=mcp-app";

export const CHILD_ENV_ALLOWLIST = new Set([
  "PATH",
  "PATHEXT",
  "NODEFAULTCURRENTDIRECTORYINEXEPATH",
  "HOME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "APPDATA",
  "LOCALAPPDATA",
  "TEMP",
  "TMP",
  "TMPDIR",
  "SYSTEMROOT",
  "COMSPEC",
  "WINDIR",
  "OS",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
  "SHELL",
  "USER",
  "USERNAME",
  "LOGNAME",
  "NODE_ENV",
  "NO_COLOR",
  "FORCE_COLOR",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
]);

function nonNegativeNumber(value) {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? num : 0;
}

export function validateWorkerId(id) {
  if (typeof id !== "string" || !WORKER_ID_RE.test(id)) {
    throw new WorkerError("validation", `Invalid worker ID: ${String(id)}`);
  }
  return id;
}

export function validateModelId(model) {
  if (typeof model !== "string" || !MODEL_ID_RE.test(model)) {
    throw new WorkerError("validation", `Invalid worker model: ${String(model)}`);
  }
  return model;
}

export function validateWorkerProvider(provider, providers = WORKER_PROVIDERS) {
  const entry = providers.get(provider);
  if (!entry) {
    const ready = [...providers.values()].filter((known) => known.ready).map((known) => known.id);
    throw new WorkerError("validation", `Unknown provider: ${String(provider)} (accepted providers: ${ready.join(", ")})`);
  }
  if (!entry.ready) {
    throw new WorkerError("validation", `${entry.label} is not ready to be used by workers yet`);
  }
  return provider;
}

export function validateWorkerEffort(effort) {
  if (typeof effort !== "string" || !EFFORT_RE.test(effort)) {
    throw new WorkerError("validation", `Invalid effort: ${String(effort)}`);
  }
  return effort;
}

export function validatePermissionAndIsolation(permissionMode, isolation) {
  if (typeof permissionMode !== "string" || !VALID_PERMISSION_MODES.has(permissionMode)) {
    throw new WorkerError("validation", `Invalid permission mode: ${String(permissionMode)}`);
  }
  if (typeof isolation !== "string" || !VALID_ISOLATION_MODES.has(isolation)) {
    throw new WorkerError("validation", `Invalid isolation mode: ${String(isolation)}`);
  }
  if (permissionMode === "full" && isolation === "shared") {
    throw new WorkerError("validation", 'Permission mode "full" cannot be combined with isolation "shared"');
  }
  return { permissionMode, isolation };
}

export function parseBoardItemId(id) {
  if (typeof id !== "string") {
    throw new WorkerError("validation", `Invalid board item ID: ${String(id)}`);
  }
  const trimmed = id.trim();
  if (!trimmed) {
    throw new WorkerError("validation", `Invalid board item ID: ${String(id)}`);
  }
  const colonIdx = trimmed.indexOf(":");
  if (colonIdx === -1) {
    if (!WORKER_ID_RE.test(trimmed)) {
      throw new WorkerError("validation", `Invalid board item ID: ${String(id)}`);
    }
    return { source: "deepseek", rawId: trimmed };
  }
  const prefix = trimmed.slice(0, colonIdx);
  const rawId = trimmed.slice(colonIdx + 1);
  if (prefix === "native") {
    if (!NATIVE_MEMBER_ID_RE.test(rawId)) {
      throw new WorkerError("validation", `Invalid board item ID: ${String(id)}`);
    }
    return { source: "native", rawId };
  }
  if (prefix === "reviewer") {
    if (!REVIEW_RUN_ID_RE.test(rawId)) {
      throw new WorkerError("validation", `Invalid board item ID: ${String(id)}`);
    }
    return { source: "reviewer", rawId };
  }
  throw new WorkerError("validation", `Invalid board item ID: ${String(id)}`);
}

export function validateBoardItemId(id) {
  const parsed = parseBoardItemId(id);
  return parsed.source === "deepseek" ? parsed.rawId : `${parsed.source}:${parsed.rawId}`;
}

export function validateSwarmId(id) {
  if (typeof id !== "string") {
    throw new WorkerError("validation", `Invalid swarm ID: ${String(id)}`);
  }
  const trimmed = id.trim();
  if (!SWARM_ID_RE.test(trimmed)) {
    throw new WorkerError("validation", `Invalid swarm ID: ${String(id)}`);
  }
  return trimmed;
}

export function validateReviewRunId(id) {
  if (typeof id !== "string") {
    throw new WorkerError("validation", `Invalid review run ID: ${String(id)}`);
  }
  const trimmed = id.trim();
  if (!REVIEW_RUN_ID_RE.test(trimmed)) {
    throw new WorkerError("validation", `Invalid review run ID: ${String(id)}`);
  }
  return trimmed;
}

export function validateSourceFilter(filter) {
  if (filter === undefined || filter === null) {
    return "all";
  }
  if (typeof filter !== "string") {
    throw new WorkerError("validation", `Invalid source filter: ${String(filter)}`);
  }
  const trimmed = filter.trim();
  if (!trimmed) {
    return "all";
  }
  if (!VALID_SOURCE_FILTERS.has(trimmed)) {
    throw new WorkerError("validation", `Invalid source filter: ${String(filter)}`);
  }
  return trimmed;
}

export function normalizeHostPath(rawPath, platform = process.platform) {
  if (typeof rawPath !== "string") return "";
  if (platform === "win32") {
    return rawPath.replace(/^\/([A-Za-z]:[\\/])/, "$1");
  }
  return rawPath;
}

export function truncateUtf8Buffer(buf, maxBytes) {
  if (!Buffer.isBuffer(buf)) return "";
  if (maxBytes === Infinity) return buf.toString("utf8");
  if (!Number.isFinite(maxBytes)) return "";
  const limit = Math.trunc(maxBytes);
  if (limit <= 0) return "";
  if (buf.length <= limit) return buf.toString("utf8");
  let end = limit;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1;
  return buf.subarray(0, end).toString("utf8");
}

export function truncateUtf8(text, maxBytes) {
  if (typeof text !== "string") return "";
  if (maxBytes === Infinity) return text;
  if (!Number.isFinite(maxBytes)) return "";
  const limit = Math.trunc(maxBytes);
  if (limit <= 0) return "";
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= limit) return text;
  return truncateUtf8Buffer(buf, limit);
}

function roundUsd(value) {
  return Math.round(value * 1_000_000) / 1_000_000;
}

export function estimateCostUsd(spec, usage, at, priceFactor = 1) {
  const prices = spec?.prices;
  if (!prices) return null;
  if (!usage || typeof usage !== "object") return 0;

  const cachedInput = nonNegativeNumber(usage.cachedReadTokens ?? usage.prompt_cache_hit_tokens);
  const uncachedInput = nonNegativeNumber(
    usage.inputTokens ?? usage.prompt_cache_miss_tokens ?? usage.prompt_tokens - cachedInput,
  );
  const cacheWriteTokens = nonNegativeNumber(usage.cacheWriteTokens);
  const outputTokens = nonNegativeNumber(usage.outputTokens ?? usage.completion_tokens);

  const cost =
    ((uncachedInput * prices.inputUsdPer1M +
      cachedInput * (prices.cachedReadUsdPer1M ?? prices.inputUsdPer1M) +
      cacheWriteTokens * (prices.cacheWriteUsdPer1M ?? prices.inputUsdPer1M) +
      outputTokens * prices.outputUsdPer1M) *
      priceFactor) /
    1_000_000;

  return roundUsd(cost);
}

function addCostUsd(a, b) {
  return a === null || b === null ? null : roundUsd(a + b);
}

export const PLAN_COSTS = Object.freeze({ estimatedCostUsd: null, costIncomplete: false });

export function openRequestCosts({ provider, spec, now }) {
  if (spec.plan) return { add() {}, read: () => ({ ...PLAN_COSTS, planLabel: spec.plan.label }) };
  const { priceFactor } = providerOf(provider);
  const sum = { estimatedCostUsd: estimateCostUsd(spec, null), costIncomplete: false };
  return {
    add(usage) {
      if (!usage) {
        sum.costIncomplete = true;
        return;
      }
      const at = now();
      sum.estimatedCostUsd = addCostUsd(sum.estimatedCostUsd, estimateCostUsd(spec, usage, at, priceFactor(at)));
    },
    read: () => ({ ...sum }),
  };
}

function sumPaidCosts(usages) {
  const known = usages.map((usage) => usage.estimatedCostUsd).filter((cost) => cost !== null);
  return {
    estimatedCostUsd: known.length === 0 && usages.length > 0 ? null : known.reduce(addCostUsd, 0),
    costIncomplete: known.length < usages.length || usages.some((usage) => usage.costIncomplete),
  };
}

export function sumWorkerCosts(usages) {
  const planLabel = usages.find((usage) => usage.planLabel)?.planLabel;
  if (!planLabel) return sumPaidCosts(usages);
  const paid = usages.filter((usage) => !usage.planLabel);
  return { ...(paid.length > 0 ? sumPaidCosts(paid) : PLAN_COSTS), planLabel };
}

export function sumPaidWorkerCosts(workers) {
  const paid = workers.filter((worker) => worker.billing !== "plan");
  if (paid.length > 0 || workers.length === 0) return sumPaidCosts(paid.map((worker) => worker.usage));
  const planLabels = [...new Set(workers.map((worker) => worker.planLabel ?? null))];
  return planLabels.some(Boolean) ? { ...PLAN_COSTS, planLabels } : PLAN_COSTS;
}

export function resolveProviderKey(providerId, home = brokerHome(), env = process.env) {
  const { keyName } = providerOf(providerId);
  if (env && typeof env[keyName] === "string") {
    const trimmed = env[keyName].trim();
    if (trimmed) return trimmed;
  }
  if (typeof home === "string" && home.trim()) {
    const fromDotenv = loadDotenv(home).get(keyName);
    if (typeof fromDotenv === "string") {
      const trimmed = fromDotenv.trim();
      if (trimmed) return trimmed;
    }
  }
  return null;
}

export function resolveDeepSeekApiKey(home, env) {
  return resolveProviderKey("deepseek", home, env);
}

export function buildWorkerChildEnv({ baseEnv = process.env, gatewayUrl, gatewayToken } = {}) {
  const out = {};
  if (baseEnv && typeof baseEnv === "object") {
    for (const [key, value] of Object.entries(baseEnv)) {
      if (!CHILD_ENV_ALLOWLIST.has(key.toUpperCase())) continue;
      if (value === undefined || value === null) continue;
      out[key] = String(value);
    }
  }
  if (gatewayUrl !== undefined && gatewayUrl !== null) {
    out.AGY_LLM_GATEWAY_URL = String(gatewayUrl);
  }
  if (gatewayToken !== undefined && gatewayToken !== null) {
    out.AGY_LLM_GATEWAY_API_KEY = String(gatewayToken);
  }
  out.AGY_LLM_GATEWAY_WIRE_PROTOCOL = "openai";
  out.IGNIS_SWARM_WORKER = "1";
  return out;
}

export function collectBrokerSecrets(home = brokerHome(), env = process.env, extraSecrets = null) {
  const secrets = new Set();
  if (typeof home === "string" && home.trim()) {
    try {
      const dotenv = loadDotenv(home);
      for (const value of dotenv.values()) {
        if (typeof value === "string" && value.length > 0) {
          secrets.add(value);
        }
      }
    } catch {}
  }
  for (const name of PROVIDER_KEY_NAMES) {
    const trimmed = typeof env?.[name] === "string" ? env[name].trim() : "";
    if (trimmed.length > 0) {
      secrets.add(trimmed);
    }
  }
  if (extraSecrets) {
    const list = typeof extraSecrets === "string" ? [extraSecrets] : [...extraSecrets];
    for (const item of list) {
      if (typeof item === "string" && item.length > 0) {
        secrets.add(item);
      }
    }
  }
  return [...secrets];
}

function foldCase(text) {
  return text.replace(/[^\u0130]+/g, (part) => part.toLowerCase()).replaceAll("\u03c2", "\u03c3");
}

function redactionCandidates(secrets) {
  if (!secrets) return [];
  const list = typeof secrets === "string" ? [secrets] : [...secrets];
  return list
    .map((s) =>
      s !== null && typeof s === "object"
        ? { value: s.value, ignoreCase: s.ignoreCase === true }
        : { value: s, ignoreCase: false },
    )
    .filter((s) => typeof s.value === "string" && s.value.length >= 4)
    .map((s) => ({ ...s, needle: s.ignoreCase ? foldCase(s.value) : s.value }))
    .sort((a, b) => b.value.length - a.value.length);
}

function haystackOf(text) {
  let folded = null;
  return (candidate) => {
    if (!candidate.ignoreCase) return text;
    folded ??= foldCase(text);
    return folded;
  };
}

function replaceFolded(text, needle) {
  const hay = foldCase(text);
  let out = "";
  let last = 0;
  for (let at = hay.indexOf(needle); at !== -1; at = hay.indexOf(needle, at + needle.length)) {
    out += `${text.slice(last, at)}***`;
    last = at + needle.length;
  }
  return out + text.slice(last);
}

export function redactSecretValues(text, secrets) {
  if (typeof text !== "string" || !text) return text ?? "";
  let result = text;
  for (const secret of redactionCandidates(secrets)) {
    result = secret.ignoreCase ? replaceFolded(result, secret.needle) : result.replaceAll(secret.needle, "***");
  }
  return result;
}

export function cutsSecret(text, at, secrets) {
  const haystack = haystackOf(text);
  return redactionCandidates(secrets).some((s) =>
    haystack(s).slice(Math.max(0, at - s.needle.length + 1), at + s.needle.length - 1).includes(s.needle),
  );
}

export function markSecrets(text, secrets) {
  const marks = new Uint8Array(text.length);
  const haystack = haystackOf(text);
  for (const secret of redactionCandidates(secrets)) {
    const hay = haystack(secret);
    let end = 0;
    for (let at = hay.indexOf(secret.needle); at !== -1; at = hay.indexOf(secret.needle, at + 1)) {
      marks.fill(1, Math.max(at, end), at + secret.needle.length);
      end = at + secret.needle.length;
    }
  }
  return marks;
}

export function hideMarked(text, marks) {
  let out = "";
  for (let at = 0; at < text.length; ) {
    const from = marks.indexOf(1, at);
    if (from === -1 || from >= text.length) return out + text.slice(at);
    out += `${text.slice(at, from)}***`;
    const to = marks.indexOf(0, from);
    at = to === -1 ? text.length : to;
  }
  return out;
}

export function heldSuffixLength(text, secrets) {
  const candidates = redactionCandidates(secrets);
  const haystack = haystackOf(text);
  let heldLength = 0;
  for (const secret of candidates) {
    const hay = haystack(secret);
    for (let length = Math.min(secret.needle.length - 1, text.length); length > heldLength; length -= 1) {
      if (hay.endsWith(secret.needle.slice(0, length))) heldLength = length;
    }
  }
  if (heldLength === 0) return 0;
  const cut = text.length - heldLength;
  const cutSecretStarts = candidates
    .map((secret) => haystack(secret).indexOf(secret.needle, cut - secret.needle.length + 1))
    .filter((start) => start !== -1);
  return text.length - Math.min(cut, ...cutSecretStarts);
}

export function splitRedactedText(text, secrets) {
  const cut = text.length - heldSuffixLength(text, secrets);
  return { shown: hideMarked(text.slice(0, cut), markSecrets(text, secrets)), held: text.slice(cut) };
}

export function endHeldText(held, secrets) {
  return held.length >= MASKED_HELD_CHARS ? "***" : redactSecretValues(held, secrets);
}

function jsonByteLength(obj) {
  return Buffer.byteLength(JSON.stringify(obj), "utf8");
}

export function trimArrayTailToFit(payload, container, key, limit) {
  if (!container || !Array.isArray(container[key]) || container[key].length === 0) {
    return false;
  }
  const allItems = container[key];
  let lo = 0;
  let hi = allItems.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    container[key] = allItems.slice(mid);
    if (jsonByteLength(payload) <= limit) {
      hi = mid;
    } else {
      lo = mid + 1;
    }
  }
  container[key] = allItems.slice(lo);
  return jsonByteLength(payload) <= limit;
}

function trimFeedToFit(payload, limit) {
  const { feed } = payload;
  if (!feed) return false;
  const total = feed.posts.length;
  feed.leftOut = total;
  const fits = trimArrayTailToFit(payload, feed, "posts", limit);
  feed.leftOut = total - feed.posts.length;
  return fits;
}

function trimStringFieldToFit(payload, container, key, limit, onTruncate) {
  if (!container || typeof container[key] !== "string" || container[key].length === 0) {
    return false;
  }
  const excess = jsonByteLength(payload) - limit;
  const currentBytes = Buffer.byteLength(container[key], "utf8");
  const targetBytes = Math.max(0, currentBytes - excess - 64);
  container[key] = truncateUtf8(container[key], targetBytes);
  onTruncate?.();
  while (container[key].length > 0 && jsonByteLength(payload) > limit) {
    const nextBytes = Math.floor(Buffer.byteLength(container[key], "utf8") / 2);
    container[key] = truncateUtf8(container[key], nextBytes);
  }
  return jsonByteLength(payload) <= limit;
}

export function boundSnapshotPayload(payload, maxBytes = MAX_SNAPSHOT_BYTES) {
  if (!payload || typeof payload !== "object") {
    return payload;
  }
  const limit = Number.isFinite(maxBytes) && maxBytes >= 0 ? Math.trunc(maxBytes) : MAX_SNAPSHOT_BYTES;
  if (jsonByteLength(payload) <= limit) {
    return payload;
  }

  if (trimArrayTailToFit(payload, payload.swarm, "boardMessages", limit)) {
    return payload;
  }

  if (trimArrayTailToFit(payload, payload.selected, "events", limit)) {
    return payload;
  }

  if (trimFeedToFit(payload, limit)) {
    return payload;
  }

  if (trimStringFieldToFit(payload, payload.selected?.review, "outputPreview", limit)) {
    return payload;
  }

  if (payload.selected && payload.selected.diff) {
    const diff = payload.selected.diff;
    if (
      trimStringFieldToFit(payload, diff, "patch", limit, () => {
        diff.truncated = true;
      })
    ) {
      return payload;
    }
    if (jsonByteLength(payload) > limit && typeof diff.stat === "string") {
      diff.stat = "";
      diff.truncated = true;
    }
    if (jsonByteLength(payload) > limit && Array.isArray(diff.files)) {
      diff.files = [];
      diff.truncated = true;
    }
    if (jsonByteLength(payload) <= limit) {
      return payload;
    }
  }

  if (Array.isArray(payload.workers)) {
    for (const w of payload.workers) {
      if (jsonByteLength(payload) <= limit) break;
      if (!w || typeof w !== "object") continue;
      if (typeof w.lastResponsePreview === "string" && w.lastResponsePreview.length > 0) {
        w.lastResponsePreview = "";
      }
      if (
        jsonByteLength(payload) > limit &&
        typeof w.lastError === "string" &&
        Buffer.byteLength(w.lastError, "utf8") > 256
      ) {
        w.lastError = truncateUtf8(w.lastError, 256);
      }
    }
    if (jsonByteLength(payload) > limit) {
      for (const w of payload.workers) {
        if (jsonByteLength(payload) <= limit) break;
        if (!w || typeof w !== "object") continue;
        if (typeof w.lastError === "string" && w.lastError.length > 0) {
          w.lastError = "";
        }
      }
    }
  }

  return payload;
}
