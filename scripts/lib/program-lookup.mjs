import path from "node:path";

const WINDOWS = process.platform === "win32";

export const EMPTY_SEARCH_PATH = WINDOWS ? "" : "/nonexistent";

export function entryFolder(entry) {
  return WINDOWS ? entry.trim().replace(/^"(.*)"$/, "$1") : entry;
}

export function splitSearchPath(searchPath) {
  return WINDOWS ? (searchPath.match(/"[^"]*"[^;]*|[^;]+/g) ?? []) : searchPath.split(path.delimiter);
}

function isFixedFolder(entry) {
  const dir = entryFolder(entry);
  return path.isAbsolute(dir) && (!WINDOWS || (path.parse(dir).root.length > 1 && !/^\s+[\\/]{2}/.test(entry)));
}

function searchOnlyFixedFolders() {
  if (process.env.PATH === undefined) return;
  const entries = splitSearchPath(process.env.PATH);
  const fixed = entries.filter(isFixedFolder);
  if (fixed.length < entries.length) process.env.PATH = fixed.join(path.delimiter) || EMPTY_SEARCH_PATH;
}

if (WINDOWS) process.env.NoDefaultCurrentDirectoryInExePath = "1";
searchOnlyFixedFolders();
