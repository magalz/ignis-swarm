import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { writePrivateFileAtomic } from "../lib/common.mjs";

const TOKEN_FILE = "panel-token";
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

function readToken(dataDir) {
  try {
    const text = fs.readFileSync(path.join(dataDir, TOKEN_FILE), "utf8");
    return TOKEN_RE.test(text) ? text : null;
  } catch (err) {
    if (err?.code === "ENOENT") return null;
    throw err;
  }
}

export function panelToken(dataDir) {
  const stored = readToken(dataDir);
  if (stored) return stored;
  const token = crypto.randomBytes(32).toString("base64url");
  writePrivateFileAtomic(path.join(dataDir, TOKEN_FILE), token);
  return token;
}

export function isPanelToken(dataDir, value) {
  const token = readToken(dataDir);
  if (!token || typeof value !== "string") return false;
  const actual = Buffer.from(value, "utf8");
  const expected = Buffer.from(token, "utf8");
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}
