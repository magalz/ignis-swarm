import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { BROKER_VERSION } from "../scripts/broker/config.mjs";
import { nestedReposNote } from "../scripts/lib/git-changes.mjs";
import { PROVIDER_KEY_NAMES } from "../scripts/workers/providers/index.mjs";
import { listServer, mk } from "./helpers.mjs";
import { FAKE_CLAUDE, readRecord, writeConfig } from "./helpers/claude-setup.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const CLI_SCRIPT = path.join(REPO_ROOT, "scripts", "ignis-workers.mjs");
const NO_CLAUDE = "ignis-missing-claude";

function runCliSubprocess(args, { env = {}, cwd = REPO_ROOT } = {}) {
  return new Promise((resolve) => {
    const cleanEnv = { ...process.env, IGNIS_CLAUDE_CMD: NO_CLAUDE };
    delete cleanEnv.DEEPSEEK_API_KEY;
    delete cleanEnv.DEEPSEEK_BASE_URL;
    Object.assign(cleanEnv, env);
    execFile(
      process.execPath,
      [CLI_SCRIPT, ...args],
      { cwd, env: cleanEnv, timeout: 15_000, windowsHide: true, encoding: "utf8" },
      (err, stdout, stderr) => {
        resolve({
          code: err ? (typeof err.code === "number" ? err.code : 1) : 0,
          stdout: stdout ?? "",
          stderr: stderr ?? "",
        });
      }
    );
  });
}

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function startMockBrokerDaemon(handler) {
  const dir = makeTempDir("ignis-workers-cli-");
  const token = "test-daemon-token-1234567890abcdef";
  const requests = [];

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const auth = req.headers.authorization || "";
      if (auth !== `Bearer ${token}`) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }

      if (req.method === "GET" && req.url === "/health") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, version: BROKER_VERSION, pid: process.pid }));
        return;
      }

      const rawBody = Buffer.concat(chunks).toString("utf8");
      const body = rawBody ? JSON.parse(rawBody) : null;
      requests.push({ method: req.method, url: req.url, authorization: auth, body });

      const result = handler({ method: req.method, url: req.url, body });
      const status = result?.status ?? 200;
      const payload = result?.payload ?? { ok: true };
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(payload));
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  fs.writeFileSync(
    path.join(dir, "daemon.json"),
    JSON.stringify({ pid: process.pid, port, token, version: BROKER_VERSION }, null, 2),
    "utf8"
  );

  return {
    dir,
    port,
    token,
    requests,
    env: {
      IGNIS_BROKER_HOME: dir,
      IGNIS_BROKER_DATA: dir,
    },
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe("ignis-workers CLI — gateway subcommand", () => {
  it("prints JSON config with deepseekKeySet=true and models in --dry-run --json without leaking the key", async () => {
    const home = makeTempDir("ignis-workers-gw-");
    const secretKey = "sk-deepseek-super-secret-do-not-leak-987654";
    try {
      const res = await runCliSubprocess(["gateway", "--dry-run", "--json"], {
        env: {
          IGNIS_BROKER_HOME: home,
          IGNIS_BROKER_DATA: home,
          DEEPSEEK_API_KEY: secretKey,
        },
      });
      assert.equal(res.code, 0, `expected exit 0, stderr: ${res.stderr}`);
      assert.ok(!res.stdout.includes(secretKey), "stdout must never leak DEEPSEEK_API_KEY");
      assert.ok(!res.stderr.includes(secretKey), "stderr must never leak DEEPSEEK_API_KEY");
      const parsed = JSON.parse(res.stdout);
      assert.equal(parsed.deepseekKeySet, true);
      assert.equal(parsed.dryRun, true);
      assert.equal(parsed.host, "127.0.0.1");
      assert.equal(parsed.port, 0);
      assert.equal(parsed.upstreamBaseUrl, "https://api.deepseek.com");
      assert.ok(Array.isArray(parsed.models));
      assert.deepEqual(parsed.models, [
        { id: "deepseek-flash", contextWindow: 1_000_000, maxOutputTokens: 384_000 },
        { id: "deepseek-v4-pro", contextWindow: 1_000_000, maxOutputTokens: 384_000 },
      ]);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("loads DEEPSEEK_API_KEY from broker home .env in --dry-run mode without leaking it", async () => {
    const home = makeTempDir("ignis-workers-gw-dotenv-");
    const secretKey = "sk-dotenv-secret-value-abcdef";
    try {
      fs.writeFileSync(path.join(home, ".env"), `DEEPSEEK_API_KEY="${secretKey}"\n`, "utf8");
      const res = await runCliSubprocess(["gateway", "--dry-run"], {
        env: { IGNIS_BROKER_HOME: home, IGNIS_BROKER_DATA: home },
      });
      assert.equal(res.code, 0, `expected exit 0, stderr: ${res.stderr}`);
      assert.ok(!res.stdout.includes(secretKey), "stdout must never leak DEEPSEEK_API_KEY");
      assert.ok(!res.stderr.includes(secretKey), "stderr must never leak DEEPSEEK_API_KEY");
      assert.match(res.stdout, /deepseek-flash/);
      assert.match(res.stdout, /deepseek-v4-pro/);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("exits non-zero with a clear error when DEEPSEEK_API_KEY is missing", async () => {
    const home = makeTempDir("ignis-workers-gw-nokey-");
    try {
      const res = await runCliSubprocess(["gateway", "--dry-run", "--json"], {
        env: { IGNIS_BROKER_HOME: home, IGNIS_BROKER_DATA: home },
      });
      assert.notEqual(res.code, 0);
      assert.match(res.stderr, /DEEPSEEK_API_KEY/i);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("starts a live loopback DeepSeekGateway, prints AGY_LLM_GATEWAY_* exports without leaking DEEPSEEK_API_KEY, and serves /v1/models", async () => {
    const home = makeTempDir("ignis-workers-gw-live-");
    const secretKey = "sk-live-secret-never-print-xyz123";
    const env = { ...process.env, IGNIS_BROKER_HOME: home, IGNIS_BROKER_DATA: home, DEEPSEEK_API_KEY: secretKey };
    delete env.DEEPSEEK_BASE_URL;

    const child = spawn(process.execPath, [CLI_SCRIPT, "gateway"], {
      cwd: REPO_ROOT,
      env,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    try {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`gateway startup timed out; stdout=${stdout} stderr=${stderr}`)), 10_000);
        child.stdout.on("data", (chunk) => {
          stdout += chunk.toString("utf8");
          if (stdout.includes("AGY_LLM_GATEWAY_WIRE_PROTOCOL")) {
            clearTimeout(timer);
            resolve();
          }
        });
        child.stderr.on("data", (chunk) => {
          stderr += chunk.toString("utf8");
        });
        child.once("exit", (code) => {
          clearTimeout(timer);
          reject(new Error(`gateway exited early with code ${code}; stderr=${stderr}`));
        });
      });

      assert.ok(!stdout.includes(secretKey), "live stdout must never leak DEEPSEEK_API_KEY");
      assert.ok(!stderr.includes(secretKey), "live stderr must never leak DEEPSEEK_API_KEY");

      const urlMatch = stdout.match(/AGY_LLM_GATEWAY_URL="?([^"\r\n]+)"?/);
      const tokenMatch = stdout.match(/AGY_LLM_GATEWAY_API_KEY="?([^"\r\n]+)"?/);
      const protoMatch = stdout.match(/AGY_LLM_GATEWAY_WIRE_PROTOCOL="?([^"\r\n]+)"?/);
      assert.ok(urlMatch, `missing AGY_LLM_GATEWAY_URL in stdout:\n${stdout}`);
      assert.ok(tokenMatch, `missing AGY_LLM_GATEWAY_API_KEY in stdout:\n${stdout}`);
      assert.equal(protoMatch?.[1], "openai");

      const resp = await fetch(`${urlMatch[1]}/v1/models`, {
        headers: { Authorization: `Bearer ${tokenMatch[1]}` },
      });
      assert.equal(resp.status, 200);
      const body = await resp.json();
      assert.deepEqual(
        body.data.map((m) => m.id),
        ["deepseek-flash", "deepseek-v4-pro"]
      );
    } finally {
      child.kill();
      await new Promise((resolve) => child.once("exit", resolve));
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("emits JSON startup info in live gateway --json mode without leaking DEEPSEEK_API_KEY", async () => {
    const home = makeTempDir("ignis-workers-gw-live-json-");
    const secretKey = "sk-live-json-secret-never-print-456";
    const env = { ...process.env, IGNIS_BROKER_HOME: home, IGNIS_BROKER_DATA: home, DEEPSEEK_API_KEY: secretKey };
    delete env.DEEPSEEK_BASE_URL;

    const child = spawn(process.execPath, [CLI_SCRIPT, "gateway", "--port", "0", "--json"], {
      cwd: REPO_ROOT,
      env,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    try {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`gateway --json timed out; stdout=${stdout} stderr=${stderr}`)), 10_000);
        child.stdout.on("data", (chunk) => {
          stdout += chunk.toString("utf8");
          if (stdout.includes("\n")) {
            clearTimeout(timer);
            resolve();
          }
        });
        child.stderr.on("data", (chunk) => {
          stderr += chunk.toString("utf8");
        });
        child.once("exit", (code) => {
          clearTimeout(timer);
          reject(new Error(`gateway --json exited early with code ${code}; stderr=${stderr}`));
        });
      });

      assert.ok(!stdout.includes(secretKey), "live JSON stdout must never leak DEEPSEEK_API_KEY");
      assert.ok(!stderr.includes(secretKey), "live JSON stderr must never leak DEEPSEEK_API_KEY");
      const info = JSON.parse(stdout.trim());
      assert.equal(info.running, true);
      assert.equal(info.deepseekKeySet, true);
      assert.equal(info.env.AGY_LLM_GATEWAY_WIRE_PROTOCOL, "openai");
      assert.ok(info.env.AGY_LLM_GATEWAY_URL.startsWith("http://127.0.0.1:"));
      assert.ok(info.env.AGY_LLM_GATEWAY_API_KEY.length >= 32);
    } finally {
      child.kill();
      await new Promise((resolve) => child.once("exit", resolve));
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("binds live gateway to explicit --port <N> and serves /v1/models on port N", async () => {
    const probe = http.createServer();
    await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const freePort = probe.address().port;
    await new Promise((resolve) => probe.close(resolve));

    const home = makeTempDir("ignis-workers-gw-explicit-port-");
    const secretKey = "sk-live-explicit-port-secret-789";
    const env = { ...process.env, IGNIS_BROKER_HOME: home, IGNIS_BROKER_DATA: home, DEEPSEEK_API_KEY: secretKey };
    delete env.DEEPSEEK_BASE_URL;

    const child = spawn(process.execPath, [CLI_SCRIPT, "gateway", "--port", String(freePort), "--json"], {
      cwd: REPO_ROOT,
      env,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    try {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error(`gateway --port ${freePort} --json timed out; stdout=${stdout} stderr=${stderr}`)),
          10_000
        );
        child.stdout.on("data", (chunk) => {
          stdout += chunk.toString("utf8");
          if (stdout.includes("\n")) {
            clearTimeout(timer);
            resolve();
          }
        });
        child.stderr.on("data", (chunk) => {
          stderr += chunk.toString("utf8");
        });
        child.once("exit", (code) => {
          clearTimeout(timer);
          reject(new Error(`gateway --port ${freePort} exited early with code ${code}; stderr=${stderr}`));
        });
      });

      const info = JSON.parse(stdout.trim());
      assert.equal(info.port, freePort);
      assert.equal(info.url, `http://127.0.0.1:${freePort}`);
      assert.equal(info.env.AGY_LLM_GATEWAY_URL, `http://127.0.0.1:${freePort}`);

      const resp = await fetch(`http://127.0.0.1:${freePort}/v1/models`, {
        headers: { Authorization: `Bearer ${info.env.AGY_LLM_GATEWAY_API_KEY}` },
      });
      assert.equal(resp.status, 200);
    } finally {
      try {
        if (child.exitCode === null && child.signalCode === null) {
          const exitPromise = new Promise((resolve) => child.once("exit", resolve));
          child.kill();
          await exitPromise;
        }
      } finally {
        fs.rmSync(home, { recursive: true, force: true });
      }
    }
  });
});

describe("ignis-workers CLI — daemon subcommands", () => {
  it("says in the text of stop that the worktree was not removed, and why", async () => {
    const worktreeError = "The worktree at /data/worktrees/w1 could not be removed.";
    const daemon = await startMockBrokerDaemon(({ body }) => ({
      payload: { id: body.id, state: "stopped", worktreeRemoved: false, worktreeError },
    }));
    try {
      const res = await runCliSubprocess(["stop", "--id", "w1", "--remove-worktree"], { env: daemon.env });
      assert.equal(res.code, 0, res.stderr);
      assert.match(res.stdout, /stopped w1.*worktree not removed/);
      assert.ok(res.stdout.includes(worktreeError), res.stdout);
    } finally {
      await daemon.close();
    }
  });

  it("names in the text of an apply and a check what was left out, and changes nothing when nothing was", async () => {
    const leftOut = {
      submodulesNotApplied: ["libs/\u202eone", ...Array.from({ length: 21 }, (_, i) => `sub-${i}`)],
      nestedRepos: ["deep/own repo", "two\nlines"],
    };
    const daemon = await startMockBrokerDaemon(({ body }) => ({
      payload: { ok: true, mode: body.mode, baseDrifted: false, files: [], ...(body.id === "w-left" ? leftOut : {}) },
    }));
    try {
      for (const [mode, status] of [["apply", "applied"], ["check", "clean"]]) {
        const run = async (id) => {
          const res = await runCliSubprocess(["diff", "--id", id, "--mode", mode], { env: daemon.env });
          assert.equal(res.code, 0, res.stderr);
          return res.stdout.trimEnd().split("\n");
        };
        assert.deepEqual(await run("w-all"), [`diff w-all (${mode}): ${status}`]);

        const [first, submodules, repos, ...rest] = await run("w-left");
        assert.equal(first, `diff w-left (${mode}): ${status}`);
        assert.match(submodules, /^Not applied, .*submodule.*: "libs\/\\u202eone", "sub-0", .*"sub-18" and 2 more\.$/);
        assert.match(repos, /not in the diff.*: "deep\/own repo", "two\\nlines"\.$/);
        assert.deepEqual(rest, []);
      }
    } finally {
      await daemon.close();
    }
  });

  it("names the nested repositories in the text of a status with its diff, before the patch", async () => {
    const [stat, patch] = [" a.txt | 1 +", "diff --git a/a.txt b/a.txt\n+x"];
    const nestedRepos = ["own"];
    const note = nestedReposNote(nestedRepos);
    const answers = {
      "w-both": [{ stat, patch, nestedRepos }, [stat, note, patch]],
      "w-only": [{ stat: "", patch: "", nestedRepos }, [note]],
      "w-none": [{ stat, patch }, [stat, patch]],
      "w-shared": [null, []],
    };
    const daemon = await startMockBrokerDaemon(({ body }) => ({ payload: { id: body.id, state: "waiting", diff: answers[body.id][0] } }));
    try {
      for (const [id, [, lines]] of Object.entries(answers)) {
        const res = await runCliSubprocess(["status", "--id", id, "--diff"], { env: daemon.env });
        const [worker, ...rest] = res.stdout.trimEnd().split("\n");
        assert.ok(worker.includes(id), worker);
        assert.deepEqual([res.code, rest.join("\n")], [0, lines.join("\n")], res.stderr);
      }
    } finally {
      await daemon.close();
    }
  });

  it("names the nested repositories in the text of a diff before its patch", async () => {
    const [stat, patch] = [" a.txt | 1 +", "diff --git a/a.txt b/a.txt\n+x"];
    const nestedRepos = ["own"];
    const note = nestedReposNote(nestedRepos);
    const answers = {
      "w-both": [{ stat, patch, nestedRepos }, `${stat}\n${note}\n${patch}\n`],
      "w-only": [{ stat: "", patch: "", nestedRepos }, `diff w-only (diff): ok\n${note}\n`],
      "w-none": [{ stat, patch }, `${stat}\n${patch}\n`],
      "w-empty": [{ stat: "", patch: "" }, "diff w-empty (diff): ok\n"],
    };
    const daemon = await startMockBrokerDaemon(({ body }) => ({ payload: { ok: true, mode: body.mode, files: [], ...answers[body.id][0] } }));
    try {
      for (const [id, [, text]] of Object.entries(answers)) {
        const res = await runCliSubprocess(["diff", "--id", id], { env: daemon.env });
        assert.deepEqual([res.code, res.stdout], [0, text], res.stderr);
      }
    } finally {
      await daemon.close();
    }
  });

  for (const [label, cost, shown] of [
    ["the estimate when every request had usage", { estimatedCostUsd: 0.0012, costIncomplete: false }, " (~$0.0012)"],
    ["at least the known part when a request had no usage", { estimatedCostUsd: 0.0012, costIncomplete: true }, " (at least $0.0012)"],
    ["no cost when the price is unknown and a request had no usage", { estimatedCostUsd: null, costIncomplete: true }, ""],
  ]) {
    it(`shows with the tokens of a worker ${label}`, async () => {
      const usage = { totalTokens: 1500, ...cost };
      const daemon = await startMockBrokerDaemon(() => ({ payload: { workers: [{ id: "w1", model: "m", state: "waiting", usage }] } }));
      try {
        const res = await runCliSubprocess(["status"], { env: daemon.env });
        assert.deepEqual([res.code, res.stdout.trim()], [0, `w1 state=waiting model=m tokens=1500${shown}`], res.stderr);
      } finally {
        await daemon.close();
      }
    });
  }

  for (const [label, worker, shown] of [
    ["on a plan with a name", { planLabel: "OpenCode Go", planQuota: null }, "tokens=1500 (on your OpenCode Go plan)"],
    ["without a quota yet", { planQuota: null }, "tokens=1500 (included in your plan)"],
    ["with an empty quota", { planQuota: { windows: [], extraUsage: false } }, "tokens=1500 (included in your plan)"],
    [
      "with its limits",
      {
        planQuota: {
          windows: [
            { name: "five_hour", used: 0.426, resetsAt: "2027-01-15T08:00:00.000Z" },
            { name: "seven_day", used: 0.1, resetsAt: null },
            { name: "seven_day_large", used: 1, resetsAt: null },
          ],
          extraUsage: false,
        },
      },
      'tokens=1500 (included in your plan) plan="5-hour limit 43%, weekly limit 10%, seven day large 100%"',
    ],
    [
      "that uses extra usage, before an error",
      { planQuota: { windows: [{ name: "five_hour", used: 1, resetsAt: null }], extraUsage: true }, lastError: "it broke" },
      'tokens=1500 (included in your plan) plan="5-hour limit 100%" extra-usage=in-use error=it broke',
    ],
    [
      "whose limit has a name that looks like more of the line, and a negative use",
      {
        planQuota: {
          windows: [{ name: 'a"_error=x\u001b[31m\nw2 state=done', used: -0.2, resetsAt: null }],
          extraUsage: false,
        },
      },
      'tokens=1500 (included in your plan) plan="a error x 31m w2 state done 0%"',
    ],
    [
      "that has an amount by mistake",
      { planQuota: null, usage: { totalTokens: 1500, estimatedCostUsd: 0.5, costIncomplete: true } },
      "tokens=1500 (included in your plan)",
    ],
  ]) {
    it(`never shows an amount for a plan worker ${label}`, async () => {
      const usage = { totalTokens: 1500, estimatedCostUsd: null, costIncomplete: false };
      const plan = { id: "w1", model: "m", state: "waiting", billing: "plan", usage, ...worker };
      const daemon = await startMockBrokerDaemon(() => ({ payload: { workers: [plan] } }));
      try {
        const res = await runCliSubprocess(["status"], { env: daemon.env });
        assert.deepEqual([res.code, res.stdout.trim()], [0, `w1 state=waiting model=m ${shown}`], res.stderr);
      } finally {
        await daemon.close();
      }
    });
  }

  it("does not change the line of a worker with a key", async () => {
    const usage = { totalTokens: 1500, estimatedCostUsd: 0.0012, costIncomplete: false };
    const worker = { id: "w1", model: "m", state: "waiting", billing: "key", planQuota: null, usage };
    const daemon = await startMockBrokerDaemon(() => ({ payload: { workers: [worker] } }));
    try {
      const res = await runCliSubprocess(["status"], { env: daemon.env });
      assert.deepEqual([res.code, res.stdout.trim()], [0, "w1 state=waiting model=m tokens=1500 (~$0.0012)"], res.stderr);
    } finally {
      await daemon.close();
    }
  });

  it("shows the tokens of a worker without a cost when the cost is unknown", async () => {
    const usage = { totalTokens: 1500, estimatedCostUsd: null };
    const daemon = await startMockBrokerDaemon(() => ({ payload: { workers: [{ id: "w1", model: "new-model", state: "waiting", usage }] } }));
    try {
      const res = await runCliSubprocess(["status"], { env: daemon.env });
      assert.deepEqual([res.code, res.stdout.trim()], [0, "w1 state=waiting model=new-model tokens=1500"], res.stderr);
    } finally {
      await daemon.close();
    }
  });

  it("routes status, spawn, send, cancel, diff, and stop to /v1/workers/* with Bearer auth and exact JSON bodies", async () => {
    const daemon = await startMockBrokerDaemon(({ url, body }) => {
      if (url === "/v1/workers/status") {
        return {
          payload: {
            gateway: { running: true, requests: 2, reasoningCacheHits: 1, reasoningCacheMisses: 0 },
            workers: [
              {
                id: body.id || "w1",
                model: "deepseek-v4-pro",
                state: "waiting",
                isolation: "worktree",
                permissionMode: "accept-edits",
                turns: 1,
                filesChanged: 2,
                usage: { totalTokens: 1500, estimatedCostUsd: 0.0012 },
                worktreeError: "still in use",
              },
            ],
            ...(body.includeDiff ? { diff: { stat: "1 file changed", patch: "+hello\n" } } : {}),
          },
        };
      }
      if (url === "/v1/workers/spawn") {
        return {
          payload: {
            id: body.id,
            model: body.model,
            state: body.wait ? "waiting" : "working",
            isolation: body.isolation,
            permissionMode: body.permissionMode,
            cwd: body.cwd,
          },
        };
      }
      if (url === "/v1/workers/send") {
        return {
          payload: { id: body.id, state: body.wait ? "waiting" : "working", turns: 2 },
        };
      }
      if (url === "/v1/workers/cancel") {
        return { payload: { id: body.id, cancelled: true, state: "waiting" } };
      }
      if (url === "/v1/workers/diff") {
        if (body.mode === "diff") {
          return {
            payload: {
              ok: true,
              mode: "diff",
              files: [{ path: "scripts/ignis-workers.mjs", status: "M" }],
              stat: " scripts/ignis-workers.mjs | 10 ++++++++++\n 1 file changed, 10 insertions(+)",
              patch: "diff --git a/a b/a\n+ok\n",
              truncated: false,
              bytes: 25,
            },
          };
        }
        return {
          payload: {
            ok: true,
            mode: body.mode,
            baseDrifted: false,
            files: [{ path: "scripts/ignis-workers.mjs", status: "M" }],
          },
        };
      }
      if (url === "/v1/workers/stop") {
        return {
          payload: { id: body.id, stopped: true, worktreeRemoved: Boolean(body.removeWorktree) },
        };
      }
      return { status: 404, payload: { error: "not found" } };
    });

    try {
      const targetCwd = path.resolve(REPO_ROOT);

      const spawnRes = await runCliSubprocess(
        [
          "spawn",
          "--id",
          "worker-1",
          "--task",
          "Implement feature X",
          "--model",
          "maker/any:free",
          "--provider",
          "openrouter",
          "--effort",
          "low",
          "--cwd",
          targetCwd,
          "--isolation",
          "worktree",
          "--permission-mode",
          "sandbox",
          "--no-sandbox",
          "--wait",
          "--json",
        ],
        { env: daemon.env }
      );
      assert.equal(spawnRes.code, 0, spawnRes.stderr);
      const spawnJson = JSON.parse(spawnRes.stdout);
      assert.equal(spawnJson.id, "worker-1");
      assert.equal(daemon.requests.at(-1).url, "/v1/workers/spawn");
      assert.deepEqual(daemon.requests.at(-1).body, {
        id: "worker-1",
        task: "Implement feature X",
        provider: "openrouter",
        model: "maker/any:free",
        effort: "low",
        cwd: targetCwd,
        isolation: "worktree",
        permissionMode: "sandbox",
        sandbox: false,
        wait: true,
      });

      const statusRes = await runCliSubprocess(["status", "--id", "worker-1", "--diff", "--json"], {
        env: daemon.env,
      });
      assert.equal(statusRes.code, 0, statusRes.stderr);
      const statusJson = JSON.parse(statusRes.stdout);
      assert.equal(statusJson.workers[0].id, "worker-1");
      assert.equal(daemon.requests.at(-1).url, "/v1/workers/status");
      assert.deepEqual(daemon.requests.at(-1).body, { id: "worker-1", includeDiff: true });

      const statusHuman = await runCliSubprocess(["status"], { env: daemon.env });
      assert.equal(statusHuman.code, 0, statusHuman.stderr);
      assert.match(statusHuman.stdout, /w1/);
      assert.match(statusHuman.stdout, /waiting/);
      assert.match(statusHuman.stdout, /worktree not removed: still in use/);
      assert.deepEqual(daemon.requests.at(-1).body, {});

      const sendRes = await runCliSubprocess(
        ["send", "--id", "worker-1", "--message", "Add unit tests", "--wait", "--json"],
        { env: daemon.env }
      );
      assert.equal(sendRes.code, 0, sendRes.stderr);
      assert.equal(JSON.parse(sendRes.stdout).turns, 2);
      assert.equal(daemon.requests.at(-1).url, "/v1/workers/send");
      assert.deepEqual(daemon.requests.at(-1).body, {
        id: "worker-1",
        message: "Add unit tests",
        wait: true,
      });

      const cancelRes = await runCliSubprocess(["cancel", "--id", "worker-1", "--json"], {
        env: daemon.env,
      });
      assert.equal(cancelRes.code, 0, cancelRes.stderr);
      assert.equal(JSON.parse(cancelRes.stdout).cancelled, true);
      assert.equal(daemon.requests.at(-1).url, "/v1/workers/cancel");
      assert.deepEqual(daemon.requests.at(-1).body, { id: "worker-1" });

      const diffCheckRes = await runCliSubprocess(["diff", "--id", "worker-1", "--mode", "check", "--json"], {
        env: daemon.env,
      });
      assert.equal(diffCheckRes.code, 0, diffCheckRes.stderr);
      assert.equal(JSON.parse(diffCheckRes.stdout).mode, "check");
      assert.equal(daemon.requests.at(-1).url, "/v1/workers/diff");
      assert.deepEqual(daemon.requests.at(-1).body, { id: "worker-1", mode: "check" });

      const diffHumanRes = await runCliSubprocess(["diff", "--id", "worker-1"], { env: daemon.env });
      assert.equal(diffHumanRes.code, 0, diffHumanRes.stderr);
      assert.match(diffHumanRes.stdout, /1 file changed/);
      assert.deepEqual(daemon.requests.at(-1).body, { id: "worker-1", mode: "diff" });

      const stopRes = await runCliSubprocess(["stop", "--id", "worker-1", "--remove-worktree", "--json"], {
        env: daemon.env,
      });
      assert.equal(stopRes.code, 0, stopRes.stderr);
      assert.equal(JSON.parse(stopRes.stdout).worktreeRemoved, true);
      assert.equal(daemon.requests.at(-1).url, "/v1/workers/stop");
      assert.deepEqual(daemon.requests.at(-1).body, { id: "worker-1", removeWorktree: true });

      const stopHumanRes = await runCliSubprocess(["stop", "--id", "worker-1"], { env: daemon.env });
      assert.equal(stopHumanRes.code, 0, stopHumanRes.stderr);
      assert.match(stopHumanRes.stdout, /worker-1/);
      assert.deepEqual(daemon.requests.at(-1).body, { id: "worker-1", removeWorktree: false });

      const spawnDefaultRes = await runCliSubprocess(["spawn", "--id=w2", "--task", "Default opts"], {
        env: daemon.env,
      });
      assert.equal(spawnDefaultRes.code, 0, spawnDefaultRes.stderr);
      assert.match(spawnDefaultRes.stdout, /spawned w2/);
      assert.deepEqual(daemon.requests.at(-1).body, {
        id: "w2",
        task: "Default opts",
        cwd: targetCwd,
        isolation: "worktree",
        permissionMode: "accept-edits",
        wait: false,
      });

      const spawnSandboxRes = await runCliSubprocess(["spawn", "--id=w3", "--task", "Sandbox on", "--no-sandbox=false"], {
        env: daemon.env,
      });
      assert.equal(spawnSandboxRes.code, 0, spawnSandboxRes.stderr);
      assert.equal(daemon.requests.at(-1).body.sandbox, true);

      const sendHumanRes = await runCliSubprocess(["send", "--id=w2", "--message", "Ping"], {
        env: daemon.env,
      });
      assert.equal(sendHumanRes.code, 0, sendHumanRes.stderr);
      assert.match(sendHumanRes.stdout, /sent to w2/);
      assert.deepEqual(daemon.requests.at(-1).body, { id: "w2", message: "Ping", wait: false });

      const cancelHumanRes = await runCliSubprocess(["cancel", "--id=w2"], { env: daemon.env });
      assert.equal(cancelHumanRes.code, 0, cancelHumanRes.stderr);
      assert.match(cancelHumanRes.stdout, /cancelled w2/);

      const diffApplyRes = await runCliSubprocess(["diff", "--id=w2", "--mode=apply"], {
        env: daemon.env,
      });
      assert.equal(diffApplyRes.code, 0, diffApplyRes.stderr);
      assert.match(diffApplyRes.stdout, /applied/);
      assert.doesNotMatch(diffApplyRes.stdout, /:\s*ok\b/);
      assert.deepEqual(daemon.requests.at(-1).body, { id: "w2", mode: "apply" });

      const diffCheckHumanRes = await runCliSubprocess(["diff", "--id=w2", "--mode=check"], {
        env: daemon.env,
      });
      assert.equal(diffCheckHumanRes.code, 0, diffCheckHumanRes.stderr);
      assert.match(diffCheckHumanRes.stdout, /clean/);
      assert.deepEqual(daemon.requests.at(-1).body, { id: "w2", mode: "check" });
    } finally {
      await daemon.close();
    }
  });

  it("refuses a malformed model or effort and an unknown provider in spawn, and sends nothing to the daemon", async () => {
    const daemon = await startMockBrokerDaemon(() => ({ payload: { ok: true } }));
    try {
      for (const [flag, value, pattern] of [
        ["--model", "a b", /Invalid worker model/],
        ["--effort", "a b", /Invalid effort/],
        ["--provider", "nobody", /nknown provider.*deepseek, openrouter, opencode, commandcode, anthropic/],
      ]) {
        const res = await runCliSubprocess(["spawn", "--id", "w1", "--task", "x", flag, value], {
          env: daemon.env,
        });
        assert.equal(res.code, 1);
        assert.match(res.stderr, pattern);
      }
      assert.deepEqual(daemon.requests, []);
    } finally {
      await daemon.close();
    }
  });

  it("exits non-zero with conflict details when /v1/workers/diff returns ok: false", async () => {
    const daemon = await startMockBrokerDaemon(({ url, body }) => {
      if (url === "/v1/workers/diff") {
        return {
          payload: {
            ok: false,
            mode: body.mode,
            baseDrifted: false,
            error: "patch does not apply",
          },
        };
      }
      return { status: 404, payload: { error: "not found" } };
    });

    try {
      const humanRes = await runCliSubprocess(["diff", "--id", "worker-1", "--mode", "check"], {
        env: daemon.env,
      });
      assert.notEqual(humanRes.code, 0, "expected non-zero exit code on diff conflict");
      assert.match(humanRes.stderr, /diff worker-1 \(check\): conflicts/);
      assert.match(humanRes.stderr, /patch does not apply/);

      const jsonRes = await runCliSubprocess(["diff", "--id", "worker-1", "--mode", "check", "--json"], {
        env: daemon.env,
      });
      assert.notEqual(jsonRes.code, 0, "expected non-zero exit code on diff conflict in --json mode");
      const parsed = JSON.parse(jsonRes.stdout);
      assert.equal(parsed.ok, false);
      assert.equal(parsed.mode, "check");
      assert.equal(parsed.error, "patch does not apply");
    } finally {
      await daemon.close();
    }
  });

  it("propagates daemon HTTP errors with non-zero exit code and renders empty status cleanly", async () => {
    const daemon = await startMockBrokerDaemon(({ url }) => {
      if (url === "/v1/workers/status") {
        return { payload: { workers: [] } };
      }
      return { status: 400, payload: { error: "worker not found" } };
    });

    try {
      const emptyStatus = await runCliSubprocess(["status"], { env: daemon.env });
      assert.equal(emptyStatus.code, 0, emptyStatus.stderr);
      assert.match(emptyStatus.stdout, /No active workers/);

      const errRes = await runCliSubprocess(["cancel", "--id", "missing-1"], { env: daemon.env });
      assert.notEqual(errRes.code, 0);
      assert.match(errRes.stderr, /HTTP 400/);
    } finally {
      await daemon.close();
    }
  });

  it("ends a cancel without a turn with exit code 1 and the reason, also with --json", async () => {
    const reason = 'Worker "w1" has no turn to cancel in state "waiting"';
    const daemon = await startMockBrokerDaemon(() => ({ status: 409, payload: { error: reason } }));
    try {
      for (const extra of [[], ["--json"]]) {
        const res = await runCliSubprocess(["cancel", "--id", "w1", ...extra], { env: daemon.env });
        assert.equal(res.code, 1);
        assert.equal(res.stdout, "");
        assert.equal(res.stderr.trim(), `error: HTTP 409: ${JSON.stringify({ error: reason })}`);
      }
      const help = await runCliSubprocess(["--help"]);
      assert.match(help.stdout, /cancel .*fails when no turn is running/);
    } finally {
      await daemon.close();
    }
  });

  it("validates arguments before contacting the daemon and prints help", async () => {
    const helpRes = await runCliSubprocess(["--help"]);
    assert.equal(helpRes.code, 0, helpRes.stderr);
    assert.match(helpRes.stdout, /ignis-workers/);
    assert.match(helpRes.stdout, /gateway/);

    for (const invalidPort of ["-1", "65536", "1.5", "abc"]) {
      const badPort = await runCliSubprocess(["gateway", "--dry-run", "--port", invalidPort], {
        env: { DEEPSEEK_API_KEY: "sk-test-port-validation" },
      });
      assert.notEqual(badPort.code, 0, `expected non-zero exit for --port ${invalidPort}`);
      assert.match(badPort.stderr, /Invalid port/i);
    }

    const badId = await runCliSubprocess(["cancel", "--id", "INVALID ID!"]);
    assert.notEqual(badId.code, 0);
    assert.match(badId.stderr, /Invalid worker ID/i);

    const badModel = await runCliSubprocess(["spawn", "--id", "w1", "--task", "hi", "--model", "gpt 4o"]);
    assert.notEqual(badModel.code, 0);
    assert.match(badModel.stderr, /Invalid worker model/i);

    const badCombo = await runCliSubprocess([
      "spawn",
      "--id",
      "w1",
      "--task",
      "hi",
      "--permission-mode",
      "full",
      "--isolation",
      "shared",
    ]);
    assert.notEqual(badCombo.code, 0);
    assert.match(badCombo.stderr, /full.*shared/i);

    const badDiffMode = await runCliSubprocess(["diff", "--id", "w1", "--mode", "bogus"]);
    assert.notEqual(badDiffMode.code, 0);
    assert.match(badDiffMode.stderr, /Invalid diff mode/i);

    const unknownCmd = await runCliSubprocess(["nope"]);
    assert.notEqual(unknownCmd.code, 0);
    assert.match(unknownCmd.stderr, /unknown command/i);
  });
});

describe("ignis-workers CLI — models subcommand", () => {
  const withoutKeys = Object.fromEntries(PROVIDER_KEY_NAMES.map((name) => [name, ""]));

  it("shows the models of a provider with a key, and the built-in ones when the list cannot be read", async (t) => {
    const home = mk(t, "ignis-workers-models-");
    const live = { id: "deepseek-new", context_window: 1000, max_output_tokens: 200, effort: { supported_levels: ["low"] } };
    let answer = { json: { data: [live] } };
    const server = await listServer(t, () => answer);
    const env = {
      ...withoutKeys,
      IGNIS_BROKER_HOME: home,
      IGNIS_BROKER_DATA: home,
      DEEPSEEK_API_KEY: "sk-models-secret",
      DEEPSEEK_BASE_URL: server.url,
    };

    const human = await runCliSubprocess(["models"], { env });
    assert.equal(human.code, 0, human.stderr);
    assert.match(human.stdout, /DeepSeek \(deepseek\)[^]*deepseek-new.*1000.*200.*low.*no estimate/);
    assert.equal(server.requests[0].authorization, "Bearer sk-models-secret");

    answer = { status: 500 };
    const res = await runCliSubprocess(["models", "--provider", "deepseek", "--json"], { env });
    assert.equal(res.code, 0, res.stderr);
    const [entry, ...others] = JSON.parse(res.stdout).providers;
    assert.deepEqual([others, entry.id, entry.source], [[], "deepseek", "builtin"]);
    assert.match(entry.error, /HTTP 500/);
    assert.deepEqual(
      entry.models.map(({ id, contextWindow, maxOutputTokens }) => ({ id, contextWindow, maxOutputTokens })),
      [
        { id: "deepseek-flash", contextWindow: 1_000_000, maxOutputTokens: 384_000 },
        { id: "deepseek-v4-pro", contextWindow: 1_000_000, maxOutputTokens: 384_000 },
      ],
    );
    assert.ok(!`${human.stdout}${res.stdout}`.includes("sk-models-secret"));
  });

  it("says how to save a key when there is none, and refuses an unknown provider", async (t) => {
    const home = mk(t, "ignis-workers-models-");
    const env = { ...withoutKeys, IGNIS_BROKER_HOME: home, IGNIS_BROKER_DATA: home };
    for (const [args, pattern] of [
      [[], /node ".*ignis-workers\.mjs" key set <provider>/],
      [["--provider", "openrouter"], /node ".*ignis-workers\.mjs" key set openrouter/],
      [["--provider", "nobody"], /nknown provider/],
    ]) {
      const res = await runCliSubprocess(["models", ...args], { env });
      assert.equal(res.code, 1);
      assert.match(res.stderr, pattern);
    }
    const help = await runCliSubprocess(["--help"]);
    assert.match(help.stdout, /models +\[--provider <provider>\] \[--json\]/);
    assert.match(help.stdout, /spawn .*\[--provider <provider>\].*\[--effort <level>\]/);
  });
});

describe("ignis-workers CLI — models of Claude Code", () => {
  const PLAN_MODELS = [
    { value: "fast", resolvedModel: "model-fast", displayName: "Fast", description: "Fast model", supportedEffortLevels: ["low", "high"] },
    { value: "paid", resolvedModel: "model-paid", displayName: "Paid", description: "Paid model needs usage credits" },
  ];
  const PLAN_TEXT = [
    "Claude Code (your plan) (claude-code): 2 models",
    "  model-fast: effort low, high; included in your plan",
    "  model-paid: no known effort levels; included in your plan; needs usage credits",
  ];
  const SIGNED_OUT = { account: { tokenSource: "none", apiProvider: "firstParty" } };
  const SIGN_IN = "Claude Code is not signed in. Run `claude` in a terminal and sign in.";

  function setup(t, config) {
    const home = mk(t, "ignis-workers-plan-");
    const bin = mk(t, "ignis-workers-claude-");
    const script = path.join(bin, "claude.mjs");
    fs.copyFileSync(FAKE_CLAUDE, script);
    writeConfig(bin, { models: PLAN_MODELS, ...config });
    const noKeys = Object.fromEntries(PROVIDER_KEY_NAMES.map((name) => [name, ""]));
    const env = { ...noKeys, IGNIS_BROKER_HOME: home, IGNIS_BROKER_DATA: home, IGNIS_CLAUDE_CMD: script };
    const models = async (args = [], more = {}) => {
      const { code, stdout, stderr } = await runCliSubprocess(["models", ...args], { env: { ...env, ...more } });
      return { code, stderr: stderr.trim(), lines: stdout.trimEnd().split("\n") };
    };
    return { bin, models };
  }

  async function withDeepSeek(t) {
    const server = await listServer(t, () => ({ json: { data: [{ id: "deepseek-new" }] } }));
    return { DEEPSEEK_API_KEY: "sk-models-secret", DEEPSEEK_BASE_URL: server.url };
  }

  it("prints them with the words of the plan, with and without the provider, and sends no message", async (t) => {
    const { bin, models } = setup(t);
    for (const args of [["--provider", "claude-code"], []]) {
      assert.deepEqual(await models(args), { code: 0, stderr: "", lines: PLAN_TEXT });
      assert.equal(readRecord(bin).stdin.length, 1, "only the handshake");
    }
  });

  it("gives them after the models of the providers with a key, also as JSON", async (t) => {
    const { models } = setup(t);
    const res = await models(["--json"], await withDeepSeek(t));
    assert.equal(res.code, 0, res.stderr);
    const { providers } = JSON.parse(res.lines.join("\n"));
    assert.deepEqual(providers.map(({ id, source }) => [id, source]), [["deepseek", "live"], ["claude-code", "live"]]);
    assert.deepEqual(providers[1].models.map(({ id, prices, needsCredits }) => [id, prices, needsCredits]), [
      ["model-fast", null, false],
      ["model-paid", null, true],
    ]);
  });

  it("says that Claude Code is signed out, and ends with 1 only when no provider has a model", async (t) => {
    const { models } = setup(t, SIGNED_OUT);
    const line = `Claude Code (your plan) (claude-code): ${SIGN_IN}`;
    assert.deepEqual(await models(), { code: 1, stderr: "", lines: [line] });
    assert.deepEqual(await models(["--provider", "claude-code"]), { code: 1, stderr: `error: ${SIGN_IN}`, lines: [""] });
    const both = await models([], await withDeepSeek(t));
    assert.deepEqual([both.code, both.lines.length, both.lines.at(-1)], [0, 3, line], both.stderr);
  });

  it("says that Claude Code is missing only when it is asked for", async (t) => {
    const { models } = setup(t);
    const missing = { IGNIS_CLAUDE_CMD: NO_CLAUDE };
    const asked = await models(["--provider", "claude-code"], missing);
    assert.equal(asked.code, 1);
    assert.match(asked.stderr, /^error: Claude Code was not found\./);
    const nothing = await models([], missing);
    assert.equal(nothing.code, 1);
    assert.match(nothing.stderr, /^error: No provider has a key; save one with: /);
  });

  it("says in the help what a Claude Code worker cannot do, and offers nothing on extra usage", async () => {
    const { stdout } = await runCliSubprocess(["--help"]);
    assert.match(stdout, /claude-code.*Claude plan.*accept-edits.*worktree.*no terminal/);
    assert.doesNotMatch(stdout, /extra/i);
  });
});

describe("ignis-workers CLI — key subcommand", () => {
  it("says for Claude Code that there is no key, and writes no file", async (t) => {
    const home = mk(t, "ignis-workers-key-");
    const env = { IGNIS_BROKER_HOME: home, IGNIS_BROKER_DATA: home };
    for (const cmd of ["set", "status", "remove"]) {
      const res = await runCliSubprocess(["key", cmd, "claude-code"], { env });
      assert.deepEqual([res.code, res.stdout], [1, ""]);
      assert.match(res.stderr, /^error: Claude Code needs no key\. .*`claude` in a terminal/);
    }
    assert.deepEqual(fs.readdirSync(home), []);
  });

  it("refuses key set without a terminal, and never repeats a key given as an argument", async () => {
    const home = makeTempDir("ignis-workers-key-");
    const secretKey = "sk-key-argument-never-repeated";
    const env = { IGNIS_BROKER_HOME: home, IGNIS_BROKER_DATA: home };
    try {
      const noTerminal = await runCliSubprocess(["key", "set", "deepseek"], { env });
      assert.equal(noTerminal.code, 1);
      assert.match(noTerminal.stderr, /terminal of your own/);
      for (const args of [
        ["set", "deepseek", secretKey],
        ["set", "deepseek", "--key", secretKey],
        ["set", "deepseek", `--${secretKey}`],
        ["set", secretKey],
        [secretKey],
      ]) {
        const res = await runCliSubprocess(["key", ...args], { env });
        assert.equal(res.code, 1);
        assert.match(res.stderr, /^error: .*key/);
        assert.ok(!`${res.stdout}${res.stderr}`.includes(secretKey), "the argument was repeated");
      }
      assert.deepEqual(fs.readdirSync(home), []);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("shows the state of a key and removes it", async () => {
    const home = makeTempDir("ignis-workers-key-");
    const env = { IGNIS_BROKER_HOME: home, IGNIS_BROKER_DATA: home, DEEPSEEK_BASE_URL: "http://127.0.0.1:1" };
    const envPath = path.join(home, ".env");
    try {
      fs.writeFileSync(envPath, "OTHER=1\nDEEPSEEK_API_KEY=sk-state-only\n");
      const status = await runCliSubprocess(["key", "status", "--check", "deepseek", "--json"], { env });
      assert.equal(status.code, 0, status.stderr);
      const [entry] = JSON.parse(status.stdout).providers;
      assert.deepEqual([entry.id, entry.status, entry.check], ["deepseek", "set (file)", "unavailable"]);
      const removed = await runCliSubprocess(["key", "remove", "deepseek"], { env });
      assert.equal(removed.code, 0, removed.stderr);
      assert.equal(fs.readFileSync(envPath, "utf8"), "OTHER=1\n");
      assert.match((await runCliSubprocess(["--help"])).stdout, /key +set <provider>/);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
