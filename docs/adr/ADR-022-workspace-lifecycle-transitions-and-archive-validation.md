---
id: ADR-022
title: "Workspace Lifecycle Transitions and Archive Reason Validation"
status: accepted
date: 2026-12-10
superseded_by: null
issues: [AGYSWM-85, AGYSWM-117, AGYSWM-107]
scope: [scripts/lib/workspace-state.mjs, scripts/ignis-workspace.mjs]
---

# ADR-022: Workspace Lifecycle Transitions and Archive Reason Validation

**Refines ADR-013 and ADR-015.** Restricts `updateActiveStatus` to an explicit transition table, strips archive metadata on reactivation, cleans up an empty `.ignis-swarm/archive` directory after a failed `prepare` restore, validates `archive --reason` before mutating active state, and strips leading UTF-8 BOMs when loading manifests.

## Context
- `updateActiveStatus` (`scripts/lib/workspace-state.mjs`) previously accepted any `UPDATABLE_STATUSES` target (`prepared` or `in_progress`) regardless of the current manifest status, allowing no-op transitions (`prepared -> prepared`, `in_progress -> in_progress`) and backward transitions (`in_progress -> prepared`), and leaving stale `archivedAt`/`archiveReason` fields on reactivated manifests.
- `prepareActivePlan` (ADR-015) creates `.ignis-swarm/archive` when archiving a prior plan; if the subsequent activation rename fails and the prior plan is restored, an otherwise empty `.ignis-swarm/archive` folder was left behind.
- `archiveActivePlan` accepted unvalidated `reason` strings (including empty, whitespace-only, overlong, or control-character strings) and only rejected invalid manifests after touching the workspace state.
- Manifests edited or created by Windows tools with a leading UTF-8 BOM (`\uFEFF`) failed `JSON.parse` in `loadManifestFile`.

## Options Considered
1. **Allow any target in `UPDATABLE_STATUSES` and keep `archive --reason` unchecked (rejected):** Permits backward and no-op status writes, leaves stale archive metadata on reactivated plans, and lets control characters or empty strings enter `manifest.json`.
2. **Enforce a strict forward-only transition `prepared -> in_progress` with no recovery edges (rejected):** Breaks ADR-015's documented recovery path (`set-status prepared` / `set-status in_progress` when a failed `prepare` restore leaves a manifest reading `archived`) and ADR-013's continuation of legacy `completed` manifests.
3. **Explicit transition map with recovery/legacy edges, upfront reason validation, empty-archive cleanup, and BOM stripping (chosen):** Preserves ADR-013 and ADR-015 recovery semantics while preventing invalid state transitions, malformed archive reasons, leftover empty directories, and BOM parse failures.

## Decision

### 1. Explicit status transitions and metadata cleanup
`updateActiveStatus` enforces `ALLOWED_STATUS_TRANSITIONS`:
- `prepared -> in_progress` (normal slice start)
- `archived -> prepared | in_progress` (ADR-015 failed-`prepare` restore recovery)
- `completed -> in_progress` (ADR-013 legacy v1.2.0 manifest continuation)

All other pairs — including no-op (`prepared -> prepared`, `in_progress -> in_progress`) and backward (`in_progress -> prepared`) transitions — throw `invalid status transition: <from> -> <to>`. When a transition succeeds, `updateActiveStatus` strips `archivedAt` and `archiveReason` from the manifest before validating and writing it atomically.

### 2. Best-effort empty archive cleanup on `prepare` rollback
In `prepareActivePlan`, after a failed activation rename restores `archivedPrevious.archiveDir` back to `.ignis-swarm/active`, the restore path calls `fs.rmdirSync(path.join(stateDir, ARCHIVE_DIR))` inside a best-effort `try/catch`. If `.ignis-swarm/archive` was only created for that rolled-back attempt, it is removed; if older archives exist inside it, `rmdirSync` fails harmlessly and leaves them intact.

### 3. Upfront `archive --reason` validation
`archiveActivePlan` validates `reason` through `validateArchiveReason` before inspecting or mutating `.ignis-swarm/active/`:
- must be a `string`;
- must not contain ASCII control characters (`CONTROL_CHARS_RE`);
- trimmed length must be `1..160` characters.

The trimmed string is persisted as `archiveReason` in the archived manifest.

### 4. UTF-8 BOM tolerance on manifest load
`loadManifestFile` passes file text through `stripBom` (`scripts/lib/common.mjs`) before `JSON.parse`, so UTF-8 BOM-prefixed `manifest.json` files read cleanly across platforms without altering write output.

## Consequences
- **Positive:** Active plan lifecycles cannot regress or repeat no-op status writes; reactivated manifests never retain stale `archivedAt`/`archiveReason` fields; invalid `--reason` arguments fail fast without touching `.ignis-swarm/active/`; failed first-time `prepare` attempts leave no empty archive directory; and Windows BOM-prefixed manifests parse reliably.
- **Negative / Risks:** Callers that previously issued idempotent `set-status in_progress` or reset `in_progress -> prepared` now receive an explicit transition error and must archive or replan with `prepare` instead.

## Verification & Links
- **Code / Contracts:** `scripts/lib/workspace-state.mjs` (`ALLOWED_STATUS_TRANSITIONS`, `updateActiveStatus`, `prepareActivePlan`, `validateArchiveReason`, `archiveActivePlan`, `loadManifestFile`), `scripts/ignis-workspace.mjs`
- **Tests:** `tests/workspace-state.test.mjs`, `tests/workspace-cli.test.mjs`
- **Tracker:** AGYSWM-85, AGYSWM-117, AGYSWM-107; see also ADR-013 and ADR-015
