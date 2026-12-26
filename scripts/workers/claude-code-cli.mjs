import { WorkerError } from "./constants.mjs";

export const MIN_CLAUDE_VERSION = "2.1.358";

export class ClaudeCodeError extends WorkerError {
  constructor(reason, message = null, resetsAt = null) {
    super("config", message || "Claude Code is not available.");
    this.name = "ClaudeCodeError";
    this.reason = reason;
    this.resetsAt = resetsAt;
  }
}

export async function openClaudeCode() {
  throw new ClaudeCodeError("failed", "Not implemented.");
}

export function checkInit() {}

export async function readClaudeStatus() {
  return { available: false, reason: "failed", message: "Not implemented.", version: null, plan: null, models: [] };
}
