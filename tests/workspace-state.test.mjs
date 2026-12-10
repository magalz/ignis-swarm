import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { collectChanges, gitEnv } from "../scripts/lib/git-changes.mjs";
import {
  ACTIVE_DIR,
  ARCHIVE_DIR,
  BRIEFS_DIR,
  LEGACY_EXECUTION_MODES,
  LEGACY_GOAL_ARCHETYPES,
  LEGACY_PLAN_STATUSES,
  MANIFEST_FILE,
  SELF_IGNORE_CONTENT,
  VALID_EXECUTION_MODES,
  VALID_GOAL_ARCHETYPES,
  VALID_MODIFIERS,
  VALID_PLAN_REVIEW_VERDICTS,
  VALID_PLAN_STATUSES,
  WORKSPACE_STATE_DIR,
  archiveActivePlan,
  ensureWorkspaceStateDir,
  prepareActivePlan,
  readActiveFile,
  readActiveManifest,
  resolveWorkspaceRoot,
  updateActiveStatus,
  validateManifest,
  writeActiveManifest,
} from "../scripts/lib/workspace-state.mjs";
import { initGitRepo, mkTemp, removeTree, runGit } from "./helpers.mjs";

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
    sliceId: "agyswm-74",
    title: "Implement workspace state",
    goalArchetype: "build",
    executionMode: "swarm",
    status: "prepared",
    modifiers: ["refactor"],
    baseSha: "a1b2c3d",
    branch: "main",
    trackerIds: ["AGYSWM-74"],
    planReviewVerdict: "PASS",
    planPath: "plan.md",
    briefPaths: ["briefs/w0.md"],
    ...overrides,
  };
}

const V120_MANIFEST = {
  version: 1,
  sliceId: "v1.2.0-adaptive-planning",
  title: "Adaptive Planning, Ephemeral Workspace State, Plan Review & Multi-Mode Handoffs",
  goalArchetype: "build",
  executionMode: "swarm",
  status: "archived",
  modifiers: ["epic", "fix"],
  baseSha: "c4520efb3e9167c6eb017cfa006af58d9319cc41",
  branch: "feat/v1.2.0-adaptive-planning",
  trackerIds: ["AGYSWM-72", "AGYSWM-73"],
  planReviewVerdict: "ISSUES",
  planPath: "plan.md",
  handoffPath: "handoff.md",
  briefPaths: ["briefs/T0.1.md", "briefs/T0.2.md"],
  createdAt: "2026-11-28T14:03:00.000Z",
  updatedAt: "2026-11-28T15:05:09.843Z",
  archivedAt: "2026-11-28T15:05:09.843Z",
  archiveReason: "completed",
};

const LEGACY_ACTIVE_MANIFEST = {
  version: 1,
  sliceId: "legacy-slice",
  title: "Legacy adaptive plan",
  goalArchetype: "deep-review",
  executionMode: "mixed",
  status: "completed",
  planPath: "plan.md",
  handoffPath: "handoff.md",
  briefPaths: ["briefs/w0.md"],
};

function writeLegacyActiveManifest(dir, manifest = LEGACY_ACTIVE_MANIFEST) {
  const { activeDir } = ensureWorkspaceStateDir(dir);
  fs.writeFileSync(path.join(activeDir, MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`);
}

function trySymlink(target, linkPath, type) {
  try {
    fs.symlinkSync(target, linkPath, type);
    return true;
  } catch (err) {
    if (process.platform === "win32" && type === "dir") {
      try {
        fs.symlinkSync(target, linkPath, "junction");
        return true;
      } catch {
        return false;
      }
    }
    if (err?.code === "EPERM" || err?.code === "EACCES") return false;
    throw err;
  }
}

function renameFailure(message) {
  const err = new Error(message);
  err.code = "EXDEV";
  return err;
}

function isStagingToActiveRename(from, to) {
  return path.basename(from).startsWith(".staging-") && path.basename(to) === ACTIVE_DIR;
}

function thrownMessage(fn) {
  try {
    fn();
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
  assert.fail("expected the call to throw");
}

test("exports frozen constants and sets verbatim", () => {
  assert.equal(WORKSPACE_STATE_DIR, ".ignis-swarm");
  assert.equal(ACTIVE_DIR, "active");
  assert.equal(ARCHIVE_DIR, "archive");
  assert.equal(BRIEFS_DIR, "briefs");
  assert.equal(MANIFEST_FILE, "manifest.json");
  assert.equal(SELF_IGNORE_CONTENT, "*\n");
  assert.deepEqual([...VALID_GOAL_ARCHETYPES], ["bootstrap", "build", "investigate"]);
  assert.deepEqual([...LEGACY_GOAL_ARCHETYPES], ["deep-review"]);
  assert.deepEqual([...VALID_MODIFIERS], ["fix", "refactor", "epic", "replan"]);
  assert.deepEqual([...VALID_EXECUTION_MODES], ["solo", "swarm", "boost", "teamwork"]);
  assert.deepEqual([...LEGACY_EXECUTION_MODES], ["mixed"]);
  assert.deepEqual([...VALID_PLAN_STATUSES], ["prepared", "in_progress", "archived"]);
  assert.deepEqual([...LEGACY_PLAN_STATUSES], ["completed"]);
  assert.deepEqual([...VALID_PLAN_REVIEW_VERDICTS], ["PASS", "ISSUES", "SKIPPED"]);
});

test("resolveWorkspaceRoot detects git repo, linked worktree (.git file), and greenfield fallback", (t) => {
  const base = mkTemp("ignis-ws-root-");
  t.after(() => removeTree(base));

  const repo = path.join(base, "repo");
  initGitRepo(repo, { files: { "README.md": "hello\n" } });
  const nested = path.join(repo, "src", "deep");
  fs.mkdirSync(nested, { recursive: true });
  assert.equal(resolveWorkspaceRoot(nested), path.resolve(repo));

  const wt = path.join(base, "worktree");
  runGit(repo, ["worktree", "add", "-b", "wt-branch", wt]);
  const wtNested = path.join(wt, "sub", "dir");
  fs.mkdirSync(wtNested, { recursive: true });
  assert.ok(fs.statSync(path.join(wt, ".git")).isFile());
  assert.equal(resolveWorkspaceRoot(wtNested), path.resolve(wt));

  const greenfield = path.join(base, "greenfield");
  fs.mkdirSync(greenfield, { recursive: true });
  assert.equal(resolveWorkspaceRoot(greenfield), path.resolve(greenfield));

  const home = path.resolve(os.homedir());
  assert.equal(resolveWorkspaceRoot(home), home);
  const rootPath = path.parse(base).root;
  assert.equal(resolveWorkspaceRoot(rootPath), rootPath);
});

test("self-ignored .ignis-swarm keeps git status clean, collectChanges 0 bytes, and tracked .gitignore untouched", (t) => {
  const base = mkTemp("ignis-ws-git-");
  t.after(() => removeTree(base));

  const repo = path.join(base, "repo");
  initGitRepo(repo, {
    files: {
      ".gitignore": "node_modules/\n",
      "src/app.mjs": "export const x = 1;\n",
    },
  });
  const trackedIgnoreBefore = fs.readFileSync(path.join(repo, ".gitignore"), "utf8");

  const initRes = ensureWorkspaceStateDir(path.join(repo, "src"));
  assert.equal(initRes.root, path.resolve(repo));
  assert.equal(fs.readFileSync(initRes.gitignorePath, "utf8"), "*\n");

  const written = writeActiveManifest(repo, sampleManifest());
  fs.writeFileSync(path.join(initRes.activeDir, "plan.md"), "# Plan\n");
  fs.writeFileSync(path.join(initRes.briefsDir, "w0.md"), "# Brief\n");

  assert.equal(written.manifest.version, 1);
  assert.equal(runGit(repo, ["status", "--porcelain"]), "");
  const changes = collectChanges(repo, { env: gitEnv() });
  assert.equal(changes.error, null);
  assert.equal(changes.bytes, 0);
  assert.equal(fs.readFileSync(path.join(repo, ".gitignore"), "utf8"), trackedIgnoreBefore);

  const wt = path.join(base, "linked-wt");
  runGit(repo, ["worktree", "add", "-b", "wt-clean", wt]);
  ensureWorkspaceStateDir(wt);
  writeActiveManifest(wt, sampleManifest({ sliceId: "wt-slice" }));
  assert.equal(runGit(wt, ["status", "--porcelain"]), "");
  const wtChanges = collectChanges(wt, { env: gitEnv() });
  assert.equal(wtChanges.error, null);
  assert.equal(wtChanges.bytes, 0);
});

test("validateManifest rejects invalid sliceId, modifiers, title control chars, and unsafe paths", () => {
  for (const badSliceId of ["../x", "con", "CON.txt", "prn", "aux.md", "nul", "com1", "lpt9.json", "a.", "UPPER", "-lead", ""]) {
    assert.throws(() => validateManifest(sampleManifest({ sliceId: badSliceId })), /sliceId/i, `expected reject for ${badSliceId}`);
  }

  assert.throws(() => validateManifest(sampleManifest({ modifiers: ["unknown"] })), /modifier/i);
  assert.throws(() => validateManifest(sampleManifest({ modifiers: ["fix", "fix"] })), /duplicate|modifier/i);

  assert.throws(() => validateManifest(sampleManifest({ title: "bad\x00title" })), /title/i);
  assert.throws(() => validateManifest(sampleManifest({ title: "line1\nline2" })), /title/i);
  assert.throws(() => validateManifest(sampleManifest({ title: "   " })), /title/i);
  assert.throws(() => validateManifest(sampleManifest({ title: "a".repeat(161) })), /title/i);

  assert.throws(() => validateManifest(sampleManifest({ goalArchetype: "split-gate" })), /goalArchetype/i);
  assert.throws(() => validateManifest(sampleManifest({ executionMode: "invalid" })), /executionMode/i);
  assert.throws(() => validateManifest(sampleManifest({ status: "pending" })), /status/i);
  assert.throws(() => validateManifest(sampleManifest({ baseSha: "not-a-sha" })), /baseSha/i);
  assert.throws(() => validateManifest(sampleManifest({ branch: "bad\nbranch" })), /branch/i);
  assert.throws(() => validateManifest(sampleManifest({ planReviewVerdict: "MAYBE" })), /planReviewVerdict/i);

  for (const badPath of ["../escape.md", "a\\b.md", "C:file.md", "/abs.md", "a//b.md", "a/./b.md", "bad\0.md", ""]) {
    assert.throws(() => validateManifest(sampleManifest({ planPath: badPath })), /planPath/i, `expected reject for ${badPath}`);
  }
  assert.throws(() => validateManifest(sampleManifest({ briefPaths: ["not-briefs/w0.md"] })), /briefs\//i);

  const ok = validateManifest(sampleManifest({ baseSha: "unborn", planReviewVerdict: null }));
  assert.equal(ok.version, 1);
  assert.equal(ok.baseSha, "unborn");
  assert.equal("handoffPath" in ok, false);
});

test("validateManifest strict mode refuses legacy archetypes, modes, statuses, and handoffPath", () => {
  assert.throws(
    () => validateManifest(sampleManifest({ goalArchetype: "deep-review" })),
    /goalArchetype must be one of: bootstrap, build, investigate/
  );
  assert.throws(
    () => validateManifest(sampleManifest({ executionMode: "mixed" })),
    /executionMode must be one of: solo, swarm, boost, teamwork/
  );
  assert.throws(
    () => validateManifest(sampleManifest({ status: "completed" })),
    /status must be one of: prepared, in_progress, archived/
  );
  assert.throws(
    () => validateManifest(sampleManifest({ handoffPath: "handoff.md" })),
    /handoffPath is no longer supported; remove it/
  );

  const legacy = validateManifest(
    sampleManifest({
      goalArchetype: "deep-review",
      executionMode: "mixed",
      status: "completed",
      handoffPath: "handoff.md",
    }),
    { legacy: true }
  );
  assert.equal(legacy.goalArchetype, "deep-review");
  assert.equal(legacy.executionMode, "mixed");
  assert.equal(legacy.status, "completed");
  assert.equal("handoffPath" in legacy, false);
});

test("writeActiveManifest enforces replace guard, preserves createdAt on same sliceId, and supersedes on replace", (t) => {
  const dir = mkTemp("ignis-ws-replace-");
  t.after(() => removeTree(dir));

  const first = writeActiveManifest(dir, sampleManifest({ sliceId: "a" }));
  assert.equal(first.archivedPrevious, null);
  const activeDir = path.join(dir, WORKSPACE_STATE_DIR, ACTIVE_DIR);
  fs.writeFileSync(path.join(activeDir, "plan.md"), "# Plan A\n");
  fs.writeFileSync(path.join(activeDir, BRIEFS_DIR, "w0.md"), "# Brief A\n");

  const same = writeActiveManifest(dir, sampleManifest({ sliceId: "a", title: "Updated A" }));
  assert.equal(same.manifest.createdAt, first.manifest.createdAt);
  assert.equal(same.manifest.title, "Updated A");
  assert.equal(same.archivedPrevious, null);

  assert.throws(() => writeActiveManifest(dir, sampleManifest({ sliceId: "b" })), /replace|active/i);

  const replaced = writeActiveManifest(dir, sampleManifest({ sliceId: "b" }), { replace: true });
  assert.equal(replaced.manifest.sliceId, "b");
  assert.equal(replaced.archivedPrevious?.archived, true);
  assert.equal(replaced.archivedPrevious?.manifest.sliceId, "a");
  assert.equal(replaced.archivedPrevious?.manifest.status, "archived");
  assert.equal(replaced.archivedPrevious?.manifest.archiveReason, "superseded");
  assert.ok(fs.existsSync(path.join(replaced.archivedPrevious.archiveDir, MANIFEST_FILE)));
  assert.equal(fs.readFileSync(path.join(replaced.archivedPrevious.archiveDir, "plan.md"), "utf8"), "# Plan A\n");
  assert.equal(fs.existsSync(path.join(activeDir, "plan.md")), false);
  assert.equal(fs.existsSync(path.join(activeDir, BRIEFS_DIR)), true);
  assert.equal(fs.existsSync(path.join(activeDir, BRIEFS_DIR, "w0.md")), false);
});

test("writeActiveManifest rejects status 'archived' and caller-supplied archivedAt or archiveReason", (t) => {
  const dir = mkTemp("ignis-ws-active-guard-");
  t.after(() => removeTree(dir));

  assert.throws(
    () => writeActiveManifest(dir, sampleManifest({ status: "archived" })),
    /status/i
  );
  assert.throws(
    () => writeActiveManifest(dir, sampleManifest({ archivedAt: "2026-01-01T00:00:00.000Z" })),
    /archivedAt|archiveReason/i
  );
  assert.throws(
    () => writeActiveManifest(dir, sampleManifest({ archiveReason: "manual" })),
    /archivedAt|archiveReason/i
  );
});

test("lifecycle transitions prepared -> in_progress -> archived and readActiveFile work end to end", (t) => {
  const dir = mkTemp("ignis-ws-lifecycle-");
  t.after(() => removeTree(dir));

  assert.equal(readActiveManifest(dir), null);
  assert.throws(() => updateActiveStatus(dir, "in_progress"), /no active/i);
  assert.deepEqual(archiveActivePlan(dir), { archived: false });

  const { activeDir, briefsDir } = ensureWorkspaceStateDir(dir);
  writeActiveManifest(dir, sampleManifest({ status: "prepared" }));
  fs.writeFileSync(path.join(activeDir, "plan.md"), "# Plan body\n");
  fs.writeFileSync(path.join(briefsDir, "w0.md"), "# Worker 0\n");

  assert.equal(readActiveFile(dir, "plan.md"), "# Plan body\n");
  assert.equal(readActiveFile(dir, "briefs/w0.md"), "# Worker 0\n");
  assert.throws(() => readActiveFile(dir, "../.gitignore"), /path/i);
  assert.throws(() => readActiveFile(dir, "briefs\\w0.md"), /path/i);

  const inProg = updateActiveStatus(dir, "in_progress");
  assert.equal(inProg.manifest.status, "in_progress");

  assert.throws(() => updateActiveStatus(dir, "archived"), /status/i);
  assert.throws(() => updateActiveStatus(dir, "completed"), /status/i);

  const arch = archiveActivePlan(dir, { reason: "completed" });
  assert.equal(arch.archived, true);
  assert.equal(arch.manifest.status, "archived");
  assert.equal(arch.manifest.archiveReason, "completed");
  assert.match(path.basename(arch.archiveDir), /^\d{8}T\d{6}Z-agyswm-74$/);
  assert.equal(readActiveManifest(dir), null);
});

test("a v1.2.0 manifest loads without error and archives", (t) => {
  const dir = mkTemp("ignis-ws-v120-");
  t.after(() => removeTree(dir));

  const { activeDir } = ensureWorkspaceStateDir(dir);
  fs.writeFileSync(path.join(activeDir, MANIFEST_FILE), `${JSON.stringify(V120_MANIFEST, null, 2)}\n`);

  const read = readActiveManifest(dir);
  assert.equal(read.error, undefined);
  assert.equal(read.manifest.sliceId, V120_MANIFEST.sliceId);
  assert.equal("handoffPath" in read.manifest, false);

  const res = archiveActivePlan(dir);
  assert.equal(res.archived, true);
  assert.equal(res.manifest.sliceId, V120_MANIFEST.sliceId);
  assert.equal(res.manifest.goalArchetype, "build");
  assert.equal(res.manifest.executionMode, "swarm");
  assert.equal(res.manifest.status, "archived");
  assert.equal("handoffPath" in res.manifest, false);
});

test("a legacy active manifest can be read, have its status updated, and be archived", (t) => {
  const dir = mkTemp("ignis-ws-legacy-active-");
  t.after(() => removeTree(dir));

  writeLegacyActiveManifest(dir);

  const read = readActiveManifest(dir);
  assert.equal(read.error, undefined);
  assert.equal(read.manifest.status, "completed");
  assert.equal(read.manifest.executionMode, "mixed");
  assert.equal(read.manifest.goalArchetype, "deep-review");
  assert.equal("handoffPath" in read.manifest, false);

  const updated = updateActiveStatus(dir, "in_progress");
  assert.equal(updated.manifest.status, "in_progress");
  const stored = JSON.parse(fs.readFileSync(updated.path, "utf8"));
  assert.equal(stored.executionMode, "mixed");
  assert.equal(stored.goalArchetype, "deep-review");
  assert.equal("handoffPath" in stored, false);

  assert.throws(() => updateActiveStatus(dir, "completed"), /status must be one of: prepared, in_progress/);

  const archived = archiveActivePlan(dir);
  assert.equal(archived.archived, true);
  assert.equal(archived.manifest.status, "archived");
  assert.equal(archived.manifest.executionMode, "mixed");
  assert.equal(archived.manifest.goalArchetype, "deep-review");
  assert.equal("handoffPath" in archived.manifest, false);
});

test("writeActiveManifest over a legacy manifest accepts a strict same-slice update and refuses legacy values", (t) => {
  const dir = mkTemp("ignis-ws-legacy-write-");
  t.after(() => removeTree(dir));

  writeLegacyActiveManifest(dir);

  const written = writeActiveManifest(dir, sampleManifest({ sliceId: "legacy-slice", title: "Strict update" }));
  assert.equal(written.manifest.title, "Strict update");
  assert.equal(written.manifest.executionMode, "swarm");
  assert.equal(written.manifest.goalArchetype, "build");
  assert.equal("handoffPath" in written.manifest, false);

  assert.throws(
    () => writeActiveManifest(dir, sampleManifest({ sliceId: "legacy-slice", executionMode: "mixed" })),
    /executionMode/
  );
});

test("prepareActivePlan writes the manifest, plan, briefs, and workspace state atomically", (t) => {
  const dir = mkTemp("ignis-ws-prepare-");
  t.after(() => removeTree(dir));

  const res = prepareActivePlan(dir, {
    manifest: sampleManifest(),
    planText: "# Plan\n",
    briefs: [
      { taskId: "T0.1", text: "# Brief 1\n" },
      { taskId: "T0.2", text: "# Brief 2\n" },
    ],
  });

  const stateDir = path.join(dir, WORKSPACE_STATE_DIR);
  const activeDir = path.join(stateDir, ACTIVE_DIR);
  assert.equal(res.stateDir, stateDir);
  assert.equal(res.path, path.join(activeDir, MANIFEST_FILE));
  assert.equal(res.archivedPrevious, null);
  assert.equal(res.manifest.planPath, "plan.md");
  assert.deepEqual(res.manifest.briefPaths, ["briefs/T0.1.md", "briefs/T0.2.md"]);
  assert.equal(res.manifest.status, "prepared");
  assert.deepEqual(fs.readdirSync(activeDir).sort(), [BRIEFS_DIR, MANIFEST_FILE, "plan.md"]);
  assert.equal(fs.readFileSync(path.join(activeDir, "plan.md"), "utf8"), "# Plan\n");
  assert.equal(fs.readFileSync(path.join(activeDir, BRIEFS_DIR, "T0.1.md"), "utf8"), "# Brief 1\n");
  assert.equal(fs.readFileSync(path.join(activeDir, BRIEFS_DIR, "T0.2.md"), "utf8"), "# Brief 2\n");
  assert.equal(fs.readFileSync(path.join(stateDir, ".gitignore"), "utf8"), SELF_IGNORE_CONTENT);
  assert.equal(fs.readdirSync(stateDir).some((name) => name.startsWith(".staging-")), false);
});

test("prepareActivePlan replaces an empty active directory without archiving", (t) => {
  const dir = mkTemp("ignis-ws-prepare-empty-");
  t.after(() => removeTree(dir));

  ensureWorkspaceStateDir(dir);
  const res = prepareActivePlan(dir, { manifest: sampleManifest(), planText: "# Plan\n" });

  assert.equal(res.archivedPrevious, null);
  const activeDir = path.join(dir, WORKSPACE_STATE_DIR, ACTIVE_DIR);
  assert.deepEqual(fs.readdirSync(activeDir).sort(), [BRIEFS_DIR, MANIFEST_FILE, "plan.md"]);
  assert.deepEqual(fs.readdirSync(path.join(activeDir, BRIEFS_DIR)), []);
  assert.deepEqual(res.manifest.briefPaths, []);
});

test("prepareActivePlan archives a valid prior plan as superseded", (t) => {
  const dir = mkTemp("ignis-ws-prepare-supersede-");
  t.after(() => removeTree(dir));

  const { activeDir } = ensureWorkspaceStateDir(dir);
  writeActiveManifest(dir, sampleManifest({ sliceId: "old" }));
  fs.writeFileSync(path.join(activeDir, "plan.md"), "# Old plan\n");

  const res = prepareActivePlan(dir, { manifest: sampleManifest({ sliceId: "new" }), planText: "# New plan\n" });

  assert.equal(res.archivedPrevious.archived, true);
  assert.equal(res.archivedPrevious.manifest.sliceId, "old");
  assert.equal(res.archivedPrevious.manifest.status, "archived");
  assert.equal(res.archivedPrevious.manifest.archiveReason, "superseded");
  assert.equal(fs.readFileSync(path.join(res.archivedPrevious.archiveDir, "plan.md"), "utf8"), "# Old plan\n");
  assert.equal(readActiveManifest(dir).manifest.sliceId, "new");
  assert.deepEqual(fs.readdirSync(activeDir).sort(), [BRIEFS_DIR, MANIFEST_FILE, "plan.md"]);
});

test("prepareActivePlan archives an invalid manifest", (t) => {
  const dir = mkTemp("ignis-ws-prepare-invalid-");
  t.after(() => removeTree(dir));

  const { activeDir } = ensureWorkspaceStateDir(dir);
  fs.writeFileSync(path.join(activeDir, MANIFEST_FILE), "{not-json");

  const res = prepareActivePlan(dir, { manifest: sampleManifest(), planText: "# Plan\n" });

  assert.equal(res.archivedPrevious.archived, true);
  assert.equal(res.archivedPrevious.invalid, true);
  assert.equal(fs.existsSync(activeDir), true);
  assert.equal(readActiveManifest(dir).manifest.sliceId, "agyswm-74");
});

test("prepareActivePlan moves stray active files into an invalid archive", (t) => {
  const dir = mkTemp("ignis-ws-prepare-stray-");
  t.after(() => removeTree(dir));

  const { activeDir } = ensureWorkspaceStateDir(dir);
  fs.writeFileSync(path.join(activeDir, "stray.txt"), "stray\n");

  const res = prepareActivePlan(dir, { manifest: sampleManifest(), planText: "# Plan\n" });

  const archiveRoot = path.join(dir, WORKSPACE_STATE_DIR, ARCHIVE_DIR);
  const archiveDirs = fs.readdirSync(archiveRoot);
  assert.equal(archiveDirs.length, 1);
  assert.match(archiveDirs[0], /-invalid$/);
  assert.equal(
    fs.readFileSync(path.join(archiveRoot, archiveDirs[0], "stray.txt"), "utf8"),
    "stray\n"
  );
  assert.equal(fs.existsSync(path.join(activeDir, "stray.txt")), false);
  assert.equal(res.archivedPrevious.invalid, true);
});

test("prepareActivePlan archives an active directory whose briefs is a regular file", (t) => {
  const dir = mkTemp("ignis-ws-prepare-briefs-file-");
  t.after(() => removeTree(dir));

  const { activeDir, briefsDir } = ensureWorkspaceStateDir(dir);
  fs.rmdirSync(briefsDir);
  fs.writeFileSync(path.join(activeDir, BRIEFS_DIR), "not a directory\n");

  const res = prepareActivePlan(dir, { manifest: sampleManifest(), planText: "# Plan\n" });

  const archiveRoot = path.join(dir, WORKSPACE_STATE_DIR, ARCHIVE_DIR);
  assert.equal(path.dirname(res.archivedPrevious.archiveDir), archiveRoot);
  assert.match(path.basename(res.archivedPrevious.archiveDir), /^\d{8}T\d{6}Z-invalid(-\d+)?$/);
  assert.equal(res.archivedPrevious.archived, true);
  assert.equal(res.archivedPrevious.invalid, true);
  assert.equal(res.archivedPrevious.manifest, null);
  assert.equal(
    fs.readFileSync(path.join(res.archivedPrevious.archiveDir, BRIEFS_DIR), "utf8"),
    "not a directory\n"
  );
  assert.equal(readActiveManifest(dir).manifest.sliceId, "agyswm-74");
  assert.equal(fs.readFileSync(path.join(activeDir, "plan.md"), "utf8"), "# Plan\n");
  assert.deepEqual(fs.readdirSync(path.join(activeDir, BRIEFS_DIR)), []);
});

test("prepareActivePlan archives an active directory whose manifest.json is a folder", (t) => {
  const dir = mkTemp("ignis-ws-prepare-manifest-dir-");
  t.after(() => removeTree(dir));

  const { activeDir } = ensureWorkspaceStateDir(dir);
  fs.mkdirSync(path.join(activeDir, MANIFEST_FILE));
  fs.writeFileSync(path.join(activeDir, MANIFEST_FILE, "note.txt"), "inside\n");

  const res = prepareActivePlan(dir, { manifest: sampleManifest(), planText: "# Plan\n" });

  const archiveRoot = path.join(dir, WORKSPACE_STATE_DIR, ARCHIVE_DIR);
  assert.equal(path.dirname(res.archivedPrevious.archiveDir), archiveRoot);
  assert.match(path.basename(res.archivedPrevious.archiveDir), /^\d{8}T\d{6}Z-invalid(-\d+)?$/);
  assert.equal(res.archivedPrevious.archived, true);
  assert.equal(res.archivedPrevious.invalid, true);
  assert.equal(res.archivedPrevious.manifest, null);
  assert.equal(fs.statSync(path.join(res.archivedPrevious.archiveDir, MANIFEST_FILE)).isDirectory(), true);
  assert.equal(
    fs.readFileSync(path.join(res.archivedPrevious.archiveDir, MANIFEST_FILE, "note.txt"), "utf8"),
    "inside\n"
  );
  assert.equal(readActiveManifest(dir).manifest.sliceId, "agyswm-74");
  assert.equal(fs.statSync(path.join(activeDir, MANIFEST_FILE)).isFile(), true);
});

test("prepareActivePlan validation failures leave the active plan and disk untouched", (t) => {
  const dir = mkTemp("ignis-ws-prepare-invalid-input-");
  t.after(() => removeTree(dir));

  const { activeDir } = ensureWorkspaceStateDir(dir);
  writeActiveManifest(dir, sampleManifest({ sliceId: "prior", title: "Prior" }));
  fs.writeFileSync(path.join(activeDir, "plan.md"), "# Prior plan\n");

  const stateDir = path.join(dir, WORKSPACE_STATE_DIR);
  const priorManifest = fs.readFileSync(path.join(activeDir, MANIFEST_FILE), "utf8");
  const priorPlan = fs.readFileSync(path.join(activeDir, "plan.md"), "utf8");
  const priorEntries = fs.readdirSync(stateDir).sort();

  const cases = [
    ["empty planText", /planText/, { manifest: sampleManifest(), planText: "" }],
    [
      "unsafe brief taskId",
      /taskId/,
      { manifest: sampleManifest(), planText: "# Plan\n", briefs: [{ taskId: "../x", text: "# Brief\n" }] },
    ],
    [
      "case-insensitive duplicate brief ids",
      /duplicate brief taskId/,
      {
        manifest: sampleManifest(),
        planText: "# Plan\n",
        briefs: [
          { taskId: "T1", text: "# One\n" },
          { taskId: "t1", text: "# Two\n" },
        ],
      },
    ],
    [
      "input status in_progress",
      /status must be "prepared"/,
      { manifest: sampleManifest({ status: "in_progress" }), planText: "# Plan\n" },
    ],
    [
      "input mode mixed",
      /executionMode must be one of/,
      { manifest: sampleManifest({ executionMode: "mixed" }), planText: "# Plan\n" },
    ],
    [
      "input archivedAt",
      /must not include archivedAt or archiveReason/,
      { manifest: sampleManifest({ archivedAt: "2026-01-01T00:00:00.000Z" }), planText: "# Plan\n" },
    ],
  ];

  for (const [name, pattern, args] of cases) {
    assert.throws(() => prepareActivePlan(dir, args), pattern, name);
    assert.equal(fs.readFileSync(path.join(activeDir, MANIFEST_FILE), "utf8"), priorManifest, name);
    assert.equal(fs.readFileSync(path.join(activeDir, "plan.md"), "utf8"), priorPlan, name);
    assert.deepEqual(fs.readdirSync(stateDir).sort(), priorEntries, name);
    assert.equal(fs.readdirSync(stateDir).some((entry) => entry.startsWith(".staging-")), false, name);
  }

  assert.equal(readActiveManifest(dir).manifest.sliceId, "prior");
});

test("prepareActivePlan clears staging and keeps the prior plan when archiving fails after staging", (t) => {
  const dir = mkTemp("ignis-ws-prepare-staging-fail-");
  t.after(() => removeTree(dir));

  const { activeDir } = ensureWorkspaceStateDir(dir);
  writeActiveManifest(dir, sampleManifest({ sliceId: "prior", title: "Prior" }));
  fs.writeFileSync(path.join(activeDir, "plan.md"), "# Prior plan\n");

  const stateDir = path.join(dir, WORKSPACE_STATE_DIR);
  const priorManifest = fs.readFileSync(path.join(activeDir, MANIFEST_FILE), "utf8");
  fs.writeFileSync(path.join(stateDir, ARCHIVE_DIR), "not a directory\n");

  assert.throws(
    () => prepareActivePlan(dir, { manifest: sampleManifest({ sliceId: "next" }), planText: "# Next plan\n" }),
    /expected directory|archive/i
  );

  assert.equal(fs.readFileSync(path.join(activeDir, MANIFEST_FILE), "utf8"), priorManifest);
  assert.equal(readActiveManifest(dir).manifest.sliceId, "prior");
  assert.equal(fs.readdirSync(stateDir).some((name) => name.startsWith(".staging-")), false);
});

test("prepareActivePlan restores a valid prior plan when activation fails", (t) => {
  const dir = mkTemp("ignis-ws-prepare-restore-valid-");
  t.after(() => removeTree(dir));

  const stateDir = path.join(dir, WORKSPACE_STATE_DIR);
  const activeDir = path.join(stateDir, ACTIVE_DIR);
  const archiveRoot = path.join(stateDir, ARCHIVE_DIR);
  prepareActivePlan(dir, {
    manifest: sampleManifest({ sliceId: "prior", title: "Prior" }),
    planText: "# Prior plan\n",
    briefs: [{ taskId: "w0", text: "# Prior brief\n" }],
  });
  const priorManifest = fs.readFileSync(path.join(activeDir, MANIFEST_FILE), "utf8");

  const originalRenameSync = fs.renameSync;
  t.mock.method(fs, "renameSync", (from, to) => {
    if (isStagingToActiveRename(from, to)) throw renameFailure("activation rename failed");
    return originalRenameSync(from, to);
  });

  const message = thrownMessage(() =>
    prepareActivePlan(dir, { manifest: sampleManifest({ sliceId: "next" }), planText: "# Next plan\n" })
  );

  assert.match(message, /failed to activate prepared plan/);
  assert.match(message, /earlier plan was restored/);
  assert.equal(fs.readFileSync(path.join(activeDir, MANIFEST_FILE), "utf8"), priorManifest);
  const restored = readActiveManifest(dir);
  assert.equal(restored.manifest.sliceId, "prior");
  assert.equal(restored.manifest.status, "prepared");
  assert.equal(fs.readFileSync(path.join(activeDir, "plan.md"), "utf8"), "# Prior plan\n");
  assert.equal(fs.readFileSync(path.join(activeDir, BRIEFS_DIR, "w0.md"), "utf8"), "# Prior brief\n");
  assert.equal(fs.existsSync(archiveRoot), false);
  assert.equal(fs.readdirSync(stateDir).some((name) => name.startsWith(".staging-")), false);
});

test("prepareActivePlan restores an invalid prior active folder when activation fails", (t) => {
  const dir = mkTemp("ignis-ws-prepare-restore-invalid-");
  t.after(() => removeTree(dir));

  const stateDir = path.join(dir, WORKSPACE_STATE_DIR);
  const { activeDir } = ensureWorkspaceStateDir(dir);
  const archiveRoot = path.join(stateDir, ARCHIVE_DIR);
  const badManifest = "{not-json";
  const strayText = "stray content\n";
  fs.writeFileSync(path.join(activeDir, MANIFEST_FILE), badManifest);
  fs.writeFileSync(path.join(activeDir, "stray.txt"), strayText);

  const originalRenameSync = fs.renameSync;
  t.mock.method(fs, "renameSync", (from, to) => {
    if (isStagingToActiveRename(from, to)) throw renameFailure("activation rename failed");
    return originalRenameSync(from, to);
  });

  const message = thrownMessage(() =>
    prepareActivePlan(dir, { manifest: sampleManifest({ sliceId: "next" }), planText: "# Next plan\n" })
  );

  assert.match(message, /failed to activate prepared plan/);
  assert.match(message, /earlier plan was restored/);
  assert.equal(fs.readFileSync(path.join(activeDir, MANIFEST_FILE), "utf8"), badManifest);
  assert.equal(fs.readFileSync(path.join(activeDir, "stray.txt"), "utf8"), strayText);
  assert.equal(fs.existsSync(archiveRoot), false);
  assert.equal(fs.readdirSync(stateDir).some((name) => name.startsWith(".staging-")), false);
});

test("prepareActivePlan names the archive when the restore fails too", (t) => {
  const dir = mkTemp("ignis-ws-prepare-restore-fail-");
  t.after(() => removeTree(dir));

  const stateDir = path.join(dir, WORKSPACE_STATE_DIR);
  const activeDir = path.join(stateDir, ACTIVE_DIR);
  const archiveRoot = path.join(stateDir, ARCHIVE_DIR);
  prepareActivePlan(dir, {
    manifest: sampleManifest({ sliceId: "prior", title: "Prior" }),
    planText: "# Prior plan\n",
  });

  const originalRenameSync = fs.renameSync;
  t.mock.method(fs, "renameSync", (from, to) => {
    if (path.basename(to) !== ACTIVE_DIR) return originalRenameSync(from, to);
    if (isStagingToActiveRename(from, to)) throw renameFailure("activation rename failed");
    throw renameFailure("restore rename failed");
  });

  const message = thrownMessage(() =>
    prepareActivePlan(dir, { manifest: sampleManifest({ sliceId: "next" }), planText: "# Next plan\n" })
  );

  assert.match(message, /failed to activate prepared plan/);
  assert.match(message, /prior plan archived at/);
  assert.match(message, /restore failed/);
  const archivedNames = fs.readdirSync(archiveRoot);
  assert.equal(archivedNames.length, 1);
  const archivedManifest = JSON.parse(
    fs.readFileSync(path.join(archiveRoot, archivedNames[0], MANIFEST_FILE), "utf8")
  );
  assert.equal(archivedManifest.sliceId, "prior");
  assert.equal(fs.readdirSync(stateDir).some((name) => name.startsWith(".staging-")), false);
});

test("prepareActivePlan reports a failed activation without a prior plan", (t) => {
  const dir = mkTemp("ignis-ws-prepare-no-prior-");
  t.after(() => removeTree(dir));

  const stateDir = path.join(dir, WORKSPACE_STATE_DIR);
  const activeDir = path.join(stateDir, ACTIVE_DIR);
  const originalRenameSync = fs.renameSync;
  t.mock.method(fs, "renameSync", (from, to) => {
    if (isStagingToActiveRename(from, to)) throw renameFailure("activation rename failed");
    return originalRenameSync(from, to);
  });

  const message = thrownMessage(() =>
    prepareActivePlan(dir, { manifest: sampleManifest(), planText: "# Plan\n" })
  );

  assert.match(message, /failed to activate prepared plan/);
  assert.doesNotMatch(message, /archive|restore/i);
  assert.equal(fs.existsSync(activeDir), false);
  assert.equal(fs.readdirSync(stateDir).some((name) => name.startsWith(".staging-")), false);
});

test("prepareActivePlan says the manifest still reads archived when only the manifest restore fails", (t) => {
  const dir = mkTemp("ignis-ws-prepare-restore-manifest-");
  t.after(() => removeTree(dir));

  const stateDir = path.join(dir, WORKSPACE_STATE_DIR);
  const activeDir = path.join(stateDir, ACTIVE_DIR);
  const archiveRoot = path.join(stateDir, ARCHIVE_DIR);
  prepareActivePlan(dir, {
    manifest: sampleManifest({ sliceId: "prior", title: "Prior" }),
    planText: "# Prior plan\n",
  });

  const originalRenameSync = fs.renameSync;
  t.mock.method(fs, "renameSync", (from, to) => {
    if (isStagingToActiveRename(from, to)) throw renameFailure("activation rename failed");
    if (path.basename(to) === MANIFEST_FILE && path.dirname(to) === activeDir && from.endsWith(".tmp")) {
      throw renameFailure("manifest restore failed");
    }
    return originalRenameSync(from, to);
  });

  const message = thrownMessage(() =>
    prepareActivePlan(dir, { manifest: sampleManifest({ sliceId: "next" }), planText: "# Next plan\n" })
  );

  assert.match(message, /failed to activate prepared plan/);
  assert.match(message, /back in \.ignis-swarm[\\/]active/);
  assert.match(message, /still reads archived/);
  assert.match(message, /set-status/);
  assert.doesNotMatch(message, /prior plan archived at/);

  assert.equal(fs.existsSync(activeDir), true);
  assert.equal(fs.readFileSync(path.join(activeDir, "plan.md"), "utf8"), "# Prior plan\n");
  const restoredManifest = JSON.parse(fs.readFileSync(path.join(activeDir, MANIFEST_FILE), "utf8"));
  assert.equal(restoredManifest.status, "archived");
  assert.equal(fs.existsSync(archiveRoot), false);
  assert.equal(fs.readdirSync(stateDir).some((name) => name.startsWith(".staging-")), false);
  assert.equal(fs.readdirSync(activeDir).some((name) => name.endsWith(".tmp")), false);
});

test("prepareActivePlan overrides input planPath and briefPaths", (t) => {
  const dir = mkTemp("ignis-ws-prepare-override-");
  t.after(() => removeTree(dir));

  const res = prepareActivePlan(dir, {
    manifest: sampleManifest({ planPath: "other.md", briefPaths: ["briefs/other.md"] }),
    planText: "# Plan\n",
    briefs: [{ taskId: "T9", text: "# Brief 9\n" }],
  });

  assert.equal(res.manifest.planPath, "plan.md");
  assert.deepEqual(res.manifest.briefPaths, ["briefs/T9.md"]);
  const activeDir = path.join(dir, WORKSPACE_STATE_DIR, ACTIVE_DIR);
  assert.deepEqual(fs.readdirSync(path.join(activeDir, BRIEFS_DIR)), ["T9.md"]);
  assert.equal(fs.existsSync(path.join(activeDir, "other.md")), false);
});

test("symlink containment refuses symlinked .ignis-swarm, active, archive, manifest, and brief files", (t) => {
  const base = mkTemp("ignis-ws-sym-");
  t.after(() => removeTree(base));

  const outsideDir = path.join(base, "outside");
  fs.mkdirSync(outsideDir, { recursive: true });
  const outsideFile = path.join(outsideDir, "secret.txt");
  fs.writeFileSync(outsideFile, "secret\n");

  const dir1 = path.join(base, "repo-state-sym");
  fs.mkdirSync(dir1, { recursive: true });
  if (trySymlink(outsideDir, path.join(dir1, WORKSPACE_STATE_DIR), "dir")) {
    assert.throws(() => ensureWorkspaceStateDir(dir1), /symlink|contain/i);
    const readRes = readActiveManifest(dir1);
    assert.ok(readRes && typeof readRes.error === "string");
  }

  const dir2 = path.join(base, "repo-active-sym");
  fs.mkdirSync(path.join(dir2, WORKSPACE_STATE_DIR), { recursive: true });
  if (trySymlink(outsideDir, path.join(dir2, WORKSPACE_STATE_DIR, ACTIVE_DIR), "dir")) {
    assert.throws(() => ensureWorkspaceStateDir(dir2), /symlink|contain/i);
    const readRes = readActiveManifest(dir2);
    assert.ok(readRes && typeof readRes.error === "string");
  }

  const dir3 = path.join(base, "repo-archive-sym");
  ensureWorkspaceStateDir(dir3);
  writeActiveManifest(dir3, sampleManifest());
  if (trySymlink(outsideDir, path.join(dir3, WORKSPACE_STATE_DIR, ARCHIVE_DIR), "dir")) {
    assert.throws(() => archiveActivePlan(dir3), /symlink|contain/i);
  }

  const dir4 = path.join(base, "repo-brief-sym");
  const { briefsDir } = ensureWorkspaceStateDir(dir4);
  writeActiveManifest(dir4, sampleManifest());
  if (trySymlink(outsideFile, path.join(briefsDir, "w0.md"), "file")) {
    assert.throws(() => readActiveFile(dir4, "briefs/w0.md"), /symlink|contain/i);
  }

  const dir5 = path.join(base, "repo-manifest-sym");
  const { activeDir: active5 } = ensureWorkspaceStateDir(dir5);
  if (trySymlink(outsideFile, path.join(active5, MANIFEST_FILE), "file")) {
    const readRes = readActiveManifest(dir5);
    assert.ok(readRes && typeof readRes.error === "string");
  }
});

test("readActiveManifest reports corrupt JSON and invalid schema, and archive handles same-second collisions", (t) => {
  const base = mkTemp("ignis-ws-edge-");
  t.after(() => removeTree(base));

  const corruptDir = path.join(base, "corrupt");
  const { activeDir } = ensureWorkspaceStateDir(corruptDir);
  fs.writeFileSync(path.join(activeDir, MANIFEST_FILE), "{not-json");
  const corruptRes = readActiveManifest(corruptDir);
  assert.ok(corruptRes && typeof corruptRes.error === "string");
  assert.equal(corruptRes.path, path.join(activeDir, MANIFEST_FILE));

  const cliBad = runCli(["status", "--cwd", corruptDir, "--json"]);
  assert.equal(cliBad.status, 1);
  assert.ok(typeof JSON.parse(cliBad.stdout).error === "string");

  fs.writeFileSync(path.join(activeDir, MANIFEST_FILE), JSON.stringify({ version: 1, sliceId: "BAD" }));
  const schemaRes = readActiveManifest(corruptDir);
  assert.ok(schemaRes && typeof schemaRes.error === "string");

  const colDir = path.join(base, "collision");
  writeActiveManifest(colDir, sampleManifest({ sliceId: "same" }));
  const firstArch = archiveActivePlan(colDir, { reason: "first" });
  assert.equal(firstArch.archived, true);
  writeActiveManifest(colDir, sampleManifest({ sliceId: "same" }));
  const secondArch = archiveActivePlan(colDir, { reason: "second" });
  assert.equal(secondArch.archived, true);
  assert.notEqual(secondArch.archiveDir, firstArch.archiveDir);

  const unbornRepo = path.join(base, "unborn");
  initGitRepo(unbornRepo, { commit: false });
  const unbornInit = runCli(["init", "--cwd", unbornRepo, "--json"]);
  assert.equal(unbornInit.status, 0, unbornInit.stderr);
  const unbornJson = JSON.parse(unbornInit.stdout);
  assert.equal(unbornJson.baseSha, "unborn");
  assert.equal(unbornJson.branch, "main");
});

test("writeActiveManifest with replace archives a plan with the same sliceId", (t) => {
  const dir = mkTemp("ignis-ws-same-replace-");
  t.after(() => removeTree(dir));

  writeActiveManifest(dir, sampleManifest({ sliceId: "a", title: "Original A" }));
  const activeDir = path.join(dir, WORKSPACE_STATE_DIR, ACTIVE_DIR);
  fs.writeFileSync(path.join(activeDir, "plan.md"), "# Plan A\n");
  fs.writeFileSync(path.join(activeDir, BRIEFS_DIR, "w0.md"), "# Brief A\n");

  const replaced = writeActiveManifest(dir, sampleManifest({ sliceId: "a", title: "New A" }), { replace: true });
  assert.equal(replaced.archivedPrevious?.archived, true);
  assert.equal(replaced.archivedPrevious?.manifest.sliceId, "a");
  assert.equal(replaced.archivedPrevious?.manifest.archiveReason, "superseded");
  assert.equal(fs.readFileSync(path.join(replaced.archivedPrevious.archiveDir, "plan.md"), "utf8"), "# Plan A\n");
  assert.equal(fs.existsSync(path.join(activeDir, "plan.md")), false);
  assert.equal(fs.existsSync(path.join(activeDir, BRIEFS_DIR)), true);
  assert.deepEqual(fs.readdirSync(path.join(activeDir, BRIEFS_DIR)), []);
  assert.equal(replaced.manifest.title, "New A");
});

test("archiveActivePlan archives a bad-JSON manifest as invalid and leaves its bytes untouched", (t) => {
  const dir = mkTemp("ignis-ws-invalid-json-");
  t.after(() => removeTree(dir));

  const { activeDir, stateDir } = ensureWorkspaceStateDir(dir);
  fs.writeFileSync(path.join(activeDir, MANIFEST_FILE), "{not-json");
  fs.writeFileSync(path.join(activeDir, "plan.md"), "# Plan\n");

  const res = archiveActivePlan(dir);
  assert.equal(res.archived, true);
  assert.equal(res.invalid, true);
  assert.equal(res.manifest, null);
  assert.match(path.basename(res.archiveDir), /^\d{8}T\d{6}Z-invalid(-\d+)?$/);
  assert.equal(fs.readFileSync(path.join(res.archiveDir, MANIFEST_FILE), "utf8"), "{not-json");
  assert.equal(fs.readFileSync(path.join(res.archiveDir, "plan.md"), "utf8"), "# Plan\n");
  assert.equal(fs.existsSync(path.join(stateDir, ACTIVE_DIR)), false);
  assert.deepEqual(archiveActivePlan(dir), { archived: false });
});

test("archiveActivePlan archives a schema-invalid manifest as invalid and leaves its bytes untouched", (t) => {
  const dir = mkTemp("ignis-ws-invalid-schema-");
  t.after(() => removeTree(dir));

  const { activeDir } = ensureWorkspaceStateDir(dir);
  const badSchema = JSON.stringify({ version: 1, sliceId: "BAD" });
  fs.writeFileSync(path.join(activeDir, MANIFEST_FILE), badSchema);
  fs.writeFileSync(path.join(activeDir, "plan.md"), "# Plan\n");

  const res = archiveActivePlan(dir, { reason: "completed" });
  assert.equal(res.archived, true);
  assert.equal(res.invalid, true);
  assert.equal(res.manifest, null);
  assert.match(path.basename(res.archiveDir), /^\d{8}T\d{6}Z-invalid(-\d+)?$/);
  assert.equal(fs.readFileSync(path.join(res.archiveDir, MANIFEST_FILE), "utf8"), badSchema);
  assert.equal(fs.readFileSync(path.join(res.archiveDir, "plan.md"), "utf8"), "# Plan\n");
  assert.equal(fs.existsSync(activeDir), false);
  assert.deepEqual(archiveActivePlan(dir), { archived: false });
});

test("two invalid archives get different archive directories", (t) => {
  const dir = mkTemp("ignis-ws-invalid-collision-");
  t.after(() => removeTree(dir));

  let { activeDir } = ensureWorkspaceStateDir(dir);
  fs.writeFileSync(path.join(activeDir, MANIFEST_FILE), "{not-json");
  const first = archiveActivePlan(dir);

  ({ activeDir } = ensureWorkspaceStateDir(dir));
  fs.writeFileSync(path.join(activeDir, MANIFEST_FILE), "{not-json");
  const second = archiveActivePlan(dir);

  assert.equal(first.archived, true);
  assert.equal(second.archived, true);
  assert.notEqual(second.archiveDir, first.archiveDir);
});

test("writeActiveManifest with replace supersedes an invalid manifest", (t) => {
  const dir = mkTemp("ignis-ws-invalid-replace-");
  t.after(() => removeTree(dir));

  const { activeDir } = ensureWorkspaceStateDir(dir);
  fs.writeFileSync(path.join(activeDir, MANIFEST_FILE), "{not-json");
  fs.writeFileSync(path.join(activeDir, "plan.md"), "# Old\n");

  const written = writeActiveManifest(dir, sampleManifest({ sliceId: "fresh" }), { replace: true });
  assert.equal(written.archivedPrevious?.archived, true);
  assert.equal(written.archivedPrevious?.invalid, true);
  assert.equal(written.archivedPrevious?.manifest, null);
  assert.equal(readActiveManifest(dir)?.manifest?.sliceId, "fresh");
});

test("writeActiveManifest without replace names the recovery for an invalid manifest", (t) => {
  const dir = mkTemp("ignis-ws-invalid-guard-");
  t.after(() => removeTree(dir));

  const { activeDir } = ensureWorkspaceStateDir(dir);
  fs.writeFileSync(path.join(activeDir, MANIFEST_FILE), "{not-json");

  assert.throws(
    () => writeActiveManifest(dir, sampleManifest()),
    (err) =>
      /ignis-workspace\.mjs archive/.test(err.message) &&
      /--replace/.test(err.message) &&
      err.message.includes("<plugin-root>/scripts/ignis-workspace.mjs archive")
  );
});

test("writeActiveManifest with replace still refuses a symlinked manifest", (t) => {
  const base = mkTemp("ignis-ws-sym-replace-");
  t.after(() => removeTree(base));

  const outsideDir = path.join(base, "outside");
  fs.mkdirSync(outsideDir, { recursive: true });
  const outsideFile = path.join(outsideDir, "secret.txt");
  fs.writeFileSync(outsideFile, "secret\n");

  const dir = path.join(base, "repo");
  const { activeDir } = ensureWorkspaceStateDir(dir);
  if (trySymlink(outsideFile, path.join(activeDir, MANIFEST_FILE), "file")) {
    assert.throws(() => writeActiveManifest(dir, sampleManifest(), { replace: true }), /symlink|contain/i);
  }
});

test("CLI supports init, write-manifest (--stdin/--file/--auto-git/--replace), set-status, read-file, status, archive", (t) => {
  const base = mkTemp("ignis-ws-cli-");
  t.after(() => removeTree(base));

  const repo = path.join(base, "repo");
  initGitRepo(repo, { files: { "README.md": "hi\n" } });

  const initOut = runCli(["init", "--cwd", repo, "--json"]);
  assert.equal(initOut.status, 0, initOut.stderr);
  const initJson = JSON.parse(initOut.stdout);
  assert.equal(initJson.root, path.resolve(repo));
  assert.match(initJson.baseSha, /^[0-9a-f]{40}$/i);
  assert.equal(initJson.branch, "main");

  const payload = sampleManifest({ baseSha: undefined, branch: undefined });
  const writeOut = runCli(["write-manifest", "--stdin", "--cwd", repo, "--auto-git", "--json"], {
    input: JSON.stringify(payload),
  });
  assert.equal(writeOut.status, 0, writeOut.stderr);
  const writeJson = JSON.parse(writeOut.stdout);
  assert.equal(writeJson.manifest.sliceId, "agyswm-74");
  assert.equal(writeJson.manifest.branch, "main");
  assert.match(writeJson.manifest.baseSha, /^[0-9a-f]{40}$/i);

  fs.writeFileSync(path.join(repo, WORKSPACE_STATE_DIR, ACTIVE_DIR, "plan.md"), "hello plan\n");
  const readOut = runCli(["read-file", "plan.md", "--cwd", repo]);
  assert.equal(readOut.status, 0, readOut.stderr);
  assert.equal(readOut.stdout, "hello plan\n");

  const setOut = runCli(["set-status", "in_progress", "--cwd", repo, "--json"]);
  assert.equal(setOut.status, 0, setOut.stderr);
  assert.equal(JSON.parse(setOut.stdout).manifest.status, "in_progress");

  const statusOut = runCli(["status", "--cwd", repo, "--json"]);
  assert.equal(statusOut.status, 0, statusOut.stderr);
  assert.equal(JSON.parse(statusOut.stdout).manifest.status, "in_progress");

  const manifestFile = path.join(base, "next.json");
  fs.writeFileSync(manifestFile, JSON.stringify(sampleManifest({ sliceId: "agyswm-75" })));
  const failReplace = runCli(["write-manifest", "--file", manifestFile, "--cwd", repo, "--json"]);
  assert.notEqual(failReplace.status, 0);

  const okReplace = runCli(["write-manifest", "--file", manifestFile, "--cwd", repo, "--replace", "--json"]);
  assert.equal(okReplace.status, 0, okReplace.stderr);
  assert.equal(JSON.parse(okReplace.stdout).manifest.sliceId, "agyswm-75");

  const archOut = runCli(["archive", "--reason", "done", "--cwd", repo, "--json"]);
  assert.equal(archOut.status, 0, archOut.stderr);
  const archJson = JSON.parse(archOut.stdout);
  assert.equal(archJson.archived, true);
  assert.equal(archJson.manifest.archiveReason, "done");

  const greenfield = path.join(base, "non-git");
  fs.mkdirSync(greenfield, { recursive: true });
  const gfInit = runCli(["init", "--cwd", greenfield, "--json"]);
  assert.equal(gfInit.status, 0, gfInit.stderr);
  const gfJson = JSON.parse(gfInit.stdout);
  assert.equal(gfJson.baseSha, null);
  assert.equal(gfJson.branch, null);

  const badTypo = runCli(["write-manifest", "--file", manifestFile, "--cwd", repo, "--replcae"]);
  assert.equal(badTypo.status, 1);
  assert.match(badTypo.stderr, /Unknown flag: --replcae/);

  const wrongCmdFlag = runCli(["init", "--cwd", repo, "--replace"]);
  assert.equal(wrongCmdFlag.status, 1);
  assert.match(wrongCmdFlag.stderr, /Unknown flag: --replace/);
});

test("archiveActivePlan rolls back active/ when archived manifest write fails", (t) => {
  if (process.platform === "win32" || (typeof process.getuid === "function" && process.getuid() === 0)) {
    t.skip("requires non-root POSIX directory permissions");
    return;
  }
  const base = mkTemp("ignis-ws-arch-rb-");
  const activeDir = path.join(base, WORKSPACE_STATE_DIR, ACTIVE_DIR);
  t.after(() => {
    try {
      fs.chmodSync(activeDir, 0o700);
    } catch {}
    removeTree(base);
  });

  writeActiveManifest(base, sampleManifest({ sliceId: "rb-slice" }));
  fs.chmodSync(activeDir, 0o500);

  const res = archiveActivePlan(base, { reason: "completed" });
  fs.chmodSync(activeDir, 0o700);

  assert.equal(res.archived, false);
  assert.ok(typeof res.error === "string" && res.error.length > 0);
  const restored = readActiveManifest(base);
  assert.equal(restored?.manifest?.sliceId, "rb-slice");
  assert.equal(restored?.manifest?.status, "prepared");
  const archiveEntries = fs.readdirSync(path.join(base, WORKSPACE_STATE_DIR, ARCHIVE_DIR));
  assert.deepEqual(archiveEntries, []);
});

test("prepareActivePlan restore preserves non-empty .ignis-swarm/archive", (t) => {
  const dir = mkTemp("ignis-ws-prepare-restore-keep-archive-");
  t.after(() => removeTree(dir));

  const stateDir = path.join(dir, WORKSPACE_STATE_DIR);
  const archiveRoot = path.join(stateDir, ARCHIVE_DIR);
  prepareActivePlan(dir, {
    manifest: sampleManifest({ sliceId: "oldest", title: "Oldest" }),
    planText: "# Oldest\n",
  });
  const oldestArch = archiveActivePlan(dir, { reason: "completed" });
  assert.equal(oldestArch.archived, true);

  prepareActivePlan(dir, {
    manifest: sampleManifest({ sliceId: "prior", title: "Prior" }),
    planText: "# Prior\n",
  });

  const originalRenameSync = fs.renameSync;
  t.mock.method(fs, "renameSync", (from, to) => {
    if (isStagingToActiveRename(from, to)) throw renameFailure("activation rename failed");
    return originalRenameSync(from, to);
  });

  const message = thrownMessage(() =>
    prepareActivePlan(dir, { manifest: sampleManifest({ sliceId: "next" }), planText: "# Next\n" })
  );
  assert.match(message, /earlier plan was restored/);
  assert.equal(readActiveManifest(dir).manifest.sliceId, "prior");
  assert.deepEqual(fs.readdirSync(archiveRoot), [path.basename(oldestArch.archiveDir)]);
});

test("readActiveManifest loads a stored manifest with a leading UTF-8 BOM cleanly", (t) => {
  const dir = mkTemp("ignis-ws-stored-bom-");
  t.after(() => removeTree(dir));

  const { activeDir } = ensureWorkspaceStateDir(dir);
  const manifest = sampleManifest({ sliceId: "bom-slice", status: "prepared" });
  fs.writeFileSync(path.join(activeDir, MANIFEST_FILE), `\uFEFF${JSON.stringify(manifest, null, 2)}\n`, "utf8");

  const loaded = readActiveManifest(dir);
  assert.equal(loaded.error, undefined);
  assert.equal(loaded.invalid, undefined);
  assert.equal(loaded.manifest.sliceId, "bom-slice");
  assert.equal(loaded.manifest.status, "prepared");

  const archived = archiveActivePlan(dir, { reason: "completed" });
  assert.equal(archived.archived, true);
  assert.equal(archived.invalid, undefined);
  assert.equal(archived.manifest.sliceId, "bom-slice");
});

test("updateActiveStatus enforces valid transitions and strips archivedAt and archiveReason on reactivation", (t) => {
  const base = mkTemp("ignis-ws-transitions-");
  t.after(() => removeTree(base));

  const dir = path.join(base, "normal");
  fs.mkdirSync(dir, { recursive: true });
  writeActiveManifest(dir, sampleManifest({ status: "prepared" }));
  const manifestPath = path.join(dir, WORKSPACE_STATE_DIR, ACTIVE_DIR, MANIFEST_FILE);
  const beforePrepared = fs.readFileSync(manifestPath, "utf8");

  assert.throws(
    () => updateActiveStatus(dir, "prepared"),
    /invalid status transition: prepared -> prepared/
  );
  assert.equal(fs.readFileSync(manifestPath, "utf8"), beforePrepared);

  const started = updateActiveStatus(dir, "in_progress");
  assert.equal(started.manifest.status, "in_progress");
  const beforeInProgress = fs.readFileSync(manifestPath, "utf8");

  assert.throws(
    () => updateActiveStatus(dir, "prepared"),
    /invalid status transition: in_progress -> prepared/
  );
  assert.equal(fs.readFileSync(manifestPath, "utf8"), beforeInProgress);

  assert.throws(
    () => updateActiveStatus(dir, "in_progress"),
    /invalid status transition: in_progress -> in_progress/
  );
  assert.equal(fs.readFileSync(manifestPath, "utf8"), beforeInProgress);

  const legacyDir = path.join(base, "legacy");
  fs.mkdirSync(legacyDir, { recursive: true });
  writeLegacyActiveManifest(legacyDir);
  const legacyPath = path.join(legacyDir, WORKSPACE_STATE_DIR, ACTIVE_DIR, MANIFEST_FILE);
  const beforeLegacy = fs.readFileSync(legacyPath, "utf8");
  assert.throws(
    () => updateActiveStatus(legacyDir, "prepared"),
    /invalid status transition: completed -> prepared/
  );
  assert.equal(fs.readFileSync(legacyPath, "utf8"), beforeLegacy);
  const resumedLegacy = updateActiveStatus(legacyDir, "in_progress");
  assert.equal(resumedLegacy.manifest.status, "in_progress");

  for (const targetStatus of ["prepared", "in_progress"]) {
    const restoredDir = path.join(base, `restored-${targetStatus}`);
    const { activeDir } = ensureWorkspaceStateDir(restoredDir);
    const archivedState = {
      ...sampleManifest({ status: "archived" }),
      version: 1,
      archivedAt: "2026-12-01T00:00:00.000Z",
      archiveReason: "superseded",
    };
    fs.writeFileSync(path.join(activeDir, MANIFEST_FILE), `${JSON.stringify(archivedState, null, 2)}\n`);

    const reactivated = updateActiveStatus(restoredDir, targetStatus);
    assert.equal(reactivated.manifest.status, targetStatus);
    assert.equal("archivedAt" in reactivated.manifest, false);
    assert.equal("archiveReason" in reactivated.manifest, false);
    const stored = JSON.parse(fs.readFileSync(path.join(activeDir, MANIFEST_FILE), "utf8"));
    assert.equal(stored.status, targetStatus);
    assert.equal("archivedAt" in stored, false);
    assert.equal("archiveReason" in stored, false);
  }
});

test("archiveActivePlan validates reason bounds before touching activeDir and trims stored archiveReason", (t) => {
  const dir = mkTemp("ignis-ws-archive-reason-");
  t.after(() => removeTree(dir));

  writeActiveManifest(dir, sampleManifest({ sliceId: "reason-slice" }));
  const stateDir = path.join(dir, WORKSPACE_STATE_DIR);
  const activeDir = path.join(stateDir, ACTIVE_DIR);
  const manifestPath = path.join(activeDir, MANIFEST_FILE);
  const manifestBefore = fs.readFileSync(manifestPath, "utf8");

  for (const badReason of ["", "   ", "a".repeat(161), "line1\nline2", "bad\x00reason", 123, null]) {
    assert.throws(
      () => archiveActivePlan(dir, { reason: badReason }),
      /reason/i,
      `expected reject for ${JSON.stringify(badReason)}`
    );
    assert.equal(fs.existsSync(activeDir), true);
    assert.equal(fs.readFileSync(manifestPath, "utf8"), manifestBefore);
    assert.equal(fs.existsSync(path.join(stateDir, ARCHIVE_DIR)), false);
  }

  const trimmed = archiveActivePlan(dir, { reason: "  shipped cleanly  " });
  assert.equal(trimmed.archived, true);
  assert.equal(trimmed.manifest.archiveReason, "shipped cleanly");

  writeActiveManifest(dir, sampleManifest({ sliceId: "max-reason" }));
  const exactMax = "x".repeat(160);
  const maxed = archiveActivePlan(dir, { reason: exactMax });
  assert.equal(maxed.archived, true);
  assert.equal(maxed.manifest.archiveReason, exactMax);
});
