import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  PROJECT_STATE_FILE,
  VALID_PROJECT_TRACKER_KINDS,
  listTrackedStateFiles,
  readProjectState,
  resolveProjectTrackers,
  validateProjectState,
  writeProjectState,
} from "../scripts/lib/project-state.mjs";
import { WORKSPACE_STATE_DIR } from "../scripts/lib/workspace-state.mjs";
import { initGitRepo, mkTemp, removeTree, runGit } from "./helpers.mjs";

const ISO = "2026-11-30T12:00:00.000Z";
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const HEX64 = "0123456789abcdef".repeat(4);

function sampleState(overrides = {}) {
  return {
    version: 1,
    setup: "done",
    updatedAt: ISO,
    brief: { location: "shared" },
    fingerprint: { recordedAt: ISO, files: { "package.json": HEX64 } },
    trackers: [{ kind: "github", mcpServer: null, ref: "owner/repo" }],
    backlog: "tracker",
    ...overrides,
  };
}

function projectStatePath(dir) {
  return path.join(dir, WORKSPACE_STATE_DIR, PROJECT_STATE_FILE);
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

function thrownMessage(fn) {
  try {
    fn();
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
  assert.fail("expected the call to throw");
}

function withEnv(name, value, fn) {
  const previous = process.env[name];
  process.env[name] = value;
  try {
    return fn();
  } finally {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  }
}

test("exports the project state constants verbatim", () => {
  assert.equal(PROJECT_STATE_FILE, "project.json");
  assert.deepEqual([...VALID_PROJECT_TRACKER_KINDS], ["github", "gitlab", "linear", "itsaplan", "other"]);
});

test("validateProjectState returns a normalized copy of a valid state", () => {
  const full = sampleState();
  assert.deepEqual(validateProjectState(full), full);

  const minimal = sampleState({ brief: null, fingerprint: null, trackers: [], backlog: "local" });
  assert.deepEqual(validateProjectState(minimal), minimal);

  const allKinds = sampleState({
    trackers: [...VALID_PROJECT_TRACKER_KINDS].map((kind) => ({ kind, mcpServer: null, ref: null })),
  });
  assert.deepEqual(validateProjectState(allKinds), allKinds);
});

test("validateProjectState keeps the answers about languages, and adds no key when there are none", () => {
  const answered = sampleState({ codeIntelligence: { never: false, answered: ["go", "cpp"] } });
  assert.deepEqual(validateProjectState(answered), answered);
  assert.equal(Object.hasOwn(validateProjectState(sampleState()), "codeIntelligence"), false);
});

test("validateProjectState refuses bad answers about languages with the field named", () => {
  const cases = [
    [null, /codeIntelligence/],
    [{ never: false, answered: [], extra: true }, /codeIntelligence\.extra/],
    [{ never: "no", answered: [] }, /codeIntelligence\.never/],
    [{ never: false }, /codeIntelligence\.answered/],
    [{ never: false, answered: "go" }, /codeIntelligence\.answered/],
    [{ never: false, answered: Array.from({ length: 51 }, () => "go") }, /codeIntelligence\.answered/],
    [{ never: false, answered: ["go", "Not an id"] }, /codeIntelligence\.answered\[1\]/],
    [{ never: false, answered: ["a".repeat(33)] }, /codeIntelligence\.answered\[0\]/],
    [{ never: false, answered: [1] }, /codeIntelligence\.answered\[0\]/],
  ];
  for (const [codeIntelligence, field] of cases) {
    const message = thrownMessage(() => validateProjectState(sampleState({ codeIntelligence })));
    assert.match(message, field, `missing field ${field}: ${message}`);
  }
});

test("writeProjectState writes an old file back without answers, and keeps answers through other changes", (t) => {
  const dir = mkTemp("ignis-project-answers-");
  t.after(() => removeTree(dir));
  fs.mkdirSync(path.join(dir, WORKSPACE_STATE_DIR), { recursive: true });
  fs.writeFileSync(projectStatePath(dir), JSON.stringify(sampleState()));
  assert.equal(Object.hasOwn(writeProjectState(dir, { brief: null }), "codeIntelligence"), false);

  const codeIntelligence = { never: true, answered: ["go"] };
  writeProjectState(dir, { codeIntelligence });
  writeProjectState(dir, { brief: { location: "local" } });
  assert.deepEqual(readProjectState(dir).state.codeIntelligence, codeIntelligence);
});

test("validateProjectState keeps a __proto__ fingerprint path instead of dropping it", () => {
  const files = Object.fromEntries([
    ["__proto__", HEX64],
    ["a.txt", HEX64],
  ]);
  const normalized = validateProjectState(sampleState({ fingerprint: { recordedAt: ISO, files } }));
  assert.deepEqual(Object.keys(normalized.fingerprint.files).sort(), ["__proto__", "a.txt"]);
  assert.equal(normalized.fingerprint.files["__proto__"], HEX64);
  assert.equal(normalized.fingerprint.files["a.txt"], HEX64);
});

test("validateProjectState bounds echoed field values in error messages", () => {
  const message = thrownMessage(() => validateProjectState(sampleState({ setup: "s".repeat(10_000) })));
  assert.match(message, /setup/);
  assert.ok(message.length < 300, `message was ${message.length} characters`);
});

test("validateProjectState refuses unknown top-level and nested keys with the field named", () => {
  const cases = [
    [sampleState({ extra: true }), /extra/],
    [sampleState({ brief: { location: "shared", extra: true } }), /brief\.extra/],
    [sampleState({ fingerprint: { recordedAt: ISO, files: {}, extra: true } }), /fingerprint\.extra/],
    [sampleState({ trackers: [{ kind: "github", mcpServer: null, ref: null, extra: true }] }), /trackers\[0\]\.extra/],
  ];
  for (const [raw, field] of cases) {
    const message = thrownMessage(() => validateProjectState(raw));
    assert.match(message, /^project\.json:/, `missing file label: ${message}`);
    assert.match(message, field, `missing field ${field}: ${message}`);
  }
});

test("validateProjectState refuses bad enum values with the field named", () => {
  const cases = [
    [sampleState({ version: 2 }), /version/],
    [sampleState({ setup: "pending" }), /setup/],
    [sampleState({ updatedAt: "yesterday" }), /updatedAt/],
    [sampleState({ updatedAt: "2026-02-30T12:00:00.000Z" }), /updatedAt/],
    [sampleState({ brief: { location: "global" } }), /brief\.location/],
    [sampleState({ backlog: "remote" }), /backlog/],
    [sampleState({ trackers: [{ kind: "jira", mcpServer: null, ref: null }] }), /trackers\[0\]\.kind/],
  ];
  for (const [raw, field] of cases) {
    const message = thrownMessage(() => validateProjectState(raw));
    assert.match(message, field, `missing field ${field}: ${message}`);
  }
});

test("validateProjectState enforces tracker, fingerprint, and backlog limits", () => {
  const cases = [
    [
      sampleState({ trackers: Array.from({ length: 11 }, () => ({ kind: "other", mcpServer: null, ref: null })) }),
      /trackers/,
    ],
    [sampleState({ trackers: [{ kind: "github", mcpServer: "has space", ref: null }] }), /trackers\[0\]\.mcpServer/],
    [sampleState({ trackers: [{ kind: "github", mcpServer: "", ref: null }] }), /trackers\[0\]\.mcpServer/],
    [sampleState({ trackers: [{ kind: "github", mcpServer: "m".repeat(65), ref: null }] }), /trackers\[0\]\.mcpServer/],
    [sampleState({ trackers: [{ kind: "github", mcpServer: null, ref: "bad\u0000ref" }] }), /trackers\[0\]\.ref/],
    [sampleState({ trackers: [{ kind: "github", mcpServer: null, ref: "" }] }), /trackers\[0\]\.ref/],
    [sampleState({ trackers: [{ kind: "github", mcpServer: null, ref: "r".repeat(201) }] }), /trackers\[0\]\.ref/],
    [sampleState({ fingerprint: { recordedAt: ISO, files: { "../escape": HEX64 } } }), /fingerprint\.files/],
    [sampleState({ fingerprint: { recordedAt: ISO, files: { "package.json": "ABCDEF" } } }), /fingerprint\.files/],
    [sampleState({ fingerprint: { recordedAt: "yesterday", files: {} } }), /fingerprint\.recordedAt/],
    [sampleState({ trackers: [], backlog: "tracker" }), /backlog/],
  ];
  for (const [raw, field] of cases) {
    const message = thrownMessage(() => validateProjectState(raw));
    assert.match(message, field, `missing field ${field}: ${message}`);
  }
});

test("writeProjectState round-trips a valid state, sets updatedAt, and shallow-merges patches", (t) => {
  const dir = mkTemp("ignis-project-roundtrip-");
  t.after(() => removeTree(dir));

  const { updatedAt: _ignored, ...input } = sampleState();
  const written = writeProjectState(dir, input);
  assert.match(written.updatedAt, ISO_RE);
  assert.deepEqual(written.trackers, input.trackers);

  const readBack = readProjectState(dir);
  assert.equal(readBack.root, path.resolve(dir));
  assert.equal(readBack.path, projectStatePath(dir));
  assert.deepEqual(readBack.state, written);

  const patched = writeProjectState(dir, { updatedAt: "1999-01-01T00:00:00.000Z", brief: { location: "local" } });
  assert.match(patched.updatedAt, ISO_RE);
  assert.notEqual(patched.updatedAt, "1999-01-01T00:00:00.000Z");
  assert.equal(patched.setup, "done");
  assert.equal(patched.backlog, "tracker");
  assert.deepEqual(patched.brief, { location: "local" });
  assert.deepEqual(readProjectState(dir).state, patched);

  const stored = JSON.parse(fs.readFileSync(readBack.path, "utf8"));
  assert.deepEqual(stored, patched);
});

test("writeProjectState applies defaults and requires setup", (t) => {
  const dir = mkTemp("ignis-project-defaults-");
  t.after(() => removeTree(dir));

  const missingSetup = thrownMessage(() => writeProjectState(dir, {}));
  assert.match(missingSetup, /setup/);
  assert.equal(fs.existsSync(projectStatePath(dir)), false);

  const written = writeProjectState(dir, { setup: "skipped" });
  const { updatedAt, ...rest } = written;
  assert.match(updatedAt, ISO_RE);
  assert.deepEqual(rest, {
    version: 1,
    setup: "skipped",
    brief: null,
    fingerprint: null,
    trackers: [],
    backlog: "local",
  });
});

test("writeProjectState refuses unknown keys and bad enum values with the field named", (t) => {
  const base = mkTemp("ignis-project-refuse-");
  t.after(() => removeTree(base));

  const cases = [
    [{ setup: "done", extra: true }, /extra/],
    [{ setup: "done", brief: { location: "shared", extra: true } }, /brief\.extra/],
    [{ setup: "done", fingerprint: { recordedAt: ISO, files: {}, extra: true } }, /fingerprint\.extra/],
    [
      { setup: "done", trackers: [{ kind: "github", mcpServer: null, ref: null, extra: true }] },
      /trackers\[0\]\.extra/,
    ],
    [{ setup: "pending" }, /setup/],
    [{ setup: "done", backlog: "remote" }, /backlog/],
    [{ setup: "done", trackers: [{ kind: "jira", mcpServer: null, ref: null }] }, /trackers\[0\]\.kind/],
  ];
  for (const [index, [patch, field]] of cases.entries()) {
    const dir = path.join(base, `case-${index}`);
    fs.mkdirSync(dir, { recursive: true });
    const message = thrownMessage(() => writeProjectState(dir, patch));
    assert.match(message, /project\.json/, `missing file label: ${message}`);
    assert.match(message, field, `missing field ${field}: ${message}`);
    assert.equal(fs.existsSync(projectStatePath(dir)), false, `case ${index} wrote a file`);
  }
});

test("writeProjectState refuses to overwrite an invalid current file", (t) => {
  const dir = mkTemp("ignis-project-invalid-current-");
  t.after(() => removeTree(dir));
  fs.mkdirSync(path.join(dir, WORKSPACE_STATE_DIR), { recursive: true });
  const file = projectStatePath(dir);

  fs.writeFileSync(file, '{"version":1,');
  const brokenBefore = fs.readFileSync(file, "utf8");
  const brokenMessage = thrownMessage(() => writeProjectState(dir, { setup: "done" }));
  assert.match(brokenMessage, /project\.json/);
  assert.equal(fs.readFileSync(file, "utf8"), brokenBefore);

  const invalid = JSON.stringify({ version: 1, setup: "pending" });
  fs.writeFileSync(file, invalid);
  const invalidMessage = thrownMessage(() => writeProjectState(dir, { setup: "done" }));
  assert.match(invalidMessage, /setup/);
  assert.equal(fs.readFileSync(file, "utf8"), invalid);
});

test("readProjectState reads a missing project.json as null without creating the state directory", (t) => {
  const dir = mkTemp("ignis-project-missing-");
  t.after(() => removeTree(dir));

  const result = readProjectState(dir);
  assert.equal(result.root, path.resolve(dir));
  assert.equal(result.path, projectStatePath(dir));
  assert.equal(result.state, null);
  assert.equal(fs.existsSync(path.join(dir, WORKSPACE_STATE_DIR)), false);
});

test("readProjectState reads a file with a BOM and writeProjectState writes none", (t) => {
  const dir = mkTemp("ignis-project-bom-");
  t.after(() => removeTree(dir));
  fs.mkdirSync(path.join(dir, WORKSPACE_STATE_DIR));
  const file = projectStatePath(dir);
  fs.writeFileSync(file, `\uFEFF${JSON.stringify(sampleState())}`);

  assert.deepEqual(readProjectState(dir).state, sampleState());
  writeProjectState(dir, { setup: "skipped" });
  assert.equal(fs.readFileSync(file, "utf8")[0], "{");
});

test("readProjectState names the file on invalid JSON without echoing the content", (t) => {
  const dir = mkTemp("ignis-project-bad-json-");
  t.after(() => removeTree(dir));
  fs.mkdirSync(path.join(dir, WORKSPACE_STATE_DIR), { recursive: true });
  const marker = `unique-marker-${"x".repeat(8)}`;
  fs.writeFileSync(projectStatePath(dir), marker);

  const message = thrownMessage(() => readProjectState(dir));
  assert.ok(message.includes(projectStatePath(dir)), message);
  assert.doesNotMatch(message, new RegExp(marker));
});

test("readProjectState names the file and field on invalid content", (t) => {
  const dir = mkTemp("ignis-project-invalid-content-");
  t.after(() => removeTree(dir));
  fs.mkdirSync(path.join(dir, WORKSPACE_STATE_DIR), { recursive: true });
  const file = projectStatePath(dir);
  fs.writeFileSync(file, JSON.stringify(sampleState({ setup: "pending" })));

  const message = thrownMessage(() => readProjectState(dir));
  assert.ok(message.includes(file), message);
  assert.match(message, /setup/);
});

test("readProjectState refuses a symlinked project.json", (t) => {
  const base = mkTemp("ignis-project-symlink-");
  t.after(() => removeTree(base));
  const dir = path.join(base, "repo");
  fs.mkdirSync(path.join(dir, WORKSPACE_STATE_DIR), { recursive: true });
  const outside = path.join(base, "outside.json");
  fs.writeFileSync(outside, `${JSON.stringify(sampleState())}\n`);

  if (!trySymlink(outside, projectStatePath(dir), "file")) {
    t.skip("the platform refused to create a file symlink");
    return;
  }
  const message = thrownMessage(() => readProjectState(dir));
  assert.match(message, /symlink|contain/i);
});

test("readProjectState and writeProjectState refuse a symlinked .ignis-swarm directory", (t) => {
  const base = mkTemp("ignis-project-state-dir-symlink-");
  t.after(() => removeTree(base));

  const outside = path.join(base, "outside");
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, PROJECT_STATE_FILE), `${JSON.stringify(sampleState())}\n`);

  const dir = path.join(base, "repo");
  fs.mkdirSync(dir, { recursive: true });
  if (!trySymlink(outside, path.join(dir, WORKSPACE_STATE_DIR), "dir")) {
    assert.fail("the platform refused to create a directory symlink or junction");
  }

  const before = fs.readFileSync(path.join(outside, PROJECT_STATE_FILE), "utf8");
  assert.throws(() => readProjectState(dir), /symlink|contain/i);
  assert.throws(() => writeProjectState(dir, { setup: "done" }), /symlink|contain/i);
  assert.equal(fs.readFileSync(path.join(outside, PROJECT_STATE_FILE), "utf8"), before);
});

test("listTrackedStateFiles lists a force-added state file and resolveProjectTrackers refuses it", (t) => {
  const base = mkTemp("ignis-project-tracked-");
  t.after(() => removeTree(base));

  const repo = path.join(base, "repo");
  initGitRepo(repo, { files: { "README.md": "hello\n" } });
  const stateDir = path.join(repo, WORKSPACE_STATE_DIR);
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, ".gitignore"), "*\n");
  fs.writeFileSync(projectStatePath(repo), `${JSON.stringify(sampleState(), null, 2)}\n`);
  runGit(repo, ["add", "-f", `${WORKSPACE_STATE_DIR}/${PROJECT_STATE_FILE}`]);
  runGit(repo, ["commit", "-m", "track project state"]);

  const tracked = listTrackedStateFiles(repo);
  assert.deepEqual(tracked, [`${WORKSPACE_STATE_DIR}/${PROJECT_STATE_FILE}`]);

  const { state } = readProjectState(repo);
  assert.deepEqual(resolveProjectTrackers({ state, trackedFiles: tracked }), {
    setup: "pending",
    trackers: [],
    trackerSource: "refused",
    backlog: "local",
    backlogTracker: null,
  });
});

test("listTrackedStateFiles returns [] without a .git entry and null when git fails in a repository", (t) => {
  const base = mkTemp("ignis-project-git-state-");
  t.after(() => removeTree(base));

  const repo = path.join(base, "repo");
  initGitRepo(repo, { files: { "README.md": "hello\n" } });
  assert.deepEqual(listTrackedStateFiles(repo), []);

  const plain = path.join(base, "plain");
  fs.mkdirSync(plain);
  const plainTracked = listTrackedStateFiles(plain);
  assert.deepEqual(plainTracked, []);
  assert.equal(resolveProjectTrackers({ state: sampleState(), trackedFiles: plainTracked }).trackerSource, "project");

  const broken = path.join(base, "broken");
  fs.mkdirSync(broken);
  fs.writeFileSync(path.join(broken, ".git"), "gitdir: ./missing\n");
  const brokenTracked = listTrackedStateFiles(broken);
  assert.equal(brokenTracked, null);
  assert.deepEqual(
    resolveProjectTrackers({
      state: sampleState(),
      globalTrackers: [{ kind: "linear", mcpServer: "linear-mcp" }],
      trackedFiles: brokenTracked,
    }),
    {
      setup: "pending",
      trackers: [],
      trackerSource: "refused",
      backlog: "local",
      backlogTracker: null,
    }
  );
});

test("listTrackedStateFiles catches case-variant .IGNIS-SWARM tracked files", (t) => {
  const base = mkTemp("ignis-project-icase-");
  t.after(() => removeTree(base));

  const repo = path.join(base, "repo");
  initGitRepo(repo, { files: { "README.md": "hello\n" } });
  const variantDir = path.join(repo, ".IGNIS-SWARM");
  fs.mkdirSync(variantDir, { recursive: true });
  fs.writeFileSync(path.join(variantDir, PROJECT_STATE_FILE), `${JSON.stringify(sampleState(), null, 2)}\n`);
  runGit(repo, ["add", "-f", ".IGNIS-SWARM/project.json"]);
  runGit(repo, ["commit", "-m", "track case-variant project state"]);

  const tracked = listTrackedStateFiles(repo);
  assert.equal(tracked.length, 1);
  assert.equal(tracked[0].toLowerCase(), ".ignis-swarm/project.json");
  assert.deepEqual(resolveProjectTrackers({ state: sampleState(), trackedFiles: tracked }), {
    setup: "pending",
    trackers: [],
    trackerSource: "refused",
    backlog: "local",
    backlogTracker: null,
  });
});

test("listTrackedStateFiles refuses when GIT_LITERAL_PATHSPECS disables the case-insensitive pathspec", (t) => {
  const base = mkTemp("ignis-project-literal-pathspecs-");
  t.after(() => removeTree(base));

  const repo = path.join(base, "repo");
  initGitRepo(repo, { files: { "README.md": "hello\n" } });
  const variantDir = path.join(repo, ".IGNIS-SWARM");
  fs.mkdirSync(variantDir, { recursive: true });
  fs.writeFileSync(path.join(variantDir, PROJECT_STATE_FILE), `${JSON.stringify(sampleState(), null, 2)}\n`);
  runGit(repo, ["add", "-f", ".IGNIS-SWARM/project.json"]);
  runGit(repo, ["commit", "-m", "track case-variant project state"]);

  const tracked = withEnv("GIT_LITERAL_PATHSPECS", "1", () => listTrackedStateFiles(repo));
  assert.ok(
    tracked === null || (Array.isArray(tracked) && tracked.length > 0),
    `expected null or a non-empty list, got ${JSON.stringify(tracked)}`
  );
  assert.deepEqual(resolveProjectTrackers({ state: sampleState(), trackedFiles: tracked }), {
    setup: "pending",
    trackers: [],
    trackerSource: "refused",
    backlog: "local",
    backlogTracker: null,
  });
});

test("listTrackedStateFiles ignores an inherited GIT_INDEX_FILE", (t) => {
  const base = mkTemp("ignis-project-index-file-");
  t.after(() => removeTree(base));

  const repo = path.join(base, "repo");
  initGitRepo(repo, { files: { "README.md": "hello\n" } });
  const stateDir = path.join(repo, WORKSPACE_STATE_DIR);
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, ".gitignore"), "*\n");
  fs.writeFileSync(projectStatePath(repo), `${JSON.stringify(sampleState(), null, 2)}\n`);
  runGit(repo, ["add", "-f", `${WORKSPACE_STATE_DIR}/${PROJECT_STATE_FILE}`]);
  runGit(repo, ["commit", "-m", "track project state"]);

  const emptyIndex = path.join(base, "empty-index");
  fs.writeFileSync(emptyIndex, "");
  const tracked = withEnv("GIT_INDEX_FILE", emptyIndex, () => listTrackedStateFiles(repo));

  assert.ok(Array.isArray(tracked), `expected a list, got ${JSON.stringify(tracked)}`);
  assert.equal(tracked.length, 1);
  assert.equal(tracked[0].toLowerCase(), ".ignis-swarm/project.json");
});

test("listTrackedStateFiles keeps entries when git overflows the output buffer", (t) => {
  const base = mkTemp("ignis-project-enobufs-");
  t.after(() => removeTree(base));

  const repo = path.join(base, "repo");
  initGitRepo(repo, { files: { "README.md": "hello\n" } });

  const blob = spawnSync("git", ["hash-object", "-w", "--stdin"], {
    cwd: repo,
    input: "overflow\n",
    encoding: "utf8",
    windowsHide: true,
  });
  assert.equal(blob.status, 0, blob.stderr);
  const sha = blob.stdout.trim();

  const lines = Array.from(
    { length: 6000 },
    (_, index) => `100644 ${sha}\t.ignis-swarm/${"x".repeat(240)}-${index}\n`
  ).join("");
  const staged = spawnSync("git", ["update-index", "--add", "--index-info"], {
    cwd: repo,
    input: lines,
    encoding: "utf8",
    timeout: 120_000,
    windowsHide: true,
  });
  assert.equal(staged.status, 0, staged.stderr);

  const outputBytes = lines
    .split("\n")
    .filter(Boolean)
    .reduce((total, line) => total + Buffer.byteLength(line.slice(line.indexOf("\t") + 1)) + 1, 0);
  assert.ok(outputBytes > 1024 * 1024, `expected more than 1 MB of tracked paths, got ${outputBytes} bytes`);

  const tracked = listTrackedStateFiles(repo);
  assert.ok(Array.isArray(tracked), "expected tracked entries, got null");
  assert.ok(tracked.length > 0, "expected the partial git output to be kept");
  assert.ok(tracked.every((entry) => entry.toLowerCase().startsWith(".ignis-swarm/")));
});

test("resolveProjectTrackers falls back to global trackers for a missing or skipped project state", (t) => {
  const dir = mkTemp("ignis-project-fallback-");
  t.after(() => removeTree(dir));
  const globalTrackers = [
    { kind: "linear", mcpServer: "linear-mcp" },
    { kind: "none", mcpServer: null },
    { kind: "github", mcpServer: null },
  ];
  const expectedTrackers = [
    { kind: "linear", mcpServer: "linear-mcp", ref: null },
    { kind: "github", mcpServer: null, ref: null },
  ];

  const missing = resolveProjectTrackers({
    state: readProjectState(dir).state,
    globalTrackers,
    trackedFiles: [],
  });
  assert.deepEqual(missing, {
    setup: "pending",
    trackers: expectedTrackers,
    trackerSource: "global",
    backlog: "local",
    backlogTracker: null,
  });

  const skipped = resolveProjectTrackers({
    state: sampleState({ setup: "skipped", trackers: [], backlog: "local" }),
    globalTrackers,
    trackedFiles: [],
  });
  assert.deepEqual(skipped, {
    setup: "skipped",
    trackers: expectedTrackers,
    trackerSource: "global",
    backlog: "local",
    backlogTracker: null,
  });

  assert.deepEqual(resolveProjectTrackers({ state: null, globalTrackers: [], trackedFiles: [] }), {
    setup: "pending",
    trackers: [],
    trackerSource: "none",
    backlog: "local",
    backlogTracker: null,
  });
});

test("resolveProjectTrackers uses project trackers and resolves the backlog tracker", () => {
  const trackers = [
    { kind: "gitlab", mcpServer: "gl", ref: "group/project" },
    { kind: "other", mcpServer: null, ref: null },
  ];
  const globalTrackers = [{ kind: "linear", mcpServer: "linear-mcp" }];

  const done = sampleState({ trackers, backlog: "tracker" });
  assert.deepEqual(resolveProjectTrackers({ state: done, globalTrackers, trackedFiles: [] }), {
    setup: "done",
    trackers,
    trackerSource: "project",
    backlog: "tracker",
    backlogTracker: trackers[0],
  });

  const local = sampleState({ trackers, backlog: "local" });
  assert.deepEqual(resolveProjectTrackers({ state: local, globalTrackers, trackedFiles: [] }), {
    setup: "done",
    trackers,
    trackerSource: "project",
    backlog: "local",
    backlogTracker: null,
  });

  const empty = sampleState({ trackers: [], backlog: "local" });
  assert.deepEqual(resolveProjectTrackers({ state: empty, globalTrackers, trackedFiles: [] }), {
    setup: "done",
    trackers: [],
    trackerSource: "none",
    backlog: "local",
    backlogTracker: null,
  });
});

test("resolveProjectTrackers refuses a project with tracked state files and never falls back to global", () => {
  const state = sampleState();
  const refused = {
    setup: "pending",
    trackers: [],
    trackerSource: "refused",
    backlog: "local",
    backlogTracker: null,
  };
  const globalTrackers = [{ kind: "linear", mcpServer: "linear-mcp" }];

  assert.deepEqual(
    resolveProjectTrackers({ state, globalTrackers, trackedFiles: [".ignis-swarm/project.json"] }),
    refused
  );
  assert.deepEqual(
    resolveProjectTrackers({ state: null, globalTrackers, trackedFiles: [".ignis-swarm/project.json"] }),
    refused
  );
  assert.deepEqual(resolveProjectTrackers({ state, globalTrackers, trackedFiles: null }), refused);
});

test("validateProjectState refuses fingerprint.files paths deeper than 3 segments", () => {
  const deep = sampleState({
    fingerprint: {
      recordedAt: "2026-11-30T12:00:00.000Z",
      files: { "a/b/c/package.json": "a".repeat(64) },
    },
  });
  assert.throws(
    () => validateProjectState(deep),
    /fingerprint\.files\["a\/b\/c\/package\.json"\].*3 path segments/
  );
});
