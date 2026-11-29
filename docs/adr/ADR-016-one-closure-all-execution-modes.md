---
id: ADR-016
title: "One Closure Step for Every Execution Mode and Single-Source Launch Payloads"
status: accepted
date: 2026-11-29
superseded_by: null
issues: [AGYSWM-104]
scope: [skills/ignis-plan, skills/ignis-swarm, rules/AGENTS.md, tests/doc-contracts.test.mjs]
---

# ADR-016: One Closure Step for Every Execution Mode and Single-Source Launch Payloads

**Refines ADR-006 and ADR-011.** Gives `Solo`, `/boost`, and `/teamwork` the same closure that `/swarm` already had, and defines every launch payload only in `skills/ignis-plan/references/mode-adaptation.md`.

## Context
`/swarm` closed a slice in its Phases 3 to 5: write the flagged ADR/BDR files, run the final review, and archive the active plan. `Solo`, `/boost`, and `/teamwork` had no shared closure, so a plan started in those modes could leave `.ignis-swarm/active/` behind, skip the flagged decision records, or skip the review scaled to the change.

The launch payload text was also copied into more than one document. Copies drift: a change to the archive path or the review wording had to be repeated, and a stale copy still looked authoritative to a reader. ADR-006's payload-only rule already says the text is pasted from a prompt, not executed as a slash command, which makes a single definition safe.

## Options Considered
1. **Leave closure to each mode's host or skill prose:** no shared contract, and the non-swarm modes keep ending differently.
2. **Duplicate the closure and payloads in every skill and in `rules/AGENTS.md`:** convenient per file, but every copy must be maintained and nothing detects drift.
3. **One closure in the mode reference plus a contract test over the payload text (chosen):** every mode follows the same three steps, and one file is the only definition of the payloads.

## Decision

### 1. One closure for non-swarm modes
`Solo`, `/boost`, and `/teamwork` end with the same ordered steps:

1. write the ADR/BDR files the plan flagged and add them to `INDEX.md`;
2. run `ignis-review` scaled to the change (a small change gets one quick pass, a large one the full review);
3. archive the plan with `node "<plugin-root>/scripts/ignis-workspace.mjs" archive --reason completed --cwd "<real-repo-root>"`.

The archive step passes `--cwd` so it targets the main checkout from a worktree. `/swarm` keeps its own closure in Phases 3 to 5: the Coordinator archives the plan in Phase 5, as the mode reference notes under the `/swarm` payload.

### 2. Solo fast path
A Solo run that continues in the same conversation without Phase 0.5 has no active plan. It gets no launch payload and closes out with steps 1 and 2 only; the prompt says so explicitly.

### 3. Launch payloads defined in one file
`skills/ignis-plan/references/mode-adaptation.md` is the only file that defines the launch payloads for `/swarm`, `/boost`, `/teamwork`, and `Solo`. The `/compact` pointer payloads are not covered by this rule: the mode reference defines the one used right after `/plan`, and `skills/ignis-swarm/references/compaction-checkpoints.md` links to it and keeps its own shapes for the later checkpoints (between waves, before Phase 4, after the slice). `skills/ignis-plan/SKILL.md` and `compaction-checkpoints.md` link to the mode reference for the launch payloads, and `rules/AGENTS.md` describes the handoff in prose without repeating a fenced payload. The payloads stay payload-only: no fenced block starts with a slash command, per ADR-006.

### 4. Contract test
`tests/doc-contracts.test.mjs` walks every Markdown file under `skills/`, `rules/`, and `agents/`, plus `README.md`, and treats a fenced block as a launch payload when it contains one of the four mode payload markers. Only `skills/ignis-plan/references/mode-adaptation.md` may contain such blocks, and it must contain at least three. A copy added elsewhere fails the test.

## Consequences
- **Positive:** Every execution mode leaves the same trail: decision records, a scaled review, and no active plan. Payload wording and archive paths have one source, and a duplicate is caught in CI.
- **Negative / Risks:** A reader who finds a launch payload in one of the linking documents must follow the link; the test rejects a convenience copy. The closure depends on the agent following the payload, so a mode that ignores the payload can still leave the plan active until the next `SessionStart` asks about it.

## Verification & Links
- **Code / Contracts:** `skills/ignis-plan/references/mode-adaptation.md` (mode launch payloads and closure), `skills/ignis-plan/SKILL.md` (Step 6 link), `rules/AGENTS.md` (payload-only handoff prose), `scripts/ignis-workspace.mjs` (`archive --cwd`)
- **Tests:** `tests/doc-contracts.test.mjs` (`launch payloads are defined in one file only`, `mode-adaptation.md defines four modes, paidPlan meaning, teamwork integrity modes and the closure step`)
- **Tracker:** AGYSWM-104; see also ADR-006 and ADR-011
