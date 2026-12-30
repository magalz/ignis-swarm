import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { MAX_SCANNED_CHARS, redactSecrets } from "../../hooks/post-tool-use.mjs";
import { keyVariableField } from "../lib/cli-credentials.mjs";
import { isPlainObject, pause } from "../lib/common.mjs";
import { isProviderStep } from "../lib/review-chain.mjs";
import {
  COORDINATOR_ID,
  MAX_REVIEW_EVENTS,
  MAX_REVIEW_EVENT_BYTES,
  MAX_REVIEW_OUTPUT_PREVIEW_CHARS,
  MAX_REVIEW_RUNS,
  REVIEW_RUN_ID_RE,
  REVIEW_RUN_TTL_MS,
  VALID_REVIEW_RUN_ROLES,
  VALID_REVIEW_RUN_STATES,
  WorkerError,
  cutsSecret,
  heldSuffixLength,
  hideMarked,
  markSecrets,
  redactSecretValues,
  truncateUtf8,
  validateReviewRunId,
} from "./constants.mjs";
import { PROVIDERS } from "./providers/index.mjs";

const REVIEW_RUNS_DIRNAME = "review-runs";
const STREAM_FLUSH_THROTTLE_MS = 400;
const DEFAULT_CANCEL_POLL_MS = 200;
const RETRYABLE_IO_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const RETRY_BACKOFF_MS = Object.freeze([10, 20, 40, 60, 80]);
const CANCEL_REASON_DEFAULT = "cancelled from Ignis Workers UI";
const STALE_PID_REASON = "review process exited unexpectedly (stale PID)";
const MIN_HELD_SECRET_CHARS = 8;
const SHAPE_MASK = "[REDACTED]";
const EVENT_TRUNCATION_MARKER = "...[truncated]";
const EVENT_TRUNCATION_MARKER_BYTES = Buffer.byteLength(EVENT_TRUNCATION_MARKER, "utf8");
const REDACTABLE_EVENT_DATA_KEYS = ["text", "reason", "verdict", "message", "detail", "output", "error"];

const MAX_PLAN_LABEL_CHARS = 60;
const ROLE_DISPLAY_NAMES = Object.freeze({
  plan: "plan-reviewer",
  blind: "blind-edge-hunter",
  acceptance: "acceptance-auditor",
});

const END_TEXTS = Object.freeze({
  passed: "The review passed",
  issues: "The review found issues",
  blocked: "The review was blocked",
  handoff: "The review was handed off",
  cancelled: "The review was cancelled",
});

function requireDataDir(dataDir) {
  if (typeof dataDir !== "string" || !dataDir.trim()) {
    throw new WorkerError("validation", "dataDir must be a non-empty string");
  }
  return dataDir;
}

function runsDirectory(dataDir) {
  return path.join(dataDir, REVIEW_RUNS_DIRNAME);
}

function runFilePath(dataDir, runId) {
  return path.join(runsDirectory(dataDir), `${runId}.json`);
}

function cancelFilePath(dataDir, runId) {
  return path.join(runsDirectory(dataDir), `${runId}.cancel`);
}

function withIoRetry(operation) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return operation();
    } catch (err) {
      if (attempt >= RETRY_BACKOFF_MS.length || !RETRYABLE_IO_CODES.has(err?.code)) {
        throw err;
      }
      pause(RETRY_BACKOFF_MS[attempt]);
    }
  }
}

function readTextWithRetry(filePath) {
  return withIoRetry(() => fs.readFileSync(filePath, "utf8"));
}

function writeFileAtomic(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tempPath = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tempPath, content, { encoding: "utf8", mode: 0o600, flag: "wx" });
    withIoRetry(() => fs.renameSync(tempPath, filePath));
  } catch (err) {
    removeQuietly(tempPath);
    throw err;
  }
}

function writeJsonAtomic(filePath, value) {
  writeFileAtomic(filePath, `${JSON.stringify(value)}\n`);
}

function removeQuietly(filePath) {
  try {
    fs.rmSync(filePath, { force: true });
  } catch {}
}

function defaultIsPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function nonNegativeInt(value) {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? Math.trunc(num) : 0;
}

function nonNegativeDuration(value) {
  const num = Number(value);
  return Number.isFinite(num) && num >= 0 ? Math.trunc(num) : null;
}

function truncateChars(text, maxChars) {
  if (typeof text !== "string") return "";
  return text.length <= maxChars ? text : text.slice(0, maxChars);
}

function markScanned(text, secrets) {
  const longest = secrets.reduce((max, secret) => Math.max(max, secret.length), 0);
  return markSecrets(text.slice(0, MAX_SCANNED_CHARS + longest), secrets);
}

function possibleStarts(text, parts) {
  const last = parts.length - 1;
  const earliest = [];
  let from = 0;
  for (const part of parts) {
    earliest.push(text.indexOf(part, from));
    if (earliest.at(-1) === -1) return null;
    from = earliest.at(-1) + part.length;
  }
  if (!text.startsWith(parts[0]) || !text.endsWith(parts[last])) return null;
  const starts = [];
  let to = text.length;
  for (let index = last; index >= 0; index -= 1) {
    const latest = text.lastIndexOf(parts[index], to - parts[index].length);
    starts[index] = [index === last ? latest : earliest[index], index === 0 ? 0 : latest];
    to = latest;
  }
  return starts;
}

export function redactCliOutput(text, secrets, marks = markScanned(text, secrets)) {
  const scanned = text.slice(0, MAX_SCANNED_CHARS);
  const parts = redactSecrets(text).split(SHAPE_MASK);
  const starts = possibleStarts(scanned, parts);
  if (!starts) return SHAPE_MASK;
  return parts
    .map((part, index) => {
      if (!part) return part;
      const hidden = new Uint8Array(part.length);
      const [earliest, latest] = starts[index];
      for (let at = earliest; at !== -1 && at <= latest; at = scanned.indexOf(part, at + 1)) {
        for (let i = 0; i < part.length; i += 1) hidden[i] |= marks[at + i];
      }
      return hideMarked(part, hidden);
    })
    .join(SHAPE_MASK);
}

function lineStartBefore(text, at) {
  return at > 0 ? text.lastIndexOf("\n", at - 1) + 1 : 0;
}

function boundEventText(text) {
  if (typeof text !== "string") return "";
  if (Buffer.byteLength(text, "utf8") <= MAX_REVIEW_EVENT_BYTES) return text;
  const keepBytes = Math.max(0, MAX_REVIEW_EVENT_BYTES - EVENT_TRUNCATION_MARKER_BYTES);
  return `${truncateUtf8(text, keepBytes)}${EVENT_TRUNCATION_MARKER}`;
}

function redactEventForRead(event, secretList) {
  if (!isPlainObject(event)) return event;
  const copy = { ...event };
  if (typeof copy.text === "string") {
    copy.text = redactSecretValues(copy.text, secretList);
  }
  if (typeof copy.data === "string") {
    copy.data = redactSecretValues(copy.data, secretList);
  } else if (isPlainObject(copy.data)) {
    const dataCopy = { ...copy.data };
    for (const key of REDACTABLE_EVENT_DATA_KEYS) {
      if (typeof dataCopy[key] === "string") {
        dataCopy[key] = redactSecretValues(dataCopy[key], secretList);
      }
    }
    copy.data = dataCopy;
  }
  return copy;
}

function redactRecordForRead(record, secretList) {
  if (!secretList || secretList.length === 0) return record;
  record.outputPreview = redactSecretValues(record.outputPreview, secretList);
  if (typeof record.reason === "string") {
    record.reason = redactSecretValues(record.reason, secretList);
  }
  if (typeof record.verdict === "string") {
    record.verdict = redactSecretValues(record.verdict, secretList);
  }
  if (Array.isArray(record.attempts)) {
    record.attempts = record.attempts.map((attempt) => {
      if (!isPlainObject(attempt)) return attempt;
      if (typeof attempt.reason !== "string") return attempt;
      return { ...attempt, reason: redactSecretValues(attempt.reason, secretList) };
    });
  }
  if (Array.isArray(record.events)) {
    record.events = record.events.map((event) => redactEventForRead(event, secretList));
  }
  return record;
}

function reconcileRunningAttempts(attempts, status, reason, nowIso) {
  if (!Array.isArray(attempts)) return;
  for (const attempt of attempts) {
    if (!attempt || attempt.status !== "running") continue;
    attempt.status = status;
    attempt.reason = attempt.reason || reason;
    attempt.finishedAt = attempt.finishedAt ?? nowIso;
  }
}

function normalizeSecrets(secrets) {
  if (!secrets) return [];
  if (typeof secrets === "string") return [secrets];
  return [...secrets].filter((item) => typeof item === "string" && item.length > 0);
}

function redactOptional(value, secrets) {
  if (value === undefined || value === null) return null;
  return redactCliOutput(String(value), secrets);
}

function normalizeStep(step) {
  if (!isPlainObject(step)) {
    return { provider: null, model: null, effort: null };
  }
  return {
    provider: typeof step.provider === "string" ? step.provider : null,
    model: typeof step.model === "string" ? step.model : null,
    effort: typeof step.effort === "string" ? step.effort : null,
  };
}

function normalizeChain(chain) {
  if (!Array.isArray(chain)) return [];
  return chain.map((step) => normalizeStep(step));
}

function planLabelField(value) {
  return typeof value === "string" && value && value.length <= MAX_PLAN_LABEL_CHARS ? { planLabel: value } : {};
}

export function planNotice(usage) {
  if (!usage?.planLabel) return "";
  const isPart = usage.estimatedCostUsd !== null || usage.costIncomplete;
  return `${isPart ? "A part of this review" : "This review"} ran on your ${usage.planLabel} plan.\n`;
}

export function knownUsd(value) {
  return Number.isFinite(value) && value >= 0 ? value : null;
}

export function normalizeReviewUsage(raw, chain = []) {
  const usage = raw && typeof raw === "object" ? raw : {};
  const isPaid = chain.some(isProviderStep);
  const inputTokens = nonNegativeInt(usage.inputTokens ?? usage.input_tokens ?? usage.prompt_tokens);
  const outputTokens = nonNegativeInt(usage.outputTokens ?? usage.output_tokens ?? usage.completion_tokens);
  const cachedReadTokens = nonNegativeInt(
    usage.cachedReadTokens ?? usage.cached_read_tokens ?? usage.prompt_cache_hit_tokens,
  );
  const totalTokens = nonNegativeInt(usage.totalTokens ?? usage.total_tokens ?? inputTokens + outputTokens);
  return {
    inputTokens,
    outputTokens,
    cachedReadTokens,
    totalTokens,
    estimatedCostUsd: isPaid ? knownUsd(usage.estimatedCostUsd) : null,
    costIncomplete: isPaid && usage.costIncomplete === true,
    ...(isPaid && planLabelField(usage.planLabel)),
  };
}

function generateRunId(role) {
  const ts = Date.now().toString(36);
  const rand = crypto.randomBytes(4).toString("hex");
  return validateReviewRunId(`${role}-${ts}-${rand}`);
}

function readRecordOrNull(filePath) {
  let raw;
  try {
    raw = readTextWithRetry(filePath);
  } catch {
    return null;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) return null;
  if (typeof parsed.runId !== "string" || !REVIEW_RUN_ID_RE.test(parsed.runId)) return null;
  if (typeof parsed.role !== "string" || !VALID_REVIEW_RUN_ROLES.has(parsed.role)) return null;
  if (typeof parsed.state !== "string" || !VALID_REVIEW_RUN_STATES.has(parsed.state)) return null;
  return parsed;
}

function normalizeStoredRecord(parsed) {
  const chain = normalizeChain(parsed.chain);
  const events = Array.isArray(parsed.events) ? parsed.events.slice(-MAX_REVIEW_EVENTS) : [];
  const attempts = Array.isArray(parsed.attempts) ? parsed.attempts : [];
  const currentStepIndex =
    Number.isInteger(parsed.currentStepIndex) && parsed.currentStepIndex >= 0
      ? parsed.currentStepIndex
      : 0;
  return {
    ...parsed,
    chain,
    currentStepIndex,
    provider: typeof parsed.provider === "string" ? parsed.provider : null,
    model: typeof parsed.model === "string" ? parsed.model : null,
    runnerPid: Number.isInteger(parsed.runnerPid) && parsed.runnerPid > 0 ? parsed.runnerPid : null,
    childPid: Number.isInteger(parsed.childPid) && parsed.childPid > 0 ? parsed.childPid : null,
    verdict: typeof parsed.verdict === "string" ? parsed.verdict : null,
    reason: typeof parsed.reason === "string" ? parsed.reason : null,
    durationMs: nonNegativeDuration(parsed.durationMs),
    outputPreview: truncateChars(
      typeof parsed.outputPreview === "string" ? parsed.outputPreview : "",
      MAX_REVIEW_OUTPUT_PREVIEW_CHARS,
    ),
    usage: normalizeReviewUsage(parsed.usage, chain),
    attempts,
    events,
    eventSeq: nonNegativeInt(parsed.eventSeq ?? events.length),
  };
}

function recordTimestampMs(record, fallbackMs = 0) {
  for (const field of [record.finishedAt, record.updatedAt, record.startedAt]) {
    if (typeof field === "string") {
      const parsed = Date.parse(field);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return fallbackMs;
}

function findActiveAttempt(attempts, stepIndex = null) {
  for (let i = attempts.length - 1; i >= 0; i -= 1) {
    const item = attempts[i];
    if (!item || item.status !== "running") continue;
    if (stepIndex === null || item.stepIndex === stepIndex) return item;
  }
  return null;
}

function toWorkerSummary(record) {
  const lastAttempt =
    Array.isArray(record.attempts) && record.attempts.length > 0
      ? record.attempts[record.attempts.length - 1]
      : null;
  const currentStep =
    Array.isArray(record.chain) && Number.isInteger(record.currentStepIndex)
      ? record.chain[record.currentStepIndex]
      : null;
  const provider =
    record.provider ??
    lastAttempt?.provider ??
    currentStep?.provider ??
    record.chain?.[0]?.provider ??
    null;
  const model =
    record.model ?? lastAttempt?.model ?? currentStep?.model ?? record.chain?.[0]?.model ?? null;
  const currentAttempt = record.attempts.findLast((attempt) => attempt?.stepIndex === record.currentStepIndex);
  const state = record.state;

  return {
    id: `reviewer:${record.runId}`,
    displayName: ROLE_DISPLAY_NAMES[record.role],
    source: "reviewer",
    role: record.role,
    provider,
    providerLabel: PROVIDERS.get(provider)?.label ?? provider,
    model,
    effort: normalizeStep(currentAttempt).effort ?? currentStep?.effort ?? null,
    ...keyVariableField(lastAttempt),
    ...planLabelField(record.usage.planLabel),
    state,
    repoRoot: typeof record.repoRoot === "string" ? record.repoRoot : null,
    headSha: typeof record.headSha === "string" ? record.headSha : null,
    startedAt: typeof record.startedAt === "string" ? record.startedAt : null,
    updatedAt: typeof record.updatedAt === "string" ? record.updatedAt : null,
    finishedAt: typeof record.finishedAt === "string" ? record.finishedAt : null,
    verdict: record.verdict ?? null,
    reason: record.reason ?? null,
    durationMs: record.durationMs ?? null,
    usage: normalizeReviewUsage(record.usage, record.chain),
    capabilities: {
      send: false,
      cancel: state === "running",
      stop: false,
      applyDiff: false,
      openFiles: false,
    },
  };
}

function isoOrNull(value) {
  const ms = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function describeStep(step) {
  const { provider, model } = normalizeStep(step);
  const label = PROVIDERS.get(provider)?.label ?? provider ?? "an unknown program";
  return model ? `${label} (${model})` : label;
}

function toReviewPosts(record) {
  const reviewer = `reviewer:${record.runId}`;
  const key = (part) => `r:${record.runId}:${part}`;
  const said = { from: reviewer, to: [COORDINATOR_ID] };
  const posts = [
    {
      key: key("start"),
      from: COORDINATOR_ID,
      to: [reviewer],
      at: isoOrNull(record.startedAt),
      kind: "review",
      text: `Review started on ${describeStep(record.chain[0] ?? record.attempts[0])}.`,
    },
  ];
  for (const [index, attempt] of record.attempts.entries()) {
    if (index === 0) continue;
    const before = record.attempts[index - 1];
    const failed = before?.reason ? `${describeStep(before)} gave no result: ${before.reason}` : "";
    posts.push({
      key: key(`step:${index}`),
      ...said,
      at: isoOrNull(attempt?.startedAt),
      kind: "step",
      text: `The review goes on with ${describeStep(attempt)}.\n\n${failed}`.trim(),
    });
  }
  if (record.state !== "running") {
    const result = `${END_TEXTS[record.state]}${record.verdict ? ` (${record.verdict})` : ""}.`;
    posts.push({
      key: key("end"),
      ...said,
      at: isoOrNull(record.finishedAt ?? record.updatedAt),
      kind: "verdict",
      text: [result, record.reason, record.outputPreview].filter(Boolean).join("\n\n"),
    });
  }
  return posts;
}

export function createReviewRunRecorder({
  dataDir,
  role,
  repoRoot = null,
  headSha = null,
  chain = [],
  runnerPid = process.pid,
  secrets = [],
} = {}) {
  requireDataDir(dataDir);
  if (typeof role !== "string" || !VALID_REVIEW_RUN_ROLES.has(role)) {
    throw new WorkerError("validation", `Invalid review run role: ${String(role)}`);
  }

  const runId = generateRunId(role);
  const runFile = runFilePath(dataDir, runId);
  const cancelFile = cancelFilePath(dataDir, runId);
  const secretList = normalizeSecrets(secrets);
  const normalizedChain = normalizeChain(chain);
  const startedAtMs = Date.now();
  const startedAtIso = new Date(startedAtMs).toISOString();

  const record = {
    version: 1,
    runId,
    role,
    repoRoot: typeof repoRoot === "string" ? repoRoot : null,
    headSha: typeof headSha === "string" ? headSha : null,
    chain: normalizedChain,
    currentStepIndex: 0,
    provider: normalizedChain[0]?.provider ?? null,
    model: normalizedChain[0]?.model ?? null,
    runnerPid: Number.isInteger(runnerPid) && runnerPid > 0 ? runnerPid : null,
    childPid: null,
    state: "running",
    verdict: null,
    reason: null,
    durationMs: null,
    outputPreview: "",
    usage: normalizeReviewUsage(null),
    attempts: [],
    events: [],
    eventSeq: 0,
    startedAt: startedAtIso,
    updatedAt: startedAtIso,
    finishedAt: null,
  };

  let flushTimer = null;
  const heldText = { stdout: "", stderr: "" };

  function clearFlushTimer() {
    if (flushTimer !== null) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
  }

  function hasCancelOnDisk() {
    if (fs.existsSync(cancelFile)) return true;
    const disk = readRecordOrNull(runFile);
    return Boolean(disk && disk.state === "cancelled");
  }

  function syncCancelledMemory() {
    clearFlushTimer();
    record.state = "cancelled";
    record.childPid = null;
  }

  function isCancelRequested() {
    if (record.state === "cancelled") {
      clearFlushTimer();
      return true;
    }
    if (hasCancelOnDisk()) {
      syncCancelledMemory();
      return true;
    }
    return false;
  }

  function flushImmediate() {
    clearFlushTimer();
    if (record.state !== "cancelled" && hasCancelOnDisk()) {
      syncCancelledMemory();
      return;
    }
    writeJsonAtomic(runFile, record);
  }

  function scheduleThrottledFlush() {
    if (flushTimer !== null) return;
    flushTimer = setTimeout(() => {
      flushTimer = null;
      if (isCancelRequested() || record.state !== "running") return;
      try {
        writeJsonAtomic(runFile, record);
      } catch {}
    }, STREAM_FLUSH_THROTTLE_MS);
    flushTimer.unref();
  }

  function pushEvent(type, data) {
    record.eventSeq += 1;
    const ts = new Date().toISOString();
    record.events.push({
      seq: record.eventSeq,
      ts,
      type,
      data,
    });
    if (record.events.length > MAX_REVIEW_EVENTS) {
      record.events.splice(0, record.events.length - MAX_REVIEW_EVENTS);
    }
    record.updatedAt = ts;
  }

  writeJsonAtomic(runFile, record);

  function stepStart(stepIndex, step) {
    if (isCancelRequested() || record.state !== "running") return;
    const idx = Number.isInteger(stepIndex) && stepIndex >= 0 ? stepIndex : record.currentStepIndex;
    const fallback = record.chain[idx] || {};
    const stepInfo = normalizeStep(isPlainObject(step) ? step : fallback);
    const provider = stepInfo.provider ?? fallback.provider ?? null;
    const model = stepInfo.model ?? fallback.model ?? null;
    const effort = stepInfo.effort ?? fallback.effort ?? null;
    const ts = new Date().toISOString();

    record.currentStepIndex = idx;
    record.provider = provider;
    record.model = model;
    record.attempts.push({
      stepIndex: idx,
      provider,
      model,
      effort,
      status: "running",
      reason: null,
      durationMs: null,
      startedAt: ts,
      finishedAt: null,
      ...keyVariableField(step),
    });
    pushEvent("step_start", { stepIndex: idx, provider, model, effort });
    flushImmediate();
  }

  function setChildPid(pid) {
    if (isCancelRequested() || record.state !== "running") return;
    record.childPid = Number.isInteger(pid) && pid > 0 ? pid : null;
    record.updatedAt = new Date().toISOString();
    flushImmediate();
  }

  function pushStream(stream, text) {
    if (typeof text !== "string" || text.length === 0) return;
    if (isCancelRequested() || record.state !== "running") return;
    const streamName = stream === "stderr" ? "stderr" : "stdout";
    const pending = heldText[streamName] + text;
    const heldLength = heldSuffixLength(pending, secretList);
    let cut = pending.length - heldLength;
    if (heldLength > 0) {
      let lineStart = lineStartBefore(pending, cut);
      const canHold = () => pending.length - lineStart <= MAX_SCANNED_CHARS;
      while (lineStart > 0 && canHold() && cutsSecret(pending, lineStart, secretList)) lineStart = lineStartBefore(pending, lineStart - 1);
      if (canHold()) cut = lineStart;
    }
    heldText[streamName] = pending.slice(cut);
    if (cut === 0) return;
    pushEvent(streamName, boundEventText(redactCliOutput(pending.slice(0, cut), secretList, markScanned(pending, secretList))));
    scheduleThrottledFlush();
  }

  function releaseHeldText() {
    for (const [streamName, pending] of Object.entries(heldText)) {
      heldText[streamName] = "";
      if (!pending) continue;
      const marks = markScanned(pending, secretList);
      const heldLength = heldSuffixLength(pending, secretList);
      if (heldLength >= MIN_HELD_SECRET_CHARS) marks.fill(1, pending.length - heldLength);
      pushEvent(streamName, boundEventText(redactCliOutput(pending, secretList, marks)));
    }
  }

  function stepFailed(stepIndex, step, reason, durationMs) {
    if (isCancelRequested() || record.state !== "running") return;
    const idx = Number.isInteger(stepIndex) && stepIndex >= 0 ? stepIndex : record.currentStepIndex;
    const fallback = record.chain[idx] || {};
    const stepInfo = normalizeStep(isPlainObject(step) ? step : fallback);
    const provider = stepInfo.provider ?? fallback.provider ?? record.provider;
    const model = stepInfo.model ?? fallback.model ?? record.model;
    const effort = stepInfo.effort ?? fallback.effort ?? null;
    const redactedReason = redactOptional(reason, secretList);
    const dur = nonNegativeDuration(durationMs);
    const ts = new Date().toISOString();

    const active = findActiveAttempt(record.attempts, idx);
    if (active) {
      active.status = "failed";
      active.reason = redactedReason;
      active.durationMs = dur;
      active.finishedAt = ts;
    } else {
      record.attempts.push({
        stepIndex: idx,
        provider,
        model,
        effort,
        status: "failed",
        reason: redactedReason,
        durationMs: dur,
        startedAt: ts,
        finishedAt: ts,
        ...keyVariableField(step),
      });
    }

    record.childPid = null;
    releaseHeldText();
    pushEvent("step_failed", {
      stepIndex: idx,
      provider,
      model,
      reason: redactedReason,
      durationMs: dur,
    });
    flushImmediate();
  }

  function handoff(reason) {
    if (isCancelRequested() || record.state !== "running") return;
    const redactedReason = redactOptional(reason, secretList);
    const ts = new Date().toISOString();
    const active = findActiveAttempt(record.attempts);
    if (active) {
      active.status = "handoff";
      active.reason = redactedReason;
      active.finishedAt = ts;
    }
    record.reason = redactedReason;
    record.childPid = null;
    pushEvent("handoff", {
      stepIndex: record.currentStepIndex,
      provider: record.provider,
      model: record.model,
      reason: redactedReason,
    });
    flushImmediate();
  }

  function finish({ state, verdict, reason, outputPreview, usage, durationMs } = {}) {
    clearFlushTimer();
    if (isCancelRequested() || record.state !== "running") return;

    let finalState;
    if (state !== undefined && state !== null) {
      if (typeof state !== "string" || !VALID_REVIEW_RUN_STATES.has(state) || state === "running") {
        throw new WorkerError("validation", `Invalid terminal review run state: ${String(state)}`);
      }
      finalState = state;
    } else {
      finalState = verdict === "PASS" ? "passed" : verdict === "ISSUES" ? "issues" : "blocked";
    }

    const ts = new Date().toISOString();
    const redactedVerdict = redactOptional(verdict, secretList);
    const redactedReason =
      reason !== undefined && reason !== null ? redactOptional(reason, secretList) : record.reason;
    const redactedPreview =
      outputPreview !== undefined && outputPreview !== null
        ? truncateChars(redactCliOutput(String(outputPreview), secretList), MAX_REVIEW_OUTPUT_PREVIEW_CHARS)
        : record.outputPreview;
    const finalDuration =
      durationMs !== undefined && durationMs !== null
        ? nonNegativeDuration(durationMs)
        : Math.max(0, Date.now() - startedAtMs);
    const finalUsage =
      usage !== undefined && usage !== null
        ? normalizeReviewUsage(usage, record.chain)
        : normalizeReviewUsage(record.usage, record.chain);

    const active = findActiveAttempt(record.attempts);
    if (active) {
      active.status = finalState;
      if (finalState === "blocked" || finalState === "cancelled") {
        active.reason = redactedReason;
      }
      active.durationMs = active.durationMs ?? finalDuration;
      active.finishedAt = ts;
    }

    record.state = finalState;
    record.verdict = redactedVerdict;
    record.reason = redactedReason;
    record.outputPreview = redactedPreview;
    record.usage = finalUsage;
    record.durationMs = finalDuration;
    record.childPid = null;
    record.finishedAt = ts;
    record.updatedAt = ts;

    releaseHeldText();
    pushEvent("finish", {
      state: finalState,
      verdict: redactedVerdict,
      reason: redactedReason,
      durationMs: finalDuration,
    });

    if (hasCancelOnDisk()) {
      syncCancelledMemory();
      return;
    }
    writeJsonAtomic(runFile, record);
  }

  function cancel(reason) {
    clearFlushTimer();
    if (record.state !== "running") return;
    const ts = new Date().toISOString();
    const redactedReason =
      typeof reason === "string" && reason.trim()
        ? redactOptional(reason, secretList)
        : CANCEL_REASON_DEFAULT;

    const active = findActiveAttempt(record.attempts);
    if (active) {
      active.status = "cancelled";
      active.reason = redactedReason;
      active.finishedAt = ts;
    }

    record.state = "cancelled";
    record.reason = redactedReason;
    record.childPid = null;
    record.finishedAt = record.finishedAt ?? ts;
    record.updatedAt = ts;
    releaseHeldText();
    pushEvent("cancel", { reason: redactedReason });

    writeJsonAtomic(cancelFile, { runId, cancelledAt: ts, reason: redactedReason });
    writeJsonAtomic(runFile, record);
  }

  function watchCancel(abortController, intervalMs = DEFAULT_CANCEL_POLL_MS) {
    const parsedInterval = Number(intervalMs);
    const pollMs =
      Number.isFinite(parsedInterval) && parsedInterval > 0
        ? Math.trunc(parsedInterval)
        : DEFAULT_CANCEL_POLL_MS;
    let stopped = false;
    let timer = null;

    const triggerAbort = () => {
      if (abortController && !abortController.signal?.aborted) {
        abortController.abort(new Error(CANCEL_REASON_DEFAULT));
      }
    };

    const onSignal = () => {
      stop();
      triggerAbort();
    };

    const stop = () => {
      if (stopped) return;
      stopped = true;
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
      process.off("SIGTERM", onSignal);
      process.off("SIGINT", onSignal);
      if (abortController?.signal) {
        abortController.signal.removeEventListener("abort", stop);
      }
    };

    if (isCancelRequested()) {
      triggerAbort();
      return stop;
    }

    if (abortController?.signal?.aborted) {
      return stop;
    }

    process.on("SIGTERM", onSignal);
    process.on("SIGINT", onSignal);

    if (abortController?.signal) {
      abortController.signal.addEventListener("abort", stop, { once: true });
    }

    timer = setInterval(() => {
      if (stopped) return;
      if (isCancelRequested()) {
        stop();
        triggerAbort();
      }
    }, pollMs);
    timer.unref();

    return stop;
  }

  return {
    runId,
    stepStart,
    setChildPid,
    pushStream,
    stepFailed,
    handoff,
    finish,
    cancel,
    isCancelRequested,
    watchCancel,
  };
}

export function readReviewRunsSnapshot({
  dataDir,
  selectedId = null,
  nowMs = Date.now(),
  isPidAlive = defaultIsPidAlive,
  secrets = [],
  posts = false,
  cleanUp = false,
} = {}) {
  const emptyResult = { workers: [], selected: null, ...(posts ? { posts: [] } : {}) };
  if (typeof dataDir !== "string" || !dataDir.trim()) {
    return emptyResult;
  }

  const secretList = normalizeSecrets(secrets);
  const dir = runsDirectory(dataDir);
  let entries;
  try {
    entries = withIoRetry(() => fs.readdirSync(dir));
  } catch {
    return emptyResult;
  }

  const runningRecords = [];
  const finishedRecords = [];
  const nowIso = new Date(nowMs).toISOString();

  for (const entry of entries) {
    if (!entry.endsWith(".json")) continue;
    const runId = entry.slice(0, -5);
    if (!REVIEW_RUN_ID_RE.test(runId)) continue;

    const filePath = path.join(dir, entry);
    const readRecord = () => {
      const raw = readRecordOrNull(filePath);
      if (!raw || raw.runId !== runId) return null;
      return redactRecordForRead(normalizeStoredRecord(raw), secretList);
    };
    let record = readRecord();
    if (!record) continue;
    const cPath = cancelFilePath(dataDir, runId);

    if (record.state === "running") {
      const cancelRequested = fs.existsSync(cPath);
      const processAlive = (pid) => pid !== null && Boolean(isPidAlive(pid));
      if (cancelRequested || (!processAlive(record.runnerPid) && !processAlive(record.childPid))) {
        record = readRecord();
        if (!record) continue;
        if (record.state === "running") {
          record.state = cancelRequested ? "cancelled" : "blocked";
          record.reason = record.reason || (cancelRequested ? CANCEL_REASON_DEFAULT : STALE_PID_REASON);
          record.childPid = null;
          record.finishedAt ??= record.updatedAt ?? nowIso;
          reconcileRunningAttempts(
            record.attempts,
            cancelRequested ? "cancelled" : "failed",
            record.reason,
            record.finishedAt,
          );
          if (cleanUp && (cancelRequested || !fs.existsSync(cPath))) {
            try {
              writeJsonAtomic(filePath, record);
            } catch {}
          }
        }
      }
    }

    if (record.state === "running") {
      runningRecords.push(record);
    } else {
      finishedRecords.push(record);
    }
  }

  const remove = ({ runId }) => {
    if (!cleanUp) return;
    removeQuietly(runFilePath(dataDir, runId));
    removeQuietly(cancelFilePath(dataDir, runId));
  };

  const freshFinished = [];
  for (const record of finishedRecords) {
    const tsMs = recordTimestampMs(record, nowMs);
    if (nowMs - tsMs > REVIEW_RUN_TTL_MS) {
      remove(record);
    } else {
      freshFinished.push(record);
    }
  }

  const sortNewestFirst = (a, b) => {
    const diff = recordTimestampMs(b, 0) - recordTimestampMs(a, 0);
    if (diff !== 0) return diff;
    return b.runId.localeCompare(a.runId);
  };

  runningRecords.sort(sortNewestFirst);
  freshFinished.sort(sortNewestFirst);

  const finishedAllowance = Math.max(0, MAX_REVIEW_RUNS - runningRecords.length);
  const keptFinished = freshFinished.slice(0, finishedAllowance);
  freshFinished.slice(finishedAllowance).forEach(remove);

  const keptRecords = [...runningRecords, ...keptFinished];
  const workers = [];
  let selected = null;

  for (const record of keptRecords) {
    const worker = toWorkerSummary(record);
    workers.push(worker);
    if (typeof selectedId === "string" && selectedId === worker.id) {
      selected = {
        worker,
        events: record.events.slice(-MAX_REVIEW_EVENTS),
        diff: null,
        review: {
          runId: record.runId,
          role: record.role,
          chain: record.chain,
          currentStepIndex: record.currentStepIndex,
          attempts: record.attempts,
          verdict: record.verdict ?? null,
          reason: record.reason ?? null,
          durationMs: record.durationMs ?? null,
          outputPreview: record.outputPreview ?? "",
        },
      };
    }
  }

  return { workers, selected, ...(posts ? { posts: keptRecords.flatMap(toReviewPosts) } : {}) };
}

export function removeOldReviewRuns(dataDir, { nowMs, isPidAlive } = {}) {
  try {
    readReviewRunsSnapshot({ dataDir, nowMs, isPidAlive, cleanUp: true });
  } catch {}
}

function requireRunInState(filePath, runId, allowedStates) {
  const raw = readRecordOrNull(filePath);
  if (!raw) {
    throw new WorkerError("validation", `Review run not found: ${runId}`);
  }
  if (!allowedStates.includes(raw.state)) {
    throw new WorkerError("conflict", `Review run "${runId}" is not running (state: ${raw.state})`);
  }
  return normalizeStoredRecord(raw);
}

export function cancelReviewRun({ dataDir, runId } = {}) {
  requireDataDir(dataDir);
  const validRunId = validateReviewRunId(runId);
  const filePath = runFilePath(dataDir, validRunId);
  const cancelFile = cancelFilePath(dataDir, validRunId);
  requireRunInState(filePath, validRunId, ["running"]);

  const nowIso = new Date().toISOString();
  writeJsonAtomic(cancelFile, {
    runId: validRunId,
    cancelledAt: nowIso,
    reason: CANCEL_REASON_DEFAULT,
  });

  let record;
  try {
    record = requireRunInState(filePath, validRunId, ["running", "cancelled"]);
  } catch (err) {
    removeQuietly(cancelFile);
    throw err;
  }

  const active = findActiveAttempt(record.attempts);
  if (active) {
    active.status = "cancelled";
    active.reason = CANCEL_REASON_DEFAULT;
    active.finishedAt = nowIso;
  }

  record.state = "cancelled";
  record.reason = CANCEL_REASON_DEFAULT;
  record.childPid = null;
  record.finishedAt = record.finishedAt ?? nowIso;
  record.updatedAt = nowIso;
  record.eventSeq += 1;
  record.events.push({
    seq: record.eventSeq,
    ts: nowIso,
    type: "cancel",
    data: { reason: CANCEL_REASON_DEFAULT },
  });
  if (record.events.length > MAX_REVIEW_EVENTS) {
    record.events.splice(0, record.events.length - MAX_REVIEW_EVENTS);
  }

  writeJsonAtomic(filePath, record);

  return {
    runId: validRunId,
    id: `reviewer:${validRunId}`,
    state: "cancelled",
    reason: CANCEL_REASON_DEFAULT,
    runnerPid: record.runnerPid,
  };
}
