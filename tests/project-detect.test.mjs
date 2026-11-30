import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  compareFingerprint,
  computeFingerprint,
  detectProject,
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
