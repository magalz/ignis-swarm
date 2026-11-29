import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ACTIVE_DIR, MANIFEST_FILE, WORKSPACE_STATE_DIR } from "../scripts/lib/workspace-state.mjs";
import { initGitRepo, mkTemp, runGit } from "./helpers.mjs";

const CLI_ENTRY = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "scripts",
  "ignis-workspace.mjs"
);

function runCli(args, { cwd, input } = {}) {
  return spawnSync(process.execPath, [CLI_ENTRY, ...args], {
    cwd,
    input,
    encoding: "utf8",
    windowsHide: true,
    timeout: 15_000,
  });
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
    handoffPath: "handoff.md",
    briefPaths: ["briefs/w0.md"],
    ...overrides,
  };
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
  assert.equal(init.status, 0, init.stderr);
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

test("write-manifest --replace --auto-git on the same sliceId probes git and archives the prior plan", (t) => {
  const base = mkTemp("ignis-ws-cli-replace-");
  t.after(() => removeTree(base));
  const repo = path.join(base, "repo");
  initGitRepo(repo, { files: { "README.md": "hello\n" } });

  const first = runCli(["write-manifest", "--stdin", "--cwd", repo, "--auto-git", "--json"], {
    input: JSON.stringify(sampleManifest({ baseSha: undefined, branch: undefined })),
  });
  assert.equal(first.status, 0, first.stderr);

  fs.writeFileSync(path.join(repo, "second.txt"), "two\n");
  runGit(repo, ["add", "-A"]);
  runGit(repo, ["commit", "-m", "second commit"]);
  runGit(repo, ["checkout", "-b", "feature"]);
  const secondHead = runGit(repo, ["rev-parse", "HEAD"]);

  const replaced = runCli(["write-manifest", "--stdin", "--cwd", repo, "--auto-git", "--replace", "--json"], {
    input: JSON.stringify(sampleManifest({ baseSha: undefined, branch: undefined, title: "Replaced title" })),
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
