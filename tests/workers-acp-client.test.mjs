import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import childProcess, { execFileSync } from "node:child_process";
import { EventEmitter, once } from "node:events";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { AcpWorkerClient } from "../scripts/workers/acp-client.mjs";
import { WorkerError } from "../scripts/workers/constants.mjs";
import { WorkerPool } from "../scripts/workers/pool.mjs";
import { BROKER_VERSION } from "../scripts/broker/config.mjs";
import { isPidAlive } from "../scripts/broker/lifecycle.mjs";
import { initGitRepo, killIfOwn, removeTree, waitUntil } from "./helpers.mjs";

const MOCK_ACP_SCRIPT = `
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import readline from "node:readline";

const stateFile = process.env.MOCK_ACP_STATE || "";
const args = process.argv.slice(2);
const recorded = {
  args,
  env: {
    AGY_LLM_GATEWAY_URL: process.env.AGY_LLM_GATEWAY_URL ?? null,
    AGY_LLM_GATEWAY_API_KEY: process.env.AGY_LLM_GATEWAY_API_KEY ?? null,
    AGY_LLM_GATEWAY_WIRE_PROTOCOL: process.env.AGY_LLM_GATEWAY_WIRE_PROTOCOL ?? null,
    DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY ?? null,
    GH_TOKEN: process.env.GH_TOKEN ?? null,
    IGNIS_BROKER_TOKEN: process.env.IGNIS_BROKER_TOKEN ?? null,
  },
  requests: [],
  permissionResponses: [],
  cancelled: false,
};

const pendingServerReqs = new Map();
let nextServerId = 1000;
let activePromptId = null;

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\\n");
}

function lastAnswer(id) {
  const update = { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "last answer" } };
  return [
    { jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-1", update } },
    { jsonrpc: "2.0", id, result: { stopReason: "end_turn" } },
  ].map((msg) => JSON.stringify(msg) + "\\n").join("");
}

function askPermission(params) {
  return new Promise((resolve) => {
    const id = nextServerId++;
    pendingServerReqs.set(id, resolve);
    send({ jsonrpc: "2.0", id, method: "session/request_permission", params });
  });
}

const configPath = process.cwd() + "/.mock-acp-config.json";
let cfg = {};
try {
  cfg = JSON.parse(fs.readFileSync(configPath, "utf8"));
} catch {}

if (cfg.ignoresSigterm) process.on("SIGTERM", () => {});

if (cfg.staysWithChild) {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)", process.cwd()], {
    cwd: os.tmpdir(),
    detached: process.platform === "win32",
    windowsHide: true,
    stdio: "ignore",
  });
  fs.writeFileSync(process.cwd() + "/child.pid", String(child.pid));
}

const rl = readline.createInterface({ input: process.stdin });
if (cfg.endsAfterMs) rl.on("close", () => setTimeout(() => process.exit(0), cfg.endsAfterMs));
rl.on("line", async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }

  if (!("method" in msg) && pendingServerReqs.has(msg.id)) {
    const resolve = pendingServerReqs.get(msg.id);
    pendingServerReqs.delete(msg.id);
    recorded.permissionResponses.push(msg.result ?? msg.error ?? null);
    resolve(msg);
    return;
  }

  recorded.requests.push({ method: msg.method, params: msg.params });

  if (cfg.hangsAt === msg.method) {
    fs.writeFileSync(process.cwd() + "/hangs", "");
    return;
  }

    if (msg.method === "initialize") {
    if (cfg.hangInitialize) return;
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "mock-agy", version: "0.1.0" },
        agentCapabilities: {},
      },
    });
    return;
  }

  if (msg.method === "session/new") {
    const availableModes = Array.isArray(cfg.availableModes)
      ? cfg.availableModes
      : [{ id: "default", name: "Default" }, { id: "accept-edits", name: "Accept Edits" }];
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: "sess-1",
        modes: { currentModeId: "default", availableModes },
      },
    });
    return;
  }

  if (msg.method === "session/set_model") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }

  if (msg.method === "session/set_mode") {
    if (cfg.rejectSetMode) {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "mode not supported" } });
    } else {
      send({ jsonrpc: "2.0", id: msg.id, result: {} });
    }
    return;
  }

  if (msg.method === "session/cancel") {
    recorded.cancelled = true;
    if (activePromptId !== null) {
      const pid = activePromptId;
      activePromptId = null;
      send({
        jsonrpc: "2.0",
        id: pid,
        result: { stopReason: "cancelled" },
      });
    }
    return;
  }

  if (msg.method === "session/prompt") {
    const promptText = msg.params?.prompt?.[0]?.text ?? "";

    if (promptText === "__INSPECT__") {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: JSON.stringify(recorded) },
          },
        },
      });
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: { stopReason: "end_turn" },
      });
      return;
    }

    if (promptText === "__CRASH__") {
      process.stderr.write("fatal crash with token " + (process.env.AGY_LLM_GATEWAY_API_KEY || "") + "\\n");
      process.exit(1);
    }

    if (promptText === "__ANSWER_AND_EXIT__") {
      fs.writeSync(1, lastAnswer(msg.id));
      process.exit(0);
    }

    if (promptText === "__EXIT_WITH_CHILD__") {
      const code = cfg.childAnswersAfterMs
        ? "setTimeout(() => process.stdout.write(process.argv[1]), " + cfg.childAnswersAfterMs + ")"
        : "setTimeout(() => {}, 30000)";
      const child = spawn(process.execPath, ["-e", code, lastAnswer(msg.id), process.cwd()], {
        cwd: os.tmpdir(),
        detached: true,
        windowsHide: true,
        stdio: ["ignore", "inherit", "inherit"],
      });
      fs.writeFileSync(process.cwd() + "/child.pid", String(child.pid));
      fs.writeSync(2, "last words\\n");
      process.exit(3);
    }

    if (promptText === "__HANG_UNTIL_CANCEL__") {
      activePromptId = msg.id;
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-1",
          update: {
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: "working..." },
          },
        },
      });
      return;
    }

    if (promptText === "__TURN__") {
      const turn = cfg.turns.shift();
      for (const update of turn.updates ?? []) {
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-1", update } });
      }
      for (const permission of turn.permissions ?? []) {
        await askPermission(permission);
      }
      if (turn.fail) {
        send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "turn failed" } });
        return;
      }
      if (turn.text) {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "sess-1",
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: turn.text } },
          },
        });
      }
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: turn.stopReason ?? "end_turn" } });
      return;
    }

    if (promptText === "__PERMISSIONS__") {
      const checks = Array.isArray(cfg.permissionChecks) ? cfg.permissionChecks : [];
      const outcomes = [];
      for (const check of checks) {
        const resp = await askPermission(check);
        outcomes.push(resp.result ?? resp.error);
      }
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: JSON.stringify(outcomes) },
          },
        },
      });
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: { stopReason: "end_turn" },
      });
      return;
    }

    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sess-1",
        update: {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "Thinking about " + promptText },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sess-1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc-1",
          title: "Read README",
          kind: "read",
          status: "in_progress",
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sess-1",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc-1",
          status: "completed",
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sess-1",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Hello " },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sess-1",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "world" },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sess-1",
        update: {
          sessionUpdate: "usage_update",
          usage: {
            inputTokens: 120,
            outputTokens: 30,
            cachedReadTokens: 40,
            totalTokens: 190,
          },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        stopReason: "end_turn",
        usage: {
          inputTokens: 120,
          outputTokens: 30,
          cachedReadTokens: 40,
          totalTokens: 190,
        },
      },
    });
  }
});
`;

let tmpRoot;
let mockScriptPath;

function makeWorkspace(config = {}) {
  const dir = fs.mkdtempSync(path.join(tmpRoot, "ws-"));
  fs.writeFileSync(path.join(dir, ".mock-acp-config.json"), JSON.stringify(config), "utf8");
  return dir;
}

function prepareMock() {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ignis-acp-test-"));
  mockScriptPath = path.join(tmpRoot, "mock-agy-acp.mjs");
  fs.writeFileSync(mockScriptPath, MOCK_ACP_SCRIPT, "utf8");
}

function removeMock() {
  if (tmpRoot) {
    removeTree(tmpRoot);
  }
}

describe("AcpWorkerClient", () => {
  before(prepareMock);
  after(removeMock);

  it("accepts the model id of another provider", () => {
    const client = new AcpWorkerClient({ workerId: "w1", cwd: tmpRoot, model: "z-ai/glm-5:free" });
    assert.equal(client.model, "z-ai/glm-5:free");
  });

  it("validates model and permissionMode in constructor", () => {
    assert.throws(
      () =>
        new AcpWorkerClient({
          workerId: "w1",
          cwd: tmpRoot,
          model: "--gpt-4o",
          gatewayUrl: "http://127.0.0.1:4000/v1",
          gatewayToken: "tok-1234",
        }),
      /Invalid worker model/,
    );

    assert.throws(
      () =>
        new AcpWorkerClient({
          workerId: "w1",
          cwd: tmpRoot,
          model: "deepseek-flash",
          gatewayUrl: "http://127.0.0.1:4000/v1",
          gatewayToken: "tok-1234",
          permissionMode: "yolo",
        }),
      /Invalid permission mode/,
    );
  });

  it("uses IGNIS_AGY_CMD, isolates child env via allowlist, and completes ACP handshake", async () => {
    const cwd = makeWorkspace();
    const prevEnv = {
      IGNIS_AGY_CMD: process.env.IGNIS_AGY_CMD,
      DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY,
      GH_TOKEN: process.env.GH_TOKEN,
      IGNIS_BROKER_TOKEN: process.env.IGNIS_BROKER_TOKEN,
    };

    process.env.IGNIS_AGY_CMD = mockScriptPath;
    process.env.DEEPSEEK_API_KEY = "sk-deepseek-parent-secret";
    process.env.GH_TOKEN = "ghp_parent_secret_token";
    process.env.IGNIS_BROKER_TOKEN = "brk_parent_secret";

    const client = new AcpWorkerClient({
      workerId: "w-env",
      cwd,
      model: "deepseek-flash",
      gatewayUrl: "http://127.0.0.1:41234/v1",
      gatewayToken: "gw-secret-token-999",
      permissionMode: "accept-edits",
      sandbox: true,
    });

    try {
      await client.start();
      const res = await client.prompt("__INSPECT__");
      const recorded = JSON.parse(res.text);

      assert.deepEqual(recorded.args, ["acp", "--sandbox", "--disable-telemetry"]);
      assert.equal(recorded.env.AGY_LLM_GATEWAY_URL, "http://127.0.0.1:41234/v1");
      assert.equal(recorded.env.AGY_LLM_GATEWAY_API_KEY, "gw-secret-token-999");
      assert.equal(recorded.env.AGY_LLM_GATEWAY_WIRE_PROTOCOL, "openai");
      assert.equal(recorded.env.DEEPSEEK_API_KEY, null);
      assert.equal(recorded.env.GH_TOKEN, null);
      assert.equal(recorded.env.IGNIS_BROKER_TOKEN, null);

      const methods = recorded.requests.map((r) => r.method);
      assert.deepEqual(methods, [
        "initialize",
        "session/new",
        "session/set_model",
        "session/set_mode",
        "session/prompt",
      ]);
      assert.equal(recorded.requests[0].params.clientInfo.version, BROKER_VERSION);
      assert.equal(recorded.requests[2].params.modelId, "deepseek-flash");
      assert.equal(recorded.requests[3].params.modeId, "accept-edits");
    } finally {
      await client.close();
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it("handles CLI flags and optional session/set_mode across permission modes", async () => {
    const cwdNoMode = makeWorkspace({ availableModes: [{ id: "default", name: "Default" }] });
    const c1 = new AcpWorkerClient({
      workerId: "w-nomode",
      cwd: cwdNoMode,
      model: "deepseek-v4-pro",
      gatewayUrl: "http://127.0.0.1:41234/v1",
      gatewayToken: "gw-tok-1",
      permissionMode: "accept-edits",
      sandbox: false,
      agyCmd: mockScriptPath,
    });
    try {
      await c1.start();
      const r1 = JSON.parse((await c1.prompt("__INSPECT__")).text);
      assert.deepEqual(r1.args, ["acp", "--disable-telemetry"]);
      assert.equal(
        r1.requests.some((r) => r.method === "session/set_mode"),
        false,
      );
    } finally {
      await c1.close();
    }

    const cwdRejectMode = makeWorkspace({ rejectSetMode: true });
    const infoEvents = [];
    const c2 = new AcpWorkerClient({
      workerId: "w-rejectmode",
      cwd: cwdRejectMode,
      model: "deepseek-flash",
      gatewayUrl: "http://127.0.0.1:41234/v1",
      gatewayToken: "gw-tok-2",
      permissionMode: "accept-edits",
      sandbox: true,
      agyCmd: mockScriptPath,
      onEvent: (ev) => {
        if (ev.type === "info") infoEvents.push(ev);
      },
    });
    try {
      await c2.start();
      assert.equal(infoEvents.length >= 1, true);
    } finally {
      await c2.close();
    }

    const cwdSandbox = makeWorkspace();
    const c3 = new AcpWorkerClient({
      workerId: "w-sandbox",
      cwd: cwdSandbox,
      model: "deepseek-flash",
      gatewayUrl: "http://127.0.0.1:41234/v1",
      gatewayToken: "gw-tok-3",
      permissionMode: "sandbox",
      sandbox: true,
      agyCmd: mockScriptPath,
    });
    try {
      await c3.start();
      const r3 = JSON.parse((await c3.prompt("__INSPECT__")).text);
      assert.deepEqual(r3.args, ["acp", "--sandbox", "--disable-telemetry"]);
      assert.equal(
        r3.requests.some((r) => r.method === "session/set_mode"),
        false,
      );
    } finally {
      await c3.close();
    }

    const cwdFull = makeWorkspace();
    const c4 = new AcpWorkerClient({
      workerId: "w-full",
      cwd: cwdFull,
      model: "deepseek-flash",
      gatewayUrl: "http://127.0.0.1:41234/v1",
      gatewayToken: "gw-tok-4",
      permissionMode: "full",
      sandbox: false,
      agyCmd: mockScriptPath,
    });
    try {
      await c4.start();
      const r4 = JSON.parse((await c4.prompt("__INSPECT__")).text);
      assert.deepEqual(r4.args, ["acp", "--dangerously-skip-permissions", "--disable-telemetry"]);
      assert.equal(
        r4.requests.some((r) => r.method === "session/set_mode"),
        false,
      );
    } finally {
      await c4.close();
    }
  });

  it("refuses a command that asks to run outside the sandbox, except in permission mode full", async () => {
    const execute = (fields) => ({
      sessionId: "sess-1",
      toolCall: { toolCallId: "p1", kind: "execute", title: "npm test", ...fields },
      options: [
        { optionId: "allow", name: "Allow", kind: "allow_once" },
        { optionId: "deny", name: "Deny", kind: "reject_once" },
      ],
    });
    const cwd = makeWorkspace({
      permissionChecks: [
        execute({ rawInput: { CommandLine: "npm test" } }),
        execute({ rawInput: { CommandLine: "npm test", BypassSandbox: false } }),
        execute({ rawInput: { CommandLine: "npm test", BypassSandbox: true } }),
        execute({ args: { CommandLine: "npm test", BypassSandbox: true } }),
        execute({ rawInput: { CommandLine: "npm test", bypass_sandbox: "true" } }),
      ],
    });
    for (const [permissionMode, sandbox, expected] of [
      ["accept-edits", true, ["allow", "allow", "deny", "deny", "deny"]],
      ["sandbox", false, ["allow", "allow", "deny", "deny", "deny"]],
      ["full", false, ["allow", "allow", "allow", "allow", "allow"]],
    ]) {
      const reasons = [];
      const client = new AcpWorkerClient({
        workerId: "w-bypass",
        cwd,
        model: "deepseek-flash",
        gatewayUrl: "http://127.0.0.1:41234/v1",
        gatewayToken: "gw-tok-bypass",
        permissionMode,
        sandbox,
        agyCmd: mockScriptPath,
        onEvent: (event) => {
          if (event.data?.event === "permission") reasons.push(event.data.reason);
        },
      });
      try {
        await client.start();
        const outcomes = JSON.parse((await client.prompt("__PERMISSIONS__")).text);
        assert.deepEqual(outcomes.map(({ outcome }) => outcome.optionId), expected, permissionMode);
        assert.deepEqual(
          reasons.map((reason) => reason === "execute outside the sandbox denied"),
          expected.map((option) => option === "deny"),
          permissionMode,
        );
      } finally {
        await client.close();
      }
    }
  });

  it("enforces deterministic session/request_permission gate by kind and workspace boundary", async () => {
    const stdOptions = [
      { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
      { optionId: "reject-once", name: "Reject once", kind: "reject_once" },
    ];

    const cwdAccept = makeWorkspace({
      permissionChecks: [
        {
          sessionId: "sess-1",
          toolCall: { toolCallId: "p1", kind: "read", locations: [{ path: "README.md" }] },
          options: stdOptions,
        },
        {
          sessionId: "sess-1",
          toolCall: { toolCallId: "p2", kind: "edit", locations: [{ path: "src/app.mjs" }] },
          options: stdOptions,
        },
        {
          sessionId: "sess-1",
          toolCall: { toolCallId: "p3", kind: "write", locations: [{ path: "../outside.txt" }] },
          options: stdOptions,
        },
        {
          sessionId: "sess-1",
          toolCall: { toolCallId: "p4", kind: "edit" },
          options: stdOptions,
        },
        {
          sessionId: "sess-1",
          toolCall: { toolCallId: "p5", kind: "execute", title: "Run tests" },
          options: stdOptions,
        },
        {
          sessionId: "sess-1",
          toolCall: { toolCallId: "p6", kind: "edit", rawInput: { file_path: "../escaped-raw.txt" } },
          options: stdOptions,
        },
      ],
    });

    const cAcceptSandboxed = new AcpWorkerClient({
      workerId: "w-perm-1",
      cwd: cwdAccept,
      model: "deepseek-flash",
      gatewayUrl: "http://127.0.0.1:41234/v1",
      gatewayToken: "gw-tok-p1",
      permissionMode: "accept-edits",
      sandbox: true,
      agyCmd: mockScriptPath,
    });
    try {
      await cAcceptSandboxed.start();
      const outcomes = JSON.parse((await cAcceptSandboxed.prompt("__PERMISSIONS__")).text);
      assert.equal(outcomes[0].outcome.optionId, "allow-once");
      assert.equal(outcomes[1].outcome.optionId, "allow-once");
      assert.equal(outcomes[2].outcome.optionId, "reject-once");
      assert.equal(outcomes[3].outcome.optionId, "reject-once");
      assert.equal(outcomes[4].outcome.optionId, "allow-once");
      assert.equal(outcomes[5].outcome.optionId, "reject-once");
    } finally {
      await cAcceptSandboxed.close();
    }

    const cAcceptUnsandboxed = new AcpWorkerClient({
      workerId: "w-perm-2",
      cwd: cwdAccept,
      model: "deepseek-flash",
      gatewayUrl: "http://127.0.0.1:41234/v1",
      gatewayToken: "gw-tok-p2",
      permissionMode: "accept-edits",
      sandbox: false,
      agyCmd: mockScriptPath,
    });
    try {
      await cAcceptUnsandboxed.start();
      const outcomes = JSON.parse((await cAcceptUnsandboxed.prompt("__PERMISSIONS__")).text);
      assert.equal(outcomes[4].outcome.optionId, "reject-once");
    } finally {
      await cAcceptUnsandboxed.close();
    }

    const cwdSandbox = makeWorkspace({
      permissionChecks: [
        {
          sessionId: "sess-1",
          toolCall: { toolCallId: "s1", kind: "fetch", title: "Fetch URL" },
          options: stdOptions,
        },
        {
          sessionId: "sess-1",
          toolCall: { toolCallId: "s2", kind: "edit", locations: [{ path: path.join(tmpRoot, "escaped.txt") }] },
          options: stdOptions,
        },
        {
          sessionId: "sess-1",
          toolCall: { toolCallId: "s3", kind: "execute", title: "Run build" },
          options: stdOptions,
        },
      ],
    });
    const cSandbox = new AcpWorkerClient({
      workerId: "w-perm-3",
      cwd: cwdSandbox,
      model: "deepseek-flash",
      gatewayUrl: "http://127.0.0.1:41234/v1",
      gatewayToken: "gw-tok-p3",
      permissionMode: "sandbox",
      sandbox: true,
      agyCmd: mockScriptPath,
    });
    try {
      await cSandbox.start();
      const outcomes = JSON.parse((await cSandbox.prompt("__PERMISSIONS__")).text);
      assert.equal(outcomes[0].outcome.optionId, "reject-once");
      assert.equal(outcomes[1].outcome.optionId, "reject-once");
      assert.equal(outcomes[2].outcome.optionId, "allow-once");
    } finally {
      await cSandbox.close();
    }

    const cFull = new AcpWorkerClient({
      workerId: "w-perm-4",
      cwd: cwdSandbox,
      model: "deepseek-flash",
      gatewayUrl: "http://127.0.0.1:41234/v1",
      gatewayToken: "gw-tok-p4",
      permissionMode: "full",
      sandbox: false,
      agyCmd: mockScriptPath,
    });
    try {
      await cFull.start();
      const outcomes = JSON.parse((await cFull.prompt("__PERMISSIONS__")).text);
      assert.equal(outcomes[0].outcome.optionId, "allow-once");
      assert.equal(outcomes[1].outcome.optionId, "allow-once");
      assert.equal(outcomes[2].outcome.optionId, "allow-once");
    } finally {
      await cFull.close();
    }
  });

  it("denies writes escaping cwd through a symlink or junction and allows canonicalized cwd aliases", async () => {
    const stdOptions = [
      { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
      { optionId: "reject-once", name: "Reject once", kind: "reject_once" },
    ];
    const linkType = process.platform === "win32" ? "junction" : "dir";
    const outsideDir = fs.mkdtempSync(path.join(tmpRoot, "outside-"));
    const existingOutside = path.join(outsideDir, "existing.txt");
    fs.writeFileSync(existingOutside, "secret", "utf8");

    const cwd = makeWorkspace({});
    const escapeLink = path.join(cwd, "linked-out");
    fs.symlinkSync(outsideDir, escapeLink, linkType);

    const cwdAlias = path.join(tmpRoot, `alias-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    fs.symlinkSync(cwd, cwdAlias, linkType);

    const realCwd = fs.realpathSync(cwd);
    const config = {
      permissionChecks: [
        {
          sessionId: "sess-1",
          toolCall: { toolCallId: "sym-1", kind: "edit", locations: [{ path: "linked-out/existing.txt" }] },
          options: stdOptions,
        },
        {
          sessionId: "sess-1",
          toolCall: { toolCallId: "sym-2", kind: "write", locations: [{ path: path.join(escapeLink, "nested", "new.txt") }] },
          options: stdOptions,
        },
        {
          sessionId: "sess-1",
          toolCall: { toolCallId: "sym-3", kind: "edit", locations: [{ path: path.join(realCwd, "inside-new.txt") }] },
          options: stdOptions,
        },
      ],
    };
    fs.writeFileSync(path.join(cwd, ".mock-acp-config.json"), JSON.stringify(config), "utf8");

    const client = new AcpWorkerClient({
      workerId: "w-perm-symlink",
      cwd: cwdAlias,
      model: "deepseek-flash",
      gatewayUrl: "http://127.0.0.1:41234/v1",
      gatewayToken: "gw-tok-sym",
      permissionMode: "accept-edits",
      sandbox: true,
      agyCmd: mockScriptPath,
    });
    try {
      await client.start();
      const outcomes = JSON.parse((await client.prompt("__PERMISSIONS__")).text);
      assert.equal(outcomes[0].outcome.optionId, "reject-once");
      assert.equal(outcomes[1].outcome.optionId, "reject-once");
      assert.equal(outcomes[2].outcome.optionId, "allow-once");
    } finally {
      await client.close();
      fs.rmSync(escapeLink, { recursive: true, force: true });
      fs.rmSync(cwdAlias, { recursive: true, force: true });
    }
  });

  it("streams normalized session/update events and resolves prompt result", async () => {
    const cwd = makeWorkspace();
    const events = [];
    const client = new AcpWorkerClient({
      workerId: "w-stream",
      cwd,
      model: "deepseek-flash",
      gatewayUrl: "http://127.0.0.1:41234/v1",
      gatewayToken: "gw-tok-stream",
      agyCmd: mockScriptPath,
      onEvent: (ev) => events.push(ev),
    });

    try {
      await client.start();
      const result = await client.prompt("hello");
      assert.equal(result.stopReason, "end_turn");
      assert.equal(result.text, "Hello world");
      assert.deepEqual(result.usage, {
        inputTokens: 120,
        outputTokens: 30,
        cachedReadTokens: 40,
        totalTokens: 190,
      });

      const types = events.map((e) => e.type);
      assert.deepEqual(types, ["thought", "tool_call", "tool_update", "message", "message", "usage"]);
      for (let i = 0; i < events.length; i += 1) {
        assert.equal(events[i].seq, i + 1);
        assert.equal(typeof events[i].ts, "string");
        assert.equal(Number.isNaN(Date.parse(events[i].ts)), false);
      }
      assert.equal(events[0].data.text, "Thinking about hello");
      assert.equal(events[1].data.toolCallId, "tc-1");
      assert.equal(events[2].data.status, "completed");
    } finally {
      await client.close();
    }
  });

  it("handles a session/update with unescaped U+2028 and U+2029 whole", async () => {
    const text = "a\u2028b\u2029c";
    const { results, events } = await runTurns({ cwd: makeWorkspace(), turns: [{ text }] });
    assert.equal(results[0].text, text);
    assert.deepEqual(events.filter((ev) => ev.type === "message").map((ev) => ev.data.text), [text]);
  });

  it("sends a prompt with U+2028 and U+2029 whole to a program that reads with readline", async () => {
    const events = [];
    const client = new AcpWorkerClient({
      workerId: "w-separators",
      cwd: makeWorkspace(),
      model: "deepseek-flash",
      gatewayUrl: "http://127.0.0.1:41234/v1",
      gatewayToken: "gw-tok-separators",
      agyCmd: mockScriptPath,
      onEvent: (ev) => events.push(ev),
    });
    try {
      await client.start();
      let timer;
      const late = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("the prompt got no answer")), 5000);
      });
      await Promise.race([client.prompt("a\u2028b\u2029c"), late]).finally(() => clearTimeout(timer));
      assert.equal(events[0].data.text, "Thinking about a\u2028b\u2029c");
    } finally {
      await client.close();
    }
  });

  it("emits no event after close(), even when more updates have already arrived", async () => {
    const updates = Array.from({ length: 100 }, (_, i) => ({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: `part ${i}` },
    }));
    const events = [];
    let closing;
    let notifyExit;
    const exited = new Promise((resolve) => {
      notifyExit = resolve;
    });
    const client = new AcpWorkerClient({
      workerId: "w-close",
      cwd: makeWorkspace({ turns: [{ updates }] }),
      model: "deepseek-flash",
      gatewayUrl: "http://127.0.0.1:41234/v1",
      gatewayToken: "gw-tok-close",
      agyCmd: mockScriptPath,
      onEvent: (ev) => {
        events.push(ev.data.text);
        closing ??= client.close();
      },
      onExit: notifyExit,
    });

    try {
      await client.start();
      await assert.rejects(client.prompt("__TURN__"), /client closed/);
      await closing;
      await exited;
      assert.deepEqual(events, ["part 0"]);
    } finally {
      await client.close();
    }
  });

  it("sends session/cancel on cancel() and resolves active prompt as cancelled", async () => {
    const cwd = makeWorkspace();
    let sawThought = false;
    let notifyThought;
    const thoughtReady = new Promise((resolve) => {
      notifyThought = resolve;
    });

    const client = new AcpWorkerClient({
      workerId: "w-cancel",
      cwd,
      model: "deepseek-flash",
      gatewayUrl: "http://127.0.0.1:41234/v1",
      gatewayToken: "gw-tok-cancel",
      agyCmd: mockScriptPath,
      onEvent: (ev) => {
        if (ev.type === "thought" && !sawThought) {
          sawThought = true;
          notifyThought();
        }
      },
    });

    try {
      await client.start();
      const promptPromise = client.prompt("__HANG_UNTIL_CANCEL__");
      await thoughtReady;
      await client.cancel();
      const res = await promptPromise;
      assert.equal(res.stopReason, "cancelled");
    } finally {
      await client.close();
    }
  });

  it("rejects pending prompt cleanly on unexpected child exit, redacts token, and invokes onExit once", async () => {
    const cwd = makeWorkspace();
    const exits = [];
    const secretToken = "gw-super-secret-token-xyz";
    const client = new AcpWorkerClient({
      workerId: "w-crash",
      cwd,
      model: "deepseek-flash",
      gatewayUrl: "http://127.0.0.1:41234/v1",
      gatewayToken: secretToken,
      agyCmd: mockScriptPath,
      onExit: (info) => exits.push(info),
    });

    try {
      await client.start();
      await assert.rejects(
        () => client.prompt("__CRASH__"),
        (err) => {
          assert.equal(err instanceof Error, true);
          assert.equal(err.message.includes("fatal crash"), true);
          assert.equal(err.message.includes(secretToken), false);
          return true;
        },
      );
      assert.equal(exits.length, 1);
      assert.equal(exits[0].code, 1);
    } finally {
      await client.close();
      await client.close();
    }
  });

  it("enforces startupTimeoutMs and rejects prompt when not started", async () => {
    const cwd = makeWorkspace({ hangInitialize: true });
    const client = new AcpWorkerClient({
      workerId: "w-timeout",
      cwd,
      model: "deepseek-flash",
      gatewayUrl: "http://127.0.0.1:41234/v1",
      gatewayToken: "gw-tok-timeout",
      agyCmd: mockScriptPath,
      startupTimeoutMs: 150,
    });

    await assert.rejects(() => client.prompt("too early"), /not started/i);
    await assert.rejects(() => client.start(), /timed out/i);
    await client.close();
  });
});

const REAL_OPTIONS = [
  { optionId: "allow", name: "Allow", kind: "allow_once" },
  { optionId: "deny", name: "Deny", kind: "reject_once" },
];
const LINK_TYPE = process.platform === "win32" ? "junction" : "dir";
const REAL_TURN_USAGE = {
  inputTokens: 7580,
  outputTokens: 383,
  cachedReadTokens: 12160,
  cachedWriteTokens: 0,
  thoughtTokens: 308,
  totalTokens: 20123,
};
const NORMALIZED_TURN_USAGE = {
  inputTokens: 7580,
  outputTokens: 383,
  cachedReadTokens: 12160,
  totalTokens: 20123,
};
const REAL_USAGE_UPDATE = {
  sessionUpdate: "usage_update",
  used: 20123,
  size: 200000,
  _meta: { antigravity: { turnUsage: REAL_TURN_USAGE } },
};
const SIZE_ONLY_UPDATE = { sessionUpdate: "usage_update", used: 0, size: 200000 };

function request(toolCall, options = REAL_OPTIONS) {
  return { sessionId: "sess-1", toolCall: { toolCallId: "call-1", ...toolCall }, options };
}

function realFileRequest(name, kind, target, extraInput = {}) {
  const rawInput = { Path: target, ...extraInput };
  const toolCall = {
    sessionUpdate: "tool_call",
    toolCallId: "call_00_DOpwJ4Q39nwPrUYyfzMB7293",
    name,
    args: rawInput,
    status: "pending",
    kind,
    title: `File ${path.basename(target)}`,
    locations: [{ path: target }],
    rawInput,
  };
  if (kind === "edit") {
    toolCall.content = [{ type: "diff", path: target, newText: extraInput.Content }];
  }
  return { sessionId: "sess-1", toolCall, options: REAL_OPTIONS };
}

function realCommandRequest(commandLine) {
  const rawInput = { CommandLine: commandLine };
  return {
    sessionId: "sess-1",
    toolCall: {
      sessionUpdate: "tool_call",
      toolCallId: "call_00_command",
      name: "run_command",
      args: rawInput,
      status: "pending",
      kind: "execute",
      title: commandLine,
      rawInput,
    },
    options: REAL_OPTIONS,
  };
}

function makeRepoWithOutside() {
  const root = fs.mkdtempSync(path.join(tmpRoot, "case-"));
  const cwd = path.join(root, "Repo");
  const outside = path.join(root, "outside");
  fs.mkdirSync(cwd);
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(cwd, "notes.txt"), "inside", "utf8");
  fs.writeFileSync(path.join(outside, "other.txt"), "outside", "utf8");
  return { root, cwd, inside: path.join(cwd, "notes.txt"), outside: path.join(outside, "other.txt") };
}

async function runTurns({ cwd, turns, ...clientOptions }) {
  fs.writeFileSync(path.join(cwd, ".mock-acp-config.json"), JSON.stringify({ turns }), "utf8");
  const events = [];
  const client = new AcpWorkerClient({
    workerId: "w-turns",
    cwd,
    model: "deepseek-flash",
    gatewayUrl: "http://127.0.0.1:41234/v1",
    gatewayToken: "gw-tok-turns",
    agyCmd: mockScriptPath,
    onEvent: (ev) => events.push(ev),
    ...clientOptions,
  });
  try {
    await client.start();
    const results = [];
    for (let i = 0; i < turns.length; i += 1) {
      results.push(await client.prompt("__TURN__"));
    }
    return { results, events };
  } finally {
    await client.close();
  }
}

async function decide(cwd, requests, clientOptions = {}) {
  const { events } = await runTurns({
    cwd,
    turns: [{ permissions: requests, text: "done" }],
    ...clientOptions,
  });
  return events.filter((ev) => ev.data?.event === "permission").map((ev) => ev.data);
}

async function assertDecisions(cwd, table, clientOptions) {
  const decisions = await decide(cwd, table.map((row) => row.request), clientOptions);
  assert.deepEqual(
    decisions.map((entry, i) => `${table[i].name}: ${entry.decision} ${entry.optionId}`),
    table.map((row) => `${row.name}: ${row.allow ? "allow allow" : "deny deny"}`),
  );
  return decisions;
}

function makeUnstartedClient(clientOptions = {}) {
  const answers = [];
  const events = [];
  const client = new AcpWorkerClient({
    workerId: "w-unstarted",
    cwd: tmpRoot,
    model: "deepseek-flash",
    gatewayUrl: "http://127.0.0.1:41234/v1",
    gatewayToken: "gw-tok-unstarted",
    onEvent: (ev) => events.push(ev),
    ...clientOptions,
  });
  client._write = (message) => answers.push(message);
  const receive = (message) => client._handleStdoutLine(JSON.stringify({ jsonrpc: "2.0", ...message }));
  return { client, answers, events, receive };
}

function answerRequests(requests, clientOptions) {
  const { answers, receive } = makeUnstartedClient(clientOptions);
  requests.forEach((params, id) => receive({ id, method: "session/request_permission", params }));
  return answers.map(({ id, result }) => `${id} ${result.outcome.optionId}`);
}

function readRequest(target) {
  return request({ kind: "read", locations: [{ path: target }] });
}

function forEachKind(targets, allow) {
  return ["read", "search", "edit"].flatMap((kind) =>
    targets.map((target) => ({
      name: `${kind} ${JSON.stringify(target)}`,
      request: request({ kind, locations: [{ path: target }] }),
      allow,
    })),
  );
}

function decideOnShare(t, cwd, realCwd, targets) {
  const bare = (target) => target.replace(/\\+$/, "").toLowerCase();
  const lookups = [];
  const lookUp = (answer) => (target) => {
    lookups.push(bare(target));
    return answer(target);
  };
  const missing = () => {
    throw Object.assign(new Error("not found"), { code: "ENOENT" });
  };
  t.mock.method(fs, "existsSync", lookUp((target) => [bare(cwd), bare(realCwd)].includes(bare(target))));
  t.mock.method(fs, "lstatSync", lookUp(missing));
  t.mock.method(fs.realpathSync, "native", lookUp(() => realCwd));
  const answers = answerRequests(targets.map(readRequest), { cwd });
  t.mock.restoreAll();
  assert.deepEqual(lookups.filter((target) => target.includes("other.invalid")), []);
  return answers.map((answer) => answer.split(" ")[1]);
}

describe("AcpWorkerClient permission requests", () => {
  before(prepareMock);
  after(removeMock);

  it("decides a read, an edit and a command in the exact shape agy sends", async () => {
    const { cwd, inside, outside } = makeRepoWithOutside();
    const table = [
      { name: "read inside", request: realFileRequest("read_file", "read", inside), allow: true },
      { name: "read outside", request: realFileRequest("read_file", "read", outside), allow: false },
      { name: "edit inside", request: realFileRequest("write_file", "edit", inside, { Content: "x" }), allow: true },
      { name: "edit outside", request: realFileRequest("write_file", "edit", outside, { Content: "x" }), allow: false },
    ];
    const command = { name: "command", request: realCommandRequest("npm test") };
    await assertDecisions(cwd, [...table, { ...command, allow: true }], { sandbox: true });
    await assertDecisions(cwd, [...table, { ...command, allow: false }], { sandbox: false });
  });

  it("judges a command by the sandbox that agy runs in, which the mode sandbox always turns on", async () => {
    const { cwd } = makeRepoWithOutside();
    const cases = [
      { permissionMode: "sandbox", sandbox: false, allow: true },
      { permissionMode: "sandbox", sandbox: true, allow: true },
      { permissionMode: "accept-edits", sandbox: false, allow: false },
      { permissionMode: "accept-edits", sandbox: true, allow: true },
    ];
    for (const { allow, ...options } of cases) {
      const name = `${options.permissionMode}, sandbox ${options.sandbox}`;
      await assertDecisions(cwd, [{ name, request: realCommandRequest("npm test"), allow }], options);
      const client = new AcpWorkerClient({ cwd, model: "deepseek-flash", agyCmd: mockScriptPath, ...options });
      try {
        await client.start();
        const { args } = JSON.parse((await client.prompt("__INSPECT__")).text);
        assert.equal(args.includes("--sandbox"), allow, name);
      } finally {
        await client.close();
      }
    }
  });

  it("refuses a read that leaves the workspace by any form of path", async () => {
    const { cwd, outside } = makeRepoWithOutside();
    fs.symlinkSync(path.dirname(outside), path.join(cwd, "linked-out"), LINK_TYPE);
    fs.symlinkSync(path.join(cwd, "..", "missing"), path.join(cwd, "dangling"), LINK_TYPE);
    const read = (target) => request({ kind: "read", locations: [{ path: target }] });
    await assertDecisions(cwd, [
      { name: "absolute", request: read(outside), allow: false },
      { name: "parent", request: read("../outside/other.txt"), allow: false },
      { name: "file URI", request: read(pathToFileURL(outside).href), allow: false },
      { name: "invalid file URI", request: read("file:///%2F"), allow: false },
      { name: "other scheme", request: read("vscode://file/notes.txt"), allow: false },
      { name: "home", request: read("~/x"), allow: false },
      { name: "directory link", request: read("linked-out/other.txt"), allow: false },
      { name: "dangling link", request: read("dangling/other.txt"), allow: false },
      { name: "AbsolutePath", request: request({ kind: "read", rawInput: { AbsolutePath: outside } }), allow: false },
    ]);
  });

  it("refuses a write to the home folder or to a URI outside the workspace", async () => {
    const { cwd, outside } = makeRepoWithOutside();
    const edit = (target) => request({ kind: "edit", locations: [{ path: target }] });
    await assertDecisions(cwd, [
      { name: "home", request: edit("~/x"), allow: false },
      { name: "file URI", request: edit(pathToFileURL(outside).href), allow: false },
      { name: "other scheme", request: edit("https://example.com/x"), allow: false },
    ]);
  });

  it("allows a read inside the workspace by any form of path", async () => {
    const { cwd, inside } = makeRepoWithOutside();
    const read = (target) => request({ kind: "read", locations: [{ path: target }] });
    const table = [
      { name: "relative", request: read("notes.txt"), allow: true },
      { name: "absolute", request: read(inside), allow: true },
      { name: "file URI", request: read(pathToFileURL(inside).href), allow: true },
      { name: "missing file", request: read("missing/new.txt"), allow: true },
      { name: "workspace itself", request: read(cwd), allow: true },
    ];
    if (process.platform === "win32") {
      table.push(
        { name: "letter case", request: read(inside.toUpperCase()), allow: true },
        { name: "slash before the drive", request: read(`/${inside.replaceAll("\\", "/")}`), allow: true },
      );
    }
    await assertDecisions(cwd, table);
  });

  it(
    "refuses a read outside when the drive letter has a slash before it",
    { skip: process.platform !== "win32" },
    async () => {
      const { cwd, outside } = makeRepoWithOutside();
      const target = `/${outside.replaceAll("\\", "/")}`;
      await assertDecisions(cwd, [
        { name: "outside", request: request({ kind: "read", locations: [{ path: target }] }), allow: false },
      ]);
    },
  );

  it(
    "refuses a path on another network share without looking it up",
    { skip: process.platform !== "win32" },
    async (t) => {
      const { cwd } = makeRepoWithOutside();
      const lookups = [];
      const watch = (owner, name, answer) => {
        const original = owner[name];
        t.mock.method(owner, name, (target, ...rest) => {
          if (!/^[\\/]{2}/.test(String(target))) return original.call(owner, target, ...rest);
          lookups.push(String(target));
          return answer(target);
        });
      };
      const missing = () => {
        throw Object.assign(new Error("not found"), { code: "ENOENT" });
      };
      watch(fs, "existsSync", () => false);
      watch(fs, "lstatSync", missing);
      watch(fs.realpathSync, "native", missing);
      const forms = [
        "\\\\host.invalid\\share\\x.txt",
        "//host.invalid/share/x.txt",
        "file://host.invalid/share/x.txt",
        "\\\\?\\UNC\\host.invalid\\share\\x.txt",
      ];
      await assertDecisions(
        cwd,
        ["read", "search", "edit"].flatMap((kind) =>
          forms.map((target) => ({
            name: `${kind} ${target}`,
            request: request({ kind, locations: [{ path: target }] }),
            allow: false,
          })),
        ),
      );
      assert.deepEqual(lookups, []);
    },
  );

  it(
    "keeps the files of a workspace that is itself on a network share",
    { skip: process.platform !== "win32" },
    (t) => {
      assert.deepEqual(
        decideOnShare(t, "\\\\srv.invalid\\share\\repo", "\\\\real.invalid\\data\\repo", [
          "notes.txt",
          "\\\\real.invalid\\data\\repo\\notes.txt",
          "\\\\SRV.invalid\\share\\repo",
          "\\\\srv.invalid\\share\\else.txt",
          "\\\\other.invalid\\share\\repo\\notes.txt",
        ]),
        ["allow", "allow", "allow", "deny", "deny"],
      );
      assert.deepEqual(
        decideOnShare(t, "\\\\srv.invalid\\share", "\\\\srv.invalid\\share", [
          "notes.txt",
          "\\\\srv.invalid\\share\\notes.txt",
          "\\\\other.invalid\\share\\notes.txt",
        ]),
        ["allow", "allow", "deny"],
      );
    },
  );

  it(
    "keeps the files of a workspace that is the root of a share under another name",
    { skip: process.platform !== "win32" },
    (t) => {
      assert.deepEqual(
        decideOnShare(t, "\\\\srv.invalid\\share", "\\\\real.invalid\\data", [
          "notes.txt",
          "\\\\real.invalid\\data\\notes.txt",
          "\\\\other.invalid\\data\\notes.txt",
        ]),
        ["allow", "allow", "deny"],
      );
    },
  );

  for (const realCwd of ["\\\\srv.invalid\\share\\repo", "\\\\?\\UNC\\srv.invalid\\share\\repo"]) {
    it(
      `looks nothing up on another host for a share in the long form with the real path ${realCwd}`,
      { skip: process.platform !== "win32" },
      (t) => {
        assert.deepEqual(
          decideOnShare(t, "\\\\?\\UNC\\srv.invalid\\share\\repo", realCwd, [
            "notes.txt",
            "\\\\?\\UNC\\srv.invalid\\share\\repo\\notes.txt",
            "//?/unc/SRV.invalid/share/repo",
            "\\\\?\\UNC\\srv.invalid\\share\\else.txt",
            "\\\\?\\UNC\\srv.invalid\\else\\repo\\notes.txt",
            "\\\\?\\UNC\\other.invalid\\share\\repo\\notes.txt",
            "//?/unc/other.invalid/share/repo/notes.txt",
            "\\\\?\\UNC\\other.invalid",
            "..\\..\\..\\other.invalid\\share\\repo\\notes.txt",
          ]),
          ["allow", "allow", "allow", "deny", "deny", "deny", "deny", "deny", "deny"],
        );
      },
    );
  }

  it(
    "allows the files of a workspace given in the long form",
    { skip: process.platform !== "win32" },
    () => {
      const { cwd, inside, outside } = makeRepoWithOutside();
      const long = (target) => `\\\\?\\${target}`;
      const targets = ["notes.txt", "new/../notes.txt", inside, long(inside), pathToFileURL(inside).href, outside, long(outside)];
      assert.deepEqual(
        answerRequests(targets.map(readRequest), { cwd: long(cwd) }),
        ["0 allow", "1 allow", "2 allow", "3 allow", "4 allow", "5 deny", "6 deny"],
      );
    },
  );

  it(
    "refuses a file URL that goes up from a link that leaves the workspace",
    { skip: process.platform === "win32" },
    async () => {
      const { cwd, outside } = makeRepoWithOutside();
      const deep = path.join(path.dirname(outside), "deep");
      fs.mkdirSync(deep);
      fs.symlinkSync(deep, path.join(cwd, "linked-deep"), LINK_TYPE);
      const link = `file://${cwd}/linked-deep`;
      const ups = ["/../", "/%2e%2e/", "/.%2E/", "/%2e./", "\\..\\", "/.\t./", "/%2\ne./"];
      const targets = ups.map((up) => `${link}${up}other.txt`);
      targets.push(`${link}/..\x01`, `${link}/..\0`, `${link}/%2e%2e\x1f`);
      targets.push(`${link}/..`, `${link}/..?x`, `${link}/..#x`, `FILE:${cwd}/linked-deep/../other.txt`);
      await assertDecisions(cwd, forEachKind(targets, false));
    },
  );

  it("refuses a path with a control character, which a URL parser would drop", async () => {
    const { cwd, outside } = makeRepoWithOutside();
    const url = pathToFileURL(outside).href;
    const targets = [`\x01${url}`, `\0${url}`, url.replace("file:", "fi\tle:"), url.replace("file:", "file\n:"), "notes\x1f.txt"];
    await assertDecisions(cwd, forEachKind(targets, false));
  });

  it("refuses a relative path that leaves the workspace from the link the workspace was given as", async () => {
    const { root, cwd } = makeRepoWithOutside();
    const elsewhere = path.join(root, "elsewhere");
    fs.mkdirSync(path.join(elsewhere, "Repo"), { recursive: true });
    fs.writeFileSync(path.join(elsewhere, "Repo", "notes.txt"), "outside", "utf8");
    const alias = path.join(elsewhere, "alias");
    fs.symlinkSync(cwd, alias, LINK_TYPE);
    await assertDecisions(alias, forEachKind(["../Repo/notes.txt", "../Repo/new.txt", "../alias/notes.txt"], false));
  });

  it("allows a path with .. in a workspace that is reached through a link", async () => {
    const { root, cwd } = makeRepoWithOutside();
    fs.mkdirSync(path.join(cwd, "src"));
    const alias = path.join(root, "alias");
    fs.symlinkSync(cwd, alias, LINK_TYPE);
    const targets = ["src/../notes.txt", "new/../notes.txt", "../Repo/notes.txt", `${alias}/src/../notes.txt`];
    await assertDecisions(alias, forEachKind(targets, true));
  });

  it("allows names with spaces, dots and characters outside ASCII", async () => {
    const { cwd } = makeRepoWithOutside();
    const folder = path.join(cwd, "a\u00e7\u00e3o \u65e5\u672c");
    fs.mkdirSync(folder);
    const targets = ["my notes.txt", "..notes.txt", "a..b.txt", "...x"].flatMap((name) => {
      const file = path.join(folder, name);
      const url = pathToFileURL(file).href;
      return [file, path.relative(cwd, file), url, decodeURI(url)];
    });
    if (process.platform === "win32") targets.push(`${pathToFileURL(folder).href}/../notes.txt`);
    await assertDecisions(cwd, forEachKind(targets, true));
  });

  for (const [name, kind] of [
    ["an object without toString", { toString: null }],
    ["an object", {}],
    ["a number", 7],
    ["an array", ["read"]],
  ]) {
    it(`refuses a kind that is ${name}, answers it and goes on`, () => {
      const locations = [{ path: "notes.txt" }];
      const requests = [
        request({ kind, locations }),
        { ...request({ locations }), kind },
        request({ kind: "read", locations }),
      ];
      for (const permissionMode of ["accept-edits", "sandbox"]) {
        assert.deepEqual(answerRequests(requests, { permissionMode }), ["0 deny", "1 deny", "2 allow"]);
      }
      assert.deepEqual(answerRequests(requests, { permissionMode: "full" }), ["0 allow", "1 allow", "2 allow"]);
    });
  }

  it("refuses a link that leaves the workspace under another spelling of its name", async () => {
    const { cwd, outside } = makeRepoWithOutside();
    const folder = path.dirname(outside);
    fs.symlinkSync(folder, path.join(cwd, "linked-out"), LINK_TYPE);
    fs.symlinkSync(folder, path.join(cwd, "spaced\u00a0"), LINK_TYPE);
    const targets = ["spaced\u00a0", path.join(cwd, "spaced\u00a0"), ` ${outside}`, `${outside} `];
    if (process.platform === "win32") {
      targets.push("linked-out.", "linked-out./other.txt", "linked-out../other.txt", "linked-out /other.txt");
    } else {
      fs.mkdirSync(path.join(folder, "deep"));
      fs.symlinkSync(path.join(folder, "deep"), path.join(cwd, "linked-deep"), LINK_TYPE);
      targets.push("linked-deep/../other.txt", path.join(cwd, "linked-deep") + "/../other.txt");
    }
    await assertDecisions(
      cwd,
      ["read", "search", "edit"].flatMap((kind) =>
        targets.map((target) => ({
          name: `${kind} [${target}]`,
          request: request({ kind, locations: [{ path: target }] }),
          allow: false,
        })),
      ),
    );
  });

  it("allows a path that goes up from a folder of the workspace", async () => {
    const { cwd } = makeRepoWithOutside();
    fs.mkdirSync(path.join(cwd, "src"));
    await assertDecisions(cwd, [
      { name: "up", request: request({ kind: "read", locations: [{ path: "src/../notes.txt" }] }), allow: true },
      { name: "missing", request: request({ kind: "edit", locations: [{ path: "new/../notes.txt" }] }), allow: true },
    ]);
  });

  it("finds the path under every key name, without case, underscores or hyphens", async () => {
    const { cwd, inside, outside } = makeRepoWithOutside();
    const keys = [
      "Path", "file_path", "File-Path", "TargetPath", "Destination", "dest", "OldPath", "new_path",
      "AbsolutePath", "TargetFile", "DirectoryPath", "SearchPath", "SearchDirectory", "directory", "uri",
    ];
    const table = keys.flatMap((key) => [
      { name: `${key} inside`, request: request({ kind: "read", rawInput: { [key]: inside } }), allow: true },
      { name: `${key} outside`, request: request({ kind: "search", rawInput: { [key]: outside } }), allow: false },
    ]);
    table.push(
      { name: "paths inside", request: request({ kind: "read", rawInput: { paths: [inside] } }), allow: true },
      { name: "paths outside", request: request({ kind: "read", rawInput: { paths: [inside, outside] } }), allow: false },
    );
    await assertDecisions(cwd, table);
  });

  it("refuses a request with one path inside the workspace and one outside", async () => {
    const { cwd, inside, outside } = makeRepoWithOutside();
    const locations = [{ path: inside }, { path: outside }];
    const listed = [{ path: inside }];
    await assertDecisions(cwd, [
      { name: "args", request: request({ kind: "read", locations: listed, args: { Path: outside } }), allow: false },
      {
        name: "diff",
        request: request({ kind: "edit", locations: listed, content: [{ type: "diff", path: outside, newText: "x" }] }),
        allow: false,
      },
      { name: "read", request: request({ kind: "read", locations }), allow: false },
      { name: "edit", request: request({ kind: "edit", locations }), allow: false },
      {
        name: "location and input",
        request: request({ kind: "read", locations: [{ path: inside }], rawInput: { Path: outside } }),
        allow: false,
      },
    ]);
  });

  it("refuses a read without a path and allows a search without one", async () => {
    const { cwd, inside, outside } = makeRepoWithOutside();
    const decisions = await assertDecisions(cwd, [
      { name: "read", request: request({ kind: "read" }), allow: false },
      { name: "search", request: request({ kind: "search", rawInput: { Query: "x" } }), allow: true },
      { name: "search inside", request: request({ kind: "search", rawInput: { SearchPath: inside } }), allow: true },
      { name: "search outside", request: request({ kind: "search", rawInput: { SearchPath: outside } }), allow: false },
      { name: "think", request: request({ kind: "think" }), allow: true },
    ]);
    assert.match(decisions[0].reason, /read.*path missing/);
    assert.match(decisions[3].reason, /out-of-workspace/);
  });

  it("approves only with a one-time option and refuses with the narrowest one", async () => {
    const { cwd } = makeRepoWithOutside();
    const allowAlways = { optionId: "always", name: "Allow always", kind: "allow_always" };
    const allowOnce = { optionId: "once", name: "Allow once", kind: "allow_once" };
    const rejectAlways = { optionId: "never", name: "Never", kind: "reject_always" };
    const rejectOnce = { optionId: "no", name: "No", kind: "reject_once" };
    const inside = (options) => request({ kind: "read", locations: [{ path: "notes.txt" }] }, options);
    const outside = (options) => request({ kind: "read", locations: [{ path: "../x" }] }, options);
    const decisions = await decide(cwd, [
      inside([allowAlways, allowOnce, rejectOnce]),
      inside([allowAlways, rejectOnce]),
      inside([allowAlways]),
      inside([{ optionId: "allow", name: "Allow" }, rejectOnce]),
      outside([allowOnce, rejectAlways, rejectOnce]),
      outside([allowOnce, rejectAlways]),
      outside([allowOnce]),
    ]);
    assert.deepEqual(
      decisions.map((entry) => [entry.decision, entry.optionId]),
      [
        ["allow", "once"],
        ["deny", "no"],
        ["deny", null],
        ["deny", "no"],
        ["deny", "no"],
        ["deny", "never"],
        ["deny", null],
      ],
    );
    for (const index of [1, 2, 3]) assert.match(decisions[index].reason, /one-time/);
    assert.match(decisions[4].reason, /out-of-workspace/);
  });

  it("answers cancelled when only a permanent approval is offered", async () => {
    const cwd = makeWorkspace({
      permissionChecks: [
        request({ kind: "read", locations: [{ path: "notes.txt" }] }, [
          { optionId: "always", name: "Allow always", kind: "allow_always" },
        ]),
      ],
    });
    const client = new AcpWorkerClient({
      workerId: "w-cancelled",
      cwd,
      model: "deepseek-flash",
      gatewayUrl: "http://127.0.0.1:41234/v1",
      gatewayToken: "gw-tok-cancelled",
      agyCmd: mockScriptPath,
    });
    try {
      await client.start();
      const outcomes = JSON.parse((await client.prompt("__PERMISSIONS__")).text);
      assert.deepEqual(outcomes, [{ outcome: { outcome: "cancelled" } }]);
    } finally {
      await client.close();
    }
  });

  it("allows a read outside in the full mode, with the one-time option", async () => {
    const { cwd, outside } = makeRepoWithOutside();
    const options = [{ optionId: "always", name: "Allow always", kind: "allow_always" }, ...REAL_OPTIONS];
    const decisions = await decide(
      cwd,
      [request({ kind: "read", locations: [{ path: outside }] }, options)],
      { permissionMode: "full", sandbox: false },
    );
    assert.deepEqual([decisions[0].decision, decisions[0].optionId], ["allow", "allow"]);
  });

  it("allows the files of a workspace that is reached through a link", async () => {
    const { root, cwd, inside, outside } = makeRepoWithOutside();
    const alias = path.join(root, "alias");
    fs.symlinkSync(cwd, alias, LINK_TYPE);
    const read = (target) => request({ kind: "read", locations: [{ path: target }] });
    await assertDecisions(alias, [
      { name: "relative", request: read("notes.txt"), allow: true },
      { name: "through the link", request: read(path.join(alias, "notes.txt")), allow: true },
      { name: "real path", request: read(inside), allow: true },
      { name: "outside", request: read(outside), allow: false },
    ]);
  });

  it(
    "allows the files of a workspace that is reached through a short name",
    { skip: process.platform !== "win32" },
    async (t) => {
      const { root } = makeRepoWithOutside();
      const cwd = path.join(root, "long workspace name");
      fs.mkdirSync(cwd);
      fs.writeFileSync(path.join(cwd, "notes.txt"), "inside", "utf8");
      const shortCwd = execFileSync("cmd.exe", ["/d", "/c", `for %I in ("${cwd}") do @echo %~sI`], {
        encoding: "utf8",
        windowsVerbatimArguments: true,
        windowsHide: true,
      }).trim();
      if (!path.basename(shortCwd).includes("~")) {
        t.skip("short names are disabled on this volume");
        return;
      }
      const edit = (target) => request({ kind: "edit", locations: [{ path: target }] });
      const table = [
        { name: "long", request: edit(path.join(cwd, "notes.txt")), allow: true },
        { name: "short", request: edit(path.join(shortCwd, "notes.txt")), allow: true },
      ];
      await assertDecisions(shortCwd, table);
      await assertDecisions(cwd, table);
    },
  );
});

describe("AcpWorkerClient when agy exits during a prompt", () => {
  before(prepareMock);
  after(removeMock);

  async function promptUntilExit(text, config, check) {
    const cwd = makeWorkspace(config);
    const exits = [];
    const events = [];
    let notifyExit;
    const exited = new Promise((resolve) => {
      notifyExit = resolve;
    });
    const client = new AcpWorkerClient({
      workerId: "w-exit",
      cwd,
      model: "deepseek-flash",
      gatewayUrl: "http://127.0.0.1:41234/v1",
      gatewayToken: "gw-tok-exit",
      agyCmd: mockScriptPath,
      onEvent: (event) => events.push(event),
      onExit: (info) => {
        exits.push(info);
        notifyExit();
      },
    });
    const killChild = () => {
      const pidFile = path.join(cwd, "child.pid");
      if (fs.existsSync(pidFile)) killIfOwn(Number(fs.readFileSync(pidFile, "utf8")), cwd);
    };
    try {
      await client.start();
      let timer;
      const late = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("The prompt is still pending after 5 s")), 5000);
      });
      const outcome = Promise.race([client.prompt(text), late]).finally(() => clearTimeout(timer));
      await check({ client, outcome, events, exits, exited, killChild, proc: client.proc });
    } finally {
      killChild();
      await client.close();
    }
  }

  it("rejects the prompt within 5 s and notifies once while a child of agy holds the output pipe", async () => {
    await promptUntilExit("__EXIT_WITH_CHILD__", {}, async ({ outcome, exits, killChild, proc }) => {
      await assert.rejects(outcome, /code=3.*last words/);
      assert.equal(exits.length, 1);
      assert.equal(exits[0].code, 3);

      const closed = once(proc, "close");
      killChild();
      await closed;
      assert.equal(exits.length, 1);
    });
  });

  it("resolves the prompt with the answer that agy writes right before it exits", async () => {
    await promptUntilExit("__ANSWER_AND_EXIT__", {}, async ({ outcome, exits, exited }) => {
      assert.equal((await outcome).text, "last answer");
      await exited;
      assert.equal(exits.length, 1);
      assert.equal(exits[0].code, 0);
    });
  });

  it("reads the output that arrives shortly after the exit before it ends the prompt", async () => {
    await promptUntilExit("__EXIT_WITH_CHILD__", { childAnswersAfterMs: 500 }, async ({ outcome, exits, exited }) => {
      assert.equal((await outcome).text, "last answer");
      await exited;
      assert.equal(exits.length, 1);
      assert.equal(exits[0].code, 3);
    });
  });

  it("ignores the output that arrives after it has reported the exit", async () => {
    await promptUntilExit("__EXIT_WITH_CHILD__", { childAnswersAfterMs: 4000 }, async ({ outcome, events, exits, proc }) => {
      const closed = once(proc, "close");
      await assert.rejects(outcome, /code=3/);
      const reported = events.length;
      await closed;
      assert.deepEqual(events.slice(reported), []);
      assert.equal(exits.length, 1);
    });
  });

  it("reports nothing after close() while a child of agy holds the output pipe", async () => {
    await promptUntilExit("__EXIT_WITH_CHILD__", {}, async ({ client, outcome, exits, proc }) => {
      const rejected = assert.rejects(outcome, /client closed/);
      await once(proc, "exit");
      await client.close();
      await rejected;
      await new Promise((resolve) => setTimeout(resolve, 2300));
      assert.equal(exits.length, 0);
    });
  });
});

describe("AcpWorkerClient refused turns", () => {
  before(prepareMock);
  after(removeMock);

  it("says that a refusal ended the turn, only for a turn without text", async () => {
    const { cwd, inside, outside } = makeRepoWithOutside();
    const refused = [realFileRequest("write_file", "edit", outside, { Content: "x" })];
    const { results, events } = await runTurns({
      cwd,
      turns: [
        { permissions: refused },
        { permissions: refused, text: "I could not write it." },
        {},
        { permissions: [realFileRequest("read_file", "read", inside)] },
        { permissions: [realFileRequest("read_file", "read", outside)] },
      ],
    });
    const reasons = events.filter((ev) => ev.data?.event === "permission").map((ev) => ev.data.reason);
    assert.equal(results[0].stopReason, "end_turn");
    for (const [text, parts] of [
      [results[0].text, ["permission was refused", "edit", outside, reasons[0]]],
      [results[4].text, ["permission was refused", "read", outside, reasons[3]]],
    ]) {
      for (const part of parts) assert.equal(text.includes(part), true, `${part} in "${text}"`);
    }
    assert.deepEqual(
      results.slice(1, 4).map((entry) => entry.text),
      ["I could not write it.", "", ""],
    );
  });

  it("does not blame a refusal for a cancelled turn", async () => {
    const { cwd, outside } = makeRepoWithOutside();
    const { results } = await runTurns({
      cwd,
      turns: [{ permissions: [realFileRequest("read_file", "read", outside)], stopReason: "cancelled" }],
    });
    assert.deepEqual([results[0].stopReason, results[0].text], ["cancelled", ""]);
  });

  it("masks the gateway token in the text of a refusal", async () => {
    const { cwd, outside } = makeRepoWithOutside();
    const target = path.join(path.dirname(outside), "gw-tok-turns.txt");
    const { results } = await runTurns({
      cwd,
      turns: [{ permissions: [realFileRequest("read_file", "read", target)] }],
    });
    assert.match(results[0].text, /permission was refused.*\*\*\*\.txt/);
    assert.equal(results[0].text.includes("gw-tok-turns"), false);
  });

  it("names the title of a refused request that has no path", async () => {
    const { cwd } = makeRepoWithOutside();
    const { results } = await runTurns({
      cwd,
      sandbox: false,
      turns: [{ permissions: [realCommandRequest("npm test")] }],
    });
    assert.match(results[0].text, /permission was refused.*execute.*npm test.*unsandboxed execute denied/);
  });
});

describe("AcpWorkerClient values of the wrong type", () => {
  before(prepareMock);
  after(removeMock);

  const odd = { toString: null };

  for (const [name, update, expected] of [
    ["sessionUpdate", { sessionUpdate: odd }, { type: "info", data: { sessionUpdate: odd } }],
    ["type", { type: odd }, { type: "info", data: { type: odd } }],
    [
      "content",
      { sessionUpdate: "agent_message_chunk", content: { text: odd, content: odd } },
      { type: "message", data: { text: "" } },
    ],
    [
      "token count",
      { sessionUpdate: "usage_update", usage: { inputTokens: odd, outputTokens: 5, cachedReadTokens: "3", totalTokens: odd } },
      { type: "usage", data: { inputTokens: 0, outputTokens: 5, cachedReadTokens: 3, totalTokens: 0 } },
    ],
    ["error message", { sessionUpdate: "error", message: odd }, { type: "error", data: { message: "ACP error" } }],
  ]) {
    it(`goes on after an update with an object as its ${name}`, () => {
      const { events, receive } = makeUnstartedClient();
      receive({ method: "session/update", params: { update } });
      receive({ method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: "next" } } });
      assert.deepEqual(
        events.map(({ type, data }) => ({ type, data })),
        [expected, { type: "message", data: { text: "next" } }],
      );
    });
  }

  it("gives no event for the setup of the session, and still one for an update it does not know", () => {
    const { events, receive } = makeUnstartedClient();
    for (const update of [
      { sessionUpdate: "config_option_update", configOptions: [{ id: "model", currentValue: "deepseek-flash" }] },
      { sessionUpdate: "current_mode_update", currentModeId: "accept-edits" },
      { sessionUpdate: "available_commands_update", availableCommands: [{ name: "goal" }] },
      { sessionUpdate: "session_info_update", title: "Create a note" },
      { sessionUpdate: "plan", entries: [] },
    ]) {
      receive({ method: "session/update", params: { update } });
    }
    assert.deepEqual(events.map(({ data }) => data.sessionUpdate), ["plan"]);
  });

  for (const [name, open, close] of [
    ["lists", "[", "]"],
    ["objects", '{"content":', "}"],
  ]) {
    it(`goes on after a content of very many nested ${name}`, () => {
      const { client, events } = makeUnstartedClient();
      for (const levels of [3, 50000]) {
        const content = open.repeat(levels) + '"text"' + close.repeat(levels);
        client._handleStdoutLine(
          `{"method":"session/update","params":{"update":{"sessionUpdate":"agent_message_chunk","content":${content}}}}`
        );
      }
      assert.deepEqual(events.map(({ data }) => data), [{ text: "text" }, { text: "" }]);
    });
  }

  it("answers a request with an object as its method", () => {
    const { answers, receive } = makeUnstartedClient();
    receive({ id: 1, method: odd });
    assert.deepEqual(answers.map(({ id, error }) => [id, error.code]), [[1, -32601]]);
  });

  it("rejects a request that fails with an object as its message", async () => {
    const { client, receive } = makeUnstartedClient();
    client._alive = true;
    client.proc = { stdin: {} };
    const answer = client._request("session/prompt", {});
    receive({ id: 1, error: { message: odd } });
    await assert.rejects(answer, /ACP JSON-RPC error/);
  });
});

describe("AcpWorkerClient usage updates", () => {
  before(prepareMock);
  after(removeMock);

  it("reads the usage of the running turn and ignores an update without one", async () => {
    const { cwd } = makeRepoWithOutside();
    const { results, events } = await runTurns({
      cwd,
      turns: [
        { updates: [SIZE_ONLY_UPDATE], text: "a" },
        { updates: [REAL_USAGE_UPDATE, SIZE_ONLY_UPDATE], text: "b" },
      ],
    });
    assert.deepEqual(
      events.filter((ev) => ev.type === "usage").map((ev) => ev.data),
      [NORMALIZED_TURN_USAGE],
    );
    assert.deepEqual(results.map((entry) => entry.usage), [null, NORMALIZED_TURN_USAGE]);
  });

  it("does not read the raw token counts of DeepSeek, which include cached tokens in the input", async () => {
    const { cwd } = makeRepoWithOutside();
    const usage = { prompt_tokens: 300, prompt_cache_hit_tokens: 200, completion_tokens: 50 };
    const { events } = await runTurns({
      cwd,
      turns: [{ updates: [{ sessionUpdate: "usage_update", usage }], text: "a" }],
    });
    assert.deepEqual(
      events.filter((ev) => ev.type === "usage").map((ev) => ev.data),
      [{ inputTokens: 0, outputTokens: 0, cachedReadTokens: 0, totalTokens: 0 }],
    );
  });

  it("keeps the usage of a prompt that fails afterwards", async () => {
    const cwd = makeWorkspace({
      turns: [{ updates: [REAL_USAGE_UPDATE, SIZE_ONLY_UPDATE], fail: true }],
    });
    const home = path.join(tmpRoot, "home");
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(path.join(home, "onboarding.json"), JSON.stringify({ workers: { enabled: true } }), "utf8");
    const pool = new WorkerPool({
      home,
      dataDir: home,
      env: { DEEPSEEK_API_KEY: "test-key" },
      gatewayFactory: () => ({
        start: async () => ({ url: "http://127.0.0.1:41234/v1", token: "gw-tok-pool" }),
        close: async () => {},
        addRoute: () => ({ token: "gw-tok-route" }),
        removeRoute: () => {},
        setProviderKey: () => {},
      }),
      acpFactory: (options) => new AcpWorkerClient({ ...options, agyCmd: mockScriptPath }),
    });
    try {
      await assert.rejects(
        pool.spawn({ id: "w-usage", task: "__TURN__", cwd, isolation: "shared", sandbox: false, wait: true }),
        /turn failed/,
      );
      const { totals } = await pool.snapshot();
      const { inputTokens, outputTokens, cachedReadTokens, totalTokens } = totals;
      assert.deepEqual({ inputTokens, outputTokens, cachedReadTokens, totalTokens }, NORMALIZED_TURN_USAGE);
    } finally {
      await pool.shutdown();
    }
  });
});

describe("AcpWorkerClient close()", () => {
  before(prepareMock);
  after(removeMock);

  async function startClient(config) {
    const cwd = makeWorkspace(config);
    const client = new AcpWorkerClient({
      workerId: "w-close",
      cwd,
      model: "deepseek-flash",
      gatewayUrl: "http://127.0.0.1:41234/v1",
      gatewayToken: "gw-tok-close",
      agyCmd: mockScriptPath,
    });
    await client.start();
    return { client, cwd };
  }

  it("ends the child of an agy that would end by itself soon after its stdin closes, and nothing else", async (t) => {
    const { client, cwd } = await startClient({ staysWithChild: true, endsAfterMs: 300 });
    const { pid } = client.proc;
    const left = Number(fs.readFileSync(path.join(cwd, "child.pid"), "utf8"));
    const bystander = childProcess.spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true });
    const { mock } = t.mock.method(childProcess, "spawn");
    syncBuiltinESMExports();
    t.after(() => {
      mock.restore();
      syncBuiltinESMExports();
      bystander.kill("SIGKILL");
      killIfOwn(left, cwd);
      killIfOwn(pid, mockScriptPath);
    });
    await client.close();
    await waitUntil("agy and its child to end", () => ![pid, left].some(isPidAlive), 5000);
    assert.deepEqual([bystander.exitCode, bystander.signalCode], [null, null]);
    const targets = mock.calls.map((call) => call.arguments[1][1]);
    assert.deepEqual(targets, process.platform === "win32" ? [String(pid)] : []);
  });

  it("ends an agy that ignores the closed stdin, and its child", async (t) => {
    const { client, cwd } = await startClient({ staysWithChild: true });
    const { pid } = client.proc;
    const left = Number(fs.readFileSync(path.join(cwd, "child.pid"), "utf8"));
    t.after(() => {
      killIfOwn(left, cwd);
      killIfOwn(pid, mockScriptPath);
    });
    assert.deepEqual([pid, left].map(isPidAlive), [true, true]);
    await client.close();
    await waitUntil("agy and its child to end", () => ![pid, left].some(isPidAlive), 5000);
  });

  // On Windows: answer every process start with a program that ends at once, and call `onStart` with what was asked.
  function replaceSpawn(t, onStart = () => {}) {
    const spawnNow = childProcess.spawn;
    const { mock } = t.mock.method(childProcess, "spawn", (...call) => {
      onStart(() => spawnNow(...call));
      const early = new EventEmitter();
      setImmediate(() => early.emit("exit", 0));
      return early;
    });
    syncBuiltinESMExports();
    t.after(() => {
      mock.restore();
      syncBuiltinESMExports();
    });
  }

  it("answers only when agy has ended, also when agy outlives the call that ends it", async (t) => {
    const { client, cwd } = await startClient({ ignoresSigterm: true });
    const { proc } = client;
    t.after(() => killIfOwn(proc.pid, mockScriptPath));
    if (process.platform === "win32") replaceSpawn(t, (startNow) => setTimeout(startNow, 300));
    await client.close();
    assert.notDeepEqual([proc.exitCode, proc.signalCode], [null, null]);
    fs.rmSync(cwd, { recursive: true });
  });

  async function closeFakeProcess(pid) {
    const client = new AcpWorkerClient({ workerId: "w-fake", cwd: tmpRoot, model: "deepseek-flash" });
    const proc = Object.assign(new EventEmitter(), { pid, exitCode: null, signalCode: null, killed: false });
    client.proc = proc;
    const started = performance.now();
    await client.close();
    return { proc, tookMs: performance.now() - started };
  }

  it("answers after a short limit when agy does not end, and then no longer waits for its end", async (t) => {
    const onWindows = process.platform === "win32";
    if (onWindows) replaceSpawn(t);
    else t.mock.method(process, "kill", () => { throw Object.assign(new Error("gone"), { code: "ESRCH" }); });
    const { proc, tookMs } = await closeFakeProcess(4242);
    assert.ok(tookMs > 500 && tookMs < 5000, `close() took ${tookMs} ms`);
    // On Windows endChildTree leaves one listener of its own.
    assert.equal(proc.listenerCount("exit"), onWindows ? 1 : 0);
  });

  it("answers at once for an agy that never started", async () => {
    const { tookMs } = await closeFakeProcess(undefined);
    assert.ok(tookMs < 500, `close() took ${tookMs} ms`);
  });

  it("ends what an agy that a signal has ended left in its group, and nothing on Windows", async (t) => {
    const decoy = childProcess.spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: "ignore",
      windowsHide: true,
      detached: process.platform !== "win32",
    });
    t.after(() => decoy.kill("SIGKILL"));
    await once(decoy, "spawn");
    const client = new AcpWorkerClient({ workerId: "w-signal", cwd: tmpRoot, model: "deepseek-flash" });
    client.proc = { pid: decoy.pid, exitCode: null, signalCode: "SIGTERM", killed: false, stdin: { end() {} } };
    await client.close();
    if (process.platform !== "win32") {
      await waitUntil("the group to end", () => decoy.signalCode === "SIGTERM", 5000);
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepEqual([decoy.exitCode, decoy.signalCode], [null, null]);
  });
});

describe("AcpWorkerClient while agy leaves the start without an answer", () => {
  before(prepareMock);
  after(removeMock);

  const hasEnded = (proc) => proc.exitCode !== null || proc.signalCode !== null;
  const isStoppedWhileStarting = (err) =>
    err instanceof WorkerError && err.kind === "conflict" && /stopped while it was starting/.test(err.message);

  function makePool(clientOptions = {}) {
    const home = fs.mkdtempSync(path.join(tmpRoot, "home-"));
    fs.writeFileSync(path.join(home, "onboarding.json"), JSON.stringify({ workers: { enabled: true } }), "utf8");
    const clients = [];
    const pool = new WorkerPool({
      home,
      dataDir: home,
      env: { DEEPSEEK_API_KEY: "test-key" },
      gatewayFactory: () => ({
        start: async () => ({ url: "http://127.0.0.1:41234/v1", token: "gw-tok-pool" }),
        close: async () => {},
        addRoute: () => ({ token: "gw-tok-route" }),
        removeRoute: () => {},
        setProviderKey: () => {},
      }),
      acpFactory: (options) => {
        const client = new AcpWorkerClient({ ...options, agyCmd: mockScriptPath, ...clientOptions });
        clients.push(client);
        return client;
      },
    });
    const spawnUntilHang = async (cwd) => {
      const known = clients.length;
      const spawned = pool.spawn({ id: "w1", task: "Work", cwd });
      spawned.catch(() => {});
      await waitUntil("agy to be started", () => clients[known]?.proc);
      const client = clients[known];
      const { proc } = client;
      await waitUntil("agy to hang", () => fs.existsSync(path.join(client.cwd, "hangs")));
      return { spawned, proc, worktree: client.cwd };
    };
    return { pool, spawnUntilHang };
  }

  for (const hangsAt of ["initialize", "session/set_mode"]) {
    it(`stops a worker that waits for ${hangsAt}, leaves nothing behind and gives its ID free`, async () => {
      const repo = initGitRepo(makeWorkspace({ hangsAt }));
      const { pool, spawnUntilHang } = makePool();
      try {
        const first = await spawnUntilHang(repo);
        const stopped = await pool.stop({ id: "w1", removeWorktree: true });
        assert.deepEqual(
          [stopped.state, stopped.lastError, stopped.turns, stopped.worktreeRemoved],
          ["stopped", null, 0, true],
        );
        assert.equal(fs.existsSync(first.worktree), false);
        await waitUntil("agy to end", () => hasEnded(first.proc), 5000);

        const second = await spawnUntilHang(repo);
        await assert.rejects(first.spawned, isStoppedWhileStarting);
        assert.equal((await pool.status({ id: "w1" })).state, "starting");
        await pool.shutdown();
        await assert.rejects(second.spawned, isStoppedWhileStarting);
        assert.equal((await pool.status({ id: "w1" })).state, "stopped");
        await waitUntil("the second agy to end", () => hasEnded(second.proc), 5000);
      } finally {
        await pool.shutdown();
      }
    });
  }

  it("keeps the error of a start that agy never answers", async () => {
    const { pool } = makePool({ startupTimeoutMs: 300 });
    try {
      const cwd = makeWorkspace({ hangsAt: "initialize" });
      await assert.rejects(
        pool.spawn({ id: "w1", task: "Work", cwd, isolation: "shared" }),
        (err) => !(err instanceof WorkerError) && /"initialize" timed out/.test(err.message),
      );
      const { state, lastError } = await pool.status({ id: "w1" });
      assert.equal(state, "error");
      assert.match(lastError, /"initialize" timed out/);
    } finally {
      await pool.shutdown();
    }
  });

  it("goes on without the mode when agy never answers session/set_mode", async () => {
    const { pool } = makePool({ startupTimeoutMs: 5000 });
    try {
      const cwd = makeWorkspace({ hangsAt: "session/set_mode" });
      const done = await pool.spawn({ id: "w1", task: "Work", cwd, isolation: "shared", wait: true });
      assert.equal(done.state, "waiting");
    } finally {
      await pool.shutdown();
    }
  });

  it("ends the start with an error when the client is closed during session/set_mode", async () => {
    const cwd = makeWorkspace({ hangsAt: "session/set_mode" });
    const events = [];
    const client = new AcpWorkerClient({
      workerId: "w1",
      cwd,
      model: "deepseek-flash",
      agyCmd: mockScriptPath,
      onEvent: (event) => events.push(event),
    });
    try {
      const refused = assert.rejects(client.start(), /client closed/);
      refused.catch(() => {});
      await waitUntil("agy to hang", () => fs.existsSync(path.join(cwd, "hangs")));
      await client.close();
      await refused;
      assert.deepEqual(events, []);
    } finally {
      await client.close();
    }
  });

  it("answers a second close() only when the first one has ended agy", async () => {
    const client = new AcpWorkerClient({ workerId: "w1", cwd: makeWorkspace(), model: "deepseek-flash", agyCmd: mockScriptPath });
    await client.start();
    let ended = false;
    const first = client.close().then(() => {
      ended = true;
    });
    await client.close();
    const endedAtSecond = ended;
    await first;
    assert.equal(endedAtSecond, true);
  });

  it("ends agy also when the client was closed once before its start", async () => {
    const client = new AcpWorkerClient({ workerId: "w1", cwd: makeWorkspace(), model: "deepseek-flash", agyCmd: mockScriptPath });
    try {
      await client.close();
      await client.start();
      const { proc } = client;
      await client.close();
      await waitUntil("the second agy to end", () => hasEnded(proc), 5000);
    } finally {
      client._closed = null;
      await client.close();
    }
  });
});
