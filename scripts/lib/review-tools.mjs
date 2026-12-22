import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { boundedEcho, isPlainObject, parseJsonObject } from "./common.mjs";

export const REVIEW_TOOLS_SERVER_NAME = "ignis-review";
export const DEFAULT_CHECK_TIMEOUT_MS = 120_000;
export const MAX_CHECK_TIMEOUT_MS = 1_800_000;
export const MAX_CHECKS = 20;
const TOOL_CALL_MARGIN_MS = 150_000;

export const REVIEW_TOOLS_SERVER_ENTRY = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "review-tools-server.mjs"
);

const CHECK_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const FILE_KEYS = new Set(["checks"]);
const CHECK_KEYS = new Set(["name", "command", "timeoutMs"]);

export function reviewToolPermissions(checks) {
  const tools = ["git_log", "git_show", ...(checks.length > 0 ? ["run_check"] : [])];
  return tools.map((tool) => `mcp__${REVIEW_TOOLS_SERVER_NAME}__${tool}`);
}

function refuseUnknownKeys(value, known, where) {
  const extra = Object.keys(value).find((key) => !known.has(key));
  if (extra !== undefined) throw new Error(`${where} has an unknown key ${boundedEcho(extra)}`);
}

function parseCheck(raw, index, names) {
  if (!isPlainObject(raw)) throw new Error(`checks file: check ${index + 1} must be an object`);
  refuseUnknownKeys(raw, CHECK_KEYS, `checks file: check ${index + 1}`);
  const { name, command, timeoutMs = DEFAULT_CHECK_TIMEOUT_MS } = raw;
  if (typeof name !== "string" || !CHECK_NAME_RE.test(name)) {
    throw new Error(`checks file: check ${index + 1} has an invalid name ${boundedEcho(name)}`);
  }
  if (names.has(name)) throw new Error(`checks file: the name "${name}" is repeated`);
  names.add(name);
  const isCommand =
    Array.isArray(command) &&
    command.length > 0 &&
    command.every((part) => typeof part === "string" && !part.includes("\0")) &&
    command[0].trim() !== "";
  if (!isCommand) {
    throw new Error(`checks file: "${name}" needs a command as a list: the program, then each argument`);
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_CHECK_TIMEOUT_MS) {
    throw new Error(`checks file: "${name}" needs a timeoutMs from 1 to ${MAX_CHECK_TIMEOUT_MS}`);
  }
  return { name, command, timeoutMs };
}

export function parseChecks(text) {
  const parsed = parseJsonObject(text, "checks file");
  refuseUnknownKeys(parsed, FILE_KEYS, "checks file");
  if (!Array.isArray(parsed.checks) || parsed.checks.length === 0) {
    throw new Error("checks file: needs a list `checks` with at least one check");
  }
  if (parsed.checks.length > MAX_CHECKS) {
    throw new Error(`checks file: at most ${MAX_CHECKS} checks are allowed`);
  }
  const names = new Set();
  return parsed.checks.map((raw, index) => parseCheck(raw, index, names));
}

export function writeReviewToolsFiles(dir, { root, checks }) {
  const mcpConfigPath = path.join(dir, "mcp-config.json");
  const configPath = path.join(dir, "review-tools.json");
  const reportPath = path.join(dir, "review-tools-report.jsonl");
  const server = {
    command: process.execPath,
    args: [REVIEW_TOOLS_SERVER_ENTRY, configPath],
    timeout: checks.reduce((total, check) => total + check.timeoutMs, TOOL_CALL_MARGIN_MS),
  };
  const options = { encoding: "utf8", mode: 0o600 };
  fs.writeFileSync(configPath, JSON.stringify({ root, checks, reportPath }), options);
  fs.writeFileSync(
    mcpConfigPath,
    JSON.stringify({ mcpServers: { [REVIEW_TOOLS_SERVER_NAME]: server } }),
    options
  );
  return { mcpConfigPath, reportPath };
}

export function readReviewToolsConfig(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

export function appendReviewToolsEvent(reportPath, event) {
  fs.appendFileSync(reportPath, `${JSON.stringify(event)}\n`, { encoding: "utf8", mode: 0o600 });
}

function listChecks(events) {
  const checks = [];
  let open = null;
  for (const { event, name, exitCode, timedOut, durationMs } of events) {
    if (event === "started") {
      open = { name, exitCode: null, timedOut: false, durationMs: null };
      checks.push(open);
    } else if (event === "check") {
      if (open?.name === name) checks.pop();
      checks.push({ name, exitCode, timedOut, durationMs });
      open = null;
    }
  }
  return checks;
}

export function readReviewToolsReport(reportPath) {
  let text;
  try {
    text = fs.readFileSync(reportPath, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") return { ready: false, checks: [] };
    throw err;
  }
  const events = text
    .split("\n")
    .slice(0, -1)
    .map((line) => JSON.parse(line));
  return {
    ready: events.some(({ event }) => event === "ready"),
    checks: listChecks(events),
  };
}
