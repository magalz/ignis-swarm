import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AcpWorkerClient } from "../scripts/workers/acp-client.mjs";
import { BROKER_VERSION } from "../scripts/broker/config.mjs";

const MOCK_ACP_SCRIPT = `
import fs from "node:fs";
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

const rl = readline.createInterface({ input: process.stdin });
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
            totalTokens: 150,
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
          totalTokens: 150,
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

describe("AcpWorkerClient", () => {
  before(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ignis-acp-test-"));
    mockScriptPath = path.join(tmpRoot, "mock-agy-acp.mjs");
    fs.writeFileSync(mockScriptPath, MOCK_ACP_SCRIPT, "utf8");
  });

  after(() => {
    if (tmpRoot) {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("validates model and permissionMode in constructor", () => {
    assert.throws(
      () =>
        new AcpWorkerClient({
          workerId: "w1",
          cwd: tmpRoot,
          model: "gpt-4o",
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
        totalTokens: 150,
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
