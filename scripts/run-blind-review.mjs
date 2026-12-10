#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { brokerDataDir, brokerHome } from "./broker/config.mjs";
import { defaultOnboardingState, loadOnboardingState } from "./broker/onboarding.mjs";
import { recordReviewState, reviewStatePath } from "./broker/review-state.mjs";
import { isMainModule } from "./lib/common.mjs";
import { collectChanges, gitEnv, gitToplevel, headSha } from "./lib/git-changes.mjs";
import {
  DEFAULT_SMOKE_TIMEOUT_MS,
  DEFAULT_TIMEOUT_MS,
  VALID_BACKENDS,
  VALID_EXECUTION_CONTEXTS,
  buildClaudeArgs,
  buildCodexArgs,
  executeFallbackChain,
  invokeBackend,
  noVerdictReason,
  parseVerdict,
  runSmokeTest,
} from "./lib/headless-cli.mjs";
import {
  DEFAULT_CLAUDE_CLI_MODEL,
  DEFAULT_PHASE4_EFFORT,
  MODEL_SLUG_RE,
  VALID_REVIEW_EFFORTS,
  isDisallowedReviewModel,
  resolveEffectiveChain,
} from "./lib/review-chain.mjs";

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
  if (opts.model !== null && opts.model !== undefined) {
    if (typeof opts.model !== "string" || !MODEL_SLUG_RE.test(opts.model)) {
      throw new Error(`invalid --model: ${opts.model}`);
    }
    if (isDisallowedReviewModel(opts.model)) {
      throw new Error(`--model "${opts.model}" is disallowed for review`);
    }
  }
  if (opts.effort !== null && opts.effort !== undefined) {
    if (typeof opts.effort !== "string" || !VALID_REVIEW_EFFORTS.has(opts.effort)) {
      throw new Error(`invalid --effort: ${opts.effort}`);
    }
  }
  if (!VALID_EXECUTION_CONTEXTS.has(opts.executionContext)) {
    throw new Error(`invalid --execution-context: ${opts.executionContext}`);
  }
  if (!Number.isInteger(opts.startIndex) || opts.startIndex < 0) {
    throw new Error(`invalid --start-index: ${opts.startIndex}`);
  }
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
      opts.timeoutMs = Number(argv[++i]);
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

  if (opts.timeoutMs === null || Number.isNaN(opts.timeoutMs) || opts.timeoutMs <= 0) {
    opts.timeoutMs = opts.smokeTest ? DEFAULT_SMOKE_TIMEOUT_MS : DEFAULT_TIMEOUT_MS;
  }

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
  const top = gitToplevel(cwd, { env });
  if (top.notGit) {
    throw new Error(`${cwd} is not inside a git repository`);
  }
  if (top.error) {
    const code = top.error.code === "ENOENT" ? "git_failed" : top.error.code;
    return { error: { code, message: top.error.message } };
  }
  try {
    return { root: top.root, headSha: headSha(top.root, { env }) };
  } catch (err) {
    return { error: { code: "git_failed", message: err.message } };
  }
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
  return { diff: changes.diff, bytes: changes.bytes, snapshot };
}

function reviewStatus(result) {
  if (result.swarmHandoff === true) return "swarm_handoff";
  if (result.blocked === true) return "blocked";
  return result.diffBytes === 0 ? "empty" : "reviewed";
}

function persistState(snapshot, result) {
  if (snapshot.error) return snapshot.error;
  try {
    const status = reviewStatus(result);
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

function withState(snapshot, result, persist = true) {
  if (!persist) return result;
  const stateError = persistState(snapshot, result);
  return stateError === null ? result : { ...result, stateError };
}

function canPersistSwarmHandoff(opts, configuredSteps, result) {
  if (opts.backend !== "auto") return false;
  if (
    opts.startIndex > 0 &&
    configuredSteps.slice(0, opts.startIndex).some((step) => step.provider !== "agy")
  ) {
    return false;
  }
  if (!Array.isArray(result.swarmSteps) || result.swarmSteps.length === 0) return false;
  const configuredModels = new Set(
    configuredSteps
      .filter((step) => step.provider === "agy" && typeof step.model === "string")
      .map((step) => step.model.toLowerCase())
  );
  return result.swarmSteps.every(
    (step) => typeof step?.model === "string" && configuredModels.has(step.model.toLowerCase())
  );
}

function resolveOverrideSteps(opts, configuredSteps) {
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

function invokeBlindStep(step, diff, opts) {
  if (step.provider === "agy") {
    const res = invokeBackend("agy", BLIND_REVIEW_PROMPT, step.model, null, {
      mode: "blind",
      isolateCwd: true,
      cwd: opts.cwd,
      input: diff,
      timeoutMs: opts.timeoutMs,
    });
    if (res.error) {
      return { ok: false, reason: res.error.message };
    }
    if (res.status !== 0) {
      const detail = (
        (res.stderr || "").trim() ||
        (res.parsedAgyResult && !res.parsedAgyResult.ok ? res.parsedAgyResult.error : "") ||
        (res.stdout || "").trim()
      ).slice(0, 400);
      return { ok: false, reason: `agy exited with status ${res.status}: ${detail}` };
    }
    if (!res.parsedAgyResult?.ok) {
      return { ok: false, reason: res.parsedAgyResult?.error || "agy stream-json output was invalid" };
    }
    const output = res.parsedAgyResult.response;
    const verdict = parseVerdict(output);
    if (verdict === null) {
      return { ok: false, reason: noVerdictReason(output) };
    }
    return { ok: true, model: step.model, verdict, output, stderr: res.stderr || "" };
  }

  if (step.provider === "codex") {
    const resolvedModel = step.model || null;
    const res = invokeBackend("codex", BLIND_REVIEW_PROMPT, resolvedModel, null, {
      mode: "blind",
      isolateCwd: true,
      cwd: opts.cwd,
      input: `${BLIND_REVIEW_PROMPT}\n\n${diff}`,
      timeoutMs: opts.timeoutMs,
    });
    if (res.error) {
      return { ok: false, reason: res.error.message };
    }
    if (res.status !== 0) {
      const detail = ((res.stderr || "").trim() || (res.stdout || "").trim()).slice(0, 400);
      return { ok: false, reason: `codex exited with status ${res.status}: ${detail}` };
    }
    const output = res.stdout || "";
    const verdict = parseVerdict(output);
    if (verdict === null) {
      return { ok: false, reason: noVerdictReason(output) };
    }
    return { ok: true, model: resolvedModel, verdict, output, stderr: res.stderr || "" };
  }

  const resolvedModel = step.model || DEFAULT_CLAUDE_CLI_MODEL;
  const resolvedEffort = step.effort || DEFAULT_PHASE4_EFFORT;
  const res = invokeBackend("claude", BLIND_REVIEW_PROMPT, resolvedModel, resolvedEffort, {
    mode: "blind",
    cwd: opts.cwd,
    input: diff,
    timeoutMs: opts.timeoutMs,
  });
  if (res.error) {
    return { ok: false, reason: res.error.message };
  }
  if (res.status !== 0) {
    const detail = ((res.stderr || "").trim() || (res.stdout || "").trim()).slice(0, 400);
    return { ok: false, reason: `claude exited with status ${res.status}: ${detail}` };
  }
  const output = res.stdout || "";
  const verdict = parseVerdict(output);
  if (verdict === null) {
    return { ok: false, reason: noVerdictReason(output) };
  }
  return {
    ok: true,
    model: resolvedModel,
    effort: resolvedEffort,
    verdict,
    output,
    stderr: res.stderr || "",
  };
}

export function runBlindReview(rawOpts) {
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

  if (opts.smokeTest) {
    if (opts.backend !== "claude" && opts.backend !== "codex" && opts.backend !== "agy") {
      throw new Error("--smoke-test requires --backend claude|codex|agy");
    }
    if (opts.backend === "agy" && !opts.model) {
      throw new Error("--smoke-test with --backend agy requires --model <slug>");
    }
    return runSmokeTest(opts);
  }

  validateBaseRef(opts.base);

  let onboarding;
  try {
    onboarding = loadOnboardingState(brokerDataDir(brokerHome()));
  } catch {
    onboarding = defaultOnboardingState();
  }

  const resolved = resolveEffectiveChain(onboarding.reviewRouting, { phase: "phase4" });
  const configuredSteps = resolved.mode === "chain" ? resolved.steps : [];
  const shouldPersist =
    opts.backend === "auto" || configuredSteps.some((step) => step.provider === opts.backend);

  let steps;
  if (opts.backend === "auto") {
    if (resolved.mode === "unconfigured") {
      const repo = openRepo(opts.cwd, gitEnv());
      const snapshot = repo.error
        ? { error: repo.error.message }
        : { root: repo.root, headSha: repo.headSha };
      return withState(
        snapshot,
        {
          completed: false,
          blocked: true,
          useNative: false,
          fallbackToNative: false,
          swarmHandoff: false,
          swarmSteps: [],
          nextResumeIndex: null,
          attempts: [],
          reason: UNCONFIGURED_REASON,
        },
        shouldPersist
      );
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
    return withState(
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
    );
  }

  const diff = extracted.diff;
  const diffBytes = extracted.bytes;

  if (diffBytes === 0) {
    return withState(
      extracted.snapshot,
      {
        completed: true,
        blocked: false,
        useNative: false,
        fallbackToNative: false,
        swarmHandoff: false,
        swarmSteps: [],
        nextResumeIndex: null,
        backend: null,
        model: null,
        base: opts.base,
        diffBytes: 0,
        verdict: "PASS",
        output: "No changes found in diff.\n",
        stderr: "",
        attempts: [],
      },
      shouldPersist
    );
  }

  const chainResult = executeFallbackChain({
    steps,
    executionContext: opts.executionContext,
    startIndex: opts.startIndex,
    invokeStep: (step) => invokeBlindStep(step, diff, opts),
  });

  const finalResult = {
    ...chainResult,
    useNative: false,
    fallbackToNative: false,
    base: opts.base,
    diffBytes,
  };
  const persistResult =
    shouldPersist &&
    (!finalResult.swarmHandoff || canPersistSwarmHandoff(opts, configuredSteps, finalResult));

  return withState(extracted.snapshot, finalResult, persistResult);
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const result = runBlindReview(opts);
  if (opts.json || opts.smokeTest || !result.completed) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    process.stdout.write(result.output || "");
  }
  if (result.stateError) {
    process.stderr.write(
      `review state could not be recorded at ${stateHintPath(opts.cwd)}: ${result.stateError}\n`
    );
  }
}

const isEntrypoint = isMainModule(import.meta.url);

if (isEntrypoint) {
  try {
    main();
  } catch (err) {
    process.stderr.write(`${err.message}\n`);
    process.exit(1);
  }
}
