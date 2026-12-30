import { brokerDataDir, brokerHome } from "../scripts/broker/config.mjs";
import { loadOnboardingState } from "../scripts/broker/onboarding.mjs";
import { reviewChainHash, reviewGateDecision } from "../scripts/broker/review-state.mjs";
import { isPlainObject, isQuotablePath, pluginScript } from "../scripts/lib/common.mjs";
import { gitEnv } from "../scripts/lib/git-changes.mjs";
import {
  DEFAULT_WORKER_MODELS,
  extractSwarmHandoffSegment,
  formatChainSummary,
  isDisallowedReviewModel,
  resolveEffectiveChain,
} from "../scripts/lib/review-chain.mjs";

const BLIND_SWARM_RE = /^@?(?:[a-z0-9._-]+[/:])?(?:blind-edge-hunter|blind-reviewer)(?:[-_][a-z0-9_-]+)?$/i;
const ACCEPTANCE_SWARM_RE = /^@?(?:[a-z0-9._-]+[/:])?(?:acceptance-auditor|acceptance-reviewer)(?:[-_][a-z0-9_-]+)?$/i;
const MONITOR_RE = /^@?monitor$/i;
const ALL_WORKERS_RE = /^@?all$/i;
const WORKER_PREFIX_RE = /^@?(?:[a-z0-9._-]+[/:])?/;
const NUMBER_PART_RE = /^[a-z]?\d+$/;
const CODING_FIRST_PARTS = new Set(["worker", "impl"]);
const VERIFIER_FIRST_PARTS = new Set(["verifier", "reviewer", "auditor", "rev", "review"]);
const VERIFIER_LAST_PARTS = new Set(["verifier", "reviewer", "auditor"]);
const UNREADABLE_TYPE = "could not read the subagent type; refusing un-routed Phase 4 review";
const UNREADABLE_ONBOARDING =
  "Blocked by ignis-swarm: onboarding.json is unreadable, so the Phase 4 review chain is unknown. Run /ignis-onboarding.";
const ACCEPTED_MODELS = "Phase 4 review accepts Gemini Neon or Carbon, or another family.";
const USE_PRESET_WORKER = [
  "Blocked by ignis-swarm: plugin workers are on, so coding runs on the preset that the user saved.",
  "Call `worker_spawn` with `id`, `task` (the full brief) and `cwd` (the main checkout).",
  "If it fails, stop and tell the user; add no native worker in its place.",
  "If the user asked for another model for this task, use `invoke_subagent`.",
  "A worker that only verifies or reviews needs a name such as `verifier-1`.",
].join(" ");
const RUN_FROM_FOLDER = "Run a command that has no `--cwd` from the repository folder.";

export function matchSubagentRole(typeName) {
  if (typeof typeName !== "string") return null;
  const norm = typeName.trim().toLowerCase().replace(/^@/, "");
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

function isVerifierName(name) {
  const parts = name.toLowerCase().replace(WORKER_PREFIX_RE, "").split(/[-_.]+/).filter(Boolean);
  while (NUMBER_PART_RE.test(parts.at(-1) ?? "")) parts.pop();
  if (CODING_FIRST_PARTS.has(parts[0])) return false;
  return VERIFIER_FIRST_PARTS.has(parts[0]) || VERIFIER_LAST_PARTS.has(parts.at(-1));
}

function deny(reason) {
  return { decision: "deny", reason };
}

function loadSettings(dataDir) {
  try {
    return loadOnboardingState(dataDir);
  } catch {
    return null;
  }
}

function denyRefusedModel(model) {
  return deny(`Blocked by ignis-swarm: model "${model.trim()}" is refused. ${ACCEPTED_MODELS}`);
}

function isForked(fork) {
  return typeof fork === "string" ? fork.trim() !== "" : Boolean(fork);
}

function runnerPathForRole(role) {
  return pluginScript(role === "acceptance" ? "run-acceptance-review.mjs" : "run-blind-review.mjs");
}

function folderHint(dirs) {
  return dirs.some((dir) => typeof dir === "string" && !isQuotablePath(dir.trim())) ? [RUN_FROM_FOLDER] : [];
}

function runnerCommand(role, steps, cwd, { executionContext = null } = {}) {
  const parts = [`node "${runnerPathForRole(role)}"`];
  if (role === "acceptance") {
    parts.push("--plan <plan-path>", "--base <base-sha>");
    if (steps.some((step) => step.provider === "claude")) parts.push("--checks <checks-file>");
  } else {
    parts.push("--base <base-sha>");
  }
  if (executionContext) {
    parts.push(`--execution-context ${executionContext}`);
  }
  if (typeof cwd === "string" && cwd.trim() !== "" && isQuotablePath(cwd.trim())) {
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
    if (disallowed) return denyRefusedModel(disallowed);
  }

  const dataDir = brokerDataDir(brokerHome());
  const routing = loadSettings(dataDir)?.reviewRouting;
  if (!routing) return deny(UNREADABLE_ONBOARDING);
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
  const cmd = runnerCommand(role, resolved.steps, payload?.cwd);
  return deny(
    [
      `Blocked by ignis-swarm: un-routed invoke_subagent for Phase 4 reviewer \`${roleLabel(role)}\` is disallowed (chain=[${chainSummary}]).`,
      `Run the Phase 4 reviewer runner instead: ${cmd}`,
      ...folderHint([payload?.cwd]),
    ].join("\n"),
  );
}

function evaluateWorkerModel(action, args, requestedModel) {
  const name = typeof args.name === "string" ? args.name.trim() : "";
  const { coding, mechanical, verifier, fallback } = DEFAULT_WORKER_MODELS;
  const verifies = isVerifierName(name);
  if (action === "add" && !verifies && !MONITOR_RE.test(name)) {
    const settings = loadSettings(brokerDataDir(brokerHome()));
    if (settings?.workers?.enabled === true) return deny(USE_PRESET_WORKER);
  }
  const noForkHint = isForked(args.fork) ? " Add it again without `fork`." : "";
  const namesModel = requestedModel !== "" && requestedModel.toLowerCase() !== "inherit";
  if (action === "add" && !namesModel && !MONITOR_RE.test(name)) {
    const forkHint = noForkHint && !verifies ? " With `fork`, pass the coordinator's model." : noForkHint;
    return deny(
      `Blocked by ignis-swarm: a swarm worker needs an explicit \`model\`. Use "${coding}" for coding, "${mechanical}" for mechanical work, "${verifier}" to verify or review. On an account without Helium, use "${fallback}".${forkHint}`,
    );
  }
  if (verifies && isDisallowedReviewModel(requestedModel)) {
    return deny(
      `Blocked by ignis-swarm: "${name}" is the name of a verifier or reviewer, and model "${requestedModel}" is refused for one. Use "${verifier}", or start its name with \`worker-\` if it does other work.${noForkHint}`,
    );
  }
  return null;
}

export function evaluateSwarm(payload) {
  const args = payload?.toolCall?.args;
  if (!isPlainObject(args)) return null;
  const action = typeof args.action === "string" ? args.action.trim().toLowerCase() : "";
  if (action !== "add" && action !== "model") return null;

  const requestedModel = typeof args.model === "string" ? args.model.trim() : "";
  if (action === "model" && typeof args.name === "string" && ALL_WORKERS_RE.test(args.name.trim())) {
    if (!isDisallowedReviewModel(requestedModel)) return null;
    return deny(
      `Blocked by ignis-swarm: switching all workers to "${requestedModel}" would also switch live Phase 4 reviewers. ${ACCEPTED_MODELS} Switch the other workers one by one.`,
    );
  }

  const role = matchSwarmWorkerRole(args.name);
  if (!role) return evaluateWorkerModel(action, args, requestedModel);

  if (action === "add" && isForked(args.fork)) {
    return deny(
      `Blocked by ignis-swarm: Phase 4 reviewer \`${roleLabel(role)}\` must start without the coordinator's conversation. Add it again without \`fork\`.`,
    );
  }
  if (!requestedModel) {
    return deny(
      `Blocked by ignis-swarm: Phase 4 reviewer swarm worker "${args.name.trim()}" requires an explicit model slug. ${ACCEPTED_MODELS}`,
    );
  }
  if (isDisallowedReviewModel(requestedModel)) return denyRefusedModel(requestedModel);

  const dataDir = brokerDataDir(brokerHome());
  const routing = loadSettings(dataDir)?.reviewRouting;
  if (!routing) return deny(UNREADABLE_ONBOARDING);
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
  const agyModels = steps.filter((step) => step.provider === "agy").map((step) => step.model.toLowerCase());
  if (agyModels.length === 0) {
    return deny(
      `Blocked by ignis-swarm: reviewRouting chain=[${chainSummary}] has no agy step, and only agy steps can run as swarm reviewers; swarm reviewer workers are disallowed (report BLOCKED if the runner fails).`,
    );
  }

  const dirs = [payload.cwd, ...(Array.isArray(payload.workspacePaths) ? payload.workspacePaths : [])].filter(
    (dir) => typeof dir === "string" && dir.trim(),
  );
  const env = gitEnv();
  let decision;
  try {
    decision = reviewGateDecision(dataDir, dirs, {
      env,
      role,
      requestedModel,
      expectedChainHash: reviewChainHash(steps),
    });
  } catch (err) {
    decision = {
      allow: false,
      missing: [],
      errors: [{ dir: null, message: `review state check failed: ${err.message}` }],
      roots: [],
      allowedModels: [],
    };
  }
  if (decision.allow && agyModels.includes(requestedModel.toLowerCase())) return null;

  const allowedModels = decision.allowedModels.filter((model) => agyModels.includes(model.toLowerCase()));
  const lines = [
    `Blocked by ignis-swarm: swarm Phase 4 reviewer \`${roleLabel(role)}\` with model "${requestedModel}" is not authorized yet (chain=[${chainSummary}]).`,
  ];
  if (decision.missing.length > 0) {
    lines.push("Run the Phase 4 runner first for each workspace root:");
    lines.push(
      ...decision.missing.map((root) => `- ${runnerCommand(role, steps, root, { executionContext: "swarm" })}`),
      ...folderHint(decision.missing),
    );
  }
  if (decision.errors.length > 0) {
    lines.push("The review state could not be checked for:");
    lines.push(...decision.errors.map(({ dir, message }) => `- ${dir ?? "(no directory)"}: ${message}`));
  }
  if (decision.missing.length === 0 && decision.errors.length === 0) {
    if (allowedModels.length > 0) {
      lines.push(`Authorized swarm handoff models for this HEAD: ${allowedModels.join(", ")}.`);
    } else if (decision.roots.length > 0) {
      lines.push("No fresh swarm_handoff authorizes this model at the current HEAD. Run:");
      lines.push(
        ...decision.roots.map((root) => `- ${runnerCommand(role, steps, root, { executionContext: "swarm" })}`),
        ...folderHint(decision.roots),
      );
    } else {
      lines.push(
        `No fresh swarm_handoff authorizes this model. Run: ${runnerCommand(role, steps, payload?.cwd, { executionContext: "swarm" })}`,
        ...folderHint([payload?.cwd]),
      );
    }
  }
  return deny(lines.join("\n"));
}
