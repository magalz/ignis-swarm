import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ACTIVE_DIR, MANIFEST_FILE, WORKSPACE_STATE_DIR } from "../scripts/lib/workspace-state.mjs";
import { describeRun, initGitRepo, mkTemp, runGit, runNode } from "./helpers.mjs";

const CLI_ENTRY = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "scripts",
  "ignis-workspace.mjs"
);

function runCli(args, { cwd, input, env } = {}) {
  return runNode(CLI_ENTRY, args, { cwd, input, env });
}

// Git writes one trace file per process it starts, its own child processes included.
function countGit(env, fn) {
  const trace = mkTemp("ignis-git-trace-");
  try {
    const result = fn({ ...env, GIT_TRACE2_EVENT: trace });
    return { result, count: fs.readdirSync(trace).length };
  } finally {
    fs.rmSync(trace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

function sampleManifest(overrides = {}) {
  return {
    sliceId: "agyswm-92",
    title: "Implement workspace CLI",
    goalArchetype: "build",
    executionMode: "swarm",
    status: "prepared",
    modifiers: ["refactor"],
    baseSha: "a1b2c3d",
    branch: "main",
    trackerIds: ["AGYSWM-92"],
    planReviewVerdict: "PASS",
    planPath: "plan.md",
    briefPaths: ["briefs/w0.md"],
    ...overrides,
  };
}

function prepareManifest(overrides = {}) {
  return {
    sliceId: "agyswm-97",
    title: "Prepare workspace plan",
    goalArchetype: "build",
    executionMode: "swarm",
    status: "prepared",
    modifiers: [],
    trackerIds: ["AGYSWM-97"],
    planReviewVerdict: "PASS",
    ...overrides,
  };
}

function writePrepareInputs(dir, { manifestText, planText = "# Plan\n", briefs } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const manifestFile = path.join(dir, "manifest.json");
  fs.writeFileSync(manifestFile, manifestText ?? JSON.stringify(prepareManifest()));
  const planFile = path.join(dir, "plan.md");
  fs.writeFileSync(planFile, planText);
  let briefsDir = null;
  if (briefs) {
    briefsDir = path.join(dir, "briefs");
    fs.mkdirSync(briefsDir, { recursive: true });
    for (const [name, text] of Object.entries(briefs)) {
      fs.writeFileSync(path.join(briefsDir, name), text);
    }
  }
  return { manifestFile, planFile, briefsDir };
}

function prepareCommand(inputs, cwd, extra = []) {
  const args = ["prepare", "--manifest", inputs.manifestFile, "--plan", inputs.planFile, "--cwd", cwd];
  if (inputs.briefsDir) args.push("--briefs-dir", inputs.briefsDir);
  return args.concat(extra);
}

function removeTree(target) {
  fs.rmSync(target, { recursive: true, force: true, maxRetries: 15, retryDelay: 200 });
}

function comparablePath(target) {
  const resolved = path.resolve(target);
  return process.platform === "darwin" ? fs.realpathSync(resolved) : resolved;
}

function initWithBadManifest(root) {
  const init = runCli(["init", "--cwd", root, "--json"]);
  assert.equal(init.status, 0, describeRun(init));
  const manifestPath = path.join(root, WORKSPACE_STATE_DIR, ACTIVE_DIR, MANIFEST_FILE);
  fs.writeFileSync(manifestPath, JSON.stringify({ version: 1, sliceId: "BAD" }));
}

test("write-manifest --auto-git keeps the stored baseSha and branch for the same sliceId", (t) => {
  const base = mkTemp("ignis-ws-cli-base-");
  t.after(() => removeTree(base));
  const repo = path.join(base, "repo");
  initGitRepo(repo, { files: { "README.md": "hello\n" } });
  const firstHead = runGit(repo, ["rev-parse", "HEAD"]);

  const first = runCli(["write-manifest", "--stdin", "--cwd", repo, "--auto-git", "--json"], {
    input: JSON.stringify(sampleManifest({ baseSha: undefined, branch: undefined })),
  });
  assert.equal(first.status, 0, first.stderr);
  const firstJson = JSON.parse(first.stdout);
  assert.equal(firstJson.manifest.baseSha, firstHead);
  assert.equal(firstJson.manifest.branch, "main");

  fs.writeFileSync(path.join(repo, "second.txt"), "two\n");
  runGit(repo, ["add", "-A"]);
  runGit(repo, ["commit", "-m", "second commit"]);
  runGit(repo, ["checkout", "-b", "feature"]);
  const secondHead = runGit(repo, ["rev-parse", "HEAD"]);
  assert.notEqual(secondHead, firstHead);

  const second = runCli(["write-manifest", "--stdin", "--cwd", repo, "--auto-git", "--json"], {
    input: JSON.stringify(sampleManifest({ baseSha: undefined, branch: undefined, title: "Updated title" })),
  });
  assert.equal(second.status, 0, second.stderr);
  const secondJson = JSON.parse(second.stdout);
  assert.equal(secondJson.manifest.title, "Updated title");
  assert.equal(secondJson.manifest.baseSha, firstHead);
  assert.equal(secondJson.manifest.branch, "main");
});

test("write-manifest without --replace or --auto-git keeps the stored baseSha and branch for the same sliceId", (t) => {
  const base = mkTemp("ignis-ws-cli-no-auto-git-");
  t.after(() => removeTree(base));
  const repo = path.join(base, "repo");
  initGitRepo(repo, { files: { "README.md": "hello\n" } });
  const firstHead = runGit(repo, ["rev-parse", "HEAD"]);

  const first = runCli(["write-manifest", "--stdin", "--cwd", repo, "--auto-git", "--json"], {
    input: JSON.stringify(sampleManifest({ baseSha: undefined, branch: undefined })),
  });
  assert.equal(first.status, 0, first.stderr);
  const firstJson = JSON.parse(first.stdout);
  assert.equal(firstJson.manifest.baseSha, firstHead);
  assert.equal(firstJson.manifest.branch, "main");

  fs.writeFileSync(path.join(repo, "second.txt"), "two\n");
  runGit(repo, ["add", "-A"]);
  runGit(repo, ["commit", "-m", "second commit"]);
  runGit(repo, ["checkout", "-b", "feature"]);
  const secondHead = runGit(repo, ["rev-parse", "HEAD"]);
  assert.notEqual(secondHead, firstHead);

  const second = runCli(["write-manifest", "--stdin", "--cwd", repo, "--json"], {
    input: JSON.stringify(sampleManifest({ baseSha: undefined, branch: undefined, title: "Updated title" })),
  });
  assert.equal(second.status, 0, second.stderr);
  const secondJson = JSON.parse(second.stdout);
  assert.equal(secondJson.manifest.title, "Updated title");
  assert.equal(secondJson.manifest.baseSha, firstHead);
  assert.equal(secondJson.manifest.branch, "main");
});

test("write-manifest --auto-git lets an explicit baseSha replace the stored one", (t) => {
  const base = mkTemp("ignis-ws-cli-explicit-");
  t.after(() => removeTree(base));
  const repo = path.join(base, "repo");
  initGitRepo(repo, { files: { "README.md": "hello\n" } });

  const first = runCli(["write-manifest", "--stdin", "--cwd", repo, "--auto-git", "--json"], {
    input: JSON.stringify(sampleManifest({ baseSha: undefined, branch: undefined })),
  });
  assert.equal(first.status, 0, first.stderr);

  const explicitSha = "0123456789abcdef0123456789abcdef01234567";
  const second = runCli(["write-manifest", "--stdin", "--cwd", repo, "--auto-git", "--json"], {
    input: JSON.stringify(sampleManifest({ baseSha: explicitSha, branch: undefined })),
  });
  assert.equal(second.status, 0, second.stderr);
  const secondJson = JSON.parse(second.stdout);
  assert.equal(secondJson.manifest.baseSha, explicitSha);
  assert.equal(secondJson.manifest.branch, "main");
});

test("write-manifest --replace --auto-git on the same sliceId keeps the stored baseSha and branch and archives the prior plan", (t) => {
  const base = mkTemp("ignis-ws-cli-replace-");
  t.after(() => removeTree(base));
  const repo = path.join(base, "repo");
  initGitRepo(repo, { files: { "README.md": "hello\n" } });
  const firstHead = runGit(repo, ["rev-parse", "HEAD"]);

  const first = runCli(["write-manifest", "--stdin", "--cwd", repo, "--auto-git", "--json"], {
    input: JSON.stringify(sampleManifest({ baseSha: undefined, branch: undefined })),
  });
  assert.equal(first.status, 0, first.stderr);
  const firstJson = JSON.parse(first.stdout);
  assert.equal(firstJson.manifest.baseSha, firstHead);
  assert.equal(firstJson.manifest.branch, "main");

  fs.writeFileSync(path.join(repo, "second.txt"), "two\n");
  runGit(repo, ["add", "-A"]);
  runGit(repo, ["commit", "-m", "second commit"]);
  runGit(repo, ["checkout", "-b", "feature"]);
  const secondHead = runGit(repo, ["rev-parse", "HEAD"]);
  assert.notEqual(secondHead, firstHead);

  const replaced = runCli(["write-manifest", "--stdin", "--cwd", repo, "--auto-git", "--replace", "--json"], {
    input: JSON.stringify(sampleManifest({ baseSha: undefined, branch: undefined, title: "Replaced title" })),
  });
  assert.equal(replaced.status, 0, replaced.stderr);
  const replacedJson = JSON.parse(replaced.stdout);
  assert.equal(replacedJson.manifest.baseSha, firstHead);
  assert.equal(replacedJson.manifest.branch, "main");
  assert.equal(replacedJson.archivedPrevious.archived, true);
});

test("write-manifest --replace --auto-git on a different sliceId probes git and archives the prior plan", (t) => {
  const base = mkTemp("ignis-ws-cli-replace-other-slice-");
  t.after(() => removeTree(base));
  const repo = path.join(base, "repo");
  initGitRepo(repo, { files: { "README.md": "hello\n" } });
  const firstHead = runGit(repo, ["rev-parse", "HEAD"]);

  const first = runCli(["write-manifest", "--stdin", "--cwd", repo, "--auto-git", "--json"], {
    input: JSON.stringify(sampleManifest({ baseSha: undefined, branch: undefined })),
  });
  assert.equal(first.status, 0, first.stderr);
  assert.equal(JSON.parse(first.stdout).manifest.baseSha, firstHead);

  fs.writeFileSync(path.join(repo, "second.txt"), "two\n");
  runGit(repo, ["add", "-A"]);
  runGit(repo, ["commit", "-m", "second commit"]);
  runGit(repo, ["checkout", "-b", "feature"]);
  const secondHead = runGit(repo, ["rev-parse", "HEAD"]);
  assert.notEqual(secondHead, firstHead);

  const replaced = runCli(["write-manifest", "--stdin", "--cwd", repo, "--auto-git", "--replace", "--json"], {
    input: JSON.stringify(sampleManifest({ sliceId: "agyswm-98", baseSha: undefined, branch: undefined, title: "Other slice title" })),
  });
  assert.equal(replaced.status, 0, replaced.stderr);
  const replacedJson = JSON.parse(replaced.stdout);
  assert.equal(replacedJson.manifest.baseSha, secondHead);
  assert.equal(replacedJson.manifest.branch, "feature");
  assert.equal(replacedJson.archivedPrevious.archived, true);
});

test("write-manifest --file accepts a manifest with a UTF-8 BOM", (t) => {
  const base = mkTemp("ignis-ws-cli-bom-");
  t.after(() => removeTree(base));
  const repo = path.join(base, "repo");
  fs.mkdirSync(repo, { recursive: true });
  const manifestFile = path.join(base, "manifest.json");
  fs.writeFileSync(manifestFile, `\uFEFF${JSON.stringify(sampleManifest())}`, "utf8");

  const res = runCli(["write-manifest", "--file", manifestFile, "--cwd", repo, "--json"]);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(JSON.parse(res.stdout).manifest.sliceId, sampleManifest().sliceId);
});

test("write-manifest rejects non-object JSON input with a clear message", (t) => {
  const base = mkTemp("ignis-ws-cli-not-object-");
  t.after(() => removeTree(base));

  for (const value of [null, [], "text"]) {
    const input = JSON.stringify(value);
    for (const autoGit of [false, true]) {
      const args = ["write-manifest", "--stdin", "--cwd", base];
      if (autoGit) args.push("--auto-git");
      const res = runCli(args, { input });
      const label = `${input} (auto-git: ${autoGit})`;
      assert.equal(res.status, 1, label);
      assert.match(res.stderr, /manifest input must be a JSON object/, label);
      assert.doesNotMatch(res.stderr, /TypeError/, label);
    }
  }
});

test("write-manifest rejects broken JSON with an invalid manifest JSON message", (t) => {
  const base = mkTemp("ignis-ws-cli-bad-json-");
  t.after(() => removeTree(base));

  const res = runCli(["write-manifest", "--stdin", "--cwd", base], { input: "{not-json" });
  assert.equal(res.status, 1);
  assert.match(res.stderr, /^invalid manifest JSON:/);
});

test("archive in a folder without a plan fails unless --allow-missing is given", (t) => {
  const base = mkTemp("ignis-ws-cli-empty-archive-");
  t.after(() => removeTree(base));
  const root = comparablePath(base);

  const plain = runCli(["archive"], { cwd: base });
  assert.equal(plain.status, 1);
  assert.ok(plain.stderr.includes(root), plain.stderr);

  const asJson = runCli(["archive", "--json"], { cwd: base });
  assert.equal(asJson.status, 1);
  assert.deepEqual(JSON.parse(asJson.stdout), { archived: false, root });

  const allowed = runCli(["archive", "--allow-missing"], { cwd: base });
  assert.equal(allowed.status, 0, allowed.stderr);
  assert.ok(allowed.stdout.includes(root), allowed.stdout);

  const allowedJson = runCli(["archive", "--allow-missing", "--json"], { cwd: base });
  assert.equal(allowedJson.status, 0, allowedJson.stderr);
  assert.deepEqual(JSON.parse(allowedJson.stdout), { archived: false, root });
});

test("archive moves an invalid manifest aside instead of crashing", (t) => {
  const base = mkTemp("ignis-ws-cli-invalid-archive-");
  t.after(() => removeTree(base));

  const plainDir = path.join(base, "plain");
  initWithBadManifest(plainDir);
  const plain = runCli(["archive", "--cwd", plainDir]);
  assert.equal(plain.status, 0, plain.stderr);
  assert.match(plain.stdout, /archived: invalid manifest/);
  assert.match(plain.stdout, /archiveDir: /);

  const jsonDir = path.join(base, "json");
  initWithBadManifest(jsonDir);
  const asJson = runCli(["archive", "--cwd", jsonDir, "--json"]);
  assert.equal(asJson.status, 0, asJson.stderr);
  const parsed = JSON.parse(asJson.stdout);
  assert.equal(parsed.archived, true);
  assert.equal(parsed.invalid, true);
  assert.equal(parsed.manifest, null);

  const status = runCli(["status", "--cwd", jsonDir, "--json"]);
  assert.equal(status.status, 0, status.stderr);
  assert.equal(JSON.parse(status.stdout).active, false);
});

test("--help prints usage and exits 0 with or without a command", (t) => {
  const base = mkTemp("ignis-ws-cli-help-");
  t.after(() => removeTree(base));

  for (const args of [["--help"], ["-h"], ["archive", "--help"]]) {
    const res = runCli(args, { cwd: base });
    assert.equal(res.status, 0, `${args.join(" ")}: ${res.stderr}`);
    assert.match(res.stdout, /usage: ignis-workspace/);
  }

  const noArgs = runCli([], { cwd: base });
  assert.equal(noArgs.status, 2);
  assert.match(noArgs.stdout, /usage: ignis-workspace/);
});

test("init refuses --allow-missing", (t) => {
  const base = mkTemp("ignis-ws-cli-flag-");
  t.after(() => removeTree(base));

  const res = runCli(["init", "--allow-missing"], { cwd: base });
  assert.equal(res.status, 1);
  assert.match(res.stderr, /Unknown flag: --allow-missing/);
});

test("prepare creates the plan, briefs and auto-git fields in one step", (t) => {
  const base = mkTemp("ignis-ws-cli-prepare-");
  t.after(() => removeTree(base));
  const repo = path.join(base, "repo");
  initGitRepo(repo, { files: { "README.md": "hello\n" } });
  const head = runGit(repo, ["rev-parse", "HEAD"]);
  const inputs = writePrepareInputs(path.join(base, "inputs"), {
    planText: "# Prepared plan\n",
    briefs: { "T1.md": "brief one\n", "T0.md": "brief zero\n" },
  });

  const res = runCli(prepareCommand(inputs, repo, ["--auto-git", "--json"]));
  assert.equal(res.status, 0, res.stderr);
  const parsed = JSON.parse(res.stdout);
  assert.equal(parsed.manifest.status, "prepared");
  assert.equal(parsed.manifest.planPath, "plan.md");
  assert.deepEqual(parsed.manifest.briefPaths, ["briefs/T0.md", "briefs/T1.md"]);
  assert.equal(parsed.manifest.baseSha, head);
  assert.equal(parsed.manifest.branch, "main");

  const activeDir = path.join(repo, WORKSPACE_STATE_DIR, ACTIVE_DIR);
  assert.equal(fs.readFileSync(path.join(activeDir, "plan.md"), "utf8"), "# Prepared plan\n");
  assert.equal(fs.readFileSync(path.join(activeDir, "briefs", "T0.md"), "utf8"), "brief zero\n");
  assert.equal(fs.readFileSync(path.join(activeDir, "briefs", "T1.md"), "utf8"), "brief one\n");
});

test("prepare --auto-git keeps the stored baseSha and branch when the same sliceId is planned again", (t) => {
  const base = mkTemp("ignis-ws-cli-prepare-carry-");
  t.after(() => removeTree(base));
  const repo = path.join(base, "repo");
  initGitRepo(repo, { files: { "README.md": "hello\n" } });
  const firstHead = runGit(repo, ["rev-parse", "HEAD"]);

  const firstInputs = writePrepareInputs(path.join(base, "first"), { planText: "# First\n" });
  const first = runCli(prepareCommand(firstInputs, repo, ["--auto-git", "--json"]));
  assert.equal(first.status, 0, first.stderr);
  const firstJson = JSON.parse(first.stdout);
  assert.equal(firstJson.manifest.baseSha, firstHead);
  assert.equal(firstJson.manifest.branch, "main");

  fs.writeFileSync(path.join(repo, "second.txt"), "two\n");
  runGit(repo, ["add", "-A"]);
  runGit(repo, ["commit", "-m", "second commit"]);
  runGit(repo, ["checkout", "-b", "feature"]);
  const secondHead = runGit(repo, ["rev-parse", "HEAD"]);
  assert.notEqual(secondHead, firstHead);

  const secondInputs = writePrepareInputs(path.join(base, "second"), {
    manifestText: JSON.stringify(prepareManifest({ title: "Replanned title" })),
    planText: "# Second\n",
  });
  const second = runCli(prepareCommand(secondInputs, repo, ["--auto-git", "--json"]));
  assert.equal(second.status, 0, second.stderr);
  const secondJson = JSON.parse(second.stdout);
  assert.equal(secondJson.manifest.title, "Replanned title");
  assert.equal(secondJson.manifest.baseSha, firstHead);
  assert.equal(secondJson.manifest.branch, "main");
  assert.equal(secondJson.archivedPrevious.archived, true);
});

test("prepare lets a manifest that sets baseSha or branch replace the stored one", (t) => {
  const base = mkTemp("ignis-ws-cli-prepare-explicit-");
  t.after(() => removeTree(base));
  const repo = path.join(base, "repo");
  initGitRepo(repo, { files: { "README.md": "hello\n" } });
  const firstHead = runGit(repo, ["rev-parse", "HEAD"]);

  const firstInputs = writePrepareInputs(path.join(base, "first"), { planText: "# First\n" });
  const first = runCli(prepareCommand(firstInputs, repo, ["--auto-git", "--json"]));
  assert.equal(first.status, 0, first.stderr);
  assert.equal(JSON.parse(first.stdout).manifest.baseSha, firstHead);

  fs.writeFileSync(path.join(repo, "second.txt"), "two\n");
  runGit(repo, ["add", "-A"]);
  runGit(repo, ["commit", "-m", "second commit"]);
  runGit(repo, ["checkout", "-b", "feature"]);
  assert.notEqual(runGit(repo, ["rev-parse", "HEAD"]), firstHead);

  const explicitSha = "0123456789abcdef0123456789abcdef01234567";
  const secondInputs = writePrepareInputs(path.join(base, "second"), {
    manifestText: JSON.stringify(prepareManifest({ baseSha: explicitSha, title: "Explicit title" })),
    planText: "# Second\n",
  });
  const second = runCli(prepareCommand(secondInputs, repo, ["--auto-git", "--json"]));
  assert.equal(second.status, 0, second.stderr);
  const secondJson = JSON.parse(second.stdout);
  assert.equal(secondJson.manifest.baseSha, explicitSha);
  assert.equal(secondJson.manifest.branch, "main");
});

test("prepare --auto-git reads git again when the active plan has a different sliceId", (t) => {
  const base = mkTemp("ignis-ws-cli-prepare-other-slice-");
  t.after(() => removeTree(base));
  const repo = path.join(base, "repo");
  initGitRepo(repo, { files: { "README.md": "hello\n" } });
  const firstHead = runGit(repo, ["rev-parse", "HEAD"]);

  const firstInputs = writePrepareInputs(path.join(base, "first"), { planText: "# First\n" });
  const first = runCli(prepareCommand(firstInputs, repo, ["--auto-git", "--json"]));
  assert.equal(first.status, 0, first.stderr);
  assert.equal(JSON.parse(first.stdout).manifest.baseSha, firstHead);

  fs.writeFileSync(path.join(repo, "second.txt"), "two\n");
  runGit(repo, ["add", "-A"]);
  runGit(repo, ["commit", "-m", "second commit"]);
  runGit(repo, ["checkout", "-b", "feature"]);
  const secondHead = runGit(repo, ["rev-parse", "HEAD"]);
  assert.notEqual(secondHead, firstHead);

  const secondInputs = writePrepareInputs(path.join(base, "second"), {
    manifestText: JSON.stringify(prepareManifest({ sliceId: "agyswm-98", title: "Other slice" })),
    planText: "# Second\n",
  });
  const second = runCli(prepareCommand(secondInputs, repo, ["--auto-git", "--json"]));
  assert.equal(second.status, 0, second.stderr);
  const secondJson = JSON.parse(second.stdout);
  assert.equal(secondJson.manifest.baseSha, secondHead);
  assert.equal(secondJson.manifest.branch, "feature");
});

test("prepare without --auto-git keeps the stored baseSha and branch for the same sliceId", (t) => {
  const base = mkTemp("ignis-ws-cli-prepare-no-auto-git-");
  t.after(() => removeTree(base));
  const repo = path.join(base, "repo");
  initGitRepo(repo, { files: { "README.md": "hello\n" } });
  const firstHead = runGit(repo, ["rev-parse", "HEAD"]);

  const firstInputs = writePrepareInputs(path.join(base, "first"), { planText: "# First\n" });
  const first = runCli(prepareCommand(firstInputs, repo, ["--auto-git", "--json"]));
  assert.equal(first.status, 0, first.stderr);
  assert.equal(JSON.parse(first.stdout).manifest.baseSha, firstHead);

  fs.writeFileSync(path.join(repo, "second.txt"), "two\n");
  runGit(repo, ["add", "-A"]);
  runGit(repo, ["commit", "-m", "second commit"]);
  runGit(repo, ["checkout", "-b", "feature"]);

  const secondInputs = writePrepareInputs(path.join(base, "second"), {
    manifestText: JSON.stringify(prepareManifest({ title: "No auto git title" })),
    planText: "# Second\n",
  });
  const second = runCli(prepareCommand(secondInputs, repo, ["--json"]));
  assert.equal(second.status, 0, second.stderr);
  const secondJson = JSON.parse(second.stdout);
  assert.equal(secondJson.manifest.baseSha, firstHead);
  assert.equal(secondJson.manifest.branch, "main");
});

test("prepare ignores system files in the briefs folder", (t) => {
  const base = mkTemp("ignis-ws-cli-prepare-system-");
  t.after(() => removeTree(base));
  const root = path.join(base, "root");
  fs.mkdirSync(root, { recursive: true });
  const briefs = {
    "T0.md": "zero\n",
    "T1.md": "one\n",
    ".DS_Store": "junk\n",
    "THUMBS.DB": "junk\n",
    "Desktop.INI": "junk\n",
    ".gitkeep": "",
  };
  const inputs = writePrepareInputs(path.join(base, "inputs"), { planText: "# System files\n", briefs });
  fs.mkdirSync(path.join(inputs.briefsDir, ".cache"));

  const res = runCli(prepareCommand(inputs, root, ["--json"]));
  assert.equal(res.status, 0, res.stderr);
  const parsed = JSON.parse(res.stdout);
  assert.deepEqual(parsed.manifest.briefPaths, ["briefs/T0.md", "briefs/T1.md"]);
  const activeBriefs = path.join(root, WORKSPACE_STATE_DIR, ACTIVE_DIR, "briefs");
  assert.deepEqual(fs.readdirSync(activeBriefs).sort(), ["T0.md", "T1.md"]);

  const plainInputs = writePrepareInputs(path.join(base, "plain-inputs"), {
    planText: "# Plain files\n",
    briefs,
  });
  fs.mkdirSync(path.join(plainInputs.briefsDir, ".cache"));
  const plain = runCli(prepareCommand(plainInputs, root));
  assert.equal(plain.status, 0, plain.stderr);
  assert.match(plain.stdout, /^briefs: 2$/m);
});

test("prepare without --briefs-dir creates an empty briefs folder", (t) => {
  const base = mkTemp("ignis-ws-cli-prepare-no-briefs-");
  t.after(() => removeTree(base));
  const root = path.join(base, "root");
  fs.mkdirSync(root, { recursive: true });
  const inputs = writePrepareInputs(path.join(base, "inputs"), { planText: "# No briefs\n" });

  const res = runCli(prepareCommand(inputs, root, ["--json"]));
  assert.equal(res.status, 0, res.stderr);
  const parsed = JSON.parse(res.stdout);
  assert.deepEqual(parsed.manifest.briefPaths, []);
  const briefsDir = path.join(root, WORKSPACE_STATE_DIR, ACTIVE_DIR, "briefs");
  assert.ok(fs.statSync(briefsDir).isDirectory());
  assert.deepEqual(fs.readdirSync(briefsDir), []);
});

test("prepare archives the previous plan before activating the new one", (t) => {
  const base = mkTemp("ignis-ws-cli-prepare-archive-");
  t.after(() => removeTree(base));
  const root = path.join(base, "root");
  fs.mkdirSync(root, { recursive: true });
  const firstInputs = writePrepareInputs(path.join(base, "first"), { planText: "old plan\n" });
  const first = runCli(prepareCommand(firstInputs, root, ["--json"]));
  assert.equal(first.status, 0, first.stderr);
  const secondInputs = writePrepareInputs(path.join(base, "second"), { planText: "new plan\n" });

  const second = runCli(prepareCommand(secondInputs, root, ["--json"]));
  assert.equal(second.status, 0, second.stderr);
  const parsed = JSON.parse(second.stdout);
  assert.equal(parsed.archivedPrevious.archived, true);
  assert.equal(fs.readFileSync(path.join(root, WORKSPACE_STATE_DIR, ACTIVE_DIR, "plan.md"), "utf8"), "new plan\n");
  assert.equal(fs.readFileSync(path.join(parsed.archivedPrevious.archiveDir, "plan.md"), "utf8"), "old plan\n");
});

test("prepare plain output reports the brief count and the archived previous plan", (t) => {
  const base = mkTemp("ignis-ws-cli-prepare-plain-");
  t.after(() => removeTree(base));
  const root = path.join(base, "root");
  fs.mkdirSync(root, { recursive: true });
  const inputs = writePrepareInputs(path.join(base, "inputs"), {
    planText: "# Plan\n",
    briefs: { "T0.md": "zero\n", "T1.md": "one\n" },
  });

  const first = runCli(prepareCommand(inputs, root));
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /^briefs: 2$/m);
  assert.doesNotMatch(first.stdout, /^archivedPrevious: /m);

  const second = runCli(prepareCommand(inputs, root));
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, /^briefs: 2$/m);
  assert.match(second.stdout, /^archivedPrevious: /m);
});

test("prepare rejects invalid inputs before touching the workspace state", (t) => {
  const base = mkTemp("ignis-ws-cli-prepare-errors-");
  t.after(() => removeTree(base));

  const failures = [
    {
      name: "missing --manifest",
      run: (root, inputs) => runCli(["prepare", "--plan", inputs.planFile, "--cwd", root]),
      message: /manifest/i,
    },
    {
      name: "missing --plan",
      run: (root, inputs) => runCli(["prepare", "--manifest", inputs.manifestFile, "--cwd", root]),
      message: /plan/i,
    },
    {
      name: "manifest path missing",
      run: (root, inputs) => runCli([
        "prepare",
        "--manifest",
        path.join(path.dirname(inputs.manifestFile), "missing-manifest.json"),
        "--plan",
        inputs.planFile,
        "--cwd",
        root,
      ]),
      message: /missing-manifest\.json/,
    },
    {
      name: "empty plan file",
      inputs: { planText: "" },
      run: (root, inputs) => runCli(prepareCommand(inputs, root)),
      message: /plan file is empty/,
    },
    {
      name: "broken manifest JSON",
      inputs: { manifestText: "{not-json" },
      run: (root, inputs) => runCli(prepareCommand(inputs, root)),
      message: /invalid manifest JSON/,
    },
    {
      name: "manifest null",
      inputs: { manifestText: "null" },
      run: (root, inputs) => runCli(prepareCommand(inputs, root)),
      message: /manifest input must be a JSON object/,
    },
    {
      name: "briefs folder holds notes.txt",
      inputs: { briefs: { "notes.txt": "notes\n" } },
      run: (root, inputs) => runCli(prepareCommand(inputs, root)),
      message: /notes\.txt/,
    },
    {
      name: "briefs folder holds a sub-folder",
      inputs: {
        briefs: { "T1.md": "one\n" },
        after: (inputs) => fs.mkdirSync(path.join(inputs.briefsDir, "extra-folder")),
      },
      run: (root, inputs) => runCli(prepareCommand(inputs, root)),
      message: /extra-folder/,
    },
    {
      name: "manifest executionMode mixed",
      inputs: { manifestText: JSON.stringify(prepareManifest({ executionMode: "mixed" })) },
      run: (root, inputs) => runCli(prepareCommand(inputs, root)),
      message: /executionMode/,
    },
    {
      name: "manifest handoffPath",
      inputs: { manifestText: JSON.stringify(prepareManifest({ handoffPath: "handoff.md" })) },
      run: (root, inputs) => runCli(prepareCommand(inputs, root)),
      message: /handoffPath/,
    },
  ];

  for (const [index, failure] of failures.entries()) {
    const dir = path.join(base, `case-${index}`);
    const root = path.join(dir, "root");
    fs.mkdirSync(root, { recursive: true });
    const inputs = writePrepareInputs(path.join(dir, "inputs"), failure.inputs ?? {});
    failure.inputs?.after?.(inputs);
    const res = failure.run(root, inputs);
    assert.equal(res.status, 1, `${failure.name}: ${res.stderr}`);
    assert.match(res.stderr, failure.message, failure.name);
    assert.equal(fs.existsSync(path.join(root, WORKSPACE_STATE_DIR)), false, failure.name);
  }

  const seedDir = path.join(base, "prior-plan");
  const priorRoot = path.join(seedDir, "root");
  fs.mkdirSync(priorRoot, { recursive: true });
  const priorManifest = path.join(seedDir, "manifest.json");
  fs.writeFileSync(priorManifest, JSON.stringify(sampleManifest()));
  const seeded = runCli(["write-manifest", "--file", priorManifest, "--cwd", priorRoot, "--json"]);
  assert.equal(seeded.status, 0, describeRun(seeded));
  const activeDir = path.join(priorRoot, WORKSPACE_STATE_DIR, ACTIVE_DIR);
  const planBefore = "existing plan\n";
  fs.writeFileSync(path.join(activeDir, "plan.md"), planBefore);
  const manifestBefore = fs.readFileSync(path.join(activeDir, MANIFEST_FILE), "utf8");

  const badInputs = writePrepareInputs(path.join(seedDir, "inputs"), { planText: "   \n" });
  const refused = runCli(prepareCommand(badInputs, priorRoot));
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /plan file is empty/);
  assert.equal(fs.readFileSync(path.join(activeDir, MANIFEST_FILE), "utf8"), manifestBefore);
  assert.equal(fs.readFileSync(path.join(activeDir, "plan.md"), "utf8"), planBefore);
  assert.equal(fs.existsSync(path.join(priorRoot, WORKSPACE_STATE_DIR, "archive")), false);
  const stateEntries = fs.readdirSync(path.join(priorRoot, WORKSPACE_STATE_DIR));
  assert.equal(stateEntries.some((entry) => entry.startsWith(".staging-")), false);
});

test("prepare accepts a manifest with a UTF-8 BOM", (t) => {
  const base = mkTemp("ignis-ws-cli-prepare-bom-");
  t.after(() => removeTree(base));
  const root = path.join(base, "root");
  fs.mkdirSync(root, { recursive: true });
  const inputs = writePrepareInputs(path.join(base, "inputs"), {
    manifestText: `\uFEFF${JSON.stringify(prepareManifest())}`,
  });

  const res = runCli(prepareCommand(inputs, root, ["--json"]));
  assert.equal(res.status, 0, res.stderr);
  assert.equal(JSON.parse(res.stdout).manifest.sliceId, "agyswm-97");
});

test("status plain output shows the plan review verdict", (t) => {
  const base = mkTemp("ignis-ws-cli-verdict-");
  t.after(() => removeTree(base));

  const passRoot = path.join(base, "pass");
  fs.mkdirSync(passRoot, { recursive: true });
  const passInputs = writePrepareInputs(path.join(base, "pass-inputs"), { planText: "# Plan\n" });
  const preparedPass = runCli(prepareCommand(passInputs, passRoot, ["--json"]));
  assert.equal(preparedPass.status, 0, preparedPass.stderr);
  const pass = runCli(["status", "--cwd", passRoot]);
  assert.equal(pass.status, 0, pass.stderr);
  assert.match(pass.stdout, /^planReviewVerdict: PASS$/m);

  const noneRoot = path.join(base, "none");
  fs.mkdirSync(noneRoot, { recursive: true });
  const noneInputs = writePrepareInputs(path.join(base, "none-inputs"), {
    manifestText: JSON.stringify(prepareManifest({ planReviewVerdict: undefined })),
  });
  const preparedNone = runCli(prepareCommand(noneInputs, noneRoot, ["--json"]));
  assert.equal(preparedNone.status, 0, preparedNone.stderr);
  const none = runCli(["status", "--cwd", noneRoot]);
  assert.equal(none.status, 0, none.stderr);
  assert.match(none.stdout, /^planReviewVerdict: none$/m);
});

test("set-status rejects completed and the usage lists only prepared and in_progress", (t) => {
  const base = mkTemp("ignis-ws-cli-set-status-");
  t.after(() => removeTree(base));
  const root = path.join(base, "root");
  fs.mkdirSync(root, { recursive: true });
  const manifestFile = path.join(base, "manifest.json");
  fs.writeFileSync(manifestFile, JSON.stringify(sampleManifest()));
  const seeded = runCli(["write-manifest", "--file", manifestFile, "--cwd", root, "--json"]);
  assert.equal(seeded.status, 0, describeRun(seeded));

  const completed = runCli(["set-status", "completed", "--cwd", root]);
  assert.equal(completed.status, 1);

  const missing = runCli(["set-status", "--cwd", root]);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /prepared\s*\|\s*in_progress/);
  assert.doesNotMatch(missing.stderr, /completed/);

  const usage = runCli(["--help"], { cwd: base });
  assert.equal(usage.status, 0, usage.stderr);
  assert.match(usage.stdout, /set-status <prepared\s*\|\s*in_progress>/);
  assert.doesNotMatch(usage.stdout, /completed/);
});

test("init refuses prepare-only flags", (t) => {
  const base = mkTemp("ignis-ws-cli-prepare-flag-");
  t.after(() => removeTree(base));

  const res = runCli(["init", "--manifest", "x"], { cwd: base });
  assert.equal(res.status, 1);
  assert.match(res.stderr, /Unknown flag: --manifest/);
});

test("set-status enforces transition matrix and strips archive fields on reactivation", (t) => {
  const base = mkTemp("ignis-ws-cli-transitions-");
  t.after(() => removeTree(base));
  const root = path.join(base, "root");
  fs.mkdirSync(root, { recursive: true });
  const manifestFile = path.join(base, "manifest.json");
  fs.writeFileSync(manifestFile, JSON.stringify(sampleManifest({ status: "prepared" })));
  const seeded = runCli(["write-manifest", "--file", manifestFile, "--cwd", root, "--json"]);
  assert.equal(seeded.status, 0, describeRun(seeded));

  const samePrepared = runCli(["set-status", "prepared", "--cwd", root]);
  assert.equal(samePrepared.status, 1);
  assert.match(samePrepared.stderr, /invalid status transition: prepared -> prepared/);

  const started = runCli(["set-status", "in_progress", "--cwd", root, "--json"]);
  assert.equal(started.status, 0, started.stderr);
  assert.equal(JSON.parse(started.stdout).manifest.status, "in_progress");

  const manifestPath = path.join(root, WORKSPACE_STATE_DIR, ACTIVE_DIR, MANIFEST_FILE);
  const before = fs.readFileSync(manifestPath, "utf8");

  const backToPrepared = runCli(["set-status", "prepared", "--cwd", root]);
  assert.equal(backToPrepared.status, 1);
  assert.match(backToPrepared.stderr, /invalid status transition: in_progress -> prepared/);
  assert.equal(fs.readFileSync(manifestPath, "utf8"), before);

  const sameInProgress = runCli(["set-status", "in_progress", "--cwd", root]);
  assert.equal(sameInProgress.status, 1);
  assert.match(sameInProgress.stderr, /invalid status transition: in_progress -> in_progress/);
  assert.equal(fs.readFileSync(manifestPath, "utf8"), before);

  const archived = {
    ...JSON.parse(before),
    status: "archived",
    archivedAt: "2026-12-01T00:00:00.000Z",
    archiveReason: "superseded",
  };
  fs.writeFileSync(manifestPath, `${JSON.stringify(archived, null, 2)}\n`);

  const reactivated = runCli(["set-status", "prepared", "--cwd", root, "--json"]);
  assert.equal(reactivated.status, 0, reactivated.stderr);
  const reactivatedManifest = JSON.parse(reactivated.stdout).manifest;
  assert.equal(reactivatedManifest.status, "prepared");
  assert.equal("archivedAt" in reactivatedManifest, false);
  assert.equal("archiveReason" in reactivatedManifest, false);
});

test("archive rejects invalid --reason values before touching active/ and trims valid reasons", (t) => {
  const base = mkTemp("ignis-ws-cli-archive-reason-");
  t.after(() => removeTree(base));
  const root = path.join(base, "root");
  fs.mkdirSync(root, { recursive: true });
  const manifestFile = path.join(base, "manifest.json");
  fs.writeFileSync(manifestFile, JSON.stringify(sampleManifest()));
  const seeded = runCli(["write-manifest", "--file", manifestFile, "--cwd", root, "--json"]);
  assert.equal(seeded.status, 0, describeRun(seeded));

  const stateDir = path.join(root, WORKSPACE_STATE_DIR);
  const activeDir = path.join(stateDir, ACTIVE_DIR);
  const manifestPath = path.join(activeDir, MANIFEST_FILE);
  const manifestBefore = fs.readFileSync(manifestPath, "utf8");

  for (const args of [
    ["archive", "--reason", "", "--cwd", root],
    ["archive", "--reason=", "--cwd", root],
    ["archive", "--reason", "   ", "--cwd", root],
    ["archive", "--reason", "a".repeat(161), "--cwd", root],
    ["archive", "--reason", "bad\nreason", "--cwd", root],
  ]) {
    const res = runCli(args);
    assert.equal(res.status, 1, args.join(" "));
    assert.match(res.stderr, /reason/i, args.join(" "));
    assert.equal(fs.existsSync(activeDir), true);
    assert.equal(fs.readFileSync(manifestPath, "utf8"), manifestBefore);
    assert.equal(fs.existsSync(path.join(stateDir, "archive")), false);
  }

  const ok = runCli(["archive", "--reason", "  completed cleanly  ", "--cwd", root, "--json"]);
  assert.equal(ok.status, 0, ok.stderr);
  const parsed = JSON.parse(ok.stdout);
  assert.equal(parsed.archived, true);
  assert.equal(parsed.manifest.archiveReason, "completed cleanly");
});

test("write-manifest rejects empty stdin with a clear message", (t) => {
  const base = mkTemp("ignis-ws-cli-empty-stdin-");
  t.after(() => removeTree(base));

  const res = runCli(["write-manifest", "--stdin", "--cwd", base], { input: "   " });
  assert.equal(res.status, 1);
  assert.match(res.stderr, /manifest input is empty/);
});

test("init reads commit and branch with at most two git processes in every state of the repository", (t) => {
  const base = mkTemp("ignis-ws-cli-probe-");
  t.after(() => removeTree(base));
  const env = { ...process.env, GIT_CEILING_DIRECTORIES: fs.realpathSync.native(base) };
  const init = (dir) => {
    const { result, count } = countGit(env, (traced) => runCli(["init", "--cwd", dir, "--json"], { env: traced }));
    assert.equal(result.status, 0, describeRun(result));
    const { baseSha, branch } = JSON.parse(result.stdout);
    return { baseSha, branch, few: count > 0 && count <= 2 };
  };

  const plain = path.join(base, "plain");
  fs.mkdirSync(plain);
  assert.deepEqual(init(plain), { baseSha: null, branch: null, few: true });

  const unborn = initGitRepo(path.join(base, "unborn"), { commit: false });
  assert.deepEqual(init(unborn), { baseSha: "unborn", branch: "main", few: true });

  const repo = initGitRepo(path.join(base, "repo"), { files: { "README.md": "hello\n" } });
  const baseSha = runGit(repo, ["rev-parse", "HEAD"]);
  assert.deepEqual(init(repo), { baseSha, branch: "main", few: true });
  runGit(repo, ["checkout", "--detach"]);
  assert.deepEqual(init(repo), { baseSha, branch: null, few: true });
});
