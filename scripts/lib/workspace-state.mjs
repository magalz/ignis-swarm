import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CONTROL_CHARS_RE, isPlainObject, lstatOrNull, renameWithRetry, stripBom, writePrivateFileAtomic } from "./common.mjs";

export const WORKSPACE_STATE_DIR = ".ignis-swarm";
export const ACTIVE_DIR = "active";
export const ARCHIVE_DIR = "archive";
export const BRIEFS_DIR = "briefs";
export const MANIFEST_FILE = "manifest.json";
export const SELF_IGNORE_CONTENT = "*\n";

export const VALID_GOAL_ARCHETYPES = new Set(["bootstrap", "build", "investigate"]);
export const VALID_MODIFIERS = new Set(["fix", "refactor", "epic", "replan"]);
export const VALID_EXECUTION_MODES = new Set(["solo", "swarm", "boost", "teamwork"]);
export const VALID_PLAN_STATUSES = new Set(["prepared", "in_progress", "archived"]);
export const VALID_PLAN_REVIEW_VERDICTS = new Set(["PASS", "ISSUES", "SKIPPED"]);
export const LEGACY_GOAL_ARCHETYPES = new Set(["deep-review"]);
export const LEGACY_EXECUTION_MODES = new Set(["mixed"]);
export const LEGACY_PLAN_STATUSES = new Set(["completed"]);

const UPDATABLE_STATUSES = new Set(["prepared", "in_progress"]);
const ALLOWED_STATUS_TRANSITIONS = new Map([
  ["prepared", new Set(["in_progress"])],
  ["archived", new Set(["prepared", "in_progress"])],
  ["completed", new Set(["in_progress"])],
]);
const SLICE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const TASK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const WINDOWS_RESERVED_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;
const HEX_SHA_RE = /^[0-9a-f]{7,40}$/i;

function fold(p) {
  return process.platform === "win32" ? p.toLowerCase() : p;
}

function sameDir(a, b) {
  return fold(a) === fold(b);
}

export function assertContainedEntry(parentDir, childName, kind, label) {
  const childPath = path.join(parentDir, childName);
  const stat = lstatOrNull(childPath);
  if (!stat) return null;
  if (stat.isSymbolicLink()) {
    throw new Error(`refusing symlinked ${label}: ${childPath}`);
  }
  if (kind === "dir" && !stat.isDirectory()) {
    throw new Error(`expected directory for ${label}: ${childPath}`);
  }
  if (kind === "file" && !stat.isFile()) {
    throw new Error(`expected regular file for ${label}: ${childPath}`);
  }
  const realParent = fs.realpathSync.native(parentDir);
  const realChild = fs.realpathSync.native(childPath);
  const expected = path.join(realParent, childName);
  if (fold(realChild) !== fold(expected)) {
    throw new Error(`refusing uncontained ${label}: ${childPath} resolves to ${realChild}`);
  }
  return stat;
}

export function ensureContainedDir(parentDir, childName, label) {
  const childPath = path.join(parentDir, childName);
  const existing = assertContainedEntry(parentDir, childName, "dir", label);
  if (!existing) {
    fs.mkdirSync(childPath, { recursive: true, mode: 0o700 });
    assertContainedEntry(parentDir, childName, "dir", label);
  }
  return childPath;
}

export function validateRelativeActivePath(value, fieldName, { requireBriefsPrefix = false } = {}) {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`${fieldName} must be a non-empty POSIX relative path`);
  }
  if (value.includes("\0") || CONTROL_CHARS_RE.test(value)) {
    throw new Error(`${fieldName} must not contain control or NUL characters`);
  }
  if (value.includes("\\") || value.includes(":")) {
    throw new Error(`${fieldName} must be a POSIX relative path without backslashes or colons`);
  }
  if (value.startsWith("/") || value.endsWith("/")) {
    throw new Error(`${fieldName} must not start or end with '/'`);
  }
  const segments = value.split("/");
  for (const segment of segments) {
    if (segment.length === 0 || segment === "." || segment === "..") {
      throw new Error(`${fieldName} contains invalid path segment`);
    }
  }
  if (requireBriefsPrefix && !value.startsWith(`${BRIEFS_DIR}/`)) {
    throw new Error(`${fieldName} entries must start with "${BRIEFS_DIR}/"`);
  }
  return value;
}

function formatUtcStamp(date) {
  return date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
}

function nextArchiveDir(archiveRoot, stamp, sliceId) {
  const baseName = `${stamp}-${sliceId}`;
  const first = path.join(archiveRoot, baseName);
  if (!fs.existsSync(first)) return first;
  for (let i = 1; ; i += 1) {
    const candidate = path.join(archiveRoot, `${baseName}-${i}`);
    if (!fs.existsSync(candidate)) return candidate;
  }
}

export function resolveWorkspaceRoot(cwd) {
  const home = path.resolve(os.homedir());
  let start = path.resolve(cwd ?? process.cwd());
  try {
    if (fs.existsSync(start) && fs.statSync(start).isFile()) {
      start = path.dirname(start);
    }
  } catch {
    return start;
  }

  for (let current = start; ; ) {
    if (sameDir(current, home)) return start;
    if (fs.existsSync(path.join(current, ".git"))) return current;
    const parent = path.dirname(current);
    if (parent === current) return start;
    current = parent;
  }
}

export function ensureStateDir(cwd) {
  const root = resolveWorkspaceRoot(cwd);
  const stateDir = ensureContainedDir(root, WORKSPACE_STATE_DIR, WORKSPACE_STATE_DIR);
  const gitignorePath = path.join(stateDir, ".gitignore");
  assertContainedEntry(stateDir, ".gitignore", "file", ".ignis-swarm/.gitignore");
  writePrivateFileAtomic(gitignorePath, SELF_IGNORE_CONTENT);
  return { root, stateDir, gitignorePath };
}

export function ensureWorkspaceStateDir(cwd) {
  const { root, stateDir, gitignorePath } = ensureStateDir(cwd);
  const activeDir = ensureContainedDir(stateDir, ACTIVE_DIR, `${WORKSPACE_STATE_DIR}/${ACTIVE_DIR}`);
  const briefsDir = ensureContainedDir(activeDir, BRIEFS_DIR, `${WORKSPACE_STATE_DIR}/${ACTIVE_DIR}/${BRIEFS_DIR}`);
  return { root, stateDir, activeDir, briefsDir, gitignorePath };
}

export function validateManifest(raw, { legacy = false } = {}) {
  if (!isPlainObject(raw)) {
    throw new Error("manifest must be a plain JSON object");
  }

  const version = raw.version === undefined ? 1 : raw.version;
  if (version !== 1) {
    throw new Error("version must be 1");
  }

  if (typeof raw.sliceId !== "string" || !SLICE_ID_RE.test(raw.sliceId) || raw.sliceId.endsWith(".") || WINDOWS_RESERVED_RE.test(raw.sliceId)) {
    throw new Error("sliceId must match /^[a-z0-9][a-z0-9._-]{0,63}$/, not end with '.', and not be a Windows reserved name");
  }

  if (typeof raw.title !== "string") {
    throw new Error("title must be a string");
  }
  if (CONTROL_CHARS_RE.test(raw.title)) {
    throw new Error("title must not contain ASCII control characters");
  }
  const title = raw.title.trim();
  if (title.length === 0 || title.length > 160) {
    throw new Error("title must be a non-empty string of at most 160 characters");
  }

  const goalArchetypes = legacy ? new Set([...VALID_GOAL_ARCHETYPES, ...LEGACY_GOAL_ARCHETYPES]) : VALID_GOAL_ARCHETYPES;
  if (typeof raw.goalArchetype !== "string" || !goalArchetypes.has(raw.goalArchetype)) {
    throw new Error(`goalArchetype must be one of: ${[...goalArchetypes].join(", ")}`);
  }

  const executionModes = legacy ? new Set([...VALID_EXECUTION_MODES, ...LEGACY_EXECUTION_MODES]) : VALID_EXECUTION_MODES;
  if (typeof raw.executionMode !== "string" || !executionModes.has(raw.executionMode)) {
    throw new Error(`executionMode must be one of: ${[...executionModes].join(", ")}`);
  }

  const planStatuses = legacy ? new Set([...VALID_PLAN_STATUSES, ...LEGACY_PLAN_STATUSES]) : VALID_PLAN_STATUSES;
  if (typeof raw.status !== "string" || !planStatuses.has(raw.status)) {
    throw new Error(`status must be one of: ${[...planStatuses].join(", ")}`);
  }

  let modifiers = [];
  if (raw.modifiers !== undefined) {
    if (!Array.isArray(raw.modifiers)) {
      throw new Error("modifiers must be an array");
    }
    const seen = new Set();
    for (const mod of raw.modifiers) {
      if (typeof mod !== "string" || !VALID_MODIFIERS.has(mod)) {
        throw new Error(`unknown modifier: ${String(mod)}`);
      }
      if (seen.has(mod)) {
        throw new Error(`duplicate modifier: ${mod}`);
      }
      seen.add(mod);
    }
    modifiers = [...raw.modifiers];
  }

  let baseSha = null;
  if (raw.baseSha !== undefined && raw.baseSha !== null) {
    if (typeof raw.baseSha !== "string" || (raw.baseSha !== "unborn" && !HEX_SHA_RE.test(raw.baseSha))) {
      throw new Error("baseSha must be null, 'unborn', or a 7-40 char hex SHA");
    }
    baseSha = raw.baseSha;
  }

  let branch = null;
  if (raw.branch !== undefined && raw.branch !== null) {
    if (typeof raw.branch !== "string" || raw.branch.length === 0 || raw.branch.length > 255 || CONTROL_CHARS_RE.test(raw.branch)) {
      throw new Error("branch must be null or a non-empty string of at most 255 characters without control characters");
    }
    branch = raw.branch;
  }

  let trackerIds = [];
  if (raw.trackerIds !== undefined) {
    if (!Array.isArray(raw.trackerIds)) {
      throw new Error("trackerIds must be an array of strings");
    }
    for (const id of raw.trackerIds) {
      if (typeof id !== "string" || id.trim().length === 0 || CONTROL_CHARS_RE.test(id)) {
        throw new Error("trackerIds entries must be non-empty strings without control characters");
      }
    }
    trackerIds = [...raw.trackerIds];
  }

  let planReviewVerdict = null;
  if (raw.planReviewVerdict !== undefined && raw.planReviewVerdict !== null) {
    if (typeof raw.planReviewVerdict !== "string" || !VALID_PLAN_REVIEW_VERDICTS.has(raw.planReviewVerdict)) {
      throw new Error(`planReviewVerdict must be null or one of: ${[...VALID_PLAN_REVIEW_VERDICTS].join(", ")}`);
    }
    planReviewVerdict = raw.planReviewVerdict;
  }

  const planPath = validateRelativeActivePath(raw.planPath, "planPath");

  if (!legacy && raw.handoffPath !== undefined && raw.handoffPath !== null) {
    throw new Error("handoffPath is no longer supported; remove it");
  }

  let briefPaths = [];
  if (raw.briefPaths !== undefined) {
    if (!Array.isArray(raw.briefPaths)) {
      throw new Error("briefPaths must be an array");
    }
    briefPaths = raw.briefPaths.map((p) => validateRelativeActivePath(p, "briefPaths", { requireBriefsPrefix: true }));
  }

  const manifest = {
    version,
    sliceId: raw.sliceId,
    title,
    goalArchetype: raw.goalArchetype,
    executionMode: raw.executionMode,
    status: raw.status,
    modifiers,
    baseSha,
    branch,
    trackerIds,
    planReviewVerdict,
    planPath,
    briefPaths,
  };

  if (raw.createdAt !== undefined) {
    if (typeof raw.createdAt !== "string") throw new Error("createdAt must be a string");
    manifest.createdAt = raw.createdAt;
  }
  if (raw.updatedAt !== undefined) {
    if (typeof raw.updatedAt !== "string") throw new Error("updatedAt must be a string");
    manifest.updatedAt = raw.updatedAt;
  }
  if (raw.archivedAt !== undefined) {
    if (typeof raw.archivedAt !== "string") throw new Error("archivedAt must be a string");
    manifest.archivedAt = raw.archivedAt;
  }
  if (raw.archiveReason !== undefined) {
    if (typeof raw.archiveReason !== "string") throw new Error("archiveReason must be a string");
    manifest.archiveReason = raw.archiveReason;
  }

  return manifest;
}

function loadManifestFile(manifestPath, options) {
  let rawText;
  try {
    rawText = fs.readFileSync(manifestPath, "utf8");
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
  try {
    return { manifest: validateManifest(JSON.parse(stripBom(rawText)), options) };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err), invalid: true };
  }
}

export function readActiveManifest(cwd) {
  const root = resolveWorkspaceRoot(cwd);
  const stateDir = path.join(root, WORKSPACE_STATE_DIR);
  const activeDir = path.join(stateDir, ACTIVE_DIR);
  const manifestPath = path.join(activeDir, MANIFEST_FILE);

  try {
    const stateStat = assertContainedEntry(root, WORKSPACE_STATE_DIR, "dir", WORKSPACE_STATE_DIR);
    if (!stateStat) return null;
    const activeStat = assertContainedEntry(stateDir, ACTIVE_DIR, "dir", `${WORKSPACE_STATE_DIR}/${ACTIVE_DIR}`);
    if (!activeStat) return null;
    const fileStat = assertContainedEntry(activeDir, MANIFEST_FILE, "file", `${WORKSPACE_STATE_DIR}/${ACTIVE_DIR}/${MANIFEST_FILE}`);
    if (!fileStat) return null;
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err), path: manifestPath };
  }

  const loaded = loadManifestFile(manifestPath, { legacy: true });
  if (loaded.manifest) return { manifest: loaded.manifest, path: manifestPath, stateDir };
  if (loaded.invalid) return { error: loaded.error, path: manifestPath, invalid: true };
  return { error: loaded.error, path: manifestPath };
}

function archiveSupersededOrThrow(cwd) {
  const archived = archiveActivePlan(cwd, { reason: "superseded" });
  if (!archived.archived) {
    throw new Error(`failed to archive prior active plan: ${archived.error ?? "unknown error"}`);
  }
  return archived;
}

export function writeActiveManifest(cwd, manifestInput, { replace = false } = {}) {
  const candidate = validateManifest({ version: 1, ...manifestInput });
  if (!UPDATABLE_STATUSES.has(candidate.status)) {
    throw new Error(`active manifest status must be one of: ${[...UPDATABLE_STATUSES].join(", ")}`);
  }
  if (candidate.archivedAt !== undefined || candidate.archiveReason !== undefined) {
    throw new Error("active manifest must not include archivedAt or archiveReason");
  }
  let dirs = ensureWorkspaceStateDir(cwd);
  let manifestPath = path.join(dirs.activeDir, MANIFEST_FILE);
  let preservedCreatedAt = null;
  let archivedPrevious = null;

  const existing = readActiveManifest(cwd);
  if (existing && replace) {
    archivedPrevious = archiveSupersededOrThrow(cwd);
    dirs = ensureWorkspaceStateDir(cwd);
    manifestPath = path.join(dirs.activeDir, MANIFEST_FILE);
  } else if (existing) {
    if (existing.error) {
      const hint = existing.invalid
        ? '; run "node <plugin-root>/scripts/ignis-workspace.mjs archive" to move it aside, or pass --replace'
        : "";
      throw new Error(`cannot overwrite invalid active manifest: ${existing.error}${hint}`);
    }
    if (existing.manifest.sliceId !== candidate.sliceId) {
      throw new Error(`active plan "${existing.manifest.sliceId}" already exists; pass replace: true to supersede it`);
    }
    if (typeof existing.manifest.createdAt === "string") {
      preservedCreatedAt = existing.manifest.createdAt;
    }
  }

  const now = new Date().toISOString();
  const manifest = validateManifest({
    ...candidate,
    version: 1,
    createdAt: preservedCreatedAt ?? now,
    updatedAt: now,
  });

  assertContainedEntry(dirs.activeDir, MANIFEST_FILE, "file", `${WORKSPACE_STATE_DIR}/${ACTIVE_DIR}/${MANIFEST_FILE}`);
  writePrivateFileAtomic(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  return { manifest, path: manifestPath, stateDir: dirs.stateDir, archivedPrevious };
}

function archiveExistingActive(cwd, stateDir) {
  const activeDir = path.join(stateDir, ACTIVE_DIR);
  const activeStat = assertContainedEntry(stateDir, ACTIVE_DIR, "dir", `${WORKSPACE_STATE_DIR}/${ACTIVE_DIR}`);
  if (!activeStat) return { archivedPrevious: null, previousManifestText: null };

  const manifestStat = assertContainedEntry(activeDir, MANIFEST_FILE, null, `${WORKSPACE_STATE_DIR}/${ACTIVE_DIR}/${MANIFEST_FILE}`);
  if (manifestStat?.isFile()) {
    let previousManifestText = null;
    try {
      previousManifestText = fs.readFileSync(path.join(activeDir, MANIFEST_FILE), "utf8");
    } catch {}
    return { archivedPrevious: archiveSupersededOrThrow(cwd), previousManifestText };
  }

  const entries = fs.readdirSync(activeDir);
  let removable = entries.length === 0;
  if (entries.length === 1 && entries[0] === BRIEFS_DIR) {
    const briefsPath = path.join(activeDir, BRIEFS_DIR);
    const briefsStat = assertContainedEntry(activeDir, BRIEFS_DIR, null, `${WORKSPACE_STATE_DIR}/${ACTIVE_DIR}/${BRIEFS_DIR}`);
    removable = Boolean(briefsStat) && briefsStat.isDirectory() && fs.readdirSync(briefsPath).length === 0;
  }
  if (removable) {
    if (entries.length === 1) fs.rmdirSync(path.join(activeDir, BRIEFS_DIR));
    fs.rmdirSync(activeDir);
    return { archivedPrevious: null, previousManifestText: null };
  }

  const archiveRoot = ensureContainedDir(stateDir, ARCHIVE_DIR, `${WORKSPACE_STATE_DIR}/${ARCHIVE_DIR}`);
  const archiveDir = nextArchiveDir(archiveRoot, formatUtcStamp(new Date()), "invalid");
  renameWithRetry(activeDir, archiveDir);
  return { archivedPrevious: { archived: true, archiveDir, manifest: null, invalid: true }, previousManifestText: null };
}

export function prepareActivePlan(cwd, { manifest, planText, briefs = [] } = {}) {
  if (!isPlainObject(manifest)) {
    throw new Error("manifest must be a plain JSON object");
  }
  if (typeof planText !== "string" || planText.length === 0) {
    throw new Error("planText must be a non-empty string");
  }
  if (!Array.isArray(briefs)) {
    throw new Error("briefs must be an array");
  }

  const seenTaskIds = new Set();
  const briefEntries = [];
  for (const brief of briefs) {
    if (!isPlainObject(brief)) {
      throw new Error("briefs entries must be plain objects with taskId and text");
    }
    const taskId = brief.taskId;
    if (typeof taskId !== "string" || !TASK_ID_RE.test(taskId) || taskId.endsWith(".") || WINDOWS_RESERVED_RE.test(taskId)) {
      throw new Error("brief taskId must match /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/, not end with '.', and not be a Windows reserved name");
    }
    const foldedTaskId = taskId.toLowerCase();
    if (seenTaskIds.has(foldedTaskId)) {
      throw new Error(`duplicate brief taskId: ${taskId}`);
    }
    seenTaskIds.add(foldedTaskId);
    if (typeof brief.text !== "string" || brief.text.length === 0) {
      throw new Error("brief text must be a non-empty string");
    }
    briefEntries.push({ taskId, text: brief.text });
  }

  const status = manifest.status === undefined ? "prepared" : manifest.status;
  if (status !== "prepared") {
    throw new Error('status must be "prepared"');
  }
  if (manifest.archivedAt !== undefined || manifest.archiveReason !== undefined) {
    throw new Error("active manifest must not include archivedAt or archiveReason");
  }

  const briefPaths = briefEntries.map(({ taskId }) => `${BRIEFS_DIR}/${taskId}.md`);
  const now = new Date().toISOString();
  const finalManifest = validateManifest({
    ...manifest,
    version: 1,
    status,
    planPath: "plan.md",
    briefPaths,
    createdAt: now,
    updatedAt: now,
  });

  const { stateDir } = ensureStateDir(cwd);
  const activeDir = path.join(stateDir, ACTIVE_DIR);
  const stagingDir = path.join(stateDir, `.staging-${process.pid}-${crypto.randomBytes(6).toString("hex")}`);
  fs.mkdirSync(stagingDir, { mode: 0o700 });
  let archivedPrevious = null;
  let previousManifestText = null;
  try {
    writePrivateFileAtomic(path.join(stagingDir, MANIFEST_FILE), `${JSON.stringify(finalManifest, null, 2)}\n`);
    writePrivateFileAtomic(path.join(stagingDir, "plan.md"), planText);
    fs.mkdirSync(path.join(stagingDir, BRIEFS_DIR), { mode: 0o700 });
    for (const { taskId, text } of briefEntries) {
      writePrivateFileAtomic(path.join(stagingDir, BRIEFS_DIR, `${taskId}.md`), text);
    }

    ({ archivedPrevious, previousManifestText } = archiveExistingActive(cwd, stateDir));

    try {
      renameWithRetry(stagingDir, activeDir);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (!archivedPrevious?.archiveDir) {
        throw new Error(`failed to activate prepared plan: ${message}`);
      }
      try {
        renameWithRetry(archivedPrevious.archiveDir, activeDir);
      } catch (restoreErr) {
        const restoreMessage = restoreErr instanceof Error ? restoreErr.message : String(restoreErr);
        throw new Error(
          `failed to activate prepared plan: ${message}; prior plan archived at ${archivedPrevious.archiveDir} (restore failed: ${restoreMessage})`
        );
      }
      try {
        fs.rmdirSync(path.join(stateDir, ARCHIVE_DIR));
      } catch {}
      if (archivedPrevious.manifest && previousManifestText !== null) {
        try {
          writePrivateFileAtomic(path.join(activeDir, MANIFEST_FILE), previousManifestText);
        } catch (restoreErr) {
          const restoreMessage = restoreErr instanceof Error ? restoreErr.message : String(restoreErr);
          throw new Error(
            `failed to activate prepared plan: ${message}; the earlier plan is back in ${WORKSPACE_STATE_DIR}/${ACTIVE_DIR} but its manifest still reads archived (manifest restore failed: ${restoreMessage}); run set-status prepared or set-status in_progress to reactivate it`
          );
        }
      }
      throw new Error(`failed to activate prepared plan: ${message}; the earlier plan was restored`);
    }
  } catch (err) {
    fs.rmSync(stagingDir, { recursive: true, force: true });
    throw err;
  }

  return {
    manifest: finalManifest,
    path: path.join(stateDir, ACTIVE_DIR, MANIFEST_FILE),
    stateDir,
    archivedPrevious,
  };
}

export function updateActiveStatus(cwd, nextStatus) {
  if (typeof nextStatus !== "string" || !UPDATABLE_STATUSES.has(nextStatus)) {
    throw new Error(`status must be one of: ${[...UPDATABLE_STATUSES].join(", ")}`);
  }
  const current = readActiveManifest(cwd);
  if (!current) {
    throw new Error("no active plan manifest found");
  }
  if (current.error) {
    throw new Error(`invalid active manifest: ${current.error}`);
  }
  const currentStatus = current.manifest.status;
  if (!ALLOWED_STATUS_TRANSITIONS.get(currentStatus)?.has(nextStatus)) {
    throw new Error(`invalid status transition: ${currentStatus} -> ${nextStatus}`);
  }
  const { archivedAt: _archivedAt, archiveReason: _archiveReason, ...baseManifest } = current.manifest;
  const updated = validateManifest({
    ...baseManifest,
    status: nextStatus,
    updatedAt: new Date().toISOString(),
  }, { legacy: true });
  writePrivateFileAtomic(current.path, `${JSON.stringify(updated, null, 2)}\n`);
  return { manifest: updated, path: current.path, stateDir: current.stateDir };
}

export function readActiveFile(cwd, relativePath) {
  const cleanRel = validateRelativeActivePath(relativePath, "relativePath");
  const root = resolveWorkspaceRoot(cwd);
  const stateDir = path.join(root, WORKSPACE_STATE_DIR);
  const activeDir = path.join(stateDir, ACTIVE_DIR);

  const stateStat = assertContainedEntry(root, WORKSPACE_STATE_DIR, "dir", WORKSPACE_STATE_DIR);
  if (!stateStat) throw new Error(`workspace state directory not found: ${stateDir}`);
  const activeStat = assertContainedEntry(stateDir, ACTIVE_DIR, "dir", `${WORKSPACE_STATE_DIR}/${ACTIVE_DIR}`);
  if (!activeStat) throw new Error(`active plan directory not found: ${activeDir}`);

  const segments = cleanRel.split("/");
  let currentDir = activeDir;
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    const isLast = i === segments.length - 1;
    const stat = assertContainedEntry(currentDir, seg, isLast ? "file" : "dir", `${WORKSPACE_STATE_DIR}/${ACTIVE_DIR}/${segments.slice(0, i + 1).join("/")}`);
    if (!stat) {
      throw new Error(`active file not found: ${cleanRel}`);
    }
    currentDir = path.join(currentDir, seg);
  }

  const realActive = fs.realpathSync.native(activeDir);
  const realTarget = fs.realpathSync.native(currentDir);
  if (!fold(realTarget).startsWith(fold(realActive + path.sep))) {
    throw new Error(`refusing uncontained active file: ${cleanRel}`);
  }

  return fs.readFileSync(currentDir, "utf8");
}

function validateArchiveReason(reason) {
  if (typeof reason !== "string") {
    throw new Error("archive reason must be a string");
  }
  if (CONTROL_CHARS_RE.test(reason)) {
    throw new Error("archive reason must not contain ASCII control characters");
  }
  const trimmed = reason.trim();
  if (trimmed.length === 0 || trimmed.length > 160) {
    throw new Error("archive reason must be a non-empty string of at most 160 characters");
  }
  return trimmed;
}

export function archiveActivePlan(cwd, { reason = "completed" } = {}) {
  const cleanReason = validateArchiveReason(reason);
  const root = resolveWorkspaceRoot(cwd);
  const stateDir = path.join(root, WORKSPACE_STATE_DIR);
  const activeDir = path.join(stateDir, ACTIVE_DIR);
  const manifestPath = path.join(activeDir, MANIFEST_FILE);

  const stateStat = assertContainedEntry(root, WORKSPACE_STATE_DIR, "dir", WORKSPACE_STATE_DIR);
  if (!stateStat) return { archived: false };
  const activeStat = assertContainedEntry(stateDir, ACTIVE_DIR, "dir", `${WORKSPACE_STATE_DIR}/${ACTIVE_DIR}`);
  if (!activeStat) return { archived: false };
  const fileStat = assertContainedEntry(activeDir, MANIFEST_FILE, "file", `${WORKSPACE_STATE_DIR}/${ACTIVE_DIR}/${MANIFEST_FILE}`);
  if (!fileStat) return { archived: false };

  const archiveRoot = ensureContainedDir(stateDir, ARCHIVE_DIR, `${WORKSPACE_STATE_DIR}/${ARCHIVE_DIR}`);

  const loaded = loadManifestFile(manifestPath, { legacy: true });
  if (!loaded.manifest && !loaded.invalid) {
    return { archived: false, error: loaded.error };
  }

  const now = new Date();
  const stamp = formatUtcStamp(now);

  if (!loaded.manifest) {
    const archiveDir = nextArchiveDir(archiveRoot, stamp, "invalid");
    try {
      renameWithRetry(activeDir, archiveDir);
    } catch (err) {
      return { archived: false, error: err instanceof Error ? err.message : String(err) };
    }
    return { archived: true, archiveDir, manifest: null, invalid: true };
  }

  const current = loaded.manifest;

  const archiveDir = nextArchiveDir(archiveRoot, stamp, current.sliceId);
  const archivedManifest = validateManifest({
    ...current,
    status: "archived",
    archiveReason: cleanReason,
    archivedAt: now.toISOString(),
    updatedAt: now.toISOString(),
  }, { legacy: true });

  try {
    renameWithRetry(activeDir, archiveDir);
  } catch (err) {
    return { archived: false, error: err instanceof Error ? err.message : String(err) };
  }

  try {
    writePrivateFileAtomic(path.join(archiveDir, MANIFEST_FILE), `${JSON.stringify(archivedManifest, null, 2)}\n`);
  } catch (err) {
    const writeErr = err instanceof Error ? err.message : String(err);
    try {
      renameWithRetry(archiveDir, activeDir);
    } catch (rollbackErr) {
      const rbMsg = rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr);
      return { archived: false, error: `${writeErr} (rollback failed: ${rbMsg})` };
    }
    return { archived: false, error: writeErr };
  }

  return { archived: true, archiveDir, manifest: archivedManifest };
}
