import fs from "node:fs";
import path from "node:path";
import "../scripts/lib/program-lookup.mjs";
import { isHeadlessReviewSession, isSubagentPayload, readStdin, resolveWorkspace } from "./lib.mjs";
import { collectChanges, gitEnv, gitToplevel, spawnGit } from "../scripts/lib/git-changes.mjs";

const TOO_LARGE_REASON =
  "ignis-swarm stop-gate: the working diff is larger than 64 MB and could not be scanned for test shortcuts; review it manually.";
const MAX_BLOCKS_PER_TURN = 2;
const GIT_DEADLINE_MS = 6000;
const TEST_CALLEE = "(?:it|test|describe|context|suite|specify)";

const DECISION_PATH = /^diff --git .* "?b\/docs\/([ab]dr)\/([^/]+?)"?$/i;
const OLD_INDEX_PATH = /^diff --git "?a\/docs\/([ab]dr)\/INDEX\.md"? /i;

function isListed(file, indexText) {
  const id = file.match(/^(ADR|BDR)-\d+/i)[0];
  return indexText.includes(file) || new RegExp(`(?<![A-Z0-9-])${id}(?![0-9])`, "i").test(indexText);
}

function decisionChanges(diffText) {
  const changes = {
    adr: { files: new Set(), removedIds: new Set(), unknown: false },
    bdr: { files: new Set(), removedIds: new Set(), unknown: false },
  };
  let index = null;
  for (const line of diffText.split(/\r?\n/)) {
    if (line.startsWith("diff --git ")) {
      const [, kind, name] = line.match(DECISION_PATH) ?? [];
      const change = changes[kind?.toLowerCase()];
      change?.files.add(name.toLowerCase());
      if (name?.includes("\\")) change.unknown = true;
      index = name?.toLowerCase() === "index.md" ? change : null;
      const oldKind = line.match(OLD_INDEX_PATH)?.[1].toLowerCase();
      if (oldKind && changes[oldKind] !== index) changes[oldKind].unknown = true;
    } else if (index && line.startsWith("-")) {
      const id = line.match(/^-\W*((?:ADR|BDR)-\d+)/i)?.[1];
      if (id) index.removedIds.add(id.toLowerCase());
    } else if (index && line.startsWith("Binary files ")) {
      index.unknown = true;
    }
  }
  return changes;
}

function isAffected(file, change) {
  if (!change || change.unknown) return true;
  return change.files.has(file.toLowerCase()) || change.removedIds.has(file.match(/^(ADR|BDR)-\d+/i)[0].toLowerCase());
}

function checkDecisionIndexes(cwd, diffText) {
  const issues = [];
  const changes = diffText === null ? null : decisionChanges(diffText);
  const pairs = [
    { dir: path.join(cwd, "docs", "adr"), prefix: /^ADR-\d+.*\.md$/i, label: "docs/adr/INDEX.md" },
    { dir: path.join(cwd, "docs", "bdr"), prefix: /^BDR-\d+.*\.md$/i, label: "docs/bdr/INDEX.md" },
  ];

  for (const { dir, prefix, label } of pairs) {
    if (!fs.existsSync(dir)) continue;
    const files = fs.readdirSync(dir).filter((f) => prefix.test(f) && isAffected(f, changes?.[path.basename(dir)]));
    if (files.length === 0) continue;

    const indexPath = path.join(dir, "INDEX.md");
    if (!fs.existsSync(indexPath)) {
      issues.push(`Missing ${label} while decision files exist: ${files.join(", ")}`);
      continue;
    }

    const indexContent = fs.readFileSync(indexPath, "utf8");
    for (const file of files) {
      if (!isListed(file, indexContent)) {
        issues.push(`Unindexed decision file: ${file} is not listed in ${label}`);
      }
    }
  }

  return issues;
}

const BANNED_DIFF_PATTERNS = [
  { name: "focused test (.only)", regex: new RegExp(`\\b${TEST_CALLEE}\\.only\\s*\\(`) },
  { name: "skipped test (.skip)", regex: new RegExp(`\\b${TEST_CALLEE}\\.skip\\s*\\(`) },
  { name: "Rust ignored test (#[ignore])", regex: /#\[\s*ignore\b/ },
  { name: "Go skipped test (t.Skip)", regex: /\bt\.Skip(f|Now)?\s*\(/ },
  { name: "TypeScript suppression (@ts-ignore/@ts-nocheck)", regex: /@ts-(ignore|nocheck)\b/ },
  { name: "ESLint suppression (eslint-disable)", regex: /\beslint-disable\b/ },
  { name: "Go nolint without reason", regex: /\/\/\s*nolint(?::[^\s/]+)?\s*$/ },
  { name: "Unresolved TODO/FIXME in new code", regex: /(\/\/|#|\/\*)\s*(TODO|FIXME)\b/ },
];

const UNKNOWN_REVISION = 128;

function resolveBase(root, env) {
  let unanswered = null;
  for (const target of ["@{upstream}", "origin/HEAD"]) {
    const options = { cwd: root, env, encoding: "utf8", timeoutMs: 1000, deadline: GIT_DEADLINE_MS };
    const res = spawnGit(["merge-base", "HEAD", target], options);
    if (!res.error && res.status === 0) return { base: res.stdout.trim() || "HEAD", late: false };
    if (res.error) unanswered ??= `git merge-base HEAD ${target}: ${res.error.message}`;
    else if (res.status !== UNKNOWN_REVISION) break;
  }
  if (unanswered) process.stderr.write(`ignis-swarm stop-gate: ${unanswered}\n`);
  return { base: "HEAD", late: unanswered !== null };
}

function scanDiff(diffText) {
  const findings = [];
  let currentFile = "";
  let inHunk = false;

  for (const line of diffText.split(/\r?\n/)) {
    if (line.startsWith("diff --git ")) {
      currentFile = "";
      inHunk = false;
      continue;
    }
    if (!inHunk) {
      if (line.startsWith("@@")) {
        inHunk = true;
      } else if (line.startsWith("+++ ")) {
        const target = line.slice(4).replace(/\t$/, "");
        currentFile = target.startsWith("b/") ? target.slice(2) : "";
      }
      continue;
    }
    if (!line.startsWith("+")) continue;
    if (/\.(md|markdown|txt)$/i.test(currentFile)) continue;

    const added = line.slice(1);
    for (const rule of BANNED_DIFF_PATTERNS) {
      if (rule.regex.test(added)) {
        findings.push(`${currentFile}: detected ${rule.name} -> \`${added.trim().slice(0, 100)}\``);
        if (findings.length >= 10) return findings;
      }
    }
  }

  return findings;
}

function main() {
  const payload = readStdin();
  if (isHeadlessReviewSession(payload) || isSubagentPayload(payload)) {
    process.stdout.write(JSON.stringify({}));
    return;
  }

  const loopBreak =
    payload.continuationActive === true ||
    (Number.isInteger(payload.executionNum) && payload.executionNum >= MAX_BLOCKS_PER_TURN);

  if (payload.terminationReason && payload.terminationReason !== "NO_TOOL_CALL") {
    process.stdout.write(JSON.stringify({}));
    return;
  }

  const cwd = resolveWorkspace(payload);
  if (!cwd) {
    process.stdout.write(JSON.stringify({}));
    return;
  }

  const env = gitEnv();
  const top = gitToplevel(cwd, { env, timeoutMs: 1500, deadline: GIT_DEADLINE_MS });
  const findings = [];
  let diffText = null;
  let tooLarge = false;

  if (top.root) {
    const { base, late } = resolveBase(top.root, env);
    const changes = collectChanges(top.root, {
      base,
      unified: 0,
      timeoutMs: 2500,
      deadline: GIT_DEADLINE_MS,
      env,
    });
    if (changes.error?.code === "too_large") {
      tooLarge = true;
    } else if (changes.error) {
      process.stderr.write(`ignis-swarm stop-gate: ${changes.error.message}\n`);
    } else {
      if (!late) diffText = changes.diff;
      findings.push(...scanDiff(changes.diff));
    }
  } else if (top.error) {
    process.stderr.write(`ignis-swarm stop-gate: ${top.error.message}\n`);
  }

  const issues = [...checkDecisionIndexes(top.root ?? cwd, diffText), ...findings];
  const sections = [];
  if (issues.length > 0) {
    sections.push(
      [
        "[ignis-swarm Stop Gate] Resolve the following audit/hygiene issues before finishing:",
        ...issues.map((i) => `- ${i}`),
      ].join("\n")
    );
  }
  if (tooLarge) sections.push(TOO_LARGE_REASON);

  if (sections.length > 0) {
    const reason = sections.join("\n");
    if (loopBreak) {
      process.stderr.write(
        `ignis-swarm stop-gate: not blocking again this turn; unresolved issues remain:\n${reason}\n`
      );
      process.stdout.write(JSON.stringify({}));
      return;
    }
    process.stdout.write(JSON.stringify({ decision: "continue", reason }));
    return;
  }

  process.stdout.write(JSON.stringify({}));
}

try {
  main();
} catch {
  process.stdout.write(JSON.stringify({}));
}
