import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  readReviewState,
  reviewChainHash,
  reviewGateDecision,
  reviewStatePath,
} from "../scripts/broker/review-state.mjs";
import { buildClaudeArgs, buildCodexArgs, parseArgs } from "../scripts/run-blind-review.mjs";
import {
  addNestedRepo,
  countGit,
  initGitRepo,
  isolatedEnv,
  providerStandIn,
  runGit,
  runNode,
  runNodeAsync,
  writeOnboardingState,
} from "./helpers.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCRIPTS_DIR = path.resolve(__dirname, "..", "scripts");
const RUNNER_PATH = path.join(SCRIPTS_DIR, "run-blind-review.mjs");

const NO_VERDICT_EMPTY = "headless reviewer returned no verdict (empty output)";
const NO_VERDICT_PREFIX = "headless reviewer returned no verdict (no clean final Status line): ";
const MISSING_BINARY = "ignis-nonexistent-binary-xyz-9999";
const ESC = String.fromCharCode(27);
const EMPTY_MCP_CONFIG = '{"mcpServers":{}}';
const WINDOWS_ONLY = process.platform === "win32" ? false : "Windows only";

const STANDARD_CHAIN = [
  { provider: "claude", model: "opus", effort: "medium" },
  { provider: "agy", model: "claude-opus-5-5-medium", effort: null },
  { provider: "agy", model: "gemini-4-neon-high", effort: null },
];

const HYBRID_CHAIN = [
  { provider: "claude", model: "opus", effort: "medium" },
  { provider: "agy", model: "claude-opus-5-5-medium", effort: null },
  { provider: "codex", model: null, effort: null },
  { provider: "agy", model: "gemini-4-neon-high", effort: null },
];

function chainRouting(fallbackChain = [{ provider: "claude", model: "opus", effort: "medium" }]) {
  return {
    strategy: "chain",
    fallbackChain,
    headlessBackend: null,
    headlessModel: null,
    effort: "medium",
  };
}

function legacyRouting(overrides = {}) {
  return {
    strategy: "headless_always",
    fallbackChain: null,
    headlessBackend: "claude",
    headlessModel: "opus",
    effort: "high",
    ...overrides,
  };
}

function createFeatureRepo(
  dir,
  env,
  { file = "app.js", before = "export const value = 1;\n", after = "export const value = 2;\n" } = {}
) {
  initGitRepo(dir, { env, files: { [file]: before } });
  runGit(dir, ["tag", "base-ref"], { env });
  fs.writeFileSync(path.join(dir, file), after, "utf8");
  runGit(dir, ["add", "-A"], { env });
  runGit(dir, ["commit", "-m", "feature change"], { env });
  return dir;
}

function commitBigFile(git, repo) {
  fs.writeFileSync(path.join(repo, "big.txt"), "x".repeat(8192), "utf8");
  git(["add", "big.txt"]);
  git(["commit", "-q", "-m", "big file"]);
}

function writeShim(dir, name, source) {
  const shimPath = path.join(dir, name);
  fs.writeFileSync(shimPath, source, "utf8");
  return shimPath;
}

function createEchoShim(dir, name) {
  return writeShim(
    dir,
    `${name}.mjs`,
    `import fs from "node:fs";
const stdin = fs.readFileSync(0, "utf8");
const argv = process.argv.slice(2);
const at = argv.indexOf("--mcp-config");
const configPath = at === -1 ? null : argv[at + 1];
const mcpConfig =
  configPath === null
    ? null
    : { path: configPath, exists: fs.existsSync(configPath), content: fs.existsSync(configPath) ? fs.readFileSync(configPath, "utf8") : null };
process.stdout.write(JSON.stringify({ argv, stdin, cwd: process.cwd(), cwdEntries: fs.readdirSync(process.cwd()), mcpConfig }) + "\\nStatus: PASS\\n");
`
  );
}

function createAgyEchoShim(dir, name, { responseSuffix = "\nStatus: PASS\n", failModels = [], recordFile = null } = {}) {
  return writeShim(
    dir,
    `${name}.mjs`,
    `import fs from "node:fs";
const stdin = fs.readFileSync(0, "utf8");
const argv = process.argv.slice(2);
const model = argv[argv.indexOf("--model") + 1] ?? null;
const settingsPath = argv[argv.indexOf("--settings") + 1] ?? null;
const settings = settingsPath && fs.existsSync(settingsPath) ? JSON.parse(fs.readFileSync(settingsPath, "utf8")) : null;
const failModels = ${JSON.stringify(failModels)};
const recordFile = ${JSON.stringify(recordFile)};
if (recordFile) {
  fs.writeFileSync(recordFile, JSON.stringify({ cwd: process.cwd(), settingsPath }), "utf8");
}
if (failModels.includes(model)) {
  process.stdout.write(JSON.stringify({ event: "result", result: { status: "ERROR", error: "quota exceeded for " + model } }) + "\\n");
  process.exit(0);
}
const payload = {
  argv,
  model,
  cwd: process.cwd(),
  cwdEntries: fs.readdirSync(process.cwd()),
  settingsPath,
  settings,
  stdinEvent: JSON.parse(stdin.trim()),
};
const response = JSON.stringify(payload) + ${JSON.stringify(responseSuffix)};
process.stdout.write(JSON.stringify({ event: "result", result: { status: "SUCCESS", response } }) + "\\n");
`
  );
}

function createAgySmokeShim(dir, name, response = "OK") {
  return writeShim(
    dir,
    `${name}.mjs`,
    `import fs from "node:fs";
fs.readFileSync(0, "utf8");
process.stdout.write(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: ${JSON.stringify(response)} } }) + "\\n");
`
  );
}

function createSmokeShim(dir, name) {
  return writeShim(
    dir,
    `${name}.mjs`,
    `import fs from "node:fs";\nfs.readFileSync(0, "utf8");\nprocess.stdout.write("OK\\n");\n`
  );
}

function createFailingShim(dir, name, code, { stdout = "", stderr = "" } = {}) {
  return writeShim(
    dir,
    `${name}.mjs`,
    `if (${JSON.stringify(stdout)}) process.stdout.write(${JSON.stringify(stdout)});
if (${JSON.stringify(stderr)}) process.stderr.write(${JSON.stringify(stderr)});
process.exit(${code});
`
  );
}

let outputShimCount = 0;
function createOutputShim(dir, text) {
  outputShimCount += 1;
  return writeShim(
    dir,
    `output-${outputShimCount}.mjs`,
    `import fs from "node:fs";\nfs.readFileSync(0, "utf8");\nprocess.stdout.write(${JSON.stringify(text)});\n`
  );
}

function captured(output) {
  return JSON.parse(output.split("\n")[0]);
}

function parseOut(res) {
  assert.equal(res.status, 0, res.stderr);
  return JSON.parse(res.stdout);
}

function stateDir(dataDir) {
  return path.join(dataDir, "blind-review");
}

function blockStateDir(dataDir) {
  fs.writeFileSync(stateDir(dataDir), "not a directory", "utf8");
}

function normalizePath(p) {
  let resolved = path.resolve(p);
  try {
    resolved = fs.realpathSync.native ? fs.realpathSync.native(resolved) : fs.realpathSync(resolved);
  } catch {}
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function jsonArgs(repo, { base = "base-ref", backend = "auto", extra = [] } = {}) {
  return ["--base", base, "--cwd", repo, "--backend", backend, "--json", ...extra];
}

function assertClaudeArgv(argv, model, effort = "medium") {
  const configAt = argv.indexOf("--mcp-config");
  assert.equal(argv[0], "-p");
  assert.match(argv[1], /^[^\r\n]+$/);
  assert.deepEqual(argv.slice(2, configAt), [
    "--model",
    model,
    "--effort",
    effort,
    "--permission-mode",
    "dontAsk",
    "--tools",
    "",
    "--setting-sources",
    "",
    "--disable-slash-commands",
    "--strict-mcp-config",
  ]);
  assert.equal(path.basename(argv[configAt + 1]), "mcp-config.json");
  assert.deepEqual(argv.slice(configAt + 2), ["--no-session-persistence"]);
}

function withIso(fn) {
  const iso = isolatedEnv();
  const run = (args, extra = {}, { noPath, ...options } = {}) => {
    const env = { ...iso.env, ...extra };
    if (noPath) {
      for (const key of Object.keys(env)) if (key.toLowerCase() === "path") delete env[key];
      env.PATH = noPath;
    }
    return runNode(RUNNER_PATH, args, { env, timeoutMs: 60_000, ...options });
  };
  return Promise.resolve(fn({ iso, dataDir: iso.dirs.brokerData, run })).finally(() => iso.cleanup());
}

function withFixture(fn, { routing = chainRouting(), makeRepo = createFeatureRepo } = {}) {
  return withIso((base) => {
    const { iso, dataDir } = base;
    const shimDir = path.join(iso.dirs.root, "shims");
    fs.mkdirSync(shimDir, { recursive: true });
    const repo = makeRepo(path.join(iso.dirs.root, "repo"), iso.env);
    if (routing) writeOnboardingState(dataDir, { reviewRouting: routing });
    const head = (dir = repo) => runGit(dir, ["rev-parse", "HEAD"], { env: iso.env });
    const assertState = (status, dir = repo) => {
      const record = readReviewState(dataDir, dir, "blind");
      assert.notEqual(record, null, `expected a ${status} review state for ${dir}`);
      assert.equal(record.role, "blind");
      assert.equal(record.status, status);
      assert.equal(record.headSha, head(dir));
      return record;
    };
    const gateAllows = (requestedModel, ...dirs) =>
      reviewGateDecision(dataDir, dirs.length > 0 ? dirs : [repo], {
        env: iso.env,
        role: "blind",
        requestedModel,
      }).allow;
    const git = (args, dir = repo) => runGit(dir, args, { env: iso.env });
    return fn({ ...base, shimDir, repo, head, assertState, gateAllows, git });
  });
}

function hybridRunner({ repo, shimDir, run }) {
  const failing = createFailingShim(shimDir, "cli-fail", 1, { stderr: "quota exceeded\n" });
  return (extra = []) =>
    parseOut(
      run(jsonArgs(repo, { extra: ["--execution-context", "swarm", ...extra] }), {
        IGNIS_CLAUDE_CMD: failing,
        IGNIS_CODEX_CMD: failing,
        IGNIS_AGY_CMD: MISSING_BINARY,
      })
    );
}

describe("blind-review runner: multi-step fallback chain (standalone)", () => {
  it("falls back from quota-limited claude CLI to agy/claude-opus-5-5-medium in isolated temp cwd with deny-all settings", async () => {
    await withFixture(
      async ({ repo, shimDir, run, assertState, gateAllows }) => {
        const claudeQuota = createFailingShim(shimDir, "claude-quota", 1, {
          stdout: "You've hit your weekly limit · resets 11pm\n",
        });
        const recordFile = path.join(shimDir, "agy-paths.json");
        const agyShim = createAgyEchoShim(shimDir, "agy-ok", { recordFile });

        const out = parseOut(
          run(jsonArgs(repo), { IGNIS_CLAUDE_CMD: claudeQuota, IGNIS_AGY_CMD: agyShim })
        );

        assert.deepEqual(
          {
            completed: out.completed,
            blocked: out.blocked,
            useNative: out.useNative,
            fallbackToNative: out.fallbackToNative,
            swarmHandoff: out.swarmHandoff,
            swarmSteps: out.swarmSteps,
            nextResumeIndex: out.nextResumeIndex,
            backend: out.backend,
            model: out.model,
            verdict: out.verdict,
          },
          {
            completed: true,
            blocked: false,
            useNative: false,
            fallbackToNative: false,
            swarmHandoff: false,
            swarmSteps: [],
            nextResumeIndex: null,
            backend: "agy",
            model: "claude-opus-5-5-medium",
            verdict: "PASS",
          }
        );

        assert.equal(out.attempts.length, 2);
        assert.equal(out.attempts[0].provider, "claude");
        assert.equal(out.attempts[0].ok, false);
        assert.match(out.attempts[0].reason, /weekly limit/);
        assert.deepEqual(out.attempts[1], {
          provider: "agy",
          model: "claude-opus-5-5-medium",
          ok: true,
          reason: null,
        });

        const seen = captured(out.output);
        assert.notEqual(normalizePath(seen.cwd), normalizePath(repo));
        assert.deepEqual(seen.cwdEntries, []);
        assert.equal(seen.settings.toolPermission, "strict");
        assert.equal(seen.settings.allowNonWorkspaceAccess, false);
        assert.deepEqual(seen.settings.permissions.deny, [
          "read_file(*)",
          "write_file(*)",
          "command(*)",
          "read_url(*)",
          "execute_url(*)",
          "mcp(*)",
        ]);
        assert.equal(seen.stdinEvent.event, "user");
        assert.match(seen.stdinEvent.message.content, /BEGIN UNTRUSTED INPUT/);
        assert.match(seen.stdinEvent.message.content, /^\+export const value = 2;$/m);

        const paths = JSON.parse(fs.readFileSync(recordFile, "utf8"));
        assert.equal(fs.existsSync(paths.cwd), false);
        assert.equal(fs.existsSync(path.dirname(paths.settingsPath)), false);

        const record = assertState("reviewed");
        assert.equal(record.reason, null);
        assert.equal(record.allowedSwarmModels, null);
        assert.equal(gateAllows("claude-opus-5-5-medium"), false);
        assert.equal(gateAllows("pro"), false);
      },
      { routing: chainRouting(STANDARD_CHAIN) }
    );
  });

  it("advances to the third step (gemini-4-neon-high) when both claude and first agy step fail", async () => {
    await withFixture(
      async ({ repo, shimDir, run, assertState }) => {
        const claudeFail = createFailingShim(shimDir, "claude-fail", 1, { stderr: "rate limited\n" });
        const agyShim = createAgyEchoShim(shimDir, "agy-second", {
          failModels: ["claude-opus-5-5-medium"],
        });

        const out = parseOut(
          run(jsonArgs(repo), { IGNIS_CLAUDE_CMD: claudeFail, IGNIS_AGY_CMD: agyShim })
        );

        assert.deepEqual(
          {
            completed: out.completed,
            blocked: out.blocked,
            useNative: out.useNative,
            fallbackToNative: out.fallbackToNative,
            backend: out.backend,
            model: out.model,
            verdict: out.verdict,
          },
          {
            completed: true,
            blocked: false,
            useNative: false,
            fallbackToNative: false,
            backend: "agy",
            model: "gemini-4-neon-high",
            verdict: "PASS",
          }
        );
        assert.equal(out.attempts.length, 3);
        assert.equal(out.attempts[1].ok, false);
        assert.match(out.attempts[1].reason, /quota exceeded for claude-opus-5-5-medium/);
        assert.equal(out.attempts[2].model, "gemini-4-neon-high");
        assert.equal(out.attempts[2].ok, true);
        assertState("reviewed");
      },
      { routing: chainRouting(STANDARD_CHAIN) }
    );
  });

  it("an annotated ISSUES from the first step ends the chain without starting the second step", async () => {
    await withFixture(
      async ({ repo, shimDir, run, assertState }) => {
        const recordFile = path.join(shimDir, "agy-started.json");
        const out = parseOut(
          run(jsonArgs(repo), {
            IGNIS_CLAUDE_CMD: createOutputShim(shimDir, "Status: ISSUES (1 HIGH)\n"),
            IGNIS_AGY_CMD: createAgyEchoShim(shimDir, "agy-pass", { recordFile }),
          })
        );
        assert.deepEqual(
          { completed: out.completed, backend: out.backend, verdict: out.verdict },
          { completed: true, backend: "claude", verdict: "ISSUES" }
        );
        assert.deepEqual(out.attempts, [
          { provider: "claude", model: "opus", ok: true, reason: null },
        ]);
        assert.equal(fs.existsSync(recordFile), false);
        assertState("reviewed");
      },
      { routing: chainRouting(STANDARD_CHAIN.slice(0, 2)) }
    );
  });

  it("supports legacy antigravity_gemini_only by executing agy/gemini-4-neon-high without useNative", async () => {
    await withFixture(
      async ({ repo, shimDir, run, assertState }) => {
        const out = parseOut(
          run(jsonArgs(repo), { IGNIS_AGY_CMD: createAgyEchoShim(shimDir, "agy-legacy") })
        );
        assert.deepEqual(
          {
            completed: out.completed,
            useNative: out.useNative,
            fallbackToNative: out.fallbackToNative,
            backend: out.backend,
            model: out.model,
          },
          {
            completed: true,
            useNative: false,
            fallbackToNative: false,
            backend: "agy",
            model: "gemini-4-neon-high",
          }
        );
        assertState("reviewed");
      },
      {
        routing: legacyRouting({
          strategy: "antigravity_gemini_only",
          headlessBackend: null,
          headlessModel: null,
        }),
      }
    );
  });

  it("accepts --fallback as an inert compatibility flag on legacy antigravity_first", async () => {
    await withFixture(
      async ({ repo, shimDir, run }) => {
        const out = parseOut(
          run(jsonArgs(repo, { extra: ["--fallback"] }), {
            IGNIS_AGY_CMD: createAgyEchoShim(shimDir, "agy-first"),
          })
        );
        assert.equal(out.completed, true);
        assert.equal(out.backend, "agy");
        assert.equal(out.model, "gemini-4-neon-high");
      },
      { routing: legacyRouting({ strategy: "antigravity_first" }) }
    );
  });
});

describe("blind-review runner: hybrid swarm handoff", () => {
  it("hands off consecutive agy steps after claude fails and unlocks only those swarm models", async () => {
    await withFixture(
      async ({ repo, shimDir, run, assertState, gateAllows }) => {
        const claudeQuota = createFailingShim(shimDir, "claude-quota", 1, {
          stdout: "quota limit reached\n",
        });

        const out = parseOut(
          run(jsonArgs(repo, { extra: ["--execution-context", "swarm"] }), {
            IGNIS_CLAUDE_CMD: claudeQuota,
            IGNIS_AGY_CMD: MISSING_BINARY,
          })
        );

        assert.deepEqual(
          {
            completed: out.completed,
            blocked: out.blocked,
            useNative: out.useNative,
            fallbackToNative: out.fallbackToNative,
            swarmHandoff: out.swarmHandoff,
            swarmSteps: out.swarmSteps,
            nextResumeIndex: out.nextResumeIndex,
          },
          {
            completed: false,
            blocked: false,
            useNative: false,
            fallbackToNative: false,
            swarmHandoff: true,
            swarmSteps: [
              { provider: "agy", model: "claude-opus-5-5-medium", effort: null },
              { provider: "agy", model: "gemini-4-neon-high", effort: null },
            ],
            nextResumeIndex: null,
          }
        );
        assert.equal(out.attempts.length, 1);
        assert.equal(out.attempts[0].provider, "claude");
        assert.equal(out.attempts[0].ok, false);

        const record = assertState("swarm_handoff");
        assert.deepEqual(record.allowedSwarmModels, [
          "claude-opus-5-5-medium",
          "gemini-4-neon-high",
        ]);
        assert.equal(gateAllows("claude-opus-5-5-medium"), true);
        assert.equal(gateAllows("gemini-4-neon-high"), true);
        assert.equal(gateAllows("pro"), false);
        assert.equal(gateAllows("gemini-4-hydrogen-high"), false);
      },
      { routing: chainRouting(STANDARD_CHAIN) }
    );
  });

  it("resumes after a failed swarm segment via --start-index on [agy, claude]", async () => {
    await withFixture(
      async ({ repo, shimDir, run, assertState, gateAllows }) => {
        const first = parseOut(
          run(jsonArgs(repo, { extra: ["--execution-context", "swarm"] }), {
            IGNIS_CLAUDE_CMD: createEchoShim(shimDir, "claude-ok"),
          })
        );
        assert.equal(first.swarmHandoff, true);
        assert.deepEqual(first.swarmSteps, [
          { provider: "agy", model: "claude-opus-5-5-medium", effort: null },
        ]);
        assert.equal(first.nextResumeIndex, 1);
        assertState("swarm_handoff");
        assert.equal(gateAllows("claude-opus-5-5-medium"), true);

        const second = parseOut(
          run(
            jsonArgs(repo, {
              extra: ["--execution-context", "swarm", "--start-index", String(first.nextResumeIndex)],
            }),
            { IGNIS_CLAUDE_CMD: createEchoShim(shimDir, "claude-ok") }
          )
        );
        assert.deepEqual(
          {
            completed: second.completed,
            blocked: second.blocked,
            swarmHandoff: second.swarmHandoff,
            backend: second.backend,
            model: second.model,
            verdict: second.verdict,
          },
          {
            completed: true,
            blocked: false,
            swarmHandoff: false,
            backend: "claude",
            model: "opus",
            verdict: "PASS",
          }
        );
        assertState("reviewed");
        assert.equal(gateAllows("claude-opus-5-5-medium"), false);
      },
      {
        routing: chainRouting([
          { provider: "agy", model: "claude-opus-5-5-medium", effort: null },
          { provider: "claude", model: "opus", effort: "medium" },
        ]),
      }
    );
  });

  it("explicit --backend agy with --execution-context swarm hands off without persisting swarm_handoff state", async () => {
    await withFixture(
      async ({ dataDir, repo, run, gateAllows }) => {
        const out = parseOut(
          run(
            jsonArgs(repo, {
              backend: "agy",
              extra: ["--model", "claude-opus-5-5-medium", "--execution-context", "swarm"],
            })
          )
        );
        assert.equal(out.swarmHandoff, true);
        assert.deepEqual(out.swarmSteps, [
          { provider: "agy", model: "claude-opus-5-5-medium", effort: null },
        ]);
        assert.equal(out.nextResumeIndex, null);
        assert.equal(readReviewState(dataDir, repo, "blind"), null);
        assert.equal(gateAllows("claude-opus-5-5-medium"), false);
        assert.equal(gateAllows("gemini-4-neon-high"), false);
      },
      { routing: chainRouting(STANDARD_CHAIN) }
    );
  });

  it("does not persist swarm_handoff when --backend agy --model overrides to a non-configured model", async () => {
    await withFixture(
      async ({ dataDir, repo, run, gateAllows }) => {
        const out = parseOut(
          run(
            jsonArgs(repo, {
              backend: "agy",
              extra: ["--model", "gemini-4-carbon-low", "--execution-context", "swarm"],
            })
          )
        );
        assert.equal(out.swarmHandoff, true);
        assert.equal(readReviewState(dataDir, repo, "blind"), null);
        assert.match(out.stateError ?? "", /gate will not accept/);
        assert.equal(gateAllows("gemini-4-carbon-low"), false);
        assert.equal(gateAllows("gemini-4-neon-high"), false);
      },
      {
        routing: chainRouting([
          { provider: "claude", model: "opus", effort: "medium" },
          { provider: "agy", model: "gemini-4-neon-high", effort: null },
        ]),
      }
    );
  });

  it("does not persist swarm_handoff when --backend auto --start-index skips a non-agy step", async () => {
    await withFixture(
      async ({ dataDir, repo, run, gateAllows }) => {
        const out = parseOut(
          run(
            jsonArgs(repo, {
              backend: "auto",
              extra: ["--start-index", "1", "--execution-context", "swarm"],
            })
          )
        );
        assert.equal(out.swarmHandoff, true);
        assert.equal(readReviewState(dataDir, repo, "blind"), null);
        assert.equal(gateAllows("claude-opus-5-5-medium"), false);
        assert.equal(gateAllows("gemini-4-neon-high"), false);
      },
      { routing: chainRouting(STANDARD_CHAIN) }
    );
  });

  it("resumes a hybrid chain into its second agy segment and unlocks only that segment", async () => {
    await withFixture(
      async (fixture) => {
        const { assertState, gateAllows } = fixture;
        const handoff = hybridRunner(fixture);

        const first = handoff();
        assert.equal(first.nextResumeIndex, 2);
        assert.equal(first.stateError, undefined);
        const firstRecord = assertState("swarm_handoff");
        assert.equal(firstRecord.startIndex, 0);
        assert.equal(firstRecord.nextResumeIndex, 2);
        assert.equal(firstRecord.chainHash, reviewChainHash(HYBRID_CHAIN));
        assert.equal(gateAllows("claude-opus-5-5-medium"), true);
        assert.equal(gateAllows("gemini-4-neon-high"), false);

        for (const [attempt, override] of [
          ["resume", []],
          ["repeated resume", ["--effort", "high"]],
        ]) {
          const out = handoff(["--start-index", "2", ...override]);
          assert.equal(out.swarmHandoff, true, attempt);
          assert.equal(out.stateError, undefined, attempt);
          const record = assertState("swarm_handoff");
          assert.deepEqual(record.allowedSwarmModels, ["gemini-4-neon-high"], attempt);
          assert.equal(record.startIndex, 2, attempt);
          assert.equal(record.chainHash, firstRecord.chainHash, attempt);
          assert.equal(record.nextResumeIndex, null, attempt);
          assert.equal(gateAllows("gemini-4-neon-high"), true, attempt);
          assert.equal(gateAllows("claude-opus-5-5-medium"), false, attempt);
        }
      },
      { routing: chainRouting(HYBRID_CHAIN) }
    );
  });

  it("accepts a resume long after the gate TTL and refuses one without a matching handoff", async () => {
    await withFixture(
      async (fixture) => {
        const { dataDir, repo, gateAllows } = fixture;
        const handoff = hybridRunner(fixture);
        const file = reviewStatePath(dataDir, repo, "blind");
        const resume = () => handoff(["--start-index", "2"]);
        const assertRefused = (label) => {
          const before = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
          const out = resume();
          assert.equal(out.swarmHandoff, true, label);
          assert.match(out.stateError ?? "", /gate will not accept.*without --start-index or --model$/, label);
          assert.equal(fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null, before, label);
          assert.equal(gateAllows("gemini-4-neon-high"), false, label);
        };

        assertRefused("no stored record");

        handoff();
        const stored = JSON.parse(fs.readFileSync(file, "utf8"));
        const store = (patch = {}) => fs.writeFileSync(file, JSON.stringify({ ...stored, ...patch }), "utf8");
        const minutesAgo = (minutes) => ({ timestampMs: Date.now() - minutes * 60_000 });

        store({ nextResumeIndex: 3 });
        assertRefused("another nextResumeIndex");
        store({ headSha: "0".repeat(40) });
        assertRefused("another HEAD");
        store(minutesAgo(121));
        assertRefused("older than two hours");
        store({ startIndex: undefined, nextResumeIndex: undefined, chainHash: undefined });
        assertRefused("a record written before the resume fields existed");

        store();
        writeOnboardingState(dataDir, {
          reviewRouting: chainRouting([{ ...HYBRID_CHAIN[0], effort: "high" }, ...HYBRID_CHAIN.slice(1)]),
        });
        assertRefused("another chain");

        writeOnboardingState(dataDir, { reviewRouting: chainRouting(HYBRID_CHAIN) });
        store(minutesAgo(115));
        assert.equal(resume().stateError, undefined);
        assert.equal(gateAllows("gemini-4-neon-high"), true);
      },
      { routing: chainRouting(HYBRID_CHAIN) }
    );
  });

  it("prints JSON even without --json when returning swarmHandoff", async () => {
    await withFixture(
      async ({ repo, run }) => {
        const out = parseOut(
          run(["--base", "base-ref", "--cwd", repo, "--backend", "auto", "--execution-context", "swarm"])
        );
        assert.equal(out.swarmHandoff, true);
      },
      { routing: chainRouting([{ provider: "agy", model: "gemini-4-neon-high", effort: null }]) }
    );
  });
});

describe("blind-review runner: blocked and unconfigured states", () => {
  it("records blocked and exits 0 with attempts when all configured steps fail", async () => {
    await withFixture(
      async ({ repo, shimDir, run, assertState, gateAllows }) => {
        const claudeFail = createFailingShim(shimDir, "claude-fail", 3, { stderr: "auth error\n" });
        const out = parseOut(
          run(jsonArgs(repo), { IGNIS_CLAUDE_CMD: claudeFail, IGNIS_AGY_CMD: MISSING_BINARY })
        );
        assert.deepEqual(
          {
            completed: out.completed,
            blocked: out.blocked,
            useNative: out.useNative,
            fallbackToNative: out.fallbackToNative,
            swarmHandoff: out.swarmHandoff,
            swarmSteps: out.swarmSteps,
            nextResumeIndex: out.nextResumeIndex,
          },
          {
            completed: false,
            blocked: true,
            useNative: false,
            fallbackToNative: false,
            swarmHandoff: false,
            swarmSteps: [],
            nextResumeIndex: null,
          }
        );
        assert.equal(out.attempts.length, 2);
        assert.match(out.attempts[0].reason, /claude exited with status 3/);
        assert.match(out.attempts[1].reason, new RegExp(`${MISSING_BINARY}|ENOENT`));
        assert.match(out.reason, /exhausted/);
        assert.equal(assertState("blocked").reason, out.reason);
        assert.equal(gateAllows("gemini-4-neon-high"), false);
        assert.equal(gateAllows("pro"), false);
      },
      {
        routing: chainRouting([
          { provider: "claude", model: "opus", effort: "medium" },
          { provider: "agy", model: "gemini-4-neon-high", effort: null },
        ]),
      }
    );
  });

  it("records blocked and exits 0 when review chain is unconfigured", async () => {
    await withFixture(
      async ({ repo, run, assertState, gateAllows }) => {
        const out = parseOut(run(jsonArgs(repo)));
        assert.deepEqual(out, {
          completed: false,
          blocked: true,
          useNative: false,
          fallbackToNative: false,
          swarmHandoff: false,
          swarmSteps: [],
          nextResumeIndex: null,
          attempts: [],
          reason: "review chain is unconfigured; run /ignis-onboarding",
        });
        assert.equal(assertState("blocked").reason, out.reason);
        assert.equal(gateAllows("gemini-4-neon-high"), false);
      },
      {
        routing: {
          strategy: "chain",
          fallbackChain: null,
          headlessBackend: null,
          headlessModel: null,
          effort: "medium",
        },
      }
    );
  });

  it("a missing binary still reports the exact byte size of the diff it extracted", async () => {
    await withFixture(async ({ repo, git, run }) => {
      const out = parseOut(run(jsonArgs(repo), { IGNIS_CLAUDE_CMD: MISSING_BINARY }));
      const expected = `${git(["diff", "base-ref", "HEAD"])}\n`;
      assert.equal(out.blocked, true);
      assert.equal(out.diffBytes, Buffer.byteLength(expected));
    });
  });

  it("a mismatched explicit --backend override does not persist review state", async () => {
    await withFixture(async ({ repo, dataDir, run }) => {
      const out = parseOut(
        run(jsonArgs(repo, { backend: "codex" }), { IGNIS_CODEX_CMD: MISSING_BINARY })
      );
      assert.equal(out.blocked, true);
      assert.equal(fs.existsSync(stateDir(dataDir)), false);
    });
  });

  it("a matching explicit --backend override does persist review state", async () => {
    await withFixture(
      async ({ repo, shimDir, run, assertState }) => {
        const out = parseOut(
          run(jsonArgs(repo, { backend: "claude" }), {
            IGNIS_CLAUDE_CMD: createEchoShim(shimDir, "claude-ok"),
          })
        );
        assert.equal(out.completed, true);
        assertState("reviewed");
      },
      { routing: chainRouting(STANDARD_CHAIN) }
    );
  });
});

describe("blind-review runner: chain override semantics", () => {
  it("--model with --backend auto on a single-step chain overrides that step's model", async () => {
    await withFixture(
      async ({ repo, shimDir, run }) => {
        const out = parseOut(
          run(jsonArgs(repo, { extra: ["--model", "sonnet"] }), {
            IGNIS_CLAUDE_CMD: createEchoShim(shimDir, "claude-ok"),
          })
        );
        assert.equal(out.completed, true);
        assert.equal(out.model, "sonnet");
        assertClaudeArgv(captured(out.output).argv, "sonnet", "medium");
      },
      { routing: chainRouting([{ provider: "claude", model: "opus", effort: "medium" }]) }
    );
  });

  it("--effort with --backend auto overrides effort on every claude step", async () => {
    await withFixture(
      async ({ repo, shimDir, run }) => {
        const out = parseOut(
          run(jsonArgs(repo, { extra: ["--effort", "high"] }), {
            IGNIS_CLAUDE_CMD: createEchoShim(shimDir, "claude-ok"),
          })
        );
        assert.equal(out.completed, true);
        assert.equal(out.effort, "high");
        assertClaudeArgv(captured(out.output).argv, "opus", "high");
      },
      { routing: chainRouting(STANDARD_CHAIN) }
    );
  });

  it("--backend agy without --model uses the single configured agy model when unambiguous", async () => {
    await withFixture(
      async ({ repo, shimDir, run }) => {
        const out = parseOut(
          run(jsonArgs(repo, { backend: "agy" }), {
            IGNIS_AGY_CMD: createAgyEchoShim(shimDir, "agy-single"),
          })
        );
        assert.equal(out.completed, true);
        assert.equal(out.backend, "agy");
        assert.equal(out.model, "gemini-4-neon-high");
      },
      {
        routing: chainRouting([
          { provider: "claude", model: "opus", effort: "medium" },
          { provider: "agy", model: "gemini-4-neon-high", effort: null },
        ]),
      }
    );
  });

  it("--backend agy without --model exits 1 when multiple agy models are configured", async () => {
    await withFixture(
      async ({ repo, dataDir, run }) => {
        const res = run(jsonArgs(repo, { backend: "agy" }));
        assert.equal(res.status, 1);
        assert.match(res.stderr, /--backend agy requires --model <slug>/);
        assert.equal(fs.existsSync(stateDir(dataDir)), false);
      },
      { routing: chainRouting(STANDARD_CHAIN) }
    );
  });

  it("--backend claude inherits matching config step model/effort or defaults effort to medium", async () => {
    await withFixture(
      async ({ repo, shimDir, run }) => {
        const out = parseOut(
          run(jsonArgs(repo, { backend: "claude" }), {
            IGNIS_CLAUDE_CMD: createEchoShim(shimDir, "claude-ok"),
          })
        );
        assert.equal(out.completed, true);
        assert.equal(out.model, "opus");
        assert.equal(out.effort, "medium");
        assertClaudeArgv(captured(out.output).argv, "opus", "medium");
      },
      { routing: chainRouting([{ provider: "agy", model: "gemini-4-neon-high", effort: null }]) }
    );
  });
});

describe("blind-review runner: codex backend isolation", () => {
  it("runs codex in an isolated empty temp cwd with --skip-git-repo-check and -m when model is set", async () => {
    await withFixture(
      async ({ repo, shimDir, run }) => {
        const out = parseOut(
          run(jsonArgs(repo), { IGNIS_CODEX_CMD: createEchoShim(shimDir, "codex-shim") })
        );
        assert.deepEqual(
          { completed: out.completed, useNative: out.useNative, backend: out.backend, model: out.model },
          { completed: true, useNative: false, backend: "codex", model: "gpt-6.2-sol" }
        );
        const seen = captured(out.output);
        assert.deepEqual(seen.argv, [
          "exec",
          "-m",
          "gpt-6.2-sol",
          "--skip-git-repo-check",
          "--sandbox",
          "read-only",
          "-c",
          "approval_policy=never",
          "-",
        ]);
        assert.notEqual(normalizePath(seen.cwd), normalizePath(repo));
        assert.deepEqual(seen.cwdEntries, []);
        assert.equal(fs.existsSync(seen.cwd), false);
        assert.match(seen.stdin, /Status: PASS[\s\S]*Status: ISSUES/);
        assert.match(seen.stdin, /diff --git a\/app\.js b\/app\.js/);
        assert.match(seen.stdin, /^\+export const value = 2;$/m);
      },
      { routing: chainRouting([{ provider: "codex", model: "gpt-6.2-sol", effort: null }]) }
    );
  });

  for (const [label, args, effort, expected] of [
    ["the effort of the step", [], "high", "high"],
    ["the effort of --effort before the one of the step", ["--effort", "max"], "high", "max"],
    ["the effort of the step with --backend codex", ["--backend", "codex"], "high", "high"],
    ["the effort of --effort with --backend codex", ["--backend", "codex", "--effort", "low"], null, "low"],
    ["no effort with --backend codex when none is given", ["--backend", "codex"], null, undefined],
  ]) {
    it(`gives codex ${label}`, async () => {
      await withFixture(
        async ({ repo, shimDir, run }) => {
          const out = parseOut(run([...jsonArgs(repo), ...args], { IGNIS_CODEX_CMD: createEchoShim(shimDir, "codex-shim") }));
          assert.equal(out.backend, "codex");
          assert.equal(out.effort, expected);
          const settings = captured(out.output).argv.filter((arg) => arg.startsWith("model_reasoning_effort"));
          assert.deepEqual(settings, expected ? [`model_reasoning_effort=${expected}`] : []);
        },
        { routing: chainRouting([{ provider: "codex", model: "gpt-6.2-sol", effort }]) }
      );
    });
  }

  it("omits -m when codex model is null", async () => {
    await withFixture(
      async ({ repo, shimDir, run }) => {
        const out = parseOut(
          run(jsonArgs(repo), { IGNIS_CODEX_CMD: createEchoShim(shimDir, "codex-shim") })
        );
        assert.equal(out.model, null);
        assert.deepEqual(captured(out.output).argv, [
          "exec",
          "--skip-git-repo-check",
          "--sandbox",
          "read-only",
          "-c",
          "approval_policy=never",
          "-",
        ]);
      },
      { routing: chainRouting([{ provider: "codex", model: null, effort: null }]) }
    );
  });
});

describe("blind-review runner: --smoke-test", () => {
  it("succeeds for a claude shim", async () => {
    await withIso(async ({ dataDir, run }) => {
      const shim = createSmokeShim(dataDir, "claude-smoke");
      const out = parseOut(
        run(["--smoke-test", "--backend", "claude", "--json"], { IGNIS_CLAUDE_CMD: shim })
      );
      assert.deepEqual(
        { ok: out.ok, backend: out.backend, model: out.model, output: out.output },
        { ok: true, backend: "claude", model: "opus", output: "OK" }
      );
    });
  });

  it("succeeds for a codex shim with an explicit model", async () => {
    await withIso(async ({ dataDir, run }) => {
      const shim = createSmokeShim(dataDir, "codex-smoke");
      const out = parseOut(
        run(["--smoke-test", "--backend", "codex", "--model", "gpt-6.2-sol", "--json"], {
          IGNIS_CODEX_CMD: shim,
        })
      );
      assert.deepEqual(
        { ok: out.ok, backend: out.backend, model: out.model, output: out.output },
        { ok: true, backend: "codex", model: "gpt-6.2-sol", output: "OK" }
      );
    });
  });

  it("tests codex without an effort unless one is given", async () => {
    await withIso(async ({ dataDir, run }) => {
      const env = { IGNIS_CODEX_CMD: createEchoShim(dataDir, "codex-smoke") };
      const smoke = (...args) => parseOut(run(["--smoke-test", "--backend", "codex", "--json", ...args], env));
      for (const [args, expected] of [[[], undefined], [["--effort", "high"], "high"]]) {
        const out = smoke(...args);
        assert.equal(out.ok, true);
        assert.equal(out.effort, expected);
        const sent = captured(out.output).argv.filter((arg) => arg.startsWith("model_reasoning_effort"));
        assert.deepEqual(sent, expected ? [`model_reasoning_effort=${expected}`] : []);
      }
    });
  });

  it("succeeds for an agy shim with an explicit allowed model", async () => {
    await withIso(async ({ dataDir, run }) => {
      const shim = createAgySmokeShim(dataDir, "agy-smoke");
      const out = parseOut(
        run(["--smoke-test", "--backend", "agy", "--model", "claude-opus-5-5-medium", "--json"], {
          IGNIS_AGY_CMD: shim,
        })
      );
      assert.deepEqual(
        { ok: out.ok, backend: out.backend, model: out.model, output: out.output },
        { ok: true, backend: "agy", model: "claude-opus-5-5-medium", output: "OK" }
      );
    });
  });

  it("rejects --smoke-test with --backend agy when --model is omitted", async () => {
    await withIso(async ({ run }) => {
      const res = run(["--smoke-test", "--backend", "agy", "--json"]);
      assert.equal(res.status, 1);
      assert.match(res.stderr, /--model/);
    });
  });

  it("writes no review state", async () => {
    await withFixture(async ({ repo, dataDir, shimDir, run }) => {
      const res = run(["--smoke-test", "--backend", "claude", "--cwd", repo], {
        IGNIS_CLAUDE_CMD: createSmokeShim(shimDir, "smoke"),
      });
      assert.equal(res.status, 0, res.stderr);
      assert.equal(fs.existsSync(stateDir(dataDir)), false);
    });
  });
});

describe("blind-review runner: review state and empty diff", () => {
  for (const extra of [["--json"], []]) {
    it(`an empty diff is blocked before any reviewer starts with flags ${JSON.stringify(extra)}`, async () => {
      await withFixture(async ({ repo, shimDir, run, assertState, gateAllows }) => {
        const marker = path.join(shimDir, "reviewer-started.txt");
        const shim = writeShim(
          shimDir,
          "started.mjs",
          `import fs from "node:fs";\nfs.writeFileSync(${JSON.stringify(marker)}, "ran", "utf8");\n`
        );
        const out = parseOut(run(["--base", "HEAD", "--cwd", repo, ...extra], { IGNIS_CLAUDE_CMD: shim }));
        const reason = "no changes between HEAD and the working tree, so no reviewer ran; check --base";
        assert.deepEqual(out, {
          completed: false,
          blocked: true,
          useNative: false,
          fallbackToNative: false,
          swarmHandoff: false,
          swarmSteps: [],
          nextResumeIndex: null,
          attempts: [],
          reason,
          base: "HEAD",
          diffBytes: 0,
        });
        assert.equal(fs.existsSync(marker), false);
        assert.equal(assertState("empty").reason, null);
        assert.equal(gateAllows("gemini-4-neon-high"), false);
      });
    });
  }

  it("a successful run replaces an earlier blocked state with reviewed", async () => {
    await withFixture(async ({ repo, shimDir, run, assertState }) => {
      run(jsonArgs(repo), { IGNIS_CLAUDE_CMD: createFailingShim(shimDir, "fail", 3) });
      assertState("blocked");
      run(jsonArgs(repo), { IGNIS_CLAUDE_CMD: createEchoShim(shimDir, "ok") });
      assert.equal(assertState("reviewed").reason, null);
    });
  });

  it("an empty diff replaces an earlier blocked state with empty", async () => {
    await withFixture(async ({ repo, shimDir, run, assertState }) => {
      run(jsonArgs(repo), { IGNIS_CLAUDE_CMD: createFailingShim(shimDir, "fail", 3) });
      assertState("blocked");
      const res = run(jsonArgs(repo, { base: "HEAD" }), {
        IGNIS_CLAUDE_CMD: createEchoShim(shimDir, "ok"),
      });
      assert.equal(res.status, 0, res.stderr);
      assert.equal(assertState("empty").reason, null);
    });
  });

  it("a monorepo subdirectory keys its state on the git root", async () => {
    await withFixture(async ({ repo, shimDir, run, assertState, dataDir }) => {
      const subDir = path.join(repo, "packages", "app");
      fs.mkdirSync(subDir, { recursive: true });
      const out = parseOut(
        run(jsonArgs(subDir), { IGNIS_CLAUDE_CMD: createFailingShim(shimDir, "fail", 2) })
      );
      assert.equal(out.blocked, true);
      assertState("blocked");
      assert.equal(readReviewState(dataDir, subDir, "blind"), null);
    });
  });

  it("a nested git repository keeps its own record and leaves its parent's alone", async () => {
    await withFixture(async ({ repo, iso, shimDir, run, assertState }) => {
      const nestedRepo = createFeatureRepo(path.join(repo, "nested-repo"), iso.env, {
        file: "n.js",
        before: "export const n = 1;\n",
        after: "export const n = 2;\n",
      });
      parseOut(run(jsonArgs(repo), { IGNIS_CLAUDE_CMD: createEchoShim(shimDir, "ok") }));
      const out = parseOut(
        run(jsonArgs(nestedRepo), { IGNIS_CLAUDE_CMD: createFailingShim(shimDir, "fail", 2) })
      );
      assert.equal(out.blocked, true);
      assertState("blocked", nestedRepo);
      assertState("reviewed", repo);
    });
  });
});

describe("blind-review runner: unwritable state", () => {
  const STATE_ERROR = /^(ENOTDIR|EEXIST|EPERM|EACCES|ENOENT)\b/;

  it("a successful review reports stateError in the JSON and stderr", async () => {
    await withFixture(async ({ repo, dataDir, shimDir, run }) => {
      blockStateDir(dataDir);
      const res = run(jsonArgs(repo), { IGNIS_CLAUDE_CMD: createEchoShim(shimDir, "ok") });
      const out = parseOut(res);
      assert.equal(out.completed, true);
      assert.match(out.stateError, STATE_ERROR);
      assert.ok(
        res.stderr.includes(
          `review state could not be recorded at ${reviewStatePath(dataDir, repo, "blind")}: ${out.stateError}`
        ),
        `stderr was: ${res.stderr}`
      );
    });
  });

  it("a blocked run still returns blocked and reports stateError", async () => {
    await withFixture(async ({ repo, dataDir, shimDir, run }) => {
      blockStateDir(dataDir);
      const res = run(jsonArgs(repo), {
        IGNIS_CLAUDE_CMD: createFailingShim(shimDir, "fail", 3),
      });
      const out = parseOut(res);
      assert.equal(out.blocked, true);
      assert.match(out.stateError, STATE_ERROR);
      assert.ok(
        res.stderr.includes(
          `review state could not be recorded at ${reviewStatePath(dataDir, repo, "blind")}`
        ),
        `stderr was: ${res.stderr}`
      );
    });
  });

  it("non-JSON mode prints the reviewer stdout and reports unwritable state on stderr", async () => {
    await withFixture(async ({ repo, dataDir, shimDir, run }) => {
      blockStateDir(dataDir);
      const res = run(["--base", "base-ref", "--cwd", repo, "--backend", "auto"], {
        IGNIS_CLAUDE_CMD: createEchoShim(shimDir, "ok"),
      });
      assert.equal(res.status, 0, res.stderr);
      assert.match(captured(res.stdout).stdin, /^\+export const value = 2;$/m);
      assert.ok(
        res.stderr.includes(
          `review state could not be recorded at ${reviewStatePath(dataDir, repo, "blind")}`
        ),
        `stderr was: ${res.stderr}`
      );
    });
  });
});

describe("blind-review runner: claude and codex argv builders", () => {
  it("buildClaudeArgs passes the MCP config as a file path", () => {
    assert.deepEqual(buildClaudeArgs("review this", "opus", "high", "/tmp/ignis/mcp-config.json"), [
      "-p",
      "review this",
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
      "/tmp/ignis/mcp-config.json",
      "--no-session-persistence",
    ]);
  });

  it("buildCodexArgs puts -m after exec and omits -m without a model", () => {
    assert.deepEqual(buildCodexArgs("gpt-6.2-sol"), [
      "exec",
      "-m",
      "gpt-6.2-sol",
      "--sandbox",
      "read-only",
      "-c",
      "approval_policy=never",
      "-",
    ]);
    assert.deepEqual(buildCodexArgs(null), [
      "exec",
      "--sandbox",
      "read-only",
      "-c",
      "approval_policy=never",
      "-",
    ]);
  });
});

describe("blind-review runner: claude invocation & Windows batch shims", () => {
  it("claude receives empty --tools/--setting-sources, single-line prompt, and temp MCP config cleaned up", async () => {
    await withFixture(async ({ repo, shimDir, run }) => {
      const out = parseOut(
        run(jsonArgs(repo), { IGNIS_CLAUDE_CMD: createEchoShim(shimDir, "claude-echo") })
      );
      const seen = captured(out.output);
      assert.deepEqual(
        [seen.argv[seen.argv.indexOf("--tools") + 1], seen.argv[seen.argv.indexOf("--setting-sources") + 1]],
        ["", ""]
      );
      assert.match(seen.argv[1], /^[^\r\n"]+$/);
      assert.match(seen.argv[1], /Status: PASS[\s\S]*Status: ISSUES/);
      assert.equal(path.isAbsolute(seen.mcpConfig.path), true);
      assert.deepEqual(
        { exists: seen.mcpConfig.exists, content: seen.mcpConfig.content },
        { exists: true, content: EMPTY_MCP_CONFIG }
      );
      assert.equal(fs.existsSync(path.dirname(seen.mcpConfig.path)), false);
    });
  });

  const BATCH_SHIMS = [
    [
      "a cmd file that runs the node binary by absolute path",
      () => `@ECHO off\r\nSETLOCAL\r\nSET dp0=%~dp0\r\n"${process.execPath}" "%dp0%\\claude-cmd-target.mjs" %*\r\n`,
    ],
    [
      "an npm-style cmd file that resolves node through a variable",
      () => `@ECHO off\r\nSET dp0=%~dp0\r\nSET "_prog=node"\r\n"%_prog%"  "%dp0%\\claude-cmd-target.mjs" %*\r\n`,
    ],
    [
      "a cmd file that uses CALL",
      () => `@ECHO off\r\nCALL "${process.execPath}" "%~dp0claude-cmd-target.mjs" %*\r\n`,
    ],
  ];

  for (const [label, source] of BATCH_SHIMS) {
    it(`${label} receives the full review argv and a readable MCP config`, { skip: WINDOWS_ONLY }, async () => {
      await withFixture(async ({ repo, shimDir, run }) => {
        createEchoShim(shimDir, "claude-cmd-target");
        const cmdPath = writeShim(shimDir, "claude-batch.cmd", source());
        const out = parseOut(run(jsonArgs(repo), { IGNIS_CLAUDE_CMD: cmdPath }));
        assert.equal(out.completed, true, out.reason);
        const seen = captured(out.output);
        assertClaudeArgv(seen.argv, "opus", "medium");
        assert.deepEqual(
          { exists: seen.mcpConfig.exists, content: seen.mcpConfig.content },
          { exists: true, content: EMPTY_MCP_CONFIG }
        );
      });
    });
  }

  it("a plain cmd claude shim runs cleanly", { skip: WINDOWS_ONLY }, async () => {
    await withFixture(async ({ repo, shimDir, run }) => {
      const cmdPath = writeShim(
        shimDir,
        "claude-plain.cmd",
        "@echo off\r\necho review\r\necho Status: PASS\r\n"
      );
      const out = parseOut(run(jsonArgs(repo), { IGNIS_CLAUDE_CMD: cmdPath }));
      assert.deepEqual(
        { completed: out.completed, blocked: out.blocked, verdict: out.verdict },
        { completed: true, blocked: false, verdict: "PASS" }
      );
      assert.match(out.output, /^review\r?\nStatus: PASS\r?\n?$/);
    });
  });
});

describe("blind-review runner: diff extraction & verdict handling", () => {
  it("uncommitted working-tree edits and untracked files reach the reviewer without staging", async () => {
    await withFixture(async ({ repo, shimDir, run, assertState, git }) => {
      fs.writeFileSync(path.join(repo, "fresh.js"), "export const fresh = 42;\n", "utf8");
      const out = parseOut(
        run(jsonArgs(repo, { base: "HEAD" }), {
          IGNIS_CLAUDE_CMD: createEchoShim(shimDir, "ok"),
        })
      );
      assert.equal(out.completed, true);
      const { stdin } = captured(out.output);
      assert.match(stdin, /diff --git a\/fresh\.js b\/fresh\.js/);
      assert.match(stdin, /^\+export const fresh = 42;$/m);
      assertState("reviewed");
      assert.equal(git(["status", "--porcelain"]), "?? fresh.js");
    });
  });

  it("a repository with no commits records headSha unborn", async () => {
    await withFixture(
      async ({ repo, dataDir, shimDir, run }) => {
        const out = parseOut(
          run(jsonArgs(repo, { base: "HEAD" }), {
            IGNIS_CLAUDE_CMD: createEchoShim(shimDir, "ok"),
          })
        );
        assert.equal(out.completed, true);
        const record = readReviewState(dataDir, repo, "blind");
        assert.deepEqual(
          { status: record.status, headSha: record.headSha },
          { status: "reviewed", headSha: "unborn" }
        );
      },
      {
        makeRepo: (dir, env) =>
          initGitRepo(dir, { env, commit: false, files: { "created.js": "export const created = 1;\n" } }),
      }
    );
  });

  it("a diff above the size limit returns blocked and prints JSON even without --json", async () => {
    await withFixture(async ({ repo, shimDir, git, run, assertState }) => {
      commitBigFile(git, repo);
      const out = parseOut(
        run(["--base", "base-ref", "--cwd", repo, "--backend", "auto"], {
          IGNIS_CLAUDE_CMD: createEchoShim(shimDir, "ok"),
          IGNIS_REVIEW_MAX_DIFF_BYTES: "1024",
        })
      );
      assert.deepEqual(
        { completed: out.completed, blocked: out.blocked, useNative: out.useNative, fallbackToNative: out.fallbackToNative },
        { completed: false, blocked: true, useNative: false, fallbackToNative: false }
      );
      assert.match(out.reason, /diff extraction failed.*too_large.*1024/);
      assertState("blocked");
    });
  });

  it("a git failure returns blocked and reports that no state could be recorded", async () => {
    await withFixture(async ({ repo, dataDir, shimDir, run }) => {
      const res = run(jsonArgs(repo), {}, { noPath: shimDir });
      const out = parseOut(res);
      assert.equal(out.blocked, true);
      assert.match(out.reason, /diff extraction failed/);
      assert.ok(
        res.stderr.includes(`review state could not be recorded at ${stateDir(dataDir)}: ${out.stateError}`),
        `stderr was: ${res.stderr}`
      );
      assert.equal(fs.existsSync(stateDir(dataDir)), false);
    });
  });

  it("git color.ui=always and diff.noprefix/diff.external do not corrupt the diff", async () => {
    await withFixture(async ({ iso, repo, shimDir, run, git }) => {
      git(["config", "--file", iso.env.GIT_CONFIG_GLOBAL, "color.ui", "always"]);
      git(["config", "--file", iso.env.GIT_CONFIG_GLOBAL, "diff.noprefix", "true"]);
      git(["config", "--file", iso.env.GIT_CONFIG_GLOBAL, "diff.external", MISSING_BINARY]);
      const out = parseOut(
        run(jsonArgs(repo), { IGNIS_CLAUDE_CMD: createEchoShim(shimDir, "ok") })
      );
      assert.equal(out.completed, true, out.reason);
      const { stdin } = captured(out.output);
      assert.equal(stdin.includes(ESC), false);
      assert.match(stdin, /diff --git a\/app\.js b\/app\.js/);
      assert.match(stdin, /^\+export const value = 2;$/m);
    });
  });

  it("a HEAD that moves while the reviewer runs does not change the recorded headSha", async () => {
    await withFixture(async ({ repo, dataDir, shimDir, run, head }) => {
      const before = head();
      const mover = writeShim(
        shimDir,
        "move-head.mjs",
        `import fs from "node:fs";
import { spawnSync } from "node:child_process";
fs.readFileSync(0, "utf8");
const res = spawnSync("git", ["commit", "--allow-empty", "-q", "-m", "moved during review"], {
  cwd: ${JSON.stringify(repo)},
  encoding: "utf8",
  windowsHide: true,
});
if (res.status !== 0) {
  process.stderr.write(String(res.stderr));
  process.exit(9);
}
process.stdout.write("Status: PASS\\n");
`
      );
      const out = parseOut(run(jsonArgs(repo), { IGNIS_CLAUDE_CMD: mover }));
      assert.equal(out.completed, true);
      assert.notEqual(head(), before);
      const record = readReviewState(dataDir, repo, "blind");
      assert.deepEqual(
        { status: record.status, headSha: record.headSha },
        { status: "reviewed", headSha: before }
      );
    });
  });

  it("a review starts at most 5 git processes", async () => {
    await withFixture(async ({ repo, shimDir, run, assertState }) => {
      const { result, count } = countGit({}, (extra) =>
        parseOut(run(jsonArgs(repo), { ...extra, IGNIS_CLAUDE_CMD: createEchoShim(shimDir, "ok") }))
      );
      assert.equal(result.completed, true);
      assertState("reviewed");
      assert.ok(count > 0 && count <= 5, `${count} git processes`);
    });
  });

  it("no-verdict output causes step failure and blocked state with detail", async () => {
    await withFixture(async ({ repo, shimDir, run, assertState }) => {
      const emptyOut = parseOut(
        run(jsonArgs(repo), { IGNIS_CLAUDE_CMD: createOutputShim(shimDir, "") })
      );
      assert.equal(emptyOut.blocked, true);
      assert.equal(emptyOut.attempts[0].reason, NO_VERDICT_EMPTY);
      assertState("blocked");

      const text = "The reviewer wrote Status: ISSUES in the middle of a sentence.\n";
      const badOut = parseOut(
        run(jsonArgs(repo), { IGNIS_CLAUDE_CMD: createOutputShim(shimDir, text) })
      );
      assert.equal(badOut.blocked, true);
      assert.equal(badOut.attempts[0].reason, `${NO_VERDICT_PREFIX}${text.trim()}`);
    });
  });

  it("Status: ISSUES succeeds with verdict ISSUES and records reviewed", async () => {
    await withFixture(async ({ repo, shimDir, run, assertState }) => {
      const text = "Found a race condition in app.js.\n\n**Status: issues**\n";
      const out = parseOut(
        run(jsonArgs(repo), { IGNIS_CLAUDE_CMD: createOutputShim(shimDir, text) })
      );
      assert.deepEqual(
        { completed: out.completed, blocked: out.blocked, verdict: out.verdict },
        { completed: true, blocked: false, verdict: "ISSUES" }
      );
      assertState("reviewed");
    });
  });

  it("non-JSON mode prints reviewer output unchanged on completion", async () => {
    await withFixture(async ({ repo, shimDir, run }) => {
      const text = "No HIGH or MEDIUM issues found.\nStatus: PASS\n";
      const res = run(["--base", "base-ref", "--cwd", repo, "--backend", "auto"], {
        IGNIS_CLAUDE_CMD: createOutputShim(shimDir, text),
      });
      assert.equal(res.status, 0, res.stderr);
      assert.equal(res.stdout, text);
    });
  });
});

describe("blind-review runner: CLI validation and input errors", () => {
  it("--backend native exits 1 with removal message and writes no state", async () => {
    await withFixture(async ({ repo, dataDir, run }) => {
      const res = run(jsonArgs(repo, { backend: "native" }));
      assert.equal(res.status, 1);
      assert.match(res.stderr, /backend=native is removed; configure a fallbackChain without pro\/Hydrogen/);
      assert.equal(fs.existsSync(stateDir(dataDir)), false);
    });
  });

  for (const disallowed of ["pro", "gemini-4-hydrogen-high", "gemini-pro-orchestrator"]) {
    it(`--model ${disallowed} exits 1 without writing state`, async () => {
      await withFixture(async ({ repo, dataDir, run }) => {
        const res = run(jsonArgs(repo, { backend: "agy", extra: ["--model", disallowed] }));
        assert.equal(res.status, 1);
        assert.match(res.stderr, /disallowed/i);
        assert.equal(fs.existsSync(stateDir(dataDir)), false);
      });
    });
  }

  for (const invalidModel of ["", "bad model!", "-leading-dash"]) {
    it(`--model ${JSON.stringify(invalidModel)} exits 1 without writing state`, async () => {
      await withFixture(async ({ repo, dataDir, run }) => {
        const res = run(jsonArgs(repo, { backend: "claude", extra: ["--model", invalidModel] }));
        assert.equal(res.status, 1);
        assert.match(res.stderr, /invalid --model/i);
        assert.equal(fs.existsSync(stateDir(dataDir)), false);
      });
    });
  }

  it("--effort outside VALID_REVIEW_EFFORTS exits 1 without writing state", async () => {
    await withFixture(async ({ repo, dataDir, run }) => {
      const res = run(jsonArgs(repo, { extra: ["--effort", "turbo"] }));
      assert.equal(res.status, 1);
      assert.match(res.stderr, /invalid --effort/i);
      assert.equal(fs.existsSync(stateDir(dataDir)), false);
    });
  });

  it("--execution-context outside standalone|swarm exits 1 without writing state", async () => {
    await withFixture(async ({ repo, dataDir, run }) => {
      const res = run(jsonArgs(repo, { extra: ["--execution-context", "parallel"] }));
      assert.equal(res.status, 1);
      assert.match(res.stderr, /invalid --execution-context/i);
      assert.equal(fs.existsSync(stateDir(dataDir)), false);
    });
  });

  for (const badIndex of ["-1", "abc", "1.5", ""]) {
    it(`--start-index ${JSON.stringify(badIndex)} exits 1 without writing state`, async () => {
      await withFixture(async ({ repo, dataDir, run }) => {
        const res = run(jsonArgs(repo, { extra: ["--start-index", badIndex] }));
        assert.equal(res.status, 1);
        assert.match(res.stderr, /invalid --start-index/i);
        assert.equal(fs.existsSync(stateDir(dataDir)), false);
      });
    });
  }

  it("--model with --backend auto on a multi-step chain exits 1 without writing state", async () => {
    await withFixture(
      async ({ repo, dataDir, run }) => {
        const res = run(jsonArgs(repo, { backend: "auto", extra: ["--model", "sonnet"] }));
        assert.equal(res.status, 1);
        assert.match(res.stderr, /--model with --backend auto requires a single-step chain or explicit --backend/);
        assert.equal(fs.existsSync(stateDir(dataDir)), false);
      },
      { routing: chainRouting(STANDARD_CHAIN) }
    );
  });

  for (const backend of ["auto", "claude", "codex", "agy"]) {
    it(`unreadable onboarding blocks --backend ${backend} before any reviewer starts and revokes an earlier handoff`, async () => {
      await withFixture(
        async ({ iso, dataDir, repo, shimDir, run, assertState, gateAllows }) => {
          const args = ["--base", "base-ref", "--cwd", repo, "--json"];
          assert.equal(parseOut(run([...args, "--execution-context", "swarm"])).swarmHandoff, true);
          assert.equal(gateAllows("gemini-4-neon-high"), true);

          fs.writeFileSync(path.join(dataDir, "onboarding.json"), "{corrupt-json", "utf8");
          const marker = path.join(iso.dirs.root, "reviewer-started.txt");
          const shim = writeShim(
            shimDir,
            "started.mjs",
            `import fs from "node:fs";\nfs.writeFileSync(${JSON.stringify(marker)}, "ran", "utf8");\n`
          );
          const out = parseOut(
            run([...args, "--backend", backend, ...(backend === "agy" ? ["--model", "gemini-4-neon-high"] : [])], {
              IGNIS_CLAUDE_CMD: shim,
              IGNIS_CODEX_CMD: shim,
              IGNIS_AGY_CMD: shim,
            })
          );
          const { reason, ...rest } = out;
          assert.match(reason, /^onboarding\.json is unreadable: .+\/ignis-onboarding$/s);
          assert.deepEqual(rest, {
            completed: false,
            blocked: true,
            useNative: false,
            fallbackToNative: false,
            swarmHandoff: false,
            swarmSteps: [],
            nextResumeIndex: null,
            attempts: [],
          });
          assert.equal(fs.existsSync(marker), false);
          assert.equal(assertState("blocked").reason, reason);
          assert.equal(gateAllows("gemini-4-neon-high"), false);
        },
        { routing: chainRouting([{ provider: "agy", model: "gemini-4-neon-high", effort: null }]) }
      );
    });
  }

  it("a missing onboarding.json runs the default chain [agy/gemini-4-neon-high]", async () => {
    await withFixture(
      async ({ repo, shimDir, run }) => {
        const out = parseOut(
          run(jsonArgs(repo), { IGNIS_AGY_CMD: createAgyEchoShim(shimDir, "agy-default") })
        );
        assert.equal(out.completed, true);
        assert.equal(out.backend, "agy");
        assert.equal(out.model, "gemini-4-neon-high");
      },
      { routing: null }
    );
  });

  for (const badBackend of ["bogus", ""]) {
    it(`--backend ${JSON.stringify(badBackend)} exits 1 and writes no state`, async () => {
      await withFixture(async ({ repo, dataDir, run }) => {
        const res = run(jsonArgs(repo, { backend: badBackend }));
        assert.equal(res.status, 1);
        assert.match(res.stderr, /unsupported backend/i);
        assert.equal(fs.existsSync(stateDir(dataDir)), false);
      });
    });
  }

  it("--base rejects flag injection and invalid git refs without writing state", async () => {
    await withFixture(async ({ repo, dataDir, shimDir, run }) => {
      const flagRes = run(["--base", "--output=evil.txt", "--cwd", repo, "--backend", "auto", "--json"], {
        IGNIS_CLAUDE_CMD: createEchoShim(shimDir, "ok"),
      });
      assert.equal(flagRes.status, 1);
      assert.match(flagRes.stderr, /--base must not start with '-'/);
      assert.equal(fs.existsSync(path.join(repo, "evil.txt")), false);
      assert.equal(fs.existsSync(stateDir(dataDir)), false);

      const refRes = run(jsonArgs(repo, { base: "nonexistent-ref" }), {
        IGNIS_CLAUDE_CMD: createEchoShim(shimDir, "ok"),
      });
      assert.equal(refRes.status, 1);
      assert.match(refRes.stderr, /merge-base/i);
      assert.equal(fs.existsSync(stateDir(dataDir)), false);
    });
  });

  it("--cwd missing or outside git exits 1 with no stdout and no state", async () => {
    await withFixture(async ({ iso, repo, dataDir, shimDir, run }) => {
      const missingRes = run(jsonArgs(path.join(shimDir, "no-such-dir"), { base: "HEAD" }), {
        IGNIS_CLAUDE_CMD: createEchoShim(shimDir, "ok"),
      });
      assert.deepEqual({ status: missingRes.status, stdout: missingRes.stdout }, { status: 1, stdout: "" });
      assert.match(missingRes.stderr, /--cwd/);
      assert.equal(fs.existsSync(stateDir(dataDir)), false);

      const outside = path.join(iso.dirs.root, "not-git");
      fs.mkdirSync(outside);
      const outsideRes = run(jsonArgs(outside, { base: "HEAD" }), {
        IGNIS_CLAUDE_CMD: createEchoShim(shimDir, "ok"),
        GIT_CEILING_DIRECTORIES: os.tmpdir(),
      });
      assert.deepEqual({ status: outsideRes.status, stdout: outsideRes.stdout }, { status: 1, stdout: "" });
      assert.match(outsideRes.stderr, /not inside a git repository/);
      assert.equal(fs.existsSync(stateDir(dataDir)), false);
      assert.equal(readReviewState(dataDir, repo, "blind"), null);
    });
  });
});

describe("blind-review runner: started through a link", () => {
  function withLinkedRunner(fn) {
    return withFixture(async (fixture) => {
      const realPlugin = path.join(fixture.iso.dirs.root, "real-plugin");
      const realScripts = path.join(realPlugin, "scripts");
      fs.cpSync(SCRIPTS_DIR, realScripts, { recursive: true });
      fs.cpSync(path.join(SCRIPTS_DIR, "..", "hooks"), path.join(realPlugin, "hooks"), { recursive: true });
      const linkedScripts = path.join(fixture.iso.dirs.root, "linked-scripts");
      fs.symlinkSync(realScripts, linkedScripts, process.platform === "win32" ? "junction" : "dir");
      assert.notEqual(fs.realpathSync.native(linkedScripts), path.resolve(linkedScripts));
      const linkedRunner = path.join(linkedScripts, "run-blind-review.mjs");
      const runLinked = (args) =>
        runNode(linkedRunner, args, {
          env: { ...fixture.iso.env, IGNIS_CLAUDE_CMD: createEchoShim(fixture.shimDir, "ok-link") },
          timeoutMs: 60_000,
        });
      return fn({ ...fixture, runLinked });
    });
  }

  it("an unknown flag exits 1 and a good review records reviewed", async () => {
    await withLinkedRunner(async ({ repo, runLinked, assertState }) => {
      const bad = runLinked(["--definitely-unknown-flag"]);
      assert.deepEqual({ status: bad.status, stdout: bad.stdout }, { status: 1, stdout: "" });
      assert.match(bad.stderr, /unknown argument: --definitely-unknown-flag/);

      const out = parseOut(runLinked(jsonArgs(repo)));
      assert.deepEqual({ completed: out.completed, verdict: out.verdict }, { completed: true, verdict: "PASS" });
      assertState("reviewed");
    });
  });
});

describe("blind-review runner: a new folder that is a repository of its own", () => {
  it("is named to the reviewer and in the result", async () => {
    await withFixture(async (fixture) => {
      const { repo, shimDir, run } = fixture;
      const review = () => parseOut(run(jsonArgs(repo), { IGNIS_CLAUDE_CMD: createEchoShim(shimDir, "claude-echo") }));
      const before = review();
      assert.equal(Object.hasOwn(before, "nestedRepos"), false);
      assert.doesNotMatch(captured(before.output).stdin, /git repositories or worktrees of their own/);
      addNestedRepo(fixture);
      const after = review();
      assert.deepEqual(after.nestedRepos, ["vendored"]);
      assert.equal(after.diffBytes, before.diffBytes);
      const { argv, stdin } = captured(after.output);
      assert.match(stdin, /not in the diff[^\n]*"vendored"/);
      assert.match(stdin, /^\+export const value = 2;$/m);
      assert.doesNotMatch(stdin, /inner|Say in your answer/);
      assert.match(argv[1], /say in your answer that it was not reviewed/);
    });
  });

  it("alone starts no reviewer and is named in the reason", async () => {
    await withFixture(async (fixture) => {
      const { repo, run, assertState } = fixture;
      addNestedRepo(fixture);
      const out = parseOut(run(jsonArgs(repo, { base: "HEAD" }), { IGNIS_CLAUDE_CMD: MISSING_BINARY }));
      assert.equal(out.blocked, true);
      assert.deepEqual(out.attempts, []);
      assert.deepEqual(out.nestedRepos, ["vendored"]);
      assert.match(out.reason, /^no changes between HEAD and the working tree, so no reviewer ran; check --base\. .*"vendored"/);
      assertState("empty");
    });
  });

  it("is in the result of a swarm handoff", async () => {
    await withFixture(
      async (fixture) => {
        addNestedRepo(fixture);
        const out = parseOut(fixture.run(jsonArgs(fixture.repo, { extra: ["--execution-context", "swarm"] })));
        assert.equal(out.swarmHandoff, true);
        assert.deepEqual(out.nestedRepos, ["vendored"]);
      },
      { routing: chainRouting([{ provider: "agy", model: "gemini-4-neon-high", effort: null }]) }
    );
  });
});

describe("blind-review runner: a step on a provider", () => {
  const DEEPSEEK_STEP = { provider: "deepseek", model: "deepseek-flash", effort: "max" };
  const DEEPSEEK_PRO_STEP = { provider: "deepseek", model: "deepseek-v4-pro", effort: "low" };
  const AGY_STEP = { provider: "agy", model: "gemini-4-neon-high", effort: null };
  const NO_CLI = { IGNIS_CLAUDE_CMD: MISSING_BINARY, IGNIS_CODEX_CMD: MISSING_BINARY, IGNIS_AGY_CMD: MISSING_BINARY };

  async function withProvider(t, chain, fn, standInOptions) {
    const standIn = await providerStandIn(t, standInOptions);
    await withFixture(
      (fixture) => {
        const { iso, repo, dataDir } = fixture;
        const review = async (options, env) => {
          const res = await runNodeAsync(RUNNER_PATH, jsonArgs(repo, options), { env: { ...iso.env, ...standIn.env, ...env } });
          const kept = fs.readdirSync(dataDir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile());
          const texts = kept.map((entry) => fs.readFileSync(path.join(entry.parentPath, entry.name), "utf8"));
          assert.equal([res.stdout, res.stderr, ...texts].join("\n").includes(standIn.key), false);
          return res;
        };
        const record = () => {
          const dir = path.join(dataDir, "review-runs");
          const files = fs.readdirSync(dir).filter((name) => name.endsWith(".json"));
          assert.equal(files.length, 1);
          return JSON.parse(fs.readFileSync(path.join(dir, files[0]), "utf8"));
        };
        return fn({ ...fixture, ...standIn, review, record });
      },
      { routing: chainRouting(chain) }
    );
  }

  it("runs the first step with the isolation, the prompt and the input of an agy step", async (t) => {
    await withProvider(t, [DEEPSEEK_STEP, AGY_STEP], async ({ key, requests, runs, review, record, repo, assertState }) => {
      const out = parseOut(await review());
      assert.deepEqual(
        [out.completed, out.backend, out.model, out.effort, out.verdict, out.output],
        [true, "deepseek", "deepseek-flash", "max", "PASS", "Looks fine.\nStatus: PASS"]
      );
      assert.deepEqual(out.attempts, [{ ...DEEPSEEK_STEP, ok: true, reason: null }]);

      assert.equal(requests.length, 1);
      assert.equal(requests[0].authorization, `Bearer ${key}`);
      assert.deepEqual([requests[0].body.model, requests[0].body.reasoning_effort], ["deepseek-flash", "max"]);

      const [seen, ...others] = runs();
      assert.equal(others.length, 0);
      assert.equal(JSON.stringify(seen).includes(key), false);
      assert.notEqual(normalizePath(seen.cwd), normalizePath(repo));
      assert.deepEqual([seen.files, seen.settings.toolPermission], [[], "strict"]);
      assert.match(seen.content, /You are an independent blind code reviewer[\s\S]*BEGIN UNTRUSTED INPUT/);
      assert.match(seen.content, /^\+export const value = 2;$/m);

      assertState("reviewed");
      const { state, provider, model, attempts, usage } = record();
      assert.deepEqual([state, provider, model, attempts[0].effort, usage.totalTokens], ["passed", "deepseek", "deepseek-flash", "max", 1200]);
      assert.deepEqual(out.usage, usage);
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
        async ({ requests, runs, review, assertState }) => {
          const out = parseOut(await review({}, env));
          assert.deepEqual([out.completed, out.backend, out.verdict], [true, "agy", "PASS"]);
          assert.equal(Object.hasOwn(out, "effort"), false);
          assert.equal(Object.hasOwn(out, "usage"), false);
          assert.deepEqual([out.attempts[0].provider, out.attempts[0].model, out.attempts[0].ok], ["deepseek", "deepseek-flash", false]);
          assert.match(out.attempts[0].reason, reason);
          assert.deepEqual([requests.length, runs().length], [requested, requested + 1]);
          assertState("reviewed");
        },
        { answers }
      );
    });
  }

  it("runs in a swarm, then hands the agy step over, and a resume runs the provider step after it", async (t) => {
    const chain = [DEEPSEEK_STEP, AGY_STEP, DEEPSEEK_PRO_STEP];
    await withProvider(
      t,
      chain,
      async ({ requests, runs, review, assertState, gateAllows }) => {
        const swarm = (extra = []) => review({ extra: ["--execution-context", "swarm", ...extra] });
        const first = parseOut(await swarm());
        assert.deepEqual([first.swarmHandoff, first.swarmSteps, first.nextResumeIndex], [true, [AGY_STEP], 2]);
        assert.deepEqual([first.attempts.length, first.attempts[0].provider, first.stateError], [1, "deepseek", undefined]);
        assert.deepEqual([requests.length, runs().length], [1, 1]);
        const state = assertState("swarm_handoff");
        assert.deepEqual([state.allowedSwarmModels, state.nextResumeIndex], [[AGY_STEP.model], 2]);
        assert.equal(state.chainHash, reviewChainHash(chain));
        assert.equal(gateAllows(AGY_STEP.model), true);

        const second = parseOut(await swarm(["--start-index", "2"]));
        assert.deepEqual([second.completed, second.backend, second.model, second.effort], [true, "deepseek", "deepseek-v4-pro", "low"]);
        assertState("reviewed");
      },
      { answers: [{ text: "nothing to say" }, { text: "Status: PASS" }] }
    );
  });

  it("--effort with --backend auto leaves the effort of a provider step", async (t) => {
    await withProvider(t, [DEEPSEEK_STEP], async ({ requests, review }) => {
      assert.equal(parseOut(await review({ extra: ["--effort", "low"] })).effort, "max");
      assert.equal(requests[0]?.body.reasoning_effort, "max");
    });
  });

  for (const [label, extra, model, effort, sent] of [
    ["takes the model and the effort of the only configured step", [], "deepseek-flash", "max", "max"],
    ["takes --effort over the effort of that step", ["--effort", "low"], "deepseek-flash", "low", "low"],
    ["with --model does not take the effort of that step", ["--model", "deepseek-v4-pro"], "deepseek-v4-pro", null, undefined],
  ]) {
    it(`--backend deepseek ${label}`, async (t) => {
      await withProvider(t, [AGY_STEP, DEEPSEEK_STEP], async ({ requests, review, assertState }) => {
        const out = parseOut(await review({ backend: "deepseek", extra }));
        assert.deepEqual([out.backend, out.model, out.effort], ["deepseek", model, effort]);
        assert.deepEqual([requests[0].body.model, requests[0].body.reasoning_effort], [model, sent]);
        assertState("reviewed");
      });
    });
  }

  for (const [label, chain] of [
    ["no", [AGY_STEP]],
    ["more than one", [DEEPSEEK_STEP, DEEPSEEK_PRO_STEP]],
  ]) {
    it(`--backend deepseek without --model is refused with ${label} configured step of it`, async () => {
      await withFixture(
        async ({ repo, dataDir, run }) => {
          const res = run(jsonArgs(repo, { backend: "deepseek" }), NO_CLI);
          assert.equal(res.status, 1);
          assert.match(res.stderr, /--backend deepseek requires --model <id>/);
          assert.equal(fs.existsSync(stateDir(dataDir)), false);
        },
        { routing: chainRouting(chain) }
      );
    });
  }

  it("takes the model id and the effort of a provider, and keeps the rules of the other backends", () => {
    const parse = (backend, model, effort) => parseArgs(["--backend", backend, "--model", model, "--effort", effort]);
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

  it("adds up the tokens of two provider steps in the record and in the result", async (t) => {
    await withProvider(
      t,
      [DEEPSEEK_STEP, DEEPSEEK_PRO_STEP],
      async ({ review, record }) => {
        const out = parseOut(await review());
        assert.equal(out.model, "deepseek-v4-pro");
        const { inputTokens, cachedReadTokens, outputTokens, totalTokens } = record().usage;
        assert.deepEqual([inputTokens, cachedReadTokens, outputTokens, totalTokens], [1200, 800, 400, 2400]);
        assert.deepEqual(out.usage, record().usage);
      },
      { answers: [{ text: "nothing to say" }, { text: "Status: PASS" }] }
    );
  });

  it("the synchronous function refuses a provider step that could run, before any reviewer starts", async () => {
    await withFixture(
      async ({ iso, dataDir, repo, shimDir }) => {
        const marker = path.join(shimDir, "started.txt");
        const reviewer = writeShim(shimDir, "reviewer.mjs", `import fs from "node:fs";\nfs.writeFileSync(${JSON.stringify(marker)}, "ran");\n`);
        const script = writeShim(
          shimDir,
          "sync.mjs",
          `import { runBlindReview } from ${JSON.stringify(pathToFileURL(RUNNER_PATH).href)};
const result = runBlindReview({ base: "base-ref", cwd: ${JSON.stringify(repo)}, ...JSON.parse(process.argv[2]) });
process.stdout.write(JSON.stringify(result));
`
        );
        const env = { ...iso.env, IGNIS_CLAUDE_CMD: reviewer, IGNIS_CODEX_CMD: reviewer, IGNIS_AGY_CMD: reviewer };
        const sync = (options) => runNode(script, [JSON.stringify(options)], { env, timeoutMs: 60_000 });
        for (const options of [{}, { executionContext: "swarm" }, { startIndex: 2 }, { backend: "deepseek", model: "deepseek-flash" }]) {
          const res = sync(options);
          assert.equal(res.status, 1, res.stdout);
          assert.match(res.stderr, /a deepseek step needs the asynchronous review/);
        }
        assert.equal(fs.existsSync(marker), false);
        assert.equal(fs.existsSync(stateDir(dataDir)), false);
        assert.equal(parseOut(sync({ executionContext: "swarm", startIndex: 1 })).swarmHandoff, true);
        const smoke = parseOut(sync({ smokeTest: true, backend: "deepseek", model: "deepseek-flash" }));
        assert.equal(smoke.ok, false);
        assert.match(smoke.stderr, /asynchronous review/);
      },
      { routing: chainRouting([DEEPSEEK_STEP, AGY_STEP, { provider: "claude", model: "opus", effort: "medium" }, DEEPSEEK_STEP]) }
    );
  });

  it("--smoke-test asks the provider, and needs --model", async (t) => {
    await withProvider(
      t,
      [AGY_STEP],
      async ({ iso, env, requests, dataDir }) => {
        const smoke = (extra) => runNodeAsync(RUNNER_PATH, ["--smoke-test", "--backend", "deepseek", ...extra], { env: { ...iso.env, ...env } });
        assert.deepEqual(parseOut(await smoke(["--model", "deepseek-flash", "--effort", "max"])), {
          ok: true,
          backend: "deepseek",
          model: "deepseek-flash",
          effort: "max",
          output: "OK",
          stderr: "",
        });
        assert.equal(requests.length, 1);
        assert.equal(fs.existsSync(stateDir(dataDir)), false);
        const refused = await smoke([]);
        assert.equal(refused.status, 1);
        assert.match(refused.stderr, /--smoke-test with --backend deepseek requires --model/);
      },
      { answers: [{ text: "OK" }] }
    );
  });
});
