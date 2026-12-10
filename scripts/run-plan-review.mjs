#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { brokerDataDir, brokerHome } from "./broker/config.mjs";
import {
  VALID_PLAN_REVIEW_EFFORTS,
  defaultOnboardingState,
  loadOnboardingWithDiagnostics,
} from "./broker/onboarding.mjs";
import { isMainModule, pause } from "./lib/common.mjs";
import {
  DEFAULT_TIMEOUT_MS,
  VALID_BACKENDS,
  executeFallbackChain,
  invokeBackend,
  noVerdictReason,
  parseVerdict,
} from "./lib/headless-cli.mjs";
import {
  DEFAULT_CLAUDE_CLI_MODEL,
  DEFAULT_PHASE0_EFFORT,
  MODEL_SLUG_RE,
  isDisallowedReviewModel,
  resolveEffectiveChain,
} from "./lib/review-chain.mjs";

export const DEFAULT_MAX_PLAN_BYTES = 512 * 1024;

export const PLAN_REVIEW_PROMPT = [
  "You are an independent cross-model plan reviewer.",
  "You have NO repository file access; review ONLY the plan text provided on stdin and do not hallucinate or assume repository facts not stated in the plan.",
  "Evaluate the plan for internal consistency, contract ambiguity, wave collisions and file-ownership overlaps, edge cases and security risks, YAGNI violations, and BDD testability.",
  "Report concrete findings with section references, or state clearly if no issues are found.",
  "End your answer with exactly one final line, either Status: PASS or Status: ISSUES.",
  "Use Status: PASS when you found no HIGH or MEDIUM issues, otherwise use Status: ISSUES.",
].join(" ");

const VALUE_FLAG_MAP = {
  "--plan": "plan",
  "--cwd": "cwd",
  "--backend": "backend",
  "--model": "model",
  "--effort": "effort",
};

function maxPlanBytes() {
  const configured = Number(process.env.IGNIS_PLAN_REVIEW_MAX_BYTES);
  return Number.isSafeInteger(configured) && configured > 0 ? configured : DEFAULT_MAX_PLAN_BYTES;
}

function validateOptions(opts) {
  if (!opts || typeof opts !== "object") {
    throw new Error("options must be an object");
  }
  const backend = opts.backend ?? "auto";
  if (!VALID_BACKENDS.has(backend)) {
    throw new Error(`unsupported backend: ${backend}`);
  }
  if (opts.effort !== null && opts.effort !== undefined) {
    if (typeof opts.effort !== "string" || !VALID_PLAN_REVIEW_EFFORTS.has(opts.effort)) {
      throw new Error(`invalid --effort: ${opts.effort}`);
    }
  }
  if (opts.model !== null && opts.model !== undefined) {
    if (typeof opts.model !== "string" || !MODEL_SLUG_RE.test(opts.model)) {
      throw new Error(`invalid --model: ${opts.model}`);
    }
    if (isDisallowedReviewModel(opts.model)) {
      throw new Error(`disallowed --model: ${opts.model}`);
    }
  }
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error(`invalid --timeout-ms: ${opts.timeoutMs}`);
  }
  const hasPlan = opts.plan !== null && opts.plan !== undefined;
  const hasStdin = opts.stdin === true;
  if (hasPlan && hasStdin) {
    throw new Error("cannot combine --plan and --stdin; provide exactly one");
  }
  if (!hasPlan && !hasStdin) {
    throw new Error("either --plan <path> or --stdin is required");
  }
  if (hasPlan && (typeof opts.plan !== "string" || !opts.plan.trim())) {
    throw new Error("--plan requires a non-empty file path");
  }
  return {
    plan: hasPlan ? opts.plan : null,
    stdin: hasStdin,
    stdinText: opts.stdinText,
    cwd: opts.cwd || process.cwd(),
    backend,
    model: opts.model ?? null,
    effort: opts.effort ?? null,
    timeoutMs,
    json: Boolean(opts.json),
  };
}

export function parseArgs(argv) {
  const opts = {
    plan: null,
    stdin: false,
    cwd: process.cwd(),
    backend: "auto",
    model: null,
    effort: null,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    json: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (Object.hasOwn(VALUE_FLAG_MAP, arg)) {
      if (i + 1 >= argv.length) throw new Error(`missing value for ${arg}`);
      opts[VALUE_FLAG_MAP[arg]] = argv[++i];
    } else if (arg === "--timeout-ms") {
      if (i + 1 >= argv.length) throw new Error("missing value for --timeout-ms");
      const raw = argv[++i];
      const parsed = Number(raw);
      if (raw.trim() === "" || !Number.isFinite(parsed) || parsed <= 0) {
        throw new Error(`invalid --timeout-ms: ${raw}`);
      }
      opts.timeoutMs = parsed;
    } else if (arg === "--stdin") {
      opts.stdin = true;
    } else if (arg === "--fallback") {
    } else if (arg === "--json") {
      opts.json = true;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }

  return validateOptions(opts);
}

export function readFdBounded(fd, limit, options = {}) {
  const readSync = options.readSync || fs.readSync;
  const sleep = options.sleep || pause;
  const now = options.now || Date.now;
  const retryDelayMs = options.retryDelayMs ?? 20;
  const deadlineMs = options.deadlineMs ?? 10000;
  const chunkSize = Math.min(16384, limit + 1);
  const chunks = [];
  let total = 0;
  let eagainSince = null;
  while (true) {
    const remaining = limit + 1 - total;
    const buf = Buffer.allocUnsafe(Math.min(chunkSize, remaining));
    let n;
    try {
      n = readSync(fd, buf, 0, buf.length, null);
    } catch (err) {
      if (err && err.code === "EAGAIN") {
        if (eagainSince === null) eagainSince = now();
        if (now() - eagainSince >= deadlineMs) {
          throw new Error(`plan input read timed out after ${deadlineMs} ms without data`);
        }
        sleep(retryDelayMs);
        continue;
      }
      if (err && err.code === "EOF") break;
      throw err;
    }
    eagainSince = null;
    if (n === 0) break;
    chunks.push(n === buf.length ? buf : buf.subarray(0, n));
    total += n;
    if (total > limit) {
      throw new Error(`plan input exceeds maximum size of ${limit} bytes`);
    }
  }
  return {
    planText: Buffer.concat(chunks, total).toString("utf8"),
    planBytes: total,
  };
}

function readAndValidatePlan(opts) {
  const limit = maxPlanBytes();
  let planText;
  let planBytes;

  if (opts.stdin) {
    if (typeof opts.stdinText === "string") {
      planText = opts.stdinText;
      planBytes = Buffer.byteLength(planText, "utf8");
      if (planBytes > limit) {
        throw new Error(`plan input exceeds maximum size of ${limit} bytes (got ${planBytes} bytes)`);
      }
    } else {
      ({ planText, planBytes } = readFdBounded(0, limit));
    }
  } else {
    const planPath = path.resolve(opts.cwd || process.cwd(), opts.plan);
    const stat = fs.statSync(planPath);
    if (stat.isFile() && stat.size > limit) {
      throw new Error(`plan input exceeds maximum size of ${limit} bytes (got ${stat.size} bytes)`);
    }
    const fd = fs.openSync(planPath, "r");
    try {
      ({ planText, planBytes } = readFdBounded(fd, limit));
    } finally {
      fs.closeSync(fd);
    }
  }

  if (typeof planText !== "string" || planText.trim().length === 0) {
    throw new Error("plan input is empty");
  }

  return { planText, planBytes };
}

function singleConfiguredModel(planReview, provider) {
  const chain = Array.isArray(planReview?.fallbackChain) ? planReview.fallbackChain : [];
  const models = [
    ...new Set(chain.filter((step) => step?.provider === provider && step.model).map((step) => step.model)),
  ];
  if (models.length === 1) return models[0];
  if (models.length > 1) return null;
  if (provider !== "agy" && planReview?.headlessBackend === provider && planReview.headlessModel) {
    return planReview.headlessModel;
  }
  return null;
}

function singleConfiguredEffort(planReview) {
  const chain = Array.isArray(planReview?.fallbackChain) ? planReview.fallbackChain : [];
  const efforts = [
    ...new Set(chain.filter((step) => step?.provider === "claude" && step.effort).map((step) => step.effort)),
  ];
  if (efforts.length === 1) return efforts[0];
  return planReview?.effort || DEFAULT_PHASE0_EFFORT;
}

function buildExplicitStep(opts, planReview) {
  const provider = opts.backend;
  if (provider === "agy") {
    const model = opts.model || singleConfiguredModel(planReview, "agy");
    if (!model) {
      throw new Error("--backend agy requires --model <slug> when no single agy model is configured");
    }
    return { provider: "agy", model, effort: null };
  }
  if (provider === "claude") {
    const model = opts.model || singleConfiguredModel(planReview, "claude") || DEFAULT_CLAUDE_CLI_MODEL;
    const effort = opts.effort || singleConfiguredEffort(planReview);
    return { provider: "claude", model, effort };
  }
  const model = opts.model || singleConfiguredModel(planReview, "codex") || null;
  return { provider: "codex", model, effort: null };
}

function prepareChainSteps(steps, opts, planReview) {
  if (opts.model && steps.length > 1) {
    throw new Error(
      "--model cannot be combined with --backend auto on a multi-step fallback chain; specify --backend <claude|codex|agy>"
    );
  }
  return steps.map((step) => {
    if (step.provider === "claude") {
      return {
        provider: "claude",
        model: opts.model || step.model || DEFAULT_CLAUDE_CLI_MODEL,
        effort: opts.effort || step.effort || planReview.effort || DEFAULT_PHASE0_EFFORT,
      };
    }
    if (step.provider === "codex") {
      return {
        provider: "codex",
        model: opts.model || step.model || null,
        effort: null,
      };
    }
    return {
      provider: "agy",
      model: opts.model || step.model,
      effort: null,
    };
  });
}

function invokePlanStep(step, opts, planText) {
  const provider = step.provider;
  const stdinPayload =
    provider === "codex" ? `${PLAN_REVIEW_PROMPT}\n\n${planText}` : planText;
  const res = invokeBackend(provider, PLAN_REVIEW_PROMPT, step.model, step.effort, {
    mode: "plan",
    cwd: opts.cwd,
    input: stdinPayload,
    timeoutMs: opts.timeoutMs,
    isolateCwd: provider === "codex" || provider === "agy",
  });

  if (res.error) {
    return { ok: false, reason: res.error.message };
  }

  if (res.status !== 0) {
    const detail = (
      (res.stderr || "").trim() ||
      (provider === "agy" && res.parsedAgyResult && !res.parsedAgyResult.ok
        ? res.parsedAgyResult.error
        : "") ||
      (res.stdout || "").trim()
    ).slice(0, 400);
    return { ok: false, reason: `${provider} exited with status ${res.status}: ${detail}` };
  }

  let output;
  if (provider === "agy") {
    if (!res.parsedAgyResult?.ok) {
      return { ok: false, reason: res.parsedAgyResult?.error || "agy returned no result" };
    }
    output = res.parsedAgyResult.response;
  } else {
    output = res.stdout || "";
  }

  const verdict = parseVerdict(output);
  if (verdict === null) {
    return { ok: false, reason: noVerdictReason(output) };
  }

  return {
    ok: true,
    model: step.model,
    ...(provider === "claude" ? { effort: step.effort } : {}),
    verdict,
    output,
    stderr: res.stderr || "",
  };
}

export function runPlanReview(rawOpts) {
  const opts = validateOptions(rawOpts);
  const { planText, planBytes } = readAndValidatePlan(opts);

  let onboarding;
  let warnings = [];
  let onboardingLoadError = null;
  try {
    const loaded = loadOnboardingWithDiagnostics(brokerDataDir(brokerHome()));
    onboarding = loaded.state;
    warnings = loaded.warnings || [];
  } catch (err) {
    onboardingLoadError = err?.message || String(err);
    onboarding = defaultOnboardingState();
  }
  const planReview = onboarding.planReview || defaultOnboardingState().planReview;

  if (opts.backend === "native") {
    return {
      completed: false,
      skipped: false,
      blocked: false,
      useNative: true,
      modelHint: "inherit",
      fallbackToNative: false,
      reason: "backend=native",
    };
  }

  let steps;
  if (opts.backend === "auto") {
    const effective = resolveEffectiveChain(planReview, { phase: "phase0" });
    if (effective.mode === "disabled") {
      const planWarning = warnings.find((w) => w.code === "unknown_plan_review_strategy");
      const reason = onboardingLoadError
        ? `planReview.strategy=disabled (onboarding.json unreadable: ${onboardingLoadError.slice(0, 400)})`
        : planWarning
          ? `planReview.strategy=disabled (${planWarning.message})`
          : "planReview.strategy=disabled";
      return {
        completed: false,
        skipped: true,
        blocked: false,
        useNative: false,
        fallbackToNative: false,
        reason,
      };
    }
    if (effective.mode === "native_inherit") {
      return {
        completed: false,
        skipped: false,
        blocked: false,
        useNative: true,
        modelHint: "inherit",
        fallbackToNative: false,
        reason: "strategy=native_subagent",
      };
    }
    if (effective.mode === "unconfigured") {
      return {
        completed: false,
        skipped: false,
        blocked: true,
        useNative: false,
        fallbackToNative: false,
        planBytes,
        attempts: [],
        reason: "plan review chain is unconfigured; run /ignis-onboarding",
      };
    }
    steps = prepareChainSteps(effective.steps, opts, planReview);
  } else {
    steps = [buildExplicitStep(opts, planReview)];
  }

  const chainResult = executeFallbackChain({
    steps,
    executionContext: "standalone",
    invokeStep: (step) => invokePlanStep(step, opts, planText),
  });

  if (!chainResult.completed) {
    return {
      completed: false,
      skipped: false,
      blocked: true,
      useNative: false,
      fallbackToNative: false,
      planBytes,
      attempts: chainResult.attempts,
      reason: chainResult.reason,
    };
  }

  return {
    completed: true,
    skipped: false,
    blocked: false,
    useNative: false,
    fallbackToNative: false,
    backend: chainResult.backend,
    model: chainResult.model,
    ...(chainResult.backend === "claude" ? { effort: chainResult.effort } : {}),
    planBytes,
    verdict: chainResult.verdict,
    output: chainResult.output,
    stderr: chainResult.stderr,
    attempts: chainResult.attempts,
  };
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const result = runPlanReview(opts);
  if (opts.json || result.useNative || result.skipped || result.blocked) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    process.stdout.write(result.output || "");
  }
}

if (isMainModule(import.meta.url)) {
  try {
    main();
  } catch (err) {
    process.stderr.write(`${err.message}\n`);
    process.exit(1);
  }
}
