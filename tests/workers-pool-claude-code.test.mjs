import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { isPidAlive } from "../scripts/broker/lifecycle.mjs";
import { onboardingPath, saveOnboardingState } from "../scripts/broker/onboarding.mjs";
import { BoardAggregator } from "../scripts/workers/board-aggregator.mjs";
import { WorkerError } from "../scripts/workers/constants.mjs";
import { WorkerPool } from "../scripts/workers/pool.mjs";
import { chooseWorkerModel, findPlanModel } from "../scripts/workers/provider-models.mjs";
import { initGitRepo, mk, runGit, waitUntil } from "./helpers.mjs";
import { FAKE_CLAUDE, ownTemp, readRecord, rejectionOf, tryRecord, withIsolatedEnv, writeConfig } from "./helpers/claude-setup.mjs";

const TASK = "Change one to two.";
const RESET_SECONDS = 1_800_000_000;
const RESET_ISO = new Date(RESET_SECONDS * 1000).toISOString();
const PLAN_COST = { estimatedCostUsd: null, costIncomplete: false };

const MODELS = [
  { value: "fast", resolvedModel: "model-fast", displayName: "Fast", description: "Fast model", supportedEffortLevels: ["low", "high"] },
  { value: "plain", resolvedModel: "model-plain", displayName: "Plain", description: "Plain model" },
  { value: "paid", resolvedModel: "model-paid", displayName: "Paid", description: "Paid model needs usage credits", supportedEffortLevels: ["high"] },
];

const STATUS = {
  available: true,
  reason: null,
  message: null,
  version: "2.1.358",
  plan: "Example Plan",
  models: [
    { id: "model-fast", label: "Fast", efforts: ["low", "high"], needsCredits: false },
    { id: "model-plain", label: "Plain", efforts: [], needsCredits: false },
    { id: "model-paid", label: "Paid", efforts: ["high"], needsCredits: true },
  ],
};

function initLine(overrides = {}) {
  return {
    type: "system",
    subtype: "init",
    tools: ["Edit", "Glob", "Grep", "Read", "Write"],
    mcp_servers: [],
    permissionMode: "acceptEdits",
    apiKeySource: "none",
    ...overrides,
  };
}

function textDelta(text) {
  return { type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } } };
}

function assistantLine(block, more = {}) {
  return { type: "assistant", message: { id: "msg-1", role: "assistant", content: [block] }, ...more };
}

function quotaLine(used, overrides = {}) {
  const unifiedWindows = { five_hour: { utilization: used, resetsAt: RESET_SECONDS } };
  return {
    type: "rate_limit_event",
    rate_limit_info: { status: "allowed", resetsAt: RESET_SECONDS, isUsingOverage: false, unifiedWindows, ...overrides },
  };
}

function resultLine(result, overrides = {}) {
  const usage = { input_tokens: 10, cache_creation_input_tokens: 20, cache_read_input_tokens: 30, output_tokens: 5 };
  return { type: "result", subtype: "success", is_error: false, result, usage, total_cost_usd: 0.5, ...overrides };
}

function answerTurn(text) {
  return { lines: [initLine(), textDelta(text), resultLine(text)] };
}

const EDIT_TURN = {
  lines: [
    initLine(),
    textDelta("I change the file."),
    assistantLine({ type: "tool_use", id: "tool-1", name: "Edit", input: { file_path: "app.txt", old_string: "one", new_string: "two" } }),
    { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tool-1", content: "Updated." }] } },
    quotaLine(0.25),
    quotaLine(0.5),
    resultLine("Done."),
  ],
};

const OPEN_TURN = { lines: [initLine(), textDelta("Working.")] };

const CLAUDE_WITH_EDIT = `import fs from "node:fs";
import "./fake-claude.mjs";
process.stdin.prependListener("data", (chunk) => {
  if (String(chunk).includes('"type":"user"')) fs.writeFileSync("app.txt", "two\\n");
});
`;

/** A gateway and an ACP client without network and process, for the worker with a key; `usage` is what each of its turns costs. */
function keyWorkerParts(usage) {
  let onUsage = null;
  return {
    gatewayFactory: () => ({
      start: async () => ({ url: "http://127.0.0.1:43210" }),
      close: async () => {},
      stats: () => ({ running: true }),
      setProviderKey() {},
      removeRoute() {},
      addRoute(route) {
        onUsage = route.onUsage;
        return { token: "invented-route-token" };
      },
    }),
    acpFactory: () => ({
      start: async () => {},
      close: async () => {},
      async prompt() {
        onUsage({ usage });
        return { stopReason: "end_turn", usage, text: "Done." };
      },
    }),
  };
}

/** A pool without process, network and git; `leftovers` counts what is still open and the worktrees made after `stop`. */
function bareParts(folder) {
  const clients = [];
  const routes = new Set();
  let stopping = false;
  let lateWorktrees = 0;
  const openClient = () => {
    const client = {
      open: false,
      start: async () => void (client.open = true),
      prompt: () => new Promise(() => {}),
      close: async () => void (client.open = false),
    };
    clients.push(client);
    return client;
  };
  return {
    stop: () => (stopping = true),
    leftovers: () => [clients.filter(({ open }) => open).length, routes.size, lateWorktrees],
    options: {
      env: { DEEPSEEK_API_KEY: "invented-secret-value" },
      readClaude: async () => STATUS,
      claudeFactory: openClient,
      acpFactory: openClient,
      gatewayFactory: () => ({
        start: async () => ({ url: "http://127.0.0.1:43210" }),
        close: async () => routes.clear(),
        setProviderKey() {},
        removeRoute: (token) => routes.delete(token),
        addRoute() {
          routes.add("invented-route-token");
          return { token: "invented-route-token" };
        },
      }),
      worktreeOps: {
        createWorktree() {
          if (stopping) lateWorktrees += 1;
          return { worktreePath: folder, repoRoot: folder, baseSha: "abc1234" };
        },
      },
    },
  };
}

function setup(t, config = {}, options = {}) {
  let pool = null;
  t.after(() => pool?.shutdown());
  const iso = withIsolatedEnv(t);
  const bin = mk(t, "ignis-pool-claude-bin-");
  fs.copyFileSync(FAKE_CLAUDE, path.join(bin, "fake-claude.mjs"));
  const script = path.join(bin, "claude.mjs");
  fs.writeFileSync(script, CLAUDE_WITH_EDIT);
  process.env.IGNIS_CLAUDE_CMD = script;
  const configure = (next) => writeConfig(bin, { models: MODELS, turns: [EDIT_TURN], ...next });
  configure(config);

  const repo = initGitRepo(mk(t, "ignis-pool-claude-repo-"), { env: iso.env, files: { "app.txt": "one\n" } });
  const dataDir = iso.dirs.brokerData;
  saveOnboardingState(dataDir, { workers: { enabled: true } });
  const gateways = [];
  pool = new WorkerPool({
    home: iso.dirs.brokerHome,
    dataDir,
    env: {},
    gatewayFactory: (opts) => {
      gateways.push(opts);
      throw new Error("a plan worker needs no gateway");
    },
    ...options,
  });

  return {
    pool,
    repo,
    dataDir,
    gateways,
    configure,
    record: () => readRecord(bin),
    started: () => tryRecord(bin),
    spawn: (more = {}) => pool.spawn({ id: "w1", task: TASK, provider: "claude-code", model: "model-fast", cwd: repo, wait: true, ...more }),
    worktrees: () => runGit(repo, ["worktree", "list", "--porcelain"], { env: iso.env }).match(/^worktree /gm).length,
    sent: () =>
      readRecord(bin)
        .stdin.map((line) => JSON.parse(line))
        .filter(({ type }) => type === "user")
        .map(({ message }) => message.content),
    errorPosts: () => pool.workerPosts().filter(({ kind }) => kind === "error").map(({ text }) => text),
    errorEvents: async () =>
      (await pool.status({ id: "w1" })).events.filter(({ type }) => type === "error").map(({ data }) => data.message),
  };
}

describe("a Claude Code worker in the pool", () => {
  it("edits a file of its worktree, shows its events, diff and quota, and needs no key and no gateway", async (t) => {
    const h = setup(t);
    const starting = h.spawn();
    await waitUntil("the worker to start", () => h.pool.workerPosts().length > 0, 10_000);
    assert.equal((await h.pool.status({ id: "w1" })).state, "starting");
    const done = await starting;

    assert.equal(done.state, "waiting");
    assert.equal(done.provider, "claude-code");
    assert.equal(done.model, "model-fast");
    assert.equal(done.effort, null);
    assert.equal(done.response, "Done.");
    assert.equal(done.billing, "plan");
    assert.deepEqual(done.usage, { inputTokens: 60, cachedReadTokens: 30, outputTokens: 5, totalTokens: 65, ...PLAN_COST });
    assert.deepEqual(done.planQuota, { windows: [{ name: "five_hour", used: 0.5, resetsAt: RESET_ISO }], extraUsage: false });

    const { events } = await h.pool.status({ id: "w1" });
    assert.deepEqual(events.map(({ type }) => type), ["message", "tool_call", "tool_update", "info", "info", "usage"]);
    assert.equal(events[0].data.text, "I change the file.");
    assert.equal(events[1].data.title, "Edit");
    assert.deepEqual(h.pool.workerPosts().map(({ kind, text }) => [kind, text]), [["task", TASK], ["answer", "Done."]]);

    assert.match((await h.pool.diff({ id: "w1" })).patch, /-one\n\+two/);
    assert.equal(fs.readFileSync(path.join(h.repo, "app.txt"), "utf8"), "one\n");
    assert.equal((await h.pool.diff({ id: "w1", mode: "apply" })).ok, true);
    assert.equal(fs.readFileSync(path.join(h.repo, "app.txt"), "utf8"), "two\n");

    const [first] = h.sent();
    assert.ok(first.startsWith(`${TASK}\n\n`));
    assert.match(first, /AGENTS\.md and CLAUDE\.md/);
    assert.match(first, /no terminal/);
    assert.match(first, /which checks/);
    assert.equal(h.record().args.includes("--effort"), false);
    assert.deepEqual(h.gateways, []);
  });

  it("ignores the saved sandbox and sends the asked effort", async (t) => {
    const h = setup(t);
    await h.spawn({ effort: "high" });
    const { args } = h.record();
    assert.equal(args[args.indexOf("--effort") + 1], "high");
    assert.doesNotMatch(h.sent()[0], /unable to write/);
    await h.spawn({ id: "w2", sandbox: false });
  });

  it("continues in the same process, and takes a message after a cancelled turn", async (t) => {
    const interrupted = [resultLine("", { is_error: true, subtype: "error_during_execution" })];
    const h = setup(t, {
      turns: [answerTurn("First."), { ...OPEN_TURN, waitForInterrupt: true, afterInterrupt: interrupted }, answerTurn("Third.")],
    });
    await h.spawn();
    const { pid } = h.record();

    await h.pool.send({ id: "w1", message: "second" });
    await waitUntil("the second message", () => h.started()?.stdin.length === 3, 10_000);
    await h.pool.cancel({ id: "w1" });
    await waitUntil("the cancelled turn", () => h.pool.workerPosts().some(({ kind }) => kind === "cancelled"), 10_000);
    assert.equal((await h.pool.status({ id: "w1" })).state, "waiting");

    const third = await h.pool.send({ id: "w1", message: "third", wait: true });
    assert.equal(third.response, "Third.");
    assert.equal(third.turns, 3);
    assert.equal(h.record().pid, pid);
    assert.deepEqual(h.sent().slice(1), ["second", "third"]);
  });

  it("leaves no process and no worktree when it is stopped in a turn", async (t) => {
    const h = setup(t, { turns: [OPEN_TURN] }, { readClaude: async () => STATUS });
    const turn = rejectionOf(h.spawn());
    await waitUntil("the turn", () => h.started()?.stdin.length === 2, 10_000);
    const { cwd } = await h.pool.status({ id: "w1" });
    const stopped = await h.pool.stop({ id: "w1", removeWorktree: true });
    await turn;
    assert.equal(stopped.state, "stopped");
    assert.equal(stopped.worktreeRemoved, true);
    assert.equal(fs.existsSync(cwd), false);
    assert.equal(isPidAlive(h.record().pid), false);
    assert.deepEqual(h.errorPosts(), []);
    assert.deepEqual(await h.errorEvents(), []);
  });

  it("leaves no process and no worktree when it is stopped during the start", async (t) => {
    const h = setup(t, { hangInitialize: true }, { readClaude: async () => STATUS });
    const starting = rejectionOf(h.spawn());
    await waitUntil("the program", () => h.started()?.stdin.length === 1, 10_000);
    const { cwd, state } = await h.pool.status({ id: "w1" });
    assert.equal(state, "starting");
    await h.pool.stop({ id: "w1", removeWorktree: true });
    assert.match((await starting).message, /was stopped while it was starting/);
    assert.equal(fs.existsSync(cwd), false);
    assert.equal(isPidAlive(h.record().pid), false);
    assert.deepEqual(h.errorPosts(), []);
  });

  it("refuses what it cannot run with the reason, and leaves no worktree, no worker and the ID free", async (t) => {
    const h = setup(t);
    const cases = [
      [{}, { account: { tokenSource: "none", apiProvider: "firstParty" } }, "config", /^Claude Code is not signed in\. Run `claude`/],
      [{}, { version: "2.0.0" }, "config", /^Claude Code is too old/],
      [{ model: "model-other" }, {}, "validation", /has no model "model-other" for workers; choose one of: model-fast, model-plain$/],
      [{ effort: "max" }, {}, "validation", /"model-fast" has no effort "max" \(accepted levels: low, high\)/],
      [{ model: "model-plain", effort: "low" }, {}, "validation", /"model-plain" has no known effort levels/],
      [{ model: "model-paid" }, {}, "config", /^This model needs usage credits/],
      [{ model: undefined }, {}, "validation", /^No model is saved for Claude Code \(your plan\)/],
      [{ permissionMode: "full" }, {}, "validation", /permission mode "accept-edits"/],
      [{ permissionMode: "sandbox" }, {}, "validation", /permission mode "accept-edits"/],
      [{ isolation: "shared" }, {}, "validation", /isolation "shared"/],
      [{ sandbox: true }, {}, "validation", /sandbox/],
    ];
    for (const [asked, config, kind, message] of cases) {
      h.configure(config);
      const err = await rejectionOf(h.spawn(asked));
      assert.match(err.message, message);
      assert.ok(err instanceof WorkerError, err.message);
      assert.equal(err.kind, kind, err.message);
      assert.equal(h.pool.hasActiveWorkers(), false);
      assert.deepEqual((await h.pool.status()).workers, []);
      assert.equal(h.worktrees(), 1);
    }
    h.configure({});
    assert.equal((await h.spawn()).state, "waiting");
  });

  it("holds the ID while it reads the state of Claude Code, and starts nothing when the broker stops then", async (t) => {
    let answer;
    const h = setup(t, {}, { readClaude: () => new Promise((resolve) => (answer = resolve)) });
    const starting = rejectionOf(h.spawn());
    assert.match((await rejectionOf(h.spawn())).message, /already starting/);
    let ended = false;
    const shutdown = h.pool.shutdown().then(() => (ended = true));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(ended, false);
    answer(STATUS);
    assert.match((await starting).message, /The broker is stopping/);
    await shutdown;
    assert.equal(h.worktrees(), 1);
  });

  it("does not wait for a Claude Code that never answers when the broker stops", async (t) => {
    const h = setup(t, { hangInitialize: true });
    const temp = ownTemp(t);
    Object.assign(process.env, temp.env);
    const starting = rejectionOf(h.spawn());
    await waitUntil("the handshake", () => h.started()?.stdin.length === 1, 10_000);
    const from = Date.now();
    await h.pool.shutdown();
    assert.ok(Date.now() - from < 10_000, "the shutdown waited for the time limit of the read");
    assert.match((await starting).message, /The broker is stopping/);
    assert.equal(isPidAlive(h.record().pid), false);
    assert.deepEqual(temp.names().filter((name) => name.startsWith("ignis-claude-")), []);
  });

  for (const [name, choice] of [
    ["a plan worker", { provider: "claude-code", model: "model-fast" }],
    ["a worker with a key", { provider: "deepseek", model: "deepseek-flash" }],
  ]) {
    it(`leaves nothing of ${name} behind, whatever step of its start a shutdown meets`, async (t) => {
      const { dirs } = withIsolatedEnv(t);
      saveOnboardingState(dirs.brokerData, { workers: { enabled: true } });
      let startedBeforeShutdown = false;
      for (let step = 0; !startedBeforeShutdown; step += 1) {
        const { options, stop, leftovers } = bareParts(dirs.root);
        const pool = new WorkerPool({ home: dirs.brokerHome, dataDir: dirs.brokerData, ...options });
        let started = false;
        const spawning = pool.spawn({ id: "w1", task: TASK, cwd: dirs.root, ...choice }).then(
          () => (started = true),
          () => {},
        );
        for (let i = 0; i < step; i += 1) await null;
        startedBeforeShutdown = started;
        stop();
        await pool.shutdown();
        await spawning;
        assert.deepEqual(leftovers(), [0, 0, 0], `shutdown at step ${step}`);
        assert.equal(pool.hasActiveWorkers(), false, `shutdown at step ${step}`);
      }
    });
  }

  it("ends in error when extra usage starts between two turns", async (t) => {
    const overage = quotaLine(1, { isUsingOverage: true });
    const h = setup(t, { turns: [{ lines: [initLine(), resultLine("Done."), overage] }] });
    await h.spawn();
    await waitUntil("the end of the worker", () => h.errorPosts().length > 0, 10_000);
    const { state, lastError } = await h.pool.status({ id: "w1" });
    assert.equal(state, "error");
    assert.match(lastError, /^The Claude plan does not cover this turn/);
    assert.ok(lastError.includes(RESET_ISO), lastError);
    assert.deepEqual(h.errorPosts(), [lastError]);
    assert.deepEqual(await h.errorEvents(), [lastError]);
    assert.equal(isPidAlive(h.record().pid), false);
  });

  const futureOverage = () => quotaLine(1, { isUsingOverage: true, resetsAt: Math.floor(Date.now() / 1000) + 86_400 });
  const saveOption = (h, allowExtraUsage) => saveOnboardingState(h.dataDir, { workers: { allowExtraUsage } });

  for (const [name, change] of [
    ["is turned off", (h) => saveOption(h, false)],
    ["cannot be read any more", (h) => fs.writeFileSync(onboardingPath(h.dataDir), "{ broken")],
  ]) {
    it(`sends nothing more to an open worker on extra usage when the saved option ${name}`, async (t) => {
      const h = setup(t, { turns: [{ lines: [initLine(), futureOverage(), resultLine("Done.")] }] });
      const temp = ownTemp(t);
      Object.assign(process.env, temp.env);
      saveOption(h, true);
      assert.equal((await h.spawn()).response, "Done.");
      const { pid } = h.record();

      change(h);
      const err = await rejectionOf(h.pool.send({ id: "w1", message: "second", wait: true }));
      assert.equal(err.reason, "credits");
      assert.match(err.message, /^The Claude plan does not cover this turn.*allow extra usage in settings\.$/);
      assert.equal(h.sent().length, 1);
      const { state, lastError } = await h.pool.status({ id: "w1" });
      assert.deepEqual([state, lastError], ["error", err.message]);
      assert.deepEqual(h.errorPosts(), [err.message]);
      assert.deepEqual(await h.errorEvents(), [err.message]);
      const leftovers = () => temp.names().filter((folder) => folder.startsWith("ignis-claude-"));
      await waitUntil("the end of the program", () => !isPidAlive(pid) && leftovers().length === 0, 10_000);
    });
  }

  it("lets an open worker go on with extra usage when the saved option is turned on", async (t) => {
    const h = setup(t, { turns: [answerTurn("First."), { lines: [initLine(), futureOverage(), resultLine("Second.")] }] });
    await h.spawn();
    saveOption(h, true);
    const second = await h.pool.send({ id: "w1", message: "second", wait: true });
    assert.equal(second.response, "Second.");
    assert.equal(second.planQuota.extraUsage, true);
  });

  const setupWithSwitch = (t, during) => {
    const h = setup(t, {}, {
      readClaude: async () => {
        saveOption(h, during);
        return STATUS;
      },
    });
    saveOption(h, !during);
    return h;
  };

  it("refuses a model that needs credits, and starts nothing, when the option is turned off during the read of the state", async (t) => {
    const h = setupWithSwitch(t, false);
    assert.match((await rejectionOf(h.spawn({ model: "model-paid" }))).message, /^This model needs usage credits/);
    assert.equal(h.started(), null);
    assert.equal(h.worktrees(), 1);
    assert.deepEqual((await h.pool.status()).workers, []);
  });

  it("accepts a model that needs credits when the option is turned on during the read of the state", async (t) => {
    const h = setupWithSwitch(t, true);
    const done = await h.spawn({ model: "model-paid" });
    assert.deepEqual([done.state, done.model, done.response], ["waiting", "model-paid", "Done."]);
  });

  it("ends in error when wider limits come between two turns", async (t) => {
    const h = setup(t, { turns: [{ lines: [initLine(), resultLine("Done."), initLine({ tools: ["Bash"] })] }] });
    await h.spawn();
    await waitUntil("the end of the worker", () => h.errorPosts().length > 0, 10_000);
    const { state, lastError } = await h.pool.status({ id: "w1" });
    assert.equal(state, "error");
    assert.match(lastError, /wider permissions/);
    assert.deepEqual(h.errorPosts(), [lastError]);
    assert.deepEqual(await h.errorEvents(), [lastError]);
    assert.equal(isPidAlive(h.record().pid), false);
  });

  it("stays out of the cost of the workers with a key", async (t) => {
    const usage = { inputTokens: 1_000_000, cachedReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1_000_000, totalTokens: 2_000_000 };
    const h = setup(t, {}, { env: { DEEPSEEK_API_KEY: "invented-secret-value" }, ...keyWorkerParts(usage) });
    const costOf = ({ estimatedCostUsd, costIncomplete }) => ({ estimatedCostUsd, costIncomplete });
    const totals = async () => (await h.pool.status()).totals;
    assert.deepEqual(costOf(await totals()), { estimatedCostUsd: 0, costIncomplete: false });

    await h.spawn();
    assert.deepEqual(costOf(await totals()), PLAN_COST);

    const keyed = await h.spawn({ id: "w2", provider: "deepseek", model: "deepseek-flash" });
    assert.equal(keyed.billing, "key");
    assert.equal(keyed.planQuota, null);
    assert.ok(keyed.usage.estimatedCostUsd > 0);
    const both = await totals();
    assert.deepEqual(costOf(both), costOf(keyed.usage));
    assert.equal(both.totalTokens, 2_000_065);
    assert.deepEqual(costOf((await h.pool.snapshot()).totals), costOf(keyed.usage));
  });

  it("has the same total cost in the pool and on the board", async (t) => {
    const usage = { inputTokens: 1_000_000, cachedReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1_000_000, totalTokens: 2_000_000 };
    const h = setup(t, {}, { env: { DEEPSEEK_API_KEY: "invented-secret-value" }, ...keyWorkerParts(usage) });
    const folder = mk(t, "ignis-pool-claude-board-");
    const board = new BoardAggregator({
      workerPool: h.pool,
      home: folder,
      dataDir: folder,
      env: {},
      readNativeSwarm: () => ({ workers: [] }),
      readReviewRuns: () => ({ workers: [] }),
    });
    const costOf = ({ totals }) => ({ estimatedCostUsd: totals.estimatedCostUsd, costIncomplete: totals.costIncomplete });
    const costs = async () => [costOf(await h.pool.snapshot()), costOf(await board.snapshot())];
    const none = { estimatedCostUsd: 0, costIncomplete: false };
    assert.deepEqual(await costs(), [none, none]);

    await h.spawn();
    assert.deepEqual(await costs(), [PLAN_COST, PLAN_COST]);

    const keyed = await h.spawn({ id: "w2", provider: "deepseek", model: "deepseek-flash" });
    const paid = { estimatedCostUsd: keyed.usage.estimatedCostUsd, costIncomplete: false };
    assert.deepEqual(await costs(), [paid, paid]);
  });

  it("says when a used-up quota resets, in the last error and in the post", async (t) => {
    const text = "Limit reached.";
    const lines = [
      initLine(),
      quotaLine(1, { status: "rejected" }),
      assistantLine({ type: "text", text }, { error: "rate_limit" }),
      resultLine(text, { is_error: true }),
    ];
    const h = setup(t, { turns: [{ lines }] });
    await rejectionOf(h.spawn());
    const { state, lastError, planQuota } = await h.pool.status({ id: "w1" });
    assert.equal(state, "error");
    assert.ok(lastError.includes(RESET_ISO), lastError);
    assert.deepEqual(h.errorPosts(), [lastError]);
    assert.equal(planQuota.windows[0].used, 1);
  });

  it("closes the program of a failed turn, and keeps its error, diff, apply and stop", async (t) => {
    const failed = { lines: [initLine(), resultLine("Example failure.", { is_error: true })] };
    const h = setup(t, { turns: [failed] });
    saveOnboardingState(h.dataDir, { workers: { maxWorkers: 1 } });
    await rejectionOf(h.spawn());
    const { pid } = h.record();
    h.configure({});
    assert.equal((await h.spawn({ id: "w2" })).state, "waiting");
    await waitUntil("the end of the program", () => !isPidAlive(pid), 10_000);

    const { state, lastError } = await h.pool.status({ id: "w1" });
    assert.deepEqual([state, lastError], ["error", "Example failure."]);
    assert.match((await h.pool.diff({ id: "w1" })).patch, /-one\n\+two/);
    assert.equal((await h.pool.diff({ id: "w1", mode: "apply" })).ok, true);
    assert.equal(fs.readFileSync(path.join(h.repo, "app.txt"), "utf8"), "two\n");
    const stopped = await h.pool.stop({ id: "w1", removeWorktree: true });
    assert.deepEqual([stopped.state, stopped.worktreeRemoved, stopped.lastError], ["stopped", true, "Example failure."]);
    assert.deepEqual(h.errorPosts(), ["Example failure."]);
    assert.deepEqual(await h.errorEvents(), ["Example failure."]);
  });

  it("records the real reason once when the client refuses the start", async (t) => {
    const other = { ...STATUS, models: [{ id: "model-gone", label: "Gone", efforts: [], needsCredits: false }] };
    const h = setup(t, {}, { readClaude: async () => other });
    const reason = "Claude Code does not offer this model. Choose another model.";
    const err = await rejectionOf(h.spawn({ model: "model-gone" }));
    assert.equal(err.message, reason);
    assert.ok(err instanceof WorkerError);
    assert.equal(err.kind, "config");
    assert.equal((await h.pool.status({ id: "w1" })).lastError, reason);
    assert.deepEqual(h.errorPosts(), [reason]);
    assert.deepEqual(await h.errorEvents(), [reason]);
  });

  it("keeps the kind of a refused start, without the secrets of its text", async (t) => {
    const secret = "invented-secret-value";
    const start = async () => {
      throw new WorkerError("validation", `refused with ${secret}`);
    };
    const acpFactory = () => ({ start, close: async () => {} });
    const h = setup(t, {}, { env: { DEEPSEEK_API_KEY: secret }, ...keyWorkerParts({}), acpFactory });
    const err = await rejectionOf(h.spawn({ provider: "deepseek", model: "deepseek-flash" }));
    assert.ok(err instanceof WorkerError);
    assert.equal(err.kind, "validation");
    assert.match(err.message, /^refused with /);
    assert.ok(!err.stack.includes(secret), "the secret was shown");
  });

  it("records the real reason once when the program ends during the start", async (t) => {
    const h = setup(t, { exitAtStart: { code: 1, stderr: "example failure" } }, { readClaude: async () => STATUS });
    await rejectionOf(h.spawn());
    assert.deepEqual(h.errorPosts(), ["example failure"]);
    assert.deepEqual(await h.errorEvents(), ["example failure"]);
  });

  for (const [name, line, reason] of [
    ["has wider limits", initLine({ tools: ["Bash"] }), /wider permissions/],
    ["starts to use extra usage", quotaLine(1, { isUsingOverage: true }), /does not cover this turn/],
  ]) {
    it(`records the real reason once when a turn ${name}`, async (t) => {
      const h = setup(t, { turns: [{ lines: [line] }] });
      await rejectionOf(h.spawn());
      await h.pool.stop({ id: "w1" });
      const events = await h.errorEvents();
      assert.equal(events.length, 1, events.join(" | "));
      assert.match(events[0], reason);
      assert.deepEqual(h.errorPosts(), events);
    });
  }
});

describe("the model of a plan worker", () => {
  const paid = { provider: "claude-code", model: "model-paid", effort: undefined };

  it("allows extra usage only when the saved option is exactly true", () => {
    assert.deepEqual(findPlanModel(paid, STATUS, { allowExtraUsage: true }), { model: "model-paid", effort: null });
    for (const allowExtraUsage of [undefined, false, "true", 1]) {
      assert.throws(() => findPlanModel(paid, STATUS, { allowExtraUsage }), /usage credits/);
      assert.deepEqual(findPlanModel({ ...paid, model: "model-fast" }, STATUS, { allowExtraUsage }), { model: "model-fast", effort: null });
    }
  });

  it("suggests only the models usable with the saved extra usage option", () => {
    const missing = { provider: "claude-code", model: "model-other", effort: undefined };
    assert.throws(() => findPlanModel(missing, STATUS, { allowExtraUsage: false }), /choose one of: model-fast, model-plain$/);
    assert.throws(() => findPlanModel(missing, STATUS, {}), /choose one of: model-fast, model-plain$/);
    assert.throws(() => findPlanModel(missing, STATUS, { allowExtraUsage: true }), /choose one of: model-fast, model-plain, model-paid$/);
  });

  it("never suggests a model id that the plugin refuses to spawn", () => {
    const withBracket = { ...STATUS, models: [...STATUS.models, { id: "sonnet[1m]", label: "Long", efforts: [], needsCredits: false }] };
    const missing = { provider: "claude-code", model: "model-other", effort: undefined };
    assert.throws(() => findPlanModel(missing, withBracket, { allowExtraUsage: true }), /choose one of: model-fast, model-plain, model-paid$/);
  });

  it("says that none is usable when every model needs extra usage that is off", () => {
    const paidOnly = { ...STATUS, models: [STATUS.models[2]] };
    const missing = { provider: "claude-code", model: "model-other", effort: undefined };
    assert.throws(() => findPlanModel(missing, paidOnly, { allowExtraUsage: false }), /for workers; none is usable without extra usage$/);
    assert.throws(() => findPlanModel(missing, paidOnly, { allowExtraUsage: true }), /choose one of: model-paid$/);
  });

  it("uses the saved model and effort of Claude Code", () => {
    const saved = { provider: "claude-code", defaultModel: "model-fast", defaultEffort: "low" };
    const choice = chooseWorkerModel({}, saved);
    assert.deepEqual(findPlanModel(choice, STATUS, saved), { model: "model-fast", effort: "low" });
  });
});
