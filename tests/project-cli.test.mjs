import test from "node:test";
import assert from "node:assert/strict";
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
