import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  VALID_DIFF_MODES,
  MAX_DIFF_PREVIEW_BYTES,
  WorkerError,
  truncateUtf8Buffer,
  validateWorkerId,
} from "./constants.mjs";
import { DIFF_FLAGS, gitEnv, gitToplevelAndHead, headSha, nestedReposField, removeDir } from "../lib/git-changes.mjs";
import { spawnSyncWithInput } from "../lib/spawn-input.mjs";

const FULL_PATCH_MAX_BUFFER = 64 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;
const NUL = Buffer.from([0]);
const SLASH = 0x2f;
const SUBMODULE_MODE = "160000";
const MAX_SNAPSHOT_NESTED_REPOS = 20;

function runGit(cwd, args, { env, input, timeoutMs = DEFAULT_TIMEOUT_MS, maxBuffer = FULL_PATCH_MAX_BUFFER, extraEnv } = {}) {
  return spawnSyncWithInput("git", ["-c", "core.quotePath=false", ...args], {
    cwd,
    env: { ...gitEnv(env), LC_ALL: "C", LANGUAGE: "C", GIT_OPTIONAL_LOCKS: "0", ...extraEnv },
    input,
    timeout: timeoutMs,
    maxBuffer,
    windowsHide: true,
  });
}

function gitError(res, action) {
  if (res.error) {
    return `git ${action}: ${res.error.message}`;
  }
  if (res.status !== 0) {
    const detail = res.stderr?.toString("utf8").trim() || `exit ${res.signal ?? res.status}`;
    return `git ${action} failed (exit ${res.status}): ${detail}`;
  }
  return null;
}

function firstLine(res) {
  return res.stdout.toString("utf8").replace(/\r?\n[\s\S]*$/, "");
}

function splitNul(buffer) {
  const parts = [];
  let start = 0;
  for (let end = buffer.indexOf(0, start); end !== -1; end = buffer.indexOf(0, start)) {
    if (end > start) parts.push(buffer.subarray(start, end));
    start = end + 1;
  }
  if (start < buffer.length) parts.push(buffer.subarray(start));
  return parts;
}

function parseRawZ(buffer) {
  const parts = splitNul(buffer).map((buf) => buf.toString("utf8"));
  const files = [];
  const submodules = [];
  let i = 0;
  while (i < parts.length) {
    const [oldMode, newMode, , , status] = parts[i++].slice(1).split(" ");
    const oldPath = /^[RC]/.test(status) ? parts[i++] : null;
    const filePath = parts[i++];
    files.push({ path: filePath, status });
    if (oldMode === SUBMODULE_MODE || newMode === SUBMODULE_MODE) {
      submodules.push(...(status.startsWith("R") ? [oldPath] : []), filePath);
    }
  }
  return { files, submodules };
}

function resolveCanonicalPath(targetPath) {
  let current = path.resolve(targetPath);
  const missing = [];
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) break;
    missing.push(path.basename(current));
    current = parent;
  }
  const realBase = fs.existsSync(current) ? fs.realpathSync(current) : current;
  return missing.length > 0 ? path.join(realBase, ...missing.reverse()) : realBase;
}

function isStrictlyInside(rootDir, targetPath) {
  const canonRoot = resolveCanonicalPath(rootDir);
  const canonTarget = resolveCanonicalPath(targetPath);
  const rootCmp = process.platform === "win32" ? canonRoot.toLowerCase() : canonRoot;
  const targetCmp = process.platform === "win32" ? canonTarget.toLowerCase() : canonTarget;
  const rel = path.relative(rootCmp, targetCmp);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function repoHashFor(canonicalRepoRoot) {
  const key = process.platform === "win32" ? canonicalRepoRoot.toLowerCase() : canonicalRepoRoot;
  return createHash("sha256").update(key).digest("hex").slice(0, 16);
}

function pathspecsWithout(names, worktreePath, env) {
  if (names.length === 0) return [];
  const ignoresCase = firstLine(runGit(worktreePath, ["config", "--type=bool", "core.ignoreCase"], { env })) === "true";
  return names.map((name) => `:(top,exclude,literal${ignoresCase ? ",icase" : ""})${name}`);
}

function collectWorktreeDiff({ worktreePath, baseRef = "HEAD", maxBytes = MAX_DIFF_PREVIEW_BYTES, leaveOutSubmodules = false, redact, env }) {
  if (typeof worktreePath !== "string" || !worktreePath.trim()) {
    throw new WorkerError("validation", "worktreePath must be a non-empty string");
  }
  let scratch = null;
  try {
    const listed = runGit(worktreePath, ["ls-files", "--others", "--exclude-standard", "-z"], { env });
    const listErr = gitError(listed, "ls-files");
    if (listErr) throw new Error(listErr);
    const untracked = splitNul(listed.stdout);
    const entries = untracked.filter((entry) => entry[entry.length - 1] !== SLASH);
    const nestedRepos = untracked
      .filter((entry) => entry[entry.length - 1] === SLASH)
      .map((entry) => entry.toString("utf8", 0, entry.length - 1));

    scratch = fs.mkdtempSync(path.join(os.tmpdir(), "ignis-wt-index-"));
    const indexCopy = path.join(scratch, "index");
    const located = runGit(worktreePath, ["rev-parse", "--git-path", "index"], { env });
    const locateErr = gitError(located, "rev-parse --git-path index");
    if (locateErr) throw new Error(locateErr);
    const realIndex = path.resolve(worktreePath, firstLine(located));
    if (fs.existsSync(realIndex)) {
      const stat = fs.statSync(realIndex);
      fs.copyFileSync(realIndex, indexCopy);
      fs.utimesSync(indexCopy, stat.atime, stat.mtime);
    }

    const indexEnv = { GIT_INDEX_FILE: indexCopy };
    if (entries.length > 0) {
      const added = runGit(worktreePath, ["add", "-N", "--pathspec-from-file=-", "--pathspec-file-nul"], {
        env,
        input: Buffer.concat(entries.flatMap((entry) => [entry, NUL])),
        extraEnv: { ...indexEnv, GIT_LITERAL_PATHSPECS: "1" },
      });
      const addErr = gitError(added, "add -N");
      if (addErr) throw new Error(addErr);
    }

    const rawRes = runGit(worktreePath, ["diff", ...DIFF_FLAGS, "--raw", "-z", baseRef, "--"], {
      env,
      extraEnv: indexEnv,
    });
    const rawErr = gitError(rawRes, "diff --raw");
    if (rawErr) throw new Error(rawErr);
    const { files, submodules } = parseRawZ(rawRes.stdout);

    const statRes = runGit(
      worktreePath,
      ["diff", ...DIFF_FLAGS, "--stat", baseRef, "--"],
      { env, extraEnv: indexEnv },
    );
    const statErr = gitError(statRes, "diff --stat");
    if (statErr) throw new Error(statErr);
    const stat = statRes.stdout.toString("utf8").trimEnd();

    const patchPaths = leaveOutSubmodules ? pathspecsWithout(submodules, worktreePath, env) : [];
    const diffRes = runGit(worktreePath, ["diff", ...DIFF_FLAGS, "--binary", baseRef, "--", ...patchPaths], {
      env,
      extraEnv: { ...indexEnv, GIT_LITERAL_PATHSPECS: "0" },
    });
    const diffErr = gitError(diffRes, "diff --binary");
    if (diffErr) throw new Error(diffErr);

    const patchBuf = diffRes.stdout;
    const shownBuf = redact ? Buffer.from(redact(patchBuf.toString("utf8"))) : patchBuf;
    const bytes = shownBuf.length;
    const truncated = Number.isFinite(maxBytes) && bytes > maxBytes;
    const patch = truncated ? truncateUtf8Buffer(shownBuf, maxBytes) : shownBuf.toString("utf8");

    return { files, submodules, nestedRepos, stat, patch, patchBuf, truncated, bytes };
  } finally {
    if (scratch) removeDir(scratch);
  }
}

export function worktreeRootDir(dataDir) {
  if (typeof dataDir !== "string" || !dataDir.trim()) {
    throw new WorkerError("validation", "dataDir must be a non-empty string");
  }
  return path.join(dataDir, "worktrees");
}

export function createWorktree({ dataDir, repoRoot, workerId, env } = {}) {
  validateWorkerId(workerId);
  const rootDir = worktreeRootDir(dataDir);
  if (typeof repoRoot !== "string" || !repoRoot.trim()) {
    throw new WorkerError("validation", "repoRoot must be a non-empty string");
  }

  const cleanEnv = gitEnv(env);
  const top = gitToplevelAndHead(repoRoot, { env: cleanEnv });
  if (top.notGit) {
    throw new WorkerError("validation", `Not a git repository: ${repoRoot}`);
  }
  if (top.error || !top.root) {
    throw new Error(top.error?.message || `Unable to resolve git repository: ${repoRoot}`);
  }

  const resolvedRepoRoot = resolveCanonicalPath(top.root);
  const baseSha = top.headSha;
  if (baseSha === "unborn") {
    throw new WorkerError("validation", `Cannot create worktree for repository with unborn HEAD: ${resolvedRepoRoot}`);
  }

  const repoHash = repoHashFor(resolvedRepoRoot);
  const worktreePath = path.join(rootDir, repoHash, workerId);
  if (fs.existsSync(worktreePath)) {
    throw new WorkerError("conflict", `Worktree already exists: ${worktreePath}`);
  }

  fs.mkdirSync(path.dirname(worktreePath), { recursive: true });
  const added = runGit(resolvedRepoRoot, ["worktree", "add", "--detach", worktreePath, "HEAD"], { env: cleanEnv });
  const addErr = gitError(added, "worktree add");
  if (addErr) {
    throw new Error(addErr);
  }

  return { worktreePath, repoRoot: resolvedRepoRoot, baseSha };
}

export function mergeBaseWithMain({ worktreePath, env }) {
  const listed = runGit(worktreePath, ["worktree", "list", "--porcelain"], { env });
  const listErr = gitError(listed, "worktree list");
  if (listErr) throw new Error(listErr);
  const [main] = listed.stdout.toString("utf8").split("\n\n");
  const mainHead = /^HEAD ([0-9a-f]+)$/m.exec(main)?.[1];
  if (!mainHead) return "HEAD";
  const base = runGit(worktreePath, ["merge-base", "HEAD", mainHead], { env });
  if (base.error) throw new Error(gitError(base, "merge-base"));
  return base.status === 0 ? firstLine(base) : "HEAD";
}

export function diffWorktree({ worktreePath, baseSha, maxBytes = MAX_DIFF_PREVIEW_BYTES, redact, env } = {}) {
  const { files, stat, patch, truncated, bytes, nestedRepos } = collectWorktreeDiff({
    worktreePath,
    baseRef: baseSha || "HEAD",
    maxBytes,
    redact,
    env,
  });
  return { files, stat, patch, truncated, bytes, ...nestedReposField({ nestedRepos }) };
}

export function capNestedRepos(diff) {
  const more = (diff?.nestedRepos?.length ?? 0) - MAX_SNAPSHOT_NESTED_REPOS;
  if (more <= 0) return diff;
  return { ...diff, nestedRepos: diff.nestedRepos.slice(0, MAX_SNAPSHOT_NESTED_REPOS), nestedReposMore: more };
}

export function applyWorktreeDiff({ repoRoot, worktreePath, baseSha, mode = "diff", redact, env } = {}) {
  if (typeof mode !== "string" || !VALID_DIFF_MODES.has(mode)) {
    throw new WorkerError("validation", `Invalid diff mode: ${String(mode)}`);
  }

  if (mode === "diff") {
    const diffResult = diffWorktree({ worktreePath, baseSha, redact, env });
    return { ok: true, mode: "diff", ...diffResult };
  }

  const cleanEnv = gitEnv(env);
  const { files, submodules, nestedRepos, patchBuf } = collectWorktreeDiff({
    worktreePath,
    baseRef: baseSha || "HEAD",
    maxBytes: Infinity,
    leaveOutSubmodules: true,
    env: cleanEnv,
  });
  const answer = {
    files,
    ...(submodules.length > 0 ? { submodulesNotApplied: submodules } : {}),
    ...nestedReposField({ nestedRepos }),
  };

  const currentHeadSha = headSha(repoRoot, { env: cleanEnv });
  const baseDrifted = typeof baseSha === "string" && baseSha.length > 0 ? currentHeadSha !== baseSha : false;

  if (patchBuf.length === 0) {
    return { ok: true, mode, baseDrifted, ...answer };
  }

  const checkRes = runGit(repoRoot, ["apply", "--check", "--binary"], { env: cleanEnv, input: patchBuf });
  const checkErr = gitError(checkRes, "apply --check --binary");
  if (checkErr) {
    return { ok: false, mode, baseDrifted, error: checkErr };
  }

  if (mode === "check") {
    return { ok: true, mode: "check", baseDrifted, ...answer };
  }

  const applyRes = runGit(repoRoot, ["apply", "--binary"], { env: cleanEnv, input: patchBuf });
  const applyErr = gitError(applyRes, "apply --binary");
  if (applyErr) {
    return { ok: false, mode: "apply", baseDrifted, error: applyErr };
  }

  return { ok: true, mode: "apply", baseDrifted, ...answer };
}

export function removeWorktree({ dataDir, repoRoot, worktreePath, env } = {}) {
  const rootDir = worktreeRootDir(dataDir);
  if (typeof worktreePath !== "string" || !worktreePath.trim()) {
    throw new WorkerError("validation", "worktreePath must be a non-empty string");
  }
  if (!isStrictlyInside(rootDir, worktreePath)) {
    throw new WorkerError("validation", `Path traversal refused: ${worktreePath} is outside ${rootDir}`);
  }

  const cleanEnv = gitEnv(env);
  runGit(repoRoot, ["worktree", "remove", "--force", worktreePath], { env: cleanEnv });
  const removed = removeDir(worktreePath);
  runGit(repoRoot, ["worktree", "prune"], { env: cleanEnv });
  return removed;
}
