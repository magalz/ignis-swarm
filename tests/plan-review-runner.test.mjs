import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_MAX_PLAN_BYTES,
  PLAN_REVIEW_PROMPT,
  parseArgs,
  readFdBounded,
  runPlanReview,
} from "../scripts/run-plan-review.mjs";
import { isolatedEnv, mkTemp, runNode, writeOnboardingState } from "./helpers.mjs";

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

  for (const badModel of ["bad model", 'op"us', "", "a".repeat(65)]) {
    it(`exits 1 on invalid --model ${JSON.stringify(badModel)}`, async () => {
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
        useNative: true,
        skipped: false,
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
          useNative: false,
          skipped: true,
          fallbackToNative: false,
          reason: "strategy=disabled",
        });
      },
      { planReview: planReviewConfig({ strategy: "disabled", headlessBackend: null }) }
    );
  });

  it("--backend auto + strategy=native_subagent returns useNative:true", async () => {
    await withFixture(
      async ({ run, planPath }) => {
        const out = parseOut(run(["--plan", planPath, "--backend", "auto", "--json"]));
        assert.deepEqual(out, {
          useNative: true,
          skipped: false,
          fallbackToNative: false,
          reason: "strategy=native_subagent",
        });
      },
      { planReview: planReviewConfig({ strategy: "native_subagent", headlessBackend: null }) }
    );
  });

  it("--backend auto + strategy=native_first without --fallback returns native with fallbackBackend", async () => {
    await withFixture(
      async ({ run, planPath }) => {
        const out = parseOut(run(["--plan", planPath, "--backend", "auto", "--json"]));
        assert.deepEqual(out, {
          useNative: true,
          skipped: false,
          fallbackToNative: false,
          fallbackBackend: "claude",
          reason: "strategy=native_first",
        });
      },
      { planReview: planReviewConfig({ strategy: "native_first", headlessBackend: "claude" }) }
    );
  });

  it("--backend auto + strategy=native_first without --fallback reports null fallbackBackend when unconfigured", async () => {
    await withFixture(
      async ({ run, planPath }) => {
        const out = parseOut(run(["--plan", planPath, "--backend", "auto", "--json"]));
        assert.deepEqual(out, {
          useNative: true,
          skipped: false,
          fallbackToNative: false,
          fallbackBackend: null,
          reason: "strategy=native_first",
        });
      },
      { planReview: planReviewConfig({ strategy: "native_first", headlessBackend: null }) }
    );
  });

  it("--backend auto + strategy=native_first with --fallback runs headless backend", async () => {
    await withFixture(
      async ({ run, planPath, planText, shimDir }) => {
        const out = parseOut(
          run(["--plan", planPath, "--backend", "auto", "--fallback", "--json"], {
            IGNIS_CLAUDE_CMD: createEchoShim(shimDir, "claude-nf"),
          })
        );
        assert.equal(out.useNative, false);
        assert.equal(out.skipped, false);
        assert.equal(out.fallbackToNative, false);
        assert.equal(out.backend, "claude");
        assert.equal(out.model, "opus");
        assert.equal(out.effort, "medium");
        assert.equal(out.planBytes, Buffer.byteLength(planText, "utf8"));
        assert.equal(out.verdict, "PASS");
      },
      { planReview: planReviewConfig({ strategy: "native_first", headlessBackend: "claude" }) }
    );
  });

  it("--backend auto + strategy=native_first with --fallback and null headlessBackend falls back to native", async () => {
    await withFixture(
      async ({ run, planPath, planText }) => {
        const out = parseOut(run(["--plan", planPath, "--backend", "auto", "--fallback", "--json"]));
        assert.equal(out.useNative, true);
        assert.equal(out.skipped, false);
        assert.equal(out.fallbackToNative, true);
        assert.equal(out.planBytes, Buffer.byteLength(planText, "utf8"));
        assert.match(out.reason, /invalid or unconfigured headless backend/i);
      },
      { planReview: planReviewConfig({ strategy: "native_first", headlessBackend: null }) }
    );
  });

  it("--backend auto + strategy=headless_always with null headlessBackend falls back to native", async () => {
    await withFixture(
      async ({ run, planPath, planText }) => {
        const out = parseOut(run(["--plan", planPath, "--backend", "auto", "--json"]));
        assert.equal(out.useNative, true);
        assert.equal(out.skipped, false);
        assert.equal(out.fallbackToNative, true);
        assert.equal(out.planBytes, Buffer.byteLength(planText, "utf8"));
        assert.match(out.reason, /invalid or unconfigured headless backend/i);
      },
      { planReview: planReviewConfig({ strategy: "headless_always", headlessBackend: null }) }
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
        assert.equal(seen.stdin, `${PLAN_REVIEW_PROMPT}\n\n${planText}`);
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
      assert.equal(captured(out.output).stdin, stdinPlan);
    });
  });

  it("corrupt onboarding.json reports the load error on the disabled path", async () => {
    await withFixture(async ({ run, dataDir, planPath }) => {
      fs.writeFileSync(path.join(dataDir, "onboarding.json"), "{corrupt-json", "utf8");
      const out = parseOut(run(["--plan", planPath, "--backend", "auto", "--json"]));
      assert.equal(out.useNative, false);
      assert.equal(out.skipped, true);
      assert.equal(out.fallbackToNative, false);
      assert.match(out.reason, /^strategy=disabled \(onboarding\.json unreadable: .+\)$/);
    });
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
        assert.equal(seen.stdin, bigPlan);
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

describe("plan-review runner: headless failure fallback & Phase 4 state isolation", () => {
  it("falls back to native (exit 0) on missing CLI and writes zero files to blind-review/", async () => {
    await withFixture(async ({ run, dataDir, planPath, planText }) => {
      const out = parseOut(
        run(["--plan", planPath, "--backend", "auto", "--json"], { IGNIS_CLAUDE_CMD: MISSING_BINARY })
      );
      assert.equal(out.useNative, true);
      assert.equal(out.skipped, false);
      assert.equal(out.fallbackToNative, true);
      assert.equal(out.planBytes, Buffer.byteLength(planText, "utf8"));
      assert.match(out.reason, new RegExp(`${MISSING_BINARY}|ENOENT`));
      assert.equal(fs.existsSync(blindReviewDir(dataDir)), false);
    });
  });

  it("falls back to native (exit 0) on non-zero exit and writes zero files to blind-review/", async () => {
    await withFixture(async ({ run, dataDir, planPath, planText, shimDir }) => {
      const out = parseOut(
        run(["--plan", planPath, "--backend", "auto", "--json"], {
          IGNIS_CLAUDE_CMD: createOutputShim(shimDir, "fail-3", "", 3, "rate limit reached\n"),
        })
      );
      assert.equal(out.useNative, true);
      assert.equal(out.skipped, false);
      assert.equal(out.fallbackToNative, true);
      assert.equal(out.planBytes, Buffer.byteLength(planText, "utf8"));
      assert.match(out.reason, /claude exited with status 3: rate limit reached/);
      assert.equal(fs.existsSync(blindReviewDir(dataDir)), false);
    });
  });

  it("falls back to native (exit 0) on missing Status verdict and writes zero files to blind-review/", async () => {
    await withFixture(async ({ run, dataDir, planPath, planText, shimDir }) => {
      const out = parseOut(
        run(["--plan", planPath, "--backend", "auto", "--json"], {
          IGNIS_CLAUDE_CMD: createOutputShim(shimDir, "no-verdict", "Looks fine overall.\n", 0),
        })
      );
      assert.equal(out.useNative, true);
      assert.equal(out.skipped, false);
      assert.equal(out.fallbackToNative, true);
      assert.equal(out.planBytes, Buffer.byteLength(planText, "utf8"));
      assert.match(out.reason, /headless reviewer returned no verdict/);
      assert.equal(fs.existsSync(blindReviewDir(dataDir)), false);
    });
  });

  it("falls back to native (exit 0) on timeout and writes zero files to blind-review/", async () => {
    await withFixture(async ({ run, dataDir, planPath, planText, shimDir }) => {
      const out = parseOut(
        run(["--plan", planPath, "--backend", "auto", "--timeout-ms", "150", "--json"], {
          IGNIS_CLAUDE_CMD: createSlowShim(shimDir, "slow"),
        })
      );
      assert.equal(out.useNative, true);
      assert.equal(out.skipped, false);
      assert.equal(out.fallbackToNative, true);
      assert.equal(out.planBytes, Buffer.byteLength(planText, "utf8"));
      assert.ok(out.reason.length > 0);
      assert.equal(fs.existsSync(blindReviewDir(dataDir)), false);
    });
  });

  it("reports Status: ISSUES as a valid non-fallback result and writes zero files to blind-review/", async () => {
    await withFixture(async ({ run, dataDir, planPath, shimDir }) => {
      const out = parseOut(
        run(["--plan", planPath, "--backend", "auto", "--json"], {
          IGNIS_CLAUDE_CMD: createOutputShim(
            shimDir,
            "issues",
            "Wave 1 tasks overlap on shared.mjs.\nStatus: ISSUES\n",
            0
          ),
        })
      );
      assert.equal(out.useNative, false);
      assert.equal(out.skipped, false);
      assert.equal(out.fallbackToNative, false);
      assert.equal(out.verdict, "ISSUES");
      assert.equal(fs.existsSync(blindReviewDir(dataDir)), false);
    });
  });

  it("writes zero files to blind-review/ on PASS", async () => {
    await withFixture(async ({ run, dataDir, planPath, shimDir }) => {
      const out = parseOut(
        run(["--plan", planPath, "--backend", "auto", "--json"], {
          IGNIS_CLAUDE_CMD: createEchoShim(shimDir, "pass-clean"),
        })
      );
      assert.equal(out.verdict, "PASS");
      assert.equal(fs.existsSync(blindReviewDir(dataDir)), false);
    });
  });
});
