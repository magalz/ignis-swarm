import { brokerHome, loadDotenv } from "../broker/config.mjs";

export const DEEPSEEK_MODELS = Object.freeze({
  "deepseek-chat": Object.freeze({
    id: "deepseek-chat",
    contextWindow: 131072,
    maxOutputTokens: 8192,
    reasoning: false,
    estInputUsdPer1M: 0.27,
    estCacheHitUsdPer1M: 0.07,
    estOutputUsdPer1M: 1.10,
  }),
  "deepseek-reasoner": Object.freeze({
    id: "deepseek-reasoner",
    contextWindow: 131072,
    maxOutputTokens: 65536,
    reasoning: true,
    estInputUsdPer1M: 0.55,
    estCacheHitUsdPer1M: 0.14,
    estOutputUsdPer1M: 2.19,
  }),
});

export const WORKER_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
export const VALID_WORKER_MODELS = new Set(Object.keys(DEEPSEEK_MODELS));
export const VALID_PERMISSION_MODES = new Set(["accept-edits", "sandbox", "full"]);
export const VALID_ISOLATION_MODES = new Set(["worktree", "shared"]);
export const VALID_DIFF_MODES = new Set(["diff", "check", "apply"]);
export const VALID_WORKER_STATES = new Set(["starting", "working", "waiting", "error", "stopped"]);
export const VALID_UI_ACTIONS = new Set(["cancel", "stop", "send"]);
export const VALID_WORKER_ERROR_KINDS = new Set(["validation", "config", "not_found", "conflict"]);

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

export const WORKERS_UI_URI = "ui://ignis-swarm/workers.html";
export const WORKERS_UI_MIME = "text/html;profile=mcp-app";

const CHILD_ENV_ALLOWLIST = new Set([
  "PATH",
  "PATHEXT",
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

export function validateWorkerModel(model) {
  if (typeof model !== "string" || !VALID_WORKER_MODELS.has(model)) {
    throw new WorkerError("validation", `Invalid worker model: ${String(model)}`);
  }
  return model;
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

export function estimateCostUsd(model, usage) {
  const spec = DEEPSEEK_MODELS[model];
  if (!spec || !usage || typeof usage !== "object") return 0;

  const totalInput = nonNegativeNumber(usage.inputTokens ?? usage.prompt_tokens);
  const cachedInput = nonNegativeNumber(usage.cachedReadTokens ?? usage.prompt_cache_hit_tokens);
  const uncachedInput =
    usage.prompt_cache_miss_tokens !== undefined
      ? nonNegativeNumber(usage.prompt_cache_miss_tokens)
      : Math.max(0, totalInput - cachedInput);
  const outputTokens = nonNegativeNumber(usage.outputTokens ?? usage.completion_tokens);

  const cost =
    (uncachedInput * spec.estInputUsdPer1M +
      cachedInput * spec.estCacheHitUsdPer1M +
      outputTokens * spec.estOutputUsdPer1M) /
    1_000_000;

  return Math.round(cost * 1_000_000) / 1_000_000;
}

export function resolveDeepSeekApiKey(home = brokerHome(), env = process.env) {
  if (env && typeof env.DEEPSEEK_API_KEY === "string") {
    const trimmed = env.DEEPSEEK_API_KEY.trim();
    if (trimmed) return trimmed;
  }
  if (typeof home === "string" && home.trim()) {
    const fromDotenv = loadDotenv(home).get("DEEPSEEK_API_KEY");
    if (typeof fromDotenv === "string") {
      const trimmed = fromDotenv.trim();
      if (trimmed) return trimmed;
    }
  }
  return null;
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
  return out;
}

export function redactSecretValues(text, secrets) {
  if (typeof text !== "string" || !text) return text ?? "";
  if (!secrets) return text;
  const list = typeof secrets === "string" ? [secrets] : [...secrets];
  const candidates = list
    .filter((s) => typeof s === "string" && s.length >= 4)
    .sort((a, b) => b.length - a.length);
  let result = text;
  for (const secret of candidates) {
    result = result.replaceAll(secret, "***");
  }
  return result;
}
