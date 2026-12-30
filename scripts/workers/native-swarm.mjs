import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  MAX_BOARD_MESSAGES,
  MAX_DIFF_PREVIEW_BYTES,
  MAX_EVENTS_PER_WORKER,
  MAX_TRANSCRIPT_TAIL_BYTES,
  NATIVE_MEMBER_ID_RE,
  SWARM_ID_RE,
  normalizeHostPath,
  redactSecretValues,
} from "./constants.mjs";
import { readNativeTranscript } from "./native-transcript.mjs";
import { capNestedRepos, diffWorktree, mergeBaseWithMain } from "./worktree.mjs";
import { gitEnv, gitToplevel } from "../lib/git-changes.mjs";

const HOST_DATA_DIRS = ["antigravity", "antigravity-cli"];
const CWD_PREFERENCE_WINDOW_MS = 60_000;
export const DIFF_CACHE_TTL_MS = 10_000;
const MAX_TRANSCRIPT_CACHE_ENTRIES = 64;
const MAX_DIFF_CACHE_ENTRIES = 64;
const MAX_RESPONSE_PREVIEW_CHARS = 2000;
const MAX_ANNOTATION_BYTES = 16 * 1024;
const ANNOTATION_TOKEN_RE =
  /\s+|#[^\n]*|"[^"\\\n]*(?:\\[^\n][^"\\\n]*)*"|'[^'\\\n]*(?:\\[^\n][^'\\\n]*)*'|\w+|[^"'\w\s#]/y;
const ANNOTATION_ESCAPES = new Map([
  ["n", "\n"],
  ["r", "\r"],
  ["t", "\t"],
  ['"', '"'],
  ["'", "'"],
  ["\\", "\\"],
]);
const BOARD_TIME_RE = /^(\d{4}-\d\d-\d\d)[ T](\d\d:\d\d(?::\d\d(?:\.\d+)?)?) ?(Z|[+-]\d\d:?\d\d)?$/i;
const TRANSCRIPT_FILES = ["transcript_full.jsonl", "transcript.jsonl"];
const SHARE_WORKSPACE_MODES = new Set(["share", "branch"]);
const STOPPED_TOKENS = new Set(["KILLED", "STOPPED", "DEAD", "EXITED", "TERMINATED"]);
const WORKING_TOKENS = new Set(["WORKING", "BUSY"]);
const WAITING_TOKENS = new Set(["WAITING", "IDLE", "PARKED"]);
const WORKING_ACTIVITIES = new Set(["working", "running", "busy"]);
const WAITING_ACTIVITIES = new Set(["mentions", "waiting", "idle", "all", "board", "sleep"]);

const transcriptCache = new Map();
const diffCache = new Map();

function nonEmptyString(value) {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : "";
}

function nonNegativeInt(value) {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? Math.trunc(num) : 0;
}

function truncateChars(text, maxChars) {
  if (typeof text !== "string") return "";
  return text.length <= maxChars ? text : text.slice(0, maxChars);
}

function zeroNativeUsage() {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cachedReadTokens: 0,
    totalTokens: 0,
    estimatedCostUsd: null,
  };
}

function lruGet(cache, key) {
  if (!cache.has(key)) return undefined;
  const value = cache.get(key);
  cache.delete(key);
  cache.set(key, value);
  return value;
}

function lruSet(cache, key, value, maxEntries) {
  if (cache.has(key)) cache.delete(key);
  cache.set(key, value);
  while (cache.size > maxEntries) {
    const oldestKey = cache.keys().next().value;
    cache.delete(oldestKey);
  }
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function tryRealpath(targetPath) {
  try {
    return typeof fs.realpathSync.native === "function"
      ? fs.realpathSync.native(targetPath)
      : fs.realpathSync(targetPath);
  } catch {
    return targetPath;
  }
}

function normalizeComparePath(rawPath, platform = process.platform) {
  const normalized = normalizeHostPath(rawPath, platform);
  if (!normalized) return "";
  const resolved = path.resolve(normalized);
  const canonical = platform === process.platform ? tryRealpath(resolved) : resolved;
  return platform === "win32" ? canonical.toLowerCase() : canonical;
}

function isStrictlyInside(canonicalRoot, canonicalTarget) {
  const rootCmp = process.platform === "win32" ? canonicalRoot.toLowerCase() : canonicalRoot;
  const targetCmp = process.platform === "win32" ? canonicalTarget.toLowerCase() : canonicalTarget;
  const rel = path.relative(rootCmp, targetCmp);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function isSameOrInsidePath(basePath, candidatePath, platform = process.platform) {
  const baseCmp = normalizeComparePath(basePath, platform);
  const candCmp = normalizeComparePath(candidatePath, platform);
  if (!baseCmp || !candCmp) return false;
  if (baseCmp === candCmp) return true;
  const rel = path.relative(baseCmp, candCmp);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function isExistingDirectory(dirPath) {
  if (typeof dirPath !== "string" || !dirPath) return false;
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function resolveBrainDirs(options = {}) {
  const explicit = nonEmptyString(options.brainDir);
  if (explicit) return [explicit];
  const env = options.env && typeof options.env === "object" ? options.env : process.env;
  const fromEnv = nonEmptyString(env?.IGNIS_SWARM_BRAIN_DIR);
  if (fromEnv) return [fromEnv];
  const home = nonEmptyString(env?.HOME) || nonEmptyString(env?.USERPROFILE) || os.homedir();
  return home ? HOST_DATA_DIRS.map((name) => path.join(home, ".gemini", name, "brain")) : [];
}

function canonicalDirectory(dir) {
  try {
    const canonical = fs.realpathSync(dir);
    return fs.statSync(canonical).isDirectory() ? canonical : null;
  } catch {
    return null;
  }
}

function resolveGitEnv(env) {
  if (env && typeof env === "object" && (nonEmptyString(env.PATH) || nonEmptyString(env.Path))) {
    return gitEnv(env);
  }
  return gitEnv(process.env);
}

function resolveSafeBrainPath(canonicalBrainDir, segments, kind) {
  try {
    const candidate = path.resolve(canonicalBrainDir, ...segments);
    const realPath = fs.realpathSync(candidate);
    if (!isStrictlyInside(canonicalBrainDir, realPath)) {
      return null;
    }
    const stat = fs.statSync(realPath);
    if (kind === "file" && !stat.isFile()) return null;
    if (kind === "dir" && !stat.isDirectory()) return null;
    return { realPath, stat };
  } catch {
    return null;
  }
}

function readSafeJsonObject(canonicalBrainDir, segments) {
  const safe = resolveSafeBrainPath(canonicalBrainDir, segments, "file");
  if (!safe) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(safe.realPath, "utf8"));
    if (!isPlainObject(parsed)) return null;
    return { data: parsed, mtimeMs: safe.stat.mtimeMs };
  } catch {
    return null;
  }
}

function decodeAnnotationText(quoted) {
  const bytes = quoted.slice(1, -1).replace(/\\(?:([0-7]{1,3})|([^]))/g, (whole, octal, char) => {
    if (octal) return String.fromCharCode(parseInt(octal, 8) & 0xff);
    if (!ANNOTATION_ESCAPES.has(char)) throw new Error("unknown escape: " + whole);
    return ANNOTATION_ESCAPES.get(char);
  });
  const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(bytes, "latin1"));
  return text.replace(/[\p{Cc}\s]+/gu, " ").trim();
}

function parseAnnotationTitle(source) {
  let depth = 0;
  let beforeLast = "";
  let last = "";
  for (let index = 0; index < source.length; ) {
    ANNOTATION_TOKEN_RE.lastIndex = index;
    const token = ANNOTATION_TOKEN_RE.exec(source)?.[0];
    if (!token) return "";
    index += token.length;
    if (/^[\s#]/.test(token)) continue;
    if (depth === 0 && beforeLast === "title" && last === ":" && /^["']/.test(token)) {
      return decodeAnnotationText(token);
    }
    if (token === "{" || token === "<" || token === "[") depth += 1;
    if (token === "}" || token === ">" || token === "]") depth -= 1;
    if (depth < 0) return "";
    beforeLast = last;
    last = token;
  }
  return "";
}

function readAnnotationTitle(brainDir, swarmId) {
  try {
    const hostDir = fs.realpathSync(path.dirname(path.resolve(brainDir)));
    const annotations = resolveSafeBrainPath(hostDir, ["annotations"], "dir");
    const safe = annotations && resolveSafeBrainPath(annotations.realPath, [swarmId + ".pbtxt"], "file");
    if (!safe || safe.stat.size > MAX_ANNOTATION_BYTES) return "";
    return parseAnnotationTitle(fs.readFileSync(safe.realPath, "latin1"));
  } catch {
    return "";
  }
}

function normalizeWorkspaceMode(raw) {
  const value = nonEmptyString(raw).toLowerCase();
  if (value === "share" || value === "branch" || value === "inherit") return value;
  return "inherit";
}

function normalizeMemberState(member) {
  if (!isPlainObject(member)) return "stopped";
  if (member.killed === true) return "stopped";

  const desired = nonEmptyString(member.desired_state ?? member.desiredState).toUpperCase();
  if (STOPPED_TOKENS.has(desired)) return "stopped";

  const primary = nonEmptyString(member.phase ?? member.state ?? member.status ?? desired).toUpperCase();
  if (STOPPED_TOKENS.has(primary)) return "stopped";
  if (WORKING_TOKENS.has(primary)) return "working";
  if (WAITING_TOKENS.has(primary)) return "waiting";

  if (typeof member.working === "boolean") {
    return member.working ? "working" : "waiting";
  }

  const activity = nonEmptyString(
    member.wake_mode ?? member.wakeMode ?? member.parked_on ?? member.parkedOn ?? member.activity,
  ).toLowerCase();
  if (WORKING_ACTIVITIES.has(activity)) return "working";
  if (WAITING_ACTIVITIES.has(activity)) return "waiting";

  return "waiting";
}

function extractRawMembers(membersData) {
  if (!isPlainObject(membersData)) return [];
  const raw = membersData.members;
  const entries = [];
  if (isPlainObject(raw)) {
    for (const [name, data] of Object.entries(raw)) {
      if (!NATIVE_MEMBER_ID_RE.test(name) || !isPlainObject(data)) continue;
      entries.push([name, data]);
    }
  } else if (Array.isArray(raw)) {
    for (const item of raw) {
      if (!isPlainObject(item)) continue;
      const name = nonEmptyString(item.name ?? item.id ?? item.member);
      if (!NATIVE_MEMBER_ID_RE.test(name)) continue;
      entries.push([name, item]);
    }
  }
  return entries;
}

function sanitizeGoal(rawGoal, secrets) {
  if (typeof rawGoal === "string") {
    return redactSecretValues(rawGoal, secrets);
  }
  if (!isPlainObject(rawGoal)) return null;
  const out = {};
  for (const [k, v] of Object.entries(rawGoal)) {
    out[k] = typeof v === "string" ? redactSecretValues(v, secrets) : v;
  }
  return out;
}

function sanitizeTasks(rawTasks, secrets) {
  if (isPlainObject(rawTasks)) {
    const out = {};
    for (const [k, v] of Object.entries(rawTasks)) {
      if (typeof v === "string") {
        out[k] = redactSecretValues(v, secrets);
      } else if (isPlainObject(v)) {
        const entry = {};
        for (const [ek, ev] of Object.entries(v)) {
          entry[ek] = typeof ev === "string" ? redactSecretValues(ev, secrets) : ev;
        }
        out[k] = entry;
      }
    }
    return out;
  }
  if (Array.isArray(rawTasks)) {
    return rawTasks
      .filter((item) => isPlainObject(item))
      .map((item) => {
        const entry = {};
        for (const [k, v] of Object.entries(item)) {
          entry[k] = typeof v === "string" ? redactSecretValues(v, secrets) : v;
        }
        return entry;
      });
  }
  return {};
}

function sanitizeThreads(rawThreads, secrets) {
  if (!Array.isArray(rawThreads)) return [];
  return rawThreads
    .filter((t) => isPlainObject(t))
    .map((t) => {
      const taskRefs = Array.isArray(t.tasks)
        ? t.tasks.filter((x) => typeof x === "string")
        : Array.isArray(t.members)
          ? t.members.filter((x) => typeof x === "string")
          : [];
      return {
        id: nonEmptyString(t.id),
        title: redactSecretValues(typeof t.title === "string" ? t.title : "", secrets),
        goal: redactSecretValues(typeof t.goal === "string" ? t.goal : "", secrets),
        tasks: taskRefs,
      };
    });
}

function normalizePlan(rawPlan, secrets) {
  if (!isPlainObject(rawPlan)) return null;
  return {
    goal: sanitizeGoal(rawPlan.goal, secrets),
    tasks: sanitizeTasks(rawPlan.tasks, secrets),
    threads: sanitizeThreads(rawPlan.threads, secrets),
  };
}

function resolveMemberPlanMeta(plan, memberName) {
  if (!plan) {
    return { threadId: null, threadTitle: null, taskSummary: null };
  }

  let taskSummary = null;
  if (isPlainObject(plan.tasks)) {
    const rawTask = plan.tasks[memberName];
    if (typeof rawTask === "string" && rawTask.length > 0) {
      taskSummary = rawTask;
    } else if (isPlainObject(rawTask)) {
      taskSummary =
        nonEmptyString(rawTask.summary) ||
        nonEmptyString(rawTask.title) ||
        nonEmptyString(rawTask.description) ||
        null;
    }
  } else if (Array.isArray(plan.tasks)) {
    const match = plan.tasks.find(
      (t) =>
        isPlainObject(t) &&
        (t.member === memberName || t.agent === memberName || t.id === memberName || t.assignee === memberName),
    );
    if (match) {
      taskSummary =
        nonEmptyString(match.summary) ||
        nonEmptyString(match.title) ||
        nonEmptyString(match.description) ||
        null;
    }
  }

  let threadId = null;
  let threadTitle = null;
  if (Array.isArray(plan.threads)) {
    const thread = plan.threads.find((t) => Array.isArray(t.tasks) && t.tasks.includes(memberName));
    if (thread) {
      threadId = thread.id || null;
      threadTitle = thread.title || null;
    }
  }

  return { threadId, threadTitle, taskSummary };
}

function readBoardFile(canonicalBrainDir, swarmId, secrets) {
  const safe = resolveSafeBrainPath(
    canonicalBrainDir,
    [swarmId, ".system_generated", "swarm", "board.jsonl"],
    "file",
  );
  if (!safe) {
    return { head: 0, allMessages: [], boardMessages: [], mtimeMs: 0 };
  }

  let rawText = "";
  try {
    rawText = fs.readFileSync(safe.realPath, "utf8");
  } catch {
    return { head: 0, allMessages: [], boardMessages: [], mtimeMs: safe.stat.mtimeMs };
  }

  const allMessages = [];
  let head = 0;
  let fallbackSeq = 0;
  for (const line of rawText.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!isPlainObject(parsed)) continue;
    fallbackSeq += 1;
    const seq = Number.isFinite(Number(parsed.seq)) && Number(parsed.seq) > 0
      ? Math.trunc(Number(parsed.seq))
      : fallbackSeq;
    if (seq > head) head = seq;
    const agent = redactSecretValues(
      typeof parsed.agent === "string"
        ? parsed.agent
        : typeof parsed.sender === "string"
          ? parsed.sender
          : "",
      secrets,
    );
    const text = redactSecretValues(
      typeof parsed.text === "string"
        ? parsed.text
        : typeof parsed.message === "string"
          ? parsed.message
          : "",
      secrets,
    );
    const time = typeof parsed.time === "string"
      ? parsed.time
      : typeof parsed.timestamp === "string"
        ? parsed.timestamp
        : "";
    allMessages.push({ seq, agent, text, time });
  }

  return {
    head,
    allMessages,
    boardMessages: allMessages.slice(-MAX_BOARD_MESSAGES),
    mtimeMs: safe.stat.mtimeMs,
  };
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function boardTimeToUtc(time) {
  const [, day, clock, zone = ""] = BOARD_TIME_RE.exec(time.trim()) ?? [];
  const ms = Date.parse(`${day}T${clock}${zone}`);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

export function mentionsMember(text, memberName) {
  if (typeof text !== "string" || !text || !memberName) return false;
  const re = new RegExp(`(?:^|[^A-Za-z0-9_-])@${escapeRegExp(memberName)}(?![A-Za-z0-9_-])`);
  return re.test(text);
}

function readTranscriptUsage(canonicalBrainDir, conversationId) {
  if (!conversationId || !SWARM_ID_RE.test(conversationId)) {
    return zeroNativeUsage();
  }
  const safe = resolveSafeBrainPath(
    canonicalBrainDir,
    [conversationId, ".system_generated", "logs", "transcript.jsonl"],
    "file",
  );
  if (!safe) {
    return zeroNativeUsage();
  }

  let fd = null;
  try {
    fd = fs.openSync(safe.realPath, "r");
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      return zeroNativeUsage();
    }

    const cached = lruGet(transcriptCache, safe.realPath);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return { ...cached.usage, estimatedCostUsd: null };
    }

    if (stat.size === 0) {
      const empty = zeroNativeUsage();
      lruSet(
        transcriptCache,
        safe.realPath,
        { mtimeMs: stat.mtimeMs, size: stat.size, usage: empty },
        MAX_TRANSCRIPT_CACHE_ENTRIES,
      );
      return { ...empty };
    }

    const readBytes = Math.min(stat.size, MAX_TRANSCRIPT_TAIL_BYTES);
    const startOffset = stat.size - readBytes;
    const buf = Buffer.allocUnsafe(readBytes);
    let offset = 0;
    while (offset < readBytes) {
      const n = fs.readSync(fd, buf, offset, readBytes - offset, startOffset + offset);
      if (n <= 0) break;
      offset += n;
    }

    let text = buf.subarray(0, offset).toString("utf8");
    if (startOffset > 0) {
      const nl = text.indexOf("\n");
      text = nl === -1 ? "" : text.slice(nl + 1);
    }

    let inputTokens = 0;
    let outputTokens = 0;
    let cachedReadTokens = 0;
    let totalTokens = 0;

    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let entry;
      try {
        entry = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (!isPlainObject(entry) || entry.type !== "PLANNER_RESPONSE") continue;
      const u = isPlainObject(entry.usage) ? entry.usage : entry;
      const inTok = nonNegativeInt(
        u.input_tokens ?? u.inputTokens ?? u.prompt_tokens ?? entry.input_tokens ?? entry.inputTokens,
      );
      const outTok = nonNegativeInt(
        u.output_tokens ?? u.outputTokens ?? u.completion_tokens ?? entry.output_tokens ?? entry.outputTokens,
      );
      const cacheTok = nonNegativeInt(
        u.cache_read_tokens ??
          u.cached_read_tokens ??
          u.cachedReadTokens ??
          u.prompt_cache_hit_tokens ??
          entry.cache_read_tokens ??
          entry.cached_read_tokens ??
          entry.cachedReadTokens,
      );
      const rawTotal = u.total_tokens ?? u.totalTokens ?? entry.total_tokens ?? entry.totalTokens;
      const totTok =
        rawTotal !== undefined && rawTotal !== null
          ? nonNegativeInt(rawTotal)
          : inTok + cacheTok + outTok;

      inputTokens += inTok;
      outputTokens += outTok;
      cachedReadTokens += cacheTok;
      totalTokens += totTok;
    }

    const usage = {
      inputTokens,
      outputTokens,
      cachedReadTokens,
      totalTokens,
      estimatedCostUsd: null,
    };

    lruSet(
      transcriptCache,
      safe.realPath,
      { mtimeMs: stat.mtimeMs, size: stat.size, usage },
      MAX_TRANSCRIPT_CACHE_ENTRIES,
    );
    return { ...usage, estimatedCostUsd: null };
  } catch {
    return zeroNativeUsage();
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

function readMemberTranscript(canonicalBrainDir, member, { brainDirs, secrets, platform, isStopped }) {
  const conversationId = nonEmptyString(member.conversation_id ?? member.conversationId);
  if (!SWARM_ID_RE.test(conversationId)) return null;
  const isHostFile = (filePath) => {
    const named = path.resolve(normalizeHostPath(filePath, platform));
    return brainDirs.some((dir) => isStrictlyInside(path.resolve(dir), named) || isSameOrInsidePath(dir, filePath, platform));
  };
  for (const name of TRANSCRIPT_FILES) {
    const safe = resolveSafeBrainPath(canonicalBrainDir, [conversationId, ".system_generated", "logs", name], "file");
    if (!safe) continue;
    try {
      return readNativeTranscript(safe.realPath, { secrets, isHostFile, isStopped });
    } catch {}
  }
  return null;
}

function withTimes(events, timeOf) {
  let last = 0;
  return events.map((event) => {
    const ms = Date.parse(timeOf(event));
    if (Number.isFinite(ms)) last = ms;
    return { event, ms: last };
  });
}

function mergeEvents(posts, steps) {
  const newest = [...withTimes(posts, (post) => boardTimeToUtc(post.time)), ...withTimes(steps, (step) => step.ts)]
    .sort((a, b) => a.ms - b.ms)
    .map(({ event }) => event)
    .slice(-MAX_EVENTS_PER_WORKER);
  const calls = new Set(newest.filter((event) => event.type === "tool_call").map((event) => event.data.toolCallId));
  return newest.filter((event) => event.type !== "tool_update" || calls.has(event.data.toolCallId));
}

function resolveWorktreeMainRepo(worktreePath, platform) {
  try {
    const dotGitPath = path.join(worktreePath, ".git");
    if (!fs.statSync(dotGitPath).isFile()) return "";
    const content = fs.readFileSync(dotGitPath, "utf8");
    const match = content.match(/^gitdir:\s*(.+)$/im);
    if (!match) return "";
    const rawGitDir = normalizeHostPath(match[1].trim(), platform);
    const resolvedGitDir = path.resolve(worktreePath, rawGitDir);
    const parentDir = path.dirname(resolvedGitDir);
    if (path.basename(parentDir).toLowerCase() !== "worktrees") return "";
    const gitCommonDir = path.dirname(parentDir);
    if (path.basename(gitCommonDir).toLowerCase() !== ".git") return "";
    return path.dirname(gitCommonDir);
  } catch {
    return "";
  }
}

function swarmMatchesCwd(candidate, cwd, platform) {
  if (!cwd) return false;
  const candidatePaths = [];
  const sj = candidate.swarmJson;
  if (isPlainObject(sj)) {
    for (const key of ["cwd", "workspace", "repoRoot", "repo_root", "project_root"]) {
      const val = nonEmptyString(sj[key]);
      if (val) candidatePaths.push(val);
    }
  }
  for (const [, member] of candidate.rawMembers) {
    for (const key of ["workspace", "cwd", "repoRoot", "repo_root"]) {
      const val = nonEmptyString(member[key]);
      if (val) candidatePaths.push(val);
    }
  }

  for (const rawPath of candidatePaths) {
    const normalized = normalizeHostPath(rawPath, platform);
    if (isSameOrInsidePath(cwd, normalized, platform) || isSameOrInsidePath(normalized, cwd, platform)) {
      return true;
    }
    const linkedRepo = resolveWorktreeMainRepo(normalized, platform);
    if (
      linkedRepo &&
      (isSameOrInsidePath(cwd, linkedRepo, platform) || isSameOrInsidePath(linkedRepo, cwd, platform))
    ) {
      return true;
    }
  }
  return false;
}

function redactDiff(rawDiff, secrets) {
  if (!rawDiff) return null;
  const { nestedRepos, nestedReposMore } = capNestedRepos(rawDiff);
  return {
    files: Array.isArray(rawDiff.files)
      ? rawDiff.files.map((f) => ({
          path: redactSecretValues(String(f.path ?? ""), secrets),
          status: String(f.status ?? ""),
        }))
      : [],
    stat: redactSecretValues(typeof rawDiff.stat === "string" ? rawDiff.stat : "", secrets),
    patch: redactSecretValues(typeof rawDiff.patch === "string" ? rawDiff.patch : "", secrets),
    truncated: Boolean(rawDiff.truncated),
    bytes: nonNegativeInt(rawDiff.bytes),
    ...(nestedRepos ? { nestedRepos: nestedRepos.map((name) => redactSecretValues(name, secrets)) } : {}),
    ...(nestedReposMore ? { nestedReposMore } : {}),
  };
}

function readCachedWorktreeDiff(worktreePath, { env, secrets, nowMs }) {
  if (!worktreePath || !isExistingDirectory(worktreePath)) return null;

  let cacheKey;
  try {
    const realWt = fs.realpathSync(worktreePath);
    cacheKey = process.platform === "win32" ? realWt.toLowerCase() : realWt;
  } catch {
    return null;
  }

  const secretsKey = JSON.stringify(secrets);
  const cached = lruGet(diffCache, cacheKey);
  if (cached && nowMs < cached.expiresAt && cached.secretsKey === secretsKey) {
    return redactDiff(cached.diff, secrets);
  }

  const remember = (diff) =>
    lruSet(diffCache, cacheKey, { expiresAt: nowMs + DIFF_CACHE_TTL_MS, secretsKey, diff }, MAX_DIFF_CACHE_ENTRIES);
  const cleanEnv = resolveGitEnv(env);
  const top = gitToplevel(worktreePath, { env: cleanEnv });
  if (top.notGit) remember(null);
  if (top.notGit || top.error || !top.root) {
    return null;
  }

  try {
    const rawDiff = diffWorktree({
      worktreePath,
      baseSha: mergeBaseWithMain({ worktreePath, env: cleanEnv }),
      maxBytes: MAX_DIFF_PREVIEW_BYTES,
      redact: (text) => redactSecretValues(text, secrets),
      env: cleanEnv,
    });
    remember(rawDiff);
    return redactDiff(rawDiff, secrets);
  } catch {
    return null;
  }
}

function discoverSwarmCandidates(canonicalBrainDir, brainDir, secrets) {
  let dirEntries;
  try {
    dirEntries = fs.readdirSync(canonicalBrainDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const candidates = [];
  for (const entry of dirEntries) {
    if (!SWARM_ID_RE.test(entry.name)) continue;
    const swarmDir = resolveSafeBrainPath(
      canonicalBrainDir,
      [entry.name, ".system_generated", "swarm"],
      "dir",
    );
    if (!swarmDir) continue;

    const swarmMeta = readSafeJsonObject(canonicalBrainDir, [
      entry.name,
      ".system_generated",
      "swarm",
      "swarm.json",
    ]);
    const membersMeta = readSafeJsonObject(canonicalBrainDir, [
      entry.name,
      ".system_generated",
      "swarm",
      "members.json",
    ]);

    if (!swarmMeta && !membersMeta) continue;

    const planMeta = readSafeJsonObject(canonicalBrainDir, [
      entry.name,
      ".system_generated",
      "swarm",
      "plan.json",
    ]);
    const boardSafe = resolveSafeBrainPath(
      canonicalBrainDir,
      [entry.name, ".system_generated", "swarm", "board.jsonl"],
      "file",
    );

    const mtimes = [
      swarmMeta?.mtimeMs ?? 0,
      membersMeta?.mtimeMs ?? 0,
      planMeta?.mtimeMs ?? 0,
      boardSafe?.stat.mtimeMs ?? 0,
    ];
    let updatedAtMs = Math.max(...mtimes);
    if (updatedAtMs <= 0) {
      const parsedCreated = Date.parse(swarmMeta?.data?.created_at ?? "");
      updatedAtMs = Number.isFinite(parsedCreated) ? parsedCreated : swarmDir.stat.mtimeMs;
    }

    const rawMembers = extractRawMembers(membersMeta?.data);
    let workingCount = 0;
    for (const [, member] of rawMembers) {
      if (normalizeMemberState(member) === "working") workingCount += 1;
    }

    const rawTitle =
      nonEmptyString(membersMeta?.data?.title) ||
      nonEmptyString(swarmMeta?.data?.title) ||
      nonEmptyString(planMeta?.data?.goal?.title) ||
      readAnnotationTitle(brainDir, entry.name) ||
      entry.name;

    candidates.push({
      canonicalBrainDir,
      id: entry.name,
      title: redactSecretValues(rawTitle, secrets),
      updatedAtMs,
      updatedAt: new Date(updatedAtMs).toISOString(),
      memberCount: rawMembers.length,
      workingCount,
      swarmJson: swarmMeta?.data ?? null,
      membersJson: membersMeta?.data ?? null,
      planJson: planMeta?.data ?? null,
      rawMembers,
    });
  }

  return candidates;
}

function discoverAllCandidates(brainDirs, secrets) {
  const candidates = [];
  const seen = new Set();
  for (const brainDir of brainDirs) {
    const canonicalBrainDir = canonicalDirectory(brainDir);
    if (!canonicalBrainDir || seen.has(canonicalBrainDir)) continue;
    seen.add(canonicalBrainDir);
    candidates.push(...discoverSwarmCandidates(canonicalBrainDir, brainDir, secrets));
  }

  candidates.sort((a, b) => {
    if (b.updatedAtMs !== a.updatedAtMs) return b.updatedAtMs - a.updatedAtMs;
    if (b.workingCount !== a.workingCount) return b.workingCount - a.workingCount;
    return a.id.localeCompare(b.id);
  });

  const listed = new Set();
  return candidates.filter(({ id }) => !listed.has(id) && listed.add(id));
}

function selectActiveCandidate(candidates, { swarmId, cwd, platform }) {
  if (candidates.length === 0) return null;

  const requested = nonEmptyString(swarmId);
  if (requested && SWARM_ID_RE.test(requested)) {
    const exact = candidates.find((c) => c.id === requested);
    if (exact) return exact;
  }

  const newestMs = candidates[0].updatedAtMs;
  const normalizedCwd = nonEmptyString(cwd);
  if (normalizedCwd) {
    for (const candidate of candidates) {
      if (newestMs - candidate.updatedAtMs > CWD_PREFERENCE_WINDOW_MS) break;
      if (swarmMatchesCwd(candidate, normalizedCwd, platform)) {
        return candidate;
      }
    }
  }

  return candidates[0];
}

export function readNativeSwarmSnapshot({
  brainDir,
  env = process.env,
  cwd,
  swarmId,
  selectedId,
  secrets,
  platform = process.platform,
  now = Date.now,
  posts = false,
} = {}) {
  const emptyResult = { swarm: null, workers: [], selected: null, ...(posts ? { posts: [] } : {}) };
  const brainDirs = resolveBrainDirs({ brainDir, env });
  const candidates = discoverAllCandidates(brainDirs, secrets);
  const active = selectActiveCandidate(candidates, { swarmId, cwd, platform });
  if (!active) return emptyResult;
  const { canonicalBrainDir } = active;

  const plan = normalizePlan(active.planJson, secrets);
  const board = readBoardFile(canonicalBrainDir, active.id, secrets);

  const lastMessageByAgent = new Map();
  for (const msg of board.allMessages) {
    if (msg.agent) {
      lastMessageByAgent.set(msg.agent, msg.text);
    }
  }

  const worktreeByWorkerId = new Map();
  const workers = active.rawMembers.map(([memberName, member]) => {
    const id = `native:${memberName}`;
    const role = nonEmptyString(member.role) || (memberName === "coordinator" ? "coordinator" : "worker");
    const model =
      nonEmptyString(member.model) ||
      nonEmptyString(member.applied_model) ||
      nonEmptyString(member.desired_model) ||
      nonEmptyString(member.model_display_name) ||
      nonEmptyString(member.modelDisplayName) ||
      null;
    const state = normalizeMemberState(member);
    const workspaceMode = normalizeWorkspaceMode(member.workspace_mode ?? member.workspaceMode);
    const rawWorkspace = nonEmptyString(member.workspace ?? member.cwd);
    const normalizedWorkspace = rawWorkspace ? normalizeHostPath(rawWorkspace, platform) : "";
    const validWorktreePath =
      SHARE_WORKSPACE_MODES.has(workspaceMode) && normalizedWorkspace && isExistingDirectory(normalizedWorkspace)
        ? normalizedWorkspace
        : null;

    if (validWorktreePath) {
      worktreeByWorkerId.set(id, validWorktreePath);
    }

    const conversationId = nonEmptyString(member.conversation_id ?? member.conversationId);
    const usage = readTranscriptUsage(canonicalBrainDir, conversationId);
    const planMeta = resolveMemberPlanMeta(plan, memberName);
    const lastBoardText = lastMessageByAgent.get(memberName) ?? "";

    return {
      id,
      displayName: memberName,
      source: "native",
      role,
      model,
      state,
      workspaceMode,
      cwd: normalizedWorkspace || null,
      repoRoot: null,
      threadId: planMeta.threadId,
      threadTitle: planMeta.threadTitle,
      taskSummary: planMeta.taskSummary,
      usage,
      capabilities: {
        send: false,
        cancel: false,
        stop: false,
        applyDiff: false,
        openFiles: Boolean(validWorktreePath),
      },
      lastResponsePreview: truncateChars(lastBoardText, MAX_RESPONSE_PREVIEW_CHARS),
    };
  });

  const availableSwarms = candidates.map((c) => ({
    id: c.id,
    title: c.title,
    updatedAt: c.updatedAt,
    memberCount: c.memberCount,
    workingCount: c.workingCount,
  }));

  let selected = null;
  const requestedSelected = nonEmptyString(selectedId);
  if (requestedSelected.startsWith("native:")) {
    const targetName = requestedSelected.slice("native:".length);
    if (NATIVE_MEMBER_ID_RE.test(targetName)) {
      const worker = workers.find((w) => w.id === requestedSelected) ?? null;
      if (worker) {
        const [, member] = active.rawMembers.find(([name]) => name === targetName);
        const isStopped = worker.state === "stopped";
        const transcript = readMemberTranscript(canonicalBrainDir, member, { brainDirs, secrets, platform, isStopped });
        const messages = board.allMessages
          .filter((msg) => msg.agent === targetName || mentionsMember(msg.text, targetName))
          .slice(-MAX_BOARD_MESSAGES);
        const events = transcript ? mergeEvents(messages, transcript.events) : messages;
        const wtPath = worktreeByWorkerId.get(worker.id) ?? null;
        const nowMs = typeof now === "function" ? now() : Date.now();
        const ownEdits = worker.workspaceMode === "inherit" && transcript ? transcript.diff : null;
        const diff = wtPath ? readCachedWorktreeDiff(wtPath, { env, secrets, nowMs }) : ownEdits;
        selected = { worker, events, diff };
      }
    }
  }

  let feedSwarm = {};
  let feedPosts = {};
  if (posts) {
    const list = board.allMessages.map(({ seq, agent, text, time }) => ({ seq, agent, text, at: boardTimeToUtc(time) }));
    const times = list.map((post) => post.at).filter((at) => at !== null).sort();
    feedSwarm = {
      isCurrent: selectActiveCandidate(candidates, { cwd, platform }) === active,
      startedAt: times[0] ?? null,
      updatedAt: times.at(-1) ?? null,
    };
    feedPosts = { posts: list };
  }

  return {
    swarm: {
      id: active.id,
      title: active.title,
      plan,
      head: board.head,
      boardMessages: board.boardMessages,
      availableSwarms,
      ...feedSwarm,
    },
    workers,
    selected,
    ...feedPosts,
  };
}
