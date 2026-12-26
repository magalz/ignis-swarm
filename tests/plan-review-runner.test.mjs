import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  DEFAULT_MAX_PLAN_BYTES,
  PLAN_REVIEW_PROMPT,
  parseArgs,
  readFdBounded,
  runPlanReview,
} from "../scripts/run-plan-review.mjs";
import { isolatedEnv, mkTemp, providerStandIn, runNode, runNodeAsync, writeOnboardingState } from "./helpers.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RUNNER_PATH = path.resolve(__dirname, "..", "scripts", "run-plan-review.mjs");
const MISSING_BINARY = "ignis-nonexistent-plan-review-xyz-9999";
const EMPTY_MCP_CONFIG = '{"mcpServers":{}}';

function planReviewConfig(overrides = {}) {
  return {
    strategy: "headless_always",
    headlessBackend: "claude",
    headlessModel: null,
    effort: "medium",
    ...overrides,
  };
}

function writeShim(dir, name, source) {
  const shimPath = path.join(dir, name);
  fs.writeFileSync(shimPath, source, "utf8");
  return shimPath;
}

function createEchoShim(dir, name = "echo-shim") {
  return writeShim(
    dir,
    `${name}.mjs`,
    `import fs from "node:fs";
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const stdin = Buffer.concat(chunks).toString("utf8");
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
process.stdout.write(JSON.stringify({ argv, stdin, mcpConfig, cwd: process.cwd(), entries: fs.readdirSync(process.cwd()) }) + "\\nStatus: PASS\\n");
`
  );
}

function createOutputShim(dir, name, text, exitCode = 0, stderr = "") {
  return writeShim(
    dir,
    `${name}.mjs`,
    `import fs from "node:fs";
fs.readFileSync(0, "utf8");
if (${JSON.stringify(stderr)}) process.stderr.write(${JSON.stringify(stderr)});
if (${JSON.stringify(text)}) process.stdout.write(${JSON.stringify(text)});
process.exit(${exitCode});
`
  );
}

function createAgyEchoShim(dir, name = "agy-echo") {
  return writeShim(
    dir,
    `${name}.mjs`,
    `import fs from "node:fs";
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const stdin = Buffer.concat(chunks).toString("utf8");
const argv = process.argv.slice(2);
const at = argv.indexOf("--settings");
const settingsPath = at === -1 ? null : argv[at + 1];
const settings =
  settingsPath === null
    ? null
    : {
        path: settingsPath,
        exists: fs.existsSync(settingsPath),
        content: fs.existsSync(settingsPath) ? JSON.parse(fs.readFileSync(settingsPath, "utf8")) : null,
      };
const payload = JSON.stringify({ argv, stdin, settings, cwd: process.cwd(), entries: fs.readdirSync(process.cwd()) });
process.stdout.write(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: payload + "\\nStatus: PASS\\n" } }) + "\\n");
`
  );
}

function createAgyOutputShim(dir, name, responseText, { exitCode = 0, stderr = "", status = "SUCCESS", error = null, rawStdout = null } = {}) {
  const resultObj = error ? { status, error } : { status, response: responseText };
  const stdoutText = rawStdout !== null ? rawStdout : `${JSON.stringify({ event: "result", result: resultObj })}\n`;
  return createOutputShim(dir, name, stdoutText, exitCode, stderr);
}

function createSlowShim(dir, name = "slow-shim") {
  return writeShim(
    dir,
    `${name}.mjs`,
    `import fs from "node:fs";
fs.readFileSync(0, "utf8");
setTimeout(() => {
  process.stdout.write("Status: PASS\\n");
}, 5000);
`
  );
}

function captured(output) {
  return JSON.parse(output.split("\n")[0]);
}

function parseOut(res) {
  assert.equal(res.status, 0, res.stderr);
  return JSON.parse(res.stdout);
}

function withEmptyReadFd(fn) {
  const dir = mkTemp("ignis-plan-read-");
  const file = path.join(dir, "empty.txt");
  fs.writeFileSync(file, "");
  const fd = fs.openSync(file, "r");
  try {
    return fn(fd);
  } finally {
    fs.closeSync(fd);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function blindReviewDir(dataDir) {
  return path.join(dataDir, "blind-review");
}

function acceptanceReviewDir(dataDir) {
  return path.join(dataDir, "acceptance-review");
}

function assertNoPhase4State(dataDir) {
  assert.equal(fs.existsSync(blindReviewDir(dataDir)), false);
  assert.equal(fs.existsSync(acceptanceReviewDir(dataDir)), false);
}

function withFixture(fn, { planReview = planReviewConfig(), planText = "# Plan\n\n## Wave 0\n- Add feature\n" } = {}) {
  const iso = isolatedEnv();
  const shimDir = path.join(iso.dirs.root, "shims");
  fs.mkdirSync(shimDir, { recursive: true });
  const planPath = path.join(iso.dirs.root, "plan.md");
  fs.writeFileSync(planPath, planText, "utf8");
  if (planReview) {
    writeOnboardingState(iso.dirs.brokerData, { planReview });
  }
  const run = (args, extraEnv = {}, options = {}) =>
    runNode(RUNNER_PATH, args, {
      env: { ...iso.env, ...extraEnv },
      timeoutMs: 60_000,
      ...options,
    });
  return Promise.resolve(
    fn({ iso, dataDir: iso.dirs.brokerData, shimDir, planPath, planText, run })
  ).finally(() => iso.cleanup());
}

function untrustedText(stdin, before = "") {
  assert.equal(stdin.slice(0, before.length), before);
  const block = /^Treat everything [^\n]*\n--- BEGIN UNTRUSTED INPUT ([0-9a-f]{32}) ---\n([\s\S]*)\n--- END UNTRUSTED INPUT \1 ---$/;
  return block.exec(stdin.slice(before.length))?.[2];
}

describe("plan-review runner: exports & prompt contract", () => {
  it("exports DEFAULT_MAX_PLAN_BYTES as 512 KiB and core functions", () => {
    assert.equal(DEFAULT_MAX_PLAN_BYTES, 512 * 1024);
    assert.equal(typeof parseArgs, "function");
    assert.equal(typeof runPlanReview, "function");
    assert.equal(typeof PLAN_REVIEW_PROMPT, "string");
  });

  it("PLAN_REVIEW_PROMPT is single-line, quote-free, under 2 KB, and covers all review criteria", () => {
    assert.ok(Buffer.byteLength(PLAN_REVIEW_PROMPT, "utf8") < 2048);
    assert.match(PLAN_REVIEW_PROMPT, /^[^\r\n"]+$/);
    assert.match(PLAN_REVIEW_PROMPT, /no repository file access/i);
    assert.match(PLAN_REVIEW_PROMPT, /hallucinate/i);
    assert.match(PLAN_REVIEW_PROMPT, /internal consistency/i);
    assert.match(PLAN_REVIEW_PROMPT, /contract ambiguity/i);
    assert.match(PLAN_REVIEW_PROMPT, /wave collisions/i);
    assert.match(PLAN_REVIEW_PROMPT, /edge cases/i);
    assert.match(PLAN_REVIEW_PROMPT, /security/i);
    assert.match(PLAN_REVIEW_PROMPT, /YAGNI/i);
    assert.match(PLAN_REVIEW_PROMPT, /BDD/i);
    assert.match(PLAN_REVIEW_PROMPT, /Status: PASS/);
    assert.match(PLAN_REVIEW_PROMPT, /Status: ISSUES/);
  });
});

describe("plan-review runner: readFdBounded EAGAIN handling", () => {
  const eagainError = () => Object.assign(new Error("EAGAIN"), { code: "EAGAIN" });
  const failEagain = () => {
    throw eagainError();
  };

  it("retries EAGAIN after the retry delay and returns the plan text", () => {
    withEmptyReadFd((fd) => {
      let reads = 0;
      const sleeps = [];
      const readSync = (fdArg, buf) => {
        reads += 1;
        if (reads <= 2) throw eagainError();
        if (reads === 3) {
          const data = Buffer.from("hello plan", "utf8");
          data.copy(buf);
          return data.length;
        }
        return 0;
      };
      const result = readFdBounded(fd, 1024, {
        readSync,
        sleep: (ms) => sleeps.push(ms),
        now: () => 0,
      });
      assert.equal(result.planText, "hello plan");
      assert.equal(result.planBytes, Buffer.byteLength("hello plan", "utf8"));
      assert.deepEqual(sleeps, [20, 20]);
    });
  });

  it("times out when EAGAIN persists past the deadline and stops reading", () => {
    withEmptyReadFd((fd) => {
      let reads = 0;
      let clock = 0;
      const readSync = () => {
        reads += 1;
        if (reads > 40) throw new Error("reader called past the deadline");
        throw eagainError();
      };
      const options = {
        readSync,
        sleep: (ms) => {
          clock += ms;
        },
        now: () => clock,
        retryDelayMs: 20,
        deadlineMs: 100,
      };
      assert.throws(() => readFdBounded(fd, 1024, options), /timed out/);
      assert.ok(reads <= 10, `reader kept being called after the deadline (${reads} calls)`);
    });
  });

  it("restarts the EAGAIN clock after a successful read", () => {
    withEmptyReadFd((fd) => {
      let clock = 0;
      let step = 0;
      const data = (text) => {
        const bytes = Buffer.from(text, "utf8");
        return (buf) => {
          bytes.copy(buf);
          return bytes.length;
        };
      };
      const steps = [
        failEagain,
        failEagain,
        failEagain,
        data("part1"),
        failEagain,
        failEagain,
        failEagain,
        failEagain,
        data("part2"),
      ];
      const readSync = (fdArg, buf) => {
        const action = steps[step];
        step += 1;
        return action === undefined ? 0 : action(buf);
      };
      const result = readFdBounded(fd, 1024, {
        readSync,
        sleep: (ms) => {
          clock += ms;
        },
        now: () => clock,
        retryDelayMs: 20,
        deadlineMs: 100,
      });
      assert.equal(result.planText, "part1part2");
      assert.equal(result.planBytes, Buffer.byteLength("part1part2", "utf8"));
    });
  });

  it("rethrows a non-EAGAIN read error unchanged", () => {
    withEmptyReadFd((fd) => {
      const failure = Object.assign(new Error("input read failed"), { code: "EIO" });
      assert.throws(
        () =>
          readFdBounded(fd, 1024, {
            readSync: () => {
              throw failure;
            },
          }),
        (err) => err === failure
      );
    });
  });
});

describe("plan-review runner: validation-first order (even when strategy=disabled)", () => {
  const DISABLED = planReviewConfig({ strategy: "disabled", headlessBackend: null });

  it("exits 1 when neither --plan nor --stdin is provided", async () => {
    await withFixture(
      async ({ run }) => {
        const res = run(["--backend", "auto", "--json"]);
        assert.equal(res.status, 1);
        assert.match(res.stderr, /--plan.*--stdin/i);
      },
      { planReview: DISABLED }
    );
  });

  it("exits 1 when both --plan and --stdin are provided", async () => {
    await withFixture(
      async ({ run, planPath }) => {
        const res = run(["--plan", planPath, "--stdin", "--backend", "auto", "--json"], {}, { input: "# Plan\n" });
        assert.equal(res.status, 1);
        assert.match(res.stderr, /--plan.*--stdin/i);
      },
      { planReview: DISABLED }
    );
  });

  it("exits 1 on unknown flags and missing flag values", async () => {
    await withFixture(
      async ({ run, planPath }) => {
        const unknown = run(["--plan", planPath, "--unknown-flag"]);
        assert.equal(unknown.status, 1);
        assert.match(unknown.stderr, /unknown argument/i);

        const missing = run(["--plan"]);
        assert.equal(missing.status, 1);
        assert.match(missing.stderr, /missing value for --plan/i);
      },
      { planReview: DISABLED }
    );
  });

  for (const badBackend of ["bogus", ""]) {
    it(`exits 1 on invalid --backend ${JSON.stringify(badBackend)}`, async () => {
      await withFixture(
        async ({ run, planPath }) => {
          const res = run(["--plan", planPath, "--backend", badBackend]);
          assert.equal(res.status, 1);
          assert.match(res.stderr, /backend/i);
        },
        { planReview: DISABLED }
      );
    });
  }

  for (const badEffort of ["ultra", ""]) {
    it(`exits 1 on invalid --effort ${JSON.stringify(badEffort)}`, async () => {
      await withFixture(
        async ({ run, planPath }) => {
          const res = run(["--plan", planPath, "--effort", badEffort]);
          assert.equal(res.status, 1);
          assert.match(res.stderr, /effort/i);
        },
        { planReview: DISABLED }
      );
    });
  }

  for (const badModel of [
    "bad model",
    'op"us',
    "",
    "a".repeat(65),
    "pro",
    "antigravity:pro",
    "gemini-4-hydrogen-high",
    "google/gemini-4-hydrogen-high",
  ]) {
    it(`exits 1 on invalid or disallowed --model ${JSON.stringify(badModel)}`, async () => {
      await withFixture(
        async ({ run, planPath }) => {
          const res = run(["--plan", planPath, "--model", badModel]);
          assert.equal(res.status, 1);
          assert.match(res.stderr, /model/i);
        },
        { planReview: DISABLED }
      );
    });
  }

  for (const badTimeout of ["0", "-5", "abc", "Infinity", ""]) {
    it(`exits 1 on invalid --timeout-ms ${JSON.stringify(badTimeout)}`, async () => {
      await withFixture(
        async ({ run, planPath }) => {
          const res = run(["--plan", planPath, "--timeout-ms", badTimeout]);
          assert.equal(res.status, 1);
          assert.match(res.stderr, /timeout/i);
        },
        { planReview: DISABLED }
      );
    });
  }

  it("exits 1 on unreadable or missing --plan file", async () => {
    await withFixture(
      async ({ run, iso }) => {
        const res = run(["--plan", path.join(iso.dirs.root, "does-not-exist.md"), "--backend", "auto"]);
        assert.equal(res.status, 1);
        assert.ok(res.stderr.trim().length > 0);
      },
      { planReview: DISABLED }
    );
  });

  it("exits 1 on empty or whitespace-only plan file", async () => {
    await withFixture(
      async ({ run, planPath }) => {
        const res = run(["--plan", planPath, "--backend", "auto"]);
        assert.equal(res.status, 1);
        assert.match(res.stderr, /empty/i);
      },
      { planReview: DISABLED, planText: "   \n\t\r\n  " }
    );
  });

  it("exits 1 on empty --stdin input", async () => {
    await withFixture(
      async ({ run }) => {
        const res = run(["--stdin", "--backend", "auto"], {}, { input: "   \n" });
        assert.equal(res.status, 1);
        assert.match(res.stderr, /empty/i);
      },
      { planReview: DISABLED }
    );
  });

  it("exits 1 on oversized plan file and never silently falls back", async () => {
    await withFixture(
      async ({ run, planPath }) => {
        const res = run(
          ["--plan", planPath, "--backend", "auto", "--json"],
          { IGNIS_PLAN_REVIEW_MAX_BYTES: "64" }
        );
        assert.equal(res.status, 1);
        assert.equal(res.stdout, "");
        assert.match(res.stderr, /64/);
      },
      { planReview: DISABLED, planText: "x".repeat(200) }
    );
  });

  it("exits 1 on oversized --stdin input", async () => {
    await withFixture(
      async ({ run }) => {
        const res = run(
          ["--stdin", "--backend", "auto", "--json"],
          { IGNIS_PLAN_REVIEW_MAX_BYTES: "32" },
          { input: "y".repeat(64) }
        );
        assert.equal(res.status, 1);
        assert.equal(res.stdout, "");
        assert.match(res.stderr, /32/);
      },
      { planReview: DISABLED }
    );
  });

  it("exits 1 on multi-chunk oversized --stdin input via bounded read", async () => {
    await withFixture(
      async ({ run }) => {
        const res = run(
          ["--stdin", "--backend", "auto", "--json"],
          { IGNIS_PLAN_REVIEW_MAX_BYTES: "40000" },
          { input: "z".repeat(80000) }
        );
        assert.equal(res.status, 1);
        assert.equal(res.stdout, "");
        assert.match(res.stderr, /40000/);
      },
      { planReview: DISABLED }
    );
  });
});

describe("plan-review runner: routing matrix", () => {
  it("--backend native returns useNative:true without spawning headless CLI", async () => {
    await withFixture(async ({ run, planPath }) => {
      const out = parseOut(
        run(["--plan", planPath, "--backend", "native", "--json"], { IGNIS_CLAUDE_CMD: MISSING_BINARY })
      );
      assert.deepEqual(out, {
        completed: false,
        skipped: false,
        blocked: false,
        useNative: true,
        modelHint: "inherit",
        fallbackToNative: false,
        reason: "backend=native",
      });
    });
  });

  it("--backend auto + strategy=disabled returns skipped:true", async () => {
    await withFixture(
      async ({ run, planPath }) => {
        const out = parseOut(run(["--plan", planPath, "--backend", "auto"]));
        assert.deepEqual(out, {
          completed: false,
          skipped: true,
          blocked: false,
          useNative: false,
          fallbackToNative: false,
          reason: "planReview.strategy=disabled",
        });
      },
      { planReview: planReviewConfig({ strategy: "disabled", headlessBackend: null }) }
    );
  });

  it("--backend auto + strategy=native_subagent returns useNative:true with modelHint inherit", async () => {
    await withFixture(
      async ({ run, planPath }) => {
        const out = parseOut(run(["--plan", planPath, "--backend", "auto", "--json"]));
        assert.deepEqual(out, {
          completed: false,
          skipped: false,
          blocked: false,
          useNative: true,
          modelHint: "inherit",
          fallbackToNative: false,
          reason: "strategy=native_subagent",
        });
      },
      { planReview: planReviewConfig({ strategy: "native_subagent", headlessBackend: null }) }
    );
  });

  it("--backend auto + a stored native_first returns the native_subagent result", async () => {
    await withFixture(
      async ({ run, planPath }) => {
        const out = parseOut(run(["--plan", planPath, "--backend", "auto", "--json"]));
        assert.deepEqual(out, {
          completed: false,
          skipped: false,
          blocked: false,
          useNative: true,
          modelHint: "inherit",
          fallbackToNative: false,
          reason: "strategy=native_subagent",
        });
      },
      { planReview: planReviewConfig({ strategy: "native_first", headlessBackend: "claude" }) }
    );
  });

  it("--backend auto + strategy=native_subagent with --fallback returns the native result", async () => {
    await withFixture(
      async ({ run, planPath }) => {
        const out = parseOut(run(["--plan", planPath, "--backend", "auto", "--fallback", "--json"]));
        assert.deepEqual(out, {
          completed: false,
          skipped: false,
          blocked: false,
          useNative: true,
          modelHint: "inherit",
          fallbackToNative: false,
          reason: "strategy=native_subagent",
        });
      },
      { planReview: planReviewConfig({ strategy: "native_subagent", headlessBackend: null }) }
    );
  });

  it("--backend auto + strategy=headless_always with --fallback runs the headless backend", async () => {
    await withFixture(
      async ({ run, planPath, planText, shimDir }) => {
        const out = parseOut(
          run(["--plan", planPath, "--backend", "auto", "--fallback", "--json"], {
            IGNIS_CLAUDE_CMD: createEchoShim(shimDir, "claude-hl"),
          })
        );
        assert.equal(out.completed, true);
        assert.equal(out.useNative, false);
        assert.equal(out.skipped, false);
        assert.equal(out.blocked, false);
        assert.equal(out.fallbackToNative, false);
        assert.equal(out.backend, "claude");
        assert.equal(out.model, "opus");
        assert.equal(out.effort, "medium");
        assert.equal(out.planBytes, Buffer.byteLength(planText, "utf8"));
        assert.equal(out.verdict, "PASS");
        assert.deepEqual(out.attempts, [{ provider: "claude", model: "opus", ok: true, reason: null }]);
      },
      { planReview: planReviewConfig({ strategy: "headless_always", headlessBackend: "claude" }) }
    );
  });

  it("--backend auto + strategy=headless_always with null headlessBackend returns fail-closed blocked:true", async () => {
    await withFixture(
      async ({ run, dataDir, planPath, planText }) => {
        const out = parseOut(run(["--plan", planPath, "--backend", "auto", "--json"]));
        assert.deepEqual(out, {
          completed: false,
          skipped: false,
          blocked: true,
          useNative: false,
          fallbackToNative: false,
          planBytes: Buffer.byteLength(planText, "utf8"),
          attempts: [],
          reason: "plan review chain is unconfigured; run /ignis-onboarding",
        });
        assertNoPhase4State(dataDir);
      },
      { planReview: planReviewConfig({ strategy: "headless_always", headlessBackend: null }) }
    );
  });

  it("--backend auto + strategy=chain with missing fallbackChain returns fail-closed blocked:true", async () => {
    await withFixture(
      async ({ run, dataDir, planPath, planText }) => {
        const out = parseOut(run(["--plan", planPath, "--backend", "auto", "--json"]));
        assert.deepEqual(out, {
          completed: false,
          skipped: false,
          blocked: true,
          useNative: false,
          fallbackToNative: false,
          planBytes: Buffer.byteLength(planText, "utf8"),
          attempts: [],
          reason: "plan review chain is unconfigured; run /ignis-onboarding",
        });
        assertNoPhase4State(dataDir);
      },
      { planReview: { strategy: "chain", fallbackChain: null, headlessBackend: null, headlessModel: null, effort: "medium" } }
    );
  });

  it("explicit --backend claude overrides strategy=disabled", async () => {
    await withFixture(
      async ({ run, planPath, shimDir }) => {
        const out = parseOut(
          run(["--plan", planPath, "--backend", "claude", "--model", "sonnet", "--effort", "high", "--json"], {
            IGNIS_CLAUDE_CMD: createEchoShim(shimDir, "claude-override"),
          })
        );
        assert.equal(out.useNative, false);
        assert.equal(out.skipped, false);
        assert.equal(out.fallbackToNative, false);
        assert.equal(out.backend, "claude");
        assert.equal(out.model, "sonnet");
        assert.equal(out.effort, "high");
        assert.equal(out.verdict, "PASS");
      },
      { planReview: planReviewConfig({ strategy: "disabled", headlessBackend: null }) }
    );
  });

  it("explicit --backend codex overrides strategy=disabled and sends prompt + plan on stdin", async () => {
    await withFixture(
      async ({ run, planPath, planText, shimDir }) => {
        const out = parseOut(
          run(["--plan", planPath, "--backend", "codex", "--json"], {
            IGNIS_CODEX_CMD: createEchoShim(shimDir, "codex-override"),
          })
        );
        assert.equal(out.useNative, false);
        assert.equal(out.skipped, false);
        assert.equal(out.fallbackToNative, false);
        assert.equal(out.backend, "codex");
        assert.equal(out.model, null);
        assert.equal(Object.hasOwn(out, "effort"), false);
        assert.equal(out.verdict, "PASS");
        const seen = captured(out.output);
        assert.ok(seen.stdin.startsWith(`${PLAN_REVIEW_PROMPT}\n\n`));
        assert.equal(untrustedText(seen.stdin, `${PLAN_REVIEW_PROMPT}\n\n`), planText);
        assert.ok(seen.argv.includes("--skip-git-repo-check"));
        assert.notEqual(path.resolve(seen.cwd), path.resolve(path.dirname(planPath)));
        assert.deepEqual(seen.entries, []);
        assert.equal(fs.existsSync(seen.cwd), false);
      },
      { planReview: planReviewConfig({ strategy: "disabled", headlessBackend: null }) }
    );
  });

  it("explicit --backend codex ignores the configured claude model", async () => {
    await withFixture(
      async ({ run, planPath, shimDir }) => {
        const out = parseOut(
          run(["--plan", planPath, "--backend", "codex", "--json"], {
            IGNIS_CODEX_CMD: createEchoShim(shimDir, "codex-model"),
          })
        );
        assert.equal(out.backend, "codex");
        assert.equal(out.model, null);
        assert.equal(captured(out.output).argv.includes("claude-opus-4-6"), false);
      },
      {
        planReview: planReviewConfig({
          headlessBackend: "claude",
          headlessModel: "claude-opus-4-6",
        }),
      }
    );
  });

  it("explicit --backend claude ignores the configured codex model and uses opus", async () => {
    await withFixture(
      async ({ run, planPath, shimDir }) => {
        const out = parseOut(
          run(["--plan", planPath, "--backend", "claude", "--json"], {
            IGNIS_CLAUDE_CMD: createEchoShim(shimDir, "claude-model"),
          })
        );
        assert.equal(out.backend, "claude");
        assert.equal(out.model, "opus");
        assert.equal(captured(out.output).argv.includes("gpt-5-codex"), false);
      },
      {
        planReview: planReviewConfig({
          headlessBackend: "codex",
          headlessModel: "gpt-5-codex",
        }),
      }
    );
  });

  it("explicit --backend claude uses the configured claude model and keeps effort", async () => {
    await withFixture(
      async ({ run, planPath, shimDir }) => {
        const out = parseOut(
          run(["--plan", planPath, "--backend", "claude", "--json"], {
            IGNIS_CLAUDE_CMD: createEchoShim(shimDir, "claude-configured-model"),
          })
        );
        assert.equal(out.backend, "claude");
        assert.equal(out.model, "claude-opus-4-6");
        assert.ok(Object.hasOwn(out, "effort"));
      },
      {
        planReview: planReviewConfig({
          headlessBackend: "claude",
          headlessModel: "claude-opus-4-6",
        }),
      }
    );
  });

  it("reads plan from --stdin and delivers it to headless backend", async () => {
    await withFixture(async ({ run, shimDir }) => {
      const stdinPlan = "# Stdin Plan\n\n- Step 1\n- Step 2\n";
      const out = parseOut(
        run(
          ["--stdin", "--backend", "auto", "--json"],
          { IGNIS_CLAUDE_CMD: createEchoShim(shimDir, "claude-stdin") },
          { input: stdinPlan }
        )
      );
      assert.equal(out.useNative, false);
      assert.equal(out.verdict, "PASS");
      assert.equal(out.planBytes, Buffer.byteLength(stdinPlan, "utf8"));
      assert.equal(untrustedText(captured(out.output).stdin), stdinPlan);
    });
  });

  for (const [label, args, effort, expected] of [
    ["the effort of the step", [], "high", "high"],
    ["the effort of --effort before the one of the step", ["--effort", "max"], "high", "max"],
    ["the effort of the step with --backend codex", ["--backend", "codex"], "high", "high"],
    ["no effort when the step has none", [], null, undefined],
    ["no effort with --backend codex when the step has none", ["--backend", "codex"], null, undefined],
  ]) {
    it(`gives codex ${label}`, async () => {
      const step = { provider: "codex", model: null, effort };
      await withFixture(
        async ({ run, planPath, shimDir }) => {
          const env = { IGNIS_CODEX_CMD: createEchoShim(shimDir, "codex-effort") };
          const out = parseOut(run(["--plan", planPath, "--json", ...args], env));
          assert.equal(out.backend, "codex");
          assert.equal(out.effort, expected);
          const settings = captured(out.output).argv.filter((arg) => arg.startsWith("model_reasoning_effort"));
          assert.deepEqual(settings, expected ? [`model_reasoning_effort=${expected}`] : []);
        },
        { planReview: planReviewConfig({ strategy: "chain", headlessBackend: null, fallbackChain: [step] }) }
      );
    });
  }

  it("explicit --backend codex with --effort high reports the effort in the JSON result", async () => {
    await withFixture(
      async ({ run, planPath, shimDir }) => {
        const out = parseOut(
          run(["--plan", planPath, "--backend", "codex", "--effort", "high", "--json"], {
            IGNIS_CODEX_CMD: createEchoShim(shimDir, "codex-effort"),
          })
        );
        assert.equal(out.completed, true);
        assert.equal(out.backend, "codex");
        assert.equal(out.effort, "high");
        assert.equal(out.verdict, "PASS");
      },
      { planReview: planReviewConfig({ strategy: "disabled", headlessBackend: null }) }
    );
  });

  it("resolves a relative --plan path against --cwd when process.cwd() is a different directory", async () => {
    await withFixture(async ({ run, iso, shimDir }) => {
      const targetDir = path.join(iso.dirs.root, "target-repo");
      const otherCwd = path.join(iso.dirs.root, "other-cwd");
      const draftPath = path.join(targetDir, "sub", "draft.md");
      const draftText = "# Relative Draft\n\n## Wave 1\n- Verify cwd resolution\n";
      fs.mkdirSync(path.dirname(draftPath), { recursive: true });
      fs.mkdirSync(otherCwd, { recursive: true });
      fs.writeFileSync(draftPath, draftText, "utf8");

      const out = parseOut(
        run(
          ["--cwd", targetDir, "--plan", path.join("sub", "draft.md"), "--backend", "auto", "--json"],
          { IGNIS_CLAUDE_CMD: createEchoShim(shimDir, "claude-relative-plan") },
          { cwd: otherCwd }
        )
      );
      assert.equal(out.completed, true);
      assert.equal(out.verdict, "PASS");
      assert.equal(out.planBytes, Buffer.byteLength(draftText, "utf8"));
      assert.equal(untrustedText(captured(out.output).stdin), draftText);
    });
  });

  it("corrupt onboarding.json reports the load error on the disabled path", async () => {
    await withFixture(async ({ run, dataDir, planPath }) => {
      fs.writeFileSync(path.join(dataDir, "onboarding.json"), "{corrupt-json", "utf8");
      const out = parseOut(run(["--plan", planPath, "--backend", "auto", "--json"]));
      assert.equal(out.completed, false);
      assert.equal(out.useNative, false);
      assert.equal(out.skipped, true);
      assert.equal(out.blocked, false);
      assert.equal(out.fallbackToNative, false);
      assert.match(out.reason, /^planReview\.strategy=disabled \(onboarding\.json unreadable: .+\)$/);
    });
  });

  it("unknown planReview.strategy in onboarding.json skips with a reason naming the unknown strategy and disabled", async () => {
    await withFixture(async ({ run, dataDir, planPath }) => {
      fs.writeFileSync(
        path.join(dataDir, "onboarding.json"),
        JSON.stringify({
          version: 1,
          completed: true,
          planReview: {
            strategy: "bogus",
            headlessBackend: "claude",
            headlessModel: null,
            effort: "medium",
          },
        }),
        "utf8"
      );
      const out = parseOut(run(["--plan", planPath, "--backend", "auto", "--json"]));
      assert.equal(out.completed, false);
      assert.equal(out.useNative, false);
      assert.equal(out.skipped, true);
      assert.equal(out.blocked, false);
      assert.equal(out.fallbackToNative, false);
      assert.ok(out.reason.includes("bogus"), `expected reason to include "bogus", got: ${out.reason}`);
      assert.ok(out.reason.includes("disabled"), `expected reason to include "disabled", got: ${out.reason}`);
      assert.match(out.reason, /^planReview\.strategy=disabled \(.+bogus.+\)$/);
    });
  });

  it("a planReview that is not an object skips with a reason naming the damaged setting", async () => {
    await withFixture(async ({ run, dataDir, planPath }) => {
      fs.writeFileSync(
        path.join(dataDir, "onboarding.json"),
        JSON.stringify({ version: 1, completed: true, planReview: 5 }),
        "utf8"
      );
      const out = parseOut(run(["--plan", planPath, "--backend", "auto", "--json"]));
      assert.equal(out.skipped, true);
      assert.equal(out.blocked, false);
      assert.equal(
        out.reason,
        "planReview.strategy=disabled (planReview is not an object; Phase 0 review is disabled until /ignis-onboarding is run)"
      );
    });
  });

  it("explicit --backend agy with --model overrides strategy=disabled and isolates cwd with deny-all settings", async () => {
    await withFixture(
      async ({ run, dataDir, planPath, planText, shimDir }) => {
        const out = parseOut(
          run(["--plan", planPath, "--backend", "agy", "--model", "claude-opus-5-5-medium", "--json"], {
            IGNIS_AGY_CMD: createAgyEchoShim(shimDir, "agy-override"),
          })
        );
        assert.equal(out.completed, true);
        assert.equal(out.skipped, false);
        assert.equal(out.blocked, false);
        assert.equal(out.useNative, false);
        assert.equal(out.fallbackToNative, false);
        assert.equal(out.backend, "agy");
        assert.equal(out.model, "claude-opus-5-5-medium");
        assert.equal(Object.hasOwn(out, "effort"), false);
        assert.equal(out.verdict, "PASS");
        assert.deepEqual(out.attempts, [
          { provider: "agy", model: "claude-opus-5-5-medium", ok: true, reason: null },
        ]);

        const seen = captured(out.output);
        assert.ok(seen.argv.includes("--model"));
        assert.equal(seen.argv[seen.argv.indexOf("--model") + 1], "claude-opus-5-5-medium");
        assert.ok(seen.argv.includes("--disable-slash-commands"));
        assert.equal(seen.argv.includes("--sandbox"), false);
        assert.equal(seen.settings.exists, true);
        assert.equal(seen.settings.content.toolPermission, "strict");
        assert.equal(seen.settings.content.allowNonWorkspaceAccess, false);
        assert.deepEqual(seen.settings.content.permissions.deny, [
          "read_file(*)",
          "write_file(*)",
          "command(*)",
          "read_url(*)",
          "execute_url(*)",
          "mcp(*)",
        ]);
        assert.equal(fs.existsSync(path.dirname(seen.settings.path)), false);
        assert.notEqual(path.resolve(seen.cwd), path.resolve(path.dirname(planPath)));
        assert.deepEqual(seen.entries, []);
        assert.equal(fs.existsSync(seen.cwd), false);

        const stdinEvent = JSON.parse(seen.stdin.trim());
        assert.equal(stdinEvent.event, "user");
        assert.ok(stdinEvent.message.content.includes(PLAN_REVIEW_PROMPT));
        assert.ok(stdinEvent.message.content.includes(planText));
        assertNoPhase4State(dataDir);
      },
      { planReview: planReviewConfig({ strategy: "disabled", headlessBackend: null }) }
    );
  });

  it("explicit --backend agy without --model exits 1 when no single agy model is configured", async () => {
    await withFixture(
      async ({ run, planPath }) => {
        const res = run(["--plan", planPath, "--backend", "agy", "--json"]);
        assert.equal(res.status, 1);
        assert.match(res.stderr, /--model/i);
      },
      { planReview: planReviewConfig({ strategy: "disabled", headlessBackend: null }) }
    );

    await withFixture(
      async ({ run, planPath }) => {
        const res = run(["--plan", planPath, "--backend", "agy", "--json"]);
        assert.equal(res.status, 1);
        assert.match(res.stderr, /--model/i);
      },
      {
        planReview: {
          strategy: "chain",
          fallbackChain: [
            { provider: "agy", model: "claude-opus-5-5-medium", effort: null },
            { provider: "agy", model: "gemini-4-neon-high", effort: null },
          ],
          headlessBackend: null,
          headlessModel: null,
          effort: "medium",
        },
      }
    );
  });

  it("explicit --backend agy without --model uses the single configured agy model from fallbackChain", async () => {
    await withFixture(
      async ({ run, planPath, shimDir }) => {
        const out = parseOut(
          run(["--plan", planPath, "--backend", "agy", "--json"], {
            IGNIS_AGY_CMD: createAgyEchoShim(shimDir, "agy-single"),
          })
        );
        assert.equal(out.completed, true);
        assert.equal(out.backend, "agy");
        assert.equal(out.model, "claude-opus-5-5-medium");
        assert.equal(out.verdict, "PASS");
      },
      {
        planReview: {
          strategy: "chain",
          fallbackChain: [
            { provider: "claude", model: "opus", effort: "medium" },
            { provider: "agy", model: "claude-opus-5-5-medium", effort: null },
          ],
          headlessBackend: null,
          headlessModel: null,
          effort: "medium",
        },
      }
    );
  });

  it("--model with --backend auto exits 1 on a multi-step fallback chain", async () => {
    await withFixture(
      async ({ run, planPath }) => {
        const res = run(["--plan", planPath, "--backend", "auto", "--model", "sonnet", "--json"]);
        assert.equal(res.status, 1);
        assert.match(res.stderr, /--model.*multi-step/i);
      },
      {
        planReview: {
          strategy: "chain",
          fallbackChain: [
            { provider: "claude", model: "opus", effort: "medium" },
            { provider: "agy", model: "claude-opus-5-5-medium", effort: null },
          ],
          headlessBackend: null,
          headlessModel: null,
          effort: "medium",
        },
      }
    );
  });

  it("non-JSON mode prints raw reviewer output on success", async () => {
    await withFixture(async ({ run, planPath, shimDir }) => {
      const text = "Plan looks solid.\nStatus: PASS\n";
      const res = run(["--plan", planPath, "--backend", "auto"], {
        IGNIS_CLAUDE_CMD: createOutputShim(shimDir, "raw-pass", text),
      });
      assert.equal(res.status, 0, res.stderr);
      assert.equal(res.stdout, text);
    });
  });
});

describe("plan-review runner: large plan stdin transport & MCP isolation", () => {
  it("sends >= 100 KB plan exclusively over stdin while keeping claude -p argv short (< 2 KB) with empty MCP config", async () => {
    const bigPlan = `# Large Plan\n\n${"## Section\n- Contract item with details.\n".repeat(3200)}`;
    assert.ok(Buffer.byteLength(bigPlan, "utf8") >= 100 * 1024);

    await withFixture(
      async ({ run, planPath, shimDir }) => {
        const out = parseOut(
          run(["--plan", planPath, "--backend", "auto", "--json"], {
            IGNIS_CLAUDE_CMD: createEchoShim(shimDir, "claude-big"),
          })
        );
        assert.equal(out.useNative, false);
        assert.equal(out.fallbackToNative, false);
        assert.equal(out.verdict, "PASS");
        assert.equal(out.planBytes, Buffer.byteLength(bigPlan, "utf8"));

        const seen = captured(out.output);
        assert.equal(seen.argv[0], "-p");
        assert.equal(seen.argv[1], PLAN_REVIEW_PROMPT);
        assert.ok(Buffer.byteLength(seen.argv[1], "utf8") < 2048);
        assert.equal(untrustedText(seen.stdin), bigPlan);
        assert.deepEqual(
          { exists: seen.mcpConfig.exists, content: seen.mcpConfig.content },
          { exists: true, content: EMPTY_MCP_CONFIG }
        );
        assert.equal(fs.existsSync(path.dirname(seen.mcpConfig.path)), false);
      },
      { planText: bigPlan }
    );
  });
});

describe("plan-review runner: multi-step fallback chain, fail-closed blocking & Phase 4 state isolation", () => {
  const THREE_STEP_CHAIN = {
    strategy: "chain",
    fallbackChain: [
      { provider: "claude", model: "opus", effort: "medium" },
      { provider: "agy", model: "claude-opus-5-5-medium", effort: null },
      { provider: "agy", model: "gemini-4-neon-high", effort: null },
    ],
    headlessBackend: null,
    headlessModel: null,
    effort: "medium",
  };

  it("falls through claude failure to agy Opus Medium PASS in isolated temp cwd with deny-all settings and zero Phase 4 files", async () => {
    await withFixture(
      async ({ run, dataDir, planPath, planText, shimDir }) => {
        const out = parseOut(
          run(["--plan", planPath, "--backend", "auto", "--json"], {
            IGNIS_CLAUDE_CMD: createOutputShim(shimDir, "claude-fail", "", 1, "claude quota exceeded\n"),
            IGNIS_AGY_CMD: createAgyEchoShim(shimDir, "agy-pass"),
          })
        );
        assert.equal(out.completed, true);
        assert.equal(out.skipped, false);
        assert.equal(out.blocked, false);
        assert.equal(out.useNative, false);
        assert.equal(out.fallbackToNative, false);
        assert.equal(out.backend, "agy");
        assert.equal(out.model, "claude-opus-5-5-medium");
        assert.equal(out.verdict, "PASS");
        assert.equal(out.planBytes, Buffer.byteLength(planText, "utf8"));
        assert.equal(out.attempts.length, 2);
        assert.equal(out.attempts[0].provider, "claude");
        assert.equal(out.attempts[0].model, "opus");
        assert.equal(out.attempts[0].ok, false);
        assert.match(out.attempts[0].reason, /claude exited with status 1: claude quota exceeded/);
        assert.deepEqual(out.attempts[1], {
          provider: "agy",
          model: "claude-opus-5-5-medium",
          ok: true,
          reason: null,
        });

        const seen = captured(out.output);
        assert.equal(seen.settings.content.toolPermission, "strict");
        assert.ok(seen.settings.content.permissions.deny.includes("read_file(*)"));
        assert.ok(seen.settings.content.permissions.deny.includes("command(*)"));
        assert.deepEqual(seen.entries, []);
        assert.equal(fs.existsSync(seen.cwd), false);
        assertNoPhase4State(dataDir);
      },
      { planReview: THREE_STEP_CHAIN }
    );
  });

  it("advances to the third chain step when steps 1 and 2 fail", async () => {
    await withFixture(
      async ({ run, dataDir, planPath, shimDir }) => {
        const agyDispatcher = writeShim(
          shimDir,
          "agy-dispatch.mjs",
          `import fs from "node:fs";
fs.readFileSync(0, "utf8");
const argv = process.argv.slice(2);
const model = argv[argv.indexOf("--model") + 1];
if (model === "claude-opus-5-5-medium") {
  process.stdout.write(JSON.stringify({ event: "result", result: { status: "ERROR", error: "model unavailable" } }) + "\\n");
  process.exit(0);
}
process.stdout.write(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "Looks good.\\nStatus: PASS\\n" } }) + "\\n");
`
        );
        const out = parseOut(
          run(["--plan", planPath, "--backend", "auto", "--json"], {
            IGNIS_CLAUDE_CMD: MISSING_BINARY,
            IGNIS_AGY_CMD: agyDispatcher,
          })
        );
        assert.equal(out.completed, true);
        assert.equal(out.blocked, false);
        assert.equal(out.backend, "agy");
        assert.equal(out.model, "gemini-4-neon-high");
        assert.equal(out.verdict, "PASS");
        assert.equal(out.attempts.length, 3);
        assert.equal(out.attempts[0].ok, false);
        assert.equal(out.attempts[1].provider, "agy");
        assert.equal(out.attempts[1].model, "claude-opus-5-5-medium");
        assert.equal(out.attempts[1].ok, false);
        assert.match(out.attempts[1].reason, /model unavailable/);
        assert.deepEqual(out.attempts[2], {
          provider: "agy",
          model: "gemini-4-neon-high",
          ok: true,
          reason: null,
        });
        assertNoPhase4State(dataDir);
      },
      { planReview: THREE_STEP_CHAIN }
    );
  });

  it("returns fail-closed blocked:true (never falling back to pro or native) when all chain steps fail on missing CLI", async () => {
    await withFixture(
      async ({ run, dataDir, planPath, planText }) => {
        const out = parseOut(
          run(["--plan", planPath, "--backend", "auto", "--json"], {
            IGNIS_CLAUDE_CMD: MISSING_BINARY,
            IGNIS_AGY_CMD: MISSING_BINARY,
          })
        );
        assert.equal(out.completed, false);
        assert.equal(out.skipped, false);
        assert.equal(out.blocked, true);
        assert.equal(out.useNative, false);
        assert.equal(out.fallbackToNative, false);
        assert.equal(out.planBytes, Buffer.byteLength(planText, "utf8"));
        assert.equal(out.attempts.length, 3);
        assert.ok(out.attempts.every((a) => a.ok === false && !/pro|hydrogen/i.test(String(a.model))));
        assert.match(out.reason, /all configured review chain steps exhausted/i);
        assertNoPhase4State(dataDir);
      },
      { planReview: THREE_STEP_CHAIN }
    );
  });

  it("returns fail-closed blocked:true on non-zero exit across all steps and prints JSON even without --json", async () => {
    await withFixture(
      async ({ run, dataDir, planPath, planText, shimDir }) => {
        const out = parseOut(
          run(["--plan", planPath, "--backend", "auto"], {
            IGNIS_CLAUDE_CMD: createOutputShim(shimDir, "fail-3", "", 3, "rate limit reached\n"),
            IGNIS_AGY_CMD: createAgyOutputShim(shimDir, "agy-fail", "", { exitCode: 2, stderr: "agy auth failed\n" }),
          })
        );
        assert.equal(out.completed, false);
        assert.equal(out.skipped, false);
        assert.equal(out.blocked, true);
        assert.equal(out.useNative, false);
        assert.equal(out.fallbackToNative, false);
        assert.equal(out.planBytes, Buffer.byteLength(planText, "utf8"));
        assert.equal(out.attempts.length, 2);
        assert.match(out.attempts[0].reason, /claude exited with status 3: rate limit reached/);
        assert.match(out.attempts[1].reason, /agy exited with status 2: agy auth failed/);
        assertNoPhase4State(dataDir);
      },
      { planReview: planReviewConfig({ strategy: "headless_always", headlessBackend: "claude" }) }
    );
  });

  it("returns fail-closed blocked:true on missing Status verdict and writes zero Phase 4 state", async () => {
    await withFixture(
      async ({ run, dataDir, planPath, planText, shimDir }) => {
        const out = parseOut(
          run(["--plan", planPath, "--backend", "claude", "--json"], {
            IGNIS_CLAUDE_CMD: createOutputShim(shimDir, "no-verdict", "Looks fine overall.\n", 0),
          })
        );
        assert.equal(out.completed, false);
        assert.equal(out.skipped, false);
        assert.equal(out.blocked, true);
        assert.equal(out.useNative, false);
        assert.equal(out.fallbackToNative, false);
        assert.equal(out.planBytes, Buffer.byteLength(planText, "utf8"));
        assert.match(out.reason, /headless reviewer returned no verdict/);
        assertNoPhase4State(dataDir);
      },
      { planReview: planReviewConfig({ strategy: "headless_always", headlessBackend: "claude" }) }
    );
  });

  it("returns fail-closed blocked:true on timeout and writes zero Phase 4 state", async () => {
    await withFixture(
      async ({ run, dataDir, planPath, planText, shimDir }) => {
        const out = parseOut(
          run(["--plan", planPath, "--backend", "claude", "--timeout-ms", "150", "--json"], {
            IGNIS_CLAUDE_CMD: createSlowShim(shimDir, "slow"),
          })
        );
        assert.equal(out.completed, false);
        assert.equal(out.skipped, false);
        assert.equal(out.blocked, true);
        assert.equal(out.useNative, false);
        assert.equal(out.fallbackToNative, false);
        assert.equal(out.planBytes, Buffer.byteLength(planText, "utf8"));
        assert.ok(out.reason.length > 0);
        assertNoPhase4State(dataDir);
      },
      { planReview: planReviewConfig({ strategy: "headless_always", headlessBackend: "claude" }) }
    );
  });

  it("reports Status: ISSUES as a valid completed result without falling through and writes zero Phase 4 state", async () => {
    await withFixture(
      async ({ run, dataDir, planPath, shimDir }) => {
        const out = parseOut(
          run(["--plan", planPath, "--backend", "auto", "--json"], {
            IGNIS_CLAUDE_CMD: createOutputShim(
              shimDir,
              "issues",
              "Wave 1 tasks overlap on shared.mjs.\nStatus: ISSUES\n",
              0
            ),
            IGNIS_AGY_CMD: MISSING_BINARY,
          })
        );
        assert.equal(out.completed, true);
        assert.equal(out.useNative, false);
        assert.equal(out.skipped, false);
        assert.equal(out.blocked, false);
        assert.equal(out.fallbackToNative, false);
        assert.equal(out.verdict, "ISSUES");
        assert.equal(out.attempts.length, 1);
        assertNoPhase4State(dataDir);
      },
      { planReview: THREE_STEP_CHAIN }
    );
  });

  it("writes zero Phase 4 state on PASS", async () => {
    await withFixture(async ({ run, dataDir, planPath, shimDir }) => {
      const out = parseOut(
        run(["--plan", planPath, "--backend", "auto", "--json"], {
          IGNIS_CLAUDE_CMD: createEchoShim(shimDir, "pass-clean"),
        })
      );
      assert.equal(out.completed, true);
      assert.equal(out.verdict, "PASS");
      assertNoPhase4State(dataDir);
    });
  });
});

describe("plan-review runner: a step on a provider", () => {
  const DEEPSEEK_STEP = { provider: "deepseek", model: "deepseek-flash", effort: "max" };
  const DEEPSEEK_PRO_STEP = { provider: "deepseek", model: "deepseek-v4-pro", effort: "low" };
  const AGY_STEP = { provider: "agy", model: "gemini-4-neon-high", effort: null };
  const NO_CLI = { IGNIS_CLAUDE_CMD: MISSING_BINARY, IGNIS_CODEX_CMD: MISSING_BINARY, IGNIS_AGY_CMD: MISSING_BINARY };
  const chainConfig = (fallbackChain) => planReviewConfig({ strategy: "chain", fallbackChain, headlessBackend: null });

  async function withProvider(t, chain, fn, standInOptions) {
    const standIn = await providerStandIn(t, standInOptions);
    await withFixture(
      (fixture) => {
        const { iso, planPath, dataDir } = fixture;
        const record = () => {
          const dir = path.join(dataDir, "review-runs");
          const files = fs.readdirSync(dir).filter((name) => name.endsWith(".json"));
          assert.equal(files.length, 1);
          return JSON.parse(fs.readFileSync(path.join(dir, files[0]), "utf8"));
        };
        const review = async (args = [], env = {}) => {
          const res = await runNodeAsync(RUNNER_PATH, ["--plan", planPath, "--json", ...args], { env: { ...iso.env, ...standIn.env, ...env } });
          assert.equal([res.stdout, res.stderr, JSON.stringify(record())].join("\n").includes(standIn.key), false);
          return res;
        };
        return fn({ ...fixture, ...standIn, review, record });
      },
      { planReview: chainConfig(chain) }
    );
  }

  it("runs the first step with the isolation, the prompt and the input of an agy step", async (t) => {
    await withProvider(t, [DEEPSEEK_STEP, AGY_STEP], async ({ key, requests, runs, review, record, planText, dataDir }) => {
      const out = parseOut(await review());
      assert.deepEqual([out.completed, out.backend, out.model, out.effort, out.verdict], [true, "deepseek", "deepseek-flash", "max", "PASS"]);
      assert.deepEqual(out.attempts, [{ ...DEEPSEEK_STEP, ok: true, reason: null }]);
      assert.equal(requests.length, 1);
      assert.deepEqual([requests[0].body.model, requests[0].body.reasoning_effort], ["deepseek-flash", "max"]);
      const [seen] = runs();
      assert.equal(JSON.stringify(seen).includes(key), false);
      assert.deepEqual([seen.files, seen.settings.toolPermission], [[], "strict"]);
      assert.ok(seen.content.includes(PLAN_REVIEW_PROMPT));
      assert.ok(seen.content.includes(planText));
      const { state, provider, model, attempts, usage } = record();
      assert.deepEqual([state, provider, model, attempts[0].effort, usage.totalTokens], ["passed", "deepseek", "deepseek-flash", "max", 1200]);
      assert.deepEqual(out.usage, usage);
      assertNoPhase4State(dataDir);
    });
  });

  for (const [label, { answers, env, reason, requested }] of [
    ["a missing key", { env: { DEEPSEEK_API_KEY: "" }, reason: /^deepseek\/deepseek-flash\(max\): DEEPSEEK_API_KEY not configured/, requested: 0 }],
    ["a refused key", { answers: [{ status: 401 }], reason: /^deepseek\/deepseek-flash\(max\): exited with status 1: .*DeepSeek refused the key/, requested: 1 }],
    ["no verdict", { answers: [{ text: "nothing to say" }], reason: /^deepseek\/deepseek-flash\(max\): .*no verdict.*nothing to say/, requested: 1 }],
  ]) {
    it(`moves on to the agy step after ${label}`, async (t) => {
      await withProvider(
        t,
        [DEEPSEEK_STEP, AGY_STEP],
        async ({ requests, runs, review }) => {
          const out = parseOut(await review([], env));
          assert.deepEqual([out.completed, out.backend, out.verdict], [true, "agy", "PASS"]);
          assert.equal(Object.hasOwn(out, "effort"), false);
          assert.equal(Object.hasOwn(out, "usage"), false);
          assert.deepEqual([out.attempts[0].provider, out.attempts[0].model, out.attempts[0].ok], ["deepseek", "deepseek-flash", false]);
          assert.match(out.attempts[0].reason, reason);
          assert.deepEqual([requests.length, runs().length], [requested, requested + 1]);
        },
        { answers }
      );
    });
  }

  it("adds up the tokens of two provider steps in the record and in the result", async (t) => {
    await withProvider(
      t,
      [DEEPSEEK_STEP, DEEPSEEK_PRO_STEP],
      async ({ review, record }) => {
        const out = parseOut(await review());
        assert.equal(out.model, "deepseek-v4-pro");
        assert.equal(record().usage.totalTokens, 2400);
        assert.deepEqual(out.usage, record().usage);
      },
      { answers: [{ text: "nothing to say" }, { text: "Status: PASS" }] }
    );
  });

  for (const [label, args, model, effort, sent] of [
    ["--effort with --backend auto leaves the effort of a provider step", ["--effort", "low"], "deepseek-flash", "max", "max"],
    ["--model with --backend auto changes a chain of one provider step", ["--model", "deepseek-v4-pro"], "deepseek-v4-pro", "max", "max"],
    ["--backend deepseek takes the only configured step", ["--backend", "deepseek"], "deepseek-flash", "max", "max"],
    ["--backend deepseek takes --effort", ["--backend", "deepseek", "--effort", "low"], "deepseek-flash", "low", "low"],
    ["--backend deepseek takes --model", ["--backend", "deepseek", "--model", "deepseek-v4-pro"], "deepseek-v4-pro", null, undefined],
  ]) {
    it(label, async (t) => {
      await withProvider(t, [DEEPSEEK_STEP], async ({ requests, review }) => {
        const out = parseOut(await review(args));
        assert.deepEqual([out.backend, out.model, out.effort], ["deepseek", model, effort]);
        assert.deepEqual([requests[0].body.model, requests[0].body.reasoning_effort], [model, sent]);
      });
    });
  }

  for (const [label, chain] of [
    ["no", [AGY_STEP]],
    ["more than one", [DEEPSEEK_STEP, DEEPSEEK_PRO_STEP]],
  ]) {
    it(`--backend deepseek without --model is refused with ${label} configured step of it`, async () => {
      await withFixture(
        async ({ planPath, run }) => {
          const res = run(["--plan", planPath, "--backend", "deepseek"], NO_CLI);
          assert.equal(res.status, 1);
          assert.match(res.stderr, /--backend deepseek requires --model <id>/);
        },
        { planReview: chainConfig(chain) }
      );
    });
  }

  it("--model with a chain of several steps names the providers as backends", async () => {
    await withFixture(
      async ({ planPath, run }) => {
        const res = run(["--plan", planPath, "--model", "opus"], NO_CLI);
        assert.equal(res.status, 1);
        assert.match(res.stderr, /specify --backend <claude\|codex\|agy\|[^>]*commandcode/);
      },
      { planReview: chainConfig([DEEPSEEK_STEP, AGY_STEP]) }
    );
  });

  it("takes the model id and the effort of a provider, and keeps the rules of the other backends", () => {
    const parse = (backend, model, effort) => parseArgs(["--stdin", "--backend", backend, "--model", model, "--effort", effort]);
    const longId = `~maker/${"m".repeat(90)}:free`;
    const { backend, model, effort } = parse("commandcode", longId, "minimal");
    assert.deepEqual([backend, model, effort], ["commandcode", longId, "minimal"]);
    assert.throws(() => parse("commandcode", "a b", "max"), /invalid --model/);
    assert.throws(() => parse("commandcode", "google/gemini-hydrogen", "max"), /disallowed/);
    assert.throws(() => parse("commandcode", "maker/model", "very high"), /invalid --effort/);
    for (const other of ["auto", "claude", "codex", "agy"]) {
      assert.throws(() => parse(other, longId, "max"), /invalid --model/);
      assert.throws(() => parse(other, "opus", "minimal"), /invalid --effort/);
    }
  });

  it("the synchronous function refuses a provider step before any reviewer starts", async () => {
    await withFixture(
      async ({ iso, planPath, shimDir }) => {
        const marker = path.join(shimDir, "started.txt");
        const reviewer = writeShim(shimDir, "reviewer.mjs", `import fs from "node:fs";\nfs.writeFileSync(${JSON.stringify(marker)}, "ran");\n`);
        const script = writeShim(
          shimDir,
          "sync.mjs",
          `import { runPlanReview } from ${JSON.stringify(pathToFileURL(RUNNER_PATH).href)};
process.stdout.write(JSON.stringify(runPlanReview({ plan: ${JSON.stringify(planPath)} })));
`
        );
        const env = { ...iso.env, IGNIS_CLAUDE_CMD: reviewer, IGNIS_CODEX_CMD: reviewer, IGNIS_AGY_CMD: reviewer };
        const res = runNode(script, [], { env, timeoutMs: 60_000 });
        assert.equal(res.status, 1, res.stdout);
        assert.match(res.stderr, /a deepseek step needs the asynchronous review/);
        assert.equal(fs.existsSync(marker), false);
      },
      { planReview: chainConfig([{ provider: "claude", model: "opus", effort: "medium" }, DEEPSEEK_STEP]) }
    );
  });
});
