import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import "./program-lookup.mjs";
import { boundedEcho, isIsoTimestamp, isPlainObject, stripBom, writePrivateFileAtomic } from "./common.mjs";
import { gitEnv } from "./git-changes.mjs";
import {
  WORKSPACE_STATE_DIR,
  assertContainedEntry,
  ensureStateDir,
  resolveWorkspaceRoot,
  validateRelativeActivePath,
} from "./workspace-state.mjs";

export const PROJECT_STATE_FILE = "project.json";
export const VALID_PROJECT_TRACKER_KINDS = new Set(["github", "gitlab", "linear", "itsaplan", "other"]);

const TOP_LEVEL_KEYS = new Set(["version", "setup", "updatedAt", "brief", "fingerprint", "trackers", "backlog", "codeIntelligence"]);
const TRACKER_MCP_SERVER_RE = /^[^\s\x00-\x1f\x7f]{1,64}$/;
const TRACKER_REF_RE = /^[^\x00-\x1f\x7f]{1,200}$/;
const HEX64_RE = /^[0-9a-f]{64}$/;
const LANGUAGE_ID_RE = /^[a-z][a-z0-9+#.-]{0,31}$/;
const MAX_ANSWERED = 50;

function fail(field, detail) {
  const suffix = detail === undefined ? "" : `: ${detail}`;
  throw new Error(`project.json: invalid ${field}${suffix}`);
}

function unknownField(field) {
  throw new Error(`project.json: unknown field: ${field}`);
}

function validateBrief(raw) {
  if (raw === null) return null;
  if (!isPlainObject(raw)) fail("brief", "expected null or an object");
  for (const key of Object.keys(raw)) {
    if (key !== "location") unknownField(`brief.${key}`);
  }
  if (raw.location !== "shared" && raw.location !== "local") fail("brief.location", boundedEcho(raw.location));
  return { location: raw.location };
}

function validateFingerprint(raw) {
  if (raw === null) return null;
  if (!isPlainObject(raw)) fail("fingerprint", "expected null or an object");
  for (const key of Object.keys(raw)) {
    if (key !== "recordedAt" && key !== "files") unknownField(`fingerprint.${key}`);
  }
  if (!isIsoTimestamp(raw.recordedAt)) fail("fingerprint.recordedAt", boundedEcho(raw.recordedAt));
  if (!isPlainObject(raw.files)) fail("fingerprint.files", "expected an object");

  const files = [];
  for (const [filePath, hash] of Object.entries(raw.files)) {
    const field = `fingerprint.files[${boundedEcho(filePath)}]`;
    try {
      validateRelativeActivePath(filePath, field);
    } catch (err) {
      fail(field, err instanceof Error ? err.message : String(err));
    }
    if (filePath.split("/").length > 3) fail(field, "must not be deeper than 3 path segments");
    if (typeof hash !== "string" || !HEX64_RE.test(hash)) fail(field, boundedEcho(hash));
    files.push([filePath, hash]);
  }
  return { recordedAt: raw.recordedAt, files: Object.fromEntries(files) };
}

function validateTrackers(raw) {
  if (!Array.isArray(raw)) fail("trackers", "expected an array");
  if (raw.length > 10) fail("trackers", "at most 10 entries");

  return raw.map((entry, index) => {
    const field = `trackers[${index}]`;
    if (!isPlainObject(entry)) fail(field, "expected an object");
    for (const key of Object.keys(entry)) {
      if (key !== "kind" && key !== "mcpServer" && key !== "ref") unknownField(`${field}.${key}`);
    }
    if (typeof entry.kind !== "string" || !VALID_PROJECT_TRACKER_KINDS.has(entry.kind)) {
      fail(`${field}.kind`, boundedEcho(entry.kind));
    }
    if (entry.mcpServer !== null && (typeof entry.mcpServer !== "string" || !TRACKER_MCP_SERVER_RE.test(entry.mcpServer))) {
      fail(`${field}.mcpServer`);
    }
    if (entry.ref !== null && (typeof entry.ref !== "string" || !TRACKER_REF_RE.test(entry.ref))) {
      fail(`${field}.ref`);
    }
    return { kind: entry.kind, mcpServer: entry.mcpServer, ref: entry.ref };
  });
}

function validateCodeIntelligence(raw) {
  if (!isPlainObject(raw)) fail("codeIntelligence", "expected an object");
  for (const key of Object.keys(raw)) {
    if (key !== "never" && key !== "answered") unknownField(`codeIntelligence.${key}`);
  }
  if (typeof raw.never !== "boolean") fail("codeIntelligence.never", boundedEcho(raw.never));
  if (!Array.isArray(raw.answered)) fail("codeIntelligence.answered", "expected an array");
  if (raw.answered.length > MAX_ANSWERED) fail("codeIntelligence.answered", `at most ${MAX_ANSWERED} entries`);
  for (const [index, id] of raw.answered.entries()) {
    if (typeof id !== "string" || !LANGUAGE_ID_RE.test(id)) fail(`codeIntelligence.answered[${index}]`, boundedEcho(id));
  }
  return { never: raw.never, answered: [...raw.answered] };
}

export function validateProjectState(raw) {
  if (!isPlainObject(raw)) throw new Error("project.json: expected an object");
  for (const key of Object.keys(raw)) {
    if (!TOP_LEVEL_KEYS.has(key)) unknownField(key);
  }

  if (raw.version !== 1) fail("version", boundedEcho(raw.version));
  if (raw.setup !== "done" && raw.setup !== "skipped") fail("setup", boundedEcho(raw.setup));
  if (!isIsoTimestamp(raw.updatedAt)) fail("updatedAt", boundedEcho(raw.updatedAt));

  const brief = validateBrief(raw.brief);
  const fingerprint = validateFingerprint(raw.fingerprint);
  const trackers = validateTrackers(raw.trackers);

  if (raw.backlog !== "local" && raw.backlog !== "tracker") fail("backlog", boundedEcho(raw.backlog));
  if (raw.backlog === "tracker" && trackers.length === 0) fail("backlog", "tracker requires at least one tracker");

  return {
    version: 1,
    setup: raw.setup,
    updatedAt: raw.updatedAt,
    brief,
    fingerprint,
    trackers,
    backlog: raw.backlog,
    ...(raw.codeIntelligence === undefined ? {} : { codeIntelligence: validateCodeIntelligence(raw.codeIntelligence) }),
  };
}

export function readProjectState(cwd) {
  const root = resolveWorkspaceRoot(cwd);
  const stateDir = path.join(root, WORKSPACE_STATE_DIR);
  const statePath = path.join(stateDir, PROJECT_STATE_FILE);

  try {
    const stateStat = assertContainedEntry(root, WORKSPACE_STATE_DIR, "dir", WORKSPACE_STATE_DIR);
    if (!stateStat) return { root, path: statePath, state: null };
    const fileStat = assertContainedEntry(stateDir, PROJECT_STATE_FILE, "file", `${WORKSPACE_STATE_DIR}/${PROJECT_STATE_FILE}`);
    if (!fileStat) return { root, path: statePath, state: null };

    const text = fs.readFileSync(statePath, "utf8");
    let raw;
    try {
      raw = JSON.parse(stripBom(text));
    } catch {
      throw new Error("invalid JSON");
    }
    return { root, path: statePath, state: validateProjectState(raw) };
  } catch (err) {
    throw new Error(`${statePath}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export function writeProjectState(cwd, patch = {}) {
  if (!isPlainObject(patch)) throw new Error("project.json: patch must be an object");
  const current = readProjectState(cwd);
  const merged = {
    version: 1,
    brief: null,
    fingerprint: null,
    trackers: [],
    backlog: "local",
    ...(current.state ?? {}),
    ...patch,
  };
  if (merged.setup === undefined) throw new Error("project.json: invalid setup: setup is required");
  merged.updatedAt = new Date().toISOString();
  const state = validateProjectState(merged);

  const { stateDir } = ensureStateDir(cwd);
  assertContainedEntry(stateDir, PROJECT_STATE_FILE, "file", `${WORKSPACE_STATE_DIR}/${PROJECT_STATE_FILE}`);
  const statePath = path.join(stateDir, PROJECT_STATE_FILE);
  writePrivateFileAtomic(statePath, `${JSON.stringify(state, null, 2)}\n`);
  return state;
}

export function listTrackedStateFiles(root, { timeoutMs = 2000 } = {}) {
  if (!fs.existsSync(path.join(root, ".git"))) return [];
  const result = spawnSync("git", ["--icase-pathspecs", "ls-files", "-z", "--", WORKSPACE_STATE_DIR], {
    cwd: root,
    env: gitEnv(),
    encoding: "utf8",
    timeout: timeoutMs,
    windowsHide: true,
  });
  const stdout = typeof result.stdout === "string" ? result.stdout : "";
  const entries = stdout.split("\0").filter((entry) => entry.length > 0);
  if (entries.length > 0) return entries;
  if (result.error || result.status !== 0) return null;
  return [];
}

export function resolveProjectTrackers({ state, globalTrackers = [], trackedFiles = [] }) {
  if (trackedFiles === null || (Array.isArray(trackedFiles) && trackedFiles.length > 0)) {
    return { setup: "pending", trackers: [], trackerSource: "refused", backlog: "local", backlogTracker: null };
  }

  const fallback = () => {
    const trackers = globalTrackers
      .filter((entry) => entry.kind !== "none")
      .map((entry) => ({ kind: entry.kind, mcpServer: entry.mcpServer ?? null, ref: null }));
    return {
      trackers,
      trackerSource: trackers.length > 0 ? "global" : "none",
      backlog: "local",
      backlogTracker: null,
    };
  };

  if (state === null || state === undefined) return { setup: "pending", ...fallback() };
  if (state.setup === "skipped") return { setup: "skipped", ...fallback() };

  const trackers = state.trackers;
  return {
    setup: "done",
    trackers,
    trackerSource: trackers.length > 0 ? "project" : "none",
    backlog: state.backlog,
    backlogTracker: state.backlog === "tracker" ? trackers[0] : null,
  };
}
