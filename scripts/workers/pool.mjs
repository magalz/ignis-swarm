import crypto from "node:crypto";
import path from "node:path";
import { BROKER_ENDED_TEXT } from "../broker/bridge.mjs";
import { brokerDataDir, brokerHome } from "../broker/config.mjs";
import { loadOnboardingState } from "../broker/onboarding.mjs";
import { AcpWorkerClient } from "./acp-client.mjs";
import { readClaudeStatus } from "./claude-code-cli.mjs";
import { ClaudeCodeWorkerClient } from "./claude-code-client.mjs";
import {
  COORDINATOR_ID,
  MAX_DIFF_PREVIEW_BYTES,
  MAX_EVENTS_PER_WORKER,
  MAX_POSTS_PER_WORKER,
  MAX_POST_BYTES,
  MAX_SNAPSHOT_BYTES,
  PLAN_COSTS,
  VALID_DIFF_MODES,
  WorkerError,
  boundSnapshotPayload,
  collectBrokerSecrets,
  endHeldText,
  openRequestCosts,
  redactSecretValues,
  splitRedactedText,
  sumPaidWorkerCosts,
  trimArrayTailToFit,
  truncateUtf8,
  validatePermissionAndIsolation,
  validateModelId,
  validateWorkerEffort,
  validateWorkerId,
  validateWorkerProvider,
} from "./constants.mjs";
import { DeepSeekGateway } from "./deepseek-gateway.mjs";
import { DIFF_CACHE_TTL_MS } from "./native-swarm.mjs";
import { chooseWorkerModel, findPlanModel, findWorkerModel, listProviderModels, requireProviderKey } from "./provider-models.mjs";
import { workerProviderOf } from "./providers/index.mjs";
import {
  applyWorktreeDiff,
  capNestedRepos,
  createWorktree,
  diffWorktree,
  removeWorktree,
} from "./worktree.mjs";

const ACTIVE_STATES = new Set(["starting", "working", "waiting"]);
export const WAIT_SLICE_MS = 25_000;
const MAX_RESPONSE_PREVIEW_CHARS = 2000;
const MAX_SNAPSHOT_EVENTS = 100;
const MAX_EVENT_STRING_BYTES = 4096;
const MAX_STATUS_EVENTS_BYTES = 64 * 1024;
const WORKERS_OFF_ERROR = "Plugin workers are turned off; turn them on with /ignis-onboarding";
const SANDBOX_WRITE_NOTE =
  "Note from ignis-swarm, not part of the task: create and change files with the file edit tools, because a terminal command may be unable to write in this folder.";
const PLAN_NOTE =
  "Note from ignis-swarm, not part of the task: first read AGENTS.md and CLAUDE.md of the project when they exist, because they are not loaded for you. You have no terminal, so say at the end which checks remain to be run.";

function isAtWork({ state }) {
  return state === "starting" || state === "working";
}

const isUnfinished = (worker) => isAtWork(worker) || worker.stopsInProgress > 0;

function outcomeOf({ state, lastStopReason }) {
  if (state === "error") return "failed";
  if (state === "stopped") return "stopped";
  return lastStopReason === "cancelled" ? "cancelled" : "answered";
}

function firstMessage(task, permissionMode, sandbox) {
  const sandboxed = permissionMode === "sandbox" || (permissionMode !== "full" && sandbox);
  return sandboxed ? `${task}\n\n${SANDBOX_WRITE_NOTE}` : task;
}

function requirePlanLimits({ permissionMode, isolation, sandbox }) {
  if (permissionMode !== "accept-edits") {
    throw new WorkerError("validation", 'Claude Code workers only run with the permission mode "accept-edits"');
  }
  if (isolation === "shared") {
    throw new WorkerError("validation", 'Claude Code workers only run in a worktree of their own, not with isolation "shared"');
  }
  if (sandbox === true) {
    throw new WorkerError("validation", "Claude Code workers have no terminal, so there is no sandbox to turn on; leave the sandbox out");
  }
}

function nonNegativeInt(value) {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? Math.trunc(num) : 0;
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
  const inputTokens = nonNegativeInt(raw.inputTokens ?? raw.input_tokens);
  const cachedReadTokens = nonNegativeInt(raw.cachedReadTokens ?? raw.cached_read_tokens);
  const outputTokens = nonNegativeInt(raw.outputTokens ?? raw.output_tokens);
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

export class WorkerPool {
  #home;
  #dataDir;
  #env;
  #now;
  #gatewayFactory;
  #acpFactory;
  #claudeFactory;
  #readClaude;
  #worktreeOps;
  #listModels;
  #gateway = null;
  #gatewayStartPromise = null;
  #gatewayInfo = null;
  #providerKeys = new Map();
  #keyReads = 0;
  #usedSecrets = new Set();
  #workers = new Map();
  #pendingSpawns = new Set();
  #closings = new Set();
  #shuttingDown = false;
  #stopReads = new AbortController();
  #waitSliceMs;
  #waiters = new Set();

  constructor({
    home,
    dataDir,
    gatewayFactory,
    acpFactory,
    claudeFactory = (opts) => new ClaudeCodeWorkerClient(opts),
    readClaude = readClaudeStatus,
    worktreeOps,
    listModels = listProviderModels,
    env,
    now = () => new Date(),
    waitSliceMs = WAIT_SLICE_MS,
  } = {}) {
    this.#home = typeof home === "string" && home.trim() ? home : brokerHome();
    this.#dataDir = typeof dataDir === "string" && dataDir.trim() ? dataDir : brokerDataDir(this.#home);
    this.#env = env;
    this.#now = now;
    this.#waitSliceMs = waitSliceMs;
    this.#listModels = listModels;
    this.#claudeFactory = claudeFactory;
    this.#readClaude = readClaude;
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

  #redact(text) {
    return redactSecretValues(String(text ?? ""), this.#usedSecrets);
  }

  #redactEnded(text) {
    const { shown, held } = splitRedactedText(String(text ?? ""), this.#usedSecrets);
    return shown + endHeldText(held, this.#usedSecrets);
  }

  #readShownDiff(read) {
    const secrets = collectBrokerSecrets(this.#home, this.#env, this.#usedSecrets);
    return sanitizeValue(read((text) => redactSecretValues(text, secrets)), secrets);
  }

  #activeCount() {
    const activeIds = new Set(this.#pendingSpawns);
    for (const worker of this.#workers.values()) {
      if (ACTIVE_STATES.has(worker.state)) {
        activeIds.add(worker.id);
      }
    }
    return activeIds.size;
  }

  hasActiveWorkers() {
    return this.#activeCount() > 0;
  }

  #trackClosing(closing) {
    this.#closings.add(closing);
    const forget = () => this.#closings.delete(closing);
    closing.then(forget, forget);
    return closing;
  }

  #closeClient(client) {
    this.#trackClosing(Promise.resolve().then(() => client.close()));
  }

  #requireNotShuttingDown() {
    if (this.#shuttingDown) {
      throw new WorkerError("conflict", "The broker is stopping and starts no worker");
    }
  }

  #allowsExtraUsage() {
    try {
      return loadOnboardingState(this.#dataDir).workers.allowExtraUsage;
    } catch {
      return false;
    }
  }

  #requireEnabledSettings() {
    let settings;
    try {
      settings = loadOnboardingState(this.#dataDir).workers;
    } catch (err) {
      throw new WorkerError(
        "config",
        `The worker settings cannot be read: ${err.message}. Once the file is repaired, check the choices with /ignis-onboarding`,
      );
    }
    if (settings.enabled !== true) {
      throw new WorkerError("config", WORKERS_OFF_ERROR);
    }
    return settings;
  }

  async #ensureGateway() {
    if (this.#gateway && this.#gatewayInfo) {
      return this.#gatewayInfo;
    }
    if (this.#gatewayStartPromise) {
      return this.#gatewayStartPromise;
    }
    this.#gatewayStartPromise = (async () => {
      try {
        const gw = this.#gatewayFactory({});
        const info = await gw.start();
        if (this.#shuttingDown) await gw.close();
        this.#requireNotShuttingDown();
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

  #openRoute({ provider, spec, effort, costs }) {
    const { token } = this.#gateway.addRoute({
      provider,
      spec,
      effort,
      apiKey: this.#providerKeys.get(provider).apiKey,
      sessionId: crypto.randomUUID(),
      onUsage: ({ usage }) => costs.add(usage),
    });
    this.#usedSecrets.add(token);
    return token;
  }

  #closeRoute(token) {
    if (token) this.#gateway?.removeRoute(token);
  }

  #prepareKeyWorker({ task, choice, settings, permissionMode, sandbox: requestedSandbox }) {
    const { provider } = choice;
    const sandbox = requestedSandbox ?? settings.sandbox;
    const env = this.#env ?? process.env;
    const apiKey = requireProviderKey(provider, this.#home, env);
    this.#keyReads += 1;
    const keyRead = this.#keyReads;

    return async () => {
      this.#usedSecrets.add(apiKey);
      const { spec, effort } = await findWorkerModel(choice, this.#listModels, { apiKey, env });
      this.#requireNotShuttingDown();
      if (keyRead > (this.#providerKeys.get(provider)?.keyRead ?? 0)) {
        this.#providerKeys.set(provider, { apiKey, keyRead });
      }
      const gwInfo = await this.#ensureGateway();
      this.#requireNotShuttingDown();
      this.#gateway.setProviderKey(provider, this.#providerKeys.get(provider).apiKey);
      const costs = openRequestCosts({ provider, spec, now: this.#now });
      const routeToken = this.#openRoute({ provider, spec, effort, costs });
      return {
        model: spec.id,
        effort,
        sandbox,
        billing: spec.plan ? "plan" : "key",
        planLabel: spec.plan?.label ?? null,
        costs,
        routeToken,
        message: firstMessage(task, permissionMode, sandbox),
        openClient: (options) =>
          this.#acpFactory({ ...options, gatewayUrl: gwInfo.url, gatewayToken: routeToken, sandbox }),
      };
    };
  }

  #preparePlanWorker({ task, choice, permissionMode, isolation, sandbox }) {
    requirePlanLimits({ permissionMode, isolation, sandbox });

    return async () => {
      const status = await this.#trackClosing(this.#readClaude({ signal: this.#stopReads.signal }));
      this.#requireNotShuttingDown();
      const { model, effort } = findPlanModel(choice, status, { allowExtraUsage: this.#allowsExtraUsage() });
      return {
        model,
        effort,
        sandbox: false,
        billing: "plan",
        planLabel: null,
        costs: { read: () => PLAN_COSTS },
        routeToken: null,
        message: `${task}\n\n${PLAN_NOTE}`,
        openClient: (options) =>
          this.#claudeFactory({ ...options, effort, allowExtraUsage: () => this.#allowsExtraUsage() }),
      };
    };
  }

  #pushEvent(worker, type, data) {
    worker.eventSeq += 1;
    const event = {
      id: worker.eventSeq,
      seq: worker.eventSeq,
      ts: new Date().toISOString(),
      type: String(type || "info"),
      data: sanitizeValue(data ?? {}, this.#usedSecrets),
    };
    worker.events.push(event);
    if (worker.events.length > MAX_EVENTS_PER_WORKER) {
      worker.events.splice(0, worker.events.length - MAX_EVENTS_PER_WORKER);
    }
    worker.updatedAt = event.ts;
  }

  #shownEvent({ id, seq, ts, type, data }) {
    return { id, seq, ts, type, data: sanitizeValue(data, this.#usedSecrets, MAX_EVENT_STRING_BYTES) };
  }

  #pushText(worker, type, data) {
    const { shown, held } = splitRedactedText(worker.heldText[type] + data.text, this.#usedSecrets);
    worker.heldText[type] = held;
    this.#appendText(worker, type, { ...data, text: shown });
  }

  #appendText(worker, type, data) {
    let rest = data.text;
    while (rest) {
      const last = worker.events.at(-1);
      const open = last?.type === type && last.id === worker.openTextId ? last : null;
      const room = MAX_EVENT_STRING_BYTES - Buffer.byteLength(open?.data.text ?? "", "utf8");
      const part = truncateUtf8(rest.slice(0, room), room);
      rest = rest.slice(part.length);
      if (open && part) this.#growEvent(worker, open, part);
      else if (part) {
        this.#pushEvent(worker, type, { ...data, text: part });
        worker.openTextId = worker.eventSeq;
      } else worker.openTextId = null;
    }
  }

  #growEvent(worker, event, text) {
    worker.eventSeq += 1;
    const data = { ...event.data, text: this.#redact(event.data.text + text) };
    worker.events[worker.events.length - 1] = { ...event, seq: worker.eventSeq, data };
    worker.updatedAt = new Date().toISOString();
  }

  #releaseHeldText(worker) {
    for (const [type, held] of Object.entries(worker.heldText)) {
      worker.heldText[type] = "";
      this.#appendText(worker, type, { text: endHeldText(held, this.#usedSecrets) });
    }
    worker.openTextId = null;
  }

  #postText(text) {
    return truncateUtf8(this.#redactEnded(text), MAX_POST_BYTES);
  }

  #pushPost(worker, kind, text, sender = null) {
    if (sender !== null) worker.askedBy = sender;
    worker.postSeq += 1;
    worker.posts.push({
      key: `p:${worker.id}:${worker.runId}:${worker.postSeq}`,
      from: sender ?? worker.id,
      to: [sender === null ? worker.askedBy : worker.id],
      at: new Date().toISOString(),
      kind,
      text: this.#postText(text),
    });
    if (worker.posts.length > MAX_POSTS_PER_WORKER) worker.posts.shift();
  }

  #endWork(worker, state) {
    worker.state = state;
    this.#wakeWaiters(worker);
  }

  #wakeWaiters(worker) {
    if (isUnfinished(worker)) return;
    for (const { workers, wake } of this.#waiters) {
      if (workers.includes(worker)) wake();
    }
  }

  #failWorker(worker, message) {
    this.#endWork(worker, "error");
    worker.lastError = message;
    this.#pushEvent(worker, "error", { message });
  }

  #workerUsage(worker) {
    return { ...addUsage(worker.committedUsage, worker.currentTurnUsage), ...worker.costs.read() };
  }

  #commitTurnUsage(worker, turnUsage) {
    worker.committedUsage = addUsage(worker.committedUsage, turnUsage);
    worker.currentTurnUsage = null;
  }

  #workerSummary(worker) {
    return {
      id: worker.id,
      provider: worker.provider,
      model: worker.model,
      effort: worker.effort,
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
      worktreeError: worker.worktreeError,
      lastResponsePreview: worker.lastResponsePreview,
      billing: worker.billing,
      planLabel: worker.planLabel,
      planQuota: worker.planQuota,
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
    const costs = [];

    for (const worker of this.#workers.values()) {
      if (ACTIVE_STATES.has(worker.state)) active += 1;
      if (worker.state === "working") working += 1;
      if (worker.state === "waiting") waiting += 1;
      const usage = this.#workerUsage(worker);
      inputTokens += usage.inputTokens;
      cachedReadTokens += usage.cachedReadTokens;
      outputTokens += usage.outputTokens;
      totalTokens += usage.totalTokens;
      costs.push({ billing: worker.billing, planLabel: worker.planLabel, usage });
    }

    return {
      active,
      working,
      waiting,
      inputTokens,
      cachedReadTokens,
      outputTokens,
      totalTokens,
      ...sumPaidWorkerCosts(costs),
    };
  }

  #keepLastDiff(worker) {
    const diff = this.#getWorkerDiff(worker, MAX_DIFF_PREVIEW_BYTES);
    if (diff?.files?.length > 0 || diff?.nestedRepos?.length > 0) worker.lastDiff = diff;
  }

  #getWorkerDiff(worker, maxBytes = MAX_DIFF_PREVIEW_BYTES) {
    if (worker.worktreeRemoved) {
      return worker.lastDiff && this.#readShownDiff(() => ({ ...worker.lastDiff, worktreeRemoved: true }));
    }
    if (
      worker.isolation !== "worktree" ||
      !worker.worktreePath ||
      worker.worktreeError
    ) {
      return null;
    }
    try {
      const diff = this.#readShownDiff((redact) =>
        this.#worktreeOps.diffWorktree({
          worktreePath: worker.worktreePath,
          baseSha: worker.baseSha,
          maxBytes,
          redact,
        }),
      );
      if (diff && Array.isArray(diff.files)) {
        worker.filesChanged = diff.files.length;
      }
      return diff;
    } catch {
      return null;
    }
  }

  #getSnapshotDiff(worker) {
    const nowMs = Number(this.#now());
    if (!worker.shownDiff || nowMs >= worker.shownDiff.expiresAt) {
      const diff = capNestedRepos(this.#getWorkerDiff(worker, MAX_DIFF_PREVIEW_BYTES));
      worker.shownDiff = diff ? { diff, expiresAt: nowMs + DIFF_CACHE_TTL_MS } : null;
    }
    return worker.shownDiff && this.#readShownDiff(() => worker.shownDiff.diff);
  }

  #requireWorker(id) {
    const worker = this.#workers.get(id);
    if (!worker) {
      throw new WorkerError("not_found", `Worker not found: ${String(id)}`);
    }
    return worker;
  }

  #runTurn(worker, text) {
    worker.state = "working";
    worker.lastStopReason = null;
    worker.refusedPermission = null;
    worker.turns += 1;
    worker.currentTurnUsage = null;
    worker.updatedAt = new Date().toISOString();

    const turnPromise = new Promise((resolve) => resolve(worker.client.prompt(text)))
      .finally(() => {
        worker.shownDiff = null;
        this.#releaseHeldText(worker);
      })
      .then((result) => {
        this.#commitTurnUsage(worker, normalizeUsage(result?.usage) ?? worker.currentTurnUsage);

        const response = this.#redactEnded(result?.text);
        if (response) {
          worker.lastResponsePreview = truncateChars(response, MAX_RESPONSE_PREVIEW_CHARS);
        }
        if (response.trim()) this.#pushPost(worker, "answer", response);

        if (worker.isolation === "worktree" && worker.worktreePath && !worker.worktreeRemoved) {
          this.#getWorkerDiff(worker, MAX_DIFF_PREVIEW_BYTES);
        }

        if (worker.state === "working") {
          worker.lastStopReason = result?.stopReason ?? "end_turn";
          this.#endWork(worker, "waiting");
          if (result?.stopReason === "cancelled") this.#pushPost(worker, "cancelled", "The turn was cancelled.");
        }
        worker.updatedAt = new Date().toISOString();
        return {
          ...this.#workerSummary(worker),
          response,
          stopReason: result?.stopReason ?? "end_turn",
        };
      })
      .catch((err) => {
        this.#commitTurnUsage(worker, worker.currentTurnUsage);
        if (worker.state !== "stopped") {
          const message = this.#redact(err instanceof Error ? err.message : String(err));
          if (worker.state !== "error") this.#pushPost(worker, "error", message);
          this.#failWorker(worker, message);
          this.#closeClient(worker.client);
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
    provider: requestedProvider,
    model: requestedModel,
    effort: requestedEffort,
    cwd,
    isolation = "worktree",
    permissionMode = "accept-edits",
    sandbox: requestedSandbox,
    wait = false,
    conversation = null,
  } = {}) {
    validateWorkerId(id);
    if (requestedProvider !== undefined) validateWorkerProvider(requestedProvider);
    if (requestedModel !== undefined) validateModelId(requestedModel);
    if (requestedEffort !== undefined) validateWorkerEffort(requestedEffort);
    validatePermissionAndIsolation(permissionMode, isolation);
    if (typeof task !== "string" || !task.trim()) {
      throw new WorkerError("validation", "Worker task must be a non-empty string");
    }

    this.#requireNotShuttingDown();
    const settings = this.#requireEnabledSettings();
    const choice = chooseWorkerModel(
      { provider: requestedProvider, model: requestedModel, effort: requestedEffort },
      settings,
    );
    const request = { task, choice, settings, permissionMode, isolation, sandbox: requestedSandbox };
    const prepare = workerProviderOf(choice.provider).usesPlan
      ? this.#preparePlanWorker(request)
      : this.#prepareKeyWorker(request);

    if (this.#pendingSpawns.has(id)) {
      throw new WorkerError("conflict", `Worker "${id}" is already starting`);
    }

    const existing = this.#workers.get(id);
    if (existing) {
      if (existing.state !== "stopped") {
        throw new WorkerError(
          "conflict",
          `Worker "${id}" already exists in state "${existing.state}"; stop it before reusing this ID`,
        );
      }
      if (
        (isolation === "worktree" || existing.worktreeError) &&
        existing.isolation === "worktree" &&
        !existing.worktreeRemoved
      ) {
        throw new WorkerError(
          "conflict",
          `Worktree for worker "${id}" still exists at ${existing.worktreePath}; remove it before reusing this ID`,
        );
      }
    }

    if (this.#activeCount() >= settings.maxWorkers) {
      throw new WorkerError(
        "conflict",
        `Maximum concurrent workers (${settings.maxWorkers}) reached; a waiting worker counts until it is stopped with worker_stop`,
      );
    }

    let worker;
    let client;
    let prepared = null;
    this.#pendingSpawns.add(id);
    try {
      prepared = await prepare();
      this.#requireNotShuttingDown();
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
      worker = {
        id,
        provider: choice.provider,
        model: prepared.model,
        effort: prepared.effort,
        billing: prepared.billing,
        planLabel: prepared.planLabel,
        planQuota: null,
        state: "starting",
        isolation,
        permissionMode,
        sandbox: prepared.sandbox,
        cwd: workerCwd,
        repoRoot,
        worktreePath,
        baseSha,
        worktreeRemoved: false,
        worktreeError: null,
        stopsInProgress: 0,
        startedAt: now,
        updatedAt: now,
        turns: 0,
        filesChanged: 0,
        shownDiff: null,
        lastDiff: null,
        committedUsage: zeroUsage(),
        costs: prepared.costs,
        currentTurnUsage: null,
        lastError: null,
        lastStopReason: null,
        refusedPermission: null,
        lastResponsePreview: "",
        eventSeq: 0,
        events: [],
        runId: crypto.randomUUID(),
        conversation,
        postSeq: 0,
        posts: [],
        askedBy: COORDINATOR_ID,
        openTextId: null,
        heldText: { thought: "", message: "" },
        client: null,
        activeTurn: null,
        routeToken: prepared.routeToken,
      };

      client = prepared.openClient({
        workerId: id,
        cwd: workerCwd,
        model: prepared.model,
        permissionMode,
        onEvent: (ev) => {
          if (!ev || typeof ev !== "object") return;
          if (ev.type === "usage" && worker.activeTurn) {
            const parsed = normalizeUsage(ev.data);
            if (parsed) {
              worker.currentTurnUsage = parsed;
            }
          }
          if (ev.type === "info" && ev.data?.event === "plan_quota") {
            worker.planQuota = { windows: ev.data.windows, extraUsage: ev.data.extraUsage };
          }
          if (ev.type === "info" && ev.data?.event === "permission" && ev.data.decision === "deny") {
            worker.refusedPermission = { kind: ev.data.kind, reason: ev.data.reason };
          }
          if (Object.hasOwn(worker.heldText, ev.type) && typeof ev.data?.text === "string") {
            this.#pushText(worker, ev.type, ev.data);
            return;
          }
          this.#pushEvent(worker, ev.type, ev.data);
        },
        onExit: (info) => {
          this.#closeRoute(worker.routeToken);
          worker.shownDiff = null;
          this.#releaseHeldText(worker);
          if (worker.state !== "working" && worker.state !== "waiting") return;
          const err = info?.error;
          if (err || (info?.code !== 0 && info?.code !== null && info?.code !== undefined)) {
            const msg = this.#redact(
              err?.message || `ACP worker exited (code=${info?.code}, signal=${info?.signal})`,
            );
            this.#pushPost(worker, "error", msg);
            this.#failWorker(worker, msg);
          } else {
            this.#pushPost(worker, "stopped", "The worker ended.");
            this.#endWork(worker, "stopped");
            worker.updatedAt = new Date().toISOString();
          }
        },
      });

      worker.client = client;
      this.#workers.set(id, worker);
      this.#pushPost(worker, "task", task, COORDINATOR_ID);
    } catch (err) {
      this.#closeRoute(prepared?.routeToken);
      throw err;
    } finally {
      this.#pendingSpawns.delete(id);
    }

    try {
      await client.start();
    } catch (err) {
      if (worker.client === client) {
        const safeMsg = this.#redact(err instanceof Error ? err.message : String(err));
        this.#pushPost(worker, "error", safeMsg);
        this.#failWorker(worker, safeMsg);
        this.#closeRoute(worker.routeToken);
        try {
          await client.close();
        } catch {}
        worker.client = null;
        throw err instanceof WorkerError ? new WorkerError(err.kind, safeMsg) : new Error(safeMsg);
      }
    }
    if (worker.client !== client) {
      throw new WorkerError("conflict", `Worker "${id}" was stopped while it was starting`);
    }

    const turnPromise = this.#runTurn(worker, prepared.message);
    if (wait) {
      return await turnPromise;
    }
    turnPromise.catch(() => {});
    return this.#workerSummary(worker);
  }

  async send({ id, message, wait = false, sender = COORDINATOR_ID } = {}) {
    const worker = this.#requireWorker(id);
    if (typeof message !== "string" || !message.trim()) {
      throw new WorkerError("validation", "Worker message must be a non-empty string");
    }
    if (worker.state !== "waiting") {
      throw new WorkerError("conflict", `Worker "${id}" cannot accept messages in state "${worker.state}"`);
    }
    if (!worker.client) {
      throw new WorkerError("conflict", `Worker "${id}" has no active ACP client`);
    }

    this.#pushPost(worker, "note", message, sender);
    const turnPromise = this.#runTurn(worker, message);
    if (wait) {
      return await turnPromise;
    }
    turnPromise.catch(() => {});
    return this.#workerSummary(worker);
  }

  async cancel({ id } = {}) {
    const worker = this.#requireWorker(id);
    if (worker.state === "starting") {
      throw new WorkerError(
        "conflict",
        `Worker "${id}" is still starting and has no turn to cancel; stop it to end it`,
      );
    }
    if (worker.state !== "working") {
      throw new WorkerError("conflict", `Worker "${id}" has no turn to cancel in state "${worker.state}"`);
    }
    await worker.client.cancel();
    this.#pushEvent(worker, "info", { event: "cancel_requested" });
    return this.#workerSummary(worker);
  }

  async status({ id = null, includeDiff = false, includeEvents = true } = {}) {
    if (id !== null && id !== undefined) {
      const worker = this.#requireWorker(id);
      const out = this.#workerSummary(worker);
      if (includeEvents) {
        const kept = { events: worker.events.map((ev) => this.#shownEvent(ev)) };
        trimArrayTailToFit(kept, kept, "events", MAX_STATUS_EVENTS_BYTES);
        out.events = kept.events;
        out.eventsLeftOut = worker.events.length - kept.events.length;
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
        summary.diff = worker.worktreeRemoved ? null : this.#getWorkerDiff(worker, MAX_DIFF_PREVIEW_BYTES);
      }
      workers.push(summary);
    }

    return {
      gateway: this.#gatewayStats(),
      totals: this.#computeTotals(),
      workers,
    };
  }

  async wait({ ids, signal } = {}) {
    const workers = ids.map((id) => this.#requireWorker(id));
    if (!this.#shuttingDown && workers.every(isUnfinished)) await this.#untilOneEnds(workers, signal);
    if (this.#shuttingDown) throw new WorkerError("conflict", BROKER_ENDED_TEXT);
    return {
      finished: workers
        .filter((worker) => !isUnfinished(worker))
        .map((worker) => ({
          ...this.#workerSummary(worker),
          worktreeRemoved: worker.worktreeRemoved,
          outcome: outcomeOf(worker),
          stopReason: sanitizeValue(worker.lastStopReason, this.#usedSecrets, MAX_EVENT_STRING_BYTES),
          refusedPermission: sanitizeValue(worker.refusedPermission, this.#usedSecrets, MAX_EVENT_STRING_BYTES),
        })),
      working: workers.filter(isUnfinished).map(({ id }) => id),
    };
  }

  #untilOneEnds(workers, signal) {
    if (signal?.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const wake = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", wake);
        this.#waiters.delete(waiter);
        resolve();
      };
      const waiter = { workers, wake };
      const timer = setTimeout(wake, this.#waitSliceMs);
      signal?.addEventListener("abort", wake);
      this.#waiters.add(waiter);
    });
  }

  async diff({ id, mode = "diff" } = {}) {
    const worker = this.#requireWorker(id);
    if (typeof mode !== "string" || !VALID_DIFF_MODES.has(mode)) {
      throw new WorkerError("validation", `Invalid diff mode: ${String(mode)}`);
    }
    if (worker.isolation !== "worktree" || !worker.worktreePath) {
      throw new WorkerError("conflict", `Worker "${id}" does not use worktree isolation`);
    }
    if (worker.worktreeRemoved) {
      throw new WorkerError("conflict", `Worktree for worker "${id}" has already been removed`);
    }
    if (worker.worktreeError) {
      throw new WorkerError(
        "conflict",
        `The removal of the worktree at ${worker.worktreePath} failed, so its files may be incomplete and it gives no diff`,
      );
    }

    if (mode === "apply") worker.shownDiff = null;
    const result = this.#readShownDiff((redact) =>
      this.#worktreeOps.applyWorktreeDiff({
        repoRoot: worker.repoRoot,
        worktreePath: worker.worktreePath,
        baseSha: worker.baseSha,
        mode,
        redact,
      }),
    );
    if (result && Array.isArray(result.files)) {
      worker.filesChanged = result.files.length;
    }
    worker.updatedAt = new Date().toISOString();
    return result;
  }

  async stop(options) {
    return this.#trackClosing(this.#stopWorker(options));
  }

  async #stopWorker({ id, removeWorktree: shouldRemove = false } = {}) {
    const worker = this.#requireWorker(id);
    worker.stopsInProgress += 1;
    try {
      return await this.#endWorker(worker, shouldRemove);
    } finally {
      worker.stopsInProgress -= 1;
      this.#wakeWaiters(worker);
    }
  }

  async #endWorker(worker, shouldRemove) {
    this.#closeRoute(worker.routeToken);
    if (worker.state !== "stopped") this.#pushPost(worker, "stopped", "The worker was stopped.");
    this.#endWork(worker, "stopped");
    worker.updatedAt = new Date().toISOString();

    const client = worker.client;
    worker.client = null;
    if (client) {
      try {
        await client.close();
      } catch {}
    }
    worker.shownDiff = null;
    this.#releaseHeldText(worker);

    if (shouldRemove && worker.worktreePath && !worker.worktreeRemoved) {
      this.#keepLastDiff(worker);
      worker.worktreeRemoved = this.#worktreeOps.removeWorktree({
        dataDir: this.#dataDir,
        repoRoot: worker.repoRoot,
        worktreePath: worker.worktreePath,
      });
      worker.worktreeError = worker.worktreeRemoved
        ? null
        : `The worktree at ${worker.worktreePath} could not be removed: a program may still use it, or a file in it cannot be deleted. Repeat the stop with removeWorktree to try again`;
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

  async snapshot({ selectedId = null, conversation = null } = {}) {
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
      const recentEvents = worker.events.slice(-MAX_SNAPSHOT_EVENTS).map((ev) => this.#shownEvent(ev));
      const diff = this.#getSnapshotDiff(worker);
      selected = {
        id: worker.id,
        events: recentEvents,
        diff,
      };
    }

    const workers = workerList.map((worker) => ({
      ...this.#workerSummary(worker),
      inConversation: conversation && worker.conversation ? worker.conversation === conversation : null,
    }));

    const payload = {
      version: 1,
      generatedAt: new Date().toISOString(),
      gateway: this.#gatewayStats(),
      totals: this.#computeTotals(),
      conversation: conversation !== null,
      selectedId: resolvedSelectedId,
      workers,
      selected,
    };

    return boundSnapshotPayload(payload, MAX_SNAPSHOT_BYTES);
  }

  workerPosts() {
    return [...this.#workers.values()].flatMap((worker) =>
      worker.posts.map((post) => ({ ...post, to: [...post.to], text: this.#postText(post.text) })),
    );
  }

  async shutdown() {
    this.#shuttingDown = true;
    this.#stopReads.abort();
    if (this.#gatewayStartPromise) this.#trackClosing(this.#gatewayStartPromise);
    for (const worker of this.#workers.values()) {
      this.#closeRoute(worker.routeToken);
      if (ACTIVE_STATES.has(worker.state)) {
        this.#endWork(worker, "stopped");
        worker.updatedAt = new Date().toISOString();
      }
      const client = worker.client;
      worker.client = null;
      if (client) this.#closeClient(client);
    }
    for (const { wake } of this.#waiters) wake();
    await Promise.allSettled(this.#closings);

    const gw = this.#gateway;
    this.#gateway = null;
    this.#gatewayInfo = null;
    if (gw) this.#trackClosing(Promise.resolve().then(() => gw.close()));
    await Promise.allSettled(this.#closings);
  }
}
