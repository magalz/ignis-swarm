import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { evaluateSwarm } from "../hooks/subagent-gate.mjs";
import { REVIEW_STATE_TTL_MS, recordReviewState, reviewChainHash } from "../scripts/broker/review-state.mjs";
import { gitToplevel, headSha } from "../scripts/lib/git-changes.mjs";
import { DEFAULT_WORKER_MODELS } from "../scripts/lib/review-chain.mjs";
import { PROVIDER_KEY_NAMES } from "../scripts/workers/providers/index.mjs";
import { initGitRepo, isolatedEnv, runGit, runNode, writeOnboardingState } from "./helpers.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, "..");
const HOOK = path.join(PLUGIN_ROOT, "hooks", "pre-tool-use.mjs");
const BLIND_RUNNER = path.join(PLUGIN_ROOT, "scripts", "run-blind-review.mjs");
const ACCEPTANCE_RUNNER = path.join(PLUGIN_ROOT, "scripts", "run-acceptance-review.mjs");
const HOOK_TIMEOUT_MS = 60_000;
const ownHome = isolatedEnv();
for (const name of ["IGNIS_BROKER_HOME", "IGNIS_BROKER_DATA"]) process.env[name] = ownHome.env[name];
after(() => ownHome.cleanup());
const NO_OPINION_STDOUT = '{"decision":"allow"}';
const UNREADABLE_TYPE = "could not read the subagent type";

const CHAIN_CLAUDE_THEN_AGY = {
  strategy: "chain",
  fallbackChain: [
    { provider: "claude", model: "opus", effort: "medium" },
    { provider: "agy", model: "claude-opus-5-5-medium", effort: null },
    { provider: "agy", model: "gemini-4-neon-high", effort: null },
  ],
};

const CHAIN_AGY_CLAUDE_AGY = {
  strategy: "chain",
  fallbackChain: [
    { provider: "agy", model: "claude-opus-5-5-medium", effort: null },
    { provider: "claude", model: "opus", effort: "medium" },
    { provider: "agy", model: "gemini-4-neon-high", effort: null },
  ],
};

const CHAIN_CLAUDE_ONLY = {
  strategy: "chain",
  fallbackChain: [{ provider: "claude", model: "opus", effort: "medium" }],
};

const PROVIDER_STEP = { provider: "commandcode", model: "deepseek/deepseek-v4.1-flash", effort: "max" };
const AGY_LOOKALIKE_STEP = { provider: "openrouter", model: "gemini-4-neon-high", effort: null };
const CHAIN_PROVIDER_FIRST = {
  strategy: "chain",
  fallbackChain: [PROVIDER_STEP, ...CHAIN_CLAUDE_THEN_AGY.fallbackChain.slice(1), CHAIN_CLAUDE_ONLY.fallbackChain[0]],
};

const CHAIN_UNCONFIGURED = {
  strategy: "chain",
  fallbackChain: null,
};

function setup(t, { git = false } = {}) {
  const iso = isolatedEnv();
  t.after(() => iso.cleanup());
  const { env, dirs } = iso;
  const workspace = path.join(dirs.root, "ws");
  const repo = git ? initGitRepo(path.join(workspace, "repo"), { env }) : path.join(workspace, "repo");
  const other = git ? initGitRepo(path.join(workspace, "repo-other"), { env }) : path.join(workspace, "repo-other");
  if (!git) {
    fs.mkdirSync(repo, { recursive: true });
    fs.mkdirSync(other, { recursive: true });
  }
  const plain = path.join(workspace, "plain");
  fs.mkdirSync(plain, { recursive: true });
  const sub = path.join(repo, "packages", "app");
  fs.mkdirSync(sub, { recursive: true });

  const mark = (dir, status, extra = {}) =>
    recordReviewState(dirs.brokerData, dir, { status, reason: null, headSha: headSha(dir, { env }), ...extra });

  const invoke = ({
    toolName = "invoke_subagent",
    args,
    cwd = repo,
    workspacePaths,
    reviewRouting = CHAIN_CLAUDE_THEN_AGY,
    workers,
    hookEnv = env,
  } = {}) => {
    if (reviewRouting !== null) {
      writeOnboardingState(dirs.brokerData, { reviewRouting, ...(workers && { workers }) });
    }
    const payload = { cwd, toolCall: { name: toolName, args } };
    if (workspacePaths !== undefined) payload.workspacePaths = workspacePaths;
    const res = runNode(HOOK, [], {
      input: JSON.stringify(payload),
      env: hookEnv,
      cwd: PLUGIN_ROOT,
      timeoutMs: HOOK_TIMEOUT_MS,
    });
    assert.equal(res.status, 0, `pre-tool-use hook failed: ${res.stderr}`);
    return { out: JSON.parse(res.stdout.trim()), raw: res.stdout, stderr: res.stderr };
  };

  const gate = (opts = {}) => invoke({ toolName: "invoke_subagent", args: { TypeName: "blind-edge-hunter" }, ...opts }).out;
  const swarmGate = (opts = {}) => invoke({ toolName: "swarm", ...opts });

  const noGitEnv = () => {
    const emptyBin = path.join(dirs.root, "no-git-here");
    fs.mkdirSync(emptyBin, { recursive: true });
    const stripped = Object.fromEntries(Object.entries(env).filter(([key]) => key.toUpperCase() !== "PATH"));
    return { ...stripped, PATH: emptyBin };
  };

  const rootOf = (dir) => gitToplevel(dir, { env }).root;

  return { env, dirs, repo, other, plain, sub, mark, invoke, gate, swarmGate, noGitEnv, rootOf };
}

test("agent definitions for blind-edge-hunter and acceptance-auditor declare model: inherit", () => {
  for (const relPath of ["agents/blind-edge-hunter.md", "agents/acceptance-auditor.md"]) {
    const content = fs.readFileSync(path.join(PLUGIN_ROOT, relPath), "utf8");
    assert.match(content, /^model:\s*inherit\s*$/m, `${relPath} must declare model: inherit`);
    assert.doesNotMatch(content, /^model:\s*pro\s*$/m, `${relPath} must not declare model: pro`);
  }
});

test("hooks.json PreToolUse matcher includes run_command, invoke_subagent, and swarm", () => {
  const hooksConfig = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, "hooks.json"), "utf8"));
  const matcher = hooksConfig["ignis-safety-guard"]?.PreToolUse?.[0]?.matcher;
  assert.equal(matcher, "run_command|invoke_subagent|swarm");
});

for (const [role, runner, spellings] of [
  [
    "blind",
    BLIND_RUNNER,
    [
      { TypeName: "blind-edge-hunter" },
      { typeName: "blind-edge-hunter" },
      { TypeName: "", typeName: "blind-edge-hunter" },
      { TypeName: "research", typeName: "blind-edge-hunter" },
      { TypeName: "blind-edge-hunter", typeName: "research" },
      { TypeName: "Blind-Edge-Hunter" },
      { TypeName: "ignis-swarm:blind-edge-hunter" },
      { TypeName: "ignis-swarm/blind-edge-hunter" },
    ],
  ],
  [
    "acceptance",
    ACCEPTANCE_RUNNER,
    [
      { TypeName: "acceptance-auditor" },
      { typeName: "acceptance-auditor" },
      { TypeName: "Acceptance-Auditor" },
      { TypeName: "ignis-swarm:acceptance-auditor" },
      { TypeName: "ignis-swarm/acceptance-auditor" },
    ],
  ],
]) {
  for (const args of spellings) {
    test(`invoke_subagent denies ${role} reviewer spelled ${JSON.stringify(args)} and names its runner`, (t) => {
      const denied = setup(t).gate({ args });
      assert.equal(denied.decision, "deny");
      assert.ok(denied.reason.includes(runner), denied.reason);
    });
  }
}

const CHAIN_SUMMARY = "claude/opus(medium) -> agy/claude-opus-5-5-medium -> agy/gemini-4-neon-high";
const RUN_FROM_FOLDER = "Run a command that has no `--cwd` from the repository folder.";

for (const [name, safe] of [
  ["my repo", true],
  ["a$(touch MARK)b", false],
]) {
  test(`the reviewer denials print a command that is safe to paste for the folder ${name}`, (t) => {
    const { gate, swarmGate, dirs, env, rootOf } = setup(t);
    const cwd = initGitRepo(path.join(dirs.root, name), { env });
    const suffix = (dir) => (safe ? ` --cwd "${dir}"` : "");
    const hint = safe ? [] : [RUN_FROM_FOLDER];
    assert.equal(
      gate({ cwd, args: { TypeName: "acceptance-auditor" } }).reason,
      [
        `Blocked by ignis-swarm: un-routed invoke_subagent for Phase 4 reviewer \`acceptance-auditor\` is disallowed (chain=[${CHAIN_SUMMARY}]).`,
        `Run the Phase 4 reviewer runner instead: node "${ACCEPTANCE_RUNNER}" --plan <plan-path> --base <base-sha> --checks <checks-file>${suffix(cwd)}`,
        ...hint,
      ].join("\n"),
    );
    assert.equal(
      swarmGate({ cwd, args: { action: "add", name: "blind-edge-hunter", model: "gemini-4-neon-high" } }).out.reason,
      [
        `Blocked by ignis-swarm: swarm Phase 4 reviewer \`blind-edge-hunter\` with model "gemini-4-neon-high" is not authorized yet (chain=[${CHAIN_SUMMARY}]).`,
        "Run the Phase 4 runner first for each workspace root:",
        `- node "${BLIND_RUNNER}" --base <base-sha> --execution-context swarm${suffix(rootOf(cwd))}`,
        ...hint,
      ].join("\n"),
    );
  });
}

for (const [label, git, commandLines] of [
  [
    "a fresh review that is not a handoff",
    true,
    [
      "No fresh swarm_handoff authorizes this model at the current HEAD. Run:",
      `- node "${BLIND_RUNNER}" --base <base-sha> --execution-context swarm`,
    ],
  ],
  [
    "no git repository",
    false,
    [
      `No fresh swarm_handoff authorizes this model. Run: node "${BLIND_RUNNER}" --base <base-sha> --execution-context swarm`,
    ],
  ],
]) {
  test(`the swarm denial for an unsafe folder with ${label} says where to run the command`, (t) => {
    const { swarmGate, mark, dirs, env } = setup(t);
    const cwd = path.join(dirs.root, "a$(touch MARK)b");
    if (git) {
      initGitRepo(cwd, { env });
      mark(cwd, "reviewed");
    } else {
      fs.mkdirSync(cwd);
    }
    assert.equal(
      swarmGate({ cwd, args: { action: "add", name: "blind-edge-hunter", model: "gemini-4-neon-high" } }).out.reason,
      [
        `Blocked by ignis-swarm: swarm Phase 4 reviewer \`blind-edge-hunter\` with model "gemini-4-neon-high" is not authorized yet (chain=[${CHAIN_SUMMARY}]).`,
        ...commandLines,
        RUN_FROM_FOLDER,
      ].join("\n"),
    );
  });
}

for (const [label, reviewRouting, checks] of [
  [
    "with a claude step",
    {
      ...CHAIN_CLAUDE_THEN_AGY,
      fallbackChain: [{ provider: "codex", model: null, effort: null }, ...CHAIN_CLAUDE_THEN_AGY.fallbackChain],
    },
    " --checks <checks-file>",
  ],
  [
    "without a claude step",
    {
      strategy: "chain",
      fallbackChain: [
        { provider: "codex", model: null, effort: null },
        { provider: "agy", model: "claude-opus-5-5-medium", effort: null },
      ],
    },
    "",
  ],
]) {
  for (const [role, name, command] of [
    ["acceptance", "acceptance-auditor", `node "${ACCEPTANCE_RUNNER}" --plan <plan-path> --base <base-sha>${checks}`],
    ["blind", "blind-edge-hunter", `node "${BLIND_RUNNER}" --base <base-sha>`],
  ]) {
    const args = { action: "add", name, model: "claude-opus-5-5-medium" };

    test(`the ${role} denials print the right command for a chain ${label}`, (t) => {
      const { gate, swarmGate, mark, repo, plain, rootOf } = setup(t, { git: true });
      const afterFirstLine = ({ reason }) => reason.slice(reason.indexOf("\n") + 1);
      const swarmDenial = (cwd) => afterFirstLine(swarmGate({ args, cwd, reviewRouting }).out);
      const swarmLine = `- ${command} --execution-context swarm --cwd "${rootOf(repo)}"`;

      assert.equal(
        afterFirstLine(gate({ args: { TypeName: name }, reviewRouting })),
        `Run the Phase 4 reviewer runner instead: ${command} --cwd "${repo}"`,
      );
      assert.equal(swarmDenial(repo), `Run the Phase 4 runner first for each workspace root:\n${swarmLine}`);
      assert.equal(
        swarmDenial(plain),
        `No fresh swarm_handoff authorizes this model. Run: ${command} --execution-context swarm --cwd "${plain}"`,
      );
      mark(repo, "reviewed", { role });
      assert.equal(
        swarmDenial(repo),
        `No fresh swarm_handoff authorizes this model at the current HEAD. Run:\n${swarmLine}`,
      );
    });
  }
}

test("the reviewer denial prints <plugin-root> when the plugin path is not safe between quotes", (t) => {
  const { dirs, env, repo } = setup(t);
  const pluginDir = path.join(dirs.root, "plugin$(touch MARK)x");
  for (const entry of ["hooks", "scripts"]) {
    fs.cpSync(path.join(PLUGIN_ROOT, entry), path.join(pluginDir, entry), { recursive: true });
  }
  const launcher = path.join(dirs.root, "launch-hook.mjs");
  const hookUrl = pathToFileURL(path.join(pluginDir, "hooks", "pre-tool-use.mjs")).href;
  fs.writeFileSync(launcher, `await import(${JSON.stringify(hookUrl)});\n`);
  for (const [TypeName, script] of [
    ["blind-edge-hunter", "run-blind-review.mjs"],
    ["acceptance-auditor", "run-acceptance-review.mjs"],
  ]) {
    const res = runNode(launcher, [], {
      input: JSON.stringify({ cwd: repo, toolCall: { name: "invoke_subagent", args: { TypeName } } }),
      env,
      cwd: dirs.root,
      timeoutMs: HOOK_TIMEOUT_MS,
    });
    assert.equal(res.status, 0, res.stderr);
    const { reason } = JSON.parse(res.stdout);
    assert.ok(reason.includes(`node "<plugin-root>/scripts/${script}" `), reason);
    assert.equal(reason.includes("touch MARK"), false, reason);
  }
});

for (const [label, reviewRouting] of [
  ["chain", CHAIN_CLAUDE_THEN_AGY],
  ["leading agy chain", CHAIN_AGY_CLAUDE_AGY],
  ["unconfigured", CHAIN_UNCONFIGURED],
  ["legacy antigravity_gemini_only", { strategy: "antigravity_gemini_only", headlessBackend: null, headlessModel: null, effort: "high" }],
]) {
  for (const args of [
    { TypeName: "blind-edge-hunter", Model: "pro" },
    { TypeName: "blind-edge-hunter", model: "google:pro" },
    { TypeName: "acceptance-auditor", Model: "pro" },
    { TypeName: "acceptance-auditor", model: "gemini-hydrogen" },
  ]) {
    test(`invoke_subagent unconditionally denies disallowed model ${JSON.stringify(args)} under ${label}`, (t) => {
      const denied = setup(t).gate({ args, reviewRouting });
      assert.equal(denied.decision, "deny");
      assert.ok(denied.reason.includes(`model "${args.Model ?? args.model}" is refused`), denied.reason);
    });
  }
}

test("invoke_subagent allows unrelated subagent research even with Model: pro", (t) => {
  const { invoke } = setup(t);
  const res = invoke({ args: { TypeName: "research", Model: "pro" } });
  assert.equal(res.raw, NO_OPINION_STDOUT);
  assert.equal(res.stderr, "");
});

test("invoke_subagent for reviewer under unconfigured reviewRouting points to /ignis-onboarding", (t) => {
  const denied = setup(t).gate({ args: { TypeName: "blind-edge-hunter" }, reviewRouting: CHAIN_UNCONFIGURED });
  assert.equal(denied.decision, "deny");
  assert.match(denied.reason, /\/ignis-onboarding/);
});

const UNREADABLE_ARGS = [
  null,
  "blind-edge-hunter",
  ["blind-edge-hunter"],
  {},
  { Prompt: "review this" },
  { TypeName: 7 },
  { typeName: null },
  { TypeName: "" },
  { TypeName: "   " },
  { TypeName: "", typeName: "  " },
];

for (const args of UNREADABLE_ARGS) {
  for (const [label, reviewRouting] of [
    ["chain", CHAIN_CLAUDE_THEN_AGY],
    ["unconfigured", CHAIN_UNCONFIGURED],
  ]) {
    test(`unreadable subagent payload ${JSON.stringify(args)} fails closed under ${label}`, (t) => {
      const denied = setup(t).gate({ args, reviewRouting });
      assert.equal(denied.decision, "deny");
      assert.ok(denied.reason.includes(UNREADABLE_TYPE), denied.reason);
    });
  }
}

test("blank TypeName next to readable non-reviewer typeName is allowed", (t) => {
  const { invoke } = setup(t);
  const res = invoke({ args: { TypeName: "", typeName: "research" } });
  assert.equal(res.raw, NO_OPINION_STDOUT);
  assert.equal(res.stderr, "");
});

for (const action of ["status", "models", "kill", "title"]) {
  test(`swarm action=${action} is never blocked even on a reviewer name`, (t) => {
    const { swarmGate } = setup(t);
    const res = swarmGate({ args: { action, name: "blind-edge-hunter" } });
    assert.equal(res.raw, NO_OPINION_STDOUT);
    assert.equal(res.stderr, "");
  });
}

for (const args of [
  { action: "add", name: "worker-auth", model: "pro" },
  { action: "model", model: "pro" },
  { action: "model", name: "worker-auth" },
]) {
  test(`swarm ignores non-reviewer worker ${JSON.stringify(args)} with exact allow and empty stderr`, (t) => {
    const { swarmGate } = setup(t);
    const res = swarmGate({ args });
    assert.equal(res.raw, NO_OPINION_STDOUT);
    assert.equal(res.stderr, "");
  });
}

const REVIEWER_SWARM_NAMES = [
  ["blind", "blind-edge-hunter", BLIND_RUNNER],
  ["blind", "blind-edge-hunter-opus-medium", BLIND_RUNNER],
  ["blind", "ignis-swarm:blind-edge-hunter", BLIND_RUNNER],
  ["blind", "ignis-swarm/blind-reviewer_1", BLIND_RUNNER],
  ["acceptance", "acceptance-auditor", ACCEPTANCE_RUNNER],
  ["acceptance", "acceptance-auditor-retry-2", ACCEPTANCE_RUNNER],
  ["acceptance", "ignis-swarm:acceptance-reviewer-1", ACCEPTANCE_RUNNER],
];

for (const action of ["add", "model"]) {
  for (const [, name] of REVIEWER_SWARM_NAMES) {
    for (const badModel of [undefined, "", "   ", "pro", "google:pro", "gemini-hydrogen", "gemini-pro-orchestrator"]) {
      test(`swarm ${action} denies ${name} with model=${JSON.stringify(badModel)}`, (t) => {
        const { swarmGate } = setup(t);
        const args = badModel === undefined ? { action, name } : { action, name, model: badModel };
        const { out } = swarmGate({ args, reviewRouting: CHAIN_AGY_CLAUDE_AGY });
        assert.equal(out.decision, "deny");
      });
    }
  }
}

const withoutAt = ({ raw }) => raw.replaceAll("@", "");

for (const [, name] of [...REVIEWER_SWARM_NAMES, ["blind", "Blind-Edge-Hunter-2"]]) {
  test(`swarm decides on @${name} as on ${name}`, (t) => {
    const { swarmGate } = setup(t);
    for (const rest of [
      { action: "add" },
      { action: "add", model: "pro" },
      { action: "add", model: "gemini-4-neon-high" },
      { action: "add", model: "claude-opus-5-5-medium" },
      { action: "add", model: "claude-opus-5-5-medium", fork: true },
      { action: "model", model: "pro" },
      { action: "model", model: "gemini-4-neon-high" },
    ]) {
      const decide = (spelled) => swarmGate({ args: { ...rest, name: spelled }, reviewRouting: CHAIN_AGY_CLAUDE_AGY });
      const plain = decide(name);
      assert.equal(withoutAt(decide(`@${name}`)), plain.raw, JSON.stringify(rest));
      if (rest.model === "pro") assert.equal(plain.out.decision, "deny");
    }
  });
}

for (const name of ["blind-edge-hunter", "acceptance-auditor", "ignis-swarm:blind-edge-hunter", "ignis-swarm/acceptance-auditor", "blind-edge-hunter-2"]) {
  test(`invoke_subagent decides on @${name} as on ${name}`, (t) => {
    const { invoke } = setup(t);
    for (const rest of [{}, { Model: "pro" }]) {
      const decide = (TypeName) => invoke({ args: { ...rest, TypeName } }).raw;
      assert.equal(decide(`@${name}`), decide(name), JSON.stringify(rest));
    }
  });
}

test("a name with an at sign that is no reviewer keeps its decision", (t) => {
  const { invoke, swarmGate } = setup(t);
  for (const name of ["@explorer", "@verifier-2", "x@blind-edge-hunter"]) {
    assert.equal(invoke({ args: { TypeName: name, Model: "pro" } }).raw, NO_OPINION_STDOUT, name);
    assert.equal(swarmGate({ args: { action: "add", name, model: "gemini-4-neon-high" } }).raw, NO_OPINION_STDOUT, name);
  }
  for (const name of ["@explorer", "x@blind-edge-hunter"]) {
    assert.equal(swarmGate({ args: { action: "add", name, model: "pro" } }).raw, NO_OPINION_STDOUT, name);
  }
  const { out } = swarmGate({ args: { action: "add", name: "@verifier-2", model: "pro" } });
  assert.match(out.reason, /"@verifier-2" is the name of a verifier or reviewer/);
});

test("swarm denies reviewer under unconfigured reviewRouting pointing to /ignis-onboarding", (t) => {
  const { swarmGate } = setup(t);
  const { out } = swarmGate({
    args: { action: "add", name: "blind-edge-hunter", model: "claude-opus-5-5-medium" },
    reviewRouting: CHAIN_UNCONFIGURED,
  });
  assert.equal(out.decision, "deny");
  assert.match(out.reason, /\/ignis-onboarding/);
});

for (const [fallbackChain, summary] of [
  [CHAIN_CLAUDE_ONLY.fallbackChain, "claude/opus(medium)"],
  [[{ provider: "codex", model: null, effort: null }], "codex"],
  [[PROVIDER_STEP], "commandcode/deepseek/deepseek-v4.1-flash(max)"],
  [[AGY_LOOKALIKE_STEP, ...CHAIN_CLAUDE_ONLY.fallbackChain], "openrouter/gemini-4-neon-high -> claude/opus(medium)"],
]) {
  test(`swarm denies a reviewer under the chain ${summary}, which has no agy step`, (t) => {
    const { swarmGate, mark, repo } = setup(t, { git: true });
    mark(repo, "swarm_handoff", { allowedSwarmModels: ["gemini-4-neon-high"] });
    const { out } = swarmGate({
      args: { action: "add", name: "blind-edge-hunter", model: "gemini-4-neon-high" },
      reviewRouting: { strategy: "chain", fallbackChain },
    });
    assert.deepEqual(out, {
      decision: "deny",
      reason: `Blocked by ignis-swarm: reviewRouting chain=[${summary}] has no agy step, and only agy steps can run as swarm reviewers; swarm reviewer workers are disallowed (report BLOCKED if the runner fails).`,
    });
  });
}

test("a handoff never authorizes a model that only a provider step of the chain has", (t) => {
  const { swarmGate, mark, repo } = setup(t, { git: true });
  const [, claudeOnAgy, geminiOnAgy] = CHAIN_CLAUDE_THEN_AGY.fallbackChain;
  const decide = (model, fallbackChain) =>
    swarmGate({
      args: { action: "add", name: "blind-edge-hunter", model },
      reviewRouting: { strategy: "chain", fallbackChain },
    }).out;
  mark(repo, "swarm_handoff", { allowedSwarmModels: [claudeOnAgy.model, geminiOnAgy.model] });

  const denied = decide(geminiOnAgy.model, [AGY_LOOKALIKE_STEP, claudeOnAgy]);
  assert.equal(denied.decision, "deny");
  assert.ok(
    denied.reason.endsWith(`Authorized swarm handoff models for this HEAD: ${claudeOnAgy.model}.`),
    denied.reason,
  );
  assert.equal(decide(claudeOnAgy.model, [AGY_LOOKALIKE_STEP, claudeOnAgy]).decision, "allow");
  assert.equal(decide(geminiOnAgy.model, [AGY_LOOKALIKE_STEP, geminiOnAgy]).decision, "allow");
});

test("a leading provider step authorizes no reviewer, and a leading agy step does it for the same model", (t) => {
  const { swarmGate } = setup(t, { git: true });
  const agyStep = { provider: "agy", model: AGY_LOOKALIKE_STEP.model, effort: null };
  const decide = (fallbackChain) =>
    swarmGate({
      args: { action: "add", name: "blind-edge-hunter", model: AGY_LOOKALIKE_STEP.model },
      reviewRouting: { strategy: "chain", fallbackChain },
    }).out.decision;
  assert.equal(decide([AGY_LOOKALIKE_STEP, agyStep]), "deny");
  assert.equal(decide([agyStep, AGY_LOOKALIKE_STEP]), "allow");
});

for (const [role, name, runner] of [
  ["blind", "blind-edge-hunter-opus-medium", BLIND_RUNNER],
  ["acceptance", "acceptance-auditor-retry-2", ACCEPTANCE_RUNNER],
]) {
  test(`swarm denies ${name} under [claude, agy(opus-medium), agy(neon-high)] without swarm_handoff and names --execution-context swarm`, (t) => {
    const { swarmGate, repo, rootOf } = setup(t, { git: true });
    const { out } = swarmGate({
      args: { action: "add", name, model: "claude-opus-5-5-medium" },
      reviewRouting: CHAIN_CLAUDE_THEN_AGY,
    });
    assert.equal(out.decision, "deny");
    assert.ok(out.reason.includes(runner), out.reason);
    assert.ok(out.reason.includes("--execution-context swarm"), out.reason);
    assert.ok(out.reason.includes(rootOf(repo)), out.reason);
  });

  test(`swarm allows ${name} for either authorized model with fresh swarm_handoff and denies unauthorized model`, (t) => {
    const { swarmGate, mark, repo } = setup(t, { git: true });
    mark(repo, "swarm_handoff", {
      role,
      allowedSwarmModels: ["claude-opus-5-5-medium", "gemini-4-neon-high"],
    });
    for (const model of ["claude-opus-5-5-medium", "gemini-4-neon-high"]) {
      const res = swarmGate({
        args: { action: "add", name, model },
        reviewRouting: CHAIN_CLAUDE_THEN_AGY,
      });
      assert.equal(res.raw, NO_OPINION_STDOUT);
      assert.equal(res.stderr, "");
    }
    const denied = swarmGate({
      args: { action: "model", name, model: "claude-sonnet-4-6" },
      reviewRouting: CHAIN_CLAUDE_THEN_AGY,
    }).out;
    assert.equal(denied.decision, "deny");
    assert.ok(denied.reason.includes("claude-opus-5-5-medium"), denied.reason);
    assert.ok(denied.reason.includes("gemini-4-neon-high"), denied.reason);
  });
}

test("swarm_handoff for blind does not authorize acceptance-auditor", (t) => {
  const { swarmGate, mark, repo } = setup(t, { git: true });
  mark(repo, "swarm_handoff", {
    role: "blind",
    allowedSwarmModels: ["claude-opus-5-5-medium"],
  });
  const denied = swarmGate({
    args: { action: "add", name: "acceptance-auditor", model: "claude-opus-5-5-medium" },
    reviewRouting: CHAIN_CLAUDE_THEN_AGY,
  }).out;
  assert.equal(denied.decision, "deny");
  assert.ok(denied.reason.includes(ACCEPTANCE_RUNNER), denied.reason);
});

test("[agy(opus-medium), claude, agy(neon-high)] allows opus-medium immediately and denies neon-high until swarm_handoff", (t) => {
  const { swarmGate, mark, repo } = setup(t, { git: true });
  const allowedImmediate = swarmGate({
    args: { action: "add", name: "ignis-swarm:blind-edge-hunter", model: "claude-opus-5-5-medium" },
    reviewRouting: CHAIN_AGY_CLAUDE_AGY,
  });
  assert.equal(allowedImmediate.raw, NO_OPINION_STDOUT);
  assert.equal(allowedImmediate.stderr, "");

  const deniedBeforeHandoff = swarmGate({
    args: { action: "model", name: "ignis-swarm:blind-edge-hunter", model: "gemini-4-neon-high" },
    reviewRouting: CHAIN_AGY_CLAUDE_AGY,
  }).out;
  assert.equal(deniedBeforeHandoff.decision, "deny");
  assert.ok(deniedBeforeHandoff.reason.includes("--execution-context swarm"), deniedBeforeHandoff.reason);

  mark(repo, "swarm_handoff", {
    role: "blind",
    allowedSwarmModels: ["gemini-4-neon-high"],
  });
  const allowedAfterHandoff = swarmGate({
    args: { action: "model", name: "ignis-swarm:blind-edge-hunter", model: "gemini-4-neon-high" },
    reviewRouting: CHAIN_AGY_CLAUDE_AGY,
  });
  assert.equal(allowedAfterHandoff.raw, NO_OPINION_STDOUT);
});

test("swarm_handoff expires after TTL and invalidates when HEAD moves", (t) => {
  const { swarmGate, mark, repo, env } = setup(t, { git: true });
  mark(repo, "swarm_handoff", {
    role: "blind",
    allowedSwarmModels: ["claude-opus-5-5-medium"],
    nowMs: Date.now() - REVIEW_STATE_TTL_MS - 60_000,
  });
  assert.equal(
    swarmGate({ args: { action: "add", name: "blind-edge-hunter", model: "claude-opus-5-5-medium" } }).out.decision,
    "deny",
  );

  mark(repo, "swarm_handoff", {
    role: "blind",
    allowedSwarmModels: ["claude-opus-5-5-medium"],
  });
  assert.equal(
    swarmGate({ args: { action: "add", name: "blind-edge-hunter", model: "claude-opus-5-5-medium" } }).out.decision,
    "allow",
  );
  runGit(repo, ["commit", "--allow-empty", "-m", "moved"], { env });
  assert.equal(
    swarmGate({ args: { action: "add", name: "blind-edge-hunter", model: "claude-opus-5-5-medium" } }).out.decision,
    "deny",
  );
});

const LEGACY = { fallbackChain: null, headlessBackend: null, headlessModel: null, effort: "high" };
const STEPS_WITHOUT_EFFORT = [{ provider: "claude" }, { provider: "agy", model: "gemini-4-neon-high" }];
const CHAIN_CODEX_THEN_AGY = {
  strategy: "chain",
  fallbackChain: [
    { provider: "codex", model: null, effort: null },
    { provider: "agy", model: "gemini-4-neon-high", effort: null },
  ],
};

const NO_REVIEW_PROGRAMS = {
  ...Object.fromEntries(PROVIDER_KEY_NAMES.map((name) => [name, ""])),
  ...Object.fromEntries(
    ["CLAUDE", "CODEX", "AGY"].map((name) => [`IGNIS_${name}_CMD`, "ignis-nonexistent-binary-xyz-9999"]),
  ),
};

function reviewerRunner({ dirs, env, repo }, runner) {
  runGit(repo, ["tag", "base-ref"], { env });
  fs.writeFileSync(path.join(repo, "feature.txt"), "feature\n");
  runGit(repo, ["add", "feature.txt"], { env });
  runGit(repo, ["commit", "-m", "feature"], { env });
  return (reviewRouting, base = "base-ref", cwd = repo) => {
    writeOnboardingState(dirs.brokerData, { reviewRouting });
    const res = runNode(runner, ["--base", base, "--cwd", cwd, "--execution-context", "swarm", "--json"], {
      env: { ...env, ...NO_REVIEW_PROGRAMS },
      cwd: PLUGIN_ROOT,
      timeoutMs: HOOK_TIMEOUT_MS,
    });
    assert.equal(res.status, 0, res.stderr);
    return JSON.parse(res.stdout);
  };
}

for (const [name, runner] of [
  ["blind-edge-hunter", BLIND_RUNNER],
  ["acceptance-auditor", ACCEPTANCE_RUNNER],
]) {
  const args = { action: "add", name, model: "gemini-4-neon-high" };

  for (const [label, reviewRouting] of [
    ["chain", CHAIN_CLAUDE_THEN_AGY],
    ["chain with a provider step first", CHAIN_PROVIDER_FIRST],
    ["chain without efforts", { strategy: "chain", fallbackChain: STEPS_WITHOUT_EFFORT }],
    ["headless_always without a chain", { ...LEGACY, strategy: "headless_always", headlessBackend: "claude" }],
    ["headless_always with a chain", { ...LEGACY, strategy: "headless_always", fallbackChain: STEPS_WITHOUT_EFFORT }],
    ["antigravity_first without a chain", { ...LEGACY, strategy: "antigravity_first", headlessBackend: "claude" }],
    ["antigravity_first with a chain", { ...LEGACY, strategy: "antigravity_first", fallbackChain: STEPS_WITHOUT_EFFORT }],
    ["antigravity_gemini_only without a chain", { ...LEGACY, strategy: "antigravity_gemini_only" }],
    ["antigravity_gemini_only with a chain", { ...LEGACY, strategy: "antigravity_gemini_only", fallbackChain: STEPS_WITHOUT_EFFORT }],
  ]) {
    test(`the gate accepts the ${name} handoff that the runner records under ${label}`, (t) => {
      const fixture = setup(t, { git: true });
      const out = reviewerRunner(fixture, runner)(reviewRouting);
      assert.equal(out.swarmHandoff, true);
      assert.equal(out.stateError, undefined);
      assert.equal(fixture.swarmGate({ args, reviewRouting }).raw, NO_OPINION_STDOUT);
    });
  }

  test(`the gate denies the ${name} handoff after the review chain changes`, (t) => {
    const fixture = setup(t, { git: true });
    const { swarmGate, repo, rootOf } = fixture;
    assert.equal(reviewerRunner(fixture, runner)(CHAIN_CLAUDE_THEN_AGY).swarmHandoff, true);
    assert.equal(swarmGate({ args }).raw, NO_OPINION_STDOUT);

    const { out } = swarmGate({ args, reviewRouting: CHAIN_CODEX_THEN_AGY });
    assert.equal(out.decision, "deny");
    assert.ok(out.reason.includes("Run the Phase 4 runner first for each workspace root:"), out.reason);
    assert.ok(out.reason.includes(`node "${runner}"`), out.reason);
    assert.ok(out.reason.includes(rootOf(repo)), out.reason);
  });

  test(`an empty diff revokes the earlier ${name} handoff`, (t) => {
    const fixture = setup(t, { git: true });
    const runReview = reviewerRunner(fixture, runner);
    runReview(CHAIN_CLAUDE_THEN_AGY);
    assert.equal(fixture.swarmGate({ args }).raw, NO_OPINION_STDOUT);

    assert.equal(runReview(CHAIN_CLAUDE_THEN_AGY, "HEAD").blocked, true);
    const { out } = fixture.swarmGate({ args });
    assert.equal(out.decision, "deny");
    assert.ok(out.reason.includes("No fresh swarm_handoff authorizes this model at the current HEAD"), out.reason);
  });

  test(`a second workspace root with an empty diff keeps the ${name} handoff of the first, and two empty roots deny`, (t) => {
    const fixture = setup(t, { git: true });
    const { swarmGate, repo, other } = fixture;
    const workspacePaths = [repo, other];
    const runReview = reviewerRunner(fixture, runner);
    assert.equal(runReview(CHAIN_CLAUDE_THEN_AGY).swarmHandoff, true);
    assert.equal(runReview(CHAIN_CLAUDE_THEN_AGY, "HEAD", other).blocked, true);
    assert.equal(swarmGate({ args, workspacePaths }).raw, NO_OPINION_STDOUT);

    assert.equal(runReview(CHAIN_CLAUDE_THEN_AGY, "HEAD").blocked, true);
    const { out } = swarmGate({ args, workspacePaths });
    assert.equal(out.decision, "deny");
    assert.ok(out.reason.includes("No fresh swarm_handoff authorizes this model at the current HEAD"), out.reason);
  });
}

test("a handoff of an old chain in one of two workspace roots denies and lists only that root", (t) => {
  const { swarmGate, mark, repo, other, rootOf } = setup(t, { git: true });
  const handoff = (steps) => ({
    allowedSwarmModels: ["gemini-4-neon-high"],
    startIndex: 0,
    nextResumeIndex: null,
    chainHash: reviewChainHash(steps),
  });
  mark(repo, "swarm_handoff", handoff(CHAIN_CLAUDE_THEN_AGY.fallbackChain));
  mark(other, "swarm_handoff", handoff(CHAIN_CODEX_THEN_AGY.fallbackChain));
  const { out } = swarmGate({
    args: { action: "add", name: "blind-edge-hunter", model: "gemini-4-neon-high" },
    workspacePaths: [repo, other],
  });
  assert.equal(out.decision, "deny");
  assert.ok(out.reason.includes(`--cwd "${rootOf(other)}"`), out.reason);
  assert.equal(out.reason.includes(`--cwd "${rootOf(repo)}"`), false, out.reason);
});

test("swarm_handoff checks multi-workspace roots, ignores GIT_DIR in env, and denies on git error or missing workspace", (t) => {
  const { swarmGate, mark, repo, other, sub, env, noGitEnv } = setup(t, { git: true });
  mark(repo, "swarm_handoff", { role: "blind", allowedSwarmModels: ["claude-opus-5-5-medium"] });

  assert.equal(
    swarmGate({
      args: { action: "add", name: "blind-edge-hunter", model: "claude-opus-5-5-medium" },
      cwd: repo,
      workspacePaths: [repo, other],
    }).out.decision,
    "deny",
  );

  mark(other, "swarm_handoff", { role: "blind", allowedSwarmModels: ["claude-opus-5-5-medium"] });
  assert.equal(
    swarmGate({
      args: { action: "add", name: "blind-edge-hunter", model: "claude-opus-5-5-medium" },
      cwd: sub,
      workspacePaths: [repo, other],
      hookEnv: { ...env, GIT_DIR: path.join(other, ".git") },
    }).out.decision,
    "allow",
  );

  const noGitDenied = swarmGate({
    args: { action: "add", name: "blind-edge-hunter", model: "claude-opus-5-5-medium" },
    hookEnv: noGitEnv(),
  }).out;
  assert.equal(noGitDenied.decision, "deny");
  assert.match(noGitDenied.reason, /ENOENT/);

  const noWsDenied = swarmGate({
    args: { action: "add", name: "blind-edge-hunter", model: "claude-opus-5-5-medium" },
    cwd: "",
    workspacePaths: [""],
  }).out;
  assert.equal(noWsDenied.decision, "deny");
  assert.match(noWsDenied.reason, /no workspace supplied/);
});

const REVIEWER_CALLS = [
  ["swarm add of a blind reviewer", "swarm", { action: "add", name: "blind-edge-hunter", model: "gemini-4-neon-high" }],
  ["swarm model switch of a blind reviewer", "swarm", { action: "model", name: "blind-reviewer-1", model: "gemini-4-neon-high" }],
  ["swarm add of an acceptance reviewer", "swarm", { action: "add", name: "acceptance-auditor", model: "gemini-4-neon-high" }],
  ["swarm model switch of an acceptance reviewer", "swarm", { action: "model", name: "acceptance-reviewer", model: "gemini-4-neon-high" }],
  ["invoke_subagent of a blind reviewer", "invoke_subagent", { TypeName: "blind-edge-hunter" }],
  ["invoke_subagent of an acceptance reviewer", "invoke_subagent", { TypeName: "acceptance-auditor" }],
];

const UNREADABLE_ONBOARDING = [
  ["invalid JSON", "s3cret-marker {not json"],
  ["an empty file", ""],
  ["a rejected value", JSON.stringify({ tracker: { kind: "s3cret-marker" } })],
];

function writeRawOnboarding(dirs, text) {
  fs.mkdirSync(dirs.brokerData, { recursive: true });
  fs.writeFileSync(path.join(dirs.brokerData, "onboarding.json"), text);
}

for (const [label, toolName, args] of REVIEWER_CALLS) {
  for (const [fileLabel, text] of UNREADABLE_ONBOARDING) {
    test(`${label} is denied when onboarding.json holds ${fileLabel}`, (t) => {
      const { invoke, dirs } = setup(t);
      writeRawOnboarding(dirs, text);
      const { out } = invoke({ toolName, args, reviewRouting: null });
      assert.equal(out.decision, "deny");
      assert.match(out.reason, /onboarding\.json is unreadable/);
      assert.match(out.reason, /\/ignis-onboarding/);
      assert.doesNotMatch(out.reason, /s3cret-marker|not json/);
    });
  }
}

for (const [toolName, args] of [
  ["swarm", { action: "add", name: "worker-auth", model: "pro" }],
  ["invoke_subagent", { TypeName: "research" }],
]) {
  test(`an unreadable onboarding.json does not affect the non-reviewer ${toolName} call ${JSON.stringify(args)}`, (t) => {
    const { invoke, dirs } = setup(t);
    writeRawOnboarding(dirs, "{not json");
    assert.equal(invoke({ toolName, args, reviewRouting: null }).raw, NO_OPINION_STDOUT);
  });
}

test("without onboarding.json the default chain still applies", (t) => {
  const { invoke, dirs } = setup(t);
  const added = invoke({
    toolName: "swarm",
    args: { action: "add", name: "blind-edge-hunter", model: "gemini-4-neon-high" },
    reviewRouting: null,
  });
  assert.equal(added.raw, NO_OPINION_STDOUT);
  const invoked = invoke({ args: { TypeName: "blind-edge-hunter" }, reviewRouting: null }).out;
  assert.equal(invoked.decision, "deny");
  assert.ok(invoked.reason.includes("chain=[agy/gemini-4-neon-high]"), invoked.reason);
  assert.equal(fs.existsSync(path.join(dirs.brokerData, "onboarding.json")), false);
});

for (const name of ["blind-edge-hunter", "ignis-swarm:acceptance-auditor"]) {
  for (const fork of ["coordinator", " worker-auth ", true]) {
    test(`swarm add denies ${name} with fork=${JSON.stringify(fork)}`, (t) => {
      const { out } = setup(t).swarmGate({
        args: { action: "add", name, model: "claude-opus-5-5-medium", fork },
        reviewRouting: CHAIN_AGY_CLAUDE_AGY,
      });
      assert.equal(out.decision, "deny");
      assert.match(out.reason, /must start without the coordinator's conversation/);
    });
  }
  for (const fork of ["", "  ", null, false]) {
    test(`swarm add of ${name} is unchanged by the empty fork=${JSON.stringify(fork)}`, (t) => {
      const res = setup(t).swarmGate({
        args: { action: "add", name, model: "claude-opus-5-5-medium", fork },
        reviewRouting: CHAIN_AGY_CLAUDE_AGY,
      });
      assert.equal(res.raw, NO_OPINION_STDOUT);
    });
  }
}

for (const name of ["all", "ALL", "  All ", "@all", " @ALL "]) {
  for (const model of ["pro", "gemini-hydrogen", "gemini-3-flash"]) {
    test(`swarm model denies name=${JSON.stringify(name)} with the refused model ${model}`, (t) => {
      const { out } = setup(t).swarmGate({ args: { action: "model", name, model } });
      assert.equal(out.decision, "deny");
      assert.match(out.reason, /one by one/);
    });
  }
  test(`swarm model has no opinion on name=${JSON.stringify(name)} with an allowed model`, (t) => {
    const res = setup(t).swarmGate({ args: { action: "model", name, model: "gemini-4-neon-high" } });
    assert.equal(res.raw, NO_OPINION_STDOUT);
  });
}

for (const args of [
  { action: "add", name: "worker-auth", model: "pro", fork: "coordinator" },
  { action: "add", name: "all", model: "pro" },
  { action: "model", name: "worker-all", model: "pro" },
  { action: "model", name: "allison", model: "pro" },
  { action: "model", name: "@allison", model: "pro" },
  { action: "model", name: "x@all", model: "pro" },
  { action: "add", name: "@all", model: "pro" },
]) {
  test(`swarm still has no opinion on the ordinary worker call ${JSON.stringify(args)}`, (t) => {
    assert.equal(setup(t).swarmGate({ args }).raw, NO_OPINION_STDOUT);
  });
}

for (const [toolName, args] of [
  ["swarm", { action: "add", name: "blind-edge-hunter", model: "gemini-3-flash" }],
  ["swarm", { action: "add", name: "blind-edge-hunter" }],
  ["swarm", { action: "model", name: "all", model: "gemini-3-flash" }],
  ["invoke_subagent", { TypeName: "acceptance-auditor", Model: "gemini-3-flash" }],
]) {
  test(`the ${toolName} model denial for ${JSON.stringify(args)} names the accepted families and not Hydrogen`, (t) => {
    const { out } = setup(t).invoke({ toolName, args });
    assert.equal(out.decision, "deny");
    assert.match(out.reason, /Phase 4 review accepts Gemini Neon or Carbon, or another family/);
    assert.doesNotMatch(out.reason, /Hydrogen/i);
  });
}

const VERIFIER_NAMES = [
  "verifier",
  "verifier-2",
  "rev-1",
  "reviewer",
  "reviewer-t2",
  "slice-reviewer",
  "slice-reviewer-1",
  "doc-auditor",
  "infra-reviewer-2",
  "review-hardening-slice",
  "review-secops-1",
  " @Verifier ",
  "ignis-swarm:slice-reviewer",
  "@ignis-swarm/doc_auditor.w10",
  "slice-reviewer-t2-1",
  "verifier-css",
  "reviewer-css",
  "auditor-css",
  "css-verifier",
];
const OTHER_WORKER_NAMES = [
  "impl-3",
  "worker-t1-2",
  "worker-w1-reviews",
  "worker-audit-fixes",
  "worker-css-audit",
  "impl-review-chain",
  "fix-adapters",
  "blind-runner",
  "docs-skills-worker",
  "w3-backend-ema",
  "w3",
  "code-review",
  "worker-security-auditor",
  "worker-fix-blind-reviewer",
  "@Worker-verifier-2",
  "impl-form-reviewer-2",
  "monitor",
];
const swarmDecision = (args) => evaluateSwarm({ toolCall: { name: "swarm", args } });

function assertNamesDefaultModels(reason) {
  const { coding, mechanical, verifier, fallback } = DEFAULT_WORKER_MODELS;
  assert.ok(reason.includes(`"${coding}" for coding`), reason);
  assert.ok(reason.includes(`"${mechanical}" for mechanical work`), reason);
  assert.ok(reason.includes(`"${verifier}" to verify or review`), reason);
  assert.ok(reason.includes(`without Helium, use "${fallback}"`), reason);
}

for (const args of [
  { name: "impl-3" },
  { name: "impl-3", model: "" },
  { name: "impl-3", model: "   " },
  { name: "impl-3", model: null },
  { name: "impl-3", model: 7 },
  { name: "impl-3", model: "inherit" },
  { name: "impl-3", model: " Inherit " },
  { name: "impl-3", fork: "" },
  { name: "verifier" },
  { name: "all" },
  { name: "monitor-ui" },
  {},
]) {
  test(`swarm add without a model is denied and names the default models: ${JSON.stringify(args)}`, (t) => {
    const { out } = setup(t).swarmGate({ args: { action: "add", ...args } });
    assert.equal(out.decision, "deny");
    assertNamesDefaultModels(out.reason);
    assert.doesNotMatch(out.reason, /fork/);
  });
}

for (const fork of [true, "coordinator"]) {
  test(`swarm add without a model and with fork=${JSON.stringify(fork)} is denied and asks for the coordinator's model`, (t) => {
    const { out } = setup(t).swarmGate({ args: { action: "add", name: "impl-3", fork } });
    assert.equal(out.decision, "deny");
    assertNamesDefaultModels(out.reason);
    assert.match(out.reason, /`fork`.*coordinator's model/);
  });
}

for (const name of ["monitor", "@monitor", " Monitor ", "@MONITOR"]) {
  test(`swarm add of ${JSON.stringify(name)} without a model is allowed`, (t) => {
    assert.equal(setup(t).swarmGate({ args: { action: "add", name } }).raw, NO_OPINION_STDOUT);
  });
}

for (const name of OTHER_WORKER_NAMES) {
  test(`swarm respects any explicit model on the worker ${name}`, () => {
    for (const action of ["add", "model"]) {
      for (const model of ["gemini-helium-medium", "gemini-4-hydrogen-low", "pro", "gemini-4-neon-high"]) {
        assert.equal(swarmDecision({ action, name, model }), null, `${action} ${model}`);
      }
    }
  });
}

for (const name of VERIFIER_NAMES) {
  for (const action of ["add", "model"]) {
    test(`swarm ${action} of the verifier or reviewer ${JSON.stringify(name)} refuses Helium, Hydrogen and the bare aliases`, () => {
      for (const model of ["gemini-helium-medium", "gemini-4-hydrogen-low", "pro", "flash"]) {
        const out = swarmDecision({ action, name, model });
        assert.equal(out?.decision, "deny", model);
        assert.ok(out.reason.includes(`"${model}"`), out.reason);
        assert.ok(out.reason.includes(`"${DEFAULT_WORKER_MODELS.verifier}"`), out.reason);
      }
      for (const model of ["gemini-4-neon-medium", "claude-opus-5-5-medium"]) {
        assert.equal(swarmDecision({ action, name, model }), null, model);
      }
    });
  }

  test(`swarm model of ${JSON.stringify(name)} without a model is allowed`, () => {
    assert.equal(swarmDecision({ action: "model", name }), null);
  });
}

test("a verifier forked with a refused model is told to start without fork", () => {
  const args = { action: "add", name: "verifier-1", model: "gemini-helium-medium" };
  for (const model of [args.model, undefined]) {
    const { reason } = swarmDecision({ ...args, model, fork: "coordinator" });
    assert.match(reason, /Add it again without `fork`\.$/);
    assert.doesNotMatch(reason, /coordinator's model/);
    assert.doesNotMatch(swarmDecision({ ...args, model }).reason, /fork/);
  }
});

test("the refusal of a verifier model says that the name decides", () => {
  const { reason } = swarmDecision({ action: "add", name: "review-form", model: "gemini-helium-medium" });
  assert.match(reason, /"review-form" is the name of a verifier or reviewer/);
  assert.match(reason, /start its name with `worker-`/);
});

test("swarm add of a verifier with Helium is denied through the hook", (t) => {
  const { out } = setup(t).swarmGate({ args: { action: "add", name: "verifier", model: "gemini-helium-medium" } });
  assert.equal(out.decision, "deny");
  assert.ok(out.reason.includes(DEFAULT_WORKER_MODELS.verifier), out.reason);
});

for (const action of ["status", "models", "kill", "title", "send", undefined]) {
  test(`swarm action=${action} is never blocked on an ordinary worker or a verifier`, () => {
    for (const name of ["impl-3", "verifier"]) {
      assert.equal(swarmDecision({ action, name }), null);
      assert.equal(swarmDecision({ action, name, model: "pro" }), null);
    }
  });
}

const WORKERS_ON = { enabled: true };
const CODING_MODEL = DEFAULT_WORKER_MODELS.coding;

for (const args of [
  { name: "worker-1", model: CODING_MODEL },
  { name: "worker-1" },
  { name: "worker-1", model: CODING_MODEL, fork: "coordinator" },
  { name: "worker-1", fork: true },
  { name: "auth-refresh", model: CODING_MODEL },
  { name: "worker-security-auditor", model: "gemini-4-neon-high" },
  { name: "monitor-ui", model: CODING_MODEL },
  { model: CODING_MODEL },
]) {
  test(`with plugin workers on, swarm add of ${JSON.stringify(args)} is sent to worker_spawn`, (t) => {
    const { out } = setup(t).swarmGate({ workers: WORKERS_ON, args: { action: "add", ...args } });
    assert.equal(out.decision, "deny");
    assert.match(out.reason, /worker_spawn.*`id`.*`task`.*`cwd`.*main checkout/);
    assert.match(out.reason, /fails.*tell the user/);
    assert.match(out.reason, /invoke_subagent/);
    assert.match(out.reason, /verifier-1/);
    assert.doesNotMatch(out.reason, /explicit `model`/);
  });
}

const NATIVE_WITH_WORKERS_ON = [
  ["swarm", { action: "add", name: "verifier-1", model: DEFAULT_WORKER_MODELS.verifier }],
  ["swarm", { action: "add", name: "verifier-1" }],
  ["swarm", { action: "add", name: "doc-auditor", model: DEFAULT_WORKER_MODELS.verifier }],
  ["swarm", { action: "add", name: "monitor" }],
  ["swarm", { action: "add", name: "blind-edge-hunter", model: "pro" }],
  ["swarm", { action: "model", name: "worker-1", model: CODING_MODEL }],
  ["invoke_subagent", { TypeName: "general-purpose" }],
];
for (const [toolName, args] of NATIVE_WITH_WORKERS_ON) {
  test(`${toolName} ${JSON.stringify(args)} gets the same answer with plugin workers on and off`, (t) => {
    const { invoke } = setup(t);
    const { raw } = invoke({ toolName, args, workers: WORKERS_ON });
    assert.equal(raw, invoke({ toolName, args, workers: { enabled: false } }).raw);
    assert.doesNotMatch(raw, /worker_spawn/);
  });
}

for (const [label, prepare] of [
  ["off", (dataDir) => writeOnboardingState(dataDir, { workers: { enabled: false } })],
  ["absent", () => {}],
  ["unreadable", (dataDir) => fs.writeFileSync(path.join(dataDir, "onboarding.json"), "{ broken")],
]) {
  test(`with the worker settings ${label}, a coding swarm worker only needs its model`, (t) => {
    const { dirs, swarmGate } = setup(t);
    prepare(dirs.brokerData);
    const add = (args) => swarmGate({ reviewRouting: null, args: { action: "add", name: "worker-1", ...args } });
    assert.equal(add({ model: CODING_MODEL }).raw, NO_OPINION_STDOUT);
    assertNamesDefaultModels(add({}).out.reason);
  });
}

const IMPORT_RE = /\bfrom\s*["']([^"']+)["']|\bimport\s*["']([^"']+)["']|\bimport\(\s*(?:["']([^"']+)["']|[^)]*)/g;

function importGraph(entry) {
  const graph = new Map();
  const queue = [path.join(PLUGIN_ROOT, entry)];
  while (queue.length > 0) {
    const file = queue.pop();
    const name = path.relative(PLUGIN_ROOT, file).replaceAll(path.sep, "/");
    if (graph.has(name)) continue;
    const imports = [];
    graph.set(name, imports);
    for (const [text, from, bare, dynamic] of fs.readFileSync(file, "utf8").matchAll(IMPORT_RE)) {
      const target = from ?? bare ?? dynamic;
      assert.ok(target, `${name} has an import that this test cannot follow: ${text}`);
      if (target.startsWith(".")) {
        const imported = path.resolve(path.dirname(file), target);
        queue.push(imported);
        imports.push(path.relative(PLUGIN_ROOT, imported).replaceAll(path.sep, "/"));
      } else {
        imports.push(target);
      }
    }
  }
  return graph;
}

const NETWORK_MODULE_RE = /^(?:node:)?(?:https?|http2|net|tls|dgram|undici)$/;
const CONSTANTS = "scripts/workers/constants.mjs";
const LIGHT_WORKER_MODULES = [
  CONSTANTS,
  ...["anthropic", "commandcode", "deepseek", "index", "opencode", "openrouter"].map(
    (name) => `scripts/workers/providers/${name}.mjs`,
  ),
];

for (const [entry, constantsImporters] of [
  ["hooks/subagent-gate.mjs", ["scripts/broker/onboarding.mjs"]],
  ["hooks/session-start.mjs", ["scripts/broker/onboarding.mjs"]],
]) {
  test(`${entry} reaches no gateway and no network module, and no chain module leads it to constants.mjs`, () => {
    const graph = importGraph(entry);
    const importersOf = (matches) =>
      [...graph].filter(([, imports]) => imports.some(matches)).map(([name]) => name).sort();
    assert.deepEqual(
      [...graph.keys()].filter((name) => name.startsWith("scripts/workers/")).sort(),
      LIGHT_WORKER_MODULES,
    );
    assert.deepEqual(importersOf((name) => NETWORK_MODULE_RE.test(name)), []);
    assert.deepEqual(importersOf((name) => name === CONSTANTS), constantsImporters);
    assert.equal(importGraph("scripts/lib/review-chain.mjs").has(CONSTANTS), false);
  });
}

test("the import walk sees the gateway and its network module where they are loaded", () => {
  const graph = importGraph("scripts/lib/headless-cli.mjs");
  assert.ok(graph.has("scripts/workers/review-gateway.mjs"));
  assert.ok(graph.get("scripts/workers/deepseek-gateway.mjs").some((name) => NETWORK_MODULE_RE.test(name)));
  assert.ok(importGraph("hooks/pre-tool-use.mjs").has("hooks/subagent-gate.mjs"));
});
