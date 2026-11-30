import { resolveWorkspaceRoot } from "./workspace-state.mjs";

export const BACKLOG_FILE = "backlog.json";
export const VALID_BACKLOG_SOURCES = new Set(["plan", "review", "swarm", "user"]);
export const VALID_BACKLOG_STATUSES = new Set(["open", "done", "dropped", "moved"]);

export function validateBacklog(raw) {
  return raw;
}

export function readBacklog(cwd) {
  return { root: resolveWorkspaceRoot(cwd), path: "", backlog: { version: 1, nextId: 1, items: [] } };
}

export function addBacklogItem(cwd, input) {
  return input;
}

export function listBacklogItems(cwd, { status = "open" } = {}) {
  return [];
}

export function closeBacklogItem(cwd, id, options) {
  return null;
}

export function countOpenBacklogItems(cwd) {
  return 0;
}
