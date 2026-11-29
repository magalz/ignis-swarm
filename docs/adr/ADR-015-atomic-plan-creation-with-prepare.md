---
id: ADR-015
title: "Atomic Active-Plan Creation with `prepare`"
status: accepted
date: 2026-11-29
superseded_by: null
issues: [AGYSWM-104]
scope: [scripts/lib/workspace-state.mjs, scripts/ignis-workspace.mjs, skills/ignis-plan]
---

# ADR-015: Atomic Active-Plan Creation with `prepare`

**Refines ADR-010.** Adds a `prepare` command that validates a manifest, plan, and briefs, builds the active plan in a staging directory, archives any prior plan, and activates the new one with a rename.

## Context
Before v1.3.0, Phase 0.5 created an active plan with a sequence of workspace commands: `init`, `write-manifest`, then writes for `plan.md` and the `/swarm` briefs. Each step touched `.ignis-swarm/active/` directly. A failure between steps left a partial active plan that `SessionStart`, `status`, or a later `write-manifest` would see; a `+Replan` also had to choose between `--replace` and manual cleanup, and the write order was easy to get wrong.

The plan, manifest, and briefs are one unit. They are only useful when all of them are present and valid together.

## Options Considered
1. **Keep the multi-step write sequence:** no new code, but a failure can leave a partial active plan and the caller must order the calls correctly.
2. **Write directly into `active/` and validate afterwards:** fewer steps, but invalid input becomes briefly visible to hooks and other commands, and a failed validation must clean up a live directory.
3. **Validate first, build in a staging directory, archive the prior plan, then rename (chosen):** invalid input never touches the active plan, and activation is one filesystem rename.

## Decision

### 1. Command surface
`scripts/ignis-workspace.mjs` adds:

```text
prepare --manifest <file> --plan <file> [--briefs-dir <dir>] [--cwd <dir>] [--auto-git] [--json]
```

`prepare` is additive. `init`, `write-manifest`, `read-file`, `set-status`, `status`, and `archive` keep their names and flags (ADR-013 lists what v1.3.0 changes in three of them), and the `.ignis-swarm/active/` layout still holds `manifest.json`, `plan.md`, and `briefs/<task-id>.md`. `--replace` remains available on `write-manifest`.

### 2. Validation before any active write
The CLI resolves `--manifest` and `--plan` against the shell's current directory, not against `--cwd`, and requires both to be existing regular files. `--briefs-dir` is optional and must be an existing folder; entries whose name starts with a dot, and `Thumbs.db` and `desktop.ini` in any letter case, are skipped; every other entry must be a regular file named `<taskId>.md`.

`prepareActivePlan` validates the whole input before touching the active plan:

- the manifest must be a plain object that passes `validateManifest` (no legacy values), with `status` omitted or `prepared`, and no `archivedAt` or `archiveReason`;
- the plan text must be non-empty;
- every brief must be a plain object with a valid, unique, case-insensitively compared task ID and non-empty text.

`prepare` fills `planPath: "plan.md"`, the `briefPaths` derived from the brief files, and a fresh `createdAt`/`updatedAt`. When an active plan with a valid manifest has the same `sliceId`, it keeps that plan's `baseSha` and `branch` for the fields the new manifest leaves empty, with or without `--auto-git`; `--auto-git` then fills from git only what is still missing. `write-manifest` follows the same rule, with and without `--replace`.

### 3. Staging, archival, and activation
`prepareActivePlan` creates `.ignis-swarm/.staging-<pid>-<hex>` with mode `0o700` and writes the manifest, `plan.md`, and `briefs/` into it atomically. It then archives any existing active plan, and finally renames the staging directory to `.ignis-swarm/active`.

- A readable prior plan is archived as `superseded`; a manifest that is bad JSON or fails the schema, or a non-empty active folder with no manifest, is moved aside as `invalid`; a manifest that cannot be read makes `prepare` fail, and the prior plan stays untouched. The result reports the prior archive as `archivedPrevious`.
- If validation, staging, or staging writes fail, the staging directory is removed, the prior active plan is untouched, and nothing is archived.
- If the final rename fails after a prior plan was archived, the earlier active folder is put back in `.ignis-swarm/active` as it was (for a valid plan, with the manifest text it had before it was archived) and the error says so. If the folder cannot be moved back, the error names the archive folder. If the folder is back but its manifest could not be rewritten, the error says that the plan is in `.ignis-swarm/active` with a manifest that still reads archived, and names `set-status` as the way to reactivate it.

### 4. Where the command is used
`skills/ignis-plan` writes the three inputs in a scratch folder and runs `prepare`; it no longer sequences `init` and `write-manifest`. The `+Replan` modifier needs no special flag because `prepare` archives the previous plan on its own, and a replan of the same slice keeps its base.

## Consequences
- **Positive:** A partial or invalid active plan cannot be observed. A prior plan is archived exactly once, and `+Replan` is a single command that keeps the slice's base. The whole input is validated with the same schema used by every other workspace write.
- **Negative / Risks:** Input paths resolve against the shell's current directory rather than `--cwd`, so callers must pass absolute input paths as the skill instructs. The staging directory exists briefly under `.ignis-swarm/`; it is self-ignored and is removed on failure.

## Verification & Links
- **Code / Contracts:** `scripts/lib/workspace-state.mjs` (`prepareActivePlan`, `archiveExistingActive`), `scripts/ignis-workspace.mjs` (`cmdPrepare`, `prepareExistingPath`, `readPrepareBriefs`, `carryStoredPlanFields`)
- **Tests:** `tests/workspace-state.test.mjs`, `tests/workspace-cli.test.mjs`
- **Tracker:** AGYSWM-104, AGYSWM-112, AGYSWM-113, AGYSWM-116; see also ADR-010
