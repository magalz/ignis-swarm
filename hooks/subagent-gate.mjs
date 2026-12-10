import path from "node:path";
import { fileURLToPath } from "node:url";
import { brokerDataDir, brokerHome } from "../scripts/broker/config.mjs";
import { defaultOnboardingState, loadOnboardingState } from "../scripts/broker/onboarding.mjs";
import { reviewGateDecision } from "../scripts/broker/review-state.mjs";
import { isPlainObject } from "../scripts/lib/common.mjs";
import { gitEnv } from "../scripts/lib/git-changes.mjs";
import {
  extractSwarmHandoffSegment,
  formatChainSummary,
  isDisallowedReviewModel,
  resolveEffectiveChain,
} from "../scripts/lib/review-chain.mjs";

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BLIND_SWARM_RE = /^(?:[a-z0-9._-]+[/:])?(?:blind-edge-hunter|blind-reviewer)(?:[-_][a-z0-9_-]+)?$/i;
const ACCEPTANCE_SWARM_RE = /^(?:[a-z0-9._-]+[/:])?(?:acceptance-auditor|acceptance-reviewer)(?:[-_][a-z0-9_-]+)?$/i;
const UNREADABLE_TYPE = "could not read the subagent type; refusing un-routed Phase 4 review";

export function matchSubagentRole(typeName) {
  if (typeof typeName !== "string") return null;
  const norm = typeName.trim().toLowerCase();
  if (norm === "blind-edge-hunter" || norm.endsWith(":blind-edge-hunter") || norm.endsWith("/blind-edge-hunter")) {
    return "blind";
  }
  if (norm === "acceptance-auditor" || norm.endsWith(":acceptance-auditor") || norm.endsWith("/acceptance-auditor")) {
    return "acceptance";
  }
  return null;
}

export function matchSwarmWorkerRole(name) {
  if (typeof name !== "string") return null;
  const trimmed = name.trim();
  if (BLIND_SWARM_RE.test(trimmed)) return "blind";
  if (ACCEPTANCE_SWARM_RE.test(trimmed)) return "acceptance";
  return null;
}

function deny(reason) {
  return { decision: "deny", reason };
}

function loadReviewRouting(dataDir) {
  let onboarding = defaultOnboardingState();
  try {
    onboarding = loadOnboardingState(dataDir);
  } catch {
    onboarding = defaultOnboardingState();
  }
  return onboarding?.reviewRouting ?? {};
}

function runnerPathForRole(role) {
  return path.resolve(
    PLUGIN_ROOT,
    "scripts",
    role === "acceptance" ? "run-acceptance-review.mjs" : "run-blind-review.mjs",
  );
}

function runnerCommand(role, cwd, { executionContext = null } = {}) {
  const parts = [`node "${runnerPathForRole(role)}"`];
  if (role === "acceptance") {
    parts.push("--plan <plan-path>", "--base <base-sha>");
  } else {
    parts.push("--base <base-sha>");
  }
  if (executionContext) {
    parts.push(`--execution-context ${executionContext}`);
  }
  if (typeof cwd === "string" && cwd.trim() !== "") {
    parts.push(`--cwd "${cwd.trim()}"`);
  }
  return parts.join(" ");
}

function roleLabel(role) {
  return role === "acceptance" ? "acceptance-auditor" : "blind-edge-hunter";
}

export function evaluateSubagent(payload) {
  const args = payload?.toolCall?.args;
  const typeNames = isPlainObject(args)
    ? [args.TypeName, args.typeName].filter((value) => typeof value === "string" && value.trim() !== "")
    : [];
  const readable = typeNames.length > 0;
  const role = readable ? typeNames.map(matchSubagentRole).find(Boolean) ?? null : null;
  if (readable && !role) return null;

  if (readable && role) {
    const models = [args.Model, args.model].filter((value) => typeof value === "string" && value.trim() !== "");
    const disallowed = models.find(isDisallowedReviewModel);
    if (disallowed) {
      return deny(
        `Blocked by ignis-swarm: model "${disallowed.trim()}" is prohibited for Phase 4 review ("pro" maps to a Hydrogen-tiered model).`,
      );
    }
  }

  const dataDir = brokerDataDir(brokerHome());
  const routing = loadReviewRouting(dataDir);
  const resolved = resolveEffectiveChain(routing, { phase: "phase4" });

  if (!readable) {
    if (resolved.mode === "chain" || resolved.mode === "unconfigured") {
      return deny(`Blocked by ignis-swarm: ${UNREADABLE_TYPE}`);
    }
    return null;
  }

  if (resolved.mode === "unconfigured") {
    return deny(
      `Blocked by ignis-swarm: reviewRouting is unconfigured for Phase 4 reviewer \`${roleLabel(role)}\`. Run /ignis-onboarding to configure reviewRouting.fallbackChain.`,
    );
  }

  const chainSummary = formatChainSummary(resolved.steps);
  const cmd = runnerCommand(role, payload?.cwd);
  return deny(
    [
      `Blocked by ignis-swarm: un-routed invoke_subagent for Phase 4 reviewer \`${roleLabel(role)}\` is disallowed (chain=[${chainSummary}]).`,
      `Run the Phase 4 reviewer runner instead: ${cmd}`,
    ].join("\n"),
  );
}

export function evaluateSwarm(payload) {
  const args = payload?.toolCall?.args;
  if (!isPlainObject(args)) return null;
  const action = typeof args.action === "string" ? args.action.trim().toLowerCase() : "";
  if (action !== "add" && action !== "model") return null;

  const role = matchSwarmWorkerRole(args.name);
  if (!role) return null;

  const requestedModel = typeof args.model === "string" ? args.model.trim() : "";
  if (!requestedModel) {
    return deny(
      `Blocked by ignis-swarm: Phase 4 reviewer swarm worker "${args.name.trim()}" requires an explicit non-Hydrogen model slug.`,
    );
  }
  if (isDisallowedReviewModel(requestedModel)) {
    return deny(
      `Blocked by ignis-swarm: model "${requestedModel}" is prohibited for Phase 4 review ("pro" maps to a Hydrogen-tiered model).`,
    );
  }

  const dataDir = brokerDataDir(brokerHome());
  const routing = loadReviewRouting(dataDir);
  const resolved = resolveEffectiveChain(routing, { phase: "phase4" });

  if (resolved.mode === "unconfigured") {
    return deny(
      `Blocked by ignis-swarm: reviewRouting is unconfigured for Phase 4 reviewer \`${roleLabel(role)}\`. Run /ignis-onboarding to configure reviewRouting.fallbackChain.`,
    );
  }

  const { steps } = resolved;
  const leadingAgy =
    steps[0]?.provider === "agy"
      ? extractSwarmHandoffSegment(steps, 0).swarmSteps.map((step) => step.model.toLowerCase())
      : [];
  if (leadingAgy.includes(requestedModel.toLowerCase())) return null;

  const chainSummary = formatChainSummary(steps);
  if (!steps.some((step) => step.provider === "agy")) {
    return deny(
      `Blocked by ignis-swarm: reviewRouting chain=[${chainSummary}] is external-CLI-only; swarm reviewer workers are disallowed (report BLOCKED if the CLI runner fails).`,
    );
  }

  const dirs = [payload.cwd, ...(Array.isArray(payload.workspacePaths) ? payload.workspacePaths : [])].filter(
    (dir) => typeof dir === "string" && dir.trim(),
  );
  const env = gitEnv();
  let decision;
  try {
    decision = reviewGateDecision(dataDir, dirs, { env, role, requestedModel });
  } catch (err) {
    decision = {
      allow: false,
      missing: [],
      errors: [{ dir: null, message: `review state check failed: ${err.message}` }],
      roots: [],
      allowedModels: [],
    };
  }
  if (decision.allow) return null;

  const lines = [
    `Blocked by ignis-swarm: swarm Phase 4 reviewer \`${roleLabel(role)}\` with model "${requestedModel}" is not authorized yet (chain=[${chainSummary}]).`,
  ];
  if (decision.missing.length > 0) {
    lines.push("Run the Phase 4 runner first for each workspace root:");
    lines.push(
      ...decision.missing.map((root) => `- ${runnerCommand(role, root, { executionContext: "swarm" })}`),
    );
  }
  if (decision.errors.length > 0) {
    lines.push("The review state could not be checked for:");
    lines.push(...decision.errors.map(({ dir, message }) => `- ${dir ?? "(no directory)"}: ${message}`));
  }
  if (decision.missing.length === 0 && decision.errors.length === 0) {
    if (decision.allowedModels.length > 0) {
      lines.push(`Authorized swarm handoff models for this HEAD: ${decision.allowedModels.join(", ")}.`);
    } else if (decision.roots.length > 0) {
      lines.push("No fresh swarm_handoff authorizes this model at the current HEAD. Run:");
      lines.push(
        ...decision.roots.map((root) => `- ${runnerCommand(role, root, { executionContext: "swarm" })}`),
      );
    } else {
      lines.push(
        `No fresh swarm_handoff authorizes this model. Run: ${runnerCommand(role, payload?.cwd, { executionContext: "swarm" })}`,
      );
    }
  }
  return deny(lines.join("\n"));
}
