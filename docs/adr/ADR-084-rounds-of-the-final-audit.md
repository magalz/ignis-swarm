---
id: ADR-084
title: "The Final Audit Has a Last Round"
status: accepted
date: 2026-12-31
superseded_by: null
issues: [AGYSWM-433]
scope: [skills/ignis-review/SKILL.md, skills/ignis-swarm/SKILL.md, skills/ignis-swarm/references/compaction-checkpoints.md, docs/REFERENCE.md, tests/doc-contracts.test.mjs]
---

# ADR-084: The Final Audit Has a Last Round

**Refines ADR-082.** It replaces the sentence of `ignis-review` that no size of a fix asks for a second Level 2 audit.

## Context
- In a recorded `/swarm` run on a new library, the code was ready after about 26 minutes. The coordinator then sent the whole diff to a new blind reviewer after each round of fixes, to get a `PASS`. The fourth review was running when the quota ended, after 65 minutes. About US$ 7 of US$ 18.35 came after the first review. That run used a version older than ADR-082.
- The first review was worth its cost. In 14 probed cases, most of them taken from the findings of these reviews, its fixes closed all 7 where the code was worse than that of a run without the plugin. The next two rounds improved 3 rarer cases. The hidden tests of the task passed before and after all rounds.
- The sentence against a second audit did not say what to do with a verdict of `ISSUES`, and it left the fixes without an independent look.

## Decision
- **One review of the whole slice**, by both reviewers.
- **A second round only when a fix was of the full size.** The blind reviewer reads only the diff of the fixes.
- **A third round only for a proven `HIGH` of the second**, on the fix of that finding. If it reports a proven `HIGH` again, the user decides.
- **The audit does not need a `PASS` to end.** Other findings of the later rounds go to the report and the backlog.

## Rejected
- Repeat until `PASS`: a reviewer of a large diff always finds something, so the end depends on chance.
- No second look at all: a large fix can break something, and its own verifier knows what it was meant to do.
- A limit in the runner or the gate: they cannot tell a round of the audit from a retry, a resumed chain or another repository.

## Consequences
- A slice can close with known `MEDIUM` findings of a later round. The report names them.
- The reviewer of a `/swarm` handoff sees only its brief, so the brief has to name the base of the round.
- The second look needs the slice committed before its first fix, and no commit rewritten after that. Without commits it is skipped, and the report says so.
- These are instructions for a model, not checks of a hook. New runs have to show that the coordinator follows them.

## Verification & Links
- **Tests:** `tests/doc-contracts.test.mjs`
- **Tracker:** AGYSWM-433
