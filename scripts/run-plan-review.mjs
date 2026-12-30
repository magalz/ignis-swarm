#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { brokerDataDir, brokerHome, resolveRepoRoot } from "./broker/config.mjs";
import {
  VALID_PLAN_REVIEW_EFFORTS,
  defaultOnboardingState,
  loadOnboardingWithDiagnostics,
} from "./broker/onboarding.mjs";
import { keyNotices, withKeyVariable } from "./lib/cli-credentials.mjs";
import { isMainModule, pause } from "./lib/common.mjs";
import {
  DEFAULT_TIMEOUT_MS,
  VALID_BACKENDS,
  assertTimeoutMs,
  collectReviewSecrets,
  executeFallbackChain,
  executeFallbackChainAsync,
  failedCallReason,
  invokeBackend,
  invokeBackendAsync,
  noVerdictReason,
  parseTimeoutMs,
  parseVerdict,
} from "./lib/headless-cli.mjs";
import {
  buildReviewUsage,
  nameStepReason,
  refuseProviderSteps,
  resolveProviderStep,
  verdictUsageField,
} from "./lib/provider-steps.mjs";
import {
  DEFAULT_CLAUDE_CLI_MODEL,
  DEFAULT_PHASE0_EFFORT,
  MODEL_SLUG_RE,
  VALID_CHAIN_PROVIDERS,
  executionBackendOf,
  isDisallowedReviewModel,
  isProviderStep,
  resolveEffectiveChain,
} from "./lib/review-chain.mjs";
import { EFFORT_RE, MODEL_ID_RE, READY_PROVIDER_IDS } from "./workers/providers/index.mjs";
import { createReviewRunRecorder, planNotice, removeOldReviewRuns } from "./workers/review-runs.mjs";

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
  const isProvider = isProviderStep({ provider: backend });
  if (opts.effort !== null && opts.effort !== undefined) {
    const isKnown = isProvider ? EFFORT_RE.test(opts.effort) : VALID_PLAN_REVIEW_EFFORTS.has(opts.effort);
    if (typeof opts.effort !== "string" || !isKnown) {
      throw new Error(`invalid --effort: ${opts.effort}`);
    }
  }
  if (opts.model !== null && opts.model !== undefined) {
    if (typeof opts.model !== "string" || !(isProvider ? MODEL_ID_RE : MODEL_SLUG_RE).test(opts.model)) {
      throw new Error(`invalid --model: ${opts.model}`);
    }
    if (isDisallowedReviewModel(opts.model)) {
      throw new Error(`disallowed --model: ${opts.model}`);
    }
  }
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  assertTimeoutMs(timeoutMs);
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
      opts.timeoutMs = parseTimeoutMs(argv[++i]);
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

function singleConfiguredEffort(planReview, provider) {
  const chain = Array.isArray(planReview?.fallbackChain) ? planReview.fallbackChain : [];
  const efforts = [
    ...new Set(chain.filter((step) => step?.provider === provider && step.effort).map((step) => step.effort)),
  ];
  if (efforts.length === 1) return efforts[0];
  return provider === "claude" ? planReview?.effort || DEFAULT_PHASE0_EFFORT : null;
}

function buildExplicitStep(opts, planReview) {
  const provider = opts.backend;
  if (isProviderStep({ provider })) return resolveProviderStep(opts, planReview?.fallbackChain ?? []);
  if (provider === "agy") {
    const model = opts.model || singleConfiguredModel(planReview, "agy");
    if (!model) {
      throw new Error("--backend agy requires --model <slug> when no single agy model is configured");
    }
    return { provider: "agy", model, effort: null };
  }
  if (provider === "claude") {
    const model = opts.model || singleConfiguredModel(planReview, "claude") || DEFAULT_CLAUDE_CLI_MODEL;
    const effort = opts.effort || singleConfiguredEffort(planReview, "claude");
    return { provider: "claude", model, effort };
  }
  const model = opts.model || singleConfiguredModel(planReview, "codex") || null;
  return { provider: "codex", model, effort: opts.effort || singleConfiguredEffort(planReview, "codex") };
}

function prepareChainSteps(steps, opts, planReview) {
  if (opts.model && steps.length > 1) {
    throw new Error(
      `--model cannot be combined with --backend auto on a multi-step fallback chain; specify --backend <${[...VALID_CHAIN_PROVIDERS, ...READY_PROVIDER_IDS].join("|")}>`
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
        effort: opts.effort || step.effort || null,
      };
    }
    return {
      provider: step.provider,
      model: opts.model || step.model,
      effort: step.effort ?? null,
    };
  });
}

const NOOP_RECORDER = Object.freeze({
  runId: null,
  stepStart() {},
  setChildPid() {},
  pushStream() {},
  stepFailed() {},
  handoff() {},
  finish() {},
  cancel() {},
  isCancelRequested() {
    return false;
  },
  watchCancel() {
    return () => {};
  },
});

function safeRecorderCall(fn) {
  try {
    return fn();
  } catch {
    return undefined;
  }
}

function createSafeReviewRecorder(options) {
  let raw;
  try {
    raw = createReviewRunRecorder(options);
  } catch {
    return NOOP_RECORDER;
  }
  return {
    runId: raw.runId,
    stepStart: (...args) => safeRecorderCall(() => raw.stepStart(...args)),
    setChildPid: (...args) => safeRecorderCall(() => raw.setChildPid(...args)),
    pushStream: (...args) => safeRecorderCall(() => raw.pushStream(...args)),
    stepFailed: (...args) => safeRecorderCall(() => raw.stepFailed(...args)),
    handoff: (...args) => safeRecorderCall(() => raw.handoff(...args)),
    finish: (...args) => safeRecorderCall(() => raw.finish(...args)),
    cancel: (...args) => safeRecorderCall(() => raw.cancel(...args)),
    isCancelRequested: () => Boolean(safeRecorderCall(() => raw.isCancelRequested())),
    watchCancel: (abortController, intervalMs) => {
      const stop = safeRecorderCall(() => raw.watchCancel(abortController, intervalMs));
      return typeof stop === "function" ? () => safeRecorderCall(stop) : () => {};
    },
  };
}

function linkExternalSignal(externalSignal, abortController) {
  if (!externalSignal) return () => {};
  if (externalSignal.aborted) {
    abortController.abort(externalSignal.reason);
    return () => {};
  }
  const onAbort = () => abortController.abort(externalSignal.reason);
  externalSignal.addEventListener("abort", onAbort, { once: true });
  return () => externalSignal.removeEventListener("abort", onAbort);
}

function buildPlanStepInvocation(step, opts, planText) {
  const provider = step.provider;
  const stdinPayload =
    provider === "codex" ? `${PLAN_REVIEW_PROMPT}\n\n${planText}` : planText;
  return {
    provider,
    prompt: PLAN_REVIEW_PROMPT,
    model: step.model,
    effort: step.effort,
    invokeOptions: {
      mode: "plan",
      cwd: opts.cwd,
      input: stdinPayload,
      timeoutMs: opts.timeoutMs,
      planOnly: opts.planOnly,
      isolateCwd: provider === "codex" || executionBackendOf(step) === "agy",
    },
  };
}

function parsePlanStepResult(step, res) {
  const provider = step.provider;
  const spent = isProviderStep(step) ? { usage: res.parsedAgyResult.usage ?? null } : {};
  if (res.cancelled) {
    return {
      ok: false,
      ...spent,
      cancelled: true,
      reason: res.error?.message || "cancelled from Ignis Workers UI",
    };
  }

  const failure = failedCallReason(provider, res);
  if (failure !== null) return { ok: false, ...spent, reason: nameStepReason(step, failure) };

  let output;
  let usage = null;
  if (executionBackendOf(step) === "agy") {
    output = res.parsedAgyResult.response;
    usage = res.parsedAgyResult.usage ?? null;
  } else {
    output = res.stdout || "";
  }

  const verdict = parseVerdict(output);
  if (verdict === null) {
    return { ok: false, ...spent, reason: nameStepReason(step, noVerdictReason(output)) };
  }

  return {
    ok: true,
    model: step.model,
    ...(provider === "claude" ? { effort: step.effort } : {}),
    verdict,
    output,
    stderr: res.stderr || "",
    usage,
  };
}

function invokePlanStep(step, opts, planText) {
  const spec = buildPlanStepInvocation(step, opts, planText);
  const res = invokeBackend(spec.provider, spec.prompt, spec.model, spec.effort, spec.invokeOptions);
  return parsePlanStepResult(step, res);
}

async function invokePlanStepAsync(step, opts, planText, { signal, onSpawn, onChunk } = {}) {
  const spec = buildPlanStepInvocation(step, opts, planText);
  const res = await invokeBackendAsync(spec.provider, spec.prompt, spec.model, spec.effort, {
    ...spec.invokeOptions,
    signal,
    onSpawn,
    onChunk,
  });
  return parsePlanStepResult(step, res);
}

function formatPlanChainResult(chainResult, planBytes) {
  if (!chainResult.completed) {
    return {
      completed: false,
      skipped: false,
      blocked: true,
      ...(chainResult.cancelled ? { cancelled: true } : {}),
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
    ...(Object.hasOwn(chainResult, "effort") ? { effort: chainResult.effort } : {}),
    planBytes,
    verdict: chainResult.verdict,
    output: chainResult.output,
    stderr: chainResult.stderr,
    attempts: chainResult.attempts,
  };
}

function formatPlanCliOutput(opts, result) {
  if (opts.json || result.useNative || result.skipped || result.blocked) {
    return `${JSON.stringify(result, null, 2)}\n`;
  }
  return result.output || "";
}

function resolvePlanExecution(rawOpts) {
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
      earlyResult: {
        completed: false,
        skipped: false,
        blocked: false,
        useNative: true,
        modelHint: "inherit",
        fallbackToNative: false,
        reason: "backend=native",
      },
    };
  }

  let steps;
  if (opts.backend === "auto") {
    const effective = resolveEffectiveChain(planReview, { phase: "phase0" });
    if (effective.mode === "disabled") {
      const planWarning = warnings.find((w) => ["unknown_plan_review_strategy", "invalid_plan_review"].includes(w.code));
      const reason = onboardingLoadError
        ? `planReview.strategy=disabled (onboarding.json unreadable: ${onboardingLoadError.slice(0, 400)})`
        : planWarning
          ? `planReview.strategy=disabled (${planWarning.message})`
          : "planReview.strategy=disabled";
      return {
        earlyResult: {
          completed: false,
          skipped: true,
          blocked: false,
          useNative: false,
          fallbackToNative: false,
          reason,
        },
      };
    }
    if (effective.mode === "native_inherit") {
      return {
        earlyResult: {
          completed: false,
          skipped: false,
          blocked: false,
          useNative: true,
          modelHint: "inherit",
          fallbackToNative: false,
          reason: "strategy=native_subagent",
        },
      };
    }
    if (effective.mode === "unconfigured") {
      return {
        earlyResult: {
          completed: false,
          skipped: false,
          blocked: true,
          useNative: false,
          fallbackToNative: false,
          planBytes,
          attempts: [],
          reason: "plan review chain is unconfigured; run /ignis-onboarding",
        },
      };
    }
    steps = prepareChainSteps(effective.steps, opts, planReview);
  } else {
    steps = [buildExplicitStep(opts, planReview)];
  }

  const { planOnly } = onboarding.externalCli;
  return {
    opts: { ...opts, planOnly },
    planText,
    planBytes,
    steps: steps.map((step) => withKeyVariable(step, planOnly)),
  };
}

export function runPlanReview(rawOpts) {
  const resolved = resolvePlanExecution(rawOpts);
  if (resolved.earlyResult) return resolved.earlyResult;
  const { opts, planText, planBytes, steps } = resolved;
  refuseProviderSteps(steps);

  const chainResult = executeFallbackChain({
    steps,
    executionContext: "standalone",
    invokeStep: (step) => invokePlanStep(step, opts, planText),
  });

  return formatPlanChainResult(chainResult, planBytes);
}

export async function runPlanReviewAsync(rawOpts) {
  const resolved = resolvePlanExecution(rawOpts);
  if (resolved.earlyResult) return resolved.earlyResult;
  const { opts, planText, planBytes, steps } = resolved;

  const startedAtMs = Date.now();
  const abortController = new AbortController();
  const unlinkSignal = linkExternalSignal(rawOpts?.signal ?? null, abortController);
  const home = brokerHome();
  const recorder = createSafeReviewRecorder({
    dataDir: brokerDataDir(home),
    role: "plan",
    repoRoot: opts.cwd ? resolveRepoRoot(opts.cwd) : null,
    headSha: null,
    chain: steps,
    secrets: collectReviewSecrets(rawOpts?.secrets),
  });
  removeOldReviewRuns(brokerDataDir(home));
  const stopWatch = recorder.watchCancel(abortController);
  const stepUsages = [];
  let chainResult;

  try {
    chainResult = await executeFallbackChainAsync({
      steps,
      executionContext: "standalone",
      signal: abortController.signal,
      onStepStart(step, idx) {
        recorder.stepStart(idx, step);
      },
      onStepEnd(step, idx, stepResult, durationMs) {
        if (stepResult?.usage) stepUsages.push({ step, usage: stepResult.usage });
        if (recorder.isCancelRequested()) abortController.abort();
        if (!stepResult?.ok && !stepResult?.cancelled && !abortController.signal.aborted) {
          recorder.stepFailed(idx, step, stepResult?.reason || "step failed", durationMs);
        }
      },
      invokeStep: (step, _idx, { signal }) =>
        invokePlanStepAsync(step, opts, planText, {
          signal,
          onSpawn: (pid) => recorder.setChildPid(pid),
          onChunk: (stream, text) => recorder.pushStream(stream, text),
        }),
    });
  } catch (err) {
    const durationMs = Math.max(0, Date.now() - startedAtMs);
    const detail = err instanceof Error ? err.message : String(err);
    if (abortController.signal.aborted || recorder.isCancelRequested()) {
      if (!recorder.isCancelRequested()) recorder.cancel(detail);
    } else {
      recorder.finish({
        state: "blocked",
        verdict: null,
        reason: detail,
        outputPreview: "",
        usage: buildReviewUsage(stepUsages),
        durationMs,
      });
    }
    throw err;
  } finally {
    stopWatch();
    unlinkSignal();
  }

  const durationMs = Math.max(0, Date.now() - startedAtMs);
  const usage = buildReviewUsage(stepUsages);
  if (chainResult.cancelled || abortController.signal.aborted || recorder.isCancelRequested()) {
    if (!recorder.isCancelRequested()) {
      recorder.cancel(chainResult.reason);
    }
  } else if (chainResult.completed) {
    const state =
      chainResult.verdict === "PASS" ? "passed" : chainResult.verdict === "ISSUES" ? "issues" : "blocked";
    recorder.finish({
      state,
      verdict: chainResult.verdict,
      reason: null,
      outputPreview: chainResult.output || "",
      usage,
      durationMs,
    });
  } else {
    recorder.finish({
      state: "blocked",
      verdict: null,
      reason: chainResult.reason || "plan review blocked",
      outputPreview: "",
      usage,
      durationMs,
    });
  }

  return { ...formatPlanChainResult(chainResult, planBytes), ...verdictUsageField(chainResult, usage) };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const sigtermController = new AbortController();
  const onSigterm = () => {
    if (!sigtermController.signal.aborted) {
      sigtermController.abort(new Error("cancelled from Ignis Workers UI"));
    }
  };
  process.on("SIGTERM", onSigterm);
  let result;
  try {
    result = await runPlanReviewAsync({ ...opts, signal: sigtermController.signal });
  } finally {
    process.off("SIGTERM", onSigterm);
  }
  if (!opts.json) process.stderr.write(keyNotices(result.attempts) + planNotice(result.usage));
  process.stdout.write(formatPlanCliOutput(opts, result));
}

if (isMainModule(import.meta.url)) {
  main().catch((err) => {
    process.stderr.write(`${err.message}\n`);
    process.exit(1);
  });
}
