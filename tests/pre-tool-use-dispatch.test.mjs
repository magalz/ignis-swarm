import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isolatedEnv, mkTemp, removeTree, runNode, writeOnboardingState } from "./helpers.mjs";

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const HOOKS_DIR = path.join(PLUGIN_ROOT, "hooks");
const HOOK = path.join(HOOKS_DIR, "pre-tool-use.mjs");
const HOOK_TIMEOUT_MS = 60_000;
const NO_OPINION = { decision: "allow" };
const UNREADABLE_LINE = "ignis-swarm pre-tool-use: unreadable hook payload";

function runHook(input, { hookPath = HOOK, state } = {}) {
  const iso = isolatedEnv();
  try {
    if (state) writeOnboardingState(iso.dirs.brokerData, state);
    const res = runNode(hookPath, [], { input, env: iso.env, cwd: PLUGIN_ROOT, timeoutMs: HOOK_TIMEOUT_MS });
    assert.equal(res.timedOut, false, "the hook timed out");
    assert.equal(res.status, 0, `the hook exited ${res.status}: ${res.stderr}`);
    return { out: JSON.parse(res.stdout.trim()), raw: res.stdout, stderr: res.stderr };
  } finally {
    iso.cleanup();
  }
}

function toolPayload(name, args) {
  return JSON.stringify({ toolCall: { name, args } });
}

const CHAIN_ROUTING = {
  reviewRouting: {
    strategy: "chain",
    fallbackChain: [
      { provider: "claude", model: "opus", effort: "medium" },
      { provider: "agy", model: "gemini-4-neon-high", effort: null },
    ],
  },
};

for (const name of ["invoke_subagent", "InvokeSubagent", "invoke-subagent", "Invoke Subagent"]) {
  test(`tool name ${JSON.stringify(name)} reaches the subagent gate`, () => {
    const { out } = runHook(toolPayload(name, { TypeName: "blind-edge-hunter" }), { state: CHAIN_ROUTING });
    assert.equal(out.decision, "deny");
    assert.match(out.reason, /run-blind-review\.mjs/);
  });
}

for (const name of ["swarm", "Swarm", "SWARM"]) {
  test(`tool name ${JSON.stringify(name)} reaches the swarm gate`, () => {
    const { out } = runHook(
      toolPayload(name, { action: "add", name: "blind-edge-hunter", model: "pro" }),
      { state: CHAIN_ROUTING },
    );
    assert.equal(out.decision, "deny");
    assert.match(out.reason, /Hydrogen|"pro"/i);
  });
}

for (const name of ["run_command", "RunCommand", "run-command", "RUN_COMMAND"]) {
  test(`tool name ${JSON.stringify(name)} reaches the command rules`, () => {
    const { out } = runHook(toolPayload(name, { CommandLine: "git reset --hard" }));
    assert.equal(out.decision, "deny");
  });
}

for (const name of ["read_file", "write_file", "manage_subagents", "define_subagent"]) {
  test(`unrelated tool ${JSON.stringify(name)} gets no opinion even with a dangerous CommandLine`, () => {
    const { out, stderr } = runHook(toolPayload(name, { CommandLine: "git reset --hard", TypeName: "blind-edge-hunter" }), {
      state: CHAIN_ROUTING,
    });
    assert.deepEqual(out, NO_OPINION);
    assert.equal(stderr, "");
  });
}

const JSON_ENCODED_COMMANDS = [
  ['"git reset --hard"', "git reset --hard"],
  ['  "git status"  ', "git status"],
  ['"echo \\"hi\\" && ls"', 'echo "hi" && ls'],
  ['"C:\\\\Program Files\\\\app.exe --flag"', "C:\\Program Files\\app.exe --flag"],
];

const PLAIN_COMMANDS = [
  'git -C "D:/my repo" status',
  'git commit -m "msg"',
  '"a" && "b"',
  '"node" "script.js" --flag',
  '"C:\\Program Files\\app.exe"',
  '"unterminated',
  '"',
  "plain command",
];

function commandSeenByRules(commandLine) {
  const root = mkTemp("ignis-dispatch-echo-");
  try {
    fs.cpSync(HOOKS_DIR, path.join(root, "hooks"), { recursive: true });
    fs.writeFileSync(
      path.join(root, "hooks", "command-rules.mjs"),
      'export function evaluateCommand(commandLine) { return { decision: "deny", reason: commandLine }; }\n',
    );
    const { out } = runHook(toolPayload("run_command", { CommandLine: commandLine }), {
      hookPath: path.join(root, "hooks", "pre-tool-use.mjs"),
    });
    return out.reason;
  } finally {
    removeTree(root);
  }
}

test("a TypeName that is a JSON-encoded string is still gated", () => {
  const { out } = runHook(toolPayload("invoke_subagent", { TypeName: JSON.stringify("blind-edge-hunter") }), {
    state: CHAIN_ROUTING,
  });
  assert.equal(out.decision, "deny");
  assert.match(out.reason, /run-blind-review\.mjs/);
});

test("swarm args that are JSON-encoded strings are still gated", () => {
  const { out } = runHook(
    toolPayload("swarm", {
      action: JSON.stringify("add"),
      name: JSON.stringify("acceptance-auditor"),
      model: JSON.stringify("pro"),
    }),
    { state: CHAIN_ROUTING },
  );
  assert.equal(out.decision, "deny");
});

test("a CommandLine that is a JSON-encoded string is still denied", () => {
  const { out } = runHook(toolPayload("run_command", { CommandLine: JSON.stringify("git reset --hard") }));
  assert.equal(out.decision, "deny");
});

for (const [encoded, plain] of JSON_ENCODED_COMMANDS) {
  test(`the command rules see the JSON-encoded CommandLine ${encoded} as its plain value`, () => {
    assert.equal(commandSeenByRules(encoded), plain);
  });
}

for (const commandLine of PLAIN_COMMANDS) {
  test(`the CommandLine ${commandLine} reaches the command rules unchanged`, () => {
    assert.equal(commandSeenByRules(commandLine), commandLine);
  });
}

test("a payload without a tool name gets no opinion", () => {
  const { out } = runHook(JSON.stringify({ toolCall: { args: { CommandLine: "git reset --hard" } } }));
  assert.deepEqual(out, NO_OPINION);
});

test("invalid JSON on stdin gets no opinion and one stderr line", () => {
  const { out, stderr } = runHook("{not json");
  assert.deepEqual(out, NO_OPINION);
  assert.equal(stderr.trim(), UNREADABLE_LINE);
});

for (const input of ["", "  \n"]) {
  test(`empty stdin ${JSON.stringify(input)} gets no opinion and one stderr line`, () => {
    const { out, stderr } = runHook(input);
    assert.deepEqual(out, NO_OPINION);
    assert.equal(stderr.trim(), UNREADABLE_LINE);
  });
}

for (const input of ["null", "7", '"text"', "[]", '[{"toolCall":{"name":"run_command"}}]', "{}"]) {
  test(`stdin ${input} is valid JSON but not a payload object: no opinion and one stderr line`, () => {
    const { out, stderr } = runHook(input);
    assert.deepEqual(out, NO_OPINION);
    assert.equal(stderr.trim(), UNREADABLE_LINE);
  });
}

test("a payload that starts with a byte order mark is still read", () => {
  const { out, stderr } = runHook("﻿" + toolPayload("RunCommand", { CommandLine: "git reset --hard" }));
  assert.equal(out.decision, "deny");
  assert.equal(stderr, "");
});

test("a readable payload writes nothing to stderr", () => {
  const { out, stderr } = runHook(toolPayload("run_command", { CommandLine: "npm test" }));
  assert.deepEqual(out, NO_OPINION);
  assert.equal(stderr, "");
});

test("an error in the command rules is written to stderr and the hook gives no opinion", () => {
  const root = mkTemp("ignis-dispatch-throw-");
  try {
    fs.cpSync(HOOKS_DIR, path.join(root, "hooks"), { recursive: true });
    fs.writeFileSync(
      path.join(root, "hooks", "command-rules.mjs"),
      'export function evaluateCommand() { throw new Error("rules exploded"); }\n',
    );
    const { out, stderr } = runHook(toolPayload("RunCommand", { CommandLine: "git reset --hard" }), {
      hookPath: path.join(root, "hooks", "pre-tool-use.mjs"),
    });
    assert.deepEqual(out, NO_OPINION);
    assert.match(stderr, /ignis-swarm pre-tool-use: rules exploded/);
  } finally {
    removeTree(root);
  }
});

const NO_OPINION_STDOUT = '{"decision":"allow"}';

// The host treats a JSON object without `decision` as a deny (agy CLI 1.5.18, AGYSWM-16), so the
// no-opinion output must be exactly {"decision":"allow"} and never {}.
test("an unmatched command prints exactly the no-opinion string", () => {
  const stdout = runHook(toolPayload("run_command", { CommandLine: "npm test" })).raw;
  assert.equal(stdout, NO_OPINION_STDOUT);
});

test("an unrelated tool prints exactly the no-opinion string", () => {
  const stdout = runHook(toolPayload("read_file", { AbsolutePath: "/tmp/a" })).raw;
  assert.equal(stdout, NO_OPINION_STDOUT);
});

for (const input of ["", "{not json", "{}", "null"]) {
  test(`an unreadable payload ${JSON.stringify(input)} prints exactly the no-opinion string`, () => {
    assert.equal(runHook(input).raw, NO_OPINION_STDOUT);
  });
}

test("a subagent type the gate has no opinion on prints exactly the no-opinion string", () => {
  const otherType = toolPayload("invoke_subagent", { TypeName: "general-purpose" });
  assert.equal(runHook(otherType, { state: CHAIN_ROUTING }).raw, NO_OPINION_STDOUT);
});

test("a non-reviewer swarm worker prints exactly the no-opinion string", () => {
  const worker = toolPayload("swarm", { action: "add", name: "worker-auth", model: "claude-opus-5-5-medium" });
  assert.equal(runHook(worker, { state: CHAIN_ROUTING }).raw, NO_OPINION_STDOUT);
});

test("with plugin workers on, a JSON-encoded add of a coding worker is sent to worker_spawn", () => {
  const args = { action: JSON.stringify("add"), name: JSON.stringify("worker-auth"), model: JSON.stringify("claude-opus-5-5-medium") };
  const { out } = runHook(toolPayload("Swarm", args), { state: { ...CHAIN_ROUTING, workers: { enabled: true } } });
  assert.equal(out.decision, "deny");
  assert.match(out.reason, /worker_spawn/);
});

const FAILING_GATES = {
  "throws while evaluating": [
    'export function evaluateSubagent() { throw new Error("gate exploded"); }',
    'export function evaluateSwarm() { throw new Error("gate exploded"); }',
  ].join("\n"),
  "cannot be loaded": 'import "./missing.mjs";',
};

function runWithFailingGate(gateSource, name, args) {
  const root = mkTemp("ignis-dispatch-gate-");
  try {
    fs.cpSync(HOOKS_DIR, path.join(root, "hooks"), { recursive: true });
    fs.writeFileSync(path.join(root, "hooks", "subagent-gate.mjs"), gateSource);
    return runHook(toolPayload(name, args), { hookPath: path.join(root, "hooks", "pre-tool-use.mjs") });
  } finally {
    removeTree(root);
  }
}

const DENIED_WITHOUT_A_GATE = [
  ["invoke_subagent", { TypeName: "blind-edge-hunter" }],
  ["invoke_subagent", { typeName: " Ignis-Swarm:Acceptance-Auditor " }],
  ["invoke_subagent", { TypeName: "research", typeName: "blind-edge-hunter" }],
  ["invoke_subagent", { TypeName: "a b/blind-edge-hunter" }],
  ["invoke_subagent", { TypeName: "@blind-edge-hunter" }],
  ["invoke_subagent", { typeName: " @Ignis-Swarm:Acceptance-Auditor " }],
  ["invoke_subagent", { TypeName: "  " }],
  ["invoke_subagent", {}],
  ["invoke_subagent", undefined],
  ["swarm", { action: "add", name: "blind-edge-hunter-opus-medium", model: "claude-opus-5-5-medium" }],
  ["swarm", { action: "MODEL", name: "ignis-swarm/blind-reviewer_1", model: "claude-opus-5-5-medium" }],
  ["swarm", { action: "add", name: " acceptance-reviewer ", model: "claude-opus-5-5-medium" }],
  ["swarm", { action: "add", name: "@blind-reviewer", model: "claude-opus-5-5-medium" }],
  ["swarm", { action: "model", name: "@acceptance-auditor-2", model: "claude-opus-5-5-medium" }],
  ["swarm", { action: "add", name: "@ignis-swarm/acceptance-reviewer_1", model: "claude-opus-5-5-medium" }],
  ["swarm", { action: "model", name: " ALL ", model: "claude-opus-5-5-medium" }],
  ["swarm", { action: "model", name: " @All ", model: "claude-opus-5-5-medium" }],
  ["swarm", { name: "@all" }],
  ["swarm", { action: "add" }],
  ["swarm", { action: "model", name: 7 }],
  ["swarm", { name: "acceptance-auditor" }],
  ["swarm", "add blind-edge-hunter"],
  ["swarm", undefined],
];

const NO_OPINION_WITHOUT_A_GATE = [
  ["invoke_subagent", { TypeName: "research" }],
  ["invoke_subagent", { TypeName: "", typeName: "general-purpose" }],
  ["swarm", { action: "add", name: "worker-auth", model: "pro", fork: "coordinator" }],
  ["swarm", { action: "model", name: "verifier", model: "pro" }],
  ["swarm", { action: "add", name: "all" }],
  ["swarm", { action: "add", name: "@all" }],
  ["swarm", { action: "model", name: "allison", model: "pro" }],
  ["swarm", { action: "model", name: "@allison", model: "pro" }],
  ["swarm", { action: "model", name: "x@all", model: "pro" }],
  ["swarm", { action: "add", name: "fix-blind-reviewer" }],
  ["invoke_subagent", { TypeName: "@explorer" }],
  ["swarm", { action: "add", name: "@verifier-2", model: "pro" }],
  ["swarm", { action: "add", name: "x@blind-edge-hunter", model: "pro" }],
  ["swarm", { action: "status" }],
  ["swarm", { action: "kill", name: "blind-edge-hunter" }],
];

for (const [label, source] of Object.entries(FAILING_GATES)) {
  for (const [name, args] of DENIED_WITHOUT_A_GATE) {
    test(`when the gate ${label}, ${name} ${JSON.stringify(args)} is denied`, () => {
      const { out, stderr } = runWithFailingGate(source, name, args);
      assert.equal(out.decision, "deny");
      assert.match(out.reason, /^Blocked by ignis-swarm: the Phase 4 reviewer gate failed/);
      assert.doesNotMatch(out.reason, /exploded|missing\.mjs/);
      assert.match(stderr, /gate failed/);
    });
  }
  for (const [name, args] of NO_OPINION_WITHOUT_A_GATE) {
    test(`when the gate ${label}, ${name} ${JSON.stringify(args)} still gets no opinion`, () => {
      const { raw, stderr } = runWithFailingGate(source, name, args);
      assert.equal(raw, NO_OPINION_STDOUT);
      assert.match(stderr, /gate failed/);
    });
  }
}
