#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import {
  addBacklogItem,
  closeBacklogItem,
  countOpenBacklogItems,
  listBacklogItems,
} from "./lib/backlog.mjs";
import { assertAllowedFlags, output, parseFlags, resolveCwd } from "./lib/cli-args.mjs";
import { LANGUAGES, checkLanguages, findPrograms } from "./lib/code-intelligence.mjs";
import { boundedEcho, isMainModule, isPlainObject, isQuotablePath, pluginScript, stripBom } from "./lib/common.mjs";
import { briefPathFor, isBriefTracked, MAX_BRIEF_BYTES, SHARED_BRIEF_PATH, writeBrief } from "./lib/project-brief.mjs";
import { compareFingerprint, computeFingerprint, countLanguages, detectProject, listTrackedFiles } from "./lib/project-detect.mjs";
import {
  PROJECT_STATE_FILE,
  listTrackedStateFiles,
  readProjectState,
  resolveProjectTrackers,
  writeProjectState,
} from "./lib/project-state.mjs";
import { WORKSPACE_STATE_DIR, assertContainedEntry, resolveWorkspaceRoot } from "./lib/workspace-state.mjs";
import { parseJsonSafely } from "./broker/trust.mjs";
import { codeIntelligenceStatus } from "./broker/code-intelligence-setup.mjs";
import { brokerDataDir, brokerHome } from "./broker/config.mjs";
import { loadOnboardingState } from "./broker/onboarding.mjs";

const BOOLEAN_FLAGS = new Set(["json", "help", "stdin"]);
const VALUE_FLAGS = new Set(["cwd", "file", "location", "title", "source", "notes-file", "status", "reason", "ref", "stack", "answer"]);
const COMMAND_FLAGS = {
  "write-brief": new Set(["file", "location", "cwd", "json", "help"]),
  "mark-fresh": new Set(["cwd", "json", "help"]),
  status: new Set(["cwd", "json", "help"]),
  detect: new Set(["cwd", "json", "help"]),
  save: new Set(["file", "stdin", "cwd", "json", "help"]),
  skip: new Set(["cwd", "json", "help"]),
  languages: new Set(["stack", "answer", "cwd", "json", "help"]),
  "language-notice": new Set(["cwd", "help"]),
};
const BACKLOG_FLAGS = {
  add: new Set(["title", "source", "notes-file", "json", "cwd"]),
  list: new Set(["status", "json", "cwd"]),
  close: new Set(["reason", "ref", "json", "cwd"]),
};
const SAVE_MAX_BYTES = 65536;
const NOTES_MAX_BYTES = 16384;
const SAVE_KEYS = new Set(["setup", "brief", "trackers", "backlog"]);
const TRACKED_STATE_ERROR =
  "git tracks files under .ignis-swarm/ (or git failed); project state is ignored and nothing was written";
const TRACKED_READ_ERROR =
  "git tracks files under .ignis-swarm/ (or git failed); project state is ignored";
const BACKLOG_USAGE = "usage: ignis-project backlog add|list|close [options]";
const LANGUAGES_USAGE = "usage: ignis-project languages [--stack a,b] [--answer shown|later|never] [--cwd <dir>] [--json]";
const LANGUAGE_ANSWERS = new Set(["shown", "later", "never"]);
const NO_ANSWERS = { never: false, answered: [] };
const SMALL_PROJECT_FILES = 10;
const MIN_LANGUAGE_FILES = 3;
const DETECT_TIMEOUT_MS = 5000;
const NOTICE_BUDGET_MS = 1200;

const USAGE = [
  "usage: ignis-project <command> [options]",
  "commands:",
  "  detect [--cwd <dir>] [--json]",
  "  save (--file <path> | --stdin) [--cwd <dir>] [--json]",
  "  skip [--cwd <dir>] [--json]",
  "  languages [--stack a,b] [--answer shown|later|never] [--cwd <dir>] [--json]",
  "  language-notice [--cwd <dir>]   (for the session start: names a new language without a program, once)",
  "  backlog add --title <text> --source plan|review|swarm|user [--notes-file <path>] [--cwd <dir>] [--json]",
  "  backlog list [--status open|done|dropped|moved|all] [--cwd <dir>] [--json]",
  "  backlog close <id> --reason done|dropped|moved [--ref <text>] [--cwd <dir>] [--json]",
  "  write-brief --file <path> --location shared|local [--cwd <dir>] [--json]",
  "  mark-fresh [--cwd <dir>] [--json]",
  "  status [--cwd <dir>] [--json]",
].join("\n");

function assertStateWritable(root, message = TRACKED_STATE_ERROR) {
  const tracked = listTrackedStateFiles(root);
  if (tracked === null || tracked.length > 0) {
    throw new Error(message);
  }
}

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

function listOrNone(values) {
  return values.length === 0 ? "none" : values.join(", ");
}

function detectLines(detected) {
  const languages =
    detected.languages.length === 0
      ? "none"
      : detected.languages.map((entry) => `${entry.name} (${entry.files})`).join(", ");
  const remote = detected.remote === null ? "none" : `${detected.remote.host} (${detected.remote.kind})`;
  return [
    `git: ${detected.git ? "yes" : "no"}`,
    `empty: ${detected.empty ? "yes" : "no"}`,
    `languages: ${languages}`,
    `package managers: ${listOrNone(detected.packageManagers)}`,
    `key files: ${listOrNone(detected.keyFiles)}`,
    `ci files: ${listOrNone(detected.ciFiles)}`,
    `package scripts: ${listOrNone(detected.packageScripts)}`,
    `remote: ${remote}`,
  ];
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
  const open = payload.backlog.open === null ? "refused" : `${payload.backlog.open} open`;
  const tracker = payload.backlog.tracker === null ? "" : ` (${formatTracker(payload.backlog.tracker)})`;
  lines.push(`backlog: ${payload.backlog.destination} (${open})${tracker}`);
  return lines;
}

function readBoundedFile(filePath, maxBytes, label) {
  let fd;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
  } catch (err) {
    const code = err instanceof Error && err.code ? err.code : "EUNKNOWN";
    throw new Error(`cannot read ${filePath}: ${code}`);
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      throw new Error(`cannot read ${filePath}: not a regular file`);
    }
    if (stat.size > maxBytes) {
      throw new Error(`${label} exceeds ${maxBytes} bytes`);
    }
    return fs.readFileSync(fd, "utf8");
  } finally {
    fs.closeSync(fd);
  }
}

function cmdDetect(flags) {
  const cwd = resolveCwd(flags);
  const detected = detectProject(resolveWorkspaceRoot(cwd));
  output(Boolean(flags.json), detected, detectLines(detected));
  return 0;
}

function cmdSave(flags) {
  const cwd = resolveCwd(flags);
  assertStateWritable(resolveWorkspaceRoot(cwd));
  const hasFile = flags.file !== undefined;
  const hasStdin = flags.stdin === true;
  if (hasFile === hasStdin) {
    throw new Error("save takes exactly one of --file and --stdin");
  }
  const raw = hasFile
    ? readBoundedFile(path.resolve(flags.file), SAVE_MAX_BYTES, "save input")
    : fs.readFileSync(0, "utf8");
  if (!hasFile && Buffer.byteLength(raw, "utf8") > SAVE_MAX_BYTES) {
    throw new Error(`save input exceeds ${SAVE_MAX_BYTES} bytes`);
  }
  const text = stripBom(raw);
  if (text.length === 0) {
    throw new Error("save input is empty");
  }
  const input = parseJsonSafely(text);
  if (!isPlainObject(input)) {
    throw new Error("save input must be a JSON object");
  }
  for (const key of Object.keys(input)) {
    if (!SAVE_KEYS.has(key)) {
      throw new Error("save accepts only setup, brief, trackers and backlog");
    }
  }
  const state = writeProjectState(cwd, input);
  output(Boolean(flags.json), state, [
    `saved ${WORKSPACE_STATE_DIR}/${PROJECT_STATE_FILE} (setup: ${state.setup}, trackers: ${state.trackers.length}, backlog: ${state.backlog})`,
  ]);
  return 0;
}

function cmdSkip(flags) {
  const cwd = resolveCwd(flags);
  const root = resolveWorkspaceRoot(cwd);
  assertStateWritable(root);
  const state = writeProjectState(cwd, { setup: "skipped" });
  output(Boolean(flags.json), state, [`project setup skipped for ${root}`]);
  return 0;
}

function detectLanguageIds(root, timeoutMs) {
  const counts = countLanguages(listTrackedFiles(root, timeoutMs) ?? []);
  const total = counts.reduce((sum, { files }) => sum + files, 0);
  const minimum = total < SMALL_PROJECT_FILES ? 1 : MIN_LANGUAGE_FILES;
  const names = new Set(counts.filter(({ files }) => files >= minimum).map(({ name }) => name));
  return LANGUAGES.filter(({ detectName }) => names.has(detectName)).map(({ id }) => id);
}

function parseStack(text) {
  const names = text.split(",").map((name) => name.trim()).filter(Boolean);
  const isNamed = ({ id, label }, name) => [id, label.toLowerCase()].includes(name.toLowerCase());
  return {
    ids: LANGUAGES.filter((language) => names.some((name) => isNamed(language, name))).map(({ id }) => id),
    unknown: names.filter((name) => !LANGUAGES.some((language) => isNamed(language, name))),
  };
}

function recordAnswer(cwd, { never = false, ids = [], isAllowed = () => true }) {
  const { state } = readProjectState(cwd);
  if (state === null) throw new Error("project setup has not run here, so the answer was not saved");
  const current = state.codeIntelligence ?? NO_ANSWERS;
  if (!isAllowed(state)) return { answers: current, added: [] };
  const added = ids.filter((id) => !current.answered.includes(id));
  const answers = { never: current.never || never, answered: [...current.answered, ...added] };
  if (answers.never !== current.never || added.length > 0) writeProjectState(cwd, { codeIntelligence: answers });
  return { answers, added };
}

function languageServerChoice() {
  const home = brokerHome();
  const { server, managed, mcpls } = codeIntelligenceStatus({ home, dataDir: brokerDataDir(home) });
  if (server === null) return { enabled: false, reason: "no code-intelligence server is chosen." };
  if (server !== "mcpls") return { enabled: false, reason: `the chosen server is ${server}, and it has its own list of languages.` };
  if (!managed) return { enabled: false, reason: "mcpls runs with your own configuration." };
  if (!mcpls.isSetUp) {
    return { enabled: false, reason: "mcpls is turned off or its program is gone. Set it up again: ignis-broker code-intelligence --set-up-mcpls" };
  }
  return { enabled: true, reason: null };
}

function languageLines({ status, label, path: programPath, reason, install }) {
  if (status === "ready") return [`${label}: ready`];
  const pathLines = status === "broken" && programPath ? [`  path: ${programPath}`] : [];
  return [
    `${label}: ${status}. ${reason}`,
    ...pathLines,
    `  install: ${install.command}`,
    ...(install.note ? [`  note: ${install.note}`] : []),
  ];
}

async function cmdLanguages(flags, positional) {
  if (positional.length !== 1 || (flags.answer !== undefined && !LANGUAGE_ANSWERS.has(flags.answer))) {
    throw new Error(LANGUAGES_USAGE);
  }
  const cwd = resolveCwd(flags);
  const root = resolveWorkspaceRoot(cwd);
  const { ids, unknown } = flags.stack === undefined ? { ids: null, unknown: [] } : parseStack(flags.stack);
  const languageIds = () => ids ?? detectLanguageIds(root, DETECT_TIMEOUT_MS);
  const unknownLines = unknown.length === 0 ? [] : [`Not in the list, so not checked: ${unknown.map((name) => boundedEcho(name)).join(", ")}`];

  if (flags.answer !== undefined) {
    assertStateWritable(root);
    const { answers } = recordAnswer(cwd, flags.answer === "never" ? { never: true } : { ids: languageIds() });
    output(Boolean(flags.json), answers, [
      `answered: ${listOrNone(answers.answered)}`,
      `never ask: ${answers.never ? "yes" : "no"}`,
      ...unknownLines,
    ]);
    return 0;
  }

  const state = listTrackedStateFiles(root)?.length === 0 ? readProjectState(cwd).state : null;
  const { never } = state?.codeIntelligence ?? NO_ANSWERS;
  const { enabled, reason } = languageServerChoice();
  const languages = enabled ? await checkLanguages(languageIds()) : [];
  const found = languages.length === 0 ? ["No language of the list was found."] : languages.flatMap(languageLines);
  const lines = enabled ? [...found, ...unknownLines] : [`Nothing was checked: ${reason}`];
  output(Boolean(flags.json), { enabled, never, languages }, lines);
  return 0;
}

function languageNotice(cwd) {
  const inTime = (run) => {
    const timeoutMs = Math.floor(NOTICE_BUDGET_MS - performance.now());
    return timeoutMs > 0 ? run(timeoutMs) : null;
  };
  const isAllowed = (state) => state?.setup === "done" && !state.codeIntelligence?.never;
  const { root, state } = readProjectState(cwd);
  if (!isAllowed(state) || !languageServerChoice().enabled) return null;
  if (inTime((timeoutMs) => listTrackedStateFiles(root, { timeoutMs }))?.length !== 0) return null;

  const programs = findPrograms(inTime((timeoutMs) => detectLanguageIds(root, timeoutMs)) ?? []).filter(({ found }) => !found);
  const ids = inTime(() => recordAnswer(cwd, { ids: programs.map(({ id }) => id), isAllowed }).added) ?? [];
  if (ids.length === 0) return null;
  const missing = programs.filter(({ id }) => ids.includes(id));

  const names = new Intl.ListFormat("en").format(missing.map(({ label }) => label));
  const installs = missing
    .map(({ label, install }) => `${label}: \`${install.command}\`${install.note ? ` (${install.note})` : ""}`)
    .join("; ");
  const cwdFlag = isQuotablePath(root) ? ` --cwd "${root}"` : "";
  return (
    `[ignis-swarm][Code Intelligence] No language server was found for ${names}: without stopping the user's request, ask the user once whether to install it, ` +
    `show the command for the user to run (${installs}), and record the answer (shown, later, or never for no more questions in this project) with: ` +
    `node "${pluginScript("ignis-project.mjs")}" languages --stack ${ids.join(",")} --answer shown${cwdFlag}`
  );
}

function cmdLanguageNotice(flags) {
  try {
    const notice = languageNotice(resolveCwd(flags));
    if (notice) process.stdout.write(`${notice}\n`);
  } catch {}
  return 0;
}

function cmdBacklogAdd(flags, positional) {
  const cwd = resolveCwd(flags);
  if (positional.length !== 2) {
    throw new Error(BACKLOG_USAGE);
  }
  assertStateWritable(resolveWorkspaceRoot(cwd));
  const notes =
    flags["notes-file"] === undefined
      ? ""
      : stripBom(readBoundedFile(path.resolve(flags["notes-file"]), NOTES_MAX_BYTES, "notes file"));
  const item = addBacklogItem(cwd, { title: flags.title, notes, source: flags.source });
  output(Boolean(flags.json), item, [item.id]);
  return 0;
}

function cmdBacklogList(flags, positional) {
  const cwd = resolveCwd(flags);
  if (positional.length !== 2) {
    throw new Error(BACKLOG_USAGE);
  }
  assertStateWritable(resolveWorkspaceRoot(cwd), TRACKED_READ_ERROR);
  const status = flags.status === undefined ? "open" : flags.status;
  const items = listBacklogItems(cwd, { status });
  const lines =
    items.length === 0
      ? [`no ${status} backlog items`]
      : items.map((item) => `${item.id} [${item.status}] (${item.source}) ${item.title}`);
  output(Boolean(flags.json), items, lines);
  return 0;
}

function cmdBacklogClose(flags, positional) {
  const cwd = resolveCwd(flags);
  if (positional.length !== 3) {
    throw new Error(BACKLOG_USAGE);
  }
  assertStateWritable(resolveWorkspaceRoot(cwd));
  const item = closeBacklogItem(cwd, positional[2], { reason: flags.reason, ref: flags.ref });
  output(Boolean(flags.json), item, [`${item.id} closed as ${item.status}`]);
  return 0;
}

function cmdBacklog(flags, positional) {
  const subcommand = positional[1];
  if (!Object.hasOwn(BACKLOG_FLAGS, subcommand)) {
    throw new Error(BACKLOG_USAGE);
  }
  assertAllowedFlags(BACKLOG_FLAGS, subcommand, flags);
  if (subcommand === "add") return cmdBacklogAdd(flags, positional);
  if (subcommand === "list") return cmdBacklogList(flags, positional);
  return cmdBacklogClose(flags, positional);
}

function cmdWriteBrief(flags) {
  const cwd = resolveCwd(flags);
  if (typeof flags.file !== "string" || flags.file.length === 0) {
    throw new Error("write-brief requires --file <path>");
  }
  if (flags.location !== "shared" && flags.location !== "local") {
    throw new Error("write-brief --location must be shared or local");
  }
  const text = readBoundedFile(path.resolve(flags.file), MAX_BRIEF_BYTES, "brief file");
  const root = resolveWorkspaceRoot(cwd);
  assertStateWritable(root);
  readProjectState(cwd);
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
  assertStateWritable(resolveWorkspaceRoot(cwd));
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
  const root = resolveWorkspaceRoot(cwd);
  const trackedFiles = listTrackedStateFiles(root);
  const state = trackedFiles?.length === 0 ? readProjectState(cwd).state : null;
  const resolved = resolveProjectTrackers({ state, globalTrackers: readGlobalTrackers(), trackedFiles });

  let brief = null;
  let stale = null;
  if (resolved.trackerSource !== "refused") {
    const location = state?.brief?.location ?? null;
    const relPath = location === null ? SHARED_BRIEF_PATH : briefPathFor(location);
    brief = {
      location,
      path: relPath,
      exists: briefExists(root, relPath),
      tracked: isBriefTracked(root, relPath),
    };
    if (state?.fingerprint) {
      stale = compareFingerprint(root, state.fingerprint.files);
    }
  }

  const open = resolved.trackerSource === "refused" ? null : countOpenBacklogItems(cwd);
  const payload = {
    root,
    setup: resolved.setup,
    brief,
    stale,
    trackers: resolved.trackers,
    trackerSource: resolved.trackerSource,
    backlog: { destination: resolved.backlog, tracker: resolved.backlogTracker, open },
  };
  output(Boolean(flags.json), payload, statusLines(payload));
  return 0;
}

export async function main(argv = process.argv.slice(2)) {
  const { positional, flags } = parseFlags(argv, {
    booleanFlags: BOOLEAN_FLAGS,
    valueFlags: VALUE_FLAGS,
  });
  const command = positional[0];
  if (flags.help || !command) {
    process.stdout.write(`${USAGE}\n`);
    return flags.help ? 0 : 2;
  }
  if (Object.hasOwn(COMMAND_FLAGS, command)) {
    assertAllowedFlags(COMMAND_FLAGS, command, flags);
  }
  if (command === "detect") return cmdDetect(flags);
  if (command === "save") return cmdSave(flags);
  if (command === "skip") return cmdSkip(flags);
  if (command === "languages") return cmdLanguages(flags, positional);
  if (command === "language-notice") return cmdLanguageNotice(flags);
  if (command === "backlog") return cmdBacklog(flags, positional);
  if (command === "write-brief") return cmdWriteBrief(flags);
  if (command === "mark-fresh") return cmdMarkFresh(flags);
  if (command === "status") return cmdStatus(flags);
  process.stderr.write(`unknown command: ${command}\n${USAGE}\n`);
  return 2;
}

if (isMainModule(import.meta.url)) {
  try {
    process.exitCode = await main();
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  }
}
