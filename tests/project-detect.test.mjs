import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  compareFingerprint,
  computeFingerprint,
  detectProject,
  listKeyFiles,
} from "../scripts/lib/project-detect.mjs";
import { initGitRepo, mkTemp, removeTree, runGit } from "./helpers.mjs";

const HEX64 = "0".repeat(64);

function writeFiles(root, files) {
  for (const [relPath, content] of Object.entries(files)) {
    const target = path.join(root, relPath);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  return root;
}

function makeRoot(t, files) {
  const root = mkTemp("ignis-project-detect-");
  t.after(() => removeTree(root));
  return writeFiles(root, files);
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

function denyDirectoryRead(dir) {
  if (process.platform === "win32") {
    const user = process.env.USERNAME || os.userInfo().username;
    if (!user) return null;
    const res = spawnSync("icacls", [dir, "/deny", `${user}:(RD)`], { encoding: "utf8", windowsHide: true });
    if (res.error || res.status !== 0) return null;
    return () => {
      spawnSync("icacls", [dir, "/remove:d", user], { encoding: "utf8", windowsHide: true });
    };
  }
  let stat;
  try {
    stat = fs.statSync(dir);
  } catch {
    return null;
  }
  try {
    fs.chmodSync(dir, 0o000);
  } catch {
    return null;
  }
  return () => {
    try {
      fs.chmodSync(dir, stat.mode & 0o777);
    } catch {}
  };
}

test("detectProject reports stack facts for a committed repository", (t) => {
  const base = mkTemp("ignis-project-detect-repo-");
  t.after(() => removeTree(base));
  const repo = initGitRepo(path.join(base, "repo"), {
    files: {
      "package.json": `${JSON.stringify(
        {
          name: "fixture",
          version: "0.0.0",
          scripts: { test: "node --test", build: "node build.mjs" },
        },
        null,
        2
      )}\n`,
      "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
      ".github/workflows/ci.yml": "name: ci\n",
      "src/a.ts": "export const a = 1;\n",
      "src/b.ts": "export const b = 2;\n",
    },
  });

  const project = detectProject(repo);
  assert.equal(project.git, true);
  assert.equal(project.empty, false);
  assert.deepEqual(project.languages, [{ name: "TypeScript", files: 2 }]);
  assert.ok(project.packageManagers.includes("pnpm"), JSON.stringify(project.packageManagers));
  assert.ok(project.ciFiles.includes(".github/workflows/ci.yml"), JSON.stringify(project.ciFiles));
  assert.deepEqual(project.packageScripts, ["test", "build"]);
  assert.ok(project.keyFiles.includes("package.json"), JSON.stringify(project.keyFiles));
  assert.ok(project.keyFiles.includes("pnpm-lock.yaml"), JSON.stringify(project.keyFiles));
});

test("detectProject lists the scripts of a package.json with a BOM", (t) => {
  const root = makeRoot(t, { "package.json": `\uFEFF${JSON.stringify({ scripts: { test: "node --test" } })}` });
  assert.deepEqual(detectProject(root).packageScripts, ["test"]);
});

test("detectProject reports an empty git repository with no tracked files", (t) => {
  const base = mkTemp("ignis-project-detect-empty-");
  t.after(() => removeTree(base));
  const repo = initGitRepo(path.join(base, "repo"), { commit: false });

  const project = detectProject(repo);
  assert.equal(project.git, true);
  assert.equal(project.empty, true);
  assert.deepEqual(project.languages, []);
});

test("compareFingerprint reports an edited key file as changed", (t) => {
  const root = makeRoot(t, {
    "package.json": '{"name":"fixture"}\n',
    "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
  });
  const recorded = computeFingerprint(root);
  assert.match(recorded["package.json"], /^[0-9a-f]{64}$/);

  fs.writeFileSync(path.join(root, "package.json"), '{"name":"edited"}\n');
  assert.deepEqual(compareFingerprint(root, recorded), {
    changed: 1,
    added: 0,
    removed: 0,
    files: ["package.json"],
  });
});

test("compareFingerprint reports a new key file as added", (t) => {
  const root = makeRoot(t, { "package.json": '{"name":"fixture"}\n' });
  const recorded = computeFingerprint(root);

  writeFiles(root, { "go.mod": "module example.com/fixture\n" });
  assert.deepEqual(compareFingerprint(root, recorded), {
    changed: 0,
    added: 1,
    removed: 0,
    files: ["go.mod"],
  });
});

test("compareFingerprint reports a deleted key file as removed", (t) => {
  const root = makeRoot(t, {
    "package.json": '{"name":"fixture"}\n',
    "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
  });
  const recorded = computeFingerprint(root);

  fs.rmSync(path.join(root, "pnpm-lock.yaml"));
  assert.deepEqual(compareFingerprint(root, recorded), {
    changed: 0,
    added: 0,
    removed: 1,
    files: ["pnpm-lock.yaml"],
  });
});

test("compareFingerprint reports no changes for untouched key files", (t) => {
  const root = makeRoot(t, {
    "package.json": '{"name":"fixture"}\n',
    "go.mod": "module example.com/fixture\n",
  });
  const recorded = computeFingerprint(root);
  assert.deepEqual(Object.keys(recorded).sort(), ["go.mod", "package.json"]);

  assert.deepEqual(compareFingerprint(root, recorded), {
    changed: 0,
    added: 0,
    removed: 0,
    files: [],
  });
});

test("compareFingerprint refuses recorded paths that leave the repository", (t) => {
  const root = mkTemp("ignis-project-detect-paths-");
  t.after(() => removeTree(root));

  for (const badPath of ["../x", "/etc/passwd", "C:/x", "a\\b"]) {
    assert.throws(() => compareFingerprint(root, { [badPath]: HEX64 }));
  }
});

test("detectProject parses the origin host without exposing credentials", (t) => {
  const base = mkTemp("ignis-project-detect-remote-");
  t.after(() => removeTree(base));
  const secret = crypto.randomBytes(16).toString("hex");

  const httpsRepo = initGitRepo(path.join(base, "https"), { files: { "README.md": "hello\n" } });
  runGit(httpsRepo, ["remote", "add", "origin", `https://user:${secret}@github.com/o/r.git`]);
  const httpsProject = detectProject(httpsRepo);
  assert.deepEqual(httpsProject.remote, { host: "github.com", kind: "github" });
  assert.equal(JSON.stringify(httpsProject).includes(secret), false);

  const sshRepo = initGitRepo(path.join(base, "ssh"), { files: { "README.md": "hello\n" } });
  runGit(sshRepo, ["remote", "add", "origin", "git@gitlab.example.com:g/p.git"]);
  assert.deepEqual(detectProject(sshRepo).remote, { host: "gitlab.example.com", kind: "gitlab" });
});

test("key files and fingerprints include CI files", (t) => {
  const base = mkTemp("ignis-project-detect-ci-");
  t.after(() => removeTree(base));
  const repo = initGitRepo(path.join(base, "repo"), {
    files: {
      "package.json": '{"name":"fixture"}\n',
      ".github/workflows/ci.yml": "name: ci\n",
      ".github/workflows/release.yaml": "name: release\n",
      ".circleci/config.yml": "version: 2\n",
    },
  });

  const recorded = computeFingerprint(repo);
  for (const ciPath of [".github/workflows/ci.yml", ".github/workflows/release.yaml", ".circleci/config.yml"]) {
    assert.equal(typeof recorded[ciPath], "string", JSON.stringify(Object.keys(recorded)));
  }

  fs.writeFileSync(path.join(repo, ".github", "workflows", "ci.yml"), "name: edited\n");
  assert.deepEqual(compareFingerprint(repo, recorded), {
    changed: 1,
    added: 0,
    removed: 0,
    files: [".github/workflows/ci.yml"],
  });

  const project = detectProject(repo);
  for (const ciPath of [".github/workflows/ci.yml", ".github/workflows/release.yaml", ".circleci/config.yml"]) {
    assert.ok(project.keyFiles.includes(ciPath), JSON.stringify(project.keyFiles));
  }
  assert.deepEqual(project.ciFiles, [".circleci/config.yml", ".github/workflows/ci.yml", ".github/workflows/release.yaml"]);
});

test("fingerprints never follow a symlinked directory out of the root", (t) => {
  const base = mkTemp("ignis-project-detect-link-");
  t.after(() => removeTree(base));
  const outside = path.join(base, "outside");
  fs.mkdirSync(outside);
  const secret = `secret-${crypto.randomBytes(8).toString("hex")}`;
  fs.writeFileSync(path.join(outside, "secret.txt"), secret);
  const root = path.join(base, "root");
  fs.mkdirSync(root);
  if (!trySymlink(outside, path.join(root, "link"), "dir")) {
    t.skip("the platform refused to create a directory symlink or junction");
    return;
  }

  let fingerprint = {};
  try {
    fingerprint = computeFingerprint(root, ["link/secret.txt"]);
  } catch (err) {
    assert.ok(err instanceof Error);
  }
  assert.equal(Object.hasOwn(fingerprint, "link/secret.txt"), false);
  assert.equal(JSON.stringify(fingerprint).includes(secret), false);

  assert.deepEqual(compareFingerprint(root, { "link/secret.txt": HEX64 }), {
    changed: 0,
    added: 0,
    removed: 1,
    files: ["link/secret.txt"],
  });
});

test("fingerprints refuse paths deeper than three segments", (t) => {
  const root = makeRoot(t, { "a/b/c/package.json": '{"name":"deep"}\n' });

  assert.throws(() => computeFingerprint(root, ["a/b/c/package.json"]));
  assert.throws(() => compareFingerprint(root, { "a/b/c/package.json": HEX64 }));
});

test("listKeyFiles tolerates an unreadable first-level directory", (t) => {
  const root = makeRoot(t, {
    "package.json": '{"name":"root"}\n',
    "blocked/package.json": '{"name":"blocked"}\n',
  });
  const blocked = path.join(root, "blocked");
  const restore = denyDirectoryRead(blocked);
  if (!restore) {
    t.skip("could not make a first-level directory unreadable");
    return;
  }
  try {
    let readable = true;
    try {
      fs.readdirSync(blocked);
    } catch {
      readable = false;
    }
    if (readable) {
      t.skip("the first-level directory stayed readable");
      return;
    }
    let files;
    try {
      files = listKeyFiles(root);
    } catch (err) {
      assert.fail(`listKeyFiles threw: ${err instanceof Error ? err.message : String(err)}`);
    }
    assert.ok(files.includes("package.json"), JSON.stringify(files));
    assert.equal(files.includes("blocked/package.json"), false);
  } finally {
    restore();
  }
});

test("listKeyFiles skips a first-level folder that cannot be traversed", (t) => {
  if (process.platform === "win32" || process.getuid?.() === 0) {
    t.skip("POSIX read-without-execute permissions are required");
    return;
  }
  const root = makeRoot(t, {
    "package.json": '{"name":"root"}\n',
    "pkg/package.json": '{"name":"pkg"}\n',
  });
  const pkg = path.join(root, "pkg");
  fs.chmodSync(pkg, 0o444);
  try {
    let files;
    try {
      files = listKeyFiles(root);
    } catch (err) {
      assert.fail(`listKeyFiles threw: ${err instanceof Error ? err.message : String(err)}`);
    }
    assert.ok(files.includes("package.json"), JSON.stringify(files));
    assert.equal(files.includes("pkg/package.json"), false);
  } finally {
    fs.chmodSync(pkg, 0o755);
  }
});

test("detectProject keeps a user fragment out of an scp-like origin host", (t) => {
  const base = mkTemp("ignis-project-detect-remote-user-");
  t.after(() => removeTree(base));
  const repo = initGitRepo(path.join(base, "repo"), { files: { "README.md": "hello\n" } });
  const user = `u${crypto.randomBytes(6).toString("hex")}`;
  runGit(repo, ["remote", "add", "origin", `${user}@en@host.example:o/r.git`]);

  const project = detectProject(repo);
  assert.deepEqual(project.remote, { host: "host.example", kind: "other" });
  const serialized = JSON.stringify(project);
  assert.equal(serialized.includes(user), false);
  assert.equal(serialized.includes("en@"), false);
});

test("detectProject reports non-git empty folders by their non-state entries", (t) => {
  const base = mkTemp("ignis-project-detect-non-git-");
  t.after(() => removeTree(base));

  const emptyRoot = path.join(base, "empty");
  fs.mkdirSync(emptyRoot);
  const emptyProject = detectProject(emptyRoot);
  assert.equal(emptyProject.git, false);
  assert.equal(emptyProject.empty, true);

  const stateOnlyRoot = path.join(base, "state-only");
  fs.mkdirSync(path.join(stateOnlyRoot, ".ignis-swarm"), { recursive: true });
  fs.writeFileSync(path.join(stateOnlyRoot, ".ignis-swarm", "manifest.json"), "{}");
  const stateOnlyProject = detectProject(stateOnlyRoot);
  assert.equal(stateOnlyProject.git, false);
  assert.equal(stateOnlyProject.empty, true);

  const withFileRoot = path.join(base, "with-file");
  fs.mkdirSync(path.join(withFileRoot, ".ignis-swarm"), { recursive: true });
  fs.writeFileSync(path.join(withFileRoot, "README.md"), "hello\n");
  const withFileProject = detectProject(withFileRoot);
  assert.equal(withFileProject.git, false);
  assert.equal(withFileProject.empty, false);
});

function isSameOrInside(parent, candidate) {
  const rel = path.relative(parent, candidate);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

test("listKeyFiles never lists a linked .github directory or reads outside the root", (t) => {
  const base = mkTemp("ignis-project-detect-linked-github-");
  t.after(() => removeTree(base));

  const outsideDir = path.join(base, "outside");
  writeFiles(outsideDir, { "workflows/ci.yml": "name: ci\n" });

  const root = path.join(base, "repo");
  writeFiles(root, { "package.json": '{"name":"fixture"}\n' });

  const githubLink = path.join(root, ".github");
  if (!trySymlink(outsideDir, githubLink, "dir")) {
    t.skip("the platform refused to create a directory symlink or junction");
    return;
  }

  const outsideReal = fs.realpathSync.native(outsideDir);
  const githubResolved = path.resolve(githubLink);
  const readdirSpy = t.mock.method(fs, "readdirSync");

  const files = listKeyFiles(root);
  assert.ok(files.includes("package.json"), JSON.stringify(files));
  assert.equal(files.includes(".github/workflows/ci.yml"), false, JSON.stringify(files));
  assert.ok(readdirSpy.mock.calls.length > 0, "expected listKeyFiles to invoke fs.readdirSync");

  for (const call of readdirSpy.mock.calls) {
    const target = path.resolve(String(call.arguments[0]));
    assert.equal(
      isSameOrInside(githubResolved, target),
      false,
      `readdirSync targeted linked .github path: ${target}`
    );
    const realTarget = fs.realpathSync.native(target);
    assert.equal(
      isSameOrInside(outsideReal, realTarget),
      false,
      `readdirSync resolved inside outsideDir: ${realTarget}`
    );
  }
});
