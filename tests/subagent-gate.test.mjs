import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { REVIEW_STATE_TTL_MS, recordReviewState } from "../scripts/broker/review-state.mjs";
import { gitToplevel, headSha } from "../scripts/lib/git-changes.mjs";
import { initGitRepo, isolatedEnv, runGit, runNode, writeOnboardingState } from "./helpers.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, "..");
const HOOK = path.join(PLUGIN_ROOT, "hooks", "pre-tool-use.mjs");
const BLIND_RUNNER = path.join(PLUGIN_ROOT, "scripts", "run-blind-review.mjs");
const ACCEPTANCE_RUNNER = path.join(PLUGIN_ROOT, "scripts", "run-acceptance-review.mjs");
const HOOK_TIMEOUT_MS = 60_000;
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
    hookEnv = env,
  } = {}) => {
    if (reviewRouting !== undefined) {
      writeOnboardingState(dirs.brokerData, { reviewRouting });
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
      assert.match(denied.reason, /Hydrogen|"pro"/i);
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
  { action: "add", name: "verifier", model: "pro" },
  { action: "add", name: "doc-auditor" },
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

test("swarm denies reviewer under unconfigured reviewRouting pointing to /ignis-onboarding", (t) => {
  const { swarmGate } = setup(t);
  const { out } = swarmGate({
    args: { action: "add", name: "blind-edge-hunter", model: "claude-opus-5-5-medium" },
    reviewRouting: CHAIN_UNCONFIGURED,
  });
  assert.equal(out.decision, "deny");
  assert.match(out.reason, /\/ignis-onboarding/);
});

test("swarm denies reviewer under external-CLI-only chain and mentions BLOCKED", (t) => {
  const { swarmGate } = setup(t);
  const { out } = swarmGate({
    args: { action: "add", name: "blind-edge-hunter", model: "claude-opus-5-5-medium" },
    reviewRouting: CHAIN_CLAUDE_ONLY,
  });
  assert.equal(out.decision, "deny");
  assert.match(out.reason, /BLOCKED/);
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
