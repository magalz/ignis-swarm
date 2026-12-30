---
id: ADR-081
title: "The Stop Gate Checks the Decision Records of the Change"
status: accepted
date: 2026-12-30
superseded_by: null
issues: [AGYSWM-427]
scope: [hooks/stop-gate.mjs, tests/stop-gate.test.mjs]
---

# ADR-081: The Stop Gate Checks the Decision Records of the Change

**Refines ADR-006 and ADR-047.**

## Context
The stop gate compared every file of `docs/adr/` and `docs/bdr/` with the `INDEX.md` of its folder. In a repository that had records and no index, each first turn was sent back to write one, also a turn that only planned. The agent paid for work that nobody had asked for.

## Decision
- **Only records of the change count.** A record is checked when the diff of the gate adds, changes or renames it, or removes its row from the index. The gate already has this diff, so no git call is added.
- **The change is what the shortcut scan sees:** since the merge base with the upstream or `origin/HEAD`, with uncommitted and untracked files.
- **An unknown change checks every record, as before.** This is the case without a git repository, when git is late, and when the diff is too large.

## Rejected
- Remove the check: a new record without a row would stay unseen until the final audit.
- Skip the check only while a plan is written: the hook cannot tell a planning turn from another one.

## Consequences
- Old records without a row stay as they are. `@doc-auditor` still creates a missing index in Phase 3.
- Without a remote, the gate compares with `HEAD`, so it does not see a record that is already committed. The acceptance audit still checks the records of the plan.
- On a machine where git is always late, the old behavior stays, at most twice per turn (ADR-012).

## References
- **Code / Contracts:** `hooks/stop-gate.mjs` (`decisionChanges`, `isListed`, `checkDecisionIndexes`)
- **Tests:** `tests/stop-gate.test.mjs`
