import fs from "node:fs";

export const HEADLESS_REVIEW_MARKER = "[ignis-swarm:headless-review]";

export function readStdin() {
  try {
    const raw = fs.readFileSync(0, "utf8").trim();
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

export function resolveWorkspace(payload) {
  if (payload?.cwd && fs.existsSync(payload.cwd)) return payload.cwd;
  if (Array.isArray(payload?.workspacePaths) && payload.workspacePaths.length > 0) {
    return payload.workspacePaths[0];
  }
  return "";
}

function isOutsideRootConversation(payload) {
  const ids = [payload?.conversationId, payload?.rootConversationId];
  return ids.every((id) => typeof id === "string" && id !== "") && ids[0] !== ids[1];
}

export function isSubagentPayload(payload) {
  return (
    payload?.isSubagent === true ||
    payload?.subagent === true ||
    Boolean(payload?.parentConversationId) ||
    isOutsideRootConversation(payload)
  );
}

export function isHeadlessReviewSession(payload) {
  return typeof payload?.lastUserInput === "string" && payload.lastUserInput.startsWith(HEADLESS_REVIEW_MARKER);
}

export function isInteractiveUserSession(payload) {
  if (process.env.IGNIS_SWARM_WORKER === "1") return false;
  if (isSubagentPayload(payload) || isHeadlessReviewSession(payload)) return false;
  if (typeof payload?.lastUserInput === "string" && payload.lastUserInput.trim().length > 0) {
    return true;
  }
  if (typeof payload?.transcriptPath === "string" && payload.transcriptPath.trim()) {
    try {
      const fd = fs.openSync(payload.transcriptPath, "r");
      try {
        const buf = Buffer.alloc(4096);
        const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
        const head = buf.subarray(0, bytesRead).toString("utf8");
        if (/"type"\s*:\s*"USER_INPUT"/.test(head)) {
          return true;
        }
      } finally {
        fs.closeSync(fd);
      }
    } catch {}
  }
  return false;
}

export function sanitizeConversationId(id) {
  const raw = String(id || "").trim() || "unknown";
  return raw.replace(/[^a-zA-Z0-9._-]/g, "_");
}
