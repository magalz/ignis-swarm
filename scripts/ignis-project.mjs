#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { assertAllowedFlags, output, parseFlags, resolveCwd } from "./lib/cli-args.mjs";
import { isMainModule } from "./lib/common.mjs";
import { briefPathFor, isBriefTracked, MAX_BRIEF_BYTES, SHARED_BRIEF_PATH, writeBrief } from "./lib/project-brief.mjs";
import { compareFingerprint, computeFingerprint } from "./lib/project-detect.mjs";
import {
  listTrackedStateFiles,
  readProjectState,
  resolveProjectTrackers,
  writeProjectState,
} from "./lib/project-state.mjs";
import { assertContainedEntry } from "./lib/workspace-state.mjs";
import { brokerDataDir, brokerHome } from "./broker/config.mjs";
import { loadOnboardingState } from "./broker/onboarding.mjs";

const BOOLEAN_FLAGS = new Set(["json", "help", "stdin"]);
const VALUE_FLAGS = new Set(["cwd", "file", "location", "title", "source", "notes-file", "status", "ref"]);
const COMMAND_FLAGS = {
  "write-brief": new Set(["file", "location", "cwd", "json", "help"]),
  "mark-fresh": new Set(["cwd", "json", "help"]),
  status: new Set(["cwd", "json", "help"]),
  detect: new Set(["cwd", "json", "help"]),
  save: new Set(["file", "stdin", "cwd", "json", "help"]),
  skip: new Set(["cwd", "json", "help"]),
  backlog: new Set(["title", "source", "notes-file", "status", "ref", "cwd", "json", "help"]),
};
const PENDING_COMMANDS = new Set(["detect", "save", "skip", "backlog"]);

const USAGE = [
  "usage: ignis-project <command> [options]",
  "commands:",
  "  write-brief --file <path> --location shared|local [--cwd <dir>] [--json]",
  "  mark-fresh [--cwd <dir>] [--json]",
  "  status [--cwd <dir>] [--json]",
].join("\n");

function briefExists(root, relPath) {
  const segments = relPath.split("/");
  let dir = root;
  try {
    for (const [index, name] of segments.entries()) {
      if (!assertContainedEntry(dir, name, index === segments.length - 1 ? "file" : "dir", relPath)) return false;
      dir = path.join(dir, name);
    }
    return true;
  } catch {
    return false;
  }
}

function readGlobalTrackers() {
  try {
    return loadOnboardingState(brokerDataDir(brokerHome())).trackers;
  } catch {
    return [];
  }
}

function formatTracker(tracker) {
  const parts = [tracker.kind];
  if (tracker.ref) parts.push(tracker.ref);
  if (tracker.mcpServer) parts.push(`via ${tracker.mcpServer}`);
  return parts.join(" ");
}

function statusLines(payload) {
  const lines = [`root: ${payload.root}`, `setup: ${payload.setup}`];
  if (payload.brief === null) {
    lines.push("brief: refused: the project state is not trusted");
    lines.push("stale: refused: the project state is not trusted");
  } else {
    lines.push(
      `brief: ${payload.brief.path} (location: ${payload.brief.location ?? "none"}, exists: ${payload.brief.exists}, tracked: ${payload.brief.tracked})`
    );
    if (payload.stale === null) {
      lines.push("stale: no fingerprint recorded");
    } else {
      const files = payload.stale.files.length === 0 ? "none" : payload.stale.files.join(", ");
      lines.push(
        `stale: changed ${payload.stale.changed}, added ${payload.stale.added}, removed ${payload.stale.removed} (files: ${files})`
      );
    }
  }
  const trackers = payload.trackers.length === 0 ? "none" : payload.trackers.map(formatTracker).join("; ");
  lines.push(`trackers: ${trackers} (source: ${payload.trackerSource})`);
  lines.push(
    payload.backlog.tracker === null
      ? `backlog: ${payload.backlog.destination}`
      : `backlog: ${payload.backlog.destination} (${formatTracker(payload.backlog.tracker)})`
  );
  return lines;
}

function cmdWriteBrief(flags) {
  const cwd = resolveCwd(flags);
  if (typeof flags.file !== "string" || flags.file.length === 0) {
    throw new Error("write-brief requires --file <path>");
  }
  if (flags.location !== "shared" && flags.location !== "local") {
    throw new Error("write-brief --location must be shared or local");
  }
  const filePath = path.resolve(flags.file);
  const stat = fs.statSync(filePath);
  if (stat.size > MAX_BRIEF_BYTES) {
    throw new Error(`brief file exceeds ${MAX_BRIEF_BYTES} bytes`);
  }
  const text = fs.readFileSync(filePath, "utf8");
  const { root } = readProjectState(cwd);
  const files = computeFingerprint(root);
  const written = writeBrief(cwd, text, { location: flags.location });
  const state = writeProjectState(cwd, {
    setup: "done",
    brief: { location: flags.location },
    fingerprint: { recordedAt: new Date().toISOString(), files },
  });
  const result = {
    root: written.root,
    location: written.location,
    path: written.path,
    fingerprintFiles: Object.keys(state.fingerprint.files),
  };
  output(Boolean(flags.json), result, [written.path]);
  return 0;
}

function cmdMarkFresh(flags) {
  const cwd = resolveCwd(flags);
  const current = readProjectState(cwd);
  if (current.state === null) {
    throw new Error("project setup has not run here; use write-brief first");
  }
  const state = writeProjectState(cwd, {
    fingerprint: { recordedAt: new Date().toISOString(), files: computeFingerprint(current.root) },
  });
  const result = { root: current.root, fingerprint: state.fingerprint };
  output(Boolean(flags.json), result, [
    `root: ${current.root}`,
    `fingerprint: ${state.fingerprint.recordedAt} (${Object.keys(state.fingerprint.files).length} files)`,
  ]);
  return 0;
}

function cmdStatus(flags) {
  const cwd = resolveCwd(flags);
  const current = readProjectState(cwd);
  const resolved = resolveProjectTrackers({
    state: current.state,
    globalTrackers: readGlobalTrackers(),
    trackedFiles: listTrackedStateFiles(current.root),
  });

  let brief = null;
  let stale = null;
  if (resolved.trackerSource !== "refused") {
    const location = current.state?.brief?.location ?? null;
    const relPath = location === null ? SHARED_BRIEF_PATH : briefPathFor(location);
    brief = {
      location,
      path: relPath,
      exists: briefExists(current.root, relPath),
      tracked: isBriefTracked(current.root, relPath),
    };
    if (current.state?.fingerprint) {
      stale = compareFingerprint(current.root, current.state.fingerprint.files);
    }
  }

  const payload = {
    root: current.root,
    setup: resolved.setup,
    brief,
    stale,
    trackers: resolved.trackers,
    trackerSource: resolved.trackerSource,
    backlog: { destination: resolved.backlog, tracker: resolved.backlogTracker },
  };
  output(Boolean(flags.json), payload, statusLines(payload));
  return 0;
}

export function main(argv = process.argv.slice(2)) {
  const { positional, flags } = parseFlags(argv, {
    booleanFlags: BOOLEAN_FLAGS,
    valueFlags: VALUE_FLAGS,
  });
  const command = positional[0];
  if (flags.help || !command) {
    process.stdout.write(`${USAGE}\n`);
    return flags.help ? 0 : 2;
  }
  if (command in COMMAND_FLAGS) {
    assertAllowedFlags(COMMAND_FLAGS, command, flags);
  }
  if (PENDING_COMMANDS.has(command)) {
    throw new Error(`${command}: not implemented`);
  }
  if (command === "write-brief") return cmdWriteBrief(flags);
  if (command === "mark-fresh") return cmdMarkFresh(flags);
  if (command === "status") return cmdStatus(flags);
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
