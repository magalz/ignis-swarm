import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { BROKER_VERSION } from "../scripts/broker/config.mjs";
import { parseOnboardingInput } from "../scripts/broker/onboarding.mjs";
import { DEFAULT_WORKER_MODELS } from "../scripts/lib/review-chain.mjs";
import { MODEL_ID_RE, PROVIDERS, READY_PROVIDER_IDS, WORKER_PROVIDER_IDS } from "../scripts/workers/providers/index.mjs";
import { validateManifest } from "../scripts/lib/workspace-state.mjs";
import { MIN_CLAUDE_VERSION } from "../scripts/workers/claude-code-cli.mjs";
import { PLAN_REVIEW_PROMPT } from "../scripts/run-plan-review.mjs";
import { extractFencedBlocks } from "./helpers.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");

function readRepoFile(...segments) {
  return fs.readFileSync(path.join(ROOT, ...segments), "utf8");
}

test("plugin inventory counts match filesystem and README.md", () => {
  const skillDirs = fs
    .readdirSync(path.join(ROOT, "skills"), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .filter((entry) => fs.existsSync(path.join(ROOT, "skills", entry.name, "SKILL.md")));
  const agentFiles = fs
    .readdirSync(path.join(ROOT, "agents"), { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md"));

  assert.equal(skillDirs.length, 11);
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
  const skill = readRepoFile("skills", "ignis-plan", "SKILL.md");
  const combined = [
    skill,
    readRepoFile("skills", "ignis-plan", "references", "goal-archetypes.md"),
    readRepoFile("skills", "ignis-plan", "references", "mode-adaptation.md"),
  ].join("\n");

  const requiredAnchors = [
    "Bootstrap",
    "Build",
    "Investigate",
    "Split Gate",
    "Solo",
    "/swarm",
    "/boost",
    "/teamwork",
    "ignis-workspace.mjs\" prepare",
    "planReviewVerdict",
    "--stdin",
    "ignis-workspace.mjs",
    "run-plan-review.mjs",
  ];
  for (const anchor of requiredAnchors) {
    assert.ok(combined.includes(anchor), `skills/ignis-plan missing required anchor: ${anchor}`);
  }

  const skillLines = skill.replace(/\r\n/g, "\n").split("\n");
  assert.ok(
    skillLines.some(
      (line) => line.includes('run-plan-review.mjs" --plan ') && line.includes("--backend auto --json")
    ),
    'skills/ignis-plan/SKILL.md Step 4 must run run-plan-review.mjs with --plan <file> and --backend auto --json'
  );
  for (const block of extractFencedBlocks(skill, "[A-Za-z0-9_-]*")) {
    assert.ok(
      !block.includes('run-plan-review.mjs" --stdin'),
      "skills/ignis-plan/SKILL.md must not pass the draft plan on stdin in a fenced block"
    );
  }
});

test("skills/ignis-plan no longer names removed features", () => {
  const combined = [
    readRepoFile("skills", "ignis-plan", "SKILL.md"),
    readRepoFile("skills", "ignis-plan", "references", "goal-archetypes.md"),
  ].join("\n");

  for (const removed of [
    "Deep Review",
    "deep-review",
    "native_first",
    "--fallback",
    "handoff",
    "write-manifest",
    "read-file",
  ]) {
    assert.ok(!combined.includes(removed), `skills/ignis-plan must not name removed feature: ${removed}`);
  }
  assert.doesNotMatch(combined, /\bMixed\b/, "skills/ignis-plan must not name the Mixed mode");
});

test("skills/ignis-plan manifest example is accepted by validateManifest", () => {
  const content = readRepoFile("skills", "ignis-plan", "SKILL.md");
  const jsonBlocks = extractFencedBlocks(content, "json");
  assert.equal(
    jsonBlocks.length,
    1,
    "skills/ignis-plan/SKILL.md must contain exactly one fenced json manifest example"
  );

  const example = JSON.parse(jsonBlocks[0]);
  for (const field of ["planPath", "briefPaths", "handoffPath"]) {
    assert.ok(!(field in example), `skills/ignis-plan manifest example must not set ${field}`);
  }

  const manifest = validateManifest({ planPath: "plan.md", ...example });
  assert.equal(manifest.status, "prepared");
});

test("skills/ignis-plan reviewer checklist matches PLAN_REVIEW_PROMPT", () => {
  const content = readRepoFile("skills", "ignis-plan", "SKILL.md");
  const checklistStart = content.indexOf("**Reviewer checklist.**");
  assert.notEqual(checklistStart, -1, "skills/ignis-plan/SKILL.md must contain the reviewer checklist");
  const nextHeading = content.indexOf("\n## ", checklistStart);
  assert.notEqual(nextHeading, -1, "skills/ignis-plan/SKILL.md reviewer checklist must end at the next heading");
  const checklist = content.slice(checklistStart, nextHeading);
  for (const phrase of [
    "internal consistency",
    "contract ambiguity",
    "wave collisions",
    "file-ownership overlaps",
    "edge cases",
    "security risks",
    "YAGNI violations",
    "BDD testability",
    "Status: PASS",
    "Status: ISSUES",
  ]) {
    assert.ok(PLAN_REVIEW_PROMPT.includes(phrase), `PLAN_REVIEW_PROMPT must state: ${phrase}`);
    assert.ok(checklist.includes(phrase), `skills/ignis-plan/SKILL.md reviewer checklist must state: ${phrase}`);
  }
});

test("skills/ignis-investigate covers read-only audits", () => {
  const content = readRepoFile("skills", "ignis-investigate", "SKILL.md");
  const auditStart = content.indexOf("## Audit Mode");
  assert.notEqual(
    auditStart,
    -1,
    "skills/ignis-investigate/SKILL.md must contain the ## Audit Mode heading"
  );
  const nextHeading = content.indexOf("\n## ", auditStart + 1);
  const auditSection = content.slice(auditStart, nextHeading === -1 ? content.length : nextHeading);
  for (const anchor of ["read-only", "remediation backlog", "file:line", "Critical", "High", "Medium", "Low"]) {
    assert.ok(
      auditSection.includes(anchor),
      `skills/ignis-investigate/SKILL.md Audit Mode missing audit anchor: ${anchor}`
    );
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
    assert.equal(parsed.reviewRouting?.strategy, "chain");
    assert.ok(
      Array.isArray(parsed.reviewRouting?.fallbackChain) && parsed.reviewRouting.fallbackChain.length > 0,
      "skills/ignis-onboarding/SKILL.md JSON save example must include a non-empty reviewRouting.fallbackChain"
    );
    for (const step of parsed.reviewRouting.fallbackChain) {
      assert.ok(
        ["claude", "codex", "agy"].includes(step.provider),
        `skills/ignis-onboarding/SKILL.md fallbackChain step has invalid provider: ${step.provider}`
      );
      if (step.model !== null) {
        assert.doesNotMatch(
          step.model,
          /(^|[-_/])(pro|hydrogen)([-_/]|$)/i,
          `skills/ignis-onboarding/SKILL.md fallbackChain must not include disallowed model: ${step.model}`
        );
      }
    }
    assert.equal(typeof parsed.updateAlerts?.enabled, "boolean");
    assert.equal(typeof parsed.externalCli?.planOnly, "boolean");
    assert.equal(typeof parsed.workers?.enabled, "boolean");
    assert.equal(parsed.workers?.provider, "deepseek");
    assert.equal(parsed.workers?.defaultModel, "deepseek-flash");
    assert.equal(parsed.workers?.maxWorkers, 4);
    assert.equal(parsed.workers?.sandbox, true);
  }
});

test("every skill stays below the 24,000 bytes that Antigravity loads, also with Windows line ends", () => {
  const folders = fs.readdirSync(path.join(ROOT, "skills"), { withFileTypes: true }).filter((entry) => entry.isDirectory());
  for (const { name } of folders) {
    const content = readRepoFile("skills", name, "SKILL.md").replace(/\r?\n/g, "\r\n");
    const bytes = Buffer.byteLength(content, "utf8");
    assert.ok(bytes < 24_000, `skills/${name}/SKILL.md has ${bytes} bytes; move details to its references folder`);
  }
});

test("skills/ignis-onboarding saves the answers before the choice of code intelligence", () => {
  const content = readRepoFile("skills", "ignis-onboarding", "SKILL.md");
  const step = content.slice(content.indexOf("## Step 3"));
  const save = step.indexOf("onboarding --save-file <path-to-json>");
  assert.ok(save > 0, "Step 3 saves the answers");
  for (const option of ["--use <name>", "--none", "--set-up-mcpls"]) {
    assert.ok(step.indexOf(`code-intelligence ${option}`) > save, `code-intelligence ${option} comes after the save`);
  }
});

test("skills/ignis-onboarding asks for the worker provider, model and effort, and sends a missing key to a terminal", () => {
  const content = readRepoFile("skills", "ignis-onboarding", "SKILL.md");
  const question = content.slice(content.indexOf("**Q7"), content.indexOf("### Batch 2"));
  for (const anchor of [
    ...[...PROVIDERS.values()].map(({ id, label }) => `${label} (\`${id}\`)`),
    "workers.keys",
    'ignis-workers.mjs" models --provider <id>',
    'ignis-workers.mjs" key set <id>',
    "no worker can start",
    "Never ask for the key in the chat",
    "not tested with real workers",
    "API access",
  ]) {
    assert.ok(question.includes(anchor), `Q7 of skills/ignis-onboarding/SKILL.md must contain: ${anchor}`);
  }
});

test("the skills say how a review step runs on every worker provider", () => {
  const onboarding = readRepoFile("skills", "ignis-onboarding", "SKILL.md");
  const question = onboarding.slice(onboarding.indexOf("**Q8"), onboarding.indexOf("## Step 3"));
  for (const anchor of [
    "`workers.keys`",
    "`key set <id>`",
    "never goes in the chat",
    'ignis-workers.mjs" models --provider <id>',
    "always ask for one",
    "bills each review",
    "`workers.enabled` can stay `false`",
    "--backend <claude|codex|agy|provider id>",
    "costs the user a little",
  ]) {
    assert.ok(question.includes(anchor), `Q8 and Q9 of skills/ignis-onboarding/SKILL.md must contain: ${anchor}`);
  }
  const fields = readRepoFile("skills", "ignis-onboarding", "references", "saved-fields.md");
  assert.ok(fields.includes(String(MODEL_ID_RE)), "saved-fields.md must show the shape of a model id");
  const review = readRepoFile("skills", "ignis-review", "SKILL.md");
  const ids = READY_PROVIDER_IDS.map((id) => `\`${id}\``).join(", ");
  for (const [label, content] of [["saved-fields.md", fields], ["skills/ignis-review/SKILL.md", review]]) {
    assert.ok(content.includes(ids), `${label} must list the worker providers: ${ids}`);
  }
});

test("plugin.json version, BROKER_VERSION, README.md, issue template, and workers panel stay aligned", () => {
  const plugin = JSON.parse(readRepoFile("plugin.json"));
  const readme = readRepoFile("README.md");
  const issueTemplate = readRepoFile(".github", "ISSUE_TEMPLATE", "bug_report.yml");
  const workersPanel = readRepoFile("ui", "workers-panel.html");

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
  const appInfoMatch = workersPanel.match(
    /const\s+APP_INFO\s*=\s*\{\s*name:\s*"ignis-workers",\s*version:\s*"([^"]+)"\s*\}/
  );
  assert.ok(appInfoMatch, "ui/workers-panel.html must define APP_INFO with version");
  assert.equal(
    appInfoMatch[1],
    plugin.version,
    `ui/workers-panel.html APP_INFO.version must match plugin.json (${plugin.version})`
  );
});

test("the manifest Antigravity reads and the root manifest differ only in the fields of the HOL listing", () => {
  const { icon, documentationUrl, ...root } = JSON.parse(readRepoFile("plugin.json"));

  assert.deepEqual(root, JSON.parse(readRepoFile(".antigravity-plugin", "plugin.json")));
  assert.match(documentationUrl, /^https:\/\//);
  assert.match(icon, /^\.\/assets\/[\w-]+\.png$/);
  const png = fs.readFileSync(path.join(ROOT, icon));
  assert.equal(png.toString("latin1", 1, 4), "PNG");
  const [width, height] = [png.readUInt32BE(16), png.readUInt32BE(20)];
  assert.equal(width, height, "the icon must be square");
  assert.ok(width >= 128, "the icon must have at least 128 pixels a side");
});

test("the plugin description has the length the Marketplace recommends", () => {
  const { length } = JSON.parse(readRepoFile("plugin.json")).description;
  assert.ok(length >= 120 && length <= 160, `the description has ${length} characters, not 120 to 160`);
});

test("every skill folder has the license of the plugin and says how to report a vulnerability", () => {
  const reportUrl = "https://github.com/magalz/ignis-swarm/security/advisories/new";
  const license = readRepoFile("LICENSE");
  assert.ok(readRepoFile("SECURITY.md").includes(reportUrl));
  const folders = fs.readdirSync(path.join(ROOT, "skills"), { withFileTypes: true }).filter((entry) => entry.isDirectory());
  const notices = folders.map(({ name: skill }) => {
    assert.equal(readRepoFile("skills", skill, "LICENSE"), license, `skills/${skill}/LICENSE`);
    return readRepoFile("skills", skill, "SECURITY.md");
  });
  assert.equal(new Set(notices).size, 1, "the SECURITY.md files of the skills must be equal");
  assert.ok(notices[0].includes(reportUrl));
  assert.ok(notices[0].includes("https://github.com/magalz/ignis-swarm/blob/main/SECURITY.md"));
});

test("every image of README.md states its width and height, so that Antigravity draws the badges in line", () => {
  const readme = readRepoFile("README.md");
  const images = readme.match(/<img\b(?:"[^"]*"|[^">])*>/g) ?? [];

  assert.ok(images.length > 0, "README.md must have images");
  assert.deepEqual(
    images.filter((image) => !/\swidth="\d+"/.test(image) || !/\sheight="\d+"/.test(image)),
    []
  );
  assert.deepEqual(readme.match(/!\[[^\]]*\]\([^)]*\)/g) ?? [], [], "a Markdown image cannot state its size");
});

test("README.md onboarding wizard label matches Q1–Q7 + Q8–Q9", () => {
  const readme = readRepoFile("README.md");
  assert.ok(
    readme.includes("Q1–Q7 + Q8–Q9 wizard walkthrough"),
    "README.md must reference Q1–Q7 + Q8–Q9 wizard walkthrough"
  );
  assert.ok(
    !readme.includes("Q1–Q6 + Q7–Q8"),
    "README.md must not reference stale Q1–Q6 + Q7–Q8 wizard label"
  );
});

test("README command count matches the broker CLI", () => {
  const source = readRepoFile("scripts", "ignis-broker.mjs");
  const table = source.match(/const COMMANDS = \{([\s\S]*?)\n\};/);
  assert.ok(table, "scripts/ignis-broker.mjs must define a COMMANDS object literal");
  const commandKeys = [...table[1].matchAll(/^\s*(?:"([^"]+)"|([A-Za-z0-9_-]+))\s*:/gm)].map(
    (match) => match[1] || match[2]
  );

  const readme = readRepoFile("README.md");
  const stated = readme.match(/all (\d+) CLI commands/);
  assert.ok(stated, "README.md must state the broker CLI command count");
  assert.equal(
    Number(stated[1]),
    commandKeys.length,
    `README.md states ${stated[1]} CLI commands but scripts/ignis-broker.mjs defines ${commandKeys.length}`
  );
});

test("README and docs/REFERENCE.md name no removed planning feature", () => {
  for (const file of ["README.md", "docs/REFERENCE.md"]) {
    const content = readRepoFile(...file.split("/"));
    for (const removed of ["Deep Review", "native_first", "handoff.md"]) {
      assert.ok(!content.includes(removed), `${file} must not name removed feature: ${removed}`);
    }
    assert.doesNotMatch(content, /\bMixed\b/, `${file} must not name the Mixed mode`);
  }
});

test("README.md fits in the 32 KB that a plugin registry reads", () => {
  const size = Buffer.byteLength(readRepoFile("README.md"), "utf8");
  assert.ok(size < 32 * 1024, `README.md has ${size} bytes, not less than ${32 * 1024}`);
});

test("the links between README.md, docs/REFERENCE.md and the repository lead somewhere", () => {
  const anchorsOf = (content) =>
    new Set(
      [...content.replace(/^```[\s\S]*?^```/gm, "").matchAll(/^#{1,6} (.+?)\s*$/gm)].map(([, title]) =>
        title.toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, "").replace(/\s/g, "-")
      )
    );
  for (const file of ["README.md", "docs/REFERENCE.md"]) {
    const links = [...readRepoFile(...file.split("/")).matchAll(/\]\(([^)\s]+)\)/g)].map(([, link]) => link);
    for (const link of links.filter((target) => !/^[a-z]+:/i.test(target))) {
      const [target, anchor] = link.split("#");
      const full = target ? path.join(ROOT, path.dirname(file), target) : path.join(ROOT, file);
      assert.ok(fs.existsSync(full), `${file} links to a missing file: ${link}`);
      if (anchor) assert.ok(anchorsOf(fs.readFileSync(full, "utf8")).has(anchor), `${file} links to a missing heading: ${link}`);
    }
  }
});

test("docs/adr/INDEX.md lists every ADR file", () => {
  const adrDir = path.join(ROOT, "docs", "adr");
  const adrFiles = fs
    .readdirSync(adrDir)
    .filter((name) => /^ADR-\d{3}-.+\.md$/.test(name));
  const index = readRepoFile("docs", "adr", "INDEX.md");

  for (const id of ["ADR-013", "ADR-014", "ADR-015", "ADR-016"]) {
    assert.ok(index.includes(`| ${id} |`), `docs/adr/INDEX.md must list ${id}`);
  }
  for (const file of adrFiles) {
    assert.ok(index.includes(`](${file})`), `docs/adr/INDEX.md must list ${file}`);
  }
});

test("mode-adaptation.md defines four modes, paidPlan meaning, teamwork integrity modes and the closure step", () => {
  const content = readRepoFile("skills", "ignis-plan", "references", "mode-adaptation.md");

  assert.doesNotMatch(content, /\bMixed\b/, "mode-adaptation.md must not define a Mixed mode");
  assert.doesNotMatch(content, /`mixed`/, "mode-adaptation.md must not define a mixed executionMode");
  assert.ok(!content.includes("Deep Review"), "mode-adaptation.md must not name the Deep Review archetype");

  for (const anchor of ["development", "demo", "benchmark", "scoping interview"]) {
    assert.ok(content.includes(anchor), `mode-adaptation.md must mention ${anchor}`);
  }

  const swarmRow = content
    .replace(/\r\n/g, "\n")
    .split("\n")
    .find((line) => line.startsWith("| **`/swarm`**"));
  assert.ok(swarmRow, "mode-adaptation.md must define the /swarm row of the mode table");
  assert.ok(!swarmRow.includes("audit"), "mode-adaptation.md /swarm row must not offer read-only audits");

  const paidPlanIndex = content.indexOf("paidPlan");
  assert.notEqual(paidPlanIndex, -1, "mode-adaptation.md must explain executionModes.paidPlan");
  const paidPlanText = content.slice(paidPlanIndex);
  for (const paidPlanCase of ["true", "false", "null"]) {
    assert.ok(
      paidPlanText.includes("`" + paidPlanCase + "`"),
      `mode-adaptation.md must state the paidPlan ${paidPlanCase} case`
    );
  }
  assert.ok(
    content.includes("not available on your plan"),
    "mode-adaptation.md must state that paid modes are not available on the user's plan for paidPlan false"
  );
  assert.ok(
    content.includes("not recorded"),
    "mode-adaptation.md must state that the plan tier is not recorded for paidPlan null"
  );

  const textBlocks = extractFencedBlocks(content, "text");
  const pointerBlocks = textBlocks.filter(
    (block) => block.includes("Preserve: active plan at") || block.includes("starting at Wave 0/1")
  );
  assert.equal(
    pointerBlocks.length,
    2,
    "mode-adaptation.md must keep the /compact pointer and the /swarm launch payload"
  );
  const workBlocks = textBlocks.filter((block) => !pointerBlocks.includes(block));
  assert.equal(
    workBlocks.length,
    3,
    "mode-adaptation.md must define /boost, /teamwork and Solo launch payloads"
  );
  for (const block of workBlocks) {
    assert.ok(block.includes("ignis-project.mjs"), `launch payload must include the brief refresh step: ${block}`);
    assert.ok(
      block.includes("brief.location is null"),
      `launch payload must skip brief refresh when brief.location is null: ${block}`
    );
    assert.ok(block.includes("ignis-review"), `launch payload must include the review step: ${block}`);
    assert.ok(
      block.includes("archive --reason completed --cwd"),
      `launch payload must include the archive step: ${block}`
    );

    const closureMarkers = [
      "ADR/BDR",
      "ignis-project.mjs",
      "ignis-review",
      "archive --reason completed",
    ];
    const closurePositions = closureMarkers.map((marker) => block.indexOf(marker));
    assert.ok(
      closurePositions.every(
        (position, index) =>
          position !== -1 && (index === 0 || position > closurePositions[index - 1])
      ),
      `launch payload closure must run ADR/BDR, brief refresh, review, archive in that order: ${block}`
    );
  }

  const fencedBlocks = extractFencedBlocks(content, "[A-Za-z0-9_-]*");
  for (const block of fencedBlocks) {
    assert.doesNotMatch(
      block.trimStart(),
      /^\/(compact|swarm|boost|teamwork|effort)\b/,
      `fenced block must not start with a slash command: ${block}`
    );
  }

  assert.ok(!content.includes("read-file"), "mode-adaptation.md must not use the read-file workspace command");
});

test("skills/ignis-plan says a replan of the same slice keeps its base", () => {
  const skill = readRepoFile("skills", "ignis-plan", "SKILL.md");
  const replanLine = skill
    .replace(/\r\n/g, "\n")
    .split("\n")
    .find((line) => line.includes("+Replan") && line.includes("sliceId") && line.includes("baseSha"));
  assert.ok(
    replanLine,
    "skills/ignis-plan/SKILL.md must say a +Replan of the same sliceId keeps its baseSha"
  );

  const archetypes = readRepoFile("skills", "ignis-plan", "references", "goal-archetypes.md");
  const replanBullet = archetypes
    .replace(/\r\n/g, "\n")
    .split("\n")
    .find((line) => line.includes("+Replan") && line.includes("sliceId"));
  assert.ok(
    replanBullet,
    "skills/ignis-plan/references/goal-archetypes.md +Replan bullet must mention sliceId"
  );
});

test("rules/AGENTS.md points at project setup, status and machine-local files", () => {
  const rules = readRepoFile("rules", "AGENTS.md");

  for (const anchor of [
    "ignis-project-setup",
    "status --json",
    "backlog.json",
    ".agents/rules/ignis-project.md",
  ]) {
    assert.ok(rules.includes(anchor), `rules/AGENTS.md must mention: ${anchor}`);
  }
});

test("skills/ignis-swarm reads project trackers and brief, and routes follow-ups to the backlog", () => {
  const skill = readRepoFile("skills", "ignis-swarm", "SKILL.md");

  for (const anchor of [
    "status --json",
    "`brief.location` is null",
    "backlog add",
    "mark-fresh",
    "--source review",
    "--source swarm",
  ]) {
    assert.ok(skill.includes(anchor), `skills/ignis-swarm/SKILL.md must mention: ${anchor}`);
  }
  assert.doesNotMatch(
    skill,
    /onboarding\.json[^\n]*trackers/,
    "skills/ignis-swarm/SKILL.md must read trackers from status --json, not onboarding.json"
  );

  const phase3Index = skill.indexOf("## Phase 3");
  const phase4Index = skill.indexOf("## Phase 4");
  const firstBriefWrite = Math.min(
    ...[skill.indexOf("mark-fresh"), skill.indexOf("write-brief")].filter((index) => index !== -1)
  );
  assert.ok(
    phase3Index !== -1 &&
      phase4Index !== -1 &&
      Number.isFinite(firstBriefWrite) &&
      firstBriefWrite > phase3Index &&
      firstBriefWrite < phase4Index,
    "skills/ignis-swarm/SKILL.md must refresh the project brief inside Phase 3, before Phase 4"
  );
});

test("launch payloads are defined in one file only", () => {
  const markers = [
    "Execute the approved plan",
    "Solve the focused spec",
    "Deliver the objectives and verification rubric",
    "Execute .ignis-swarm/active/plan.md",
  ];
  const markdownFiles = [];
  const collectMarkdown = (relativeDir) => {
    for (const entry of fs.readdirSync(path.join(ROOT, relativeDir), { withFileTypes: true })) {
      const relativePath = path.join(relativeDir, entry.name);
      if (entry.isDirectory()) collectMarkdown(relativePath);
      else if (entry.isFile() && entry.name.endsWith(".md")) markdownFiles.push(relativePath);
    }
  };
  for (const dir of ["skills", "rules", "agents"]) collectMarkdown(dir);
  markdownFiles.push("README.md", path.join("docs", "REFERENCE.md"));

  const modeAdaptationPath = path.join("skills", "ignis-plan", "references", "mode-adaptation.md");
  const filesWithPayloads = [];
  let modeAdaptationPayloads = 0;
  for (const relativePath of markdownFiles) {
    const blocks = extractFencedBlocks(readRepoFile(relativePath), "[A-Za-z0-9_-]*");
    const payloadCount = blocks.filter((block) => markers.some((marker) => block.includes(marker))).length;
    if (payloadCount === 0) continue;
    filesWithPayloads.push(relativePath.split(path.sep).join("/"));
    if (relativePath === modeAdaptationPath) modeAdaptationPayloads = payloadCount;
  }

  assert.deepEqual(
    filesWithPayloads,
    ["skills/ignis-plan/references/mode-adaptation.md"],
    "launch payloads must be defined only in skills/ignis-plan/references/mode-adaptation.md"
  );
  assert.ok(
    modeAdaptationPayloads >= 3,
    `skills/ignis-plan/references/mode-adaptation.md defines ${modeAdaptationPayloads} launch payloads (min 3)`
  );
});

test("ui/workers-panel.html exists with zero external URLs and zero innerHTML", () => {
  const panelPath = path.join(ROOT, "ui", "workers-panel.html");
  assert.ok(fs.existsSync(panelPath), "ui/workers-panel.html must exist");
  const html = readRepoFile("ui", "workers-panel.html");
  assert.doesNotMatch(
    html,
    /\binnerHTML\b/i,
    "ui/workers-panel.html must not use innerHTML"
  );
  assert.doesNotMatch(
    html,
    /https?:\/\//i,
    "ui/workers-panel.html must not contain external http(s) URLs"
  );
});

test("SECURITY.md documents DeepSeek ACP worker security boundaries", () => {
  const security = readRepoFile("SECURITY.md");
  const sectionStart = security.indexOf("### DeepSeek ACP workers");
  assert.notEqual(
    sectionStart,
    -1,
    "SECURITY.md must contain a ### DeepSeek ACP workers section"
  );
  const nextHeading = security.indexOf("\n### ", sectionStart + 1);
  const section = security.slice(sectionStart, nextHeading === -1 ? security.length : nextHeading);

  for (const anchor of [
    "127.0.0.1",
    "Bearer",
    "buildWorkerChildEnv",
    "sandbox: false",
    "~/.ignis-broker/.env",
    "daemon.json",
    "sandbox: true",
    'isolation: "worktree"',
    'permissionMode: "full"',
    'isolation: "shared"',
    "ui/message",
    "innerHTML",
    "ui/workers-panel.html",
  ]) {
    assert.ok(
      section.includes(anchor),
      `SECURITY.md DeepSeek ACP workers section missing required anchor: ${anchor}`
    );
  }
});

test("DeepSeek ACP workers, MCP App panel, ToS compliance, and Est. USD are documented", () => {
  const swarmSkill = readRepoFile("skills", "ignis-swarm", "SKILL.md");
  const modelRouting = readRepoFile("skills", "ignis-swarm", "references", "model-routing.md");
  const reference = readRepoFile("docs", "REFERENCE.md");

  for (const [label, content] of [
    ["skills/ignis-swarm/SKILL.md", swarmSkill],
    ["skills/ignis-swarm/references/model-routing.md", modelRouting],
    ["docs/REFERENCE.md", reference],
  ]) {
    for (const anchor of [
      "agy acp",
      "worker_board",
      "worker_spawn",
      "worker_send",
      "worker_cancel",
      "worker_status",
      "worker_wait",
      "worker_apply_diff",
      "worker_stop",
      "scripts/ignis-workers.mjs",
      "ui://ignis-swarm/workers.html",
      "Est. USD",
    ]) {
      assert.ok(content.includes(anchor), `${label} missing required DeepSeek worker anchor: ${anchor}`);
    }
    assert.match(
      content,
      /OAuth/i,
      `${label} must document ToS compliance (zero OAuth extraction)`
    );
  }
});

test("review agents declare model: inherit and never model: pro", () => {
  for (const agentFile of ["blind-edge-hunter.md", "acceptance-auditor.md"]) {
    const content = readRepoFile("agents", agentFile).replace(/\r\n/g, "\n");
    const frontmatterMatch = content.match(/^---\n([\s\S]*?)\n---/);
    assert.ok(frontmatterMatch, `agents/${agentFile} must contain YAML frontmatter`);
    const frontmatter = frontmatterMatch[1];
    assert.match(
      frontmatter,
      /^model:\s*inherit\s*$/m,
      `agents/${agentFile} must declare model: inherit`
    );
    assert.doesNotMatch(
      frontmatter,
      /^model:\s*["']?pro["']?\s*$/im,
      `agents/${agentFile} must not declare model: pro`
    );
  }
});

test("skills/ignis-review references both Phase 4 runners, hybrid swarm execution, and bans model: pro", () => {
  const content = readRepoFile("skills", "ignis-review", "SKILL.md").replace(/\r\n/g, "\n");

  for (const anchor of [
    "run-blind-review.mjs",
    "run-acceptance-review.mjs",
    "--execution-context swarm",
  ]) {
    assert.ok(
      content.includes(anchor),
      `skills/ignis-review/SKILL.md missing required anchor: ${anchor}`
    );
  }

  const proLines = content
    .split("\n")
    .filter((line) => /\bmodel\s*:\s*["']?pro["']?\b|["']pro["']/i.test(line));
  assert.ok(
    proLines.length >= 1,
    'skills/ignis-review/SKILL.md must explicitly document the ban on model: pro / Model: "pro"'
  );
  assert.ok(
    proLines.some((line) => line.includes('Model: "pro"') && line.includes("model: pro")),
    'skills/ignis-review/SKILL.md must explicitly prohibit both Model: "pro" and model: pro'
  );
  for (const line of proLines) {
    assert.match(
      line,
      /\b(never|ban|forbid|prohibit|rejects?)\b/i,
      `skills/ignis-review/SKILL.md may only mention pro to prohibit it: ${line}`
    );
  }

  for (const block of extractFencedBlocks(content, "[A-Za-z0-9_-]*")) {
    assert.doesNotMatch(
      block,
      /\bmodel\s*:\s*["']?pro["']?\b|--model\s+pro\b/i,
      `skills/ignis-review/SKILL.md fenced block must not configure model: pro: ${block}`
    );
  }
});

test("hooks.json PreToolUse matcher includes swarm", () => {
  const hooksConfig = JSON.parse(readRepoFile("hooks.json"));
  const preToolUseEntries = Object.values(hooksConfig).flatMap((group) =>
    Array.isArray(group?.PreToolUse) ? group.PreToolUse : []
  );
  assert.ok(preToolUseEntries.length >= 1, "hooks.json must define at least one PreToolUse entry");

  const matchedTools = new Set(
    preToolUseEntries.flatMap((entry) =>
      typeof entry.matcher === "string"
        ? entry.matcher.split("|").map((item) => item.trim()).filter(Boolean)
        : []
    )
  );
  assert.ok(
    matchedTools.has("swarm"),
    `hooks.json PreToolUse matcher must include swarm (found: ${[...matchedTools].join(", ")})`
  );
});

const COST_SHOWN_FOR = /shown for plugin workers and for review steps on a worker provider/i;

test("skills/ignis-swarm/SKILL.md Phase 1 requires unconditional worker_board auto-open and says where Est. USD is shown", () => {
  const skill = readRepoFile("skills", "ignis-swarm", "SKILL.md").replace(/\r\n/g, "\n");
  const phase1Start = skill.indexOf("## Phase 1");
  const phase2Start = skill.indexOf("## Phase 2");
  assert.notEqual(phase1Start, -1, "skills/ignis-swarm/SKILL.md must contain ## Phase 1");
  assert.notEqual(phase2Start, -1, "skills/ignis-swarm/SKILL.md must contain ## Phase 2");
  const phase1 = skill.slice(phase1Start, phase2Start);

  for (const anchor of ["worker_board", "aux_pane", "open_board", "DEEPSEEK_API_KEY"]) {
    assert.ok(
      phase1.includes(anchor),
      `skills/ignis-swarm/SKILL.md Phase 1 missing required auto-open anchor: ${anchor}`
    );
  }
  assert.match(
    phase1,
    /regardless of DeepSeek|even when DeepSeek|unconditional/i,
    "skills/ignis-swarm/SKILL.md Phase 1 must state worker_board opens regardless of DeepSeek opt-in"
  );

  for (const anchor of ["Est. USD", "estimatedCostUsd: null"]) {
    assert.ok(
      skill.includes(anchor),
      `skills/ignis-swarm/SKILL.md missing cost anchor: ${anchor}`
    );
  }
  assert.match(
    skill,
    COST_SHOWN_FOR,
    "skills/ignis-swarm/SKILL.md must state where Est. USD is shown"
  );
});

test("model-routing.md names the default model of each kind of swarm worker", () => {
  const { coding, mechanical, verifier, fallback } = DEFAULT_WORKER_MODELS;
  const rows = readRepoFile("skills", "ignis-swarm", "references", "model-routing.md").split(/\r?\n/);
  for (const [start, model] of [
    ["| Coding |", coding],
    ["| Mechanical ", mechanical],
    ["| Per-task `@verifier`", verifier],
    ["| Coding and mechanical on an account without Helium |", fallback],
  ]) {
    const row = rows.find((line) => line.startsWith(start));
    assert.ok(row?.includes(`\`${model}\``), `${start} must name ${model}`);
  }
});

test("model-routing.md and docs/REFERENCE.md document unified Mission Control and where the API cost is shown", () => {
  const files = [
    ["skills/ignis-swarm/references/model-routing.md", readRepoFile("skills", "ignis-swarm", "references", "model-routing.md")],
    ["docs/REFERENCE.md", readRepoFile("docs", "REFERENCE.md")],
  ];

  for (const [label, content] of files) {
    for (const anchor of [
      "worker_board",
      "ui://ignis-swarm/workers.html",
      "Native `/swarm`",
      "claude",
      "codex",
      "agy",
      "Est. USD",
      "estimatedCostUsd: null",
    ]) {
      assert.ok(
        content.includes(anchor),
        `${label} missing unified Mission Control anchor: ${anchor}`
      );
    }
    assert.match(
      content,
      /read-only/i,
      `${label} must document read-only native /swarm observation`
    );
    assert.match(
      content,
      /live streaming/i,
      `${label} must document live streaming for Level 2 external/chain reviewers`
    );
    assert.match(
      content,
      /cooperative cancel/i,
      `${label} must document cooperative cancel for Level 2 external/chain reviewers`
    );
    assert.match(
      content,
      label === "docs/REFERENCE.md" ? /shown for plugin workers (only|and for review steps on a worker provider)/i : COST_SHOWN_FOR,
      `${label} must state where Est. USD is shown`
    );
  }
});

test("SECURITY.md documents unified board observer, worktree validation, cooperative cancel, and secret redaction", () => {
  const security = readRepoFile("SECURITY.md");
  const sectionStart = security.indexOf("### Unified Workers & Swarm Mission Control");
  assert.notEqual(
    sectionStart,
    -1,
    "SECURITY.md must contain a ### Unified Workers & Swarm Mission Control section"
  );
  const nextHeading = security.indexOf("\n### ", sectionStart + 1);
  const section = security.slice(sectionStart, nextHeading === -1 ? security.length : nextHeading);

  for (const anchor of [
    ".system_generated/swarm/",
    "read-only",
    "brainDir",
    "realpath",
    "transcript.jsonl",
    "member.workspace",
    "share",
    "branch",
    "worktree",
    ".cancel",
    "cancelReviewRun",
    "redactSecretValues",
    "review-runs",
  ]) {
    assert.ok(
      section.includes(anchor),
      `SECURITY.md Unified Workers & Swarm Mission Control section missing required anchor: ${anchor}`
    );
  }
  assert.match(
    section,
    /sends no signal on any system/,
    "SECURITY.md must say that cancelling a review sends no signal"
  );
});

test("the skills and the worker brief point to the code-intelligence reference, which stays short", () => {
  const reference = path.join(ROOT, "skills", "ignis-broker", "references", "code-intelligence.md");
  assert.ok(fs.existsSync(reference), "skills/ignis-broker/references/code-intelligence.md must exist");
  const content = fs.readFileSync(reference, "utf8");
  assert.ok(content.trimEnd().split("\n").length < 60, "code-intelligence.md must stay under 60 lines");
  for (const anchor of [
    "code-intelligence --json",
    "get_references",
    "go_to_implementation",
    "get_definition",
    "get_diagnostics",
    "workspace_symbol_search",
    "enclosing_symbol",
    "indexing_in_progress",
    "`cwd`",
    "Memtrace",
    "--project-from-cwd",
  ]) {
    assert.ok(content.includes(anchor), `code-intelligence.md must mention: ${anchor}`);
  }

  for (const [file, pointer] of [
    ["skills/ignis-broker/SKILL.md", "references/code-intelligence.md"],
    ["skills/ignis-plan/SKILL.md", "ignis-broker/references/code-intelligence.md"],
    ["skills/ignis-investigate/SKILL.md", "ignis-broker/references/code-intelligence.md"],
    ["skills/ignis-bug-fix/SKILL.md", "ignis-broker/references/code-intelligence.md"],
    ["skills/ignis-swarm/references/brief-template.md", "skills/ignis-broker/references/code-intelligence.md"],
  ]) {
    assert.ok(readRepoFile(...file.split("/")).includes(pointer), `${file} must point to ${pointer}`);
  }
});

test("skills/ignis-plan checks the languages of the approved stack in Phase 0.5 and does not wait", () => {
  const skill = readRepoFile("skills", "ignis-plan", "SKILL.md");
  const phase = skill.slice(skill.indexOf("## Step 5"), skill.indexOf("## Step 6"));
  const project = 'node "<plugin-root>/scripts/ignis-project.mjs"';
  for (const text of [
    `${project} languages --stack "<approved stack>" --json --cwd "<repo root>"`,
    `${project} languages --stack <ids> --answer shown --cwd "<repo root>"`,
    "the ids of the `missing` or `broken` languages you showed, never the `unknown` ones",
    "never wait for an installation",
  ]) {
    assert.ok(phase.includes(text), `Step 5 must contain: ${text}`);
  }
});

test("the swarm skill sends coding to worker_spawn on the saved preset, and names no other way when it fails", () => {
  const skill = readRepoFile("skills", "ignis-swarm", "SKILL.md");
  const routing = readRepoFile("skills", "ignis-swarm", "references", "model-routing.md");
  const phase1 = skill.slice(skill.indexOf("## Phase 1"), skill.indexOf("## Phase 2"));
  for (const anchor of ["`worker_spawn` first", "turned off", "`HEAD`", "`worker_apply_diff`", "`removeWorktree: true`", "`maxWorkers`"]) {
    assert.ok(phase1.includes(anchor), `skills/ignis-swarm/SKILL.md Phase 1 must mention: ${anchor}`);
  }
  assert.match(skill, /preset fails.*stop.*tell the user/i);
  assert.match(phase1, /one worker at a time/i);
  assert.match(phase1, /git status --porcelain.*old path of a rename/);
  assert.match(routing, /`permissionMode: "full"` with `isolation: "shared"` is rejected/);
  assert.match(readRepoFile("skills", "ignis-investigate", "SKILL.md"), /plugin workers on.*`invoke_subagent`/);
  assert.match(readRepoFile("skills", "ignis-plan", "references", "mode-adaptation.md"), /`task` of `worker_spawn`/);
  for (const content of [skill, routing]) {
    assert.doesNotMatch(content, /may also dispatch|Prefer `isolation|takes `provider`|unless (?:you name a provider|a provider is named)/);
  }
});

function sectionOf(file, start, end) {
  const content = readRepoFile(...file.split("/"));
  const from = content.indexOf(start);
  assert.notEqual(from, -1, `${file} must contain: ${start}`);
  const to = content.indexOf(end, from + start.length);
  return content.slice(from, to === -1 ? content.length : to);
}

test("a fix gets the check of its size, and the swarm and the verifier follow the same table", () => {
  const sizes = sectionOf("skills/ignis-review/SKILL.md", "## Size of a Fix", "\n## ");
  for (const anchor of ["**Text only**", "**Small**", "**Full**", "Money, permissions, concurrency, persistence", "take the larger size", "whole test suite once", "count as the `PASS`", "no test or tool reads"]) {
    assert.ok(sizes.includes(anchor), `Size of a Fix must contain: ${anchor}`);
  }
  assert.match(sizes, /In `\/swarm`, the coordinator writes no production code.*In the other modes, the session that wrote the code makes the fix/);
  for (const [file, start, end] of [
    ["skills/ignis-swarm/SKILL.md", "## Phase 2", "\n## "],
    ["skills/ignis-swarm/SKILL.md", "## Phase 5", "\n## "],
    ["skills/ignis-review/SKILL.md", "## Level 1", "\n---"],
    ["agents/verifier.md", "## Hard Constraints", "\n## "],
  ]) {
    assert.ok(sectionOf(file, start, end).includes("Size of a Fix"), `${file}, from "${start}", must point to Size of a Fix`);
  }
});

test("the final audit ends: one full review, one look at the diff of the fixes, a third only for a HIGH of the second", () => {
  const rounds = sectionOf("skills/ignis-review/SKILL.md", "### Rounds of the Final Audit", "\n### ");
  for (const rule of [
    /^\| \*\*1\. Full\*\* \| Always \| Both reviewers, on the whole slice \(`--base <base-sha>`\) \|$/m,
    /^\| \*\*2\. Fixes\*\* \| Only when at least one fix was \*\*Full\*\* .*\| `@blind-edge-hunter` only, on the fixes: `--base <pre-fix-sha>`, the commit that holds the slice as round 1 reviewed it \|$/m,
    /^\| \*\*3\. Last\*\* \| Only when round 2 reports a proven `HIGH` \| `@blind-edge-hunter` only, on the fix of that `HIGH`: `--base` is the `HEAD` that round 2 reviewed \|$/m,
    /does not need a `PASS` to end/,
    /committed before its first fix/,
    /Never amend, squash or rebase a reviewed commit/,
    /Outside `\/swarm`, commit only when the user asked for commits or agrees/,
    /each one has its own `<pre-fix-sha>`/,
    /run no review on the whole slice again/,
    /`@acceptance-auditor` runs in round 1 only/,
    /After round 2, fix only a proven `HIGH`/,
    /`MEDIUM` and `LOW` findings of rounds 2 and 3 go to the report and to the backlog, unfixed/,
    /There is no fourth round\. When round 3 reports a proven `HIGH`, stop and ask the user/,
  ]) {
    assert.match(rounds, rule);
  }
  const review = readRepoFile("skills", "ignis-review", "SKILL.md");
  assert.match(review, /scope in the brief starts at the `base` of the result, which in round 2 is `<pre-fix-sha>`/);
  assert.match(review, /inspect only `<base>\.\.\.HEAD`, where `<base>` is the `base` of the runner's result/);
  assert.doesNotMatch(review, /`<base-sha>\.\.\.HEAD`|No size asks for a second Level 2 audit/);
  assert.match(sectionOf("skills/ignis-swarm/SKILL.md", "## Phase 4", "\n## "), /Commit the whole slice first/);
  const closure = sectionOf("skills/ignis-swarm/SKILL.md", "## Phase 5", "\n## ");
  assert.match(closure, /From round 1 of Phase 4, fix .*"Rounds of the Final Audit" in `ignis-review`: at most one look at the diff of the fixes/);
  assert.match(closure, /Never review the whole slice again to get a `PASS`/);
  assert.match(readRepoFile("docs", "REFERENCE.md"), /Phase 4 \(3-Lens Final Audit\):.*reviews only the diff of the fixes.*third round only for an open `HIGH`/);
});

test("a LOW finding of the first review that is a real defect is fixed before the slice closes, and never only sent to the backlog", () => {
  const review = readRepoFile("skills", "ignis-review", "SKILL.md");
  assert.match(review, /`LOW` finding is a real defect when/);
  assert.doesNotMatch(review, /unfixed findings — `LOW`, or any finding the user defers/);
  assert.match(sectionOf("skills/ignis-swarm/SKILL.md", "## Phase 5", "\n## "), /every `LOW` that is a real defect/);
  assert.match(readRepoFile("docs", "REFERENCE.md"), /Phase 5 \(Closure\):\*\* Fixes proven `HIGH`\/`MEDIUM` findings and every `LOW` that is a real defect from the first review/);
  assert.match(readRepoFile("agents", "blind-edge-hunter.md"), /\[SEVERITY: HIGH\|MEDIUM\|LOW\]/);
});

test("native workers are integrated and verified once per wave, plugin workers one at a time", () => {
  const phase1 = sectionOf("skills/ignis-swarm/SKILL.md", "## Phase 1", "\n## ");
  for (const anchor of ["once per wave", "integrate nothing yet", "`swarm_wait`", "with one command", "`BLOCKED`", "before the next wave starts"]) {
    assert.ok(phase1.includes(anchor), `Phase 1 must contain: ${anchor}`);
  }
  assert.match(phase1, /one worker at a time/i);
  const level1 = sectionOf("skills/ignis-review/SKILL.md", "## Level 1", "\n---");
  assert.doesNotMatch(level1, /after each nuclear worker/);
  assert.match(level1, /native workers.*once per wave/i);
  assert.match(level1, /first `worker_apply_diff` of its task/);
  assert.match(readRepoFile("agents", "verifier.md"), /files assigned in the briefs you were given/);
});

test("every list of worker providers names every id, and says who may allow extra usage", () => {
  for (const [file, start, end] of [
    ["README.md", "## Worker Providers", "\n## "],
    ["docs/REFERENCE.md", "## Worker providers", "\n## "],
    ["SECURITY.md", "### DeepSeek ACP workers", "\n### "],
    ["skills/ignis-onboarding/SKILL.md", "**Q7", "### Batch 2"],
    ["skills/ignis-onboarding/references/saved-fields.md", "- `workers.enabled`", "\n## "],
    ["skills/ignis-swarm/SKILL.md", "## Unified Mission Control", "\n## "],
    ["skills/ignis-swarm/references/model-routing.md", "## 5. Unified Mission Control", "\n## "],
  ]) {
    const section = sectionOf(file, start, end);
    for (const anchor of [...WORKER_PROVIDER_IDS.map((id) => `\`${id}\``), "allowExtraUsage"]) {
      assert.ok(section.includes(anchor), `${file}, from "${start}", must contain: ${anchor}`);
    }
  }
  for (const [file, start] of [
    ["README.md", "## Worker Providers"],
    ["docs/REFERENCE.md", "## Worker providers"],
  ]) {
    assert.ok(sectionOf(file, start, "\n## ").includes(MIN_CLAUDE_VERSION), `${file} must state the minimum Claude Code version ${MIN_CLAUDE_VERSION}`);
  }
});
