import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { pluginScript } from "../scripts/lib/common.mjs";
import { BoardAggregator } from "../scripts/workers/board-aggregator.mjs";
import { MAX_SNAPSHOT_BYTES, WorkerError } from "../scripts/workers/constants.mjs";
import { handleWorkerToolCall } from "../scripts/workers/mcp-tools.mjs";
import { createReviewRunRecorder } from "../scripts/workers/review-runs.mjs";
import { mk, removeTree } from "./helpers.mjs";
import { FAKE_CLAUDE, recordPath, withIsolatedEnv, writeConfig } from "./helpers/claude-setup.mjs";

function makeTempDir(prefix = "ignis-board-agg-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
}

function writeJsonl(filePath, records) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const content = records.map((r) => JSON.stringify(r)).join("\n") + "\n";
  fs.writeFileSync(filePath, content, "utf8");
}

function createFakeNativeSwarm(brainDir, swarmId, {
  title = "Demo Swarm",
  members = {},
  boardMessages = [],
  transcripts = {},
} = {}) {
  const swarmDir = path.join(brainDir, swarmId, ".system_generated", "swarm");
  writeJson(path.join(swarmDir, "swarm.json"), {
    id: swarmId,
    title,
    created_at: "2026-12-10T10:00:00Z",
  });
  writeJson(path.join(swarmDir, "members.json"), {
    title,
    members,
  });
  writeJson(path.join(swarmDir, "plan.json"), {
    goal: { title: `Goal for ${title}` },
    tasks: {
      w1: "Implement backend slice",
      coordinator: "Coordinate wave",
    },
    threads: [{ id: "t1", title: "Wave 1", tasks: ["w1"] }],
  });
  if (boardMessages.length > 0) {
    writeJsonl(path.join(swarmDir, "board.jsonl"), boardMessages);
  }
  for (const [convId, entries] of Object.entries(transcripts)) {
    writeJsonl(
      path.join(brainDir, convId, ".system_generated", "logs", "transcript.jsonl"),
      entries,
    );
  }
}

function createFakeWorkerPool({
  workers = [],
  eventsById = {},
  diffById = {},
  gateway = {
    running: true,
    requests: 3,
    reasoningCacheHits: 1,
    reasoningCacheMisses: 0,
  },
  throwConfigOnSnapshot = false,
} = {}) {
  const calls = { snapshot: [], cancel: [], stop: [], send: [] };
  return {
    calls,
    async snapshot({ selectedId = null } = {}) {
      calls.snapshot.push({ selectedId });
      if (throwConfigOnSnapshot) {
        throw new WorkerError("config", "DEEPSEEK_API_KEY not configured");
      }
      let resolvedId = null;
      if (selectedId !== null && selectedId !== undefined) {
        if (workers.some((w) => w.id === selectedId)) {
          resolvedId = selectedId;
        }
      } else if (workers.length > 0) {
        resolvedId = workers[0].id;
      }
      const selected =
        resolvedId !== null
          ? {
              id: resolvedId,
              events: eventsById[resolvedId] ?? [],
              diff: diffById[resolvedId] ?? null,
            }
          : null;
      let active = 0;
      let working = 0;
      let waiting = 0;
      let inputTokens = 0;
      let cachedReadTokens = 0;
      let outputTokens = 0;
      let totalTokens = 0;
      let estimatedCostUsd = 0;
      for (const w of workers) {
        if (["starting", "working", "waiting"].includes(w.state)) active += 1;
        if (w.state === "working") working += 1;
        if (w.state === "waiting") waiting += 1;
        inputTokens += w.usage?.inputTokens ?? 0;
        cachedReadTokens += w.usage?.cachedReadTokens ?? 0;
        outputTokens += w.usage?.outputTokens ?? 0;
        totalTokens += w.usage?.totalTokens ?? 0;
        estimatedCostUsd += w.usage?.estimatedCostUsd ?? 0;
      }
      return {
        version: 1,
        generatedAt: "2026-12-10T12:00:00.000Z",
        gateway,
        totals: {
          active,
          working,
          waiting,
          inputTokens,
          cachedReadTokens,
          outputTokens,
          totalTokens,
          estimatedCostUsd: Math.round(estimatedCostUsd * 1_000_000) / 1_000_000,
        },
        selectedId: resolvedId,
        workers: workers.map((w) => ({ ...w, usage: { ...w.usage } })),
        selected,
      };
    },
    async cancel({ id }) {
      calls.cancel.push({ id });
      return { id, state: "waiting" };
    },
    async stop({ id, removeWorktree }) {
      calls.stop.push({ id, removeWorktree });
      const target = workers.find((w) => w.id === id);
      if (target) target.state = "stopped";
      return { id, state: "stopped", worktreeRemoved: Boolean(removeWorktree) };
    },
    async send({ id, message, wait }) {
      calls.send.push({ id, message, wait });
      const target = workers.find((w) => w.id === id);
      if (target) target.state = "working";
      return { id, state: "working" };
    },
  };
}

describe("BoardAggregator", () => {
  it("merges DeepSeek, Native /swarm, and Reviewer sources with no cost for a native member or a review on a subscription, and a bounded payload", async (t) => {
    const tmp = makeTempDir();
    t.after(() => removeTree(tmp));
    const home = path.join(tmp, "broker-home");
    const dataDir = path.join(tmp, "broker-data");
    const brainDir = path.join(tmp, "brain");
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(brainDir, { recursive: true });

    const dsPool = createFakeWorkerPool({
      workers: [
        {
          id: "ds-1",
          model: "deepseek-flash",
          state: "waiting",
          isolation: "worktree",
          permissionMode: "accept-edits",
          cwd: "/repo/wt/ds-1",
          repoRoot: "/repo",
          startedAt: "2026-12-10T11:00:00.000Z",
          updatedAt: "2026-12-10T11:05:00.000Z",
          turns: 2,
          filesChanged: 1,
          usage: {
            inputTokens: 10000,
            cachedReadTokens: 2000,
            outputTokens: 1500,
            totalTokens: 11500,
            estimatedCostUsd: 0.0042,
          },
          lastError: null,
          lastResponsePreview: "DeepSeek done",
        },
      ],
      eventsById: {
        "ds-1": [{ seq: 1, ts: "2026-12-10T11:05:00.000Z", type: "info", data: { ok: true } }],
      },
    });

    createFakeNativeSwarm(brainDir, "swarm-alpha", {
      title: "Alpha Swarm",
      members: {
        coordinator: {
          role: "coordinator",
          model: "claude-opus-4",
          phase: "WAITING",
          conversation_id: "conv-coord",
        },
        w1: {
          role: "worker",
          model: "gemini-2.5-pro",
          phase: "WORKING",
          conversation_id: "conv-w1",
        },
      },
      boardMessages: [
        { seq: 1, agent: "coordinator", text: "@w1 start slice", time: "2026-12-10 11:01:00" },
        { seq: 2, agent: "w1", text: "working on slice", time: "2026-12-10 11:02:00" },
      ],
      transcripts: {
        "conv-coord": [
          {
            type: "PLANNER_RESPONSE",
            usage: { input_tokens: 5000, output_tokens: 1000, cache_read_tokens: 500 },
          },
        ],
        "conv-w1": [
          {
            type: "PLANNER_RESPONSE",
            usage: { input_tokens: 8000, output_tokens: 2000, cache_read_tokens: 1000 },
          },
        ],
      },
    });

    const rec = createReviewRunRecorder({
      dataDir,
      role: "blind",
      repoRoot: "/repo",
      chain: [{ provider: "claude", model: "claude-sonnet-4-6", effort: "high" }],
      runnerPid: process.pid,
    });
    rec.stepStart(0, { provider: "claude", model: "claude-sonnet-4-6", effort: "high" });
    rec.pushStream("stdout", "checking diff...");

    const aggregator = new BoardAggregator({
      workerPool: dsPool,
      home,
      dataDir,
      brainDir,
      env: {},
    });

    const snap = await aggregator.snapshot({});
    assert.equal(snap.version, 1);
    assert.equal(snap.sourceFilter, "all");
    assert.equal(snap.workers.length, 4);
    assert.equal(snap.gateway.running, true);
    assert.ok(snap.swarm && snap.swarm.id === "swarm-alpha");

    const dsItem = snap.workers.find((w) => w.id === "ds-1");
    const coordItem = snap.workers.find((w) => w.id === "native:coordinator");
    const w1Item = snap.workers.find((w) => w.id === "native:w1");
    const revItem = snap.workers.find((w) => w.id === `reviewer:${rec.runId}`);

    assert.ok(dsItem && coordItem && w1Item && revItem);
    assert.equal(dsItem.source, "deepseek");
    assert.deepEqual(dsItem.capabilities, {
      send: true,
      cancel: false,
      stop: true,
      applyDiff: true,
      openFiles: true,
    });
    assert.equal(dsItem.usage.estimatedCostUsd, 0.0042);

    assert.equal(coordItem.source, "native");
    assert.equal(coordItem.usage.totalTokens, 6500);
    assert.equal(coordItem.usage.estimatedCostUsd, null);
    assert.equal(coordItem.capabilities.send, false);
    assert.equal(coordItem.capabilities.cancel, false);
    assert.equal(coordItem.capabilities.stop, false);

    assert.equal(w1Item.source, "native");
    assert.equal(w1Item.usage.totalTokens, 11000);
    assert.equal(w1Item.usage.estimatedCostUsd, null);

    assert.equal(revItem.source, "reviewer");
    assert.equal(revItem.state, "running");
    assert.equal(revItem.usage.estimatedCostUsd, null);
    assert.deepEqual(revItem.capabilities, {
      send: false,
      cancel: true,
      stop: false,
      applyDiff: false,
      openFiles: false,
    });

    assert.equal(snap.totals.active, 1);
    assert.equal(snap.totals.working, 0);
    assert.equal(snap.totals.waiting, 1);
    assert.equal(snap.totals.totalTokens, 11500);
    assert.equal(snap.totals.cachedReadTokens, 2000);
    assert.equal(snap.totals.estimatedCostUsd, 0.0042);

    assert.equal(snap.totals.allActive, 4);
    assert.equal(snap.totals.allWorking, 2);
    assert.equal(snap.totals.allWaiting, 2);
    assert.deepEqual(snap.totals.bySource, { deepseek: 1, native: 2, reviewer: 1 });

    assert.equal(snap.selectedId, "ds-1");
    assert.ok(snap.selected);
    assert.equal(snap.selected.worker.id, "ds-1");
    assert.equal(snap.selected.events.length, 1);

    const serializedBytes = Buffer.byteLength(JSON.stringify(snap), "utf8");
    assert.ok(serializedBytes <= MAX_SNAPSHOT_BYTES);
  });

  it("passes through empty DeepSeek slice when DeepSeek is disabled or key is unset", async (t) => {
    const tmp = makeTempDir();
    t.after(() => removeTree(tmp));
    const home = path.join(tmp, "broker-home");
    const dataDir = path.join(tmp, "broker-data");
    const brainDir = path.join(tmp, "brain");
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(brainDir, { recursive: true });

    createFakeNativeSwarm(brainDir, "swarm-beta", {
      title: "Beta Swarm",
      members: {
        w1: { role: "worker", model: "claude-sonnet-4", phase: "WORKING" },
      },
      boardMessages: [{ seq: 1, agent: "w1", text: "running", time: "2026-12-10 11:00:00" }],
    });

    const rec = createReviewRunRecorder({
      dataDir,
      role: "plan",
      chain: [{ provider: "claude", model: "claude-opus-4-6", effort: "high" }],
      runnerPid: process.pid,
    });

    const disabledPool = createFakeWorkerPool({ throwConfigOnSnapshot: true });
    const aggregator = new BoardAggregator({
      workerPool: disabledPool,
      home,
      dataDir,
      brainDir,
      env: { DEEPSEEK_API_KEY: "" },
    });

    const snap = await aggregator.snapshot({});
    assert.equal(snap.version, 1);
    assert.deepEqual(snap.gateway, {
      running: false,
      requests: 0,
      reasoningCacheHits: 0,
      reasoningCacheMisses: 0,
    });
    assert.equal(snap.totals.active, 0);
    assert.equal(snap.totals.estimatedCostUsd, 0);
    assert.equal(snap.totals.allActive, 2);
    assert.deepEqual(snap.totals.bySource, { deepseek: 0, native: 1, reviewer: 1 });
    assert.equal(snap.selectedId, "native:w1");
    assert.equal(snap.selected.worker.id, "native:w1");
    assert.equal(snap.selected.events.length, 1);
    assert.ok(snap.workers.some((w) => w.id === `reviewer:${rec.runId}`));
  });

  it("selects first active item when selectedId is omitted or missing, falls back to workers[0], and keeps full workers list under sourceFilter", async (t) => {
    const tmp = makeTempDir();
    t.after(() => removeTree(tmp));
    const home = path.join(tmp, "broker-home");
    const dataDir = path.join(tmp, "broker-data");
    const brainDir = path.join(tmp, "brain");
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(brainDir, { recursive: true });

    const dsPool = createFakeWorkerPool({
      workers: [
        {
          id: "ds-stopped",
          model: "deepseek-flash",
          state: "stopped",
          isolation: "worktree",
          permissionMode: "accept-edits",
          cwd: "/repo/wt/ds-stopped",
          repoRoot: "/repo",
          usage: { inputTokens: 0, cachedReadTokens: 0, outputTokens: 0, totalTokens: 0, estimatedCostUsd: 0 },
        },
      ],
    });

    const rec = createReviewRunRecorder({
      dataDir,
      role: "acceptance",
      chain: [{ provider: "codex", model: "gpt-5.4", effort: "high" }],
      runnerPid: process.pid,
    });
    rec.stepStart(0, { provider: "codex", model: "gpt-5.4", effort: "high" });

    const aggregator = new BoardAggregator({
      workerPool: dsPool,
      home,
      dataDir,
      brainDir,
      env: {},
    });

    const activePick = await aggregator.snapshot({ selectedId: "w-missing", sourceFilter: "reviewer" });
    assert.equal(activePick.sourceFilter, "reviewer");
    assert.equal(activePick.workers.length, 2);
    assert.equal(activePick.selectedId, `reviewer:${rec.runId}`);
    assert.equal(activePick.selected.worker.id, `reviewer:${rec.runId}`);
    assert.equal(activePick.selected.review.runId, rec.runId);

    rec.finish({ verdict: "PASS", outputPreview: "all clear" });
    const fallbackPick = await aggregator.snapshot({});
    assert.equal(fallbackPick.selectedId, "ds-stopped");
    assert.equal(fallbackPick.selected.worker.id, "ds-stopped");

    await assert.rejects(
      () => aggregator.snapshot({ sourceFilter: "bogus" }),
      (err) => err instanceof WorkerError && err.kind === "validation",
    );
  });

  it("redacts broker .env secrets in native swarm output and bounds oversized snapshots to MAX_SNAPSHOT_BYTES", async (t) => {
    const tmp = makeTempDir();
    t.after(() => removeTree(tmp));
    const home = path.join(tmp, "broker-home");
    const dataDir = path.join(tmp, "broker-data");
    const brainDir = path.join(tmp, "brain");
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(brainDir, { recursive: true });

    const secretToken = "sk-broker-secret-token-987654321";
    fs.writeFileSync(path.join(home, ".env"), `MY_API_TOKEN="${secretToken}"\n`, "utf8");

    const hugeMessages = [];
    for (let i = 1; i <= 90; i += 1) {
      hugeMessages.push({
        seq: i,
        agent: "w1",
        text: `msg-${i} leaked=${secretToken} ${"x".repeat(8000)}`,
        time: "2026-12-10 11:00:00",
      });
    }

    createFakeNativeSwarm(brainDir, "swarm-big", {
      title: `Swarm ${secretToken}`,
      members: {
        w1: { role: "worker", model: "gemini-2.5-pro", phase: "WORKING" },
      },
      boardMessages: hugeMessages,
    });

    const aggregator = new BoardAggregator({
      workerPool: null,
      home,
      dataDir,
      brainDir,
      env: {},
    });

    const snap = await aggregator.snapshot({ selectedId: "native:w1" });
    const serialized = JSON.stringify(snap);
    assert.equal(serialized.includes(secretToken), false);
    assert.ok(snap.swarm.title.includes("***"));
    assert.ok(Buffer.byteLength(serialized, "utf8") <= MAX_SNAPSHOT_BYTES);
  });

  it("keeps the cost of a review, never that of a native member, and leaves both out of the totals", async () => {
    const dsPool = createFakeWorkerPool({ workers: [] });
    const aggregator = new BoardAggregator({
      workerPool: dsPool,
      home: os.tmpdir(),
      dataDir: os.tmpdir(),
      readNativeSwarm: () => ({
        swarm: null,
        workers: [
          {
            id: "native:w1",
            displayName: "w1",
            source: "native",
            state: "working",
            usage: { inputTokens: 100, outputTokens: 50, cachedReadTokens: 0, totalTokens: 150, estimatedCostUsd: 99.99 },
            capabilities: { send: false, cancel: false, stop: false, applyDiff: false, openFiles: false },
          },
        ],
        selected: null,
      }),
      readReviewRuns: () => ({
        workers: [
          {
            id: "reviewer:blind-1",
            displayName: "blind-edge-hunter",
            source: "reviewer",
            state: "running",
            usage: { inputTokens: 200, outputTokens: 80, cachedReadTokens: 0, totalTokens: 280, estimatedCostUsd: 42.5, costIncomplete: true },
            capabilities: { send: false, cancel: true, stop: false, applyDiff: false, openFiles: false },
          },
        ],
        selected: null,
      }),
    });

    const snap = await aggregator.snapshot({});
    assert.deepEqual([snap.totals.totalTokens, snap.totals.estimatedCostUsd, snap.totals.costIncomplete], [0, 0, false]);
    const [native, reviewer] = snap.workers;
    assert.equal(native.usage.estimatedCostUsd, null);
    assert.deepEqual([reviewer.usage.estimatedCostUsd, reviewer.usage.costIncomplete], [42.5, true]);
  });

  for (const usage of [undefined, { estimatedCostUsd: -1 }, { estimatedCostUsd: Number.NaN }, { estimatedCostUsd: "1" }]) {
    it(`gives a review no cost for ${usage ? `the cost ${JSON.stringify(String(usage.estimatedCostUsd))}` : "a missing usage"}`, async () => {
      const snap = await new BoardAggregator({
        home: os.tmpdir(),
        dataDir: os.tmpdir(),
        env: {},
        readNativeSwarm: () => ({ workers: [] }),
        readReviewRuns: () => ({ workers: [{ id: "reviewer:r1", state: "passed", usage }] }),
      }).snapshot({});
      const { estimatedCostUsd, costIncomplete } = snap.workers[0].usage;
      assert.deepEqual([estimatedCostUsd, costIncomplete], [null, false]);
    });
  }
});

describe("BoardAggregator worker costs", () => {
  const boardOf = (...usages) =>
    boardOfWorkers(usages.map((usage, n) => ({ id: `w${n}`, state: "waiting", usage: { totalTokens: 10, ...usage } })));

  const boardOfWorkers = (workers) =>
    new BoardAggregator({
      workerPool: createFakeWorkerPool({ workers }),
      home: os.tmpdir(),
      dataDir: os.tmpdir(),
      env: {},
      readNativeSwarm: () => ({ workers: [{ id: "native:n1", state: "working" }] }),
      readReviewRuns: () => ({ workers: [{ id: "reviewer:r1", state: "running" }] }),
    }).snapshot({});

  for (const [label, costs, total, costIncomplete] of [
    ["0 and complete without workers", [], 0, false],
    ["the sum when every cost is known", [0.25, 0.5], 0.75, false],
    ["the known sum and incomplete when one is unknown", [0.25, null], 0.25, true],
    ["null and incomplete when none is known", [null, null], null, true],
  ]) {
    it(`totals are ${label}`, async () => {
      const { totals, workers } = await boardOf(...costs.map((estimatedCostUsd) => ({ estimatedCostUsd, costIncomplete: false })));
      assert.deepEqual([totals.estimatedCostUsd, totals.costIncomplete], [total, costIncomplete]);
      assert.deepEqual(workers.slice(0, costs.length).map((w) => w.usage.estimatedCostUsd), costs);
    });
  }

  it("keeps the mark of a worker with a request without usage, and marks the totals", async () => {
    const { totals, workers } = await boardOf(
      { estimatedCostUsd: 0.25, costIncomplete: true },
      { estimatedCostUsd: 0.5, costIncomplete: false },
    );
    assert.deepEqual([totals.estimatedCostUsd, totals.costIncomplete], [0.75, true]);
    assert.deepEqual(workers.slice(0, 2).map((w) => w.usage.costIncomplete), [true, false]);
  });

  const workerOf = (id, billing, estimatedCostUsd, costIncomplete = false) => ({
    id,
    state: "waiting",
    ...(billing ? { billing } : {}),
    usage: { totalTokens: 10, estimatedCostUsd, costIncomplete },
  });

  for (const [label, workers, total, costIncomplete] of [
    ["exactly the paid cost beside a plan worker", [workerOf("w0", "plan", null), workerOf("w1", "key", 0.25)], 0.25, false],
    ["null and complete with only plan workers", [workerOf("w0", "plan", null), workerOf("w1", "plan", null)], null, false],
    ["incomplete when the paid one beside a plan worker is", [workerOf("w0", "plan", null), workerOf("w1", "key", 0.25, true)], 0.25, true],
    ["null and incomplete when the paid one beside a plan worker has no known cost", [workerOf("w0", "plan", null), workerOf("w1", "key", null)], null, true],
    ["those of paid workers when an older broker names no billing", [workerOf("w0", null, 0.25), workerOf("w1", null, null)], 0.25, true],
  ]) {
    it(`totals are ${label}`, async () => {
      const { totals } = await boardOfWorkers(workers);
      assert.deepEqual([totals.estimatedCostUsd, totals.costIncomplete, totals.totalTokens], [total, costIncomplete, 20]);
    });
  }

  it("names the provider of a plan worker, and passes on its billing and its quota", async () => {
    const planQuota = { windows: [{ name: "five_hour", used: 0.42, resetsAt: "2026-01-05T15:00:00.000Z" }], extraUsage: false };
    const { workers } = await boardOfWorkers([{ ...workerOf("w0", "plan", null), provider: "claude-code", planQuota }]);
    const [worker] = workers;
    assert.deepEqual([worker.source, worker.providerLabel, worker.billing], ["deepseek", "Claude Code (your plan)", "plan"]);
    assert.deepEqual(worker.planQuota, planQuota);
  });
});

describe("BoardAggregator worker setup", () => {
  const KEYS = { deepseek: "DEEPSEEK_API_KEY", openrouter: "OPENROUTER_API_KEY", commandcode: "COMMANDCODE_API_KEY" };
  const secret = "setup-key-value-123456";
  const saved = (workers) => JSON.stringify({ version: 1, status: "completed", workers });

  async function setupOf(t, { stored, dotenv = "", env = {}, workers = [] }) {
    const tmp = makeTempDir();
    t.after(() => removeTree(tmp));
    if (stored !== undefined) fs.writeFileSync(path.join(tmp, "onboarding.json"), stored);
    if (dotenv) fs.writeFileSync(path.join(tmp, ".env"), dotenv);
    const snap = await new BoardAggregator({
      workerPool: createFakeWorkerPool({ workers }),
      home: tmp,
      dataDir: tmp,
      brainDir: tmp,
      env,
    }).snapshot({});
    assert.equal(JSON.stringify(snap).includes(secret), false);
    return snap;
  }

  for (const [label, given, expected] of [
    ["off without saved settings", { env: { [KEYS.deepseek]: secret } }, ["off", "deepseek"]],
    [
      "off when the workers are off, also with a key",
      { stored: saved({ enabled: false, provider: "openrouter" }), env: { [KEYS.openrouter]: secret } },
      ["off", "openrouter"],
    ],
    ["off without a provider", { stored: saved({ enabled: false }) }, ["off", null]],
    [
      "missing_key when only another provider has a key",
      { stored: saved({ enabled: true, provider: "openrouter" }), env: { [KEYS.deepseek]: secret } },
      ["missing_key", "openrouter"],
    ],
    [
      "ready with the key in the environment",
      { stored: saved({ enabled: true, provider: "openrouter" }), env: { [KEYS.openrouter]: secret } },
      ["ready", "openrouter"],
    ],
    [
      "ready with the key in .env",
      { stored: saved({ enabled: true, provider: "commandcode" }), dotenv: KEYS.commandcode + "=" + secret },
      ["ready", "commandcode"],
    ],
    ["missing_key without a provider and without any key", { stored: saved({ enabled: true }) }, ["missing_key", null]],
    [
      "ready without a provider when any provider has a key",
      { stored: saved({ enabled: true }), env: { [KEYS.commandcode]: secret } },
      ["ready", null],
    ],
    [
      "ready on Claude Code without any key",
      { stored: saved({ enabled: true, provider: "claude-code", defaultModel: "model-fast" }) },
      ["ready", "claude-code"],
    ],
    [
      "off on Claude Code when the workers are off",
      { stored: saved({ enabled: false, provider: "claude-code", defaultModel: "model-fast" }) },
      ["off", "claude-code"],
    ],
    ["unknown when the settings cannot be read", { stored: "{", env: { [KEYS.deepseek]: secret } }, [null, null]],
  ]) {
    it(`is ${label}`, async (t) => {
      const snap = await setupOf(t, given);
      assert.deepEqual([snap.workersSetup, snap.workersProvider], expected);
      const [setup, provider] = expected;
      const command = `node "${pluginScript("ignis-workers.mjs")}" key set ${provider ?? "<provider>"}`;
      assert.equal(snap.workersKeyCommand, setup === "missing_key" ? command : null);
    });
  }

  it("starts no program for the saved choice of Claude Code", async (t) => {
    const bin = mk(t, "ignis-board-claude-");
    const script = path.join(bin, "claude.mjs");
    fs.copyFileSync(FAKE_CLAUDE, script);
    writeConfig(bin, {});
    withIsolatedEnv(t, { IGNIS_CLAUDE_CMD: script });
    const { workersSetup } = await setupOf(t, { stored: saved({ enabled: true, provider: "claude-code", defaultModel: "model-fast" }) });
    assert.equal(workersSetup, "ready");
    assert.equal(fs.existsSync(recordPath(bin)), false);
  });

  it("names the provider of each worker by its label and keeps the source, the model and the effort", async (t) => {
    const { workers } = await setupOf(t, {
      workers: [
        { id: "w1", provider: "commandcode", model: "gpt-6-luna", effort: "low", state: "waiting" },
        { id: "w2", provider: "deepseek", model: "deepseek-flash", effort: null, state: "waiting" },
        { id: "w3", model: "deepseek-flash", state: "waiting" },
      ],
    });
    assert.deepEqual(
      workers.map((w) => [w.source, w.provider, w.providerLabel, w.model, w.effort]),
      [
        ["deepseek", "commandcode", "Command Code", "gpt-6-luna", "low"],
        ["deepseek", "deepseek", "DeepSeek", "deepseek-flash", null],
        ["deepseek", "deepseek", "DeepSeek", "deepseek-flash", undefined],
      ],
    );
  });
});

describe("BoardAggregator masking", () => {
  for (const name of ["DEEPSEEK_API_KEY", "OPENROUTER_API_KEY", "OPENCODE_API_KEY", "COMMANDCODE_API_KEY", "ANTHROPIC_API_KEY"]) {
    it(`masks ${name} when only the environment has it`, async (t) => {
      const tmp = makeTempDir();
      t.after(() => removeTree(tmp));
      const secret = "only-in-the-environment-123456";
      createFakeNativeSwarm(tmp, "swarm-mask", {
        title: `Swarm ${secret}`,
        members: { w1: { role: "worker", model: "gemini-2.5-pro", phase: "WORKING" } },
      });
      const aggregator = new BoardAggregator({ home: tmp, dataDir: tmp, brainDir: tmp, env: { [name]: ` ${secret} ` } });
      const snap = await aggregator.snapshot({});
      assert.equal(snap.swarm.title, "Swarm ***");
      assert.equal(JSON.stringify(snap).includes(secret), false);
    });
  }
});

describe("handleWorkerToolCall unified routing", () => {
  it("routes worker_ui_action by source: DeepSeek mutates pool, Reviewer cancels run, Native & unsupported reviewer actions reject cleanly", async (t) => {
    const tmp = makeTempDir();
    t.after(() => removeTree(tmp));
    const home = path.join(tmp, "broker-home");
    const dataDir = path.join(tmp, "broker-data");
    const brainDir = path.join(tmp, "brain");
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(brainDir, { recursive: true });

    const dsPool = createFakeWorkerPool({
      workers: [
        {
          id: "w1",
          model: "deepseek-flash",
          state: "waiting",
          isolation: "worktree",
          permissionMode: "accept-edits",
          cwd: "/repo/wt/w1",
          repoRoot: "/repo",
          usage: { inputTokens: 100, cachedReadTokens: 0, outputTokens: 50, totalTokens: 150, estimatedCostUsd: 0.0001 },
        },
      ],
    });

    createFakeNativeSwarm(brainDir, "swarm-route", {
      title: "Route Swarm",
      members: {
        worker1: { role: "worker", model: "claude-sonnet-4", phase: "WORKING" },
      },
    });

    const rec = createReviewRunRecorder({
      dataDir,
      role: "blind",
      chain: [{ provider: "claude", model: "claude-sonnet-4-6", effort: "high" }],
      runnerPid: process.pid,
    });
    rec.stepStart(0, { provider: "claude", model: "claude-sonnet-4-6", effort: "high" });

    const aggregator = new BoardAggregator({
      workerPool: dsPool,
      home,
      dataDir,
      brainDir,
      env: {},
    });

    const ctx = { boardAggregator: aggregator, dataDir };

    const sendRes = await handleWorkerToolCall(
      dsPool,
      "worker_ui_action",
      { action: "send", id: "w1", message: "follow up" },
      ctx,
    );
    assert.equal(sendRes.isError, false);
    assert.equal(dsPool.calls.send.length, 1);
    assert.equal(dsPool.calls.send[0].id, "w1");
    assert.equal(sendRes.structuredContent.selectedId, "w1");

    const cancelDsRes = await handleWorkerToolCall(
      dsPool,
      "worker_ui_action",
      { action: "cancel", id: "w1" },
      ctx,
    );
    assert.equal(cancelDsRes.isError, false);
    assert.equal(dsPool.calls.cancel.length, 1);

    const stopDsRes = await handleWorkerToolCall(
      dsPool,
      "worker_ui_action",
      { action: "stop", id: "w1", removeWorktree: true },
      ctx,
    );
    assert.equal(stopDsRes.isError, false);
    assert.equal(dsPool.calls.stop.length, 1);
    assert.equal(dsPool.calls.stop[0].removeWorktree, true);

    for (const action of ["cancel", "stop", "send"]) {
      await assert.rejects(
        () =>
          handleWorkerToolCall(
            dsPool,
            "worker_ui_action",
            { action, id: "native:worker1", message: "nope" },
            ctx,
          ),
        (err) =>
          err instanceof WorkerError &&
          err.kind === "validation" &&
          err.message === "Native swarm workers are read-only",
      );
    }

    for (const action of ["send", "stop"]) {
      await assert.rejects(
        () =>
          handleWorkerToolCall(
            dsPool,
            "worker_ui_action",
            { action, id: `reviewer:${rec.runId}`, message: "nope" },
            ctx,
          ),
        (err) =>
          err instanceof WorkerError &&
          err.kind === "validation" &&
          err.message === 'Reviewers only support "cancel" while running',
      );
    }
    assert.equal(rec.isCancelRequested(), false);

    const cancelRevRes = await handleWorkerToolCall(
      dsPool,
      "worker_ui_action",
      { action: "cancel", id: `reviewer:${rec.runId}`, sourceFilter: "reviewer" },
      ctx,
    );
    assert.equal(cancelRevRes.isError, false);
    assert.equal(rec.isCancelRequested(), true);
    assert.equal(cancelRevRes.structuredContent.sourceFilter, "reviewer");
    const cancelledRev = cancelRevRes.structuredContent.workers.find(
      (w) => w.id === `reviewer:${rec.runId}`,
    );
    assert.equal(cancelledRev.state, "cancelled");
    assert.equal(cancelledRev.capabilities.cancel, false);
  });

  it("offers cancel for a DeepSeek worker with a running turn and not for one that is starting", async () => {
    const home = makeTempDir();
    try {
      const aggregator = new BoardAggregator({
        workerPool: createFakeWorkerPool({
          workers: ["starting", "working"].map((state) => ({ id: state, state, isolation: "shared", cwd: home })),
        }),
        home,
        dataDir: home,
        brainDir: path.join(home, "brain"),
        env: {},
      });
      const { workers } = await aggregator.snapshot({});
      assert.deepEqual(
        workers.map(({ state, capabilities }) => [state, capabilities.cancel, capabilities.stop]),
        [["starting", false, true], ["working", true, true]],
      );
    } finally {
      removeTree(home);
    }
  });
});

describe("the board tools marked as read-only", () => {
  for (const tool of ["worker_board", "worker_ui_snapshot"]) {
    it(`${tool} leaves the records of the reviews as they are`, async () => {
      const root = makeTempDir();
      try {
        const dataDir = path.join(root, "data");
        const runsDir = path.join(dataDir, "review-runs");
        const old = "2026-01-01T00:00:00.000Z";
        const recent = new Date().toISOString();
        const run = { role: "blind", startedAt: old, runnerPid: 4242 };
        writeJson(path.join(runsDir, "blind-dead-1.json"), { ...run, runId: "blind-dead-1", state: "running", updatedAt: recent });
        writeJson(path.join(runsDir, "blind-old-1.json"), { ...run, runId: "blind-old-1", state: "passed", updatedAt: old, finishedAt: old });
        const files = () => fs.readdirSync(runsDir).sort().map((name) => [name, fs.readFileSync(path.join(runsDir, name), "utf8")]);
        const before = files();
        const boardAggregator = new BoardAggregator({
          workerPool: createFakeWorkerPool(),
          home: root,
          dataDir,
          brainDir: path.join(root, "brain"),
          env: {},
          isPidAlive: () => false,
        });

        const { structuredContent } = await handleWorkerToolCall(null, tool, {}, { boardAggregator });

        assert.deepEqual(structuredContent.workers.map(({ id, state }) => [id, state]), [["reviewer:blind-dead-1", "blocked"]]);
        assert.deepEqual(files(), before);
      } finally {
        removeTree(root);
      }
    });
  }
});

describe("the conversation of native workers and reviewers", () => {
  it("a native swarm belongs to the conversation of its id, and a reviewer to none that is known", async () => {
    const root = makeTempDir();
    try {
      const brainDir = path.join(root, "brain");
      const dataDir = path.join(root, "data");
      createFakeNativeSwarm(brainDir, "conv-native-1", { members: { worker1: { role: "worker", phase: "WORKING" } } });
      createReviewRunRecorder({
        dataDir,
        role: "blind",
        chain: [{ provider: "claude", model: "claude-sonnet-4-6", effort: "high" }],
        runnerPid: process.pid,
      }).stepStart(0, { provider: "claude", model: "claude-sonnet-4-6", effort: "high" });
      const boardAggregator = new BoardAggregator({ workerPool: createFakeWorkerPool({ workers: [{ id: "w1", state: "waiting" }] }), home: root, dataDir, brainDir, env: {} });
      const seen = async (id) => {
        const meta = id === null ? undefined : { "antigravity.google/conversation_id": id };
        const { structuredContent } = await handleWorkerToolCall(null, "worker_board", { selectedId: "native:worker1" }, { boardAggregator, meta });
        const bySource = Object.fromEntries(structuredContent.workers.map((w) => [w.source, w.inConversation]));
        assert.equal(structuredContent.selected.worker.inConversation, bySource.native);
        return bySource;
      };
      assert.deepEqual(await seen("conv-native-1"), { deepseek: null, native: true, reviewer: null });
      assert.deepEqual(await seen("conv-other"), { deepseek: null, native: false, reviewer: null });
      assert.deepEqual(await seen(null), { deepseek: null, native: null, reviewer: null });
    } finally {
      removeTree(root);
    }
  });
});
