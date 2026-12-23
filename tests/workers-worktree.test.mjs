import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  worktreeRootDir,
  createWorktree,
  diffWorktree,
  applyWorktreeDiff,
  removeWorktree,
} from "../scripts/workers/worktree.mjs";
import { MAX_DIFF_PREVIEW_BYTES, WorkerError } from "../scripts/workers/constants.mjs";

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

function makeTempFixture() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "ignis-wt-test-"));
  const repoRoot = path.join(base, "repo");
  const dataDir = path.join(base, "data");
  fs.mkdirSync(repoRoot, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });

  git(repoRoot, ["init"]);
  git(repoRoot, ["config", "user.name", "Test"]);
  git(repoRoot, ["config", "user.email", "test@example.com"]);
  git(repoRoot, ["config", "core.autocrlf", "false"]);
  fs.writeFileSync(path.join(repoRoot, "hello.txt"), "line1\nline2\nline3\n");
  fs.writeFileSync(path.join(repoRoot, ".gitignore"), "ignored.log\n");
  git(repoRoot, ["add", "."]);
  git(repoRoot, ["commit", "-m", "initial"]);

  return {
    base,
    repoRoot,
    dataDir,
    cleanup() {
      fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    },
  };
}

describe("worktreeRootDir", () => {
  it("returns <dataDir>/worktrees and rejects invalid dataDir", () => {
    const dir = path.join(os.tmpdir(), "ignis-data");
    assert.equal(worktreeRootDir(dir), path.join(dir, "worktrees"));
    assert.throws(
      () => worktreeRootDir(""),
      (err) => err instanceof WorkerError && err.kind === "validation",
    );
    assert.throws(
      () => worktreeRootDir(null),
      (err) => err instanceof WorkerError && err.kind === "validation",
    );
  });
});

describe("createWorktree and removeWorktree lifecycle", () => {
  it("creates a detached worktree without polluting main repo and rejects duplicates until removed", () => {
    const fx = makeTempFixture();
    try {
      const expectedSha = git(fx.repoRoot, ["rev-parse", "HEAD"]);
      const created = createWorktree({
        dataDir: fx.dataDir,
        repoRoot: fx.repoRoot,
        workerId: "worker-01",
      });

      assert.equal(created.baseSha, expectedSha);
      assert.equal(fs.existsSync(created.worktreePath), true);
      const rel = path.relative(worktreeRootDir(fx.dataDir), created.worktreePath);
      assert.equal(rel.startsWith(".."), false);
      assert.equal(path.basename(created.worktreePath), "worker-01");
      assert.equal(git(fx.repoRoot, ["status", "--porcelain"]), "");
      assert.equal(git(created.worktreePath, ["rev-parse", "HEAD"]), expectedSha);

      assert.throws(
        () =>
          createWorktree({
            dataDir: fx.dataDir,
            repoRoot: fx.repoRoot,
            workerId: "worker-01",
          }),
        (err) => err instanceof WorkerError && err.kind === "conflict" && /already exists/i.test(err.message),
      );

      removeWorktree({
        dataDir: fx.dataDir,
        repoRoot: fx.repoRoot,
        worktreePath: created.worktreePath,
      });
      assert.equal(fs.existsSync(created.worktreePath), false);

      const recreated = createWorktree({
        dataDir: fx.dataDir,
        repoRoot: fx.repoRoot,
        workerId: "worker-01",
      });
      assert.equal(fs.existsSync(recreated.worktreePath), true);
      removeWorktree({
        dataDir: fx.dataDir,
        repoRoot: fx.repoRoot,
        worktreePath: recreated.worktreePath,
      });
    } finally {
      fx.cleanup();
    }
  });

  it("asks git once for the root and the commit of the repository", () => {
    const fx = makeTempFixture();
    try {
      const trace = path.join(fx.base, "trace");
      fs.mkdirSync(trace);
      const created = createWorktree({
        dataDir: fx.dataDir,
        repoRoot: fx.repoRoot,
        workerId: "worker-01",
        env: { ...process.env, GIT_TRACE2_EVENT: trace },
      });
      assert.equal(created.baseSha, git(fx.repoRoot, ["rev-parse", "HEAD"]));
      const lookups = fs
        .readdirSync(trace)
        .filter((name) => fs.readFileSync(path.join(trace, name), "utf8").includes('"name":"rev-parse"'));
      assert.equal(lookups.length, 1);
      removeWorktree({ dataDir: fx.dataDir, repoRoot: fx.repoRoot, worktreePath: created.worktreePath });
    } finally {
      fx.cleanup();
    }
  });

  it("rejects invalid workerId, repoRoot, unborn HEAD, and non-git repoRoot with WorkerError(validation)", () => {
    const fx = makeTempFixture();
    const nonGit = fs.mkdtempSync(path.join(os.tmpdir(), "ignis-nongit-"));
    const unbornRepo = fs.mkdtempSync(path.join(os.tmpdir(), "ignis-unborn-"));
    try {
      git(unbornRepo, ["init"]);
      assert.throws(
        () => createWorktree({ dataDir: fx.dataDir, repoRoot: fx.repoRoot, workerId: "../escape" }),
        (err) => err instanceof WorkerError && err.kind === "validation",
      );
      assert.throws(
        () => createWorktree({ dataDir: fx.dataDir, repoRoot: "", workerId: "worker-01" }),
        (err) => err instanceof WorkerError && err.kind === "validation",
      );
      assert.throws(
        () => createWorktree({ dataDir: fx.dataDir, repoRoot: nonGit, workerId: "worker-01" }),
        (err) => err instanceof WorkerError && err.kind === "validation",
      );
      assert.throws(
        () => createWorktree({ dataDir: fx.dataDir, repoRoot: unbornRepo, workerId: "worker-01" }),
        (err) => err instanceof WorkerError && err.kind === "validation" && /unborn HEAD/i.test(err.message),
      );
    } finally {
      fx.cleanup();
      fs.rmSync(nonGit, { recursive: true, force: true });
      fs.rmSync(unbornRepo, { recursive: true, force: true });
    }
  });
});

describe("diffWorktree", () => {
  it("captures modified, staged, unstaged, committed, and untracked text+binary files without polluting real index", () => {
    const fx = makeTempFixture();
    try {
      const wt = createWorktree({
        dataDir: fx.dataDir,
        repoRoot: fx.repoRoot,
        workerId: "diff-worker",
      });

      const empty = diffWorktree({ worktreePath: wt.worktreePath });
      assert.deepEqual(empty.files, []);
      assert.equal(empty.patch, "");
      assert.equal(empty.truncated, false);
      assert.equal(empty.bytes, 0);

      fs.writeFileSync(path.join(wt.worktreePath, "hello.txt"), "line1\nmodified\nline3\n");
      fs.writeFileSync(path.join(wt.worktreePath, "untracked.txt"), "brand new file\n");
      const binaryBytes = Buffer.from([0x00, 0x01, 0x02, 0xfe, 0xff, 0x42, 0x00, 0x99]);
      fs.writeFileSync(path.join(wt.worktreePath, "asset.bin"), binaryBytes);
      fs.writeFileSync(path.join(wt.worktreePath, "ignored.log"), "should be ignored\n");

      const diff = diffWorktree({ worktreePath: wt.worktreePath });
      const paths = diff.files.map((f) => f.path).sort();
      assert.deepEqual(paths, ["asset.bin", "hello.txt", "untracked.txt"]);
      assert.equal(diff.truncated, false);
      assert.ok(diff.bytes > 0);
      assert.match(diff.patch, /GIT binary patch/);
      assert.match(diff.patch, /brand new file/);
      assert.ok(diff.stat.includes("hello.txt"));

      const wtStatus = git(wt.worktreePath, ["status", "--porcelain"]);
      assert.match(wtStatus, /\?\? untracked\.txt/);
      assert.match(wtStatus, /\?\? asset\.bin/);

      const truncated = diffWorktree({ worktreePath: wt.worktreePath, maxBytes: 40 });
      assert.equal(truncated.truncated, true);
      assert.equal(truncated.bytes, diff.bytes);
      assert.ok(Buffer.byteLength(truncated.patch, "utf8") <= 40);

      fs.writeFileSync(path.join(wt.worktreePath, "committed.txt"), "committed inside worktree\n");
      git(wt.worktreePath, ["add", "committed.txt"]);
      git(wt.worktreePath, ["commit", "-m", "worker commit"]);
      fs.writeFileSync(path.join(wt.worktreePath, "staged.txt"), "staged inside worktree\n");
      git(wt.worktreePath, ["add", "staged.txt"]);

      const fullDiff = diffWorktree({ worktreePath: wt.worktreePath, baseSha: wt.baseSha });
      assert.deepEqual(
        fullDiff.files.map((f) => f.path).sort(),
        ["asset.bin", "committed.txt", "hello.txt", "staged.txt", "untracked.txt"],
      );

      removeWorktree({ dataDir: fx.dataDir, repoRoot: fx.repoRoot, worktreePath: wt.worktreePath });
    } finally {
      fx.cleanup();
    }
  });

  it("has a moved submodule in the patch, the file list and the summary when .gitmodules says ignore = all", () => {
    const fx = makeTempFixture();
    try {
      const [before, after] = ["a".repeat(40), "b".repeat(40)];
      const recordSub = (cwd, hash) => {
        git(cwd, ["update-index", "--add", "--cacheinfo", `160000,${hash},sub`]);
        git(cwd, ["commit", "-m", "record sub"]);
      };
      fs.writeFileSync(
        path.join(fx.repoRoot, ".gitmodules"),
        '[submodule "sub"]\n\tpath = sub\n\turl = ./sub\n\tignore = all\n',
      );
      git(fx.repoRoot, ["add", ".gitmodules"]);
      recordSub(fx.repoRoot, before);
      const wt = createWorktree({ dataDir: fx.dataDir, repoRoot: fx.repoRoot, workerId: "sub-worker" });
      recordSub(wt.worktreePath, after);

      const diff = diffWorktree({ worktreePath: wt.worktreePath, baseSha: wt.baseSha });

      assert.deepEqual(
        {
          files: diff.files,
          summary: /^ sub \| 2 \+-$/m.test(diff.stat),
          patch: diff.patch.includes(`-Subproject commit ${before}\n+Subproject commit ${after}\n`),
        },
        { files: [{ path: "sub", status: "M" }], summary: true, patch: true },
      );
    } finally {
      fx.cleanup();
    }
  });

  it("truncates multi-byte UTF-8 diffs without producing U+FFFD replacement characters", () => {
    const fx = makeTempFixture();
    try {
      const wt = createWorktree({
        dataDir: fx.dataDir,
        repoRoot: fx.repoRoot,
        workerId: "utf8-worker",
      });

      const payload = "café 中文 🚀 emoji café 中文 🚀\n";
      fs.writeFileSync(path.join(wt.worktreePath, "utf8.txt"), payload, "utf8");

      const full = diffWorktree({ worktreePath: wt.worktreePath });
      const fullBuf = Buffer.from(full.patch, "utf8");
      const markerOffset = fullBuf.indexOf(Buffer.from("café", "utf8"));
      assert.ok(markerOffset > 0);

      for (const offset of [
        markerOffset + 4,
        fullBuf.indexOf(Buffer.from("中", "utf8")) + 1,
        fullBuf.indexOf(Buffer.from("中", "utf8")) + 2,
        fullBuf.indexOf(Buffer.from("🚀", "utf8")) + 1,
        fullBuf.indexOf(Buffer.from("🚀", "utf8")) + 2,
        fullBuf.indexOf(Buffer.from("🚀", "utf8")) + 3,
      ]) {
        const res = diffWorktree({ worktreePath: wt.worktreePath, maxBytes: offset });
        assert.equal(res.truncated, true);
        assert.equal(res.bytes, full.bytes);
        assert.ok(Buffer.byteLength(res.patch, "utf8") <= offset);
        assert.equal(res.patch.includes("\uFFFD"), false);
      }

      assert.throws(
        () => diffWorktree({ worktreePath: "" }),
        (err) => err instanceof WorkerError && err.kind === "validation",
      );

      removeWorktree({ dataDir: fx.dataDir, repoRoot: fx.repoRoot, worktreePath: wt.worktreePath });
    } finally {
      fx.cleanup();
    }
  });
});

describe("applyWorktreeDiff", () => {
  it("supports diff (read-only), check, and apply with binary + untracked files and baseDrifted detection", () => {
    const fx = makeTempFixture();
    try {
      const wt = createWorktree({
        dataDir: fx.dataDir,
        repoRoot: fx.repoRoot,
        workerId: "apply-worker",
      });

      fs.writeFileSync(path.join(wt.worktreePath, "hello.txt"), "line1\nupdated-by-worker\nline3\n");
      fs.writeFileSync(path.join(wt.worktreePath, "added.txt"), "new untracked content\n");
      const binPayload = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x0d, 0x0a, 0x1a, 0x0a, 0xff]);
      fs.writeFileSync(path.join(wt.worktreePath, "icon.bin"), binPayload);
      const largeContent = "x".repeat(MAX_DIFF_PREVIEW_BYTES + 2048) + "\n";
      fs.writeFileSync(path.join(wt.worktreePath, "large.txt"), largeContent);

      assert.throws(
        () =>
          applyWorktreeDiff({
            repoRoot: fx.repoRoot,
            worktreePath: wt.worktreePath,
            baseSha: wt.baseSha,
            mode: "invalid",
          }),
        (err) => err instanceof WorkerError && err.kind === "validation",
      );

      const diffMode = applyWorktreeDiff({
        repoRoot: fx.repoRoot,
        worktreePath: wt.worktreePath,
        baseSha: wt.baseSha,
        mode: "diff",
      });
      assert.equal(diffMode.ok, true);
      assert.equal(diffMode.mode, "diff");
      assert.equal(diffMode.truncated, true);
      assert.equal(fs.existsSync(path.join(fx.repoRoot, "added.txt")), false);
      assert.equal(fs.readFileSync(path.join(fx.repoRoot, "hello.txt"), "utf8"), "line1\nline2\nline3\n");

      const checkClean = applyWorktreeDiff({
        repoRoot: fx.repoRoot,
        worktreePath: wt.worktreePath,
        baseSha: wt.baseSha,
        mode: "check",
      });
      assert.equal(checkClean.ok, true);
      assert.equal(checkClean.mode, "check");
      assert.equal(checkClean.baseDrifted, false);
      assert.equal(fs.existsSync(path.join(fx.repoRoot, "added.txt")), false);

      fs.writeFileSync(path.join(fx.repoRoot, "unrelated.txt"), "main moved forward\n");
      git(fx.repoRoot, ["add", "unrelated.txt"]);
      git(fx.repoRoot, ["commit", "-m", "main drift"]);

      const applied = applyWorktreeDiff({
        repoRoot: fx.repoRoot,
        worktreePath: wt.worktreePath,
        baseSha: wt.baseSha,
        mode: "apply",
      });
      assert.equal(applied.ok, true);
      assert.equal(applied.mode, "apply");
      assert.equal(applied.baseDrifted, true);
      assert.deepEqual(
        applied.files.map((f) => f.path).sort(),
        ["added.txt", "hello.txt", "icon.bin", "large.txt"],
      );
      assert.equal(
        fs.readFileSync(path.join(fx.repoRoot, "hello.txt"), "utf8"),
        "line1\nupdated-by-worker\nline3\n",
      );
      assert.equal(
        fs.readFileSync(path.join(fx.repoRoot, "added.txt"), "utf8"),
        "new untracked content\n",
      );
      assert.deepEqual(fs.readFileSync(path.join(fx.repoRoot, "icon.bin")), binPayload);
      assert.equal(fs.readFileSync(path.join(fx.repoRoot, "large.txt"), "utf8"), largeContent);

      removeWorktree({ dataDir: fx.dataDir, repoRoot: fx.repoRoot, worktreePath: wt.worktreePath });
    } finally {
      fx.cleanup();
    }
  });

  it("leaves main repo untouched on conflict in check and apply modes", () => {
    const fx = makeTempFixture();
    try {
      const wt = createWorktree({
        dataDir: fx.dataDir,
        repoRoot: fx.repoRoot,
        workerId: "conflict-worker",
      });

      fs.writeFileSync(path.join(wt.worktreePath, "hello.txt"), "worker-line1\nworker-line2\nworker-line3\n");
      fs.writeFileSync(path.join(wt.worktreePath, "side-effect.txt"), "must not appear on conflict\n");

      fs.writeFileSync(path.join(fx.repoRoot, "hello.txt"), "main-line1\nmain-line2\nmain-line3\n");
      git(fx.repoRoot, ["add", "hello.txt"]);
      git(fx.repoRoot, ["commit", "-m", "conflicting change"]);

      const checkRes = applyWorktreeDiff({
        repoRoot: fx.repoRoot,
        worktreePath: wt.worktreePath,
        baseSha: wt.baseSha,
        mode: "check",
      });
      assert.equal(checkRes.ok, false);
      assert.equal(checkRes.mode, "check");
      assert.equal(checkRes.baseDrifted, true);
      assert.ok(typeof checkRes.error === "string" && checkRes.error.length > 0);

      const applyRes = applyWorktreeDiff({
        repoRoot: fx.repoRoot,
        worktreePath: wt.worktreePath,
        baseSha: wt.baseSha,
        mode: "apply",
      });
      assert.equal(applyRes.ok, false);
      assert.equal(applyRes.mode, "apply");
      assert.equal(applyRes.baseDrifted, true);
      assert.ok(typeof applyRes.error === "string" && applyRes.error.length > 0);
      assert.equal(
        fs.readFileSync(path.join(fx.repoRoot, "hello.txt"), "utf8"),
        "main-line1\nmain-line2\nmain-line3\n",
      );
      assert.equal(fs.existsSync(path.join(fx.repoRoot, "side-effect.txt")), false);

      removeWorktree({ dataDir: fx.dataDir, repoRoot: fx.repoRoot, worktreePath: wt.worktreePath });
    } finally {
      fx.cleanup();
    }
  });
});

describe("removeWorktree result", () => {
  it("returns true when the folder is gone, also for a worktree that git no longer knows", () => {
    const fx = makeTempFixture();
    try {
      const { worktreePath } = createWorktree({ dataDir: fx.dataDir, repoRoot: fx.repoRoot, workerId: "worker-gone" });
      const remove = () => removeWorktree({ dataDir: fx.dataDir, repoRoot: fx.repoRoot, worktreePath });
      fs.rmSync(path.join(worktreePath, ".git"));
      git(fx.repoRoot, ["worktree", "prune"]);

      assert.equal(remove(), true);
      assert.equal(fs.existsSync(worktreePath), false);
      assert.equal(remove(), true);
    } finally {
      fx.cleanup();
    }
  });

  it(
    "returns false while a process works in the folder and true once it has ended",
    { skip: process.platform !== "win32" && "a folder in use can be removed on POSIX" },
    async () => {
      const fx = makeTempFixture();
      let release = async () => {};
      try {
        const { worktreePath } = createWorktree({ dataDir: fx.dataDir, repoRoot: fx.repoRoot, workerId: "worker-busy" });
        const remove = () => removeWorktree({ dataDir: fx.dataDir, repoRoot: fx.repoRoot, worktreePath });
        const user = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], {
          cwd: worktreePath,
          stdio: "ignore",
          windowsHide: true,
        });
        const ended = once(user, "exit");
        release = async () => {
          user.kill();
          await ended;
        };
        await once(user, "spawn");

        assert.equal(remove(), false);
        assert.equal(fs.existsSync(worktreePath), true);

        await release();
        assert.equal(remove(), true);
        assert.equal(fs.existsSync(worktreePath), false);
      } finally {
        await release();
        fx.cleanup();
      }
    },
  );
});

describe("removeWorktree path-traversal protection", () => {
  it("refuses any path outside worktreeRootDir(dataDir)", () => {
    const fx = makeTempFixture();
    try {
      const root = worktreeRootDir(fx.dataDir);
      fs.mkdirSync(root, { recursive: true });
      const sibling = path.join(fx.dataDir, "worktrees-evil", "w1");
      fs.mkdirSync(sibling, { recursive: true });

      for (const badPath of [
        root,
        fx.dataDir,
        fx.repoRoot,
        path.join(root, "..", "escape"),
        sibling,
      ]) {
        assert.throws(
          () => removeWorktree({ dataDir: fx.dataDir, repoRoot: fx.repoRoot, worktreePath: badPath }),
          (err) =>
            err instanceof WorkerError &&
            err.kind === "validation" &&
            /path traversal|outside/i.test(err.message),
        );
      }
      assert.throws(
        () => removeWorktree({ dataDir: fx.dataDir, repoRoot: fx.repoRoot, worktreePath: "" }),
        (err) => err instanceof WorkerError && err.kind === "validation",
      );
      assert.equal(fs.existsSync(sibling), true);
    } finally {
      fx.cleanup();
    }
  });
});
