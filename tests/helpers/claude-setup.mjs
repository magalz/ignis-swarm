import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isolatedEnv, mk } from "../helpers.mjs";

export const FAKE_CLAUDE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-claude.mjs");

const SETTLE_TIMEOUT_MS = 15_000;

export function withIsolatedEnv(t, overrides = {}) {
  const iso = isolatedEnv(overrides);
  const saved = { ...process.env };
  for (const key of Object.keys(process.env)) {
    if (!(key in iso.env)) delete process.env[key];
  }
  Object.assign(process.env, iso.env);
  t.after(() => {
    for (const key of Object.keys(process.env)) {
      if (!(key in saved)) delete process.env[key];
    }
    Object.assign(process.env, saved);
    iso.cleanup();
  });
  return iso;
}

/** A temp folder that only this test uses, and the environment that makes it the temp folder. */
export function ownTemp(t) {
  const dir = mk(t, "ignis-claude-temp-");
  return { env: { TEMP: dir, TMP: dir, TMPDIR: dir }, names: () => fs.readdirSync(dir) };
}

export function writeConfig(dir, config) {
  fs.writeFileSync(path.join(dir, ".fake-claude.json"), JSON.stringify(config));
}

export function recordPath(dir) {
  return path.join(dir, ".fake-claude-record.json");
}

export function readRecord(dir) {
  return JSON.parse(fs.readFileSync(recordPath(dir), "utf8"));
}

/** The record, or null while the fake program writes it or was ended in the middle of that. */
export function tryRecord(dir) {
  try {
    return readRecord(dir);
  } catch {
    return null;
  }
}

export function mcpDirOf(record) {
  return path.dirname(record.args[record.args.indexOf("--mcp-config") + 1]);
}

/** The error a promise rejects with; a promise that stays open fails the test instead of holding it. */
export async function rejectionOf(promise) {
  let timer;
  const open = new Promise((resolve) => {
    timer = setTimeout(resolve, SETTLE_TIMEOUT_MS, "still open");
  });
  const outcome = await Promise.race([promise.then(() => "resolved", (err) => ({ err })), open]);
  clearTimeout(timer);
  assert.ok(outcome.err, `expected the call to fail, but it is ${outcome}`);
  return outcome.err;
}
