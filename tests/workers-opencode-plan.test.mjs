import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { saveOnboardingState } from "../scripts/broker/onboarding.mjs";
import { BoardAggregator } from "../scripts/workers/board-aggregator.mjs";
import { WorkerPool } from "../scripts/workers/pool.mjs";
import { PROVIDER_KEY_NAMES } from "../scripts/workers/providers/index.mjs";
import { createSettingsService } from "../scripts/workers/settings-service.mjs";
import { isolatedEnv, mk, runNodeAsync } from "./helpers.mjs";
import {
  GO_CHAT,
  KEY,
  MONDAY,
  NO_GO,
  PAID_CHAT,
  PLAN,
  USAGE_PATH,
  openCode,
  reached,
  redirectFetch,
  redirectedEnv,
  usageOf,
} from "./helpers/opencode-server.mjs";

const WORKERS_CLI = fileURLToPath(new URL("../scripts/ignis-workers.mjs", import.meta.url));
const NO_KEYS = Object.fromEntries(PROVIDER_KEY_NAMES.map((name) => [name, ""]));
const DONE = {
  json: {
    choices: [{ index: 0, message: { role: "assistant", content: "Done." } }],
    usage: { prompt_tokens: 1000, completion_tokens: 200 },
  },
};
const TURN = { inputTokens: 1000, cachedReadTokens: 0, cacheWriteTokens: 0, outputTokens: 200, totalTokens: 1200 };
const CLAUDE = {
  available: true,
  reason: null,
  message: null,
  version: "2.1.358",
  plan: "Example Plan",
  models: [{ id: "model-fast", label: "Fast", efforts: [], needsCredits: false }],
};
const UNCLEAR = "OpenCode did not say whether this key has the Go plan; try again later.";
const REFUSED = "The model list of OpenCode could not be read: the provider refused the key";

let keyCount = 0;

async function setup(t, answers = {}) {
  const key = `${KEY}-${(keyCount += 1)}`;
  const server = await openCode(t, { [GO_CHAT]: DONE, [PAID_CHAT]: DONE, ...answers });
  redirectFetch(t, server);
  const folder = mk(t, "ignis-opencode-plan-");
  saveOnboardingState(folder, { workers: { enabled: true, maxWorkers: 8 } });
  const client = (prompt) => () => ({ start: async () => {}, close: async () => {}, prompt });
  const pool = new WorkerPool({
    home: folder,
    dataDir: folder,
    env: { OPENCODE_API_KEY: key },
    readClaude: async () => CLAUDE,
    claudeFactory: client(async () => ({ stopReason: "end_turn", usage: TURN, text: "Done." })),
    acpFactory: ({ gatewayUrl, gatewayToken }) =>
      client(async () => {
        const res = await fetch(`${gatewayUrl}/v1/chat/completions`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${gatewayToken}` },
          body: JSON.stringify({ model: "from-agy", messages: [{ role: "user", content: "go" }] }),
        });
        const json = await res.json();
        if (!res.ok) throw new Error(json.error.message);
        return { stopReason: "end_turn", usage: TURN, text: "Done." };
      })(),
    worktreeOps: {
      createWorktree: () => ({ worktreePath: folder, repoRoot: folder, baseSha: "abc1234" }),
      getDiff: () => ({ files: [], patch: "", stat: "" }),
    },
  });
  t.after(() => pool.shutdown());
  const spawn = (id, choice) => pool.spawn({ id, task: "Work", cwd: folder, isolation: "worktree", wait: true, ...choice });
  const board = () =>
    new BoardAggregator({
      workerPool: pool,
      home: folder,
      dataDir: folder,
      env: {},
      readNativeSwarm: () => ({ workers: [] }),
      readReviewRuns: () => ({ workers: [] }),
    }).snapshot({});
  return { server, spawn, pool, board, key };
}

const costOf = ({ estimatedCostUsd, costIncomplete }) => [estimatedCostUsd, costIncomplete];

test("a mixed board: the worker on Go and the one on Claude Code stay out of the cost of the paid one", async (t) => {
  const { spawn, pool, board } = await setup(t);
  const go = await spawn("go", { provider: "opencode", model: "in-both" });
  assert.deepEqual([go.billing, go.planLabel, go.usage.totalTokens, ...costOf(go.usage)], ["plan", "OpenCode Go", 1200, null, false]);
  assert.deepEqual((await pool.status()).totals.planLabels, ["OpenCode Go"]);

  const claude = await spawn("claude", { provider: "claude-code", model: "model-fast" });
  assert.deepEqual([claude.billing, claude.planLabel, ...costOf(claude.usage)], ["plan", null, null, false]);
  assert.deepEqual((await pool.status()).totals.planLabels, ["OpenCode Go", null]);

  const paid = await spawn("paid", { provider: "opencode", model: "only-paid" });
  assert.deepEqual([paid.billing, paid.planLabel, ...costOf(paid.usage)], ["key", null, 0.0014, false]);

  for (const { totals, workers } of [await pool.status(), await board()]) {
    assert.deepEqual([totals.totalTokens, ...costOf(totals)], [3600, 0.0014, false]);
    assert.deepEqual(Object.fromEntries(workers.map((w) => [w.id, w.planLabel])), { go: "OpenCode Go", claude: null, paid: null });
    assert.doesNotMatch(JSON.stringify(workers), /chatPath|outsidePlan/);
  }
});

test("two workers of the pool have two sessions at OpenCode, and each keeps its own", async (t) => {
  const { spawn, pool, server } = await setup(t);
  for (const id of ["w1", "w2"]) await spawn(id, { provider: "opencode", model: "in-both" });
  for (const id of ["w1", "w2"]) await pool.send({ id, message: "Go on", wait: true });
  const sessions = server.requests.filter(({ url }) => url === GO_CHAT).map(({ headers }) => headers["x-opencode-session"]);
  assert.equal(sessions.length, 4);
  assert.ok(sessions[0]);
  assert.notEqual(sessions[0], sessions[1]);
  assert.deepEqual(sessions.slice(2), sessions.slice(0, 2));
});

test("a worker on a key without Go is billed as before", async (t) => {
  const { spawn } = await setup(t, { [USAGE_PATH]: NO_GO });
  const worker = await spawn("w1", { provider: "opencode", model: "in-both" });
  assert.deepEqual([worker.billing, worker.planLabel, ...costOf(worker.usage)], ["key", null, 0.0014, false]);
});

for (const [label, answer, message] of [
  ["a refused key", { status: 401, json: {} }, REFUSED],
  ["a failed detection", { status: 500 }, UNCLEAR],
]) {
  test(`worker_spawn, Settings and the command line give the message of ${label} unchanged`, async (t) => {
    const { spawn, server, key } = await setup(t, { [USAGE_PATH]: answer });
    await assert.rejects(spawn("w1", { provider: "opencode", model: "in-both" }), { message });
    assert.equal((await settingsModels(t, key)).error, message);
    const { stdout } = await cli(t, server, ["models", "--provider", "opencode"]);
    assert.equal(stdout.trim(), `OpenCode (opencode): ${message}`);
  });
}

test("a worker past a limit of Go ends with the message of the limit", async (t) => {
  const { spawn, pool, server } = await setup(t);
  server.current[GO_CHAT] = { status: 429, json: {} };
  server.current[USAGE_PATH] = usageOf({ weekly: reached(MONDAY) });
  await spawn("w1", { provider: "opencode", model: "in-both" }).catch(() => {});
  const { lastError } = await pool.status({ id: "w1" });
  assert.match(lastError, new RegExp(`The weekly limit of your OpenCode Go plan is reached; it resets at ${MONDAY}\\. Wait, or choose another model`));
});

async function settingsModels(t, key) {
  const iso = isolatedEnv();
  t.after(() => iso.cleanup());
  const service = createSettingsService({
    home: iso.dirs.brokerHome,
    dataDir: iso.dirs.brokerData,
    env: { ...iso.env, ...NO_KEYS, OPENCODE_API_KEY: key },
    mcpSourcePath: path.join(iso.dirs.root, "mcp_config.json"),
    readClaude: async () => CLAUDE,
  });
  const read = (await service.handle({ action: "read" })).structuredContent;
  assert.deepEqual(read.providers.filter(({ mayHavePlan }) => mayHavePlan).map(({ id }) => id), ["opencode"]);
  return (await service.handle({ action: "models", provider: "opencode" })).structuredContent;
}

test("Settings gets the plan of each model, and neither its address nor the mark of the others", async (t) => {
  const { key } = await setup(t);
  const { models, error } = await settingsModels(t, key);
  assert.equal(error, null);
  assert.deepEqual(models.map(({ id, plan, prices }) => [id, plan, prices?.inputUsdPer1M]), [
    ["only-go", PLAN, undefined],
    ["in-both", PLAN, undefined],
    ["only-paid", undefined, 1],
  ]);
  assert.doesNotMatch(JSON.stringify(models), /chatPath|outsidePlan/);
});

async function cli(t, server, args) {
  const iso = isolatedEnv();
  t.after(() => iso.cleanup());
  const env = { ...iso.env, ...NO_KEYS, IGNIS_CLAUDE_CMD: "ignis-missing-claude", ...redirectedEnv(t, server) };
  const res = await runNodeAsync(WORKERS_CLI, args, { env });
  assert.equal(`${res.stdout}${res.stderr}`.includes(KEY), false);
  return res;
}

test("ignis-workers models says which models are on the plan, and --json gives its id", async (t) => {
  const server = await openCode(t);
  const { stdout, stderr } = await cli(t, server, ["models", "--provider", "opencode"]);
  assert.deepEqual(stdout.trim().split("\n"), [
    "OpenCode (opencode): 3 models",
    "  only-go: context unknown, output unknown; no known effort levels; on your OpenCode Go plan",
    "  in-both: context unknown, output unknown; no known effort levels; on your OpenCode Go plan",
    "  only-paid: context unknown, output unknown; no known effort levels; USD per 1M tokens: input 1, output 2",
  ], stderr);

  const json = (await cli(t, server, ["models", "--provider", "opencode", "--json"])).stdout;
  assert.deepEqual(JSON.parse(json).providers[0].models.map(({ id, plan }) => [id, plan]), [
    ["only-go", "opencode-go"],
    ["in-both", "opencode-go"],
    ["only-paid", undefined],
  ]);
  assert.doesNotMatch(json, /chatPath|outsidePlan/);
});
