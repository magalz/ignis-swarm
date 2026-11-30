import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { gitEnv } from "./git-changes.mjs";
import { validateRelativeActivePath } from "./workspace-state.mjs";

const GIT_MAX_BUFFER = 64 * 1024 * 1024;
const GIT_DEFAULT_MAX_BUFFER = 1024 * 1024;
const SKIP_SUBDIRECTORIES = new Set(["node_modules", "vendor", "dist", "build", "target", "out", "coverage"]);
const WORKFLOW_FILE_RE = /\.(yml|yaml)$/;
const REQUIREMENTS_FILE_RE = /^requirements.*\.txt$/;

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

function isRegularFileToleratingPermission(target) {
  try {
    return isRegularFile(target);
  } catch (err) {
    if (err?.code === "EACCES" || err?.code === "EPERM") return false;
    throw err;
  }
}

function isRealDirectory(target) {
  try {
    const stat = lstatOrNull(target);
    return Boolean(stat && stat.isDirectory());
  } catch (err) {
    if (err?.code === "EACCES" || err?.code === "EPERM") return false;
    throw err;
  }
}

function readDirectoryNames(target, { allowPermissionDenied = false } = {}) {
  try {
    return fs.readdirSync(target);
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return [];
    if (allowPermissionDenied && (err?.code === "EACCES" || err?.code === "EPERM")) return [];
    throw err;
  }
}

function resolveIn(root, relPath) {
  return path.join(root, ...relPath.split("/"));
}

function isKeyFileName(name) {
  return KEY_FILE_NAMES.has(name) || KEY_FILE_PATTERNS.some((pattern) => pattern.test(name));
}

function listKeyNamesIn(dir, options) {
  return readDirectoryNames(dir, options).filter((name) => isKeyFileName(name) && isRegularFile(path.join(dir, name)));
}

function listFirstLevelDirectories(root) {
  return readDirectoryNames(root).filter((name) => {
    if (name.startsWith(".") || SKIP_SUBDIRECTORIES.has(name)) return false;
    const stat = lstatOrNull(path.join(root, name));
    return Boolean(stat && stat.isDirectory());
  });
}

function listCiKeyPaths(root) {
  const files = [];
  const githubDir = path.join(root, ".github");
  const workflowDir = path.join(githubDir, "workflows");
  if (isRealDirectory(githubDir) && isRealDirectory(workflowDir)) {
    for (const name of readDirectoryNames(workflowDir, { allowPermissionDenied: true })) {
      if (WORKFLOW_FILE_RE.test(name) && isRegularFileToleratingPermission(path.join(workflowDir, name))) {
        files.push(`.github/workflows/${name}`);
      }
    }
  }
  const circleciDir = path.join(root, ".circleci");
  if (isRealDirectory(circleciDir) && isRegularFileToleratingPermission(path.join(circleciDir, "config.yml"))) {
    files.push(".circleci/config.yml");
  }
  return files;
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

function listPackageManagers(keyFiles) {
  const rootFiles = new Set(keyFiles.filter((relPath) => !relPath.includes("/")));
  const names = new Set();
  for (const [name, candidates] of PACKAGE_MANAGER_FILES) {
    if (candidates.some((file) => rootFiles.has(file))) names.add(name);
  }
  for (const file of rootFiles) {
    if (REQUIREMENTS_FILE_RE.test(file)) {
      names.add("pip");
      break;
    }
  }
  return [...names].sort();
}

function isCiKeyFile(relPath) {
  return (
    relPath.startsWith(".github/workflows/") ||
    relPath.startsWith(".circleci/") ||
    relPath === ".gitlab-ci.yml" ||
    relPath === "azure-pipelines.yml"
  );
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

function validateFingerprintPath(value, fieldName) {
  validateRelativeActivePath(value, fieldName);
  if (value.split("/").length > 3) {
    throw new Error(`${fieldName} must not be deeper than 3 path segments`);
  }
  return value;
}

function resolveRegularFile(root, relPath) {
  const segments = relPath.split("/");
  for (let i = 1; i < segments.length; i += 1) {
    const stat = lstatOrNull(resolveIn(root, segments.slice(0, i).join("/")));
    if (!stat || !stat.isDirectory()) return null;
  }
  const target = resolveIn(root, relPath);
  const stat = lstatOrNull(target);
  return stat && stat.isFile() ? target : null;
}

function runGit(root, args, timeoutMs, maxBuffer = GIT_DEFAULT_MAX_BUFFER) {
  const res = spawnSync("git", args, {
    cwd: root,
    env: gitEnv(),
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer,
    windowsHide: true,
  });
  if (res.error || res.status !== 0) return null;
  return res.stdout ?? "";
}

function listTrackedFiles(root, timeoutMs) {
  const stdout = runGit(root, ["ls-files", "-z"], timeoutMs, GIT_MAX_BUFFER);
  if (stdout === null) return null;
  return stdout.split("\0").filter(Boolean);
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
    const match = text.match(/^(?:[^\s/]*@)?([^@:\s/]+):/);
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
  const stdout = runGit(root, ["remote", "get-url", "origin"], timeoutMs);
  if (stdout === null) return null;
  return parseRemote(stdout.trim());
}

export function listKeyFiles(root) {
  const files = listKeyNamesIn(root);
  for (const name of listFirstLevelDirectories(root)) {
    for (const keyName of listKeyNamesIn(path.join(root, name), { allowPermissionDenied: true })) {
      files.push(`${name}/${keyName}`);
    }
  }
  files.push(...listCiKeyPaths(root));
  return files.sort();
}

export function computeFingerprint(root, files = listKeyFiles(root)) {
  const entries = [];
  for (const relPath of files) {
    validateFingerprintPath(relPath, "files");
    const target = resolveRegularFile(root, relPath);
    if (!target) throw new Error(`refusing to fingerprint ${relPath}: not a regular file under a real directory`);
    entries.push([relPath, sha256File(target)]);
  }
  return Object.fromEntries(entries);
}

export function compareFingerprint(root, recordedFiles) {
  const recordedPaths = Object.keys(recordedFiles);
  for (const relPath of recordedPaths) {
    validateFingerprintPath(relPath, "recordedFiles");
  }

  const changed = [];
  const removed = [];
  for (const relPath of recordedPaths) {
    const target = resolveRegularFile(root, relPath);
    if (!target) {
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
  const keyFiles = listKeyFiles(root);
  return {
    git,
    empty: git ? tracked.length === 0 : readDirectoryNames(root).every((name) => name === ".git" || name === ".ignis-swarm"),
    languages: git ? countLanguages(tracked) : [],
    packageManagers: listPackageManagers(keyFiles),
    keyFiles,
    ciFiles: keyFiles.filter(isCiKeyFile),
    packageScripts: readPackageScripts(root),
    remote: git ? readRemote(root, timeoutMs) : null,
  };
}
