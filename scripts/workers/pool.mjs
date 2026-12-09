import path from "node:path";
import { brokerDataDir, brokerHome } from "../broker/config.mjs";
import { AcpWorkerClient } from "./acp-client.mjs";
import {
  DEFAULT_MAX_WORKERS,
  MAX_DIFF_PREVIEW_BYTES,
  MAX_EVENTS_PER_WORKER,
  MAX_SNAPSHOT_BYTES,
  MAX_WORKERS_LIMIT,
  VALID_DIFF_MODES,
  estimateCostUsd,
  redactSecretValues,
  resolveDeepSeekApiKey,
  validatePermissionAndIsolation,
  validateWorkerId,
  validateWorkerModel,
} from "./constants.mjs";
import { DeepSeekGateway } from "./deepseek-gateway.mjs";
import {
  applyWorktreeDiff,
  createWorktree,
  diffWorktree,
  removeWorktree,
} from "./worktree.mjs";

const ACTIVE_STATES = new Set(["starting", "working", "waiting"]);
const MAX_RESPONSE_PREVIEW_CHARS = 2000;
const MAX_SNAPSHOT_EVENTS = 100;
const MAX_EVENT_STRING_BYTES = 4096;
const MISSING_KEY_ERROR =
  "DEEPSEEK_API_KEY not configured in environment or ~/.ignis-broker/.env";

function nonNegativeInt(value) {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? Math.trunc(num) : 0;
}

function roundUsd(value) {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function zeroUsage() {
  return {
    inputTokens: 0,
    cachedReadTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
  };
}

function normalizeUsage(raw) {
  if (!raw || typeof raw !== "object") return null;
  const inputTokens = nonNegativeInt(raw.inputTokens ?? raw.input_tokens ?? raw.prompt_tokens);
  const cachedReadTokens = nonNegativeInt(
    raw.cachedReadTokens ?? raw.cached_read_tokens ?? raw.prompt_cache_hit_tokens,
  );
  const outputTokens = nonNegativeInt(
    raw.outputTokens ?? raw.output_tokens ?? raw.completion_tokens,
  );
  const totalTokens = nonNegativeInt(
    raw.totalTokens ?? raw.total_tokens ?? inputTokens + outputTokens,
  );
  return { inputTokens, cachedReadTokens, outputTokens, totalTokens };
}

function addUsage(base, delta) {
  if (!delta) return base;
  return {
    inputTokens: base.inputTokens + delta.inputTokens,
    cachedReadTokens: base.cachedReadTokens + delta.cachedReadTokens,
    outputTokens: base.outputTokens + delta.outputTokens,
    totalTokens: base.totalTokens + delta.totalTokens,
  };
}

function truncateChars(text, maxChars) {
  if (typeof text !== "string") return "";
  if (text.length <= maxChars) return text;
  return text.slice(0, maxChars);
}

function truncateUtf8(text, maxBytes) {
  if (typeof text !== "string") return "";
  if (maxBytes <= 0) return "";
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end -= 1;
  }
  return buf.subarray(0, end).toString("utf8");
}

function sanitizeValue(value, secrets, maxStringBytes = Infinity, depth = 0) {
  if (depth > 8) return "[truncated]";
  if (typeof value === "string") {
    const redacted = redactSecretValues(value, secrets);
    return Number.isFinite(maxStringBytes) ? truncateUtf8(redacted, maxStringBytes) : redacted;
  }
  if (value === null || value === undefined || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeValue(item, secrets, maxStringBytes, depth + 1));
  }
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = sanitizeValue(v, secrets, maxStringBytes, depth + 1);
  }
  return out;
}

function jsonByteLength(obj) {
  return Buffer.byteLength(JSON.stringify(obj), "utf8");
}

function boundSnapshotPayload(payload) {
  if (jsonByteLength(payload) <= MAX_SNAPSHOT_BYTES) {
    return payload;
  }

  if (payload.selected && Array.isArray(payload.selected.events) && payload.selected.events.length > 0) {
    const allEvents = payload.selected.events;
    let lo = 0;
    let hi = allEvents.length;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      payload.selected.events = allEvents.slice(mid);
      if (jsonByteLength(payload) <= MAX_SNAPSHOT_BYTES) {
        hi = mid;
      } else {
        lo = mid + 1;
      }
    }
    payload.selected.events = allEvents.slice(lo);
    if (jsonByteLength(payload) <= MAX_SNAPSHOT_BYTES) {
      return payload;
    }
  }

  if (payload.selected && payload.selected.diff) {
    const diff = payload.selected.diff;
    if (typeof diff.patch === "string" && diff.patch.length > 0) {
      const excess = jsonByteLength(payload) - MAX_SNAPSHOT_BYTES;
      const patchBytes = Buffer.byteLength(diff.patch, "utf8");
      const targetBytes = Math.max(0, patchBytes - excess - 64);
      diff.patch = truncateUtf8(diff.patch, targetBytes);
      diff.truncated = true;
      while (diff.patch.length > 0 && jsonByteLength(payload) > MAX_SNAPSHOT_BYTES) {
        const nextBytes = Math.floor(Buffer.byteLength(diff.patch, "utf8") / 2);
        diff.patch = truncateUtf8(diff.patch, nextBytes);
      }
    }
    if (jsonByteLength(payload) > MAX_SNAPSHOT_BYTES && typeof diff.stat === "string") {
      diff.stat = "";
      diff.truncated = true;
    }
    if (jsonByteLength(payload) > MAX_SNAPSHOT_BYTES && Array.isArray(diff.files)) {
      diff.files = [];
      diff.truncated = true;
    }
    if (jsonByteLength(payload) <= MAX_SNAPSHOT_BYTES) {
      return payload;
    }
  }

  for (const w of payload.workers) {
    if (jsonByteLength(payload) <= MAX_SNAPSHOT_BYTES) break;
    w.lastResponsePreview = "";
    if (typeof w.lastError === "string" && w.lastError.length > 256) {
      w.lastError = truncateUtf8(w.lastError, 256);
    }
  }

  return payload;
}

export class WorkerPool {
  #home;
  #dataDir;
  #maxWorkers;
  #env;
  #gatewayFactory;
  #acpFactory;
  #worktreeOps;
  #gateway = null;
  #gatewayStartPromise = null;
  #gatewayInfo = null;
  #apiKey = null;
  #workers = new Map();
  #pendingSpawns = new Set();

  constructor({
    home,
    dataDir,
    maxWorkers = DEFAULT_MAX_WORKERS,
    gatewayFactory,
    acpFactory,
    worktreeOps,
    env,
  } = {}) {
    this.#home = typeof home === "string" && home.trim() ? home : brokerHome();
    this.#dataDir = typeof dataDir === "string" && dataDir.trim() ? dataDir : brokerDataDir(this.#home);
    const parsedMax = Math.trunc(Number(maxWorkers));
    this.#maxWorkers =
      Number.isFinite(parsedMax) && parsedMax >= 1
        ? Math.min(MAX_WORKERS_LIMIT, parsedMax)
        : DEFAULT_MAX_WORKERS;
    this.#env = env;
    this.#gatewayFactory =
      typeof gatewayFactory === "function"
        ? gatewayFactory
        : (opts) => new DeepSeekGateway(opts);
    this.#acpFactory =
      typeof acpFactory === "function"
        ? acpFactory
        : (opts) => new AcpWorkerClient(opts);
    this.#worktreeOps = {
      createWorktree,
      diffWorktree,
      applyWorktreeDiff,
      removeWorktree,
      ...(worktreeOps && typeof worktreeOps === "object" ? worktreeOps : {}),
    };
  }

  #secrets() {
    const list = [];
    if (this.#apiKey) list.push(this.#apiKey);
    if (this.#gatewayInfo?.token) list.push(this.#gatewayInfo.token);
    return list;
  }

  #redact(text) {
    return redactSecretValues(String(text ?? ""), this.#secrets());
  }

  #activeCount() {
    let count = this.#pendingSpawns.size;
    for (const worker of this.#workers.values()) {
      if (ACTIVE_STATES.has(worker.state)) {
        count += 1;
      }
    }
    return count;
  }

  hasActiveWorkers() {
    return this.#activeCount() > 0;
  }

  async #ensureGateway(apiKey) {
    if (this.#gateway && this.#gatewayInfo) {
      return this.#gatewayInfo;
    }
    if (this.#gatewayStartPromise) {
      return this.#gatewayStartPromise;
    }
    this.#gatewayStartPromise = (async () => {
      try {
        const gw = this.#gatewayFactory({ apiKey });
        const info = await gw.start();
        this.#gateway = gw;
        this.#gatewayInfo = info;
        return info;
      } catch (err) {
        this.#gateway = null;
        this.#gatewayInfo = null;
        throw err;
      } finally {
        this.#gatewayStartPromise = null;
      }
    })();
    return this.#gatewayStartPromise;
  }

  #pushEvent(worker, type, data) {
    worker.eventSeq += 1;
    const event = {
      seq: worker.eventSeq,
      ts: new Date().toISOString(),
      type: String(type || "info"),
      data: sanitizeValue(data ?? {}, this.#secrets()),
    };
    worker.events.push(event);
    if (worker.events.length > MAX_EVENTS_PER_WORKER) {
      worker.events.splice(0, worker.events.length - MAX_EVENTS_PER_WORKER);
    }
    worker.updatedAt = event.ts;
  }

  #workerUsage(worker) {
    const combined = addUsage(worker.committedUsage, worker.currentTurnUsage);
    return {
      ...combined,
      estimatedCostUsd: estimateCostUsd(worker.model, combined),
    };
  }

  #workerSummary(worker) {
    return {
      id: worker.id,
      model: worker.model,
      state: worker.state,
      isolation: worker.isolation,
      permissionMode: worker.permissionMode,
      cwd: worker.cwd,
      repoRoot: worker.repoRoot,
      startedAt: worker.startedAt,
      updatedAt: worker.updatedAt,
      turns: worker.turns,
      filesChanged: worker.filesChanged,
      usage: this.#workerUsage(worker),
      lastError: worker.lastError,
      lastResponsePreview: worker.lastResponsePreview,
    };
  }

  #gatewayStats() {
    if (!this.#gateway || typeof this.#gateway.stats !== "function") {
      return {
        running: false,
        requests: 0,
        reasoningCacheHits: 0,
        reasoningCacheMisses: 0,
      };
    }
    const st = this.#gateway.stats() || {};
    return {
      running: Boolean(st.running),
      requests: nonNegativeInt(st.requests),
      reasoningCacheHits: nonNegativeInt(st.reasoningCacheHits),
      reasoningCacheMisses: nonNegativeInt(st.reasoningCacheMisses),
    };
  }

  #computeTotals() {
    let active = 0;
    let working = 0;
    let waiting = 0;
    let inputTokens = 0;
    let cachedReadTokens = 0;
    let outputTokens = 0;
    let totalTokens = 0;
    let estimatedCostUsd = 0;

    for (const worker of this.#workers.values()) {
      if (ACTIVE_STATES.has(worker.state)) active += 1;
      if (worker.state === "working") working += 1;
      if (worker.state === "waiting") waiting += 1;
      const usage = this.#workerUsage(worker);
      inputTokens += usage.inputTokens;
      cachedReadTokens += usage.cachedReadTokens;
      outputTokens += usage.outputTokens;
      totalTokens += usage.totalTokens;
      estimatedCostUsd += usage.estimatedCostUsd;
    }

    return {
      active,
      working,
      waiting,
      inputTokens,
      cachedReadTokens,
      outputTokens,
      totalTokens,
      estimatedCostUsd: roundUsd(estimatedCostUsd),
    };
  }

  #getWorkerDiff(worker, maxBytes = MAX_DIFF_PREVIEW_BYTES) {
    if (worker.isolation !== "worktree" || !worker.worktreePath || worker.worktreeRemoved) {
      return null;
    }
    try {
      const diff = this.#worktreeOps.diffWorktree({
        worktreePath: worker.worktreePath,
        baseSha: worker.baseSha,
        maxBytes,
      });
      if (diff && Array.isArray(diff.files)) {
        worker.filesChanged = diff.files.length;
      }
      return diff;
    } catch {
      return null;
    }
  }

  #requireWorker(id) {
    const worker = this.#workers.get(id);
    if (!worker) {
      throw new Error(`Worker not found: ${String(id)}`);
    }
    return worker;
  }

  #runTurn(worker, text) {
    worker.state = "working";
    worker.turns += 1;
    worker.currentTurnUsage = null;
    worker.updatedAt = new Date().toISOString();

    const turnPromise = Promise.resolve()
      .then(() => worker.client.prompt(text))
      .then((result) => {
        const turnUsage = normalizeUsage(result?.usage) ?? worker.currentTurnUsage;
        if (turnUsage) {
          worker.committedUsage = addUsage(worker.committedUsage, turnUsage);
        }
        worker.currentTurnUsage = null;

        if (typeof result?.text === "string" && result.text.length > 0) {
          worker.lastResponsePreview = truncateChars(
            this.#redact(result.text),
            MAX_RESPONSE_PREVIEW_CHARS,
          );
        }

        if (worker.isolation === "worktree" && worker.worktreePath && !worker.worktreeRemoved) {
          this.#getWorkerDiff(worker, MAX_DIFF_PREVIEW_BYTES);
        }

        if (worker.state === "working") {
          worker.state = "waiting";
        }
        worker.updatedAt = new Date().toISOString();
        return {
          ...this.#workerSummary(worker),
          response: this.#redact(result?.text ?? ""),
          stopReason: result?.stopReason ?? "end_turn",
        };
      })
      .catch((err) => {
        if (worker.currentTurnUsage) {
          worker.committedUsage = addUsage(worker.committedUsage, worker.currentTurnUsage);
          worker.currentTurnUsage = null;
        }
        if (worker.state !== "stopped") {
          const safeMsg = this.#redact(err instanceof Error ? err.message : String(err));
          worker.state = "error";
          worker.lastError = safeMsg;
          this.#pushEvent(worker, "error", { message: safeMsg });
        }
        throw err;
      })
      .finally(() => {
        if (worker.activeTurn === turnPromise) {
          worker.activeTurn = null;
        }
      });

    worker.activeTurn = turnPromise;
    return turnPromise;
  }

  async spawn({
    id,
    task,
    model = "deepseek-chat",
    cwd,
    isolation = "worktree",
    permissionMode = "accept-edits",
    sandbox = true,
    wait = false,
  } = {}) {
    validateWorkerId(id);
    validateWorkerModel(model);
    validatePermissionAndIsolation(permissionMode, isolation);
    if (typeof task !== "string" || !task.trim()) {
      throw new Error("Worker task must be a non-empty string");
    }

    const apiKey = resolveDeepSeekApiKey(this.#home, this.#env ?? process.env);
    if (!apiKey) {
      throw new Error(MISSING_KEY_ERROR);
    }
    this.#apiKey = apiKey;

    if (this.#pendingSpawns.has(id)) {
      throw new Error(`Worker "${id}" is already starting`);
    }

    const existing = this.#workers.get(id);
    if (existing) {
      if (existing.state !== "stopped") {
        throw new Error(
          `Worker "${id}" already exists in state "${existing.state}"; stop it before reusing this ID`,
        );
      }
      if (
        isolation === "worktree" &&
        existing.isolation === "worktree" &&
        !existing.worktreeRemoved
      ) {
        throw new Error(
          `Worktree for worker "${id}" still exists at ${existing.worktreePath}; remove it before reusing this ID`,
        );
      }
    }

    if (this.#activeCount() >= this.#maxWorkers) {
      throw new Error(`Maximum concurrent workers (${this.#maxWorkers}) reached`);
    }

    this.#pendingSpawns.add(id);
    try {
      const gwInfo = await this.#ensureGateway(apiKey);
      const targetCwd = path.resolve(cwd || process.cwd());

      let workerCwd = targetCwd;
      let repoRoot = targetCwd;
      let worktreePath = null;
      let baseSha = null;

      if (isolation === "worktree") {
        const wt = this.#worktreeOps.createWorktree({
          dataDir: this.#dataDir,
          repoRoot: targetCwd,
          workerId: id,
        });
        workerCwd = wt.worktreePath;
        repoRoot = wt.repoRoot;
        worktreePath = wt.worktreePath;
        baseSha = wt.baseSha;
      }

      const now = new Date().toISOString();
      const worker = {
        id,
        model,
        state: "starting",
        isolation,
        permissionMode,
        sandbox: Boolean(sandbox),
        cwd: workerCwd,
        repoRoot,
        worktreePath,
        baseSha,
        worktreeRemoved: false,
        startedAt: now,
        updatedAt: now,
        turns: 0,
        filesChanged: 0,
        committedUsage: zeroUsage(),
        currentTurnUsage: null,
        lastError: null,
        lastResponsePreview: "",
        eventSeq: 0,
        events: [],
        client: null,
        activeTurn: null,
      };

      const client = this.#acpFactory({
        workerId: id,
        cwd: workerCwd,
        model,
        gatewayUrl: gwInfo.url,
        gatewayToken: gwInfo.token,
        permissionMode,
        sandbox: Boolean(sandbox),
        onEvent: (ev) => {
          if (!ev || typeof ev !== "object") return;
          if (ev.type === "usage") {
            const parsed = normalizeUsage(ev.data);
            if (parsed) {
              worker.currentTurnUsage = parsed;
            }
          }
          this.#pushEvent(worker, ev.type, ev.data);
        },
        onExit: (info) => {
          if (worker.state === "stopped") return;
          const err = info?.error;
          if (err || (info?.code !== 0 && info?.code !== null && info?.code !== undefined)) {
            const msg = this.#redact(
              err?.message || `ACP worker exited (code=${info?.code}, signal=${info?.signal})`,
            );
            worker.state = "error";
            worker.lastError = msg;
            this.#pushEvent(worker, "error", { message: msg });
          } else {
            worker.state = "stopped";
            worker.updatedAt = new Date().toISOString();
          }
        },
      });

      worker.client = client;
      this.#workers.set(id, worker);

      try {
        await client.start();
      } catch (err) {
        const safeMsg = this.#redact(err instanceof Error ? err.message : String(err));
        worker.state = "error";
        worker.lastError = safeMsg;
        this.#pushEvent(worker, "error", { message: safeMsg });
        try {
          await client.close();
        } catch {}
        worker.client = null;
        throw new Error(safeMsg);
      }

      const turnPromise = this.#runTurn(worker, task);
      if (wait) {
        return await turnPromise;
      }
      turnPromise.catch(() => {});
      return this.#workerSummary(worker);
    } finally {
      this.#pendingSpawns.delete(id);
    }
  }

  async send({ id, message, wait = false } = {}) {
    const worker = this.#requireWorker(id);
    if (typeof message !== "string" || !message.trim()) {
      throw new Error("Worker message must be a non-empty string");
    }
    if (worker.state !== "waiting") {
      throw new Error(`Worker "${id}" cannot accept messages in state "${worker.state}"`);
    }
    if (!worker.client) {
      throw new Error(`Worker "${id}" has no active ACP client`);
    }

    const turnPromise = this.#runTurn(worker, message);
    if (wait) {
      return await turnPromise;
    }
    turnPromise.catch(() => {});
    return this.#workerSummary(worker);
  }

  async cancel({ id } = {}) {
    const worker = this.#requireWorker(id);
    if (worker.client && (worker.state === "working" || worker.state === "starting")) {
      await worker.client.cancel();
    }
    this.#pushEvent(worker, "info", { event: "cancel_requested" });
    return this.#workerSummary(worker);
  }

  async status({ id = null, includeDiff = false, includeEvents = true } = {}) {
    if (id !== null && id !== undefined) {
      const worker = this.#requireWorker(id);
      const out = this.#workerSummary(worker);
      if (includeEvents) {
        out.events = worker.events.map((ev) => ({ ...ev }));
      }
      if (includeDiff) {
        out.diff = this.#getWorkerDiff(worker, MAX_DIFF_PREVIEW_BYTES);
      }
      return out;
    }

    const workers = [];
    for (const worker of this.#workers.values()) {
      const summary = this.#workerSummary(worker);
      if (includeDiff) {
        summary.diff = this.#getWorkerDiff(worker, MAX_DIFF_PREVIEW_BYTES);
      }
      workers.push(summary);
    }

    return {
      gateway: this.#gatewayStats(),
      totals: this.#computeTotals(),
      workers,
    };
  }

  async diff({ id, mode = "diff" } = {}) {
    const worker = this.#requireWorker(id);
    if (typeof mode !== "string" || !VALID_DIFF_MODES.has(mode)) {
      throw new Error(`Invalid diff mode: ${String(mode)}`);
    }
    if (worker.isolation !== "worktree" || !worker.worktreePath) {
      throw new Error(`Worker "${id}" does not use worktree isolation`);
    }
    if (worker.worktreeRemoved) {
      throw new Error(`Worktree for worker "${id}" has already been removed`);
    }

    const result = this.#worktreeOps.applyWorktreeDiff({
      repoRoot: worker.repoRoot,
      worktreePath: worker.worktreePath,
      baseSha: worker.baseSha,
      mode,
    });
    if (result && Array.isArray(result.files)) {
      worker.filesChanged = result.files.length;
    }
    worker.updatedAt = new Date().toISOString();
    return result;
  }

  async stop({ id, removeWorktree: shouldRemove = false } = {}) {
    const worker = this.#requireWorker(id);
    worker.state = "stopped";
    worker.updatedAt = new Date().toISOString();

    const client = worker.client;
    worker.client = null;
    if (client) {
      try {
        await client.close();
      } catch {}
    }

    if (shouldRemove && worker.worktreePath && !worker.worktreeRemoved) {
      this.#worktreeOps.removeWorktree({
        dataDir: this.#dataDir,
        repoRoot: worker.repoRoot,
        worktreePath: worker.worktreePath,
      });
      worker.worktreeRemoved = true;
    }

    this.#pushEvent(worker, "info", {
      event: "stopped",
      removeWorktree: Boolean(shouldRemove),
    });

    return {
      ...this.#workerSummary(worker),
      worktreeRemoved: worker.worktreeRemoved,
    };
  }

  async snapshot({ selectedId = null } = {}) {
    const workerList = [...this.#workers.values()];
    let resolvedSelectedId = null;
    if (selectedId !== null && selectedId !== undefined) {
      if (this.#workers.has(selectedId)) {
        resolvedSelectedId = selectedId;
      }
    } else if (workerList.length > 0) {
      resolvedSelectedId = workerList[0].id;
    }

    let selected = null;
    if (resolvedSelectedId !== null) {
      const worker = this.#workers.get(resolvedSelectedId);
      const secrets = this.#secrets();
      const recentEvents = worker.events.slice(-MAX_SNAPSHOT_EVENTS).map((ev) => ({
        seq: ev.seq,
        ts: ev.ts,
        type: ev.type,
        data: sanitizeValue(ev.data, secrets, MAX_EVENT_STRING_BYTES),
      }));
      const diff = this.#getWorkerDiff(worker, MAX_DIFF_PREVIEW_BYTES);
      selected = {
        id: worker.id,
        events: recentEvents,
        diff,
      };
    }

    const workers = workerList.map((worker) => this.#workerSummary(worker));

    const payload = {
      version: 1,
      generatedAt: new Date().toISOString(),
      gateway: this.#gatewayStats(),
      totals: this.#computeTotals(),
      selectedId: resolvedSelectedId,
      workers,
      selected,
    };

    return boundSnapshotPayload(payload);
  }

  async shutdown() {
    const closeTasks = [];
    for (const worker of this.#workers.values()) {
      if (ACTIVE_STATES.has(worker.state)) {
        worker.state = "stopped";
        worker.updatedAt = new Date().toISOString();
      }
      const client = worker.client;
      worker.client = null;
      if (client) {
        closeTasks.push(Promise.resolve().then(() => client.close()));
      }
    }
    await Promise.allSettled(closeTasks);

    const gw = this.#gateway;
    this.#gateway = null;
    this.#gatewayInfo = null;
    this.#gatewayStartPromise = null;
    if (gw) {
      try {
        await gw.close();
      } catch {}
    }
  }
}
