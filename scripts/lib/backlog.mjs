import fs from "node:fs";
import path from "node:path";
import { isPlainObject, writePrivateFileAtomic } from "./common.mjs";
import {
  WORKSPACE_STATE_DIR,
  assertContainedEntry,
  ensureStateDir,
  resolveWorkspaceRoot,
} from "./workspace-state.mjs";

export const BACKLOG_FILE = "backlog.json";
export const VALID_BACKLOG_SOURCES = new Set(["plan", "review", "swarm", "user"]);
export const VALID_BACKLOG_STATUSES = new Set(["open", "done", "dropped", "moved"]);

const BACKLOG_VERSION = 1;
const CLOSABLE_REASONS = new Set(["done", "dropped", "moved"]);
const BACKLOG_FIELDS = new Set(["version", "nextId", "items"]);
const ITEM_FIELDS = new Set(["id", "title", "notes", "source", "status", "createdAt", "updatedAt", "closedAt", "ref"]);
const ITEM_ID_RE = /^B-([1-9]\d*)$/;
const MAX_TITLE_LENGTH = 200;
const MAX_NOTES_LENGTH = 4000;
const MAX_REF_LENGTH = 200;
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;
const NOTES_CONTROL_CHARS_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;

function boundedValue(value) {
  const text = JSON.stringify(value);
  return (text === undefined ? String(value) : text).slice(0, 64);
}

function emptyBacklog() {
  return { version: BACKLOG_VERSION, nextId: 1, items: [] };
}

function validateTimestamp(value, field) {
  if (
    typeof value !== "string" ||
    Number.isNaN(Date.parse(value)) ||
    new Date(value).toISOString() !== value
  ) {
    throw new Error(`${field} must be an ISO timestamp string`);
  }
  return value;
}

function validateTitle(value) {
  if (typeof value !== "string" || value.length < 1 || value.length > MAX_TITLE_LENGTH) {
    throw new Error("title must be a string of 1-200 characters");
  }
  if (CONTROL_CHARS_RE.test(value)) {
    throw new Error("title must not contain control characters");
  }
  return value;
}

function validateNotes(value) {
  if (typeof value !== "string") {
    throw new Error("notes must be a string");
  }
  if (value.length > MAX_NOTES_LENGTH) {
    throw new Error("notes must be at most 4000 characters");
  }
  if (NOTES_CONTROL_CHARS_RE.test(value)) {
    throw new Error("notes must not contain control characters other than line breaks and tabs");
  }
  return value;
}

function validateRef(value) {
  if (value === null) return null;
  if (typeof value !== "string" || value.length < 1 || value.length > MAX_REF_LENGTH) {
    throw new Error("ref must be null or a string of 1-200 characters");
  }
  if (CONTROL_CHARS_RE.test(value)) {
    throw new Error("ref must not contain control characters");
  }
  return value;
}

function validateSource(value) {
  if (typeof value !== "string" || !VALID_BACKLOG_SOURCES.has(value)) {
    throw new Error(`source must be one of: ${[...VALID_BACKLOG_SOURCES].join(", ")}`);
  }
  return value;
}

function validateStatus(value) {
  if (typeof value !== "string" || !VALID_BACKLOG_STATUSES.has(value)) {
    throw new Error(`status must be one of: ${[...VALID_BACKLOG_STATUSES].join(", ")}`);
  }
  return value;
}

function validateItem(raw, index) {
  if (!isPlainObject(raw)) {
    throw new Error(`items[${index}] must be a plain object`);
  }
  for (const key of Object.keys(raw)) {
    if (!ITEM_FIELDS.has(key)) {
      throw new Error(`items[${index}] has unknown field ${boundedValue(key)}`);
    }
  }
  try {
    if (typeof raw.id !== "string" || !ITEM_ID_RE.test(raw.id)) {
      throw new Error("id must match B-<n>");
    }
    const status = validateStatus(raw.status);
    const title = validateTitle(raw.title);
    const notes = validateNotes(raw.notes);
    const source = validateSource(raw.source);
    const createdAt = validateTimestamp(raw.createdAt, "createdAt");
    const updatedAt = validateTimestamp(raw.updatedAt, "updatedAt");
    let closedAt = raw.closedAt;
    if (status === "open") {
      if (closedAt !== null) {
        throw new Error("closedAt must be null when status is open");
      }
    } else {
      if (closedAt === null) {
        throw new Error("closedAt must be an ISO timestamp when status is not open");
      }
      closedAt = validateTimestamp(closedAt, "closedAt");
    }
    const ref = validateRef(raw.ref);
    if (status === "moved" && ref === null) {
      throw new Error("ref is required when status is moved");
    }
    return { id: raw.id, title, notes, source, status, createdAt, updatedAt, closedAt, ref };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`items[${index}].${message}`);
  }
}

export function validateBacklog(raw) {
  if (!isPlainObject(raw)) {
    throw new Error("backlog must be a plain JSON object");
  }
  for (const key of Object.keys(raw)) {
    if (!BACKLOG_FIELDS.has(key)) {
      throw new Error(`backlog has unknown field ${boundedValue(key)}`);
    }
  }
  if (raw.version !== BACKLOG_VERSION) {
    throw new Error("version must be 1");
  }
  if (!Array.isArray(raw.items)) {
    throw new Error("items must be an array");
  }
  if (!Number.isSafeInteger(raw.nextId) || raw.nextId < 1) {
    throw new Error("nextId must be a safe integer of at least 1");
  }

  const seen = new Set();
  const items = [];
  let maxIdNumber = 0;
  for (let index = 0; index < raw.items.length; index += 1) {
    const item = validateItem(raw.items[index], index);
    if (seen.has(item.id)) {
      throw new Error(`duplicate item id ${boundedValue(item.id)}`);
    }
    seen.add(item.id);
    maxIdNumber = Math.max(maxIdNumber, Number(ITEM_ID_RE.exec(item.id)[1]));
    items.push(item);
  }
  if (raw.nextId <= maxIdNumber) {
    throw new Error("nextId must be greater than every item id number");
  }
  return { version: BACKLOG_VERSION, nextId: raw.nextId, items };
}

export function readBacklog(cwd) {
  const root = resolveWorkspaceRoot(cwd);
  const stateDir = path.join(root, WORKSPACE_STATE_DIR);
  const backlogPath = path.join(stateDir, BACKLOG_FILE);
  if (!assertContainedEntry(root, WORKSPACE_STATE_DIR, "dir", WORKSPACE_STATE_DIR)) {
    return { root, path: backlogPath, backlog: emptyBacklog() };
  }
  if (!assertContainedEntry(stateDir, BACKLOG_FILE, "file", `${WORKSPACE_STATE_DIR}/${BACKLOG_FILE}`)) {
    return { root, path: backlogPath, backlog: emptyBacklog() };
  }

  let text;
  try {
    text = fs.readFileSync(backlogPath, "utf8");
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`cannot read backlog file ${backlogPath}: ${message}`);
  }

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`invalid backlog file: ${backlogPath}`);
  }

  try {
    return { root, path: backlogPath, backlog: validateBacklog(parsed) };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`invalid backlog file ${backlogPath}: ${message}`);
  }
}

export function addBacklogItem(cwd, { title, notes = "", source } = {}) {
  const cleanTitle = validateTitle(title);
  const cleanNotes = validateNotes(notes);
  const cleanSource = validateSource(source);

  const { stateDir } = ensureStateDir(cwd);
  const { backlog } = readBacklog(cwd);
  const now = new Date().toISOString();
  const item = {
    id: `B-${backlog.nextId}`,
    title: cleanTitle,
    notes: cleanNotes,
    source: cleanSource,
    status: "open",
    createdAt: now,
    updatedAt: now,
    closedAt: null,
    ref: null,
  };
  const updated = validateBacklog({
    version: BACKLOG_VERSION,
    nextId: backlog.nextId + 1,
    items: [...backlog.items, item],
  });

  const backlogPath = path.join(stateDir, BACKLOG_FILE);
  assertContainedEntry(stateDir, BACKLOG_FILE, "file", `${WORKSPACE_STATE_DIR}/${BACKLOG_FILE}`);
  writePrivateFileAtomic(backlogPath, `${JSON.stringify(updated, null, 2)}\n`);
  return item;
}

export function listBacklogItems(cwd, { status = "open" } = {}) {
  if (typeof status !== "string" || (status !== "all" && !VALID_BACKLOG_STATUSES.has(status))) {
    throw new Error(`status must be one of: ${[...VALID_BACKLOG_STATUSES].join(", ")}, all`);
  }
  const { backlog } = readBacklog(cwd);
  return status === "all" ? backlog.items : backlog.items.filter((item) => item.status === status);
}

export function closeBacklogItem(cwd, id, { reason, ref = null } = {}) {
  if (typeof id !== "string") {
    throw new Error("id must be a string");
  }
  if (typeof reason !== "string" || !CLOSABLE_REASONS.has(reason)) {
    throw new Error(`reason must be one of: ${[...CLOSABLE_REASONS].join(", ")}`);
  }
  const cleanRef = validateRef(ref);
  if (reason === "moved" && cleanRef === null) {
    throw new Error("ref is required when reason is moved");
  }

  const { backlog } = readBacklog(cwd);
  const index = backlog.items.findIndex((item) => item.id === id);
  if (index === -1) {
    throw new Error(`unknown backlog item: ${boundedValue(id)}`);
  }
  const current = backlog.items[index];
  if (current.status !== "open") {
    throw new Error(`backlog item ${boundedValue(id)} is not open (status ${boundedValue(current.status)})`);
  }

  const now = new Date().toISOString();
  const item = { ...current, status: reason, closedAt: now, updatedAt: now, ref: cleanRef };
  const updated = validateBacklog({
    version: BACKLOG_VERSION,
    nextId: backlog.nextId,
    items: backlog.items.map((entry, position) => (position === index ? item : entry)),
  });

  const { stateDir } = ensureStateDir(cwd);
  const backlogPath = path.join(stateDir, BACKLOG_FILE);
  assertContainedEntry(stateDir, BACKLOG_FILE, "file", `${WORKSPACE_STATE_DIR}/${BACKLOG_FILE}`);
  writePrivateFileAtomic(backlogPath, `${JSON.stringify(updated, null, 2)}\n`);
  return item;
}

export function countOpenBacklogItems(cwd) {
  return listBacklogItems(cwd, { status: "open" }).length;
}
