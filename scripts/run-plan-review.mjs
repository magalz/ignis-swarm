#!/usr/bin/env node
import fs from "node:fs";
import { brokerDataDir, brokerHome } from "./broker/config.mjs";
import {
  MODEL_SLUG_RE,
  VALID_PLAN_REVIEW_EFFORTS,
  defaultOnboardingState,
  loadOnboardingState,
} from "./broker/onboarding.mjs";
import { isMainModule } from "./lib/common.mjs";
import {
  DEFAULT_TIMEOUT_MS,
  VALID_BACKENDS,
  invokeBackend,
  noVerdictReason,
  parseVerdict,
} from "./lib/headless-cli.mjs";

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
    fallback: Boolean(opts.fallback),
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
    fallback: false,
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
      opts.fallback = true;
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
  const sleep =
    options.sleep || ((ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms));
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
    const stat = fs.statSync(opts.plan);
    if (stat.isFile() && stat.size > limit) {
      throw new Error(`plan input exceeds maximum size of ${limit} bytes (got ${stat.size} bytes)`);
    }
    const fd = fs.openSync(opts.plan, "r");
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

export function runPlanReview(rawOpts) {
  const opts = validateOptions(rawOpts);
  const { planText, planBytes } = readAndValidatePlan(opts);

  let onboarding;
  let onboardingLoadError = null;
  try {
    onboarding = loadOnboardingState(brokerDataDir(brokerHome()));
  } catch (err) {
    onboardingLoadError = err?.message || String(err);
    onboarding = defaultOnboardingState();
  }
  const planReview = onboarding.planReview || defaultOnboardingState().planReview;

  let targetBackend = opts.backend;

  if (targetBackend === "native") {
    return {
      useNative: true,
      skipped: false,
      fallbackToNative: false,
      reason: "backend=native",
    };
  }

  if (targetBackend === "auto") {
    const strategy = planReview.strategy || "disabled";
    if (strategy === "disabled") {
      return {
        useNative: false,
        skipped: true,
        fallbackToNative: false,
        reason: onboardingLoadError
          ? `strategy=disabled (onboarding.json unreadable: ${onboardingLoadError.slice(0, 400)})`
          : "strategy=disabled",
      };
    }
    if (strategy === "native_subagent") {
      return {
        useNative: true,
        skipped: false,
        fallbackToNative: false,
        reason: "strategy=native_subagent",
      };
    }
    if (strategy === "native_first" && !opts.fallback) {
      return {
        useNative: true,
        skipped: false,
        fallbackToNative: false,
        fallbackBackend: planReview.headlessBackend || null,
        reason: "strategy=native_first",
      };
    }
    targetBackend = planReview.headlessBackend || null;
  }

  if (targetBackend !== "claude" && targetBackend !== "codex") {
    return {
      useNative: true,
      skipped: false,
      fallbackToNative: true,
      reason: `invalid or unconfigured headless backend: ${String(targetBackend)}`,
      planBytes,
    };
  }

  const resolvedModel =
    opts.model ||
    (targetBackend === planReview.headlessBackend ? planReview.headlessModel : null) ||
    (targetBackend === "claude" ? "opus" : null);
  const effectiveEffort = opts.effort || planReview.effort || "medium";
  const stdinPayload =
    targetBackend === "claude" ? planText : `${PLAN_REVIEW_PROMPT}\n\n${planText}`;

  const res = invokeBackend(targetBackend, PLAN_REVIEW_PROMPT, resolvedModel, effectiveEffort, {
    cwd: opts.cwd,
    input: stdinPayload,
    timeoutMs: opts.timeoutMs,
    isolateCwd: targetBackend === "codex",
  });

  if (res.error) {
    return {
      useNative: true,
      skipped: false,
      fallbackToNative: true,
      reason: res.error.message,
      planBytes,
    };
  }

  if (res.status !== 0) {
    const detail = ((res.stderr || "").trim() || (res.stdout || "").trim()).slice(0, 400);
    return {
      useNative: true,
      skipped: false,
      fallbackToNative: true,
      reason: `${targetBackend} exited with status ${res.status}: ${detail}`,
      planBytes,
    };
  }

  const output = res.stdout || "";
  const verdict = parseVerdict(output);
  if (verdict === null) {
    return {
      useNative: true,
      skipped: false,
      fallbackToNative: true,
      reason: noVerdictReason(output),
      planBytes,
    };
  }

  return {
    useNative: false,
    skipped: false,
    fallbackToNative: false,
    backend: targetBackend,
    model: resolvedModel,
    ...(targetBackend === "claude" ? { effort: effectiveEffort } : {}),
    planBytes,
    verdict,
    output,
    stderr: res.stderr || "",
  };
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const result = runPlanReview(opts);
  if (opts.json || result.useNative || result.skipped) {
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
