import test from "node:test";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { gitToplevel, headSha } from "../scripts/lib/git-changes.mjs";
import {
  REVIEW_STATE_TTL_MS,
  SWARM_RESUME_MAX_AGE_MS,
  VALID_REVIEW_ROLES,
  canPersistSwarmHandoff,
  isSwarmResumeAllowed,
  normalizeWorkspaceKey,
  readReviewState,
  recordReviewState,
  reviewChainHash,
  reviewGateDecision,
  reviewStatePath,
} from "../scripts/broker/review-state.mjs";
import { initGitRepo, isolatedEnv, runGit } from "./helpers.mjs";

const MODULE_URL = new URL("../scripts/broker/review-state.mjs", import.meta.url).href;
const NOW = 1_700_000_000_000;
const DAY_MS = 24 * 60 * 60 * 1000;
const MODEL_CLAUDE = "claude-opus-5-5-medium";
const MODEL_GEMINI = "gemini-4-neon-high";
const DEFAULT_MODELS = [MODEL_CLAUDE, MODEL_GEMINI];
const HYBRID_STEPS = [
  { provider: "claude", model: "opus", effort: "medium" },
  { provider: "agy", model: MODEL_CLAUDE, effort: null },
  { provider: "codex", model: null, effort: null },
  { provider: "agy", model: MODEL_GEMINI, effort: null },
];
const PROVIDER_STEPS = [
  { provider: "commandcode", model: "deepseek/deepseek-v4.1-flash", effort: "max" },
  { provider: "agy", model: MODEL_CLAUDE, effort: null },
  { provider: "agy", model: MODEL_GEMINI, effort: null },
  { provider: "claude", model: "opus", effort: "medium" },
];

function setup(t) {
  const iso = isolatedEnv();
  t.after(() => iso.cleanup());
  const base = iso.dirs.root;
  const env = iso.env;
  const dataDir = path.join(base, "data");
  const stateDir = path.join(dataDir, "blind-review");
  const acceptanceDir = path.join(dataDir, "acceptance-review");
  const fixture = {
    base,
    env,
    dataDir,
    stateDir,
    acceptanceDir,
    repo: (name, options = {}) => initGitRepo(path.join(base, name), { env, ...options }),
    plain(name) {
      const dir = path.join(base, name);
      fs.mkdirSync(dir, { recursive: true });
      return dir;
    },
    record(dir, status, extra = {}) {
      const defaults = status === "swarm_handoff" ? { allowedSwarmModels: DEFAULT_MODELS } : {};
      return recordReviewState(dataDir, dir, {
        status,
        headSha: headSha(dir, { env }),
        nowMs: NOW,
        ...defaults,
        ...extra,
      });
    },
    gate: (dirs, extra = {}) =>
      reviewGateDecision(dataDir, dirs, { nowMs: NOW, env, requestedModel: MODEL_CLAUDE, ...extra }),
    keys: (roots) => roots.map(normalizeWorkspaceKey),
    rootOf: (dir) => gitToplevel(dir, { env }).root,
    stateFiles: (dir = stateDir) => (fs.existsSync(dir) ? fs.readdirSync(dir) : []),
  };
  return fixture;
}

function envWithoutGit(fixture) {
  const emptyBin = fixture.plain("empty-bin");
  const env = Object.fromEntries(Object.entries(fixture.env).filter(([key]) => key.toUpperCase() !== "PATH"));
  env.PATH = emptyBin;
  return env;
}

function fsError(code) {
  return Object.assign(new Error(`${code}: simulated`), { code });
}

function runWorker(source, args) {
  return new Promise((resolve, reject) => {
    const child = childProcess.spawn(process.execPath, ["--input-type=module", "-e", source, ...args], {
      stdio: ["ignore", "ignore", "pipe"],
      windowsHide: true,
    });
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stderr }));
  });
}

test("VALID_REVIEW_ROLES exports blind and acceptance and reviewStatePath maps per role", (t) => {
  const s = setup(t);
  const repo = s.repo("a");
  const key = normalizeWorkspaceKey(repo);
  const digest = crypto.createHash("sha256").update(key).digest("hex");

  assert.deepEqual([...VALID_REVIEW_ROLES], ["blind", "acceptance"]);
  assert.equal(reviewStatePath(s.dataDir, repo), path.join(s.dataDir, "blind-review", `${digest}.json`));
  assert.equal(reviewStatePath(s.dataDir, repo, "blind"), path.join(s.dataDir, "blind-review", `${digest}.json`));
  assert.equal(
    reviewStatePath(s.dataDir, repo, "acceptance"),
    path.join(s.dataDir, "acceptance-review", `${digest}.json`)
  );
  assert.throws(() => reviewStatePath(s.dataDir, repo, "other"), TypeError);
});

test("recording then reading round-trips the record from a per-workspace file under blind-review/", (t) => {
  const s = setup(t);
  const repo = s.repo("a");
  const sha = headSha(repo, { env: s.env });
  const record = recordReviewState(s.dataDir, repo, {
    status: "swarm_handoff",
    reason: "codex unavailable",
    headSha: sha,
    nowMs: NOW,
    allowedSwarmModels: DEFAULT_MODELS,
  });
  const key = normalizeWorkspaceKey(repo);
  assert.deepEqual(record, {
    version: 1,
    role: "blind",
    key,
    status: "swarm_handoff",
    reason: "codex unavailable",
    headSha: sha,
    timestampMs: NOW,
    allowedSwarmModels: DEFAULT_MODELS,
  });
  assert.deepEqual(readReviewState(s.dataDir, repo), record);

  const file = reviewStatePath(s.dataDir, repo);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), record);
  assert.deepEqual(s.stateFiles(), [path.basename(file)]);
});

test("role isolation keeps blind and acceptance review states separate", (t) => {
  const s = setup(t);
  const repo = s.repo("a");
  s.record(repo, "swarm_handoff", { role: "blind", allowedSwarmModels: DEFAULT_MODELS });

  assert.equal(s.gate([repo], { role: "blind", requestedModel: MODEL_CLAUDE }).allow, true);
  assert.equal(s.gate([repo], { role: "blind", requestedModel: MODEL_GEMINI }).allow, true);
  assert.equal(s.gate([repo], { role: "blind", requestedModel: "claude-sonnet-4-6" }).allow, false);
  assert.equal(s.gate([repo], { role: "acceptance", requestedModel: MODEL_CLAUDE }).allow, false);
  assert.equal(readReviewState(s.dataDir, repo, "acceptance"), null);

  s.record(repo, "swarm_handoff", { role: "acceptance", allowedSwarmModels: [MODEL_GEMINI] });
  assert.equal(s.gate([repo], { role: "acceptance", requestedModel: MODEL_GEMINI }).allow, true);
  assert.equal(s.gate([repo], { role: "acceptance", requestedModel: MODEL_CLAUDE }).allow, false);
  assert.equal(s.stateFiles(s.acceptanceDir).length, 1);
});

test("reason defaults to null and a later record replaces the earlier one", (t) => {
  const s = setup(t);
  const repo = s.repo("a");
  assert.equal(s.record(repo, "empty").reason, null);
  s.record(repo, "reviewed", { reason: "second pass", nowMs: NOW + 1 });
  assert.deepEqual(readReviewState(s.dataDir, repo), {
    version: 1,
    role: "blind",
    key: normalizeWorkspaceKey(repo),
    status: "reviewed",
    reason: "second pass",
    headSha: headSha(repo, { env: s.env }),
    timestampMs: NOW + 1,
    allowedSwarmModels: null,
  });
  assert.equal(s.stateFiles().length, 1);
});

test("state directory and file are private on POSIX", { skip: process.platform === "win32" }, (t) => {
  const s = setup(t);
  const repo = s.repo("a");
  s.record(repo, "swarm_handoff");
  assert.equal(fs.statSync(s.stateDir).mode & 0o777, 0o700);
  assert.equal(fs.statSync(reviewStatePath(s.dataDir, repo)).mode & 0o777, 0o600);
});

test("six processes recording different workspaces at once lose nothing and leave no temp files", async (t) => {
  const s = setup(t);
  const statuses = ["swarm_handoff", "reviewed", "empty", "blocked", "reviewed", "empty"];
  const repos = statuses.map((_, index) => s.repo(`w${index}`));
  const shas = repos.map((repo) => headSha(repo, { env: s.env }));
  const startAt = Date.now() + 1500;
  const source = `
    import { recordReviewState } from ${JSON.stringify(MODULE_URL)};
    const [dataDir, root, status, sha, startAt] = process.argv.slice(1);
    while (Date.now() < Number(startAt)) {}
    const allowedSwarmModels = status === "swarm_handoff" ? ["${MODEL_CLAUDE}"] : null;
    recordReviewState(dataDir, root, { status, headSha: sha, nowMs: ${NOW}, allowedSwarmModels });
  `;
  const results = await Promise.all(
    repos.map((repo, index) => runWorker(source, [s.dataDir, repo, statuses[index], shas[index], String(startAt)]))
  );
  results.forEach((result, index) => assert.equal(result.status, 0, `worker ${index}: ${result.stderr}`));

  const files = s.stateFiles();
  assert.equal(files.length, 6, files.join(", "));
  assert.deepEqual(files.filter((name) => !name.endsWith(".json")), []);
  repos.forEach((repo, index) => {
    const record = readReviewState(s.dataDir, repo);
    assert.equal(record?.status, statuses[index]);
    assert.equal(record?.headSha, shas[index]);
    assert.equal(record?.key, normalizeWorkspaceKey(repo));
  });
});

test("a headSha mismatch leaves the root missing", (t) => {
  const s = setup(t);
  const repo = s.repo("a");
  s.record(repo, "swarm_handoff");
  assert.deepEqual(s.gate([repo]), {
    allow: true,
    missing: [],
    errors: [],
    roots: [s.rootOf(repo)],
    allowedModels: DEFAULT_MODELS,
  });

  runGit(repo, ["commit", "--allow-empty", "-m", "second commit"], { env: s.env });
  const decision = s.gate([repo]);
  assert.equal(decision.allow, false);
  assert.deepEqual(s.keys(decision.missing), [normalizeWorkspaceKey(repo)]);
  assert.deepEqual(decision.errors, []);
  assert.deepEqual(decision.allowedModels, []);
});

test("an unborn repository is satisfied by a record with headSha 'unborn'", (t) => {
  const s = setup(t);
  const repo = s.repo("fresh", { commit: false });
  assert.equal(headSha(repo, { env: s.env }), "unborn");
  assert.equal(s.gate([repo]).allow, false);
  recordReviewState(s.dataDir, repo, {
    status: "swarm_handoff",
    headSha: "unborn",
    nowMs: NOW,
    allowedSwarmModels: [MODEL_CLAUDE],
  });
  assert.deepEqual(s.gate([repo]), {
    allow: true,
    missing: [],
    errors: [],
    roots: [s.rootOf(repo)],
    allowedModels: [MODEL_CLAUDE],
  });
});

test("a record whose stored key differs from the workspace is treated as missing", (t) => {
  const s = setup(t);
  const a = s.repo("a");
  const b = s.repo("b");
  s.record(a, "swarm_handoff");
  fs.copyFileSync(reviewStatePath(s.dataDir, a), reviewStatePath(s.dataDir, b));
  assert.equal(readReviewState(s.dataDir, b), null);
  assert.notEqual(readReviewState(s.dataDir, a), null);
  const decision = s.gate([a, b]);
  assert.equal(decision.allow, false);
  assert.deepEqual(s.keys(decision.missing), [normalizeWorkspaceKey(b)]);
});

test("readReviewState returns null for a missing, unreadable or malformed file", (t) => {
  const s = setup(t);
  const repo = s.repo("a");
  assert.equal(readReviewState(s.dataDir, repo), null);
  const file = reviewStatePath(s.dataDir, repo);
  fs.mkdirSync(s.stateDir, { recursive: true });
  for (const content of ["", "{not json", "null", "[]", '"text"', "42"]) {
    fs.writeFileSync(file, content);
    assert.equal(readReviewState(s.dataDir, repo), null, `content ${JSON.stringify(content)}`);
  }
  fs.rmSync(file);
  fs.mkdirSync(file);
  assert.equal(readReviewState(s.dataDir, repo), null);
});

test("a git failure puts the entry in errors and denies", (t) => {
  const s = setup(t);
  const repo = s.repo("a");
  s.record(repo, "swarm_handoff");
  const decision = s.gate([repo], { env: envWithoutGit(s) });
  assert.equal(decision.allow, false);
  assert.deepEqual(decision.missing, []);
  assert.equal(decision.errors.length, 1);
  assert.equal(decision.errors[0].dir, repo);
  assert.match(decision.errors[0].message, /\S/);
});

test("a git failure on one directory denies even when another has a fresh swarm_handoff", (t) => {
  const s = setup(t);
  const a = s.repo("a");
  s.record(a, "swarm_handoff");
  const decision = s.gate([a, path.join(s.base, "does-not-exist")]);
  assert.equal(decision.allow, false);
  assert.deepEqual(decision.missing, []);
  assert.equal(decision.errors.length, 1);
  assert.equal(decision.errors[0].dir, path.join(s.base, "does-not-exist"));
});

test("a failure to read HEAD puts the root in errors and denies", (t) => {
  const s = setup(t);
  const repo = s.repo("a");
  s.record(repo, "swarm_handoff");
  const original = childProcess.spawnSync;
  t.mock.method(childProcess, "spawnSync", (command, args, options) => {
    if (Array.isArray(args) && args.includes("--verify")) {
      return {
        error: undefined,
        status: 128,
        signal: null,
        stdout: Buffer.alloc(0),
        stderr: Buffer.from("fatal: simulated failure"),
      };
    }
    return original(command, args, options);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  const decision = s.gate([repo]);
  assert.equal(decision.allow, false);
  assert.deepEqual(decision.missing, []);
  assert.equal(decision.errors.length, 1);
  assert.equal(normalizeWorkspaceKey(decision.errors[0].dir), normalizeWorkspaceKey(repo));
  assert.match(decision.errors[0].message, /simulated failure/);
});

test("a directory that is not a git repository is skipped", (t) => {
  const s = setup(t);
  const a = s.repo("a");
  const plain = s.plain("plain");
  s.record(a, "swarm_handoff");
  assert.deepEqual(s.gate([plain, a]), {
    allow: true,
    missing: [],
    errors: [],
    roots: [s.rootOf(a)],
    allowedModels: DEFAULT_MODELS,
  });
  assert.deepEqual(s.gate([a, plain]), {
    allow: true,
    missing: [],
    errors: [],
    roots: [s.rootOf(a)],
    allowedModels: DEFAULT_MODELS,
  });
});

test("when every directory is outside git there is no swarm_handoff and the gate does not allow", (t) => {
  const s = setup(t);
  assert.deepEqual(s.gate([s.plain("p1"), s.plain("p2")]), {
    allow: false,
    missing: [],
    errors: [],
    roots: [],
    allowedModels: [],
  });
});

test("no usable directory is an error", (t) => {
  const s = setup(t);
  const expected = {
    allow: false,
    missing: [],
    errors: [{ dir: null, message: "no workspace supplied" }],
    roots: [],
    allowedModels: [],
  };
  assert.deepEqual(s.gate([]), expected);
  assert.deepEqual(s.gate(["", null, undefined, 7, {}]), expected);
});

test("allow needs every root satisfied, at least one swarm_handoff, and requestedModel in intersection", (t) => {
  const s = setup(t);
  const a = s.repo("a");
  const b = s.repo("b");
  const roots = [s.rootOf(a), s.rootOf(b)];

  s.record(a, "swarm_handoff", { allowedSwarmModels: [MODEL_CLAUDE, MODEL_GEMINI] });
  s.record(b, "empty");
  assert.deepEqual(s.gate([a, b], { requestedModel: MODEL_CLAUDE }), {
    allow: true,
    missing: [],
    errors: [],
    roots,
    allowedModels: [MODEL_CLAUDE, MODEL_GEMINI],
  });

  s.record(b, "swarm_handoff", { allowedSwarmModels: [MODEL_GEMINI] });
  assert.deepEqual(s.gate([a, b], { requestedModel: MODEL_GEMINI }), {
    allow: true,
    missing: [],
    errors: [],
    roots,
    allowedModels: [MODEL_GEMINI],
  });
  assert.equal(s.gate([a, b], { requestedModel: MODEL_CLAUDE }).allow, false);
  assert.equal(s.gate([a, b], { requestedModel: "GEMINI-4-NEON-HIGH" }).allow, true);
  assert.equal(s.gate([a, b], { requestedModel: null }).allow, false);

  s.record(a, "reviewed");
  s.record(b, "reviewed");
  assert.equal(s.gate([a, b], { requestedModel: MODEL_GEMINI }).allow, false);

  s.record(a, "blocked");
  s.record(b, "empty");
  assert.equal(s.gate([a, b], { requestedModel: MODEL_GEMINI }).allow, false);

  fs.rmSync(reviewStatePath(s.dataDir, b));
  s.record(a, "swarm_handoff");
  const decision = s.gate([a, b]);
  assert.equal(decision.allow, false);
  assert.deepEqual(s.keys(decision.missing), [normalizeWorkspaceKey(b)]);
  assert.deepEqual(decision.errors, []);
});

test("a blocked root denies even when another root has a fresh swarm_handoff", (t) => {
  const s = setup(t);
  const a = s.repo("a");
  const b = s.repo("b");
  s.record(a, "swarm_handoff", { allowedSwarmModels: [MODEL_CLAUDE, MODEL_GEMINI] });
  s.record(b, "blocked", { reason: "acceptance reviewer mutated the working tree" });

  const decision = s.gate([a, b], { requestedModel: MODEL_CLAUDE });
  assert.equal(decision.allow, false);
  assert.deepEqual(decision.allowedModels, []);
  assert.equal(decision.errors.length, 1);
  assert.equal(normalizeWorkspaceKey(decision.errors[0].dir), normalizeWorkspaceKey(b));
  assert.match(decision.errors[0].message, /blocked/i);
  assert.match(decision.errors[0].message, /mutated the working tree/i);
});

test("legacy fallback file on disk is denied and treated as missing", (t) => {
  const s = setup(t);
  const repo = s.repo("a");
  const file = reviewStatePath(s.dataDir, repo);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      key: normalizeWorkspaceKey(repo),
      status: "fallback",
      reason: "legacy",
      headSha: headSha(repo, { env: s.env }),
      timestampMs: NOW,
    })
  );
  const decision = s.gate([repo]);
  assert.equal(decision.allow, false);
  assert.deepEqual(s.keys(decision.missing), [normalizeWorkspaceKey(repo)]);
});

test("a swarm_handoff of another chain is missing when the gate gives the expected chain hash", (t) => {
  const s = setup(t);
  const a = s.repo("a");
  const b = s.repo("b");
  const current = reviewChainHash(HYBRID_STEPS);
  const resume = { startIndex: 0, nextResumeIndex: 2 };
  s.record(a, "swarm_handoff", { ...resume, chainHash: current });
  s.record(b, "swarm_handoff", { ...resume, chainHash: reviewChainHash(HYBRID_STEPS.slice(1)) });

  assert.equal(s.gate([a], { expectedChainHash: current }).allow, true);
  const decision = s.gate([a, b], { expectedChainHash: current });
  assert.equal(decision.allow, false);
  assert.deepEqual(s.keys(decision.missing), [normalizeWorkspaceKey(b)]);
  assert.deepEqual(decision.errors, []);
  assert.deepEqual(decision.allowedModels, []);
  assert.equal(s.gate([a, b]).allow, true, "no expected hash");

  s.record(b, "swarm_handoff");
  assert.equal(s.gate([a, b], { expectedChainHash: current }).allow, true, "a record without chainHash");
});

test("a record is fresh for the TTL, not after it and never when dated in the future", (t) => {
  const s = setup(t);
  const repo = s.repo("a");
  s.record(repo, "swarm_handoff");
  assert.equal(REVIEW_STATE_TTL_MS, 10 * 60 * 1000);
  assert.equal(s.gate([repo], { nowMs: NOW }).allow, true);
  assert.equal(s.gate([repo], { nowMs: NOW + REVIEW_STATE_TTL_MS }).allow, true);

  const stale = s.gate([repo], { nowMs: NOW + REVIEW_STATE_TTL_MS + 1 });
  assert.equal(stale.allow, false);
  assert.deepEqual(s.keys(stale.missing), [normalizeWorkspaceKey(repo)]);

  const future = s.gate([repo], { nowMs: NOW - 1 });
  assert.equal(future.allow, false);
  assert.deepEqual(s.keys(future.missing), [normalizeWorkspaceKey(repo)]);
});

test("a record with an unknown status or a non-numeric timestamp is missing", (t) => {
  const s = setup(t);
  const repo = s.repo("a");
  const file = reviewStatePath(s.dataDir, repo);
  const record = s.record(repo, "swarm_handoff");
  for (const patch of [
    { status: "approved" },
    { status: "fallback" },
    { status: undefined },
    { timestampMs: String(NOW) },
    { timestampMs: null },
    { headSha: undefined },
    { allowedSwarmModels: [] },
    { allowedSwarmModels: ["gemini-4-hydrogen-high"] },
  ]) {
    fs.writeFileSync(file, JSON.stringify({ ...record, ...patch }));
    const decision = s.gate([repo]);
    assert.equal(decision.allow, false, JSON.stringify(patch));
    assert.equal(decision.missing.length, 1, JSON.stringify(patch));
  }
});

test("two directories inside one repository count as one root", (t) => {
  const s = setup(t);
  const repo = s.repo("a", { files: { "src/lib/x.txt": "x\n" } });
  const sub = path.join(repo, "src", "lib");
  const unrecorded = s.gate([repo, sub]);
  assert.equal(unrecorded.missing.length, 1);
  assert.deepEqual(unrecorded.errors, []);
  s.record(repo, "swarm_handoff");
  assert.deepEqual(s.gate([repo, sub]), {
    allow: true,
    missing: [],
    errors: [],
    roots: [s.rootOf(repo)],
    allowedModels: DEFAULT_MODELS,
  });
  assert.deepEqual(s.gate([sub]), {
    allow: true,
    missing: [],
    errors: [],
    roots: [s.rootOf(repo)],
    allowedModels: DEFAULT_MODELS,
  });
});

test("roots lists each distinct git root once, in the order its first directory was supplied", (t) => {
  const s = setup(t);
  const a = s.repo("a", { files: { "src/x.txt": "x\n" } });
  const b = s.repo("b");
  const plain = s.plain("plain");
  const subOfA = path.join(a, "src");
  const expected = [s.rootOf(b), s.rootOf(a)];
  assert.deepEqual(s.gate([b, plain, subOfA, a, b]).roots, expected);
  assert.deepEqual(s.gate([plain, subOfA, b]).roots, [s.rootOf(a), s.rootOf(b)]);
  assert.deepEqual(s.keys(s.gate([b, a]).roots), [normalizeWorkspaceKey(b), normalizeWorkspaceKey(a)]);
});

test("an invalid role, status, headSha, or swarm_handoff allowedSwarmModels throws TypeError and writes nothing", (t) => {
  const s = setup(t);
  const repo = s.repo("a");
  const sha = headSha(repo, { env: s.env });
  const attempts = [
    { status: "fallback", headSha: sha },
    { status: "approved", headSha: sha },
    { status: "", headSha: sha },
    { status: undefined, headSha: sha },
    { status: "reviewed", role: "invalid", headSha: sha },
    { status: "swarm_handoff", headSha: sha },
    { status: "swarm_handoff", headSha: sha, allowedSwarmModels: [] },
    { status: "swarm_handoff", headSha: sha, allowedSwarmModels: ["pro"] },
    { status: "swarm_handoff", headSha: sha, allowedSwarmModels: ["gemini-4-hydrogen-high"] },
    { status: "swarm_handoff", headSha: sha, allowedSwarmModels: ["--flag"] },
    { status: "reviewed" },
    { status: "reviewed", headSha: "" },
    { status: "reviewed", headSha: 12345 },
    { status: "reviewed", headSha: null },
  ];
  for (const options of attempts) {
    assert.throws(() => recordReviewState(s.dataDir, repo, { ...options, nowMs: NOW }), TypeError, JSON.stringify(options));
  }
  assert.deepEqual(s.stateFiles(), []);
});

test("reviewChainHash is a sha256 that depends on the order, provider, model and effort of the steps", () => {
  const hash = reviewChainHash(HYBRID_STEPS);
  assert.match(hash, /^[0-9a-f]{64}$/);
  assert.equal(reviewChainHash(HYBRID_STEPS.map((step) => ({ ...step }))), hash);
  assert.equal(
    reviewChainHash(HYBRID_STEPS.map(({ provider, model, effort }) => ({ effort: effort ?? undefined, model, provider }))),
    hash
  );
  const variants = [
    [...HYBRID_STEPS].reverse(),
    HYBRID_STEPS.slice(0, 3),
    HYBRID_STEPS.with(0, { ...HYBRID_STEPS[0], effort: "high" }),
    HYBRID_STEPS.with(1, { ...HYBRID_STEPS[1], model: MODEL_GEMINI }),
    HYBRID_STEPS.with(2, { ...HYBRID_STEPS[2], provider: "claude" }),
  ];
  assert.equal(new Set([hash, ...variants.map(reviewChainHash)]).size, variants.length + 1);
});

test("a swarm_handoff record carries startIndex, nextResumeIndex and chainHash, and other statuses do not", (t) => {
  const s = setup(t);
  const repo = s.repo("a");
  const resume = { startIndex: 0, nextResumeIndex: 2, chainHash: "a".repeat(64) };
  const pick = ({ startIndex, nextResumeIndex, chainHash }) => ({ startIndex, nextResumeIndex, chainHash });

  s.record(repo, "swarm_handoff", resume);
  assert.deepEqual(pick(readReviewState(s.dataDir, repo)), resume);
  s.record(repo, "swarm_handoff", { ...resume, startIndex: 2, nextResumeIndex: null });
  assert.deepEqual(pick(readReviewState(s.dataDir, repo)), { ...resume, startIndex: 2, nextResumeIndex: null });

  for (const status of ["reviewed", "empty", "blocked"]) {
    const record = s.record(repo, status, resume);
    for (const key of Object.keys(resume)) assert.equal(Object.hasOwn(record, key), false, `${status} ${key}`);
  }
});

test("a swarm_handoff with invalid resume fields throws TypeError and writes nothing", (t) => {
  const s = setup(t);
  const repo = s.repo("a");
  const resume = { startIndex: 1, nextResumeIndex: 2, chainHash: "a".repeat(64) };
  for (const patch of [
    { startIndex: -1 },
    { startIndex: 0.5 },
    { startIndex: "1" },
    { startIndex: null },
    { startIndex: undefined },
    { nextResumeIndex: 1 },
    { nextResumeIndex: 2.5 },
    { nextResumeIndex: "2" },
    { nextResumeIndex: undefined },
    { chainHash: "" },
    { chainHash: "A".repeat(64) },
    { chainHash: null },
    { chainHash: undefined },
  ]) {
    assert.throws(() => s.record(repo, "swarm_handoff", { ...resume, ...patch }), TypeError, JSON.stringify(patch));
  }
  assert.deepEqual(s.stateFiles(), []);
});

test("isSwarmResumeAllowed needs a matching swarm_handoff only when the start index skips a non-agy step", (t) => {
  const s = setup(t);
  const repo = s.repo("a");
  const sha = headSha(repo, { env: s.env });
  const allowed = (extra = {}) =>
    isSwarmResumeAllowed(s.dataDir, repo, {
      role: "blind",
      headSha: sha,
      configuredSteps: HYBRID_STEPS,
      startIndex: 2,
      nowMs: NOW,
      ...extra,
    });
  const record = (extra = {}) =>
    s.record(repo, "swarm_handoff", {
      startIndex: 0,
      nextResumeIndex: 2,
      chainHash: reviewChainHash(HYBRID_STEPS),
      ...extra,
    });

  assert.equal(allowed(), false, "no record");
  assert.equal(allowed({ startIndex: 0 }), true, "nothing skipped");
  assert.equal(allowed({ configuredSteps: HYBRID_STEPS.slice(1), startIndex: 1 }), true, "only agy skipped");

  record();
  assert.equal(allowed(), true, "nextResumeIndex matches");
  assert.equal(allowed({ startIndex: 1 }), false, "another index");
  assert.equal(allowed({ startIndex: 3 }), false, "a later index");
  assert.equal(allowed({ role: "acceptance" }), false, "another role");
  assert.equal(allowed({ headSha: "0".repeat(40) }), false, "another HEAD");
  assert.equal(allowed({ configuredSteps: HYBRID_STEPS.slice(0, 3) }), false, "another chain");

  assert.equal(SWARM_RESUME_MAX_AGE_MS, 2 * 60 * 60 * 1000);
  assert.equal(allowed({ nowMs: NOW + REVIEW_STATE_TTL_MS + 1 }), true, "past the gate TTL");
  assert.equal(allowed({ nowMs: NOW + SWARM_RESUME_MAX_AGE_MS }), true, "exactly two hours");
  assert.equal(allowed({ nowMs: NOW + SWARM_RESUME_MAX_AGE_MS + 1 }), false, "over two hours");
  assert.equal(allowed({ nowMs: NOW - 1 }), false, "dated in the future");

  record({ startIndex: 2, nextResumeIndex: null });
  assert.equal(allowed(), true, "startIndex matches");

  s.record(repo, "swarm_handoff");
  assert.equal(allowed(), false, "a record without resume fields");
  s.record(repo, "reviewed");
  assert.equal(allowed(), false, "another status");
});

test("a start index after a provider step needs a fresh swarm_handoff that started or resumes there", (t) => {
  const s = setup(t);
  const repo = s.repo("a");
  const allowed = (startIndex, extra = {}) =>
    isSwarmResumeAllowed(s.dataDir, repo, {
      role: "blind",
      headSha: headSha(repo, { env: s.env }),
      configuredSteps: PROVIDER_STEPS,
      startIndex,
      nowMs: NOW,
      ...extra,
    });
  const record = (startIndex, nextResumeIndex) =>
    s.record(repo, "swarm_handoff", { startIndex, nextResumeIndex, chainHash: reviewChainHash(PROVIDER_STEPS) });

  assert.equal(allowed(0), true, "nothing skipped");
  assert.equal(allowed(1), false, "no record");

  record(0, 3);
  assert.equal(allowed(1), false, "a handoff that neither started nor resumes there");
  assert.equal(allowed(3), true, "the handoff resumes there");

  record(1, 3);
  assert.equal(allowed(1), true, "the handoff started there");
  assert.equal(allowed(1, { headSha: "0".repeat(40) }), false, "another HEAD");
  assert.equal(allowed(1, { nowMs: NOW + SWARM_RESUME_MAX_AGE_MS + 1 }), false, "too old");
  assert.equal(
    allowed(1, { configuredSteps: PROVIDER_STEPS.with(0, { ...PROVIDER_STEPS[0], effort: "high" }) }),
    false,
    "another effort of the provider step",
  );
});

test("reviewChainHash depends on the provider and on the effort of a provider step", () => {
  const [step, ...rest] = PROVIDER_STEPS;
  const chains = [{}, { provider: "openrouter" }, { effort: "high" }, { effort: null }].map((patch) => [
    { ...step, ...patch },
    ...rest,
  ]);
  assert.equal(new Set(chains.map(reviewChainHash)).size, chains.length);
});

test("canPersistSwarmHandoff accepts a model of an agy step and never one that only a provider step has", () => {
  const providerStep = { provider: "openrouter", model: MODEL_GEMINI, effort: null };
  const agyStep = { provider: "agy", model: MODEL_GEMINI, effort: null };
  const otherAgyStep = { provider: "agy", model: MODEL_CLAUDE, effort: null };
  const can = (configuredSteps, swarmSteps) =>
    canPersistSwarmHandoff({ backend: "auto", resumeAllowed: true, configuredSteps, swarmSteps });

  assert.equal(can([providerStep, otherAgyStep], [otherAgyStep]), true);
  assert.equal(can([providerStep, otherAgyStep], [agyStep]), false);
  assert.equal(can([providerStep, otherAgyStep], [otherAgyStep, agyStep]), false);
  assert.equal(can([providerStep], [agyStep]), false);
  assert.equal(can([providerStep, agyStep], [agyStep]), true);
});

test("a rename that cannot succeed throws and leaves no temp file or in-place write", (t) => {
  const s = setup(t);
  const repo = s.repo("a");
  const target = reviewStatePath(s.dataDir, repo);
  fs.mkdirSync(target, { recursive: true });
  assert.throws(() => s.record(repo, "swarm_handoff"));
  assert.deepEqual(s.stateFiles(), [path.basename(target)]);
  assert.equal(fs.statSync(target).isDirectory(), true);
});

test("a rename blocked by EPERM, EACCES or EBUSY is retried and then succeeds", (t) => {
  const s = setup(t);
  const repo = s.repo("a");
  const original = fs.renameSync;
  const codes = ["EPERM", "EACCES", "EBUSY"];
  let calls = 0;
  t.mock.method(fs, "renameSync", (from, to) => {
    calls += 1;
    if (calls <= codes.length) throw fsError(codes[calls - 1]);
    return original(from, to);
  });
  const record = s.record(repo, "swarm_handoff");
  assert.equal(calls, codes.length + 1);
  assert.deepEqual(readReviewState(s.dataDir, repo), record);
  assert.deepEqual(s.stateFiles(), [path.basename(reviewStatePath(s.dataDir, repo))]);
});

test("a rename that keeps failing gives up after five retries and removes the temp file", (t) => {
  const s = setup(t);
  const repo = s.repo("a");
  const rename = t.mock.method(fs, "renameSync", () => {
    throw fsError("EPERM");
  });
  assert.throws(() => s.record(repo, "swarm_handoff"), { code: "EPERM" });
  assert.equal(rename.mock.callCount(), 6);
  assert.deepEqual(s.stateFiles(), []);
});

test("a rename failing with another code is not retried", (t) => {
  const s = setup(t);
  const repo = s.repo("a");
  const rename = t.mock.method(fs, "renameSync", () => {
    throw fsError("ENOSPC");
  });
  assert.throws(() => s.record(repo, "swarm_handoff"), { code: "ENOSPC" });
  assert.equal(rename.mock.callCount(), 1);
  assert.deepEqual(s.stateFiles(), []);
});

test("recording prunes sibling state files older than seven days and keeps the rest", (t) => {
  const s = setup(t);
  const repo = s.repo("a");
  fs.mkdirSync(s.stateDir, { recursive: true });
  const now = Date.now();
  const sibling = (name, ageMs) => {
    const file = path.join(s.stateDir, name);
    fs.writeFileSync(file, "{}");
    const when = new Date(now - ageMs);
    fs.utimesSync(file, when, when);
    return file;
  };
  const old = sibling("old.json", 8 * DAY_MS);
  const recent = sibling("recent.json", 6 * DAY_MS);
  const farFuture = sibling("future.json", -8 * DAY_MS);
  const nearFuture = sibling("soon.json", -DAY_MS);
  const foreign = sibling("notes.txt", 30 * DAY_MS);
  s.record(repo, "swarm_handoff");
  assert.equal(fs.existsSync(old), false);
  assert.equal(fs.existsSync(farFuture), false);
  assert.equal(fs.existsSync(recent), true);
  assert.equal(fs.existsSync(nearFuture), true);
  assert.equal(fs.existsSync(foreign), true);
  assert.notEqual(readReviewState(s.dataDir, repo), null);
});

test("normalizeWorkspaceKey resolves relative paths, follows links and falls back for missing paths", (t) => {
  const s = setup(t);
  const real = s.plain("real");
  const link = path.join(s.base, "link");
  fs.symlinkSync(real, link, "junction");
  const key = normalizeWorkspaceKey(real);
  assert.equal(path.isAbsolute(key), true);
  assert.equal(normalizeWorkspaceKey(link), key);
  assert.equal(normalizeWorkspaceKey(path.join(real, "..", "real")), key);
  assert.equal(normalizeWorkspaceKey(path.relative(process.cwd(), real)), key);
  if (process.platform === "win32") assert.equal(key, key.toLowerCase());

  const missing = path.join(s.base, "Missing", "Dir");
  const expected = path.resolve(missing);
  assert.equal(normalizeWorkspaceKey(missing), process.platform === "win32" ? expected.toLowerCase() : expected);
});

test("a commit between the lookups of two folders of one root leaves the root missing", (t) => {
  const s = setup(t);
  const repo = s.repo("a", { files: { "sub/a.txt": "one\n" } });
  s.record(repo, "swarm_handoff");
  const dirs = [repo, path.join(repo, "sub")];
  assert.equal(s.gate(dirs).allow, true);

  const original = childProcess.spawnSync;
  let calls = 0;
  t.mock.method(childProcess, "spawnSync", (...args) => {
    const result = original(...args);
    calls += 1;
    if (calls === 1) original("git", ["commit", "--allow-empty", "-m", "second commit"], { cwd: repo, env: s.env, windowsHide: true });
    return result;
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  const recorded = readReviewState(s.dataDir, repo).headSha;
  const decision = s.gate(dirs);
  assert.notEqual(headSha(repo, { env: s.env }), recorded, "the commit landed");
  assert.equal(decision.allow, false);
  assert.deepEqual(s.keys(decision.missing), [normalizeWorkspaceKey(repo)]);
});

test("a folder whose core.worktree is another repository is compared with the HEAD of that repository", (t) => {
  const s = setup(t);
  const target = s.repo("target");
  const pointing = path.join(s.base, "pointing");
  runGit(s.base, ["clone", target, pointing], { env: s.env });
  runGit(pointing, ["config", "core.worktree", target], { env: s.env });
  s.record(target, "swarm_handoff");
  assert.equal(s.gate([pointing]).allow, true);

  runGit(target, ["commit", "--allow-empty", "-m", "second commit"], { env: s.env });
  for (const dirs of [[pointing], [pointing, target], [target, pointing]]) {
    const decision = s.gate(dirs);
    assert.equal(decision.allow, false);
    assert.deepEqual(s.keys(decision.missing), [normalizeWorkspaceKey(target)]);
  }
});
