import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  MAX_REVIEW_EVENTS,
  MAX_REVIEW_OUTPUT_PREVIEW_CHARS,
  MAX_REVIEW_RUNS,
  REVIEW_RUN_ID_RE,
  REVIEW_RUN_TTL_MS,
  WorkerError,
} from "../scripts/workers/constants.mjs";
import * as workerConstants from "../scripts/workers/constants.mjs";
import {
  cancelReviewRun,
  createReviewRunRecorder,
  readReviewRunsSnapshot,
  redactCliOutput,
  removeOldReviewRuns,
} from "../scripts/workers/review-runs.mjs";
import { isolatedEnv, waitUntil, writeOnboardingState } from "./helpers.mjs";

const PLAN_RUNNER = fileURLToPath(new URL("../scripts/run-plan-review.mjs", import.meta.url));

const tempDirs = [];

function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ignis-review-runs-"));
  tempDirs.push(dir);
  return dir;
}

function waitMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

describe("workers/review-runs lifecycle, persistence, redaction, and snapshot", () => {
  it("persists step transitions, bounded redacted events, truncated preview, and null cost", () => {
    const dataDir = makeTempDir();
    const secretA = "sk-live-secret-token-987654321";
    const secretB = "ghp_anotherSuperSecretValue1234";
    const chain = [
      { provider: "claude", model: "opus", effort: "medium" },
      { provider: "agy", model: "gemini-4-neon-high", effort: null },
    ];

    const recorder = createReviewRunRecorder({
      dataDir,
      role: "blind",
      repoRoot: "/repo/ignis",
      headSha: "abc1234def5678",
      chain,
      runnerPid: 44444,
      secrets: [secretA, secretB],
    });

    assert.match(recorder.runId, REVIEW_RUN_ID_RE);

    const runFile = path.join(dataDir, "review-runs", `${recorder.runId}.json`);
    assert.equal(fs.existsSync(runFile), true);
    if (process.platform !== "win32") {
      const mode = fs.statSync(runFile).mode & 0o777;
      assert.equal(mode, 0o600);
    }

    recorder.stepStart(0, chain[0]);
    recorder.setChildPid(55555);

    const runningDisk = JSON.parse(fs.readFileSync(runFile, "utf8"));
    assert.equal(runningDisk.state, "running");
    assert.equal(runningDisk.childPid, 55555);
    assert.equal(runningDisk.provider, "claude");
    assert.equal(runningDisk.model, "opus");

    for (let i = 0; i < MAX_REVIEW_EVENTS + 25; i += 1) {
      recorder.pushStream(i % 2 === 0 ? "stdout" : "stderr", `chunk-${i} key=${secretA}`);
    }

    recorder.stepFailed(0, chain[0], `auth failed with ${secretB}`, 1234);
    recorder.stepStart(1, chain[1]);

    const hugeOutput = `Findings with ${secretA} and ${secretB}\n` + "x".repeat(MAX_REVIEW_OUTPUT_PREVIEW_CHARS + 500);
    recorder.finish({
      state: "passed",
      verdict: "PASS",
      reason: `completed clean (no ${secretA})`,
      outputPreview: hugeOutput,
      usage: {
        inputTokens: 1200,
        outputTokens: 350,
        cachedReadTokens: 400,
        totalTokens: 1550,
        estimatedCostUsd: 1.23,
        costIncomplete: true,
      },
      durationMs: 3456,
    });

    const rawText = fs.readFileSync(runFile, "utf8");
    assert.equal(rawText.includes(secretA), false);
    assert.equal(rawText.includes(secretB), false);

    const stored = JSON.parse(rawText);
    assert.equal(stored.state, "passed");
    assert.equal(stored.verdict, "PASS");
    assert.equal(stored.attempts.length, 2);
    assert.equal(stored.attempts[0].provider, "claude");
    assert.equal(stored.attempts[0].status, "failed");
    assert.equal(stored.attempts[0].durationMs, 1234);
    assert.equal(stored.attempts[0].reason, "auth failed with [REDACTED]");
    assert.equal(stored.attempts[1].provider, "agy");
    assert.equal(stored.attempts[1].model, "gemini-4-neon-high");
    assert.equal(stored.events.length <= MAX_REVIEW_EVENTS, true);
    assert.equal(stored.outputPreview.length <= MAX_REVIEW_OUTPUT_PREVIEW_CHARS, true);
    assert.match(stored.outputPreview, /^Findings with \[REDACTED\] and \[REDACTED\]\nx+$/);
    assert.deepEqual(stored.usage, {
      inputTokens: 1200,
      outputTokens: 350,
      cachedReadTokens: 400,
      totalTokens: 1550,
      estimatedCostUsd: null,
      costIncomplete: false,
    });

    const snapshot = readReviewRunsSnapshot({
      dataDir,
      selectedId: `reviewer:${recorder.runId}`,
      isPidAlive: () => false,
    });

    assert.equal(snapshot.workers.length, 1);
    const worker = snapshot.workers[0];
    assert.equal(worker.id, `reviewer:${recorder.runId}`);
    assert.equal(worker.displayName, "blind-edge-hunter");
    assert.equal(worker.source, "reviewer");
    assert.equal(worker.role, "blind");
    assert.equal(worker.provider, "agy");
    assert.equal(worker.model, "gemini-4-neon-high");
    assert.equal(worker.state, "passed");
    assert.deepEqual(worker.usage, {
      inputTokens: 1200,
      outputTokens: 350,
      cachedReadTokens: 400,
      totalTokens: 1550,
      estimatedCostUsd: null,
      costIncomplete: false,
    });
    assert.deepEqual(worker.capabilities, {
      send: false,
      cancel: false,
      stop: false,
      applyDiff: false,
      openFiles: false,
    });

    assert.ok(snapshot.selected);
    assert.deepEqual(snapshot.selected.worker, worker);
    assert.equal(snapshot.selected.diff, null);
    assert.equal(Array.isArray(snapshot.selected.events), true);
    assert.equal(snapshot.selected.events.length <= MAX_REVIEW_EVENTS, true);
    assert.equal(snapshot.selected.review.runId, recorder.runId);
    assert.equal(snapshot.selected.review.role, "blind");
    assert.deepEqual(snapshot.selected.review.chain, chain);
    assert.equal(snapshot.selected.review.currentStepIndex, 1);
    assert.equal(snapshot.selected.review.attempts.length, 2);
    assert.equal(snapshot.selected.review.verdict, "PASS");
    assert.equal(snapshot.selected.review.durationMs, 3456);
    assert.equal(snapshot.selected.review.outputPreview.length <= MAX_REVIEW_OUTPUT_PREVIEW_CHARS, true);
  });

  it("keeps the name of the key variable on its attempt, and on the card while that attempt is the last", () => {
    const dataDir = makeTempDir();
    const keyed = { provider: "claude", model: "opus", effort: "medium", keyVariable: "ANTHROPIC_API_KEY" };
    const plain = { provider: "codex", model: null, effort: null };
    const recorder = createReviewRunRecorder({ dataDir, role: "blind", chain: [keyed, plain] });
    const read = () => readReviewRunsSnapshot({ dataDir, selectedId: `reviewer:${recorder.runId}`, isPidAlive: () => true });

    recorder.stepStart(0, keyed);
    let { workers, selected } = read();
    assert.equal(workers[0].keyVariable, "ANTHROPIC_API_KEY");
    assert.equal(selected.review.attempts[0].keyVariable, "ANTHROPIC_API_KEY");

    recorder.stepFailed(0, keyed, "no answer", 5);
    recorder.stepStart(1, plain);
    recorder.finish({ state: "passed", verdict: "PASS" });
    ({ workers, selected } = read());
    assert.equal("keyVariable" in workers[0], false);
    assert.equal(selected.review.attempts[0].keyVariable, "ANTHROPIC_API_KEY");
    assert.equal("keyVariable" in selected.review.attempts[1], false);
  });

  it("maps display names for plan and acceptance roles and flushes handoff immediately", () => {
    const dataDir = makeTempDir();
    const secret = "super-secret-handoff-token";

    const planRec = createReviewRunRecorder({
      dataDir,
      role: "plan",
      repoRoot: "/repo/ignis",
      headSha: "1111111",
      chain: [{ provider: "claude", model: "opus", effort: "high" }],
      runnerPid: 70001,
      secrets: [secret],
    });
    planRec.stepStart(0, { provider: "claude", model: "opus", effort: "high" });
    planRec.handoff(`handoff reason ${secret}`);

    const accRec = createReviewRunRecorder({
      dataDir,
      role: "acceptance",
      repoRoot: "/repo/ignis",
      headSha: "2222222",
      chain: [{ provider: "codex", model: "o3", effort: null }],
      runnerPid: 70002,
    });
    accRec.finish({ state: "issues", verdict: "ISSUES", reason: "found defect", durationMs: 900 });

    const snap = readReviewRunsSnapshot({
      dataDir,
      isPidAlive: (pid) => pid === 70001,
    });

    const planWorker = snap.workers.find((w) => w.id === `reviewer:${planRec.runId}`);
    const accWorker = snap.workers.find((w) => w.id === `reviewer:${accRec.runId}`);
    assert.equal(planWorker.displayName, "plan-reviewer");
    assert.equal(planWorker.state, "running");
    assert.equal(planWorker.capabilities.cancel, true);
    assert.equal(accWorker.displayName, "acceptance-auditor");
    assert.equal(accWorker.state, "issues");
    assert.equal(accWorker.capabilities.cancel, false);

    const planDisk = JSON.parse(
      fs.readFileSync(path.join(dataDir, "review-runs", `${planRec.runId}.json`), "utf8"),
    );
    assert.equal(planDisk.reason.includes(secret), false);
    assert.equal(planDisk.reason.includes("***"), true);
    assert.equal(planDisk.events.some((e) => e.type === "handoff"), true);
  });

  it("throttles pushStream writes to 400ms and flushes after the window", async () => {
    const dataDir = makeTempDir();
    const recorder = createReviewRunRecorder({
      dataDir,
      role: "blind",
      repoRoot: "/repo/ignis",
      headSha: "aaa111",
      chain: [{ provider: "agy", model: "gemini-4-neon-high", effort: null }],
      runnerPid: 61001,
    });
    const runFile = path.join(dataDir, "review-runs", `${recorder.runId}.json`);
    const beforeCount = JSON.parse(fs.readFileSync(runFile, "utf8")).events.length;

    recorder.pushStream("stdout", "line-1");
    recorder.pushStream("stdout", "line-2");
    recorder.pushStream("stderr", "warn-3");

    const immediateCount = JSON.parse(fs.readFileSync(runFile, "utf8")).events.length;
    assert.equal(immediateCount, beforeCount);

    await waitMs(480);

    const flushed = JSON.parse(fs.readFileSync(runFile, "utf8"));
    assert.equal(flushed.events.length, beforeCount + 3);
    recorder.finish({ state: "passed", verdict: "PASS", durationMs: 500 });
  });
});

describe("workers/review-runs cost, effort and provider label of a review", () => {
  const CLAUDE = { provider: "claude", model: "opus", effort: "medium" };
  const AGY = { provider: "agy", model: "gemini-4-neon-high", effort: null };
  const PAID = { provider: "commandcode", model: "deepseek/deepseek-v4.1-flash", effort: "max" };
  const TOKENS = { inputTokens: 600, outputTokens: 200, cachedReadTokens: 400, totalTokens: 1200 };
  const costOf = ({ estimatedCostUsd, costIncomplete }) => [estimatedCostUsd, costIncomplete];

  function shownWorker(record) {
    const dataDir = makeTempDir();
    const runsDir = path.join(dataDir, "review-runs");
    fs.mkdirSync(runsDir);
    const at = new Date().toISOString();
    const base = { runId: "blind-cost-1", role: "blind", state: "passed", startedAt: at, updatedAt: at, finishedAt: at };
    const text = typeof record === "string" ? record : JSON.stringify({ ...base, ...record });
    fs.writeFileSync(path.join(runsDir, "blind-cost-1.json"), text);
    const { workers } = readReviewRunsSnapshot({ dataDir });
    assert.equal(workers.length, 1);
    return workers[0];
  }

  for (const [label, chain, cost, expected] of [
    ["keeps the cost of a provider step", [PAID], [0.0238, false], [0.0238, false]],
    ["keeps the cost when another step of the chain answered", [CLAUDE, PAID, AGY], [0.0238, false], [0.0238, false]],
    ["keeps the mark of an incomplete cost", [PAID, AGY], [0.0238, true], [0.0238, true]],
    ["keeps the mark of a provider step without known prices", [PAID], [null, true], [null, true]],
    ["keeps a cost of zero", [PAID], [0, false], [0, false]],
    ["has no cost and no mark in a chain of claude, codex and agy", [CLAUDE, { provider: "codex" }, AGY], [0.0238, true], [null, false]],
  ]) {
    it(`the record of a review ${label}`, () => {
      const dataDir = makeTempDir();
      const recorder = createReviewRunRecorder({ dataDir, role: "blind", chain, runnerPid: 44444 });
      recorder.stepStart(0, chain[0]);
      const [estimatedCostUsd, costIncomplete] = cost;
      recorder.finish({ verdict: "PASS", usage: { ...TOKENS, estimatedCostUsd, costIncomplete } });
      const stored = JSON.parse(fs.readFileSync(path.join(dataDir, "review-runs", `${recorder.runId}.json`), "utf8"));
      const [worker] = readReviewRunsSnapshot({ dataDir }).workers;
      const usage = { ...TOKENS, estimatedCostUsd: expected[0], costIncomplete: expected[1] };
      assert.deepEqual([stored.usage, worker.usage], [usage, usage]);
      assert.deepEqual(costOf(shownWorker({ chain, usage: { ...TOKENS, estimatedCostUsd, costIncomplete } }).usage), expected);
    });
  }

  for (const [label, usage, expected] of [
    ["a negative cost", { estimatedCostUsd: -1, costIncomplete: true }, [null, true]],
    ["a cost as text", { estimatedCostUsd: "0.5", costIncomplete: false }, [null, false]],
    ["a mark that is no boolean", { estimatedCostUsd: 0.5, costIncomplete: "true" }, [0.5, false]],
    ["a record of an older version", { estimatedCostUsd: null }, [null, false]],
    ["no usage", undefined, [null, false]],
  ]) {
    it(`${label} in the file of a provider step gives ${JSON.stringify(expected)}`, () => {
      assert.deepEqual(costOf(shownWorker({ chain: [PAID], usage }).usage), expected);
    });
  }

  it("a cost that is not finite is no cost, from the runner and from the file", () => {
    for (const estimatedCostUsd of [Number.NaN, Number.POSITIVE_INFINITY]) {
      const dataDir = makeTempDir();
      const recorder = createReviewRunRecorder({ dataDir, role: "plan", chain: [PAID] });
      recorder.finish({ verdict: "PASS", usage: { ...TOKENS, estimatedCostUsd, costIncomplete: false } });
      assert.deepEqual(costOf(readReviewRunsSnapshot({ dataDir }).workers[0].usage), [null, false]);
    }
    const at = new Date().toISOString();
    const text = JSON.stringify({ runId: "blind-cost-1", role: "blind", state: "passed", finishedAt: at, chain: [PAID], usage: { estimatedCostUsd: "BIG" } });
    assert.deepEqual(costOf(shownWorker(text.replace('"BIG"', "1e999")).usage), [null, false]);
  });

  it("names the effort and the provider label of the step that runs", () => {
    const dataDir = makeTempDir();
    const chain = [CLAUDE, PAID, AGY];
    const recorder = createReviewRunRecorder({ dataDir, role: "blind", chain });
    const shown = () => {
      const [{ provider, providerLabel, model, effort }] = readReviewRunsSnapshot({ dataDir }).workers;
      return [provider, providerLabel, model, effort];
    };
    assert.deepEqual(shown(), ["claude", "claude", "opus", "medium"]);
    recorder.stepStart(0, CLAUDE);
    recorder.stepFailed(0, CLAUDE, "no quota", 5);
    recorder.stepStart(1, { ...PAID, effort: "low" });
    assert.deepEqual(shown(), ["commandcode", "Command Code", PAID.model, "low"]);
    recorder.stepFailed(1, PAID, "no balance", 5);
    recorder.stepStart(2, AGY);
    assert.deepEqual(shown(), ["agy", "agy", AGY.model, null]);
    recorder.finish({ verdict: "PASS" });
    assert.deepEqual(shown(), ["agy", "agy", AGY.model, null]);
  });

  it("shows a record without a chain, and one with a damaged attempt", () => {
    const bare = shownWorker({});
    assert.deepEqual([bare.provider, bare.providerLabel, bare.effort], [null, null, null]);
    const damaged = shownWorker({ chain: [PAID], attempts: [null, { stepIndex: 0, effort: 7 }] });
    assert.deepEqual([damaged.providerLabel, damaged.effort], ["Command Code", "max"]);
  });
});

describe("workers/review-runs cooperative cancel and monotonic terminal guard", () => {
  it("writes .cancel, transitions state, aborts watchCancel, and blocks subsequent finish overwrite", async () => {
    const dataDir = makeTempDir();
    const recorder = createReviewRunRecorder({
      dataDir,
      role: "blind",
      repoRoot: "/repo/ignis",
      headSha: "deadbeef",
      chain: [{ provider: "claude", model: "opus", effort: "medium" }],
      runnerPid: 88888,
    });

    const controller = new AbortController();
    const stopWatch = recorder.watchCancel(controller, 25);

    try {
      cancelReviewRun({ dataDir, runId: recorder.runId });

      const cancelFile = path.join(dataDir, "review-runs", `${recorder.runId}.cancel`);
      assert.equal(fs.existsSync(cancelFile), true);
      assert.equal(recorder.isCancelRequested(), true);

      await waitMs(80);
      assert.equal(controller.signal.aborted, true);

      recorder.finish({
        state: "blocked",
        reason: "child killed by SIGTERM",
        outputPreview: "partial",
        durationMs: 120,
      });
      recorder.finish({
        state: "passed",
        verdict: "PASS",
        durationMs: 125,
      });

      const snap = readReviewRunsSnapshot({
        dataDir,
        selectedId: `reviewer:${recorder.runId}`,
        isPidAlive: () => false,
      });
      assert.equal(snap.workers.length, 1);
      assert.equal(snap.workers[0].state, "cancelled");
      assert.equal(snap.workers[0].capabilities.cancel, false);
      assert.equal(snap.selected.review.reason, "cancelled from Ignis Workers UI");
    } finally {
      stopWatch();
    }
  });

  it("enforces monotonic terminal guard when recorder.cancel() is invoked directly", () => {
    const dataDir = makeTempDir();
    const secret = "tok-cancel-secret-42";
    const recorder = createReviewRunRecorder({
      dataDir,
      role: "plan",
      repoRoot: "/repo/ignis",
      headSha: "123456",
      chain: [{ provider: "agy", model: "gemini-4-neon-high", effort: null }],
      runnerPid: 88889,
      secrets: [secret],
    });

    recorder.cancel(`user aborted with ${secret}`);
    recorder.finish({ state: "issues", verdict: "ISSUES", reason: "late write" });

    const runFile = path.join(dataDir, "review-runs", `${recorder.runId}.json`);
    const stored = JSON.parse(fs.readFileSync(runFile, "utf8"));
    assert.equal(stored.state, "cancelled");
    assert.equal(stored.reason.includes(secret), false);
    assert.equal(stored.reason.includes("***"), true);
  });

  it("rejects cancelling missing, invalid, or already finished runs", () => {
    const dataDir = makeTempDir();

    assert.throws(
      () => cancelReviewRun({ dataDir, runId: "../escape" }),
      (err) => err instanceof WorkerError && err.kind === "validation",
    );

    assert.throws(
      () => cancelReviewRun({ dataDir, runId: "blind-nonexistent-01" }),
      (err) => err instanceof WorkerError && (err.kind === "validation" || err.kind === "conflict"),
    );

    const finished = createReviewRunRecorder({
      dataDir,
      role: "blind",
      repoRoot: "/repo",
      headSha: "abc",
      chain: [],
      runnerPid: 91000,
    });
    finished.finish({ state: "passed", verdict: "PASS", durationMs: 10 });

    assert.throws(
      () => cancelReviewRun({ dataDir, runId: finished.runId }),
      (err) => err instanceof WorkerError && (err.kind === "validation" || err.kind === "conflict"),
    );
  });
});

describe("workers/review-runs reconciliation, pruning, corrupt files, and transient I/O retries", () => {
  it("reconciles running runs with dead runnerPid and childPid to blocked", () => {
    const dataDir = makeTempDir();
    const deadRec = createReviewRunRecorder({
      dataDir,
      role: "blind",
      repoRoot: "/repo",
      headSha: "111",
      chain: [{ provider: "claude", model: "opus", effort: "medium" }],
      runnerPid: 50001,
    });
    deadRec.setChildPid(50002);

    const aliveChildRec = createReviewRunRecorder({
      dataDir,
      role: "acceptance",
      repoRoot: "/repo",
      headSha: "222",
      chain: [{ provider: "agy", model: "gemini-4-neon-high", effort: null }],
      runnerPid: 50003,
    });
    aliveChildRec.setChildPid(50004);

    const snap = readReviewRunsSnapshot({
      dataDir,
      isPidAlive: (pid) => pid === 50004,
    });

    const deadWorker = snap.workers.find((w) => w.id === `reviewer:${deadRec.runId}`);
    const aliveWorker = snap.workers.find((w) => w.id === `reviewer:${aliveChildRec.runId}`);

    assert.equal(deadWorker.state, "blocked");
    assert.equal(deadWorker.capabilities.cancel, false);
    assert.equal(aliveWorker.state, "running");
    assert.equal(aliveWorker.capabilities.cancel, true);

    removeOldReviewRuns(dataDir, { isPidAlive: (pid) => pid === 50004 });
    const persistedDead = JSON.parse(
      fs.readFileSync(path.join(dataDir, "review-runs", `${deadRec.runId}.json`), "utf8"),
    );
    assert.equal(persistedDead.state, "blocked");
  });

  it("shows a handoff as finished and removes it when it is old", () => {
    const dataDir = makeTempDir();
    const runsDir = path.join(dataDir, "review-runs");
    fs.mkdirSync(runsDir);
    const finishedAt = new Date().toISOString();
    fs.writeFileSync(
      path.join(runsDir, "blind-handoff-1.json"),
      JSON.stringify({ runId: "blind-handoff-1", role: "blind", state: "handoff", finishedAt }),
    );

    const fresh = readReviewRunsSnapshot({ dataDir });
    assert.deepEqual(fresh.workers.map((worker) => worker.state), ["handoff"]);
    const old = readReviewRunsSnapshot({ dataDir, nowMs: Date.now() + REVIEW_RUN_TTL_MS + 60_000 });
    assert.deepEqual(old.workers, []);
    removeOldReviewRuns(dataDir, { nowMs: Date.now() + REVIEW_RUN_TTL_MS + 60_000 });
    assert.deepEqual(fs.readdirSync(runsDir), []);
  });

  it("changes no file when it is read, whatever the state of the runs", () => {
    const dataDir = makeTempDir();
    const runsDir = path.join(dataDir, "review-runs");
    fs.mkdirSync(runsDir);
    const nowMs = Date.parse("2026-06-01T12:00:00.000Z");
    const at = (msAgo) => new Date(nowMs - msAgo).toISOString();
    const write = (runId, state, msAgo) =>
      fs.writeFileSync(
        path.join(runsDir, `${runId}.json`),
        JSON.stringify({
          runId,
          role: "blind",
          state,
          runnerPid: 4242,
          durationMs: 1000,
          startedAt: at(msAgo + 1000),
          updatedAt: at(msAgo),
          finishedAt: state === "running" ? null : at(msAgo),
        }),
      );
    write("blind-dead-1", "running", 60_000);
    write("blind-cancelled-1", "running", 30_000);
    fs.writeFileSync(path.join(runsDir, "blind-cancelled-1.cancel"), "{}");
    write("blind-expired-1", "passed", REVIEW_RUN_TTL_MS + 60_000);
    fs.writeFileSync(path.join(runsDir, "blind-expired-1.cancel"), "{}");
    for (let i = 0; i < MAX_REVIEW_RUNS + 2; i += 1) write(`plan-many-${i}`, "passed", 100_000 + i);
    const files = () => fs.readdirSync(runsDir).sort().map((name) => [name, fs.readFileSync(path.join(runsDir, name), "utf8")]);
    const before = files();

    const read = (later) =>
      readReviewRunsSnapshot({ dataDir, nowMs: nowMs + later, isPidAlive: () => false, posts: true });
    const first = read(0);
    const second = read(5000);

    assert.deepEqual(files(), before);
    const stateOf = (id) => first.workers.find((worker) => worker.id === `reviewer:${id}`)?.state;
    assert.equal(stateOf("blind-dead-1"), "blocked");
    assert.equal(stateOf("blind-cancelled-1"), "cancelled");
    assert.equal(stateOf("blind-expired-1"), undefined);
    assert.equal(first.workers.length, MAX_REVIEW_RUNS);
    assert.deepEqual(second, first);

    removeOldReviewRuns(dataDir, { nowMs, isPidAlive: () => false });
    const kept = fs.readdirSync(runsDir).filter((name) => name.endsWith(".json"));
    assert.equal(kept.length, MAX_REVIEW_RUNS);
    assert.equal(kept.includes("blind-expired-1.json"), false);
    assert.equal(fs.existsSync(path.join(runsDir, "blind-expired-1.cancel")), false);
    assert.deepEqual(read(0), first);
  });

  it("prunes finished runs past TTL or MAX_REVIEW_RUNS while never pruning active running runs", () => {
    const dataDir = makeTempDir();
    const runsDir = path.join(dataDir, "review-runs");
    fs.mkdirSync(runsDir, { recursive: true });
    const nowMs = Date.parse("2026-06-01T12:00:00.000Z");

    const activeRunId = "blind-active-001";
    fs.writeFileSync(
      path.join(runsDir, `${activeRunId}.json`),
      JSON.stringify({
        version: 1,
        runId: activeRunId,
        role: "blind",
        repoRoot: "/repo",
        headSha: "aaa",
        chain: [{ provider: "claude", model: "opus", effort: "medium" }],
        currentStepIndex: 0,
        provider: "claude",
        model: "opus",
        runnerPid: 77777,
        childPid: null,
        state: "running",
        verdict: null,
        reason: null,
        durationMs: null,
        outputPreview: "",
        usage: { inputTokens: 0, outputTokens: 0, cachedReadTokens: 0, totalTokens: 0, estimatedCostUsd: null },
        attempts: [],
        events: [],
        eventSeq: 0,
        startedAt: new Date(nowMs - REVIEW_RUN_TTL_MS * 3).toISOString(),
        updatedAt: new Date(nowMs - REVIEW_RUN_TTL_MS * 3).toISOString(),
        finishedAt: null,
      }),
    );

    const expiredRunId = "blind-expired-001";
    fs.writeFileSync(
      path.join(runsDir, `${expiredRunId}.json`),
      JSON.stringify({
        version: 1,
        runId: expiredRunId,
        role: "blind",
        repoRoot: "/repo",
        headSha: "bbb",
        chain: [],
        currentStepIndex: 0,
        provider: "claude",
        model: "opus",
        runnerPid: 12345,
        childPid: null,
        state: "passed",
        verdict: "PASS",
        reason: null,
        durationMs: 100,
        outputPreview: "",
        usage: { inputTokens: 1, outputTokens: 1, cachedReadTokens: 0, totalTokens: 2, estimatedCostUsd: null },
        attempts: [],
        events: [],
        eventSeq: 0,
        startedAt: new Date(nowMs - REVIEW_RUN_TTL_MS - 60_000).toISOString(),
        updatedAt: new Date(nowMs - REVIEW_RUN_TTL_MS - 60_000).toISOString(),
        finishedAt: new Date(nowMs - REVIEW_RUN_TTL_MS - 60_000).toISOString(),
      }),
    );

    const recentFinishedIds = [];
    for (let i = 0; i < MAX_REVIEW_RUNS + 5; i += 1) {
      const id = `plan-fin-${String(i).padStart(2, "0")}`;
      recentFinishedIds.push(id);
      const ts = new Date(nowMs - (MAX_REVIEW_RUNS + 5 - i) * 1000).toISOString();
      fs.writeFileSync(
        path.join(runsDir, `${id}.json`),
        JSON.stringify({
          version: 1,
          runId: id,
          role: "plan",
          repoRoot: "/repo",
          headSha: "ccc",
          chain: [],
          currentStepIndex: 0,
          provider: "agy",
          model: "gemini-4-neon-high",
          runnerPid: 12346,
          childPid: null,
          state: "passed",
          verdict: "PASS",
          reason: null,
          durationMs: 50,
          outputPreview: "",
          usage: { inputTokens: 10, outputTokens: 5, cachedReadTokens: 0, totalTokens: 15, estimatedCostUsd: 0.5 },
          attempts: [],
          events: [],
          eventSeq: 0,
          startedAt: ts,
          updatedAt: ts,
          finishedAt: ts,
        }),
      );
    }

    const snap = readReviewRunsSnapshot({
      dataDir,
      nowMs,
      isPidAlive: (pid) => pid === 77777,
    });

    assert.equal(snap.workers.some((w) => w.id === `reviewer:${activeRunId}`), true);
    assert.equal(snap.workers.some((w) => w.id === `reviewer:${expiredRunId}`), false);
    removeOldReviewRuns(dataDir, { nowMs, isPidAlive: (pid) => pid === 77777 });
    assert.equal(fs.existsSync(path.join(runsDir, `${activeRunId}.json`)), true);
    assert.equal(fs.existsSync(path.join(runsDir, `${expiredRunId}.json`)), false);
    assert.equal(snap.workers.length <= MAX_REVIEW_RUNS, true);
    const newestId = recentFinishedIds[recentFinishedIds.length - 1];
    assert.equal(snap.workers.some((w) => w.id === `reviewer:${newestId}`), true);
    const oldestId = recentFinishedIds[0];
    assert.equal(snap.workers.some((w) => w.id === `reviewer:${oldestId}`), false);
    assert.equal(fs.existsSync(path.join(runsDir, `${oldestId}.json`)), false);
    for (const worker of snap.workers) {
      assert.equal(worker.usage.estimatedCostUsd, null);
    }
  });

  it("skips corrupt JSON files safely without throwing", () => {
    const dataDir = makeTempDir();
    const runsDir = path.join(dataDir, "review-runs");
    fs.mkdirSync(runsDir, { recursive: true });
    fs.writeFileSync(path.join(runsDir, "blind-corrupt-1.json"), "{not valid json", "utf8");
    fs.writeFileSync(path.join(runsDir, "blind-corrupt-2.json"), JSON.stringify(["array"]), "utf8");
    fs.writeFileSync(path.join(runsDir, "blind-corrupt-3.json"), JSON.stringify({ runId: "blind-corrupt-3", role: "invalid", state: "running" }), "utf8");

    const validRec = createReviewRunRecorder({
      dataDir,
      role: "blind",
      repoRoot: "/repo",
      headSha: "fff",
      chain: [],
      runnerPid: 70707,
    });
    validRec.finish({ state: "passed", verdict: "PASS", durationMs: 25 });

    const snap = readReviewRunsSnapshot({ dataDir, isPidAlive: () => false });
    assert.equal(snap.workers.length, 1);
    assert.equal(snap.workers[0].id, `reviewer:${validRec.runId}`);
  });

  it("retries transient EPERM/EBUSY on atomic rename write and snapshot read", () => {
    const dataDir = makeTempDir();
    const origRename = fs.renameSync;
    const origReadFile = fs.readFileSync;
    let renameFails = 2;
    let readFails = 2;

    fs.renameSync = (from, to) => {
      if (to.includes("review-runs") && renameFails > 0) {
        renameFails -= 1;
        const err = new Error("busy");
        err.code = renameFails % 2 === 0 ? "EPERM" : "EBUSY";
        throw err;
      }
      return origRename(from, to);
    };

    try {
      const rec = createReviewRunRecorder({
        dataDir,
        role: "blind",
        repoRoot: "/repo",
        headSha: "abc",
        chain: [],
        runnerPid: 55111,
      });
      rec.finish({ state: "passed", verdict: "PASS", durationMs: 10 });
      assert.equal(renameFails, 0);

      fs.readFileSync = (filePath, opts) => {
        if (typeof filePath === "string" && filePath.includes(`${rec.runId}.json`) && readFails > 0) {
          readFails -= 1;
          const err = new Error("locked");
          err.code = readFails % 2 === 0 ? "EBUSY" : "EPERM";
          throw err;
        }
        return origReadFile(filePath, opts);
      };

      const snap = readReviewRunsSnapshot({ dataDir, isPidAlive: () => false });
      assert.equal(readFails, 0);
      assert.equal(snap.workers.length, 1);
      assert.equal(snap.workers[0].id, `reviewer:${rec.runId}`);
    } finally {
      fs.renameSync = origRename;
      fs.readFileSync = origReadFile;
    }
  });

  it("validates recorder inputs strictly", () => {
    const dataDir = makeTempDir();
    assert.throws(
      () => createReviewRunRecorder({ dataDir: "", role: "blind" }),
      (err) => err instanceof WorkerError && err.kind === "validation",
    );
    assert.throws(
      () => createReviewRunRecorder({ dataDir, role: "unknown" }),
      (err) => err instanceof WorkerError && err.kind === "validation",
    );
  });

  it("handles missing directory, unmatched selectedId, cancel self-heal, and watchCancel stop", async () => {
    const emptyDir = makeTempDir();
    assert.deepEqual(readReviewRunsSnapshot({ dataDir: emptyDir }), { workers: [], selected: null });
    assert.deepEqual(readReviewRunsSnapshot({ dataDir: "" }), { workers: [], selected: null });

    const rec = createReviewRunRecorder({
      dataDir: emptyDir,
      role: "blind",
      repoRoot: "/repo",
      headSha: "123",
      chain: [{ provider: "claude", model: "opus", effort: "medium" }],
      runnerPid: 95001,
    });
    const controller = new AbortController();
    const stop = rec.watchCancel(controller, 20);
    stop();

    rec.pushStream("stdout", "pending-chunk");
    cancelReviewRun({ dataDir: emptyDir, runId: rec.runId });
    assert.equal(controller.signal.aborted, false);

    await waitMs(460);
    const snap = readReviewRunsSnapshot({
      dataDir: emptyDir,
      selectedId: "reviewer:does-not-exist",
      isPidAlive: () => false,
    });
    assert.equal(snap.selected, null);
    assert.equal(snap.workers[0].state, "cancelled");

    const alreadyAbortedCtrl = new AbortController();
    const stopImmediate = rec.watchCancel(alreadyAbortedCtrl, 20);
    assert.equal(alreadyAbortedCtrl.signal.aborted, true);
    stopImmediate();

    const healRec = createReviewRunRecorder({
      dataDir: emptyDir,
      role: "plan",
      repoRoot: "/repo",
      headSha: "456",
      chain: [],
      runnerPid: 95002,
    });
    fs.writeFileSync(
      path.join(emptyDir, "review-runs", `${healRec.runId}.cancel`),
      JSON.stringify({ runId: healRec.runId }),
      "utf8",
    );
    const healedSnap = readReviewRunsSnapshot({
      dataDir: emptyDir,
      isPidAlive: () => true,
    });
    const healedWorker = healedSnap.workers.find((w) => w.id === `reviewer:${healRec.runId}`);
    assert.equal(healedWorker.state, "cancelled");
  });
});

describe("workers/review-runs Phase 4 audit regressions", () => {
  it("redacts secrets on read in readReviewRunsSnapshot across outputPreview, reason, events, and attempts", () => {
    const dataDir = makeTempDir();
    const runsDir = path.join(dataDir, "review-runs");
    fs.mkdirSync(runsDir, { recursive: true });
    const secret = "sk-read-path-secret-99887766";
    const runId = "blind-readredact-1";
    const ts = new Date().toISOString();
    fs.writeFileSync(
      path.join(runsDir, `${runId}.json`),
      JSON.stringify({
        version: 1,
        runId,
        role: "blind",
        repoRoot: "/repo",
        headSha: "abc123",
        chain: [{ provider: "claude", model: "opus", effort: "high" }],
        currentStepIndex: 0,
        provider: "claude",
        model: "opus",
        runnerPid: 51234,
        childPid: null,
        state: "issues",
        verdict: "ISSUES",
        reason: `failed with ${secret}`,
        durationMs: 100,
        outputPreview: `preview leaked ${secret}`,
        usage: { inputTokens: 1, outputTokens: 1, cachedReadTokens: 0, totalTokens: 2, estimatedCostUsd: null },
        attempts: [
          {
            stepIndex: 0,
            provider: "claude",
            model: "opus",
            effort: "high",
            status: "failed",
            reason: `attempt error ${secret}`,
            durationMs: 100,
            startedAt: ts,
            finishedAt: ts,
          },
        ],
        events: [
          { seq: 1, ts, type: "stdout", data: `stdout leaked ${secret}` },
          { seq: 2, ts, type: "note", text: `event text leaked ${secret}`, data: { text: `nested ${secret}`, reason: `reason ${secret}` } },
        ],
        eventSeq: 2,
        startedAt: ts,
        updatedAt: ts,
        finishedAt: ts,
      }),
      "utf8",
    );

    const snap = readReviewRunsSnapshot({
      dataDir,
      selectedId: `reviewer:${runId}`,
      isPidAlive: () => false,
      secrets: [secret],
    });

    const serialized = JSON.stringify(snap);
    assert.equal(serialized.includes(secret), false, "readReviewRunsSnapshot must redact secret from all fields");
    assert.ok(snap.workers[0].reason.includes("***"));
    assert.ok(snap.selected.review.outputPreview.includes("***"));
    assert.ok(snap.selected.review.reason.includes("***"));
    assert.ok(snap.selected.review.attempts[0].reason.includes("***"));
    assert.ok(snap.selected.events[0].data.includes("***"));
    assert.ok(snap.selected.events[1].text.includes("***"));
    assert.ok(snap.selected.events[1].data.text.includes("***"));
    assert.ok(snap.selected.events[1].data.reason.includes("***"));
  });

  it("masks token shapes and a known secret that arrives in two pieces, and keeps the rest of the text", () => {
    const dataDir = makeTempDir();
    const secret = "known-stream-secret-554433";
    const recorder = createReviewRunRecorder({ dataDir, role: "blind", secrets: [secret] });
    recorder.pushStream("stderr", "Authorization: Bearer bearer-stream-value-1 end\n");
    recorder.pushStream("stdout", `before ${secret.slice(0, 15)}`);
    recorder.pushStream("stdout", `${secret.slice(15)} after k`);
    recorder.stepFailed(0, null, "failed", 1);
    recorder.pushStream("stdout", `last ${secret.slice(0, 15)}`);
    recorder.finish({ state: "blocked", reason: "failed" });

    const raw = fs.readFileSync(path.join(dataDir, "review-runs", `${recorder.runId}.json`), "utf8");
    assert.equal(raw.includes("bearer-stream"), false);
    assert.equal(raw.includes("known-stream"), false);
    const events = JSON.parse(raw).events;
    const text = (type) => events.filter((event) => event.type === type).map((event) => event.data).join("");
    assert.equal(text("stderr"), "Authorization: Bearer [REDACTED] end\n");
    assert.equal(text("stdout"), "before *** after klast ***");
  });

  it("masks a token in the stream although a known value is in it or starts at its end", () => {
    const token = "ghp_abcd1234567890123456";
    const streamed = (secrets, pieces) => {
      const dataDir = makeTempDir();
      const recorder = createReviewRunRecorder({ dataDir, role: "blind", secrets });
      for (const piece of pieces) recorder.pushStream("stdout", piece);
      recorder.finish({ state: "blocked", reason: "failed" });
      const raw = fs.readFileSync(path.join(dataDir, "review-runs", `${recorder.runId}.json`), "utf8");
      return JSON.parse(raw).events.filter((event) => event.type === "stdout").map((event) => event.data).join("");
    };
    assert.equal(streamed(["abcd"], [`used ${token} and abcd\n`]), "used [REDACTED] and ***\n");
    assert.equal(streamed(["6-known-value"], [`one\nused ${token}`, " end\n"]), "one\nused [REDACTED] end\n");
    assert.equal(streamed(["6-known-value"], [`used ${token}`]), "used [REDACTED]");
    assert.equal(streamed(["34567890-known-value"], ["used ghp_abc12345678901234567890"]), "used [REDACTED]");
    assert.equal(streamed(["first VALUE_PART_9999"], ["password=first VALUE_PART"]), "password=[REDACTED]***");
    assert.equal(streamed(["abcdefghijkl", "efgh"], ["x abcdefgh", "ijkl y\n"]), "x *** y\n");
    assert.equal(streamed(["efghijkl", "efgh"], ["x efgh"]), "x ***");
    assert.equal(streamed(["11AA22", "22BB33", "33CC44"], ["a 11AA22BB33", " end\n"]), "a *** end\n");
    assert.match(streamed(["----"], ["-".repeat(9000), " FAIL\n"]), /\*\*\* FAIL\n$/);
    const [one, two, three, four] = ["one-", "two-", "three-", "four-"].map((part) => part.repeat(700));
    assert.equal(
      streamed([one + two, two + three, three + four], [`${"a".repeat(100)}${one}${two}${three}`, " end\n"]),
      `${"a".repeat(100)}****** end\n`
    );
    const lines = "-----BEGIN KEY-----\nBODY_LINE\n-----END KEY-----";
    assert.equal(streamed([lines], [`err:\n${lines} -`, " done\n"]), "err:\n*** - done\n");
    assert.equal(streamed(["first part;second-part-9"], ["password=first pa", "rt;second-part-9 end\n"]), "password=[REDACTED]*** end\n");
  });

  it("masks every part of a known value that shapes split, and only that", () => {
    const known = "token=aaaa1111 mid=REAL-PART password=bbbb2222";
    assert.equal(redactCliOutput(`got ${known} end`, [known]), "got ***[REDACTED]***[REDACTED] end");
    assert.equal(
      redactCliOutput("failed: secret-value-1234; retrying secret", ["secret-value-1234"]),
      "failed: ***; retrying secret"
    );
    assert.equal(
      redactCliOutput("token=aaaa1111 shared_part_VALUE_9999", ["token=aaaa1111 shared_part", "shared_part_VALUE_9999"]),
      "***[REDACTED]***"
    );
    assert.equal(redactCliOutput("password=first;b", ["first;b"]), "password=[REDACTED]***");
    const atTheLimit = `${"x".repeat(8155)} `;
    assert.equal(
      redactCliOutput(`${atTheLimit}token=aaaa1111 VALUE_TAIL_1234567890`, ["token=aaaa1111 VALUE_TAIL_1234567890"]),
      `${atTheLimit}***[REDACTED]***`
    );
  });

  it("masks token shapes in the answer preview, the verdict and every reason of the record", () => {
    const shaped = "Authorization: Bearer bearer-record-value-1";
    for (const end of [
      (recorder) => recorder.finish({ verdict: "ISSUES", reason: shaped, outputPreview: `Quoted ${shaped}` }),
      (recorder) => recorder.stepFailed(0, null, shaped, 1),
      (recorder) => recorder.handoff(shaped),
      (recorder) => recorder.cancel(shaped),
    ]) {
      const dataDir = makeTempDir();
      const recorder = createReviewRunRecorder({ dataDir, role: "blind" });
      end(recorder);
      const raw = fs.readFileSync(path.join(dataDir, "review-runs", `${recorder.runId}.json`), "utf8");
      assert.match(raw, /Authorization: Bearer \[REDACTED\]/);
      assert.equal(raw.includes("bearer-record"), false, end.toString());
    }
  });

  it("keeps the held end of the output when the review is cancelled", () => {
    const dataDir = makeTempDir();
    const recorder = createReviewRunRecorder({ dataDir, role: "blind", secrets: ["secret-value-1234"] });
    recorder.pushStream("stdout", "line one\nlast sec");
    recorder.cancel("stop");
    const raw = fs.readFileSync(path.join(dataDir, "review-runs", `${recorder.runId}.json`), "utf8");
    const { events } = JSON.parse(raw);
    assert.deepEqual(events.map(({ type, data }) => [type, data]), [
      ["stdout", "line one\n"],
      ["stdout", "last sec"],
      ["cancel", { reason: "stop" }],
    ]);
  });

  it("does not hold back a long line because its end could be the start of a known value", () => {
    const dataDir = makeTempDir();
    const recorder = createReviewRunRecorder({ dataDir, role: "blind", secrets: ["known-value-1"] });
    recorder.pushStream("stdout", `${"x".repeat(9000)}kno`);
    recorder.pushStream("stdout", "wn-value-1 end\n");
    recorder.finish({ state: "blocked", reason: "failed" });
    const raw = fs.readFileSync(path.join(dataDir, "review-runs", `${recorder.runId}.json`), "utf8");
    const events = JSON.parse(raw).events.filter((event) => event.type === "stdout").map((event) => event.data);
    assert.equal(events.length, 2);
    assert.match(events[0], /^x+\.\.\.\[truncated\]$/);
    assert.equal(events[1], "*** end\n");
  });

  it("caps giant pushStream chunks to MAX_REVIEW_EVENT_BYTES with truncation marker and redacts before truncating", async () => {
    const dataDir = makeTempDir();
    const secret = "sk-giant-chunk-secret-554433";
    const recorder = createReviewRunRecorder({
      dataDir,
      role: "blind",
      repoRoot: "/repo",
      headSha: "aaa111",
      chain: [{ provider: "claude", model: "opus", effort: "high" }],
      runnerPid: 62001,
      secrets: [secret],
    });

    assert.equal(workerConstants.MAX_REVIEW_EVENT_BYTES, 4096);
    const giantChunk = `prefix ${secret} ` + "A".repeat(12000) + ` tail ${secret}`;
    recorder.pushStream("stdout", giantChunk);
    recorder.finish({ state: "passed", verdict: "PASS", durationMs: 50 });

    const runFile = path.join(dataDir, "review-runs", `${recorder.runId}.json`);
    const raw = fs.readFileSync(runFile, "utf8");
    assert.equal(raw.includes(secret), false);
    const stored = JSON.parse(raw);
    const stdoutEv = stored.events.find((e) => e.type === "stdout");
    assert.ok(stdoutEv);
    assert.ok(
      Buffer.byteLength(stdoutEv.data, "utf8") <= workerConstants.MAX_REVIEW_EVENT_BYTES,
      `expected event bytes <= ${workerConstants.MAX_REVIEW_EVENT_BYTES}, got ${Buffer.byteLength(stdoutEv.data, "utf8")}`,
    );
    assert.match(stdoutEv.data, /truncated/i);
    assert.ok(stdoutEv.data.startsWith("prefix [REDACTED] A"));
  });

  it("reconciles running attempts to failed on stale-PID and cancelled on .cancel marker in readReviewRunsSnapshot", () => {
    const dataDir = makeTempDir();
    const staleRec = createReviewRunRecorder({
      dataDir,
      role: "blind",
      repoRoot: "/repo",
      headSha: "111",
      chain: [{ provider: "claude", model: "opus", effort: "high" }],
      runnerPid: 99101,
    });
    staleRec.stepStart(0, { provider: "claude", model: "opus", effort: "high" });

    const cancelRec = createReviewRunRecorder({
      dataDir,
      role: "plan",
      repoRoot: "/repo",
      headSha: "222",
      chain: [{ provider: "codex", model: "o3", effort: null }],
      runnerPid: 99102,
    });
    cancelRec.stepStart(0, { provider: "codex", model: "o3", effort: null });
    fs.writeFileSync(
      path.join(dataDir, "review-runs", `${cancelRec.runId}.cancel`),
      JSON.stringify({ runId: cancelRec.runId }),
      "utf8",
    );

    const staleSnap = readReviewRunsSnapshot({
      dataDir,
      selectedId: `reviewer:${staleRec.runId}`,
      isPidAlive: (pid) => pid === 99102,
    });
    assert.equal(staleSnap.selected.worker.state, "blocked");
    assert.equal(staleSnap.selected.review.attempts[0].status, "failed");
    assert.ok(staleSnap.selected.review.attempts[0].finishedAt);

    const cancelSnap = readReviewRunsSnapshot({
      dataDir,
      selectedId: `reviewer:${cancelRec.runId}`,
      isPidAlive: (pid) => pid === 99102,
    });
    assert.equal(cancelSnap.selected.worker.state, "cancelled");
    assert.equal(cancelSnap.selected.review.attempts[0].status, "cancelled");
    assert.ok(cancelSnap.selected.review.attempts[0].finishedAt);

    removeOldReviewRuns(dataDir, { isPidAlive: (pid) => pid === 99102 });
    const saved = (rec) =>
      JSON.parse(fs.readFileSync(path.join(dataDir, "review-runs", `${rec.runId}.json`), "utf8")).state;
    assert.equal(saved(staleRec), "blocked");
    assert.equal(saved(cancelRec), "cancelled");
  });

  it("ignores recorder.cancel() after recorder.finish() without overwriting completed run or writing .cancel", () => {
    const dataDir = makeTempDir();
    const rec = createReviewRunRecorder({
      dataDir,
      role: "blind",
      repoRoot: "/repo",
      headSha: "333",
      chain: [{ provider: "claude", model: "opus", effort: "high" }],
      runnerPid: 99103,
    });
    rec.stepStart(0, { provider: "claude", model: "opus", effort: "high" });
    rec.finish({ state: "passed", verdict: "PASS", outputPreview: "all clean", durationMs: 42 });

    rec.cancel("late cancel after finish");

    const runFile = path.join(dataDir, "review-runs", `${rec.runId}.json`);
    const cancelFile = path.join(dataDir, "review-runs", `${rec.runId}.cancel`);
    assert.equal(fs.existsSync(cancelFile), false, "cancel() after finish() must not write .cancel");
    const stored = JSON.parse(fs.readFileSync(runFile, "utf8"));
    assert.equal(stored.state, "passed");
    assert.equal(stored.verdict, "PASS");
    assert.equal(stored.attempts[0].status, "passed");
  });

  it("aborts watchCancel on SIGTERM/SIGINT and removes process listeners cleanly without leaks", () => {
    const dataDir = makeTempDir();
    const rec = createReviewRunRecorder({
      dataDir,
      role: "plan",
      repoRoot: "/repo",
      headSha: "444",
      chain: [],
      runnerPid: 99104,
    });

    const beforeTerm = process.listenerCount("SIGTERM");
    const beforeInt = process.listenerCount("SIGINT");

    const ctrl1 = new AbortController();
    const stop1 = rec.watchCancel(ctrl1, 50);
    assert.equal(process.listenerCount("SIGTERM"), beforeTerm + 1);
    assert.equal(process.listenerCount("SIGINT"), beforeInt + 1);

    stop1();
    assert.equal(process.listenerCount("SIGTERM"), beforeTerm);
    assert.equal(process.listenerCount("SIGINT"), beforeInt);

    const ctrl2 = new AbortController();
    const stop2 = rec.watchCancel(ctrl2, 50);
    assert.equal(process.listenerCount("SIGTERM"), beforeTerm + 1);
    assert.equal(process.listenerCount("SIGINT"), beforeInt + 1);

    process.emit("SIGTERM", "SIGTERM");
    assert.equal(ctrl2.signal.aborted, true);
    assert.equal(process.listenerCount("SIGTERM"), beforeTerm);
    assert.equal(process.listenerCount("SIGINT"), beforeInt);
    stop2();

    const ctrl3 = new AbortController();
    const stop3 = rec.watchCancel(ctrl3, 50);
    process.emit("SIGINT", "SIGINT");
    assert.equal(ctrl3.signal.aborted, true);
    assert.equal(process.listenerCount("SIGTERM"), beforeTerm);
    assert.equal(process.listenerCount("SIGINT"), beforeInt);
    stop3();

    const ctrl4 = new AbortController();
    const stop4 = rec.watchCancel(ctrl4, 50);
    ctrl4.abort();
    assert.equal(process.listenerCount("SIGTERM"), beforeTerm);
    assert.equal(process.listenerCount("SIGINT"), beforeInt);
    stop4();
  });
});

describe("workers/review-runs keeps the result of a review that finishes during a read or a cancel", () => {
  function startRun(dataDir) {
    const recorder = createReviewRunRecorder({
      dataDir,
      role: "blind",
      repoRoot: "/repo",
      headSha: "555",
      chain: [{ provider: "claude", model: "opus", effort: "high" }],
      runnerPid: 99201,
    });
    recorder.stepStart(0, { provider: "claude", model: "opus", effort: "high" });
    return {
      recorder,
      runFile: path.join(dataDir, "review-runs", `${recorder.runId}.json`),
      cancelFile: path.join(dataDir, "review-runs", `${recorder.runId}.cancel`),
    };
  }

  function cancelWhile(dataDir, { recorder, cancelFile }, afterCancelFile) {
    const origRename = fs.renameSync;
    fs.renameSync = (from, to) => {
      origRename(from, to);
      if (to === cancelFile) {
        fs.renameSync = origRename;
        afterCancelFile();
      }
    };
    let error = null;
    try {
      cancelReviewRun({ dataDir, runId: recorder.runId });
    } catch (err) {
      error = err;
    } finally {
      fs.renameSync = origRename;
    }
    return error;
  }

  it("shows the verdict written just before the runner exited and leaves the file unchanged", () => {
    const dataDir = makeTempDir();
    const secret = "sk-late-verdict-secret-1122";
    const { recorder, runFile } = startRun(dataDir);
    let finalText = null;

    const snap = readReviewRunsSnapshot({
      dataDir,
      selectedId: `reviewer:${recorder.runId}`,
      secrets: [secret],
      isPidAlive: () => {
        if (finalText === null) {
          recorder.finish({ state: "passed", verdict: "PASS", reason: `clean ${secret}`, durationMs: 42 });
          finalText = fs.readFileSync(runFile, "utf8");
        }
        return false;
      },
    });

    assert.equal(snap.workers[0].state, "passed");
    assert.equal(snap.workers[0].verdict, "PASS");
    assert.equal(snap.selected.review.attempts[0].status, "passed");
    assert.equal(JSON.stringify(snap).includes(secret), false);
    assert.equal(fs.readFileSync(runFile, "utf8"), finalText);
  });

  it("shows the verdict of a run that finished just before its cancel file was seen", () => {
    const dataDir = makeTempDir();
    const { recorder, runFile, cancelFile } = startRun(dataDir);
    const origExists = fs.existsSync;
    let finalText = null;
    fs.existsSync = (target) => {
      if (target === cancelFile) {
        fs.existsSync = origExists;
        recorder.finish({ state: "issues", verdict: "ISSUES", durationMs: 42 });
        finalText = fs.readFileSync(runFile, "utf8");
        fs.writeFileSync(cancelFile, "{}", "utf8");
      }
      return origExists(target);
    };

    let snap;
    try {
      snap = readReviewRunsSnapshot({ dataDir, isPidAlive: () => true });
    } finally {
      fs.existsSync = origExists;
    }

    assert.equal(snap.workers[0].state, "issues");
    assert.equal(snap.workers[0].verdict, "ISSUES");
    assert.equal(fs.readFileSync(runFile, "utf8"), finalText);
  });

  it("does not recreate a record that was removed during the read", () => {
    const dataDir = makeTempDir();
    const { runFile } = startRun(dataDir);

    const snap = readReviewRunsSnapshot({
      dataDir,
      isPidAlive: () => {
        fs.rmSync(runFile, { force: true });
        return false;
      },
    });

    assert.deepEqual(snap.workers, []);
    assert.equal(fs.existsSync(runFile), false);
  });

  it("the clean-up keeps a verdict written just before the runner exited and does not recreate a removed record", () => {
    const dataDir = makeTempDir();
    const finished = startRun(dataDir);
    let finalText = null;
    removeOldReviewRuns(dataDir, {
      isPidAlive: () => {
        if (finalText === null) {
          finished.recorder.finish({ state: "passed", verdict: "PASS", durationMs: 42 });
          finalText = fs.readFileSync(finished.runFile, "utf8");
        }
        return false;
      },
    });
    assert.equal(JSON.parse(finalText).state, "passed");
    assert.equal(fs.readFileSync(finished.runFile, "utf8"), finalText);

    const removed = startRun(dataDir);
    let looked = false;
    removeOldReviewRuns(dataDir, {
      isPidAlive: () => {
        looked = true;
        fs.rmSync(removed.runFile, { force: true });
        return false;
      },
    });
    assert.equal(looked, true);
    assert.equal(fs.existsSync(removed.runFile), false);
  });

  it("throws conflict, keeps the verdict and removes the cancel file when the review finishes during the cancel", () => {
    const dataDir = makeTempDir();
    const run = startRun(dataDir);
    const running = JSON.parse(fs.readFileSync(run.runFile, "utf8"));
    const finalText = `${JSON.stringify({ ...running, state: "passed", verdict: "PASS" })}\n`;

    const error = cancelWhile(dataDir, run, () => fs.writeFileSync(run.runFile, finalText, "utf8"));

    assert.equal(fs.readFileSync(run.runFile, "utf8"), finalText);
    assert.ok(error instanceof WorkerError);
    assert.equal(error.kind, "conflict");
    assert.match(error.message, /state: passed/);
    assert.equal(fs.existsSync(run.cancelFile), false);
  });

  it("completes the cancel when the clean-up already applied the cancel file", () => {
    const dataDir = makeTempDir();
    const run = startRun(dataDir);

    const error = cancelWhile(dataDir, run, () =>
      removeOldReviewRuns(dataDir, { isPidAlive: () => true }),
    );

    assert.equal(error, null);
    assert.equal(JSON.parse(fs.readFileSync(run.runFile, "utf8")).state, "cancelled");
    assert.equal(fs.existsSync(run.cancelFile), true);
  });
});

describe("workers/review-runs cancels through the cancel file only", () => {
  async function endChild(child) {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, "exit");
    child.kill("SIGKILL");
    await exited;
  }

  it("keeps a process that is not a runner alive when its number is in the run file", async (t) => {
    const dataDir = makeTempDir();
    const bystander = spawn(
      process.execPath,
      ["-e", 'process.on("message", (text) => process.send(text)); process.send("ready");'],
      { stdio: ["ignore", "ignore", "ignore", "ipc"], windowsHide: true },
    );
    t.after(() => endChild(bystander));
    const ended = once(bystander, "exit").then(([code, signal]) => `ended: ${code} ${signal}`);
    const nextMessage = () => Promise.race([once(bystander, "message").then(([text]) => text), ended]);
    assert.equal(await nextMessage(), "ready");
    const recorder = createReviewRunRecorder({ dataDir, role: "blind", runnerPid: bystander.pid });

    const result = cancelReviewRun({ dataDir, runId: recorder.runId });

    const answer = nextMessage();
    bystander.send("still here", () => {});
    assert.equal(await answer, "still here");
    assert.deepEqual(result, {
      runId: recorder.runId,
      id: `reviewer:${recorder.runId}`,
      state: "cancelled",
      reason: "cancelled from Ignis Workers UI",
      runnerPid: bystander.pid,
    });
    const stored = JSON.parse(fs.readFileSync(path.join(dataDir, "review-runs", `${recorder.runId}.json`), "utf8"));
    assert.equal(stored.state, "cancelled");
    assert.equal(fs.existsSync(path.join(dataDir, "review-runs", `${recorder.runId}.cancel`)), true);
  });

  const waysToEnd = [
    ["a cancel", {}, ({ dataDir, runId }) => cancelReviewRun({ dataDir, runId })],
    [
      "a real SIGTERM",
      { skip: process.platform === "win32" && "SIGTERM semantics are POSIX-only" },
      ({ runner }) => runner.kill("SIGTERM"),
    ],
  ];
  for (const [way, options, endRun] of waysToEnd) {
    it(`${way} ends a real runner with a hanging CLI, its child and its temp folder, and leaves the record cancelled`, options, async (t) => {
      const iso = isolatedEnv();
      const connections = [];
      let runner = null;
      const server = net.createServer((socket) => {
        const connection = { socket, text: "", closed: false };
        connections.push(connection);
        socket.setEncoding("utf8");
        socket.on("data", (chunk) => (connection.text += chunk));
        socket.on("error", () => {});
        socket.on("close", () => (connection.closed = true));
      });
      t.after(async () => {
        if (runner) await endChild(runner);
        for (const { socket } of connections) socket.destroy();
        server.close();
        iso.cleanup();
      });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");

      const shim = path.join(iso.dirs.root, "hanging-claude.mjs");
      fs.writeFileSync(
        shim,
        `import net from "node:net";
for await (const _chunk of process.stdin) {}
const socket = net.connect(${server.address().port}, "127.0.0.1");
socket.on("error", () => {});
socket.on("close", () => process.exit(1));
socket.write(process.argv[process.argv.indexOf("--mcp-config") + 1] + "\\n");
`,
        "utf8",
      );
      const planPath = path.join(iso.dirs.root, "plan.md");
      fs.writeFileSync(planPath, "# Plan\n", "utf8");
      writeOnboardingState(iso.dirs.brokerData, {
        planReview: { strategy: "chain", fallbackChain: [{ provider: "claude", model: "opus", effort: "medium" }] },
      });
      runner = spawn(process.execPath, [PLAN_RUNNER, "--plan", planPath, "--cwd", iso.dirs.root, "--json"], {
        env: {
          ...iso.env,
          TMP: iso.dirs.root,
          TEMP: iso.dirs.root,
          TMPDIR: iso.dirs.root,
          IGNIS_CLAUDE_CMD: shim,
        },
        stdio: "ignore",
        windowsHide: true,
      });

      await waitUntil("the stand-in CLI to report its config file", () => connections[0]?.text.endsWith("\n"));
      const cliTempDir = path.dirname(connections[0].text.trim());
      assert.equal(fs.existsSync(cliTempDir), true);
      assert.equal(fs.realpathSync(path.dirname(cliTempDir)), fs.realpathSync(iso.dirs.root));
      const runsDir = path.join(iso.dirs.brokerData, "review-runs");
      const [runFile] = fs.readdirSync(runsDir).filter((entry) => entry.endsWith(".json"));

      endRun({ runner, dataDir: iso.dirs.brokerData, runId: path.basename(runFile, ".json") });

      await waitUntil("the runner to end", () => runner.exitCode !== null || runner.signalCode !== null, 10_000);
      await waitUntil("the child of the runner to end", () => connections[0].closed, 5_000);
      assert.equal(runner.exitCode, 0);
      assert.equal(connections.length, 1);
      assert.equal(fs.existsSync(cliTempDir), false);
      assert.equal(JSON.parse(fs.readFileSync(path.join(runsDir, runFile), "utf8")).state, "cancelled");
    });
  }
});
