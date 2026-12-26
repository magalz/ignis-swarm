import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { isPidAlive } from "../scripts/broker/lifecycle.mjs";
import { ClaudeCodeError } from "../scripts/workers/claude-code-cli.mjs";
import { ClaudeCodeWorkerClient } from "../scripts/workers/claude-code-client.mjs";
import { isolatedEnv, mkTemp, removeTree, waitUntil } from "./helpers.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FAKE_CLAUDE = path.join(HERE, "helpers", "fake-claude.mjs");

const EMAIL = "tester@example.invalid";
const ORGANIZATION = "Example Organisation";
const HEALTHY_ACCOUNT = {
  email: EMAIL,
  organization: ORGANIZATION,
  subscriptionType: "Example Plan",
  apiProvider: "firstParty",
};

const MODELS = [
  {
    value: "default",
    resolvedModel: "model-default",
    displayName: "Default",
    description: "Default model",
    supportedEffortLevels: ["low"],
  },
  {
    value: "fast",
    resolvedModel: "model-fast",
    displayName: "Fast",
    description: "Fast model",
    supportedEffortLevels: ["low", "high"],
  },
  {
    value: "paid",
    resolvedModel: "model-paid",
    displayName: "Paid",
    description: "Paid model needs usage credits",
    supportedEffortLevels: ["high"],
  },
];

const FIVE_TOOLS = ["Edit", "Glob", "Grep", "Read", "Write"];
const ZERO_USAGE = { inputTokens: 0, outputTokens: 0, cachedReadTokens: 0, totalTokens: 0 };

function withIsolatedEnv(t, overrides = {}) {
  const iso = isolatedEnv(overrides);
  const saved = { ...process.env };
  for (const key of Object.keys(process.env)) {
    if (!(key in iso.env)) delete process.env[key];
  }
  Object.assign(process.env, iso.env);
  t.after(() => {
    for (const key of Object.keys(process.env)) {
      if (!(key in saved)) delete process.env[key];
    }
    Object.assign(process.env, saved);
    iso.cleanup();
  });
  return iso;
}

function writeConfig(dir, config) {
  fs.writeFileSync(path.join(dir, ".fake-claude.json"), JSON.stringify(config));
}

function readRecord(dir) {
  return JSON.parse(fs.readFileSync(path.join(dir, ".fake-claude-record.json"), "utf8"));
}

function setup(t, config = {}, options = {}) {
  const cwd = mkTemp("ignis-claude-client-");
  writeConfig(cwd, { account: HEALTHY_ACCOUNT, models: MODELS, ...config });
  const events = [];
  const exits = [];
  const client = new ClaudeCodeWorkerClient({
    workerId: "claude-worker-1",
    cwd,
    model: options.model ?? "model-fast",
    effort: options.effort ?? null,
    permissionMode: options.permissionMode ?? "accept-edits",
    claudeCmd: FAKE_CLAUDE,
    allowExtraUsage: options.allowExtraUsage ?? false,
    startupTimeoutMs: options.startupTimeoutMs ?? 5000,
    onEvent: (event) => events.push(event),
    onExit: (info) => exits.push(info),
  });
  t.after(async () => {
    try {
      await client.close();
    } catch {}
    removeTree(cwd);
  });
  return { cwd, client, events, exits };
}

async function rejectionOf(promise) {
  let caught = null;
  try {
    await promise;
  } catch (err) {
    caught = err;
  }
  assert.ok(caught, "expected the call to fail");
  return caught;
}

function initLine(overrides = {}) {
  return {
    type: "system",
    subtype: "init",
    cwd: "/work/example-repo",
    session_id: "session-1",
    tools: FIVE_TOOLS,
    mcp_servers: [],
    model: "model-fast",
    permissionMode: "acceptEdits",
    slash_commands: [],
    apiKeySource: "none",
    claude_code_version: "2.1.358",
    additional_directories: [],
    ...overrides,
  };
}

function messageStart(id) {
  return { type: "stream_event", event: { type: "message_start", message: { id } } };
}

function textDelta(text) {
  return {
    type: "stream_event",
    event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
  };
}

function thinkingDelta(thinking) {
  return {
    type: "stream_event",
    event: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking } },
  };
}

function assistantText(id, text) {
  return {
    type: "assistant",
    message: { id, role: "assistant", content: [{ type: "text", text }] },
  };
}

function assistantTool(toolCallId, name, input, messageId = `msg-${toolCallId}`) {
  return {
    type: "assistant",
    message: {
      id: messageId,
      role: "assistant",
      content: [{ type: "tool_use", id: toolCallId, name, input }],
    },
  };
}

function toolResult(toolUseId, content, isError = false) {
  const block = { type: "tool_result", tool_use_id: toolUseId, content };
  if (isError) block.is_error = true;
  return { type: "user", message: { role: "user", content: [block] } };
}

function rateLimit(info) {
  return { type: "rate_limit_event", rate_limit_info: info };
}

function resultLine(overrides = {}) {
  return {
    type: "result",
    subtype: "success",
    is_error: false,
    stop_reason: "end_turn",
    result: "",
    usage: {
      input_tokens: 0,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
      output_tokens: 0,
    },
    total_cost_usd: 0.0001,
    ...overrides,
  };
}

function quotaInfo(overrides = {}) {
  return {
    status: "allowed_warning",
    resetsAt: 1800000000,
    rateLimitType: "seven_day",
    utilization: 0.96,
    isUsingOverage: false,
    unifiedWindows: {
      five_hour: { utilization: 0.84, resetsAt: 1798330200, status: "allowed" },
      seven_day: { utilization: 0.96, resetsAt: 1800000000, status: "allowed_warning" },
    },
    ...overrides,
  };
}

describe("ClaudeCodeWorkerClient", () => {
  it("reports the events of a full turn in order, the text once, usage and end_turn", async (t) => {
    withIsolatedEnv(t);
    const usage = {
      input_tokens: 10,
      cache_creation_input_tokens: 100,
      cache_read_input_tokens: 1000,
      output_tokens: 20,
    };
    const { client, events } = setup(t, {
      turns: [
        {
          lines: [
            initLine(),
            messageStart("msg-1"),
            thinkingDelta(""),
            thinkingDelta("Planning the change."),
            textDelta("I will read the file."),
            assistantText("msg-1", "I will read the file."),
            assistantTool("tool-1", "Read", { file_path: "a.txt" }),
            toolResult("tool-1", "1\tone\n2\t"),
            assistantTool("tool-2", "Read", { file_path: "/outside/secret.txt" }),
            toolResult("tool-2", "/outside/secret.txt is outside the working directory.", true),
            assistantTool("tool-3", "Edit", {
              file_path: "a.txt",
              old_string: "one",
              new_string: "two",
            }),
            toolResult("tool-3", "The file a.txt has been updated."),
            messageStart("msg-2"),
            textDelta("Done."),
            assistantText("msg-2", "Done."),
            rateLimit(quotaInfo()),
            resultLine({ result: "Done.", usage }),
          ],
        },
      ],
    });
    await client.start();
    const result = await client.prompt("Change one to two.");
    assert.equal(result.stopReason, "end_turn");
    assert.equal(result.text, "Done.");
    assert.deepEqual(result.usage, {
      inputTokens: 1110,
      outputTokens: 20,
      cachedReadTokens: 1000,
      totalTokens: 1130,
    });
    assert.deepEqual(
      events.map((event) => ({ type: event.type, data: event.data })),
      [
        { type: "thought", data: { text: "Planning the change." } },
        { type: "message", data: { text: "I will read the file." } },
        {
          type: "tool_call",
          data: {
            toolCallId: "tool-1",
            title: "Read",
            kind: "read",
            status: "pending",
            locations: [{ path: "a.txt" }],
            rawInput: { file_path: "a.txt" },
          },
        },
        {
          type: "tool_update",
          data: { toolCallId: "tool-1", status: "completed", content: "1\tone\n2\t" },
        },
        {
          type: "tool_call",
          data: {
            toolCallId: "tool-2",
            title: "Read",
            kind: "read",
            status: "pending",
            locations: [{ path: "/outside/secret.txt" }],
            rawInput: { file_path: "/outside/secret.txt" },
          },
        },
        {
          type: "tool_update",
          data: {
            toolCallId: "tool-2",
            status: "failed",
            content: "/outside/secret.txt is outside the working directory.",
          },
        },
        {
          type: "tool_call",
          data: {
            toolCallId: "tool-3",
            title: "Edit",
            kind: "edit",
            status: "pending",
            locations: [{ path: "a.txt" }],
            rawInput: { file_path: "a.txt", old_string: "one", new_string: "two" },
          },
        },
        {
          type: "tool_update",
          data: {
            toolCallId: "tool-3",
            status: "completed",
            content: "The file a.txt has been updated.",
          },
        },
        { type: "message", data: { text: "Done." } },
        {
          type: "info",
          data: {
            event: "plan_quota",
            windows: [
              {
                name: "five_hour",
                used: 0.84,
                resetsAt: new Date(1798330200 * 1000).toISOString(),
              },
              {
                name: "seven_day",
                used: 0.96,
                resetsAt: new Date(1800000000 * 1000).toISOString(),
              },
            ],
            extraUsage: false,
          },
        },
        {
          type: "usage",
          data: { inputTokens: 1110, outputTokens: 20, cachedReadTokens: 1000, totalTokens: 1130 },
        },
      ],
    );
    assert.deepEqual(
      events.map((event) => event.seq),
      events.map((_, index) => index + 1),
    );
    for (const event of events) assert.equal(Number.isNaN(Date.parse(event.ts)), false);
    const shown = JSON.stringify(events);
    assert.equal(shown.includes("total_cost_usd"), false);
    assert.equal(shown.includes("0.0001"), false);
    assert.equal(shown.includes(EMAIL), false);
    assert.equal(shown.includes(ORGANIZATION), false);
  });

  it("sends a second message to the same process, cancels a turn, and ignores cancel without a turn", async (t) => {
    withIsolatedEnv(t);
    const { cwd, client, events } = setup(t, {
      turns: [
        {
          lines: [initLine(), messageStart("msg-a"), textDelta("Working.")],
          waitForInterrupt: true,
          afterInterrupt: [
            resultLine({ is_error: true, subtype: "error_during_execution", result: "" }),
          ],
        },
        {
          lines: [
            initLine(),
            messageStart("msg-b"),
            textDelta("Second answer."),
            assistantText("msg-b", "Second answer."),
            resultLine({
              result: "Second answer.",
              usage: {
                input_tokens: 1,
                cache_creation_input_tokens: 2,
                cache_read_input_tokens: 3,
                output_tokens: 4,
              },
            }),
          ],
        },
      ],
    });
    await client.start();
    await client.cancel();
    let record = readRecord(cwd);
    assert.equal(record.stdin.length, 1);

    const first = client.prompt("first message");
    await waitUntil(
      "the first turn to start",
      () => events.some((event) => event.type === "message" && event.data.text === "Working."),
      5000,
    );
    await assert.rejects(client.prompt("too early"));
    await client.cancel();
    const cancelled = await first;
    assert.deepEqual(cancelled, { stopReason: "cancelled", usage: ZERO_USAGE, text: "" });

    const second = await client.prompt("second message");
    assert.equal(second.stopReason, "end_turn");
    assert.equal(second.text, "Second answer.");
    assert.deepEqual(second.usage, {
      inputTokens: 6,
      outputTokens: 4,
      cachedReadTokens: 3,
      totalTokens: 10,
    });
    record = readRecord(cwd);
    assert.equal(record.pid > 0, true);
    assert.equal(record.stdin.length, 4);
    const parsed = record.stdin.map((line) => JSON.parse(line));
    assert.equal(parsed[0].type, "control_request");
    assert.equal(parsed[0].request.subtype, "initialize");
    assert.deepEqual(
      parsed.filter((msg) => msg.type === "user").map((msg) => msg.message.content),
      ["first message", "second message"],
    );
    assert.equal(
      parsed.filter(
        (msg) => msg.type === "control_request" && msg.request.subtype === "interrupt",
      ).length,
      1,
    );
    const secondAnswerEvents = events.filter(
      (event) => event.type === "message" && event.data.text === "Second answer.",
    );
    assert.equal(secondAnswerEvents.length, 1);
  });

  it("rejects the first turn with limits when its init is wider, before any tool result", async (t) => {
    withIsolatedEnv(t);
    const { cwd, client, events } = setup(t, {
      turns: [
        {
          lines: [
            initLine({ tools: [...FIVE_TOOLS, "Bash"] }),
            assistantTool("tool-1", "Read", { file_path: "a.txt" }),
            toolResult("tool-1", "file data"),
          ],
        },
      ],
    });
    await client.start();
    const err = await rejectionOf(client.prompt("work"));
    assert.ok(err instanceof ClaudeCodeError);
    assert.equal(err.reason, "limits");
    assert.equal(events.some((event) => event.type === "tool_call"), false);
    assert.equal(events.some((event) => event.type === "tool_update"), false);
    const record = readRecord(cwd);
    await waitUntil("the fake claude to end", () => !isPidAlive(record.pid), 5000);
  });

  it("rejects a later turn with limits when its init is wider, before its tool result", async (t) => {
    withIsolatedEnv(t);
    const { cwd, client, events } = setup(t, {
      turns: [
        {
          lines: [
            initLine(),
            assistantTool("tool-1", "Read", { file_path: "a.txt" }),
            toolResult("tool-1", "one"),
            resultLine({ result: "first" }),
          ],
        },
        {
          lines: [
            initLine({ mcp_servers: [{ name: "example", status: "connected" }] }),
            assistantTool("tool-2", "Read", { file_path: "b.txt" }),
            toolResult("tool-2", "two"),
          ],
        },
      ],
    });
    await client.start();
    const first = await client.prompt("one");
    assert.equal(first.stopReason, "end_turn");
    assert.equal(first.text, "first");
    const err = await rejectionOf(client.prompt("two"));
    assert.ok(err instanceof ClaudeCodeError);
    assert.equal(err.reason, "limits");
    assert.equal(
      events.some((event) => event.type === "tool_call" && event.data.toolCallId === "tool-2"),
      false,
    );
    assert.equal(
      events.some((event) => event.type === "tool_update" && event.data.toolCallId === "tool-2"),
      false,
    );
    const record = readRecord(cwd);
    await waitUntil("the fake claude to end", () => !isPidAlive(record.pid), 5000);
  });

  it("rejects a signed-out error with subtype success", async (t) => {
    withIsolatedEnv(t);
    const { client } = setup(t, {
      turns: [
        {
          lines: [
            initLine(),
            resultLine({
              is_error: true,
              subtype: "success",
              result: "Not logged in · Please run /login",
            }),
          ],
        },
      ],
    });
    await client.start();
    const err = await rejectionOf(client.prompt("hello"));
    assert.ok(err instanceof ClaudeCodeError);
    assert.equal(err.reason, "signed_out");
    assert.equal(err.resetsAt, null);
    assert.match(err.message, /not signed in/i);
  });

  it("rejects a quota error with resetsAt from the last quota event", async (t) => {
    withIsolatedEnv(t);
    const { client, events } = setup(t, {
      turns: [
        {
          lines: [
            initLine(),
            rateLimit(
              quotaInfo({
                status: "allowed",
                resetsAt: 1700000000,
                unifiedWindows: { seven_day: { utilization: 0.5, resetsAt: 1700000000 } },
              }),
            ),
            rateLimit({
              status: "rejected",
              resetsAt: 1800000000,
              unifiedWindows: { seven_day: { utilization: 1, resetsAt: 1800000000 } },
            }),
            resultLine({
              is_error: true,
              subtype: "success",
              result: "You have reached your usage limit.",
            }),
          ],
        },
      ],
    });
    await client.start();
    const err = await rejectionOf(client.prompt("hello"));
    assert.ok(err instanceof ClaudeCodeError);
    assert.equal(err.reason, "quota");
    assert.equal(err.resetsAt, new Date(1800000000 * 1000).toISOString());
    assert.equal(
      events.filter((event) => event.type === "info" && event.data.event === "plan_quota").length,
      2,
    );
  });

  it("rejects a quota result error whose text speaks of a limit", async (t) => {
    withIsolatedEnv(t);
    const { client } = setup(t, {
      turns: [
        {
          lines: [
            initLine(),
            rateLimit(quotaInfo({ resetsAt: 1800000000 })),
            resultLine({
              is_error: true,
              subtype: "success",
              result: "You have reached your usage limit. Try again later.",
            }),
          ],
        },
      ],
    });
    await client.start();
    const err = await rejectionOf(client.prompt("hello"));
    assert.equal(err.reason, "quota");
    assert.equal(err.resetsAt, new Date(1800000000 * 1000).toISOString());
  });

  it("rejects any other error text as failed, redacted", async (t) => {
    withIsolatedEnv(t, { ANTHROPIC_API_KEY: "invented-secret-value" });
    const { client } = setup(t, {
      turns: [
        {
          lines: [
            initLine(),
            resultLine({
              is_error: true,
              subtype: "success",
              result: "The request failed: invented-secret-value",
            }),
          ],
        },
      ],
    });
    await client.start();
    const err = await rejectionOf(client.prompt("hello"));
    assert.ok(err instanceof ClaudeCodeError);
    assert.equal(err.reason, "failed");
    assert.equal(err.resetsAt, null);
    assert.equal(err.message, "The request failed: ***");
  });

  it("rejects the turn and calls onExit once when the process ends during it", async (t) => {
    withIsolatedEnv(t);
    const { client, exits } = setup(t, {
      turns: [
        {
          lines: [initLine()],
          exit: { code: 1, stderr: "fatal: example failure" },
        },
      ],
    });
    await client.start();
    const err = await rejectionOf(client.prompt("hello"));
    assert.ok(err instanceof ClaudeCodeError);
    assert.equal(err.reason, "failed");
    assert.equal(err.message, "fatal: example failure");
    assert.equal(exits.length, 1);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(exits.length, 1);
  });

  it("refuses a model that is not offered, and closes the process", async (t) => {
    withIsolatedEnv(t);
    const { cwd, client } = setup(t, {}, { model: "model-unknown" });
    const err = await rejectionOf(client.start());
    assert.ok(err instanceof ClaudeCodeError);
    assert.equal(err.reason, "credits");
    const record = readRecord(cwd);
    await waitUntil("the fake claude to end", () => !isPidAlive(record.pid), 5000);
  });

  it("refuses a model that needs credits unless extra usage is allowed", async (t) => {
    withIsolatedEnv(t);
    const refused = setup(t, {}, { model: "model-paid" });
    const err = await rejectionOf(refused.client.start());
    assert.ok(err instanceof ClaudeCodeError);
    assert.equal(err.reason, "credits");
    const record = readRecord(refused.cwd);
    await waitUntil("the fake claude to end", () => !isPidAlive(record.pid), 5000);

    const allowed = setup(t, {}, { model: "model-paid", allowExtraUsage: true });
    await allowed.client.start();
    await allowed.client.close();
  });

  it("stops a turn that starts to use extra usage with credits unless allowed", async (t) => {
    withIsolatedEnv(t);
    const overage = quotaInfo({ utilization: 1, isUsingOverage: true });
    const stopped = setup(t, {
      turns: [
        {
          lines: [initLine(), rateLimit(overage)],
        },
      ],
    });
    await stopped.client.start();
    const err = await rejectionOf(stopped.client.prompt("work"));
    assert.ok(err instanceof ClaudeCodeError);
    assert.equal(err.reason, "credits");
    assert.equal(
      stopped.events.some(
        (event) =>
          event.type === "info" &&
          event.data.event === "plan_quota" &&
          event.data.extraUsage === true,
      ),
      true,
    );
    const record = readRecord(stopped.cwd);
    await waitUntil("the fake claude to end", () => !isPidAlive(record.pid), 5000);

    const allowed = setup(
      t,
      {
        turns: [
          {
            lines: [
              initLine(),
              rateLimit(overage),
              resultLine({
                result: "used extra",
                usage: {
                  input_tokens: 1,
                  cache_creation_input_tokens: 0,
                  cache_read_input_tokens: 0,
                  output_tokens: 2,
                },
              }),
            ],
          },
        ],
      },
      { allowExtraUsage: true },
    );
    await allowed.client.start();
    const result = await allowed.client.prompt("work");
    assert.equal(result.stopReason, "end_turn");
    assert.equal(result.text, "used extra");
  });

  it("refuses a permission mode other than accept-edits before starting a process", async (t) => {
    withIsolatedEnv(t);
    const { cwd, client } = setup(t, {}, { permissionMode: "full" });
    const err = await rejectionOf(client.start());
    assert.match(err.message, /accept-edits/);
    assert.equal(fs.existsSync(path.join(cwd, ".fake-claude-record.json")), false);
  });
});
