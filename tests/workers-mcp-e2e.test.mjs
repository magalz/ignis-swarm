import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isPidAlive, readDaemonInfo } from "../scripts/broker/lifecycle.mjs";
import { saveOnboardingState } from "../scripts/broker/onboarding.mjs";
import { WORKERS_UI_MIME, WORKERS_UI_URI } from "../scripts/workers/constants.mjs";
import { validateSpawnInput, workerToolsCatalog } from "../scripts/workers/mcp-tools.mjs";
import { PROVIDER_KEY_NAMES } from "../scripts/workers/providers/index.mjs";
import { createReviewRunRecorder } from "../scripts/workers/review-runs.mjs";
import { initGitRepo, isolatedEnv, mkTemp, removeTree, runNodeAsync } from "./helpers.mjs";
import { FAKE_CLAUDE, readRecord, writeConfig } from "./helpers/claude-setup.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WORKERS_CLI = path.join(ROOT, "scripts", "ignis-workers.mjs");
const SERVER_URL = pathToFileURL(path.join(ROOT, "scripts", "broker", "server.mjs")).href;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(check, ms = 15_000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await sleep(50);
  }
  return Boolean(await check());
}

function initTempGitRepo(baseDir) {
  const repoDir = path.join(baseDir, "repo");
  fs.mkdirSync(repoDir, { recursive: true });
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
  const run = (args) => {
    const res = spawnSync("git", args, { cwd: repoDir, env, encoding: "utf8", windowsHide: true });
    assert.equal(res.status, 0, `git ${args.join(" ")} failed: ${res.stderr}`);
  };
  run(["init"]);
  fs.writeFileSync(path.join(repoDir, "README.md"), "# Temp Repo\n");
  run(["add", "README.md"]);
  run(["commit", "-m", "initial"]);
  return repoDir;
}

async function startMockDeepSeekSseServer(expectedApiKey) {
  const received = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString("utf8");
    const auth = req.headers.authorization || "";
    if (auth !== `Bearer ${expectedApiKey}`) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "bad key" } }));
      return;
    }
    if (req.method === "GET") {
      res.writeHead(503);
      res.end();
      return;
    }
    const body = JSON.parse(raw || "{}");
    received.push(body);
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    const chunk1 = {
      id: "chatcmpl-mock-1",
      model: body.model || "deepseek-flash",
      choices: [{ index: 0, delta: { content: "mock-sse-reply" }, finish_reason: null }],
    };
    const chunk2 = {
      id: "chatcmpl-mock-1",
      model: body.model || "deepseek-flash",
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage: {
        prompt_tokens: 120,
        prompt_cache_hit_tokens: 20,
        completion_tokens: 40,
        total_tokens: 160,
      },
    };
    res.write(`data: ${JSON.stringify(chunk1)}\n\n`);
    res.write(`data: ${JSON.stringify(chunk2)}\n\n`);
    res.write("data: [DONE]\n\n");
    res.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    received,
    close: () => new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    }),
  };
}

function writeMockAgyScript(workDir, pidRecordFile) {
  const scriptPath = path.join(workDir, "mock-agy.mjs");
  fs.writeFileSync(
    scriptPath,
    `
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

fs.writeFileSync(${JSON.stringify(pidRecordFile)}, String(process.pid));

const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\\n");
let pendingCancelResolve = null;
let turnCount = 0;

readline.createInterface({ input: process.stdin }).on("line", async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.method === "initialize") {
    send({ id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "mock-agy" } } });
    return;
  }
  if (msg.method === "session/new") {
    send({
      id: msg.id,
      result: { sessionId: "sess-1", modes: { availableModes: [{ id: "accept-edits" }] } },
    });
    return;
  }
  if (msg.method === "session/set_model" || msg.method === "session/set_mode") {
    send({ id: msg.id, result: {} });
    return;
  }
  if (msg.method === "session/cancel") {
    if (pendingCancelResolve) {
      const fn = pendingCancelResolve;
      pendingCancelResolve = null;
      fn();
    }
    return;
  }
  if (msg.method === "session/prompt") {
    turnCount += 1;
    const text = msg.params?.prompt?.[0]?.text || "";
    if (text.includes("SLOW_CANCEL")) {
      await new Promise((resolve) => {
        pendingCancelResolve = resolve;
      });
      send({
        method: "session/update",
        params: { update: { sessionUpdate: "agent_message_chunk", content: { text: "cancelled-ok" } } },
      });
      send({ id: msg.id, result: { stopReason: "cancelled" } });
      return;
    }

    const gwUrl = process.env.AGY_LLM_GATEWAY_URL;
    const gwKey = process.env.AGY_LLM_GATEWAY_API_KEY;
    const resp = await fetch(gwUrl + "/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer " + gwKey,
      },
      body: JSON.stringify({
        model: "deepseek-flash",
        stream: true,
        messages: [{ role: "user", content: text }],
      }),
    });
    const sseText = await resp.text();
    if (!resp.ok) {
      send({ id: msg.id, error: { code: -32000, message: "gateway failed: " + resp.status + " " + sseText } });
      return;
    }

    if (turnCount === 1) {
      fs.writeFileSync(path.join(process.cwd(), "worker-output.txt"), "hello from worker\\n");
    }

    send({
      method: "session/update",
      params: {
        update: {
          sessionUpdate: "usage_update",
          usage: { inputTokens: 120, cachedReadTokens: 20, outputTokens: 40, totalTokens: 180 },
        },
      },
    });
    send({
      method: "session/update",
      params: { update: { sessionUpdate: "agent_message_chunk", content: { text: "done-turn-" + turnCount } } },
    });
    send({ id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`,
  );
  return scriptPath;
}

function startDaemonHarness(iso, workDir, extraEnv) {
  const harness = path.join(workDir, "daemon-harness.mjs");
  fs.writeFileSync(
    harness,
    `
import { runDaemon } from ${JSON.stringify(SERVER_URL)};
await runDaemon(process.argv[2], process.argv[3], 0);
`,
  );
  const child = spawn(process.execPath, [harness, iso.dirs.brokerHome, iso.dirs.brokerData], {
    env: { ...iso.env, ...extraEnv },
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (d) => {
    stderr += d.toString();
  });
  return { child, getStderr: () => stderr };
}

async function mcpRpc(info, id, method, params = {}) {
  const res = await fetch(`http://127.0.0.1:${info.port}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${info.token}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    signal: AbortSignal.timeout(30_000),
  });
  assert.equal(res.status, 200);
  return res.json();
}

async function postRoute(info, routePath, body, { auth = true } = {}) {
  const headers = { "Content-Type": "application/json" };
  if (auth) headers.Authorization = `Bearer ${info.token}`;
  return fetch(`http://127.0.0.1:${info.port}${routePath}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
}

test("workers MCP tools, ui:// resource, /v1/workers/* routes, and idle shutdown lifecycle", { timeout: 120_000 }, async (t) => {
  const iso = isolatedEnv();
  const workDir = mkTemp("ignis-workers-e2e-");
  saveOnboardingState(iso.dirs.brokerData, { workers: { enabled: true } });
  const apiKey = "sk-test-deepseek-secret-value-1234";
  const mockUpstream = await startMockDeepSeekSseServer(apiKey);
  const repoDir = initTempGitRepo(workDir);
  const nonGitDir = path.join(workDir, "not-a-git-repo");
  fs.mkdirSync(nonGitDir, { recursive: true });
  const pidRecordFile = path.join(workDir, "mock-agy.pid");
  const mockAgyPath = writeMockAgyScript(workDir, pidRecordFile);

  fs.writeFileSync(
    path.join(iso.dirs.brokerHome, "servers.json"),
    JSON.stringify({ version: 1, defaults: { idleTimeoutSecs: 2 }, servers: {} }),
  );

  const { child: daemonProc, getStderr } = startDaemonHarness(iso, workDir, {
    DEEPSEEK_API_KEY: apiKey,
    DEEPSEEK_BASE_URL: mockUpstream.url,
    IGNIS_AGY_CMD: mockAgyPath,
  });

  t.after(async () => {
    try {
      if (daemonProc.exitCode === null && daemonProc.signalCode === null) {
        daemonProc.kill("SIGKILL");
      }
    } catch {}
    await mockUpstream.close();
    iso.cleanup();
    removeTree(workDir);
  });

  const ready = await waitFor(() => Boolean(readDaemonInfo(iso.dirs.brokerData)), 15_000);
  assert.equal(ready, true, `daemon did not start: ${getStderr()}`);
  const info = readDaemonInfo(iso.dirs.brokerData);

  const unauthRes = await postRoute(info, "/v1/workers/status", {}, { auth: false });
  assert.equal(unauthRes.status, 401);

  const initResp = await mcpRpc(info, 1, "initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "test", version: "1.0" },
  });
  assert.ok(initResp.result.capabilities.tools);
  assert.ok(initResp.result.capabilities.resources);

  const listToolsResp = await mcpRpc(info, 2, "tools/list");
  const toolMap = new Map(listToolsResp.result.tools.map((tool) => [tool.name, tool]));
  for (const name of [
    "broker_list",
    "broker_describe",
    "broker_call",
    "broker_status",
    "worker_board",
    "worker_spawn",
    "worker_send",
    "worker_cancel",
    "worker_status",
    "worker_wait",
    "worker_apply_diff",
    "worker_stop",
    "worker_ui_snapshot",
    "worker_ui_action",
    "worker_ui_settings",
  ]) {
    assert.ok(toolMap.has(name), `missing MCP tool: ${name}`);
  }
  for (const [name, tool] of toolMap) {
    for (const hint of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"]) {
      assert.equal(typeof tool.annotations?.[hint], "boolean", `${name}.${hint} must reach the host`);
    }
  }
  assert.equal(toolMap.get("worker_board")._meta?.ui?.resourceUri, WORKERS_UI_URI);
  assert.equal(toolMap.get("worker_spawn")._meta?.ui?.resourceUri, WORKERS_UI_URI);
  assert.deepEqual(toolMap.get("worker_ui_snapshot")._meta?.ui?.visibility, ["app"]);
  assert.deepEqual(toolMap.get("worker_ui_action")._meta?.ui?.visibility, ["app"]);
  const settingsTool = toolMap.get("worker_ui_settings");
  assert.deepEqual(settingsTool._meta, { ui: { visibility: ["app"] } });
  assert.match(settingsTool.description, /^App-only /);

  const resList = await mcpRpc(info, 3, "resources/list");
  const uiResource = resList.result.resources.find((r) => r.uri === WORKERS_UI_URI);
  assert.ok(uiResource);
  assert.equal(uiResource.mimeType, WORKERS_UI_MIME);
  assert.equal(uiResource._meta?.ui?.prefersBorder, false);

  const resRead = await mcpRpc(info, 4, "resources/read", { uri: WORKERS_UI_URI });
  assert.equal(resRead.result.contents.length, 1);
  assert.equal(resRead.result.contents[0].uri, WORKERS_UI_URI);
  assert.equal(resRead.result.contents[0].mimeType, WORKERS_UI_MIME);
  const page = resRead.result.contents[0].text;
  assert.match(page, /Ignis Workers/);
  assert.match(page, /window\.IgnisSettings = /);
  const token = page.match(/<meta name="ignis-panel-token" content="([^"]*)">/)[1];
  const saveSettings = (id, given) =>
    mcpRpc(info, id, "tools/call", {
      name: "worker_ui_settings",
      arguments: { action: "save", patch: { updateAlerts: { enabled: true } }, ...given },
    });
  const refusedSave = await saveSettings(41, {});
  assert.equal(refusedSave.result.isError, true);
  assert.match(refusedSave.result.content[0].text, /did not come from the panel/);
  const acceptedSave = await saveSettings(42, { token });
  assert.equal(acceptedSave.result.isError, false, acceptedSave.result.content[0].text);
  assert.equal(acceptedSave.result.structuredContent.settings.updateAlerts.enabled, true);

  const boardResp = await mcpRpc(info, 5, "tools/call", { name: "worker_board", arguments: {} });
  assert.equal(boardResp.result.isError, false);
  assert.equal(boardResp.result.structuredContent.version, 1);
  assert.deepEqual(boardResp.result.structuredContent.workers, []);

  const badCwdRes = await postRoute(info, "/v1/workers/spawn", {
    id: "bad-cwd",
    task: "test",
    cwd: path.join(workDir, "does-not-exist"),
  });
  assert.equal(badCwdRes.status, 400);

  const nonGitRes = await postRoute(info, "/v1/workers/spawn", {
    id: "non-git",
    task: "test",
    cwd: nonGitDir,
    isolation: "worktree",
  });
  assert.equal(nonGitRes.status, 400);

  for (const model of ["deepseek-chat", "deepseek-reasoner"]) {
    const retiredRes = await postRoute(info, "/v1/workers/spawn", { id: "retired-model", task: "test", model, cwd: repoDir });
    assert.equal(retiredRes.status, 400);
    assert.match((await retiredRes.json()).error, new RegExp(`${model}.*deepseek-flash, deepseek-v4-pro`));
  }

  const spawnResp = await mcpRpc(info, 6, "tools/call", {
    name: "worker_spawn",
    arguments: {
      id: "w1",
      task: "create worker-output.txt",
      cwd: repoDir,
      isolation: "worktree",
      permissionMode: "accept-edits",
      wait: true,
    },
    _meta: { "antigravity.google/conversation_id": "conv-e2e-1" },
  });
  assert.equal(spawnResp.result.isError, false, JSON.stringify(spawnResp.result));
  assert.equal(spawnResp.result.structuredContent.workers[0].inConversation, true);
  assert.equal(JSON.stringify(spawnResp).includes("conv-e2e-1"), false);
  const spawned = JSON.parse(spawnResp.result.content[0].text);
  assert.equal(spawned.id, "w1");
  assert.equal(spawned.model, "deepseek-flash");
  assert.equal(spawned.state, "waiting");
  assert.equal(spawned.turns, 1);
  assert.ok(mockUpstream.received.length >= 1, "mock DeepSeek upstream should receive SSE request");

  const statusResp = await mcpRpc(info, 7, "tools/call", {
    name: "worker_status",
    arguments: { id: "w1", includeDiff: true, includeEvents: true },
  });
  assert.equal(statusResp.result.isError, false);
  const statusData = JSON.parse(statusResp.result.content[0].text);
  assert.equal(statusData.id, "w1");
  assert.ok(Array.isArray(statusData.events));
  assert.ok(statusData.diff && statusData.diff.files.some((f) => f.path === "worker-output.txt"));

  const sendResp = await mcpRpc(info, 8, "tools/call", {
    name: "worker_send",
    arguments: { id: "w1", message: "second turn", wait: true },
  });
  assert.equal(sendResp.result.isError, false);
  const sentData = JSON.parse(sendResp.result.content[0].text);
  assert.equal(sentData.turns, 2);

  const slowSendResp = await mcpRpc(info, 9, "tools/call", {
    name: "worker_send",
    arguments: { id: "w1", message: "SLOW_CANCEL", wait: false },
  });
  assert.equal(slowSendResp.result.isError, false);
  const cancelResp = await mcpRpc(info, 10, "tools/call", {
    name: "worker_cancel",
    arguments: { id: "w1" },
  });
  assert.equal(cancelResp.result.isError, false);
  const backToWaiting = await waitFor(async () => {
    const r = await postRoute(info, "/v1/workers/status", { id: "w1" });
    const j = await r.json();
    return j.state === "waiting";
  }, 10_000);
  assert.equal(backToWaiting, true);

  const diffResp = await mcpRpc(info, 11, "tools/call", {
    name: "worker_apply_diff",
    arguments: { id: "w1", mode: "diff" },
  });
  assert.equal(diffResp.result.isError, false);
  assert.equal(JSON.parse(diffResp.result.content[0].text).ok, true);

  const checkResp = await mcpRpc(info, 12, "tools/call", {
    name: "worker_apply_diff",
    arguments: { id: "w1", mode: "check" },
  });
  assert.equal(checkResp.result.isError, false);
  assert.equal(JSON.parse(checkResp.result.content[0].text).ok, true);

  const applyResp = await mcpRpc(info, 13, "tools/call", {
    name: "worker_apply_diff",
    arguments: { id: "w1", mode: "apply" },
  });
  assert.equal(applyResp.result.isError, false);
  assert.equal(JSON.parse(applyResp.result.content[0].text).ok, true);
  assert.equal(fs.readFileSync(path.join(repoDir, "worker-output.txt"), "utf8"), "hello from worker\n");

  const snapResp = await mcpRpc(info, 14, "tools/call", {
    name: "worker_ui_snapshot",
    arguments: { selectedId: "w1" },
  });
  assert.equal(snapResp.result.isError, false);
  assert.equal(snapResp.result.structuredContent.selectedId, "w1");

  const rejectApplyAction = await mcpRpc(info, 15, "tools/call", {
    name: "worker_ui_action",
    arguments: { action: "apply", id: "w1" },
  });
  assert.equal(rejectApplyAction.result.isError, true);

  const missingStatusRes = await postRoute(info, "/v1/workers/status", { id: "no-such-worker" });
  assert.equal(missingStatusRes.status, 404);

  const missingMcpResp = await mcpRpc(info, 50, "tools/call", {
    name: "worker_status",
    arguments: { id: "no-such-worker" },
  });
  assert.equal(missingMcpResp.result.isError, true);
  assert.match(missingMcpResp.result.content[0].text, /Worker not found/);

  const dupSpawnRes = await postRoute(info, "/v1/workers/spawn", {
    id: "w1",
    task: "duplicate active worker",
    cwd: repoDir,
    isolation: "worktree",
  });
  assert.equal(dupSpawnRes.status, 409);

  const dupMcpResp = await mcpRpc(info, 51, "tools/call", {
    name: "worker_spawn",
    arguments: {
      id: "w1",
      task: "duplicate via mcp",
      cwd: repoDir,
      isolation: "worktree",
    },
  });
  assert.equal(dupMcpResp.result.isError, true);
  assert.match(dupMcpResp.result.content[0].text, /already exists/i);

  const stopResp = await mcpRpc(info, 16, "tools/call", {
    name: "worker_stop",
    arguments: { id: "w1", removeWorktree: false },
  });
  assert.equal(stopResp.result.isError, false);
  assert.equal(JSON.parse(stopResp.result.content[0].text).worktreeRemoved, false);

  const sendStoppedRes = await postRoute(info, "/v1/workers/send", {
    id: "w1",
    message: "should conflict on stopped worker",
  });
  assert.equal(sendStoppedRes.status, 409);

  const stopRemoveW1 = await postRoute(info, "/v1/workers/stop", {
    id: "w1",
    removeWorktree: true,
  });
  assert.equal(stopRemoveW1.status, 200);

  const diffRemovedRes = await postRoute(info, "/v1/workers/diff", {
    id: "w1",
    mode: "diff",
  });
  assert.equal(diffRemovedRes.status, 409);

  const sharedSpawnRes = await postRoute(info, "/v1/workers/spawn", {
    id: "w-shared",
    task: "shared isolation worker",
    cwd: repoDir,
    isolation: "shared",
    wait: true,
  });
  assert.equal(sharedSpawnRes.status, 200);

  const diffSharedRes = await postRoute(info, "/v1/workers/diff", {
    id: "w-shared",
    mode: "diff",
  });
  assert.equal(diffSharedRes.status, 409);

  const stopSharedRes = await postRoute(info, "/v1/workers/stop", {
    id: "w-shared",
    removeWorktree: false,
  });
  assert.equal(stopSharedRes.status, 200);

  const spawn2Resp = await postRoute(info, "/v1/workers/spawn", {
    id: "w2",
    task: "stay waiting to block idle",
    cwd: repoDir,
    isolation: "worktree",
    wait: true,
  });
  assert.equal(spawn2Resp.status, 200);
  const w2 = await spawn2Resp.json();
  const w2WorktreePath = w2.cwd;
  const w2Pid = Number(fs.readFileSync(pidRecordFile, "utf8"));
  assert.ok(isPidAlive(w2Pid), "ACP child should be alive");
  assert.ok(fs.existsSync(w2WorktreePath), "w2 worktree should exist");

  await sleep(3200);
  assert.equal(daemonProc.exitCode, null, "daemon must not idle-exit while a worker is waiting");
  assert.ok(isPidAlive(info.pid), "daemon pid must remain alive while worker is active");

  const shutdownRes = await postRoute(info, "/admin/shutdown", {});
  assert.equal(shutdownRes.status, 200);
  const daemonExited = await waitFor(() => daemonProc.exitCode !== null, 15_000);
  assert.equal(daemonExited, true, "daemon should exit after explicit shutdown");
  const childExited = await waitFor(() => !isPidAlive(w2Pid), 10_000);
  assert.equal(childExited, true, "ACP child should exit on daemon shutdown");
  assert.equal(fs.existsSync(w2WorktreePath), true, "unremoved worktree must remain preserved on disk");
});

test("/v1/workers/spawn returns 400 when DEEPSEEK_API_KEY is not configured", { timeout: 60_000 }, async (t) => {
  const iso = isolatedEnv();
  const workDir = mkTemp("ignis-workers-nokey-");
  saveOnboardingState(iso.dirs.brokerData, { workers: { enabled: true } });
  const repoDir = initTempGitRepo(workDir);

  const { child: daemonProc, getStderr } = startDaemonHarness(iso, workDir, {
    DEEPSEEK_API_KEY: "",
  });

  t.after(() => {
    try {
      if (daemonProc.exitCode === null && daemonProc.signalCode === null) {
        daemonProc.kill("SIGKILL");
      }
    } catch {}
    iso.cleanup();
    removeTree(workDir);
  });

  const ready = await waitFor(() => Boolean(readDaemonInfo(iso.dirs.brokerData)), 15_000);
  assert.equal(ready, true, `daemon did not start: ${getStderr()}`);
  const info = readDaemonInfo(iso.dirs.brokerData);

  const res = await postRoute(info, "/v1/workers/spawn", {
    id: "w-nokey",
    task: "missing key check",
    cwd: repoDir,
    isolation: "worktree",
  });
  assert.equal(res.status, 400);
  const body = await res.json();
  assert.match(body.error, /DEEPSEEK_API_KEY/);

  const mcpResp = await mcpRpc(info, 1, "tools/call", {
    name: "worker_spawn",
    arguments: {
      id: "w-nokey",
      task: "missing key check via mcp",
      cwd: repoDir,
      isolation: "worktree",
    },
  });
  assert.equal(mcpResp.result.isError, true);
  assert.match(mcpResp.result.content[0].text, /DEEPSEEK_API_KEY.*key set deepseek/);

  await postRoute(info, "/admin/shutdown", {});
  await waitFor(() => daemonProc.exitCode !== null, 15_000);
});

test("/v1/workers/spawn returns 502 when ACP subprocess startup fails with a plain Error", { timeout: 60_000 }, async (t) => {
  const iso = isolatedEnv();
  const workDir = mkTemp("ignis-workers-acpfail-");
  saveOnboardingState(iso.dirs.brokerData, { workers: { enabled: true } });
  const repoDir = initTempGitRepo(workDir);
  const failingAgyPath = path.join(workDir, "mock-agy-fail.mjs");
  fs.writeFileSync(failingAgyPath, 'process.stderr.write("acp startup boom\\n"); process.exit(1);\n');

  const { child: daemonProc, getStderr } = startDaemonHarness(iso, workDir, {
    DEEPSEEK_API_KEY: "sk-test-acp-fail-key",
    IGNIS_AGY_CMD: failingAgyPath,
  });

  t.after(() => {
    try {
      if (daemonProc.exitCode === null && daemonProc.signalCode === null) {
        daemonProc.kill("SIGKILL");
      }
    } catch {}
    iso.cleanup();
    removeTree(workDir);
  });

  const ready = await waitFor(() => Boolean(readDaemonInfo(iso.dirs.brokerData)), 15_000);
  assert.equal(ready, true, `daemon did not start: ${getStderr()}`);
  const info = readDaemonInfo(iso.dirs.brokerData);

  const res = await postRoute(info, "/v1/workers/spawn", {
    id: "w-acp-fail",
    task: "trigger acp startup failure",
    cwd: repoDir,
    isolation: "shared",
  });
  assert.equal(res.status, 502);
  const body = await res.json();
  assert.match(body.error, /acp startup boom|exited/i);

  await postRoute(info, "/admin/shutdown", {});
  await waitFor(() => daemonProc.exitCode !== null, 15_000);
});

test("unified worker_board, worker_ui_snapshot, and worker_ui_action succeed with DeepSeek disabled and route native/reviewer items", { timeout: 60_000 }, async (t) => {
  const iso = isolatedEnv();
  const workDir = mkTemp("ignis-workers-unified-");
  saveOnboardingState(iso.dirs.brokerData, { workers: { enabled: false } });

  const envSecret = "sk-e2e-dotenv-secret-424242";
  fs.writeFileSync(path.join(iso.dirs.brokerHome, ".env"), `E2E_SECRET="${envSecret}"\n`, "utf8");

  const brainDir = path.join(iso.dirs.home, ".gemini", "antigravity", "brain");
  const swarmId = "swarm-e2e-unified";
  const swarmDir = path.join(brainDir, swarmId, ".system_generated", "swarm");
  fs.mkdirSync(swarmDir, { recursive: true });
  fs.writeFileSync(
    path.join(swarmDir, "swarm.json"),
    JSON.stringify({ id: swarmId, title: "Unified E2E Swarm", created_at: "2026-12-10T10:00:00Z" }),
  );
  fs.writeFileSync(
    path.join(swarmDir, "members.json"),
    JSON.stringify({
      title: "Unified E2E Swarm",
      members: {
        coordinator: { role: "coordinator", model: "claude-opus-4", phase: "WAITING" },
        w1: { role: "worker", model: "gemini-2.5-pro", phase: "WORKING" },
      },
    }),
  );
  fs.writeFileSync(
    path.join(swarmDir, "board.jsonl"),
    `${JSON.stringify({ seq: 1, agent: "w1", text: `hello secret=${envSecret}`, time: "2026-12-10 10:01:00" })}\n`,
  );

  const dummyRunner = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], {
    windowsHide: true,
    stdio: "ignore",
  });
  const rec = createReviewRunRecorder({
    dataDir: iso.dirs.brokerData,
    role: "blind",
    chain: [{ provider: "claude", model: "claude-sonnet-4-6", effort: "high" }],
    runnerPid: dummyRunner.pid,
  });
  rec.stepStart(0, { provider: "claude", model: "claude-sonnet-4-6", effort: "high" });
  rec.pushStream("stdout", `raw stream with ${envSecret}`);
  rec.setChildPid(null);
  const recFile = path.join(iso.dirs.brokerData, "review-runs", `${rec.runId}.json`);
  const rawRec = JSON.parse(fs.readFileSync(recFile, "utf8"));
  rawRec.outputPreview = `unredacted disk preview ${envSecret}`;
  rawRec.reason = `unredacted disk reason ${envSecret}`;
  rawRec.attempts[0].reason = `unredacted attempt ${envSecret}`;
  rawRec.events.push({ seq: rawRec.eventSeq + 1, ts: new Date().toISOString(), type: "stdout", data: `unredacted event ${envSecret}` });
  rawRec.eventSeq += 1;
  fs.writeFileSync(recFile, `${JSON.stringify(rawRec)}\n`, "utf8");

  const { child: daemonProc, getStderr } = startDaemonHarness(iso, workDir, {
    DEEPSEEK_API_KEY: "",
  });

  t.after(() => {
    try {
      if (dummyRunner.exitCode === null && dummyRunner.signalCode === null) {
        dummyRunner.kill("SIGKILL");
      }
    } catch {}
    try {
      if (daemonProc.exitCode === null && daemonProc.signalCode === null) {
        daemonProc.kill("SIGKILL");
      }
    } catch {}
    iso.cleanup();
    removeTree(workDir);
  });

  const ready = await waitFor(() => Boolean(readDaemonInfo(iso.dirs.brokerData)), 15_000);
  assert.equal(ready, true, `daemon did not start: ${getStderr()}`);
  const info = readDaemonInfo(iso.dirs.brokerData);

  const boardResp = await mcpRpc(info, 1, "tools/call", {
    name: "worker_board",
    arguments: {},
  });
  assert.equal(boardResp.result.isError, false, JSON.stringify(boardResp.result));
  const boardSnap = boardResp.result.structuredContent;
  assert.equal(boardSnap.version, 1);
  assert.equal(boardSnap.totals.estimatedCostUsd, 0);
  assert.equal(boardSnap.totals.active, 0);
  assert.equal(boardSnap.totals.allActive, 3);
  assert.deepEqual(boardSnap.totals.bySource, { deepseek: 0, native: 2, reviewer: 1 });
  assert.equal(boardSnap.swarm.id, swarmId);
  assert.equal(JSON.stringify(boardSnap).includes(envSecret), false);
  assert.ok(boardSnap.swarm.boardMessages[0].text.includes("***"));

  const snapResp = await mcpRpc(info, 2, "tools/call", {
    name: "worker_ui_snapshot",
    arguments: { selectedId: "native:w1", swarmId, sourceFilter: "native" },
  });
  assert.equal(snapResp.result.isError, false);
  const snapData = snapResp.result.structuredContent;
  assert.equal(snapData.selectedId, "native:w1");
  assert.equal(snapData.sourceFilter, "native");
  assert.equal(snapData.workers.length, 3);
  assert.equal(snapData.selected.worker.id, "native:w1");

  const revSnapResp = await mcpRpc(info, 21, "tools/call", {
    name: "worker_ui_snapshot",
    arguments: { selectedId: `reviewer:${rec.runId}`, swarmId, sourceFilter: "reviewer" },
  });
  assert.equal(revSnapResp.result.isError, false);
  const revSnapData = revSnapResp.result.structuredContent;
  assert.equal(JSON.stringify(revSnapData).includes(envSecret), false, "worker_ui_snapshot must redact .env secret from reviewer run");
  assert.ok(revSnapData.selected.review.outputPreview.includes("***"));
  assert.ok(revSnapData.selected.review.attempts[0].reason.includes("***"));

  const nativeActionResp = await mcpRpc(info, 3, "tools/call", {
    name: "worker_ui_action",
    arguments: { action: "cancel", id: "native:w1" },
  });
  assert.equal(nativeActionResp.result.isError, true);
  assert.match(nativeActionResp.result.content[0].text, /Native swarm workers are read-only/);

  const revSendResp = await mcpRpc(info, 4, "tools/call", {
    name: "worker_ui_action",
    arguments: { action: "send", id: `reviewer:${rec.runId}`, message: "hello" },
  });
  assert.equal(revSendResp.result.isError, true);
  assert.match(revSendResp.result.content[0].text, /Reviewers only support "cancel" while running/);

  const revStopResp = await mcpRpc(info, 5, "tools/call", {
    name: "worker_ui_action",
    arguments: { action: "stop", id: `reviewer:${rec.runId}` },
  });
  assert.equal(revStopResp.result.isError, true);
  assert.match(revStopResp.result.content[0].text, /Reviewers only support "cancel" while running/);
  assert.equal(rec.isCancelRequested(), false);

  const revCancelResp = await mcpRpc(info, 6, "tools/call", {
    name: "worker_ui_action",
    arguments: { action: "cancel", id: `reviewer:${rec.runId}`, swarmId, sourceFilter: "reviewer" },
  });
  assert.equal(revCancelResp.result.isError, false, JSON.stringify(revCancelResp.result));
  assert.equal(rec.isCancelRequested(), true);
  const cancelledSnap = revCancelResp.result.structuredContent;
  assert.equal(cancelledSnap.sourceFilter, "reviewer");
  const cancelledRev = cancelledSnap.workers.find((w) => w.id === `reviewer:${rec.runId}`);
  assert.equal(cancelledRev.state, "cancelled");
  assert.equal(cancelledRev.capabilities.cancel, false);

  await postRoute(info, "/admin/shutdown", {});
  await waitFor(() => daemonProc.exitCode !== null, 15_000);
});

test("worker_board and worker_spawn open the same tab beside the conversation, and only worker_board has the full page", () => {
  const catalog = workerToolsCatalog();
  const opened = catalog
    .filter((tool) => tool._meta?.["com.google.antigravity/ui"])
    .map((tool) => [tool.name, tool._meta.ui.resourceUri, tool._meta["com.google.antigravity/ui"].entrypoints]);
  const beside = { type: "aux_pane", title: "Ignis Workers", tabKey: "resourceUri" };
  assert.deepEqual(opened, [
    ["worker_board", WORKERS_UI_URI, [beside, { type: "global", title: "Ignis Workers" }]],
    ["worker_spawn", WORKERS_UI_URI, [beside]],
  ]);
});

test("validateSpawnInput passes model and sandbox only when the caller gave them", () => {
  const base = { id: "w1", task: "x", cwd: ROOT, isolation: "shared" };
  const omitted = validateSpawnInput(base);
  assert.equal(omitted.model, undefined);
  assert.equal(omitted.sandbox, undefined);
  for (const sandbox of [true, false]) {
    const explicit = validateSpawnInput({ ...base, model: "deepseek-v4-pro", sandbox });
    assert.equal(explicit.model, "deepseek-v4-pro");
    assert.equal(explicit.sandbox, sandbox);
  }
  assert.throws(() => validateSpawnInput({ ...base, sandbox: "yes" }), /"sandbox" must be a boolean/);
  assert.throws(() => validateSpawnInput({ ...base, model: null }), /Invalid worker model/);
  assert.deepEqual([omitted.provider, omitted.effort], [undefined, undefined]);
  const other = validateSpawnInput({ ...base, provider: "openrouter", model: "maker/any:free", effort: "xhigh" });
  assert.deepEqual([other.provider, other.model, other.effort], ["openrouter", "maker/any:free", "xhigh"]);
  for (const provider of ["nobody", "constructor", null, 7]) {
    assert.throws(() => validateSpawnInput({ ...base, provider }), /nknown provider/);
  }
  for (const effort of ["", "a b", "x".repeat(33), null, 7]) {
    assert.throws(() => validateSpawnInput({ ...base, effort }), /Invalid effort/);
  }

  for (const name of ["worker_spawn", "worker_send", "worker_cancel"]) {
    assert.doesNotMatch(workerToolsCatalog().find((tool) => tool.name === name).description, /DeepSeek/);
  }
});

test("worker_spawn says that the saved preset runs and what claude-code cannot do, and gives no way to allow extra usage", () => {
  const base = { id: "w1", task: "x", cwd: ROOT, isolation: "shared", provider: "claude-code" };
  assert.deepEqual(validateSpawnInput({ ...base, allowExtraUsage: true }), validateSpawnInput(base));

  const tool = workerToolsCatalog().find(({ name }) => name === "worker_spawn");
  const { properties } = tool.inputSchema;
  assert.deepEqual(tool.annotations, { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true });
  assert.deepEqual(Object.keys(properties).sort(), [
    "cwd",
    "id",
    "isolation",
    "permissionMode",
    "task",
    "wait",
  ]);
  assert.doesNotMatch(JSON.stringify(tool), /extra|credit/i);
  assert.match(tool.description, /claude-code.*Claude plan.*accept-edits.*worktree.*no terminal.*run the checks/);
  assert.match(tool.description, /preset.*saved.*each call/);
  for (const name of ["isolation", "permissionMode"]) assert.match(properties[name].description, /claude-code/);
});

const PLAN_RESET_SECONDS = 1_800_000_000;
const PLAN_MODELS = [
  { value: "fast", resolvedModel: "model-fast", displayName: "Fast", description: "Fast model", supportedEffortLevels: ["low"] },
  { value: "paid", resolvedModel: "model-paid", displayName: "Paid", description: "Paid model needs usage credits" },
];
const PLAN_INIT = {
  type: "system",
  subtype: "init",
  tools: ["Edit", "Glob", "Grep", "Read", "Write"],
  mcp_servers: [],
  permissionMode: "acceptEdits",
  apiKeySource: "none",
};

function planQuotaLine(status, used) {
  const unifiedWindows = { five_hour: { utilization: used, resetsAt: PLAN_RESET_SECONDS } };
  return { type: "rate_limit_event", rate_limit_info: { status, resetsAt: PLAN_RESET_SECONDS, isUsingOverage: false, unifiedWindows } };
}

function planResult(result, isError = false) {
  const usage = { input_tokens: 10, output_tokens: 5 };
  return { type: "result", subtype: "success", is_error: isError, result, usage, total_cost_usd: 0.5 };
}

const CLAUDE_WITH_EDIT = `import fs from "node:fs";
import "./fake-claude.mjs";
process.stdin.prependListener("data", (chunk) => {
  if (String(chunk).includes('"type":"user"')) fs.writeFileSync("app.txt", "two\\n");
});
`;

/** A daemon without any key, whose Claude Code is the fake one; that one writes "two" to app.txt on each message. `files` are more files of the repository. */
async function startPlanDaemon(t, files = {}) {
  const workDir = mkTemp("ignis-workers-plan-");
  const claude = path.join(workDir, "claude.mjs");
  const iso = isolatedEnv({
    ...Object.fromEntries(PROVIDER_KEY_NAMES.map((name) => [name, ""])),
    IGNIS_CLAUDE_CMD: claude,
    IGNIS_AGY_CMD: "ignis-missing-agy",
  });
  fs.copyFileSync(FAKE_CLAUDE, path.join(workDir, "fake-claude.mjs"));
  fs.writeFileSync(claude, CLAUDE_WITH_EDIT);
  const configure = (config) => {
    const turns = [{ lines: [PLAN_INIT, planQuotaLine("allowed", 0.5), planResult("Done.")] }];
    writeConfig(workDir, { models: PLAN_MODELS, turns, ...config });
  };
  configure({});
  const repo = initGitRepo(path.join(workDir, "repo"), { env: iso.env, files: { "app.txt": "one\n", ...files } });
  const saveWorkers = (workers) => saveOnboardingState(iso.dirs.brokerData, { workers: { enabled: true, maxWorkers: 4, ...workers } });
  saveWorkers({});

  const { child, getStderr } = startDaemonHarness(iso, workDir, {});
  t.after(async () => {
    child.kill("SIGKILL");
    await waitFor(() => child.exitCode !== null || child.signalCode !== null, 5_000);
    iso.cleanup();
    removeTree(workDir);
  });
  assert.equal(await waitFor(() => Boolean(readDaemonInfo(iso.dirs.brokerData))), true, `daemon did not start: ${getStderr()}`);
  const info = readDaemonInfo(iso.dirs.brokerData);

  return {
    repo,
    configure,
    saveWorkers,
    writeWorkers: (workers) =>
      fs.writeFileSync(path.join(iso.dirs.brokerData, "onboarding.json"), JSON.stringify({ version: 1, workers: { enabled: true, ...workers } })),
    post: (routePath, body) => postRoute(info, routePath, body),
    record: () => readRecord(workDir),
    cli: (...args) => runNodeAsync(WORKERS_CLI, args, { env: iso.env }),
    async tool(name, args) {
      const { result } = await mcpRpc(info, 1, "tools/call", { name, arguments: args });
      return { isError: result.isError, text: result.content[0].text };
    },
    async shutdown() {
      await postRoute(info, "/admin/shutdown", {});
      assert.equal(await waitFor(() => child.exitCode !== null), true, "the daemon did not end");
    },
  };
}

test("a Claude Code worker edits a file through the CLI and the MCP tool, and the saved choice needs no provider and no model", { timeout: 120_000 }, async (t) => {
  const h = await startPlanDaemon(t);
  const line =
    'state=waiting model=model-fast isolation=worktree permission=accept-edits turns=1 files=1 tokens=15 (included in your plan) plan="5-hour limit 50%"';

  const byCli = async (id, ...choice) => {
    const spawned = await h.cli("spawn", "--id", id, "--task", "Change one to two.", "--cwd", h.repo, "--wait", ...choice);
    assert.deepEqual([spawned.status, spawned.stdout.trim()], [0, `spawned ${id} ${line}`], spawned.stderr);
    assert.equal((await h.cli("status", "--id", id)).stdout.trim(), `${id} ${line}`);
    assert.match((await h.cli("diff", "--id", id)).stdout, /-one\n\+two/);
  };
  const byTool = async (id, choice) => {
    const spawned = await h.tool("worker_spawn", { id, task: "Change one to two.", cwd: h.repo, wait: true, ...choice });
    assert.equal(spawned.isError, false, spawned.text);
    const { provider, model, billing, usage } = JSON.parse(spawned.text);
    assert.deepEqual([provider, model, billing, usage.estimatedCostUsd], ["claude-code", "model-fast", "plan", null]);
    const diff = await h.tool("worker_apply_diff", { id, mode: "diff" });
    assert.match(JSON.parse(diff.text).patch, /-one\n\+two/);
  };

  await byCli("cli-asked", "--provider", "claude-code", "--model", "model-fast");
  h.saveWorkers({ provider: "claude-code", defaultModel: "model-fast" });
  await byTool("tool-saved", {});
  await byTool("tool-old-client", { provider: "deepseek", model: "deepseek-v4-pro", effort: "high", sandbox: true });
  await byCli("cli-saved");

  assert.equal(JSON.parse((await h.tool("worker_status", {})).text).gateway.running, false);
  assert.equal(fs.readFileSync(path.join(h.repo, "app.txt"), "utf8"), "one\n");
  const { pid } = h.record();
  await h.shutdown();
  assert.equal(await waitFor(() => !isPidAlive(pid), 10_000), true, "Claude Code still runs");
});

const OTHER_PLAN_MODEL = { value: "other", resolvedModel: "model-other", displayName: "Other", description: "Other model" };

test("worker_spawn runs on the preset saved at that moment, also in a session that is already open", { timeout: 120_000 }, async (t) => {
  const h = await startPlanDaemon(t);
  h.configure({ models: [...PLAN_MODELS, OTHER_PLAN_MODEL] });
  for (const defaultModel of ["model-fast", "model-other"]) {
    h.saveWorkers({ provider: "claude-code", defaultModel });
    const spawned = await h.tool("worker_spawn", { id: `on-${defaultModel}`, task: "x", cwd: h.repo, wait: true });
    assert.equal(spawned.isError, false, spawned.text);
    assert.equal(JSON.parse(spawned.text).model, defaultModel);
  }
  await h.shutdown();
});

test("worker_spawn drops the provider, model, effort and sandbox of an old client and says so, and the HTTP route uses them", { timeout: 120_000 }, async (t) => {
  const h = await startPlanDaemon(t);
  h.configure({ models: [...PLAN_MODELS, OTHER_PLAN_MODEL] });
  h.saveWorkers({ provider: "claude-code", defaultModel: "model-fast", maxWorkers: 8 });
  const request = { task: "x", cwd: h.repo, wait: true };
  for (const [i, [sent, named]] of [
    [{}, null],
    [{ provider: "deepseek", model: "deepseek-v4-pro", effort: "high", sandbox: true }, "provider, model, effort, sandbox"],
    [{ provider: "nobody", model: 7, effort: null, sandbox: "yes" }, "provider, model, effort, sandbox"],
    [{ model: "model-other" }, "model"],
  ].entries()) {
    const spawned = await h.tool("worker_spawn", { ...request, id: `w${i}`, ...sent });
    assert.equal(spawned.isError, false, spawned.text);
    const { provider, model, note } = JSON.parse(spawned.text);
    assert.deepEqual([provider, model], ["claude-code", "model-fast"]);
    assert.equal(note, named ? `Ignored: ${named}. The worker runs on the preset that the user saved.` : undefined);
  }

  const res = await h.post("/v1/workers/spawn", { ...request, id: "by-http", provider: "claude-code", model: "model-other" });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).model, "model-other");
  await h.shutdown();
});

test("without a saved provider or model, the MCP tool and the CLI say where the user chooses the preset", { timeout: 120_000 }, async (t) => {
  const h = await startPlanDaemon(t);
  for (const [workers, problem, flag] of [
    [{ defaultModel: "maker/any" }, /^The model "maker\/any" needs a provider, and none is saved\./, "--provider"],
    [{ provider: "openrouter" }, /^No model is saved for OpenRouter\./, "--model"],
  ]) {
    h.writeWorkers(workers);
    const tool = await h.tool("worker_spawn", { id: "w1", task: "x", cwd: h.repo });
    assert.equal(tool.isError, true, tool.text);
    const cli = await h.cli("spawn", "--id", "w1", "--task", "x", "--cwd", h.repo);
    assert.equal(cli.status, 1, cli.stdout);
    const message = JSON.parse(cli.stderr.replace(/^error: HTTP 400: /, "")).error;
    assert.ok(tool.text.includes(message), tool.text);
    assert.match(message, problem);
    assert.match(message, /Choose the worker preset in Settings of the Ignis Workers panel or with \/ignis-onboarding\./);
    assert.match(message, new RegExp(`On the command line, ${flag} `));
    assert.doesNotMatch(message, /give the/);
  }
  await h.shutdown();
});

test("the user of the CLI and of the MCP tool reads why Claude Code cannot run, and an argument cannot allow extra usage", { timeout: 120_000 }, async (t) => {
  const h = await startPlanDaemon(t);
  const signedOut = { account: { tokenSource: "none", apiProvider: "firstParty" } };
  const limitReached = { role: "assistant", content: [{ type: "text", text: "Limit reached." }] };
  const usedUp = {
    turns: [
      {
        lines: [
          PLAN_INIT,
          planQuotaLine("rejected", 1),
          { type: "assistant", error: "rate_limit", message: limitReached },
          planResult("Limit reached.", true),
        ],
      },
    ],
  };
  const reset = new Date(PLAN_RESET_SECONDS * 1000).toISOString();
  const cases = [
    [signedOut, {}, "Claude Code is not signed in. Run `claude` in a terminal and sign in."],
    [{}, { permissionMode: "full" }, 'Claude Code workers only run with the permission mode "accept-edits"'],
    [{}, { model: "model-paid" }, "This model needs usage credits. Choose another model, or allow extra usage in settings."],
    [usedUp, {}, `The Claude plan limit is reached. It resets at ${reset}; try again after that.`],
  ];
  for (const [i, [config, asked, message]] of cases.entries()) {
    h.configure(config);
    const { model, permissionMode } = { model: "model-fast", permissionMode: "accept-edits", ...asked };
    const cli = await h.cli(
      ...["spawn", "--id", `cli-${i}`, "--task", "x", "--provider", "claude-code", "--model", model],
      ...["--permission-mode", permissionMode, "--cwd", h.repo, "--wait", "--allow-extra-usage"],
    );
    assert.deepEqual([cli.status, cli.stdout], [1, ""]);
    assert.equal(cli.stderr.trim(), `error: HTTP 400: ${JSON.stringify({ error: message })}`);

    h.saveWorkers({ provider: "claude-code", defaultModel: model });
    const request = { id: `tool-${i}`, task: "x", permissionMode, cwd: h.repo, wait: true };
    const tool = await h.tool("worker_spawn", { ...request, allowExtraUsage: true });
    assert.equal(tool.isError, true);
    assert.ok(tool.text.includes(message), tool.text);
  }
  await h.shutdown();
});

test("a login that ends between the check and the start of the worker is a refusal with its reason", { timeout: 60_000 }, async (t) => {
  const signedOut = JSON.stringify({ account: { tokenSource: "none", apiProvider: "firstParty" } });
  const h = await startPlanDaemon(t, { ".fake-claude.json": signedOut });
  const res = await h.cli("spawn", "--id", "w1", "--task", "x", "--provider", "claude-code", "--model", "model-fast", "--cwd", h.repo);
  const error = "Claude Code is not signed in. Run `claude` in a terminal and sign in.";
  assert.deepEqual([res.status, res.stderr.trim()], [1, `error: HTTP 400: ${JSON.stringify({ error })}`]);
  assert.equal(JSON.parse((await h.tool("worker_status", { id: "w1" })).text).state, "error", "the first check did not pass");
  await h.shutdown();
});

test("the saved worker settings gate spawn through MCP, HTTP and the CLI, and a change applies without a restart", { timeout: 60_000 }, async (t) => {
  const iso = isolatedEnv();
  const workDir = mkTemp("ignis-workers-settings-");
  const apiKey = "sk-test-settings-key";
  const mockUpstream = await startMockDeepSeekSseServer(apiKey);
  const repoDir = initTempGitRepo(workDir);
  const pidRecordFile = path.join(workDir, "mock-agy.pid");
  const onboardingFile = path.join(iso.dirs.brokerData, "onboarding.json");
  const { child: daemonProc, getStderr } = startDaemonHarness(iso, workDir, {
    DEEPSEEK_API_KEY: apiKey,
    DEEPSEEK_BASE_URL: mockUpstream.url,
    IGNIS_AGY_CMD: writeMockAgyScript(workDir, pidRecordFile),
  });

  t.after(async () => {
    try {
      if (daemonProc.exitCode === null && daemonProc.signalCode === null) {
        daemonProc.kill("SIGKILL");
      }
    } catch {}
    await mockUpstream.close();
    iso.cleanup();
    removeTree(workDir);
  });

  const ready = await waitFor(() => Boolean(readDaemonInfo(iso.dirs.brokerData)), 15_000);
  assert.equal(ready, true, `daemon did not start: ${getStderr()}`);
  const info = readDaemonInfo(iso.dirs.brokerData);
  const request = { id: "w1", task: "settings check", cwd: repoDir, isolation: "shared", wait: true };

  const assertRefusedEverywhere = async (pattern) => {
    const mcpResp = await mcpRpc(info, 1, "tools/call", { name: "worker_spawn", arguments: request });
    assert.equal(mcpResp.result.isError, true, JSON.stringify(mcpResp.result));
    assert.match(mcpResp.result.content[0].text, pattern);

    const httpRes = await postRoute(info, "/v1/workers/spawn", request);
    assert.equal(httpRes.status, 400);
    assert.match((await httpRes.json()).error, pattern);

    const cli = spawnSync(
      process.execPath,
      [WORKERS_CLI, "spawn", "--id", "w1", "--task", "settings check", "--cwd", repoDir, "--isolation", "shared"],
      { env: iso.env, encoding: "utf8", timeout: 20_000, windowsHide: true },
    );
    assert.equal(cli.status, 1, cli.stderr);
    assert.match(cli.stderr, pattern);

    const board = await mcpRpc(info, 2, "tools/call", { name: "worker_board", arguments: {} });
    assert.equal(board.result.isError, false);
    assert.deepEqual(board.result.structuredContent.workers, []);
    assert.equal(board.result.structuredContent.gateway.running, false);
    assert.equal(fs.existsSync(pidRecordFile), false, "no ACP process may start");
  };

  await assertRefusedEverywhere(/turned off.*\/ignis-onboarding/);
  saveOnboardingState(iso.dirs.brokerData, { workers: { enabled: false } });
  await assertRefusedEverywhere(/turned off.*\/ignis-onboarding/);
  fs.writeFileSync(onboardingFile, "{ broken");
  await assertRefusedEverywhere(/cannot be read.*\/ignis-onboarding/);

  fs.rmSync(onboardingFile);
  saveOnboardingState(iso.dirs.brokerData, { workers: { enabled: true, defaultModel: "deepseek-v4-pro" } });
  const spawnRes = await postRoute(info, "/v1/workers/spawn", request);
  assert.equal(spawnRes.status, 200);
  assert.equal((await spawnRes.json()).model, "deepseek-v4-pro");

  saveOnboardingState(iso.dirs.brokerData, { workers: { enabled: false } });
  const stopResp = await mcpRpc(info, 3, "tools/call", { name: "worker_stop", arguments: { id: "w1" } });
  assert.equal(stopResp.result.isError, false);
  assert.equal(JSON.parse(stopResp.result.content[0].text).state, "stopped");

  await postRoute(info, "/admin/shutdown", {});
  await waitFor(() => daemonProc.exitCode !== null, 15_000);
});
