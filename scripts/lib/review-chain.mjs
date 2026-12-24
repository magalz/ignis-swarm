import { EFFORT_RE, MODEL_ID_RE, READY_PROVIDER_IDS } from "../workers/providers/index.mjs";
import { isPlainObject } from "./common.mjs";

export const VALID_CHAIN_PROVIDERS = new Set(["claude", "codex", "agy"]);
export const VALID_REVIEW_EFFORTS = new Set(["low", "medium", "high", "xhigh", "max"]);
export const MODEL_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,63}$/;
export const MAX_FALLBACK_CHAIN_LENGTH = 5;
export const DEFAULT_CLAUDE_CLI_MODEL = "opus";
export const DEFAULT_AGY_CLAUDE_MODEL = "claude-opus-5-5-medium";
export const DEFAULT_AGY_GEMINI_MODEL = "gemini-4-neon-high";
export const DEFAULT_WORKER_MODELS = Object.freeze({
  coding: "gemini-helium-medium",
  mechanical: "gemini-helium-low",
  verifier: "gemini-4-neon-medium",
  fallback: "gemini-4-neon-medium",
});
export const DEFAULT_PHASE4_EFFORT = "medium";
export const DEFAULT_PHASE0_EFFORT = "medium";

const REFUSED_MODEL_TOKENS = new Set(["helium", "hydrogen", "orchestrator"]);
const BARE_ALIAS_TOKENS = new Set(["pro", "flash"]);
const CARBON_NOTICE =
  "Gemini Carbon reviews about as well as Neon and costs much more: Neon (high) matches Carbon (high) at less than half the cost per task (Artificial Analysis, 2026-11-18). Prefer gemini-4-neon-high unless you want Carbon.";
const KNOWN_STEP_KEYS = new Set(["provider", "model", "effort"]);
const LEGACY_EXTERNAL_PROVIDERS = new Set(["claude", "codex"]);

function modelTokens(model) {
  return typeof model === "string" ? model.toLowerCase().match(/[a-z]+|\d+/g) ?? [] : [];
}

function isGeminiName(tokens) {
  return tokens.some((token) => token.startsWith("gemini"));
}

function isBareAlias(model) {
  const [alias, effort, ...rest] = modelTokens(model.split(/[:/]/).filter(Boolean).at(-1));
  return (
    BARE_ALIAS_TOKENS.has(alias) &&
    (effort === undefined || VALID_REVIEW_EFFORTS.has(effort)) &&
    rest.length === 0
  );
}

export function isDisallowedReviewModel(model) {
  const tokens = modelTokens(model);
  if (tokens.length === 0) return false;
  if (tokens.some((token) => REFUSED_MODEL_TOKENS.has(token))) return true;
  if (isGeminiName(tokens)) return !tokens.includes("neon") && !tokens.includes("carbon");
  return isBareAlias(model);
}

function isGeminiCarbonModel(model) {
  const tokens = modelTokens(model);
  return isGeminiName(tokens) && tokens.includes("carbon") && !isDisallowedReviewModel(model);
}

function isGeminiHeliumModel(slug, displayName) {
  const tokens = modelTokens(slug);
  return (
    isGeminiName(tokens) &&
    tokens.includes("helium") &&
    ![...tokens, ...modelTokens(displayName)].some((token) => token !== "helium" && REFUSED_MODEL_TOKENS.has(token))
  );
}

export function reviewModelNotice(model) {
  return isGeminiCarbonModel(model) ? CARBON_NOTICE : null;
}

export function reviewChainNotices(chain) {
  if (!Array.isArray(chain)) return [];
  return [...new Set(chain.map((step) => reviewModelNotice(step?.model)).filter(Boolean))];
}

function validateModelValue(model, where, { required, pattern = MODEL_SLUG_RE }) {
  if (model === undefined || model === null) {
    return required ? `${where}.model must be a non-empty model slug` : null;
  }
  if (typeof model !== "string" || !pattern.test(model)) {
    return `${where}.model must match ${pattern}`;
  }
  if (isDisallowedReviewModel(model)) {
    return `${where}.model "${model}" is disallowed for review`;
  }
  return null;
}

export function isProviderStep(step) {
  return READY_PROVIDER_IDS.includes(step?.provider);
}

export function executionBackendOf(step) {
  return isProviderStep(step) ? "agy" : step.provider;
}

export function validateChainStep(step, where = "step") {
  if (!isPlainObject(step)) {
    return `${where} must be a plain object`;
  }
  for (const key of Object.keys(step)) {
    if (!KNOWN_STEP_KEYS.has(key)) {
      return `${where}.${key} is not a supported chain step property`;
    }
  }
  if (isProviderStep(step)) {
    const modelError = validateModelValue(step.model, where, { required: true, pattern: MODEL_ID_RE });
    if (modelError) return modelError;
    if (step.effort !== undefined && step.effort !== null) {
      if (typeof step.effort !== "string" || !EFFORT_RE.test(step.effort)) {
        return `${where}.effort must match ${EFFORT_RE}`;
      }
    }
    return null;
  }
  if (typeof step.provider !== "string" || !VALID_CHAIN_PROVIDERS.has(step.provider)) {
    return `${where}.provider must be one of ${[...VALID_CHAIN_PROVIDERS, ...READY_PROVIDER_IDS].join(", ")}`;
  }
  if (step.provider === "agy") {
    const modelError = validateModelValue(step.model, where, { required: true });
    if (modelError) return modelError;
    if (step.effort !== undefined && step.effort !== null) {
      return `${where}.effort is not supported for provider "agy"`;
    }
    return null;
  }
  if (step.provider === "claude") {
    const modelError = validateModelValue(step.model, where, { required: false });
    if (modelError) return modelError;
    if (step.effort !== undefined && step.effort !== null) {
      if (typeof step.effort !== "string" || !VALID_REVIEW_EFFORTS.has(step.effort)) {
        return `${where}.effort must be one of ${[...VALID_REVIEW_EFFORTS].join(", ")}`;
      }
    }
    return null;
  }
  const modelError = validateModelValue(step.model, where, { required: false });
  if (modelError) return modelError;
  if (step.effort !== undefined && step.effort !== null) {
    return `${where}.effort is not supported for provider "codex"`;
  }
  return null;
}

export function validateFallbackChain(chain, where = "fallbackChain") {
  if (!Array.isArray(chain)) {
    return `${where} must be an array`;
  }
  if (chain.length < 1 || chain.length > MAX_FALLBACK_CHAIN_LENGTH) {
    return `${where} must contain between 1 and ${MAX_FALLBACK_CHAIN_LENGTH} steps`;
  }
  for (let i = 0; i < chain.length; i += 1) {
    const error = validateChainStep(chain[i], `${where}[${i}]`);
    if (error) return error;
  }
  return null;
}

export function normalizeChainStep(step, { defaultEffort = "medium" } = {}) {
  if (step.provider === "claude") {
    return {
      provider: "claude",
      model: step.model ?? null,
      effort: step.effort ?? defaultEffort,
    };
  }
  if (step.provider === "codex") {
    return {
      provider: "codex",
      model: step.model ?? null,
      effort: null,
    };
  }
  return {
    provider: step.provider,
    model: step.model,
    effort: step.effort ?? null,
  };
}

function legacyExternalStep(section, defaultEffort) {
  if (!LEGACY_EXTERNAL_PROVIDERS.has(section.headlessBackend)) return null;
  const model = section.headlessModel ?? null;
  if (model !== null) {
    if (typeof model !== "string" || !MODEL_SLUG_RE.test(model) || isDisallowedReviewModel(model)) {
      return null;
    }
  }
  return {
    provider: section.headlessBackend,
    model,
    effort:
      section.headlessBackend === "claude"
        ? VALID_REVIEW_EFFORTS.has(section.effort)
          ? section.effort
          : defaultEffort
        : null,
  };
}

function validFallbackSteps(section, defaultEffort) {
  if (!Array.isArray(section.fallbackChain) || section.fallbackChain.length === 0) return null;
  if (validateFallbackChain(section.fallbackChain) !== null) return null;
  return section.fallbackChain.map((step) => normalizeChainStep(step, { defaultEffort }));
}

function defaultAgyGeminiStep() {
  return { provider: "agy", model: DEFAULT_AGY_GEMINI_MODEL, effort: null };
}

export function resolveEffectiveChain(section, { phase = "phase4" } = {}) {
  if (!isPlainObject(section)) {
    return { mode: "unconfigured", steps: [], isLegacy: false };
  }
  const defaultEffort = phase === "phase0" ? DEFAULT_PHASE0_EFFORT : DEFAULT_PHASE4_EFFORT;
  const strategy = section.strategy;

  if (phase === "phase0") {
    if (strategy === "disabled") {
      return { mode: "disabled", steps: [], isLegacy: false };
    }
    if (strategy === "native_subagent") {
      return { mode: "native_inherit", steps: [], isLegacy: false };
    }
    if (strategy === "chain") {
      const steps = validFallbackSteps(section, defaultEffort);
      return steps ? { mode: "chain", steps, isLegacy: false } : { mode: "unconfigured", steps: [], isLegacy: false };
    }
    if (strategy === "headless_always") {
      const steps = validFallbackSteps(section, defaultEffort);
      if (steps) return { mode: "chain", steps, isLegacy: true };
      const ext = legacyExternalStep(section, defaultEffort);
      if (ext) return { mode: "chain", steps: [ext, defaultAgyGeminiStep()], isLegacy: true };
      return { mode: "unconfigured", steps: [], isLegacy: true };
    }
    return { mode: "unconfigured", steps: [], isLegacy: false };
  }

  if (strategy === "chain") {
    const steps = validFallbackSteps(section, defaultEffort);
    return steps ? { mode: "chain", steps, isLegacy: false } : { mode: "unconfigured", steps: [], isLegacy: false };
  }
  if (strategy === "headless_always") {
    const steps = validFallbackSteps(section, defaultEffort);
    if (steps) return { mode: "chain", steps, isLegacy: true };
    const ext = legacyExternalStep(section, defaultEffort);
    if (ext) return { mode: "chain", steps: [ext, defaultAgyGeminiStep()], isLegacy: true };
    return { mode: "unconfigured", steps: [], isLegacy: true };
  }
  if (strategy === "antigravity_first") {
    const steps = validFallbackSteps(section, defaultEffort);
    if (steps) return { mode: "chain", steps, isLegacy: true };
    const ext = legacyExternalStep(section, defaultEffort);
    return { mode: "chain", steps: [defaultAgyGeminiStep(), ...(ext ? [ext] : [])], isLegacy: true };
  }
  if (strategy === "antigravity_gemini_only") {
    const steps = validFallbackSteps(section, defaultEffort);
    if (steps) return { mode: "chain", steps, isLegacy: true };
    return { mode: "chain", steps: [defaultAgyGeminiStep()], isLegacy: true };
  }
  return { mode: "unconfigured", steps: [], isLegacy: false };
}

export function extractSwarmHandoffSegment(steps, startIndex = 0) {
  const list = Array.isArray(steps) ? steps : [];
  const start = Number.isInteger(startIndex) && startIndex >= 0 ? startIndex : 0;
  const swarmSteps = [];
  let index = start;
  while (index < list.length && list[index]?.provider === "agy") {
    swarmSteps.push(list[index]);
    index += 1;
  }
  return {
    swarmSteps,
    nextResumeIndex: index < list.length ? index : null,
  };
}

function formatSingleStep(step) {
  const base = step.model ? `${step.provider}/${step.model}` : step.provider;
  return step.effort ? `${base}(${step.effort})` : base;
}

export function formatChainSummary(steps) {
  if (!Array.isArray(steps) || steps.length === 0) return "";
  return steps.map(formatSingleStep).join(" -> ");
}

export function parseAgyModelsOutput(stdout) {
  const claudeModels = [];
  const geminiNeonModels = [];
  const geminiCarbonModels = [];
  const geminiHeliumModels = [];
  const otherModels = [];
  const allModels = [];
  if (typeof stdout !== "string" || stdout.trim() === "") {
    return { claudeModels, geminiNeonModels, geminiCarbonModels, geminiHeliumModels, otherModels, allModels };
  }
  const seen = new Set();
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const [rawSlug, rawDisplayName = ""] = line.split("\t");
    const slug = rawSlug.trim();
    const displayName = rawDisplayName.trim();
    if (!MODEL_SLUG_RE.test(slug)) continue;
    if (isGeminiHeliumModel(slug, displayName)) {
      if (!geminiHeliumModels.includes(slug)) geminiHeliumModels.push(slug);
      continue;
    }
    if (isDisallowedReviewModel(slug) || (displayName && isDisallowedReviewModel(displayName))) continue;
    if (seen.has(slug)) continue;
    seen.add(slug);
    allModels.push(slug);
    if (/^claude-/i.test(slug)) {
      claudeModels.push(slug);
    } else if (isGeminiCarbonModel(slug)) {
      geminiCarbonModels.push(slug);
    } else if (isGeminiName(modelTokens(slug))) {
      geminiNeonModels.push(slug);
    } else {
      otherModels.push(slug);
    }
  }
  return { claudeModels, geminiNeonModels, geminiCarbonModels, geminiHeliumModels, otherModels, allModels };
}
