#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { isMainModule, isPlainObject } from "./lib/common.mjs";
import { gitEnv } from "./lib/git-changes.mjs";
import {
  archiveActivePlan,
  ensureWorkspaceStateDir,
  prepareActivePlan,
  readActiveFile,
  readActiveManifest,
  resolveWorkspaceRoot,
  updateActiveStatus,
  writeActiveManifest,
} from "./lib/workspace-state.mjs";

const BOOLEAN_FLAGS = new Set(["json", "stdin", "auto-git", "replace", "allow-missing", "help"]);
const VALUE_FLAGS = new Set(["cwd", "file", "reason", "manifest", "plan", "briefs-dir"]);
const COMMAND_FLAGS = {
  init: new Set(["cwd", "json", "help"]),
  "write-manifest": new Set(["file", "stdin", "cwd", "auto-git", "replace", "json", "help"]),
  prepare: new Set(["manifest", "plan", "briefs-dir", "cwd", "auto-git", "json", "help"]),
  "set-status": new Set(["cwd", "json", "help"]),
  "read-file": new Set(["cwd", "help"]),
  status: new Set(["cwd", "json", "help"]),
  archive: new Set(["reason", "cwd", "json", "allow-missing", "help"]),
};

const USAGE = [
  "usage: ignis-workspace <command> [options]",
  "commands:",
  "  init [--cwd <dir>] [--json]",
  "  write-manifest (--file <path> | --stdin) [--cwd <dir>] [--auto-git] [--replace] [--json]",
  "  prepare --manifest <file> --plan <file> [--briefs-dir <dir>] [--cwd <dir>] [--auto-git] [--json]",
  "  set-status <prepared|in_progress> [--cwd <dir>] [--json]",
  "  read-file <rel-path> [--cwd <dir>]",
  "  status [--cwd <dir>] [--json]",
  "  archive [--reason <text>] [--cwd <dir>] [--json] [--allow-missing]",
].join("\n");

function parseFlags(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h") {
      flags.help = true;
      continue;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq !== -1) {
        const key = arg.slice(2, eq);
        const val = arg.slice(eq + 1);
        if (!BOOLEAN_FLAGS.has(key) && !VALUE_FLAGS.has(key)) {
          throw new Error(`Unknown flag: --${key}`);
        }
        flags[key] = BOOLEAN_FLAGS.has(key) ? val !== "false" && val !== "0" : val;
        continue;
      }
      const key = arg.slice(2);
      if (BOOLEAN_FLAGS.has(key)) {
        flags[key] = true;
        continue;
      }
      if (!VALUE_FLAGS.has(key)) {
        throw new Error(`Unknown flag: --${key}`);
      }
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        flags[key] = next;
        i += 1;
      } else {
        throw new Error(`Flag --${key} requires a value`);
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

function assertAllowedFlags(command, flags) {
  const allowed = COMMAND_FLAGS[command];
  if (!allowed) return;
  for (const key of Object.keys(flags)) {
    if (!allowed.has(key)) {
      throw new Error(`Unknown flag: --${key}`);
    }
  }
}

function probeGit(cwd) {
  const env = { ...gitEnv(), LC_ALL: "C", LANGUAGE: "C", GIT_OPTIONAL_LOCKS: "0" };
  const inside = spawnSync("git", ["rev-parse", "--is-inside-work-tree"], {
    cwd,
    env,
    encoding: "utf8",
    timeout: 5000,
    windowsHide: true,
  });
  if (inside.error || inside.status !== 0 || inside.stdout.trim() !== "true") {
    return { baseSha: null, branch: null };
  }

  let baseSha = null;
  const head = spawnSync("git", ["rev-parse", "--verify", "-q", "HEAD"], {
    cwd,
    env,
    encoding: "utf8",
    timeout: 5000,
    windowsHide: true,
  });
  if (!head.error && head.status === 0) {
    const sha = head.stdout.trim();
    if (sha) baseSha = sha;
  } else if (!head.error && head.status === 1) {
    baseSha = "unborn";
  }

  let branch = null;
  const ref = spawnSync("git", ["symbolic-ref", "--short", "-q", "HEAD"], {
    cwd,
    env,
    encoding: "utf8",
    timeout: 5000,
    windowsHide: true,
  });
  if (!ref.error && ref.status === 0) {
    const name = ref.stdout.trim();
    if (name) branch = name;
  }

  return { baseSha, branch };
}

function output(asJson, value, lines) {
  if (asJson) {
    process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
  } else {
    process.stdout.write(`${lines.join("\n")}\n`);
  }
}

function resolveCwd(flags) {
  return path.resolve(typeof flags.cwd === "string" ? flags.cwd : process.cwd());
}

function cmdInit(flags) {
  const cwd = resolveCwd(flags);
  const dirs = ensureWorkspaceStateDir(cwd);
  const gitInfo = probeGit(dirs.root);
  const result = { ...dirs, ...gitInfo };
  output(Boolean(flags.json), result, [
    `root: ${result.root}`,
    `stateDir: ${result.stateDir}`,
    `branch: ${result.branch ?? "none"}`,
    `baseSha: ${result.baseSha ?? "none"}`,
  ]);
  return 0;
}

function parseManifestInput(rawText) {
  const source = rawText.charCodeAt(0) === 0xfeff ? rawText.slice(1) : rawText;
  let input;
  try {
    input = JSON.parse(source);
  } catch (err) {
    throw new Error(`invalid manifest JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!isPlainObject(input)) {
    throw new Error("manifest input must be a JSON object");
  }
  return input;
}

function carryStoredPlanFields(cwd, manifest) {
  const active = readActiveManifest(cwd);
  if (!active?.manifest || active.manifest.sliceId !== manifest.sliceId) return;
  if (manifest.baseSha === undefined || manifest.baseSha === null) manifest.baseSha = active.manifest.baseSha;
  if (manifest.branch === undefined || manifest.branch === null) manifest.branch = active.manifest.branch;
}

function cmdWriteManifest(flags) {
  const cwd = resolveCwd(flags);
  const hasFile = typeof flags.file === "string" && flags.file.length > 0;
  const hasStdin = Boolean(flags.stdin);
  if (hasFile === hasStdin) {
    throw new Error("write-manifest requires exactly one of --file <path> or --stdin");
  }
  const rawText = hasFile ? fs.readFileSync(path.resolve(flags.file), "utf8") : fs.readFileSync(0, "utf8");
  const input = parseManifestInput(rawText);
  carryStoredPlanFields(cwd, input);
  if (flags["auto-git"]) {
    const gitInfo = probeGit(resolveWorkspaceRoot(cwd));
    if (input.baseSha === undefined || input.baseSha === null) input.baseSha = gitInfo.baseSha;
    if (input.branch === undefined || input.branch === null) input.branch = gitInfo.branch;
  }
  const result = writeActiveManifest(cwd, input, { replace: Boolean(flags.replace) });
  const lines = [
    `sliceId: ${result.manifest.sliceId}`,
    `status: ${result.manifest.status}`,
    `path: ${result.path}`,
  ];
  if (result.archivedPrevious) {
    lines.push(`archivedPrevious: ${result.archivedPrevious.archiveDir}`);
  }
  output(Boolean(flags.json), result, lines);
  return 0;
}

function prepareExistingPath(flags, flagName, kind) {
  const isFile = kind === "file";
  const value = flags[flagName];
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(
      isFile ? `prepare requires --${flagName} <file>` : `prepare --${flagName} requires a folder`
    );
  }
  const resolved = path.resolve(value);
  let stat;
  try {
    stat = fs.statSync(resolved);
  } catch (err) {
    if (err?.code === "ENOENT") {
      throw new Error(
        `prepare --${flagName} ${isFile ? "file" : "folder"} not found: ${resolved}`
      );
    }
    throw err;
  }
  if (isFile ? !stat.isFile() : !stat.isDirectory()) {
    throw new Error(
      isFile
        ? `prepare --${flagName} must be a regular file: ${resolved}`
        : `prepare --${flagName} must be an existing folder: ${resolved}`
    );
  }
  return resolved;
}

function readPrepareBriefs(dir) {
  if (!dir) return [];
  const briefs = [];
  for (const name of fs.readdirSync(dir).sort()) {
    const lowerName = name.toLowerCase();
    if (name.startsWith(".") || lowerName === "thumbs.db" || lowerName === "desktop.ini") {
      continue;
    }
    const fullPath = path.join(dir, name);
    if (!fs.lstatSync(fullPath).isFile()) {
      throw new Error(`briefs entry must be a regular file: ${fullPath}`);
    }
    if (!name.endsWith(".md") || name.length <= 3) {
      throw new Error(`briefs entry must be named <taskId>.md: ${fullPath}`);
    }
    briefs.push({ taskId: name.slice(0, -3), text: fs.readFileSync(fullPath, "utf8") });
  }
  return briefs;
}

function cmdPrepare(flags) {
  const cwd = resolveCwd(flags);
  const manifestFile = prepareExistingPath(flags, "manifest", "file");
  const planFile = prepareExistingPath(flags, "plan", "file");
  const briefsDir =
    flags["briefs-dir"] === undefined ? null : prepareExistingPath(flags, "briefs-dir", "folder");
  const manifest = parseManifestInput(fs.readFileSync(manifestFile, "utf8"));
  const planText = fs.readFileSync(planFile, "utf8");
  if (planText.trim().length === 0) {
    throw new Error(`plan file is empty: ${planFile}`);
  }
  const briefs = readPrepareBriefs(briefsDir);
  carryStoredPlanFields(cwd, manifest);
  if (flags["auto-git"]) {
    const gitInfo = probeGit(resolveWorkspaceRoot(cwd));
    if (manifest.baseSha === undefined || manifest.baseSha === null) manifest.baseSha = gitInfo.baseSha;
    if (manifest.branch === undefined || manifest.branch === null) manifest.branch = gitInfo.branch;
  }
  const result = prepareActivePlan(cwd, { manifest, planText, briefs });
  const lines = [
    `sliceId: ${result.manifest.sliceId}`,
    `status: ${result.manifest.status}`,
    `path: ${result.path}`,
    `briefs: ${briefs.length}`,
  ];
  if (result.archivedPrevious) {
    lines.push(`archivedPrevious: ${result.archivedPrevious.archiveDir}`);
  }
  output(Boolean(flags.json), result, lines);
  return 0;
}

function cmdSetStatus(positional, flags) {
  const nextStatus = positional[0];
  if (!nextStatus) {
    throw new Error("set-status requires a status argument: prepared | in_progress");
  }
  const cwd = resolveCwd(flags);
  const result = updateActiveStatus(cwd, nextStatus);
  output(Boolean(flags.json), result, [
    `sliceId: ${result.manifest.sliceId}`,
    `status: ${result.manifest.status}`,
  ]);
  return 0;
}

function cmdReadFile(positional, flags) {
  const relPath = positional[0];
  if (!relPath) {
    throw new Error("read-file requires a relative path argument");
  }
  const cwd = resolveCwd(flags);
  const content = readActiveFile(cwd, relPath);
  process.stdout.write(content);
  return 0;
}

function cmdStatus(flags) {
  const cwd = resolveCwd(flags);
  const root = resolveWorkspaceRoot(cwd);
  const active = readActiveManifest(cwd);
  if (active && active.error) {
    const payload = { root, active: false, manifest: null, path: active.path, error: active.error };
    if (flags.json) {
      process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    } else {
      process.stderr.write(`error: ${active.error}\n`);
    }
    return 1;
  }
  if (!active) {
    const payload = { root, active: false, manifest: null, path: null, error: null };
    output(Boolean(flags.json), payload, ["no active plan"]);
    return 0;
  }
  const payload = { root, active: true, manifest: active.manifest, path: active.path, error: null };
  output(Boolean(flags.json), payload, [
    `sliceId: ${active.manifest.sliceId}`,
    `title: ${active.manifest.title}`,
    `status: ${active.manifest.status}`,
    `goalArchetype: ${active.manifest.goalArchetype}`,
    `executionMode: ${active.manifest.executionMode}`,
    `planReviewVerdict: ${active.manifest.planReviewVerdict ?? "none"}`,
  ]);
  return 0;
}

function cmdArchive(flags) {
  const cwd = resolveCwd(flags);
  const reason = typeof flags.reason === "string" ? flags.reason : "completed";
  const result = archiveActivePlan(cwd, { reason });
  if (result.error) {
    if (flags.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      process.stderr.write(`error: ${result.error}\n`);
    }
    return 1;
  }
  if (!result.archived) {
    const root = resolveWorkspaceRoot(cwd);
    const payload = { archived: false, root };
    const message = `no active plan to archive under ${root}`;
    if (!flags.json && !flags["allow-missing"]) {
      process.stderr.write(`${message}\n`);
      return 1;
    }
    output(Boolean(flags.json), payload, [message]);
    return flags["allow-missing"] ? 0 : 1;
  }
  output(Boolean(flags.json), result, result.invalid
    ? ["archived: invalid manifest", `archiveDir: ${result.archiveDir}`]
    : [`archived: ${result.manifest.sliceId}`, `archiveDir: ${result.archiveDir}`, `reason: ${result.manifest.archiveReason}`]);
  return 0;
}

export function main(argv = process.argv.slice(2)) {
  const { positional, flags } = parseFlags(argv);
  const command = positional[0];
  if (flags.help || !command) {
    process.stdout.write(`${USAGE}\n`);
    return flags.help ? 0 : 2;
  }
  const rest = positional.slice(1);
  if (command in COMMAND_FLAGS) {
    assertAllowedFlags(command, flags);
  }
  if (command === "init") return cmdInit(flags);
  if (command === "write-manifest") return cmdWriteManifest(flags);
  if (command === "prepare") return cmdPrepare(flags);
  if (command === "set-status") return cmdSetStatus(rest, flags);
  if (command === "read-file") return cmdReadFile(rest, flags);
  if (command === "status") return cmdStatus(flags);
  if (command === "archive") return cmdArchive(flags);
  process.stderr.write(`unknown command: ${command}\n${USAGE}\n`);
  return 2;
}

if (isMainModule(import.meta.url)) {
  try {
    process.exitCode = main();
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  }
}
