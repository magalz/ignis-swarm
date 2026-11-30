import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");

const OWNED_DOCS = [
  "skills/ignis-audit-docs/references/tracker-profiles.md",
  "skills/ignis-audit-docs/SKILL.md",
  "agents/doc-auditor.md",
  "skills/ignis-plan/SKILL.md",
  "skills/ignis-plan/references/goal-archetypes.md",
  "skills/ignis-review/SKILL.md",
];

const READERS = [
  "skills/ignis-audit-docs/references/tracker-profiles.md",
  "skills/ignis-audit-docs/SKILL.md",
  "agents/doc-auditor.md",
  "skills/ignis-plan/SKILL.md",
  "skills/ignis-review/SKILL.md",
];

function readRepoFile(...segments) {
  return fs.readFileSync(path.join(ROOT, ...segments), "utf8").replace(/\r\n/g, "\n");
}

test("tracker reads come from ignis-project status --json, not onboarding.json", () => {
  for (const relativePath of OWNED_DOCS) {
    const content = readRepoFile(relativePath);
    assert.doesNotMatch(
      content,
      /onboarding\.json[^\n]*trackers|trackers[^\n]*onboarding\.json/,
      `${relativePath} must not read trackers from onboarding.json`
    );
  }

  for (const relativePath of READERS) {
    const content = readRepoFile(relativePath);
    assert.ok(content.includes("ignis-project.mjs"), `${relativePath} must name ignis-project.mjs`);
    assert.ok(content.includes("status --json"), `${relativePath} must name status --json`);
  }
});

test("tracker-profiles.md maps the gitlab profile and backlog creation", () => {
  const content = readRepoFile("skills", "ignis-audit-docs", "references", "tracker-profiles.md");
  const lines = content.split("\n");

  const header = lines.find((line) => line.startsWith("| Action"));
  assert.ok(header, "tracker-profiles.md must keep the action mapping table header");
  const headerCells = header
    .split("|")
    .map((cell) => cell.trim())
    .filter((cell) => cell.length > 0);
  for (const kind of ["none", "linear", "itsaplan", "github", "gitlab"]) {
    assert.ok(
      headerCells.some((cell) => cell.startsWith(kind)),
      `tracker-profiles.md table header must have a column starting with ${kind}`
    );
  }

  assert.ok(
    lines.some((line) => line.startsWith("| Add a backlog item")),
    "tracker-profiles.md must have an 'Add a backlog item' table row"
  );
  assert.ok(content.includes("-R <ref>"), "tracker-profiles.md must name the entry's ref");

  assert.ok(
    content.includes(
      "Never create issues in an external tracker without confirmation: list them as one batch that names the tracker kind and `ref`, and create them only after the user confirms."
    ),
    "tracker-profiles.md must require confirmation before creating external issues"
  );
  assert.ok(
    content.includes(
      "Only the coordinator writes the backlog, from the main checkout: workers report follow-ups on the board, because a worktree's `.ignis-swarm/` is deleted with it."
    ),
    "tracker-profiles.md must keep backlog writes with the coordinator at the main checkout"
  );
});

test("ignis-plan lists the backlog and sends cut work to it", () => {
  const plan = readRepoFile("skills", "ignis-plan", "SKILL.md");
  for (const anchor of ["backlog list", "backlog add", "--source plan"]) {
    assert.ok(plan.includes(anchor), `skills/ignis-plan/SKILL.md must contain ${anchor}`);
  }
  const backlogLine = plan.split("\n").find((line) => line.includes("**Open backlog:**"));
  assert.ok(backlogLine, "skills/ignis-plan/SKILL.md must keep the Open backlog line");
  assert.match(
    backlogLine,
    /refused/i,
    "skills/ignis-plan/SKILL.md Open backlog step must skip reading when trackerSource is refused"
  );

  const lines = plan.split("\n");
  const yagniIndex = lines.findIndex((line) => line.includes("Explicitly out of scope (YAGNI)"));
  assert.notEqual(
    yagniIndex,
    -1,
    "skills/ignis-plan/SKILL.md must keep the Explicitly out of scope (YAGNI) line"
  );
  const yagniParagraph = lines.slice(yagniIndex, yagniIndex + 2).join("\n");
  assert.match(
    yagniParagraph,
    /backlog/i,
    "skills/ignis-plan/SKILL.md YAGNI gate must send kept cuts to the backlog"
  );

  const archetypes = readRepoFile("skills/ignis-plan", "references", "goal-archetypes.md");
  const splitStart = archetypes.indexOf("## 4. Split Gate");
  assert.notEqual(splitStart, -1, "goal-archetypes.md must keep the Split Gate section");
  const nextHeading = archetypes.indexOf("\n## ", splitStart + 1);
  const splitGate = archetypes.slice(splitStart, nextHeading === -1 ? archetypes.length : nextHeading);
  assert.match(splitGate, /backlog/i, "goal-archetypes.md Split Gate must send kept slices to the backlog");
});

test("ignis-review sends unfixed findings to the backlog", () => {
  const review = readRepoFile("skills", "ignis-review", "SKILL.md");
  assert.ok(
    review.includes("--source review"),
    "skills/ignis-review/SKILL.md must send unfixed findings to the backlog with --source review"
  );
});
