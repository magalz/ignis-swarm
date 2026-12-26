import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { extractFencedBlocks } from "./helpers.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
const SETUP_SKILL = "ignis-project-setup";
const ONBOARDING_SKILL = "ignis-onboarding";

function readSkill(name) {
  const file = path.join(ROOT, "skills", name, "SKILL.md");
  assert.ok(fs.existsSync(file), `skills/${name}/SKILL.md must exist`);
  return fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n");
}

test("skills/ignis-project-setup frontmatter names the skill and the CLI commands it drives", () => {
  const content = readSkill(SETUP_SKILL);

  const frontmatter = content.match(/^---\n([\s\S]*?)\n---/);
  assert.ok(frontmatter, `skills/${SETUP_SKILL}/SKILL.md must start with YAML frontmatter`);
  const lines = frontmatter[1].split("\n").map((line) => line.trim());
  assert.ok(lines.includes("name: ignis-project-setup"), "frontmatter must set name: ignis-project-setup");
  const description = lines.find((line) => line.startsWith("description:"));
  assert.ok(description, "frontmatter must set a description");
  assert.ok(
    description.slice("description:".length).trim().length > 0,
    "frontmatter description must not be empty"
  );

  for (const command of ["status", "detect", "write-brief", "save", "skip", "mark-fresh"]) {
    assert.ok(
      content.includes(`node "<cli>" ${command}`),
      `skills/${SETUP_SKILL}/SKILL.md must run node "<cli>" ${command}`
    );
  }
});

test("skills/ignis-project-setup keeps the brief rules, template and tracker registrations", () => {
  const content = readSkill(SETUP_SKILL);

  for (const line of [
    "No codebase summary: the brief holds only facts an agent cannot cheaply discover.",
    "Never write a secret value in the brief, and never copy values from `.env` or config files; name a variable, never its value.",
    "Ask at most four open questions and the two choices, and skip any the investigation already answered.",
    "Commit only on the user's yes.",
  ]) {
    assert.ok(content.includes(line), `skills/${SETUP_SKILL}/SKILL.md must contain the exact line: ${line}`);
  }

  assert.ok(content.includes("trigger: always_on"), "the brief template must carry trigger: always_on");
  for (const heading of ["## Purpose", "## Commands", "## Layout (non-obvious locations only)", "## Conventions", "## Constraints", "## Delivery"]) {
    assert.ok(content.includes(heading), `the brief template must carry the heading: ${heading}`);
  }

  for (const anchor of ["add-http-mcp linear", "add-http-mcp itsaplan"]) {
    assert.ok(content.includes(anchor), `skills/${SETUP_SKILL}/SKILL.md must contain: ${anchor}`);
  }

  const biasedOptionLines = content
    .split("\n")
    .filter((line) => /^\s*-\s+"/.test(line) && /\((recommended|recomendado|default)\)/i.test(line));
  assert.deepEqual(
    biasedOptionLines,
    [],
    `Found non-neutral option lines in skills/${SETUP_SKILL}/SKILL.md: ${biasedOptionLines.join(" | ")}`
  );
});

test("the brief template frontmatter is strict YAML with only trigger and description", () => {
  const content = readSkill(SETUP_SKILL);
  const templates = extractFencedBlocks(content, "markdown").filter((block) => block.includes("# Project brief"));
  assert.equal(templates.length, 1, `skills/${SETUP_SKILL}/SKILL.md must contain exactly one brief template`);

  const frontmatter = templates[0].match(/^---\n([\s\S]*?)\n---\n/);
  assert.ok(frontmatter, "the brief template must start with frontmatter");

  const entries = new Map();
  for (const line of frontmatter[1].split("\n")) {
    const separator = line.indexOf(":");
    assert.notEqual(separator, -1, `the brief template frontmatter line has no key: ${line}`);
    entries.set(line.slice(0, separator).trim(), line.slice(separator + 1).trim());
  }
  assert.deepEqual([...entries.keys()].sort(), ["description", "trigger"]);
  for (const [key, value] of entries) {
    assert.ok(!value.includes(": "), `the brief template ${key} must not contain ": "`);
    assert.ok(!value.includes(" #"), `the brief template ${key} must not contain " #"`);
  }
  assert.equal(entries.get("trigger"), "always_on");
});

test("skills/ignis-onboarding numbers its questions Q1 to Q9 and drops the tracker question", () => {
  const content = readSkill(ONBOARDING_SKILL);

  for (let n = 1; n <= 9; n += 1) {
    assert.ok(content.includes(`Q${n}`), `skills/${ONBOARDING_SKILL}/SKILL.md must contain Q${n}`);
  }
  assert.ok(!content.includes("Q10"), `skills/${ONBOARDING_SKILL}/SKILL.md must not contain Q10`);

  const trackerLines = content
    .split("\n")
    .filter((line) => /^#{1,6}\s/.test(line) || /^\d+\.\s+\*\*Q\d/.test(line))
    .filter((line) => /issue tracker/i.test(line));
  assert.deepEqual(
    trackerLines,
    [],
    `skills/${ONBOARDING_SKILL}/SKILL.md must not keep an issue tracker heading or question: ${trackerLines.join(" | ")}`
  );
});

test("skills/ignis-onboarding json examples parse, include updateAlerts, and drop tracker and trackers", () => {
  const content = readSkill(ONBOARDING_SKILL);

  const jsonBlocks = extractFencedBlocks(content, "json");
  assert.ok(jsonBlocks.length >= 1, `skills/${ONBOARDING_SKILL}/SKILL.md must contain a fenced json save example`);
  for (const block of jsonBlocks) {
    const parsed = JSON.parse(block);
    assert.ok(!("tracker" in parsed), "the save example must not set tracker");
    assert.ok(!("trackers" in parsed), "the save example must not set trackers");
    assert.equal(typeof parsed.updateAlerts?.enabled, "boolean", "the save example must set updateAlerts.enabled");
  }
});

test("rules/AGENTS.md routes update alerts to ignis-onboarding", () => {
  const rules = fs.readFileSync(path.join(ROOT, "rules", "AGENTS.md"), "utf8").replace(/\r\n/g, "\n");
  const triggerLine = rules.split("\n").find((line) => line.includes("ignis-onboarding"));
  assert.ok(triggerLine, "rules/AGENTS.md must contain the ignis-onboarding trigger line");
  assert.ok(
    triggerLine.includes("update alerts"),
    "rules/AGENTS.md ignis-onboarding trigger line must include update alerts"
  );
});

test("skills/ignis-onboarding hands project setup to the setup skill", () => {
  const content = readSkill(ONBOARDING_SKILL);

  assert.ok(
    content.includes("ignis-project-setup"),
    `skills/${ONBOARDING_SKILL}/SKILL.md must name the ignis-project-setup skill`
  );
  assert.ok(
    content.includes('ignis-project.mjs" status --json'),
    `skills/${ONBOARDING_SKILL}/SKILL.md must check the project setup status`
  );
  assert.ok(
    !content.includes("add-http-mcp"),
    `skills/${ONBOARDING_SKILL}/SKILL.md must not register MCP trackers itself`
  );
});

test("skills/ignis-project-setup handles reconfigure after skip and missing brief cleanly", () => {
  const content = readSkill(SETUP_SKILL);
  assert.ok(
    content.includes("`brief.exists` is false"),
    `skills/${SETUP_SKILL}/SKILL.md must route to step 3 when brief.exists is false`
  );
  assert.ok(
    content.includes('"setup": "done"'),
    `skills/${SETUP_SKILL}/SKILL.md must set setup to done when reconfiguring without write-brief`
  );
});

test("skills/ignis-project-setup checks the language servers after the detection and records the answer after the save", () => {
  const content = readSkill(SETUP_SKILL);
  const places = [
    'node "<cli>" detect --json --cwd "<root>"',
    'node "<cli>" languages --json --cwd "<root>"',
    'node "<cli>" save --file <tmp.json> --cwd "<root>"',
    'node "<cli>" languages --stack <ids> --answer <answer> --cwd "<root>"',
  ].map((command) => content.indexOf(command));
  assert.ok(places.every((place, index) => place > (places[index - 1] ?? -1)), `missing or in another order: ${places}`);
  assert.ok(content.includes("Never install a language server yourself"));
  assert.ok(content.includes("the ids of the `missing` or `broken` languages you asked about, never the `unknown` ones"));
});
