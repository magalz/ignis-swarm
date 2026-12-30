import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { HEADLESS_REVIEW_MARKER } from "../hooks/lib.mjs";
import { countGit, initGitRepo, isolatedEnv, mkTemp, PATIENT_GIT, runGit, runNode, withGitPreload } from "./helpers.mjs";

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
  return calls.map((line) => JSON.parse(line));
}

/**
 * Run the hook; its git calls get 30 s, so that the speed of the machine does not decide the result, and the limit that
 * the hook set goes to GIT_CALLS. The clock of the hook stands at `startMs` and moves only with a git call: by the ms
 * that `gitMs` names for the first of its keys that is an argument of the call, or by the limit when that is shorter,
 * and then the call times out.
 */
function runStopGate(box, cwd, extra = {}, { startMs = 0, gitMs = {} } = {}) {
  const calls = path.join(box.root, GIT_CALLS);
  fs.writeFileSync(calls, "");
  const patient = `fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(options.timeout ?? null) + "\\n");
  const needed = gitMs[Object.keys(gitMs).find((arg) => args.includes(arg))] ?? 0;
  clock += Math.min(needed, options.timeout);
  if (needed > options.timeout) return timedOut();
  ${PATIENT_GIT}`;
  const clock = `const gitMs = ${JSON.stringify(gitMs)};
let clock = ${startMs};
performance.now = () => clock;`;
  const { root, env } = withGitPreload(box, "patient-git", patient, clock);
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

const OLD_ADRS = { "docs/adr/ADR-001-money.md": "# ADR-001\n", "docs/adr/ADR-002-audit.md": "# ADR-002\n" };

test("stop-gate lets the turn end when the ADR files without an INDEX are not part of the change", (t) => {
  const box = sandbox(t);
  const repo = repoIn(box, { "src/lib.js": LIB, ...OLD_ADRS });
  append(repo, "src/lib.js", "export const two = 2;\n");
  assert.deepEqual(runStopGate(box, repo).out, {});
});

for (const [name, change] of [
  ["new", (repo) => fs.writeFileSync(path.join(repo, "docs", "adr", "ADR-003-queue.md"), "# ADR-003\n")],
  ["changed", (repo) => append(repo, "docs/adr/ADR-003-queue.md", "Superseded.\n")],
  ["renamed", (repo) => fs.renameSync(path.join(repo, "docs", "adr", "ADR-009-old.md"), path.join(repo, "docs", "adr", "ADR-003-queue.md"))],
]) {
  test(`stop-gate names only the ${name} ADR file when old ones have no INDEX either`, (t) => {
    const box = sandbox(t);
    const own = { new: {}, changed: { "docs/adr/ADR-003-queue.md": "# ADR-003\n" }, renamed: { "docs/adr/ADR-009-old.md": "# ADR-009\n" } }[name];
    const repo = repoIn(box, { "src/lib.js": LIB, ...OLD_ADRS, ...own });
    change(repo);
    const { out } = runStopGate(box, repo);
    assert.equal(out.decision, "continue");
    assert.match(out.reason, /Missing docs\/adr\/INDEX\.md while decision files exist: ADR-003-queue\.md$/m);
  });
}

test("stop-gate names an ADR file that is committed but not pushed and has no row in the INDEX", (t) => {
  const box = sandbox(t);
  const repo = repoIn(box, { "src/lib.js": LIB, ...OLD_ADRS, "docs/adr/INDEX.md": "| ID |\n|---|\n" });
  runGit(repo, ["branch", "other"], { env: box.env });
  runGit(repo, ["branch", "--set-upstream-to=other"], { env: box.env });
  fs.writeFileSync(path.join(repo, "docs", "adr", "ADR-003-queue.md"), "# ADR-003\n");
  runGit(repo, ["add", "-A"], { env: box.env });
  runGit(repo, ["commit", "-qm", "queue"], { env: box.env });
  const { out } = runStopGate(box, repo);
  assert.match(out.reason, /Unindexed decision file: ADR-003-queue\.md/);
  assert.doesNotMatch(out.reason, /ADR-00[12]/);
});

test("stop-gate names an old ADR file whose row the change removed from the INDEX, and no other", (t) => {
  const box = sandbox(t);
  const index = "| ID | File |\n|---|---|\n| ADR-001 | ADR-001-money.md |\n";
  const repo = repoIn(box, { "src/lib.js": LIB, ...OLD_ADRS, "docs/adr/INDEX.md": index });
  const file = path.join(repo, "docs", "adr", "INDEX.md");

  fs.appendFileSync(file, "| ADR-010 | ADR-010-later.md |\n");
  assert.deepEqual(runStopGate(box, repo).out, {});

  fs.writeFileSync(file, "| ID | File |\n|---|---|\n");
  const emptied = runStopGate(box, repo).out.reason;
  assert.match(emptied, /Unindexed decision file: ADR-001-money\.md/);
  assert.doesNotMatch(emptied, /ADR-002/);

  fs.rmSync(file);
  assert.match(runStopGate(box, repo).out.reason, /while decision files exist: ADR-001-money\.md$/m);
});

const LISTED = "| ID | File |\n|---|---|\n| ADR-001 | ADR-001-money.md |\n| ADR-002 | ADR-002-audit.md |\n";

for (const [name, files, change] of [
  ["moved inside its folder", {}, (repo) => fs.renameSync(path.join(repo, "docs", "adr", "INDEX.md"), path.join(repo, "docs", "adr", "README.md"))],
  ["moved to another folder", {}, (repo) => fs.renameSync(path.join(repo, "docs", "adr", "INDEX.md"), path.join(repo, "docs", "decisions.md"))],
  ["emptied while git shows it as binary", { ".gitattributes": "*.md -diff\n" }, (repo) => fs.writeFileSync(path.join(repo, "docs", "adr", "INDEX.md"), "| ID |\n")],
]) {
  test(`stop-gate checks every ADR file when the INDEX was ${name}`, (t) => {
    const box = sandbox(t);
    const repo = repoIn(box, { "src/lib.js": LIB, ...OLD_ADRS, "docs/adr/INDEX.md": LISTED, ...files });
    change(repo);
    const { out } = runStopGate(box, repo);
    assert.equal(out.decision, "continue");
    assert.match(out.reason, /ADR-001-money\.md/);
    assert.match(out.reason, /ADR-002-audit\.md/);
  });
}

test("stop-gate does not ask for an old ADR file that only the row of another record named", (t) => {
  const box = sandbox(t);
  const index = (note) => `| ID | Title |\n|---|---|\n| ADR-010 | ${note} |\n`;
  const repo = repoIn(box, { "src/lib.js": LIB, ...OLD_ADRS, "docs/adr/INDEX.md": index("Supersedes ADR-002-audit.md") });
  fs.writeFileSync(path.join(repo, "docs", "adr", "INDEX.md"), index("Later"));
  assert.deepEqual(runStopGate(box, repo).out, {});
});

test("stop-gate does not ask for an old ADR file that only a sentence of the INDEX named", (t) => {
  const box = sandbox(t);
  const repo = repoIn(box, { "src/lib.js": LIB, ...OLD_ADRS, "docs/adr/INDEX.md": "See ADR-002 for the old way.\n" });
  fs.writeFileSync(path.join(repo, "docs", "adr", "INDEX.md"), "See the archive.\n");
  assert.deepEqual(runStopGate(box, repo).out, {});
});

test("stop-gate checks a new ADR file whose name git quotes", { skip: process.platform === "win32" && "Windows has no such names" }, (t) => {
  const box = sandbox(t);
  const repo = repoIn(box, { "src/lib.js": LIB, ...OLD_ADRS });
  fs.writeFileSync(path.join(repo, "docs", "adr", 'ADR-003-a"b.md'), "# ADR-003\n");
  assert.match(runStopGate(box, repo).out.reason, /ADR-003-a"b\.md/);
});

test("stop-gate names only the new BDR file when an old one has no INDEX either", (t) => {
  const box = sandbox(t);
  const repo = repoIn(box, { "src/lib.js": LIB, "docs/bdr/BDR-001-rule.md": "# BDR-001\n" });
  fs.writeFileSync(path.join(repo, "docs", "bdr", "BDR-002-limit.md"), "# BDR-002\n");
  assert.match(runStopGate(box, repo).out.reason, /Missing docs\/bdr\/INDEX\.md while decision files exist: BDR-002-limit\.md$/m);
});

test("stop-gate checks every ADR file when git is late with the base of the change", (t) => {
  const box = sandbox(t);
  const repo = repoIn(box, { "src/lib.js": LIB, ...OLD_ADRS });
  const { out } = runStopGate(withLateGit(box, "merge-base").box, repo);
  assert.match(out.reason, /while decision files exist: ADR-001-money\.md, ADR-002-audit\.md$/m);
});

test("stop-gate checks every ADR file when the diff is too large to read", (t) => {
  const box = sandbox(t);
  const repo = repoIn(box, { "src/lib.js": LIB, ...OLD_ADRS });
  fs.writeFileSync(path.join(repo, "big.txt"), `${"x".repeat(1023)}\n`.repeat(65 * 1024));
  const { out } = runStopGate(box, repo);
  assert.match(out.reason, /while decision files exist: ADR-001-money\.md, ADR-002-audit\.md$/m);
  assert.match(out.reason, /larger than 64 MB/);
});

test("stop-gate checks every ADR file when git is late with the change", (t) => {
  const box = sandbox(t);
  const repo = repoIn(box, { "src/lib.js": LIB, ...OLD_ADRS });
  const { out } = runStopGate(withLateGit(box, "diff").box, repo);
  assert.match(out.reason, /while decision files exist: ADR-001-money\.md, ADR-002-audit\.md$/m);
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

const MAIN_IDS = { conversationId: "conv-main", rootConversationId: "conv-main" };
const WORKER_IDS = { conversationId: "conv-worker", rootConversationId: "conv-main" };

/** A repository with an ADR file that is not in the INDEX and a focused test in a tracked file. */
function repoWithBothIssues(t) {
  const { box, repoDir } = repoWithUnindexedAdr(t);
  append(repoDir, "src/lib.js", `it${ONLY}('focused', () => {});\n`);
  return { box, repoDir };
}

function assertJudged({ out, stderr }, label) {
  assert.equal(out.decision, "continue", label);
  assert.match(out.reason, /ADR-001-cache\.md/, label);
  assert.match(out.reason, /src\/lib\.js: detected focused test/, label);
  assert.equal(stderr, "", label);
}

for (const [name, extra] of [
  ["whose conversation is not the root conversation", WORKER_IDS],
  ["whose conversation is not the root conversation, on a loop-break attempt", { ...WORKER_IDS, executionNum: 2 }],
  ["with isSubagent", { isSubagent: true }],
  ["with subagent", { subagent: true }],
  ["with a parentConversationId", { parentConversationId: "conv-main" }],
]) {
  test(`stop-gate lets the turn of a subagent end without git: a payload ${name}`, (t) => {
    const { box, repoDir } = repoWithBothIssues(t);
    assert.deepEqual(runStopGate(box, repoDir, extra), { out: {}, stderr: "" });
    assert.deepEqual(limitsOfLastRun(box), []);
  });
}

test("stop-gate judges the main session on the changes in the folder it shares with a subagent", (t) => {
  const { box, repoDir } = repoWithBothIssues(t);
  assert.deepEqual(runStopGate(box, repoDir, WORKER_IDS), { out: {}, stderr: "" });
  assertJudged(runStopGate(box, repoDir, MAIN_IDS));
  assert.ok(limitsOfLastRun(box).length > 0, "the main session is judged with git");
});

test("stop-gate judges a payload unless both conversation ids are non-empty strings", (t) => {
  const { box, repoDir } = repoWithBothIssues(t);
  for (const ids of [
    { conversationId: "conv-main" },
    { rootConversationId: "conv-main" },
    { conversationId: "conv-main", rootConversationId: "" },
    { conversationId: "", rootConversationId: "conv-main" },
    { conversationId: "conv-main", rootConversationId: null },
    { conversationId: "conv-main", rootConversationId: 7 },
    { conversationId: 7, rootConversationId: "conv-main" },
  ]) {
    assertJudged(runStopGate(box, repoDir, ids), JSON.stringify(ids));
  }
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

const ALMOST_LATE = { "--show-toplevel": 1400, "merge-base": 900, "core.quotePath=false": 2400 };
const ONE_SECOND_EACH = { "merge-base": 1000, "core.quotePath=false": 1000 };

test("stop-gate stops its git calls 6 s after its start when each needs almost its full limit", (t) => {
  const box = sandbox(t);
  const repo = initGitRepo(path.join(box.root, "repo"), { env: box.env, commit: false });
  fs.writeFileSync(path.join(repo, "new.test.js"), `it${ONLY}('focused', () => {});\n`);
  const { out, stderr } = runStopGate(box, repo, {}, { gitMs: ALMOST_LATE });
  assert.deepEqual(limitsOfLastRun(box), [1500, 1000, 1000, 2500, 400]);
  assert.deepEqual(out, {});
  assert.match(stderr, /^ignis-swarm stop-gate: git rev-parse --git-path index: .*ETIMEDOUT\n$/);
});

test("stop-gate counts the time before its first git call", (t) => {
  const box = sandbox(t);
  const repo = repoIn(box);
  append(repo, "src/lib.js", `it${ONLY}('focused', () => {});\n`);
  const { out } = runStopGate(box, repo, {}, { startMs: 5100.5 });
  assert.deepEqual(limitsOfLastRun(box), [899, 899, 899, 899, 899, 899]);
  assert.match(out.reason, /src\/lib\.js: detected focused test/);
});

test("stop-gate starts no git when no time is left, and lets the turn end", (t) => {
  const box = sandbox(t);
  const repo = repoIn(box);
  fs.writeFileSync(path.join(repo, "new.test.js"), `it${ONLY}('focused', () => {});\n`);

  const atDiff = runStopGate(box, repo, {}, { gitMs: ONE_SECOND_EACH });
  assert.deepEqual(limitsOfLastRun(box), [1500, 1000, 1000, 2500, 2000, 1000]);
  assert.deepEqual(atDiff.out, {});
  assert.equal(atDiff.stderr, "ignis-swarm stop-gate: git diff: not started, no time is left\n");

  const atBase = runStopGate(box, repo, {}, { startMs: 5000, gitMs: ONE_SECOND_EACH });
  assert.deepEqual(limitsOfLastRun(box), [1000]);
  assert.deepEqual(atBase.out, {});
  assert.equal(
    atBase.stderr,
    "ignis-swarm stop-gate: git merge-base HEAD @{upstream}: not started, no time is left\n" +
      "ignis-swarm stop-gate: git ls-files: not started, no time is left\n"
  );
});

test("stop-gate still asks to continue because of the ADR INDEX when no time is left for git", (t) => {
  const { box, repoDir } = repoWithUnindexedAdr(t);
  for (const [startMs, limits, action] of [
    [0, [1500, 1000, 1000, 2500, 2000, 1000], "diff"],
    [6000, [], "rev-parse --show-toplevel"],
  ]) {
    const { out, stderr } = runStopGate(box, repoDir, {}, { startMs, gitMs: ONE_SECOND_EACH });
    assert.deepEqual(limitsOfLastRun(box), limits);
    assert.equal(out.decision, "continue");
    assert.match(out.reason, /ADR-001-cache\.md/);
    assert.equal(stderr, `ignis-swarm stop-gate: git ${action}: not started, no time is left\n`);
  }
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
