export function listKeyFiles(root) {
  return [];
}

export function computeFingerprint(root, files = listKeyFiles(root)) {
  return {};
}

export function compareFingerprint(root, recordedFiles) {
  return { changed: 0, added: 0, removed: 0, files: [] };
}

export function detectProject(root, { timeoutMs = 5000 } = {}) {
  return {
    git: false,
    empty: false,
    languages: [],
    packageManagers: [],
    keyFiles: [],
    ciFiles: [],
    packageScripts: [],
    remote: null,
  };
}
