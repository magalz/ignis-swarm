import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isPlainObject, stripBom } from "../lib/common.mjs";
import { MODEL_SLUG_RE, isDisallowedReviewModel } from "../lib/review-chain.mjs";

const RELEASED_CLAUDE_MODELS = [
  "claude-opus-5-6",
  "claude-opus-5-5",
  "claude-sonnet-5-6",
  "claude-sonnet-5-5",
  "claude-fable-5-2",
  "claude-fable-5-1",
];
const RELEASED_CODEX_MODELS = [
  "gpt-6.3-astra",
  "gpt-6.2-astra",
  "gpt-6.2-sol",
  "gpt-6.1-sol",
  "gpt-6.1-terra",
  "gpt-5.6-terra",
  "gpt-6-luna",
  "gpt-5.6-luna",
];
const CODEX_MODELS_READ_ON = "2026-12-25";
const CLAUDE_FAMILIES = ["opus", "sonnet", "fable"];
const CODEX_FAMILIES = ["astra", "sol", "terra", "luna"];
const CLAUDE_MODEL_RE = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/;
const CODEX_VERSION_RE = /(\d+)(?:\.(\d+))?/;
const VERSIONS_PER_FAMILY = 2;

function versionOf(major, minor) {
  return Number(major) * 1000 + Number(minor ?? 0);
}

function claudeModelOf(id) {
  const match = CLAUDE_MODEL_RE.exec(id);
  return match && { id, family: match[1], version: versionOf(match[2], match[3]) };
}

function codexModelOf(id) {
  const match = CODEX_VERSION_RE.exec(id);
  return { id, family: id.replace(CODEX_VERSION_RE, ""), version: match ? versionOf(match[1], match[2]) : 0 };
}

function isOffered({ id }) {
  return MODEL_SLUG_RE.test(id) && !isDisallowedReviewModel(id);
}

function compareNewestFirst(a, b) {
  return b.version - a.version || a.id.length - b.id.length || b.id.localeCompare(a.id);
}

function rankIn(names, name) {
  const place = names.indexOf(name);
  return place === -1 ? names.length : place;
}

function newestOfEachFamily(found, rankOf) {
  const models = found.filter(isOffered);
  const families = [...new Set(models.map(({ family }) => family))];
  families.sort((a, b) => rankOf(a) - rankOf(b) || a.localeCompare(b));
  return families.flatMap((family) => {
    const newestFirst = models.filter((model) => model.family === family).sort(compareNewestFirst);
    const versions = [...new Set(newestFirst.map(({ version }) => version))].slice(0, VERSIONS_PER_FAMILY);
    return versions.map((version) => newestFirst.find((model) => model.version === version).id);
  });
}

function claudeCodeModelNames() {
  const dir = (process.env.CLAUDE_CONFIG_DIR || "").trim() || os.homedir();
  try {
    const { additionalModelCostsCache } = JSON.parse(stripBom(fs.readFileSync(path.join(dir, ".claude.json"), "utf8")));
    return isPlainObject(additionalModelCostsCache) ? Object.keys(additionalModelCostsCache) : [];
  } catch {
    return [];
  }
}

export function probeClaudeModels() {
  const names = [...new Set([...RELEASED_CLAUDE_MODELS, ...claudeCodeModelNames()])];
  return { models: newestOfEachFamily(names.map(claudeModelOf).filter(Boolean), (family) => rankIn(CLAUDE_FAMILIES, family)) };
}

export function newestCodexModels(slugs, fetchedAt) {
  const isCurrent = slugs.length > 0 && Date.parse(fetchedAt) >= Date.parse(CODEX_MODELS_READ_ON);
  const names = isCurrent ? slugs : [...new Set([...RELEASED_CODEX_MODELS, ...slugs])];
  return newestOfEachFamily(names.map(codexModelOf), (family) => rankIn(CODEX_FAMILIES, family.replace("gpt--", "")));
}
