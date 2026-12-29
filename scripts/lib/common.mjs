import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const RETRYABLE_RENAME_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
const RENAME_RETRIES = 5;
const SLEEP_VIEW = new Int32Array(new SharedArrayBuffer(4));

export const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;

export function isQuotablePath(target) {
  return !CONTROL_CHARS_RE.test(target) && !/["\u201c\u201d\u201e$`%!]|\\$/.test(target);
}

export function pluginScript(file) {
  const target = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", file);
  return isQuotablePath(target) ? target : `<plugin-root>/scripts/${file}`;
}

export function workersCommand(args) {
  return `node "${pluginScript("ignis-workers.mjs")}" ${args}`;
}

const ESCAPED_ECHO_CHARS_RE = /[\u007f-\u009f\u2028\u2029]/g;

export function isIsoTimestamp(value) {
  return typeof value === "string" && !Number.isNaN(Date.parse(value)) && new Date(value).toISOString() === value;
}

export function stripBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

export function boundedEcho(value, maxLength = 64) {
  const text = String(value);
  const bounded = text.length > maxLength ? `${text.slice(0, maxLength)}...` : text;
  return JSON.stringify(bounded).replace(ESCAPED_ECHO_CHARS_RE, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

export function lstatOrNull(target, { missingCodes = ["ENOENT"] } = {}) {
  try {
    return fs.lstatSync(target);
  } catch (err) {
    if (missingCodes.includes(err?.code)) return null;
    throw err;
  }
}

export function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function canonicalPath(file) {
  const real = fs.realpathSync.native(file);
  return process.platform === "win32" ? real.toLowerCase() : real;
}

export function isMainModule(importMetaUrl) {
  if (!process.argv[1]) return false;
  try {
    return canonicalPath(process.argv[1]) === canonicalPath(fileURLToPath(importMetaUrl));
  } catch {
    return false;
  }
}

export function leaveCurrentFolder() {
  for (const getDir of [os.homedir, os.tmpdir]) {
    try {
      process.chdir(getDir());
      break;
    } catch {}
  }
}

export function pause(ms) {
  Atomics.wait(SLEEP_VIEW, 0, 0, ms);
}

export function renameWithRetry(from, to) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (err) {
      if (attempt >= RENAME_RETRIES || !RETRYABLE_RENAME_CODES.has(err?.code)) throw err;
      pause(20 + Math.floor(Math.random() * 31));
    }
  }
}

export function writePrivateFileAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(temp, text, { encoding: "utf8", mode: 0o600, flag: "wx" });
    renameWithRetry(temp, file);
  } catch (err) {
    try {
      fs.rmSync(temp, { force: true });
    } catch {}
    throw err;
  }
}

function jsonErrorOffset(text) {
  let i = 0;
  const fail = () => {
    throw i;
  };
  const ws = () => {
    while (i < text.length && [" ", "\t", "\n", "\r"].includes(text[i])) i++;
  };
  const expect = (ch) => {
    if (text[i] !== ch) fail();
    i++;
  };
  const string = () => {
    expect('"');
    for (;;) {
      const c = text[i];
      if (c === undefined || c < " ") fail();
      i++;
      if (c === '"') return;
      if (c !== "\\") continue;
      const esc = text[i];
      if (esc === "u") {
        if (!/^[0-9a-fA-F]{4}$/.test(text.slice(i + 1, i + 5))) fail();
        i += 5;
      } else if (esc !== undefined && '"\\/bfnrt'.includes(esc)) {
        i++;
      } else {
        fail();
      }
    }
  };
  const list = (close, item) => {
    i++;
    ws();
    if (text[i] === close) {
      i++;
      return;
    }
    for (;;) {
      ws();
      item();
      ws();
      if (text[i] === ",") i++;
      else {
        expect(close);
        return;
      }
    }
  };
  const value = () => {
    ws();
    const c = text[i];
    if (c === "{") {
      list("}", () => {
        string();
        ws();
        expect(":");
        value();
      });
    } else if (c === "[") {
      list("]", value);
    } else if (c === '"') {
      string();
    } else {
      const literal = /true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
      literal.lastIndex = i;
      const m = literal.exec(text);
      if (!m) fail();
      i += m[0].length;
    }
  };
  try {
    value();
    ws();
    if (i < text.length) fail();
  } catch (at) {
    return typeof at === "number" ? at : -1;
  }
  return -1;
}

export function parseJsonSafely(text) {
  try {
    return JSON.parse(text);
  } catch (err) {
    const given = /in JSON at position (\d+)(?: \(line \d+ column \d+\))?$/.exec(err.message);
    const reported = given ? Number(given[1]) : -1;
    const at = reported >= 0 && reported <= text.length ? reported : jsonErrorOffset(text);
    if (at < 0) throw new Error("invalid JSON");
    const before = text.slice(0, at);
    const line = before.split("\n").length;
    const column = at - before.lastIndexOf("\n");
    throw new Error(`invalid JSON at line ${line}, column ${column}`);
  }
}

export function parseJsonObject(text, label = "input") {
  const source = stripBom(text);
  if (source.trim() === "") {
    throw new Error(`${label} is empty`);
  }
  let parsed;
  try {
    parsed = parseJsonSafely(source);
  } catch (err) {
    throw new Error(`invalid ${label.replace(/ input$/, "")} JSON: ${err.message}`);
  }
  if (!isPlainObject(parsed)) {
    throw new Error(`${label} must be a JSON object`);
  }
  return parsed;
}
