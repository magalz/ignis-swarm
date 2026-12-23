import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import childProcess, { spawnSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { collectChanges, gitEnv, gitToplevel, gitToplevelAndHead, headSha, nestedReposNote } from "../scripts/lib/git-changes.mjs";
import { countGit, initGitRepo, isolatedEnv, mkTemp, runGit } from "./helpers.mjs";

const ESC = String.fromCharCode(27);

function rmTemp(...dirs) {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// Run fn in a fresh temp repo with an isolated git environment; clean up afterwards.
function withRepo(options, fn) {
  const iso = isolatedEnv(options.overrides);
  const dir = mkTemp("ignis-gc-");
  try {
    initGitRepo(dir, { env: iso.env, commit: options.commit, files: options.files });
    return fn({ dir, env: iso.env });
  } finally {
    iso.cleanup();
    rmTemp(dir);
  }
}

// Run fn while `answer` decides what a process start gives, for outcomes that a real git does not give on demand.
function withSpawn(answer, fn) {
  const native = childProcess.spawnSync;
  childProcess.spawnSync = (...call) => answer(native, ...call);
  syncBuiltinESMExports();
  try {
    return fn();
  } finally {
    childProcess.spawnSync = native;
    syncBuiltinESMExports();
  }
}

function write(dir, relPath, content) {
  const target = path.join(dir, relPath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}

function readIndex(dir, env) {
  const file = path.join(runGit(dir, ["rev-parse", "--absolute-git-dir"], { env }), "index");
  return fs.existsSync(file) ? fs.readFileSync(file) : null;
}

function sameIndex(a, b) {
  if (a === null || b === null) return a === b;
  return a.equals(b);
}

// Run fn with process env variables patched (undefined deletes one), then restore them.
function withProcessEnv(patch, fn) {
  const saved = {};
  for (const key of Object.keys(patch)) saved[key] = process.env[key];
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return fn();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

// Run fn while the first `failures` removals of a scratch folder fail as they do on a folder in use.
function withBusyScratch(failures, fn) {
  const native = fs.rmSync;
  const scratches = new Set();
  let failuresLeft = failures;
  fs.rmSync = (target, options) => {
    if (path.basename(target).startsWith("ignis-git-index-")) {
      scratches.add(target);
      if (failuresLeft-- > 0) throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
    }
    return native(target, options);
  };
  try {
    const result = fn();
    return { result, left: [...scratches].filter((dir) => fs.existsSync(dir)) };
  } finally {
    fs.rmSync = native;
    for (const dir of scratches) native(dir, { recursive: true, force: true });
  }
}

for (const [name, failures, leftCount] of [["for a moment is removed", 3, 0], ["for good does not fail the diff", Infinity, 1]]) {
  test(`collectChanges: a scratch folder that is in use ${name}`, () => {
    withRepo({ files: { "a.txt": "one\n" } }, ({ dir, env }) => {
      write(dir, "a.txt", "two\n");
      const started = performance.now();
      const { result, left } = withBusyScratch(failures, () => collectChanges(dir, { env }));
      assert.equal(result.error, null);
      assert.match(result.diff, /^\+two$/m);
      assert.equal(left.length, leftCount);
      assert.ok(performance.now() - started < 10_000);
    });
  });
}

test("collectChanges: a modified tracked file and a new untracked file both appear; the real index is untouched", () => {
  withRepo({ files: { "tracked.txt": "one\n" } }, ({ dir, env }) => {
    write(dir, "tracked.txt", "two\n");
    write(dir, "new.txt", "brand new\n");
    const statusBefore = runGit(dir, ["status", "--porcelain"], { env });
    const indexBefore = readIndex(dir, env);

    const result = collectChanges(dir, { env });

    assert.equal(result.error, null);
    assert.match(result.diff, /^diff --git a\/tracked\.txt b\/tracked\.txt$/m);
    assert.match(result.diff, /^\+two$/m);
    assert.match(result.diff, /^diff --git a\/new\.txt b\/new\.txt$/m);
    assert.match(result.diff, /^new file mode /m);
    assert.match(result.diff, /^\+brand new$/m);
    assert.equal(result.bytes, Buffer.byteLength(result.diff));
    assert.equal(runGit(dir, ["status", "--porcelain"], { env }), statusBefore);
    assert.ok(sameIndex(readIndex(dir, env), indexBefore), "the real index must be byte-identical");
    assert.match(statusBefore, /\?\? new\.txt/, "new.txt must still be untracked for git");
  });
});

test("collectChanges: user git config (color.ui, diff.noprefix, diff.external) does not change the diff", () => {
  withRepo({ files: { "a.txt": "one\n" } }, ({ dir, env }) => {
    runGit(dir, ["config", "color.ui", "always"], { env });
    runGit(dir, ["config", "diff.noprefix", "true"], { env });
    runGit(dir, ["config", "diff.external", "ignis-no-such-diff-tool"], { env });
    write(dir, "a.txt", "two\n");
    write(dir, "b.txt", "fresh\n");
    const control = runGit(dir, ["diff", "--no-ext-diff"], { env });
    assert.ok(control.includes(ESC), "the control diff must be coloured");
    assert.ok(!control.includes("+++ b/a.txt"), "the control diff must have no b/ prefix");

    const result = collectChanges(dir, { env });

    assert.equal(result.error, null);
    assert.ok(!result.diff.includes(ESC), "no ANSI escape in the diff");
    assert.ok(result.diff.includes("+++ b/a.txt"));
    assert.ok(result.diff.includes("--- a/a.txt"));
    assert.ok(result.diff.includes("+++ b/b.txt"));
  });
});

test("collectChanges: a diff over maxBytes returns too_large without throwing", () => {
  withRepo({ files: { "big.txt": "start\n" } }, ({ dir, env }) => {
    write(dir, "big.txt", `${"x".repeat(50)}\n`.repeat(30));
    const full = collectChanges(dir, { env });
    assert.equal(full.error, null);
    assert.ok(full.bytes > 1024 && full.bytes < 2048, `fixture must sit between maxBytes and maxBytes + 1024, got ${full.bytes}`);

    const overSlack = collectChanges(dir, { env, maxBytes: 1024 });
    assert.equal(overSlack.error?.code, "too_large");
    assert.equal(overSlack.diff, "");
    assert.equal(overSlack.bytes, 0);

    const exact = collectChanges(dir, { env, maxBytes: full.bytes });
    assert.equal(exact.error, null, "exactly maxBytes is allowed");
    assert.equal(exact.diff, full.diff);
    assert.equal(collectChanges(dir, { env, maxBytes: full.bytes - 1 }).error?.code, "too_large", "one byte over maxBytes is refused");

    write(dir, "big.txt", `${"y".repeat(100)}\n`.repeat(1000));
    const overBuffer = collectChanges(dir, { env, maxBytes: 1024 });
    assert.equal(overBuffer.error?.code, "too_large");
    assert.equal(overBuffer.diff, "");
  });
});

test("gitToplevel finds the root from a subdirectory and collectChanges sees a change made there", () => {
  withRepo({ files: { "sub/deep/a.txt": "one\n" } }, ({ dir, env }) => {
    const sub = path.join(dir, "sub", "deep");
    write(dir, "sub/deep/a.txt", "two\n");
    write(dir, "sub/deep/n.txt", "new\n");

    const top = gitToplevel(sub, { env });

    assert.equal(top.error, undefined);
    assert.ok(top.root, "root expected");
    assert.equal(fs.realpathSync.native(top.root), fs.realpathSync.native(dir));
    assert.equal(top.root, path.resolve(top.root), "root uses native separators");
    const result = collectChanges(top.root, { env });
    assert.equal(result.error, null);
    assert.match(result.diff, /^diff --git a\/sub\/deep\/a\.txt b\/sub\/deep\/a\.txt$/m);
    assert.match(result.diff, /^diff --git a\/sub\/deep\/n\.txt b\/sub\/deep\/n\.txt$/m);
  });
});

test("collectChanges works in a linked worktree and leaves both indexes untouched", () => {
  withRepo({ files: { "tracked.txt": "one\n" } }, ({ dir, env }) => {
    const linked = mkTemp("ignis-gc-wt-");
    try {
      fs.rmSync(linked, { recursive: true, force: true });
      runGit(dir, ["worktree", "add", "-b", "linked", linked], { env });
      write(linked, "tracked.txt", "two\n");
      write(linked, "linked-new.txt", "in the linked worktree\n");
      write(dir, "main-only.txt", "in the main worktree\n");
      const linkedStatus = runGit(linked, ["status", "--porcelain"], { env });
      const mainIndex = readIndex(dir, env);
      const linkedIndex = readIndex(linked, env);
      assert.ok(linkedIndex, "the linked worktree has its own index");

      const top = gitToplevel(linked, { env });
      const result = collectChanges(top.root, { env });

      assert.equal(fs.realpathSync.native(top.root), fs.realpathSync.native(linked));
      assert.equal(result.error, null);
      assert.match(result.diff, /^diff --git a\/linked-new\.txt b\/linked-new\.txt$/m);
      assert.match(result.diff, /^\+two$/m);
      assert.ok(!result.diff.includes("main-only.txt"));
      assert.ok(sameIndex(readIndex(dir, env), mainIndex), "the main worktree index must be untouched");
      assert.ok(sameIndex(readIndex(linked, env), linkedIndex), "the linked worktree index must be untouched");
      assert.equal(runGit(linked, ["status", "--porcelain"], { env }), linkedStatus);
    } finally {
      rmTemp(linked);
    }
  });
});

test("a repository with no commits: headSha is unborn and added and untracked files show up", () => {
  withRepo({ commit: false }, ({ dir, env }) => {
    assert.equal(headSha(dir, { env }), "unborn");
    assert.ok(!fs.existsSync(path.join(dir, ".git", "index")), "a fresh repository has no index file");

    const empty = collectChanges(dir, { env });
    assert.equal(empty.error, null);
    assert.equal(empty.diff, "");

    write(dir, "loose.txt", "untracked\n");
    const withoutIndex = collectChanges(dir, { env });
    assert.equal(withoutIndex.error, null);
    assert.match(withoutIndex.diff, /^diff --git a\/loose\.txt b\/loose\.txt$/m);
    assert.ok(!fs.existsSync(path.join(dir, ".git", "index")), "the missing real index must not be created");

    write(dir, "added.txt", "staged\n");
    runGit(dir, ["add", "added.txt"], { env });
    const indexBefore = readIndex(dir, env);
    const result = collectChanges(dir, { env });

    assert.equal(result.error, null);
    assert.match(result.diff, /^diff --git a\/added\.txt b\/added\.txt$/m);
    assert.match(result.diff, /^\+staged$/m);
    assert.match(result.diff, /^diff --git a\/loose\.txt b\/loose\.txt$/m);
    assert.ok(sameIndex(readIndex(dir, env), indexBefore));
    assert.equal(headSha(dir, { env }), "unborn");
  });
});

test("headSha returns the commit sha once HEAD exists", () => {
  withRepo({ files: { "a.txt": "one\n" } }, ({ dir, env }) => {
    assert.equal(headSha(dir, { env }), runGit(dir, ["rev-parse", "HEAD"], { env }));
  });
});

test("headSha throws when the directory is not a repository", () => {
  const iso = isolatedEnv();
  const dir = mkTemp("ignis-gc-nogit-");
  try {
    const env = { ...iso.env, GIT_CEILING_DIRECTORIES: fs.realpathSync.native(path.dirname(dir)) };
    assert.throws(() => headSha(dir, { env }));
  } finally {
    iso.cleanup();
    rmTemp(dir);
  }
});

test("collectChanges skips a nested repository instead of listing it as untracked", () => {
  withRepo({ files: { "tracked.txt": "one\n" } }, ({ dir, env }) => {
    initGitRepo(path.join(dir, "nested"), { env, files: { "inner.txt": "inner\n" } });
    write(dir, "plain.txt", "plain\n");
    assert.match(runGit(dir, ["ls-files", "--others", "--exclude-standard"], { env }), /^nested\/$/m, "git itself reports the nested repository as nested/");

    const result = collectChanges(dir, { env });

    assert.equal(result.error, null);
    assert.match(result.diff, /^diff --git a\/plain\.txt b\/plain\.txt$/m);
    assert.ok(!result.diff.includes("nested"));
    assert.ok(!result.diff.includes("inner.txt"));
  });
});

test("gitToplevel returns notGit for a plain directory and error when git cannot run", () => {
  const iso = isolatedEnv();
  const dir = mkTemp("ignis-gc-nogit-");
  const emptyBin = mkTemp("ignis-gc-nobin-");
  try {
    const env = { ...iso.env, GIT_CEILING_DIRECTORIES: fs.realpathSync.native(path.dirname(dir)) };
    assert.deepEqual(gitToplevel(dir, { env }), { notGit: true });

    const noGitEnv = Object.fromEntries(Object.entries(env).filter(([key]) => key.toUpperCase() !== "PATH"));
    noGitEnv.PATH = emptyBin;
    const missing = gitToplevel(dir, { env: noGitEnv });
    assert.equal(missing.notGit, undefined);
    assert.equal(missing.root, undefined);
    assert.equal(missing.error?.code, "ENOENT");
    assert.equal(typeof missing.error?.message, "string");

    const absent = gitToplevel(path.join(dir, "does-not-exist"), { env });
    assert.equal(absent.notGit, undefined);
    assert.ok(absent.error, "a missing directory is an error, not notGit");
  } finally {
    iso.cleanup();
    rmTemp(dir, emptyBin);
  }
});

test("collectChanges handles file names with spaces, brackets and non-ASCII characters", () => {
  const names = ["sp ace.txt", "a[b].txt", "naïve.txt", "#hash.txt", "-dash.txt"];
  if (process.platform !== "win32") names.push("star*.txt", ":colon.txt");
  withRepo({ files: { ".gitignore": "ab.txt\nstarx.txt\n", "tracked.txt": "one\n" } }, ({ dir, env }) => {
    write(dir, "ab.txt", "ignored, matches the glob a[b].txt\n");
    write(dir, "starx.txt", "ignored, matches the glob star*.txt\n");
    for (const name of names) write(dir, name, `content of ${name}\n`);

    const result = collectChanges(dir, { env });

    assert.equal(result.error, null);
    for (const name of names) {
      assert.ok(result.diff.includes(`diff --git a/${name} b/${name}`), `${name} must appear unquoted in the diff`);
    }
    assert.ok(!result.diff.includes("ab.txt"));
  });
});

test("collectChanges honours base and unified and rejects an unusable base", () => {
  const lines = Array.from({ length: 12 }, (_, i) => `line ${i + 1}\n`);
  withRepo({ files: { "f.txt": lines.join("") } }, ({ dir, env }) => {
    const first = runGit(dir, ["rev-parse", "HEAD"], { env });
    const changed = [...lines];
    changed[5] = "changed six\n";
    write(dir, "f.txt", changed.join(""));
    runGit(dir, ["commit", "-am", "second"], { env });
    write(dir, "f.txt", changed.join("").replace("line 12", "changed twelve"));

    const sinceFirst = collectChanges(dir, { env, base: first });
    assert.equal(sinceFirst.error, null);
    assert.match(sinceFirst.diff, /^\+changed six$/m);
    assert.match(sinceFirst.diff, /^\+changed twelve$/m);

    const sinceHead = collectChanges(dir, { env });
    assert.ok(!sinceHead.diff.includes("changed six"));
    assert.match(sinceHead.diff, /^\+changed twelve$/m);

    const noContext = collectChanges(dir, { env, unified: 0 });
    assert.equal(noContext.error, null);
    assert.doesNotMatch(noContext.diff, /^ line 11$/m, "unified 0 has no context lines");
    assert.match(noContext.diff, /^@@ -12 \+12 @@/m, "unified 0 reaches git as --unified=0");
    const wideContext = collectChanges(dir, { env, unified: 8 });
    assert.match(wideContext.diff, /^ line 4$/m, "unified 8 reaches eight lines back");

    for (const base of ["--output=ignis-injected.txt", "no-such-ref"]) {
      const bad = collectChanges(dir, { env, base });
      assert.equal(bad.error?.code, "git_failed", base);
      assert.equal(bad.diff, "");
    }
    assert.ok(!fs.existsSync(path.join(dir, "ignis-injected.txt")));
  });
});

test("collectChanges removes its temporary index directory, also when git fails", () => {
  withRepo({ files: { "a.txt": "one\n" } }, ({ dir, env }) => {
    const scratch = mkTemp("ignis-gc-tmp-");
    try {
      write(dir, "new.txt", "new\n");
      withProcessEnv({ TMPDIR: scratch, TEMP: scratch, TMP: scratch }, () => {
        assert.equal(collectChanges(dir, { env }).error, null);
        assert.deepEqual(fs.readdirSync(scratch), []);
        assert.equal(collectChanges(dir, { env, base: "no-such-ref" }).error?.code, "git_failed");
        assert.deepEqual(fs.readdirSync(scratch), []);
      });
    } finally {
      rmTemp(scratch);
    }
  });
});

test("collectChanges with no untracked files leaves a stat-dirty real index byte-identical", () => {
  withRepo({ files: { "a.txt": "one\n" } }, ({ dir, env }) => {
    const target = path.join(dir, "a.txt");
    const past = new Date(Date.now() - 3_600_000);
    fs.utimesSync(target, past, past);
    const indexBefore = readIndex(dir, env);
    assert.ok(indexBefore, "the repository has an index");

    const result = collectChanges(dir, { env });

    assert.equal(result.error, null);
    assert.equal(result.diff, "");
    assert.ok(sameIndex(readIndex(dir, env), indexBefore), "the real index must be byte-identical");
    assert.ok(!fs.existsSync(path.join(runGit(dir, ["rev-parse", "--absolute-git-dir"], { env }), "index.lock")));
  });
});

// Windows CopyFile keeps the source mtime, Linux and macOS copies get a fresh one. The stand-in copy
// gives every platform the fresh mtime, so the racy-clean loss is reproduced deterministically.
test("collectChanges keeps git's racy-clean protection: a same-size edit in a racily clean index is in the diff", () => {
  withRepo({ files: { "a.txt": "value = 1\n" } }, ({ dir, env }) => {
    runGit(dir, ["config", "core.trustctime", "false"], { env });
    const file = path.join(dir, "a.txt");
    const T = new Date("2024-01-02T03:04:05.000Z");
    fs.utimesSync(file, T, T);
    runGit(dir, ["update-index", "--refresh"], { env });
    fs.writeFileSync(file, "value = 2\n");
    fs.utimesSync(file, T, T);
    const realIndex = path.join(runGit(dir, ["rev-parse", "--absolute-git-dir"], { env }), "index");
    fs.utimesSync(realIndex, T, T);
    const quiet = spawnSync("git", ["diff", "--quiet"], { cwd: dir, env, windowsHide: true });
    assert.equal(quiet.status, 1, "git itself must see the edit through its racy check");
    fs.utimesSync(realIndex, T, T);
    const nativeCopy = fs.copyFileSync;
    fs.copyFileSync = (src, dest) => fs.writeFileSync(dest, fs.readFileSync(src));
    let result;
    try {
      result = collectChanges(dir, { base: "HEAD", env });
    } finally {
      fs.copyFileSync = nativeCopy;
    }
    assert.equal(result.error, null);
    assert.ok(result.diff.includes("value = 2"), `expected the edit in the diff, got: ${JSON.stringify(result.diff)}`);
  });
});

test("collectChanges shows a submodule change that the repository asks git to ignore", async (t) => {
  const iso = isolatedEnv();
  t.after(() => iso.cleanup());
  const { env } = iso;
  const dir = path.join(iso.dirs.root, "repo");
  const sub = path.join(dir, "sub");
  const modules = '[submodule "sub"]\n\tpath = sub\n\turl = ./sub\n';
  const ignoring = `${modules}\tignore = all\n`;
  initGitRepo(dir, { env, commit: false, files: { ".gitmodules": ignoring } });
  initGitRepo(sub, { env, files: { "inner.txt": "one\n" } });
  const hashes = [];
  for (const content of ["one\n", "two\n"]) {
    write(sub, "inner.txt", content);
    if (hashes.length > 0) runGit(sub, ["commit", "-am", "change inner"], { env });
    hashes.push(runGit(sub, ["rev-parse", "HEAD"], { env }));
    runGit(dir, ["add", "--force", ".gitmodules", "sub"], { env });
    runGit(dir, ["commit", "-m", "record sub"], { env });
  }
  const move = `-Subproject commit ${hashes[0]}\n+Subproject commit ${hashes[1]}\n`;

  await t.test("a commit that moves the submodule, with ignore = all in .gitmodules", () => {
    const result = collectChanges(dir, { env, base: "HEAD~1" });
    assert.equal(result.error, null);
    assert.ok(result.diff.includes(move), result.diff);
  });

  await t.test("a commit that moves the submodule, with diff.ignoreSubmodules=all in the config", () => {
    write(dir, ".gitmodules", modules);
    runGit(dir, ["config", "diff.ignoreSubmodules", "all"], { env });
    try {
      const result = collectChanges(dir, { env, base: "HEAD~1" });
      assert.equal(result.error, null);
      assert.ok(result.diff.includes(move), result.diff);
    } finally {
      runGit(dir, ["config", "--unset", "diff.ignoreSubmodules"], { env });
      write(dir, ".gitmodules", ignoring);
    }
  });

  await t.test("a commit that moves the submodule, with diff.submodule=log in the config", () => {
    runGit(dir, ["config", "diff.submodule", "log"], { env });
    try {
      const result = collectChanges(dir, { env, base: "HEAD~1" });
      assert.equal(result.error, null);
      assert.ok(result.diff.includes(move), result.diff);
    } finally {
      runGit(dir, ["config", "--unset", "diff.submodule"], { env });
    }
  });

  await t.test("a changed tracked file in the submodule", () => {
    write(sub, "inner.txt", "three\n");
    try {
      const result = collectChanges(dir, { env });
      assert.equal(result.error, null);
      assert.ok(result.diff.includes(`+Subproject commit ${hashes[1]}-dirty\n`), result.diff);
    } finally {
      write(sub, "inner.txt", "two\n");
    }
  });

  await t.test("a file that is only untracked in the submodule is not a change", () => {
    write(sub, "loose.txt", "loose\n");
    const result = collectChanges(dir, { env });
    assert.equal(result.error, null);
    assert.equal(result.diff, "");
  });
});

test("gitEnv drops GIT_DIR, GIT_WORK_TREE and GIT_INDEX_FILE and keeps the rest", () => {
  const out = gitEnv({ GIT_DIR: "a", GIT_WORK_TREE: "b", GIT_INDEX_FILE: "c", GIT_CONFIG_GLOBAL: "d", PATH: "p" });
  assert.deepEqual(out, { GIT_CONFIG_GLOBAL: "d", PATH: "p" });
});

test("gitEnv matches the names case-insensitively on win32", { skip: process.platform !== "win32" }, () => {
  assert.deepEqual(gitEnv({ git_index_file: "c", Git_Dir: "a", Path: "p" }), { Path: "p" });
});

test("collectChanges starts at most 4 git processes with untracked files and 3 without", () => {
  withRepo({ files: { "a.txt": "one\n" } }, ({ dir, env }) => {
    write(dir, "a.txt", "two\n");
    const tracked = countGit(env, (traced) => collectChanges(dir, { env: traced }));
    assert.equal(tracked.result.error, null);
    assert.match(tracked.result.diff, /^\+two$/m);
    write(dir, "new.txt", "new\n");
    const untracked = countGit(env, (traced) => collectChanges(dir, { env: traced }));
    assert.equal(untracked.result.error, null);
    assert.match(untracked.result.diff, /^\+new$/m);
    assert.ok(tracked.count > 0 && tracked.count <= 3, `${tracked.count} processes without untracked files`);
    assert.ok(untracked.count > 0 && untracked.count <= 4, `${untracked.count} processes with untracked files`);
  });
});

test("collectChanges with a base other than HEAD works in a repository with no commits", () => {
  withRepo({ commit: false }, ({ dir, env }) => {
    const base = runGit(dir, ["write-tree"], { env });
    write(dir, "loose.txt", "untracked\n");
    const result = collectChanges(dir, { env, base });
    assert.equal(result.error, null);
    assert.match(result.diff, /^\+untracked$/m);
  });
});

test("collectChanges called for a subfolder lists its untracked files and every tracked change", () => {
  withRepo({ files: { "top.txt": "one\n", "sub/a.txt": "one\n" } }, ({ dir, env }) => {
    write(dir, "top.txt", "top\n");
    write(dir, "sub/a.txt", "two\n");
    write(dir, "sub/new.txt", "new\n");
    write(dir, "outside.txt", "outside\n");
    const result = collectChanges(path.join(dir, "sub"), { env });
    assert.equal(result.error, null);
    for (const line of [/^\+top$/m, /^\+two$/m, /^\+new$/m]) assert.match(result.diff, line);
    assert.ok(!result.diff.includes("outside"));
  });
});

test("gitToplevelAndHead gives the root and the commit from one process", () => {
  withRepo({ files: { "sub/a.txt": "one\n" } }, ({ dir, env }) => {
    const linked = path.join(dir, "línked wörktree");
    const expected = (at) => ({ root: gitToplevel(at, { env }).root, headSha: headSha(at, { env }) });
    const sub = path.join(dir, "sub");
    const { result, count } = countGit(env, (traced) => gitToplevelAndHead(sub, { env: traced }));
    assert.deepEqual(result, expected(sub));
    assert.equal(fs.realpathSync.native(result.root), fs.realpathSync.native(dir));
    assert.equal(count, 1);

    runGit(dir, ["worktree", "add", "-b", "linked", linked], { env });
    runGit(linked, ["commit", "--allow-empty", "-m", "ahead"], { env });
    const inLinked = gitToplevelAndHead(linked, { env });
    assert.deepEqual(inLinked, expected(linked));
    assert.equal(fs.realpathSync.native(inLinked.root), fs.realpathSync.native(linked));
    assert.notEqual(inLinked.headSha, result.headSha);

    runGit(dir, ["checkout", "--detach"], { env });
    assert.deepEqual(gitToplevelAndHead(dir, { env }), result);
  });
});

test("gitToplevelAndHead reports unborn, notGit, ENOENT, timeout and git_failed", () => {
  withRepo({ commit: false }, ({ dir, env }) => {
    assert.deepEqual(gitToplevelAndHead(dir, { env }), { root: gitToplevel(dir, { env }).root, headSha: "unborn" });
    assert.equal(gitToplevelAndHead(path.join(dir, ".git"), { env }).error?.code, "git_failed");
  });
  const iso = isolatedEnv();
  const dir = mkTemp("ignis-gc-nogit-");
  try {
    const env = { ...iso.env, GIT_CEILING_DIRECTORIES: fs.realpathSync.native(path.dirname(dir)) };
    assert.deepEqual(gitToplevelAndHead(dir, { env }), { notGit: true });
    const noGitEnv = Object.fromEntries(Object.entries(env).filter(([key]) => key.toUpperCase() !== "PATH"));
    noGitEnv.PATH = dir;
    assert.equal(gitToplevelAndHead(dir, { env: noGitEnv }).error?.code, "ENOENT");
  } finally {
    iso.cleanup();
    rmTemp(dir);
  }
  const error = Object.assign(new Error("spawnSync git ETIMEDOUT"), { code: "ETIMEDOUT" });
  const late = withSpawn(() => ({ error, status: null }), () => gitToplevelAndHead("."));
  assert.equal(late.error?.code, "timeout");
  const empty = withSpawn(() => ({ status: 1, stdout: Buffer.alloc(0) }), () => gitToplevelAndHead("."));
  assert.equal(empty.error?.code, "git_failed", "an exit without a path is not an unborn repository");
});

test("a line break in the root is part of the path, not the end of it", () => {
  const top = path.resolve("a\nb");
  const sha = "0123456789abcdef0123456789abcdef01234567";
  const answer = (status, text) => ({ status, stdout: Buffer.from(text) });
  assert.deepEqual(withSpawn(() => answer(0, `${top}\n${sha}\n`), () => gitToplevelAndHead(".")), { root: top, headSha: sha });
  assert.deepEqual(withSpawn(() => answer(1, `${top}\n`), () => gitToplevelAndHead(".")), { root: top, headSha: "unborn" });
  assert.deepEqual(withSpawn(() => answer(0, `${top}\n`), () => gitToplevel(".")), { root: top });
});

test("a repository in a folder with a line break is read in full", { skip: process.platform === "win32" }, () => {
  withRepo({ commit: false }, ({ dir, env }) => {
    const repo = path.join(dir, "a\nb");
    initGitRepo(repo, { env, files: { "a.txt": "one\n" } });
    const linked = path.join(dir, "linked");
    runGit(repo, ["worktree", "add", "-b", "linked", linked], { env });
    const found = gitToplevelAndHead(repo, { env });
    assert.equal(fs.realpathSync.native(found.root), fs.realpathSync.native(repo));
    write(linked, "new.txt", "new\n");
    const result = collectChanges(linked, { env });
    assert.equal(result.error, null);
    assert.doesNotMatch(result.diff, /a\.txt/);
    assert.match(result.diff, /^\+new$/m);
  });
});

// Run fn while git refuses --attr-source, as a git older than 2.41 does.
function withOldGit(fn) {
  const refused = { status: 129, signal: null, stdout: Buffer.alloc(0), stderr: Buffer.from("unknown option: --attr-source\n") };
  return withSpawn(
    (native, command, args, options) =>
      args.some((arg) => String(arg).startsWith("--attr-source")) ? refused : native(command, args, options),
    fn
  );
}

const EACH_GIT = [
  ["the installed git", (fn) => fn()],
  ["a git that cannot read the attributes of a revision", withOldGit],
];
const READS_REVISION_ATTRIBUTES = spawnSync("git", ["--attr-source=HEAD", "--version"], { windowsHide: true }).status === 0;
const BINARY = Buffer.from("BYTES\0BYTES\n");

function changedLines(diff) {
  return diff.split("\n").filter((line) => /^[+-](?![+-]{2} )/.test(line));
}

function countOf(text, part) {
  return text.split(part).length - 1;
}

for (const [gitName, withGit] of EACH_GIT) {
  for (const mark of ["-diff", "binary", "diff=hidden"]) {
    test(`a change that marks its own file with "${mark}" still shows the changed lines, once, with ${gitName}`, () => {
      const files = { "a.js": "one\nkept\n", "gone.js": "leaving\n", "plain.txt": "plain one\n" };
      withRepo({ files }, ({ dir, env }) => {
        runGit(dir, ["config", "diff.hidden.binary", "true"], { env });
        const base = runGit(dir, ["rev-parse", "HEAD"], { env });
        write(dir, ".gitattributes", `*.js ${mark}\n`);
        write(dir, "a.js", "two\nkept\n");
        write(dir, "new.js", "fresh\n");
        write(dir, "plain.txt", "plain two\n");
        fs.rmSync(path.join(dir, "gone.js"));
        const check = (label) => {
          const result = withGit(() => collectChanges(dir, { env, base }));
          assert.equal(result.error, null, label);
          assert.deepEqual(
            changedLines(result.diff).sort(),
            ["+*.js " + mark, "+fresh", "+plain two", "+two", "-leaving", "-one", "-plain one"].sort(),
            label
          );
          for (const name of ["a.js", "new.js", "gone.js", "plain.txt"]) {
            assert.equal(countOf(result.diff, `diff --git a/${name} b/${name}\n`), 1, `${label}: ${name}`);
          }
          assert.doesNotMatch(result.diff, /^Binary files /m, label);
          assert.equal(result.bytes, Buffer.byteLength(result.diff), label);
        };
        check("in the working tree");
        runGit(dir, ["add", "-A"], { env });
        runGit(dir, ["commit", "-m", "change"], { env });
        check("committed");
      });
    });
  }

  test(`the bytes of a real binary file stay out of the diff, marked or not, with ${gitName}`, () => {
    const files = { "changed.bin": BINARY, "was.bin": BINARY, "changed.raw": BINARY, "a.js": "one\n" };
    withRepo({ files }, ({ dir, env }) => {
      write(dir, ".gitattributes", "*.bin binary\n*.js -diff\n");
      write(dir, "a.js", "two\n");
      write(dir, "was.bin", "text now\n");
      for (const name of ["changed.bin", "changed.raw", "new.bin", "new.raw"]) {
        write(dir, name, Buffer.concat([Buffer.from("MORE"), BINARY]));
      }
      const result = withGit(() => collectChanges(dir, { env }));
      assert.equal(result.error, null);
      assert.ok(!result.diff.includes("BYTES"));
      assert.equal(countOf(result.diff, "\nBinary files "), 5, result.diff);
      assert.deepEqual(changedLines(result.diff), ["+*.bin binary", "+*.js -diff", "-one", "+two"]);
    });
  });

  test(`a newly marked file with an unusual name shows its lines with ${gitName}`, () => {
    const names = ["sp ace.js", "-dash.js", "naïve 日本.js", "a[b].js", "sub dir/deep.js"];
    if (process.platform !== "win32") names.push('quo"te.js', "back\\slash.js", "ta\tb.js", "line\nbreak.js", "star*.js", ":colon.js");
    withRepo({ files: Object.fromEntries(names.map((name) => [name, "one\n"])) }, ({ dir, env }) => {
      write(dir, ".gitattributes", "*.js -diff\n");
      names.forEach((name, i) => write(dir, name, `line ${i}\n`));
      const result = withGit(() => collectChanges(dir, { env }));
      assert.equal(result.error, null);
      names.forEach((name, i) => assert.equal(countOf(result.diff, `\n+line ${i}\n`), 1, name));
      assert.doesNotMatch(result.diff, /^Binary files /m);
    });
  });

  test(`a renamed file that the change marks shows only its changed line with ${gitName}`, () => {
    const body = Array.from({ length: 20 }, (_, i) => `line ${i}\n`).join("");
    withRepo({ files: { "old.js": body } }, ({ dir, env }) => {
      write(dir, ".gitattributes", "*.js -diff\n");
      fs.rmSync(path.join(dir, "old.js"));
      write(dir, "new.js", body.replace("line 10\n", "changed\n"));
      const result = withGit(() => collectChanges(dir, { env }));
      assert.equal(result.error, null);
      assert.deepEqual(changedLines(result.diff), ["+*.js -diff", "-line 10", "+changed"]);
    });
  });

  test(`end-of-line attributes of the change keep unchanged lines out of the diff with ${gitName}`, () => {
    for (const attributes of ["text eol=crlf -diff", "text -diff"]) {
      withRepo({ files: { "a.txt": "one\nkept\n", "same.txt": "same\n" } }, ({ dir, env }) => {
        write(dir, ".gitattributes", `*.txt ${attributes}\n`);
        write(dir, "a.txt", "two\r\nkept\r\n");
        write(dir, "same.txt", "same\r\n");
        const result = withGit(() => collectChanges(dir, { env }));
        assert.equal(result.error, null);
        assert.deepEqual(changedLines(result.diff), [`+*.txt ${attributes}`, "-one", "+two"]);
      });
    }
  });

  test(`the size limit holds with the lines of newly marked files with ${gitName}`, () => {
    withRepo({ files: { "a.js": "one\n" } }, ({ dir, env }) => {
      write(dir, ".gitattributes", "*.js -diff\n");
      write(dir, "a.js", `${"x".repeat(50)}\n`.repeat(30));
      const full = withGit(() => collectChanges(dir, { env }));
      assert.equal(full.error, null);
      assert.ok(full.bytes > 1500, `${full.bytes} bytes`);
      assert.equal(withGit(() => collectChanges(dir, { env, maxBytes: full.bytes })).diff, full.diff);
      for (const maxBytes of [full.bytes - 1, 400]) {
        const over = withGit(() => collectChanges(dir, { env, maxBytes }));
        assert.equal(over.error?.code, "too_large", `${maxBytes}`);
        assert.equal(over.diff, "");
        assert.equal(over.bytes, 0);
      }
    });
  });
}

test("more newly marked files than one command line can name are all shown", () => {
  const names = Array.from({ length: 400 }, (_, i) => `${"long-name-".repeat(9)}${i}.js`);
  withRepo({}, ({ dir, env }) => {
    write(dir, ".gitattributes", "*.js -diff\n");
    for (const name of names) write(dir, name, `in ${name}\n`);
    const result = collectChanges(dir, { env });
    assert.equal(result.error, null);
    assert.deepEqual(changedLines(result.diff).sort(), ["+*.js -diff", ...names.map((name) => `+in ${name}`)].sort());
  });
});

test("a file that is marked at the base stays out of the diff", { skip: READS_REVISION_ATTRIBUTES ? false : "git reads no attributes of a revision" }, () => {
  const attributes = "*.lock -diff\n*.gen binary\n*.drv diff=hidden\n";
  const files = { ".gitattributes": attributes, "a.lock": "one\n", "a.gen": "one\n", "a.drv": "one\n", "a.js": "one\n" };
  withRepo({ files }, ({ dir, env }) => {
    runGit(dir, ["config", "diff.hidden.binary", "true"], { env });
    for (const name of ["a.lock", "a.gen", "a.drv", "new.lock"]) write(dir, name, "generated\n");
    const asGit = (names) => runGit(dir, ["diff", "HEAD", "--", ...names], { env });
    const result = collectChanges(dir, { env });
    assert.equal(result.error, null);
    assert.equal(countOf(result.diff, "\nBinary files "), 4);
    assert.ok(result.diff.includes(asGit(["a.drv", "a.gen", "a.lock"])));
    assert.ok(!result.diff.includes("generated"));

    write(dir, ".gitattributes", `${attributes}*.js -diff\n`);
    write(dir, "a.js", "two\n");
    const mixed = collectChanges(dir, { env });
    assert.equal(countOf(mixed.diff, "\nBinary files "), 4);
    assert.deepEqual(changedLines(mixed.diff), ["+*.js -diff", "-one", "+two"]);
  });
});

test("a marked file in a repository with no commits shows its lines", () => {
  withRepo({ commit: false }, ({ dir, env }) => {
    write(dir, ".gitattributes", "*.js -diff\n");
    write(dir, "a.js", "first\n");
    const result = collectChanges(dir, { env });
    assert.equal(result.error, null);
    assert.deepEqual(changedLines(result.diff), ["+*.js -diff", "+first"]);
  });
});

test("collectChanges names the new folders that are repositories of their own", () => {
  withRepo({ files: { "tracked.txt": "one\n" } }, ({ dir, env }) => {
    write(dir, "folder/plain.txt", "plain\n");
    const before = collectChanges(dir, { env });
    assert.deepEqual(before.nestedRepos, []);
    initGitRepo(path.join(dir, "deep", "nésted one"), { env, files: { "inner.txt": "inner\n" } });
    const after = collectChanges(dir, { env });
    assert.deepEqual(after.nestedRepos, ["deep/nésted one"]);
    assert.equal(after.diff, before.diff);
    assert.match(after.diff, /^\+plain$/m);
  });
});

const collectWith = (withGit) => (dir, env) => {
  const result = withGit(() => collectChanges(dir, { env }));
  assert.equal(result.error, null);
  return result.diff;
};

const numbered = (count, word) => Array.from({ length: count }, (_, i) => `${word} ${i}\n`);

for (const [gitName, withGit] of EACH_GIT) {
  const collect = collectWith(withGit);

  test(`two files with the same diff header keep their own lines with ${gitName}`, () => {
    const body = numbered(20, "line").join("");
    withRepo({ files: { x: body, "x b/x": "one\n" } }, ({ dir, env }) => {
      write(dir, "x b/x", "two\n");
      fs.rmSync(path.join(dir, "x"));
      write(dir, "x b/x b/x", body + "EVIL\n");
      write(dir, "x b/x b/.gitattributes", "x -diff\n");
      const diff = collect(dir, env);
      assert.equal(countOf(diff, "diff --git a/x b/x b/x b/x\n"), 2, "the fixture has two equal headers");
      assert.deepEqual(changedLines(diff).sort(), ["+EVIL", "+two", "+x -diff", "-one"]);
      assert.doesNotMatch(diff, /^Binary files /m);
    });
  });

  test(`a real binary file that becomes a link keeps both entries, once, with ${gitName}`, () => {
    withRepo({ files: { "a.raw": BINARY, target: "t\n" } }, ({ dir, env }) => {
      runGit(dir, ["config", "core.symlinks", "false"], { env });
      write(dir, "a.raw", "target");
      const blob = runGit(dir, ["hash-object", "-w", "a.raw"], { env });
      runGit(dir, ["update-index", "--cacheinfo", `120000,${blob},a.raw`], { env });
      const diff = collect(dir, env);
      assert.equal(countOf(diff, "\ndeleted file mode 100644\n"), 1, diff);
      assert.equal(countOf(diff, "\nnew file mode 120000\n"), 1, diff);
      assert.equal(countOf(diff, "\nBinary files a/a.raw and /dev/null differ\n"), 1, diff);
      assert.ok(!diff.includes("BYTES"));
    });
  });

  test(`a file renamed away from a name that the base marks shows its changed line with ${gitName}`, () => {
    const body = numbered(20, "line").join("");
    withRepo({ files: { ".gitattributes": "*.lock -diff\n", "a.lock": body } }, ({ dir, env }) => {
      fs.rmSync(path.join(dir, "a.lock"));
      write(dir, "a.js", body + "EVIL\n");
      const diff = collect(dir, env);
      assert.match(diff, /^rename from a\.lock$/m);
      assert.deepEqual(changedLines(diff), ["+EVIL"]);
    });
  });

  test(`a rename between real binary and text puts no NUL byte in the diff with ${gitName}`, () => {
    const text = numbered(1000, "a line of plain text").join("");
    const renames = [
      ["removed", "BYTES\0\n" + text, text],
      ["moved down", "BYTES\0\n" + text, numbered(300, "inserted before the bytes, text only").join("") + "BYTES\0\n" + text],
      ["added", text, "BYTES\0\n" + text],
    ];
    for (const attributes of ["", "*.txt -diff\n"]) {
      for (const [label, before, after] of renames) {
        withRepo({ files: { "old.raw": before } }, ({ dir, env }) => {
          fs.rmSync(path.join(dir, "old.raw"));
          write(dir, "new.txt", after);
          write(dir, ".gitattributes", attributes);
          const diff = collect(dir, env);
          assert.match(diff, /^rename from old\.raw$/m, label);
          assert.ok(!diff.includes("\0"), label);
          assert.match(diff, /^Binary files a\/old\.raw and b\/new\.txt differ$/m, label);
        });
      }
    }
  });

  test(`a marked file that becomes a folder does not show a real binary file in it with ${gitName}`, () => {
    withRepo({ files: { a: "one\n" } }, ({ dir, env }) => {
      fs.rmSync(path.join(dir, "a"));
      write(dir, ".gitattributes", "a -diff\n");
      write(dir, "a/real.bin", BINARY);
      const diff = collect(dir, env);
      assert.deepEqual(changedLines(diff), ["+a -diff", "-one"]);
      assert.match(diff, /^Binary files \/dev\/null and b\/a\/real\.bin differ$/m);
      assert.ok(!diff.includes("BYTES"));
    });
  });

  test(`marked renames show their lines when git would pair them otherwise on their own with ${gitName}`, () => {
    const first = numbered(40, "a line of the body");
    const second = first.map((line, i) => (i < 6 ? line.replace("body", "other") : line));
    const files = { "p/x.js": first.join(""), "m/y.js": second.join(""), "q/x.js": "nothing alike\n" };
    withRepo({ files }, ({ dir, env }) => {
      for (const name of Object.keys(files)) fs.rmSync(path.join(dir, name));
      write(dir, ".gitattributes", "*.js -diff\n");
      write(dir, "w/k.js", first.join("") + "EVIL one\n");
      write(dir, "z/x.js", second.join("") + "EVIL two\n");
      const diff = collect(dir, env);
      assert.match(diff, /^rename from m\/y\.js\nrename to z\/x\.js$/m, "the fixture pairs by content");
      assert.deepEqual(changedLines(diff).sort(), ["+*.js -diff", "+EVIL one", "+EVIL two", "-nothing alike"]);
      assert.doesNotMatch(diff, /^Binary files /m);
    });
  });
}

test("nestedReposNote names the first 20 folders, on one line, and counts the rest", () => {
  assert.equal(nestedReposNote([]), "");
  const note = nestedReposNote(["a\nb\u2028c\u202Ed", ...Array.from({ length: 24 }, (_, i) => `repo-${i}`)]);
  assert.match(note, /"a\\nb\\u2028c\\u202ed"/);
  assert.doesNotMatch(note, /[\n\u2028\u202E]/);
  assert.match(note, /"repo-18" and 5 more/);
  assert.doesNotMatch(note, /repo-19/);
});

for (const [gitName, withGit] of EACH_GIT) {
  const collect = collectWith(withGit);

  test(`a marked file renamed into a folder of its own name shows its lines with ${gitName}`, () => {
    const body = numbered(60, "body line");
    const near = body.map((line, i) => (i === 3 ? "zed\n" : line)).join("");
    const far = body.map((line, i) => (i > 40 && i < 53 ? line.replace("\n", " changed\n") : line)).join("");
    withRepo({ files: { a: body.join(""), "z.js": near } }, ({ dir, env }) => {
      for (const name of ["a", "z.js"]) fs.rmSync(path.join(dir, name));
      write(dir, "a/c.js", near + "tiny\n");
      write(dir, "a/b.js", far + "EVIL\n");
      write(dir, "real.raw", BINARY);
      write(dir, ".gitattributes", "b.js -diff\n");
      const diff = collect(dir, env);
      assert.match(diff, /^rename from a\nrename to a\/b\.js$/m, "the fixture pairs a with a/b.js");
      assert.equal(countOf(diff, "\n+EVIL\n"), 1);
      assert.equal(countOf(diff, "\n+tiny\n"), 1);
      assert.equal(countOf(diff, "\nBinary files "), 1);
      assert.ok(!diff.includes("BYTES"));
    });
  });

  test(`many marked renames need no git call each with ${gitName}`, () => {
    const files = {};
    const renamed = {};
    for (let i = 0; i < 20; i += 1) {
      const first = numbered(40, `body ${i} line`);
      const second = first.map((line, at) => (at < 6 ? line.replace("body", "other") : line));
      Object.assign(files, { [`p/x${i}.js`]: first.join(""), [`m/y${i}.js`]: second.join(""), [`q/x${i}.js`]: `alone ${i}\n` });
      Object.assign(renamed, { [`w/k${i}.js`]: first.join("") + "EVIL\n", [`z/x${i}.js`]: second.join("") + "EVIL\n" });
    }
    withRepo({ files }, ({ dir, env }) => {
      for (const name of Object.keys(files)) fs.rmSync(path.join(dir, name));
      for (const [name, content] of Object.entries(renamed)) write(dir, name, content);
      write(dir, ".gitattributes", "*.js -diff\n");
      const { result, count } = countGit(env, (traced) => collect(dir, traced));
      assert.equal(countOf(result, "\n+EVIL\n"), 40);
      assert.doesNotMatch(result, /^Binary files /m);
      assert.ok(count <= 8, `${count} git processes`);
    });
  });

  test(`a mark on every kind of change gives lines and no error with ${gitName}`, () => {
    const files = { "mode.js": "one\n", "both.js": "one\n", "gone.js": "gone\n", "was-empty.js": "", "empty-gone.js": "", "link": "one", "moved.js": "same\n" };
    withRepo({ files }, ({ dir, env }) => {
      runGit(dir, ["config", "core.symlinks", "false"], { env });
      runGit(dir, ["config", "core.fileMode", "false"], { env });
      const sub = path.join(dir, "sub");
      initGitRepo(sub, { env, files: { "inner.txt": "inner\n" } });
      const blob = runGit(dir, ["rev-parse", "HEAD:link"], { env });
      runGit(dir, ["update-index", "--cacheinfo", `120000,${blob},link`], { env });
      runGit(dir, ["add", "sub"], { env });
      runGit(dir, ["commit", "-m", "link and submodule"], { env });
      const before = runGit(sub, ["rev-parse", "HEAD"], { env });
      runGit(sub, ["commit", "--allow-empty", "-m", "ahead"], { env });
      const after = runGit(sub, ["rev-parse", "HEAD"], { env });

      runGit(dir, ["update-index", "--chmod=+x", "mode.js", "both.js"], { env });
      write(dir, "both.js", "two\n");
      write(dir, "link", "two");
      write(dir, "was-empty.js", "filled\n");
      write(dir, "new-empty.js", "");
      write(dir, ".gitattributes", "* -diff\n");
      for (const name of ["gone.js", "empty-gone.js", "moved.js"]) fs.rmSync(path.join(dir, name));
      write(dir, "moved-to.js", "same\n");

      const diff = collect(dir, env);
      assert.doesNotMatch(diff, /^Binary files /m);
      assert.equal(countOf(diff, "\nnew mode 100755\n"), 2);
      assert.match(diff, /^rename from moved\.js$/m);
      assert.deepEqual(
        changedLines(diff).sort(),
        ["+* -diff", "+filled", "+two", "+two", `+Subproject commit ${after}`, "-gone", "-one", "-one", `-Subproject commit ${before}`].sort()
      );
    });
  });

  test(`a marked file with a merge conflict shows its lines with ${gitName}`, () => {
    withRepo({ files: { "a.js": "one\n" } }, ({ dir, env }) => {
      runGit(dir, ["checkout", "-b", "other"], { env });
      write(dir, "a.js", "theirs\n");
      runGit(dir, ["commit", "-am", "theirs"], { env });
      runGit(dir, ["checkout", "main"], { env });
      write(dir, "a.js", "ours\n");
      runGit(dir, ["commit", "-am", "ours"], { env });
      assert.throws(() => runGit(dir, ["merge", "other"], { env }));
      write(dir, ".gitattributes", "*.js -diff\n");
      const diff = collect(dir, env);
      assert.equal(countOf(diff, "\n+theirs\n"), 1, diff);
    });
  });
}

test("a mark does not hide a renamed text file with a NUL byte far into it", { skip: READS_REVISION_ATTRIBUTES ? false : "git reads no attributes of a revision" }, () => {
  const body = numbered(700, "plain text body").join("") + "late\0\nend\n";
  withRepo({ files: { "old.js": body } }, ({ dir, env }) => {
    fs.rmSync(path.join(dir, "old.js"));
    write(dir, "new.js", body + "EVIL\n");
    const unmarked = collectChanges(dir, { env });
    assert.match(unmarked.diff, /^\+EVIL$/m, "git itself shows the line");
    write(dir, ".gitattributes", "*.js -diff\n");
    const marked = collectChanges(dir, { env });
    assert.equal(marked.error, null);
    assert.match(marked.diff, /^\+EVIL$/m);
  });
});

test("a newly marked file without any text is an error that names the file", () => {
  withRepo({ files: { "a.js": "one\n" } }, ({ dir, env }) => {
    write(dir, ".gitattributes", "*.js -diff\n");
    write(dir, "a.js", "two\n");
    const nothing = { status: 0, signal: null, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
    const result = withSpawn(
      (native, command, args, options) => (args.includes("--text") ? nothing : native(command, args, options)),
      () => collectChanges(dir, { env })
    );
    assert.equal(result.error?.code, "git_failed");
    assert.match(result.error.message, /"a\.js"/);
    assert.equal(result.diff, "");
  });
});

test("collectChanges gives each git call what is left until the deadline, and starts none after it", () => {
  withRepo({ commit: false }, ({ dir, env }) => {
    write(dir, ".gitattributes", "*.js -diff\n");
    write(dir, "a.js", "first\n");
    const collectUntil = (options) => {
      const limits = [];
      const realNow = performance.now;
      let clock = 1000;
      performance.now = () => clock;
      try {
        const result = withSpawn(
          (native, command, args, spawnOptions) => {
            limits.push(spawnOptions.timeout);
            clock += 100;
            return native(command, args, { ...spawnOptions, timeout: 30_000 });
          },
          () => collectChanges(dir, { env, ...options })
        );
        return { result, limits };
      } finally {
        performance.now = realNow;
      }
    };

    const full = collectUntil({});
    assert.equal(full.result.error, null);
    assert.ok(full.limits.length >= 8, `${full.limits.length} git calls`);
    assert.deepEqual(full.limits, full.limits.map(() => 30_000));
    for (let calls = 0; calls <= full.limits.length; calls += 1) {
      const { result, limits } = collectUntil({ timeoutMs: 250, deadline: 1000 + calls * 100 });
      assert.deepEqual(limits, Array.from({ length: calls }, (_, i) => Math.min(250, (calls - i) * 100)));
      if (calls === full.limits.length) {
        assert.deepEqual(result, full.result);
      } else {
        assert.equal(result.error?.code, "timeout");
        assert.match(result.error.message, /^git .*: not started, no time is left$/);
        assert.equal(result.diff, "");
      }
    }
  });
});
