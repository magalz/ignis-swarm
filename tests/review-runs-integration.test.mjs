import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { readReviewState, reviewGateDecision } from "../scripts/broker/review-state.mjs";
import { runAcceptanceReview, runAcceptanceReviewAsync } from "../scripts/run-acceptance-review.mjs";
import { runBlindReview, runBlindReviewAsync } from "../scripts/run-blind-review.mjs";
import { runPlanReview, runPlanReviewAsync } from "../scripts/run-plan-review.mjs";
import { BoardAggregator } from "../scripts/workers/board-aggregator.mjs";
import { MAX_REVIEW_RUNS, REVIEW_RUN_TTL_MS } from "../scripts/workers/constants.mjs";
import { cancelReviewRun, readReviewRunsSnapshot } from "../scripts/workers/review-runs.mjs";
import { GO_CHAT, KEY as GO_KEY, NO_GO, USAGE_PATH, openCode, reached, redirectedEnv, usageOf } from "./helpers/opencode-server.mjs";
import { initGitRepo, isolatedEnv, providerStandIn, runGit, runNode, runNodeAsync, waitUntil, writeOnboardingState } from "./helpers.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCRIPTS_DIR = path.resolve(__dirname, "..", "scripts");
const PLAN_RUNNER = path.join(SCRIPTS_DIR, "run-plan-review.mjs");
const BLIND_RUNNER = path.join(SCRIPTS_DIR, "run-blind-review.mjs");
const ACCEPTANCE_RUNNER = path.join(SCRIPTS_DIR, "run-acceptance-review.mjs");
const REVIEW_TOOLS_READY = `import { readFileSync } from "node:fs";
import {
  REVIEW_TOOLS_SERVER_NAME,
  appendReviewToolsEvent,
  readReviewToolsConfig,
} from ${JSON.stringify(new URL("../scripts/lib/review-tools.mjs", import.meta.url).href)};
const mcpConfigPath = process.argv[process.argv.indexOf("--mcp-config") + 1];
const reviewTools = JSON.parse(readFileSync(mcpConfigPath, "utf8")).mcpServers[REVIEW_TOOLS_SERVER_NAME];
if (reviewTools) appendReviewToolsEvent(readReviewToolsConfig(reviewTools.args[1]).reportPath, { event: "ready" });
`;

function writeShim(dir, name, source) {
  const shimPath = path.join(dir, `${name}.mjs`);
  fs.writeFileSync(shimPath, source, "utf8");
  return shimPath;
}

function createStreamingGateShim(dir, name, gateFile, { verdict = "PASS", agy = false, usage = null } = {}) {
  if (agy) {
    const response = `Checked diff and plan.\nStatus: ${verdict}\n`;
    const resultObj = usage
      ? { status: "SUCCESS", response, usage }
      : { status: "SUCCESS", response };
    return writeShim(
      dir,
      name,
      `import fs from "node:fs";
for await (const _chunk of process.stdin) {}
process.stdout.write(JSON.stringify({ event: "progress", text: "streaming-agy-chunk" }) + "\\n");
process.stderr.write("agy-stderr-chunk\\n");
while (!fs.existsSync(${JSON.stringify(gateFile)})) {
  await new Promise((resolve) => setTimeout(resolve, 25));
}
process.stdout.write(JSON.stringify({ event: "result", result: ${JSON.stringify(resultObj)} }) + "\\n");
`
    );
  }
  return writeShim(
    dir,
    name,
    `${REVIEW_TOOLS_READY}import fs from "node:fs";
for await (const _chunk of process.stdin) {}
process.stdout.write("streaming-stdout-chunk\\n");
process.stderr.write("streaming-stderr-chunk\\n");
while (!fs.existsSync(${JSON.stringify(gateFile)})) {
  await new Promise((resolve) => setTimeout(resolve, 25));
}
process.stdout.write("Review complete.\\nStatus: ${verdict}\\n");
`
  );
}

function createBlockingCancelStep0Shim(dir, name, tempRecordFile) {
  return writeShim(
    dir,
    name,
    `import fs from "node:fs";
for await (const _chunk of process.stdin) {}
const argv = process.argv.slice(2);
const cfgIdx = argv.indexOf("--mcp-config");
const configPath = cfgIdx >= 0 ? argv[cfgIdx + 1] : null;
fs.writeFileSync(${JSON.stringify(tempRecordFile)}, JSON.stringify({ pid: process.pid, configPath }), "utf8");
process.stdout.write("step-0-started\\n");
setInterval(() => {}, 1000);
`
  );
}

function createCancelBeforeEndShim(dir, name, dataDir, { exitCode }) {
  return writeShim(
    dir,
    name,
    `${REVIEW_TOOLS_READY}import fs from "node:fs";
import path from "node:path";
import { cancelReviewRun } from ${JSON.stringify(new URL("../scripts/workers/review-runs.mjs", import.meta.url).href)};
for await (const _chunk of process.stdin) {}
const dataDir = ${JSON.stringify(dataDir)};
const [runFile] = fs.readdirSync(path.join(dataDir, "review-runs")).filter((entry) => entry.endsWith(".json"));
cancelReviewRun({ dataDir, runId: path.basename(runFile, ".json") });
process.stdout.write("Review complete.\\nStatus: PASS\\n");
process.exitCode = ${exitCode};
`
  );
}

function createStep1MarkerShim(dir, name, markerFile, { agy = false } = {}) {
  if (agy) {
    return writeShim(
      dir,
      name,
      `import fs from "node:fs";
for await (const _chunk of process.stdin) {}
fs.writeFileSync(${JSON.stringify(markerFile)}, "step-1-ran", "utf8");
process.stdout.write(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "Status: PASS\\n" } }) + "\\n");
`
    );
  }
  return writeShim(
    dir,
    name,
    `import fs from "node:fs";
for await (const _chunk of process.stdin) {}
fs.writeFileSync(${JSON.stringify(markerFile)}, "step-1-ran", "utf8");
process.stdout.write("Status: PASS\\n");
`
  );
}

function createFastVerdictShim(dir, name, { verdict = "PASS", detail = "All checks passed." } = {}) {
  return writeShim(
    dir,
    name,
    `${REVIEW_TOOLS_READY}for await (const _chunk of process.stdin) {}
process.stdout.write(${JSON.stringify(`${detail}\nStatus: ${verdict}\n`)});
`
  );
}

function createMutatingAcceptanceShim(dir, name) {
  return writeShim(
    dir,
    name,
    `import fs from "node:fs";
import path from "node:path";
for await (const _chunk of process.stdin) {}
fs.writeFileSync(path.join(process.cwd(), "mutated-by-reviewer.txt"), "oops\\n", "utf8");
process.stdout.write("Audit finished.\\nStatus: PASS\\n");
`
  );
}

function createFeatureRepo(dir, env, { withActivePlan = false } = {}) {
  initGitRepo(dir, {
    env,
    files: {
      ".gitignore": ".ignis-swarm/\n",
      "app.js": "export const value = 1;\n",
    },
  });
  runGit(dir, ["tag", "base-ref"], { env });
  fs.writeFileSync(path.join(dir, "app.js"), "export const value = 2;\n", "utf8");
  runGit(dir, ["add", "-A"], { env });
  runGit(dir, ["commit", "-m", "feature change"], { env });
  if (withActivePlan) {
    const planPath = path.join(dir, ".ignis-swarm", "active", "plan.md");
    fs.mkdirSync(path.dirname(planPath), { recursive: true });
    fs.writeFileSync(planPath, "# Active Plan\n\nSECRET_PLAN_MARKER_DO_NOT_READ\n", "utf8");
  }
  return dir;
}

function listRunFiles(dataDir) {
  const dir = path.join(dataDir, "review-runs");
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((entry) => entry.endsWith(".json"))
    .map((entry) => path.join(dir, entry));
}

function readOnlyRunRecord(dataDir) {
  const files = listRunFiles(dataDir);
  if (files.length !== 1) return null;
  try {
    return JSON.parse(fs.readFileSync(files[0], "utf8"));
  } catch {
    return null;
  }
}

function spawnNodeAsync(scriptPath, args, { env, cwd } = {}) {
  const child = spawn(process.execPath, [scriptPath, ...args], {
    env,
    cwd,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => {
    stdout += chunk.toString("utf8");
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString("utf8");
  });
  const done = new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (status, signal) => resolve({ status, signal, stdout, stderr }));
  });
  return { child, done };
}

async function withEnv(fn) {
  const iso = isolatedEnv();
  const shimDir = path.join(iso.dirs.root, "shims");
  fs.mkdirSync(shimDir, { recursive: true });
  const repo = createFeatureRepo(path.join(iso.dirs.root, "repo"), iso.env, { withActivePlan: true });
  const planPath = path.join(iso.dirs.root, "plan.md");
  fs.writeFileSync(planPath, "# Feature Plan\n\n- Implement async review telemetry\n", "utf8");
  try {
    return await fn({ iso, dataDir: iso.dirs.brokerData, shimDir, repo, planPath });
  } finally {
    iso.cleanup();
  }
}

async function withProcessEnv(overrides, fn) {
  const saved = new Map();
  for (const [key, value] of Object.entries(overrides)) {
    saved.set(key, Object.hasOwn(process.env, key) ? process.env[key] : undefined);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await fn();
  } finally {
    for (const [key, value] of saved.entries()) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

describe("review runners: Level 2 live telemetry lifecycle via CLI", () => {
  const cases = [
    {
      role: "plan",
      runner: PLAN_RUNNER,
      buildArgs: ({ repo, planPath }) => ["--plan", planPath, "--cwd", repo, "--json"],
      onboarding: () => ({
        planReview: {
          strategy: "chain",
          fallbackChain: [{ provider: "claude", model: "opus", effort: "medium" }],
        },
      }),
    },
    {
      role: "blind",
      runner: BLIND_RUNNER,
      buildArgs: ({ repo }) => ["--base", "base-ref", "--cwd", repo, "--json"],
      onboarding: () => ({
        reviewRouting: {
          strategy: "chain",
          fallbackChain: [{ provider: "claude", model: "opus", effort: "medium" }],
        },
      }),
    },
    {
      role: "acceptance",
      runner: ACCEPTANCE_RUNNER,
      buildArgs: ({ repo, planPath }) => ["--base", "base-ref", "--plan", planPath, "--cwd", repo, "--json"],
      onboarding: () => ({
        reviewRouting: {
          strategy: "chain",
          fallbackChain: [{ provider: "claude", model: "opus", effort: "medium" }],
        },
      }),
    },
  ];

  for (const spec of cases) {
    it(`${spec.role} runner streams running record with childPid and chunks, then transitions to passed with null cost`, async () => {
      await withEnv(async ({ iso, dataDir, shimDir, repo, planPath }) => {
        writeOnboardingState(dataDir, spec.onboarding());
        const gateFile = path.join(iso.dirs.root, `${spec.role}-release.flag`);
        const claudeShim = createStreamingGateShim(shimDir, `${spec.role}-claude`, gateFile, { verdict: "PASS" });

        const proc = spawnNodeAsync(spec.runner, spec.buildArgs({ repo, planPath }), {
          env: { ...iso.env, IGNIS_CLAUDE_CMD: claudeShim },
        });

        let liveRecord = null;
        await waitUntil(
          `${spec.role} running telemetry with childPid and stream chunks`,
          () => {
            const rec = readOnlyRunRecord(dataDir);
            if (!rec || rec.state !== "running") return false;
            if (!Number.isInteger(rec.childPid) || rec.childPid <= 0) return false;
            const hasStdout = rec.events.some(
              (ev) => ev.type === "stdout" && typeof ev.data === "string" && ev.data.includes("streaming-stdout-chunk")
            );
            if (!hasStdout) return false;
            liveRecord = rec;
            return true;
          },
          15_000
        );

        assert.equal(liveRecord.role, spec.role);
        assert.equal(liveRecord.state, "running");
        assert.equal(liveRecord.runnerPid, proc.child.pid);
        assert.ok(liveRecord.childPid > 0);
        assert.equal(
          liveRecord.events.some(
            (ev) => ev.type === "stderr" && typeof ev.data === "string" && ev.data.includes("streaming-stderr-chunk")
          ),
          true
        );

        fs.writeFileSync(gateFile, "go", "utf8");
        const exit = await proc.done;
        assert.equal(exit.status, 0, exit.stderr);

        const cliJson = JSON.parse(exit.stdout);
        assert.equal(cliJson.completed, true);
        assert.equal(cliJson.verdict, "PASS");
        assert.equal(Object.hasOwn(cliJson, "cancelled"), false);

        const finalRecord = readOnlyRunRecord(dataDir);
        assert.equal(finalRecord.runId, liveRecord.runId);
        assert.equal(finalRecord.state, "passed");
        assert.equal(finalRecord.verdict, "PASS");
        assert.equal(finalRecord.childPid, null);
        assert.equal(typeof finalRecord.finishedAt, "string");
        assert.ok(finalRecord.durationMs >= 0);
        assert.match(finalRecord.outputPreview, /Status: PASS/);
        assert.equal(finalRecord.usage.estimatedCostUsd, null);

        const snapshot = readReviewRunsSnapshot({
          dataDir,
          selectedId: `reviewer:${finalRecord.runId}`,
          isPidAlive: () => false,
        });
        assert.equal(snapshot.workers.length, 1);
        assert.equal(snapshot.workers[0].state, "passed");
        assert.equal(snapshot.workers[0].usage.estimatedCostUsd, null);
      });
    });
  }

  it("records the token usage of an agy step without a cost", async () => {
    await withEnv(async ({ iso, dataDir, shimDir, repo, planPath }) => {
      writeOnboardingState(dataDir, {
        planReview: {
          strategy: "chain",
          fallbackChain: [{ provider: "agy", model: "gemini-4-neon-high", effort: null }],
        },
      });
      const gateFile = path.join(iso.dirs.root, "agy-release.flag");
      fs.writeFileSync(gateFile, "go", "utf8");
      const agyShim = createStreamingGateShim(shimDir, "agy-usage", gateFile, {
        verdict: "ISSUES",
        agy: true,
        usage: { input_tokens: 1200, output_tokens: 340, cached_read_tokens: 200, total_tokens: 1540 },
      });

      const res = runNode(PLAN_RUNNER, ["--plan", planPath, "--cwd", repo, "--json"], {
        env: { ...iso.env, IGNIS_AGY_CMD: agyShim },
        timeoutMs: 30_000,
      });
      assert.equal(res.status, 0, res.stderr);
      const out = JSON.parse(res.stdout);
      assert.equal(out.completed, true);
      assert.equal(out.verdict, "ISSUES");

      const rec = readOnlyRunRecord(dataDir);
      assert.equal(rec.state, "issues");
      assert.equal(rec.verdict, "ISSUES");
      assert.deepEqual(rec.usage, {
        inputTokens: 1200,
        outputTokens: 340,
        cachedReadTokens: 200,
        totalTokens: 1540,
        estimatedCostUsd: null,
        costIncomplete: false,
      });
    });
  });

  it("records the cost of a provider step and shows it on the board, outside the totals", async (t) => {
    const standIn = await providerStandIn(t);
    await withEnv(async ({ iso, dataDir, repo, planPath }) => {
      writeOnboardingState(dataDir, {
        planReview: {
          strategy: "chain",
          fallbackChain: [{ provider: "deepseek", model: "deepseek-flash", effort: "max" }],
        },
      });
      const env = { ...iso.env, ...standIn.env };
      const res = await runNodeAsync(PLAN_RUNNER, ["--plan", planPath, "--cwd", repo, "--json"], { env });
      assert.equal(res.status, 0, res.stderr);

      const { runId, usage } = readOnlyRunRecord(dataDir);
      assert.equal(usage.totalTokens, 1200);
      assert.equal(usage.costIncomplete, false);
      assert.ok([0.000211, 0.000422].includes(usage.estimatedCostUsd), String(usage.estimatedCostUsd));

      const brainDir = path.join(iso.dirs.root, "no-brain");
      const snap = await new BoardAggregator({ home: iso.dirs.brokerHome, dataDir, brainDir, env }).snapshot({});
      const [worker] = snap.workers;
      assert.deepEqual([worker.id, worker.providerLabel, worker.effort], [`reviewer:${runId}`, "DeepSeek", "max"]);
      assert.deepEqual(worker.usage, usage);
      assert.deepEqual([snap.totals.totalTokens, snap.totals.estimatedCostUsd, snap.totals.costIncomplete], [0, 0, false]);
    });
  });
});

describe("review runners: a step on the OpenCode Go plan", () => {
  const PASSED = {
    json: {
      choices: [{ index: 0, message: { role: "assistant", content: "Looks fine.\nStatus: PASS" } }],
      usage: { prompt_tokens: 1000, completion_tokens: 200 },
    },
  };
  const STEP = { provider: "opencode", model: "in-both", effort: null };

  async function reviewOn(t, runner, answers, args, chain = [STEP]) {
    const server = await openCode(t, answers);
    const standIn = await providerStandIn(t);
    return withEnv(async ({ iso, dataDir, repo, planPath }) => {
      writeOnboardingState(dataDir, {
        reviewRouting: { strategy: "chain", fallbackChain: chain },
        planReview: { strategy: "chain", fallbackChain: chain },
      });
      const env = { ...iso.env, ...standIn.env, ...redirectedEnv(t, server) };
      const input = runner === PLAN_RUNNER ? ["--plan", planPath] : ["--base", "base-ref"];
      const res = await runNodeAsync(runner, [...input, "--cwd", repo, ...args], { env });
      const record = readOnlyRunRecord(dataDir);
      const brainDir = path.join(iso.dirs.root, "no-brain");
      const snap = await new BoardAggregator({ home: iso.dirs.brokerHome, dataDir, brainDir, env }).snapshot({});
      assert.equal([res.stdout, res.stderr, JSON.stringify(record), JSON.stringify(snap)].join("").includes(GO_KEY), false);
      return { res, record, snap, server };
    });
  }

  for (const [role, runner] of [["plan", PLAN_RUNNER], ["blind", BLIND_RUNNER], ["acceptance", ACCEPTANCE_RUNNER]]) {
    it(`the ${role} runner says the plan and no estimate, and so does the board`, async (t) => {
      const { res, record, snap } = await reviewOn(t, runner, { [GO_CHAT]: PASSED }, []);
      assert.equal(res.status, 0, res.stderr);
      assert.match(res.stderr, /^This review ran on your OpenCode Go plan\.$/m);
      const { totalTokens, estimatedCostUsd, costIncomplete, planLabel } = record.usage;
      assert.deepEqual([totalTokens, estimatedCostUsd, costIncomplete, planLabel], [1200, null, false, "OpenCode Go"]);
      const [worker] = snap.workers;
      assert.deepEqual([worker.planLabel, worker.usage.estimatedCostUsd, worker.usage.costIncomplete], ["OpenCode Go", null, false]);
    });
  }

  it("a review that also paid a step says that only a part ran on the plan, and keeps the cost", async (t) => {
    const chain = [STEP, { provider: "opencode", model: "only-paid", effort: null }];
    const noVerdict = { json: { ...PASSED.json, choices: [{ index: 0, message: { role: "assistant", content: "nothing" } }] } };
    const { res, record } = await reviewOn(t, PLAN_RUNNER, { [GO_CHAT]: noVerdict, "/inference/openai/v1/chat/completions": PASSED }, [], chain);
    assert.match(res.stderr, /^A part of this review ran on your OpenCode Go plan\.$/m);
    assert.deepEqual([record.usage.estimatedCostUsd, record.usage.costIncomplete, record.usage.totalTokens], [0.0014, false, 2400]);
  });

  for (const [label, answers, said] of [
    ["a refused key", { [USAGE_PATH]: { status: 401, json: {} } }, "The model list of OpenCode could not be read: the provider refused the key"],
    ["a failed detection", { [USAGE_PATH]: { status: 500 } }, "OpenCode did not say whether this key has the Go plan; try again later."],
  ]) {
    it(`gives the message of ${label} unchanged`, async (t) => {
      const { record } = await reviewOn(t, PLAN_RUNNER, answers, ["--json"]);
      assert.ok(record.attempts[0].reason.includes(said), record.attempts[0].reason);
    });
  }

  it("gives the message of a limit unchanged", async (t) => {
    const server = await openCode(t, { [GO_CHAT]: { status: 429, json: {} }, [USAGE_PATH]: usageOf({ weekly: reached("2026-11-23T00:00:00.000Z") }) });
    const { record } = await reviewOn(t, PLAN_RUNNER, server.current, ["--json"]);
    const said = "The weekly limit of your OpenCode Go plan is reached; it resets at 2026-11-23T00:00:00.000Z. Wait, or choose another model or provider in Settings.";
    assert.ok(record.attempts[0].reason.includes(said), record.attempts[0].reason);
  });

  it("says nothing of a plan for a key without Go", async (t) => {
    const { res, record } = await reviewOn(t, PLAN_RUNNER, { [USAGE_PATH]: NO_GO, "/inference/openai/v1/chat/completions": PASSED }, []);
    assert.doesNotMatch(res.stderr, /plan\./);
    assert.deepEqual([record.usage.estimatedCostUsd, "planLabel" in record.usage], [0.0014, false]);
  });
});

describe("review runners: a --timeout-ms that a timer cannot hold", () => {
  const missing = "ignis-missing-cli-binary-9999";
  const NO_CLI = { IGNIS_CLAUDE_CMD: missing, IGNIS_CODEX_CMD: missing, IGNIS_AGY_CMD: missing };

  for (const [role, runner, input, runs] of [
    ["plan", PLAN_RUNNER, "plan", [runPlanReview, runPlanReviewAsync]],
    ["blind", BLIND_RUNNER, "base", [runBlindReview, runBlindReviewAsync]],
    ["acceptance", ACCEPTANCE_RUNNER, "base", [runAcceptanceReview, runAcceptanceReviewAsync]],
  ]) {
    it(`is refused by the ${role} runner on the command line`, async () => {
      await withEnv(async ({ iso, repo }) => {
        for (const value of ["0", "-5", "abc", "Infinity", "", " ", "1.5", "2147483648"]) {
          const res = runNode(runner, [`--${input}`, "HEAD", "--cwd", repo, "--timeout-ms", value], {
            env: { ...iso.env, ...NO_CLI },
          });
          assert.deepEqual(
            { status: res.status, stdout: res.stdout, stderr: res.stderr },
            { status: 1, stdout: "", stderr: `invalid --timeout-ms: ${value}\n` }
          );
        }
      });
    });

    it(`is refused by the ${role} runner in the options`, async () => {
      await withEnv(async ({ iso, repo }) => {
        await withProcessEnv(
          { IGNIS_BROKER_HOME: iso.dirs.brokerHome, IGNIS_BROKER_DATA: iso.dirs.brokerData, ...NO_CLI },
          async () => {
            for (const run of runs) {
              for (const timeoutMs of [0, -5, Number.NaN, Number.POSITIVE_INFINITY, "1000", 1.5, 2_147_483_648]) {
                await assert.rejects(
                  async () => run({ [input]: "HEAD", cwd: repo, timeoutMs }),
                  { message: `invalid --timeout-ms: ${timeoutMs}` }
                );
              }
            }
          }
        );
      });
    });
  }
});

describe("review runners: records of earlier reviews", () => {
  for (const [role, runner] of [
    ["plan", PLAN_RUNNER],
    ["blind", BLIND_RUNNER],
    ["acceptance", ACCEPTANCE_RUNNER],
  ]) {
    it(`a ${role} review removes old records and keeps those of reviews that run`, async () => {
      await withEnv(async ({ iso, dataDir, shimDir, repo, planPath }) => {
        const chain = { strategy: "chain", fallbackChain: [{ provider: "claude", model: "opus", effort: "medium" }] };
        writeOnboardingState(dataDir, { planReview: chain, reviewRouting: chain });
        const runsDir = path.join(dataDir, "review-runs");
        fs.mkdirSync(path.join(runsDir, "blind-folder.json"), { recursive: true });
        fs.writeFileSync(path.join(runsDir, "blind-broken.json"), "{", "utf8");
        const writeRecord = (runId, ageMs, fields) => {
          const at = new Date(Date.now() - ageMs).toISOString();
          const record = { runId, role: "blind", state: "passed", startedAt: at, updatedAt: at, ...fields };
          fs.writeFileSync(path.join(runsDir, `${runId}.json`), JSON.stringify(record), "utf8");
        };
        writeRecord("blind-running", REVIEW_RUN_TTL_MS * 3, { state: "running", runnerPid: process.pid });
        writeRecord("blind-expired", REVIEW_RUN_TTL_MS + 60_000);
        for (let i = 0; i < MAX_REVIEW_RUNS; i += 1) {
          writeRecord(`blind-done-${String(i).padStart(2, "0")}`, (i + 1) * 60_000);
        }

        const args =
          role === "plan"
            ? ["--plan", planPath, "--cwd", repo, "--json"]
            : ["--base", "base-ref", "--plan", planPath, "--cwd", repo, "--json"].filter(
                (arg) => role === "acceptance" || (arg !== "--plan" && arg !== planPath)
              );
        const res = runNode(runner, args, {
          env: { ...iso.env, IGNIS_CLAUDE_CMD: createFastVerdictShim(shimDir, "fast-claude") },
          timeoutMs: 30_000,
        });
        assert.equal(res.status, 0, res.stderr);
        assert.equal(JSON.parse(res.stdout).verdict, "PASS");

        const names = fs.readdirSync(runsDir).map((name) => path.basename(name, ".json"));
        const done = names.filter((name) => name.startsWith("blind-done-")).sort();
        assert.equal(names.includes("blind-running"), true);
        assert.equal(names.includes("blind-expired"), false);
        assert.equal(done.length, MAX_REVIEW_RUNS - 2);
        assert.equal(done.at(-1), `blind-done-${MAX_REVIEW_RUNS - 3}`);
        assert.equal(names.length, MAX_REVIEW_RUNS + 2);
      });
    });
  }
});

describe("review runners: a step handed to a swarm worker", () => {
  const AGY_STEP = { provider: "agy", model: "gemini-4-neon-high", effort: null };
  const CLAUDE_STEP = { provider: "claude", model: "opus", effort: "medium" };

  for (const [role, runner] of [
    ["blind", BLIND_RUNNER],
    ["acceptance", ACCEPTANCE_RUNNER],
  ]) {
    for (const [label, fallbackChain, statuses] of [
      ["after a failed CLI", [CLAUDE_STEP, AGY_STEP], ["failed", "handoff"]],
      ["as the first step", [AGY_STEP], ["handoff"]],
    ]) {
      it(`${role}: ${label} is a finished handoff in the record and in the panel`, async () => {
        await withEnv(async ({ iso, dataDir, shimDir, repo, planPath }) => {
          writeOnboardingState(dataDir, { reviewRouting: { strategy: "chain", fallbackChain } });
          const args = ["--base", "base-ref", "--cwd", repo, "--execution-context", "swarm", "--json"];
          if (role === "acceptance") args.push("--plan", planPath);
          const res = runNode(runner, args, {
            env: { ...iso.env, IGNIS_CLAUDE_CMD: writeShim(shimDir, "failing-claude", "process.exitCode = 1;\n") },
            timeoutMs: 30_000,
          });
          assert.equal(res.status, 0, res.stderr);
          assert.equal(JSON.parse(res.stdout).swarmHandoff, true);

          const record = readOnlyRunRecord(dataDir);
          assert.equal(record.state, "handoff");
          assert.equal(record.verdict, null);
          assert.match(record.reason, /^handoff to native swarm/);
          assert.equal(typeof record.finishedAt, "string");
          assert.deepEqual(record.attempts.map((attempt) => attempt.status), statuses);

          const aggregator = new BoardAggregator({
            home: iso.dirs.brokerHome,
            dataDir,
            brainDir: path.join(iso.dirs.root, "no-brain"),
            env: iso.env,
          });
          const snap = await aggregator.snapshot({ selectedId: `reviewer:${record.runId}` });
          const [worker] = snap.workers;
          assert.deepEqual(
            { state: worker.state, model: worker.model, cancel: worker.capabilities.cancel },
            { state: "handoff", model: AGY_STEP.model, cancel: false }
          );
          assert.equal(snap.selected.review.currentStepIndex, statuses.length - 1);
          assert.throws(() => cancelReviewRun({ dataDir, runId: record.runId }), /is not running \(state: handoff\)/);
        });
      });
    }
  }
});

describe("review runners: external cooperative cancellation via cancelReviewRun", () => {
  const cancelCases = [
    {
      role: "plan",
      runner: PLAN_RUNNER,
      buildArgs: ({ repo, planPath }) => ["--plan", planPath, "--cwd", repo, "--json"],
      onboarding: () => ({
        planReview: {
          strategy: "chain",
          fallbackChain: [
            { provider: "claude", model: "opus", effort: "medium" },
            { provider: "agy", model: "gemini-4-neon-high", effort: null },
          ],
        },
      }),
    },
    {
      role: "blind",
      runner: BLIND_RUNNER,
      buildArgs: ({ repo }) => ["--base", "base-ref", "--cwd", repo, "--json"],
      onboarding: () => ({
        reviewRouting: {
          strategy: "chain",
          fallbackChain: [
            { provider: "claude", model: "opus", effort: "medium" },
            { provider: "agy", model: "gemini-4-neon-high", effort: null },
          ],
        },
      }),
    },
    {
      role: "acceptance",
      runner: ACCEPTANCE_RUNNER,
      buildArgs: ({ repo, planPath }) => ["--base", "base-ref", "--plan", planPath, "--cwd", repo, "--json"],
      onboarding: () => ({
        reviewRouting: {
          strategy: "chain",
          fallbackChain: [
            { provider: "claude", model: "opus", effort: "medium" },
            { provider: "agy", model: "gemini-4-neon-high", effort: null },
          ],
        },
      }),
    },
  ];

  for (const spec of cancelCases) {
    it(`${spec.role} runner aborts step 0 on cancelReviewRun, cleans temp dirs, skips step 1, and preserves cancelled state`, async () => {
      await withEnv(async ({ iso, dataDir, shimDir, repo, planPath }) => {
        writeOnboardingState(dataDir, spec.onboarding());
        const tempRecordFile = path.join(iso.dirs.root, `${spec.role}-step0-temp.json`);
        const step1Marker = path.join(iso.dirs.root, `${spec.role}-step1-ran.flag`);
        const step0Shim = createBlockingCancelStep0Shim(shimDir, `${spec.role}-step0`, tempRecordFile);
        const step1Shim = createStep1MarkerShim(shimDir, `${spec.role}-step1`, step1Marker, { agy: true });

        const proc = spawnNodeAsync(spec.runner, spec.buildArgs({ repo, planPath }), {
          env: {
            ...iso.env,
            IGNIS_CLAUDE_CMD: step0Shim,
            IGNIS_AGY_CMD: step1Shim,
          },
        });

        let runningRecord = null;
        await waitUntil(
          `${spec.role} step 0 running with childPid and temp dir`,
          () => {
            if (!fs.existsSync(tempRecordFile)) return false;
            const rec = readOnlyRunRecord(dataDir);
            if (!rec || rec.state !== "running" || !Number.isInteger(rec.childPid)) return false;
            runningRecord = rec;
            return true;
          },
          15_000
        );

        const step0Meta = JSON.parse(fs.readFileSync(tempRecordFile, "utf8"));
        assert.ok(typeof step0Meta.configPath === "string" && step0Meta.configPath.length > 0);
        const tempDir = path.dirname(step0Meta.configPath);
        assert.equal(fs.existsSync(tempDir), true);

        const cancelResult = cancelReviewRun({ dataDir, runId: runningRecord.runId });
        assert.equal(cancelResult.state, "cancelled");

        const exit = await proc.done;
        assert.equal(exit.status, 0, exit.stderr);

        const out = JSON.parse(exit.stdout);
        assert.equal(out.completed, false);
        assert.equal(out.blocked, true);
        assert.equal(out.cancelled, true);

        assert.equal(fs.existsSync(tempDir), false, `expected temp dir ${tempDir} to be cleaned up`);
        assert.equal(fs.existsSync(step1Marker), false, "step 1 must never start after cancellation");

        const finalRecord = readOnlyRunRecord(dataDir);
        assert.equal(finalRecord.state, "cancelled");
        assert.equal(finalRecord.childPid, null);
      });
    });

    for (const [ending, exitCode] of [["ends with a verdict", 0], ["fails", 1]]) {
      it(`${spec.role} runner reports cancelled and starts no other CLI when a cancel is on disk as the CLI ${ending}`, async () => {
        await withEnv(async ({ iso, dataDir, shimDir, repo, planPath }) => {
          writeOnboardingState(dataDir, spec.onboarding());
          const step1Marker = path.join(iso.dirs.root, "step1-ran.flag");
          const noPoll = writeShim(
            shimDir,
            "no-poll",
            "const start = globalThis.setInterval;\nglobalThis.setInterval = (fn) => start(fn, 2 ** 31 - 1);\n",
          );
          const res = runNode(spec.runner, spec.buildArgs({ repo, planPath }), {
            env: {
              ...iso.env,
              NODE_OPTIONS: `--import ${pathToFileURL(noPoll).href}`,
              IGNIS_CLAUDE_CMD: createCancelBeforeEndShim(shimDir, "cancel-before-end", dataDir, { exitCode }),
              IGNIS_AGY_CMD: createStep1MarkerShim(shimDir, "step1", step1Marker, { agy: true }),
            },
            timeoutMs: 30_000,
          });

          assert.equal(readOnlyRunRecord(dataDir).state, "cancelled");
          assert.equal(fs.existsSync(step1Marker), false, "the next CLI must not start");
          assert.equal(res.status, 0, res.stderr);
          const out = JSON.parse(res.stdout);
          assert.equal(out.cancelled, true);
          assert.equal(out.completed, false);
          assert.equal(out.blocked, true);
          assert.equal(Object.hasOwn(out, "verdict"), false);
          assert.equal(Object.hasOwn(out, "output"), false);
          assert.equal(out.reason, "cancelled from Ignis Workers UI");
          if (spec.role !== "plan") {
            assert.equal(readReviewState(dataDir, repo, spec.role).status, "blocked");
          }
        });
      });
    }
  }
});

describe("review runners: fail-open telemetry when IGNIS_BROKER_DATA is unwritable", () => {
  it("all 3 runners emit identical stdout JSON, text, and exit code 0 when IGNIS_BROKER_DATA is unwritable", async () => {
    await withEnv(async ({ iso, shimDir, repo, planPath }) => {
      const fastShim = createFastVerdictShim(shimDir, "fast-claude", {
        verdict: "PASS",
        detail: "Fail-open check passed.",
      });
      const unwritableDataPath = path.join(iso.dirs.root, "not-a-dir-broker-data");
      fs.writeFileSync(unwritableDataPath, "blocker file", "utf8");

      const runnerSpecs = [
        {
          name: "plan",
          script: PLAN_RUNNER,
          args: ["--plan", planPath, "--cwd", repo, "--backend", "claude", "--model", "opus"],
        },
        {
          name: "blind",
          script: BLIND_RUNNER,
          args: ["--base", "base-ref", "--cwd", repo, "--backend", "claude", "--model", "opus"],
        },
        {
          name: "acceptance",
          script: ACCEPTANCE_RUNNER,
          args: ["--base", "base-ref", "--plan", planPath, "--cwd", repo, "--backend", "claude", "--model", "opus"],
        },
      ];

      for (const spec of runnerSpecs) {
        const writableJson = runNode(spec.script, [...spec.args, "--json"], {
          env: { ...iso.env, IGNIS_CLAUDE_CMD: fastShim },
          timeoutMs: 30_000,
        });
        const unwritableJson = runNode(spec.script, [...spec.args, "--json"], {
          env: {
            ...iso.env,
            IGNIS_BROKER_DATA: unwritableDataPath,
            IGNIS_CLAUDE_CMD: fastShim,
          },
          timeoutMs: 30_000,
        });
        assert.equal(writableJson.status, 0, writableJson.stderr);
        assert.equal(unwritableJson.status, 0, unwritableJson.stderr);
        assert.equal(unwritableJson.stdout, writableJson.stdout, `${spec.name} JSON stdout drifted on unwritable dataDir`);

        const writableText = runNode(spec.script, spec.args, {
          env: { ...iso.env, IGNIS_CLAUDE_CMD: fastShim },
          timeoutMs: 30_000,
        });
        const unwritableText = runNode(spec.script, spec.args, {
          env: {
            ...iso.env,
            IGNIS_BROKER_DATA: unwritableDataPath,
            IGNIS_CLAUDE_CMD: fastShim,
          },
          timeoutMs: 30_000,
        });
        assert.equal(writableText.status, 0, writableText.stderr);
        assert.equal(unwritableText.status, 0, unwritableText.stderr);
        assert.equal(unwritableText.stdout, writableText.stdout, `${spec.name} text stdout drifted on unwritable dataDir`);
      }
    });
  });

  it("telemetry fails open when only <dataDir>/review-runs is blocked while onboarding and review-state work", async () => {
    await withEnv(async ({ iso, dataDir, shimDir, repo, planPath }) => {
      writeOnboardingState(dataDir, {
        planReview: { strategy: "chain", fallbackChain: [{ provider: "claude", model: "opus", effort: "medium" }] },
        reviewRouting: { strategy: "chain", fallbackChain: [{ provider: "claude", model: "opus", effort: "medium" }] },
      });
      fs.writeFileSync(path.join(dataDir, "review-runs"), "cannot create directory here", "utf8");
      const fastShim = createFastVerdictShim(shimDir, "fast-claude-blocked-runs");

      for (const [script, args] of [
        [PLAN_RUNNER, ["--plan", planPath, "--cwd", repo, "--json"]],
        [BLIND_RUNNER, ["--base", "base-ref", "--cwd", repo, "--json"]],
        [ACCEPTANCE_RUNNER, ["--base", "base-ref", "--plan", planPath, "--cwd", repo, "--json"]],
      ]) {
        const res = runNode(script, args, {
          env: { ...iso.env, IGNIS_CLAUDE_CMD: fastShim },
          timeoutMs: 30_000,
        });
        assert.equal(res.status, 0, res.stderr);
        const out = JSON.parse(res.stdout);
        assert.equal(out.completed, true);
        assert.equal(out.verdict, "PASS");
        assert.equal(out.stateError, undefined);
      }
    });
  });
});

describe("review runners: sync/async JS API parity, diff-only blind contract, and acceptance immutability", () => {
  it("sync and async exports produce identical results across plan, blind, and acceptance runners", async () => {
    await withEnv(async ({ iso, dataDir, shimDir, repo, planPath }) => {
      writeOnboardingState(dataDir, {
        planReview: { strategy: "chain", fallbackChain: [{ provider: "claude", model: "opus", effort: "medium" }] },
        reviewRouting: { strategy: "chain", fallbackChain: [{ provider: "claude", model: "opus", effort: "medium" }] },
      });
      const echoShim = writeShim(
        shimDir,
        "echo-parity",
        `${REVIEW_TOOLS_READY}const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const stdin = Buffer.concat(chunks).toString("utf8");
process.stdout.write(JSON.stringify({ stdin }) + "\\nStatus: PASS\\n");
`
      );

      await withProcessEnv(
        {
          IGNIS_BROKER_HOME: iso.dirs.brokerHome,
          IGNIS_BROKER_DATA: iso.dirs.brokerData,
          IGNIS_CLAUDE_CMD: echoShim,
        },
        async () => {
          const fixedToken = (result) => ({ ...result, output: result.output.replace(/\b[0-9a-f]{32}\b/g, "TOKEN") });
          const planSync = runPlanReview({ plan: planPath, cwd: repo });
          const planAsync = await runPlanReviewAsync({ plan: planPath, cwd: repo });
          assert.deepEqual(fixedToken(planAsync), fixedToken(planSync));

          const blindSync = runBlindReview({ base: "base-ref", cwd: repo });
          const blindAsync = await runBlindReviewAsync({ base: "base-ref", cwd: repo });
          assert.deepEqual(fixedToken(blindAsync), fixedToken(blindSync));
          assert.equal(blindAsync.output.includes("SECRET_PLAN_MARKER_DO_NOT_READ"), false);

          const accSync = runAcceptanceReview({ base: "base-ref", plan: planPath, cwd: repo });
          const accAsync = await runAcceptanceReviewAsync({ base: "base-ref", plan: planPath, cwd: repo });
          assert.deepEqual(fixedToken(accAsync), fixedToken(accSync));
        }
      );
    });
  });

  it("runAcceptanceReviewAsync detects working-tree mutation, blocks without starting step 1, and records blocked telemetry", async () => {
    await withEnv(async ({ iso, dataDir, shimDir, repo, planPath }) => {
      writeOnboardingState(dataDir, {
        reviewRouting: {
          strategy: "chain",
          fallbackChain: [
            { provider: "claude", model: "opus", effort: "medium" },
            { provider: "agy", model: "gemini-4-neon-high", effort: null },
          ],
        },
      });
      const mutatingShim = createMutatingAcceptanceShim(shimDir, "mutating-acc");
      const step1Marker = path.join(iso.dirs.root, "acc-mut-step1.flag");
      const step1Shim = createStep1MarkerShim(shimDir, "acc-mut-step1", step1Marker, { agy: true });

      const res = runNode(
        ACCEPTANCE_RUNNER,
        ["--base", "base-ref", "--plan", planPath, "--cwd", repo, "--json"],
        {
          env: {
            ...iso.env,
            IGNIS_CLAUDE_CMD: mutatingShim,
            IGNIS_AGY_CMD: step1Shim,
          },
          timeoutMs: 30_000,
        }
      );
      assert.equal(res.status, 0, res.stderr);
      const out = JSON.parse(res.stdout);
      assert.equal(out.completed, false);
      assert.equal(out.blocked, true);
      assert.equal(out.mutatedWorkingTree, true);
      assert.deepEqual(out.mutatedPaths, ["mutated-by-reviewer.txt"]);
      assert.equal(fs.existsSync(step1Marker), false);

      const rec = readOnlyRunRecord(dataDir);
      assert.equal(rec.state, "blocked");
      assert.match(rec.reason, /mutated the working tree/);
      assert.equal(rec.usage.estimatedCostUsd, null);
    });
  });

  it("redacts broker .env secret and DEEPSEEK_API_KEY echoed by all 3 review CLIs on disk JSON and BoardAggregator.snapshot", async () => {
    const dotenvSecret = "sk-dotenv-review-leak-776655";
    const envDeepSeekSecret = "sk-deepseek-env-leak-443322";
    const cases = [
      {
        role: "plan",
        runner: PLAN_RUNNER,
        buildArgs: ({ repo, planPath }) => ["--plan", planPath, "--cwd", repo, "--json"],
        onboarding: {
          planReview: {
            strategy: "chain",
            fallbackChain: [{ provider: "claude", model: "opus", effort: "medium" }],
          },
        },
      },
      {
        role: "blind",
        runner: BLIND_RUNNER,
        buildArgs: ({ repo }) => ["--base", "base-ref", "--cwd", repo, "--json"],
        onboarding: {
          reviewRouting: {
            strategy: "chain",
            fallbackChain: [{ provider: "claude", model: "opus", effort: "medium" }],
          },
        },
      },
      {
        role: "acceptance",
        runner: ACCEPTANCE_RUNNER,
        buildArgs: ({ repo, planPath }) => ["--base", "base-ref", "--plan", planPath, "--cwd", repo, "--json"],
        onboarding: {
          reviewRouting: {
            strategy: "chain",
            fallbackChain: [{ provider: "claude", model: "opus", effort: "medium" }],
          },
        },
      },
    ];

    for (const spec of cases) {
      await withEnv(async ({ iso, dataDir, shimDir, repo, planPath }) => {
        writeOnboardingState(dataDir, spec.onboarding);
        fs.writeFileSync(
          path.join(iso.dirs.brokerHome, ".env"),
          `IGNIS_TEST_TOKEN="${dotenvSecret}"\n`,
          "utf8",
        );
        const leakyShim = writeShim(
          shimDir,
          `leaky-${spec.role}`,
          `${REVIEW_TOOLS_READY}for await (const _chunk of process.stdin) {}
process.stderr.write("stderr echo ${dotenvSecret}\\n");
process.stdout.write("stdout echo ${dotenvSecret} and ${envDeepSeekSecret}\\nStatus: PASS\\n");
`,
        );

        const res = runNode(spec.runner, spec.buildArgs({ repo, planPath }), {
          env: {
            ...iso.env,
            DEEPSEEK_API_KEY: envDeepSeekSecret,
            IGNIS_CLAUDE_CMD: leakyShim,
          },
          timeoutMs: 30_000,
        });
        assert.equal(res.status, 0, res.stderr);

        const runFiles = listRunFiles(dataDir);
        assert.equal(runFiles.length, 1);
        const rawDisk = fs.readFileSync(runFiles[0], "utf8");
        assert.equal(rawDisk.includes(dotenvSecret), false, `${spec.role} disk JSON leaked .env secret`);
        assert.equal(rawDisk.includes(envDeepSeekSecret), false, `${spec.role} disk JSON leaked DEEPSEEK_API_KEY`);
        assert.match(rawDisk, /stdout echo \[REDACTED\] and \[REDACTED\]/);

        const stored = JSON.parse(rawDisk);
        assert.equal(stored.state, "passed", `${spec.role} run did not complete: ${stored.reason}`);
        const aggregator = new BoardAggregator({
          home: iso.dirs.brokerHome,
          dataDir,
          brainDir: path.join(iso.dirs.root, "no-brain"),
          env: { ...iso.env, DEEPSEEK_API_KEY: envDeepSeekSecret },
        });
        const snap = await aggregator.snapshot({ selectedId: `reviewer:${stored.runId}` });
        const serializedSnap = JSON.stringify(snap);
        assert.equal(serializedSnap.includes(dotenvSecret), false, `${spec.role} snapshot leaked .env secret`);
        assert.equal(serializedSnap.includes(envDeepSeekSecret), false, `${spec.role} snapshot leaked DEEPSEEK_API_KEY`);
      });
    }
  });

  for (const [role, runner] of [
    ["plan", PLAN_RUNNER],
    ["blind", BLIND_RUNNER],
    ["acceptance", ACCEPTANCE_RUNNER],
  ]) {
    for (const provider of ["claude", "agy"]) {
      it(`${role}: a secret that a failing ${provider} prints is in no stored or printed reason`, async () => {
        await withEnv(async ({ iso, dataDir, shimDir, repo, planPath }) => {
          const secrets = {
            dotenv: "dotenv-review-value-776655",
            environment: "environment-review-value-443322",
            bearer: "bearer-review-value-998877",
            token: "ghp_reviewTokenShape1234567890abcd",
            cut: "cut-review-value-554433-554433-554433",
          };
          const step = { provider, model: provider === "claude" ? "opus" : "gemini-4-neon-high", effort: null };
          const chain = { strategy: "chain", fallbackChain: [step] };
          writeOnboardingState(dataDir, { planReview: chain, reviewRouting: chain });
          fs.writeFileSync(path.join(iso.dirs.brokerHome, ".env"), `ANY_NAME="${secrets.dotenv}"\n`, "utf8");
          const shown = `${secrets.dotenv} ${secrets.environment} Authorization: Bearer ${secrets.bearer} ${secrets.token} `;
          const printed = `${shown}${"x".repeat(385 - shown.length)} ${secrets.cut}`;
          const failing = writeShim(
            shimDir,
            `failing-${role}-${provider}`,
            `for await (const _chunk of process.stdin) {}
process.stderr.write(${JSON.stringify(printed)});
process.exitCode = 3;
`
          );
          const args =
            role === "plan"
              ? ["--plan", planPath, "--cwd", repo]
              : ["--base", "base-ref", "--cwd", repo, ...(role === "acceptance" ? ["--plan", planPath] : [])];
          const outputs = [["--json"], []].map((extra) => {
            const res = runNode(runner, [...args, ...extra], {
              env: {
                ...iso.env,
                IGNIS_REVIEW_TEST_API_KEY: secrets.environment,
                OTHER_SERVICE_TOKEN: secrets.cut,
                [provider === "claude" ? "IGNIS_CLAUDE_CMD" : "IGNIS_AGY_CMD"]: failing,
              },
              timeoutMs: 30_000,
            });
            assert.equal(res.status, 0, res.stderr);
            assert.match(JSON.parse(res.stdout).reason, /exited with status 3: /);
            return res.stdout + res.stderr;
          });
          const places = {
            answer: outputs.join("\n"),
            "run record": listRunFiles(dataDir).map((file) => fs.readFileSync(file, "utf8")).join("\n"),
          };
          if (role !== "plan") {
            places["review state"] = JSON.stringify(readReviewState(dataDir, repo, role));
            const { errors } = reviewGateDecision(dataDir, [repo], { env: iso.env, role });
            assert.match(errors[0].message, /^review is blocked: .*exited with status 3: /);
            places.gate = errors[0].message;
          }
          const leaks = Object.entries(places).flatMap(([place, text]) =>
            Object.entries(secrets)
              .filter(([, secret]) => text.includes(secret.slice(0, 12)))
              .map(([name]) => `${place}: ${name}`)
          );
          assert.deepEqual(leaks, []);
        });
      });
    }
  }

  it("the answer of a successful review stays as the reviewer wrote it", async () => {
    await withEnv(async ({ iso, dataDir, shimDir, repo, planPath }) => {
      writeOnboardingState(dataDir, {
        planReview: { strategy: "chain", fallbackChain: [{ provider: "claude", model: "opus", effort: "medium" }] },
      });
      const detail = "The plan shows password=hunter2-hunter2 and environment-review-value.";
      const res = runNode(PLAN_RUNNER, ["--plan", planPath, "--cwd", repo], {
        env: {
          ...iso.env,
          IGNIS_REVIEW_TEST_API_KEY: "environment-review-value",
          IGNIS_CLAUDE_CMD: createFastVerdictShim(shimDir, "quoting-reviewer", { detail }),
        },
        timeoutMs: 30_000,
      });
      assert.equal(res.stdout, `${detail}\nStatus: PASS\n`);
    });
  });

  it("runAcceptanceReviewAsync runs verifyAcceptanceWorkingTree even when cancelled and reports mutatedPaths", async () => {
    await withEnv(async ({ iso, dataDir, shimDir, repo, planPath }) => {
      writeOnboardingState(dataDir, {
        reviewRouting: {
          strategy: "chain",
          fallbackChain: [
            { provider: "claude", model: "opus", effort: "medium" },
            { provider: "agy", model: "gemini-4-neon-high", effort: null },
          ],
        },
      });
      const mutatedFlag = path.join(iso.dirs.root, "mutated-ready.flag");
      const mutatingHangingShim = writeShim(
        shimDir,
        "mutating-cancel-acc",
        `import fs from "node:fs";
import path from "node:path";
for await (const _chunk of process.stdin) {}
fs.writeFileSync(path.join(process.cwd(), "mutated-before-cancel.txt"), "dirty\\n", "utf8");
fs.writeFileSync(${JSON.stringify(mutatedFlag)}, "ready", "utf8");
process.stdout.write("mutated-and-hanging\\n");
setInterval(() => {}, 1000);
`,
      );
      const step1Marker = path.join(iso.dirs.root, "acc-cancel-mut-step1.flag");
      const step1Shim = createStep1MarkerShim(shimDir, "acc-cancel-mut-step1", step1Marker, { agy: true });

      const proc = spawnNodeAsync(
        ACCEPTANCE_RUNNER,
        ["--base", "base-ref", "--plan", planPath, "--cwd", repo, "--json"],
        {
          env: {
            ...iso.env,
            IGNIS_CLAUDE_CMD: mutatingHangingShim,
            IGNIS_AGY_CMD: step1Shim,
          },
        },
      );

      let runId = null;
      await waitUntil(
        "mutating acceptance reviewer running and file written",
        () => {
          if (!fs.existsSync(mutatedFlag)) return false;
          const rec = readOnlyRunRecord(dataDir);
          if (!rec || rec.state !== "running") return false;
          runId = rec.runId;
          return true;
        },
        15_000,
      );

      cancelReviewRun({ dataDir, runId });
      const exit = await proc.done;
      assert.equal(exit.status, 0, exit.stderr);
      const out = JSON.parse(exit.stdout);
      assert.equal(out.completed, false);
      assert.equal(out.blocked, true);
      assert.equal(out.cancelled, true);
      assert.equal(out.mutatedWorkingTree, true);
      assert.deepEqual(out.mutatedPaths, ["mutated-before-cancel.txt"]);
      assert.equal(fs.existsSync(step1Marker), false);
    });
  });
});

describe("review runners: a key of the environment that the review CLI would use", () => {
  const KEY = "made-up-key-0123456789";
  const NO_KEYS = { ANTHROPIC_AUTH_TOKEN: undefined, ANTHROPIC_API_KEY: undefined, CODEX_API_KEY: undefined };
  const STEPS = {
    claude: { provider: "claude", model: "opus", effort: "medium" },
    codex: { provider: "codex", model: "gpt-5.4", effort: null },
  };
  const CLIS = { claude: "IGNIS_CLAUDE_CMD", codex: "IGNIS_CODEX_CMD" };
  const VARIABLES = { claude: "ANTHROPIC_API_KEY", codex: "CODEX_API_KEY" };
  const ROLES = [
    ["plan", PLAN_RUNNER, runPlanReview],
    ["blind", BLIND_RUNNER, runBlindReview],
    ["acceptance", ACCEPTANCE_RUNNER, runAcceptanceReview],
  ];
  const argsOf = (role, { repo, planPath }) => [
    ...(role === "plan" ? [] : ["--base", "base-ref"]),
    ...(role === "blind" ? [] : ["--plan", planPath]),
    "--cwd",
    repo,
  ];

  function saveChain(dataDir, planOnly, ...fallbackChain) {
    const chain = { strategy: "chain", fallbackChain };
    writeOnboardingState(dataDir, { planReview: chain, reviewRouting: chain, ...(planOnly === undefined ? {} : { externalCli: { planOnly } }) });
  }

  function createKeyReportShim(shimDir, provider) {
    return writeShim(
      shimDir,
      `key-report-${provider}`,
      `${provider === "claude" ? REVIEW_TOOLS_READY : ""}for await (const _chunk of process.stdin) {}
const seen = Object.keys(process.env).filter((name) => /^(ANTHROPIC_(API_KEY|AUTH_TOKEN)|CODEX_API_KEY)$/i.test(name)).sort();
process.stdout.write("Seen: " + seen.join(" ") + ".\\nOK\\nStatus: PASS\\n");
`
    );
  }

  const seenIn = (output) => /^Seen: (.*)\.$/m.exec(output)[1].split(" ").filter(Boolean);

  for (const [role, runner, runSync] of ROLES) {
    for (const provider of ["claude", "codex"]) {
      it(`${role}: a ${provider} step names the variable in the result, the record and the panel, and never its value`, async () => {
        await withEnv(async (box) => {
          const { iso, dataDir, shimDir } = box;
          saveChain(dataDir, undefined, STEPS[provider]);
          const env = { ...iso.env, ANTHROPIC_API_KEY: KEY, CODEX_API_KEY: KEY, [CLIS[provider]]: createKeyReportShim(shimDir, provider) };
          const res = runNode(runner, [...argsOf(role, box), "--json"], { env, timeoutMs: 30_000 });
          assert.equal(res.status, 0, res.stderr);
          assert.equal(res.stderr, "");
          const out = JSON.parse(res.stdout);
          const { model } = STEPS[provider];
          assert.deepEqual(out.attempts, [{ provider, model, ok: true, reason: null, keyVariable: VARIABLES[provider] }]);
          assert.deepEqual(seenIn(out.output), ["ANTHROPIC_API_KEY", "CODEX_API_KEY"]);
          assert.equal(readOnlyRunRecord(dataDir).attempts[0].keyVariable, VARIABLES[provider]);
          const [card] = readReviewRunsSnapshot({ dataDir }).workers;
          assert.equal(card.keyVariable, VARIABLES[provider]);
          for (const text of [res.stdout, fs.readFileSync(listRunFiles(dataDir)[0], "utf8"), JSON.stringify(card)]) {
            assert.equal(text.includes(KEY), false);
          }
        });
      });

      it(`${role}: with planOnly a ${provider} step gets no variable of its own, and names none`, async () => {
        await withEnv(async (box) => {
          const { iso, dataDir, shimDir } = box;
          saveChain(dataDir, true, STEPS[provider]);
          const keys = { ANTHROPIC_AUTH_TOKEN: KEY, ANTHROPIC_API_KEY: KEY, CODEX_API_KEY: KEY };
          const env = { ...iso.env, ...keys, [CLIS[provider]]: createKeyReportShim(shimDir, provider) };
          const res = runNode(runner, argsOf(role, box), { env, timeoutMs: 30_000 });
          assert.equal(res.status, 0, res.stderr);
          assert.equal(res.stderr, "");
          const left = provider === "claude" ? ["CODEX_API_KEY"] : ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"];
          assert.deepEqual(seenIn(res.stdout), left);
          assert.equal("keyVariable" in readOnlyRunRecord(dataDir).attempts[0], false);
        });
      });
    }

    it(`${role}: the text output says it in one line on stderr, and says nothing without a variable`, async () => {
      await withEnv(async (box) => {
        const { iso, dataDir, shimDir } = box;
        const failing = writeShim(shimDir, "failing", "process.exitCode = 1;\n");
        saveChain(dataDir, false, STEPS.claude, { ...STEPS.claude, model: "sonnet" }, STEPS.codex);
        const run = (keys) =>
          runNode(runner, argsOf(role, box), {
            env: { ...iso.env, ...keys, IGNIS_CLAUDE_CMD: failing, IGNIS_CODEX_CMD: createKeyReportShim(shimDir, "codex") },
            timeoutMs: 30_000,
          });
        const notice = (provider, name) =>
          `${provider}: ${name} is set, so this review may be billed to that key instead of your plan. To use the plan only, turn on "Use my plan only" in the settings of the Ignis panel.\n`;
        const both = run({ ANTHROPIC_AUTH_TOKEN: KEY, CODEX_API_KEY: KEY });
        assert.equal(both.status, 0, both.stderr);
        assert.equal(both.stderr, notice("claude", "ANTHROPIC_AUTH_TOKEN") + notice("codex", "CODEX_API_KEY"));
        assert.match(both.stdout, /^Seen: .*\nOK\nStatus: PASS\n$/);
        const none = run({ ANTHROPIC_API_KEY: " ", OPENAI_API_KEY: KEY });
        assert.equal(none.stderr, "");
        assert.match(none.stdout, /Status: PASS\n$/);
      });
    });

    it(`${role}: the synchronous review does the same`, async () => {
      await withEnv(async (box) => {
        const { iso, dataDir, shimDir, repo, planPath } = box;
        const overrides = {
          ...NO_KEYS,
          IGNIS_BROKER_HOME: iso.dirs.brokerHome,
          IGNIS_BROKER_DATA: dataDir,
          ANTHROPIC_API_KEY: KEY,
          IGNIS_CLAUDE_CMD: createKeyReportShim(shimDir, "claude"),
        };
        const options = { cwd: repo, ...(role === "plan" ? {} : { base: "base-ref" }), ...(role === "blind" ? {} : { plan: planPath }) };
        for (const planOnly of [false, true]) {
          saveChain(dataDir, planOnly, STEPS.claude);
          const out = await withProcessEnv(overrides, () => runSync(options));
          assert.equal(out.verdict, "PASS", out.reason);
          assert.equal(out.attempts[0].keyVariable, planOnly ? undefined : "ANTHROPIC_API_KEY");
          assert.deepEqual(seenIn(out.output), planOnly ? [] : ["ANTHROPIC_API_KEY"]);
        }
      });
    });

    it(`${role}: with planOnly a claude that is signed out fails with its own message, and the chain goes on`, async () => {
      await withEnv(async (box) => {
        const { iso, dataDir, shimDir } = box;
        saveChain(dataDir, true, STEPS.claude, STEPS.codex);
        const signedOut = writeShim(
          shimDir,
          "signed-out",
          `if (process.env.ANTHROPIC_API_KEY) process.stdout.write("Status: PASS\\n");
else {
  process.stdout.write("Not logged in · Please run /login\\n");
  process.exitCode = 1;
}
`
        );
        const env = { ...iso.env, ANTHROPIC_API_KEY: KEY, IGNIS_CLAUDE_CMD: signedOut, IGNIS_CODEX_CMD: createKeyReportShim(shimDir, "codex") };
        const res = runNode(runner, [...argsOf(role, box), "--json"], { env, timeoutMs: 30_000 });
        assert.equal(res.status, 0, res.stderr);
        const out = JSON.parse(res.stdout);
        const reason = "claude exited with status 1: Not logged in · Please run /login";
        assert.deepEqual(out.attempts, [
          { provider: "claude", model: "opus", ok: false, reason },
          { provider: "codex", model: "gpt-5.4", ok: true, reason: null },
        ]);
        assert.equal(readOnlyRunRecord(dataDir).attempts[0].reason, reason);
      });
    });
  }

  for (const [role, runner] of ROLES.slice(1)) {
    it(`${role}: the smoke test names the variable, and leaves it out of the child with planOnly`, async () => {
      await withEnv(async ({ iso, dataDir, shimDir }) => {
        for (const provider of ["claude", "codex"]) {
          const env = { ...iso.env, [VARIABLES[provider]]: KEY, [CLIS[provider]]: createKeyReportShim(shimDir, provider) };
          const smoke = () => {
            const res = runNode(runner, ["--smoke-test", "--backend", provider], { env, timeoutMs: 30_000 });
            assert.equal(res.status, 0, res.stderr);
            assert.equal(res.stdout.includes(KEY), false);
            return JSON.parse(res.stdout);
          };
          saveChain(dataDir, false, STEPS[provider]);
          const used = smoke();
          assert.equal(used.keyVariable, VARIABLES[provider]);
          assert.deepEqual(seenIn(used.output), [VARIABLES[provider]]);
          saveChain(dataDir, true, STEPS[provider]);
          const planOnly = smoke();
          assert.equal("keyVariable" in planOnly, false);
          assert.deepEqual(seenIn(planOnly.output), []);
          fs.writeFileSync(path.join(dataDir, "onboarding.json"), "{ broken");
          assert.equal(smoke().keyVariable, VARIABLES[provider]);
        }
      });
    });
  }
});
