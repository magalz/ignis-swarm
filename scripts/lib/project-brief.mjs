export const SHARED_BRIEF_PATH = ".agents/rules/ignis-project.md";
export const LOCAL_BRIEF_PATH = ".ignis-swarm/project-brief.md";
export const MAX_BRIEF_BYTES = 8192;

export function briefPathFor(location) {
  throw new Error("not implemented");
}

export function validateBriefText(text) {
  throw new Error("not implemented");
}

export function writeBrief(cwd, text, { location }) {
  throw new Error("not implemented");
}

export function isBriefTracked(root, relPath, { timeoutMs = 2000 } = {}) {
  throw new Error("not implemented");
}
