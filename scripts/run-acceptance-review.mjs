#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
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
import { collectChanges, gitEnv, gitToplevel, headSha } from "./lib/git-changes.mjs";
import {
  DEFAULT_SMOKE_TIMEOUT_MS,
  DEFAULT_TIMEOUT_MS,
  VALID_BACKENDS,
  VALID_EXECUTION_CONTEXTS,
  executeFallbackChain,
  executeFallbackChainAsync,
  invokeBackend,
  invokeBackendAsync,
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
import { collectBrokerSecrets } from "./workers/constants.mjs";
import { createReviewRunRecorder } from "./workers/review-runs.mjs";

export const DEFAULT_MAX_PLAN_BYTES = 512 * 1024;

export const ACCEPTANCE_REVIEW_PROMPT = [
  "You are an independent acceptance auditor (Reviewer B).",
  "Verify the delivered changes against the provided plan (if present), acceptance criteria, BDD scenarios, cross-task integration seams, and ADR/BDR records in docs/adr/ and docs/bdr/.",
  "HARD CONSTRAINT: Never modify, create, delete, stage, or commit any repository files; use shell commands only for read-only inspection and running tests or builds.",
  "Every criterion requires concrete proof with file:line references or command output; report missing criteria, seam failures, or missing ADR/BDR records.",
  "End your answer with exactly one final line, either Status: PASS or Status: ISSUES.",
  "Use Status: PASS when all acceptance criteria, seams, and ADR/BDR checks are satisfied, otherwise use Status: ISSUES.",
].join(" ");

const DEFAULT_MAX_DIFF_BYTES = 20 * 1024 * 1024;
const MERGE_BASE_TIMEOUT_MS = 10_000;
const DIFF_TIMEOUT_MS = 30_000;

const VALUE_FLAG_MAP = {
  "--base": "base",
  "--plan": "plan",
  "--cwd": "cwd",
  "--backend": "backend",
  "--model": "model",
  "--effort": "effort",
  "--execution-context": "executionContext",
};

function validateOptions(rawOpts) {
  if (!rawOpts || typeof rawOpts !== "object") {
    throw new Error("options must be an object");
  }
  const backend = rawOpts.backend ?? "auto";
  if (backend === "native") {
    throw new Error("backend=native is removed; configure a fallbackChain without pro/Hydrogen");
  }
  if (!VALID_BACKENDS.has(backend)) {
    throw new Error(`unsupported backend: ${backend}`);
  }
  const model = rawOpts.model ?? null;
  if (model !== null) {
    if (typeof model !== "string" || !MODEL_SLUG_RE.test(model)) {
      throw new Error(`invalid --model: ${model}`);
    }
    if (isDisallowedReviewModel(model)) {
      throw new Error(`model "${model}" is disallowed for review`);
    }
  }
  const effort = rawOpts.effort ?? null;
  if (effort !== null) {
    if (typeof effort !== "string" || !VALID_REVIEW_EFFORTS.has(effort)) {
      throw new Error(`invalid --effort: ${effort}`);
    }
  }
  const executionContext = rawOpts.executionContext ?? "standalone";
  if (typeof executionContext !== "string" || !VALID_EXECUTION_CONTEXTS.has(executionContext)) {
    throw new Error(`invalid --execution-context: ${executionContext}`);
  }
  const startIndex = rawOpts.startIndex ?? 0;
  if (typeof startIndex !== "number" || !Number.isInteger(startIndex) || startIndex < 0) {
    throw new Error(`invalid --start-index: ${rawOpts.startIndex}`);
  }
  const smokeTest = Boolean(rawOpts.smokeTest);
  const timeoutMs =
    rawOpts.timeoutMs === null || rawOpts.timeoutMs === undefined
      ? smokeTest
        ? DEFAULT_SMOKE_TIMEOUT_MS
        : DEFAULT_TIMEOUT_MS
      : rawOpts.timeoutMs;
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error(`invalid --timeout-ms: ${rawOpts.timeoutMs}`);
  }
  const plan = rawOpts.plan ?? null;
  if (plan !== null && (typeof plan !== "string" || !plan.trim())) {
    throw new Error("--plan requires a non-empty file path");
  }
  if (smokeTest) {
    if (backend !== "claude" && backend !== "codex" && backend !== "agy") {
      throw new Error("--smoke-test requires --backend claude|codex|agy");
    }
    if (backend === "agy" && !model) {
      throw new Error("--smoke-test with --backend agy requires --model <slug>");
    }
  } else {
    const trimmedBase = typeof rawOpts.base === "string" ? rawOpts.base.trim() : "";
    if (!trimmedBase) {
      throw new Error("--base <git-ref> is required");
    }
    if (trimmedBase.startsWith("-")) {
      throw new Error("--base must not start with '-'");
    }
  }
  return {
    base: typeof rawOpts.base === "string" ? rawOpts.base.trim() : null,
    plan,
    cwd: rawOpts.cwd || process.cwd(),
    backend,
    model,
    effort,
    executionContext,
    startIndex,
    timeoutMs,
    json: Boolean(rawOpts.json),
    smokeTest,
  };
}

export function parseArgs(argv) {
  const opts = {
    base: null,
    plan: null,
    cwd: process.cwd(),
    backend: "auto",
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
      if (!/^\d+$/.test(raw.trim())) {
        throw new Error(`invalid --start-index: ${raw}`);
      }
      opts.startIndex = Number(raw.trim());
    } else if (arg === "--timeout-ms") {
      if (i + 1 >= argv.length) throw new Error("missing value for --timeout-ms");
      const raw = argv[++i];
      const parsed = Number(raw);
      if (raw.trim() === "" || !Number.isFinite(parsed) || parsed <= 0) {
        throw new Error(`invalid --timeout-ms: ${raw}`);
      }
      opts.timeoutMs = parsed;
    } else if (arg === "--json") {
      opts.json = true;
    } else if (arg === "--smoke-test") {
      opts.smokeTest = true;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }

  return validateOptions(opts);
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

function extractGitDiff(base, cwd, env) {
  const repo = openRepo(cwd, env);
  if (repo.error) {
    return { failure: `${repo.error.code}: ${repo.error.message}`, snapshot: { error: repo.error.message } };
  }
  const snapshot = { root: repo.root, headSha: repo.headSha };

  let diffBase = "HEAD";
  if (snapshot.headSha !== "unborn") {
    const mergeBaseRes = spawnSync("git", ["merge-base", base, snapshot.headSha], {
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
      throw new Error(`git merge-base failed for "${base}": ${detail}`);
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

function loadPlanFile(filePath, limit = DEFAULT_MAX_PLAN_BYTES) {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch (err) {
    throw new Error(`plan file unreadable: ${filePath} (${err.message})`);
  }
  if (!stat.isFile()) {
    throw new Error(`plan path is not a regular file: ${filePath}`);
  }
  if (stat.size > limit) {
    throw new Error(`plan input exceeds maximum size of ${limit} bytes (got ${stat.size} bytes)`);
  }
  let planText;
  try {
    planText = fs.readFileSync(filePath, "utf8");
  } catch (err) {
    throw new Error(`plan file unreadable: ${filePath} (${err.message})`);
  }
  const planBytes = Buffer.byteLength(planText, "utf8");
  if (planBytes > limit) {
    throw new Error(`plan input exceeds maximum size of ${limit} bytes (got ${planBytes} bytes)`);
  }
  if (planText.trim().length === 0) {
    throw new Error(`plan input is empty: ${filePath}`);
  }
  return { planPath: filePath, planText, planBytes };
}

function isPathInsideRoot(candidatePath, rootPath) {
  const realRoot = fs.realpathSync(rootPath);
  const realCandidate = fs.realpathSync(candidatePath);
  const rel = path.relative(
    process.platform === "win32" ? realRoot.toLowerCase() : realRoot,
    process.platform === "win32" ? realCandidate.toLowerCase() : realCandidate
  );
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function resolveActivePlan(repoRoot) {
  if (!repoRoot) {
    return { planPath: null, planText: null, planBytes: 0 };
  }
  const activePlan = path.join(repoRoot, ".ignis-swarm", "active", "plan.md");
  try {
    fs.lstatSync(activePlan);
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") {
      return { planPath: null, planText: null, planBytes: 0 };
    }
    return { blocked: true, reason: `active plan unreadable: ${activePlan} (${err.message})` };
  }
  let insideRoot = false;
  try {
    insideRoot = isPathInsideRoot(activePlan, repoRoot);
  } catch (err) {
    return {
      blocked: true,
      reason: `active plan path cannot be resolved safely inside repository: ${err.message}`,
    };
  }
  if (!insideRoot) {
    return {
      blocked: true,
      reason: `active plan path escapes repository root: ${activePlan}`,
    };
  }
  return loadPlanFile(activePlan, DEFAULT_MAX_PLAN_BYTES);
}

export function snapshotWorkingTree(root, { env, maxBytes } = {}) {
  const resolvedEnv = env ?? gitEnv();
  const sha = headSha(root, { env: resolvedEnv });
  const statusRes = spawnSync(
    "git",
    ["-c", "core.quotePath=false", "status", "--porcelain=v1", "-uall"],
    {
      cwd: root,
      env: { ...resolvedEnv, LC_ALL: "C", LANGUAGE: "C", GIT_OPTIONAL_LOCKS: "0" },
      encoding: "utf8",
      timeout: DIFF_TIMEOUT_MS,
      windowsHide: true,
    }
  );
  if (statusRes.error) {
    throw new Error(`git status failed: ${statusRes.error.message}`);
  }
  if (statusRes.status !== 0) {
    const detail = (statusRes.stderr || "").trim() || `exit ${statusRes.status}`;
    throw new Error(`git status failed: ${detail}`);
  }
  const changes = collectChanges(root, {
    base: "HEAD",
    maxBytes: maxBytes ?? maxDiffBytes(),
    env: resolvedEnv,
    timeoutMs: DIFF_TIMEOUT_MS,
  });
  if (changes.error) {
    throw new Error(`working tree diff snapshot failed: ${changes.error.message}`);
  }
  const diffHash = crypto.createHash("sha256").update(changes.diff, "utf8").digest("hex");
  return {
    headSha: sha,
    porcelain: statusRes.stdout || "",
    diffHash,
  };
}

function parsePorcelainMap(porcelain) {
  const map = new Map();
  for (const rawLine of (porcelain || "").split(/\r?\n/)) {
    if (rawLine.length < 4) continue;
    const rawPath = rawLine.slice(3);
    const arrow = rawPath.indexOf(" -> ");
    const filePath = arrow === -1 ? rawPath : rawPath.slice(arrow + 4);
    map.set(filePath, rawLine);
  }
  return map;
}

function diffPorcelainPaths(before, after, root, env) {
  const beforeMap = parsePorcelainMap(before.porcelain);
  const afterMap = parsePorcelainMap(after.porcelain);
  const changed = new Set();

  for (const [filePath, line] of beforeMap.entries()) {
    if (afterMap.get(filePath) !== line) changed.add(filePath);
  }
  for (const [filePath, line] of afterMap.entries()) {
    if (beforeMap.get(filePath) !== line) changed.add(filePath);
  }

  if (
    before.headSha !== after.headSha &&
    before.headSha !== "unborn" &&
    after.headSha !== "unborn" &&
    root
  ) {
    const res = spawnSync(
      "git",
      ["-c", "core.quotePath=false", "diff", "--name-only", before.headSha, after.headSha],
      {
        cwd: root,
        env: { ...(env ?? gitEnv()), LC_ALL: "C", LANGUAGE: "C", GIT_OPTIONAL_LOCKS: "0" },
        encoding: "utf8",
        timeout: MERGE_BASE_TIMEOUT_MS,
        windowsHide: true,
      }
    );
    if (!res.error && res.status === 0 && res.stdout) {
      for (const line of res.stdout.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed) changed.add(trimmed);
      }
    }
  }

  if (changed.size === 0) {
    for (const filePath of afterMap.keys()) changed.add(filePath);
  }
  if (changed.size === 0) {
    changed.add(before.headSha !== after.headSha ? "HEAD" : "<working-tree>");
  }

  return [...changed].sort();
}

function resolveEffectiveSteps(opts, configuredSteps) {
  if (opts.backend !== "auto") {
    const matchingConfigStep = configuredSteps.find((step) => step.provider === opts.backend) || null;
    if (opts.backend === "claude") {
      return [
        {
          provider: "claude",
          model: opts.model ?? matchingConfigStep?.model ?? null,
          effort: opts.effort ?? matchingConfigStep?.effort ?? DEFAULT_PHASE4_EFFORT,
        },
      ];
    }
    if (opts.backend === "codex") {
      return [
        {
          provider: "codex",
          model: opts.model ?? matchingConfigStep?.model ?? null,
          effort: null,
        },
      ];
    }
    const agySteps = configuredSteps.filter((step) => step.provider === "agy");
    const singleConfiguredAgyModel = agySteps.length === 1 ? agySteps[0].model : null;
    const agyModel = opts.model ?? singleConfiguredAgyModel;
    if (!agyModel) {
      throw new Error("--backend agy requires --model <slug>");
    }
    return [{ provider: "agy", model: agyModel, effort: null }];
  }

  if (opts.model !== null && configuredSteps.length > 1) {
    throw new Error("--model with --backend auto requires a single-step chain or explicit --backend");
  }

  return configuredSteps.map((step) => {
    const next = { ...step };
    if (opts.model !== null && configuredSteps.length === 1) {
      next.model = opts.model;
    }
    if (opts.effort !== null && next.provider === "claude") {
      next.effort = opts.effort;
    }
    return next;
  });
}

function buildReviewPayload({ base, planPath, planText, diff, diffBytes }) {
  const parts = [
    `Base ref: ${base}`,
    `Plan file: ${planPath ?? "(none — audit against diff, tests, and docs/adr/ & docs/bdr/)"}`,
  ];
  if (planText !== null) {
    parts.push(`--- BEGIN PLAN ---\n${planText}\n--- END PLAN ---`);
  }
  parts.push(
    `--- BEGIN UNIFIED DIFF (${diffBytes} bytes) ---\n${diffBytes > 0 ? diff : "(empty diff)"}\n--- END UNIFIED DIFF ---`
  );
  return parts.join("\n\n");
}

function reviewStatus(result) {
  if (result.swarmHandoff === true) return "swarm_handoff";
  if (result.blocked === true) return "blocked";
  if (result.completed === true && result.planPath === null && result.diffBytes === 0) return "empty";
  return "reviewed";
}

function persistState(snapshot, result, resume) {
  if (snapshot.error) return snapshot.error;
  try {
    const status = reviewStatus(result);
    const payload = {
      role: "acceptance",
      status,
      reason: status === "blocked" || status === "swarm_handoff" ? result.reason || null : null,
      headSha: snapshot.headSha,
    };
    if (status === "swarm_handoff") {
      payload.allowedSwarmModels = result.swarmSteps.map((step) => step.model);
      Object.assign(payload, resume, { nextResumeIndex: result.nextResumeIndex });
    }
    recordReviewState(brokerDataDir(brokerHome()), snapshot.root, payload);
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

function withState(snapshot, result, persist = true, resume = null) {
  if (!persist) return result;
  const stateError = persistState(snapshot, result, resume);
  return stateError === null ? result : { ...result, stateError };
}

function stateHintPath(cwd) {
  const dataDir = brokerDataDir(brokerHome());
  const top = gitToplevel(cwd, { env: gitEnv() });
  return top.root
    ? reviewStatePath(dataDir, top.root, "acceptance")
    : path.dirname(reviewStatePath(dataDir, cwd, "acceptance"));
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

function buildReviewUsage(raw) {
  if (!raw || typeof raw !== "object") {
    return {
      inputTokens: 0,
      outputTokens: 0,
      cachedReadTokens: 0,
      totalTokens: 0,
      estimatedCostUsd: null,
    };
  }
  return {
    ...raw,
    estimatedCostUsd: null,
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

function buildAcceptanceStepInvocation(step, { root, reviewPayload, timeoutMs }) {
  const resolvedModel =
    step.provider === "claude" ? step.model || DEFAULT_CLAUDE_CLI_MODEL : step.model || null;
  const resolvedEffort =
    step.provider === "claude" ? step.effort || DEFAULT_PHASE4_EFFORT : null;
  const stdinPayload =
    step.provider === "codex" ? `${ACCEPTANCE_REVIEW_PROMPT}\n\n${reviewPayload}` : reviewPayload;
  return {
    provider: step.provider,
    prompt: ACCEPTANCE_REVIEW_PROMPT,
    model: resolvedModel,
    effort: resolvedEffort,
    invokeOptions: {
      mode: "acceptance",
      cwd: root,
      input: stdinPayload,
      timeoutMs,
    },
  };
}

function snapshotBeforeAcceptanceStep(root, env) {
  try {
    return { ok: true, before: snapshotWorkingTree(root, { env }) };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      result: {
        ok: false,
        abort: true,
        reason: `working tree snapshot failed before review: ${detail}`,
      },
    };
  }
}

function verifyAcceptanceWorkingTree(before, { root, env, snapshot }) {
  let after;
  try {
    after = snapshotWorkingTree(root, { env });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      abort: true,
      reason: `working tree snapshot failed after review: ${detail}`,
      extra: {
        mutatedWorkingTree: true,
        mutatedPaths: [],
      },
    };
  }
  if (
    before.headSha !== after.headSha ||
    before.porcelain !== after.porcelain ||
    before.diffHash !== after.diffHash
  ) {
    snapshot.headSha = after.headSha;
    return {
      ok: false,
      abort: true,
      reason: "acceptance reviewer mutated the working tree",
      extra: {
        mutatedWorkingTree: true,
        mutatedPaths: diffPorcelainPaths(before, after, root, env),
      },
    };
  }
  return null;
}

function parseAcceptanceStepResult(step, resolvedModel, resolvedEffort, res) {
  if (res.cancelled) {
    return {
      ok: false,
      cancelled: true,
      reason: res.error?.message || "cancelled from Ignis Workers UI",
    };
  }

  if (res.error) {
    return { ok: false, reason: res.error.message };
  }

  if (step.provider === "agy") {
    if (res.status !== 0) {
      const detail = (
        (res.stderr || "").trim() ||
        res.parsedAgyResult?.error ||
        (res.stdout || "").trim()
      ).slice(0, 400);
      return { ok: false, reason: `agy exited with status ${res.status}: ${detail}` };
    }
    if (!res.parsedAgyResult?.ok) {
      return { ok: false, reason: res.parsedAgyResult?.error || "agy returned invalid result" };
    }
    const output = res.parsedAgyResult.response;
    const verdict = parseVerdict(output);
    if (verdict === null) {
      return { ok: false, reason: noVerdictReason(output) };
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

  if (res.status !== 0) {
    const detail = ((res.stderr || "").trim() || (res.stdout || "").trim()).slice(0, 400);
    return { ok: false, reason: `${step.provider} exited with status ${res.status}: ${detail}` };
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

function runAcceptanceStep(step, { root, env, reviewPayload, timeoutMs, snapshot }) {
  const pre = snapshotBeforeAcceptanceStep(root, env);
  if (!pre.ok) return pre.result;
  const spec = buildAcceptanceStepInvocation(step, { root, reviewPayload, timeoutMs });
  const res = invokeBackend(spec.provider, spec.prompt, spec.model, spec.effort, spec.invokeOptions);
  const mutation = verifyAcceptanceWorkingTree(pre.before, { root, env, snapshot });
  if (mutation) return mutation;
  return parseAcceptanceStepResult(step, spec.model, spec.effort, res);
}

async function runAcceptanceStepAsync(
  step,
  { root, env, reviewPayload, timeoutMs, snapshot, signal, onSpawn, onChunk }
) {
  const pre = snapshotBeforeAcceptanceStep(root, env);
  if (!pre.ok) return pre.result;
  const spec = buildAcceptanceStepInvocation(step, { root, reviewPayload, timeoutMs });
  const res = await invokeBackendAsync(spec.provider, spec.prompt, spec.model, spec.effort, {
    ...spec.invokeOptions,
    signal,
    onSpawn,
    onChunk,
  });
  const mutation = verifyAcceptanceWorkingTree(pre.before, { root, env, snapshot });
  if (mutation) {
    if (res.cancelled || signal?.aborted) {
      return { ...mutation, cancelled: true };
    }
    return mutation;
  }
  if (res.cancelled || signal?.aborted) {
    return {
      ok: false,
      cancelled: true,
      reason: res.error?.message || "cancelled from Ignis Workers UI",
    };
  }
  return parseAcceptanceStepResult(step, spec.model, spec.effort, res);
}

function formatAcceptanceChainResult(chainResult, opts, plan, diffBytes) {
  return {
    completed: chainResult.completed,
    blocked: chainResult.blocked,
    ...(chainResult.cancelled ? { cancelled: true } : {}),
    useNative: false,
    fallbackToNative: false,
    swarmHandoff: chainResult.swarmHandoff,
    swarmSteps: chainResult.swarmSteps,
    nextResumeIndex: chainResult.nextResumeIndex,
    mutatedWorkingTree: Boolean(chainResult.mutatedWorkingTree),
    mutatedPaths: Array.isArray(chainResult.mutatedPaths) ? chainResult.mutatedPaths : [],
    base: opts.base,
    planPath: plan.planPath,
    diffBytes,
    attempts: chainResult.attempts,
    ...(chainResult.completed
      ? {
          backend: chainResult.backend,
          model: chainResult.model,
          ...(chainResult.backend === "claude" ? { effort: chainResult.effort } : {}),
          verdict: chainResult.verdict,
          output: chainResult.output,
          stderr: chainResult.stderr,
        }
      : {
          reason: chainResult.reason,
        }),
  };
}

function finalizeAcceptanceReview(
  opts,
  configuredSteps,
  shouldPersist,
  resumeAllowed,
  snapshot,
  plan,
  diffBytes,
  chainResult
) {
  const finalResult = formatAcceptanceChainResult(chainResult, opts, plan, diffBytes);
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

  return withState(snapshot, finalResult, shouldPersist, {
    startIndex: opts.startIndex,
    chainHash: reviewChainHash(configuredSteps),
  });
}

function formatAcceptanceCliOutput(opts, result) {
  if (opts.json || opts.smokeTest || result.blocked || result.swarmHandoff) {
    return `${JSON.stringify(result, null, 2)}\n`;
  }
  return result.output || "";
}

function resolveAcceptanceExecution(rawOpts) {
  const opts = validateOptions(rawOpts);
  if (opts.smokeTest) {
    return {
      earlyResult: runSmokeTest({
        backend: opts.backend,
        model: opts.model,
        effort: opts.effort || DEFAULT_PHASE4_EFFORT,
        cwd: opts.cwd,
        timeoutMs: opts.timeoutMs,
      }),
    };
  }

  let onboarding;
  try {
    onboarding = loadOnboardingState(brokerDataDir(brokerHome()));
  } catch (err) {
    const repo = openRepo(opts.cwd, gitEnv());
    const snapshot = repo.error
      ? { error: repo.error.message }
      : { root: repo.root, headSha: repo.headSha };
    return {
      earlyResult: withState(snapshot, {
        completed: false,
        blocked: true,
        useNative: false,
        fallbackToNative: false,
        swarmHandoff: false,
        swarmSteps: [],
        nextResumeIndex: null,
        mutatedWorkingTree: false,
        mutatedPaths: [],
        base: opts.base,
        planPath: null,
        diffBytes: 0,
        attempts: [],
        reason: `onboarding.json is unreadable: ${err.message}; run /ignis-onboarding`,
      }),
    };
  }
  const resolved = resolveEffectiveChain(onboarding.reviewRouting, { phase: "phase4" });
  const configuredSteps = resolved.steps;
  const shouldPersist =
    opts.backend === "auto" || configuredSteps.some((step) => step.provider === opts.backend);
  const effectiveSteps =
    opts.backend === "auto" && resolved.mode === "unconfigured"
      ? []
      : resolveEffectiveSteps(opts, configuredSteps);

  let explicitPlan = null;
  if (opts.plan !== null) {
    explicitPlan = loadPlanFile(path.resolve(opts.cwd, opts.plan), DEFAULT_MAX_PLAN_BYTES);
  }

  const env = gitEnv();
  const extracted = extractGitDiff(opts.base, opts.cwd, env);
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
          mutatedWorkingTree: false,
          mutatedPaths: [],
          base: opts.base,
          planPath: explicitPlan ? explicitPlan.planPath : null,
          diffBytes: 0,
          attempts: [],
          reason: `diff extraction failed: ${extracted.failure}`,
        },
        shouldPersist
      ),
    };
  }

  const plan = explicitPlan ?? resolveActivePlan(extracted.snapshot.root);
  if (plan.blocked) {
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
          mutatedWorkingTree: false,
          mutatedPaths: [],
          base: opts.base,
          planPath: null,
          diffBytes: extracted.bytes,
          attempts: [],
          reason: plan.reason,
        },
        shouldPersist
      ),
    };
  }

  if (opts.backend === "auto" && resolved.mode === "unconfigured") {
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
          mutatedWorkingTree: false,
          mutatedPaths: [],
          base: opts.base,
          planPath: plan.planPath,
          diffBytes: extracted.bytes,
          attempts: [],
          reason: "review chain is unconfigured; run /ignis-onboarding",
        },
        shouldPersist
      ),
    };
  }

  if (extracted.bytes === 0 && plan.planPath === null) {
    return {
      earlyResult: withState(
        extracted.snapshot,
        {
          completed: true,
          blocked: false,
          useNative: false,
          fallbackToNative: false,
          swarmHandoff: false,
          swarmSteps: [],
          nextResumeIndex: null,
          mutatedWorkingTree: false,
          mutatedPaths: [],
          base: opts.base,
          planPath: null,
          diffBytes: 0,
          backend: null,
          model: null,
          verdict: "PASS",
          output: "No changes found in diff.\n",
          stderr: "",
          attempts: [],
        },
        shouldPersist
      ),
    };
  }

  const resumeAllowed = isSwarmResumeAllowed(brokerDataDir(brokerHome()), extracted.snapshot.root, {
    role: "acceptance",
    headSha: extracted.snapshot.headSha,
    configuredSteps,
    startIndex: opts.startIndex,
  });

  const reviewPayload = buildReviewPayload({
    base: opts.base,
    planPath: plan.planPath,
    planText: plan.planText,
    diff: extracted.diff,
    diffBytes: extracted.bytes,
  });

  return {
    opts,
    configuredSteps,
    shouldPersist,
    resumeAllowed,
    effectiveSteps,
    env,
    extracted,
    plan,
    reviewPayload,
  };
}

export function runAcceptanceReview(rawOpts) {
  const resolved = resolveAcceptanceExecution(rawOpts);
  if (resolved.earlyResult) return resolved.earlyResult;
  const {
    opts,
    configuredSteps,
    shouldPersist,
    resumeAllowed,
    effectiveSteps,
    env,
    extracted,
    plan,
    reviewPayload,
  } = resolved;

  const chainResult = executeFallbackChain({
    steps: effectiveSteps,
    executionContext: opts.executionContext,
    startIndex: opts.startIndex,
    invokeStep: (step) =>
      runAcceptanceStep(step, {
        root: extracted.snapshot.root,
        env,
        reviewPayload,
        timeoutMs: opts.timeoutMs,
        snapshot: extracted.snapshot,
      }),
  });

  return finalizeAcceptanceReview(
    opts,
    configuredSteps,
    shouldPersist,
    resumeAllowed,
    extracted.snapshot,
    plan,
    extracted.bytes,
    chainResult
  );
}

export async function runAcceptanceReviewAsync(rawOpts) {
  const resolved = resolveAcceptanceExecution(rawOpts);
  if (resolved.earlyResult) return resolved.earlyResult;
  const {
    opts,
    configuredSteps,
    shouldPersist,
    resumeAllowed,
    effectiveSteps,
    env,
    extracted,
    plan,
    reviewPayload,
  } = resolved;

  const startedAtMs = Date.now();
  const abortController = new AbortController();
  const unlinkSignal = linkExternalSignal(rawOpts?.signal ?? null, abortController);
  const home = brokerHome();
  const recorder = createSafeReviewRecorder({
    dataDir: brokerDataDir(home),
    role: "acceptance",
    repoRoot: extracted.snapshot.root ?? null,
    headSha: extracted.snapshot.headSha ?? null,
    chain: effectiveSteps,
    secrets: collectBrokerSecrets(home, process.env, rawOpts?.secrets),
  });
  const stopWatch = recorder.watchCancel(abortController);
  let lastUsage = null;
  let chainResult;

  try {
    chainResult = await executeFallbackChainAsync({
      steps: effectiveSteps,
      executionContext: opts.executionContext,
      startIndex: opts.startIndex,
      signal: abortController.signal,
      onStepStart(step, idx) {
        recorder.stepStart(idx, step);
      },
      onStepEnd(step, idx, stepResult, durationMs) {
        if (stepResult?.usage) lastUsage = stepResult.usage;
        if (!stepResult?.ok && !stepResult?.cancelled && !abortController.signal.aborted) {
          recorder.stepFailed(idx, step, stepResult?.reason || "step failed", durationMs);
        }
      },
      invokeStep: (step, _idx, { signal }) =>
        runAcceptanceStepAsync(step, {
          root: extracted.snapshot.root,
          env,
          reviewPayload,
          timeoutMs: opts.timeoutMs,
          snapshot: extracted.snapshot,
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
        usage: buildReviewUsage(lastUsage),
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
    recorder.handoff(chainResult.reason);
    recorder.finish({
      state: "blocked",
      verdict: null,
      reason: chainResult.reason,
      outputPreview: "",
      usage: buildReviewUsage(lastUsage),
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
      usage: buildReviewUsage(lastUsage),
      durationMs,
    });
  } else {
    recorder.finish({
      state: "blocked",
      verdict: null,
      reason: chainResult.reason || "acceptance review blocked",
      outputPreview: "",
      usage: buildReviewUsage(lastUsage),
      durationMs,
    });
  }

  return finalizeAcceptanceReview(
    opts,
    configuredSteps,
    shouldPersist,
    resumeAllowed,
    extracted.snapshot,
    plan,
    extracted.bytes,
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
    result = await runAcceptanceReviewAsync({ ...opts, signal: sigtermController.signal });
  } finally {
    process.off("SIGTERM", onSigterm);
  }
  process.stdout.write(formatAcceptanceCliOutput(opts, result));
  if (result.stateError) {
    process.stderr.write(
      `review state could not be recorded at ${stateHintPath(opts.cwd)}: ${result.stateError}\n`
    );
  }
}

if (isMainModule(import.meta.url)) {
  main().catch((err) => {
    process.stderr.write(`${err.message}\n`);
    process.exit(1);
  });
}
