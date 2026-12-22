import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const REVIEW_TOOLS_SERVER_NAME = "ignis-review";
export const DEFAULT_CHECK_TIMEOUT_MS = 120_000;
export const MAX_CHECK_TIMEOUT_MS = 1_800_000;
export const MAX_CHECKS = 20;

export const REVIEW_TOOLS_SERVER_ENTRY = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "review-tools-server.mjs"
);

export function reviewToolPermissions(_checks) {
  return [];
}

export function parseChecks(_text) {
  return [];
}

export function writeReviewToolsFiles(dir) {
  return { mcpConfigPath: path.join(dir, "mcp-config.json"), reportPath: path.join(dir, "report.jsonl") };
}

export function readReviewToolsConfig(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

export function appendReviewToolsEvent(_reportPath, _event) {}

export function readReviewToolsReport(_reportPath) {
  return { ready: false, checks: [] };
}
