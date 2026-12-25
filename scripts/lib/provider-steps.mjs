import { sumWorkerCosts } from "../workers/constants.mjs";
import { normalizeReviewUsage } from "../workers/review-runs.mjs";
import { formatChainSummary, isProviderStep } from "./review-chain.mjs";

const TOKEN_FIELDS = ["inputTokens", "outputTokens", "cachedReadTokens", "totalTokens"];

export function resolveProviderStep({ backend, model, effort }, configuredSteps) {
  if (model) return { provider: backend, model, effort: effort ?? null };
  const matching = configuredSteps.filter((step) => step.provider === backend);
  if (matching.length !== 1) {
    throw new Error(`--backend ${backend} requires --model <id> when the chain does not have exactly one ${backend} step`);
  }
  return { provider: backend, model: matching[0].model, effort: effort ?? matching[0].effort ?? null };
}

export function refuseProviderSteps(steps, { startIndex = 0, executionContext = "standalone" } = {}) {
  const left = steps.slice(startIndex);
  const handoffAt = executionContext === "swarm" ? left.findIndex((step) => step.provider === "agy") : -1;
  const step = (handoffAt === -1 ? left : left.slice(0, handoffAt)).find(isProviderStep);
  if (step) throw new Error(`a ${step.provider} step needs the asynchronous review`);
}

export function nameStepReason(step, reason) {
  if (!isProviderStep(step)) return reason;
  const start = `${step.provider} exited`;
  const rest = reason.startsWith(start) ? reason.slice(step.provider.length + 1) : reason;
  return `${formatChainSummary([step])}: ${rest}`;
}

export function buildReviewUsage(stepUsages) {
  const usages = stepUsages.map(({ usage }) => normalizeReviewUsage(usage));
  const tokens = TOKEN_FIELDS.map((field) => [field, usages.reduce((total, usage) => total + usage[field], 0)]);
  const paid = stepUsages
    .filter(({ step, usage }) => isProviderStep(step) && (usage.totalTokens > 0 || usage.costIncomplete))
    .map(({ usage }) => usage);
  const cost = paid.length > 0 ? sumWorkerCosts(paid) : { estimatedCostUsd: null, costIncomplete: false };
  return { ...Object.fromEntries(tokens), ...cost };
}

export function verdictUsageField(chainResult, usage) {
  return chainResult.completed && isProviderStep({ provider: chainResult.backend }) ? { usage } : {};
}
