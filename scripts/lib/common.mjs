import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const RETRYABLE_RENAME_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
const RENAME_RETRIES = 5;
const SLEEP_VIEW = new Int32Array(new SharedArrayBuffer(4));

export const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;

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

function pause(ms) {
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
