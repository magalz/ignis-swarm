// Made-up snapshots with a feed (ADR-063). Importing this module has no side effects.

const CAPS = { send: false, cancel: false, stop: false, applyDiff: false, openFiles: false };
const USAGE = { inputTokens: 1200, cachedReadTokens: 0, outputTokens: 300, totalTokens: 1500, estimatedCostUsd: null, costIncomplete: false };

export const SWARM_ID = "11111111-1111-4111-8111-111111111111";
export const OLDER_SWARM_ID = "22222222-2222-4222-8222-222222222222";

const at = (minutes) => new Date(Date.UTC(2026, 0, 5, 12, minutes)).toISOString();

export function nativeWorker(name, changes = {}) {
  return {
    id: `native:${name}`,
    displayName: name,
    source: "native",
    role: name === "coordinator" ? "coordinator" : "worker",
    model: "gemini-4-neon-high",
    state: "working",
    workspaceMode: "inherit",
    cwd: null,
    repoRoot: null,
    threadId: null,
    threadTitle: null,
    taskSummary: null,
    usage: { ...USAGE },
    capabilities: { ...CAPS },
    lastResponsePreview: "",
    ...changes,
  };
}

export function pluginWorker(id, changes = {}) {
  return {
    id,
    displayName: id,
    source: "deepseek",
    role: "worker",
    provider: "commandcode",
    providerLabel: "Command Code",
    model: "deepseek/deepseek-v4.1-flash",
    effort: "high",
    state: "waiting",
    isolation: "worktree",
    permissionMode: "accept-edits",
    cwd: "C:/work/helper",
    repoRoot: "C:/work",
    startedAt: at(2),
    updatedAt: at(6),
    turns: 1,
    filesChanged: 2,
    usage: { ...USAGE, estimatedCostUsd: 0.0123 },
    lastError: null,
    worktreeError: null,
    lastResponsePreview: "helper-answer-text",
    threadTitle: null,
    taskSummary: null,
    capabilities: { ...CAPS, send: true, stop: true, openFiles: true, applyDiff: true },
    ...changes,
  };
}

export function reviewerWorker(runId, changes = {}) {
  return {
    id: `reviewer:${runId}`,
    displayName: "Blind Reviewer",
    source: "reviewer",
    role: "blind-review",
    provider: "claude",
    providerLabel: "claude",
    model: "claude-opus-5-6",
    effort: "medium",
    state: "running",
    repoRoot: "C:/work",
    headSha: null,
    startedAt: at(7),
    updatedAt: at(8),
    finishedAt: null,
    verdict: null,
    reason: null,
    durationMs: null,
    usage: { ...USAGE },
    capabilities: { ...CAPS, cancel: true },
    ...changes,
  };
}

export function post(key, from, to, text, changes = {}) {
  const source = from.startsWith("native:") ? "native" : from.startsWith("reviewer:") ? "reviewer" : "deepseek";
  return { key, source, seq: null, from, to, toAll: false, at: at(0), kind: "post", text, ...changes };
}

export function makeSwarmSnapshot(changes = {}) {
  const workers = [
    pluginWorker("helper"),
    nativeWorker("coordinator", { model: "gemini-4-carbon-high" }),
    nativeWorker("builder", { threadTitle: "Parser", taskSummary: "Write the parser" }),
    nativeWorker("checker", { state: "stopped" }),
    reviewerWorker("blind-review-abc-1234"),
  ];
  const posts = [
    post("n1", "native:coordinator", ["native:builder", "native:checker"], "@builder write the parser, then @checker tests it.", { seq: 1, at: at(1) }),
    post("p:helper:1", "native:coordinator", ["helper"], "helper-task-text: write the docs", { source: "deepseek", kind: "task", at: at(2) }),
    post("n2", "native:builder", ["native:checker"], "@checker the parser is ready.", { seq: 2, at: at(3) }),
    post("n3", "native:coordinator", [], "@all please be brief.", { seq: 3, at: at(4), toAll: true }),
    post("n4", "native:checker", ["native:coordinator"], "@coordinator all **12** tests pass in `tests/parser.test.js`.", { seq: 4, at: at(5) }),
    post("p:helper:2", "helper", ["native:coordinator"], "helper-answer-text", { kind: "answer", at: at(6) }),
    post("r:blind-review-abc-1234:start", "native:coordinator", ["reviewer:blind-review-abc-1234"], "Review started on claude (claude-opus-5-6).", {
      source: "reviewer",
      kind: "review",
      at: at(7),
    }),
    post("p:helper:3", "user", ["helper"], "also add an example", { source: "deepseek", kind: "note", at: at(8) }),
  ];
  return {
    version: 1,
    generatedAt: at(9),
    gateway: { running: true, requests: 1, reasoningCacheHits: 0, reasoningCacheMisses: 0 },
    workersSetup: "ready",
    workersProvider: "commandcode",
    workersKeyCommand: null,
    totals: {
      active: 1, working: 0, waiting: 1, inputTokens: 1200, cachedReadTokens: 0, outputTokens: 300, totalTokens: 1500,
      estimatedCostUsd: 0.0123, costIncomplete: false, allActive: 4, allWorking: 3, allWaiting: 1,
      bySource: { deepseek: 1, native: 3, reviewer: 1 },
    },
    swarm: {
      id: SWARM_ID,
      title: "Parser and docs",
      plan: null,
      head: 4,
      boardMessages: [],
      isCurrent: true,
      startedAt: at(1),
      updatedAt: at(5),
      availableSwarms: [
        { id: SWARM_ID, title: "Parser and docs", updatedAt: at(5), memberCount: 3, workingCount: 2 },
        { id: OLDER_SWARM_ID, title: "Older work", updatedAt: "2026-01-04T12:00:00.000Z", memberCount: 2, workingCount: 0 },
      ],
    },
    selectedId: "native:coordinator",
    sourceFilter: "all",
    workers,
    selected: null,
    feed: { posts, leftOut: 0, memberIds: workers.map((w) => w.id) },
    ...changes,
  };
}

/** A snapshot as large as the largest real swarm that was measured: `members` members and `posts` posts of about 3.5 KB. */
export function makeLargeSnapshot({ members = 37, posts = 74 } = {}) {
  const names = ["coordinator", ...Array.from({ length: members - 1 }, (_, i) => `worker-${i + 1}-of-the-large-swarm`)];
  const workers = names.map((name, i) => nativeWorker(name, { state: i < 8 ? "working" : i < 16 ? "waiting" : "stopped" }));
  const words = "The change is ready in `src/module.js`, the tests pass, and nothing else was touched. ";
  const list = Array.from({ length: posts }, (_, i) => {
    const worker = `native:${names[1 + (i % (members - 1))]}`;
    const isAsk = i % 2 === 0;
    return post(`n${i + 1}`, isAsk ? "native:coordinator" : worker, [isAsk ? worker : "native:coordinator"], words.repeat(40), { seq: i + 1, at: at(i) });
  });
  const base = makeSwarmSnapshot();
  return { ...base, workers, swarm: { ...base.swarm, head: posts }, feed: { posts: list, leftOut: 0, memberIds: workers.map((w) => w.id) } };
}
