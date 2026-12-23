import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { HEADLESS_REVIEW_MARKER } from "../hooks/lib.mjs";
import { countGit, initGitRepo, isolatedEnv, mkTemp, runGit, runNode } from "./helpers.mjs";

const HOOK = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "hooks", "stop-gate.mjs");
const LIB = "export function add(a, b) { return a + b; }\n";
const ONLY = [".", "only"].join("");
const SKIP = [".", "skip"].join("");
const GIT_CALLS = "git-calls.jsonl";

function sandbox(t) {
  const iso = isolatedEnv();
  const root = mkTemp("ignis-stop-");
  t.after(() => {
    iso.cleanup();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const env = { ...iso.env, GIT_CEILING_DIRECTORIES: path.dirname(root) };
  return { root, env };
}

/**
 * Add a preload to NODE_OPTIONS of `box`: in the hook, `answer` is the body of the function that answers a git call.
 * It can use command, args, options, fs, native (the real spawnSync) and timedOut (the result of a git that did not
 * answer in time). A preload that is added later gets the call first.
 */
function withGitPreload(box, name, answer) {
  const file = path.join(box.root, `${name}.mjs`);
  fs.writeFileSync(
    file,
    `import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const native = childProcess.spawnSync;
const timedOut = () => {
  const error = Object.assign(new Error("spawnSync git ETIMEDOUT"), { code: "ETIMEDOUT" });
  return { error, status: null, signal: "SIGTERM", stdout: "", stderr: "" };
};
childProcess.spawnSync = (command, args, options) => {
  if (command !== "git") return native(command, args, options);
  ${answer}
};
syncBuiltinESMExports();
`
  );
  const imports = [box.env.NODE_OPTIONS, `--import ${pathToFileURL(file).href}`];
  return { ...box, env: { ...box.env, NODE_OPTIONS: imports.filter(Boolean).join(" ") } };
}

/** A git that does not answer in time when `arg` is one of its arguments; each such call creates the file `marker`. */
function withLateGit(box, arg) {
  const marker = path.join(box.root, "timed-out");
  const late = `if (args.includes(${JSON.stringify(arg)})) {
    fs.writeFileSync(${JSON.stringify(marker)}, "");
    return timedOut();
  }
  return native(command, args, options);`;
  return { box: withGitPreload(box, "late-git", late), marker };
}

/** The limit in ms that the hook itself set for each git call of the last run, in the order of the calls. */
function limitsOfLastRun({ root }) {
  const calls = fs.readFileSync(path.join(root, GIT_CALLS), "utf8").split("\n").filter(Boolean);
  return calls.map((line) => JSON.parse(line).timeout);
}

/** Run the hook; its git calls get 30 s, so that the speed of the machine does not decide the result, and the limit that the hook set goes to GIT_CALLS. */
function runStopGate(box, cwd, extra = {}) {
  const calls = path.join(box.root, GIT_CALLS);
  fs.writeFileSync(calls, "");
  const patient = `fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ args, timeout: options.timeout }) + "\\n");
  return native(command, args, { ...options, timeout: 30_000 });`;
  const { root, env } = withGitPreload(box, "patient-git", patient);
  const res = runNode(HOOK, [], {
    input: JSON.stringify({ cwd, terminationReason: "NO_TOOL_CALL", ...extra }),
    env,
    cwd: root,
    timeoutMs: 60_000,
  });
  assert.equal(res.timedOut, false, "stop-gate timed out");
  assert.equal(res.status, 0, `stop-gate failed: ${res.stderr}`);
  return { out: JSON.parse(res.stdout.trim()), stderr: res.stderr };
}

function repoIn({ root, env }, files = { "src/lib.js": LIB }, name = "repo") {
  return initGitRepo(path.join(root, name), { env, files });
}

function append(repo, relPath, text) {
  fs.appendFileSync(path.join(repo, relPath), text);
}

/** A repository whose ADR folder holds ADR-001-cache.md but whose INDEX lists only another record. */
function repoWithUnindexedAdr(t) {
  const box = sandbox(t);
  const repoDir = repoIn(box);
  fs.mkdirSync(path.join(repoDir, "docs", "adr"), { recursive: true });
  fs.writeFileSync(path.join(repoDir, "docs", "adr", "INDEX.md"), "| ID | File |\n|---|---|\n| ADR-0010 | ADR-0010-other.md |\n");
  fs.writeFileSync(path.join(repoDir, "docs", "adr", "ADR-001-cache.md"), "# ADR-001\n");
  return { box, repoDir };
}

test("stop-gate asks to continue when an ADR file is missing from the INDEX", (t) => {
  const { box, repoDir } = repoWithUnindexedAdr(t);
  const out = runStopGate(box, repoDir, { continuationActive: false }).out;
  assert.equal(out.decision, "continue");
  assert.match(out.reason, /ADR-001-cache\.md/);
});

test("stop-gate does not loop: an active continuation gets no verdict", (t) => {
  const { box, repoDir } = repoWithUnindexedAdr(t);
  assert.deepEqual(runStopGate(box, repoDir, { continuationActive: true }).out, {});
});

test("stop-gate accepts an ADR INDEX that lists every ADR file", (t) => {
  const { box, repoDir } = repoWithUnindexedAdr(t);
  fs.writeFileSync(
    path.join(repoDir, "docs", "adr", "INDEX.md"),
    "| ID | File |\n|---|---|\n| ADR-001 | ADR-001-cache.md |\n"
  );
  assert.deepEqual(runStopGate(box, repoDir, { continuationActive: false }).out, {});
});

test("stop-gate catches a skipped test added to a tracked file", (t) => {
  const box = sandbox(t);
  const repoDir = repoIn(box);
  append(repoDir, "src/lib.js", `test${SKIP}('skipped', () => {});\n`);
  const out = runStopGate(box, repoDir, { continuationActive: false }).out;
  assert.equal(out.decision, "continue");
  assert.match(out.reason, /src\/lib\.js: detected skipped test/);
});

test("stop-gate flags a focused test in an untracked file", (t) => {
  const box = sandbox(t);
  const repo = repoIn(box);
  fs.writeFileSync(path.join(repo, "a.test.js"), `it${ONLY}('focused', () => {});\n`);

  const { out } = runStopGate(box, repo);
  assert.equal(out.decision, "continue");
  assert.match(out.reason, /a\.test\.js: detected focused test/);
});

test("stop-gate scans from the repository root when cwd is a subdirectory", (t) => {
  const box = sandbox(t);
  const repo = repoIn(box, { "src/lib.js": LIB, "other/util.js": LIB });
  append(repo, "src/lib.js", `test${SKIP}('later', () => {});\n`);
  append(repo, "other/util.js", `it${ONLY}('elsewhere', () => {});\n`);

  const { out } = runStopGate(box, path.join(repo, "src"));
  assert.equal(out.decision, "continue");
  assert.match(out.reason, /src\/lib\.js: detected skipped test/);
  assert.match(out.reason, /other\/util\.js: detected focused test/);
});

test("stop-gate checks the ADR INDEX at the repository root when cwd is a subdirectory", (t) => {
  const box = sandbox(t);
  const repo = repoIn(box);
  fs.mkdirSync(path.join(repo, "docs", "adr"), { recursive: true });
  fs.writeFileSync(path.join(repo, "docs", "adr", "ADR-002-queue.md"), "# ADR-002\n");

  const { out } = runStopGate(box, path.join(repo, "src"));
  assert.equal(out.decision, "continue");
  assert.match(out.reason, /Missing docs\/adr\/INDEX\.md/);
});

test("stop-gate finds a shortcut next to a generated change larger than 1 MB", (t) => {
  const box = sandbox(t);
  const repo = repoIn(box, { "data.json": "[]\n", "src/spec.test.js": "export {};\n" });
  const generated = Array.from({ length: 25_000 }, (_, i) => `  {"id": ${i}, "label": "generated-item-${i}", "ok": true},`).join("\n");
  assert.ok(Buffer.byteLength(generated) > 1_400_000, "the generated change must exceed 1.4 MB");
  fs.writeFileSync(path.join(repo, "data.json"), `[\n${generated}\n]\n`);
  append(repo, "src/spec.test.js", `it${ONLY}('focused', () => {});\n`);

  const { out } = runStopGate(box, repo);
  assert.equal(out.decision, "continue");
  assert.match(out.reason, /src\/spec\.test\.js: detected focused test/);
});

test("stop-gate flags a shortcut that is committed but not pushed", (t) => {
  const box = sandbox(t);
  const repo = repoIn(box);
  const remote = path.join(box.root, "remote.git");
  runGit(box.root, ["init", "--bare", "--initial-branch=main", remote], { env: box.env });
  runGit(repo, ["remote", "add", "origin", remote], { env: box.env });
  runGit(repo, ["push", "-u", "origin", "main"], { env: box.env });
  fs.writeFileSync(path.join(repo, "x.test.js"), `describe${ONLY}('suite', () => {});\n`);
  runGit(repo, ["add", "-A"], { env: box.env });
  runGit(repo, ["commit", "-m", "wip"], { env: box.env });
  assert.equal(runGit(repo, ["status", "--porcelain"], { env: box.env }), "");

  const { out } = runStopGate(box, repo);
  assert.equal(out.decision, "continue");
  assert.match(out.reason, /x\.test\.js: detected focused test/);
});

test("stop-gate compares a branch without an upstream against origin/HEAD", (t) => {
  const box = sandbox(t);
  const seed = repoIn(box, { "src/lib.js": LIB }, "seed");
  const remote = path.join(box.root, "remote.git");
  runGit(box.root, ["init", "--bare", "--initial-branch=main", remote], { env: box.env });
  runGit(seed, ["remote", "add", "origin", remote], { env: box.env });
  runGit(seed, ["push", "origin", "main"], { env: box.env });
  const clone = path.join(box.root, "clone");
  runGit(box.root, ["clone", remote, clone], { env: box.env });
  runGit(clone, ["switch", "-c", "feature"], { env: box.env });
  fs.writeFileSync(path.join(clone, "y.test.js"), `test${ONLY}('focused', () => {});\n`);
  runGit(clone, ["add", "-A"], { env: box.env });
  runGit(clone, ["commit", "-m", "wip"], { env: box.env });

  const { out } = runStopGate(box, clone);
  assert.equal(out.decision, "continue");
  assert.match(out.reason, /y\.test\.js: detected focused test/);
});

test("stop-gate does not flag iterator and collection skip calls", (t) => {
  const box = sandbox(t);
  const repo = repoIn(box, { "src/main.rs": "fn main() {}\n", "src/rows.js": LIB });
  append(repo, "src/main.rs", "fn tail(v: &[i32]) { for x in v.iter().skip(1) { println!(\"{}\", x); } }\n");
  append(repo, "src/rows.js", "const rest = rows.skip(2);\nconst first = stream.only(1);\n");

  const { out } = runStopGate(box, repo);
  assert.deepEqual(out, {});
});

test("stop-gate reads added lines that start with ++ as content, not as diff headers", (t) => {
  const box = sandbox(t);
  const repo = repoIn(box);
  append(repo, "src/lib.js", `++ b/notes.md\n++it${ONLY}('plus', () => {});\nit${ONLY}('plain', () => {});\n`);

  const { out } = runStopGate(box, repo);
  assert.equal(out.decision, "continue");
  assert.match(out.reason, /src\/lib\.js: detected focused test .*\+\+it\.only\('plus'/);
  assert.match(out.reason, /src\/lib\.js: detected focused test .*it\.only\('plain'/);
  assert.doesNotMatch(out.reason, /notes\.md/);
});

test("stop-gate stays silent when a continuation is already active", (t) => {
  const box = sandbox(t);
  const repo = repoIn(box);
  append(repo, "src/lib.js", `it${ONLY}('focused', () => {});\n`);

  assert.deepEqual(runStopGate(box, repo, { continuationActive: true }).out, {});
});

test("stop-gate skips the diff scan outside a git repository without failing", (t) => {
  const box = sandbox(t);
  const plain = path.join(box.root, "plain");
  fs.mkdirSync(plain, { recursive: true });
  fs.writeFileSync(path.join(plain, "a.test.js"), `it${ONLY}('focused', () => {});\n`);

  const { out, stderr } = runStopGate(box, plain);
  assert.deepEqual(out, {});
  assert.equal(stderr, "");
});

test("stop-gate checks the ADR INDEX in cwd when cwd is not in a git repository", (t) => {
  const box = sandbox(t);
  const plain = path.join(box.root, "plain");
  fs.mkdirSync(path.join(plain, "docs", "bdr"), { recursive: true });
  fs.writeFileSync(path.join(plain, "docs", "bdr", "BDR-001-rule.md"), "# BDR-001\n");

  const { out } = runStopGate(box, plain);
  assert.equal(out.decision, "continue");
  assert.match(out.reason, /Missing docs\/bdr\/INDEX\.md/);
});

test("stop-gate asks for a manual review when the working diff exceeds 64 MB", (t) => {
  const box = sandbox(t);
  const repo = repoIn(box);
  const chunk = `${"0123456789abcdef".repeat(8)}\n`.repeat(8192);
  const fd = fs.openSync(path.join(repo, "huge.dat"), "w");
  try {
    for (let i = 0; i < 66; i++) fs.writeSync(fd, chunk);
  } finally {
    fs.closeSync(fd);
  }

  const { out } = runStopGate(box, repo);
  assert.deepEqual(out, {
    decision: "continue",
    reason:
      "ignis-swarm stop-gate: the working diff is larger than 64 MB and could not be scanned for test shortcuts; review it manually.",
  });
  assert.deepEqual(runStopGate(box, repo, { continuationActive: true }).out, {});
});

test("stop-gate flags fixture patterns in tests/stop-gate.test.mjs and tests/hooks.test.mjs", (t) => {
  const box = sandbox(t);
  const repo = repoIn(box);
  const fixtures = `it${ONLY}('fixture', () => {});\ntest${SKIP}('fixture', () => {});\n`;
  fs.mkdirSync(path.join(repo, "tests"), { recursive: true });
  fs.writeFileSync(path.join(repo, "tests", "stop-gate.test.mjs"), fixtures);
  fs.writeFileSync(path.join(repo, "tests", "hooks.test.mjs"), fixtures);

  const { out } = runStopGate(box, repo);
  assert.equal(out.decision, "continue");
  assert.match(out.reason, /tests\/stop-gate\.test\.mjs/);
  assert.match(out.reason, /tests\/hooks\.test\.mjs/);
});

test("stop-gate still flags shortcuts in other test files like tests/other.test.mjs", (t) => {
  const box = sandbox(t);
  const repo = repoIn(box);
  fs.mkdirSync(path.join(repo, "tests"), { recursive: true });
  fs.writeFileSync(path.join(repo, "tests", "other.test.mjs"), `it${ONLY}('focused', () => {});\n`);

  const { out } = runStopGate(box, repo);
  assert.equal(out.decision, "continue");
  assert.match(out.reason, /tests\/other\.test\.mjs: detected focused test/);
});

test("stop-gate reports unresolved issues on stderr after the second attempt in a turn", (t) => {
  const { box, repoDir } = repoWithUnindexedAdr(t);
  for (const extra of [{ executionNum: 2 }, { executionNum: 5 }, { continuationActive: true }]) {
    const { out, stderr } = runStopGate(box, repoDir, extra);
    assert.deepEqual(out, {});
    assert.match(stderr, /not blocking again/);
    assert.match(stderr, /ADR-001-cache\.md/);
  }
});

test("stop-gate stays silent on a loop-break attempt with nothing unresolved", (t) => {
  const box = sandbox(t);
  const repo = repoIn(box);
  const { out, stderr } = runStopGate(box, repo, { executionNum: 2 });
  assert.deepEqual(out, {});
  assert.equal(stderr, "");
});

test("stop-gate reports a shortcut on stderr after the second attempt in a turn", (t) => {
  const box = sandbox(t);
  const repo = repoIn(box);
  append(repo, "src/lib.js", `it${ONLY}('focused', () => {});\n`);
  const { out, stderr } = runStopGate(box, repo, { executionNum: 2 });
  assert.deepEqual(out, {});
  assert.match(stderr, /not blocking again/);
  assert.match(stderr, /src\/lib\.js: detected focused test/);
});

test("stop-gate's own test source contains no banned literal", (t) => {
  const box = sandbox(t);
  const repo = repoIn(box);
  fs.mkdirSync(path.join(repo, "tests"), { recursive: true });
  fs.copyFileSync(fileURLToPath(import.meta.url), path.join(repo, "tests", "stop-gate.test.mjs"));
  const { out } = runStopGate(box, repo);
  assert.deepEqual(out, {});
});

test("stop-gate still flags issues when executionNum is 0 or 1 without active continuation", (t) => {
  const { box, repoDir } = repoWithUnindexedAdr(t);
  const out0 = runStopGate(box, repoDir, { executionNum: 0 }).out;
  assert.equal(out0.decision, "continue");
  assert.match(out0.reason, /ADR-001-cache\.md/);

  const out1 = runStopGate(box, repoDir, { executionNum: 1, continuationActive: false }).out;
  assert.equal(out1.decision, "continue");
  assert.match(out1.reason, /ADR-001-cache\.md/);
});

test("stop-gate stays silent for a headless review session with a violation in the diff", (t) => {
  const box = sandbox(t);
  const repo = repoIn(box);
  append(repo, "src/lib.js", `it${ONLY}('focused', () => {});\n`);
  const lastUserInput = `${HEADLESS_REVIEW_MARKER}\nReview the diff.`;
  assert.deepEqual(runStopGate(box, repo, { lastUserInput }), { out: {}, stderr: "" });
});

test("stop-gate still blocks when the user input only contains the headless-review marker", (t) => {
  const box = sandbox(t);
  const repo = repoIn(box);
  append(repo, "src/lib.js", `it${ONLY}('focused', () => {});\n`);
  const { out } = runStopGate(box, repo, { lastUserInput: `Explain ${HEADLESS_REVIEW_MARKER}` });
  assert.equal(out.decision, "continue");
  assert.match(out.reason, /src\/lib\.js: detected focused test/);
});

test("stop-gate starts at most 7 git processes, and 6 on a branch with an upstream", (t) => {
  const box = sandbox(t);
  const repo = repoIn(box);
  fs.writeFileSync(path.join(repo, "a.test.js"), `it${ONLY}('focused', () => {});\n`);
  const check = () => {
    const { result, count } = countGit(box.env, (env) => runStopGate({ ...box, env }, repo));
    assert.match(result.out.reason, /a\.test\.js: detected focused test/);
    return count;
  };
  const alone = check();
  runGit(repo, ["branch", "other"], { env: box.env });
  runGit(repo, ["branch", "--set-upstream-to=other"], { env: box.env });
  const tracking = check();
  assert.ok(alone > 0 && alone <= 7, `${alone} git processes without an upstream, ${tracking} with one`);
  assert.ok(tracking > 0 && tracking <= 6, `${tracking} git processes with an upstream`);
});

test("stop-gate compares with HEAD when the upstream shares no history, also when origin/HEAD does", (t) => {
  const box = sandbox(t);
  const repo = repoIn(box);
  const git = (...args) => runGit(repo, args, { env: box.env });
  git("update-ref", "refs/remotes/origin/HEAD", "HEAD");
  fs.writeFileSync(path.join(repo, "z.test.js"), `it${ONLY}('committed', () => {});\n`);
  git("add", "-A");
  git("commit", "-m", "committed shortcut");
  git("branch", "unrelated", git("commit-tree", "-m", "unrelated", "HEAD^{tree}"));
  git("branch", "--set-upstream-to=unrelated");
  assert.deepEqual(runStopGate(box, repo).out, {});
  git("branch", "--unset-upstream");
  assert.match(runStopGate(box, repo).out.reason, /z\.test\.js: detected focused test/);
});

/** A repository without an upstream whose last commit adds a shortcut that origin/HEAD does not have. */
function repoWithUnpushedShortcut(t) {
  const box = sandbox(t);
  const repo = repoIn(box);
  const git = (...args) => runGit(repo, args, { env: box.env });
  git("update-ref", "refs/remotes/origin/HEAD", "HEAD");
  fs.writeFileSync(path.join(repo, "late.test.js"), `it${ONLY}('committed', () => {});\n`);
  git("add", "-A");
  git("commit", "-m", "committed shortcut");
  return { box, repo, git };
}

test("stop-gate compares with origin/HEAD when the lookup of the upstream times out", (t) => {
  const { box, repo } = repoWithUnpushedShortcut(t);
  const late = withLateGit(box, "@{upstream}");

  const { out, stderr } = runStopGate(late.box, repo);
  assert.ok(fs.existsSync(late.marker), "the stand-in answered the upstream lookup");
  assert.equal(out.decision, "continue");
  assert.match(out.reason, /late\.test\.js: detected focused test/);
  assert.equal(stderr, "");
});

for (const [name, arg, originHead, message] of [
  ["both lookups of the base time out", "merge-base", "answers", /^ignis-swarm stop-gate: git merge-base HEAD @\{upstream\}: .*ETIMEDOUT\n$/],
  ["the lookup of the upstream times out and there is no origin/HEAD", "@{upstream}", "missing", /^ignis-swarm stop-gate: git merge-base HEAD @\{upstream\}: .*ETIMEDOUT\n$/],
  ["the lookup of the upstream times out and origin/HEAD shares no history", "@{upstream}", "unrelated", /^ignis-swarm stop-gate: git merge-base HEAD @\{upstream\}: .*ETIMEDOUT\n$/],
  ["there is no upstream and the lookup of origin/HEAD times out", "origin/HEAD", "answers", /^ignis-swarm stop-gate: git merge-base HEAD origin\/HEAD: .*ETIMEDOUT\n$/],
]) {
  test(`stop-gate compares with HEAD and says once on stderr that git was late when ${name}`, (t) => {
    const { box, repo, git } = repoWithUnpushedShortcut(t);
    if (originHead === "missing") git("update-ref", "-d", "refs/remotes/origin/HEAD");
    if (originHead === "unrelated") git("update-ref", "refs/remotes/origin/HEAD", git("commit-tree", "HEAD^{tree}", "-m", "unrelated"));

    const { out, stderr } = runStopGate(withLateGit(box, arg).box, repo);
    assert.deepEqual(out, {});
    assert.match(stderr, message);
  });
}

for (const [lookup, arg, message] of [
  ["lookup of the repository root", "--show-toplevel", /^ignis-swarm stop-gate: git rev-parse --show-toplevel: .*ETIMEDOUT\n$/],
  ["diff", "diff", /^ignis-swarm stop-gate: git diff: .*ETIMEDOUT\n$/],
]) {
  test(`stop-gate lets the turn end and says on stderr that git was late when the ${lookup} times out`, (t) => {
    const box = sandbox(t);
    const repo = repoIn(box);
    append(repo, "src/lib.js", `it${ONLY}('focused', () => {});\n`);

    const { out, stderr } = runStopGate(withLateGit(box, arg).box, repo);
    assert.deepEqual(out, {});
    assert.match(stderr, message);
  });
}

test("stop-gate still asks to continue because of the ADR INDEX when the diff times out", (t) => {
  const { box, repoDir } = repoWithUnindexedAdr(t);
  const { out, stderr } = runStopGate(withLateGit(box, "diff").box, repoDir);
  assert.equal(out.decision, "continue");
  assert.match(out.reason, /ADR-001-cache\.md/);
  assert.match(stderr, /git diff: .*ETIMEDOUT/);
});

test("stop-gate limits each git call: 1500 ms for the root, 1000 ms for the base, 2500 ms for the diff", (t) => {
  const box = sandbox(t);
  const repo = initGitRepo(path.join(box.root, "repo"), { env: box.env, commit: false });
  fs.writeFileSync(path.join(repo, "new.js"), LIB);
  assert.deepEqual(runStopGate(box, repo).out, {});
  assert.deepEqual(limitsOfLastRun(box), [1500, 1000, 1000, 2500, 2500, 2500, 2500, 2500]);
});

test("runStopGate reads the verdict of the hook also when each git call needs longer than the limits of the hook", (t) => {
  const box = sandbox(t);
  const repo = repoIn(box);
  append(repo, "src/lib.js", `it${ONLY}('focused', () => {});\n`);
  const slow = withGitPreload(box, "slow-git", "return options.timeout < 10_000 ? timedOut() : native(command, args, options);");
  const { out, stderr } = runStopGate(slow, repo);
  assert.equal(stderr, "");
  assert.match(out.reason, /src\/lib\.js: detected focused test/);
});
