import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { saveOnboardingState } from "../scripts/broker/onboarding.mjs";
import { BoardAggregator } from "../scripts/workers/board-aggregator.mjs";
import { MAX_POSTS_PER_WORKER, MAX_POST_BYTES, MAX_SNAPSHOT_BYTES } from "../scripts/workers/constants.mjs";
import { handleWorkerToolCall, workerToolsCatalog } from "../scripts/workers/mcp-tools.mjs";
import { readNativeSwarmSnapshot } from "../scripts/workers/native-swarm.mjs";
import { WorkerPool } from "../scripts/workers/pool.mjs";
import { createReviewRunRecorder, readReviewRunsSnapshot } from "../scripts/workers/review-runs.mjs";
import { buildSwarmFeed } from "../scripts/workers/swarm-feed.mjs";
import { mk } from "./helpers.mjs";

const COORDINATOR = "native:coordinator";
const SECRET = ["sk", "0123456789abcdef".repeat(2)].join("-");
const nextTick = () => new Promise((resolve) => setImmediate(resolve));
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const pad = (n) => String(n).padStart(2, "0");
const localTime = (ms) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
};

function makePool(dir, { env = { DEEPSEEK_API_KEY: SECRET } } = {}) {
  saveOnboardingState(dir, { workers: { enabled: true } });
  const clients = new Map();
  const starts = new Map();
  let routes = 0;
  const pool = new WorkerPool({
    home: dir,
    dataDir: dir,
    env,
    gatewayFactory: () => ({
      start: async () => ({ url: "http://127.0.0.1:1", port: 1, token: "gw" }),
      close: async () => {},
      addRoute: () => ({ token: `gw-route-token-${(routes += 1)}` }),
      removeRoute() {},
      setProviderKey() {},
      stats: () => ({ running: true, requests: 0, reasoningCacheHits: 0, reasoningCacheMisses: 0 }),
    }),
    acpFactory: (opts) => {
      let turn = null;
      const settle = (how, value) => {
        const current = turn;
        turn = null;
        current?.[how](value);
      };
      const client = {
        opts,
        prompts: [],
        start: () => starts.get(opts.workerId)?.(client) ?? Promise.resolve(),
        prompt(text) {
          this.prompts.push(text);
          return new Promise((resolve, reject) => (turn = { resolve, reject }));
        },
        cancel: async () => settle("resolve", { stopReason: "cancelled", usage: null, text: "" }),
        close: async () => settle("reject", new Error("ACP worker client closed")),
        async answer(text, stopReason = "end_turn") {
          settle("resolve", { stopReason, usage: null, text });
          await nextTick();
        },
        async fail(message) {
          settle("reject", new Error(message));
          await nextTick();
        },
      };
      clients.set(opts.workerId, client);
      return client;
    },
  });
  const spawn = (id, extra = {}) => pool.spawn({ id, task: "Write the docs", cwd: dir, isolation: "shared", ...extra });
  const postsOf = (id) => pool.workerPosts().filter((post) => post.from === id || post.to.includes(id));
  return { pool, clients, starts, spawn, postsOf, kinds: (id) => postsOf(id).map((post) => post.kind) };
}

function writeSwarm(brainDir, id, { members = ["coordinator", "builder", "checker"], posts = [], updatedAt } = {}) {
  const dir = path.join(brainDir, id, ".system_generated", "swarm");
  fs.mkdirSync(dir, { recursive: true });
  const files = {
    "swarm.json": JSON.stringify({ id, title: id }),
    "members.json": JSON.stringify({ title: id, members: Object.fromEntries(members.map((name) => [name, { phase: "WORKING" }])) }),
    "board.jsonl": posts.map((post, i) => `${JSON.stringify({ seq: i + 1, ...post })}\n`).join(""),
  };
  for (const [name, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, name), content);
    if (updatedAt) fs.utimesSync(path.join(dir, name), new Date(updatedAt), new Date(updatedAt));
  }
}

const native = (posts, changes = {}) => ({
  swarm: { id: "s1", isCurrent: true, startedAt: null, updatedAt: null, ...changes },
  posts: posts.map((post, i) => ({ seq: i + 1, agent: "coordinator", text: "", at: null, ...post })),
});
const item = (id, source, changes = {}) => ({ id, source, displayName: id.replace("native:", ""), state: "waiting", ...changes });
const members = (...names) => names.map((name) => item(`native:${name}`, "native"));
const at = (minutes, ms = 0) => new Date(Date.UTC(2026, 0, 5, 12, minutes, 0, ms)).toISOString();
const own = (key, from, to, changes = {}) => ({ key, from, to: [to], at: at(0), kind: "note", text: key, ...changes });

describe("one feed of a native swarm, a plugin worker and a review", () => {
  it("gives one list in time order, with the ids and the kinds of ADR-063", async (t) => {
    const dir = mk(t);
    const h = makePool(dir);
    const board = new BoardAggregator({ workerPool: h.pool, home: dir, dataDir: dir, brainDir: path.join(dir, "brain"), env: {} });
    await h.spawn("helper");
    await h.clients.get("helper").answer("The docs are ready");
    await pause(5);
    const review = createReviewRunRecorder({
      dataDir: dir,
      role: "blind",
      chain: [{ provider: "claude", model: "model-a" }, { provider: "codex", model: "model-b" }],
    });
    review.stepStart(0);
    review.stepFailed(0, null, "no quota left");
    await pause(5);
    review.stepStart(1);
    await pause(5);
    review.finish({ verdict: "ISSUES", reason: "one open point", outputPreview: "The parser drops a line." });
    const now = Date.now();
    writeSwarm(path.join(dir, "brain"), "swarm-one", {
      posts: [
        { agent: "coordinator", text: "@builder go, then @helper", time: localTime(now - 60_000) },
        { agent: "builder", text: "@coordinator done", time: localTime(now + 60_000) },
      ],
    });

    const snap = await board.snapshot({ posts: true });
    const reviewer = `reviewer:${review.runId}`;
    assert.deepEqual(
      snap.feed.posts.map(({ source, seq, from, to, toAll, kind }) => [source, seq, from, to, toAll, kind]),
      [
        ["native", 1, COORDINATOR, ["helper", "native:builder"], false, "post"],
        ["deepseek", null, COORDINATOR, ["helper"], false, "task"],
        ["deepseek", null, "helper", [COORDINATOR], false, "answer"],
        ["reviewer", null, COORDINATOR, [reviewer], false, "review"],
        ["reviewer", null, reviewer, [COORDINATOR], false, "step"],
        ["reviewer", null, reviewer, [COORDINATOR], false, "verdict"],
        ["native", 2, "native:builder", [COORDINATOR], false, "post"],
      ],
    );
    const texts = snap.feed.posts.map((post) => post.text);
    assert.deepEqual(texts.slice(1, 3), ["Write the docs", "The docs are ready"]);
    assert.match(texts[3], /claude.*model-a/);
    assert.match(texts[4], /model-b.*no quota left/s);
    assert.match(texts[5], /ISSUES.*one open point.*The parser drops a line\./s);
    assert.equal(snap.feed.leftOut, 0);
    assert.deepEqual(snap.feed.memberIds, snap.workers.map((w) => w.id));
    assert.deepEqual([snap.selected, snap.swarm.boardMessages, snap.swarm.isCurrent], [null, [], true]);
    for (const post of snap.feed.posts) {
      assert.deepEqual(Object.keys(post).sort(), ["at", "from", "key", "kind", "seq", "source", "text", "to", "toAll"]);
    }

    const keys = snap.feed.posts.map((post) => post.key);
    assert.equal(new Set(keys).size, keys.length);
    assert.deepEqual((await board.snapshot({ posts: true })).feed, snap.feed);
  });

  it("gives the tasks of plugin workers also without a native swarm", async (t) => {
    const dir = mk(t);
    const h = makePool(dir);
    await h.spawn("helper");
    const snap = await new BoardAggregator({ workerPool: h.pool, home: dir, dataDir: dir, brainDir: dir, env: {} }).snapshot({ posts: true });
    assert.equal(snap.swarm, null);
    assert.deepEqual(snap.feed.posts.map((post) => [post.from, post.to, post.kind]), [[COORDINATOR, ["helper"], "task"]]);
    assert.deepEqual(snap.feed.memberIds, ["helper"]);
  });

  it("reads no diff and no detail of a selected worker", async () => {
    const asked = [];
    const board = new BoardAggregator({
      home: "nowhere",
      dataDir: "nowhere",
      env: {},
      workerPool: {
        workerPosts: () => [],
        snapshot: async ({ selectedId }) => {
          asked.push(["pool", selectedId]);
          return { workers: [{ id: "helper", state: "waiting" }], selected: null };
        },
      },
      readNativeSwarm: ({ selectedId }) => {
        asked.push(["native", selectedId]);
        return { swarm: null, workers: members("builder"), posts: [] };
      },
      readReviewRuns: ({ selectedId }) => {
        asked.push(["reviews", selectedId]);
        return { workers: [], posts: [] };
      },
    });
    for (const selectedId of ["native:builder", "helper", null]) {
      asked.length = 0;
      const snap = await board.snapshot({ selectedId, posts: true });
      assert.deepEqual(asked, [["pool", ""], ["native", undefined], ["reviews", null]]);
      assert.deepEqual([snap.selectedId, snap.selected], [selectedId ?? "helper", null]);
    }
  });
});

describe("the order of the feed", () => {
  const order = (feed) => feed.posts.map((post) => post.text);

  it("sorts sources that share a second by time, and equal times by the number on the board", () => {
    const feed = buildSwarmFeed({
      native: native([
        { seq: 7, text: "seven", at: at(1) },
        { seq: 6, text: "six", at: at(1) },
        { seq: 8, text: "eight", at: at(2) },
      ]),
      workers: [...members("coordinator"), item("helper", "deepseek")],
      workerPosts: [own("late", COORDINATOR, "helper", { at: at(1, 400) }), own("early", COORDINATOR, "helper", { at: at(0, 900) })],
    });
    assert.deepEqual(order(feed), ["early", "six", "seven", "late", "eight"]);
  });

  it("keeps a post without a time after the one before it on its board", () => {
    const feed = buildSwarmFeed({
      native: native([{ text: "one", at: at(1) }, { text: "two" }, { text: "three", at: at(3) }]),
      workers: [...members("coordinator"), item("helper", "deepseek")],
      workerPosts: [own("between", COORDINATOR, "helper", { at: at(2) }), own("same", COORDINATOR, "helper", { at: at(1) })],
    });
    assert.deepEqual(order(feed), ["one", "two", "same", "between", "three"]);
    assert.equal(feed.posts[1].at, null);
  });

  it("turns a native time in local time into UTC, keeps the moment of a time with a zone, and gives null for others", (t) => {
    const brainDir = mk(t);
    const times = ["2026-01-05 09:01:02", "2026-07-05 09:01:02", "2026-01-05T09:01:02+02:00", "2026-01-05T09:01:02.5Z", "soon", "2026-01-05 29:01:02", "5"];
    writeSwarm(brainDir, "swarm-zone", { posts: times.map((time) => ({ agent: "builder", text: "x", time })) });
    const code = `
      import { readNativeSwarmSnapshot } from ${JSON.stringify(new URL("../scripts/workers/native-swarm.mjs", import.meta.url).href)};
      const { swarm, posts } = readNativeSwarmSnapshot({ brainDir: process.argv[1], posts: true });
      console.log(JSON.stringify({ at: (posts ?? []).map((post) => post.at), startedAt: swarm.startedAt, updatedAt: swarm.updatedAt }));`;
    const out = execFileSync(process.execPath, ["--input-type=module", "-e", code, brainDir], {
      env: { ...process.env, TZ: "America/New_York" },
      encoding: "utf8",
      timeout: 30_000,
    });
    assert.deepEqual(JSON.parse(out), {
      at: ["2026-01-05T14:01:02.000Z", "2026-07-05T13:01:02.000Z", "2026-01-05T07:01:02.000Z", "2026-01-05T09:01:02.500Z", null, null, null],
      startedAt: "2026-01-05T07:01:02.000Z",
      updatedAt: "2026-07-05T13:01:02.000Z",
    });
  });
});

describe("the recipients of a native post", () => {
  const read = (text, workers, agent = "coordinator") => {
    const [post] = buildSwarmFeed({ native: native([{ text, agent }]), workers }).posts;
    assert.ok(post, "the feed has no post");
    return [post.to, post.toAll];
  };

  it("names members and plugin workers, not the sender, and only whole names", () => {
    const workers = [...members("coordinator", "build", "build-2"), item("helper", "deepseek"), item("reviewer:r1", "reviewer")];
    assert.deepEqual(read("@build-2 and @helper, not x@build or @coordinator", workers), [["native:build-2", "helper"], false]);
    assert.deepEqual(read("@all please", workers), [[], true]);
    assert.deepEqual(read("@allies", workers), [[], false]);
  });

  it("reads a name with characters of a regular expression as it is", () => {
    const workers = members("a.b", "c++", "(d", "[e]*");
    assert.deepEqual(read("@axb", workers), [[], false]);
    assert.deepEqual(read("@a.b @c++ @(d @[e]*", workers), [["native:a.b", "native:c++", "native:(d", "native:[e]*"], false]);
  });

  it("reads them before the text is cut, and keeps a sender who is no member any more", () => {
    const text = `${"é".repeat(MAX_POST_BYTES)} @build @all`;
    const [post] = buildSwarmFeed({ native: native([{ text, agent: "gone" }]), workers: members("build") }).posts;
    assert.ok(post, "the feed has no post");
    assert.deepEqual([post.from, post.to, post.toAll], ["native:gone", ["native:build"], true]);
    assert.equal(post.text, "é".repeat(MAX_POST_BYTES / 2));
  });

  it("gives each post its own key, also when the board repeats a number", () => {
    const posts = [{ seq: 1 }, { seq: 1 }, { seq: 2 }];
    const keys = (id) => buildSwarmFeed({ native: native(posts, { id }), workers: [] }).posts.map((post) => post.key);
    assert.equal(new Set([...keys("s1"), ...keys("s2")]).size, 6);
  });
});

describe("the members of a feed", () => {
  const workers = [
    ...members("coordinator"),
    item("before", "deepseek", { startedAt: at(1), updatedAt: at(5) }),
    item("during", "deepseek", { startedAt: at(9), updatedAt: at(12) }),
    item("busy", "deepseek", { state: "working", startedAt: at(1), updatedAt: at(2) }),
    item("after", "deepseek", { state: "working", startedAt: at(21), updatedAt: at(22) }),
    item("reviewer:in", "reviewer", { state: "passed", startedAt: at(20), updatedAt: at(30) }),
    item("reviewer:out", "reviewer", { state: "running", startedAt: at(25), updatedAt: at(30) }),
  ];
  const all = workers.map((w) => w.id);
  const workerPosts = ["before", "during", "busy", "after"].map((id) => own(id, COORDINATOR, id));
  const reviewPosts = ["reviewer:in", "reviewer:out"].map((id) => own(id, id, COORDINATOR));
  const show = (changes) => {
    const source = changes ? native([{ text: "@after @during", at: at(10) }], changes) : { swarm: null, posts: [] };
    const feed = buildSwarmFeed({ native: source, workers, workerPosts, reviewPosts });
    return { ids: feed.memberIds, own: feed.posts.filter((p) => p.source !== "native").map((p) => p.text), to: feed.posts.find((p) => p.source === "native")?.to };
  };

  it("has only what ran in the time of an older swarm", () => {
    const shown = ["during", "busy", "reviewer:in"];
    const older = show({ isCurrent: false, startedAt: at(10), updatedAt: at(20) });
    assert.deepEqual(older, { ids: [COORDINATOR, ...shown], own: shown, to: ["during"] });
    assert.deepEqual(show({ isCurrent: false }).ids, [COORDINATOR]);
  });

  it("has all of them with the current swarm and without a swarm", () => {
    assert.deepEqual(show({ isCurrent: true, startedAt: at(10), updatedAt: at(20) }).ids, all);
    assert.deepEqual(show(null), { ids: all, own: all.slice(1), to: undefined });
  });

  it("knows the current swarm from an older one that was chosen", (t) => {
    const brainDir = mk(t);
    writeSwarm(brainDir, "swarm-old", { updatedAt: at(0) });
    writeSwarm(brainDir, "swarm-new", { updatedAt: at(50) });
    const isCurrent = (swarmId) => readNativeSwarmSnapshot({ brainDir, swarmId, posts: true }).swarm.isCurrent;
    assert.deepEqual([undefined, "swarm-new", "swarm-old"].map(isCurrent), [true, true, false]);
  });
});

describe("a feed that is too large", () => {
  it("drops the oldest posts, counts them, and stays within the limit", async (t) => {
    const dir = mk(t);
    const posts = Array.from({ length: 150 }, (_, i) => ({ agent: "builder", text: `${i + 1} ${"x".repeat(9000)}`, time: localTime(Date.UTC(2026, 0, 5) + i * 1000) }));
    writeSwarm(dir, "swarm-big", { posts });
    const snap = await new BoardAggregator({ home: dir, dataDir: dir, brainDir: dir, env: {} }).snapshot({ posts: true });
    const seqs = snap.feed.posts.map((post) => post.seq);
    assert.ok(Buffer.byteLength(JSON.stringify(snap)) <= MAX_SNAPSHOT_BYTES);
    assert.ok(seqs.length > 40 && seqs.length < 150);
    assert.deepEqual(seqs, posts.map((_, i) => i + 1).slice(-seqs.length));
    assert.equal(snap.feed.leftOut, 150 - seqs.length);
  });

  it("stays within every limit, also where the count gets another digit", async () => {
    const list = Array.from({ length: 120 }, (_, i) => ({ seq: i + 1, agent: "builder", text: "x".repeat(20), at: at(i) }));
    const read = async (maxSnapshotBytes) =>
      new BoardAggregator({
        home: "nowhere",
        dataDir: "nowhere",
        env: {},
        now: () => Date.UTC(2026, 0, 5),
        maxSnapshotBytes,
        readNativeSwarm: () => ({ swarm: { id: "s1", isCurrent: true }, workers: [], posts: list }),
        readReviewRuns: () => ({ workers: [], posts: [] }),
      }).snapshot({ posts: true });
    const full = Buffer.byteLength(JSON.stringify(await read(MAX_SNAPSHOT_BYTES)));
    for (let limit = full - 2500; limit <= full; limit += 1) {
      const snap = await read(limit);
      assert.ok(Buffer.byteLength(JSON.stringify(snap)) <= limit, `over the limit of ${limit}`);
      assert.equal(snap.feed.leftOut + snap.feed.posts.length, 120);
    }
  });
});

describe("a snapshot without posts", () => {
  it("of the pool and of the board has nothing new", async (t) => {
    const dir = mk(t);
    const h = makePool(dir);
    await h.spawn("helper");
    await h.clients.get("helper").answer("Ready");
    writeSwarm(dir, "swarm-one", { posts: [{ agent: "builder", text: "hello", time: "2026-01-05 09:01:02" }] });
    const poolSnap = await h.pool.snapshot({ selectedId: "helper" });
    const [worker] = poolSnap.workers;
    const { startedAt, updatedAt } = worker;
    const zero = { inputTokens: 0, cachedReadTokens: 0, outputTokens: 0, totalTokens: 0 };
    const cost = { estimatedCostUsd: 0, costIncomplete: false };
    const gateway = { running: true, requests: 0, reasoningCacheHits: 0, reasoningCacheMisses: 0 };
    const totals = { active: 1, working: 0, waiting: 1, ...zero, ...cost };
    const helper = {
      id: "helper",
      provider: "deepseek",
      model: worker.model,
      effort: worker.effort,
      state: "waiting",
      isolation: "shared",
      permissionMode: "accept-edits",
      cwd: path.resolve(dir),
      repoRoot: path.resolve(dir),
      startedAt,
      updatedAt,
      turns: 1,
      filesChanged: 0,
      usage: { ...zero, ...cost },
      lastError: null,
      worktreeError: null,
      lastResponsePreview: "Ready",
      billing: "key",
      planLabel: null,
      planQuota: null,
      inConversation: null,
    };
    assert.deepEqual(poolSnap, {
      version: 1,
      generatedAt: poolSnap.generatedAt,
      gateway,
      totals,
      conversation: false,
      selectedId: "helper",
      workers: [helper],
      selected: { id: "helper", events: [], diff: null },
    });

    const board = new BoardAggregator({ workerPool: h.pool, home: dir, dataDir: dir, brainDir: dir, env: {} });
    const snap = await board.snapshot({});
    const shown = {
      ...helper,
      displayName: "helper",
      source: "deepseek",
      role: "worker",
      providerLabel: "DeepSeek",
      threadTitle: null,
      taskSummary: null,
      capabilities: { send: true, cancel: false, stop: true, applyDiff: false, openFiles: true },
    };
    const member = (name) => ({
      id: `native:${name}`,
      displayName: name,
      source: "native",
      role: name === "coordinator" ? name : "worker",
      model: null,
      state: "working",
      workspaceMode: "inherit",
      cwd: null,
      repoRoot: null,
      threadId: null,
      threadTitle: null,
      taskSummary: null,
      inConversation: null,
      usage: { ...zero, estimatedCostUsd: null, costIncomplete: false },
      capabilities: { send: false, cancel: false, stop: false, applyDiff: false, openFiles: false },
      lastResponsePreview: name === "builder" ? "hello" : "",
    });
    assert.deepEqual(snap, {
      version: 1,
      generatedAt: snap.generatedAt,
      gateway,
      workersSetup: snap.workersSetup,
      workersProvider: snap.workersProvider,
      workersKeyCommand: snap.workersKeyCommand,
      totals: { ...totals, allActive: 4, allWorking: 3, allWaiting: 1, bySource: { deepseek: 1, native: 3, reviewer: 0 } },
      conversation: false,
      swarm: {
        id: "swarm-one",
        title: "swarm-one",
        plan: null,
        head: 1,
        boardMessages: [{ seq: 1, agent: "builder", text: "hello", time: "2026-01-05 09:01:02" }],
        availableSwarms: [{ id: "swarm-one", title: "swarm-one", updatedAt: snap.swarm.availableSwarms[0].updatedAt, memberCount: 3, workingCount: 3 }],
      },
      selectedId: "helper",
      sourceFilter: "all",
      workers: [shown, ...["coordinator", "builder", "checker"].map(member)],
      selected: { id: "helper", worker: shown, events: [], diff: null },
    });
  });
});

describe("the posts of a plugin worker", () => {
  it("have the task as it was written, each message with its sender, and the answers", async (t) => {
    const dir = mk(t);
    const h = makePool(dir);
    await h.spawn("helper", { permissionMode: "sandbox" });
    const client = h.clients.get("helper");
    assert.notEqual(client.prompts[0], "Write the docs");
    await client.answer("Ready");
    await handleWorkerToolCall(h.pool, "worker_send", { id: "helper", message: "Now the tests", sender: "user" });
    await client.answer("  \n");
    await handleWorkerToolCall(h.pool, "worker_ui_action", { action: "send", id: "helper", message: "Also an example" });
    await client.answer("Added");
    assert.deepEqual(
      h.postsOf("helper").map(({ kind, from, to, text }) => [kind, from, to, text]),
      [
        ["task", COORDINATOR, ["helper"], "Write the docs"],
        ["answer", "helper", [COORDINATOR], "Ready"],
        ["note", COORDINATOR, ["helper"], "Now the tests"],
        ["note", "user", ["helper"], "Also an example"],
        ["answer", "helper", ["user"], "Added"],
      ],
    );
  });

  it("have one error for one failure", async (t) => {
    const h = makePool(mk(t));
    await h.spawn("turn");
    await h.clients.get("turn").fail("no more quota");
    h.clients.get("turn").opts.onExit({ code: 1, signal: null, error: new Error("gone") });
    assert.deepEqual(h.postsOf("turn").slice(1).map(({ kind, from, text }) => [kind, from, text]), [["error", "turn", "no more quota"]]);

    await h.spawn("child");
    h.clients.get("child").opts.onExit({ code: 1, signal: null, error: new Error("child is gone") });
    await h.clients.get("child").fail("child is gone");
    assert.deepEqual(h.kinds("child"), ["task", "error"]);

    h.starts.set("start", async (client) => {
      client.opts.onExit({ code: 1, signal: null, error: null });
      throw new Error("the model is not there");
    });
    await assert.rejects(h.spawn("start"), /the model is not there/);
    assert.deepEqual(h.postsOf("start").map(({ kind, text }) => [kind, text]), [["task", "Write the docs"], ["error", "the model is not there"]]);
  });

  it("have a cancel once the turn ended with it, and a stop without an error", async (t) => {
    const h = makePool(mk(t));
    await h.spawn("helper");
    await h.pool.cancel({ id: "helper" });
    await nextTick();
    assert.deepEqual(h.kinds("helper"), ["task", "cancelled"]);
    await h.pool.send({ id: "helper", message: "Again" });
    await h.clients.get("helper").answer("Half of it", "cancelled");
    await h.pool.send({ id: "helper", message: "Once more" });
    await h.pool.stop({ id: "helper" });
    await h.pool.stop({ id: "helper", removeWorktree: true });
    await nextTick();
    assert.deepEqual(h.kinds("helper"), ["task", "cancelled", "note", "answer", "cancelled", "note", "stopped"]);
  });

  it("are the last ones, and a worker that takes the name of a stopped one has other keys", async (t) => {
    const h = makePool(mk(t));
    await h.spawn("helper");
    const [task] = h.postsOf("helper");
    for (let i = 0; i < MAX_POSTS_PER_WORKER; i += 1) {
      await h.clients.get("helper").answer(`answer ${i}`);
      await h.pool.send({ id: "helper", message: `note ${i}` });
    }
    const first = h.postsOf("helper");
    assert.equal(first.length, MAX_POSTS_PER_WORKER);
    assert.equal(first.at(-1).text, `note ${MAX_POSTS_PER_WORKER - 1}`);
    await h.pool.stop({ id: "helper" });
    await h.spawn("helper");
    const second = h.postsOf("helper");
    assert.deepEqual(second.map((post) => post.kind), ["task"]);
    assert.notEqual(second[0].key, task.key);
  });

  it("never show the key of the worker, also where the text is cut", async (t) => {
    const h = makePool(mk(t));
    const start = "x".repeat(MAX_POST_BYTES - 12);
    await h.spawn("helper", { task: `${start}${SECRET} and more` });
    const client = h.clients.get("helper");
    await client.answer(`the key is ${SECRET}`);
    await h.pool.send({ id: "helper", message: `half of it: ${SECRET.slice(0, 20)}` });
    await client.fail(`refused ${SECRET}`);
    const posts = h.postsOf("helper");
    assert.deepEqual(posts.map((post) => post.kind), ["task", "answer", "note", "error"]);
    assert.equal(JSON.stringify(posts).includes(SECRET.slice(0, 8)), false);
    assert.ok(posts.every((post) => Buffer.byteLength(post.text) <= MAX_POST_BYTES));
    assert.equal(posts[0].text.startsWith(start), true);
    assert.deepEqual(posts.slice(1).map((post) => post.text), ["the key is ***", "half of it: ***", "refused ***"]);
  });

  it("hide a key that the pool learns after the post", async (t) => {
    const env = { DEEPSEEK_API_KEY: "sk-the-first-key" };
    const h = makePool(mk(t), { env });
    const start = "x".repeat(MAX_POST_BYTES - 12);
    await h.spawn("one", { task: `use ${SECRET} here` });
    await h.spawn("two", { task: `${start}${SECRET}` });
    env.DEEPSEEK_API_KEY = SECRET;
    await h.spawn("three");
    assert.equal(h.postsOf("one")[0]?.text, "use *** here");
    assert.equal(h.postsOf("two")[0]?.text, `${start}***`);
  });
});

describe("the posts of a review", () => {
  const read = (dataDir, changes = {}) => readReviewRunsSnapshot({ dataDir, posts: true, ...changes }).posts ?? [];

  it("are the start only while the first step runs, and keep their keys to the end", (t) => {
    const dataDir = mk(t);
    const run = createReviewRunRecorder({ dataDir, role: "plan", chain: [{ provider: "claude", model: null }, { provider: "codex", model: "m2" }] });
    run.stepStart(0);
    const running = read(dataDir);
    assert.deepEqual(running.map((post) => [post.kind, post.text]), [["review", "Review started on claude."]]);
    run.stepStart(1);
    run.cancel("not needed");
    const ended = read(dataDir);
    assert.deepEqual(ended.map((post) => post.kind), ["review", "step", "verdict"]);
    assert.deepEqual(ended[0], running[0]);
    assert.match(ended[2].text, /cancelled.*not needed/s);
    assert.deepEqual(read(dataDir), ended);
  });

  it("hide secrets, and are not given when they are not asked for", (t) => {
    const dataDir = mk(t);
    const run = createReviewRunRecorder({ dataDir, role: "blind", chain: [{ provider: "claude", model: "m1" }] });
    run.stepStart(0);
    run.stepFailed(0, null, `refused ${SECRET}`);
    run.stepStart(0);
    run.finish({ verdict: "PASS", outputPreview: `fine ${SECRET}` });
    const posts = read(dataDir, { secrets: [SECRET] });
    assert.deepEqual(posts.map((post) => post.kind), ["review", "step", "verdict"]);
    assert.equal(JSON.stringify(posts).includes(SECRET.slice(0, 8)), false);
    assert.deepEqual(Object.keys(readReviewRunsSnapshot({ dataDir })), ["workers", "selected"]);
  });

  it("reads each run file once", (t) => {
    const dataDir = mk(t);
    const run = createReviewRunRecorder({ dataDir, role: "blind", chain: [{ provider: "claude", model: "m1" }] });
    run.stepStart(0);
    const real = fs.readFileSync;
    const reads = [];
    t.mock.method(fs, "readFileSync", (file, ...rest) => {
      if (String(file).includes(run.runId)) reads.push(file);
      return real(file, ...rest);
    });
    assert.equal(read(dataDir).length, 1);
    assert.equal(reads.length, 1);
  });
});

describe("the argument posts of the tools", () => {
  const call = async (name, args) => {
    const asked = [];
    const pool = { snapshot: async (options) => asked.push(options), stop: async () => asked.push("stop") };
    await handleWorkerToolCall(pool, name, args, {});
    return asked;
  };

  it("reaches the snapshot of the two tools of the panel, and not worker_board", async () => {
    assert.equal((await call("worker_ui_snapshot", { posts: true }))[0].posts, true);
    assert.equal((await call("worker_ui_snapshot", {}))[0].posts, false);
    assert.equal((await call("worker_ui_action", { action: "stop", id: "w1", posts: true }))[1].posts, true);
    assert.equal(Boolean((await call("worker_board", { posts: true }))[0].posts), false);
    const withPosts = workerToolsCatalog().filter((tool) => tool.inputSchema.properties.posts);
    assert.deepEqual(withPosts.map((tool) => [tool.name, tool.inputSchema.properties.posts.type]), [
      ["worker_ui_snapshot", "boolean"],
      ["worker_ui_action", "boolean"],
    ]);
  });

  it("must be true or false, and is checked before the action", async () => {
    await assert.rejects(call("worker_ui_snapshot", { posts: "yes" }), /"posts" must be a boolean/);
    let stopped = 0;
    const pool = { stop: async () => (stopped += 1), snapshot: async () => ({}) };
    await assert.rejects(handleWorkerToolCall(pool, "worker_ui_action", { action: "stop", id: "w1", posts: 1 }), /"posts" must be a boolean/);
    assert.equal(stopped, 0);
  });
});
