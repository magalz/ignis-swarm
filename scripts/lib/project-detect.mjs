import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { gitEnv } from "./git-changes.mjs";
import { validateRelativeActivePath } from "./workspace-state.mjs";

const GIT_MAX_BUFFER = 64 * 1024 * 1024;
const SKIP_SUBDIRECTORIES = new Set(["node_modules", "vendor", "dist", "build", "target", "out", "coverage"]);
const WORKFLOW_FILE_RE = /\.(yml|yaml)$/;
const REQUIREMENTS_FILE_RE = /^requirements.*\.txt$/;
const CI_ROOT_FILES = [".gitlab-ci.yml", "azure-pipelines.yml"];

const KEY_FILE_NAMES = new Set([
  "package.json",
  "package-lock.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "yarn.lock",
  "bun.lockb",
  "bun.lock",
  "Cargo.toml",
  "Cargo.lock",
  "go.mod",
  "go.sum",
  "pyproject.toml",
  "poetry.lock",
  "uv.lock",
  "Gemfile",
  "Gemfile.lock",
  "composer.json",
  "composer.lock",
  "pom.xml",
  "build.gradle",
  "build.gradle.kts",
  "settings.gradle",
  "settings.gradle.kts",
  "Makefile",
  "justfile",
  "Taskfile.yml",
  "Dockerfile",
  "tsconfig.json",
  ".nvmrc",
  ".node-version",
  ".tool-versions",
  ".python-version",
  ".gitlab-ci.yml",
  "azure-pipelines.yml",
]);

const KEY_FILE_PATTERNS = [
  REQUIREMENTS_FILE_RE,
  /^docker-compose.*\.yml$/,
  /^docker-compose.*\.yaml$/,
  /^.*\.csproj$/,
  /^.*\.sln$/,
];

const LANGUAGE_EXTENSIONS = new Map([
  [".ts", "TypeScript"],
  [".tsx", "TypeScript"],
  [".js", "JavaScript"],
  [".mjs", "JavaScript"],
  [".cjs", "JavaScript"],
  [".jsx", "JavaScript"],
  [".py", "Python"],
  [".go", "Go"],
  [".rs", "Rust"],
  [".java", "Java"],
  [".kt", "Kotlin"],
  [".kts", "Kotlin"],
  [".cs", "C#"],
  [".c", "C"],
  [".h", "C"],
  [".cpp", "C++"],
  [".cc", "C++"],
  [".cxx", "C++"],
  [".hpp", "C++"],
  [".rb", "Ruby"],
  [".php", "PHP"],
  [".swift", "Swift"],
  [".scala", "Scala"],
  [".lua", "Lua"],
  [".sh", "Shell"],
  [".bash", "Shell"],
  [".ps1", "PowerShell"],
  [".dart", "Dart"],
  [".ex", "Elixir"],
  [".exs", "Elixir"],
  [".vue", "Vue"],
  [".svelte", "Svelte"],
]);

const PACKAGE_MANAGER_FILES = [
  ["npm", ["package-lock.json"]],
  ["pnpm", ["pnpm-lock.yaml"]],
  ["yarn", ["yarn.lock"]],
  ["bun", ["bun.lockb", "bun.lock"]],
  ["cargo", ["Cargo.toml", "Cargo.lock"]],
  ["go", ["go.mod"]],
  ["poetry", ["poetry.lock"]],
  ["uv", ["uv.lock"]],
  ["bundler", ["Gemfile"]],
  ["composer", ["composer.json"]],
  ["maven", ["pom.xml"]],
  ["gradle", ["build.gradle", "build.gradle.kts"]],
];

function lstatOrNull(target) {
  try {
    return fs.lstatSync(target);
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return null;
    throw err;
  }
}

function isRegularFile(target) {
  const stat = lstatOrNull(target);
  return Boolean(stat && stat.isFile());
}

function readDirectoryNames(target) {
  try {
    return fs.readdirSync(target);
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return [];
    throw err;
  }
}

function relativePath(root, relPath) {
  return path.join(root, ...relPath.split("/"));
}

function isKeyFileName(name) {
  return KEY_FILE_NAMES.has(name) || KEY_FILE_PATTERNS.some((pattern) => pattern.test(name));
}

function listKeyNamesIn(dir) {
  return readDirectoryNames(dir).filter((name) => isKeyFileName(name) && isRegularFile(path.join(dir, name)));
}

function listFirstLevelDirectories(root) {
  return readDirectoryNames(root).filter((name) => {
    if (name.startsWith(".") || SKIP_SUBDIRECTORIES.has(name)) return false;
    const stat = lstatOrNull(path.join(root, name));
    return Boolean(stat && stat.isDirectory());
  });
}

function sha256File(target) {
  return crypto.createHash("sha256").update(fs.readFileSync(target)).digest("hex");
}

function countLanguages(files) {
  const counts = new Map();
  for (const file of files) {
    const name = LANGUAGE_EXTENSIONS.get(path.posix.extname(file).toLowerCase());
    if (name) counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return [...counts]
    .map(([name, count]) => ({ name, files: count }))
    .sort((a, b) => b.files - a.files || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

function listPackageManagers(root) {
  const names = new Set();
  for (const [name, candidates] of PACKAGE_MANAGER_FILES) {
    if (candidates.some((file) => isRegularFile(path.join(root, file)))) names.add(name);
  }
  if (readDirectoryNames(root).some((file) => REQUIREMENTS_FILE_RE.test(file) && isRegularFile(path.join(root, file)))) {
    names.add("pip");
  }
  return [...names].sort();
}

function listCiFiles(root) {
  const files = [];
  for (const name of CI_ROOT_FILES) {
    if (isRegularFile(path.join(root, name))) files.push(name);
  }
  const workflowDir = path.join(root, ".github", "workflows");
  for (const name of readDirectoryNames(workflowDir)) {
    if (WORKFLOW_FILE_RE.test(name) && isRegularFile(path.join(workflowDir, name))) {
      files.push(`.github/workflows/${name}`);
    }
  }
  if (isRegularFile(path.join(root, ".circleci", "config.yml"))) files.push(".circleci/config.yml");
  return files.sort();
}

function readPackageScripts(root) {
  const file = path.join(root, "package.json");
  if (!isRegularFile(file)) return [];
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return [];
    throw err;
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return [];
  const scripts = parsed.scripts;
  if (scripts === null || typeof scripts !== "object" || Array.isArray(scripts)) return [];
  return Object.keys(scripts);
}

function listTrackedFiles(root, timeoutMs) {
  const res = spawnSync("git", ["ls-files", "-z"], {
    cwd: root,
    env: gitEnv(),
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: GIT_MAX_BUFFER,
    windowsHide: true,
  });
  if (res.error || res.status !== 0) return null;
  return (res.stdout ?? "").split("\0").filter(Boolean);
}

function parseRemote(text) {
  if (!text) return null;
  let host = null;
  if (text.includes("://")) {
    let parsed;
    try {
      parsed = new URL(text);
    } catch {
      return null;
    }
    host = parsed.hostname;
  } else if (!/^[A-Za-z]:[\\/]/.test(text)) {
    const match = text.match(/^(?:[^@\s/]+@)?([^:\s/]+):/);
    if (match) host = match[1];
  }
  if (!host) return null;
  const lower = host.toLowerCase();
  return {
    host: lower,
    kind: lower === "github.com" ? "github" : lower.includes("gitlab") ? "gitlab" : "other",
  };
}

function readRemote(root, timeoutMs) {
  const res = spawnSync("git", ["remote", "get-url", "origin"], {
    cwd: root,
    env: gitEnv(),
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: GIT_MAX_BUFFER,
    windowsHide: true,
  });
  if (res.error || res.status !== 0) return null;
  return parseRemote((res.stdout ?? "").trim());
}

export function listKeyFiles(root) {
  const files = listKeyNamesIn(root);
  for (const name of listFirstLevelDirectories(root)) {
    for (const keyName of listKeyNamesIn(path.join(root, name))) {
      files.push(`${name}/${keyName}`);
    }
  }
  return files.sort();
}

export function computeFingerprint(root, files = listKeyFiles(root)) {
  const entries = [];
  for (const relPath of files) {
    validateRelativeActivePath(relPath, "files");
    entries.push([relPath, sha256File(relativePath(root, relPath))]);
  }
  return Object.fromEntries(entries);
}

export function compareFingerprint(root, recordedFiles) {
  const recordedPaths = Object.keys(recordedFiles);
  for (const relPath of recordedPaths) {
    validateRelativeActivePath(relPath, "recordedFiles");
  }

  const changed = [];
  const removed = [];
  for (const relPath of recordedPaths) {
    const target = relativePath(root, relPath);
    const stat = lstatOrNull(target);
    if (!stat || !stat.isFile()) {
      removed.push(relPath);
      continue;
    }
    if (sha256File(target) !== recordedFiles[relPath]) changed.push(relPath);
  }

  const recordedSet = new Set(recordedPaths);
  const added = listKeyFiles(root).filter((relPath) => !recordedSet.has(relPath));
  const files = [...new Set([...changed, ...added, ...removed])].sort();
  return { changed: changed.length, added: added.length, removed: removed.length, files };
}

export function detectProject(root, { timeoutMs = 5000 } = {}) {
  const tracked = listTrackedFiles(root, timeoutMs);
  const git = tracked !== null;
  return {
    git,
    empty: git ? tracked.length === 0 : readDirectoryNames(root).every((name) => name === ".git" || name === ".ignis-swarm"),
    languages: git ? countLanguages(tracked) : [],
    packageManagers: listPackageManagers(root),
    keyFiles: listKeyFiles(root),
    ciFiles: listCiFiles(root),
    packageScripts: readPackageScripts(root),
    remote: git ? readRemote(root, timeoutMs) : null,
  };
}
