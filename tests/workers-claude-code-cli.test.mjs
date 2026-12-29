import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { isPidAlive } from "../scripts/broker/lifecycle.mjs";
import {
  checkInit,
  ClaudeCodeError,
  MIN_CLAUDE_VERSION,
  openClaudeCode,
  readClaudeStatus,
} from "../scripts/workers/claude-code-cli.mjs";
import { WorkerError } from "../scripts/workers/constants.mjs";
import { mk, waitUntil } from "./helpers.mjs";
import {
  FAKE_CLAUDE,
  mcpDirOf,
  ownTemp,
  readRecord,
  recordPath,
  rejectionOf,
  tryRecord,
  withIsolatedEnv,
  writeConfig,
} from "./helpers/claude-setup.mjs";

function fixture(t, config) {
  const dir = mk(t, "ignis-claude-fixture-");
  const script = path.join(dir, "claude.mjs");
  fs.copyFileSync(FAKE_CLAUDE, script);
  writeConfig(dir, config);
  return { dir, script, record: () => readRecord(dir) };
}

const CORE_ARGS = [
  "-p",
  "--input-format",
  "stream-json",
  "--output-format",
  "stream-json",
  "--verbose",
  "--include-partial-messages",
  "--restricted",
  "--setting-sources",
  "",
  "--strict-mcp-config",
  "--mcp-config",
  null,
  "--disable-slash-commands",
  "--tools",
  "Read,Glob,Grep,Edit,Write",
  "--permission-mode",
  "acceptEdits",
  "--permission-prompts",
  "none",
  "--no-session-persistence",
];

const MODEL_LIST = [
  {
    value: "default",
    resolvedModel: "model-default",
    displayName: "Default (recommended)",
    description: "Primary model",
    supportedEffortLevels: ["low"],
  },
  {
    value: "alpha",
    resolvedModel: "model-alpha",
    displayName: "Alpha",
    description: "Alpha model",
    supportedEffortLevels: ["low", "high"],
  },
  {
    value: "beta",
    resolvedModel: "model-beta",
    displayName: "Beta",
    description: "Beta needs usage credits for long work",
    supportedEffortLevels: ["medium"],
  },
  {
    value: "beta-alias",
    resolvedModel: "model-beta",
    displayName: "Beta alias",
    description: "Duplicate",
    supportedEffortLevels: ["low"],
  },
  {
    value: "plain",
    resolvedModel: "model-plain",
    displayName: "Plain",
    description: "Plain model",
  },
];

const HELLO_MODELS = [
  { id: "model-alpha", label: "Alpha", efforts: ["low", "high"], needsCredits: false },
  { id: "model-beta", label: "Beta", efforts: ["medium"], needsCredits: true },
  { id: "model-plain", label: "Plain", efforts: [], needsCredits: false },
];

describe("openClaudeCode", () => {
  it("exports the minimum version", () => {
    assert.equal(MIN_CLAUDE_VERSION, "2.1.358");
  });

  it("starts the program with the fixed arguments, an empty MCP file and a clean environment", async (t) => {
    const configDir = mk(t, "ignis-claude-config-");
    withIsolatedEnv(t, {
      ANTHROPIC_API_KEY: "invented-anthropic-key",
      ANTHROPIC_AUTH_TOKEN: "invented-auth-token",
      DEEPSEEK_API_KEY: "invented-deepseek-key",
      AGY_SAMPLE_VALUE: "invented-agy-value",
      CLAUDE_CONFIG_DIR: configDir,
    });
    const cwd = mk(t, "ignis-claude-work-");
    writeConfig(cwd, {});
    const session = await openClaudeCode({
      cwd,
      claudeCmd: FAKE_CLAUDE,
      model: "model-alpha",
      effort: "high",
    });
    const record = readRecord(cwd);
    const mcpFile = path.join(mcpDirOf(record), "mcp.json");
    assert.deepEqual(record.args, [
      ...CORE_ARGS.map((arg) => (arg === null ? mcpFile : arg)),
      "--model",
      "model-alpha",
      "--effort",
      "high",
    ]);
    assert.equal(fs.readFileSync(mcpFile, "utf8"), '{"mcpServers":{}}');
    const names = record.envNames.map((name) => name.toLowerCase());
    for (const forbidden of ["anthropic_api_key", "anthropic_auth_token", "deepseek_api_key"]) {
      assert.equal(names.includes(forbidden), false, forbidden);
    }
    assert.deepEqual(names.filter((name) => name.startsWith("agy_")), []);
    assert.equal(names.includes("claude_config_dir"), true);
    const mcpDir = path.dirname(mcpFile);
    assert.equal(fs.existsSync(mcpDir), true);
    await session.close();
    assert.equal(fs.existsSync(mcpDir), false);

    delete process.env.CLAUDE_CONFIG_DIR;
    const otherCwd = mk(t, "ignis-claude-work-");
    writeConfig(otherCwd, {});
    const plain = await openClaudeCode({ cwd: otherCwd, claudeCmd: FAKE_CLAUDE });
    const plainRecord = readRecord(otherCwd);
    const plainMcp = path.join(mcpDirOf(plainRecord), "mcp.json");
    assert.deepEqual(
      plainRecord.args,
      CORE_ARGS.map((arg) => (arg === null ? plainMcp : arg)),
    );
    assert.equal(
      plainRecord.envNames.some((name) => name.toUpperCase() === "CLAUDE_CONFIG_DIR"),
      false,
    );
    await plain.close();
  });

  it("prefers claudeCmd over IGNIS_CLAUDE_CMD and reads IGNIS_CLAUDE_CMD when claudeCmd is null", async (t) => {
    withIsolatedEnv(t, { IGNIS_CLAUDE_CMD: FAKE_CLAUDE });
    const cwd = mk(t, "ignis-claude-work-");
    writeConfig(cwd, {});
    const session = await openClaudeCode({ cwd });
    assert.equal(readRecord(cwd).pid > 0, true);
    await session.close();

    process.env.IGNIS_CLAUDE_CMD = path.join(cwd, "absent-claude");
    const otherCwd = mk(t, "ignis-claude-work-");
    writeConfig(otherCwd, {});
    const chosen = await openClaudeCode({ cwd: otherCwd, claudeCmd: FAKE_CLAUDE });
    assert.equal(readRecord(otherCwd).args.includes("--no-session-persistence"), true);
    await chosen.close();
  });

  it("removes the temp folder after a failed start and leaves no process", async (t) => {
    const temp = ownTemp(t);
    withIsolatedEnv(t, temp.env);
    const cwd = mk(t, "ignis-claude-work-");
    writeConfig(cwd, { version: "2.0.0" });
    const err = await rejectionOf(openClaudeCode({ cwd, claudeCmd: FAKE_CLAUDE }));
    assert.ok(err instanceof ClaudeCodeError);
    assert.equal(err.reason, "too_old");
    const record = readRecord(cwd);
    assert.equal(fs.existsSync(mcpDirOf(record)), false);
    await waitUntil("the fake claude to end", () => !isPidAlive(record.pid), 5000);

    for (const claudeCmd of [path.join(cwd, "absent-claude"), "ignis-absent-claude"]) {
      const missing = await rejectionOf(openClaudeCode({ cwd, claudeCmd }));
      assert.equal(missing.reason, "missing");
    }
    assert.deepEqual(temp.names().filter((name) => name.startsWith("ignis-claude-mcp-")), []);
  });

  it("ends a start in progress when its signal aborts, and leaves no process and no temp folder", async (t) => {
    withIsolatedEnv(t);
    const cwd = mk(t, "ignis-claude-work-");
    writeConfig(cwd, { hangInitialize: true });
    const abort = new AbortController();
    const opening = rejectionOf(
      openClaudeCode({ cwd, claudeCmd: FAKE_CLAUDE, startupTimeoutMs: 5000, signal: abort.signal }),
    );
    await waitUntil("the fake claude to start", () => fs.existsSync(recordPath(cwd)), 5000);
    abort.abort();
    const err = await opening;
    assert.equal(err.message, "Claude Code was closed.");
    const record = readRecord(cwd);
    assert.equal(fs.existsSync(mcpDirOf(record)), false);
    await waitUntil("the fake claude to end", () => !isPidAlive(record.pid), 5000);

    const unused = mk(t, "ignis-claude-work-");
    const late = await rejectionOf(
      openClaudeCode({ cwd: unused, claudeCmd: FAKE_CLAUDE, signal: abort.signal }),
    );
    assert.equal(late.message, "Claude Code was closed.");
    assert.equal(fs.existsSync(recordPath(unused)), false);
  });

  it("runs a turn after its signal aborts, when the start was already complete", async (t) => {
    withIsolatedEnv(t);
    const cwd = mk(t, "ignis-claude-work-");
    writeConfig(cwd, { turns: [{ lines: [{ type: "result", result: "Done." }] }] });
    const abort = new AbortController();
    const events = [];
    const session = await openClaudeCode({
      cwd,
      claudeCmd: FAKE_CLAUDE,
      signal: abort.signal,
      onEvent: (message) => events.push(message),
    });
    abort.abort();
    session.send("hello");
    await waitUntil("the end of the turn", () => events.length > 0, 5000);
    assert.equal(events[0].result, "Done.");
    await session.close();
  });

  it("removes the temp folder when the program ends by itself, before it reports the end", async (t) => {
    withIsolatedEnv(t);
    const cwd = mk(t, "ignis-claude-work-");
    writeConfig(cwd, { turns: [{ exit: { code: 3, stderr: "last words" } }] });
    const exits = [];
    const session = await openClaudeCode({
      cwd,
      claudeCmd: FAKE_CLAUDE,
      onExit: (info) => exits.push({ ...info, folder: fs.existsSync(mcpDirOf(readRecord(cwd))) }),
    });
    session.send("hello");
    await waitUntil("the end of the program", () => exits.length > 0, 5000);
    assert.equal(exits[0].code, 3);
    assert.equal(exits[0].error.message, "last words");
    assert.equal(exits[0].folder, false);
    await session.close();
    assert.equal(exits.length, 1);
  });

  it("says that the folder does not exist, instead of a missing program", async (t) => {
    withIsolatedEnv(t);
    const root = mk(t, "ignis-claude-work-");
    const file = path.join(root, "file.txt");
    fs.writeFileSync(file, "");
    for (const cwd of [path.join(root, "absent-folder"), file]) {
      const err = await rejectionOf(openClaudeCode({ cwd, claudeCmd: FAKE_CLAUDE }));
      assert.ok(err instanceof ClaudeCodeError);
      assert.equal(err.reason, "failed");
      assert.equal(err.message, `The folder of the worker does not exist: ${cwd}`);
    }
  });

  it("reports version, plan and models, and drops the e-mail and organisation of the account", async (t) => {
    withIsolatedEnv(t);
    const cwd = mk(t, "ignis-claude-work-");
    const email = "person@example.invalid";
    const organization = "Example Organisation";
    writeConfig(cwd, {
      version: "2.1.358",
      account: { email, organization, subscriptionType: "Example Plan", apiProvider: "firstParty" },
      models: MODEL_LIST,
    });
    const events = [];
    const session = await openClaudeCode({
      cwd,
      claudeCmd: FAKE_CLAUDE,
      onEvent: (message) => events.push(message),
    });
    assert.deepEqual(session.hello, {
      version: "2.1.358",
      plan: "Example Plan",
      models: HELLO_MODELS,
    });
    assert.equal(session.hello.models.some((model) => model.id === "model-default"), false);
    const shown = JSON.stringify({ hello: session.hello, events });
    assert.equal(shown.includes(email), false);
    assert.equal(shown.includes(organization), false);
    assert.deepEqual(events, []);
    await session.close();
  });

  it("gives each reason its own message, in plain words, and leaves no process", async (t) => {
    withIsolatedEnv(t);
    const work = (config) => {
      const cwd = mk(t, "ignis-claude-work-");
      writeConfig(cwd, config);
      return cwd;
    };
    const cases = [
      {
        reason: "missing",
        cwd: work({}),
        cmd: null,
        opts: {},
      },
      { reason: "too_old", cwd: work({ version: "2.1.357" }), opts: {} },
      { reason: "signed_out", cwd: work({ account: null }), opts: {} },
      { reason: "signed_out", cwd: work({ account: {} }), opts: {} },
      {
        reason: "signed_out",
        cwd: work({ account: { tokenSource: "none", apiProvider: "firstParty" } }),
        opts: {},
      },
      {
        reason: "not_plan",
        cwd: work({
          account: { email: "key@example.invalid", organization: "Example", apiProvider: "firstParty" },
        }),
        opts: {},
      },
      {
        reason: "not_plan",
        cwd: work({
          account: {
            email: "key@example.invalid",
            organization: "Example",
            subscriptionType: "Example Plan",
            apiProvider: "bedrock",
          },
        }),
        opts: {},
      },
      { reason: "limits", cwd: work({ permissionMode: "bypassPermissions" }), opts: {} },
      {
        reason: "failed",
        cwd: work({ exitAtStart: { code: 1, stderr: "error: unknown option '--example-flag'" } }),
        opts: {},
      },
      { reason: "failed", cwd: work({ hangInitialize: true }), opts: { startupTimeoutMs: 300 } },
    ];
    const messagesByReason = new Map();
    for (const entry of cases) {
      const cmd = entry.cmd === null ? path.join(entry.cwd, "absent-claude") : FAKE_CLAUDE;
      const err = await rejectionOf(
        openClaudeCode({ cwd: entry.cwd, claudeCmd: cmd, ...entry.opts }),
      );
      assert.ok(err instanceof ClaudeCodeError);
      assert.ok(err instanceof WorkerError);
      assert.equal(err.reason, entry.reason);
      assert.equal(typeof err.message, "string");
      assert.ok(err.message.length > 0);
      assert.equal(err.resetsAt, null);
      if (!messagesByReason.has(err.reason)) messagesByReason.set(err.reason, new Set());
      messagesByReason.get(err.reason).add(err.message);
      if (entry.cmd !== null) {
        const record = readRecord(entry.cwd);
        await waitUntil("the fake claude to end", () => !isPidAlive(record.pid), 5000);
      }
    }
    const firstOfEach = [...messagesByReason.values()].map((set) => [...set][0]);
    assert.equal(new Set(firstOfEach).size, firstOfEach.length);
    assert.equal(
      [...messagesByReason.get("signed_out")][0],
      "Claude Code is not signed in. Run `claude` in a terminal and sign in.",
    );
    const failedMessages = [...messagesByReason.get("failed")];
    assert.equal(failedMessages.length, 2);
    assert.equal(
      failedMessages.some((message) => message.includes("error: unknown option '--example-flag'")),
      true,
    );
    for (const message of messagesByReason.values()) {
      for (const text of message) assert.notEqual(text.trim(), "");
    }
  });

  it("redacts secret values from the last line of stderr", async (t) => {
    withIsolatedEnv(t, { DEEPSEEK_API_KEY: "invented-secret-value" });
    const cwd = mk(t, "ignis-claude-work-");
    writeConfig(cwd, {
      exitAtStart: { code: 1, stderr: "stop: invented-secret-value is not accepted" },
    });
    const err = await rejectionOf(openClaudeCode({ cwd, claudeCmd: FAKE_CLAUDE }));
    assert.equal(err.reason, "failed");
    assert.equal(err.message.includes("invented-secret-value"), false);
    assert.equal(err.message, "stop: *** is not accepted");
  });

  it("redacts the account from the last line of stderr", async (t) => {
    withIsolatedEnv(t);
    const cwd = mk(t, "ignis-claude-work-");
    writeConfig(cwd, {
      account: {
        email: "person@example.invalid",
        organization: "Example Organisation",
        subscriptionType: "Example Plan",
        apiProvider: "firstParty",
      },
      turns: [{ exit: { code: 1, stderr: "no access: person@example.invalid of Example Organisation" } }],
    });
    const exits = [];
    const session = await openClaudeCode({
      cwd,
      claudeCmd: FAKE_CLAUDE,
      onExit: (info) => exits.push(info),
    });
    session.send("hello");
    await waitUntil("the end of the program", () => exits.length > 0, 5000);
    assert.equal(exits[0].error.message, "no access: *** of ***");
  });
});

describe("checkInit", () => {
  const recordedInit = {
    type: "system",
    subtype: "init",
    cwd: "/work/example-repo",
    session_id: "00000000-0000-4000-8000-000000000001",
    tools: ["Edit", "Glob", "Grep", "Read", "Write"],
    mcp_servers: [],
    model: "model-alpha",
    permissionMode: "acceptEdits",
    slash_commands: [],
    apiKeySource: "none",
    claude_code_version: "2.1.358",
    additional_directories: [],
  };

  it("accepts the recorded init and an init without additional_directories", () => {
    assert.doesNotThrow(() => checkInit(recordedInit));
    const withoutFolders = { ...recordedInit };
    delete withoutFolders.additional_directories;
    assert.doesNotThrow(() => checkInit(withoutFolders));
    assert.doesNotThrow(() => checkInit({ ...recordedInit, tools: [...recordedInit.tools].reverse() }));
  });

  it("refuses a sixth tool, a missing tool, an MCP server, another mode, a key source and an extra folder", () => {
    const wider = [
      { ...recordedInit, tools: [...recordedInit.tools, "Bash"] },
      { ...recordedInit, tools: recordedInit.tools.filter((tool) => tool !== "Glob") },
      {
        ...recordedInit,
        mcp_servers: [{ name: "example", status: "connected" }],
      },
      { ...recordedInit, permissionMode: "bypassPermissions" },
      { ...recordedInit, apiKeySource: "ANTHROPIC_API_KEY" },
      { ...recordedInit, additional_directories: ["/work/elsewhere"] },
    ];
    for (const message of wider) {
      assert.throws(
        () => checkInit(message),
        (err) =>
          err instanceof ClaudeCodeError && err instanceof WorkerError && err.reason === "limits",
      );
    }
  });
});

describe("readClaudeStatus", () => {
  it("ends at once when its signal aborts, and leaves no process and no folder", async (t) => {
    const temp = ownTemp(t);
    withIsolatedEnv(t, temp.env);
    const silent = fixture(t, { hangInitialize: true });
    const abort = new AbortController();
    const reading = readClaudeStatus({ claudeCmd: silent.script, timeoutMs: 8000, signal: abort.signal });
    await waitUntil("the handshake", () => tryRecord(silent.dir)?.stdin.length === 1, 5000);
    abort.abort();
    const { available, message } = await reading;
    assert.equal(available, false);
    assert.equal(message, "Claude Code was closed.");
    assert.equal(isPidAlive(silent.record().pid), false);
    assert.deepEqual(temp.names().filter((name) => /^ignis-claude-(status|mcp)-/.test(name)), []);
  });

  it("gives the reason failed, and does not throw, when the temp folder cannot be used", async (t) => {
    const { dir, script } = fixture(t, {});
    const missing = path.join(dir, "missing");
    withIsolatedEnv(t, { TEMP: missing, TMP: missing, TMPDIR: missing });
    const { available, reason, message, models } = await readClaudeStatus({ claudeCmd: script, timeoutMs: 5000 });
    assert.deepEqual([available, reason, models], [false, "failed", []]);
    assert.match(message, /ENOENT/);
    assert.equal(tryRecord(dir), null);
  });

  it("reads the handshake, never sends a message and never throws for an unhealthy CLI", async (t) => {
    const temp = ownTemp(t);
    withIsolatedEnv(t, temp.env);
    const healthy = fixture(t, {
      account: {
        email: "person@example.invalid",
        organization: "Example Organisation",
        subscriptionType: "Example Plan",
        apiProvider: "firstParty",
      },
      models: MODEL_LIST,
    });
    const status = await readClaudeStatus({ claudeCmd: healthy.script, timeoutMs: 5000 });
    assert.deepEqual(status, {
      available: true,
      reason: null,
      message: null,
      version: "2.1.358",
      plan: "Example Plan",
      models: HELLO_MODELS,
    });
    const record = healthy.record();
    const requests = record.stdin.map((line) => JSON.parse(line));
    assert.deepEqual(requests, [
      { type: "control_request", request_id: "1", request: { subtype: "initialize" } },
    ]);
    assert.equal(record.stdin.some((line) => line.includes('"type":"user"')), false);
    await waitUntil("the fake claude to end", () => !isPidAlive(record.pid), 5000);

    const unhealthy = [
      [{ version: "2.0.0" }, "too_old"],
      [{ account: null }, "signed_out"],
      [
        {
          account: {
            email: "key@example.invalid",
            organization: "Example",
            subscriptionType: "Example Plan",
            apiProvider: "bedrock",
          },
        },
        "not_plan",
      ],
      [{ permissionMode: "bypassPermissions" }, "limits"],
      [{ exitAtStart: { code: 1, stderr: "error: unknown option '--example-flag'" } }, "failed"],
      [{ hangInitialize: true }, "failed"],
    ];
    for (const [config, reason] of unhealthy) {
      const bad = fixture(t, config);
      const answer = await readClaudeStatus({ claudeCmd: bad.script, timeoutMs: config.hangInitialize ? 300 : 5000 });
      assert.equal(answer.available, false);
      assert.equal(answer.reason, reason);
      assert.equal(typeof answer.message, "string");
      assert.ok(answer.message.length > 0);
      assert.equal(answer.version, null);
      assert.equal(answer.plan, null);
      assert.deepEqual(answer.models, []);
      const pid = bad.record().pid;
      await waitUntil("the fake claude to end", () => !isPidAlive(pid), 5000);
    }

    const missing = await readClaudeStatus({
      claudeCmd: path.join(healthy.dir, "absent-claude"),
      timeoutMs: 1000,
    });
    assert.equal(missing.available, false);
    assert.equal(missing.reason, "missing");
    assert.equal(missing.version, null);
    assert.deepEqual(missing.models, []);
    assert.deepEqual(temp.names().filter((name) => /^ignis-claude-(status|mcp)-/.test(name)), []);
  });
});
