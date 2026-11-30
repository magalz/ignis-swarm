import fs from "node:fs";
import path from "node:path";
import {
  isIsoTimestamp,
  isPlainObject,
  lstatOrNull,
  stripBom,
  writePrivateFileAtomic,
} from "./common.mjs";
import { parseJsonSafely } from "../broker/trust.mjs";

export const PLUGIN_REPO_URL = "https://github.com/magalz/ignis-swarm";
export const DEFAULT_RELEASE_URL = "https://github.com/magalz/ignis-swarm/releases/latest";
export const RELEASE_TAG_BASE_URL = "https://github.com/magalz/ignis-swarm/releases/tag/v";
export const UPDATE_STATE_FILE = "update-state.json";
export const CHECK_TTL_MS = 24 * 60 * 60 * 1000;
export const ERROR_BACKOFF_MS = 6 * 60 * 60 * 1000;
export const SNOOZE_DEFAULT_HOURS = 24;
export const SNOOZE_MAX_HOURS = 720;
export const MAX_SKIPPED_VERSIONS = 50;
export const MAX_UPDATE_STATE_BYTES = 16_384;
export const SESSION_CHECK_TIMEOUT_MS = 1200;
export const CLI_CHECK_TIMEOUT_MS = 5000;

const MAX_PLUGIN_JSON_BYTES = 65_536;
const STABLE_SEMVER_RE = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
const RELEASE_TAG_PATH_RE = /\/releases\/tag\/v?((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))$/;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const STATE_KEYS = new Set([
  "version",
  "lastCheckedAt",
  "lastErrorAt",
  "latestVersion",
  "snoozeUntil",
  "skippedVersions",
]);

export function parseStableSemver(value) {
  if (typeof value !== "string") return null;
  const stripped = value.startsWith("v") || value.startsWith("V") ? value.slice(1) : value;
  if (!STABLE_SEMVER_RE.test(stripped)) return null;
  const parts = stripped.split(".");
  for (const part of parts) {
    if (!Number.isSafeInteger(Number(part))) return null;
  }
  return stripped;
}

export function compareSemver(a, b) {
  const pa = parseStableSemver(a);
  const pb = parseStableSemver(b);
  if (!pa || !pb) {
    throw new Error(`invalid stable semver: ${JSON.stringify(a)}, ${JSON.stringify(b)}`);
  }
  const aParts = pa.split(".").map(Number);
  const bParts = pb.split(".").map(Number);
  for (let i = 0; i < 3; i += 1) {
    if (aParts[i] < bParts[i]) return -1;
    if (aParts[i] > bParts[i]) return 1;
  }
  return 0;
}

export function releaseTagUrl(version) {
  const normalized = parseStableSemver(version);
  if (!normalized) {
    throw new Error(`invalid stable semver: ${JSON.stringify(version)}`);
  }
  return `${RELEASE_TAG_BASE_URL}${normalized}`;
}

export function resolveReleaseUrl(preferredVersion = null, fallbackVersion = null) {
  if (parseStableSemver(preferredVersion)) return releaseTagUrl(preferredVersion);
  if (parseStableSemver(fallbackVersion)) return releaseTagUrl(fallbackVersion);
  return DEFAULT_RELEASE_URL;
}

export function isUpdateCheckDisabledByEnv(env = process.env) {
  const raw = typeof env?.IGNIS_DISABLE_UPDATE_CHECK === "string" ? env.IGNIS_DISABLE_UPDATE_CHECK.trim().toLowerCase() : "";
  return raw === "1" || raw === "true";
}

export function resolveUpdateCheckUrl(env = process.env) {
  const raw = typeof env?.IGNIS_UPDATE_URL === "string" ? env.IGNIS_UPDATE_URL.trim() : "";
  return raw || DEFAULT_RELEASE_URL;
}

export function readInstalledVersion(pluginRoot) {
  if (typeof pluginRoot !== "string" || !pluginRoot) return null;
  const file = path.join(pluginRoot, "plugin.json");
  let stat;
  try {
    stat = lstatOrNull(file, { missingCodes: ["ENOENT", "ENOTDIR"] });
  } catch {
    return null;
  }
  if (!stat || stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_PLUGIN_JSON_BYTES) {
    return null;
  }
  try {
    const bytes = fs.readFileSync(file);
    if (bytes.length > MAX_PLUGIN_JSON_BYTES) return null;
    const parsed = parseJsonSafely(stripBom(bytes.toString("utf8")));
    if (!isPlainObject(parsed)) return null;
    return parseStableSemver(parsed.version);
  } catch {
    return null;
  }
}

export function updateStatePath(dataDir) {
  return path.join(dataDir, UPDATE_STATE_FILE);
}

export function defaultUpdateState() {
  return {
    version: 1,
    lastCheckedAt: null,
    lastErrorAt: null,
    latestVersion: null,
    snoozeUntil: null,
    skippedVersions: [],
  };
}

function assertNullableIso(value, field) {
  if (value !== null && !isIsoTimestamp(value)) {
    throw new Error(`invalid ${field}: must be null or ISO timestamp`);
  }
}

function validateUpdateState(raw) {
  if (!isPlainObject(raw)) {
    throw new Error("update state must be a JSON object");
  }
  for (const key of Object.keys(raw)) {
    if (!STATE_KEYS.has(key)) {
      throw new Error(`unknown update state key: ${key}`);
    }
  }
  if (raw.version !== 1) {
    throw new Error("update state version must be 1");
  }
  assertNullableIso(raw.lastCheckedAt, "lastCheckedAt");
  assertNullableIso(raw.lastErrorAt, "lastErrorAt");
  assertNullableIso(raw.snoozeUntil, "snoozeUntil");
  if (raw.latestVersion !== null) {
    if (typeof raw.latestVersion !== "string" || parseStableSemver(raw.latestVersion) !== raw.latestVersion) {
      throw new Error("invalid latestVersion: must be null or strict stable semver");
    }
  }
  if (!Array.isArray(raw.skippedVersions)) {
    throw new Error("skippedVersions must be an array");
  }
  if (raw.skippedVersions.length > MAX_SKIPPED_VERSIONS) {
    throw new Error(`skippedVersions exceeds max length of ${MAX_SKIPPED_VERSIONS}`);
  }
  const seen = new Set();
  for (const item of raw.skippedVersions) {
    if (typeof item !== "string" || parseStableSemver(item) !== item) {
      throw new Error("skippedVersions entries must be strict stable semver strings");
    }
    if (seen.has(item)) {
      throw new Error(`duplicate skippedVersions entry: ${item}`);
    }
    seen.add(item);
  }
  return {
    version: 1,
    lastCheckedAt: raw.lastCheckedAt,
    lastErrorAt: raw.lastErrorAt,
    latestVersion: raw.latestVersion,
    snoozeUntil: raw.snoozeUntil,
    skippedVersions: [...raw.skippedVersions],
  };
}

export function readUpdateState(dataDir) {
  const file = updateStatePath(dataDir);
  let stat;
  try {
    stat = lstatOrNull(file, { missingCodes: ["ENOENT", "ENOTDIR"] });
  } catch (err) {
    return {
      state: defaultUpdateState(),
      exists: true,
      invalid: true,
      isSymlink: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
  if (!stat) {
    return {
      state: defaultUpdateState(),
      exists: false,
      invalid: false,
      isSymlink: false,
      error: null,
    };
  }
  if (stat.isSymbolicLink()) {
    return {
      state: defaultUpdateState(),
      exists: true,
      invalid: true,
      isSymlink: true,
      error: "update state path must not be a symlink",
    };
  }
  if (!stat.isFile()) {
    return {
      state: defaultUpdateState(),
      exists: true,
      invalid: true,
      isSymlink: false,
      error: "update state path must be a regular file",
    };
  }
  if (stat.size > MAX_UPDATE_STATE_BYTES) {
    return {
      state: defaultUpdateState(),
      exists: true,
      invalid: true,
      isSymlink: false,
      error: `update state exceeds ${MAX_UPDATE_STATE_BYTES} bytes`,
    };
  }
  try {
    const bytes = fs.readFileSync(file);
    if (bytes.length > MAX_UPDATE_STATE_BYTES) {
      return {
        state: defaultUpdateState(),
        exists: true,
        invalid: true,
        isSymlink: false,
        error: `update state exceeds ${MAX_UPDATE_STATE_BYTES} bytes`,
      };
    }
    const parsed = parseJsonSafely(stripBom(bytes.toString("utf8")));
    const state = validateUpdateState(parsed);
    return {
      state,
      exists: true,
      invalid: false,
      isSymlink: false,
      error: null,
    };
  } catch (err) {
    return {
      state: defaultUpdateState(),
      exists: true,
      invalid: true,
      isSymlink: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function writeUpdateState(dataDir, state) {
  const normalized = validateUpdateState(state);
  const file = updateStatePath(dataDir);
  const stat = lstatOrNull(file, { missingCodes: ["ENOENT", "ENOTDIR"] });
  if (stat) {
    if (stat.isSymbolicLink()) {
      throw new Error("refusing to write update state: target is a symlink");
    }
    if (!stat.isFile()) {
      throw new Error("refusing to write update state: target is not a regular file");
    }
  }
  const payload = `${JSON.stringify(normalized, null, 2)}\n`;
  if (Buffer.byteLength(payload, "utf8") > MAX_UPDATE_STATE_BYTES) {
    throw new Error(`update state exceeds ${MAX_UPDATE_STATE_BYTES} bytes`);
  }
  writePrivateFileAtomic(file, payload);
  return normalized;
}

export function shouldRefreshCache(state, nowMs = Date.now()) {
  if (state?.snoozeUntil) {
    const snoozeMs = Date.parse(state.snoozeUntil);
    if (!Number.isNaN(snoozeMs) && snoozeMs > nowMs) return false;
  }
  if (state?.lastCheckedAt) {
    const elapsed = nowMs - Date.parse(state.lastCheckedAt);
    if (elapsed >= 0 && elapsed < CHECK_TTL_MS) return false;
  }
  if (state?.lastErrorAt) {
    const errElapsed = nowMs - Date.parse(state.lastErrorAt);
    if (errElapsed >= 0 && errElapsed < ERROR_BACKOFF_MS) return false;
  }
  return true;
}

function isAllowedUpdateUrl(parsed) {
  if (parsed.protocol === "https:") return true;
  if (parsed.protocol === "http:") {
    return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  }
  return false;
}

export async function fetchLatestVersion({
  url = resolveUpdateCheckUrl(),
  timeoutMs = SESSION_CHECK_TIMEOUT_MS,
  fetchImpl = fetch,
} = {}) {
  let parsed;
  try {
    if (typeof url !== "string") return { ok: false, reason: "invalid_url" };
    parsed = new URL(url);
  } catch {
    return { ok: false, reason: "invalid_url" };
  }
  if (!isAllowedUpdateUrl(parsed)) {
    return { ok: false, reason: "invalid_url" };
  }
  let response;
  try {
    response = await fetchImpl(url, {
      method: "HEAD",
      redirect: "manual",
      headers: { "User-Agent": "ignis-swarm-update-check" },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    if (err?.name === "TimeoutError" || err?.name === "AbortError") {
      return { ok: false, reason: "timeout" };
    }
    return { ok: false, reason: "network_error" };
  }
  if (typeof response?.status !== "number") {
    return { ok: false, reason: "network_error" };
  }
  if (!REDIRECT_STATUSES.has(response.status)) {
    return { ok: false, reason: `http_${response.status}` };
  }
  const location = typeof response.headers?.get === "function" ? response.headers.get("location")?.trim() : "";
  if (!location) {
    return { ok: false, reason: "missing_location" };
  }
  let targetUrl;
  try {
    targetUrl = new URL(location, url);
  } catch {
    return { ok: false, reason: "no_stable_release" };
  }
  const match = RELEASE_TAG_PATH_RE.exec(targetUrl.pathname);
  if (!match) {
    return { ok: false, reason: "no_stable_release" };
  }
  const version = parseStableSemver(match[1]);
  if (!version) {
    return { ok: false, reason: "no_stable_release" };
  }
  return { ok: true, version };
}

export function applyCheckResult(state, result, nowMs = Date.now()) {
  const nowIso = new Date(nowMs).toISOString();
  const base = {
    version: 1,
    lastCheckedAt: state.lastCheckedAt ?? null,
    lastErrorAt: state.lastErrorAt ?? null,
    latestVersion: state.latestVersion ?? null,
    snoozeUntil: state.snoozeUntil ?? null,
    skippedVersions: Array.isArray(state.skippedVersions) ? [...state.skippedVersions] : [],
  };
  if (result?.ok === true) {
    const version = parseStableSemver(result.version);
    if (!version) {
      throw new Error(`invalid stable semver: ${JSON.stringify(result.version)}`);
    }
    return {
      ...base,
      lastCheckedAt: nowIso,
      lastErrorAt: null,
      latestVersion: version,
    };
  }
  return {
    ...base,
    lastErrorAt: nowIso,
  };
}

export function applySnooze(state, { hours = SNOOZE_DEFAULT_HOURS, nowMs = Date.now() } = {}) {
  if (!Number.isInteger(hours) || hours < 1 || hours > SNOOZE_MAX_HOURS) {
    throw new Error(`snooze hours must be an integer between 1 and ${SNOOZE_MAX_HOURS}`);
  }
  return {
    version: 1,
    lastCheckedAt: state.lastCheckedAt ?? null,
    lastErrorAt: state.lastErrorAt ?? null,
    latestVersion: state.latestVersion ?? null,
    snoozeUntil: new Date(nowMs + hours * 3_600_000).toISOString(),
    skippedVersions: Array.isArray(state.skippedVersions) ? [...state.skippedVersions] : [],
  };
}

export function applySkipVersion(state, version) {
  const normalized = parseStableSemver(version);
  if (!normalized) {
    throw new Error(`invalid stable semver: ${JSON.stringify(version)}`);
  }
  const existing = Array.isArray(state.skippedVersions) ? state.skippedVersions : [];
  const filtered = existing.filter((entry) => entry !== normalized);
  filtered.push(normalized);
  const capped = filtered.length > MAX_SKIPPED_VERSIONS ? filtered.slice(filtered.length - MAX_SKIPPED_VERSIONS) : filtered;
  return {
    version: 1,
    lastCheckedAt: state.lastCheckedAt ?? null,
    lastErrorAt: state.lastErrorAt ?? null,
    latestVersion: state.latestVersion ?? null,
    snoozeUntil: null,
    skippedVersions: capped,
  };
}

export function shouldNotifyUpdate({
  enabled,
  currentVersion,
  state,
  nowMs = Date.now(),
  disabledByEnv = false,
}) {
  if (disabledByEnv || enabled !== true) return null;
  const current = parseStableSemver(currentVersion);
  const latest = parseStableSemver(state?.latestVersion);
  if (!current || !latest) return null;
  if (compareSemver(latest, current) <= 0) return null;
  if (state.snoozeUntil && Date.parse(state.snoozeUntil) > nowMs) return null;
  if (Array.isArray(state.skippedVersions) && state.skippedVersions.includes(latest)) return null;
  return {
    currentVersion: current,
    latestVersion: latest,
    releaseUrl: releaseTagUrl(latest),
  };
}
