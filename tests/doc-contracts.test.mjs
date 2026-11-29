import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { BROKER_VERSION } from "../scripts/broker/config.mjs";
import { parseOnboardingInput } from "../scripts/broker/onboarding.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");

function readRepoFile(...segments) {
  return fs.readFileSync(path.join(ROOT, ...segments), "utf8");
}

function extractFencedBlocks(markdown, lang) {
  const normalized = markdown.replace(/\r\n/g, "\n");
  const pattern = new RegExp(`^[ \\t]*\`\`\`${lang}[ \\t]*\\n([\\s\\S]*?)\\n[ \\t]*\`\`\`[ \\t]*$`, "gm");
  const blocks = [];
  let match;
  while ((match = pattern.exec(normalized)) !== null) {
    blocks.push(match[1]);
  }
  return blocks;
}

test("plugin inventory counts match filesystem and README.md", () => {
  const skillDirs = fs
    .readdirSync(path.join(ROOT, "skills"), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .filter((entry) => fs.existsSync(path.join(ROOT, "skills", entry.name, "SKILL.md")));
  const agentFiles = fs
    .readdirSync(path.join(ROOT, "agents"), { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md"));

  assert.equal(skillDirs.length, 10);
  assert.equal(agentFiles.length, 4);

  const readme = readRepoFile("README.md");
  const countsMatch = readme.match(
    /\*\*(\d+)\s+skills,\s+(\d+)\s+agents,\s+(\d+)\s+rule,\s+(\d+)\s+hooks,\s+and\s+(\d+)\s+MCP\s+server\*\*/
  );
  assert.ok(countsMatch, "README.md must state exact plugin inventory counts");
  assert.equal(Number(countsMatch[1]), skillDirs.length);
  assert.equal(Number(countsMatch[2]), agentFiles.length);
  assert.equal(Number(countsMatch[3]), 1);
  assert.equal(Number(countsMatch[4]), 5);
  assert.equal(Number(countsMatch[5]), 1);
});

test("rules/AGENTS.md stays concise at 60 lines or fewer", () => {
  const raw = readRepoFile("rules", "AGENTS.md").replace(/\r\n/g, "\n").trimEnd();
  const lines = raw.split("\n");
  assert.ok(lines.length <= 60, `rules/AGENTS.md has ${lines.length} lines (max 60)`);
});

test("skills/ignis-plan contains all required archetypes, modes, and script anchors", () => {
  const combined = [
    readRepoFile("skills", "ignis-plan", "SKILL.md"),
    readRepoFile("skills", "ignis-plan", "references", "goal-archetypes.md"),
    readRepoFile("skills", "ignis-plan", "references", "mode-adaptation.md"),
  ].join("\n");

  const requiredAnchors = [
    "Bootstrap",
    "Build",
    "Investigate",
    "Deep Review",
    "Split Gate",
    "Solo",
    "/swarm",
    "/boost",
    "/teamwork",
    "ignis-workspace.mjs",
    "run-plan-review.mjs",
  ];
  for (const anchor of requiredAnchors) {
    assert.ok(combined.includes(anchor), `skills/ignis-plan missing required anchor: ${anchor}`);
  }
});

test("skills/ignis-swarm contains workspace lifecycle commands and fork prohibition", () => {
  const combined = [
    readRepoFile("skills", "ignis-swarm", "SKILL.md"),
    readRepoFile("skills", "ignis-swarm", "references", "model-routing.md"),
    readRepoFile("skills", "ignis-swarm", "references", "compaction-checkpoints.md"),
  ].join("\n");

  for (const anchor of ["ignis-workspace.mjs", "set-status", "archive", 'fork: "coordinator"']) {
    assert.ok(combined.includes(anchor), `skills/ignis-swarm missing required anchor: ${anchor}`);
  }
  assert.match(
    combined,
    /never\s+`?fork:\s*"coordinator"`?/i,
    'skills/ignis-swarm must prohibit fork: "coordinator"'
  );
});

test("skills/ignis-onboarding has neutral option lines and a valid JSON save example", () => {
  const content = readRepoFile("skills", "ignis-onboarding", "SKILL.md");
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  const biasedOptionLines = lines.filter(
    (line) => /^\s*-\s+"/.test(line) && /\((recommended|recomendado|default)\)/i.test(line)
  );
  assert.deepEqual(
    biasedOptionLines,
    [],
    `Found non-neutral option lines in skills/ignis-onboarding/SKILL.md: ${biasedOptionLines.join(" | ")}`
  );

  const jsonBlocks = extractFencedBlocks(content, "json");
  assert.ok(jsonBlocks.length >= 1, "skills/ignis-onboarding/SKILL.md must contain a fenced json save example");

  for (const block of jsonBlocks) {
    const parsed = parseOnboardingInput(block);
    assert.equal(parsed.version, 1);
    assert.equal(typeof parsed.planReview?.strategy, "string");
    assert.ok("paidPlan" in (parsed.executionModes || {}));
    assert.equal(typeof parsed.reviewRouting?.strategy, "string");
  }
});

test("plugin.json version, BROKER_VERSION, and README.md release markers stay aligned", () => {
  const plugin = JSON.parse(readRepoFile("plugin.json"));
  const readme = readRepoFile("README.md");
  const issueTemplate = readRepoFile(".github", "ISSUE_TEMPLATE", "bug_report.yml");

  assert.match(plugin.version, /^\d+\.\d+\.\d+$/, "plugin.json version must be semver MAJOR.MINOR.PATCH");
  assert.equal(plugin.version, BROKER_VERSION);

  assert.ok(
    readme.includes(`releases/tag/v${plugin.version}`),
    `README.md release tag link must reference v${plugin.version}`
  );
  assert.ok(
    readme.includes(`badge/release-v${plugin.version}-`),
    `README.md release badge must reference v${plugin.version}`
  );
  assert.ok(
    readme.includes(`ignis-swarm (enabled, ${plugin.version})`),
    `README.md verify output must reference ignis-swarm (enabled, ${plugin.version})`
  );
  assert.ok(
    issueTemplate.includes(`ignis-swarm ${plugin.version},`),
    `issue template placeholder must reference ignis-swarm ${plugin.version}`
  );
});
