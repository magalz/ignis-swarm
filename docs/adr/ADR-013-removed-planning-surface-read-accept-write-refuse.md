---
id: ADR-013
title: "Remove Mixed, Deep Review, Completed Status and Handoff Files, with Read-Accept and Write-Refuse"
status: accepted
date: 2026-11-29
superseded_by: null
issues: [AGYSWM-104]
scope: [scripts/lib/workspace-state.mjs, scripts/ignis-workspace.mjs, skills/ignis-plan, skills/ignis-investigate]
---

# ADR-013: Remove Mixed, Deep Review, Completed Status and Handoff Files, with Read-Accept and Write-Refuse

**Refines ADR-010 and ADR-011.** Removes four planning values that duplicated an existing path, keeps v1.2.0 manifests readable, and refuses those values on a new manifest write.

## Context
v1.2.0 planning carried four concepts that each had a simpler equivalent already:

- **`Mixed` execution mode:** work that needs two modes can be planned as two consecutive slices, one mode per plan. A combined mode forced every plan shape, skill, and status message to describe a sequence inside a single slice.
- **`Deep Review` goal archetype:** read-only questions and whole-repository or large-change audits are already `Investigate`. A second audit archetype split the same delegation and audit-backlog rules across two entries.
- **`completed` manifest status:** a finished plan is archived, not left active with a terminal status. Active manifests are `prepared` or `in_progress`; `archived` is written by the archive path.
- **`handoffPath` and `handoff.md`:** `plan.md` plus the slim `/compact` pointer already carry the resume state. A third handoff file duplicated that state and could drift from the plan.

Active plans from v1.2.0 can still be on disk after an upgrade. Rejecting them outright would strand in-flight work and force hand editing of `.ignis-swarm/active/manifest.json`, while accepting the old values on every write would let new plans keep producing the vocabulary this change removes.

## Options Considered
1. **Hard removal:** delete the old values from every enum and reject old manifests on read. Simplest code, but a v1.2.0 plan cannot be read, updated, or archived without hand editing.
2. **Accept the old values everywhere:** keeps old plans working, but new manifests can still be written with `mixed`, `deep-review`, `completed`, or `handoffPath`, so the simplification never takes hold.
3. **Read-accept, write-refuse through explicit legacy sets (chosen):** the read and continuation paths tolerate v1.2.0 values, and only new manifest writes enforce the reduced schema.

## Decision

### 1. Removed values
`scripts/lib/workspace-state.mjs` no longer lists these in its valid sets:

| Removed value | Replacement |
| :--- | :--- |
| `executionMode: "mixed"` | Two consecutive slices, each with one mode |
| `goalArchetype: "deep-review"` | `investigate` |
| `status: "completed"` | `prepared` → `in_progress`, then archived as `archived` |
| `handoffPath` and `.ignis-swarm/active/handoff.md` | `plan.md` plus the pointer payload |

### 2. Read-accept through `legacy`
Three explicit sets mark the v1.2.0 vocabulary:

- `LEGACY_GOAL_ARCHETYPES = new Set(["deep-review"])`
- `LEGACY_EXECUTION_MODES = new Set(["mixed"])`
- `LEGACY_PLAN_STATUSES = new Set(["completed"])`

`validateManifest(raw, { legacy: true })` unions each legacy set with the valid set, so an old manifest loads with its original values. `readActiveManifest` loads with `legacy: true`, and the status-update and archive paths pass the same option so an old plan can still move to `in_progress` and be archived. The normalized result does not carry `handoffPath`, so the first write after an upgrade drops that field; a `handoff.md` from v1.2.0 stays in `.ignis-swarm/active/` until `archive` or `prepare` moves the folder.

### 3. Write-refuse
New manifest writes call `validateManifest` without `legacy`. `writeActiveManifest` and `prepareActivePlan` therefore reject `mixed`, `deep-review`, and `completed`, and `validateManifest` throws explicitly when `handoffPath` is present: `handoffPath is no longer supported; remove it`. `prepare` additionally requires `status: "prepared"`.

### 4. Compatibility boundary
The workspace layout and manifest `version: 1` are unchanged, and `init`, `write-manifest`, `read-file`, `set-status`, `status`, and `archive` keep their names and flags. Three of them behave differently in v1.3.0: `set-status` no longer accepts `completed`, `write-manifest` refuses the removed values (section 3), and `status` also prints `planReviewVerdict`. An old plan stays visible to `status` and can be archived; rewriting it as a new plan requires current values. The skills generate only current values.

## Consequences
- **Positive:** Each concept has one path: one mode per slice, one read-only audit archetype, archival instead of a terminal active status, and one plan file. v1.2.0 plans do not strand on upgrade, and no new manifest can reintroduce the removed vocabulary.
- **Negative / Risks:** A v1.2.0 manifest that is rewritten through `write-manifest` or `prepare` must first drop the legacy values; the refusal is the migration signal. A legacy `status: "completed"` plan is readable but not shown as an active hint, because the hint only reports `prepared` and `in_progress`.

## Verification & Links
- **Code / Contracts:** `scripts/lib/workspace-state.mjs` (`VALID_*`, `LEGACY_*`, `validateManifest`, `readActiveManifest`, `writeActiveManifest`, `prepareActivePlan`), `scripts/ignis-workspace.mjs`
- **Tests:** `tests/workspace-state.test.mjs`, `tests/workspace-cli.test.mjs`, `tests/session-start.test.mjs`
- **Tracker:** AGYSWM-104; see also ADR-010 and ADR-011
