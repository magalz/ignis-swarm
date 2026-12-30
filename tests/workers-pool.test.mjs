import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { isPidAlive } from "../scripts/broker/lifecycle.mjs";
import { saveOnboardingState } from "../scripts/broker/onboarding.mjs";
import { pluginScript } from "../scripts/lib/common.mjs";
import { AcpWorkerClient } from "../scripts/workers/acp-client.mjs";
import { BoardAggregator } from "../scripts/workers/board-aggregator.mjs";
import { DEEPSEEK_MODELS, MAX_DIFF_PREVIEW_BYTES, MAX_EVENTS_PER_WORKER, MAX_SNAPSHOT_BYTES, WorkerError } from "../scripts/workers/constants.mjs";
import { DeepSeekGateway } from "../scripts/workers/deepseek-gateway.mjs";
import { handleWorkerToolCall } from "../scripts/workers/mcp-tools.mjs";
import { WorkerPool } from "../scripts/workers/pool.mjs";
import { listProviderModels } from "../scripts/workers/provider-models.mjs";
import { providerOf } from "../scripts/workers/providers/index.mjs";
import { capNestedRepos, createWorktree, removeWorktree } from "../scripts/workers/worktree.mjs";
import { describeRun, killIfOwn, listServer, removeTree, runNode, waitUntil } from "./helpers.mjs";

function makeTempDir(prefix = "ignis-pool-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function saveWorkerSettings(dataDir, workers) {
  saveOnboardingState(dataDir, { workers });
}

function makeEnabledDir(workers = {}) {
  const dir = makeTempDir();
  saveWorkerSettings(dir, { enabled: true, ...workers });
  return dir;
}

function makeFakeGatewayFactory(tracker = {}) {
  tracker.created = 0;
  tracker.started = 0;
  tracker.closed = 0;
  tracker.instances = [];
  tracker.added = [];
  tracker.routes = new Map();
  tracker.keys = [];

  return (opts) => {
    tracker.created += 1;
    let running = false;
    let requests = 0;
    const instance = {
      opts,
      url: "http://127.0.0.1:43210",
      port: 43210,
      token: "gw-main-token-000000",
      addRoute(route) {
        const token = `gw-secret-token-${123_456 + tracker.added.length}`;
        tracker.added.push({ token, ...route });
        tracker.routes.set(token, route);
        return { token };
      },
      removeRoute(token) {
        tracker.routes.delete(token);
      },
      setProviderKey(provider, apiKey) {
        tracker.keys.push([provider, apiKey]);
      },
      async start() {
        tracker.started += 1;
        running = true;
        return { url: this.url, port: this.port, token: this.token };
      },
      async close() {
        tracker.closed += 1;
        running = false;
      },
      stats() {
        return {
          running,
          url: this.url,
          port: this.port,
          requests,
          reasoningCacheSize: 2,
          reasoningCacheHits: 1,
          reasoningCacheMisses: 0,
        };
      },
      bumpRequests(n = 1) {
        requests += n;
      },
    };
    tracker.instances.push(instance);
    return instance;
  };
}

function makeFakeWorktreeOps(tracker = {}) {
  tracker.created = [];
  tracker.diffed = [];
  tracker.applied = [];
  tracker.removed = [];
  tracker.existing = new Set();
  tracker.nextDiff = null;
  tracker.inUse = false;

  return {
    createWorktree({ dataDir, repoRoot, workerId }) {
      const worktreePath = path.join(dataDir, "worktrees", "repo-hash", workerId);
      if (tracker.existing.has(worktreePath)) {
        throw new Error(`Worktree already exists: ${worktreePath}`);
      }
      tracker.existing.add(worktreePath);
      const record = { worktreePath, repoRoot: path.resolve(repoRoot), baseSha: "abc1234" };
      tracker.created.push({ workerId, ...record });
      return record;
    },
    diffWorktree({ worktreePath, baseSha, maxBytes }) {
      tracker.diffed.push({ worktreePath, baseSha, maxBytes });
      if (typeof tracker.nextDiff === "function") {
        return tracker.nextDiff({ worktreePath, baseSha, maxBytes });
      }
      if (tracker.nextDiff) {
        return { ...tracker.nextDiff };
      }
      const patch = "diff --git a/src/a.mjs b/src/a.mjs\n+export const a = 1;\n";
      return {
        files: [{ path: "src/a.mjs", status: "M" }],
        stat: " src/a.mjs | 1 +\n 1 file changed, 1 insertion(+)",
        patch,
        truncated: false,
        bytes: Buffer.byteLength(patch, "utf8"),
      };
    },
    applyWorktreeDiff({ repoRoot, worktreePath, baseSha, mode = "diff" }) {
      tracker.applied.push({ repoRoot, worktreePath, baseSha, mode });
      if (mode === "diff") {
        const d = this.diffWorktree({ worktreePath, baseSha });
        return { ok: true, mode: "diff", ...d };
      }
      return {
        ok: true,
        mode,
        baseDrifted: false,
        files: [{ path: "src/a.mjs", status: "M" }],
      };
    },
    removeWorktree({ worktreePath }) {
      tracker.removed.push(worktreePath);
      if (tracker.removeError) throw tracker.removeError;
      if (tracker.inUse) return false;
      tracker.existing.delete(worktreePath);
      return true;
    },
  };
}

function makeFakeAcpFactory(tracker = {}) {
  tracker.clients = new Map();
  tracker.spawnCount = 0;

  return (opts) => {
    tracker.spawnCount += 1;
    let promptDeferred = null;
    let seq = 0;
    const client = {
      opts,
      started: false,
      closed: false,
      cancelled: 0,
      prompts: [],
      async start() {
        this.started = true;
      },
      prompt(text) {
        this.prompts.push(text);
        if (tracker.autoResolve) {
          const result = tracker.autoResolve(this, text);
          return Promise.resolve(result);
        }
        return new Promise((resolve, reject) => {
          promptDeferred = { resolve, reject };
        });
      },
      emit(type, data) {
        opts.onEvent?.({
          seq: ++seq,
          ts: new Date().toISOString(),
          type,
          data,
        });
      },
      resolvePrompt(result) {
        const d = promptDeferred;
        promptDeferred = null;
        d?.resolve(result);
      },
      rejectPrompt(err) {
        const d = promptDeferred;
        promptDeferred = null;
        d?.reject(err);
      },
      triggerExit(info) {
        opts.onExit?.(info);
      },
      async cancel() {
        this.cancelled += 1;
        if (promptDeferred) {
          const d = promptDeferred;
          promptDeferred = null;
          d.resolve({ stopReason: "cancelled", usage: null, text: "" });
        }
      },
      async close() {
        this.closed = true;
        if (promptDeferred) {
          const d = promptDeferred;
          promptDeferred = null;
          d.reject(new Error("ACP worker client closed"));
        }
      },
    };
    tracker.clients.set(opts.workerId, client);
    return client;
  };
}

describe("WorkerPool", () => {
  it("fails immediately without creating a worktree or starting gateway when DEEPSEEK_API_KEY is missing", async () => {
    const tmp = makeEnabledDir();
    try {
      const gwTracker = {};
      const wtTracker = {};
      const acpTracker = {};
      const pool = new WorkerPool({
        home: tmp,
        dataDir: tmp,
        env: {},
        gatewayFactory: makeFakeGatewayFactory(gwTracker),
        worktreeOps: makeFakeWorktreeOps(wtTracker),
        acpFactory: makeFakeAcpFactory(acpTracker),
      });

      await assert.rejects(
        () => pool.spawn({ id: "w1", task: "Implement feature", cwd: tmp }),
        (err) =>
          err instanceof WorkerError &&
          err.kind === "config" &&
          /DEEPSEEK_API_KEY not configured in environment or ~\/\.ignis-broker\/\.env/.test(err.message),
      );
      assert.equal(gwTracker.created, 0);
      assert.equal(wtTracker.created.length, 0);
      assert.equal(acpTracker.spawnCount, 0);
      assert.equal(pool.hasActiveWorkers(), false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("lazy-starts one shared gateway, tracks lifecycle states, ring buffer (250), usage/cost, multi-turn send, cancel, diff, and stop", async () => {
    const tmp = makeEnabledDir();
    try {
      const gwTracker = {};
      const wtTracker = {};
      const acpTracker = {};
      const pool = new WorkerPool({
        home: tmp,
        dataDir: tmp,
        env: { DEEPSEEK_API_KEY: "sk-test-secret-key" },
        gatewayFactory: makeFakeGatewayFactory(gwTracker),
        worktreeOps: makeFakeWorktreeOps(wtTracker),
        acpFactory: makeFakeAcpFactory(acpTracker),
      });

      assert.equal(gwTracker.created, 0);
      assert.equal(pool.hasActiveWorkers(), false);

      const spawned = await pool.spawn({
        id: "worker-1",
        task: "First turn",
        model: "deepseek-v4-pro",
        cwd: tmp,
        isolation: "worktree",
        permissionMode: "accept-edits",
        wait: false,
      });

      assert.equal(gwTracker.created, 1);
      assert.equal(gwTracker.started, 1);
      assert.equal(spawned.id, "worker-1");
      assert.equal(spawned.state, "working");
      assert.equal(spawned.turns, 1);
      assert.equal(pool.hasActiveWorkers(), true);

      const client1 = acpTracker.clients.get("worker-1");
      assert.ok(client1);

      for (let i = 1; i <= 300; i += 1) {
        client1.emit("tool_call", { index: i, tokenLeak: "gw-secret-token-123456" });
      }

      const stMid = await pool.status({ id: "worker-1", includeEvents: true });
      assert.equal(stMid.events.length, MAX_EVENTS_PER_WORKER);
      assert.equal(stMid.events[0].data.index, 51);
      assert.equal(stMid.events[stMid.events.length - 1].data.index, 300);
      assert.equal(stMid.events[0].data.tokenLeak, "***");

      gwTracker.added[0].onUsage?.({
        usage: { inputTokens: 1200, cachedReadTokens: 400, cacheWriteTokens: 0, outputTokens: 300 },
      });
      client1.resolvePrompt({
        stopReason: "end_turn",
        usage: {
          inputTokens: 1200,
          cachedReadTokens: 400,
          outputTokens: 300,
          totalTokens: 1500,
        },
        text: "Turn 1 complete",
      });
      await new Promise((r) => setImmediate(r));

      const stAfterTurn1 = await pool.status({ id: "worker-1", includeEvents: false });
      assert.equal(stAfterTurn1.state, "waiting");
      assert.equal(stAfterTurn1.turns, 1);
      assert.equal(stAfterTurn1.lastResponsePreview, "Turn 1 complete");
      assert.equal(stAfterTurn1.usage.inputTokens, 1200);
      assert.equal(stAfterTurn1.usage.cachedReadTokens, 400);
      assert.equal(stAfterTurn1.usage.outputTokens, 300);
      assert.equal(stAfterTurn1.usage.totalTokens, 1500);
      assert.ok(stAfterTurn1.usage.estimatedCostUsd > 0);
      assert.equal(pool.hasActiveWorkers(), true);

      const sendPromise = pool.send({ id: "worker-1", message: "Second turn", wait: true });
      await new Promise((r) => setImmediate(r));
      assert.equal((await pool.status({ id: "worker-1" })).state, "working");

      client1.resolvePrompt({
        stopReason: "end_turn",
        usage: {
          inputTokens: 800,
          cachedReadTokens: 200,
          outputTokens: 100,
          totalTokens: 900,
        },
        text: "Turn 2 complete",
      });
      const turn2 = await sendPromise;
      assert.equal(turn2.state, "waiting");
      assert.equal(turn2.turns, 2);
      assert.equal(turn2.usage.inputTokens, 2000);
      assert.equal(turn2.usage.cachedReadTokens, 600);
      assert.equal(turn2.usage.outputTokens, 400);
      assert.equal(turn2.usage.totalTokens, 2400);

      await pool.send({ id: "worker-1", message: "Third turn to cancel", wait: false });
      await pool.cancel({ id: "worker-1" });
      await new Promise((r) => setImmediate(r));
      assert.equal(client1.cancelled, 1);
      assert.equal((await pool.status({ id: "worker-1" })).state, "waiting");

      const diffRes = await pool.diff({ id: "worker-1", mode: "diff" });
      assert.equal(diffRes.ok, true);
      assert.equal(diffRes.mode, "diff");

      const checkRes = await pool.diff({ id: "worker-1", mode: "check" });
      assert.equal(checkRes.ok, true);
      assert.equal(checkRes.mode, "check");

      const applyRes = await pool.diff({ id: "worker-1", mode: "apply" });
      assert.equal(applyRes.ok, true);
      assert.equal(applyRes.mode, "apply");

      const defaulted = await pool.spawn({
        id: "worker-2",
        task: "Second worker shares gateway",
        cwd: tmp,
        isolation: "shared",
        permissionMode: "accept-edits",
        wait: false,
      });
      assert.equal(defaulted.model, "deepseek-flash");
      assert.equal(acpTracker.clients.get("worker-2").opts.model, "deepseek-flash");
      assert.equal(gwTracker.created, 1);
      assert.equal(gwTracker.started, 1);

      const stoppedKept = await pool.stop({ id: "worker-1", removeWorktree: false });
      assert.equal(stoppedKept.state, "stopped");
      assert.equal(client1.closed, true);
      assert.equal(wtTracker.removed.length, 0);

      await assert.rejects(
        () => pool.spawn({ id: "worker-1", task: "Reuse with existing worktree", cwd: tmp, isolation: "worktree" }),
        (err) => err instanceof WorkerError && err.kind === "conflict" && /worktree/i.test(err.message),
      );

      const stoppedRemoved = await pool.stop({ id: "worker-1", removeWorktree: true });
      assert.equal(stoppedRemoved.worktreeRemoved, true);
      assert.equal(wtTracker.removed.length, 1);

      const respawned = await pool.spawn({
        id: "worker-1",
        task: "Reuse after worktree removed",
        cwd: tmp,
        isolation: "worktree",
      });
      assert.equal(respawned.state, "working");

      await pool.shutdown();
      assert.equal(gwTracker.closed, 1);
      assert.equal(pool.hasActiveWorkers(), false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("enforces maxWorkers, input validation, and active ID uniqueness", async () => {
    const tmp = makeEnabledDir({ maxWorkers: 2 });
    try {
      const pool = new WorkerPool({
        home: tmp,
        dataDir: tmp,
        env: { DEEPSEEK_API_KEY: "sk-test" },
        gatewayFactory: makeFakeGatewayFactory(),
        worktreeOps: makeFakeWorktreeOps(),
        acpFactory: makeFakeAcpFactory(),
      });

      await assert.rejects(
        () => pool.spawn({ id: "BAD ID!", task: "x", cwd: tmp }),
        (err) => err instanceof WorkerError && err.kind === "validation" && /Invalid worker ID/.test(err.message),
      );
      await assert.rejects(
        () => pool.spawn({ id: "w1", task: "   ", cwd: tmp }),
        (err) => err instanceof WorkerError && err.kind === "validation",
      );
      await assert.rejects(
        () => pool.spawn({ id: "w1", task: "x", model: "-gpt-4", cwd: tmp }),
        (err) => err instanceof WorkerError && err.kind === "validation" && /Invalid worker model/.test(err.message),
      );
      await assert.rejects(
        () => pool.spawn({ id: "w1", task: "x", permissionMode: "full", isolation: "shared", cwd: tmp }),
        (err) => err instanceof WorkerError && err.kind === "validation" && /cannot be combined/.test(err.message),
      );

      await pool.spawn({ id: "w1", task: "Task 1", cwd: tmp, isolation: "shared" });
      await assert.rejects(
        () => pool.spawn({ id: "w1", task: "Duplicate", cwd: tmp, isolation: "shared" }),
        (err) => err instanceof WorkerError && err.kind === "conflict" && /already exists/i.test(err.message),
      );

      await pool.spawn({ id: "w2", task: "Task 2", cwd: tmp, isolation: "shared" });
      await assert.rejects(
        () => pool.spawn({ id: "w3", task: "Task 3", cwd: tmp, isolation: "shared" }),
        (err) => err instanceof WorkerError && err.kind === "conflict" && /maxWorkers|maximum/i.test(err.message),
      );

      await pool.shutdown();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("bounds snapshot() deterministically to <= 512 KiB while preserving the frozen schema", async () => {
    const tmp = makeEnabledDir();
    try {
      const gwTracker = {};
      const wtTracker = {};
      const acpTracker = {};
      const worktreeOps = makeFakeWorktreeOps(wtTracker);
      const hugePatch = "a".repeat(300 * 1024);
      wtTracker.nextDiff = ({ maxBytes }) => {
        const cap = Number.isFinite(maxBytes) ? maxBytes : hugePatch.length;
        const truncated = hugePatch.length > cap;
        return {
          files: [{ path: "big.txt", status: "M" }],
          stat: " big.txt | 10000 +++",
          patch: truncated ? hugePatch.slice(0, cap) : hugePatch,
          truncated,
          bytes: hugePatch.length,
        };
      };

      const pool = new WorkerPool({
        home: tmp,
        dataDir: tmp,
        env: { DEEPSEEK_API_KEY: "sk-test" },
        gatewayFactory: makeFakeGatewayFactory(gwTracker),
        worktreeOps,
        acpFactory: makeFakeAcpFactory(acpTracker),
      });

      await pool.spawn({ id: "big-w", task: "Generate huge events", cwd: tmp, isolation: "worktree" });
      const client = acpTracker.clients.get("big-w");
      for (let i = 0; i < 150; i += 1) {
        client.emit("tool_update", {
          i,
          payload: "x".repeat(10_000),
          extra: "y".repeat(4_000),
        });
      }

      const snap = await pool.snapshot({ selectedId: "big-w" });
      const serialized = JSON.stringify(snap);
      const byteLen = Buffer.byteLength(serialized, "utf8");

      assert.ok(byteLen <= MAX_SNAPSHOT_BYTES, `Expected <= ${MAX_SNAPSHOT_BYTES}, got ${byteLen}`);
      assert.equal(snap.version, 1);
      assert.equal(typeof snap.generatedAt, "string");
      assert.equal(snap.gateway.running, true);
      assert.equal(typeof snap.totals.active, "number");
      assert.equal(typeof snap.totals.working, "number");
      assert.equal(typeof snap.totals.waiting, "number");
      assert.equal(snap.selectedId, "big-w");
      assert.equal(snap.workers.length, 1);
      assert.equal("events" in snap.workers[0], false);
      assert.equal("diff" in snap.workers[0], false);
      assert.equal(snap.selected.id, "big-w");
      assert.ok(snap.selected.events.length > 0 && snap.selected.events.length < 100);
      assert.equal(snap.selected.events[snap.selected.events.length - 1].data.i, 149);
      for (const ev of snap.selected.events) {
        assert.ok(Buffer.byteLength(ev.data.payload, "utf8") <= 4096);
        assert.ok(Buffer.byteLength(ev.data.extra, "utf8") <= 4096);
      }
      assert.ok(snap.selected.diff);
      assert.equal(snap.selected.diff.truncated, true);

      await pool.shutdown();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("shutdown() closes all ACP clients and gateway while preserving unremoved worktrees on disk", async () => {
    const tmp = makeEnabledDir();
    try {
      const gwTracker = {};
      const wtTracker = {};
      const acpTracker = {};
      const pool = new WorkerPool({
        home: tmp,
        dataDir: tmp,
        env: { DEEPSEEK_API_KEY: "sk-test" },
        gatewayFactory: makeFakeGatewayFactory(gwTracker),
        worktreeOps: makeFakeWorktreeOps(wtTracker),
        acpFactory: makeFakeAcpFactory(acpTracker),
      });

      await pool.spawn({ id: "w1", task: "Work 1", cwd: tmp, isolation: "worktree" });
      await pool.spawn({ id: "w2", task: "Work 2", cwd: tmp, isolation: "worktree" });

      await pool.shutdown();

      assert.equal(acpTracker.clients.get("w1").closed, true);
      assert.equal(acpTracker.clients.get("w2").closed, true);
      assert.equal(gwTracker.closed, 1);
      assert.equal(wtTracker.removed.length, 0);
      assert.equal(wtTracker.existing.size, 2);
      assert.equal(pool.hasActiveWorkers(), false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("handles concurrent spawns with a single shared gateway and enforces maxWorkers", async () => {
    const tmp = makeEnabledDir({ maxWorkers: 2 });
    try {
      const gwTracker = {};
      const acpTracker = {};
      const pool = new WorkerPool({
        home: tmp,
        dataDir: tmp,
        env: { DEEPSEEK_API_KEY: "sk-test" },
        gatewayFactory: (opts) => {
          const base = makeFakeGatewayFactory(gwTracker)(opts);
          const origStart = base.start.bind(base);
          base.start = async () => {
            await new Promise((r) => setTimeout(r, 15));
            return origStart();
          };
          return base;
        },
        worktreeOps: makeFakeWorktreeOps(),
        acpFactory: makeFakeAcpFactory(acpTracker),
      });

      const results = await Promise.allSettled([
        pool.spawn({ id: "c1", task: "Task 1", cwd: tmp, isolation: "shared" }),
        pool.spawn({ id: "c2", task: "Task 2", cwd: tmp, isolation: "shared" }),
        pool.spawn({ id: "c3", task: "Task 3", cwd: tmp, isolation: "shared" }),
      ]);

      const fulfilled = results.filter((r) => r.status === "fulfilled");
      const rejected = results.filter((r) => r.status === "rejected");
      assert.equal(fulfilled.length, 2);
      assert.equal(rejected.length, 1);
      assert.match(rejected[0].reason.message, /Maximum concurrent workers/);
      assert.equal(gwTracker.created, 1);
      assert.equal(gwTracker.started, 1);

      await pool.shutdown();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("avoids double-counting usage between live usage events and prompt completion, and handles .env key lookup", async () => {
    const tmp = makeEnabledDir();
    try {
      fs.writeFileSync(path.join(tmp, ".env"), "DEEPSEEK_API_KEY=sk-from-dotenv\n", "utf8");
      const acpTracker = {};
      const pool = new WorkerPool({
        home: tmp,
        dataDir: tmp,
        env: {},
        gatewayFactory: makeFakeGatewayFactory(),
        worktreeOps: makeFakeWorktreeOps(),
        acpFactory: makeFakeAcpFactory(acpTracker),
      });

      await pool.spawn({ id: "u1", task: "Compute", cwd: tmp, isolation: "shared" });
      const client = acpTracker.clients.get("u1");
      client.emit("usage", {
        inputTokens: 500,
        cachedReadTokens: 100,
        outputTokens: 200,
        totalTokens: 700,
      });

      const mid = await pool.status({ id: "u1", includeEvents: false });
      assert.equal(mid.usage.inputTokens, 500);
      assert.equal(mid.usage.outputTokens, 200);

      client.resolvePrompt({
        stopReason: "end_turn",
        usage: {
          inputTokens: 500,
          cachedReadTokens: 100,
          outputTokens: 200,
          totalTokens: 700,
        },
        text: "Done",
      });
      await new Promise((r) => setImmediate(r));

      const after = await pool.status({ id: "u1", includeEvents: false });
      assert.equal(after.usage.inputTokens, 500);
      assert.equal(after.usage.outputTokens, 200);
      assert.equal(after.usage.totalTokens, 700);

      const allStatus = await pool.status();
      assert.equal(allStatus.workers.length, 1);
      assert.equal(allStatus.totals.totalTokens, 700);
      assert.equal(allStatus.totals.waiting, 1);

      await pool.shutdown();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("rejects invalid send/diff operations and marks worker error on unexpected ACP exit or startup failure", async () => {
    const tmp = makeEnabledDir();
    try {
      const acpTracker = {};
      const baseAcpFactory = makeFakeAcpFactory(acpTracker);
      const pool = new WorkerPool({
        home: tmp,
        dataDir: tmp,
        env: { DEEPSEEK_API_KEY: "sk-secret-xyz" },
        gatewayFactory: makeFakeGatewayFactory(),
        worktreeOps: makeFakeWorktreeOps(),
        acpFactory: (opts) => {
          const client = baseAcpFactory(opts);
          if (opts.workerId === "fail-start") {
            client.start = async () => {
              throw new Error("boom with sk-secret-xyz");
            };
            client.close = async () => client.triggerExit({ code: 1, signal: null });
          }
          return client;
        },
      });

      await assert.rejects(
        () => pool.spawn({ id: "fail-start", task: "Start fails", cwd: tmp, isolation: "shared" }),
        (err) =>
          err instanceof Error &&
          !(err instanceof WorkerError) &&
          /boom with \*\*\*/.test(err.message),
      );
      const failedStatus = await pool.status({ id: "fail-start", includeEvents: false });
      assert.equal(failedStatus.state, "error");
      assert.equal(failedStatus.lastError, "boom with ***");
      assert.equal(pool.hasActiveWorkers(), false);

      await assert.rejects(
        () => pool.status({ id: "missing-w" }),
        (err) => err instanceof WorkerError && err.kind === "not_found",
      );

      await pool.spawn({ id: "shared-w", task: "Work", cwd: tmp, isolation: "shared" });
      await assert.rejects(
        () => pool.send({ id: "shared-w", message: "  " }),
        (err) => err instanceof WorkerError && err.kind === "validation",
      );
      await assert.rejects(
        () => pool.send({ id: "shared-w", message: "Too early" }),
        (err) =>
          err instanceof WorkerError &&
          err.kind === "conflict" &&
          /cannot accept messages in state "working"/.test(err.message),
      );
      await assert.rejects(
        () => pool.diff({ id: "shared-w", mode: "bogus" }),
        (err) => err instanceof WorkerError && err.kind === "validation",
      );
      await assert.rejects(
        () => pool.diff({ id: "shared-w", mode: "diff" }),
        (err) =>
          err instanceof WorkerError &&
          err.kind === "conflict" &&
          /does not use worktree isolation/.test(err.message),
      );

      await pool.spawn({ id: "wt-removed", task: "Work", cwd: tmp, isolation: "worktree" });
      await pool.stop({ id: "wt-removed", removeWorktree: true });
      await assert.rejects(
        () => pool.diff({ id: "wt-removed", mode: "diff" }),
        (err) =>
          err instanceof WorkerError &&
          err.kind === "conflict" &&
          /already been removed/.test(err.message),
      );
      await assert.rejects(
        () => pool.send({ id: "wt-removed", message: "After stop" }),
        (err) =>
          err instanceof WorkerError &&
          err.kind === "conflict" &&
          /cannot accept messages in state "stopped"/.test(err.message),
      );

      const sharedClient = acpTracker.clients.get("shared-w");
      sharedClient.triggerExit({ code: 1, signal: null, error: new Error("crash sk-secret-xyz") });
      const crashedStatus = await pool.status({ id: "shared-w", includeEvents: false });
      assert.equal(crashedStatus.state, "error");
      assert.equal(crashedStatus.lastError, "crash ***");

      await pool.shutdown();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

const OFF_PEAK = new Date("2026-12-21T12:00:00Z");
const PEAK = new Date("2026-12-21T02:00:00Z");
const MILLION_TOKENS_USAGE = {
  inputTokens: 1_000_000,
  cachedReadTokens: 1_000_000,
  outputTokens: 1_000_000,
  totalTokens: 3_000_000,
};
const MILLION_TOKENS_REQUEST = {
  inputTokens: 1_000_000,
  cachedReadTokens: 1_000_000,
  cacheWriteTokens: 0,
  outputTokens: 1_000_000,
};
const OFF_PEAK_COST = 0.753;
const PEAK_COST = 1.506;

const nextTick = () => new Promise((resolve) => setImmediate(resolve));

const noList = async () => assert.fail("the model list was asked for");
const TWO_KEYS = { DEEPSEEK_API_KEY: "sk-test", OPENROUTER_API_KEY: "sk-openrouter" };
const WITHOUT_PRICES = { ...DEEPSEEK_MODELS["deepseek-v4-pro"], id: "maker/no-prices", prices: null };
const WITH_CACHE_WRITES = {
  ...DEEPSEEK_MODELS["deepseek-v4-pro"],
  id: "maker/with-cache-writes",
  prices: { inputUsdPer1M: 2, cachedReadUsdPer1M: 0.2, cacheWriteUsdPer1M: 2.5, outputUsdPer1M: 10 },
};
const listOf = (...models) => async () => ({ models, source: "live", error: null });

function makePoolHarness(dir, { env = { DEEPSEEK_API_KEY: "sk-test" }, now, gatewayFactory, listModels = noList } = {}) {
  const gateway = {};
  const worktrees = {};
  const acp = {};
  const heldStarts = new Map();
  const fakeGatewayFactory = makeFakeGatewayFactory(gateway);
  const acpFactory = makeFakeAcpFactory(acp);
  const pool = new WorkerPool({
    home: dir,
    dataDir: dir,
    env,
    now,
    gatewayFactory: gatewayFactory ?? fakeGatewayFactory,
    listModels,
    worktreeOps: makeFakeWorktreeOps(worktrees),
    acpFactory: (opts) => {
      const client = acpFactory(opts);
      if (opts.workerId.startsWith("held-")) {
        client.start = () => new Promise((resolve, reject) => heldStarts.set(opts.workerId, { resolve, reject }));
      }
      return client;
    },
  });
  const spawn = (id, extra = {}) => pool.spawn({ id, task: "Work", cwd: dir, isolation: "shared", ...extra });
  const requestsOf = (id) => {
    const { gatewayToken } = acp.clients.get(id).opts;
    const route = gateway.added.find(({ token }) => token === gatewayToken);
    return (usage) => route.onUsage?.({ usage });
  };
  return {
    pool,
    gateway,
    worktrees,
    acp,
    spawn,
    async spawnHeld(id, extra) {
      heldStarts.delete(id);
      const pending = spawn(id, extra);
      pending.catch(() => {});
      await nextTick();
      assert.ok(heldStarts.has(id), `${id} should be starting`);
      const { resolve, reject } = heldStarts.get(id);
      return { release: resolve, fail: reject, pending, client: acp.clients.get(id) };
    },
    requestsOf,
    request: (id, usage) => requestsOf(id)(usage),
    async costOf(id) {
      const { usage } = await pool.status({ id, includeEvents: false });
      return [usage.estimatedCostUsd, usage.costIncomplete];
    },
    async cost(id) {
      return (await pool.status({ id, includeEvents: false })).usage.estimatedCostUsd;
    },
  };
}

function withDir(makeDir, run) {
  return async () => {
    const tmp = makeDir();
    try {
      await run(tmp);
    } finally {
      removeTree(tmp);
    }
  };
}

const isLimitError = (limit) => (err) =>
  err instanceof WorkerError && err.kind === "conflict" && err.message.includes(`(${limit})`);

describe("WorkerPool saved settings", () => {
  const offPattern = /^Plugin workers are turned off.*\/ignis-onboarding/;
  const unreadablePattern = /cannot be read.*\/ignis-onboarding/;
  for (const [label, prepare, pattern] of [
    ["there is no onboarding.json", () => {}, offPattern],
    ["the feature is saved as off", (dir) => saveWorkerSettings(dir, { enabled: false }), offPattern],
    ["onboarding.json is damaged", (dir) => fs.writeFileSync(path.join(dir, "onboarding.json"), "{ broken"), unreadablePattern],
    ["onboarding.json cannot be opened as a file", (dir) => fs.mkdirSync(path.join(dir, "onboarding.json")), unreadablePattern],
  ]) {
    it(`refuses a spawn before the API key check and starts nothing when ${label}`, withDir(makeTempDir, async (tmp) => {
      prepare(tmp);
      for (const env of [{ DEEPSEEK_API_KEY: "sk-test" }, {}]) {
        const h = makePoolHarness(tmp, { env });
        await assert.rejects(
          () => h.spawn("w1", { isolation: "worktree" }),
          (err) => err instanceof WorkerError && err.kind === "config" && pattern.test(err.message),
        );
        await assert.rejects(
          () => h.spawn("BAD ID!"),
          (err) => err instanceof WorkerError && err.kind === "validation",
        );
        assert.equal(h.gateway.created, 0);
        assert.equal(h.worktrees.created.length, 0);
        assert.equal(h.acp.spawnCount, 0);
        assert.equal(h.pool.hasActiveWorkers(), false);
        assert.deepEqual((await h.pool.snapshot()).workers, []);
      }
    }));
  }

  it("uses the saved model when the request names none, and the model of the request otherwise", withDir(
    () => makeEnabledDir({ defaultModel: "deepseek-v4-pro" }),
    async (tmp) => {
      const h = makePoolHarness(tmp);
      assert.equal((await h.spawn("w1")).model, "deepseek-v4-pro");
      assert.equal(h.acp.clients.get("w1").opts.model, "deepseek-v4-pro");
      assert.equal((await h.spawn("w2", { model: "deepseek-flash" })).model, "deepseek-flash");
      assert.equal(h.acp.clients.get("w2").opts.model, "deepseek-flash");
      await h.pool.shutdown();
    },
  ));

  for (const saved of [false, true]) {
    it(`uses the saved sandbox=${saved} when the request names none, and the value of the request otherwise`, withDir(
      () => makeEnabledDir({ sandbox: saved }),
      async (tmp) => {
        const h = makePoolHarness(tmp);
        await h.spawn("w1");
        await h.spawn("w2", { sandbox: !saved });
        assert.equal(h.acp.clients.get("w1").opts.sandbox, saved);
        assert.equal(h.acp.clients.get("w2").opts.sandbox, !saved);
        await h.pool.shutdown();
      },
    ));
  }

  const writeNote = /^Work\n\n[^\n]*file edit tools[^\n]*terminal command[^\n]*$/;
  for (const [label, saved, extra, noted] of [
    ["the saved sandbox is on", true, {}, true],
    ["the request turns the sandbox on", false, { sandbox: true }, true],
    ["permission mode sandbox overrides a sandbox that is off", true, { permissionMode: "sandbox", sandbox: false }, true],
    ["the saved sandbox is off", false, {}, false],
    ["the request turns the sandbox off", true, { sandbox: false }, false],
    ["permission mode full runs without the sandbox", true, { permissionMode: "full", sandbox: true, isolation: "worktree" }, false],
  ]) {
    it(`${noted ? "adds the file edit note to" : "sends only the task in"} the first message when ${label}`, withDir(
      () => makeEnabledDir({ sandbox: saved }),
      async (tmp) => {
        const h = makePoolHarness(tmp);
        await h.spawn("w1", extra);
        const { prompts } = h.acp.clients.get("w1");
        assert.equal(prompts.length, 1);
        if (noted) assert.match(prompts[0], writeNote);
        else assert.equal(prompts[0], "Work");
        await h.pool.shutdown();
      },
    ));
  }

  it("keeps the file edit note out of later messages and of what the pool shows", withDir(
    () => makeEnabledDir({ sandbox: true }),
    async (tmp) => {
      const h = makePoolHarness(tmp);
      const spawned = await h.spawn("w1");
      const client = h.acp.clients.get("w1");
      assert.match(client.prompts[0], writeNote);
      client.resolvePrompt({ stopReason: "end_turn", usage: null, text: "done" });
      await nextTick();
      await h.pool.send({ id: "w1", message: "More" });
      assert.deepEqual(client.prompts.slice(1), ["More"]);
      const shown = [spawned, await h.pool.status({ id: "w1" }), await h.pool.snapshot({ selectedId: "w1" })];
      assert.doesNotMatch(JSON.stringify(shown), /file edit tools/);
      await h.pool.shutdown();
    },
  ));

  it("applies the saved maxWorkers and picks up a change without a restart", withDir(
    () => makeEnabledDir({ maxWorkers: 2 }),
    async (tmp) => {
      const h = makePoolHarness(tmp);
      await h.spawn("w1");
      await h.spawn("w2");
      await assert.rejects(() => h.spawn("w3"), isLimitError(2));
      saveWorkerSettings(tmp, { maxWorkers: 3 });
      assert.equal((await h.spawn("w3")).state, "working");
      await assert.rejects(() => h.spawn("w4"), isLimitError(3));
      await h.pool.shutdown();
    },
  ));

  it("says how to free a place when waiting workers reach the limit", withDir(
    () => makeEnabledDir({ maxWorkers: 1 }),
    async (tmp) => {
      const h = makePoolHarness(tmp);
      await h.spawn("w1");
      h.acp.clients.get("w1").resolvePrompt({ stopReason: "end_turn", usage: null, text: "done" });
      await nextTick();
      assert.equal((await h.pool.status({ id: "w1" })).state, "waiting");
      await assert.rejects(() => h.spawn("w2"), {
        message: "Maximum concurrent workers (1) reached; a waiting worker counts until it is stopped with worker_stop",
      });
      await h.pool.stop({ id: "w1" });
      assert.equal((await h.spawn("w2")).state, "working");
      await h.pool.shutdown();
    },
  ));

  for (const limit of [2, 4]) {
    it(`counts a starting worker once against a limit of ${limit}`, withDir(
      () => makeEnabledDir({ maxWorkers: limit }),
      async (tmp) => {
        const h = makePoolHarness(tmp);
        const held = [];
        for (let i = 1; i < limit; i += 1) held.push(await h.spawnHeld(`held-${i}`));
        assert.equal((await h.spawn("last")).state, "working");
        await assert.rejects(() => h.spawn("extra"), isLimitError(limit));
        for (const { release, pending } of held) {
          release();
          assert.equal((await pending).state, "working");
        }
        await assert.rejects(() => h.spawn("extra"), isLimitError(limit));
        await h.pool.shutdown();
      },
    ));
  }

  it("counts a stopped worker whose ID is being reused as one", withDir(
    () => makeEnabledDir({ maxWorkers: 2 }),
    async (tmp) => {
      const h = makePoolHarness(tmp);
      const first = await h.spawnHeld("held-1");
      first.release();
      await first.pending;
      await h.pool.stop({ id: "held-1" });
      assert.equal(h.pool.hasActiveWorkers(), false);

      const reused = await h.spawnHeld("held-1");
      await h.spawn("w2");
      await assert.rejects(() => h.spawn("w3"), isLimitError(2));
      reused.release();
      await reused.pending;
      await h.pool.shutdown();
    },
  ));

  it("keeps status, send, cancel, diff, snapshot and stop working after the feature is turned off", withDir(
    makeEnabledDir,
    async (tmp) => {
      const h = makePoolHarness(tmp);
      await h.spawn("w1", { isolation: "worktree" });
      saveWorkerSettings(tmp, { enabled: false });

      await assert.rejects(() => h.spawn("w2"), (err) => err instanceof WorkerError && err.kind === "config");
      await h.pool.cancel({ id: "w1" });
      await nextTick();
      assert.equal((await h.pool.status({ id: "w1" })).state, "waiting");
      assert.equal((await h.pool.send({ id: "w1", message: "More" })).state, "working");
      assert.equal((await h.pool.diff({ id: "w1" })).ok, true);
      assert.equal((await h.pool.snapshot()).workers.length, 1);
      assert.equal((await h.pool.stop({ id: "w1", removeWorktree: true })).state, "stopped");
      assert.equal(h.acp.clients.get("w1").closed, true);
      assert.equal(h.pool.hasActiveWorkers(), false);
      await h.pool.shutdown();
    },
  ));
});

const listedModel = (id, reasoning) => ({
  id,
  supported_parameters: ["tools"],
  architecture: { output_modalities: ["text"] },
  reasoning,
});
const LISTED = {
  data: [
    listedModel("maker/levels", { supported_efforts: ["low", "high"], default_effort: "high" }),
    listedModel("maker/no-default", { supported_efforts: ["low"] }),
    listedModel("maker/no-levels"),
  ],
};

describe("WorkerPool provider, model and effort of a spawn", () => {
  const savedOpenRouter = { maxWorkers: 8, provider: "openrouter", defaultModel: "maker/levels", defaultEffort: "low" };

  const withProvider = (saved, run, answer = { json: LISTED }) => async (t) => {
    const server = await listServer(t, () => answer);
    const listed = [];
    const listModels = (id, options) => {
      listed.push(id);
      return listProviderModels(id, { ...options, entryOf: (name) => ({ ...providerOf(name), baseUrl: server.url, baseUrlEnv: null }) });
    };
    const tmp = makeEnabledDir(saved);
    try {
      const h = makePoolHarness(tmp, { env: TWO_KEYS, listModels });
      await run({ ...h, tmp, server, listed });
      await h.pool.shutdown();
    } finally {
      removeTree(tmp);
    }
  };
  const chosen = ({ provider, model, effort }) => [provider, model, effort];
  const refused = async (h, request, pattern) => {
    await assert.rejects(h.spawn("refused", { isolation: "worktree", ...request }), (err) => {
      assert.ok(err instanceof WorkerError, err.stack);
      assert.match(err.message, pattern);
      assert.ok(err.message.length < 400, err.message);
      return true;
    });
    assert.deepEqual([h.worktrees.created, h.acp.spawnCount, h.gateway.added], [[], 0, []]);
    assert.equal(h.pool.hasActiveWorkers(), false);
  };

  for (const [label, saved] of [["DeepSeek", { maxWorkers: 8 }], ["another provider", savedOpenRouter]]) {
    it(`runs a built-in model on DeepSeek without asking for the list when ${label} is saved`, withProvider(saved, async (h) => {
      for (const model of ["deepseek-flash", "deepseek-v4-pro"]) {
        assert.deepEqual(chosen(await h.spawn(model, { model })), ["deepseek", model, null]);
        assert.deepEqual(chosen(await h.spawn(`${model}-2`, { model, provider: "deepseek", effort: "max" })), ["deepseek", model, "max"]);
      }
      assert.deepEqual(h.listed, []);
    }));
  }

  it("uses the saved provider for another model, and the saved effort only with the saved model", withProvider(savedOpenRouter, async (h) => {
    assert.deepEqual(chosen(await h.spawn("w1", { model: "maker/no-default" })), ["openrouter", "maker/no-default", null]);
    assert.deepEqual(chosen(await h.spawn("w2", { model: "maker/levels" })), ["openrouter", "maker/levels", "high"]);
    assert.deepEqual(chosen(await h.spawn("w3")), ["openrouter", "maker/levels", "low"]);
    assert.deepEqual(chosen(await h.spawn("w4", { provider: "openrouter" })), ["openrouter", "maker/levels", "low"]);
    assert.deepEqual(chosen(await h.spawn("w5", { effort: "high" })), ["openrouter", "maker/levels", "high"]);
    assert.deepEqual([...new Set(h.listed)], ["openrouter"]);
    assert.equal(h.server.requests.length, 1);
    assert.equal(h.acp.clients.get("w1").opts.model, "maker/no-default");
    assert.deepEqual(h.gateway.added.map((route) => [route.provider, route.spec.id, route.effort]).slice(0, 3), [
      ["openrouter", "maker/no-default", null],
      ["openrouter", "maker/levels", "high"],
      ["openrouter", "maker/levels", "low"],
    ]);
  }));

  it("uses the provider of the request before the saved one, and sends no effort for a model without levels", withProvider({}, async (h) => {
    const spawned = await h.spawn("w1", { provider: "openrouter", model: "maker/no-levels" });
    assert.deepEqual(chosen(spawned), ["openrouter", "maker/no-levels", null]);
  }));

  it("keeps the saved provider for a saved model that has the name of a built-in one", withProvider(
    { provider: "openrouter", defaultModel: "deepseek-flash" },
    async (h) => {
      assert.deepEqual(chosen(await h.spawn("w1")), ["openrouter", "deepseek-flash", null]);
      assert.deepEqual(chosen(await h.spawn("w2", { model: "deepseek-flash" })), ["deepseek", "deepseek-flash", null]);
      assert.deepEqual(h.listed, ["openrouter"]);
    },
    { json: { data: [listedModel("deepseek-flash")] } },
  ));

  it("asks for the provider of another model when none is saved, and lists nothing", withProvider({}, async (h) => {
    fs.writeFileSync(path.join(h.tmp, "onboarding.json"), JSON.stringify({ version: 1, workers: { enabled: true } }));
    await refused(h, { model: "maker/levels" }, /maker\/levels.*provider.*deepseek, openrouter, opencode, commandcode, anthropic/);
    assert.deepEqual(h.listed, []);
    assert.deepEqual(chosen(await h.spawn("w1")), ["deepseek", "deepseek-flash", null]);
  }));

  it("asks for a model when the provider of the request is not the saved one", withProvider({}, async (h) => {
    await refused(h, { provider: "openrouter" }, /model.*node ".*ignis-workers\.mjs" models --provider openrouter/);
    assert.deepEqual(h.listed, []);
  }));

  it("never looks for a model at another provider than the chosen one", withProvider({}, async (h) => {
    await refused(h, { model: "maker/other" }, /DeepSeek has no model "maker\/other".*node ".*ignis-workers\.mjs" models --provider deepseek/);
    assert.deepEqual(h.listed, ["deepseek"]);
  }, { json: { data: [{ id: "deepseek-flash" }] } }));

  for (const [label, request, pattern] of [
    ["an effort that a listed model does not have", { provider: "openrouter", model: "maker/levels", effort: "max" }, /"max".*low, high/],
    ["an effort that a built-in model does not have", { model: "deepseek-flash", effort: "medium" }, /"medium".*low, high, max/],
    ["any effort for a model without known levels", { provider: "openrouter", model: "maker/no-levels", effort: "low" }, /no known effort levels/],
    ["a model that the provider does not have", { provider: "openrouter", model: "maker/gone" }, /OpenRouter has no model "maker\/gone".*node ".*ignis-workers\.mjs" models --provider openrouter/],
    ["an unknown provider", { provider: "nobody", model: "maker/levels" }, /nknown provider/],
  ]) {
    it(`refuses ${label} before the worktree and the route are made`, withProvider({}, (h) => refused(h, request, pattern)));
  }

  it("says that the list cannot be read, and the built-in models still start", withProvider({}, async (h) => {
    await refused(h, { provider: "openrouter", model: "maker/levels" }, /list of OpenRouter could not be read.*HTTP 503/);
    await refused(
      h,
      { provider: "deepseek", model: "deepseek-new" },
      /deepseek-new.*deepseek-flash, deepseek-v4-pro.*list of DeepSeek could not be read.*HTTP 503/,
    );
    assert.deepEqual(chosen(await h.spawn("w1", { model: "deepseek-flash" })), ["deepseek", "deepseek-flash", null]);
  }, { status: 503, json: { error: "text of the provider" } }));

  it("reserves the ID and the place before the list is there, and gives them free when it fails", withDir(
    () => makeEnabledDir({ maxWorkers: 1 }),
    async (tmp) => {
      const waiting = [];
      const h = makePoolHarness(tmp, {
        env: TWO_KEYS,
        listModels: () => new Promise((resolve, reject) => waiting.push({ resolve, reject })),
      });
      const request = { provider: "openrouter", model: WITHOUT_PRICES.id };
      const first = h.spawn("w1", request);
      first.catch(() => {});
      await nextTick();
      assert.equal(waiting.length, 1);
      await assert.rejects(h.spawn("w1", request), /already starting/);
      await assert.rejects(h.spawn("w2", { model: "deepseek-flash" }), isLimitError(1));
      waiting[0].reject(new WorkerError("config", "no list"));
      await assert.rejects(first, /no list/);

      const second = h.spawn("w1", request);
      await nextTick();
      waiting[1].resolve({ models: [WITHOUT_PRICES], source: "live", error: null });
      assert.equal((await second).model, WITHOUT_PRICES.id);
      await h.pool.shutdown();
    },
  ));

  it("starts nothing when the broker stops during the wait for the list", withDir(makeEnabledDir, async (tmp) => {
    let answer;
    const h = makePoolHarness(tmp, { env: TWO_KEYS, listModels: () => new Promise((resolve) => (answer = resolve)) });
    const pending = h.spawn("w1", { provider: "openrouter", model: WITHOUT_PRICES.id });
    pending.catch(() => {});
    await nextTick();
    await h.pool.shutdown();
    assert.equal(typeof answer, "function");
    answer({ models: [WITHOUT_PRICES], source: "live", error: null });
    await assert.rejects(pending, /broker is stopping/);
    assert.deepEqual([h.gateway.created, h.acp.spawnCount], [0, 0]);
  }));
});

const isStoppedWhileStarting = (err) =>
  err instanceof WorkerError && err.kind === "conflict" && /stopped while it was starting/.test(err.message);

describe("WorkerPool with a worker that is starting", () => {
  for (const [label, end] of [
    ["its start ends well afterwards", (held) => held.release()],
    ["its start fails afterwards", (held) => held.fail(new Error("ACP worker client closed"))],
  ]) {
    it(`keeps a stopped worker stopped and starts no turn when ${label}`, withDir(makeEnabledDir, async (tmp) => {
      const h = makePoolHarness(tmp);
      const held = await h.spawnHeld("held-1");
      const stopped = await h.pool.stop({ id: "held-1" });
      assert.deepEqual([stopped.state, stopped.lastError, held.client.closed], ["stopped", null, true]);
      assert.equal(h.pool.hasActiveWorkers(), false);

      end(held);
      await assert.rejects(held.pending, isStoppedWhileStarting);
      const { state, lastError, turns } = await h.pool.status({ id: "held-1" });
      assert.deepEqual({ state, lastError, turns }, { state: "stopped", lastError: null, turns: 0 });
      assert.deepEqual(held.client.prompts, []);
      await h.pool.shutdown();
    }));
  }

  it("starts no turn when the stop comes between the end of the start and the first turn", withDir(makeEnabledDir, async (tmp) => {
    const h = makePoolHarness(tmp);
    for (let steps = 0; steps <= 8; steps += 1) {
      const held = await h.spawnHeld("held-1", { wait: true });
      held.release();
      for (let i = 0; i < steps; i += 1) await null;
      assert.equal((await h.pool.stop({ id: "held-1" })).state, "stopped");
      const turnRan = held.client.prompts.length === 1;
      await assert.rejects(held.pending, turnRan ? /client closed/ : isStoppedWhileStarting, `after ${steps} steps`);
      assert.equal((await h.pool.status({ id: "held-1" })).turns, turnRan ? 1 : 0);
    }
    await h.pool.shutdown();
  }));

  it("gives the ID free when the stop has answered, and the old worker does not touch the new one", withDir(
    () => makeEnabledDir({ maxWorkers: 1 }),
    async (tmp) => {
      const h = makePoolHarness(tmp);
      const old = await h.spawnHeld("held-1");
      await h.pool.stop({ id: "held-1" });

      const next = await h.spawnHeld("held-1", { sandbox: false });
      old.client.emit("message", { text: "late" });
      old.client.triggerExit({ code: 1, signal: null, error: new Error("late exit") });
      old.fail(new Error("late failure"));
      await assert.rejects(old.pending, isStoppedWhileStarting);
      await assert.rejects(() => h.spawn("other"), isLimitError(1));

      const starting = await h.pool.status({ id: "held-1" });
      assert.deepEqual([starting.state, starting.lastError, starting.events], ["starting", null, []]);
      next.release();
      assert.equal((await next.pending).state, "working");
      assert.deepEqual([old.client.prompts, next.client.prompts, next.client.closed], [[], ["Work"], false]);
      await h.pool.shutdown();
    },
  ));

  it("refuses a second spawn with the ID of a worker that is starting", withDir(makeEnabledDir, async (tmp) => {
    const h = makePoolHarness(tmp);
    const held = await h.spawnHeld("held-1");
    await assert.rejects(() => h.spawn("held-1"), (err) => err instanceof WorkerError && err.kind === "conflict");
    held.release();
    assert.equal((await held.pending).state, "working");
    await h.pool.shutdown();
  }));

  it("refuses a cancel, records no request for it and lets the start go on", withDir(makeEnabledDir, async (tmp) => {
    const h = makePoolHarness(tmp);
    const held = await h.spawnHeld("held-1");
    await assert.rejects(
      h.pool.cancel({ id: "held-1" }),
      (err) => err instanceof WorkerError && err.kind === "conflict" && /still starting.*stop/.test(err.message),
    );
    const { state, events } = await h.pool.status({ id: "held-1" });
    assert.deepEqual([state, events, held.client.cancelled], ["starting", [], 0]);
    held.release();
    assert.equal((await held.pending).state, "working");
    await h.pool.shutdown();
  }));

  it("keeps the error of a start that fails by itself, also when its process ended without one", withDir(makeEnabledDir, async (tmp) => {
    const h = makePoolHarness(tmp);
    const held = await h.spawnHeld("held-1");
    held.client.triggerExit({ code: null, signal: "SIGTERM", error: null });
    held.fail(new Error("initialize timed out"));
    await assert.rejects(held.pending, { name: "Error", message: "initialize timed out" });
    const { state, lastError } = await h.pool.status({ id: "held-1" });
    assert.deepEqual([state, lastError], ["error", "initialize timed out"]);
    await h.pool.shutdown();
  }));
});

describe("WorkerPool gateway routes", () => {
  const tokenOf = (h, id) => h.acp.clients.get(id).opts.gatewayToken;
  const openTokens = (h) => [...h.gateway.routes.keys()];

  it("gives each worker a route of its own with its provider, model, effort and key", withDir(makeEnabledDir, async (tmp) => {
    const spec = WITHOUT_PRICES;
    const h = makePoolHarness(tmp, {
      env: { DEEPSEEK_API_KEY: "sk-deepseek", OPENROUTER_API_KEY: "sk-openrouter" },
      listModels: listOf(spec),
    });
    await h.spawn("w1");
    await h.spawnHeld("held-1", { provider: "openrouter", model: spec.id });
    assert.deepEqual(
      h.gateway.added.map((route) => [route.provider, route.spec.id, route.effort, route.apiKey]),
      [["deepseek", "deepseek-flash", null, "sk-deepseek"], ["openrouter", spec.id, "high", "sk-openrouter"]],
    );
    const [first, second] = h.gateway.added;
    assert.match(first.sessionId, /^[0-9a-f-]{36}$/);
    assert.notEqual(first.sessionId, second.sessionId);
    assert.deepEqual([tokenOf(h, "w1"), tokenOf(h, "held-1")], [first.token, second.token]);
    assert.deepEqual(h.gateway.keys, [["deepseek", "sk-deepseek"], ["openrouter", "sk-openrouter"]]);
    assert.equal(h.gateway.instances[0].opts.apiKey, undefined);
    await h.pool.shutdown();
  }));

  it("asks for the key of the provider of the worker", withDir(makeEnabledDir, async (tmp) => {
    const h = makePoolHarness(tmp);
    await assert.rejects(h.spawn("w1", { provider: "openrouter", model: "maker/any" }), {
      name: "WorkerError",
      message:
        `OPENROUTER_API_KEY not configured in environment or ~/.ignis-broker/.env; save it with: node "${pluginScript("ignis-workers.mjs")}" key set openrouter`,
    });
    assert.equal(h.gateway.created, 0);
  }));

  it("removes the route at a stop, before the process has ended, and lets other workers start meanwhile", withDir(
    makeEnabledDir,
    async (tmp) => {
      const h = makePoolHarness(tmp);
      await h.spawn("w1");
      await h.spawn("w2");
      const old = h.acp.clients.get("w1");
      const release = holdClose(old);
      const stopping = h.pool.stop({ id: "w1" });
      assert.deepEqual(openTokens(h), [tokenOf(h, "w2")]);

      await h.spawn("w3");
      await h.spawn("w1");
      const open = ["w2", "w3", "w1"].map((id) => tokenOf(h, id));
      assert.deepEqual(openTokens(h), open);
      release();
      await stopping;
      old.triggerExit({ code: 1, signal: null, error: new Error("late exit") });
      assert.deepEqual(openTokens(h), open);
      await h.pool.shutdown();
    },
  ));

  for (const [label, info] of [
    ["with an error", { code: 1, signal: null, error: new Error("crash") }],
    ["with code 0", { code: 0, signal: null, error: null }],
  ]) {
    it(`removes the route when the process exits ${label}, and keeps its token masked`, withDir(makeEnabledDir, async (tmp) => {
      const h = makePoolHarness(tmp);
      await h.spawn("w1");
      await h.spawn("w2");
      h.acp.clients.get("w1").triggerExit(info);
      assert.deepEqual(openTokens(h), [tokenOf(h, "w2")]);
      h.acp.clients.get("w2").emit("tool_call", { title: `${tokenOf(h, "w1")} ${tokenOf(h, "w2")}` });
      assert.equal((await h.pool.status({ id: "w2" })).events.at(-1).data.title, "*** ***");
      await h.pool.shutdown();
    }));
  }

  it("removes the route when the start fails, before the process has ended", withDir(makeEnabledDir, async (tmp) => {
    const h = makePoolHarness(tmp);
    const held = await h.spawnHeld("held-1");
    assert.equal(openTokens(h).length, 1);
    const release = holdClose(held.client);
    held.fail(new Error("initialize timed out"));
    await nextTick();
    assert.deepEqual(openTokens(h), []);
    release();
    await assert.rejects(held.pending, /initialize timed out/);
    await h.pool.shutdown();
  }));

  it("removes the route of every worker at a shutdown, before its process has ended", withDir(makeEnabledDir, async (tmp) => {
    const h = makePoolHarness(tmp);
    await h.spawn("w1");
    await h.spawn("w2");
    const releases = ["w1", "w2"].map((id) => holdClose(h.acp.clients.get(id)));
    const shutdown = h.pool.shutdown();
    const open = openTokens(h);
    for (const release of releases) release();
    await shutdown;
    assert.deepEqual(open, []);
  }));

  const fail = () => {
    throw new Error("cannot be made");
  };
  for (const [part, options] of [
    ["client", { acpFactory: fail }],
    ["worktree", { worktreeOps: { createWorktree: fail } }],
  ]) {
    it(`leaves no route when the ${part} of the worker cannot be made`, withDir(makeEnabledDir, async (tmp) => {
      const gateway = {};
      const pool = new WorkerPool({
        home: tmp,
        dataDir: tmp,
        env: { DEEPSEEK_API_KEY: "sk-test" },
        gatewayFactory: makeFakeGatewayFactory(gateway),
        worktreeOps: makeFakeWorktreeOps(),
        acpFactory: makeFakeAcpFactory(),
        ...options,
      });
      await assert.rejects(pool.spawn({ id: "w1", task: "Work", cwd: tmp }), /cannot be made/);
      assert.deepEqual([gateway.added.length, gateway.routes.size], [1, 0]);
      await pool.shutdown();
    }));
  }
});

const isWithoutTurn = (state) => (err) =>
  err instanceof WorkerError && err.kind === "conflict" && err.message.includes("no turn to cancel") && err.message.includes(`"${state}"`);

describe("WorkerPool cancel of a worker without a turn", () => {
  for (const [state, end] of [
    ["waiting", (h) => h.acp.clients.get("w1").resolvePrompt({ stopReason: "end_turn", usage: null, text: "" })],
    ["error", (h) => h.acp.clients.get("w1").rejectPrompt(new Error("turn failed"))],
    ["stopped", (h) => h.pool.stop({ id: "w1" })],
  ]) {
    it(`refuses the cancel of a worker that is ${state} in the pool and in both tools, and records no request`, withDir(makeEnabledDir, async (tmp) => {
      const h = makePoolHarness(tmp);
      await h.spawn("w1");
      await end(h);
      await nextTick();
      const before = await h.pool.status({ id: "w1" });
      assert.equal(before.state, state);

      await assert.rejects(h.pool.cancel({ id: "w1" }), isWithoutTurn(state));
      await assert.rejects(handleWorkerToolCall(h.pool, "worker_cancel", { id: "w1" }), isWithoutTurn(state));
      await assert.rejects(
        handleWorkerToolCall(h.pool, "worker_ui_action", { action: "cancel", id: "w1" }),
        isWithoutTurn(state),
      );
      assert.deepEqual(await h.pool.status({ id: "w1" }), before);
      assert.equal(h.acp.clients.get("w1").cancelled, 0);
      await h.pool.shutdown();
    }));
  }

  it("either cancels or refuses when the turn ends in the same moment, and the worker stays usable", withDir(makeEnabledDir, async (tmp) => {
    const h = makePoolHarness(tmp);
    await h.spawn("w1");
    const client = h.acp.clients.get("w1");
    const outcomes = new Set();
    for (let steps = 0; steps <= 8; steps += 1) {
      client.resolvePrompt({ stopReason: "end_turn", usage: null, text: "" });
      for (let i = 0; i < steps; i += 1) await null;
      const { state } = await h.pool.status({ id: "w1", includeEvents: false });
      const requests = async () =>
        (await h.pool.status({ id: "w1" })).events.filter((ev) => ev.data.event === "cancel_requested").length;
      const before = await requests();
      const outcome = await h.pool.cancel({ id: "w1" }).then(() => "cancelled", (err) => {
        assert.ok(isWithoutTurn("waiting")(err), `after ${steps} steps, seen as ${state}: ${err}`);
        return "refused";
      });
      outcomes.add(outcome);
      assert.equal((await requests()) - before, outcome === "cancelled" ? 1 : 0);
      await nextTick();
      assert.equal((await h.pool.send({ id: "w1", message: "More" })).state, "working");
    }
    assert.deepEqual([...outcomes], ["cancelled", "refused"]);
    await h.pool.shutdown();
  }));
});

function holdClose(client) {
  let release;
  const held = new Promise((resolve) => {
    release = resolve;
  });
  client.close = () => held;
  return release;
}

async function hasSettled(promise) {
  let settled = false;
  promise.then(() => {
    settled = true;
  });
  for (let i = 0; i < 3; i += 1) await nextTick();
  return settled;
}

const CRASHING_DAEMON = `
import fs from "node:fs";
import path from "node:path";
import { AcpWorkerClient } from ${JSON.stringify(new URL("../scripts/workers/acp-client.mjs", import.meta.url).href)};
import { WorkerPool } from ${JSON.stringify(new URL("../scripts/workers/pool.mjs", import.meta.url).href)};
const dir = import.meta.dirname;
const pool = new WorkerPool({
  home: dir,
  dataDir: dir,
  env: { DEEPSEEK_API_KEY: "test-key" },
  gatewayFactory: () => ({
    start: async () => ({ url: "http://127.0.0.1:1/v1", token: "gw-token" }),
    close: async () => {},
    addRoute: () => ({ token: "gw-route-token" }),
    removeRoute: () => {},
    setProviderKey: () => {},
  }),
  acpFactory: (options) => new AcpWorkerClient({ ...options, agyCmd: path.join(dir, "agy.mjs") }),
});
process.on("uncaughtException", async (err) => {
  if (err.message !== "crash") console.error(err);
  await Promise.race([pool.shutdown(), new Promise((resolve) => setTimeout(resolve, 5000))]);
  process.exit(err.message === "crash" ? 7 : 1);
});
await pool.spawn({ id: "w1", task: "Work", cwd: dir, isolation: "shared" });
while (!fs.existsSync(path.join(dir, "child.pid"))) await new Promise((resolve) => setTimeout(resolve, 25));
pool.stop({ id: "w1" });
process.nextTick(() => {
  throw new Error("crash");
});
`;

const AGY_WITH_A_CHILD = `
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
const file = import.meta.filename;
const role = process.argv[2] === "child" ? "child" : "agy";
process.on("SIGTERM", () => {});
setTimeout(() => process.exit(), 60000);
if (role === "agy") {
  spawn(process.execPath, [file, "child"], { stdio: "ignore", windowsHide: true, detached: process.platform === "win32" });
  readline.createInterface({ input: process.stdin }).on("line", (line) => {
    const { id, method } = JSON.parse(line);
    if (id === undefined || method === "session/prompt") return;
    const result = method === "initialize" ? { protocolVersion: 1 } : { sessionId: "sess-1" };
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
  });
}
const pidFile = path.join(path.dirname(file), role + ".pid");
fs.writeFileSync(pidFile + ".tmp", String(process.pid));
fs.renameSync(pidFile + ".tmp", pidFile);
`;

const AGY_THAT_FAILS_A_TURN = `
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
setTimeout(() => process.exit(), 60000);
const pidFile = path.join(import.meta.dirname, "agy.pid");
fs.writeFileSync(pidFile + ".tmp", String(process.pid));
fs.renameSync(pidFile + ".tmp", pidFile);
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method } = JSON.parse(line);
  if (id === undefined) return;
  const answer = method === "session/prompt" ? { error: { code: -32000, message: "example failure" } } : { result: { protocolVersion: 1, sessionId: "sess-1" } };
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, ...answer }) + "\\n");
});
`;

describe("WorkerPool after a failed turn", () => {
  const errorPosts = (h) => h.pool.workerPosts().filter(({ kind }) => kind === "error").map(({ text }) => text);
  const failTurn = async (h) => {
    const client = h.acp.clients.get("w1");
    let closes = 0;
    const release = holdClose(client);
    const { close } = client;
    client.close = () => {
      closes += 1;
      return close();
    };
    client.rejectPrompt(new Error("first failure"));
    await nextTick();
    return { client, release, closes: () => closes };
  };

  it("closes the client, frees its place, and keeps the first message when that program ends", withDir(() => makeEnabledDir({ maxWorkers: 1 }), async (tmp) => {
    const h = makePoolHarness(tmp);
    await h.spawn("w1", { isolation: "worktree" });
    const { client, release, closes } = await failTurn(h);
    assert.equal(closes(), 1);
    await h.spawn("w2");
    for (const error of [null, new Error("the program ended")]) client.triggerExit({ code: 1, signal: null, error });
    release();
    await nextTick();
    const { state, lastError, events } = await h.pool.status({ id: "w1" });
    assert.deepEqual([state, lastError], ["error", "first failure"]);
    assert.deepEqual(events.filter(({ type }) => type === "error").map(({ data }) => data.message), ["first failure"]);
    assert.deepEqual(errorPosts(h), ["first failure"]);
    assert.equal((await h.pool.diff({ id: "w1", mode: "apply" })).ok, true);
    assert.equal((await h.pool.stop({ id: "w1", removeWorktree: true })).worktreeRemoved, true);
    await h.pool.shutdown();
  }));

  for (const [name, end] of [
    ["a stop", (h) => h.pool.stop({ id: "w1" })],
    ["a shutdown", (h) => h.pool.shutdown()],
    ["a stop and then a shutdown", (h) => Promise.all([h.pool.stop({ id: "w1" }), h.pool.shutdown()])],
  ]) {
    it(`makes ${name} wait for the client that is closing, and reports the failure once`, withDir(makeEnabledDir, async (tmp) => {
      const h = makePoolHarness(tmp);
      await h.spawn("w1");
      const { release, closes } = await failTurn(h);
      assert.equal(closes(), 1);
      const ending = end(h);
      assert.equal(await hasSettled(ending), false);
      release();
      await ending;
      assert.deepEqual(errorPosts(h), ["first failure"]);
      await h.pool.shutdown();
    }));
  }

  it("ends also when the client cannot be closed", withDir(makeEnabledDir, async (tmp) => {
    const h = makePoolHarness(tmp);
    await h.spawn("w1");
    const client = h.acp.clients.get("w1");
    let closes = 0;
    client.close = () => {
      closes += 1;
      throw new Error("kill failed");
    };
    client.rejectPrompt(new Error("first failure"));
    await nextTick();
    assert.equal(closes, 1);
    assert.equal((await h.pool.status({ id: "w1" })).lastError, "first failure");
    await h.pool.shutdown();
  }));

  it("ends a real agy that failed a turn and still runs", withDir(makeEnabledDir, async (tmp) => {
    fs.writeFileSync(path.join(tmp, "agy.mjs"), AGY_THAT_FAILS_A_TURN);
    const pool = new WorkerPool({
      home: tmp,
      dataDir: tmp,
      env: { DEEPSEEK_API_KEY: "sk-test" },
      gatewayFactory: makeFakeGatewayFactory(),
      acpFactory: (options) => new AcpWorkerClient({ ...options, agyCmd: path.join(tmp, "agy.mjs") }),
    });
    try {
      await assert.rejects(pool.spawn({ id: "w1", task: "Work", cwd: tmp, isolation: "shared", wait: true }), /^Error: example failure$/);
      const pid = Number(fs.readFileSync(path.join(tmp, "agy.pid"), "utf8"));
      await waitUntil("agy to end", () => !isPidAlive(pid), 10_000);
      await nextTick();
      const { state, lastError } = await pool.status({ id: "w1" });
      assert.deepEqual([state, lastError], ["error", "example failure"]);
      assert.equal(pool.workerPosts().filter(({ kind }) => kind === "error").length, 1);
    } finally {
      await pool.shutdown();
    }
  }));
});

const isBrokerStopping = (err) =>
  err instanceof WorkerError && err.kind === "conflict" && /broker is stopping/.test(err.message);

describe("WorkerPool shutdown while a worker is ending", () => {
  it("waits for a stop that is running and for the removal of its worktree", withDir(makeEnabledDir, async (tmp) => {
    const h = makePoolHarness(tmp);
    await h.spawn("w1", { isolation: "worktree" });
    const release = holdClose(h.acp.clients.get("w1"));
    const stopping = h.pool.stop({ id: "w1", removeWorktree: true });
    const shutdown = h.pool.shutdown();
    assert.equal(await hasSettled(shutdown), false);
    release();
    await shutdown;
    assert.equal(h.worktrees.removed.length, 1);
    const { state, worktreeRemoved } = await stopping;
    assert.deepEqual([state, worktreeRemoved], ["stopped", true]);
  }));

  it("waits for a stop that is running when its ID is in use again", withDir(makeEnabledDir, async (tmp) => {
    const h = makePoolHarness(tmp);
    await h.spawn("w2");
    const releaseOld = holdClose(h.acp.clients.get("w2"));
    const stoppingOld = h.pool.stop({ id: "w2" });
    await h.spawn("w2");
    const shutdown = h.pool.shutdown();
    assert.equal(await hasSettled(shutdown), false);
    releaseOld();
    await shutdown;
    await stoppingOld;
    assert.equal(h.acp.clients.get("w2").closed, true);
  }));

  it("ends also when the stop it waits for fails", withDir(makeEnabledDir, async (tmp) => {
    const h = makePoolHarness(tmp);
    await h.spawn("w1");
    let fail;
    h.acp.clients.get("w1").close = () => new Promise((resolve, reject) => {
      fail = reject;
    });
    const stopping = h.pool.stop({ id: "w1" });
    const shutdown = h.pool.shutdown();
    assert.equal(await hasSettled(shutdown), false);
    fail(new Error("kill failed"));
    await shutdown;
    assert.equal((await stopping).state, "stopped");
    assert.equal(h.gateway.closed, 1);
  }));

  it("ends also when the removal of the worktree throws, and the stop tells its caller", withDir(makeEnabledDir, async (tmp) => {
    const h = makePoolHarness(tmp);
    await h.spawn("w1", { isolation: "worktree" });
    h.worktrees.removeError = new Error("removal failed");
    const release = holdClose(h.acp.clients.get("w1"));
    const refused = assert.rejects(h.pool.stop({ id: "w1", removeWorktree: true }), /removal failed/);
    const shutdown = h.pool.shutdown();
    assert.equal(await hasSettled(shutdown), false);
    release();
    await shutdown;
    await refused;
    assert.equal(h.gateway.closed, 1);
  }));

  it("waits in a second shutdown for the workers and the gateway that the first one closes", withDir(makeEnabledDir, async (tmp) => {
    const h = makePoolHarness(tmp);
    await h.spawn("w1");
    const releaseWorker = holdClose(h.acp.clients.get("w1"));
    const releaseGateway = holdClose(h.gateway.instances[0]);
    const first = h.pool.shutdown();
    const second = h.pool.shutdown();
    assert.equal(await hasSettled(second), false);
    releaseWorker();
    assert.equal(await hasSettled(second), false);
    const third = h.pool.shutdown();
    assert.equal(await hasSettled(third), false);
    releaseGateway();
    await Promise.all([first, second, third]);
  }));

  it("refuses a spawn that waits for the gateway, closes that gateway and starts nothing", withDir(makeEnabledDir, async (tmp) => {
    const tracker = {};
    const makeGateway = makeFakeGatewayFactory(tracker);
    let gatewayStarts;
    const h = makePoolHarness(tmp, {
      gatewayFactory: (opts) => {
        const gateway = makeGateway(opts);
        const start = gateway.start.bind(gateway);
        gateway.start = () => new Promise((resolve) => {
          gatewayStarts = () => resolve(start());
        });
        return gateway;
      },
    });
    const refused = assert.rejects(h.spawn("w1", { isolation: "worktree" }), isBrokerStopping);
    await nextTick();
    const shutdown = h.pool.shutdown();
    assert.equal(await hasSettled(shutdown), false);
    gatewayStarts();
    await shutdown;
    assert.equal(tracker.closed, 1);
    await refused;
    assert.deepEqual([h.worktrees.created, h.acp.spawnCount, h.pool.hasActiveWorkers()], [[], 0, false]);
  }));

  it("refuses a spawn that has the gateway but no worker yet, and every spawn after a shutdown", withDir(makeEnabledDir, async (tmp) => {
    const h = makePoolHarness(tmp);
    await h.spawn("w1");
    const refused = assert.rejects(h.spawn("w2", { isolation: "worktree" }), isBrokerStopping);
    await h.pool.shutdown();
    await refused;
    await assert.rejects(h.spawn("w3", { isolation: "worktree" }), isBrokerStopping);
    assert.deepEqual([h.worktrees.created, h.acp.spawnCount, h.gateway.created, h.gateway.closed], [[], 1, 1, 1]);
  }));

  it("waits for a start that is being given up", withDir(makeEnabledDir, async (tmp) => {
    const h = makePoolHarness(tmp);
    const held = await h.spawnHeld("held-1");
    const release = holdClose(held.client);
    held.fail(new Error("initialize timed out"));
    await nextTick();
    const shutdown = h.pool.shutdown();
    assert.equal(await hasSettled(shutdown), false);
    release();
    await shutdown;
    await assert.rejects(held.pending, /initialize timed out/);
  }));

  it("answers a second stop at once, and a stop after a shutdown", withDir(makeEnabledDir, async (tmp) => {
    const h = makePoolHarness(tmp);
    await h.spawn("w1");
    const release = holdClose(h.acp.clients.get("w1"));
    const first = h.pool.stop({ id: "w1" });
    assert.equal((await h.pool.stop({ id: "w1" })).state, "stopped");
    assert.equal(await hasSettled(first), false);
    release();
    await first;
    await h.pool.shutdown();
    assert.equal((await h.pool.stop({ id: "w1" })).state, "stopped");
  }));

  it("leaves no agy and no child of it when the daemon crashes during a stop", withDir(makeEnabledDir, async (tmp) => {
    fs.writeFileSync(path.join(tmp, "agy.mjs"), AGY_WITH_A_CHILD);
    const daemon = path.join(tmp, "daemon.mjs");
    fs.writeFileSync(daemon, CRASHING_DAEMON);
    const run = runNode(daemon, [], { cwd: tmp, timeoutMs: 30_000 });
    const pids = ["agy.pid", "child.pid"]
      .map((name) => path.join(tmp, name))
      .filter((file) => fs.existsSync(file))
      .map((file) => Number(fs.readFileSync(file, "utf8")));
    try {
      assert.equal(run.status, 7, describeRun(run));
      assert.equal(pids.length, 2);
      await waitUntil("agy and its child to end", () => !pids.some(isPidAlive), 5000);
    } finally {
      for (const pid of pids) killIfOwn(pid, tmp);
    }
  }));
});

const isStillInUse = (worktreePath) => (err) =>
  err instanceof WorkerError &&
  err.kind === "conflict" &&
  /removal.*failed/i.test(err.message) &&
  err.message.includes(worktreePath);

async function occupyWorktree(worktreePath) {
  if (process.platform !== "win32") {
    let busy = true;
    return {
      removeWorktree: (options) => {
        if (!busy) return removeWorktree(options);
        for (const name of fs.readdirSync(worktreePath)) {
          if (name !== ".git") fs.rmSync(path.join(worktreePath, name), { recursive: true });
        }
        return false;
      },
      release: async () => {
        busy = false;
      },
    };
  }
  const user = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], {
    cwd: worktreePath,
    stdio: "ignore",
    windowsHide: true,
  });
  await once(user, "spawn");
  return {
    removeWorktree,
    release: async () => {
      if (user.exitCode !== null || user.signalCode !== null) return;
      const ended = once(user, "exit");
      user.kill();
      await ended;
    },
  };
}

describe("WorkerPool worktree removal", () => {
  it("says that a worktree in use stays, applies nothing from it, and removes it when stop is repeated", withDir(
    makeEnabledDir,
    async (tmp) => {
      const repo = path.join(tmp, "repo");
      const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8", windowsHide: true });
      fs.mkdirSync(repo);
      git("init", "--quiet");
      fs.writeFileSync(path.join(repo, "kept.txt"), "kept\n");
      git("add", ".");
      git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--quiet", "-m", "initial");

      let occupant = null;
      const pool = new WorkerPool({
        home: tmp,
        dataDir: tmp,
        env: { DEEPSEEK_API_KEY: "sk-test" },
        gatewayFactory: makeFakeGatewayFactory(),
        acpFactory: makeFakeAcpFactory(),
        worktreeOps: { removeWorktree: (options) => occupant.removeWorktree(options) },
      });
      try {
        const { cwd: worktreePath } = await pool.spawn({ id: "w1", task: "Work", cwd: repo });
        occupant = await occupyWorktree(worktreePath);

        const failed = await pool.stop({ id: "w1", removeWorktree: true });
        assert.equal(failed.worktreeRemoved, false);
        assert.ok(failed.worktreeError.includes(worktreePath), failed.worktreeError);
        assert.match(failed.worktreeError, /could not be removed.*Repeat the stop with removeWorktree/);
        assert.equal(fs.existsSync(worktreePath), true);

        await assert.rejects(pool.diff({ id: "w1", mode: "apply" }), isStillInUse(worktreePath));
        assert.equal(git("status", "--porcelain"), "");
        assert.equal(fs.readFileSync(path.join(repo, "kept.txt"), "utf8"), "kept\n");

        await occupant.release();
        const removed = await pool.stop({ id: "w1", removeWorktree: true });
        assert.equal(removed.worktreeRemoved, true);
        assert.equal(removed.worktreeError, null);
        assert.equal(fs.existsSync(worktreePath), false);
      } finally {
        await occupant?.release();
        await pool.shutdown();
      }
    },
  ));

  it("gives no diff in any form and keeps the ID taken after a removal that failed", withDir(
    makeEnabledDir,
    async (tmp) => {
      const h = makePoolHarness(tmp);
      const { cwd: worktreePath } = await h.spawn("w1", { isolation: "worktree" });
      h.worktrees.inUse = true;
      await h.pool.stop({ id: "w1", removeWorktree: true });
      h.worktrees.diffed.length = 0;

      for (const mode of ["diff", "check", "apply"]) {
        await assert.rejects(h.pool.diff({ id: "w1", mode }), isStillInUse(worktreePath));
      }
      assert.equal((await h.pool.status({ id: "w1", includeDiff: true })).diff, null);
      assert.equal((await h.pool.status({ includeDiff: true })).workers[0].diff, null);
      assert.equal((await h.pool.snapshot({ selectedId: "w1" })).selected.diff, null);
      assert.deepEqual([h.worktrees.applied, h.worktrees.diffed], [[], []]);
      for (const isolation of ["worktree", "shared"]) {
        await assert.rejects(
          h.spawn("w1", { isolation }),
          (err) => err instanceof WorkerError && err.kind === "conflict" && /still exists/.test(err.message),
        );
      }
      await h.pool.shutdown();
    },
  ));

  it("shows the reason of a failed removal in every view of the worker until a later stop removes the folder", withDir(
    makeEnabledDir,
    async (tmp) => {
      const h = makePoolHarness(tmp);
      const boardAggregator = new BoardAggregator({
        workerPool: h.pool,
        home: tmp,
        dataDir: tmp,
        brainDir: path.join(tmp, "brain"),
        env: {},
      });
      const call = async (name, args) => {
        const res = await handleWorkerToolCall(h.pool, name, args, { boardAggregator, dataDir: tmp });
        return res.structuredContent ?? JSON.parse(res.content[0].text);
      };
      const errorOf = ({ workers }) => workers.find((w) => w.id === "w1").worktreeError;
      const views = async () => ({
        status: (await call("worker_status", { id: "w1" })).worktreeError,
        statusOfAll: errorOf(await call("worker_status", {})),
        poolSnapshot: errorOf(await h.pool.snapshot()),
        board: errorOf(await call("worker_board", {})),
        uiSnapshot: errorOf(await call("worker_ui_snapshot", { selectedId: "w1" })),
        uiSelected: (await call("worker_ui_snapshot", { selectedId: "w1" })).selected.worker.worktreeError,
      });
      const everywhere = (value) => ({
        status: value,
        statusOfAll: value,
        poolSnapshot: value,
        board: value,
        uiSnapshot: value,
        uiSelected: value,
      });
      const stop = { id: "w1", removeWorktree: true };

      const { cwd: worktreePath } = await h.spawn("w1", { isolation: "worktree" });
      assert.deepEqual(await views(), everywhere(null));

      h.worktrees.inUse = true;
      const { worktreeError } = await call("worker_stop", stop);
      assert.ok(worktreeError.includes(worktreePath), worktreeError);
      assert.deepEqual(await views(), everywhere(worktreeError));
      assert.equal(errorOf(await call("worker_ui_action", { action: "stop", ...stop })), worktreeError);

      h.worktrees.inUse = false;
      assert.equal(errorOf(await call("worker_ui_action", { action: "stop", ...stop })), null);
      assert.deepEqual(await views(), everywhere(null));
      await h.pool.shutdown();
    },
  ));

  const diffViews = async ({ pool }) => [
    (await pool.status({ id: "w1", includeDiff: true })).diff,
    (await pool.status({ includeDiff: true })).workers[0].diff,
    (await pool.snapshot({ selectedId: "w1" })).selected.diff,
  ];
  const diffOf = (name, more = {}) => ({
    files: [{ path: name, status: "M" }],
    stat: ` ${name} | 1 +`,
    patch: `+${name}`,
    truncated: false,
    bytes: name.length + 1,
    ...more,
  });
  const removal = { id: "w1", removeWorktree: true };

  it("keeps the diff read just before the removal for a named worker, reads nothing after it, and still refuses to apply", withDir(makeEnabledDir, async (tmp) => {
    const h = makePoolHarness(tmp);
    await h.spawn("w1", { isolation: "worktree" });
    h.worktrees.nextDiff = diffOf("early.txt");
    await h.pool.snapshot({ selectedId: "w1" });
    const nestedRepos = Array.from({ length: 60 }, (_, i) => `nested-${i}/`);
    const last = diffOf("late.txt", { nestedRepos });
    h.worktrees.nextDiff = last;
    const live = await h.pool.status({ id: "w1", includeDiff: true });
    assert.deepEqual(live.diff, last);
    h.worktrees.diffed.length = 0;

    const stopped = await h.pool.stop(removal);
    assert.deepEqual([stopped.worktreeRemoved, stopped.filesChanged], [true, 1]);
    assert.equal(h.worktrees.diffed.length, 1);
    assert.equal(h.worktrees.diffed[0].maxBytes, MAX_DIFF_PREVIEW_BYTES);
    const kept = { ...last, worktreeRemoved: true };
    const [one, all, shown] = await diffViews(h);
    assert.deepEqual([one, all], [kept, null]);
    assert.deepEqual(shown, capNestedRepos(kept));
    assert.ok(shown.nestedReposMore > 0);
    assert.equal(h.worktrees.diffed.length, 1);
    assert.equal((await h.pool.status({ id: "w1" })).filesChanged, 1);
    await assert.rejects(h.pool.diff({ id: "w1", mode: "apply" }), /has already been removed/);
    await h.pool.shutdown();
  }));

  for (const [label, nextDiff] of [
    ["changed nothing", { files: [], stat: "", patch: "", truncated: false, bytes: 0 }],
    ["has a diff that cannot be read", () => {
      throw new Error("git failed");
    }],
  ]) {
    it(`removes the worktree of a worker that ${label}, and gives no diff after it`, withDir(makeEnabledDir, async (tmp) => {
      const h = makePoolHarness(tmp);
      await h.spawn("w1", { isolation: "worktree" });
      h.worktrees.nextDiff = nextDiff;
      assert.equal((await h.pool.stop(removal)).worktreeRemoved, true);
      assert.deepEqual(await diffViews(h), [null, null, null]);
      await h.pool.shutdown();
    }));
  }

  it("keeps the diff read before a removal that failed for the later one that works", withDir(makeEnabledDir, async (tmp) => {
    const h = makePoolHarness(tmp);
    await h.spawn("w1", { isolation: "worktree" });
    h.worktrees.nextDiff = diffOf("whole.txt");
    h.worktrees.inUse = true;
    assert.equal((await h.pool.stop(removal)).worktreeRemoved, false);
    assert.deepEqual(await diffViews(h), [null, null, null]);

    h.worktrees.nextDiff = diffOf("part.txt");
    h.worktrees.inUse = false;
    assert.equal((await h.pool.stop(removal)).worktreeRemoved, true);
    const kept = { ...diffOf("whole.txt"), worktreeRemoved: true };
    assert.deepEqual(await diffViews(h), [kept, null, kept]);
    await h.pool.shutdown();
  }));

  it("keeps a diff that only names a new nested repository", withDir(makeEnabledDir, async (tmp) => {
    const h = makePoolHarness(tmp);
    await h.spawn("w1", { isolation: "worktree" });
    const last = { files: [], stat: "", patch: "", truncated: false, bytes: 0, nestedRepos: ["sub/"] };
    h.worktrees.nextDiff = last;
    assert.equal((await h.pool.stop(removal)).worktreeRemoved, true);
    assert.deepEqual((await h.pool.status({ id: "w1", includeDiff: true })).diff, { ...last, worktreeRemoved: true });
    await h.pool.shutdown();
  }));

  it("does not give the diff of an old worker to a new one with its ID", withDir(makeEnabledDir, async (tmp) => {
    const h = makePoolHarness(tmp);
    await h.spawn("w1", { isolation: "worktree" });
    await h.pool.stop(removal);
    await h.spawn("w1");
    assert.deepEqual(await diffViews(h), [null, null, null]);
    await h.pool.shutdown();
  }));

  it("gives a worktreeError only after a removal that was asked and failed", withDir(makeEnabledDir, async (tmp) => {
    const h = makePoolHarness(tmp);
    await h.spawn("shared");
    await h.spawn("w1", { isolation: "worktree" });
    h.worktrees.inUse = true;

    const shared = await h.pool.stop({ id: "shared", removeWorktree: true });
    assert.deepEqual([shared.worktreeRemoved, shared.worktreeError], [false, null]);
    const kept = await h.pool.stop({ id: "w1" });
    assert.deepEqual([kept.worktreeRemoved, kept.worktreeError], [false, null]);
    assert.equal((await h.pool.diff({ id: "w1" })).ok, true);

    const failed = await h.pool.stop({ id: "w1", removeWorktree: true });
    assert.equal(failed.worktreeRemoved, false);
    assert.match(failed.worktreeError, /could not be removed/);
    assert.equal((await h.pool.stop({ id: "w1" })).worktreeError, failed.worktreeError);
    await h.pool.shutdown();
  }));
});

describe("WorkerPool cost", () => {
  const withoutPrices = { env: TWO_KEYS, now: () => OFF_PEAK, listModels: listOf(WITHOUT_PRICES) };

  it("names the provider and no effort in the summary, and has complete totals of 0 without workers", withDir(
    makeEnabledDir,
    async (tmp) => {
      const h = makePoolHarness(tmp);
      const { totals } = await h.pool.status();
      assert.deepEqual([totals.estimatedCostUsd, totals.costIncomplete], [0, false]);
      const spawned = await h.spawn("w1");
      assert.deepEqual([spawned.provider, spawned.effort], ["deepseek", null]);
      await h.pool.shutdown();
    },
  ));

  it("keeps the cost of a worker without known prices null before, during and after a turn", withDir(
    makeEnabledDir,
    async (tmp) => {
      const h = makePoolHarness(tmp, withoutPrices);
      await h.spawn("w1", { provider: "openrouter", model: WITHOUT_PRICES.id });
      assert.equal(await h.cost("w1"), null);
      h.request("w1", MILLION_TOKENS_REQUEST);
      assert.equal(await h.cost("w1"), null);
      h.acp.clients.get("w1").resolvePrompt({ stopReason: "end_turn", usage: MILLION_TOKENS_USAGE, text: "one" });
      await nextTick();
      const { usage } = await h.pool.status({ id: "w1" });
      assert.deepEqual(
        [usage.estimatedCostUsd, usage.costIncomplete, usage.totalTokens],
        [null, false, MILLION_TOKENS_USAGE.totalTokens],
      );
      const { totals } = await h.pool.status();
      assert.deepEqual([totals.estimatedCostUsd, totals.costIncomplete], [null, true]);
      h.request("w1", null);
      assert.deepEqual(await h.costOf("w1"), [null, true]);
      await h.pool.shutdown();
    },
  ));

  it("sums the known costs and marks the totals incomplete when one worker has no known prices", withDir(
    makeEnabledDir,
    async (tmp) => {
      const h = makePoolHarness(tmp, withoutPrices);
      await h.spawn("known", { model: "deepseek-flash" });
      await h.spawn("unknown", { provider: "openrouter", model: WITHOUT_PRICES.id });
      for (const id of ["known", "unknown"]) h.request(id, MILLION_TOKENS_REQUEST);
      for (const { totals } of [await h.pool.status(), await h.pool.snapshot()]) {
        assert.deepEqual([totals.estimatedCostUsd, totals.costIncomplete], [OFF_PEAK_COST, true]);
      }
      await h.pool.shutdown();
    },
  ));

  it("sums the requests of a turn while it runs, with what they write to the cache, and adds nothing when it ends", withDir(
    makeEnabledDir,
    async (tmp) => {
      const h = makePoolHarness(tmp, { env: TWO_KEYS, listModels: listOf(WITH_CACHE_WRITES) });
      await h.spawn("w1", { provider: "openrouter", model: WITH_CACHE_WRITES.id });
      assert.deepEqual(await h.costOf("w1"), [0, false]);
      h.request("w1", { inputTokens: 1000, cachedReadTokens: 0, cacheWriteTokens: 27_000, outputTokens: 100 });
      assert.deepEqual(await h.costOf("w1"), [0.0705, false]);
      h.request("w1", { inputTokens: 1000, cachedReadTokens: 27_000, cacheWriteTokens: 2000, outputTokens: 100 });
      assert.deepEqual(await h.costOf("w1"), [0.0839, false]);

      const client = h.acp.clients.get("w1");
      client.emit("usage", MILLION_TOKENS_USAGE);
      client.resolvePrompt({ stopReason: "end_turn", usage: MILLION_TOKENS_USAGE, text: "one" });
      await nextTick();
      assert.deepEqual((await h.pool.status({ id: "w1" })).usage, {
        ...MILLION_TOKENS_USAGE,
        estimatedCostUsd: 0.0839,
        costIncomplete: false,
      });
      await h.pool.shutdown();
    },
  ));

  for (const [label, usages] of [
    ["before", [null, MILLION_TOKENS_REQUEST]],
    ["after", [MILLION_TOKENS_REQUEST, null]],
  ]) {
    it(`keeps the known cost and marks it incomplete when a request without usage comes ${label} one with usage`, withDir(
      makeEnabledDir,
      async (tmp) => {
        const h = makePoolHarness(tmp, { now: () => OFF_PEAK });
        await h.spawn("w1");
        await h.spawn("w2");
        for (const usage of usages) h.request("w1", usage);
        h.request("w2", MILLION_TOKENS_REQUEST);
        assert.deepEqual(await h.costOf("w1"), [OFF_PEAK_COST, true]);
        assert.deepEqual(await h.costOf("w2"), [OFF_PEAK_COST, false]);
        for (const { totals } of [await h.pool.status(), await h.pool.snapshot()]) {
          assert.deepEqual([totals.estimatedCostUsd, totals.costIncomplete], [PEAK_COST, true]);
        }
        await h.pool.shutdown();
      },
    ));
  }

  it("prices each request of a turn at the rate of its moment and keeps the sum when the clock moves on", withDir(
    makeEnabledDir,
    async (tmp) => {
      let clock = OFF_PEAK;
      const h = makePoolHarness(tmp, { now: () => clock });
      await h.spawn("w1");
      h.request("w1", MILLION_TOKENS_REQUEST);
      assert.equal(await h.cost("w1"), OFF_PEAK_COST);

      clock = PEAK;
      assert.equal(await h.cost("w1"), OFF_PEAK_COST);
      h.request("w1", MILLION_TOKENS_REQUEST);
      assert.equal(await h.cost("w1"), 2.259);

      clock = OFF_PEAK;
      h.acp.clients.get("w1").resolvePrompt({ stopReason: "end_turn", usage: MILLION_TOKENS_USAGE, text: "one" });
      await nextTick();
      assert.equal(await h.cost("w1"), 2.259);
      assert.equal((await h.pool.status()).totals.estimatedCostUsd, 2.259);
      await h.pool.shutdown();
    },
  ));

  it("keeps the cost of the requests of a turn that failed", withDir(makeEnabledDir, async (tmp) => {
    const h = makePoolHarness(tmp, { now: () => PEAK });
    await h.spawn("w1");
    h.request("w1", MILLION_TOKENS_REQUEST);
    h.acp.clients.get("w1").rejectPrompt(new Error("turn failed"));
    await nextTick();
    assert.equal((await h.pool.status({ id: "w1" })).state, "error");
    assert.deepEqual(await h.costOf("w1"), [PEAK_COST, false]);
    await h.pool.shutdown();
  }));

  it("counts a request that ends after its worker was stopped, and not for a new worker with the same id", withDir(
    makeEnabledDir,
    async (tmp) => {
      const h = makePoolHarness(tmp, { now: () => OFF_PEAK });
      await h.spawn("w1");
      const requestOfFirst = h.requestsOf("w1");
      requestOfFirst(MILLION_TOKENS_REQUEST);
      await h.pool.stop({ id: "w1" });
      assert.deepEqual(await h.costOf("w1"), [OFF_PEAK_COST, false]);
      requestOfFirst(null);
      assert.deepEqual(await h.costOf("w1"), [OFF_PEAK_COST, true]);

      await h.spawn("w1");
      requestOfFirst(MILLION_TOKENS_REQUEST);
      assert.deepEqual(await h.costOf("w1"), [0, false]);
      await h.pool.shutdown();
    },
  ));

  it("takes the cost from the answers that pass the real gateway", withDir(makeEnabledDir, async (tmp) => {
    const answers = [{ usage: { prompt_tokens: 2_000_000, prompt_cache_hit_tokens: 1_000_000, completion_tokens: 1_000_000 } }, {}];
    const h = makePoolHarness(tmp, {
      now: () => OFF_PEAK,
      gatewayFactory: (opts) => new DeepSeekGateway({ ...opts, fetchImpl: async () => Response.json(answers.shift()) }),
    });
    try {
      await h.spawn("w1");
      const { gatewayUrl, gatewayToken } = h.acp.clients.get("w1").opts;
      for (const expected of [[OFF_PEAK_COST, false], [OFF_PEAK_COST, true]]) {
        const res = await fetch(`${gatewayUrl}/v1/chat/completions`, {
          method: "POST",
          headers: { Authorization: `Bearer ${gatewayToken}` },
          body: JSON.stringify({ model: "deepseek-flash", messages: [] }),
        });
        assert.equal(res.status, 200);
        await res.text();
        assert.deepEqual(await h.costOf("w1"), expected);
      }
    } finally {
      await h.pool.shutdown();
    }
  }));

  it("does not read the raw token counts of DeepSeek, which include cached tokens in the input", withDir(
    makeEnabledDir,
    async (tmp) => {
      const h = makePoolHarness(tmp, { now: () => OFF_PEAK });
      await h.spawn("w1");
      const raw = { prompt_tokens: 2_000_000, prompt_cache_hit_tokens: 1_000_000, completion_tokens: 1_000_000 };
      h.acp.clients.get("w1").emit("usage", raw);
      assert.deepEqual((await h.pool.status({ id: "w1" })).usage, {
        inputTokens: 0,
        cachedReadTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        estimatedCostUsd: 0,
        costIncomplete: false,
      });
      await h.pool.shutdown();
    },
  ));

  it("does not count a usage event that arrives after its turn ended", withDir(
    makeEnabledDir,
    async (tmp) => {
      const h = makePoolHarness(tmp, { now: () => OFF_PEAK });
      await h.spawn("w1");
      const client = h.acp.clients.get("w1");
      client.resolvePrompt({ stopReason: "end_turn", usage: MILLION_TOKENS_USAGE, text: "one" });
      await nextTick();
      client.emit("usage", MILLION_TOKENS_USAGE);
      const { usage } = await h.pool.status({ id: "w1" });
      assert.equal(usage.totalTokens, MILLION_TOKENS_USAGE.totalTokens);
      await h.pool.shutdown();
    },
  ));
});

const STREAMED_SECRET = ["sk", "0123456789abcdef".repeat(2)].join("-");
const inPieces = (text, size) => text.match(new RegExp(`[^]{1,${size}}`, "g"));

async function startStream(tmp) {
  const h = makePoolHarness(tmp, { env: { DEEPSEEK_API_KEY: STREAMED_SECRET } });
  await h.spawn("w1");
  const events = async () => (await h.pool.status({ id: "w1" })).events;
  return {
    pool: h.pool,
    client: h.acp.clients.get("w1"),
    events,
    async text(type) {
      const texts = (await events()).filter((ev) => ev.type === type).map((ev) => ev.data.text);
      assert.equal(texts.includes(""), false, "an event without text was pushed");
      return texts.join("");
    },
  };
}

describe("WorkerPool streamed text", () => {
  it("gives the newest events of a long run in a status, and says how many are left out", withDir(makeEnabledDir, async (tmp) => {
    const s = await startStream(tmp);
    assert.equal((await s.pool.status({ id: "w1" })).eventsLeftOut, 0);
    for (let turn = 0; turn < 40; turn += 1) {
      s.client.emit("thought", { text: `${turn} `.padEnd(4000, "x") + "\n" });
      s.client.emit("tool_call", { turn });
    }
    const status = await s.pool.status({ id: "w1" });
    const kept = (await s.pool.snapshot({ selectedId: "w1" })).selected.events;
    assert.ok(Buffer.byteLength(JSON.stringify(status.events), "utf8") <= 64 * 1024);
    assert.ok(status.events.length > 20);
    assert.deepEqual(status.events.at(-1).data, { turn: 39 });
    assert.deepEqual(status.events.map(({ seq }) => seq), kept.slice(-status.events.length).map(({ seq }) => seq));
    assert.ok(status.eventsLeftOut > 0);
    assert.equal(status.eventsLeftOut + status.events.length >= 80, true);
    assert.equal("eventsLeftOut" in (await s.pool.status({ id: "w1", includeEvents: false })), false);
  }));

  it("shortens a long text inside an event, so that it does not push the events out of a status", withDir(makeEnabledDir, async (tmp) => {
    const s = await startStream(tmp);
    s.client.emit("tool_call", { title: "before" });
    s.client.emit("tool_update", { rawOutput: "x".repeat(200 * 1024) });
    const { events, eventsLeftOut } = await s.pool.status({ id: "w1" });
    assert.deepEqual([events.length, eventsLeftOut], [2, 0]);
    assert.equal(events[0].data.title, "before");
    assert.ok(Buffer.byteLength(events[1].data.rawOutput, "utf8") <= 5000);
    await s.pool.shutdown();
  }));

  for (const size of [1, 7, 8]) {
    for (const type of ["message", "thought"]) {
      it(`never shows a secret that arrives in ${type} pieces of ${size}`, withDir(makeEnabledDir, async (tmp) => {
        const s = await startStream(tmp);
        for (const piece of inPieces(`key: ${STREAMED_SECRET} end`, size)) {
          s.client.emit(type, { text: piece });
          assert.equal((await s.text(type)).includes(STREAMED_SECRET.slice(0, 8)), false);
        }
        assert.equal(await s.text(type), "key: *** end");
        await s.pool.shutdown();
      }));
    }

    it(`keeps the held text of each type while other events arrive between pieces of ${size}`, withDir(makeEnabledDir, async (tmp) => {
      const s = await startStream(tmp);
      for (const piece of inPieces(`key: ${STREAMED_SECRET} end`, size)) {
        s.client.emit("message", { text: piece });
        s.client.emit("thought", { text: piece });
        s.client.emit("usage", MILLION_TOKENS_USAGE);
        s.client.emit("tool_call", { title: "read" });
        s.client.emit("info", { event: "note" });
        for (const type of ["message", "thought"]) {
          assert.equal((await s.text(type)).includes(STREAMED_SECRET.slice(0, 8)), false);
        }
      }
      for (const type of ["message", "thought"]) assert.equal(await s.text(type), "key: *** end");
      await s.pool.shutdown();
    }));
  }

  for (const [label, text] of [
    ["goes on differently", `key: ${STREAMED_SECRET.slice(0, 20)}!`],
    ["ends the turn after 7 characters", `key: ${STREAMED_SECRET.slice(0, 7)}`],
  ]) {
    it(`keeps a text that starts like a secret and ${label}`, withDir(makeEnabledDir, async (tmp) => {
      const s = await startStream(tmp);
      for (const piece of inPieces(text, 1)) s.client.emit("message", { text: piece });
      s.client.resolvePrompt({ stopReason: "end_turn", usage: null, text });
      await nextTick();
      assert.equal(await s.text("message"), text);
      assert.equal((await s.pool.status({ id: "w1" })).lastResponsePreview, text);
      await s.pool.shutdown();
    }));
  }

  const crash = new Error("crash");
  for (const [label, end, closing] of [
    ["ends", (s) => s.client.resolvePrompt({ stopReason: "end_turn", usage: null, text: "" }), []],
    ["is cancelled", (s) => s.pool.cancel({ id: "w1" }), []],
    ["fails", (s) => s.client.rejectPrompt(crash), ["error"]],
    ["loses its child", (s) => {
      s.client.triggerExit({ code: 1, signal: null, error: crash });
      s.client.rejectPrompt(crash);
    }, ["error", "error"]],
    ["loses its child without an error", (s) => s.client.triggerExit({ code: 0, signal: null, error: null }), []],
    ["is stopped", (s) => s.pool.stop({ id: "w1" }), ["info"]],
  ]) {
    for (const [length, shown] of [[7, STREAMED_SECRET.slice(0, 7)], [8, "***"], [STREAMED_SECRET.length - 1, "***"]]) {
      it(`shows ${length} held characters as ${length < 8 ? "they are" : "***"} when the turn ${label}`, withDir(makeEnabledDir, async (tmp) => {
        const s = await startStream(tmp);
        for (const type of ["thought", "message"]) s.client.emit(type, { text: STREAMED_SECRET.slice(0, length) });
        assert.deepEqual(await s.events(), []);
        await end(s);
        await nextTick();
        const events = (await s.events()).filter((ev) => ev.data.event !== "cancel_requested");
        assert.deepEqual(events.map((ev) => ev.type), ["thought", "message", ...closing]);
        assert.deepEqual(events.slice(0, 2).map((ev) => ev.data), [{ text: shown }, { text: shown }]);
        await s.pool.shutdown();
      }));
    }
  }

  it("holds nothing after a turn, so the next one starts clean", withDir(makeEnabledDir, async (tmp) => {
    const s = await startStream(tmp);
    s.client.emit("message", { text: STREAMED_SECRET.slice(0, 12) });
    s.client.resolvePrompt({ stopReason: "end_turn", usage: null, text: "" });
    await nextTick();
    await s.pool.send({ id: "w1", message: "More" });
    s.client.emit("message", { text: "next" });
    assert.deepEqual((await s.events()).map((ev) => ev.data.text), ["***", "next"]);
    await s.pool.shutdown();
  }));

  it("applies the same end rule to the response and its preview", withDir(makeEnabledDir, async (tmp) => {
    const s = await startStream(tmp);
    s.client.resolvePrompt({ stopReason: "end_turn", usage: null, text: "" });
    await nextTick();
    for (const [length, shown] of [[7, STREAMED_SECRET.slice(0, 7)], [8, "***"], [STREAMED_SECRET.length, "***"]]) {
      const turn = s.pool.send({ id: "w1", message: "More", wait: true });
      await nextTick();
      s.client.resolvePrompt({ stopReason: "cancelled", usage: null, text: `cut ${STREAMED_SECRET.slice(0, length)}` });
      const { response, lastResponsePreview } = await turn;
      assert.deepEqual({ response, lastResponsePreview }, { response: `cut ${shown}`, lastResponsePreview: `cut ${shown}` });
    }
    await s.pool.shutdown();
  }));
});

describe("WorkerPool feed", () => {
  const rows = (events) => events.map((ev) => [ev.type, ev.data.text ?? ev.data.title]);
  const stream = (s, type, text, size = 5) => {
    for (const piece of inPieces(text, size)) s.client.emit(type, { text: piece });
  };

  it("joins the consecutive pieces of one kind into one event, around a tool call in its place", withDir(makeEnabledDir, async (tmp) => {
    const s = await startStream(tmp);
    stream(s, "thought", "First I read the file.");
    s.client.emit("tool_call", { title: "read" });
    stream(s, "thought", "Now I know enough.");
    stream(s, "message", "The file is fine.");
    const expected = [
      ["thought", "First I read the file."],
      ["tool_call", "read"],
      ["thought", "Now I know enough."],
      ["message", "The file is fine."],
    ];
    assert.deepEqual(rows(await s.events()), expected);
    assert.deepEqual(rows((await s.pool.snapshot({ selectedId: "w1" })).selected.events), expected);
    await s.pool.shutdown();
  }));

  it("keeps the earlier tool calls of the turn behind a long thought, in events of at most 4 KB", withDir(makeEnabledDir, async (tmp) => {
    const s = await startStream(tmp);
    const long = "Então, 1 é 1. 😀 ".repeat(1500);
    s.client.emit("tool_call", { title: "read" });
    for (const piece of long.match(/[^]{1,7}/gu)) s.client.emit("thought", { text: piece });
    s.client.emit("message", { text: long });
    for (const events of [await s.events(), (await s.pool.snapshot({ selectedId: "w1" })).selected.events]) {
      assert.deepEqual(rows(events)[0], ["tool_call", "read"]);
      for (const type of ["thought", "message"]) {
        const texts = events.filter((ev) => ev.type === type).map((ev) => ev.data.text);
        assert.equal(texts.join(""), long);
        assert.equal(texts.length, Math.ceil(Buffer.byteLength(long) / 4096));
        assert.ok(texts.every((text) => Buffer.byteLength(text) <= 4096));
      }
    }
    await s.pool.shutdown();
  }));

  it("masks a secret split across pieces in the joined text", withDir(makeEnabledDir, async (tmp) => {
    const s = await startStream(tmp);
    stream(s, "thought", `the key ${STREAMED_SECRET} is set`);
    assert.deepEqual(rows(await s.events()), [["thought", "the key *** is set"]]);
    await s.pool.shutdown();
  }));

  it("starts a new event with each turn, so that a secret split by the end of a turn is not joined", withDir(makeEnabledDir, async (tmp) => {
    const s = await startStream(tmp);
    s.client.emit("message", { text: `one ${STREAMED_SECRET.slice(0, 7)}` });
    s.client.resolvePrompt({ stopReason: "end_turn", usage: null, text: "" });
    await nextTick();
    await s.pool.send({ id: "w1", message: "More" });
    s.client.emit("message", { text: `${STREAMED_SECRET.slice(7)} two` });
    const texts = rows(await s.events()).map(([, text]) => text);
    assert.deepEqual(texts, [`one ${STREAMED_SECRET.slice(0, 7)}`, `${STREAMED_SECRET.slice(7)} two`]);
    await s.pool.shutdown();
  }));

  it("gives a reader that asks after the last number all text once, also while the text grows", withDir(makeEnabledDir, async (tmp) => {
    const s = await startStream(tmp);
    const seen = new Map();
    let last = 0;
    const read = async () => {
      const events = await s.events();
      const seqs = events.map((ev) => ev.seq);
      assert.deepEqual(seqs, [...new Set(seqs)].sort((a, b) => a - b));
      const fresh = events.filter((ev) => ev.seq > last);
      for (const ev of fresh) seen.set(ev.id, ev);
      last = seqs.at(-1) ?? last;
      return fresh;
    };
    for (const [n, piece] of inPieces("I look at the parser and then at its tests. ".repeat(250), 50).entries()) {
      s.client.emit("thought", { text: piece });
      if (n % 3 === 0) assert.equal((await read()).length > 0, true, "the running text is not in the feed");
      if (n === 100) s.client.emit("tool_call", { title: "read" });
    }
    await read();
    assert.deepEqual(await read(), []);
    assert.deepEqual(rows([...seen.values()]), rows(await s.events()));
    assert.equal(await s.text("thought"), "I look at the parser and then at its tests. ".repeat(250));
    assert.equal(seen.size, (await s.events()).length);
    await s.pool.shutdown();
  }));

  it("does not change an event that was already given out", withDir(makeEnabledDir, async (tmp) => {
    const s = await startStream(tmp);
    s.client.emit("thought", { text: "one" });
    const [given] = await s.events();
    s.client.emit("thought", { text: " two" });
    assert.equal(given.data.text, "one");
    assert.deepEqual(rows(await s.events()), [["thought", "one two"]]);
    await s.pool.shutdown();
  }));
});

describe("WorkerPool with a changed API key", () => {
  it("masks a complete short key at the end of a turn, in the events and in the response", withDir(makeEnabledDir, async (tmp) => {
    const h = makePoolHarness(tmp, { env: { DEEPSEEK_API_KEY: "abcabc" } });
    await h.spawn("w1");
    h.acp.clients.get("w1").emit("message", { text: "is abcabc" });
    h.acp.clients.get("w1").resolvePrompt({ stopReason: "end_turn", usage: null, text: "is abcabc" });
    await nextTick();
    const { events, lastResponsePreview } = await h.pool.status({ id: "w1" });
    assert.equal(events.filter((ev) => ev.type === "message").map((ev) => ev.data.text).join(""), "is ***");
    assert.equal(lastResponsePreview, "is ***");
    await h.pool.shutdown();
  }));

  const firstKey = ["sk", "first", "a1b2c3d4"].join("-");
  const secondKey = `${firstKey}-second`;
  const saveKey = (dir, key) => fs.writeFileSync(path.join(dir, ".env"), key ? `DEEPSEEK_API_KEY=${key}\n` : "");

  function makeKeyHarness(tmp, beforeStart = async () => {}, listModels = noList) {
    const seen = [];
    let created = 0;
    saveKey(tmp, firstKey);
    const h = makePoolHarness(tmp, {
      env: {},
      listModels,
      gatewayFactory: (opts) => {
        created += 1;
        const gateway = new DeepSeekGateway({
          ...opts,
          fetchImpl: async (_url, init) => {
            seen.push(init.headers.Authorization);
            return new Response("{}", { headers: { "Content-Type": "application/json" } });
          },
        });
        const start = gateway.start.bind(gateway);
        gateway.start = async () => {
          await beforeStart();
          return start();
        };
        return gateway;
      },
    });
    const keyUsedBy = async (id) => {
      const { gatewayUrl, gatewayToken } = h.acp.clients.get(id).opts;
      const res = await fetch(`${gatewayUrl}/v1/chat/completions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${gatewayToken}` },
        body: JSON.stringify({ model: "deepseek-flash", messages: [] }),
      });
      assert.equal(res.status, 200);
      return seen.at(-1).replace("Bearer ", "");
    };
    return { ...h, keyUsedBy, created: () => created };
  }

  it("uses the new key for every worker, on the same gateway, and redacts both keys", withDir(
    () => makeEnabledDir({ maxWorkers: 3 }),
    async (tmp) => {
      const h = makeKeyHarness(tmp);
      try {
        await h.spawn("w1");
        assert.equal(await h.keyUsedBy("w1"), firstKey);
        saveKey(tmp, secondKey);
        await h.spawn("w2");
        assert.equal(await h.keyUsedBy("w2"), secondKey);
        assert.equal(await h.keyUsedBy("w1"), secondKey);

        const client = h.acp.clients.get("w1");
        client.emit("tool_call", { title: `${firstKey} ${secondKey}` });
        client.emit("message", { text: `${firstKey} ${secondKey}.` });
        client.rejectPrompt(new Error(`bad ${firstKey} ${secondKey}`));
        await nextTick();
        const { events, lastError } = await h.pool.status({ id: "w1" });
        assert.deepEqual(events.map((ev) => ev.data), [
          { title: "*** ***" },
          { text: "*** ***." },
          { message: "bad *** ***" },
        ]);
        assert.equal(lastError, "bad *** ***");

        saveKey(tmp, firstKey);
        await h.spawn("w3");
        assert.equal(await h.keyUsedBy("w2"), firstKey);
        assert.equal(h.created(), 1);
      } finally {
        await h.pool.shutdown();
      }
    },
  ));

  it("ends with the newest key when it changes while the gateway starts", withDir(makeEnabledDir, async (tmp) => {
    let release;
    const held = new Promise((resolve) => {
      release = resolve;
    });
    const h = makeKeyHarness(tmp, () => held);
    try {
      const first = h.spawn("w1");
      saveKey(tmp, secondKey);
      const second = h.spawn("w2");
      release();
      await Promise.all([first, second]);
      assert.equal(await h.keyUsedBy("w1"), secondKey);
      assert.equal(await h.keyUsedBy("w2"), secondKey);
      assert.equal(h.created(), 1);
    } finally {
      await h.pool.shutdown();
    }
  }));

  const listed = { models: [WITHOUT_PRICES], source: "live", error: null };
  for (const [label, finish, expected] of [
    ["keeps the key in use when the spawn with a newer key is refused", async ({ older, newer, spawns }) => {
      newer.reject(new WorkerError("config", "the key was refused"));
      await assert.rejects(spawns.newer, /the key was refused/);
      older.resolve(listed);
      await spawns.older;
    }, firstKey],
    ["keeps the newest key when a spawn with an older one ends later", async ({ older, newer, spawns }) => {
      newer.resolve(listed);
      await spawns.newer;
      older.resolve(listed);
      await spawns.older;
    }, secondKey],
  ]) {
    it(label, withDir(() => makeEnabledDir({ maxWorkers: 3 }), async (tmp) => {
      const waiting = [];
      const h = makeKeyHarness(tmp, undefined, () => new Promise((resolve, reject) => waiting.push({ resolve, reject })));
      const save = (key) => fs.writeFileSync(path.join(tmp, ".env"), `OPENROUTER_API_KEY=${key}\n`);
      const startHeld = (id) => {
        const spawned = h.spawn(id, { provider: "openrouter", model: WITHOUT_PRICES.id });
        spawned.catch(() => {});
        return spawned;
      };
      try {
        save(firstKey);
        const first = startHeld("w1");
        await nextTick();
        waiting[0].resolve(listed);
        await first;
        const spawns = { older: startHeld("w2") };
        save(secondKey);
        spawns.newer = startHeld("w3");
        await nextTick();
        await finish({ older: waiting[1], newer: waiting[2], spawns });
        assert.equal(await h.keyUsedBy("w1"), expected);
        assert.equal(await h.keyUsedBy("w2"), expected);
      } finally {
        await h.pool.shutdown();
      }
    }));
  }

  for (const [label, id, kind, prepare] of [
    ["workers are off", "w2", "config", (dir) => saveWorkerSettings(dir, { enabled: false })],
    ["there is no key", "w2", "config", (dir) => saveKey(dir, "")],
    ["the ID is in use", "w1", "conflict", () => {}],
    ["the limit is reached", "w2", "conflict", () => {}],
  ]) {
    it(`keeps the key of the gateway when a spawn is refused because ${label}`, withDir(
      () => makeEnabledDir({ maxWorkers: 1 }),
      async (tmp) => {
        const h = makeKeyHarness(tmp);
        try {
          await h.spawn("w1");
          saveKey(tmp, secondKey);
          prepare(tmp);
          await assert.rejects(() => h.spawn(id), (err) => err instanceof WorkerError && err.kind === kind);
          assert.equal(await h.keyUsedBy("w1"), firstKey);
        } finally {
          await h.pool.shutdown();
        }
      },
    ));
  }
});

describe("WorkerPool snapshot with nested repositories", () => {
  it("stays within its size limit with thousands of them, and the diff of the worker still names all", withDir(makeEnabledDir, async (tmp) => {
    const h = makePoolHarness(tmp);
    const nestedRepos = Array.from({ length: 5000 }, (_, i) => `${"deep/".repeat(30)}repo-${i}`);
    h.worktrees.nextDiff = { files: [], stat: "", patch: "", truncated: false, bytes: 0, nestedRepos };
    await h.spawn("w1", { isolation: "worktree" });
    const board = new BoardAggregator({ workerPool: h.pool, home: tmp, dataDir: tmp, brainDir: path.join(tmp, "brain"), env: {} });
    for (const source of [h.pool, board]) {
      const snapshot = await source.snapshot({ selectedId: "w1" });
      assert.ok(Buffer.byteLength(JSON.stringify(snapshot)) <= MAX_SNAPSHOT_BYTES);
      const { diff } = snapshot.selected;
      assert.deepEqual([diff.nestedRepos, diff.nestedReposMore], [nestedRepos.slice(0, 20), 4980]);
    }
    assert.equal((await h.pool.diff({ id: "w1" })).nestedRepos.length, 5000);
    await h.pool.shutdown();
  }));
});

describe("WorkerPool secrets in the diff of a worker", () => {
  const OWN_KEY = "sk-invented-own-0123456789abcdef";
  const OTHER_KEY = "sk-invented-other-0123456789abcdef";

  async function startInRepo(home, content) {
    const repo = path.join(home, "repo");
    fs.mkdirSync(repo);
    const git = (...args) =>
      execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "core.autocrlf=false", ...args], { cwd: repo, windowsHide: true });
    git("init", "-q");
    git("config", "core.autocrlf", "false");
    fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
    git("add", ".");
    git("commit", "-q", "-m", "first");
    fs.writeFileSync(path.join(home, ".env"), `OPENROUTER_API_KEY=${OTHER_KEY}\n`);
    let worktree;
    const pool = new WorkerPool({
      home,
      dataDir: home,
      env: { DEEPSEEK_API_KEY: OWN_KEY },
      gatewayFactory: makeFakeGatewayFactory({}),
      listModels: noList,
      acpFactory: makeFakeAcpFactory({}),
      worktreeOps: { createWorktree: (options) => (worktree = createWorktree(options)) },
    });
    await pool.spawn({ id: "w1", task: "Work", cwd: repo, isolation: "worktree" });
    const write = (text) => fs.writeFileSync(path.join(worktree.worktreePath, "config.txt"), text);
    write(content);
    return { pool, repo, write };
  }

  const shownDiffs = async (pool) => [
    (await pool.snapshot({ selectedId: "w1" })).selected.diff,
    (await pool.status({ id: "w1", includeDiff: true })).diff,
    (await pool.status({ includeDiff: true })).workers[0].diff,
    await pool.diff({ id: "w1" }),
  ];

  it("masks saved keys wherever the diff is shown, and applies the file as it is", withDir(makeEnabledDir, async (tmp) => {
    const content = `own=${OWN_KEY}\nother=${OTHER_KEY}\n`;
    const { pool, repo } = await startInRepo(tmp, content);
    for (const { files, patch } of await shownDiffs(pool)) {
      assert.deepEqual(files, [{ path: "config.txt", status: "A" }]);
      assert.match(patch, /^\+own=\*\*\*\n\+other=\*\*\*$/m);
    }
    assert.equal((await pool.diff({ id: "w1", mode: "apply" })).ok, true);
    assert.equal(fs.readFileSync(path.join(repo, "config.txt"), "utf8"), content);

    await pool.stop({ id: "w1", removeWorktree: true });
    const kept = (await pool.status({ id: "w1", includeDiff: true })).diff;
    assert.equal(kept.worktreeRemoved, true);
    assert.match(kept.patch, /^\+own=\*\*\*$/m);
    await pool.shutdown();
  }));

  it("masks a key that was saved after the diff was read, also in the diff kept after a removal", withDir(makeEnabledDir, async (tmp) => {
    const laterKeys = ["sk-invented-later-one-0123456789", "sk-invented-later-two-0123456789"];
    const { pool } = await startInRepo(tmp, `one=${laterKeys[0]}\ntwo=${laterKeys[1]}\n`);
    const save = (key) => fs.writeFileSync(path.join(tmp, ".env"), `OPENROUTER_API_KEY=${key}\n`);
    const shown = async () => (await pool.snapshot({ selectedId: "w1" })).selected.diff.patch;
    assert.ok((await shown()).includes(laterKeys[0]));
    save(laterKeys[0]);
    assert.match(await shown(), /^\+one=\*\*\*$/m);

    await pool.stop({ id: "w1", removeWorktree: true });
    save(laterKeys[1]);
    const kept = (await pool.status({ id: "w1", includeDiff: true })).diff;
    for (const patch of [await shown(), kept.patch]) assert.match(patch, /^\+one=\*\*\*\n\+two=\*\*\*$/m);
    await pool.shutdown();
  }));

  it("shows no part of a key that lies across the cut of a long diff", withDir(makeEnabledDir, async (tmp) => {
    const { pool, write } = await startInRepo(tmp, `${"x".repeat(MAX_DIFF_PREVIEW_BYTES)}\n`);
    const { patch: plain } = await pool.diff({ id: "w1" });
    const before = /x*$/.exec(plain)[0].length - 10;
    write(`${"x".repeat(before)}${OWN_KEY}\n${"y\n".repeat(200)}`);
    const { patch } = await pool.diff({ id: "w1" });
    assert.match(patch, /x\*\*\*/);
    assert.equal(patch.includes(OWN_KEY.slice(0, 4)), false);
    await pool.shutdown();
  }));
});

describe("WorkerPool snapshot diff cache", () => {
  async function startCached(tmp) {
    let clock = 1_800_000_000_000;
    const h = makePoolHarness(tmp, { now: () => new Date(clock) });
    let version = 0;
    h.worktrees.nextDiff = () => ({ files: [], stat: "", patch: "v" + ++version, truncated: false, bytes: 2 });
    await h.spawn("w1", { isolation: "worktree" });
    return {
      ...h,
      client: h.acp.clients.get("w1"),
      wait: (ms) => { clock += ms; },
      reads: () => h.worktrees.diffed.length,
      shown: async () => (await h.pool.snapshot({ selectedId: "w1" })).selected.diff?.patch ?? null,
    };
  }

  it("reads no diff for a second snapshot 3 s after the first, and a new one after 10 s", withDir(makeEnabledDir, async (tmp) => {
    const h = await startCached(tmp);
    assert.equal(await h.shown(), "v1");
    h.wait(3_000);
    assert.equal(await h.shown(), "v1");
    h.wait(6_999);
    assert.equal(await h.shown(), "v1");
    assert.equal(h.reads(), 1);
    h.wait(1);
    assert.equal(await h.shown(), "v2");
    await h.pool.shutdown();
  }));

  it("reads the diff anew for a status and for every mode of the diff tool", withDir(makeEnabledDir, async (tmp) => {
    const h = await startCached(tmp);
    await h.shown();
    assert.equal((await h.pool.status({ id: "w1", includeDiff: true })).diff.patch, "v2");
    assert.equal((await h.pool.status({ includeDiff: true })).workers[0].diff.patch, "v3");
    assert.equal((await h.pool.diff({ id: "w1" })).patch, "v4");
    await h.pool.diff({ id: "w1", mode: "check" });
    assert.deepEqual(h.worktrees.applied.map((call) => call.mode), ["diff", "check"]);
    await h.pool.shutdown();
  }));

  it("shows a new diff after a turn ended, also when it failed", withDir(makeEnabledDir, async (tmp) => {
    for (const end of [(client) => client.resolvePrompt({ text: "done" }), (client) => client.rejectPrompt(new Error("no"))]) {
      const h = await startCached(tmp);
      const before = await h.shown();
      end(h.client);
      await nextTick();
      const reads = h.reads();
      const after = await h.shown();
      assert.notEqual(after, before);
      assert.equal(h.reads(), reads + 1);
      await h.pool.shutdown();
    }
  }));

  it("shows a new diff after an apply and after a stop, and none after the removal", withDir(makeEnabledDir, async (tmp) => {
    const h = await startCached(tmp);
    assert.equal(await h.shown(), "v1");
    await h.pool.diff({ id: "w1", mode: "apply" });
    assert.equal(await h.shown(), "v2");

    const close = h.client.close.bind(h.client);
    h.client.close = async () => {
      await close();
      await nextTick();
      await h.shown();
    };
    await h.pool.stop({ id: "w1" });
    const reads = h.reads();
    await h.shown();
    assert.equal(h.reads(), reads + 1, "a diff read while the worker was closing is not kept");

    await h.pool.stop({ id: "w1", removeWorktree: true });
    assert.equal(await h.shown(), null);
  }));

  it("shows a new diff after the process of a worker ended", withDir(makeEnabledDir, async (tmp) => {
    const h = await startCached(tmp);
    h.client.resolvePrompt({ text: "done" });
    await nextTick();
    const before = await h.shown();
    h.client.triggerExit({ code: 0, signal: null });
    assert.notEqual(await h.shown(), before);
    await h.pool.shutdown();
  }));

  it("does not keep a diff that could not be read, nor one that was cut for a small snapshot", withDir(makeEnabledDir, async (tmp) => {
    const h = await startCached(tmp);
    const read = h.worktrees.nextDiff;
    h.worktrees.nextDiff = () => {
      throw new Error("git failed");
    };
    assert.equal(await h.shown(), null);
    h.worktrees.nextDiff = read;
    assert.equal(await h.shown(), "v1");

    h.wait(10_000);
    const patch = "x".repeat(20_000);
    h.worktrees.nextDiff = () => ({ files: [], stat: "", patch, truncated: false, bytes: patch.length });
    const board = new BoardAggregator({
      workerPool: h.pool, home: tmp, dataDir: tmp, brainDir: path.join(tmp, "brain"), env: {}, maxSnapshotBytes: 5_000,
    });
    assert.equal((await board.snapshot({ selectedId: "w1" })).selected.diff.truncated, true);
    assert.equal(await h.shown(), patch);
    await h.pool.shutdown();
  }));
});

describe("the conversation that started a worker", () => {
  const ID = "antigravity.google/conversation_id";
  const ROOT_ID = "antigravity.google/root_conversation_id";
  const FIRST = "conv-first-1111";
  const SECOND = "conv_second_2222";
  const SUB = "conv-sub-3333";

  function makeCaller(tmp) {
    const h = makePoolHarness(tmp);
    const boardAggregator = new BoardAggregator({ workerPool: h.pool, home: tmp, dataDir: tmp, brainDir: path.join(tmp, "brain"), env: {} });
    const answers = [];
    const call = async (name, args, meta) => {
      const res = await handleWorkerToolCall(h.pool, name, args, { boardAggregator, dataDir: tmp, meta });
      answers.push(JSON.stringify(res));
      return res.structuredContent;
    };
    const spawn = (id, meta, extra = {}) => call("worker_spawn", { id, task: "Work", cwd: tmp, isolation: "shared", ...extra }, meta);
    const seen = async (meta, name = "worker_ui_snapshot") => {
      const snap = await call(name, {}, meta);
      return [snap.conversation, Object.fromEntries(snap.workers.map((w) => [w.id, w.inConversation]))];
    };
    return { ...h, call, spawn, seen, answers };
  }

  it("is compared with the conversation of each call that asks, and never leaves the broker", withDir(makeEnabledDir, async (tmp) => {
    const { pool, call, spawn, seen, answers } = makeCaller(tmp);
    const first = await spawn("w1", { [ID]: FIRST, [ROOT_ID]: FIRST });
    assert.deepEqual([first.conversation, first.workers[0].inConversation], [true, true]);
    await spawn("w2", { [ID]: SECOND });
    await spawn("w3", undefined, { conversation: FIRST, _meta: { [ID]: FIRST } });

    for (const name of ["worker_board", "worker_ui_snapshot"]) {
      assert.deepEqual(await seen({ [ID]: FIRST }, name), [true, { w1: true, w2: false, w3: null }]);
      assert.deepEqual(await seen({ [ID]: SECOND }, name), [true, { w1: false, w2: true, w3: null }]);
      assert.deepEqual(await seen(undefined, name), [false, { w1: null, w2: null, w3: null }]);
    }
    const acted = await call("worker_ui_action", { action: "stop", id: "w3" }, { [ID]: SECOND });
    assert.deepEqual([acted.conversation, acted.workers.map((w) => w.inConversation)], [true, [false, true, null]]);
    await call("worker_status", { id: "w1" }, { [ID]: FIRST });
    await call("worker_status", {}, { [ID]: FIRST });
    await call("worker_wait", { ids: ["w1"] }, { [ID]: FIRST });
    await call("worker_stop", { id: "w1" }, { [ID]: FIRST });
    for (const answer of answers) {
      for (const id of [FIRST, SECOND]) assert.equal(answer.includes(id), false);
    }
    await pool.shutdown();
  }));

  it("is not in what the answers of worker_board and worker_spawn say that their call asked for", withDir(makeEnabledDir, async (tmp) => {
    const { pool, call, spawn, answers } = makeCaller(tmp);
    const swarmId = "22222222-2222-4222-8222-222222222222";
    const nothing = { id: null, sourceFilter: null, swarmId: null };
    const meta = { [ID]: FIRST };
    assert.deepEqual((await spawn("w1", meta)).asked, { ...nothing, id: "w1" });
    for (const [args, asked] of [
      [{}, nothing],
      [{ selectedId: null, sourceFilter: null, swarmId: null, cwd: tmp }, nothing],
      [{ selectedId: "w1" }, { ...nothing, id: "w1" }],
      [{ selectedId: "w-nobody" }, { ...nothing, id: "w-nobody" }],
      [{ sourceFilter: "" }, nothing],
      [{ sourceFilter: "  " }, nothing],
      [{ sourceFilter: "deepseek" }, { ...nothing, sourceFilter: "deepseek" }],
      [{ selectedId: "w1", sourceFilter: "all", swarmId }, { id: "w1", sourceFilter: "all", swarmId }],
    ]) {
      const board = await call("worker_board", args, meta);
      assert.deepEqual(board.asked, asked);
      assert.equal(board.selectedId, args.selectedId === "w-nobody" ? board.selectedId : "w1");
    }
    for (const answer of answers) assert.equal("asked" in JSON.parse(JSON.parse(answer).content[0].text), false);
    for (const [name, args] of [["worker_ui_snapshot", { selectedId: "w1" }], ["worker_ui_action", { action: "stop", id: "w1" }]]) {
      assert.equal("asked" in (await call(name, args, meta)), false);
    }
    const shared = Object.freeze({ workers: [] });
    const res = await handleWorkerToolCall(null, "worker_board", {}, { boardAggregator: { snapshot: async () => shared } });
    assert.deepEqual(res.structuredContent, { workers: [], asked: nothing });
    await pool.shutdown();
  }));

  it("is the main conversation when a subagent starts the worker", withDir(makeEnabledDir, async (tmp) => {
    const { pool, spawn, seen } = makeCaller(tmp);
    await spawn("w1", { [ID]: SUB, [ROOT_ID]: FIRST });
    assert.deepEqual(await seen({ [ID]: FIRST }), [true, { w1: true }]);
    assert.deepEqual(await seen({ [ID]: SUB }), [true, { w1: false }]);
    assert.deepEqual(await seen({ [ID]: SUB, [ROOT_ID]: FIRST }), [true, { w1: true }]);
    await pool.shutdown();
  }));

  it("counts as none when its id is malformed", withDir(makeEnabledDir, async (tmp) => {
    const { pool, spawn, seen } = makeCaller(tmp);
    const malformed = ["", " ", "a b", "../x", "a\n", "é", "x".repeat(129), 7, null, ["a"], { a: 1 }];
    await spawn("w1", { [ID]: "a b" });
    await spawn("w2", { [ID]: "x".repeat(128) });
    for (const id of malformed) {
      assert.deepEqual(await seen({ [ID]: id }), [false, { w1: null, w2: null }], JSON.stringify(id));
    }
    for (const meta of [null, "text", [], 5]) assert.equal((await seen(meta))[0], false);
    assert.deepEqual(await seen({ [ID]: "x".repeat(128) }), [true, { w1: null, w2: true }]);
    await pool.shutdown();
  }));

  it("is in the snapshot of the pool too, when there is no aggregator", withDir(makeEnabledDir, async (tmp) => {
    const { pool, spawn } = makeCaller(tmp);
    await spawn("w1", { [ID]: FIRST });
    const { structuredContent } = await handleWorkerToolCall(pool, "worker_board", {}, { meta: { [ID]: SECOND } });
    assert.deepEqual([structuredContent.conversation, structuredContent.workers[0].inConversation], [true, false]);
    await pool.shutdown();
  }));
});
