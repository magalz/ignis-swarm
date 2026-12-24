import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pause } from "./common.mjs";
import "./program-lookup.mjs";

const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;
const BUFFER_SLACK = 1024;
const NUL = Buffer.from([0]);
const SLASH = 0x2f;
const BINARY_ENTRY = "\nBinary files ";
const BINARY_PROBE_BYTES = 8000;
const MAX_PATH_CHARS = 24_000;
const MAX_NAMED_REPOS = 20;
const REMOVE_RETRIES = 10;
const REMOVE_RETRY_DELAY_MS = 100;
const QUOTED_CHARS = { "\x07": "a", "\b": "b", "\t": "t", "\n": "n", "\v": "v", "\f": "f", "\r": "r", '"': '"', "\\": "\\" };
const GIT_TARGET_ENV = /^GIT_(DIR|WORK_TREE|INDEX_FILE)$/;
const GIT_TARGET_ENV_CI = /^GIT_(DIR|WORK_TREE|INDEX_FILE)$/i;
export const DIFF_FLAGS = [
  "--no-color",
  "--no-ext-diff",
  "--no-textconv",
  "--submodule=short",
  "--ignore-submodules=untracked",
  "--src-prefix=a/",
  "--dst-prefix=b/",
];

export function spawnGit(args, { timeoutMs, deadline = Infinity, ...options }) {
  const leftMs = Math.floor(deadline - performance.now());
  if (leftMs < 1) {
    return { error: Object.assign(new Error("not started, no time is left"), { code: "ETIMEDOUT" }), status: null };
  }
  return spawnSync("git", args, { ...options, timeout: Math.min(timeoutMs, leftMs), windowsHide: true });
}

function git(cwd, args, { env, timeoutMs, deadline, input, maxBuffer, extraEnv } = {}) {
  return spawnGit(["-c", "core.quotePath=false", ...args], {
    cwd,
    env: { ...(env ?? process.env), LC_ALL: "C", LANGUAGE: "C", GIT_OPTIONAL_LOCKS: "0", ...extraEnv },
    input,
    timeoutMs,
    deadline,
    maxBuffer,
  });
}

function failure(res, action) {
  if (res.error) {
    const code = res.error.code === "ETIMEDOUT" ? "timeout" : res.error.code === "ENOBUFS" ? "too_large" : "git_failed";
    return { code, message: `git ${action}: ${res.error.message}` };
  }
  if (res.status !== 0) {
    const detail = res.stderr?.toString("utf8").trim() || `exit ${res.signal ?? res.status}`;
    return { code: "git_failed", message: `git ${action} failed (exit ${res.status}): ${detail}` };
  }
  return null;
}

function outputText(res) {
  return res.stdout.toString("utf8").replace(/\r?\n$/, "");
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

export function removeDir(dir) {
  for (let retriesLeft = REMOVE_RETRIES; ; retriesLeft -= 1) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return true;
    } catch {
      if (retriesLeft === 0) return false;
    }
    pause(REMOVE_RETRY_DELAY_MS);
  }
}

function readPathAndHead(cwd, query, limits) {
  const res = git(cwd, ["rev-parse", ...query, "--verify", "-q", "HEAD"], limits);
  const unborn = !res.error && res.status === 1;
  const error = unborn ? null : failure(res, `rev-parse ${query.join(" ")}`);
  if (error) return { res, error };
  const lines = outputText(res).split("\n");
  const sha = unborn ? "unborn" : lines.pop();
  const found = lines.join("\n");
  if (!found) return { res, error: { code: "git_failed", message: `git rev-parse ${query.join(" ")} printed no path` } };
  return { res, found, sha };
}

function toplevelError(res, error) {
  if (!res.error && res.status !== 0 && /not a git repository/i.test(res.stderr?.toString("utf8") ?? "")) {
    return { notGit: true };
  }
  return { error: res.error?.code === "ENOENT" ? { ...error, code: "ENOENT" } : error };
}

function invalidOptions(base, unified, maxBytes) {
  if (typeof base !== "string" || base === "" || base.trim() !== base || base.startsWith("-")) {
    return "base must be a git revision that does not start with '-' and has no surrounding whitespace";
  }
  if (unified !== undefined && !(Number.isInteger(unified) && unified >= 0)) {
    return "unified must be a non-negative integer";
  }
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    return "maxBytes must be a non-negative integer";
  }
  return null;
}

function binaryPaths(numstat) {
  const parts = splitNul(numstat).map((part) => part.toString("utf8"));
  const found = [];
  for (let i = 0; i < parts.length; i += 1) {
    const [, counts, name] = /^([^\t]*\t[^\t]*)\t([^]*)$/.exec(parts[i]);
    const paths = name ? [name] : [parts[++i], parts[++i]];
    if (counts === "-\t-") found.push(paths);
  }
  return found;
}

function startsBinary(file) {
  let fd;
  try {
    if (!fs.lstatSync(file).isFile()) return false;
    fd = fs.openSync(file, "r");
    const head = Buffer.alloc(BINARY_PROBE_BYTES);
    return head.subarray(0, fs.readSync(fd, head, 0, head.length, 0)).includes(0);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function pathBatches(names) {
  const batches = [];
  let room = 0;
  for (const name of names) {
    const spec = `:(top,literal)${name}`;
    const chars = spec.length + 3;
    if (batches.length === 0 || chars > room) {
      batches.push([]);
      room = MAX_PATH_CHARS;
    }
    batches.at(-1).push(spec);
    room -= chars;
  }
  return batches;
}

function splitFiles(diff) {
  return diff.toString("latin1").split(/(?<=\n)(?=diff --git )/);
}

function diffLabel(prefix, name) {
  const quoted = name.replace(
    /["\\\x00-\x1f\x7f]/g,
    (char) => `\\${QUOTED_CHARS[char] ?? char.charCodeAt(0).toString(8).padStart(3, "0")}`
  );
  const label = quoted === name ? prefix + name : `"${prefix}${quoted}"`;
  return Buffer.from(label).toString("latin1");
}

function binaryLine(from, to) {
  return `Binary files ${from} and ${to} differ\n`;
}

function binaryLines(paths) {
  const from = diffLabel("a/", paths[0]);
  const to = diffLabel("b/", paths.at(-1));
  return [binaryLine(from, to), binaryLine(from, "/dev/null"), binaryLine("/dev/null", to)];
}

function binaryEntry(file) {
  const at = file.indexOf(BINARY_ENTRY);
  if (at === -1) return null;
  const end = file.indexOf("\n", at + 1) + 1;
  return { key: file.slice(0, end), line: file.slice(at + 1, end) };
}

function binaryEntryOfText(file) {
  const found = /^([^]*?\n)--- ([^\n]*?)\t?\n\+\+\+ ([^\n]*?)\t?\n/.exec(file);
  return found && found[1] + binaryLine(found[2], found[3]);
}

function showNewlyMarked(root, output, baseRev, diffOptions, runDiff) {
  const numstat = ["--numstat", "-z"];
  const now = runDiff(numstat, { maxBuffer: DEFAULT_MAX_BYTES });
  const nowFailure = failure(now, "diff --numstat");
  if (nowFailure) return { error: nowFailure };
  const atBase = runDiff([...numstat, "--no-renames"], {
    maxBuffer: DEFAULT_MAX_BYTES,
    gitOptions: [`--attr-source=${baseRev}`],
  });
  if (atBase.error) return { error: failure(atBase, "diff --numstat with the attributes of the base") };
  const readsBase = atBase.status === 0;
  const binaryAtBase = new Set(readsBase ? binaryPaths(atBase.stdout).map((paths) => paths.at(-1)) : []);
  const staysBinary = (name) => (readsBase ? binaryAtBase.has(name) : startsBinary(path.join(root, name)));

  const files = splitFiles(output).map((file) => ({ file, entry: binaryEntry(file) }));
  const entryLines = new Set(files.map(({ entry }) => entry?.line));
  const marked = binaryPaths(now.stdout).filter(
    (paths) => !staysBinary(paths.at(-1)) && binaryLines(paths).some((line) => entryLines.has(line))
  );
  const reads = pathBatches(marked.filter((paths) => paths.length === 1).flat()).map((paths) => ({ paths, options: ["--no-renames"] }));
  if (marked.some((paths) => paths.length > 1)) reads.push({ paths: [], options: [] });
  const texts = new Map();
  for (const { paths, options } of reads) {
    const res = runDiff(["--text", ...options, ...diffOptions], { paths });
    const textFailure = failure(res, "diff --text");
    if (textFailure) return { error: textFailure };
    for (const file of splitFiles(res.stdout)) texts.set(binaryEntryOfText(file), file);
  }

  const pathsOfLine = new Map(marked.flatMap((paths) => binaryLines(paths).map((line) => [line, paths])));
  const shown = [];
  for (const { file, entry } of files) {
    const paths = pathsOfLine.get(entry?.line);
    const text = paths ? texts.get(entry.key) : file;
    if (text === undefined) {
      return { error: { code: "git_failed", message: `git diff --text gave no lines for ${printableName(paths.at(-1))}` } };
    }
    const oldSideMayBeBinary = paths && (!readsBase || binaryAtBase.has(paths[0]));
    shown.push(oldSideMayBeBinary && /\n[ -][^\n]*\0/.test(text) ? file : text);
  }
  return { output: Buffer.from(shown.join(""), "latin1") };
}

export function printableName(name) {
  return JSON.stringify(name).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (char) =>
    char.split("").map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`).join("")
  );
}

export function nestedReposNote(names) {
  if (names.length === 0) return "";
  const rest = names.length - MAX_NAMED_REPOS;
  const named = names.slice(0, MAX_NAMED_REPOS).map(printableName).join(", ");
  return `Some content is not in the diff, because these new folders are git repositories or worktrees of their own: ${named}${rest > 0 ? ` and ${rest} more` : ""}.`;
}

export function nestedReposField({ nestedRepos }) {
  return nestedRepos.length > 0 ? { nestedRepos } : {};
}

export function gitEnv(env = process.env) {
  const target = process.platform === "win32" ? GIT_TARGET_ENV_CI : GIT_TARGET_ENV;
  return Object.fromEntries(Object.entries(env).filter(([key]) => !target.test(key)));
}

export function gitToplevel(cwd, { env, timeoutMs = 10_000, deadline } = {}) {
  const res = git(cwd, ["rev-parse", "--show-toplevel"], { env, timeoutMs, deadline });
  const error = failure(res, "rev-parse --show-toplevel");
  if (error) return toplevelError(res, error);
  const top = outputText(res);
  if (!top) return { error: { code: "git_failed", message: "git rev-parse --show-toplevel printed no path" } };
  return { root: path.resolve(top) };
}

export function gitToplevelAndHead(cwd, { env, timeoutMs = 10_000 } = {}) {
  const { res, error, found, sha } = readPathAndHead(cwd, ["--show-toplevel"], { env, timeoutMs });
  return error ? toplevelError(res, error) : { root: path.resolve(found), headSha: sha };
}

export function headSha(root, { env } = {}) {
  const res = git(root, ["rev-parse", "--verify", "-q", "HEAD"], { env, timeoutMs: 10_000 });
  if (!res.error && res.status === 1) return "unborn";
  const error = failure(res, "rev-parse --verify HEAD");
  if (error) throw new Error(error.message);
  return outputText(res);
}

export function collectChanges(root, { base = "HEAD", unified, maxBytes = DEFAULT_MAX_BYTES, env, timeoutMs = 30_000, deadline } = {}) {
  const limits = { env, timeoutMs, deadline };
  const result = { diff: "", bytes: 0, nestedRepos: [], error: null };
  const invalid = invalidOptions(base, unified, maxBytes);
  if (invalid) {
    result.error = { code: "git_failed", message: invalid };
    return result;
  }
  const maxBuffer = maxBytes + BUFFER_SLACK;
  let scratch = null;
  try {
    const listed = git(root, ["ls-files", "--others", "--exclude-standard", "-z"], { ...limits, maxBuffer });
    const listFailure = failure(listed, "ls-files");
    if (listFailure) {
      result.error = listFailure;
      return result;
    }
    const untracked = splitNul(listed.stdout);
    const entries = untracked.filter((entry) => entry[entry.length - 1] !== SLASH);
    result.nestedRepos = untracked
      .filter((entry) => entry[entry.length - 1] === SLASH)
      .map((entry) => entry.toString("utf8", 0, entry.length - 1));

    const located = readPathAndHead(root, ["--git-path", "index"], limits);
    if (located.error) {
      result.error = located.error;
      return result;
    }
    let baseRev = base;
    if (base === "HEAD" && located.sha === "unborn") {
      const tree = git(root, ["hash-object", "-t", "tree", "--stdin"], { ...limits, input: "" });
      const treeFailure = failure(tree, "hash-object");
      if (treeFailure) {
        result.error = treeFailure;
        return result;
      }
      baseRev = outputText(tree);
    }

    scratch = fs.mkdtempSync(path.join(os.tmpdir(), "ignis-git-index-"));
    const indexCopy = path.join(scratch, "index");
    const realIndex = path.resolve(root, located.found);
    if (fs.existsSync(realIndex)) {
      const stat = fs.statSync(realIndex);
      fs.copyFileSync(realIndex, indexCopy);
      fs.utimesSync(indexCopy, stat.atime, stat.mtime);
    }
    const indexEnv = { GIT_INDEX_FILE: indexCopy };
    if (entries.length > 0) {
      const added = git(root, ["add", "-N", "--pathspec-from-file=-", "--pathspec-file-nul"], {
        ...limits,
        input: Buffer.concat(entries.flatMap((entry) => [entry, NUL])),
        extraEnv: { ...indexEnv, GIT_LITERAL_PATHSPECS: "1" },
      });
      const addFailure = failure(added, "add -N");
      if (addFailure) {
        result.error = addFailure;
        return result;
      }
    }

    const diffOptions = unified === undefined ? [] : [`--unified=${unified}`];
    const runDiff = (options, { gitOptions = [], paths = [], ...overrides } = {}) =>
      git(root, [...gitOptions, "diff", ...DIFF_FLAGS, ...options, baseRev, "--", ...paths], {
        ...limits,
        maxBuffer,
        extraEnv: { ...indexEnv, GIT_LITERAL_PATHSPECS: "0" },
        ...overrides,
      });
    const diffed = runDiff(diffOptions);
    const diffFailure = failure(diffed, "diff");
    if (diffFailure) {
      result.error = diffFailure;
      return result;
    }
    let output = diffed.stdout;
    if (output.includes(BINARY_ENTRY)) {
      const revealed = showNewlyMarked(root, output, baseRev, diffOptions, runDiff);
      if (revealed.error) {
        result.error = revealed.error;
        return result;
      }
      output = revealed.output;
    }
    if (output.length > maxBytes) {
      result.error = { code: "too_large", message: `git diff output exceeds ${maxBytes} bytes` };
      return result;
    }
    result.diff = output.toString("utf8");
    result.bytes = output.length;
  } catch (err) {
    result.error = { code: "git_failed", message: err instanceof Error ? err.message : String(err) };
  } finally {
    if (scratch) removeDir(scratch);
  }
  return result;
}
