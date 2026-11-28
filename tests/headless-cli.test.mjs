import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import {
  DEFAULT_SMOKE_TIMEOUT_MS,
  DEFAULT_TIMEOUT_MS,
  EMPTY_MCP_CONFIG,
  SMOKE_PROMPT,
  VALID_BACKENDS,
  buildClaudeArgs,
  buildCodexArgs,
  invokeBackend,
  invokeCli,
  noVerdictReason,
  parseVerdict,
  resolveCommand,
  runSmokeTest,
} from "../scripts/lib/headless-cli.mjs";
import { mkTemp, removeTree } from "./helpers.mjs";

function withTempDir(fn) {
  const dir = mkTemp("ignis-headless-cli-");
  try {
    return fn(dir);
  } finally {
    removeTree(dir);
  }
}

function withEnv(overrides, fn) {
  const previous = new Map();
  for (const [key, value] of Object.entries(overrides)) {
    previous.set(key, Object.hasOwn(process.env, key) ? process.env[key] : undefined);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return fn();
  } finally {
    for (const [key, value] of previous.entries()) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function writeStub(dir, name, source) {
  const filePath = path.join(dir, name);
  fs.writeFileSync(filePath, source, "utf8");
  return filePath;
}

function createEchoStub(dir, name = "echo-stub.mjs") {
  return writeStub(
    dir,
    name,
    `import fs from "node:fs";
const stdin = fs.readFileSync(0, "utf8");
const argv = process.argv.slice(2);
const at = argv.indexOf("--mcp-config");
const configPath = at === -1 ? null : argv[at + 1];
const mcpConfig =
  configPath === null
    ? null
    : {
        path: configPath,
        exists: fs.existsSync(configPath),
        content: fs.existsSync(configPath) ? fs.readFileSync(configPath, "utf8") : null,
      };
process.stdout.write(JSON.stringify({ argv, stdin, cwd: process.cwd(), mcpConfig }) + "\\n");
`
  );
}

describe("headless-cli: exported constants", () => {
  it("exports the frozen defaults and backend set", () => {
    assert.equal(DEFAULT_TIMEOUT_MS, 180_000);
    assert.equal(DEFAULT_SMOKE_TIMEOUT_MS, 45_000);
    assert.equal(EMPTY_MCP_CONFIG, '{"mcpServers":{}}');
    assert.equal(SMOKE_PROMPT, "Reply with the exact word: OK");
    assert.deepEqual([...VALID_BACKENDS], ["auto", "native", "claude", "codex"]);
  });
});

describe("headless-cli: buildClaudeArgs and buildCodexArgs", () => {
  it("buildClaudeArgs constructs the isolated claude argv with defaults", () => {
    assert.deepEqual(buildClaudeArgs("review stdin", null, null, "/tmp/mcp.json"), [
      "-p",
      "review stdin",
      "--model",
      "opus",
      "--effort",
      "high",
      "--permission-mode",
      "dontAsk",
      "--tools",
      "",
      "--setting-sources",
      "",
      "--disable-slash-commands",
      "--strict-mcp-config",
      "--mcp-config",
      "/tmp/mcp.json",
      "--no-session-persistence",
    ]);
  });

  it("buildClaudeArgs honors custom model and effort without forbidden flags", () => {
    const args = buildClaudeArgs("short prompt", "sonnet", "medium", "/tmp/empty.json");
    assert.equal(args[args.indexOf("--model") + 1], "sonnet");
    assert.equal(args[args.indexOf("--effort") + 1], "medium");
    assert.equal(args[args.indexOf("--mcp-config") + 1], "/tmp/empty.json");
    const forbidden = ["--allowedTools", "--allowed-tools", "--bare", "--add-dir", "--settings"];
    assert.deepEqual(
      args.filter((arg) => forbidden.includes(arg)),
      []
    );
  });

  it("buildCodexArgs includes -m after exec when a model is provided", () => {
    assert.deepEqual(buildCodexArgs("gpt-5.4"), [
      "exec",
      "-m",
      "gpt-5.4",
      "--sandbox",
      "read-only",
      "-c",
      "approval_policy=never",
      "-",
    ]);
  });

  it("buildCodexArgs omits -m when model is null or empty", () => {
    assert.deepEqual(buildCodexArgs(null), [
      "exec",
      "--sandbox",
      "read-only",
      "-c",
      "approval_policy=never",
      "-",
    ]);
    assert.deepEqual(buildCodexArgs(""), [
      "exec",
      "--sandbox",
      "read-only",
      "-c",
      "approval_policy=never",
      "-",
    ]);
  });
});

describe("headless-cli: resolveCommand", () => {
  it("falls back to default binary names when env overrides are unset", () => {
    withEnv({ IGNIS_CLAUDE_CMD: undefined, IGNIS_CODEX_CMD: undefined }, () => {
      assert.equal(resolveCommand("claude"), "claude");
      assert.equal(resolveCommand("codex"), "codex");
    });
  });

  it("honors trimmed IGNIS_CLAUDE_CMD and IGNIS_CODEX_CMD overrides", () => {
    withEnv({ IGNIS_CLAUDE_CMD: "  /custom/claude.mjs  ", IGNIS_CODEX_CMD: " /custom/codex.mjs " }, () => {
      assert.equal(resolveCommand("claude"), "/custom/claude.mjs");
      assert.equal(resolveCommand("codex"), "/custom/codex.mjs");
    });
  });

  it("throws on unsupported backends", () => {
    assert.throws(() => resolveCommand("auto"), /unsupported backend: auto/);
    assert.throws(() => resolveCommand("native"), /unsupported backend: native/);
  });
});

describe("headless-cli: invokeCli and invokeBackend", () => {
  it("invokeCli executes a Node script stub and delivers stdin payload", () => {
    withTempDir((dir) => {
      const stub = createEchoStub(dir);
      const res = invokeCli(stub, ["--flag", "value"], {
        cwd: dir,
        input: "payload on stdin\n",
        timeoutMs: 15_000,
      });
      assert.equal(res.error, undefined);
      assert.equal(res.status, 0);
      const seen = JSON.parse(res.stdout);
      assert.deepEqual(seen.argv, ["--flag", "value"]);
      assert.equal(seen.stdin, "payload on stdin\n");
    });
  });

  it("invokeCli returns ENOENT error object when a bare CLI binary is missing", () => {
    const res = invokeCli("ignis-missing-cli-binary-9999", [], {
      cwd: process.cwd(),
      input: "",
      timeoutMs: 5_000,
    });
    assert.equal(res.status, null);
    assert.equal(res.error?.code, "ENOENT");
    assert.match(res.error?.message ?? "", /ignis-missing-cli-binary-9999/);
  });

  it("invokeBackend for claude creates empty MCP config, delivers payload via stdin, and cleans up temp dir", () => {
    withTempDir((dir) => {
      const stub = createEchoStub(dir, "claude-stub.mjs");
      const largePayload = `diff --git a/x.js b/x.js\n+${"a".repeat(32_768)}\n`;
      const res = withEnv({ IGNIS_CLAUDE_CMD: stub }, () =>
        invokeBackend("claude", "Review the diff on stdin.", "sonnet", "low", {
          cwd: dir,
          input: largePayload,
          timeoutMs: 15_000,
        })
      );
      assert.equal(res.error, undefined);
      assert.equal(res.status, 0);
      const seen = JSON.parse(res.stdout);
      assert.equal(seen.argv[0], "-p");
      assert.equal(seen.argv[1], "Review the diff on stdin.");
      assert.equal(seen.argv[seen.argv.indexOf("--model") + 1], "sonnet");
      assert.equal(seen.argv[seen.argv.indexOf("--effort") + 1], "low");
      assert.equal(seen.stdin, largePayload);
      assert.equal(seen.mcpConfig.exists, true);
      assert.equal(seen.mcpConfig.content, EMPTY_MCP_CONFIG);
      assert.equal(fs.existsSync(path.dirname(seen.mcpConfig.path)), false);
    });
  });

  it("invokeBackend for claude cleans up the temp MCP dir even when the CLI exits non-zero", () => {
    withTempDir((dir) => {
      const recorded = path.join(dir, "recorded-mcp.txt");
      const stub = writeStub(
        dir,
        "claude-fail.mjs",
        `import fs from "node:fs";
const argv = process.argv.slice(2);
fs.writeFileSync(${JSON.stringify(recorded)}, argv[argv.indexOf("--mcp-config") + 1], "utf8");
process.stderr.write("boom\\n");
process.exit(2);
`
      );
      const res = withEnv({ IGNIS_CLAUDE_CMD: stub }, () =>
        invokeBackend("claude", "Review stdin.", "opus", "high", {
          cwd: dir,
          input: "diff",
          timeoutMs: 15_000,
        })
      );
      assert.equal(res.status, 2);
      const mcpPath = fs.readFileSync(recorded, "utf8");
      assert.equal(fs.existsSync(path.dirname(mcpPath)), false);
    });
  });

  it("invokeBackend for codex passes model args and delivers prompt+payload via stdin", () => {
    withTempDir((dir) => {
      const stub = createEchoStub(dir, "codex-stub.mjs");
      const payload = "Review this plan.\n\n# Plan\nStep 1";
      const res = withEnv({ IGNIS_CODEX_CMD: stub }, () =>
        invokeBackend("codex", "unused-for-codex-argv", "gpt-5.4", "high", {
          cwd: dir,
          input: payload,
          timeoutMs: 15_000,
        })
      );
      assert.equal(res.error, undefined);
      assert.equal(res.status, 0);
      const seen = JSON.parse(res.stdout);
      assert.deepEqual(seen.argv, [
        "exec",
        "-m",
        "gpt-5.4",
        "--sandbox",
        "read-only",
        "-c",
        "approval_policy=never",
        "-",
      ]);
      assert.equal(seen.stdin, payload);
      assert.equal(seen.mcpConfig, null);
    });
  });
});

describe("headless-cli: parseVerdict and noVerdictReason", () => {
  it("parses PASS and ISSUES verdicts, ignores template lines, and returns null when missing", () => {
    assert.equal(parseVerdict("Looks good.\nStatus: PASS\n"), "PASS");
    assert.equal(parseVerdict("- **Status:** `issues`\n"), "ISSUES");
    assert.equal(parseVerdict("End with Status: PASS | ISSUES\n"), null);
    assert.equal(parseVerdict("Status: PASS | ISSUES\nStatus: ISSUES\n"), "ISSUES");
    assert.equal(parseVerdict("Status: PASS\nWait, found a bug.\nStatus: ISSUES\n"), "ISSUES");
    assert.equal(parseVerdict("Status: PASSED\n"), null);
    assert.equal(parseVerdict("No verdict here.\n"), null);
    assert.equal(parseVerdict(""), null);
  });

  it("formats noVerdictReason for empty and non-empty outputs", () => {
    assert.equal(noVerdictReason(""), "headless reviewer returned no verdict (empty output)");
    assert.equal(noVerdictReason("  \n\t "), "headless reviewer returned no verdict (empty output)");
    assert.equal(
      noVerdictReason("Line one\n\tLine two\n"),
      "headless reviewer returned no verdict (no Status line): Line one Line two"
    );
    const longOutput = "x".repeat(250);
    assert.equal(
      noVerdictReason(longOutput),
      `headless reviewer returned no verdict (no Status line): ${"x".repeat(200)}`
    );
  });
});

describe("headless-cli: runSmokeTest", () => {
  it("succeeds for claude and verifies the temp empty MCP config exists during execution", () => {
    withTempDir((dir) => {
      const stub = writeStub(
        dir,
        "claude-smoke.mjs",
        `import fs from "node:fs";
const argv = process.argv.slice(2);
const configPath = argv[argv.indexOf("--mcp-config") + 1];
const ok = fs.existsSync(configPath) && fs.readFileSync(configPath, "utf8") === '${EMPTY_MCP_CONFIG}';
process.stdout.write(ok ? "OK\\n" : "BAD_MCP\\n");
`
      );
      const res = withEnv({ IGNIS_CLAUDE_CMD: stub }, () =>
        runSmokeTest({ backend: "claude", cwd: dir, timeoutMs: 15_000 })
      );
      assert.deepEqual(res, {
        ok: true,
        backend: "claude",
        model: "opus",
        output: "OK",
        stderr: "",
      });
    });
  });

  it("succeeds for codex and passes SMOKE_PROMPT on stdin", () => {
    withTempDir((dir) => {
      const stub = writeStub(
        dir,
        "codex-smoke.mjs",
        `import fs from "node:fs";
const stdin = fs.readFileSync(0, "utf8");
process.stdout.write(stdin === ${JSON.stringify(SMOKE_PROMPT)} ? "OK\\n" : "WRONG_STDIN\\n");
`
      );
      const res = withEnv({ IGNIS_CODEX_CMD: stub }, () =>
        runSmokeTest({ backend: "codex", model: "gpt-5.4", cwd: dir, timeoutMs: 15_000 })
      );
      assert.deepEqual(res, {
        ok: true,
        backend: "codex",
        model: "gpt-5.4",
        output: "OK",
        stderr: "",
      });
    });
  });

  it("returns ok: false when binary is missing or output does not contain OK", () => {
    withTempDir((dir) => {
      const missing = withEnv({ IGNIS_CLAUDE_CMD: "ignis-missing-smoke-binary-9999" }, () =>
        runSmokeTest({ backend: "claude", cwd: dir, timeoutMs: 5_000 })
      );
      assert.equal(missing.ok, false);
      assert.equal(missing.backend, "claude");
      assert.match(missing.stderr, /ignis-missing-smoke-binary-9999/);

      const badStub = writeStub(dir, "bad-smoke.mjs", 'process.stdout.write("NOPE\\n");\n');
      const bad = withEnv({ IGNIS_CLAUDE_CMD: badStub }, () =>
        runSmokeTest({ backend: "claude", cwd: dir, timeoutMs: 15_000 })
      );
      assert.equal(bad.ok, false);
      assert.equal(bad.output, "NOPE");
    });
  });

  it("throws when backend is not claude or codex", () => {
    assert.throws(() => runSmokeTest({ backend: "auto" }), /--smoke-test requires --backend claude\|codex/);
    assert.throws(() => runSmokeTest({ backend: "native" }), /--smoke-test requires --backend claude\|codex/);
  });
});
