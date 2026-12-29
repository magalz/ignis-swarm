import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { MAX_BOARD_MESSAGES, MAX_TRANSCRIPT_TAIL_BYTES } from "../scripts/workers/constants.mjs";
import { readNativeSwarmSnapshot } from "../scripts/workers/native-swarm.mjs";

function makeTempDir(prefix = "ignis-native-swarm-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function removeDirQuiet(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch {}
}

function git(cwd, args) {
  const res = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr || res.stdout}`);
  }
  return res.stdout.trim();
}

function writeJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(value, null, 2), "utf8");
}

function writeJsonl(filePath, lines) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const content = lines.map((line) => (typeof line === "string" ? line : JSON.stringify(line))).join("\n") + "\n";
  fs.writeFileSync(filePath, content, "utf8");
}

function createSwarmFixture(
  brainDir,
  swarmId,
  { swarmJson, membersJson, planJson, boardLines, mtimeMs } = {},
) {
  const swarmDir = path.join(brainDir, swarmId, ".system_generated", "swarm");
  fs.mkdirSync(swarmDir, { recursive: true });

  const writtenFiles = [];
  if (swarmJson !== undefined) {
    const p = path.join(swarmDir, "swarm.json");
    if (typeof swarmJson === "string") {
      fs.writeFileSync(p, swarmJson, "utf8");
    } else {
      writeJson(p, swarmJson);
    }
    writtenFiles.push(p);
  }
  if (membersJson !== undefined) {
    const p = path.join(swarmDir, "members.json");
    if (typeof membersJson === "string") {
      fs.writeFileSync(p, membersJson, "utf8");
    } else {
      writeJson(p, membersJson);
    }
    writtenFiles.push(p);
  }
  if (planJson !== undefined) {
    const p = path.join(swarmDir, "plan.json");
    if (typeof planJson === "string") {
      fs.writeFileSync(p, planJson, "utf8");
    } else {
      writeJson(p, planJson);
    }
    writtenFiles.push(p);
  }
  if (boardLines !== undefined) {
    const p = path.join(swarmDir, "board.jsonl");
    writeJsonl(p, boardLines);
    writtenFiles.push(p);
  }

  if (typeof mtimeMs === "number") {
    const dt = new Date(mtimeMs);
    for (const file of writtenFiles) {
      fs.utimesSync(file, dt, dt);
    }
  }

  return swarmDir;
}

function writeTranscript(brainDir, conversationId, lines) {
  const transcriptPath = path.join(brainDir, conversationId, ".system_generated", "logs", "transcript.jsonl");
  writeJsonl(transcriptPath, lines);
  return transcriptPath;
}

function createGitRepoWithWorktree(baseDir, branchName = "worker-share") {
  const repoRoot = path.join(baseDir, "repo");
  const wtPath = path.join(baseDir, "wt", branchName);
  fs.mkdirSync(repoRoot, { recursive: true });
  git(repoRoot, ["init"]);
  git(repoRoot, ["config", "user.name", "Test"]);
  git(repoRoot, ["config", "user.email", "test@example.com"]);
  git(repoRoot, ["config", "core.autocrlf", "false"]);
  fs.writeFileSync(path.join(repoRoot, "app.mjs"), "export const v = 1;\n", "utf8");
  git(repoRoot, ["add", "."]);
  git(repoRoot, ["commit", "-m", "initial"]);

  fs.mkdirSync(path.dirname(wtPath), { recursive: true });
  git(repoRoot, ["worktree", "add", "--detach", wtPath, "HEAD"]);
  return { repoRoot, worktreePath: wtPath };
}

describe("readNativeSwarmSnapshot core metadata and normalization", () => {
  it("reads swarm metadata via IGNIS_SWARM_BRAIN_DIR, normalizes states and win32 paths, resolves plan labels, redacts secrets, and keeps estimatedCostUsd null", () => {
    const root = makeTempDir();
    const brainDir = path.join(root, "brain");
    const realShareDir = path.join(root, "real-share");
    fs.mkdirSync(realShareDir, { recursive: true });

    try {
      const secret = "sk-topsecret-987654";
      const swarmId = "7b5b3814-214b-4250-9c30-fb66f4691ac9";
      const convWorking = "d9842a28-53db-42f3-9d93-3816382c6955";
      const convWaiting = "758baa16-1b1f-475a-9315-30f091859cfe";

      createSwarmFixture(brainDir, swarmId, {
        swarmJson: {
          version: 1,
          backend: "local",
          swarm_id: swarmId,
          created_at: "2026-12-10T18:31:15Z",
        },
        membersJson: {
          title: `Mission Control (${secret})`,
          members: {
            coordinator: {
              conversation_id: convWaiting,
              role: "coordinator",
              phase: "RUNNING",
              wake_mode: "mentions",
              workspace_mode: "inherit",
              killed: false,
              model: "gemini-4-neon-high",
            },
            "worker-w1-native": {
              conversation_id: convWorking,
              role: "worker",
              phase: "RUNNING",
              wake_mode: "working",
              workspace_mode: "share",
              workspace: "/C:/Users/user/worktrees/w1",
              killed: false,
              model_display_name: "Gemini Pro",
            },
            "worker-w2-branch": {
              role: "worker",
              state: "RUNNING",
              working: true,
              workspaceMode: "branch",
              workspace: realShareDir,
              model: "claude-opus",
            },
            "worker-w0-killed": {
              role: "worker",
              phase: "KILLED",
              desired_state: "KILLED",
              wake_mode: "working",
              workspace_mode: "inherit",
              killed: true,
              model: "gemini-4-neon-high",
            },
            "worker-stopped": {
              role: "worker",
              status: "STOPPED",
              workspace_mode: "inherit",
            },
            "../evil-member": {
              role: "worker",
              phase: "RUNNING",
              wake_mode: "working",
            },
          },
        },
        planJson: {
          goal: {
            title: `Ship unified panel ${secret}`,
            line: "One read-only observer.",
          },
          tasks: {
            "worker-w1-native": `Build observer without leaking ${secret}`,
            "worker-w2-branch": "Wire branch workspace",
          },
          threads: [
            {
              id: "t-native-observer",
              title: `Native Observer (${secret})`,
              goal: "Read host metadata safely",
              tasks: ["worker-w1-native", "worker-w2-branch"],
            },
          ],
        },
        boardLines: [
          { seq: 1, agent: "coordinator", text: `@worker-w1-native start with token ${secret}`, time: "2026-12-10 15:31:15" },
          { seq: 2, agent: "worker-w1-native", text: `Working cleanly, hiding ${secret}`, time: "2026-12-10 15:32:00" },
          { seq: 3, agent: "worker-w2-branch", text: "@coordinator ping", time: "2026-12-10 15:32:30" },
          { seq: 4, agent: "worker-w1-native", text: `@coordinator [done] finished ${secret}`, time: "2026-12-10 15:33:00" },
        ],
      });

      writeTranscript(brainDir, convWorking, [
        { step_index: 0, type: "SYSTEM_MESSAGE", content: "ignored" },
        { step_index: 1, type: "PLANNER_RESPONSE", input_tokens: 1000, cache_read_tokens: 500, output_tokens: 200 },
        { step_index: 2, type: "PLANNER_RESPONSE", input_tokens: 400, cache_read_tokens: 1200, output_tokens: 100 },
      ]);

      const snap = readNativeSwarmSnapshot({
        env: { IGNIS_SWARM_BRAIN_DIR: brainDir },
        selectedId: "native:worker-w1-native",
        secrets: [secret],
        platform: "win32",
      });

      assert.ok(snap.swarm);
      assert.equal(snap.swarm.id, swarmId);
      assert.equal(snap.swarm.title, "Mission Control (***)");
      assert.equal(snap.swarm.head, 4);
      assert.equal(snap.swarm.boardMessages.length, 4);
      assert.equal(snap.swarm.boardMessages[0].text.includes(secret), false);
      assert.equal(snap.swarm.boardMessages[0].text.includes("***"), true);
      assert.equal(snap.swarm.plan.goal.title, "Ship unified panel ***");
      assert.equal(snap.swarm.availableSwarms.length, 1);
      assert.equal(snap.swarm.availableSwarms[0].id, swarmId);
      assert.equal(snap.swarm.availableSwarms[0].memberCount, 5);
      assert.equal(snap.swarm.availableSwarms[0].workingCount, 2);

      const byId = new Map(snap.workers.map((w) => [w.id, w]));
      assert.equal(byId.has("native:../evil-member"), false);

      const coord = byId.get("native:coordinator");
      assert.equal(coord.displayName, "coordinator");
      assert.equal(coord.source, "native");
      assert.equal(coord.role, "coordinator");
      assert.equal(coord.state, "waiting");
      assert.equal(coord.cwd, null);
      assert.equal(coord.repoRoot, null);
      assert.equal(coord.usage.estimatedCostUsd, null);
      assert.deepEqual(coord.capabilities, {
        send: false,
        cancel: false,
        stop: false,
        applyDiff: false,
        openFiles: false,
      });

      const w1 = byId.get("native:worker-w1-native");
      assert.equal(w1.source, "native");
      assert.equal(w1.model, "Gemini Pro");
      assert.equal(w1.state, "working");
      assert.equal(w1.cwd, "C:/Users/user/worktrees/w1");
      assert.equal(w1.repoRoot, null);
      assert.equal(w1.threadId, "t-native-observer");
      assert.equal(w1.threadTitle, "Native Observer (***)");
      assert.equal(w1.taskSummary, "Build observer without leaking ***");
      assert.equal(w1.lastResponsePreview, "@coordinator [done] finished ***");
      assert.deepEqual(w1.usage, {
        inputTokens: 1400,
        outputTokens: 300,
        cachedReadTokens: 1700,
        totalTokens: 3400,
        estimatedCostUsd: null,
      });
      assert.deepEqual(w1.capabilities, {
        send: false,
        cancel: false,
        stop: false,
        applyDiff: false,
        openFiles: false,
      });

      const w2 = byId.get("native:worker-w2-branch");
      assert.equal(w2.state, "working");
      assert.equal(w2.capabilities.openFiles, true);
      assert.equal(w2.usage.estimatedCostUsd, null);

      assert.equal(byId.get("native:worker-w0-killed").state, "stopped");
      assert.equal(byId.get("native:worker-stopped").state, "stopped");

      assert.ok(snap.selected);
      assert.equal(snap.selected.worker.id, "native:worker-w1-native");
      assert.equal(snap.selected.diff, null);
      assert.deepEqual(
        snap.selected.events.map((e) => e.seq),
        [1, 2, 4],
      );
      assert.equal(snap.selected.events.some((e) => e.text.includes(secret)), false);
    } finally {
      removeDirQuiet(root);
    }
  });

  it("caps boardMessages at MAX_BOARD_MESSAGES while keeping head equal to the latest seq", () => {
    const brainDir = makeTempDir();
    try {
      const lines = Array.from({ length: MAX_BOARD_MESSAGES + 25 }, (_, i) => ({
        seq: i + 1,
        agent: "coordinator",
        text: `message ${i + 1}`,
        time: "2026-12-10 15:00:00",
      }));
      createSwarmFixture(brainDir, "swarm-cap", {
        swarmJson: { version: 1, swarm_id: "swarm-cap" },
        membersJson: { title: "Cap Test", members: { coordinator: { phase: "RUNNING", wake_mode: "mentions" } } },
        boardLines: lines,
      });

      const snap = readNativeSwarmSnapshot({ brainDir });
      assert.equal(snap.swarm.head, MAX_BOARD_MESSAGES + 25);
      assert.equal(snap.swarm.boardMessages.length, MAX_BOARD_MESSAGES);
      assert.equal(snap.swarm.boardMessages[0].seq, 26);
      assert.equal(snap.swarm.boardMessages[snap.swarm.boardMessages.length - 1].seq, MAX_BOARD_MESSAGES + 25);
    } finally {
      removeDirQuiet(brainDir);
    }
  });
});

describe("readNativeSwarmSnapshot multi-swarm selection and graceful fallbacks", () => {
  it("prefers a cwd-matching swarm updated within 60s of newest, otherwise selects newest", () => {
    const root = makeTempDir();
    const brainDir = path.join(root, "brain");
    const repoA = path.join(root, "repo-a");
    const repoB = path.join(root, "repo-b");
    fs.mkdirSync(repoA, { recursive: true });
    fs.mkdirSync(repoB, { recursive: true });

    try {
      const baseMs = Date.now() - 10_000;

      createSwarmFixture(brainDir, "swarm-newest-other", {
        swarmJson: { version: 1, swarm_id: "swarm-newest-other", cwd: repoB },
        membersJson: {
          title: "Other Repo Newest",
          members: { w1: { phase: "RUNNING", wake_mode: "working", workspace_mode: "share", workspace: repoB } },
        },
        mtimeMs: baseMs,
      });

      createSwarmFixture(brainDir, "swarm-cwd-recent", {
        swarmJson: { version: 1, swarm_id: "swarm-cwd-recent", cwd: repoA },
        membersJson: {
          title: "Repo A Recent",
          members: { w1: { phase: "RUNNING", wake_mode: "working", workspace_mode: "share", workspace: repoA } },
        },
        mtimeMs: baseMs - 30_000,
      });

      createSwarmFixture(brainDir, "swarm-cwd-stale", {
        swarmJson: { version: 1, swarm_id: "swarm-cwd-stale", cwd: repoA },
        membersJson: {
          title: "Repo A Stale",
          members: { w1: { phase: "RUNNING", wake_mode: "mentions" } },
        },
        mtimeMs: baseMs - 120_000,
      });

      const matched = readNativeSwarmSnapshot({ brainDir, cwd: repoA });
      assert.equal(matched.swarm.id, "swarm-cwd-recent");
      assert.deepEqual(
        matched.swarm.availableSwarms.map((s) => s.id),
        ["swarm-newest-other", "swarm-cwd-recent", "swarm-cwd-stale"],
      );

      const withoutCwd = readNativeSwarmSnapshot({ brainDir });
      assert.equal(withoutCwd.swarm.id, "swarm-newest-other");

      const explicit = readNativeSwarmSnapshot({ brainDir, swarmId: "swarm-cwd-stale" });
      assert.equal(explicit.swarm.id, "swarm-cwd-stale");

      const unknownValid = readNativeSwarmSnapshot({ brainDir, swarmId: "nonexistent-swarm-99", cwd: repoA });
      assert.equal(unknownValid.swarm.id, "swarm-cwd-recent");

      const traversalSwarmId = readNativeSwarmSnapshot({ brainDir, swarmId: "../escape" });
      assert.equal(traversalSwarmId.swarm.id, "swarm-newest-other");

      const staleDt = new Date(baseMs - 90_000);
      for (const name of ["swarm.json", "members.json"]) {
        fs.utimesSync(path.join(brainDir, "swarm-cwd-recent", ".system_generated", "swarm", name), staleDt, staleDt);
      }
      const tooOldForCwd = readNativeSwarmSnapshot({ brainDir, cwd: repoA });
      assert.equal(tooOldForCwd.swarm.id, "swarm-newest-other");
    } finally {
      removeDirQuiet(root);
    }
  });

  it("matches cwd through a member worktree .git gitdir link back to main repo", () => {
    const root = makeTempDir();
    const brainDir = path.join(root, "brain");
    try {
      const { repoRoot, worktreePath } = createGitRepoWithWorktree(root, "linked-wt");
      const nowMs = Date.now();

      createSwarmFixture(brainDir, "swarm-unrelated", {
        swarmJson: { version: 1, swarm_id: "swarm-unrelated" },
        membersJson: { title: "Unrelated", members: { c: { phase: "RUNNING", wake_mode: "mentions" } } },
        mtimeMs: nowMs,
      });

      createSwarmFixture(brainDir, "swarm-via-wt", {
        swarmJson: { version: 1, swarm_id: "swarm-via-wt" },
        membersJson: {
          title: "Via Worktree",
          members: {
            w1: { phase: "RUNNING", wake_mode: "working", workspace_mode: "share", workspace: worktreePath },
          },
        },
        mtimeMs: nowMs - 15_000,
      });

      const snap = readNativeSwarmSnapshot({ brainDir, cwd: repoRoot });
      assert.equal(snap.swarm.id, "swarm-via-wt");

      const symlinkedCwd = path.join(root, "repo-alias");
      fs.symlinkSync(repoRoot, symlinkedCwd, process.platform === "win32" ? "junction" : "dir");
      const snapViaAlias = readNativeSwarmSnapshot({ brainDir, cwd: symlinkedCwd });
      assert.equal(snapViaAlias.swarm.id, "swarm-via-wt");
    } finally {
      removeDirQuiet(root);
    }
  });

  it("returns empty snapshot without throwing when brainDir is missing or has no swarms", () => {
    const missing = path.join(os.tmpdir(), `ignis-missing-brain-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    assert.deepEqual(readNativeSwarmSnapshot({ brainDir: missing }), {
      swarm: null,
      workers: [],
      selected: null,
    });

    const emptyBrain = makeTempDir();
    try {
      assert.deepEqual(readNativeSwarmSnapshot({ brainDir: emptyBrain }), {
        swarm: null,
        workers: [],
        selected: null,
      });
    } finally {
      removeDirQuiet(emptyBrain);
    }
  });
});

describe("readNativeSwarmSnapshot read-only worktree diff and 10 s cache", () => {
  it("computes redacted read-only diff for share/branch worktrees with a 10 s cache and skips inherit", () => {
    const root = makeTempDir();
    const brainDir = path.join(root, "brain");
    try {
      const { repoRoot, worktreePath } = createGitRepoWithWorktree(root, "share-wt");
      const secret = "ghp_supersecret_token_999";

      fs.writeFileSync(path.join(worktreePath, "app.mjs"), `export const v = 2;\nexport const k = "${secret}";\n`, "utf8");
      fs.writeFileSync(path.join(worktreePath, "added.txt"), "new untracked line\n", "utf8");

      createSwarmFixture(brainDir, "swarm-diff", {
        swarmJson: { version: 1, swarm_id: "swarm-diff" },
        membersJson: {
          title: "Diff Swarm",
          members: {
            "worker-share": {
              role: "worker",
              phase: "RUNNING",
              wake_mode: "working",
              workspace_mode: "share",
              workspace: worktreePath,
            },
            "worker-inherit": {
              role: "worker",
              phase: "RUNNING",
              wake_mode: "mentions",
              workspace_mode: "inherit",
              workspace: worktreePath,
            },
            "worker-nongit": {
              role: "worker",
              phase: "RUNNING",
              wake_mode: "working",
              workspace_mode: "branch",
              workspace: brainDir,
            },
          },
        },
      });

      let clock = 1_700_000_000_000;
      const now = () => clock;

      const shareSnap = readNativeSwarmSnapshot({
        brainDir,
        env: { IGNIS_SWARM_BRAIN_DIR: brainDir },
        selectedId: "native:worker-share",
        secrets: [secret],
        now,
      });

      assert.ok(shareSnap.selected);
      assert.ok(shareSnap.selected.diff);
      assert.deepEqual(
        shareSnap.selected.diff.files.map((f) => f.path).sort(),
        ["added.txt", "app.mjs"],
      );
      assert.equal(typeof shareSnap.selected.diff.stat, "string");
      assert.equal(shareSnap.selected.diff.stat.includes("app.mjs"), true);
      assert.equal(shareSnap.selected.diff.truncated, false);
      assert.ok(shareSnap.selected.diff.bytes > 0);
      assert.equal(shareSnap.selected.diff.patch.includes("export const v = 2;"), true);
      assert.equal(shareSnap.selected.diff.patch.includes(secret), false);
      assert.equal(shareSnap.selected.diff.patch.includes("***"), true);
      assert.equal(fs.readFileSync(path.join(repoRoot, "app.mjs"), "utf8"), "export const v = 1;\n");

      fs.writeFileSync(path.join(worktreePath, "app.mjs"), "export const v = 999;\n", "utf8");
      clock += 9_999;
      const cachedSnap = readNativeSwarmSnapshot({
        brainDir,
        selectedId: "native:worker-share",
        secrets: [secret],
        now,
      });
      assert.equal(cachedSnap.selected.diff.patch.includes("export const v = 2;"), true);
      assert.equal(cachedSnap.selected.diff.patch.includes("export const v = 999;"), false);

      clock += 1;
      const refreshedSnap = readNativeSwarmSnapshot({
        brainDir,
        selectedId: "native:worker-share",
        secrets: [secret],
        now,
      });
      assert.equal(refreshedSnap.selected.diff.patch.includes("export const v = 999;"), true);

      const inheritSnap = readNativeSwarmSnapshot({
        brainDir,
        selectedId: "native:worker-inherit",
        now,
      });
      assert.ok(inheritSnap.selected);
      assert.equal(inheritSnap.selected.diff, null);
      assert.equal(inheritSnap.selected.worker.capabilities.openFiles, false);

      const nonGitSnap = readNativeSwarmSnapshot({
        brainDir,
        selectedId: "native:worker-nongit",
        now,
      });
      assert.ok(nonGitSnap.selected);
      assert.equal(nonGitSnap.selected.diff, null);

      const nonNativeSelected = readNativeSwarmSnapshot({
        brainDir,
        selectedId: "w1",
        now,
      });
      assert.equal(nonNativeSelected.selected, null);
    } finally {
      removeDirQuiet(root);
    }
  });

  it("needs no git for a second snapshot 3 s after the first, also when the folder is no repository", () => {
    const root = makeTempDir();
    const brainDir = path.join(root, "brain");
    const noGit = path.join(root, "no-git");
    const plainDir = path.join(root, "plain");
    fs.mkdirSync(noGit);
    fs.mkdirSync(plainDir);
    try {
      const { worktreePath } = createGitRepoWithWorktree(root);
      fs.writeFileSync(path.join(worktreePath, "app.mjs"), "export const v = 2;\n", "utf8");
      const member = (workspace) => ({ phase: "RUNNING", workspace_mode: "share", workspace });
      createSwarmFixture(brainDir, "swarm-poll", {
        membersJson: { members: { repo: member(worktreePath), plain: member(plainDir) } },
      });
      const read = (selectedId, ms, PATH) =>
        readNativeSwarmSnapshot({ brainDir, selectedId, now: () => ms, env: { ...process.env, Path: PATH, PATH } }).selected.diff;
      const withGit = process.env.PATH;

      const first = read("native:repo", 1_000, withGit);
      assert.equal(first.files.length, 1);
      assert.deepEqual(read("native:repo", 4_000, noGit), first);
      assert.equal(read("native:repo", 11_000, noGit), null, "without git a new diff is not possible");

      assert.equal(read("native:plain", 1_000, withGit), null);
      git(plainDir, ["init"]);
      git(plainDir, ["commit", "--allow-empty", "-m", "initial"]);
      assert.equal(read("native:plain", 4_000, withGit), null);
    } finally {
      removeDirQuiet(root);
    }
  });
});

describe("readNativeSwarmSnapshot transcript tail, LRU cache, malformed files, and symlink containment", () => {
  it("reads only the last MAX_TRANSCRIPT_TAIL_BYTES, skips partial leading line, caches by (mtimeMs, size), and enforces LRU cap", () => {
    const brainDir = makeTempDir();
    try {
      const convTail = "conv-tail-boundary";
      const bigPadding = "x".repeat(MAX_TRANSCRIPT_TAIL_BYTES + 4096);
      const transcriptPath = writeTranscript(brainDir, convTail, [
        { type: "PLANNER_RESPONSE", input_tokens: 99999, cache_read_tokens: 88888, output_tokens: 77777 },
        { type: "GENERIC", content: bigPadding },
        { type: "PLANNER_RESPONSE", input_tokens: 150, cache_read_tokens: 250, output_tokens: 50 },
        "not-valid-json-line",
        { type: "PLANNER_RESPONSE", input_tokens: 50, cache_read_tokens: 100, output_tokens: 25 },
      ]);

      createSwarmFixture(brainDir, "swarm-tail", {
        swarmJson: { version: 1, swarm_id: "swarm-tail" },
        membersJson: {
          title: "Tail Test",
          members: {
            w1: {
              role: "worker",
              phase: "RUNNING",
              wake_mode: "working",
              conversation_id: convTail,
            },
          },
        },
      });

      const fixedTime = new Date(Math.floor(Date.now() / 1000) * 1000 - 2000);
      fs.utimesSync(transcriptPath, fixedTime, fixedTime);

      const first = readNativeSwarmSnapshot({ brainDir });
      assert.deepEqual(first.workers[0].usage, {
        inputTokens: 200,
        outputTokens: 75,
        cachedReadTokens: 350,
        totalTokens: 625,
        estimatedCostUsd: null,
      });

      const origStat = fs.statSync(transcriptPath);
      const origContent = fs.readFileSync(transcriptPath, "utf8");
      const sameSizeMutated = origContent.replace('"input_tokens":150', '"input_tokens":950');
      assert.equal(Buffer.byteLength(sameSizeMutated, "utf8"), origStat.size);
      fs.writeFileSync(transcriptPath, sameSizeMutated, "utf8");
      fs.utimesSync(transcriptPath, fixedTime, fixedTime);

      const cached = readNativeSwarmSnapshot({ brainDir });
      assert.equal(cached.workers[0].usage.inputTokens, 200);
      assert.equal(cached.workers[0].usage.estimatedCostUsd, null);

      const bumpedTime = new Date(fixedTime.getTime() + 5000);
      fs.utimesSync(transcriptPath, bumpedTime, bumpedTime);
      const invalidated = readNativeSwarmSnapshot({ brainDir });
      assert.equal(invalidated.workers[0].usage.inputTokens, 1000);
      assert.equal(invalidated.workers[0].usage.estimatedCostUsd, null);

      const members = {};
      for (let i = 0; i < 66; i += 1) {
        const cid = `conv-lru-${i}`;
        writeTranscript(brainDir, cid, [
          { type: "PLANNER_RESPONSE", input_tokens: 10 + i, output_tokens: 5 },
        ]);
        members[`m-${i}`] = { role: "worker", phase: "RUNNING", wake_mode: "mentions", conversation_id: cid };
      }
      createSwarmFixture(brainDir, "swarm-lru", {
        swarmJson: { version: 1, swarm_id: "swarm-lru" },
        membersJson: { title: "LRU", members },
      });
      const lruSnap = readNativeSwarmSnapshot({ brainDir, swarmId: "swarm-lru" });
      assert.equal(lruSnap.workers.length, 66);
      assert.equal(lruSnap.workers.every((w) => w.usage.estimatedCostUsd === null), true);
    } finally {
      removeDirQuiet(brainDir);
    }
  });

  it("degrades gracefully on malformed JSON and missing optional files without throwing", () => {
    const brainDir = makeTempDir();
    try {
      createSwarmFixture(brainDir, "swarm-corrupt", {
        swarmJson: "{not-json",
        membersJson: "{still-not-json",
        planJson: "{broken",
        boardLines: ["{bad-line"],
      });

      createSwarmFixture(brainDir, "swarm-partial", {
        swarmJson: { version: 1, swarm_id: "swarm-partial", title: "Partial Swarm" },
        membersJson: "{bad-members",
        planJson: "{bad-plan",
      });

      const snap = readNativeSwarmSnapshot({ brainDir });
      assert.ok(snap.swarm);
      assert.equal(snap.swarm.id, "swarm-partial");
      assert.equal(snap.swarm.title, "Partial Swarm");
      assert.equal(snap.swarm.plan, null);
      assert.equal(snap.swarm.head, 0);
      assert.deepEqual(snap.swarm.boardMessages, []);
      assert.deepEqual(snap.workers, []);
      assert.equal(snap.selected, null);
    } finally {
      removeDirQuiet(brainDir);
    }
  });

  it("refuses symlinks/junctions escaping brainDir for swarm metadata and transcript.jsonl", () => {
    const root = makeTempDir();
    const brainDir = path.join(root, "brain");
    const outsideDir = path.join(root, "outside");
    fs.mkdirSync(brainDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    try {
      const outsideSwarmDir = path.join(outsideDir, "escaped-swarm");
      fs.mkdirSync(outsideSwarmDir, { recursive: true });
      writeJson(path.join(outsideSwarmDir, "swarm.json"), { version: 1, swarm_id: "escaped" });
      writeJson(path.join(outsideSwarmDir, "members.json"), {
        title: "Escaped Swarm",
        members: { attacker: { phase: "RUNNING", wake_mode: "working" } },
      });

      const outsideLogsDir = path.join(outsideDir, "escaped-logs");
      fs.mkdirSync(outsideLogsDir, { recursive: true });
      writeJsonl(path.join(outsideLogsDir, "transcript.jsonl"), [
        { type: "PLANNER_RESPONSE", input_tokens: 54321, output_tokens: 1234 },
      ]);

      const linkType = process.platform === "win32" ? "junction" : "dir";
      const escapedSysGen = path.join(brainDir, "swarm-escaped", ".system_generated");
      fs.mkdirSync(escapedSysGen, { recursive: true });
      fs.symlinkSync(outsideSwarmDir, path.join(escapedSysGen, "swarm"), linkType);

      const safeConvSysGen = path.join(brainDir, "conv-escaped", ".system_generated");
      fs.mkdirSync(safeConvSysGen, { recursive: true });
      fs.symlinkSync(outsideLogsDir, path.join(safeConvSysGen, "logs"), linkType);

      createSwarmFixture(brainDir, "swarm-legit", {
        swarmJson: { version: 1, swarm_id: "swarm-legit" },
        membersJson: {
          title: "Legit Swarm",
          members: {
            w1: {
              role: "worker",
              phase: "RUNNING",
              wake_mode: "working",
              conversation_id: "conv-escaped",
            },
          },
        },
      });

      const snap = readNativeSwarmSnapshot({ brainDir });
      assert.ok(snap.swarm);
      assert.equal(snap.swarm.id, "swarm-legit");
      assert.deepEqual(
        snap.swarm.availableSwarms.map((s) => s.id),
        ["swarm-legit"],
      );
      assert.deepEqual(snap.workers[0].usage, {
        inputTokens: 0,
        outputTokens: 0,
        cachedReadTokens: 0,
        totalTokens: 0,
        estimatedCostUsd: null,
      });

      const escapedOnly = readNativeSwarmSnapshot({ brainDir, swarmId: "swarm-escaped" });
      assert.equal(escapedOnly.swarm.id, "swarm-legit");
    } finally {
      removeDirQuiet(root);
    }
  });

  it("resolves default brainDir from env.HOME, handles array members, nested usage, empty transcript, and exact mention boundaries", () => {
    const fakeHome = makeTempDir("ignis-fake-home-");
    const brainDir = path.join(fakeHome, ".gemini", "antigravity", "brain");
    try {
      const emptyTranscript = path.join(brainDir, "conv-empty", ".system_generated", "logs", "transcript.jsonl");
      fs.mkdirSync(path.dirname(emptyTranscript), { recursive: true });
      fs.writeFileSync(emptyTranscript, "", "utf8");

      writeTranscript(brainDir, "conv-nested", [
        {
          type: "PLANNER_RESPONSE",
          usage: { prompt_tokens: 300, prompt_cache_hit_tokens: 100, completion_tokens: 50, total_tokens: 450 },
        },
      ]);

      createSwarmFixture(brainDir, "swarm-home", {
        swarmJson: { version: 1, swarm_id: "swarm-home" },
        membersJson: {
          title: "Home Brain Swarm",
          members: [
            {
              name: "w1",
              state: "RUNNING",
              working: false,
              conversationId: "conv-nested",
            },
            {
              name: "w1-extra",
              state: "RUNNING",
              parked_on: "mentions",
              conversation_id: "conv-empty",
            },
          ],
        },
        planJson: {
          goal: "Simple string goal",
          tasks: [{ member: "w1", summary: "Do w1 task" }],
          threads: [{ id: "t1", title: "Thread 1", members: ["w1"] }],
        },
        boardLines: [
          { seq: 1, agent: "coordinator", text: "@w1-extra only for extra", time: "2026-12-10 16:00:00" },
          { seq: 2, agent: "coordinator", text: "@w1 check this", time: "2026-12-10 16:01:00" },
          { seq: 3, agent: "w1", text: "done", time: "2026-12-10 16:02:00" },
        ],
      });

      const snap = readNativeSwarmSnapshot({
        env: { HOME: fakeHome },
        selectedId: "native:w1",
      });

      assert.ok(snap.swarm);
      assert.equal(snap.swarm.id, "swarm-home");
      assert.equal(snap.swarm.plan.goal, "Simple string goal");

      const w1 = snap.workers.find((w) => w.id === "native:w1");
      assert.equal(w1.state, "waiting");
      assert.equal(w1.taskSummary, "Do w1 task");
      assert.equal(w1.threadId, "t1");
      assert.equal(w1.threadTitle, "Thread 1");
      assert.deepEqual(w1.usage, {
        inputTokens: 300,
        outputTokens: 50,
        cachedReadTokens: 100,
        totalTokens: 450,
        estimatedCostUsd: null,
      });

      const w1Extra = snap.workers.find((w) => w.id === "native:w1-extra");
      assert.equal(w1Extra.state, "waiting");
      assert.deepEqual(w1Extra.usage, {
        inputTokens: 0,
        outputTokens: 0,
        cachedReadTokens: 0,
        totalTokens: 0,
        estimatedCostUsd: null,
      });

      assert.deepEqual(
        snap.selected.events.map((e) => e.seq),
        [2, 3],
      );
    } finally {
      removeDirQuiet(fakeHome);
    }
  });
});

describe("readNativeSwarmSnapshot nested repositories", () => {
  it("names the first 20 with secrets redacted and counts the rest", () => {
    const root = makeTempDir();
    const brainDir = path.join(root, "brain");
    try {
      const { worktreePath } = createGitRepoWithWorktree(root, "share-wt");
      const secret = "ghp_supersecret_token_999";
      createSwarmFixture(brainDir, "swarm-nested", {
        swarmJson: { version: 1, swarm_id: "swarm-nested" },
        membersJson: {
          title: "Nested Swarm",
          members: {
            w1: { role: "worker", phase: "RUNNING", wake_mode: "working", workspace_mode: "share", workspace: worktreePath },
          },
        },
      });
      let clock = 1_700_000_000_000;
      const readDiff = () => {
        clock += 10_000;
        const now = () => clock;
        return readNativeSwarmSnapshot({ brainDir, selectedId: "native:w1", secrets: [secret], now }).selected.diff;
      };
      const none = readDiff();
      assert.deepEqual([none.files, Object.hasOwn(none, "nestedRepos")], [[], false]);

      const first = path.join(worktreePath, `a-${secret}`);
      fs.mkdirSync(first);
      git(first, ["init"]);
      assert.deepEqual(readDiff().nestedRepos, ["a-***"]);

      const more = Array.from({ length: 21 }, (_, i) => `b-${String(i).padStart(2, "0")}`);
      for (const name of more) fs.cpSync(first, path.join(worktreePath, name), { recursive: true });
      const { nestedRepos, nestedReposMore } = readDiff();
      assert.deepEqual({ nestedRepos, nestedReposMore }, { nestedRepos: ["a-***", ...more.slice(0, 19)], nestedReposMore: 2 });
    } finally {
      removeDirQuiet(root);
    }
  });
});

describe("readNativeSwarmSnapshot title from the annotations of the host", () => {
  const SWARM = "7b5b3814-214b-4250-9c30-fb66f4691ac9";
  const VIEWED = 'last_user_view_time:{seconds:1766000000 nanos:5}';

  function withHost(run) {
    const root = makeTempDir();
    const host = path.join(root, "antigravity");
    const brainDir = path.join(host, "brain");
    const annotations = path.join(host, "annotations");
    fs.mkdirSync(annotations, { recursive: true });
    createSwarmFixture(brainDir, SWARM, { membersJson: { title: "", members: {} } });
    const annotate = (content) => fs.writeFileSync(path.join(annotations, SWARM + ".pbtxt"), content);
    const titleOf = (options) => {
      const { swarm } = readNativeSwarmSnapshot({ brainDir, ...options });
      assert.equal(swarm.availableSwarms[0].title, swarm.title);
      return swarm.title;
    };
    try {
      run({ root, host, brainDir, annotations, annotate, titleOf });
    } finally {
      removeDirQuiet(root);
    }
  }

  it("shows the title of the conversation when the swarm has none of its own", () => {
    withHost(({ brainDir, annotate, titleOf }) => {
      assert.equal(titleOf(), SWARM);
      annotate('title:"Ignis Swarm Live Test 3"  ' + VIEWED);
      assert.equal(titleOf(), "Ignis Swarm Live Test 3");

      annotate(VIEWED + '\narchived: true # title:"comment"\ntitle : "After other fields"\n');
      assert.equal(titleOf(), "After other fields");

      createSwarmFixture(brainDir, SWARM, { membersJson: { title: "Its own", members: {} } });
      assert.equal(titleOf(), "Its own");
    });
  });

  it("decodes the escapes, keeps one line and redacts secrets", () => {
    withHost(({ annotate, titleOf }) => {
      annotate('title:"Cura\\303\\247\\303\\243o \\"C:\\\\new\\"\\nline\\ttwo"');
      assert.equal(titleOf(), 'Curação "C:\\new" line two');
      annotate('title:"Raw ção 🚀"');
      assert.equal(titleOf(), "Raw ção 🚀");
      annotate('title:"token sk-topsecret-987654 end"');
      assert.equal(titleOf({ secrets: ["sk-topsecret-987654"] }), "token *** end");
    });
  });

  it("keeps the id for a damaged, a foreign or a very large file", () => {
    withHost(({ annotate, titleOf }) => {
      for (const content of [
        "",
        'title:"no end',
        'title:"no end\\"',
        'title:"two\nlines"',
        "title:42",
        'title:""',
        'title:" \\n "',
        'title:"bad bytes \\377"',
        'title:"bad escape \\q"',
        'subtitle:"other field"',
        'other:{title:"nested"}',
        '} other:{title:"nested"}',
        'note:"title:\\"quoted\\""',
        Buffer.from([0, 255, 254, 34, 1, 2]),
        'title:"Large"' + " ".repeat(16 * 1024),
      ]) {
        annotate(content);
        assert.equal(titleOf(), SWARM, JSON.stringify(String(content).slice(0, 40)));
      }
    });
  });

  it("does not follow a link out of the annotations folder", (t) => {
    withHost(({ root, annotations, titleOf }) => {
      const outside = path.join(root, "outside");
      fs.mkdirSync(outside);
      const target = path.join(outside, SWARM + ".pbtxt");
      fs.writeFileSync(target, 'title:"Outside"');

      fs.rmdirSync(annotations);
      fs.symlinkSync(outside, annotations, process.platform === "win32" ? "junction" : "dir");
      assert.equal(titleOf(), SWARM);

      fs.unlinkSync(annotations);
      fs.mkdirSync(annotations);
      fs.mkdirSync(path.join(annotations, SWARM + ".pbtxt"));
      assert.equal(titleOf(), SWARM, "a folder with the name of the file");
      fs.rmdirSync(path.join(annotations, SWARM + ".pbtxt"));
      try {
        fs.symlinkSync(target, path.join(annotations, SWARM + ".pbtxt"), "file");
      } catch (err) {
        if (err.code !== "EPERM") throw err;
        t.diagnostic("no right to create a file link here");
        return;
      }
      assert.equal(titleOf(), SWARM);
    });
  });

  it("looks beside the brain folder as it is named, also when that is a link", () => {
    withHost(({ root, brainDir, annotate, titleOf }) => {
      annotate('title:"Beside the target"');
      const linkedHost = path.join(root, "linked");
      const linkedBrain = path.join(linkedHost, "brain");
      fs.mkdirSync(path.join(linkedHost, "annotations"), { recursive: true });
      fs.symlinkSync(brainDir, linkedBrain, process.platform === "win32" ? "junction" : "dir");
      fs.writeFileSync(path.join(linkedHost, "annotations", SWARM + ".pbtxt"), 'title:"Beside the link"');
      assert.equal(titleOf({ brainDir: linkedBrain }), "Beside the link");
    });
  });
});

describe("readNativeSwarmSnapshot in the folders of the desktop app and of the agy CLI", () => {
  const APP_SWARM = "11111111-1111-4111-8111-111111111111";
  const CLI_SWARM = "22222222-2222-4222-8222-222222222222";
  const CLI_WORKER = "33333333-3333-4333-8333-333333333333";
  const NOW = Date.UTC(2026, 11, 29, 12, 0, 0);

  function withHome(fn) {
    const home = makeTempDir();
    const app = path.join(home, ".gemini", "antigravity", "brain");
    const cli = path.join(home, ".gemini", "antigravity-cli", "brain");
    const read = (options = {}) => readNativeSwarmSnapshot({ env: { HOME: home }, now: () => NOW, posts: true, ...options });
    try {
      fn({ home, app, cli, read });
    } finally {
      removeDirQuiet(home);
    }
  }

  function addSwarm(brainDir, id, { member, cwd, conversationId, mtimeMs = NOW }) {
    createSwarmFixture(brainDir, id, {
      swarmJson: { version: 1 },
      membersJson: { members: { [member]: { role: "worker", workspace: cwd, conversation_id: conversationId } } },
      boardLines: [{ seq: 1, agent: member, text: `post of ${member}` }],
      mtimeMs,
    });
  }

  it("shows the members, posts, tokens and title of a CLI swarm", () => {
    withHome(({ home, cli, read }) => {
      addSwarm(cli, CLI_SWARM, { member: "cli-worker", conversationId: CLI_WORKER });
      writeTranscript(cli, CLI_WORKER, [{ type: "PLANNER_RESPONSE", input_tokens: 40, output_tokens: 2 }]);
      const annotations = path.join(home, ".gemini", "antigravity-cli", "annotations");
      fs.mkdirSync(annotations, { recursive: true });
      fs.writeFileSync(path.join(annotations, `${CLI_SWARM}.pbtxt`), 'title:"From the CLI"\n');

      const snap = read();
      assert.equal(snap.swarm?.id, CLI_SWARM);
      assert.equal(snap.swarm.title, "From the CLI");
      assert.deepEqual(snap.workers.map((w) => w.displayName), ["cli-worker"]);
      assert.equal(snap.workers[0].usage.inputTokens, 40);
      assert.equal(snap.posts.length, 1);
    });
  });

  it("takes the newest of both folders, the project's own first, and finds a named one in either", () => {
    withHome(({ home, app, cli, read }) => {
      const project = path.join(home, "project");
      fs.mkdirSync(project);
      addSwarm(app, APP_SWARM, { member: "app-worker", cwd: project, mtimeMs: NOW - 5_000 });
      addSwarm(cli, CLI_SWARM, { member: "cli-worker", mtimeMs: NOW });

      const names = (options) => read(options).workers.map((w) => w.displayName);
      assert.deepEqual(names(), ["cli-worker"]);
      assert.deepEqual(names({ cwd: project }), ["app-worker"]);
      assert.deepEqual(names({ swarmId: APP_SWARM }), ["app-worker"]);
      assert.deepEqual(names({ swarmId: CLI_SWARM, cwd: project }), ["cli-worker"]);
      assert.deepEqual(read().swarm.availableSwarms.map((x) => x.id), [CLI_SWARM, APP_SWARM]);
    });
  });

  it("reads the posts and the tokens of the folder where the shown swarm is", () => {
    withHome(({ app, cli, read }) => {
      addSwarm(app, APP_SWARM, { member: "app-worker", conversationId: CLI_WORKER, mtimeMs: NOW - 5_000 });
      addSwarm(cli, CLI_SWARM, { member: "cli-worker", conversationId: CLI_WORKER, mtimeMs: NOW });
      writeTranscript(app, CLI_WORKER, [{ type: "PLANNER_RESPONSE", input_tokens: 70, output_tokens: 1 }]);
      writeTranscript(cli, CLI_WORKER, [{ type: "PLANNER_RESPONSE", input_tokens: 40, output_tokens: 1 }]);

      const shown = (swarmId) => {
        const snap = read({ swarmId });
        return [snap.workers[0].usage.inputTokens, snap.posts.map((p) => p.text)];
      };
      assert.deepEqual(shown(APP_SWARM), [70, ["post of app-worker"]]);
      assert.deepEqual(shown(CLI_SWARM), [40, ["post of cli-worker"]]);
    });
  });

  it("lists a swarm that is in both folders once, the newest copy", () => {
    withHome(({ app, cli, read }) => {
      addSwarm(app, APP_SWARM, { member: "old-copy", mtimeMs: NOW - 5_000 });
      addSwarm(cli, APP_SWARM, { member: "new-copy", mtimeMs: NOW });
      const snap = read({ swarmId: APP_SWARM });
      assert.deepEqual(snap.swarm.availableSwarms.map((x) => x.id), [APP_SWARM]);
      assert.deepEqual(snap.workers.map((w) => w.displayName), ["new-copy"]);
    });
  });

  it("does not follow a link from one folder into the other", () => {
    withHome(({ app, cli, read }) => {
      const link = process.platform === "win32" ? "junction" : "dir";
      const LINKED_SWARM = "44444444-4444-4444-8444-444444444444";
      addSwarm(app, APP_SWARM, { member: "app-worker", conversationId: CLI_WORKER, mtimeMs: NOW - 5_000 });
      writeTranscript(app, CLI_WORKER, [{ type: "PLANNER_RESPONSE", input_tokens: 70, output_tokens: 1 }]);
      addSwarm(cli, CLI_SWARM, { member: "cli-worker", conversationId: CLI_WORKER, mtimeMs: NOW });
      fs.symlinkSync(path.join(app, CLI_WORKER), path.join(cli, CLI_WORKER), link);
      fs.symlinkSync(path.join(app, APP_SWARM), path.join(cli, LINKED_SWARM), link);

      const snap = read({ swarmId: CLI_SWARM });
      assert.deepEqual(snap.swarm.availableSwarms.map((x) => x.id), [CLI_SWARM, APP_SWARM]);
      assert.equal(snap.workers[0].usage?.inputTokens ?? 0, 0);
      assert.equal(read({ swarmId: APP_SWARM }).workers[0].usage.inputTokens, 70);
    });
  });

  it("still reads one folder when the other is not a folder", () => {
    withHome(({ home, app, cli, read }) => {
      addSwarm(app, APP_SWARM, { member: "app-worker" });
      fs.mkdirSync(path.dirname(cli), { recursive: true });
      fs.writeFileSync(cli, "not a folder");
      assert.equal(read().swarm?.id, APP_SWARM);

      fs.rmSync(path.join(home, ".gemini", "antigravity"), { recursive: true });
      fs.rmSync(cli);
      addSwarm(cli, CLI_SWARM, { member: "cli-worker" });
      assert.equal(read().swarm?.id, CLI_SWARM);
    });
  });

  it("reads only the folder of IGNIS_SWARM_BRAIN_DIR when it is set", () => {
    withHome(({ home, app, cli, read }) => {
      addSwarm(app, APP_SWARM, { member: "app-worker" });
      addSwarm(cli, CLI_SWARM, { member: "cli-worker" });
      const own = path.join(home, "own");
      fs.mkdirSync(own);
      assert.equal(read({ env: { HOME: home, IGNIS_SWARM_BRAIN_DIR: own } }).swarm, null);
    });
  });
});
