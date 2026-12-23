import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { brokerDataDir, brokerHome } from "../scripts/broker/config.mjs";
import { readStdin, sanitizeConversationId } from "./lib.mjs";

const REDACTED = "[REDACTED]";
const MAX_SCANNED_CHARS = 8192;
const MAX_STORED_COMMAND_CHARS = 240;
const MAX_STORED_ERROR_CHARS = 1000;
const MAX_ERROR_DEPTH = 10;
const MAX_LOG_BYTES = 5 * 1024 * 1024;

const SECRET_KEYWORD = String.raw`(?:token|secret|password|passwd|pwd|api[-_]?key|access[-_]?key|private[-_]?key)`;
const ESCAPED_QUOTE = "[\\\\`]*(?:\"+|'+)";
const VALUE_AHEAD = String.raw`(?!\[REDACTED\])(?=[^\s;&|])`;
const ASSIGNMENT = SECRET_KEYWORD + "[\\w-]*(?:[\\\\`]*(?<keyQuotes>\"+|'+))?\\s*[:=]\\s*";
const KEY_NAME = String.raw`(?<![\w.-])(?=[\w.-]*${SECRET_KEYWORD})[\w.-]+`;
const AUTHORIZATION_SCHEME = "(?:bearer|basic|digest|negotiate|token)";
const FLAG = String.raw`(?<![\w.-])--[\w.-]*${SECRET_KEYWORD}[\w.-]*\s+(?:[:=]\s*)?(?!--)`;

const URL_PASSWORD = /(\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@'"]+:)[^\s/'"]+@/gi;
const authorizationPattern = (quote) =>
  new RegExp(
    String.raw`(\bauthorization(?:${quote})?\s*[:=]\s*(?:${quote})?(?:${AUTHORIZATION_SCHEME}\s+)?)[^\s"']*[^\s"'\\` + "`]",
    "gi"
  );
const AUTHORIZATION = authorizationPattern(`["']`);
const ESCAPED_AUTHORIZATION = authorizationPattern(ESCAPED_QUOTE);
const AUTHORIZATION_CREDENTIAL = new RegExp(
  String.raw`(\bauthorization(?:${ESCAPED_QUOTE})?\s*[:=]\s*(?:${ESCAPED_QUOTE})?\[REDACTED\][ \t]+(?:${AUTHORIZATION_SCHEME}\s+)?)(?!--|-[\w.-]*${SECRET_KEYWORD}|${AUTHORIZATION_SCHEME}\s)${VALUE_AHEAD}[^\s"']*[^\s"'\\` + "`]",
  "gi"
);
const SECRET_KEY = new RegExp(`(?:${FLAG}|${ASSIGNMENT})${VALUE_AHEAD}`, "gi");
const OTHER_SECRET_KEYS = [
  String.raw`${KEY_NAME}(?:${ESCAPED_QUOTE})?\s*\]\s*=+\s*`,
  String.raw`\bsetx(?:\.exe)?\s+(?:\/m\s+)?(?:${ESCAPED_QUOTE})?${KEY_NAME}(?:${ESCAPED_QUOTE})?\s+(?!=)`,
  String.raw`(?<![\w.-])-(?=[\w.-]*${SECRET_KEYWORD})[\w.-]+\s+(?![:=-])`,
  String.raw`\slogin(?=\s)(?:"[^"]*"|'[^']*'|[\\\x60^]\r?\n|(?!login\s)[^"';&|\r\n])*?(?<=\s)-p(?:\s*=\s*|(?:\s|[\\\x60^]\r?\n)+|(?!=|assw))`,
].map((key) => new RegExp(key + VALUE_AHEAD, "gi"));
const OBJECT_SECRET_KEY = new RegExp(`authorization|${SECRET_KEYWORD}`, "i");
const CONNECTION_FIELD =
  String.raw`(?<![\w.-])(?:server|host|data source|database|initial catalog|user(?: id)?|uid|driver|provider|endpoint)[ \t]*=`;
const LINE_END = String.raw`\\[nr]`;
const CONNECTION_VALUE = String.raw`(?:(?!${CONNECTION_FIELD}|${LINE_END})[^;&|"'\r\n])*`;
const CONNECTION_PASSWORD = String.raw`${CONNECTION_FIELD}${CONNECTION_VALUE}(?:;[ \t\w.-]+=${CONNECTION_VALUE})*?;[ \t]*(?:password|pwd)[ \t]*=[ \t]*`;
const SPACED_VALUE = new RegExp(
  String.raw`((?:${CONNECTION_PASSWORD}|\s(?:-[fd]|--(?:form|data|field|raw-field)[\w-]*)[\s=]+["']${KEY_NAME}=)\[REDACTED\])[ \t](?:(?!${LINE_END})[^;&|"'\r\n])*(?!${LINE_END})[^;&|"'\s]`,
  "gi"
);
const JOINED_SHELL_QUOTES = /(\[REDACTED\])(?:(?:\\'|"'")'[^']*(?:'|$))+/g;
const CUT_URL_PASSWORD = /(:\/\/[^\s:/@'"]+:)[^\s/'"]+$/;
const CUT_TOKEN =
  /(?<![\w.-])(?=[\w.-]+$)([\w.-]*?)\b(?:gh[pousr]_|github_pat_|glpat-|xox[abposr]-|sk-|A[SK]IA|eyJ)[\w.-]*$/;
const KNOWN_TOKEN =
  /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{20,}|xox[abposr]-[A-Za-z0-9-]{10,}|sk-[A-Za-z0-9_-]{20,}|A[SK]IA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)/g;

const QUOTE_OPENER = /([\\`]*)("+|'+)/y;
const BARE_VALUE = /[^\s"';&|]+/y;

function matchAt(pattern, text, index) {
  pattern.lastIndex = index;
  return pattern.exec(text);
}

function bareLengthAt(text, index) {
  return matchAt(BARE_VALUE, text, index)?.[0].length ?? 0;
}

function escapedValueEnd(text, from, quote, level) {
  const quotes = quote === '"' ? /(?<![\\`])([\\`]*)"/g : /(?<![\\`])([\\`]*)'/g;
  quotes.lastIndex = from;
  for (let match = quotes.exec(text); match; match = quotes.exec(text)) {
    const escapes = match[1].length;
    if (escapes < level) break;
    if (escapes % (2 * (level + 1)) === level) return quotes.lastIndex;
  }
  return text.length;
}

function doubledValueEnd(text, from, quote, width) {
  const runs = quote === '"' ? /(?<![\\`])([\\`]*)("+)/g : /(?<![\\`])([\\`]*)('+)/g;
  runs.lastIndex = from;
  for (let match = runs.exec(text); match; match = runs.exec(text)) {
    const unescaped = match[2].length - (match[1].length % 2);
    const rest = unescaped % (2 * width);
    if (rest >= width) return runs.lastIndex - (rest - width);
    if (rest > 0) break;
  }
  return text.length;
}

function secretValueEnd(text, start, keyQuotes = "") {
  const opener = matchAt(QUOTE_OPENER, text, start);
  if (!opener) return start + bareLengthAt(text, start);
  const [, escapes, run] = opener;
  const quote = run[0];
  if (escapes) return escapedValueEnd(text, start + escapes.length + 1, quote, escapes.length);
  if (keyQuotes && keyQuotes.length % 2 === 0 && run.startsWith(keyQuotes)) {
    return doubledValueEnd(text, start + keyQuotes.length, quote, keyQuotes.length);
  }
  if (run.length % 2 === 1) return doubledValueEnd(text, start + 1, quote, 1);
  const from = start + run.length;
  return /^[^\s;&|,)\]}"']/.test(text.slice(from, from + 1)) ? doubledValueEnd(text, from, quote, run.length) : from;
}

function redactKeyedValues(text, pattern) {
  let out = "";
  let covered = 0;
  for (const match of text.matchAll(pattern)) {
    const start = match.index + match[0].length;
    let end = secretValueEnd(text, start, match.groups?.keyQuotes);
    if (start <= covered || /^--.*[:=]$/s.test(match[0])) end += bareLengthAt(text, end);
    if (start > covered) out += text.slice(covered, start) + REDACTED;
    covered = Math.max(covered, end);
  }
  return out + text.slice(covered);
}

function cutToScanLimit(text) {
  if (text.length <= MAX_SCANNED_CHARS) return text;
  return text
    .slice(0, MAX_SCANNED_CHARS)
    .replace(CUT_URL_PASSWORD, `$1${REDACTED}`)
    .replace(CUT_TOKEN, `$1${REDACTED}`);
}

function redactSecrets(raw) {
  const text = cutToScanLimit(raw);
  const masked = text.replace(URL_PASSWORD, `$1${REDACTED}@`).replace(AUTHORIZATION, `$1${REDACTED}`);
  const known = redactKeyedValues(masked, SECRET_KEY)
    .replace(ESCAPED_AUTHORIZATION, `$1${REDACTED}`)
    .replace(KNOWN_TOKEN, REDACTED)
    .replace(AUTHORIZATION_CREDENTIAL, `$1${REDACTED}`);
  return OTHER_SECRET_KEYS.reduce(redactKeyedValues, known).replace(SPACED_VALUE, "$1").replace(JOINED_SHELL_QUOTES, "$1");
}

function redactErrorValue(value, seen, depth) {
  if (typeof value === "string") {
    return redactSecrets(value);
  }
  if (typeof value === "bigint") {
    return String(value);
  }
  if (value == null || typeof value !== "object") {
    return value;
  }
  if (depth >= MAX_ERROR_DEPTH) {
    return "[Truncated]";
  }
  if (seen.has(value)) {
    return "[Circular]";
  }
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  if (value instanceof RegExp) {
    return redactSecrets(value.toString());
  }
  if (value instanceof URL) {
    return redactSecrets(value.href);
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => redactErrorValue(item, seen, depth + 1));
    }
    const out = {};
    const keys = new Set(Object.keys(value));
    if (value instanceof Error) {
      for (const prop of ["name", "message", "code", "cause", "stack"]) {
        if (value[prop] !== undefined) keys.add(prop);
      }
    }
    for (const key of keys) {
      try {
        const item = value[key];
        const hidden = item !== null && typeof item === "object" && OBJECT_SECRET_KEY.test(key);
        out[key] = hidden ? REDACTED : redactErrorValue(item, seen, depth + 1);
      } catch {
        out[key] = "[Unreadable]";
      }
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

export function redactError(raw) {
  if (raw == null || raw === "" || raw === false) return null;
  let text;
  if (typeof raw === "string") {
    text = raw;
  } else {
    try {
      const sanitized = redactErrorValue(raw, new WeakSet(), 0);
      const serialized = JSON.stringify(sanitized);
      text = typeof serialized === "string" ? serialized : String(raw);
    } catch {
      text = String(raw);
    }
  }
  return redactSecrets(text).slice(0, MAX_STORED_ERROR_CHARS);
}

function isTestCommand(cmd) {
  return /\b(cargo\s+test|go\s+test|npm\s+test|pnpm\s+test|yarn\s+test|vitest|jest|pytest|node\s+--test|dotnet\s+test|ctest|mutants|stryker|mutmut)\b/i.test(
    cmd
  );
}

function rotateIfLarge(logFile, rotatedFile) {
  try {
    if (fs.statSync(logFile).size > MAX_LOG_BYTES) fs.renameSync(logFile, rotatedFile);
  } catch {}
}

function main() {
  try {
    const payload = readStdin();
    const convId = sanitizeConversationId(payload.conversationId);
    const baseDir = path.join(brokerDataDir(brokerHome()), "audit");
    fs.mkdirSync(baseDir, { recursive: true, mode: 0o700 });

    const toolName = String(payload?.toolCall?.name || "");
    const args = payload?.toolCall?.args || {};
    const entry = {
      ts: new Date().toISOString(),
      stepIdx: payload.stepIdx ?? null,
      tool: toolName,
      error: redactError(payload.error),
    };

    if (toolName === "run_command") {
      const cmd = String(args.CommandLine || "");
      entry.isTest = isTestCommand(cmd);
      entry.command = redactSecrets(cmd).slice(0, MAX_STORED_COMMAND_CHARS);
    } else if (args.Path) {
      entry.path = String(args.Path);
    }

    const logFile = path.join(baseDir, `${convId}.jsonl`);
    rotateIfLarge(logFile, path.join(baseDir, `${convId}.1.jsonl`));
    fs.appendFileSync(logFile, `${JSON.stringify(entry)}\n`, { encoding: "utf8", mode: 0o600 });
  } catch {}

  process.stdout.write(JSON.stringify({}));
}

function isEntrypoint() {
  if (!process.argv[1]) return false;
  try {
    const a = fs.realpathSync(process.argv[1]);
    const b = fs.realpathSync(fileURLToPath(import.meta.url));
    return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
  } catch {
    return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
}

if (isEntrypoint()) main();
