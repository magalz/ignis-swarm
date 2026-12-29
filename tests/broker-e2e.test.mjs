import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { isPidAlive } from "../scripts/broker/lifecycle.mjs";
import { metaToolsCatalog } from "../scripts/broker/server.mjs";
import { workerToolsCatalog } from "../scripts/workers/mcp-tools.mjs";
import { isolatedEnv, killIfOwn, waitUntil, writeMockStdioServer } from "./helpers.mjs";
import { toolDefinitionProblems } from "./helpers/tool-definitions.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BROKER_ENTRY = path.resolve(__dirname, "..", "scripts", "ignis-broker.mjs");

const CLI_TIMEOUT_MS = 60_000;
const WAIT_MS = 30_000;

const EXPECTED_ANNOTATIONS = {
  broker_list: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  broker_describe: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  broker_call: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  },
  broker_status: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  worker_board: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  worker_spawn: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  },
  worker_send: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  },
  worker_cancel: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: false,
  },
  worker_status: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  worker_wait: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  worker_apply_diff: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: false,
  },
  worker_stop: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  worker_ui_snapshot: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  worker_ui_action: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  },
  worker_ui_settings: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  },
};

test("every tool of the broker declares all four boolean MCP annotation hints", () => {
  const tools = [...metaToolsCatalog(), ...workerToolsCatalog()];
  assert.deepEqual(
    tools.map((t) => t.name),
    Object.keys(EXPECTED_ANNOTATIONS)
  );
  for (const tool of tools) {
    assert.ok(tool.annotations && typeof tool.annotations === "object", `${tool.name} missing annotations`);
    for (const hint of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"]) {
      assert.equal(typeof tool.annotations[hint], "boolean", `${tool.name}.${hint} must be boolean`);
    }
    assert.deepEqual(tool.annotations, EXPECTED_ANNOTATIONS[tool.name], `${tool.name} annotations mismatch`);
  }
});

test("every tool of the broker has a definition a model can choose and fill", () => {
  assert.deepEqual(toolDefinitionProblems([...metaToolsCatalog(), ...workerToolsCatalog()]), []);
});

test("isolatedEnv cleanup stops a daemon the test left running and removes its folder", { timeout: 120_000 }, async () => {
  const iso = isolatedEnv();
  const started = spawnSync(process.execPath, [BROKER_ENTRY, "status", "--json"], {
    encoding: "utf8",
    env: iso.env,
    timeout: CLI_TIMEOUT_MS,
    windowsHide: true,
  });
  let pid = 0;
  let survived = true;
  try {
    assert.equal(started.status, 0, started.stderr);
    pid = JSON.parse(started.stdout).pid;
    assert.ok(isPidAlive(pid), "the lazy-started daemon is running");
  } finally {
    iso.cleanup();
    survived = isPidAlive(pid);
    killIfOwn(pid, iso.dirs.brokerData);
  }
  assert.equal(survived, false, "cleanup stopped the daemon");
  assert.equal(fs.existsSync(iso.dirs.root), false, "the iso folder is gone");
});

test("e2e CLI lazy-starts daemon, imports MCPs with summary list, and mcp-bridge survives daemon kill", { timeout: 180_000 }, async (t) => {
  const iso = isolatedEnv();
  const home = iso.dirs.root;
  const env = iso.env;
  let bridge = null;
  let rl = null;
  // One hook, in this order: the bridge goes first, because it retries and can lazy-spawn a
  // detached daemon; only then is the daemon stopped and the iso folder removed.
  t.after(async () => {
    try {
      if (bridge) {
        const exited = new Promise((resolve) => bridge.once("exit", resolve));
        rl.close();
        bridge.stdin.destroy();
        bridge.kill();
        if (bridge.exitCode === null && bridge.signalCode === null) {
          let timer;
          await Promise.race([exited, new Promise((r) => { timer = setTimeout(r, 10_000); })]).finally(() => clearTimeout(timer));
        }
      }
    } finally {
      try {
        spawnSync(process.execPath, [BROKER_ENTRY, "stop"], {
          encoding: "utf8",
          env,
          timeout: CLI_TIMEOUT_MS,
          windowsHide: true,
        });
      } finally {
        iso.cleanup();
      }
    }
  });
  const mockScript = writeMockStdioServer(home, { label: "pong-node-e2e", banner: false });

  const srcMcp = path.join(home, "mcp_config.json");
  fs.writeFileSync(
    srcMcp,
    JSON.stringify({
      mcpServers: {
        demo: { command: process.execPath, args: [mockScript] },
        remote: { serverUrl: "https://api.example.com/mcp" },
      },
    })
  );

  const imp = spawnSync(process.execPath, [BROKER_ENTRY, "import-mcp", "--from", srcMcp], {
    encoding: "utf8",
    env,
    timeout: CLI_TIMEOUT_MS,
    windowsHide: true,
  });
  assert.equal(imp.status, 0, imp.stderr);
  assert.match(imp.stdout, /Imported 2 server\(s\)/);
  assert.match(imp.stdout, /- demo \[stdio\]/);
  assert.match(imp.stdout, /- remote \[http\]/);

  const st = spawnSync(process.execPath, [BROKER_ENTRY, "status", "--json"], {
    encoding: "utf8",
    env,
    timeout: CLI_TIMEOUT_MS,
    windowsHide: true,
  });
  assert.equal(st.status, 0, st.stderr);
  const stJson = JSON.parse(st.stdout);
  assert.ok(stJson.pid > 0);

  bridge = spawn(process.execPath, [BROKER_ENTRY, "mcp-bridge"], {
    env,
    stdio: ["pipe", "pipe", "ignore"],
    windowsHide: true,
  });

  rl = readline.createInterface({ input: bridge.stdout });

  // The next reply line, or an error when the bridge exits or WAIT_MS passes. The timer is
  // ref'd and cleared on settle, so a silent bridge fails the test instead of hanging it.
  const nextLine = (label) =>
    new Promise((resolve, reject) => {
      const settle = () => {
        clearTimeout(timer);
        bridge.off("exit", onExit);
        rl.off("line", onLine);
      };
      const timer = setTimeout(() => {
        settle();
        reject(new Error(`no bridge reply in ${WAIT_MS} ms: ${label}`));
      }, WAIT_MS);
      const onExit = () => {
        settle();
        reject(new Error(`the bridge exited while waiting for: ${label}`));
      };
      const onLine = (line) => {
        settle();
        resolve(JSON.parse(line));
      };
      bridge.once("exit", onExit);
      rl.once("line", onLine);
    });

  bridge.stdin.write(
    `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1.0" } } })}\n`
  );
  const initResp = await nextLine("initialize");
  assert.equal(initResp.result.serverInfo.name, "ignis-broker");

  bridge.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })}\n`);
  const listResp = await nextLine("tools/list");
  assert.equal(listResp.result.tools.length, 14);
  const brokerTools = listResp.result.tools.filter((tool) => tool.name.startsWith("broker_"));
  assert.equal(brokerTools.length, 4);
  for (const tool of brokerTools) {
    assert.deepEqual(tool.annotations, EXPECTED_ANNOTATIONS[tool.name], `wire ${tool.name} annotations`);
  }

  let nextRpcId = 10;
  const callMetaTool = async (name, args, label) => {
    const id = nextRpcId++;
    bridge.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } })}\n`
    );
    const resp = await nextLine(label);
    assert.equal(resp.id, id);
    return resp;
  };

  const listServersResp = await callMetaTool("broker_list", {}, "broker_list servers");
  assert.equal(listServersResp.result.isError, false);
  const listServersJson = JSON.parse(listServersResp.result.content[0].text);
  assert.deepEqual(
    listServersJson.servers.map((s) => s.name).sort(),
    ["demo", "remote"]
  );

  const listFilteredResp = await callMetaTool(
    "broker_list",
    { server: "demo", filter: "ech" },
    "broker_list filtered tools"
  );
  assert.equal(listFilteredResp.result.isError, false);
  const listFilteredJson = JSON.parse(listFilteredResp.result.content[0].text);
  assert.equal(listFilteredJson.tools.length, 1);
  assert.equal(listFilteredJson.tools[0].name, "echo");
  assert.equal(listFilteredJson.tools[0].summary, "Echo the label and cwd");

  const listMissResp = await callMetaTool(
    "broker_list",
    { server: "demo", filter: "nomatch" },
    "broker_list non-matching filter"
  );
  assert.equal(listMissResp.result.isError, false);
  assert.deepEqual(JSON.parse(listMissResp.result.content[0].text).tools, []);

  const listUnknownResp = await callMetaTool(
    "broker_list",
    { server: "missing" },
    "broker_list unknown server"
  );
  assert.equal(listUnknownResp.result.isError, true);
  assert.match(listUnknownResp.result.content[0].text, /server not found: missing/);

  const describeResp = await callMetaTool(
    "broker_describe",
    { server: "demo", tool: "echo" },
    "broker_describe demo/echo"
  );
  assert.equal(describeResp.result.isError, false);
  const describeJson = JSON.parse(describeResp.result.content[0].text);
  assert.equal(describeJson.schema.name, "echo");
  assert.equal(describeJson.schema.description, "Echo the label and cwd. Extra detail.");
  assert.equal(describeJson.schema.inputSchema.type, "object");

  const describeMissingParam = await callMetaTool(
    "broker_describe",
    { server: "demo" },
    "broker_describe missing tool param"
  );
  assert.equal(describeMissingParam.error.code, -32602);

  const describeUnknownTool = await callMetaTool(
    "broker_describe",
    { server: "demo", tool: "missing" },
    "broker_describe unknown tool"
  );
  assert.equal(describeUnknownTool.result.isError, true);
  assert.match(describeUnknownTool.result.content[0].text, /tool not found: demo\/missing/);

  const callMissingParam = await callMetaTool(
    "broker_call",
    { server: "demo" },
    "broker_call missing tool param"
  );
  assert.equal(callMissingParam.error.code, -32602);

  bridge.stdin.write(
    `${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "broker_call", arguments: { server: "demo", tool: "echo", arguments: {} } } })}\n`
  );
  const call1 = await nextLine("the first broker_call");
  assert.match(call1.result.content[0].text, /^pong-node-e2e:/);

  const statusResp = await callMetaTool("broker_status", {}, "broker_status");
  assert.equal(statusResp.result.isError, false);
  const statusJson = JSON.parse(statusResp.result.content[0].text);
  assert.equal(statusJson.pid, stJson.pid);
  assert.ok(statusJson.servers.some((s) => s.name === "demo"));
  assert.ok(statusJson.pool.some((p) => p.server === "demo" && p.alive));

  const unknownMetaResp = await callMetaTool("broker_unknown", {}, "unknown meta-tool");
  assert.equal(unknownMetaResp.error.code, -32602);

  const stopRes = spawnSync(process.execPath, [BROKER_ENTRY, "stop"], {
    encoding: "utf8",
    env,
    timeout: CLI_TIMEOUT_MS,
    windowsHide: true,
  });
  assert.equal(stopRes.status, 0, stopRes.stderr);
  await waitUntil("the killed daemon to exit", () => !isPidAlive(stJson.pid));

  bridge.stdin.write(
    `${JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "broker_call", arguments: { server: "demo", tool: "echo", arguments: {} } } })}\n`
  );
  const call2 = await nextLine("the broker_call after the daemon stop");
  assert.match(call2.result.content[0].text, /^pong-node-e2e:/);

  bridge.stdin.write("null\n");
  bridge.stdin.write("42\n");
  bridge.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 5, method: "ping" })}\n`);
  const pingAfterNull = await nextLine("ping after null and number lines");
  assert.equal(pingAfterNull.id, 5);

  const listFlagsRes = spawnSync(
    process.execPath,
    [BROKER_ENTRY, "list", "--json", "demo"],
    { encoding: "utf8", env, timeout: CLI_TIMEOUT_MS, windowsHide: true }
  );
  assert.equal(listFlagsRes.status, 0, listFlagsRes.stderr);
  const listFlagsJson = JSON.parse(listFlagsRes.stdout);
  assert.equal(listFlagsJson.tools[0].name, "echo");

  const callFlagsRes = spawnSync(
    process.execPath,
    [BROKER_ENTRY, "call", "--full", "demo", "echo", "--max-bytes=1024"],
    { encoding: "utf8", env, timeout: CLI_TIMEOUT_MS, windowsHide: true }
  );
  assert.equal(callFlagsRes.status, 0, callFlagsRes.stderr);
  assert.match(callFlagsRes.stdout, /pong-node-e2e/);

  const daemonInfo = JSON.parse(fs.readFileSync(path.join(iso.dirs.brokerData, "daemon.json"), "utf8"));
  const badJsonResp = await fetch(`http://127.0.0.1:${daemonInfo.port}/v1/status`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${daemonInfo.token}`,
    },
    body: "{malformed-json",
    signal: AbortSignal.timeout(WAIT_MS),
  });
  assert.equal(badJsonResp.status, 400);

  bridge.stdin.end();
  await waitUntil("the bridge to exit after stdin closed", () => bridge.exitCode !== null || bridge.signalCode !== null);
});
