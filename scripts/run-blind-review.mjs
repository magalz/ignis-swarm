#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import "./lib/program-lookup.mjs";
import { brokerDataDir, brokerHome } from "./broker/config.mjs";
import { loadOnboardingState } from "./broker/onboarding.mjs";
import {
  SWARM_HANDOFF_REFUSED,
  canPersistSwarmHandoff,
  isSwarmResumeAllowed,
  recordReviewState,
  reviewChainHash,
  reviewStatePath,
} from "./broker/review-state.mjs";
import { isMainModule } from "./lib/common.mjs";
import {
  collectChanges,
  gitEnv,
  gitToplevel,
  gitToplevelAndHead,
  nestedReposField,
  nestedReposNote,
} from "./lib/git-changes.mjs";
import {
  DEFAULT_SMOKE_TIMEOUT_MS,
  DEFAULT_TIMEOUT_MS,
  VALID_BACKENDS,
  VALID_EXECUTION_CONTEXTS,
  buildClaudeArgs,
  buildCodexArgs,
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
  runSmokeTest,
  runSmokeTestAsync,
} from "./lib/headless-cli.mjs";
import {
  DEFAULT_CLAUDE_CLI_MODEL,
  DEFAULT_PHASE4_EFFORT,
  MODEL_SLUG_RE,
  VALID_REVIEW_EFFORTS,
  executionBackendOf,
  isDisallowedReviewModel,
  isProviderStep,
  resolveEffectiveChain,
} from "./lib/review-chain.mjs";
import { sumWorkerCosts } from "./workers/constants.mjs";
import { EFFORT_RE, MODEL_ID_RE } from "./workers/providers/index.mjs";
import { createReviewRunRecorder, removeOldReviewRuns } from "./workers/review-runs.mjs";

export { buildClaudeArgs, buildCodexArgs, noVerdictReason, parseVerdict };

const DEFAULT_MAX_DIFF_BYTES = 20 * 1024 * 1024;
const MERGE_BASE_TIMEOUT_MS = 10_000;
const DIFF_TIMEOUT_MS = 30_000;
const UNCONFIGURED_REASON = "review chain is unconfigured; run /ignis-onboarding";
const BLIND_REVIEW_PROMPT = [
  "You are an independent blind code reviewer.",
  "Review ONLY the unified git diff provided on stdin.",
  "Identify correctness bugs, edge cases, security vulnerabilities, race conditions, and contract violations.",
  "Do not assume external context or invent requirements not visible in the diff.",
  "Report concrete findings with file paths and line references, or state clearly if no issues are found.",
  "When a line before the diff says that some content is not in the diff, say in your answer that it was not reviewed.",
  "End your answer with exactly one final line, either Status: PASS or Status: ISSUES.",
  "Use Status: PASS when you found no HIGH or MEDIUM issues, otherwise use Status: ISSUES.",
].join(" ");

const VALUE_FLAG_MAP = {
  "--base": "base",
  "--cwd": "cwd",
  "--backend": "backend",
  "--model": "model",
  "--effort": "effort",
  "--execution-context": "executionContext",
};

function validateCommonOptions(opts) {
  if (opts.backend === "native") {
    throw new Error("backend=native is removed; configure a fallbackChain without pro/Hydrogen");
  }
  if (!VALID_BACKENDS.has(opts.backend)) {
    throw new Error(`unsupported backend: ${opts.backend}`);
  }
  const isProvider = isProviderStep({ provider: opts.backend });
  if (opts.model !== null && opts.model !== undefined) {
    if (typeof opts.model !== "string" || !(isProvider ? MODEL_ID_RE : MODEL_SLUG_RE).test(opts.model)) {
      throw new Error(`invalid --model: ${opts.model}`);
    }
    if (isDisallowedReviewModel(opts.model)) {
      throw new Error(`--model "${opts.model}" is disallowed for review`);
    }
  }
  if (opts.effort !== null && opts.effort !== undefined) {
    const isKnown = isProvider ? EFFORT_RE.test(opts.effort) : VALID_REVIEW_EFFORTS.has(opts.effort);
    if (typeof opts.effort !== "string" || !isKnown) {
      throw new Error(`invalid --effort: ${opts.effort}`);
    }
  }
  if (!VALID_EXECUTION_CONTEXTS.has(opts.executionContext)) {
    throw new Error(`invalid --execution-context: ${opts.executionContext}`);
  }
  if (!Number.isInteger(opts.startIndex) || opts.startIndex < 0) {
    throw new Error(`invalid --start-index: ${opts.startIndex}`);
  }
  if (opts.timeoutMs !== null && opts.timeoutMs !== undefined) assertTimeoutMs(opts.timeoutMs);
}

export function parseArgs(argv) {
  const opts = {
    base: null,
    cwd: process.cwd(),
    backend: "auto",
    fallback: false,
    model: null,
    effort: null,
    executionContext: "standalone",
    startIndex: 0,
    timeoutMs: null,
    json: false,
    smokeTest: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (Object.hasOwn(VALUE_FLAG_MAP, arg)) {
      if (i + 1 >= argv.length) throw new Error(`missing value for ${arg}`);
      opts[VALUE_FLAG_MAP[arg]] = argv[++i];
    } else if (arg === "--start-index") {
      if (i + 1 >= argv.length) throw new Error("missing value for --start-index");
      const raw = argv[++i];
      if (!/^\d+$/.test(raw)) {
        throw new Error(`invalid --start-index: ${raw}`);
      }
      opts.startIndex = Number(raw);
    } else if (arg === "--timeout-ms") {
      if (i + 1 >= argv.length) throw new Error("missing value for --timeout-ms");
      opts.timeoutMs = parseTimeoutMs(argv[++i]);
    } else if (arg === "--fallback") {
      opts.fallback = true;
    } else if (arg === "--json") {
      opts.json = true;
    } else if (arg === "--smoke-test") {
      opts.smokeTest = true;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }

  validateCommonOptions(opts);

  opts.timeoutMs ??= opts.smokeTest ? DEFAULT_SMOKE_TIMEOUT_MS : DEFAULT_TIMEOUT_MS;

  return opts;
}

function maxDiffBytes() {
  const configured = Number(process.env.IGNIS_REVIEW_MAX_DIFF_BYTES);
  return Number.isSafeInteger(configured) && configured > 0 ? configured : DEFAULT_MAX_DIFF_BYTES;
}

function isDirectory(dir) {
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

function openRepo(cwd, env) {
  if (!isDirectory(cwd)) {
    throw new Error(`--cwd is not a directory: ${cwd}`);
  }
  const top = gitToplevelAndHead(cwd, { env });
  if (top.notGit) {
    throw new Error(`${cwd} is not inside a git repository`);
  }
  if (top.error) {
    const code = top.error.code === "ENOENT" ? "git_failed" : top.error.code;
    return { error: { code, message: top.error.message } };
  }
  return top;
}

function validateBaseRef(base) {
  const trimmedBase = typeof base === "string" ? base.trim() : "";
  if (!trimmedBase) {
    throw new Error("--base <git-ref> is required");
  }
  if (trimmedBase.startsWith("-")) {
    throw new Error("--base must not start with '-'");
  }
  return trimmedBase;
}

function extractGitDiff(base, cwd) {
  const trimmedBase = validateBaseRef(base);
  const env = gitEnv();
  const repo = openRepo(cwd, env);
  if (repo.error) {
    return { failure: `${repo.error.code}: ${repo.error.message}`, snapshot: { error: repo.error.message } };
  }
  const snapshot = { root: repo.root, headSha: repo.headSha };

  let diffBase = "HEAD";
  if (snapshot.headSha !== "unborn") {
    const mergeBaseRes = spawnSync("git", ["merge-base", trimmedBase, snapshot.headSha], {
      cwd: snapshot.root,
      env,
      encoding: "utf8",
      timeout: MERGE_BASE_TIMEOUT_MS,
      windowsHide: true,
    });
    if (mergeBaseRes.error) {
      const code = mergeBaseRes.error.code === "ETIMEDOUT" ? "timeout" : "git_failed";
      return { failure: `${code}: git merge-base: ${mergeBaseRes.error.message}`, snapshot };
    }
    diffBase = (mergeBaseRes.stdout || "").trim();
    if (mergeBaseRes.status !== 0 || !diffBase) {
      const detail = (mergeBaseRes.stderr || "").trim() || `exit ${mergeBaseRes.status}`;
      throw new Error(`git merge-base failed for "${trimmedBase}": ${detail}`);
    }
  }

  const limit = maxDiffBytes();
  const changes = collectChanges(snapshot.root, {
    base: diffBase,
    maxBytes: limit,
    env,
    timeoutMs: DIFF_TIMEOUT_MS,
  });
  if (changes.error) {
    const detail =
      changes.error.code === "too_large" ? `diff is larger than ${limit} bytes` : changes.error.message;
    return { failure: `${changes.error.code}: ${detail}`, snapshot };
  }
  return { diff: changes.diff, bytes: changes.bytes, nestedRepos: changes.nestedRepos, snapshot };
}

function reviewStatus(result) {
  if (result.swarmHandoff === true) return "swarm_handoff";
  if (result.blocked === true) return "blocked";
  return "reviewed";
}

function persistState(snapshot, result, resume, status) {
  if (snapshot.error) return snapshot.error;
  try {
    const allowedSwarmModels =
      status === "swarm_handoff" && Array.isArray(result.swarmSteps)
        ? result.swarmSteps.map((step) => step.model)
        : null;
    recordReviewState(brokerDataDir(brokerHome()), snapshot.root, {
      role: "blind",
      status,
      reason: status === "blocked" || status === "swarm_handoff" ? result.reason || null : null,
      headSha: snapshot.headSha,
      allowedSwarmModels,
      ...(status === "swarm_handoff" ? { ...resume, nextResumeIndex: result.nextResumeIndex } : {}),
    });
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

function stateHintPath(cwd) {
  const dataDir = brokerDataDir(brokerHome());
  const top = gitToplevel(cwd, { env: gitEnv() });
  return top.root
    ? reviewStatePath(dataDir, top.root, "blind")
    : path.dirname(reviewStatePath(dataDir, cwd, "blind"));
}

function withState(snapshot, result, persist = true, resume = null, status = reviewStatus(result)) {
  if (!persist) return result;
  const stateError = persistState(snapshot, result, resume, status);
  return stateError === null ? result : { ...result, stateError };
}

function blockedBeforeDiff(cwd, reason) {
  const repo = openRepo(cwd, gitEnv());
  const snapshot = repo.error
    ? { error: repo.error.message }
    : { root: repo.root, headSha: repo.headSha };
  return withState(snapshot, {
    completed: false,
    blocked: true,
    useNative: false,
    fallbackToNative: false,
    swarmHandoff: false,
    swarmSteps: [],
    nextResumeIndex: null,
    attempts: [],
    reason,
  });
}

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

function resolveOverrideSteps(opts, configuredSteps) {
  if (isProviderStep({ provider: opts.backend })) return [resolveProviderStep(opts, configuredSteps)];
  if (opts.backend === "claude") {
    const matching = configuredSteps.find((step) => step.provider === "claude");
    return [
      {
        provider: "claude",
        model: opts.model ?? matching?.model ?? null,
        effort: opts.effort ?? matching?.effort ?? DEFAULT_PHASE4_EFFORT,
      },
    ];
  }
  if (opts.backend === "codex") {
    const matching = configuredSteps.find((step) => step.provider === "codex");
    return [
      {
        provider: "codex",
        model: opts.model ?? matching?.model ?? null,
        effort: null,
      },
    ];
  }
  const uniqueAgyModels = [
    ...new Set(configuredSteps.filter((step) => step.provider === "agy" && step.model).map((step) => step.model)),
  ];
  const singleConfiguredAgyModel = uniqueAgyModels.length === 1 ? uniqueAgyModels[0] : null;
  const model = opts.model ?? singleConfiguredAgyModel;
  if (!model) {
    throw new Error("--backend agy requires --model <slug>");
  }
  return [{ provider: "agy", model, effort: null }];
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

function sumProviderUsage(usages) {
  const sum = (field) => usages.reduce((total, usage) => total + usage[field], 0);
  const { estimatedCostUsd, costIncomplete } = sumWorkerCosts(usages.map((usage) => usage.estimatedCostUsd));
  return {
    inputTokens: sum("inputTokens"),
    outputTokens: sum("outputTokens"),
    cachedReadTokens: sum("cachedReadTokens"),
    totalTokens: sum("totalTokens"),
    estimatedCostUsd,
    costIncomplete: costIncomplete || usages.some((usage) => usage.costIncomplete),
  };
}

export function buildReviewUsage(stepUsages) {
  const last = stepUsages.at(-1);
  if (!last) {
    return {
      inputTokens: 0,
      outputTokens: 0,
      cachedReadTokens: 0,
      totalTokens: 0,
      estimatedCostUsd: null,
    };
  }
  const providerUsages = stepUsages.filter(({ step }) => isProviderStep(step)).map(({ usage }) => usage);
  if (providerUsages.length === 0) return { ...last.usage, estimatedCostUsd: null };
  const spent = sumProviderUsage(providerUsages);
  if (isProviderStep(last.step)) return spent;
  const { estimatedCostUsd, costIncomplete } = spent;
  return { ...last.usage, estimatedCostUsd, costIncomplete };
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

function buildBlindStepInvocation(step, diff, opts) {
  if (executionBackendOf(step) === "agy") {
    return {
      provider: step.provider,
      prompt: BLIND_REVIEW_PROMPT,
      model: step.model,
      effort: step.effort ?? null,
      invokeOptions: {
        mode: "blind",
        isolateCwd: true,
        cwd: opts.cwd,
        input: diff,
        timeoutMs: opts.timeoutMs,
      },
    };
  }

  if (step.provider === "codex") {
    const resolvedModel = step.model || null;
    return {
      provider: "codex",
      prompt: BLIND_REVIEW_PROMPT,
      model: resolvedModel,
      effort: null,
      invokeOptions: {
        mode: "blind",
        isolateCwd: true,
        cwd: opts.cwd,
        input: `${BLIND_REVIEW_PROMPT}\n\n${diff}`,
        timeoutMs: opts.timeoutMs,
      },
    };
  }

  const resolvedModel = step.model || DEFAULT_CLAUDE_CLI_MODEL;
  const resolvedEffort = step.effort || DEFAULT_PHASE4_EFFORT;
  return {
    provider: "claude",
    prompt: BLIND_REVIEW_PROMPT,
    model: resolvedModel,
    effort: resolvedEffort,
    invokeOptions: {
      mode: "blind",
      cwd: opts.cwd,
      input: diff,
      timeoutMs: opts.timeoutMs,
    },
  };
}

function parseBlindStepResult(step, resolvedModel, resolvedEffort, res) {
  const spent = isProviderStep(step) ? { usage: res.parsedAgyResult.usage ?? null } : {};
  if (res.cancelled) {
    return {
      ok: false,
      ...spent,
      cancelled: true,
      reason: res.error?.message || "cancelled from Ignis Workers UI",
    };
  }
  const failure = failedCallReason(step.provider, res);
  if (failure !== null) return { ok: false, ...spent, reason: failure };

  if (executionBackendOf(step) === "agy") {
    const output = res.parsedAgyResult.response;
    const verdict = parseVerdict(output);
    if (verdict === null) {
      return { ok: false, ...spent, reason: noVerdictReason(output) };
    }
    return {
      ok: true,
      model: resolvedModel,
      verdict,
      output,
      stderr: res.stderr || "",
      usage: res.parsedAgyResult.usage ?? null,
    };
  }

  const output = res.stdout || "";
  const verdict = parseVerdict(output);
  if (verdict === null) {
    return { ok: false, reason: noVerdictReason(output) };
  }
  return {
    ok: true,
    model: resolvedModel,
    ...(step.provider === "claude" ? { effort: resolvedEffort } : {}),
    verdict,
    output,
    stderr: res.stderr || "",
    usage: null,
  };
}

function invokeBlindStep(step, diff, opts) {
  const spec = buildBlindStepInvocation(step, diff, opts);
  const res = invokeBackend(spec.provider, spec.prompt, spec.model, spec.effort, spec.invokeOptions);
  return parseBlindStepResult(step, spec.model, spec.effort, res);
}

async function invokeBlindStepAsync(step, diff, opts, { signal, onSpawn, onChunk } = {}) {
  const spec = buildBlindStepInvocation(step, diff, opts);
  const res = await invokeBackendAsync(spec.provider, spec.prompt, spec.model, spec.effort, {
    ...spec.invokeOptions,
    signal,
    onSpawn,
    onChunk,
  });
  return parseBlindStepResult(step, spec.model, spec.effort, res);
}

function formatBlindChainResult(chainResult, base, extracted) {
  const { cancelled, ...rest } = chainResult;
  return {
    ...rest,
    ...(cancelled ? { cancelled: true } : {}),
    useNative: false,
    fallbackToNative: false,
    base,
    diffBytes: extracted.bytes,
    ...nestedReposField(extracted),
  };
}

function finalizeBlindReview(
  opts,
  configuredSteps,
  shouldPersist,
  resumeAllowed,
  extracted,
  chainResult
) {
  const finalResult = formatBlindChainResult(chainResult, opts.base, extracted);
  if (
    shouldPersist &&
    finalResult.swarmHandoff &&
    !canPersistSwarmHandoff({
      backend: opts.backend,
      resumeAllowed,
      configuredSteps,
      swarmSteps: finalResult.swarmSteps,
    })
  ) {
    return { ...finalResult, stateError: SWARM_HANDOFF_REFUSED };
  }

  return withState(extracted.snapshot, finalResult, shouldPersist, {
    startIndex: opts.startIndex,
    chainHash: reviewChainHash(configuredSteps),
  });
}

function formatBlindCliOutput(opts, result) {
  if (opts.json || opts.smokeTest || !result.completed) {
    return `${JSON.stringify(result, null, 2)}\n`;
  }
  return result.output || "";
}

function resolveBlindExecution(rawOpts) {
  const opts = {
    base: null,
    cwd: process.cwd(),
    backend: "auto",
    fallback: false,
    model: null,
    effort: null,
    executionContext: "standalone",
    startIndex: 0,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    json: false,
    smokeTest: false,
    ...rawOpts,
  };

  validateCommonOptions(opts);
  opts.timeoutMs ??= DEFAULT_TIMEOUT_MS;

  if (opts.smokeTest) {
    if (executionBackendOf({ provider: opts.backend }) === "agy" && !opts.model) {
      throw new Error(`--smoke-test with --backend ${opts.backend} requires --model <slug>`);
    }
    return { smokeOptions: opts };
  }

  validateBaseRef(opts.base);

  let onboarding;
  try {
    onboarding = loadOnboardingState(brokerDataDir(brokerHome()));
  } catch (err) {
    return {
      earlyResult: blockedBeforeDiff(
        opts.cwd,
        `onboarding.json is unreadable: ${err.message}; run /ignis-onboarding`
      ),
    };
  }

  const resolved = resolveEffectiveChain(onboarding.reviewRouting, { phase: "phase4" });
  const configuredSteps = resolved.mode === "chain" ? resolved.steps : [];
  const shouldPersist =
    opts.backend === "auto" || configuredSteps.some((step) => step.provider === opts.backend);

  let steps;
  if (opts.backend === "auto") {
    if (resolved.mode === "unconfigured") {
      return { earlyResult: blockedBeforeDiff(opts.cwd, UNCONFIGURED_REASON) };
    }
    steps = configuredSteps.map((step) => ({ ...step }));
    if (opts.model !== null) {
      if (steps.length > 1) {
        throw new Error(
          "--model with --backend auto requires a single-step chain or explicit --backend"
        );
      }
      steps[0] = { ...steps[0], model: opts.model };
    }
    if (opts.effort !== null) {
      steps = steps.map((step) =>
        step.provider === "claude" ? { ...step, effort: opts.effort } : step
      );
    }
  } else {
    steps = resolveOverrideSteps(opts, configuredSteps);
  }

  const extracted = extractGitDiff(opts.base, opts.cwd);
  if (extracted.failure) {
    return {
      earlyResult: withState(
        extracted.snapshot,
        {
          completed: false,
          blocked: true,
          useNative: false,
          fallbackToNative: false,
          swarmHandoff: false,
          swarmSteps: [],
          nextResumeIndex: null,
          attempts: [],
          reason: `diff extraction failed: ${extracted.failure}`,
          base: opts.base,
        },
        shouldPersist
      ),
    };
  }

  const note = nestedReposNote(extracted.nestedRepos);
  if (extracted.bytes === 0) {
    return {
      earlyResult: withState(
        extracted.snapshot,
        {
          completed: false,
          blocked: true,
          useNative: false,
          fallbackToNative: false,
          swarmHandoff: false,
          swarmSteps: [],
          nextResumeIndex: null,
          attempts: [],
          reason: `no changes between ${opts.base} and the working tree, so no reviewer ran; check --base${note && `. ${note}`}`,
          base: opts.base,
          diffBytes: 0,
          ...nestedReposField(extracted),
        },
        shouldPersist,
        null,
        "empty"
      ),
    };
  }

  const resumeAllowed = isSwarmResumeAllowed(brokerDataDir(brokerHome()), extracted.snapshot.root, {
    role: "blind",
    headSha: extracted.snapshot.headSha,
    configuredSteps,
    startIndex: opts.startIndex,
  });

  const reviewInput = note ? `${note}\n\n${extracted.diff}` : extracted.diff;
  return { opts, configuredSteps, shouldPersist, resumeAllowed, steps, extracted, reviewInput };
}

export function runBlindReview(rawOpts) {
  const resolved = resolveBlindExecution(rawOpts);
  if (resolved.smokeOptions) return runSmokeTest(resolved.smokeOptions);
  if (resolved.earlyResult) return resolved.earlyResult;
  const { opts, configuredSteps, shouldPersist, resumeAllowed, steps, extracted, reviewInput } = resolved;
  refuseProviderSteps(steps, opts);

  const chainResult = executeFallbackChain({
    steps,
    executionContext: opts.executionContext,
    startIndex: opts.startIndex,
    invokeStep: (step) => invokeBlindStep(step, reviewInput, opts),
  });

  return finalizeBlindReview(
    opts,
    configuredSteps,
    shouldPersist,
    resumeAllowed,
    extracted,
    chainResult
  );
}

export async function runBlindReviewAsync(rawOpts) {
  const resolved = resolveBlindExecution(rawOpts);
  if (resolved.smokeOptions) return runSmokeTestAsync(resolved.smokeOptions);
  if (resolved.earlyResult) return resolved.earlyResult;
  const { opts, configuredSteps, shouldPersist, resumeAllowed, steps, extracted, reviewInput } = resolved;

  const startedAtMs = Date.now();
  const abortController = new AbortController();
  const unlinkSignal = linkExternalSignal(rawOpts?.signal ?? null, abortController);
  const home = brokerHome();
  const recorder = createSafeReviewRecorder({
    dataDir: brokerDataDir(home),
    role: "blind",
    repoRoot: extracted.snapshot.root ?? null,
    headSha: extracted.snapshot.headSha ?? null,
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
      executionContext: opts.executionContext,
      startIndex: opts.startIndex,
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
        invokeBlindStepAsync(step, reviewInput, opts, {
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
  if (chainResult.cancelled || abortController.signal.aborted || recorder.isCancelRequested()) {
    if (!recorder.isCancelRequested()) {
      recorder.cancel(chainResult.reason);
    }
  } else if (chainResult.swarmHandoff) {
    const handoffIndex = opts.startIndex + chainResult.attempts.length;
    recorder.stepStart(handoffIndex, steps[handoffIndex]);
    recorder.handoff(chainResult.reason);
    recorder.finish({
      state: "handoff",
      verdict: null,
      reason: chainResult.reason,
      outputPreview: "",
      usage: buildReviewUsage(stepUsages),
      durationMs,
    });
  } else if (chainResult.completed) {
    const state =
      chainResult.verdict === "PASS" ? "passed" : chainResult.verdict === "ISSUES" ? "issues" : "blocked";
    recorder.finish({
      state,
      verdict: chainResult.verdict,
      reason: null,
      outputPreview: chainResult.output || "",
      usage: buildReviewUsage(stepUsages),
      durationMs,
    });
  } else {
    recorder.finish({
      state: "blocked",
      verdict: null,
      reason: chainResult.reason || "blind review blocked",
      outputPreview: "",
      usage: buildReviewUsage(stepUsages),
      durationMs,
    });
  }

  return finalizeBlindReview(
    opts,
    configuredSteps,
    shouldPersist,
    resumeAllowed,
    extracted,
    chainResult
  );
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
    result = await runBlindReviewAsync({ ...opts, signal: sigtermController.signal });
  } finally {
    process.off("SIGTERM", onSigterm);
  }
  process.stdout.write(formatBlindCliOutput(opts, result));
  if (result.stateError) {
    process.stderr.write(
      `review state could not be recorded at ${stateHintPath(opts.cwd)}: ${result.stateError}\n`
    );
  }
}

const isEntrypoint = isMainModule(import.meta.url);

if (isEntrypoint) {
  main().catch((err) => {
    process.stderr.write(`${err.message}\n`);
    process.exit(1);
  });
}
