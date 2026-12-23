import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isPlainObject, writePrivateFileAtomic } from "../lib/common.mjs";
import { gitToplevel, headSha } from "../lib/git-changes.mjs";
import { MODEL_SLUG_RE, isDisallowedReviewModel } from "../lib/review-chain.mjs";

export const REVIEW_STATE_TTL_MS = 10 * 60 * 1000;
export const SWARM_RESUME_MAX_AGE_MS = 2 * 60 * 60 * 1000;
export const VALID_REVIEW_ROLES = new Set(["blind", "acceptance"]);
export const SWARM_HANDOFF_REFUSED =
  "swarm handoff not recorded: the gate will not accept this reviewer; start the runner again with --backend auto and without --start-index or --model";

const STATUSES = new Set(["swarm_handoff", "reviewed", "empty", "blocked"]);
const PRUNE_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const CHAIN_HASH_RE = /^[0-9a-f]{64}$/;

function assertValidRole(role) {
  if (!VALID_REVIEW_ROLES.has(role)) {
    throw new TypeError(`review state role must be one of ${[...VALID_REVIEW_ROLES].join(", ")}`);
  }
}

function isValidModelSlug(model) {
  return typeof model === "string" && MODEL_SLUG_RE.test(model) && !isDisallowedReviewModel(model);
}

function isValidAllowedSwarmModels(models) {
  return Array.isArray(models) && models.length > 0 && models.every(isValidModelSlug);
}

export function normalizeWorkspaceKey(dir) {
  const resolved = path.resolve(dir);
  let canonical = resolved;
  try {
    canonical = fs.realpathSync.native
      ? fs.realpathSync.native(resolved)
      : fs.realpathSync(resolved);
  } catch {
    canonical = resolved;
  }
  return process.platform === "win32" ? canonical.toLowerCase() : canonical;
}

function roleDirName(role) {
  assertValidRole(role);
  return role === "acceptance" ? "acceptance-review" : "blind-review";
}

function statePathForKey(dataDir, key, role = "blind") {
  const digest = crypto.createHash("sha256").update(key).digest("hex");
  return path.join(dataDir, roleDirName(role), `${digest}.json`);
}

export function reviewStatePath(dataDir, root, role = "blind") {
  return statePathForKey(dataDir, normalizeWorkspaceKey(root), role);
}

function removeQuietly(file) {
  try {
    fs.rmSync(file, { force: true });
  } catch {
    return;
  }
}

function pruneStale(dir, keep) {
  try {
    const now = Date.now();
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith(".json")) continue;
      const file = path.join(dir, name);
      if (file === keep) continue;
      try {
        if (Math.abs(now - fs.statSync(file).mtimeMs) > PRUNE_AGE_MS) removeQuietly(file);
      } catch {
        continue;
      }
    }
  } catch {
    return;
  }
}

function resumeFields({ startIndex, nextResumeIndex, chainHash }) {
  if (startIndex === undefined && nextResumeIndex === undefined && chainHash === undefined) return {};
  if (!Number.isInteger(startIndex) || startIndex < 0) {
    throw new TypeError("swarm_handoff startIndex must be a non-negative integer");
  }
  if (nextResumeIndex !== null && (!Number.isInteger(nextResumeIndex) || nextResumeIndex <= startIndex)) {
    throw new TypeError("swarm_handoff nextResumeIndex must be null or an integer greater than startIndex");
  }
  if (typeof chainHash !== "string" || !CHAIN_HASH_RE.test(chainHash)) {
    throw new TypeError("swarm_handoff chainHash must be a sha256 hex digest");
  }
  return { startIndex, nextResumeIndex, chainHash };
}

export function recordReviewState(
  dataDir,
  root,
  {
    status,
    reason = null,
    headSha: sha,
    nowMs = Date.now(),
    role = "blind",
    allowedSwarmModels = null,
    startIndex,
    nextResumeIndex,
    chainHash,
  } = {}
) {
  assertValidRole(role);
  if (!STATUSES.has(status)) {
    throw new TypeError(`review state status must be one of ${[...STATUSES].join(", ")}`);
  }
  if (typeof sha !== "string" || sha === "") {
    throw new TypeError("review state headSha must be a non-empty string");
  }
  let storedAllowedModels = null;
  if (status === "swarm_handoff") {
    if (!isValidAllowedSwarmModels(allowedSwarmModels)) {
      throw new TypeError("swarm_handoff requires a non-empty allowedSwarmModels array of valid non-disallowed slugs");
    }
    storedAllowedModels = [...allowedSwarmModels];
  } else if (allowedSwarmModels !== null && allowedSwarmModels !== undefined) {
    if (!isValidAllowedSwarmModels(allowedSwarmModels)) {
      throw new TypeError("allowedSwarmModels must be null or a non-empty array of valid non-disallowed slugs");
    }
    storedAllowedModels = [...allowedSwarmModels];
  }
  const key = normalizeWorkspaceKey(root);
  const record = {
    version: 1,
    role,
    key,
    status,
    reason,
    headSha: sha,
    timestampMs: nowMs,
    allowedSwarmModels: storedAllowedModels,
    ...(status === "swarm_handoff" ? resumeFields({ startIndex, nextResumeIndex, chainHash }) : {}),
  };
  const file = statePathForKey(dataDir, key, role);
  writePrivateFileAtomic(file, `${JSON.stringify(record)}\n`);
  pruneStale(path.dirname(file), file);
  return record;
}

export function readReviewState(dataDir, root, role = "blind") {
  assertValidRole(role);
  const key = normalizeWorkspaceKey(root);
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(statePathForKey(dataDir, key, role), "utf8"));
  } catch {
    return null;
  }
  if (!isPlainObject(parsed) || parsed.key !== key) return null;
  if (parsed.role !== undefined && parsed.role !== role) return null;
  return parsed;
}

function isFresh(record, nowMs, maxAgeMs = REVIEW_STATE_TTL_MS) {
  if (!Number.isFinite(record.timestampMs)) return false;
  const age = nowMs - record.timestampMs;
  return age >= 0 && age <= maxAgeMs;
}

export function reviewChainHash(steps) {
  const identity = steps.map((step) => [step.provider, step.model ?? null, step.effort ?? null]);
  return crypto.createHash("sha256").update(JSON.stringify(identity)).digest("hex");
}

export function isSwarmResumeAllowed(
  dataDir,
  root,
  { role, headSha: sha, configuredSteps, startIndex, nowMs = Date.now() }
) {
  if (configuredSteps.slice(0, startIndex).every((step) => step.provider === "agy")) return true;
  const record = readReviewState(dataDir, root, role);
  return (
    record?.status === "swarm_handoff" &&
    record.headSha === sha &&
    record.chainHash === reviewChainHash(configuredSteps) &&
    isFresh(record, nowMs, SWARM_RESUME_MAX_AGE_MS) &&
    (record.nextResumeIndex === startIndex || record.startIndex === startIndex)
  );
}

export function canPersistSwarmHandoff({ backend, resumeAllowed, configuredSteps, swarmSteps }) {
  if (backend !== "auto" || !resumeAllowed) return false;
  if (!Array.isArray(swarmSteps) || swarmSteps.length === 0) return false;
  const configuredModels = new Set(
    configuredSteps
      .filter((step) => step.provider === "agy" && typeof step.model === "string")
      .map((step) => step.model.toLowerCase())
  );
  return swarmSteps.every(
    (step) => typeof step?.model === "string" && configuredModels.has(step.model.toLowerCase())
  );
}

function satisfies(record, currentSha, nowMs, expectedChainHash) {
  if (!record || !STATUSES.has(record.status) || record.status === "blocked" || record.headSha !== currentSha) {
    return false;
  }
  if (!isFresh(record, nowMs)) return false;
  if (record.status !== "swarm_handoff") return true;
  if (!isValidAllowedSwarmModels(record.allowedSwarmModels)) return false;
  return expectedChainHash === null || record.chainHash === undefined || record.chainHash === expectedChainHash;
}

function intersectAllowedModels(modelLists) {
  if (modelLists.length === 0) return [];
  let intersection = [];
  const seenFirst = new Set();
  for (const model of modelLists[0]) {
    const lower = model.toLowerCase();
    if (seenFirst.has(lower)) continue;
    seenFirst.add(lower);
    intersection.push(model);
  }
  for (let i = 1; i < modelLists.length; i += 1) {
    const allowedSet = new Set(modelLists[i].map((model) => model.toLowerCase()));
    intersection = intersection.filter((model) => allowedSet.has(model.toLowerCase()));
  }
  return intersection;
}

export function reviewGateDecision(
  dataDir,
  dirs,
  { nowMs = Date.now(), env, role = "blind", requestedModel = null, expectedChainHash = null } = {}
) {
  assertValidRole(role);
  const supplied = (Array.isArray(dirs) ? dirs : []).filter((dir) => typeof dir === "string" && dir !== "");
  if (supplied.length === 0) {
    return {
      allow: false,
      missing: [],
      errors: [{ dir: null, message: "no workspace supplied" }],
      roots: [],
      allowedModels: [],
    };
  }
  const errors = [];
  const missing = [];
  const roots = new Map();
  for (const dir of supplied) {
    const top = gitToplevel(dir, { env });
    if (top.notGit) continue;
    if (top.error) {
      errors.push({ dir, message: top.error.message });
      continue;
    }
    const key = normalizeWorkspaceKey(top.root);
    if (!roots.has(key)) roots.set(key, top.root);
  }
  const handoffModelLists = [];
  for (const root of roots.values()) {
    let current;
    try {
      current = headSha(root, { env });
    } catch (err) {
      errors.push({ dir: root, message: err.message });
      continue;
    }
    const record = readReviewState(dataDir, root, role);
    if (!satisfies(record, current, nowMs, expectedChainHash)) {
      if (record && record.status === "blocked" && record.headSha === current && isFresh(record, nowMs)) {
        errors.push({
          dir: root,
          message: record.reason ? `review is blocked: ${record.reason}` : "review is blocked",
        });
      } else {
        missing.push(root);
      }
    } else if (record.status === "swarm_handoff") {
      handoffModelLists.push(record.allowedSwarmModels);
    }
  }
  const allowedModels = errors.length === 0 && missing.length === 0 ? intersectAllowedModels(handoffModelLists) : [];
  const normalizedRequested = typeof requestedModel === "string" ? requestedModel.trim().toLowerCase() : "";
  const modelAllowed =
    normalizedRequested !== "" && allowedModels.some((model) => model.toLowerCase() === normalizedRequested);
  return {
    allow: errors.length === 0 && missing.length === 0 && allowedModels.length > 0 && modelAllowed,
    missing,
    errors,
    roots: [...roots.values()],
    allowedModels,
  };
}
