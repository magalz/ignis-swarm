import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  LOCAL_BRIEF_PATH,
  MAX_BRIEF_BYTES,
  SHARED_BRIEF_PATH,
} from "../scripts/lib/project-brief.mjs";
import {
  initGitRepo,
  isolatedEnv,
  runGit,
  runNode,
  writeOnboardingState,
} from "./helpers.mjs";

const CLI_ENTRY = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "scripts",
  "ignis-project.mjs"
);
const ISO_STAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

const VALID_BRIEF = [
  "---",
  "trigger: always_on",
  "description: Project facts for this repository, kept by ignis-swarm. Commands, conventions and constraints that are hard to discover.",
  "---",
  "",
  "# Project conventions",
  "",
  "Run the tests with node --test.",
  "",
].join("\n");

function withIso(fn) {
  const iso = isolatedEnv();
  try {
    fn(iso);
  } finally {
    iso.cleanup();
  }
}

function cli(iso, args, opts = {}) {
  return runNode(CLI_ENTRY, args, { env: iso.env, ...opts });
}

function cliJson(iso, args, opts) {
  const res = cli(iso, args, opts);
  assert.equal(res.status, 0, res.stderr);
  return JSON.parse(res.stdout);
}

function makeRepo(iso, name, files = {}) {
  return initGitRepo(path.join(iso.dirs.root, name), { env: iso.env, files });
}

function makeStackRepo(iso, name = "repo") {
  return makeRepo(iso, name, {
    "package.json": `${JSON.stringify({ name: "fixture", scripts: { test: "node --test", build: "tsc -p ." } }, null, 2)}\n`,
    "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
    ".github/workflows/ci.yml": "name: ci\non: push\njobs: {}\n",
    "src/a.ts": "export const a = 1;\n",
    "src/b.ts": "export const b = 2;\n",
  });
}

const SAVE_STATE = {
  setup: "done",
  trackers: [{ kind: "github", mcpServer: null, ref: "o/r" }],
  backlog: "tracker",
};

const TRACKED_STATE = {
  version: 1,
  setup: "done",
  updatedAt: "2026-01-01T00:00:00.000Z",
  brief: null,
  fingerprint: null,
  trackers: [],
  backlog: "local",
};

function writeJsonFile(iso, value, name) {
  const file = path.join(iso.dirs.root, name);
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
  return file;
}

function statePath(repo) {
  return path.join(repo, ".ignis-swarm", "project.json");
}

function readState(repo) {
  return JSON.parse(fs.readFileSync(statePath(repo), "utf8"));
}

function stateWithoutStamp(repo) {
  const { updatedAt, ...rest } = readState(repo);
  assert.match(updatedAt, ISO_STAMP);
  return rest;
}

function writeBriefFile(iso, text, name = "brief.md") {
  const file = path.join(iso.dirs.root, name);
  fs.writeFileSync(file, text);
  return file;
}

function githubToken() {
  return ["ghp", "_", "A".repeat(24)].join("");
}

function privateKeyHeader() {
  return ["-----BEGIN", "RSA PRIVATE KEY", "-----"].join(" ");
}

function briefWithBody(body) {
  return ["---", "trigger: always_on", "description: Test brief", "---", "", body, ""].join("\n");
}

function briefWithDescription(description) {
  return ["---", "trigger: always_on", `description: ${description}`, "---", "", "# Body", ""].join("\n");
}

function tryDirectoryLink(target, linkPath) {
  const types = process.platform === "win32" ? ["junction", "dir"] : ["dir"];
  for (const type of types) {
    try {
      fs.symlinkSync(target, linkPath, type);
      return true;
    } catch (err) {
      if (err?.code === "EPERM" || err?.code === "EACCES" || err?.code === "UNKNOWN") continue;
      throw err;
    }
  }
  return false;
}

test("write-brief writes the shared brief, records the fingerprint and status reports it", () => {
  withIso((iso) => {
    const repo = makeRepo(iso, "repo", { "package.json": '{"name":"fixture"}\n' });
    const file = writeBriefFile(iso, VALID_BRIEF);

    const written = cliJson(iso, [
      "write-brief",
      "--file",
      file,
      "--location",
      "shared",
      "--cwd",
      repo,
      "--json",
    ]);
    assert.equal(written.root, path.resolve(repo));
    assert.equal(written.location, "shared");
    assert.equal(written.path, SHARED_BRIEF_PATH);
    assert.ok(Array.isArray(written.fingerprintFiles), JSON.stringify(written.fingerprintFiles));
    assert.ok(written.fingerprintFiles.includes("package.json"), JSON.stringify(written.fingerprintFiles));

    assert.equal(
      fs.readFileSync(path.join(repo, SHARED_BRIEF_PATH), "utf8"),
      VALID_BRIEF
    );
    const state = JSON.parse(
      fs.readFileSync(path.join(repo, ".ignis-swarm", "project.json"), "utf8")
    );
    assert.equal(state.setup, "done");
    assert.deepEqual(state.brief, { location: "shared" });
    assert.match(state.fingerprint.recordedAt, ISO_STAMP);
    assert.ok(Object.hasOwn(state.fingerprint.files, "package.json"));

    const status = cliJson(iso, ["status", "--cwd", repo, "--json"]);
    assert.equal(status.root, path.resolve(repo));
    assert.equal(status.setup, "done");
    assert.deepEqual(status.stale, { changed: 0, added: 0, removed: 0, files: [] });
    assert.deepEqual(status.brief, {
      location: "shared",
      path: SHARED_BRIEF_PATH,
      exists: true,
      tracked: false,
    });

    runGit(repo, ["add", SHARED_BRIEF_PATH], { env: iso.env });
    runGit(repo, ["commit", "-m", "add project brief"], { env: iso.env });
    const tracked = cliJson(iso, ["status", "--cwd", repo, "--json"]);
    assert.equal(tracked.brief.tracked, true);
    assert.equal(tracked.brief.exists, true);
  });
});

test("write-brief refuses an invalid brief and writes nothing", () => {
  withIso((iso) => {
    const token = githubToken();
    const header = privateKeyHeader();
    const cases = [
      {
        name: "missing frontmatter",
        text: "# Project conventions\n",
        pattern: /frontmatter/i,
      },
      {
        name: "wrong trigger",
        text: briefWithBody("").replace("trigger: always_on", "trigger: model_decision"),
        pattern: /trigger|always_on/i,
      },
      {
        name: "too large",
        text: briefWithBody("x".repeat(MAX_BRIEF_BYTES)),
        pattern: /8192|size|large/i,
      },
      {
        name: "github token",
        text: briefWithBody(`token: ${token}`),
        pattern: /github|token/i,
        secret: token,
      },
      {
        name: "private key header",
        text: briefWithBody(header),
        pattern: /private key|certificate|begin/i,
        secret: header,
      },
      {
        name: "unquoted description with a colon",
        text: briefWithDescription("Facts: commands"),
        pattern: /frontmatter|quote/i,
        forbidden: "Facts: commands",
      },
      {
        name: "trigger without a space",
        text: ["---", "trigger:always_on", "description: Test brief", "---", "", "# Body", ""].join("\n"),
        pattern: /frontmatter|quote|duplicate/i,
      },
      {
        name: "duplicate trigger",
        text: ["---", "trigger: always_on", "trigger: always_on", "description: Test brief", "---", "", "# Body", ""].join("\n"),
        pattern: /frontmatter|quote|duplicate/i,
      },
      {
        name: "unquoted description ending with a colon",
        text: briefWithDescription("Facts:"),
        pattern: /frontmatter|quote/i,
      },
      {
        name: "unquoted description starting with a flow indicator",
        text: briefWithDescription("[a"),
        pattern: /frontmatter|quote/i,
      },
      {
        name: "unquoted description with a tab before a comment",
        text: briefWithDescription("Facts\t#1"),
        pattern: /frontmatter|quote/i,
      },
      {
        name: "unquoted description starting with a YAML sequence indicator",
        text: briefWithDescription("- x"),
        pattern: /quote the value/,
      },
      {
        name: "unquoted description starting with a YAML mapping key indicator",
        text: briefWithDescription("? x"),
        pattern: /quote the value/,
      },
      {
        name: "unquoted description starting with a comma",
        text: briefWithDescription(",x"),
        pattern: /quote the value/,
      },
      {
        name: "unquoted description that is a bare dash",
        text: briefWithDescription("-"),
        pattern: /quote the value/,
      },
      {
        name: "unquoted description that is a bare question mark",
        text: briefWithDescription("?"),
        pattern: /quote the value/,
      },
    ];

    for (const [index, entry] of cases.entries()) {
      const repo = path.join(iso.dirs.root, `invalid-${index}`);
      fs.mkdirSync(repo, { recursive: true });
      const file = writeBriefFile(iso, entry.text, `invalid-${index}.md`);

      const res = cli(iso, [
        "write-brief",
        "--file",
        file,
        "--location",
        "shared",
        "--cwd",
        repo,
      ]);
      assert.equal(res.status, 1, `${entry.name}: ${res.stderr}`);
      assert.match(res.stderr, entry.pattern, entry.name);
      if (entry.secret) {
        assert.equal(res.stderr.includes(entry.secret), false, entry.name);
      }
      if (entry.forbidden) {
        assert.equal(res.stderr.includes(entry.forbidden), false, entry.name);
      }
      assert.equal(fs.existsSync(path.join(repo, SHARED_BRIEF_PATH)), false, entry.name);
      assert.equal(fs.existsSync(path.join(repo, ".ignis-swarm", "project.json")), false, entry.name);
    }
  });
});

test("write-brief accepts a quoted description containing a colon", () => {
  withIso((iso) => {
    const repo = makeRepo(iso, "repo", { "package.json": '{"name":"fixture"}\n' });
    const text = briefWithDescription('"Facts: commands"');
    const file = writeBriefFile(iso, text, "quoted-brief.md");

    const res = cli(iso, ["write-brief", "--file", file, "--location", "shared", "--cwd", repo]);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(fs.readFileSync(path.join(repo, SHARED_BRIEF_PATH), "utf8"), text);
  });
});

test("write-brief accepts quoted YAML indicator descriptions and safe unquoted scalars", () => {
  withIso((iso) => {
    const repo = makeRepo(iso, "repo", { "package.json": '{"name":"fixture"}\n' });
    const accepted = [
      ["quoted-dash", '"- x"'],
      ["quoted-question", "'? x'"],
      ["quoted-comma", '",x"'],
      ["unquoted-leading-dash-word", "-foo"],
      ["unquoted-inner-dash", "a-b"],
    ];
    for (const [label, description] of accepted) {
      const text = briefWithDescription(description);
      const file = writeBriefFile(iso, text, `${label}.md`);
      const res = cli(iso, ["write-brief", "--file", file, "--location", "shared", "--cwd", repo]);
      assert.equal(res.status, 0, `${label}: ${res.stderr}`);
      assert.equal(fs.readFileSync(path.join(repo, SHARED_BRIEF_PATH), "utf8"), text, label);
    }
  });
});

test("write-brief writes no brief when the project state is invalid", () => {
  withIso((iso) => {
    const repo = makeRepo(iso, "repo", { "package.json": '{"name":"fixture"}\n' });
    const stateDir = path.join(repo, ".ignis-swarm");
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(path.join(stateDir, "project.json"), "{bad");
    const file = writeBriefFile(iso, VALID_BRIEF, "state-brief.md");

    const res = cli(iso, ["write-brief", "--file", file, "--location", "shared", "--cwd", repo]);
    assert.equal(res.status, 1, res.stderr);
    assert.equal(fs.existsSync(path.join(repo, ".agents")), false);
    assert.equal(fs.readFileSync(path.join(stateDir, "project.json"), "utf8"), "{bad");
  });
});

test("write-brief strips a leading BOM from the written brief", () => {
  withIso((iso) => {
    const repo = makeRepo(iso, "repo", { "package.json": '{"name":"fixture"}\n' });
    const file = writeBriefFile(iso, `\uFEFF${VALID_BRIEF}`, "bom-brief.md");

    const res = cli(iso, ["write-brief", "--file", file, "--location", "shared", "--cwd", repo]);
    assert.equal(res.status, 0, res.stderr);
    const bytes = fs.readFileSync(path.join(repo, SHARED_BRIEF_PATH));
    assert.equal(bytes.subarray(0, 3).toString("utf8"), "---");
    assert.equal(bytes[0], 0x2d);
  });
});

test("status reports a brief behind a linked folder as not existing", (t) => {
  withIso((iso) => {
    const repo = makeRepo(iso, "repo", { "package.json": '{"name":"fixture"}\n' });
    const outside = path.join(iso.dirs.root, "outside-agents");
    fs.mkdirSync(path.join(outside, "rules"), { recursive: true });
    fs.writeFileSync(path.join(outside, "rules", "ignis-project.md"), VALID_BRIEF);
    if (!tryDirectoryLink(outside, path.join(repo, ".agents"))) {
      t.skip("the platform refused to create a directory link");
      return;
    }

    const status = cliJson(iso, ["status", "--cwd", repo, "--json"]);
    assert.equal(status.brief.path, SHARED_BRIEF_PATH);
    assert.equal(status.brief.exists, false);
  });
});

test("write-brief --location local writes under .ignis-swarm and leaves .agents absent", () => {
  withIso((iso) => {
    const repo = makeRepo(iso, "repo");
    const file = writeBriefFile(iso, VALID_BRIEF);

    const res = cli(iso, [
      "write-brief",
      "--file",
      file,
      "--location",
      "local",
      "--cwd",
      repo,
    ]);
    assert.equal(res.status, 0, res.stderr);
    assert.ok(res.stdout.includes(LOCAL_BRIEF_PATH), res.stdout);
    assert.equal(fs.readFileSync(path.join(repo, LOCAL_BRIEF_PATH), "utf8"), VALID_BRIEF);
    assert.equal(fs.existsSync(path.join(repo, ".agents")), false);

    const status = cliJson(iso, ["status", "--cwd", repo, "--json"]);
    assert.equal(status.brief.location, "local");
    assert.equal(status.brief.path, LOCAL_BRIEF_PATH);
    assert.equal(status.brief.exists, true);
  });
});

test("status reports a changed key file until mark-fresh records it again", () => {
  withIso((iso) => {
    const repo = makeRepo(iso, "repo", { "package.json": '{"name":"fixture"}\n' });
    const file = writeBriefFile(iso, VALID_BRIEF);
    cliJson(iso, [
      "write-brief",
      "--file",
      file,
      "--location",
      "shared",
      "--cwd",
      repo,
      "--json",
    ]);

    fs.writeFileSync(path.join(repo, "package.json"), '{"name":"edited"}\n');
    const stale = cliJson(iso, ["status", "--cwd", repo, "--json"]);
    assert.equal(stale.stale.changed, 1);
    assert.equal(stale.stale.added, 0);
    assert.equal(stale.stale.removed, 0);
    assert.deepEqual(stale.stale.files, ["package.json"]);

    const fresh = cli(iso, ["mark-fresh", "--cwd", repo]);
    assert.equal(fresh.status, 0, fresh.stderr);

    const after = cliJson(iso, ["status", "--cwd", repo, "--json"]);
    assert.deepEqual(after.stale, { changed: 0, added: 0, removed: 0, files: [] });
  });
});

test("status uses the global tracker and mark-fresh needs an existing project state", () => {
  withIso((iso) => {
    const repo = makeRepo(iso, "repo", { "README.md": "hello\n" });
    writeOnboardingState(iso.dirs.brokerData, {
      trackers: [{ kind: "github", mcpServer: "gh" }],
    });

    const status = cliJson(iso, ["status", "--cwd", repo, "--json"]);
    assert.equal(status.root, path.resolve(repo));
    assert.equal(status.setup, "pending");
    assert.deepEqual(status.brief, {
      location: null,
      path: SHARED_BRIEF_PATH,
      exists: false,
      tracked: false,
    });
    assert.equal(status.stale, null);
    assert.equal(status.trackerSource, "global");
    assert.deepEqual(status.trackers, [{ kind: "github", mcpServer: "gh", ref: null }]);

    const failed = cli(iso, ["mark-fresh", "--cwd", repo]);
    assert.equal(failed.status, 1);
    assert.match(failed.stderr, /project setup has not run here; use write-brief first/);
    assert.equal(fs.existsSync(path.join(repo, ".ignis-swarm", "project.json")), false);
  });
});

test("detect reports the stack of the T2 fixture repository", () => {
  withIso((iso) => {
    const repo = makeStackRepo(iso);
    const detected = cliJson(iso, ["detect", "--cwd", repo, "--json"]);
    assert.deepEqual(detected.languages[0], { name: "TypeScript", files: 2 });
    assert.ok(detected.packageManagers.includes("pnpm"), JSON.stringify(detected.packageManagers));
    assert.ok(detected.ciFiles.includes(".github/workflows/ci.yml"), JSON.stringify(detected.ciFiles));
    assert.deepEqual(detected.packageScripts, ["test", "build"]);
  });
});

test("save --file stores the tracker and backlog choices", () => {
  withIso((iso) => {
    const repo = makeRepo(iso, "repo", { "package.json": '{"name":"fixture"}\n' });
    const file = writeJsonFile(iso, SAVE_STATE, "save-state.json");

    const res = cli(iso, ["save", "--file", file, "--cwd", repo]);
    assert.equal(res.status, 0, res.stderr);
    const state = readState(repo);
    assert.equal(state.setup, "done");
    assert.deepEqual(state.trackers, SAVE_STATE.trackers);
    assert.equal(state.backlog, "tracker");

    const status = cliJson(iso, ["status", "--cwd", repo, "--json"]);
    assert.equal(status.trackerSource, "project");
    assert.equal(status.backlog.destination, "tracker");
  });
});

test("save refuses bad input and writes nothing", () => {
  withIso((iso) => {
    const repo = makeRepo(iso, "repo", { "package.json": '{"name":"fixture"}\n' });
    const marker = ["marker", "value"].join("-");
    const syntaxError = path.join(iso.dirs.root, "syntax-error.json");
    fs.writeFileSync(syntaxError, `{\n  "setup": "done",\n  ${marker}\n}\n`);

    const broken = cli(iso, ["save", "--file", syntaxError, "--cwd", repo]);
    assert.equal(broken.status, 1, broken.stderr);
    assert.match(broken.stderr, /invalid JSON at line \d+, column \d+/);
    assert.equal(broken.stderr.includes(marker), false, broken.stderr);
    assert.equal(fs.existsSync(statePath(repo)), false);

    const good = writeJsonFile(iso, SAVE_STATE, "good-save.json");
    const saved = cli(iso, ["save", "--file", good, "--cwd", repo]);
    assert.equal(saved.status, 0, saved.stderr);
    const before = fs.readFileSync(statePath(repo));

    const fingerprintFile = writeJsonFile(iso, { ...SAVE_STATE, fingerprint: null }, "fingerprint-save.json");
    const fingerprint = cli(iso, ["save", "--file", fingerprintFile, "--cwd", repo]);
    assert.equal(fingerprint.status, 1, fingerprint.stderr);
    assert.match(fingerprint.stderr, /save accepts only setup, brief, trackers and backlog/);
    assert.deepEqual(fs.readFileSync(statePath(repo)), before);

    const both = cli(iso, ["save", "--file", good, "--stdin", "--cwd", repo], { input: "{}" });
    assert.equal(both.status, 1, both.stderr);
    assert.match(both.stderr, /save takes exactly one of --file and --stdin/);
    assert.deepEqual(fs.readFileSync(statePath(repo)), before);
  });
});

test("skip records a skipped project setup", () => {
  withIso((iso) => {
    const repo = makeRepo(iso, "repo", { "package.json": '{"name":"fixture"}\n' });

    const res = cli(iso, ["skip", "--cwd", repo]);
    assert.equal(res.status, 0, res.stderr);

    const status = cliJson(iso, ["status", "--cwd", repo, "--json"]);
    assert.equal(status.setup, "skipped");
  });
});

test("backlog add, list and close keep the open count", () => {
  withIso((iso) => {
    const repo = makeRepo(iso, "repo", { "package.json": '{"name":"fixture"}\n' });

    const first = cli(iso, ["backlog", "add", "--title", "Defer the parser", "--source", "plan", "--cwd", repo]);
    assert.equal(first.status, 0, first.stderr);
    assert.equal(first.stdout.trim(), "B-1");

    const second = cli(iso, ["backlog", "add", "--title", "Split the loader", "--source", "review", "--cwd", repo]);
    assert.equal(second.status, 0, second.stderr);
    assert.equal(second.stdout.trim(), "B-2");

    const listed = cliJson(iso, ["backlog", "list", "--cwd", repo, "--json"]);
    assert.equal(listed.length, 2);
    assert.deepEqual(listed.map((item) => item.id), ["B-1", "B-2"]);

    const text = cli(iso, ["status", "--cwd", repo]);
    assert.equal(text.status, 0, text.stderr);
    assert.match(text.stdout, /^backlog: local \(2 open\)$/m);

    const status = cliJson(iso, ["status", "--cwd", repo, "--json"]);
    assert.equal(status.backlog.open, 2);

    const closed = cli(iso, ["backlog", "close", "B-1", "--reason", "done", "--cwd", repo]);
    assert.equal(closed.status, 0, closed.stderr);
    assert.equal(closed.stdout.trim(), "B-1 closed as done");

    const after = cliJson(iso, ["status", "--cwd", repo, "--json"]);
    assert.equal(after.backlog.open, 1);

    const moved = cli(iso, ["backlog", "close", "B-2", "--reason", "moved", "--cwd", repo]);
    assert.equal(moved.status, 1, moved.stderr);
    assert.match(moved.stderr, /ref is required/);
  });
});

test("project state writers refuse a repository that tracks state or where git fails", () => {
  withIso((iso) => {
    const repo = makeRepo(iso, "repo", { "package.json": '{"name":"fixture"}\n' });
    const seeded = cli(iso, ["backlog", "add", "--title", "Deferred work", "--source", "user", "--cwd", repo]);
    assert.equal(seeded.status, 0, seeded.stderr);
    assert.equal(seeded.stdout.trim(), "B-1");

    const stateDir = path.join(repo, ".ignis-swarm");
    fs.writeFileSync(statePath(repo), `${JSON.stringify(TRACKED_STATE, null, 2)}\n`);
    runGit(repo, ["add", "-f", ".ignis-swarm/project.json"], { env: iso.env });
    runGit(repo, ["commit", "-m", "track project state"], { env: iso.env });
    const before = fs.readFileSync(statePath(repo));
    const backlogFile = path.join(stateDir, "backlog.json");
    const backlogBefore = fs.readFileSync(backlogFile);
    const trackedPattern =
      /git tracks files under \.ignis-swarm\/ \(or git failed\); project state is ignored and nothing was written/;

    const file = writeJsonFile(iso, SAVE_STATE, "tracked-save.json");
    const saved = cli(iso, ["save", "--file", file, "--cwd", repo]);
    assert.equal(saved.status, 1, saved.stderr);
    assert.match(saved.stderr, trackedPattern);
    assert.deepEqual(fs.readFileSync(statePath(repo)), before);

    const added = cli(iso, ["backlog", "add", "--title", "Another item", "--source", "user", "--cwd", repo]);
    assert.equal(added.status, 1, added.stderr);
    assert.match(added.stderr, trackedPattern);
    assert.deepEqual(fs.readFileSync(statePath(repo)), before);
    assert.deepEqual(fs.readFileSync(backlogFile), backlogBefore);

    const skipped = cli(iso, ["skip", "--cwd", repo]);
    assert.equal(skipped.status, 1, skipped.stderr);
    assert.match(skipped.stderr, trackedPattern);
    assert.deepEqual(fs.readFileSync(statePath(repo)), before);

    const closed = cli(iso, ["backlog", "close", "B-1", "--reason", "done", "--cwd", repo]);
    assert.equal(closed.status, 1, closed.stderr);
    assert.match(closed.stderr, trackedPattern);
    assert.deepEqual(fs.readFileSync(statePath(repo)), before);
    assert.deepEqual(fs.readFileSync(backlogFile), backlogBefore);

    const fresh = cli(iso, ["mark-fresh", "--cwd", repo]);
    assert.equal(fresh.status, 1, fresh.stderr);
    assert.match(fresh.stderr, trackedPattern);
    assert.deepEqual(fs.readFileSync(statePath(repo)), before);

    const briefFile = writeBriefFile(iso, VALID_BRIEF, "tracked-brief.md");
    const brief = cli(iso, ["write-brief", "--file", briefFile, "--location", "shared", "--cwd", repo]);
    assert.equal(brief.status, 1, brief.stderr);
    assert.match(brief.stderr, trackedPattern);
    assert.deepEqual(fs.readFileSync(statePath(repo)), before);
    assert.equal(fs.existsSync(path.join(repo, ".agents")), false);

    fs.writeFileSync(statePath(repo), "{ not json");
    for (const args of [["mark-fresh"], ["write-brief", "--file", briefFile, "--location", "shared"]]) {
      const malformed = cli(iso, [...args, "--cwd", repo]);
      assert.equal(malformed.status, 1, malformed.stderr);
      assert.match(malformed.stderr, trackedPattern, args[0]);
    }
    fs.writeFileSync(statePath(repo), before);

    const gitFailed = path.join(iso.dirs.root, "git-failed");
    fs.mkdirSync(gitFailed, { recursive: true });
    const missingGitDir = path.join(iso.dirs.root, "missing-gitdir").replaceAll("\\", "/");
    fs.writeFileSync(path.join(gitFailed, ".git"), `gitdir: ${missingGitDir}\n`);
    const failed = cli(iso, ["save", "--file", file, "--cwd", gitFailed]);
    assert.equal(failed.status, 1, failed.stderr);
    assert.match(failed.stderr, trackedPattern);
    assert.equal(fs.existsSync(statePath(gitFailed)), false);
  });
});

for (const [label, text] of [
  ["well-formed", JSON.stringify(TRACKED_STATE)],
  ["malformed", "{ broken"],
]) {
  test(`status answers refused for a ${label} project.json that git tracks`, () => {
    withIso((iso) => {
      const repo = makeRepo(iso, "repo", { ".ignis-swarm/project.json": text });
      const status = cliJson(iso, ["status", "--cwd", repo, "--json"]);
      assert.deepEqual(status, {
        root: path.resolve(repo),
        setup: "pending",
        brief: null,
        stale: null,
        trackers: [],
        trackerSource: "refused",
        backlog: { destination: "local", tracker: null, open: null },
      });
    });
  });
}

test("status answers refused for a malformed project.json when git fails", () => {
  withIso((iso) => {
    const repo = path.join(iso.dirs.root, "git-failed");
    fs.mkdirSync(path.dirname(statePath(repo)), { recursive: true });
    fs.writeFileSync(path.join(repo, ".git"), "gitdir: missing-gitdir\n");
    fs.writeFileSync(statePath(repo), "{ broken");
    const status = cliJson(iso, ["status", "--cwd", repo, "--json"]);
    assert.equal(status.trackerSource, "refused");
    assert.equal(status.setup, "pending");
    assert.equal(status.brief, null);
    assert.equal(status.backlog.open, null);
  });
});

test("status fails on a malformed project.json that git does not track", () => {
  withIso((iso) => {
    const repo = makeRepo(iso, "repo", { "package.json": "{}" });
    fs.mkdirSync(path.dirname(statePath(repo)));
    fs.writeFileSync(statePath(repo), "{ broken");
    const res = cli(iso, ["status", "--cwd", repo, "--json"]);
    assert.equal(res.status, 1, res.stdout);
    assert.equal(res.stderr.trim(), `${statePath(repo)}: invalid JSON`);
  });
});

test("save --stdin stores the same state as --file", () => {
  withIso((iso) => {
    const fileRepo = makeRepo(iso, "file-repo", { "package.json": '{"name":"fixture"}\n' });
    const stdinRepo = makeRepo(iso, "stdin-repo", { "package.json": '{"name":"fixture"}\n' });

    const file = writeJsonFile(iso, SAVE_STATE, "stdin-save.json");
    const fromFile = cli(iso, ["save", "--file", file, "--cwd", fileRepo]);
    assert.equal(fromFile.status, 0, fromFile.stderr);

    const fromStdin = cli(iso, ["save", "--stdin", "--cwd", stdinRepo], {
      input: `${JSON.stringify(SAVE_STATE)}\n`,
    });
    assert.equal(fromStdin.status, 0, fromStdin.stderr);

    assert.deepEqual(stateWithoutStamp(stdinRepo), stateWithoutStamp(fileRepo));
  });
});

test("write-brief refuses a directory as its brief file", () => {
  withIso((iso) => {
    const repo = makeRepo(iso, "repo", { "package.json": '{"name":"fixture"}\n' });
    const dir = path.join(iso.dirs.root, "brief-dir");
    fs.mkdirSync(dir);

    const res = cli(iso, ["write-brief", "--file", dir, "--location", "shared", "--cwd", repo]);
    assert.equal(res.status, 1, res.stderr);
    assert.match(res.stderr, /cannot read .*not a regular file/);
    assert.equal(fs.existsSync(statePath(repo)), false);
  });
});

test("save --stdin refuses input over the 65536-byte cap", () => {
  withIso((iso) => {
    const repo = makeRepo(iso, "repo", { "package.json": '{"name":"fixture"}\n' });

    const res = cli(iso, ["save", "--stdin", "--cwd", repo], { input: "x".repeat(70000) });
    assert.equal(res.status, 1, res.stderr);
    assert.match(res.stderr, /exceeds 65536 bytes/);
    assert.equal(fs.existsSync(statePath(repo)), false);
  });
});

test("backlog list accepts only its own flags", () => {
  withIso((iso) => {
    const repo = makeRepo(iso, "repo", { "package.json": '{"name":"fixture"}\n' });

    const listed = cli(iso, ["backlog", "list", "--title", "x", "--cwd", repo]);
    assert.equal(listed.status, 1, listed.stderr);
    assert.match(listed.stderr, /Unknown flag: --title/);
  });
});

test("backlog close takes exactly one positional id", () => {
  withIso((iso) => {
    const repo = makeRepo(iso, "repo", { "package.json": '{"name":"fixture"}\n' });
    const seeded = cli(iso, ["backlog", "add", "--title", "Deferred work", "--source", "plan", "--cwd", repo]);
    assert.equal(seeded.status, 0, seeded.stderr);
    assert.equal(seeded.stdout.trim(), "B-1");

    const closed = cli(iso, ["backlog", "close", "B-1", "extra", "--reason", "dropped", "--cwd", repo]);
    assert.equal(closed.status, 1, closed.stderr);
    assert.match(closed.stderr, /usage: ignis-project backlog/);
  });
});

test("backlog add strips a leading BOM from the notes file", () => {
  withIso((iso) => {
    const repo = makeRepo(iso, "repo", { "package.json": '{"name":"fixture"}\n' });
    const notesPath = path.join(iso.dirs.root, "notes.txt");
    fs.writeFileSync(notesPath, `\uFEFFline one\nline two\n`);

    const inserted = cli(iso, [
      "backlog",
      "add",
      "--title",
      "Deferred work",
      "--source",
      "plan",
      "--notes-file",
      notesPath,
      "--cwd",
      repo,
    ]);
    assert.equal(inserted.status, 0, inserted.stderr);
    assert.equal(inserted.stdout.trim(), "B-1");

    const [item] = cliJson(iso, ["backlog", "list", "--cwd", repo, "--json"]);
    assert.equal(item.notes, "line one\nline two\n");
  });
});

test("backlog prototype subcommands fail with the backlog usage line", () => {
  withIso((iso) => {
    const repo = makeRepo(iso, "repo", { "package.json": '{"name":"fixture"}\n' });

    for (const subcommand of ["constructor", "__proto__"]) {
      const res = cli(iso, ["backlog", subcommand, "--cwd", repo]);
      assert.equal(res.status, 1, res.stderr);
      assert.match(res.stderr, /usage: ignis-project backlog add\|list\|close/, subcommand);
      assert.equal(res.stderr.includes("is not a function"), false, res.stderr);
    }
  });
});

test("a top-level prototype command fails without a TypeError", () => {
  withIso((iso) => {
    const repo = makeRepo(iso, "repo", { "package.json": '{"name":"fixture"}\n' });

    const res = cli(iso, ["constructor", "--cwd", repo]);
    assert.notEqual(res.status, 0, res.stderr);
    assert.equal(res.stderr.includes("is not a function"), false, res.stderr);
    assert.match(res.stderr, /unknown command: constructor/);
  });
});

test("save --file refuses a FIFO without blocking", (t) => {
  if (process.platform === "win32") {
    t.skip("FIFOs are POSIX-only");
    return;
  }
  withIso((iso) => {
    const repo = makeRepo(iso, "repo", { "package.json": '{"name":"fixture"}\n' });
    const fifo = path.join(iso.dirs.root, "save.fifo");
    const made = spawnSync("mkfifo", [fifo], { encoding: "utf8" });
    if (made.error || made.status !== 0) {
      t.skip("mkfifo is not available");
      return;
    }

    const res = cli(iso, ["save", "--file", fifo, "--cwd", repo], { timeoutMs: 10000 });
    assert.equal(res.timedOut, false, "save hung on the FIFO");
    assert.equal(res.status, 1, res.stderr);
    assert.match(res.stderr, /not a regular file/);
    assert.equal(fs.existsSync(statePath(repo)), false);
  });
});

test("write-brief refuses quoted frontmatter descriptions with unescaped internal quotes and accepts valid escapes", () => {
  withIso((iso) => {
    const repo = makeRepo(iso, "repo", { "package.json": '{"name":"fixture"}\n' });
    const badCases = [
      ["single-unescaped", "description: 'Don't break prod'"],
      ["double-unescaped", 'description: "Say "hi""'],
      ["double-dangling-backslash", 'description: "Ends with \\"'],
    ];
    for (const [label, descLine] of badCases) {
      const file = writeBriefFile(iso, `---\ntrigger: always_on\n${descLine}\n---\n# Project brief\n`, `${label}.md`);
      const res = cli(iso, ["write-brief", "--file", file, "--location", "shared", "--cwd", repo]);
      assert.equal(res.status, 1, `${label}: ${res.stdout}`);
      assert.match(res.stderr, /invalid (single|double)-quoted value/, label);
      assert.equal(fs.existsSync(path.join(repo, SHARED_BRIEF_PATH)), false, label);
    }

    const goodCases = [
      ["single-escaped", "description: 'It''s valid: ok'"],
      ["double-escaped", 'description: "Say \\"hi\\" and \\\\ path"'],
    ];
    for (const [label, descLine] of goodCases) {
      const file = writeBriefFile(iso, `---\ntrigger: always_on\n${descLine}\n---\n# Project brief\n`, `${label}.md`);
      const res = cli(iso, ["write-brief", "--file", file, "--location", "shared", "--cwd", repo]);
      assert.equal(res.status, 0, `${label}: ${res.stderr}`);
    }
  });
});

test("backlog list refuses when .ignis-swarm is tracked by git or when git fails", () => {
  withIso((iso) => {
    const repo = makeRepo(iso, "repo", { "package.json": '{"name":"fixture"}\n' });
    const seeded = cli(iso, ["backlog", "add", "--title", "Untrusted item", "--source", "plan", "--cwd", repo]);
    assert.equal(seeded.status, 0, seeded.stderr);
    runGit(repo, ["add", "-f", ".ignis-swarm/backlog.json"]);
    runGit(repo, ["commit", "-m", "track backlog"]);

    const listed = cli(iso, ["backlog", "list", "--cwd", repo]);
    assert.equal(listed.status, 1, listed.stdout);
    assert.match(listed.stderr, /git tracks files under \.ignis-swarm\/ \(or git failed\); project state is ignored/);
    assert.equal(listed.stdout.includes("Untrusted item"), false);

    const broken = path.join(iso.dirs.root, "broken-git");
    fs.mkdirSync(path.join(broken, ".ignis-swarm"), { recursive: true });
    fs.writeFileSync(path.join(broken, ".git"), "gitdir: /nonexistent\n");
    const failed = cli(iso, ["backlog", "list", "--cwd", broken]);
    assert.equal(failed.status, 1, failed.stdout);
    assert.match(failed.stderr, /git tracks files under \.ignis-swarm\/ \(or git failed\); project state is ignored/);
  });
});

test("backlog add and backlog list reject unexpected extra positional arguments", () => {
  withIso((iso) => {
    const repo = makeRepo(iso, "repo", { "package.json": '{"name":"fixture"}\n' });
    const added = cli(iso, ["backlog", "add", "extra", "--title", "Deferred", "--source", "plan", "--cwd", repo]);
    assert.equal(added.status, 1, added.stdout);
    assert.match(added.stderr, /usage: ignis-project backlog/);

    const listed = cli(iso, ["backlog", "list", "extra", "--cwd", repo]);
    assert.equal(listed.status, 1, listed.stdout);
    assert.match(listed.stderr, /usage: ignis-project backlog/);
  });
});
