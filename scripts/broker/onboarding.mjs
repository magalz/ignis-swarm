import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import "../lib/program-lookup.mjs";
import { detectCli, resolvePlatformCommand, resolveWindowsExecutable } from "./adapters.mjs";
import { boundedEcho, isPlainObject, parseJsonObject, stripBom, writePrivateFileAtomic } from "../lib/common.mjs";
import {
  DEFAULT_AGY_GEMINI_MODEL,
  DEFAULT_CLAUDE_CLI_MODEL,
  DEFAULT_PHASE0_EFFORT,
  DEFAULT_PHASE4_EFFORT,
  DEFAULT_WORKER_MODELS,
  MODEL_SLUG_RE,
  VALID_REVIEW_EFFORTS,
  isDisallowedReviewModel,
  parseAgyModelsOutput,
  validateFallbackChain,
} from "../lib/review-chain.mjs";
import { newestCodexModels, probeClaudeModels } from "./cli-models.mjs";
import { describeServers, discoverLocalConfig, discoverMcpConfig } from "./config.mjs";
import { readTrustedLocalConfig } from "./trust.mjs";
import {
  DEFAULT_MAX_WORKERS,
  DEFAULT_WORKER_MODEL,
  EFFORT_RE,
  MAX_WORKERS_LIMIT,
  MODEL_ID_RE,
  VALID_WORKER_MODELS,
  resolveProviderKey,
} from "../workers/constants.mjs";
import { READY_PROVIDER_IDS, WORKER_PROVIDERS, WORKER_PROVIDER_IDS } from "../workers/providers/index.mjs";

const VALID_TRACKER_KINDS = new Set(["none", "linear", "itsaplan", "github", "other"]);
export const VALID_REVIEW_STRATEGIES = new Set([
  "chain",
  "antigravity_gemini_only",
  "antigravity_first",
  "headless_always",
]);
const LEGACY_REVIEW_STRATEGIES = new Set([
  "antigravity_gemini_only",
  "antigravity_first",
  "headless_always",
]);
const HEADLESS_STRATEGIES = new Set(["antigravity_first", "headless_always"]);
const PLAN_NO_CHAIN_STRATEGIES = new Set(["disabled", "native_subagent"]);

const VALID_HEADLESS_BACKENDS = new Set(["claude", "codex"]);
const RETIRED_DEEPSEEK_MODELS = new Set(["deepseek-chat", "deepseek-reasoner"]);
export const VALID_PLAN_REVIEW_STRATEGIES = new Set([
  "disabled",
  "chain",
  "native_subagent",
  "headless_always",
]);
export { MODEL_SLUG_RE, VALID_REVIEW_EFFORTS, detectCli };
export const VALID_PLAN_REVIEW_EFFORTS = VALID_REVIEW_EFFORTS;
const MAX_CHAIN_PROBLEM_LENGTH = 160;
const AGY_MODELS_TIMEOUT_MS = 15_000;
const MAX_AGY_ERROR_LENGTH = 160;
const RESET_HINT = 'correct the file, or run "ignis-broker onboarding --reset" to discard every saved choice';
const STATE_KEYS = new Set([
  "version",
  "completed",
  "skipped",
  "completedAt",
  "brokerManagedServers",
  "tracker",
  "trackers",
  "memtrace",
  "reviewRouting",
  "compaction",
  "planReview",
  "executionModes",
  "updateAlerts",
  "externalCli",
  "codeIntelligence",
  "workers",
]);

export function onboardingPath(dataDir) {
  return path.join(dataDir, "onboarding.json");
}

export function defaultOnboardingState() {
  return {
    version: 1,
    completed: false,
    skipped: false,
    completedAt: null,
    brokerManagedServers: [],
    tracker: { kind: "none", mcpServer: null },
    trackers: [],
    memtrace: { enabled: false },
    reviewRouting: {
      strategy: "chain",
      fallbackChain: [{ provider: "agy", model: DEFAULT_AGY_GEMINI_MODEL, effort: null }],
      headlessBackend: null,
      headlessModel: null,
      effort: DEFAULT_PHASE4_EFFORT,
    },
    compaction: { transcriptThresholdKb: 550 },
    planReview: {
      strategy: "disabled",
      fallbackChain: null,
      headlessBackend: null,
      headlessModel: null,
      effort: DEFAULT_PHASE0_EFFORT,
    },
    executionModes: {
      paidPlan: null,
    },
    updateAlerts: {
      enabled: false,
    },
    externalCli: {
      planOnly: false,
    },
    codeIntelligence: {
      server: null,
    },
    workers: {
      enabled: false,
      provider: "deepseek",
      defaultModel: DEFAULT_WORKER_MODEL,
      maxWorkers: DEFAULT_MAX_WORKERS,
      sandbox: true,
      allowExtraUsage: false,
    },
  };
}

function normalizeTrackerEntry(entry) {
  if (!entry || typeof entry !== "object") {
    throw new Error("invalid tracker entry");
  }
  const kind = entry.kind ?? "none";
  if (!VALID_TRACKER_KINDS.has(kind)) {
    throw new Error(`invalid tracker.kind: ${boundedEcho(kind)}`);
  }
  return {
    kind,
    mcpServer: typeof entry.mcpServer === "string" ? entry.mcpServer : null,
  };
}

function isValidHeadlessModel(value) {
  return (
    value === null ||
    (typeof value === "string" && MODEL_SLUG_RE.test(value) && !isDisallowedReviewModel(value))
  );
}

function isServerChoice(value) {
  return value === null || (typeof value === "string" && value.trim() !== "");
}

function isMemtraceServer(name) {
  return /memtrace/i.test(name ?? "");
}

function normalizeCodeIntelligence({ codeIntelligence, memtrace }) {
  if (codeIntelligence === undefined) return { server: memtrace?.enabled ? "memtrace" : null };
  const server = codeIntelligence?.server ?? null;
  return { server: isServerChoice(server) ? server : null };
}

function matches(value, pattern) {
  return typeof value === "string" && pattern.test(value);
}

function isRetiredWorkerModel(provider, model) {
  return (provider === null || provider === "deepseek") && RETIRED_DEEPSEEK_MODELS.has(model);
}

function normalizeWorkerChoice(stored) {
  if (!isPlainObject(stored)) {
    const { provider, defaultModel } = defaultOnboardingState().workers;
    return { provider, defaultModel };
  }
  const provider = WORKER_PROVIDERS.has(stored.provider) ? stored.provider : null;
  if (!matches(stored.defaultModel, MODEL_ID_RE) || isRetiredWorkerModel(provider, stored.defaultModel)) {
    return { provider, defaultModel: provider === null || provider === "deepseek" ? DEFAULT_WORKER_MODEL : null };
  }
  return {
    provider,
    defaultModel: stored.defaultModel,
    ...(matches(stored.defaultEffort, EFFORT_RE) ? { defaultEffort: stored.defaultEffort } : {}),
  };
}

function normalizeWorkers(stored) {
  const base = defaultOnboardingState().workers;
  return {
    enabled: typeof stored?.enabled === "boolean" ? stored.enabled : base.enabled,
    ...normalizeWorkerChoice(stored),
    maxWorkers:
      Number.isInteger(stored?.maxWorkers) && stored.maxWorkers >= 1 && stored.maxWorkers <= MAX_WORKERS_LIMIT
        ? stored.maxWorkers
        : base.maxWorkers,
    sandbox: typeof stored?.sandbox === "boolean" ? stored.sandbox : base.sandbox,
    allowExtraUsage: stored?.allowExtraUsage === true,
  };
}

function mergeWorkers(current, patch) {
  if (!isPlainObject(patch)) return current;
  const merged = { ...current, ...patch };
  const isNewProvider = merged.provider !== current.provider;
  if (isNewProvider && patch.defaultModel === undefined) {
    throw new Error(
      `invalid onboarding state: a new workers.provider needs workers.defaultModel, a model of ${merged.provider}; the saved model belongs to the old provider`
    );
  }
  if (isRetiredWorkerModel(merged.provider, patch.defaultModel)) {
    throw new Error(
      `invalid onboarding state: workers.defaultModel "${patch.defaultModel}" is retired; choose another one, such as ${[...VALID_WORKER_MODELS].join(", ")}`
    );
  }
  if ((isNewProvider || merged.defaultModel !== current.defaultModel) && patch.defaultEffort === undefined) {
    delete merged.defaultEffort;
  }
  return merged;
}

function cloneChainStep(step) {
  return {
    provider: step.provider,
    model: step.model ?? null,
    effort: step.effort ?? null,
  };
}

function hasStoredChain(rawChain, strategy) {
  if (rawChain === undefined || rawChain === null) return false;
  return strategy === "chain" || !Array.isArray(rawChain) || rawChain.length > 0;
}

function sanitizeFallbackChainTolerant(rawChain, where, warnings) {
  const refused =
    Array.isArray(rawChain) &&
    rawChain.find((step) => isPlainObject(step) && isDisallowedReviewModel(step.model));
  if (refused) {
    if (Array.isArray(warnings)) {
      warnings.push({
        code: "disallowed_review_model",
        message: `${where} model ${boundedEcho(refused.model)} is disallowed for review; the stored chain is ignored until /ignis-onboarding is run`,
      });
    }
    return null;
  }
  const problem = validateFallbackChain(rawChain, where);
  if (problem) {
    if (Array.isArray(warnings)) {
      warnings.push({
        code: "invalid_review_chain",
        message: `invalid stored chain: ${boundedEcho(problem, MAX_CHAIN_PROBLEM_LENGTH)}; it is ignored until /ignis-onboarding is run`,
      });
    }
    return null;
  }
  return rawChain.map(cloneChainStep);
}

function normalizeFallbackChainStrict(rawChain, where, strategy, forbidNonNullStrategies, storedProblem) {
  if (forbidNonNullStrategies?.has(strategy)) {
    if (rawChain !== undefined && rawChain !== null) {
      throw new Error(`${where} must be null when strategy is "${strategy}"`);
    }
    return null;
  }
  if (strategy === "chain") {
    if (storedProblem) throw new Error(`not saved: ${storedProblem}`);
    const err = validateFallbackChain(rawChain, where);
    if (err) throw new Error(err);
    return rawChain.map(cloneChainStep);
  }
  if (rawChain === undefined || rawChain === null) return null;
  const err = validateFallbackChain(rawChain, where);
  if (err) throw new Error(err);
  return rawChain.map(cloneChainStep);
}

function normalizeState(raw, { tolerantPlanReviewStrategy = false, warnings = null, storedProblems = {} } = {}) {
  const tolerant = Boolean(tolerantPlanReviewStrategy);
  const base = defaultOnboardingState();

  const hasTrackersArray = Array.isArray(raw.trackers);
  const rawTrackers = hasTrackersArray
    ? raw.trackers.map(normalizeTrackerEntry).filter((t) => t.kind !== "none")
    : null;

  let tracker;
  if (raw.tracker && typeof raw.tracker === "object") {
    tracker = normalizeTrackerEntry(raw.tracker);
  } else if (rawTrackers && rawTrackers.length > 0) {
    tracker = rawTrackers[0];
  } else {
    tracker = { ...base.tracker };
  }

  let trackers;
  if (rawTrackers !== null) {
    trackers = rawTrackers;
    if (tracker.kind === "none" && trackers.length > 0) {
      tracker = trackers[0];
    }
  } else {
    trackers = tracker.kind === "none" ? [] : [tracker];
  }

  const rawReviewStrategy = raw.reviewRouting?.strategy;
  let reviewStrategy = rawReviewStrategy === undefined ? base.reviewRouting.strategy : rawReviewStrategy;
  let reviewRoutingDegraded = tolerant && raw.reviewRouting !== undefined && !isPlainObject(raw.reviewRouting);
  if (reviewRoutingDegraded && Array.isArray(warnings)) {
    warnings.push({
      code: "invalid_review_routing",
      message: "reviewRouting is not an object; Phase 4 review is unconfigured until /ignis-onboarding is run",
    });
  }
  if (!VALID_REVIEW_STRATEGIES.has(reviewStrategy)) {
    if (!tolerant) {
      throw new Error(`invalid reviewRouting.strategy: ${reviewStrategy}`);
    }
    reviewRoutingDegraded = true;
    reviewStrategy = "chain";
    if (Array.isArray(warnings)) {
      warnings.push({
        code: "unknown_review_routing_strategy",
        message: `unknown reviewRouting.strategy ${boundedEcho(rawReviewStrategy)} ignored; Phase 4 review is unconfigured until /ignis-onboarding is run`,
      });
    }
  }

  let reviewFallbackChain;
  if (reviewRoutingDegraded) {
    reviewFallbackChain = null;
  } else if (!tolerant) {
    reviewFallbackChain = normalizeFallbackChainStrict(
      raw.reviewRouting?.fallbackChain,
      "reviewRouting.fallbackChain",
      reviewStrategy,
      null,
      storedProblems.reviewRouting
    );
  } else if (hasStoredChain(raw.reviewRouting?.fallbackChain, reviewStrategy)) {
    reviewFallbackChain = sanitizeFallbackChainTolerant(
      raw.reviewRouting.fallbackChain,
      "reviewRouting.fallbackChain",
      warnings
    );
    if (reviewFallbackChain === null && reviewStrategy !== "chain") reviewRoutingDegraded = true;
  } else if (rawReviewStrategy === undefined && raw.reviewRouting?.fallbackChain === undefined) {
    reviewFallbackChain = base.reviewRouting.fallbackChain;
  } else {
    reviewFallbackChain = null;
  }

  const rawReviewBackend = raw.reviewRouting?.headlessBackend;
  if (!tolerant && rawReviewBackend !== undefined && rawReviewBackend !== null && !VALID_HEADLESS_BACKENDS.has(rawReviewBackend)) {
    throw new Error(`invalid reviewRouting.headlessBackend: ${rawReviewBackend}`);
  }
  const rawReviewModel = raw.reviewRouting?.headlessModel;
  if (!tolerant && rawReviewModel !== undefined && !isValidHeadlessModel(rawReviewModel)) {
    throw new Error(`invalid reviewRouting.headlessModel: ${rawReviewModel}`);
  }
  const rawReviewEffort = raw.reviewRouting?.effort;
  if (!tolerant && rawReviewEffort !== undefined && !VALID_REVIEW_EFFORTS.has(rawReviewEffort)) {
    throw new Error(`invalid reviewRouting.effort: ${rawReviewEffort}`);
  }

  const rawPlanStrategy = raw.planReview?.strategy;
  let planReviewStrategy = rawPlanStrategy === undefined ? base.planReview.strategy : rawPlanStrategy;
  if (tolerant && planReviewStrategy === "native_first") {
    planReviewStrategy = "native_subagent";
  }
  let planReviewDegraded = tolerant && raw.planReview !== undefined && !isPlainObject(raw.planReview);
  if (planReviewDegraded && Array.isArray(warnings)) {
    warnings.push({
      code: "invalid_plan_review",
      message: "planReview is not an object; Phase 0 review is disabled until /ignis-onboarding is run",
    });
  }
  if (!VALID_PLAN_REVIEW_STRATEGIES.has(planReviewStrategy)) {
    if (!tolerant) {
      throw new Error(`invalid planReview.strategy: ${planReviewStrategy}`);
    }
    planReviewDegraded = true;
    planReviewStrategy = "disabled";
    if (Array.isArray(warnings)) {
      warnings.push({
        code: "unknown_plan_review_strategy",
        message: `unknown planReview.strategy ${boundedEcho(rawPlanStrategy)} replaced with disabled`,
      });
    }
  }

  let planFallbackChain;
  if (planReviewDegraded) {
    planFallbackChain = null;
  } else if (!tolerant) {
    planFallbackChain = normalizeFallbackChainStrict(
      raw.planReview?.fallbackChain,
      "planReview.fallbackChain",
      planReviewStrategy,
      PLAN_NO_CHAIN_STRATEGIES,
      storedProblems.planReview
    );
  } else if (PLAN_NO_CHAIN_STRATEGIES.has(planReviewStrategy)) {
    planFallbackChain = null;
  } else if (hasStoredChain(raw.planReview?.fallbackChain, planReviewStrategy)) {
    planFallbackChain = sanitizeFallbackChainTolerant(
      raw.planReview.fallbackChain,
      "planReview.fallbackChain",
      warnings
    );
    if (planFallbackChain === null) planReviewStrategy = "chain";
  } else {
    planFallbackChain = null;
  }

  const rawPlanBackend = raw.planReview?.headlessBackend;
  if (!tolerant && rawPlanBackend !== undefined && rawPlanBackend !== null && !VALID_HEADLESS_BACKENDS.has(rawPlanBackend)) {
    throw new Error(`invalid planReview.headlessBackend: ${rawPlanBackend}`);
  }
  const rawPlanModel = raw.planReview?.headlessModel;
  if (!tolerant && rawPlanModel !== undefined && !isValidHeadlessModel(rawPlanModel)) {
    throw new Error(`invalid planReview.headlessModel: ${rawPlanModel}`);
  }
  const rawPlanEffort = raw.planReview?.effort;
  if (!tolerant && rawPlanEffort !== undefined && !VALID_REVIEW_EFFORTS.has(rawPlanEffort)) {
    throw new Error(`invalid planReview.effort: ${rawPlanEffort}`);
  }

  return {
    version: typeof raw.version === "number" ? raw.version : 1,
    completed: Boolean(raw.completed),
    skipped: Boolean(raw.skipped),
    completedAt: typeof raw.completedAt === "string" ? raw.completedAt : null,
    brokerManagedServers: Array.isArray(raw.brokerManagedServers)
      ? raw.brokerManagedServers.map(String)
      : [],
    tracker,
    trackers,
    memtrace: {
      enabled: Boolean(raw.memtrace?.enabled),
    },
    reviewRouting: reviewRoutingDegraded
      ? {
          strategy: "chain",
          fallbackChain: null,
          headlessBackend: null,
          headlessModel: null,
          effort: base.reviewRouting.effort,
        }
      : {
          strategy: reviewStrategy,
          fallbackChain: reviewFallbackChain,
          headlessBackend:
            typeof rawReviewBackend === "string" && VALID_HEADLESS_BACKENDS.has(rawReviewBackend)
              ? rawReviewBackend
              : null,
          headlessModel:
            typeof rawReviewModel === "string" && isValidHeadlessModel(rawReviewModel)
              ? rawReviewModel
              : null,
          effort:
            typeof rawReviewEffort === "string" && VALID_REVIEW_EFFORTS.has(rawReviewEffort)
              ? rawReviewEffort
              : base.reviewRouting.effort,
        },
    compaction: {
      transcriptThresholdKb:
        typeof raw.compaction?.transcriptThresholdKb === "number"
          ? raw.compaction.transcriptThresholdKb
          : base.compaction.transcriptThresholdKb,
    },
    planReview: planReviewDegraded
      ? {
          strategy: "disabled",
          fallbackChain: null,
          headlessBackend: null,
          headlessModel: null,
          effort: base.planReview.effort,
        }
      : {
          strategy: planReviewStrategy,
          fallbackChain: planFallbackChain,
          headlessBackend:
            typeof rawPlanBackend === "string" && VALID_HEADLESS_BACKENDS.has(rawPlanBackend)
              ? rawPlanBackend
              : null,
          headlessModel:
            typeof rawPlanModel === "string" && isValidHeadlessModel(rawPlanModel)
              ? rawPlanModel
              : null,
          effort:
            typeof rawPlanEffort === "string" && VALID_REVIEW_EFFORTS.has(rawPlanEffort)
              ? rawPlanEffort
              : base.planReview.effort,
        },
    executionModes: {
      paidPlan:
        typeof raw.executionModes?.paidPlan === "boolean"
          ? raw.executionModes.paidPlan
          : null,
    },
    updateAlerts: {
      enabled: raw.updateAlerts?.enabled === true,
    },
    externalCli: {
      planOnly: raw.externalCli?.planOnly === true,
    },
    codeIntelligence: normalizeCodeIntelligence(raw),
    workers: normalizeWorkers(raw.workers),
  };
}

function detectLegacyPlanReviewStrategy(parsed) {
  if (!isPlainObject(parsed)) return null;
  return parsed.planReview?.strategy === "native_first" ? "native_first" : null;
}

function detectLegacyReviewRoutingStrategy(parsed) {
  if (!isPlainObject(parsed)) return null;
  const rr = parsed.reviewRouting;
  if (!isPlainObject(rr)) return null;
  if (typeof rr.strategy !== "string" || !LEGACY_REVIEW_STRATEGIES.has(rr.strategy)) {
    return null;
  }
  return hasStoredChain(rr.fallbackChain, rr.strategy) ? null : rr.strategy;
}

function readStoredOnboarding(dataDir) {
  let rawText;
  try {
    rawText = fs.readFileSync(onboardingPath(dataDir), "utf8");
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return null;
    throw err;
  }
  try {
    return parseJsonObject(rawText, "onboarding.json");
  } catch (err) {
    throw new Error(`${err.message}; ${RESET_HINT}`);
  }
}

function storedChainProblem(stored, patch, section) {
  if (isPlainObject(patch[section]) && Object.hasOwn(patch[section], "fallbackChain")) return null;
  const warnings = [];
  const state = normalizeState({ [section]: stored[section] }, { tolerantPlanReviewStrategy: true, warnings });
  return state[section].strategy === "chain" && warnings.length > 0 ? warnings[0].message : null;
}

function storedFieldWarnings(stored, loaded, section) {
  if (!isPlainObject(stored)) return [];
  const knownKeys = Object.keys(loaded);
  const fallback = stored.strategy === undefined ? `; the default strategy "${loaded.strategy}" is used` : "";
  const warnings = Object.keys(stored)
    .filter((key) => !knownKeys.includes(key))
    .map((key) => ({
      code: "unknown_review_key",
      message: `unknown key ${boundedEcho(key)} in ${section} ignored${fallback} (known keys: ${knownKeys.join(", ")})`,
    }));
  const checks = [["effort", (v) => VALID_REVIEW_EFFORTS.has(v), `it loads as ${loaded.effort}`]];
  if (HEADLESS_STRATEGIES.has(loaded.strategy) && loaded.fallbackChain === null) {
    const withoutBackend =
      loaded.strategy === "headless_always"
        ? "the review is unconfigured until /ignis-onboarding is run"
        : "the external review step is dropped";
    if (loaded.headlessBackend !== null) {
      const withoutModel = loaded.headlessBackend === "claude" ? `${DEFAULT_CLAUDE_CLI_MODEL} is used` : "codex uses its own default model";
      checks.unshift(["headlessModel", isValidHeadlessModel, withoutModel]);
    }
    checks.unshift(["headlessBackend", (v) => VALID_HEADLESS_BACKENDS.has(v), withoutBackend]);
  }
  for (const [key, ok, effect] of checks) {
    const value = stored[key] ?? "";
    if (value === "" || ok(value)) continue;
    const shown = typeof value === "string" ? boundedEcho(value) : "(not a string)";
    warnings.push({ code: "invalid_review_field", message: `invalid ${section}.${key} ${shown} ignored; ${effect}` });
  }
  return warnings;
}

export function loadOnboardingWithDiagnostics(dataDir) {
  const parsed = readStoredOnboarding(dataDir);
  if (parsed === null) {
    return {
      state: defaultOnboardingState(),
      warnings: [],
      legacyPlanReviewStrategy: null,
      legacyReviewRoutingStrategy: null,
    };
  }
  const warnings = [];
  const state = normalizeState(parsed, { tolerantPlanReviewStrategy: true, warnings });
  for (const section of ["reviewRouting", "planReview"]) {
    warnings.push(...storedFieldWarnings(parsed[section], state[section], section));
  }
  return {
    state,
    warnings,
    legacyPlanReviewStrategy: detectLegacyPlanReviewStrategy(parsed),
    legacyReviewRoutingStrategy: detectLegacyReviewRoutingStrategy(parsed),
  };
}

export function loadOnboardingState(dataDir) {
  return loadOnboardingWithDiagnostics(dataDir).state;
}

export function storedLegacyPlanReviewStrategy(dataDir) {
  try {
    const parsed = JSON.parse(stripBom(fs.readFileSync(onboardingPath(dataDir), "utf8")));
    return detectLegacyPlanReviewStrategy(parsed);
  } catch {
    return null;
  }
}

export function storedLegacyReviewRoutingStrategy(dataDir) {
  try {
    const parsed = JSON.parse(stripBom(fs.readFileSync(onboardingPath(dataDir), "utf8")));
    return detectLegacyReviewRoutingStrategy(parsed);
  } catch {
    return null;
  }
}

export function previewWorkers(dataDir, patch) {
  const current = normalizeWorkers(readStoredOnboarding(dataDir)?.workers);
  return { current, next: normalizeWorkers(mergeWorkers(current, patch)) };
}

export function saveOnboardingState(dataDir, patch = {}) {
  const stored = readStoredOnboarding(dataDir) ?? {};
  const current = normalizeState(stored, { tolerantPlanReviewStrategy: true });
  const patchHasTrackers = Array.isArray(patch.trackers);
  const patchHasTracker = Boolean(patch.tracker && typeof patch.tracker === "object");

  let nextTrackers = current.trackers;
  let nextTracker = current.tracker;

  if (patchHasTrackers) {
    nextTrackers = patch.trackers.map(normalizeTrackerEntry).filter((t) => t.kind !== "none");
    nextTracker = patchHasTracker
      ? normalizeTrackerEntry({ ...current.tracker, ...patch.tracker })
      : nextTrackers[0] || { kind: "none", mcpServer: null };
  } else if (patchHasTracker) {
    nextTracker = normalizeTrackerEntry({ ...current.tracker, ...patch.tracker });
    nextTrackers = nextTracker.kind === "none" ? [] : [nextTracker];
  }

  const mergedPlanReview = {
    ...current.planReview,
    ...(patch.planReview && typeof patch.planReview === "object" ? patch.planReview : {}),
  };
  if (
    isPlainObject(patch.planReview) &&
    PLAN_NO_CHAIN_STRATEGIES.has(patch.planReview.strategy) &&
    !Object.prototype.hasOwnProperty.call(patch.planReview, "fallbackChain")
  ) {
    mergedPlanReview.fallbackChain = null;
  }

  const codeIntelligencePatch = isPlainObject(patch.codeIntelligence) ? patch.codeIntelligence : {};
  const namesServer = codeIntelligencePatch.server !== undefined;
  const { server } = current.codeIntelligence;
  const isMemtraceSwitch = isBoolean(patch.memtrace?.enabled) && patch.memtrace.enabled !== current.memtrace.enabled;
  const followsMemtrace = !namesServer && isMemtraceSwitch && (patch.memtrace.enabled ? server === null : isMemtraceServer(server));

  const merged = {
    ...current,
    ...patch,
    tracker: nextTracker,
    trackers: nextTrackers,
    memtrace: {
      ...current.memtrace,
      ...(namesServer && patch.memtrace === undefined ? { enabled: isMemtraceServer(codeIntelligencePatch.server) } : {}),
      ...(patch.memtrace && typeof patch.memtrace === "object" ? patch.memtrace : {}),
    },
    reviewRouting: {
      ...current.reviewRouting,
      ...(patch.reviewRouting && typeof patch.reviewRouting === "object"
        ? patch.reviewRouting
        : {}),
    },
    compaction: {
      ...current.compaction,
      ...(patch.compaction && typeof patch.compaction === "object" ? patch.compaction : {}),
    },
    planReview: mergedPlanReview,
    executionModes: {
      ...current.executionModes,
      ...(patch.executionModes && typeof patch.executionModes === "object"
        ? patch.executionModes
        : {}),
    },
    updateAlerts: {
      ...current.updateAlerts,
      ...(isPlainObject(patch.updateAlerts) ? patch.updateAlerts : {}),
    },
    externalCli: {
      ...current.externalCli,
      ...(isPlainObject(patch.externalCli) ? patch.externalCli : {}),
    },
    codeIntelligence: followsMemtrace ? undefined : { ...current.codeIntelligence, ...codeIntelligencePatch },
    workers: mergeWorkers(current.workers, patch.workers),
  };

  if (merged.completed) {
    merged.skipped = false;
    if (!merged.completedAt) {
      merged.completedAt = new Date().toISOString();
    }
  } else if (merged.skipped) {
    merged.completedAt = null;
  }

  const next = normalizeState(merged, {
    storedProblems: {
      reviewRouting: storedChainProblem(stored, patch, "reviewRouting"),
      planReview: storedChainProblem(stored, patch, "planReview"),
    },
  });
  writePrivateFileAtomic(onboardingPath(dataDir), JSON.stringify(next, null, 2));
  return next;
}

function oneOf(set) {
  return `one of: ${[...set].join(", ")}`;
}

function validateTracker(entry, where) {
  if (!isPlainObject(entry)) return `${where} must be an object`;
  if (entry.kind !== undefined && !VALID_TRACKER_KINDS.has(entry.kind)) {
    return `${where}.kind must be ${oneOf(VALID_TRACKER_KINDS)}`;
  }
  if (entry.mcpServer !== undefined && entry.mcpServer !== null && typeof entry.mcpServer !== "string") {
    return `${where}.mcpServer must be a string or null`;
  }
  return null;
}

function validateSection(value, where, checks, strict = false) {
  if (value === undefined) return null;
  if (!isPlainObject(value)) return `${where} must be an object`;
  if (strict) {
    const allowed = new Set(checks.map(([key]) => key));
    for (const key of Object.keys(value)) {
      if (!allowed.has(key)) {
        return `unknown key ${where}.${key} (known keys: ${[...allowed].join(", ")})`;
      }
    }
  }
  for (const [key, ok, expected] of checks) {
    if (value[key] !== undefined && !ok(value[key])) return `${where}.${key} must be ${expected}`;
  }
  return null;
}

const isString = (v) => typeof v === "string";
const isStringOrNull = (v) => v === null || typeof v === "string";
const isBoolean = (v) => typeof v === "boolean";
const isNumber = (v) => typeof v === "number" && Number.isFinite(v);

function validateChainSectionInput(section, where, forbidNonNullStrategies) {
  if (!isPlainObject(section)) return null;
  if (section.fallbackChain !== undefined && section.fallbackChain !== null) {
    const err = validateFallbackChain(section.fallbackChain, `${where}.fallbackChain`);
    if (err) return err;
    if (forbidNonNullStrategies?.has(section.strategy)) {
      return `${where}.fallbackChain must be null when ${where}.strategy is "${section.strategy}"`;
    }
  }
  if (section.strategy === "chain") {
    const err = validateFallbackChain(section.fallbackChain, `${where}.fallbackChain`);
    if (err) return err;
  }
  return null;
}

function firstInputError(input) {
  for (const key of Object.keys(input)) {
    if (!STATE_KEYS.has(key)) return `unknown key ${key} (known keys: ${[...STATE_KEYS].join(", ")})`;
  }
  const flat = [
    ["version", isNumber, "a number"],
    ["completed", isBoolean, "a boolean"],
    ["skipped", isBoolean, "a boolean"],
    ["completedAt", isStringOrNull, "a string or null"],
    ["brokerManagedServers", (v) => Array.isArray(v) && v.every(isString), "an array of strings"],
  ];
  for (const [key, ok, expected] of flat) {
    if (input[key] !== undefined && !ok(input[key])) return `${key} must be ${expected}`;
  }
  if (input.tracker !== undefined) {
    const err = validateTracker(input.tracker, "tracker");
    if (err) return err;
  }
  if (input.trackers !== undefined) {
    if (!Array.isArray(input.trackers)) return "trackers must be an array of tracker objects";
    for (const [i, entry] of input.trackers.entries()) {
      const err = validateTracker(entry, `trackers[${i}]`);
      if (err) return err;
    }
  }
  return (
    validateSection(input.memtrace, "memtrace", [["enabled", isBoolean, "a boolean"]]) ||
    validateSection(
      input.reviewRouting,
      "reviewRouting",
      [
        ["strategy", (v) => VALID_REVIEW_STRATEGIES.has(v), oneOf(VALID_REVIEW_STRATEGIES)],
        ["fallbackChain", () => true, "null or a valid fallback chain"],
        [
          "headlessBackend",
          (v) => v === null || VALID_HEADLESS_BACKENDS.has(v),
          `null or ${oneOf(VALID_HEADLESS_BACKENDS)}`,
        ],
        ["headlessModel", isValidHeadlessModel, "null or a valid allowed model slug"],
        ["effort", (v) => VALID_REVIEW_EFFORTS.has(v), oneOf(VALID_REVIEW_EFFORTS)],
      ],
      true
    ) ||
    validateChainSectionInput(input.reviewRouting, "reviewRouting", null) ||
    validateSection(input.compaction, "compaction", [["transcriptThresholdKb", isNumber, "a number"]]) ||
    validateSection(
      input.planReview,
      "planReview",
      [
        ["strategy", (v) => VALID_PLAN_REVIEW_STRATEGIES.has(v), oneOf(VALID_PLAN_REVIEW_STRATEGIES)],
        ["fallbackChain", () => true, "null or a valid fallback chain"],
        [
          "headlessBackend",
          (v) => v === null || VALID_HEADLESS_BACKENDS.has(v),
          `null or ${oneOf(VALID_HEADLESS_BACKENDS)}`,
        ],
        ["headlessModel", isValidHeadlessModel, "null or a valid allowed model slug"],
        ["effort", (v) => VALID_PLAN_REVIEW_EFFORTS.has(v), oneOf(VALID_PLAN_REVIEW_EFFORTS)],
      ],
      true
    ) ||
    validateChainSectionInput(input.planReview, "planReview", PLAN_NO_CHAIN_STRATEGIES) ||
    validateSection(
      input.executionModes,
      "executionModes",
      [["paidPlan", (v) => v === null || isBoolean(v), "a boolean or null"]],
      true
    ) ||
    validateSection(
      input.updateAlerts,
      "updateAlerts",
      [["enabled", isBoolean, "a boolean"]],
      true
    ) ||
    validateSection(input.externalCli, "externalCli", [["planOnly", isBoolean, "a boolean"]], true) ||
    validateSection(input.codeIntelligence, "codeIntelligence", [["server", isServerChoice, "a server name or null"]], true) ||
    validateSection(
      input.workers,
      "workers",
      [
        ["enabled", isBoolean, "a boolean"],
        ["provider", (v) => WORKER_PROVIDER_IDS.includes(v), oneOf(WORKER_PROVIDER_IDS)],
        ["defaultModel", (v) => matches(v, MODEL_ID_RE), "a model id"],
        ["defaultEffort", (v) => v === null || matches(v, EFFORT_RE), "null or one word, such as high"],
        [
          "maxWorkers",
          (v) => Number.isInteger(v) && v >= 1 && v <= MAX_WORKERS_LIMIT,
          `an integer between 1 and ${MAX_WORKERS_LIMIT}`,
        ],
        ["sandbox", isBoolean, "a boolean"],
        ["allowExtraUsage", isBoolean, "a boolean"],
      ],
      true
    )
  );
}

export function parseOnboardingInput(text) {
  const input = parseJsonObject(text, "onboarding input");
  if (isPlainObject(input.workers)) delete input.workers.reasoningModel;
  const problem = firstInputError(input);
  if (problem) throw new Error(`invalid onboarding state: ${problem}`);
  return input;
}

export function saveOnboardingInput(dataDir, input) {
  const patch = { ...input };
  if (patch.completed === undefined) patch.completed = patch.skipped !== true;
  return saveOnboardingState(dataDir, patch);
}

export function skipOnboarding(dataDir) {
  return saveOnboardingState(dataDir, { skipped: true, completed: false });
}

export function resetOnboarding(dataDir) {
  const next = defaultOnboardingState();
  writePrivateFileAtomic(onboardingPath(dataDir), JSON.stringify(next, null, 2));
  return next;
}

function compareModelSlugsDesc(a, b) {
  const tokensA = a.split(/(\d+)/);
  const tokensB = b.split(/(\d+)/);
  const len = Math.max(tokensA.length, tokensB.length);
  for (let i = 0; i < len; i += 1) {
    const ta = tokensA[i] ?? "";
    const tb = tokensB[i] ?? "";
    if (ta === tb) continue;
    const na = /^\d+$/.test(ta) ? Number(ta) : null;
    const nb = /^\d+$/.test(tb) ? Number(tb) : null;
    if (na !== null && nb !== null) {
      return nb - na;
    }
    return tb.localeCompare(ta);
  }
  return 0;
}

function parseRootModelFromToml(raw) {
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    if (trimmed.startsWith("[")) break;
    const match = trimmed.match(/^model\s*=\s*(?:"([^"]+)"|'([^']+)')/);
    if (match) return match[1] || match[2] || null;
  }
  return null;
}

export function probeCodexModels(codexHome) {
  const resolvedHome =
    codexHome || (process.env.CODEX_HOME || "").trim() || path.join(os.homedir(), ".codex");
  const solModels = [];
  const otherModels = [];
  let fetchedAt = null;
  let configDefaultModel = null;

  const cachePath = path.join(resolvedHome, "models_cache.json");
  if (fs.existsSync(cachePath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(cachePath, "utf8"));
      const models = Array.isArray(parsed.models) ? parsed.models : [];
      fetchedAt = parsed.fetched_at;
      for (const m of models) {
        if (!m || typeof m.slug !== "string" || m.visibility === "hide") continue;
        if (/sol/i.test(m.slug)) {
          solModels.push(m.slug);
        } else {
          otherModels.push(m.slug);
        }
      }
      solModels.sort(compareModelSlugsDesc);
      otherModels.sort(compareModelSlugsDesc);
    } catch {}
  }

  const tomlPath = path.join(resolvedHome, "config.toml");
  if (fs.existsSync(tomlPath)) {
    try {
      configDefaultModel = parseRootModelFromToml(fs.readFileSync(tomlPath, "utf8"));
    } catch {}
  }

  return {
    codexHome: resolvedHome,
    solModels,
    otherModels,
    models: newestCodexModels([...solModels, ...otherModels], fetchedAt),
    configDefaultModel,
  };
}

function resolveAgyCommand() {
  const override = (process.env.IGNIS_AGY_CMD || "").trim();
  if (override) {
    const hasSep = override.includes("\\") || override.includes("/");
    if (hasSep) {
      const candidate =
        process.platform === "win32" ? resolveWindowsExecutable(override, process.env) : override;
      try {
        if (fs.statSync(candidate).isFile()) return candidate;
      } catch {}
      return null;
    }
    const detected = detectCli(override);
    return detected.available ? detected.path : null;
  }
  const detected = detectCli("agy");
  return detected.available ? detected.path : null;
}

function unreadAgyModels(cliAvailable, error) {
  return { cliAvailable, available: false, ...parseAgyModelsOutput(""), error };
}

function agyModelsFailure(res, timeoutMs) {
  if (res.error?.code === "ETIMEDOUT") return `agy models timed out after ${timeoutMs} ms`;
  if (res.error) return `agy models failed: ${boundedEcho(res.error.message, MAX_AGY_ERROR_LENGTH)}`;
  if (res.status === null) return `agy models was stopped by ${res.signal}`;
  return res.status === 0 ? null : `agy models exited with code ${res.status}`;
}

export function probeAgyModels({ timeoutMs = AGY_MODELS_TIMEOUT_MS } = {}) {
  const cmd = resolveAgyCommand();
  if (!cmd) return unreadAgyModels(false, null);
  const resolved = resolvePlatformCommand(cmd, ["models"], process.env);
  const res = spawnSync(resolved.command, resolved.args, {
    encoding: "utf8",
    timeout: timeoutMs,
    windowsHide: true,
    ...resolved.options,
  });
  const error = agyModelsFailure(res, timeoutMs);
  if (error) return unreadAgyModels(true, error);
  return {
    cliAvailable: true,
    available: true,
    ...parseAgyModelsOutput(res.stdout || ""),
    error: null,
  };
}

function agyReviewNotice(agy) {
  if (!agy.available || agy.geminiNeonModels.length > 0 || agy.geminiCarbonModels.length > 0) return null;
  return `This account lists no Gemini reviewer (Neon or Carbon), so the default review chain (agy/${DEFAULT_AGY_GEMINI_MODEL}) cannot run on it. The review needs a Claude or Codex step.`;
}

function agyWorkerNotice(agy) {
  if (!agy.available || agy.geminiHeliumModels.length > 0) return null;
  return `This account lists no Gemini Helium model, so coding workers use the fallback model ${DEFAULT_WORKER_MODELS.fallback}.`;
}

export function defaultMcpSourcePath(fromFlag) {
  return typeof fromFlag === "string"
    ? fromFlag
    : path.join(os.homedir(), ".gemini", "config", "mcp_config.json");
}

function probeLocalBrokerConfig(dataDir, cwd) {
  const file = discoverLocalConfig(cwd);
  if (!file) return null;
  const read = readTrustedLocalConfig(dataDir, file);
  if (read.error) {
    return { path: read.path, trusted: false, servers: [], error: read.error.message };
  }
  return { path: read.path, trusted: read.status === "trusted", servers: describeServers(read.parsed) };
}

export function probeMcpsAndClis(home, fromMcpPath) {
  return {
    discoveredMcps: discoverMcpConfig(defaultMcpSourcePath(fromMcpPath || undefined), home),
    clis: {
      claude: detectCli("claude"),
      codex: detectCli("codex"),
      memtrace: detectCli("memtrace"),
      agy: detectCli("agy"),
    },
  };
}

export function probeEnvironment(home, dataDir, fromMcpPath, codexHome, cwd) {
  const onboarding = loadOnboardingState(dataDir);
  const agy = probeAgyModels();
  const keys = Object.fromEntries(READY_PROVIDER_IDS.map((id) => [id, resolveProviderKey(id, home) !== null]));
  return {
    onboarding,
    ...probeMcpsAndClis(home, fromMcpPath),
    claude: probeClaudeModels(),
    codex: probeCodexModels(codexHome),
    agy: { ...agy, reviewNotice: agyReviewNotice(agy), workerNotice: agyWorkerNotice(agy) },
    localBrokerConfig: probeLocalBrokerConfig(dataDir, cwd),
    workers: { deepseekKeySet: keys.deepseek, keys },
  };
}
