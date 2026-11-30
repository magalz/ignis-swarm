export const PROJECT_STATE_FILE = "project.json";
export const VALID_PROJECT_TRACKER_KINDS = new Set(["github", "gitlab", "linear", "itsaplan", "other"]);

function notImplemented() {
  throw new Error("not implemented");
}

export function validateProjectState(raw) {
  return notImplemented();
}

export function readProjectState(cwd) {
  return notImplemented();
}

export function writeProjectState(cwd, patch) {
  return notImplemented();
}

export function listTrackedStateFiles(root, { timeoutMs = 2000 } = {}) {
  return notImplemented();
}

export function resolveProjectTrackers({ state, globalTrackers = [], trackedFiles = [] }) {
  return notImplemented();
}
