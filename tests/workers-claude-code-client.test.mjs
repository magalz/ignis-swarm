import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { describe, it } from "node:test";
import { isPidAlive } from "../scripts/broker/lifecycle.mjs";
import { ClaudeCodeError } from "../scripts/workers/claude-code-cli.mjs";
import { ClaudeCodeWorkerClient } from "../scripts/workers/claude-code-client.mjs";
import { killIfOwn, mkTemp, removeTree, waitUntil } from "./helpers.mjs";
import {
  FAKE_CLAUDE,
  mcpDirOf,
  readRecord,
  recordPath,
  rejectionOf,
  tryRecord,
  withIsolatedEnv,
  writeConfig,
} from "./helpers/claude-setup.mjs";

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
const FUTURE_SECONDS = Math.floor(Date.now() / 1000) + 86_400;
const USED_UP = "The Claude plan does not cover this turn: its limit is reached, or the model needs usage credits.";
const ZERO_USAGE = { inputTokens: 0, outputTokens: 0, cachedReadTokens: 0, totalTokens: 0 };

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
    allowExtraUsage: () => options.allowExtraUsage ?? false,
    startupTimeoutMs: options.startupTimeoutMs ?? 5000,
    onEvent: (event) => {
      events.push(event);
      options.onEvent?.(event);
    },
    onExit: (info) => exits.push(info),
  });
  t.after(async () => {
    await client.close();
    const pid = tryRecord(cwd)?.pid;
    if (pid) await waitUntil("the fake claude to end", () => !isPidAlive(pid), 5000);
    removeTree(cwd);
  });
  return { cwd, client, events, exits };
}

function shownText(events, type) {
  return events
    .filter((event) => event.type === type)
    .map((event) => event.data.text)
    .join("");
}

function captureSpawns(t) {
  const { spawn } = childProcess;
  const spawned = [];
  childProcess.spawn = (...args) => {
    const proc = spawn(...args);
    spawned.push(proc);
    return proc;
  };
  syncBuiltinESMExports();
  t.after(() => {
    childProcess.spawn = spawn;
    syncBuiltinESMExports();
  });
  return spawned;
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

function failedTurn(error, text, rate = null) {
  return [
    initLine(),
    ...(rate ? [rateLimit(rate)] : []),
    { ...assistantText("msg-error", text), error },
    resultLine({ is_error: true, result: text }),
  ];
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

  for (const [name, lines] of [
    ["a stream event", [textDelta("Unchecked."), resultLine({ result: "Unchecked." })]],
    ["an assistant message", [assistantTool("tool-1", "Read", { file_path: "a.txt" }), resultLine({ result: "Unchecked." })]],
    ["a successful result", [resultLine({ result: "Unchecked." })]],
  ]) {
    for (const [turn, before] of [["first", []], ["second", [{ lines: [initLine(), resultLine({ result: "Fine." })] }]]]) {
      it(`ends with limits, and shows nothing of it, at ${name} before the init of the ${turn} turn`, async (t) => {
        withIsolatedEnv(t);
        const { cwd, client, events, exits } = setup(t, { turns: [...before, { lines }] });
        await client.start();
        for (const _ of before) assert.equal((await client.prompt("one")).text, "Fine.");
        const shown = events.length;
        const err = await rejectionOf(client.prompt("work"));
        assert.ok(err instanceof ClaudeCodeError);
        assert.equal(err.reason, "limits");
        assert.match(err.message, /^Claude Code did not report its limits for this turn\./);
        assert.deepEqual(events.slice(shown), []);
        const { pid } = readRecord(cwd);
        await waitUntil("the fake claude to end", () => !isPidAlive(pid), 5000);
        assert.equal(await rejectionOf(client.prompt("next")), err);
        assert.deepEqual(exits, []);
      });
    }
  }

  it("keeps the reason of a turn that fails before its init, and shows no message of that turn", async (t) => {
    withIsolatedEnv(t);
    const withoutInit = (...failure) => ({ lines: failedTurn(...failure).slice(1) });
    const { client, events } = setup(t, {
      turns: [
        withoutInit("authentication_failed", "Not logged in"),
        withoutInit("rate_limit", "Limit."),
        { lines: [resultLine({ is_error: true, result: "Example failure." })] },
      ],
    });
    await client.start();
    assert.equal((await rejectionOf(client.prompt("one"))).reason, "signed_out");
    assert.equal((await rejectionOf(client.prompt("two"))).reason, "quota");
    assert.equal((await rejectionOf(client.prompt("three"))).message, "Example failure.");
    assert.deepEqual(events.filter(({ type }) => type !== "usage"), []);
  });

  it("shows a tool result after the init and between turns, but not in a turn before its init, and goes on", async (t) => {
    withIsolatedEnv(t);
    const turn = (name) => [toolResult(`${name}-early`, "Unchecked."), initLine(), toolResult(`${name}-checked`, "Fine."), resultLine({ result: name })];
    const { client, events, exits } = setup(t, {
      turns: [{ lines: [...turn("first"), toolResult("between", "Late."), rateLimit(quotaInfo())] }, { lines: turn("second") }],
    });
    await client.start();
    assert.equal((await client.prompt("one")).text, "first");
    await waitUntil("the late lines", () => events.some(({ type }) => type === "info"), 5000);
    assert.equal((await client.prompt("two")).text, "second");
    assert.deepEqual(
      events.filter(({ type }) => type === "tool_update").map(({ data }) => data.toolCallId),
      ["first-checked", "between", "second-checked"],
    );
    assert.deepEqual(exits, []);
  });

  it("ends with limits when a turn without init reports an error in a message and then succeeds", async (t) => {
    withIsolatedEnv(t);
    const lines = [{ ...assistantText("msg-1", "Unchecked."), error: "server_error" }, resultLine({ result: "Unchecked." })];
    const { client, events } = setup(t, { turns: [{ lines }] });
    await client.start();
    assert.equal((await rejectionOf(client.prompt("work"))).reason, "limits");
    assert.deepEqual(events, []);
  });

  it("goes on after a late result and a quota event between two turns", async (t) => {
    withIsolatedEnv(t);
    const done = resultLine({ result: "Done." });
    const { client, events, exits } = setup(t, { turns: [{ lines: [initLine(), done, done, rateLimit(quotaInfo())] }] });
    await client.start();
    assert.equal((await client.prompt("one")).text, "Done.");
    await waitUntil("the late lines", () => events.some(({ type }) => type === "info"), 5000);
    assert.equal((await client.prompt("two")).text, "Done.");
    assert.deepEqual(exits, []);
  });

  it("runs against a fake program that replaces its record and never rewrites it in place", async (t) => {
    withIsolatedEnv(t);
    const { cwd, client } = setup(t, { turns: [{ lines: [initLine(), resultLine()] }] });
    await client.start();
    const inode = () => fs.statSync(recordPath(cwd), { bigint: true }).ino;
    const before = inode();
    await client.prompt("work");
    assert.equal(readRecord(cwd).stdin.length, 2);
    assert.notEqual(inode(), before);
  });

  it("takes the reason of a failed turn from the error of the assistant line, whatever the text says", async (t) => {
    withIsolatedEnv(t);
    const rejected = quotaInfo({ status: "rejected", resetsAt: FUTURE_SECONDS });
    const resetIso = new Date(FUTURE_SECONDS * 1000).toISOString();
    const cases = [
      { error: "authentication_failed", reason: "signed_out" },
      { error: "billing_error", reason: "credits" },
      {
        error: "rate_limit",
        rate: { ...rejected, errorCode: "credits_required" },
        reason: "credits",
        resetsAt: resetIso,
      },
      {
        error: "rate_limit",
        rate: rejected,
        reason: "quota",
        resetsAt: resetIso,
      },
      { error: "rate_limit", rate: quotaInfo(), reason: "quota" },
      { error: "server_error", rate: { ...rejected, errorCode: "credits_required" }, reason: "failed" },
      { error: "rate_limit", reason: "credits", resetsAt: resetIso },
      { error: "model_not_found", reason: "failed" },
    ];
    const text = "Not logged in, over the limit of the quota.";
    const { client } = setup(t, {
      turns: [
        ...cases.map(({ error, rate }) => ({ lines: failedTurn(error, text, rate) })),
        { lines: [initLine(), resultLine({ is_error: true, result: text })] },
      ],
    });
    await client.start();
    for (const { error, reason, resetsAt = null } of [...cases, { reason: "failed" }]) {
      const err = await rejectionOf(client.prompt("hello"));
      assert.ok(err instanceof ClaudeCodeError);
      assert.equal(err.reason, reason, String(error));
      assert.equal(err.resetsAt, resetsAt, String(error));
      if (reason === "failed") assert.equal(err.message, text);
      if (resetsAt) assert.ok(err.message.includes(resetsAt), err.message);
      if (reason === "signed_out") assert.match(err.message, /not signed in/i);
    }
  });

  it("forgets a rejected limit whose reset is past, except for a failure in the same turn", async (t) => {
    withIsolatedEnv(t);
    const past = quotaInfo({ status: "rejected", errorCode: "credits_required", resetsAt: 1_700_000_000 });
    const { client } = setup(t, {
      turns: [
        { lines: failedTurn("rate_limit", "Limit.", past) },
        { lines: [initLine(), resultLine({ result: "Fine." })] },
        { lines: failedTurn("rate_limit", "Limit.") },
      ],
    });
    await client.start();
    assert.equal((await rejectionOf(client.prompt("one"))).reason, "credits");
    assert.equal((await client.prompt("two")).text, "Fine.");
    const err = await rejectionOf(client.prompt("three"));
    assert.equal(err.reason, "quota");
    assert.equal(err.resetsAt, null);
  });

  it("keeps a rejected limit without a reset time for a later turn", async (t) => {
    withIsolatedEnv(t);
    const unknown = quotaInfo({ status: "rejected", errorCode: "credits_required", resetsAt: undefined });
    const { client } = setup(t, {
      turns: [
        { lines: [initLine(), rateLimit(unknown), resultLine({ result: "Fine." })] },
        { lines: failedTurn("rate_limit", "Limit.") },
      ],
    });
    await client.start();
    assert.equal((await client.prompt("one")).text, "Fine.");
    const err = await rejectionOf(client.prompt("two"));
    assert.equal(err.reason, "credits");
    assert.equal(err.resetsAt, null);
  });

  const settingAdvice = "Wait, choose another model, or allow extra usage in settings.";
  const creditAdvice = "Wait, choose another model, or add credits to the Claude account.";
  const creditsRequired = { status: "rejected", errorCode: "credits_required" };
  for (const [name, allowExtraUsage, rate, advice] of [
    ["credits required, option off", false, creditsRequired, settingAdvice],
    ["credits required, option on", true, creditsRequired, creditAdvice],
    ["extra usage, option off", false, { isUsingOverage: true }, settingAdvice],
  ]) {
    for (const [resetsAt, sentence, iso] of [
      [1_900_000_000, " The limit resets at 2030-03-17T17:46:40.000Z.", "2030-03-17T17:46:40.000Z"],
      [undefined, "", null],
    ]) {
      it(`says that the plan is used up: ${name}, reset ${iso ? "known" : "unknown"}`, async (t) => {
        withIsolatedEnv(t);
        const lines = failedTurn("rate_limit", "Limit.", quotaInfo({ ...rate, resetsAt }));
        const { client } = setup(t, { turns: [{ lines }] }, { allowExtraUsage });
        await client.start();
        const err = await rejectionOf(client.prompt("work"));
        assert.equal(err.reason, "credits");
        assert.equal(err.message, `${USED_UP}${sentence} ${advice}`);
        assert.equal(err.resetsAt, iso);
      });
    }
  }

  for (const [name, allowExtraUsage, advice] of [
    ["off", false, settingAdvice],
    ["on", true, creditAdvice],
  ]) {
    it(`says that the plan is used up after a billing error, option ${name}`, async (t) => {
      withIsolatedEnv(t);
      const rate = quotaInfo({ status: "rejected", resetsAt: 1_900_000_000 });
      const turns = [{ lines: failedTurn("billing_error", "Billing.") }, { lines: failedTurn("billing_error", "Billing.", rate) }];
      const { client } = setup(t, { turns }, { allowExtraUsage });
      await client.start();
      const unknown = await rejectionOf(client.prompt("one"));
      assert.equal(unknown.reason, "credits");
      assert.equal(unknown.message, `${USED_UP} ${advice}`);
      assert.equal(unknown.resetsAt, null);
      const known = await rejectionOf(client.prompt("two"));
      assert.equal(known.message, `${USED_UP} The limit resets at 2030-03-17T17:46:40.000Z. ${advice}`);
      assert.equal(known.resetsAt, "2030-03-17T17:46:40.000Z");
    });
  }

  it("ends by itself and reports it once when wider limits come between two turns", async (t) => {
    withIsolatedEnv(t);
    const spawned = captureSpawns(t);
    const { client, exits } = setup(t, {
      turns: [{ lines: [initLine(), resultLine({ result: "Done." }), initLine({ tools: [...FIVE_TOOLS, "Bash"] })] }],
    });
    await client.start();
    assert.equal((await client.prompt("work")).text, "Done.");
    await waitUntil("the end of the client", () => exits.length > 0, 5000);
    assert.equal(isPidAlive(spawned[0].pid), false);
    assert.equal((await rejectionOf(client.prompt("next"))).reason, "limits");
    await client.close();
    assert.equal(exits.length, 1);
    assert.equal(exits[0].error.reason, "limits");
  });

  it("ends by itself and reports it once when extra usage starts between two turns", async (t) => {
    withIsolatedEnv(t);
    const spawned = captureSpawns(t);
    const overage = rateLimit(quotaInfo({ isUsingOverage: true }));
    const { cwd, client, events, exits } = setup(t, {
      turns: [{ lines: [initLine(), resultLine({ result: "Done." }), overage] }],
    });
    await client.start();
    const mcpDir = mcpDirOf(readRecord(cwd));
    assert.equal((await client.prompt("work")).text, "Done.");
    await waitUntil("the quota event", () => events.some((event) => event.type === "info"), 5000);
    assert.equal((await rejectionOf(client.prompt("next"))).reason, "credits");
    await waitUntil("the end of the client", () => exits.length > 0, 5000);
    assert.equal(isPidAlive(spawned[0].pid), false);
    assert.equal(fs.existsSync(mcpDir), false);
    await client.close();
    assert.equal(exits.length, 1);
    assert.equal(exits[0].error.reason, "credits");
    assert.ok(exits[0].error.message.startsWith(USED_UP));
  });

  for (const [name, resetsAt, sentence] of [
    ["is not past", FUTURE_SECONDS, ` The limit resets at ${new Date(FUTURE_SECONDS * 1000).toISOString()}.`],
    ["is unknown", undefined, ""],
  ]) {
    it(`sends no turn after extra usage whose reset ${name}, once the option is turned off`, async (t) => {
      withIsolatedEnv(t);
      const overage = rateLimit(quotaInfo({ isUsingOverage: true, resetsAt }));
      const option = { allowExtraUsage: true };
      const { cwd, client, exits } = setup(t, { turns: [{ lines: [initLine(), overage, resultLine({ result: "Done." })] }] }, option);
      await client.start();
      assert.equal((await client.prompt("one")).text, "Done.");
      const { pid, stdin } = readRecord(cwd);
      const mcpDir = mcpDirOf(readRecord(cwd));

      option.allowExtraUsage = false;
      const err = await rejectionOf(client.prompt("two"));
      assert.equal(err.reason, "credits");
      assert.equal(err.message, `${USED_UP}${sentence} ${settingAdvice}`);
      await waitUntil("the end of the program", () => !isPidAlive(pid) && !fs.existsSync(mcpDir), 5000);
      assert.deepEqual(readRecord(cwd).stdin, stdin);
      option.allowExtraUsage = true;
      assert.equal(await rejectionOf(client.prompt("three")), err);
      await client.close();
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(exits, []);
    });
  }

  for (const [name, events] of [
    ["the reset of the extra usage is past", [{ isUsingOverage: true, resetsAt: 1_700_000_000 }]],
    ["a later event reports no extra usage", [{ isUsingOverage: true, resetsAt: FUTURE_SECONDS }, { resetsAt: FUTURE_SECONDS }]],
  ]) {
    it(`sends the next turn with the option turned off when ${name}`, async (t) => {
      withIsolatedEnv(t);
      const option = { allowExtraUsage: true };
      const quota = events.map((info) => rateLimit(quotaInfo(info)));
      const { client } = setup(
        t,
        { turns: [{ lines: [initLine(), ...quota, resultLine()] }, { lines: [initLine(), resultLine({ result: "Second." })] }] },
        option,
      );
      await client.start();
      await client.prompt("one");
      option.allowExtraUsage = false;
      assert.equal((await client.prompt("two")).text, "Second.");
    });
  }

  it("ends a running turn at the first extra usage after the option is turned off", async (t) => {
    withIsolatedEnv(t);
    const spawned = captureSpawns(t);
    const overage = rateLimit(quotaInfo({ isUsingOverage: true, resetsAt: 1_900_000_000 }));
    const option = {
      allowExtraUsage: true,
      onEvent: ({ type }) => {
        if (type === "tool_call") option.allowExtraUsage = false;
      },
    };
    const lines = [initLine(), overage, assistantTool("tool-1", "Read", { file_path: "a.txt" }), overage];
    const { client, events, exits } = setup(t, { turns: [{ lines }] }, option);
    await client.start();
    const written = [];
    const { stdin } = spawned[0];
    const write = stdin.write.bind(stdin);
    stdin.write = (line, ...rest) => {
      written.push(JSON.parse(line));
      return write(line, ...rest);
    };
    const err = await rejectionOf(client.prompt("work"));
    assert.equal(err.reason, "credits");
    assert.equal(err.message, `${USED_UP} The limit resets at 2030-03-17T17:46:40.000Z. ${settingAdvice}`);
    assert.deepEqual(events.map(({ type }) => type), ["info", "tool_call", "info"]);
    assert.deepEqual(written.map((message) => message.request?.subtype ?? message.type), ["user", "interrupt"]);
    await client.close();
    assert.equal(isPidAlive(spawned[0].pid), false);
    assert.deepEqual(exits, []);
  });

  it("goes on with extra usage and advises credits once the option is turned on", async (t) => {
    withIsolatedEnv(t);
    const overage = quotaInfo({ isUsingOverage: true, resetsAt: FUTURE_SECONDS });
    const option = { allowExtraUsage: false };
    const { client } = setup(
      t,
      {
        turns: [
          { lines: [initLine(), rateLimit(overage), resultLine({ result: "Extra." })] },
          { lines: failedTurn("billing_error", "Billing.") },
        ],
      },
      option,
    );
    await client.start();
    option.allowExtraUsage = true;
    assert.equal((await client.prompt("one")).text, "Extra.");
    assert.equal((await rejectionOf(client.prompt("two"))).message, `${USED_UP} ${creditAdvice}`);
  });

  it("sends no turn to a model that needs credits once the option is turned off", async (t) => {
    withIsolatedEnv(t);
    const option = { model: "model-paid", allowExtraUsage: true };
    const { cwd, client } = setup(t, { turns: [{ lines: [initLine(), resultLine({ result: "Done." })] }] }, option);
    await client.start();
    assert.equal((await client.prompt("one")).text, "Done.");
    const { pid, stdin } = readRecord(cwd);
    option.allowExtraUsage = false;
    const err = await rejectionOf(client.prompt("two"));
    assert.equal(err.reason, "credits");
    assert.equal(err.message, `${USED_UP} ${settingAdvice}`);
    await waitUntil("the end of the program", () => !isPidAlive(pid), 5000);
    assert.deepEqual(readRecord(cwd).stdin, stdin);
  });

  it("takes the option only as a function that answers true", async (t) => {
    withIsolatedEnv(t);
    for (const allowExtraUsage of [true, "yes", undefined, () => "yes", () => 1]) {
      const cwd = mkTemp("ignis-claude-client-");
      t.after(() => removeTree(cwd));
      writeConfig(cwd, { account: HEALTHY_ACCOUNT, models: MODELS });
      const client = new ClaudeCodeWorkerClient({ cwd, model: "model-paid", claudeCmd: FAKE_CLAUDE, allowExtraUsage });
      const outcome = await client.start().then(() => "started", (err) => err.reason);
      await client.close();
      assert.equal(outcome, "credits", String(allowExtraUsage));
    }
  });

  it("lets only the result line settle a turn whose plan limit is rejected", async (t) => {
    withIsolatedEnv(t);
    const { client, events } = setup(
      t,
      {
        turns: [
          {
            lines: [
              initLine(),
              rateLimit(quotaInfo({ status: "rejected", isUsingOverage: true })),
              messageStart("msg-1"),
              textDelta("First answer."),
              assistantText("msg-1", "First answer."),
              resultLine({ result: "First answer." }),
            ],
          },
          { lines: [initLine(), resultLine({ result: "Second answer." })] },
        ],
      },
      { allowExtraUsage: true },
    );
    await client.start();
    assert.equal((await client.prompt("one")).text, "First answer.");
    assert.equal(shownText(events, "message"), "First answer.");
    assert.equal((await client.prompt("two")).text, "Second answer.");
  });

  it("shows the text of a block that came without deltas, beside a streamed block of the same message", async (t) => {
    withIsolatedEnv(t);
    const { client, events } = setup(t, {
      turns: [
        {
          lines: [
            initLine(),
            messageStart("msg-1"),
            textDelta("Streamed. "),
            assistantText("msg-1", "Streamed. "),
            assistantText("msg-1", "Whole. "),
            assistantText("msg-2", "Alone."),
            resultLine({ result: "Alone." }),
          ],
        },
      ],
    });
    await client.start();
    await client.prompt("work");
    assert.deepEqual(
      events.filter((event) => event.type === "message").map((event) => event.data.text),
      ["Streamed. ", "Whole. ", "Alone."],
    );
  });

  it("gives Glob and Grep the kind search, with the folder as location", async (t) => {
    withIsolatedEnv(t);
    const { client, events } = setup(t, {
      turns: [
        {
          lines: [
            initLine(),
            assistantTool("tool-1", "Glob", { pattern: "*.txt", path: "docs" }),
            assistantTool("tool-2", "Grep", { pattern: "one" }),
            assistantTool("tool-3", "Write", { file_path: "b.txt", content: "" }),
            resultLine(),
          ],
        },
      ],
    });
    await client.start();
    await client.prompt("work");
    assert.deepEqual(
      events
        .filter((event) => event.type === "tool_call")
        .map(({ data }) => [data.title, data.kind, data.locations]),
      [
        ["Glob", "search", [{ path: "docs" }]],
        ["Grep", "search", []],
        ["Write", "edit", [{ path: "b.txt" }]],
      ],
    );
  });

  it("redacts the account in every text of the program, also when the deltas cut it", async (t) => {
    withIsolatedEnv(t);
    const secret = `${EMAIL} of ${ORGANIZATION}`;
    const { client, events } = setup(t, {
      turns: [
        {
          lines: [
            initLine(),
            messageStart("msg-1"),
            thinkingDelta(`Ask ${EMAIL.slice(0, 5)}`),
            thinkingDelta(`${EMAIL.slice(5)} first`),
            textDelta(`I am ${EMAIL.slice(0, 9)}`),
            textDelta(`${EMAIL.slice(9)} of Exam`),
            textDelta("ple Organisation. For exam"),
            assistantText("msg-1", `I am ${secret}. For exam`),
            assistantText("msg-1", ` ${secret}`),
            assistantTool("tool-1", "Edit", {
              file_path: `${EMAIL}.txt`,
              old_string: "one",
              new_string: secret,
            }),
            toolResult("tool-1", [{ type: "text", text: secret }]),
            resultLine({ result: secret }),
          ],
        },
        { lines: failedTurn("server_error", `Refused for ${secret}`) },
        {
          lines: [initLine(), messageStart("msg-2"), textDelta(`Ends in ${EMAIL.slice(0, 12)}`)],
          exit: { code: 1, stderr: `No access for ${secret}` },
        },
      ],
    });
    await client.start();
    assert.equal((await client.prompt("one")).text, "*** of ***");
    assert.equal(shownText(events, "thought"), "Ask *** first");
    assert.equal(shownText(events, "message"), "I am *** of ***. For exam *** of ***");
    const call = events.find((event) => event.type === "tool_call").data;
    assert.deepEqual(call.locations, [{ path: "***.txt" }]);
    assert.deepEqual(call.rawInput, {
      file_path: "***.txt",
      old_string: "one",
      new_string: "*** of ***",
    });
    assert.equal(events.find((event) => event.type === "tool_update").data.content, "*** of ***");
    assert.equal((await rejectionOf(client.prompt("two"))).message, "Refused for *** of ***");
    const before = events.length;
    assert.equal((await rejectionOf(client.prompt("three"))).message, "No access for *** of ***");
    assert.equal(shownText(events.slice(before), "message"), "Ends in ***");
  });

  for (const accountEmail of [EMAIL, "Tester@Example.Invalid"]) {
    it(`redacts the account e-mail in any capitalization, with the account e-mail as ${accountEmail}`, async (t) => {
      withIsolatedEnv(t);
      const upper = EMAIL.toUpperCase();
      const mixed = "Tester@Example.Invalid";
      const { client, events, exits } = setup(t, {
        account: { ...HEALTHY_ACCOUNT, email: accountEmail },
        turns: [
          {
            lines: [
              initLine(),
              messageStart("msg-1"),
              thinkingDelta(`Ask ${upper.slice(0, 5)}`),
              thinkingDelta(`${mixed.slice(5)} first`),
              textDelta(`I am ${upper.slice(0, 9)}`),
              textDelta(`${mixed.slice(9)}. For exam`),
              assistantText("msg-2", `Say ${mixed} and ${EMAIL}.`),
              assistantTool("tool-1", "Edit", {
                file_path: `${mixed}.txt`,
                old_string: "one",
                new_string: upper,
              }),
              toolResult("tool-1", [{ type: "text", text: mixed }]),
              resultLine({ result: upper }),
            ],
          },
          { lines: failedTurn("server_error", `Refused for ${mixed}`) },
          {
            lines: [initLine(), messageStart("msg-3"), textDelta(`Ends in ${upper.slice(0, 12)}`)],
            exit: { code: 1, stderr: `No access for ${upper}` },
          },
        ],
      });
      await client.start();
      assert.equal((await client.prompt("one")).text, "***");
      assert.equal(shownText(events, "thought"), "Ask *** first");
      assert.equal(shownText(events, "message"), "I am ***. For examSay *** and ***.");
      const call = events.find((event) => event.type === "tool_call").data;
      assert.deepEqual(call.locations, [{ path: "***.txt" }]);
      assert.deepEqual(call.rawInput, { file_path: "***.txt", old_string: "one", new_string: "***" });
      assert.equal(events.find((event) => event.type === "tool_update").data.content, "***");
      assert.equal((await rejectionOf(client.prompt("two"))).message, "Refused for ***");
      const before = events.length;
      assert.equal((await rejectionOf(client.prompt("three"))).message, "No access for ***");
      assert.equal(shownText(events.slice(before), "message"), "Ends in ***");
      assert.equal(/tester@example\.invalid/i.test(JSON.stringify(events)), false);
      assert.equal(exits.some((info) => /tester@example\.invalid/i.test(info.error?.message ?? "")), false);
    });
  }

  it("shows the held end of a text before the tool call or the usage that follows it", async (t) => {
    withIsolatedEnv(t);
    const cut = `Mail ${EMAIL.slice(0, 12)}`;
    const { client, events } = setup(t, {
      turns: [
        {
          lines: [
            initLine(),
            messageStart("msg-1"),
            textDelta(cut),
            assistantTool("tool-1", "Read", { file_path: "a.txt" }),
            messageStart("msg-2"),
            textDelta(cut),
            resultLine(),
          ],
        },
      ],
    });
    await client.start();
    await client.prompt("work");
    assert.deepEqual(
      events.map(({ type, data }) => data.text ?? type),
      ["Mail ", "***", "tool_call", "Mail ", "***", "usage"],
    );
  });

  it("closes during the start: the start rejects at once, no process and no temp folder stay", async (t) => {
    withIsolatedEnv(t);
    const { cwd, client } = setup(t, { hangInitialize: true });
    const starting = rejectionOf(client.start());
    let record = null;
    await waitUntil("the fake claude to start", () => (record = tryRecord(cwd)), 5000);
    await client.close();
    assert.equal(fs.existsSync(mcpDirOf(record)), false);
    await waitUntil("the fake claude to end", () => !isPidAlive(record.pid), 5000);
    assert.equal((await starting).message, "Claude Code was closed.");
  });

  it("rejects a start that comes after close(), before any process", async (t) => {
    withIsolatedEnv(t);
    const early = setup(t);
    await early.client.close();
    assert.equal((await rejectionOf(early.client.start())).message, "Claude Code was closed.");
    assert.equal(fs.existsSync(recordPath(early.cwd)), false);
  });

  it("closes during a turn: the turn rejects and no process stays", async (t) => {
    withIsolatedEnv(t);
    const { cwd, client, events } = setup(t, {
      turns: [{ lines: [initLine(), messageStart("msg-1"), textDelta("Working.")] }],
    });
    await client.start();
    const turn = rejectionOf(client.prompt("work"));
    await waitUntil("the turn to start", () => events.length > 0, 5000);
    await client.close();
    const err = await turn;
    assert.ok(err instanceof ClaudeCodeError);
    assert.equal(err.message, "Claude Code was closed.");
    const { pid } = readRecord(cwd);
    await waitUntil("the fake claude to end", () => !isPidAlive(pid), 5000);
  });

  it("rejects the turn and reports the exit once while a child of the program holds its output", async (t) => {
    withIsolatedEnv(t);
    const { cwd, client, exits } = setup(t, {
      turns: [
        { lines: [initLine()], exit: { code: 3, stderr: "last words", childHoldsOutput: true } },
      ],
    });
    let childPid = null;
    t.after(() => killIfOwn(childPid, cwd));
    await client.start();
    const turn = client.prompt("work");
    turn.catch(() => {});
    await waitUntil("the child of the program", () => (childPid = tryRecord(cwd)?.childPid), 5000);
    assert.equal((await rejectionOf(turn)).message, "last words");
    assert.equal(isPidAlive(childPid), true);
    assert.equal(exits.length, 1);
    assert.equal(exits[0].code, 3);
    assert.equal(killIfOwn(childPid, cwd), true, "the child was not killed");
    await waitUntil("the child to end", () => !isPidAlive(childPid), 5000);
    await client.close();
    assert.equal(exits.length, 1);
  });

  it("ends the program, then reports the exit once, when stdin breaks while the program lives", async (t) => {
    withIsolatedEnv(t);
    const spawned = captureSpawns(t);
    const { cwd, client, events, exits } = setup(t, {
      ignoresClosedStdin: true,
      turns: [{ lines: [initLine(), messageStart("msg-1"), textDelta("Working.")] }],
    });
    await client.start();
    const turn = rejectionOf(client.prompt("work"));
    await waitUntil("the turn to start", () => events.length > 0, 5000);
    spawned[0].stdin.destroy(new Error("write EPIPE"));
    const err = await turn;
    assert.ok(err instanceof ClaudeCodeError);
    assert.equal(err.message, "Claude Code could not be written to. Restart the worker.");
    const record = readRecord(cwd);
    assert.equal(isPidAlive(record.pid), false);
    assert.equal(fs.existsSync(mcpDirOf(record)), false);
    await client.close();
    assert.equal(exits.length, 1);
    assert.equal(exits[0].error, err);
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
    assert.equal(err.reason, "failed");
    assert.equal(err.message, "Claude Code does not offer this model. Choose another model.");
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
    const spawned = captureSpawns(t);
    const overage = quotaInfo({ utilization: 1, isUsingOverage: true });
    const stopped = setup(t, {
      turns: [
        {
          lines: [initLine(), rateLimit(overage)],
        },
      ],
    });
    await stopped.client.start();
    const written = [];
    const { stdin } = spawned[0];
    const write = stdin.write.bind(stdin);
    stdin.write = (line, ...rest) => {
      written.push(JSON.parse(line));
      return write(line, ...rest);
    };
    const err = await rejectionOf(stopped.client.prompt("work"));
    assert.deepEqual(
      written.map((message) => message.request?.subtype ?? message.type),
      ["user", "interrupt"],
    );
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
    await waitUntil("the fake claude to end", () => !isPidAlive(spawned[0].pid), 5000);
    await stopped.client.close();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(stopped.exits, []);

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
    assert.equal(fs.existsSync(recordPath(cwd)), false);
  });
});
