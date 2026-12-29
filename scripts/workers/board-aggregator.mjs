import { brokerDataDir, brokerHome } from "../broker/config.mjs";
import { loadOnboardingState } from "../broker/onboarding.mjs";
import { workersCommand } from "../lib/common.mjs";
import {
  MAX_SNAPSHOT_BYTES,
  WorkerError,
  boundSnapshotPayload,
  collectBrokerSecrets,
  parseBoardItemId,
  resolveProviderKey,
  sumPaidWorkerCosts,
  validateBoardItemId,
  validateSourceFilter,
  validateSwarmId,
} from "./constants.mjs";
import { readNativeSwarmSnapshot } from "./native-swarm.mjs";
import { CLAUDE_CODE, READY_PROVIDER_IDS, WORKER_PROVIDERS } from "./providers/index.mjs";
import { knownUsd, readReviewRunsSnapshot } from "./review-runs.mjs";
import { buildSwarmFeed } from "./swarm-feed.mjs";

const DEEPSEEK_ACTIVE_STATES = new Set(["starting", "working", "waiting"]);
const UNIFIED_ACTIVE_STATES = new Set(["starting", "working", "running", "waiting"]);
const UNIFIED_WORKING_STATES = new Set(["working", "running"]);

function nonNegativeInt(value) {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? Math.trunc(num) : 0;
}

function idleGateway() {
  return {
    running: false,
    requests: 0,
    reasoningCacheHits: 0,
    reasoningCacheMisses: 0,
  };
}

function normalizeGateway(raw) {
  if (!raw || typeof raw !== "object") {
    return idleGateway();
  }
  return {
    running: Boolean(raw.running),
    requests: nonNegativeInt(raw.requests),
    reasoningCacheHits: nonNegativeInt(raw.reasoningCacheHits),
    reasoningCacheMisses: nonNegativeInt(raw.reasoningCacheMisses),
  };
}

function deepSeekCapabilities(worker) {
  const state = worker?.state;
  const isStopped = state === "stopped";
  return {
    send: state === "waiting",
    cancel: state === "working",
    stop: !isStopped,
    applyDiff: worker?.isolation === "worktree" && !isStopped,
    openFiles: Boolean(worker?.cwd || worker?.repoRoot),
  };
}

function normalizeDeepSeekWorker(worker) {
  const rawUsage = worker?.usage && typeof worker.usage === "object" ? worker.usage : {};
  const usage = {
    inputTokens: nonNegativeInt(rawUsage.inputTokens),
    cachedReadTokens: nonNegativeInt(rawUsage.cachedReadTokens),
    outputTokens: nonNegativeInt(rawUsage.outputTokens),
    totalTokens: nonNegativeInt(rawUsage.totalTokens),
    estimatedCostUsd: knownUsd(rawUsage.estimatedCostUsd),
    costIncomplete: Boolean(rawUsage.costIncomplete),
  };
  const baseCaps = deepSeekCapabilities(worker);
  const capabilities =
    worker?.capabilities && typeof worker.capabilities === "object"
      ? {
          send: Boolean(worker.capabilities.send),
          cancel: Boolean(worker.capabilities.cancel),
          stop: Boolean(worker.capabilities.stop),
          applyDiff: Boolean(worker.capabilities.applyDiff),
          openFiles: Boolean(worker.capabilities.openFiles),
        }
      : baseCaps;

  const provider = typeof worker?.provider === "string" && worker.provider ? worker.provider : "deepseek";

  return {
    ...worker,
    displayName:
      typeof worker?.displayName === "string" && worker.displayName
        ? worker.displayName
        : worker?.id ?? "",
    source: "deepseek",
    role: typeof worker?.role === "string" && worker.role ? worker.role : "worker",
    provider,
    providerLabel: WORKER_PROVIDERS.get(provider)?.label ?? provider,
    threadTitle: worker?.threadTitle ?? null,
    taskSummary: worker?.taskSummary ?? null,
    inConversation: worker?.inConversation ?? null,
    usage,
    capabilities,
  };
}

function normalizeNonDeepSeekWorker(worker, source, inConversation) {
  const rawUsage = worker?.usage && typeof worker.usage === "object" ? worker.usage : {};
  const usage = {
    inputTokens: nonNegativeInt(rawUsage.inputTokens),
    outputTokens: nonNegativeInt(rawUsage.outputTokens),
    cachedReadTokens: nonNegativeInt(rawUsage.cachedReadTokens),
    totalTokens: nonNegativeInt(rawUsage.totalTokens),
    estimatedCostUsd: source === "reviewer" ? knownUsd(rawUsage.estimatedCostUsd) : null,
    costIncomplete: source === "reviewer" && rawUsage.costIncomplete === true,
  };
  const rawCaps = worker?.capabilities && typeof worker.capabilities === "object" ? worker.capabilities : {};
  const capabilities =
    source === "reviewer"
      ? {
          send: false,
          cancel: worker?.state === "running" && rawCaps.cancel !== false,
          stop: false,
          applyDiff: false,
          openFiles: false,
        }
      : {
          send: false,
          cancel: false,
          stop: false,
          applyDiff: false,
          openFiles: Boolean(rawCaps.openFiles),
        };

  return {
    ...worker,
    source,
    inConversation,
    usage,
    capabilities,
  };
}

function computeTotals(deepseekWorkers, nativeWorkers, reviewerWorkers) {
  let active = 0;
  let working = 0;
  let waiting = 0;
  let inputTokens = 0;
  let cachedReadTokens = 0;
  let outputTokens = 0;
  let totalTokens = 0;

  for (const w of deepseekWorkers) {
    if (DEEPSEEK_ACTIVE_STATES.has(w.state)) active += 1;
    if (w.state === "working") working += 1;
    if (w.state === "waiting") waiting += 1;
    inputTokens += nonNegativeInt(w.usage?.inputTokens);
    cachedReadTokens += nonNegativeInt(w.usage?.cachedReadTokens);
    outputTokens += nonNegativeInt(w.usage?.outputTokens);
    totalTokens += nonNegativeInt(w.usage?.totalTokens);
  }

  let allActive = 0;
  let allWorking = 0;
  let allWaiting = 0;
  for (const group of [deepseekWorkers, nativeWorkers, reviewerWorkers]) {
    for (const w of group) {
      if (UNIFIED_ACTIVE_STATES.has(w.state)) allActive += 1;
      if (UNIFIED_WORKING_STATES.has(w.state)) allWorking += 1;
      if (w.state === "waiting") allWaiting += 1;
    }
  }

  return {
    active,
    working,
    waiting,
    inputTokens,
    cachedReadTokens,
    outputTokens,
    totalTokens,
    ...sumPaidWorkerCosts(deepseekWorkers),
    allActive,
    allWorking,
    allWaiting,
    bySource: {
      deepseek: deepseekWorkers.length,
      native: nativeWorkers.length,
      reviewer: reviewerWorkers.length,
    },
  };
}

function resolveSelectedId(requestedSelectedId, workers) {
  if (requestedSelectedId && workers.some((w) => w.id === requestedSelectedId)) {
    return requestedSelectedId;
  }
  const firstActive = workers.find((w) => UNIFIED_ACTIVE_STATES.has(w.state));
  if (firstActive) {
    return firstActive.id;
  }
  return workers[0]?.id ?? null;
}

export class BoardAggregator {
  #workerPool;
  #home;
  #dataDir;
  #brainDir;
  #env;
  #readNativeSwarm;
  #readReviewRuns;
  #platform;
  #now;
  #isPidAlive;
  #maxSnapshotBytes;

  constructor({
    workerPool = null,
    home,
    dataDir,
    brainDir,
    env = null,
    readNativeSwarm = readNativeSwarmSnapshot,
    readReviewRuns = readReviewRunsSnapshot,
    platform = process.platform,
    now = Date.now,
    isPidAlive,
    maxSnapshotBytes = MAX_SNAPSHOT_BYTES,
  } = {}) {
    this.#workerPool = workerPool;
    this.#home = typeof home === "string" && home.trim() ? home : brokerHome();
    this.#dataDir = typeof dataDir === "string" && dataDir.trim() ? dataDir : brokerDataDir(this.#home);
    this.#brainDir = brainDir;
    this.#env = env;
    this.#readNativeSwarm = readNativeSwarm;
    this.#readReviewRuns = readReviewRuns;
    this.#platform = platform;
    this.#now = now;
    this.#isPidAlive = isPidAlive;
    this.#maxSnapshotBytes = maxSnapshotBytes;
  }

  get home() {
    return this.#home;
  }

  get dataDir() {
    return this.#dataDir;
  }

  #collectSecrets(env) {
    return collectBrokerSecrets(this.#home, env).filter((value) => value.length >= 4);
  }

  #readWorkersSetup(env) {
    let settings;
    try {
      settings = loadOnboardingState(this.#dataDir).workers;
    } catch {
      return { workersSetup: null, workersProvider: null, workersKeyCommand: null };
    }
    const workersProvider = settings.provider;
    if (settings.enabled !== true) return { workersSetup: "off", workersProvider, workersKeyCommand: null };
    const usable = workersProvider === null ? READY_PROVIDER_IDS : [workersProvider];
    const canStart =
      workersProvider === CLAUDE_CODE.id || usable.some((id) => resolveProviderKey(id, this.#home, env) !== null);
    if (canStart) return { workersSetup: "ready", workersProvider, workersKeyCommand: null };
    return { workersSetup: "missing_key", workersProvider, workersKeyCommand: workersCommand(`key set ${workersProvider ?? "<provider>"}`) };
  }

  async #readDeepSeekSlice(selectedId, conversation) {
    if (!this.#workerPool || typeof this.#workerPool.snapshot !== "function") {
      return { gateway: idleGateway(), workers: [], selected: null };
    }
    try {
      const snap = await this.#workerPool.snapshot({ selectedId, conversation });
      return snap && typeof snap === "object"
        ? snap
        : { gateway: idleGateway(), workers: [], selected: null };
    } catch (err) {
      if (err instanceof WorkerError && err.kind === "config") {
        return { gateway: idleGateway(), workers: [], selected: null };
      }
      throw err;
    }
  }

  async snapshot({ selectedId = null, swarmId = null, sourceFilter = "all", cwd = null, posts = false, conversation = null } = {}) {
    const validatedFilter = validateSourceFilter(sourceFilter);
    const validatedSwarmId =
      swarmId !== undefined && swarmId !== null && String(swarmId).trim() !== ""
        ? validateSwarmId(swarmId)
        : null;
    const requestedSelectedId =
      selectedId !== undefined && selectedId !== null && String(selectedId).trim() !== ""
        ? validateBoardItemId(selectedId)
        : null;
    const requestedParsed = requestedSelectedId ? parseBoardItemId(requestedSelectedId) : null;
    const normalizedCwd = typeof cwd === "string" && cwd.trim() ? cwd.trim() : null;
    const env = this.#env ?? process.env;
    const nowMs = typeof this.#now === "function" ? this.#now() : Date.now();
    const secrets = this.#collectSecrets(env);

    const detailSource = posts ? null : requestedParsed?.source;
    const askedPosts = posts ? { posts: true } : {};

    const dsPass1Id =
      detailSource === "deepseek"
        ? requestedParsed.rawId
        : requestedSelectedId === null && !posts
          ? null
          : "";

    const dsSnap = await this.#readDeepSeekSlice(dsPass1Id, conversation);
    const nativeSnap = this.#readNativeSwarm({
      brainDir: this.#brainDir,
      env,
      cwd: normalizedCwd ?? undefined,
      swarmId: validatedSwarmId ?? undefined,
      selectedId: detailSource === "native" ? requestedSelectedId : undefined,
      secrets,
      platform: this.#platform,
      now: () => nowMs,
      ...askedPosts,
    });
    const reviewOpts = {
      dataDir: this.#dataDir,
      selectedId: detailSource === "reviewer" ? requestedSelectedId : null,
      nowMs,
      secrets,
      ...askedPosts,
      ...(typeof this.#isPidAlive === "function" ? { isPidAlive: this.#isPidAlive } : {}),
    };
    const reviewSnap = this.#readReviewRuns(reviewOpts);

    const deepseekWorkers = (Array.isArray(dsSnap?.workers) ? dsSnap.workers : []).map(
      normalizeDeepSeekWorker,
    );
    const swarm = nativeSnap?.swarm ?? null;
    const isSwarmOfCall = conversation && swarm?.id ? swarm.id === conversation : null;
    const nativeWorkers = (Array.isArray(nativeSnap?.workers) ? nativeSnap.workers : []).map((w) =>
      normalizeNonDeepSeekWorker(w, "native", isSwarmOfCall),
    );
    const reviewerWorkers = (Array.isArray(reviewSnap?.workers) ? reviewSnap.workers : []).map((w) =>
      normalizeNonDeepSeekWorker(w, "reviewer", null),
    );

    const workers = [...deepseekWorkers, ...nativeWorkers, ...reviewerWorkers];
    const resolvedSelectedId = resolveSelectedId(requestedSelectedId, workers);

    let selected = null;
    if (resolvedSelectedId !== null && !posts) {
      const selectedWorker = workers.find((w) => w.id === resolvedSelectedId) ?? null;
      if (selectedWorker) {
        if (selectedWorker.source === "deepseek") {
          let rawSel = dsSnap?.selected?.id === resolvedSelectedId ? dsSnap.selected : null;
          if (!rawSel) {
            const pass2 = await this.#readDeepSeekSlice(resolvedSelectedId, conversation);
            rawSel = pass2?.selected?.id === resolvedSelectedId ? pass2.selected : null;
          }
          selected = {
            id: selectedWorker.id,
            worker: selectedWorker,
            events: Array.isArray(rawSel?.events) ? rawSel.events : [],
            diff: rawSel?.diff ?? null,
          };
        } else if (selectedWorker.source === "native") {
          let rawSel =
            nativeSnap?.selected?.worker?.id === resolvedSelectedId ? nativeSnap.selected : null;
          if (!rawSel) {
            const pass2 = this.#readNativeSwarm({
              brainDir: this.#brainDir,
              env,
              cwd: normalizedCwd ?? undefined,
              swarmId: nativeSnap?.swarm?.id ?? validatedSwarmId ?? undefined,
              selectedId: resolvedSelectedId,
              secrets,
              platform: this.#platform,
              now: () => nowMs,
            });
            rawSel = pass2?.selected?.worker?.id === resolvedSelectedId ? pass2.selected : null;
          }
          selected = {
            id: selectedWorker.id,
            worker: selectedWorker,
            events: Array.isArray(rawSel?.events) ? rawSel.events : [],
            diff: rawSel?.diff ?? null,
          };
        } else if (selectedWorker.source === "reviewer") {
          let rawSel =
            reviewSnap?.selected?.worker?.id === resolvedSelectedId ? reviewSnap.selected : null;
          if (!rawSel) {
            const pass2 = this.#readReviewRuns({
              ...reviewOpts,
              selectedId: resolvedSelectedId,
            });
            rawSel = pass2?.selected?.worker?.id === resolvedSelectedId ? pass2.selected : null;
          }
          selected = {
            id: selectedWorker.id,
            worker: selectedWorker,
            events: Array.isArray(rawSel?.events) ? rawSel.events : [],
            diff: null,
            review: rawSel?.review ?? null,
          };
        }
      }
    }

    const payload = {
      version: 1,
      generatedAt: new Date(nowMs).toISOString(),
      gateway: normalizeGateway(dsSnap?.gateway),
      ...this.#readWorkersSetup(env),
      totals: computeTotals(deepseekWorkers, nativeWorkers, reviewerWorkers),
      swarm: posts && swarm ? { ...swarm, boardMessages: [] } : swarm,
      conversation: conversation !== null,
      selectedId: resolvedSelectedId,
      sourceFilter: validatedFilter,
      workers,
      selected,
      ...(posts
        ? {
            feed: buildSwarmFeed({
              native: { swarm, posts: nativeSnap?.posts ?? [] },
              workers,
              workerPosts: this.#workerPool?.workerPosts?.(),
              reviewPosts: reviewSnap?.posts,
            }),
          }
        : {}),
    };

    return boundSnapshotPayload(payload, this.#maxSnapshotBytes);
  }
}
