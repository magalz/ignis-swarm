import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import "./program-lookup.mjs";
import { stripBom, writePrivateFileAtomic } from "./common.mjs";
import { gitEnv } from "./git-changes.mjs";
import {
  assertContainedEntry,
  ensureContainedDir,
  ensureStateDir,
  resolveWorkspaceRoot,
} from "./workspace-state.mjs";

export const SHARED_BRIEF_PATH = ".agents/rules/ignis-project.md";
export const LOCAL_BRIEF_PATH = ".ignis-swarm/project-brief.md";
export const MAX_BRIEF_BYTES = 8192;

const SHARED_RULES_DIR = ".agents/rules";
const ALLOWED_KEYS = new Set(["trigger", "description"]);
const SECRET_PATTERNS = [
  { name: "private key or certificate header", re: /-----BEGIN [A-Z0-9 ]+-----/ },
  { name: "AWS key", re: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: "GitHub token", re: /\bghp_[A-Za-z0-9]{20,}/ },
  { name: "GitHub token", re: /\bgithub_pat_[A-Za-z0-9_]{20,}/ },
  { name: "GitLab token", re: /\bglpat-[A-Za-z0-9_-]{20,}/ },
  { name: "Slack token", re: /\bxox[abprs]-[A-Za-z0-9-]{10,}/ },
  { name: "API key", re: /\bsk-[A-Za-z0-9_-]{20,}/ },
];

function stripQuotes(value) {
  if (value.length < 2) return value;
  const first = value[0];
  const last = value[value.length - 1];
  if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
    return value.slice(1, -1);
  }
  return value;
}

function validateQuotedValue(lineNumber, value) {
  const quote = value[0];
  const inner = value.slice(1, -1);
  if (quote === "'") {
    if (inner.replaceAll("''", "").includes("'")) {
      throw new Error(`brief frontmatter line ${lineNumber}: invalid single-quoted value`);
    }
    return;
  }
  for (let i = 0; i < inner.length; i += 1) {
    if (inner[i] === "\\") {
      if (i + 1 >= inner.length) {
        throw new Error(`brief frontmatter line ${lineNumber}: invalid double-quoted value`);
      }
      i += 1;
      continue;
    }
    if (inner[i] === '"') {
      throw new Error(`brief frontmatter line ${lineNumber}: invalid double-quoted value`);
    }
  }
}

function validateValue(lineNumber, value) {
  if (value === "") return;
  if (stripQuotes(value) !== value) {
    validateQuotedValue(lineNumber, value);
    return;
  }
  if (/^(?:["'#[\]{}&*!|>%@`,]|[-?](?:\s|$))|:(\s|$)|\s#/.test(value)) {
    throw new Error(`brief frontmatter line ${lineNumber}: quote the value`);
  }
}

function validateFrontmatter(lines) {
  if (lines[0] !== "---") {
    throw new Error("brief frontmatter must start with ---");
  }
  let closing = -1;
  for (let index = 1; index < lines.length; index += 1) {
    if (lines[index] === "---") {
      closing = index;
      break;
    }
  }
  if (closing === -1) {
    throw new Error("brief frontmatter must end with ---");
  }

  const values = {};
  const seen = new Set();
  for (let index = 1; index < closing; index += 1) {
    const line = lines[index];
    if (line.trim() === "") continue;
    const match = /^([A-Za-z][A-Za-z0-9_-]*):(?:[ \t]+(.*))?$/.exec(line);
    if (!match) {
      throw new Error(`brief frontmatter line ${index + 1}: expected key: value`);
    }
    const key = match[1];
    if (!ALLOWED_KEYS.has(key)) {
      throw new Error(`brief frontmatter line ${index + 1}: unknown key`);
    }
    if (seen.has(key)) {
      throw new Error(`brief frontmatter line ${index + 1}: duplicate key`);
    }
    seen.add(key);
    const value = (match[2] ?? "").trim();
    validateValue(index + 1, value);
    values[key] = value;
  }

  if (values.trigger !== "always_on") {
    throw new Error("brief frontmatter: trigger must be always_on");
  }
  if (stripQuotes(values.description ?? "").trim().length === 0) {
    throw new Error("brief frontmatter: description must not be empty");
  }
}

export function briefPathFor(location) {
  if (location === "shared") return SHARED_BRIEF_PATH;
  if (location === "local") return LOCAL_BRIEF_PATH;
  throw new Error(`unknown brief location: ${String(location)}`);
}

export function validateBriefText(text) {
  if (typeof text !== "string") {
    throw new Error("brief must be a string");
  }
  const source = stripBom(text);
  if (Buffer.byteLength(source, "utf8") > MAX_BRIEF_BYTES) {
    throw new Error(`brief exceeds ${MAX_BRIEF_BYTES} bytes`);
  }

  const lines = source.split(/\r?\n/);
  validateFrontmatter(lines);

  for (let index = 0; index < lines.length; index += 1) {
    for (const pattern of SECRET_PATTERNS) {
      if (pattern.re.test(lines[index])) {
        throw new Error(`brief line ${index + 1}: contains ${pattern.name}`);
      }
    }
  }
  return source;
}

export function writeBrief(cwd, text, { location }) {
  const cleanText = validateBriefText(text);
  const relPath = briefPathFor(location);
  const root = resolveWorkspaceRoot(cwd);
  if (location === "shared") {
    const agentsDir = ensureContainedDir(root, ".agents", ".agents");
    const rulesDir = ensureContainedDir(agentsDir, "rules", SHARED_RULES_DIR);
    assertContainedEntry(rulesDir, "ignis-project.md", "file", SHARED_BRIEF_PATH);
    writePrivateFileAtomic(path.join(rulesDir, "ignis-project.md"), cleanText);
  } else {
    const { stateDir } = ensureStateDir(cwd);
    assertContainedEntry(stateDir, "project-brief.md", "file", LOCAL_BRIEF_PATH);
    writePrivateFileAtomic(path.join(stateDir, "project-brief.md"), cleanText);
  }
  return { root, location, path: relPath };
}

export function isBriefTracked(root, relPath, { timeoutMs = 2000 } = {}) {
  if (!fs.existsSync(path.join(root, ".git"))) return false;
  const result = spawnSync("git", ["ls-files", "-z", "--", relPath], {
    cwd: root,
    env: gitEnv(),
    encoding: "utf8",
    timeout: timeoutMs,
    windowsHide: true,
  });
  const stdout = typeof result.stdout === "string" ? result.stdout : "";
  const entries = stdout.split("\0").filter((entry) => entry.length > 0);
  if (entries.includes(relPath)) return true;
  if (result.error || result.status !== 0) return null;
  return false;
}
