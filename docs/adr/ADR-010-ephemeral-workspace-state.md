---
id: ADR-010
title: "Ephemeral Self-Ignored Workspace State (.ignis-swarm/)"
status: accepted
date: 2026-11-28
superseded_by: null
issues: [AGYSWM-72]
scope: [scripts/lib/workspace-state.mjs, scripts/ignis-workspace.mjs, hooks/session-start.mjs]
---

# ADR-010: Ephemeral Self-Ignored Workspace State (`.ignis-swarm/`)

**Refined by ADR-013 and ADR-015.** ADR-013 removes `Mixed`, `Deep Review`, the `completed` status, `handoffPath`, and the `handoff.md` file while keeping v1.2.0 manifests readable. ADR-015 adds `prepare`, which creates the active plan atomically. Where this ADR differs from those, the later ADR wins.

## Context
Long-running `/plan` and `/swarm` sessions previously kept active plans, worker briefs, and handoff context only in chat history or ad-hoc temporary files. After `/compact` or across sessions, agents lost track of the active slice, base SHA, and pre-baked briefs. Storing active state in tracked files pollutes diffs and `git status`, while writing into `.gitignore` or `.git/info/exclude` mutates user-managed repository configuration.

## Options Considered
1. **Store active plans in tracked `docs/` files:** survives compaction, but pollutes `git status`, `collectChanges()`, and commits with transient task briefs.
2. **Store active plans in `~/.ignis-broker/` only:** keeps the repo clean, but makes active plans hard to inspect alongside the repository and breaks intuitive per-checkout isolation.
3. **Self-ignored `.ignis-swarm/` directory at workspace root (chosen):** colocates ephemeral plans and briefs with the checkout, never touches tracked `.gitignore` or `.git/info/exclude`, and remains invisible to git.

## Decision

### 1. Self-ignored directory via atomic `.ignis-swarm/.gitignore`
`ensureWorkspaceStateDir(cwd)` in `scripts/lib/workspace-state.mjs` creates `.ignis-swarm/`, `.ignis-swarm/active/`, and `.ignis-swarm/active/briefs/` (mode `0o700`) and atomically writes `.ignis-swarm/.gitignore` containing `*\n` via `writePrivateFileAtomic`. Because git honors `.gitignore` inside untracked directories, `.ignis-swarm/` ignores itself completely without modifying the repository's tracked `.gitignore` or `.git/info/exclude`. Both `git status` and `collectChanges()` (in `scripts/lib/git-changes.mjs`) see zero bytes of working-tree diff from workspace state.

### 2. Pure-FS zero-spawn `resolveWorkspaceRoot(cwd)`
`resolveWorkspaceRoot(cwd)` walks upward from `path.resolve(cwd)` (or its parent directory if `cwd` is a file) using only `fs.existsSync` and `fs.statSync` — spawning no `git` subprocess. It detects either a `.git` directory (standard checkout) or a `.git` file (linked worktree or submodule). The upward walk stops strictly before `os.homedir()` (compared case-insensitively on `win32`) and filesystem/UNC roots (`parent === current`), falling back to `path.resolve(cwd)` when no repository root is found.

### 3. Symlink containment, schema validation, superseding, and archival
- **Symlink containment:** Every directory and file touchpoint (`.ignis-swarm`, `.gitignore`, `active`, `archive`, `briefs`, `manifest.json`, and every segment walked by `readActiveFile`) is checked with `fs.lstatSync` (rejecting symlinks and wrong file types) plus `fs.realpathSync.native` containment against its expected parent directory (case-folded on `win32`).
- **Strict manifest schema (`validateManifest`):** Enforces `version: 1`, `sliceId` matching `/^[a-z0-9][a-z0-9._-]{0,63}$/` (disallowing trailing `.` and Windows reserved device names such as `con`, `prn`, `aux`, `nul`, `com1`–`com9`, `lpt1`–`lpt9`), validated enums (`goalArchetype`, `modifiers`, `executionMode`, `status`, `planReviewVerdict`), `baseSha` (`null`, `'unborn'`, or 7–40 hex chars), and POSIX relative paths without backslashes, colons, control chars, or `..` segments (`briefPaths` entries must start with `briefs/`).
- **Explicit superseding (`--replace`):** `writeActiveManifest` refuses to overwrite a different active `sliceId` unless `replace: true` (`--replace` in `scripts/ignis-workspace.mjs`) is passed, in which case the prior active plan is archived with `reason: "superseded"` before writing the new manifest. Updating the same `sliceId` preserves `createdAt`.
- **UTC-stamped archival:** `archiveActivePlan` moves `.ignis-swarm/active` to `.ignis-swarm/archive/<YYYYMMDDTHHMMSSZ>-<sliceId>` (appending `-1`, `-2`, ... on collision) using `renameWithRetry` **before** mutating and atomically writing the archived `manifest.json` (`status: "archived"`, `archiveReason`, `archivedAt`, `updatedAt`). If the rename fails, the active manifest remains untouched.

### 4. Prompt-injection-safe `SessionStart` hint
`hooks/session-start.mjs` calls `readActiveManifest(cwd)` (pure-FS, zero subprocesses) for interactive main sessions. When `status` is `prepared` or `in_progress`, it emits a single-line hint:
`[ignis-swarm][Active Plan] <sliceId> (goal=<goalArchetype>, mode=<executionMode>, status=<status>, base=<shortBase>). Read .ignis-swarm/active/manifest.json to resume or execute.`
Only schema-validated identifiers, enums, and a 7-char hex SHA (or `unborn`/`none`) are interpolated — **never** free-text fields such as `manifest.title` or `branch`. Any read, symlink, or schema validation failure emits the static message `[ignis-swarm][Active Plan Alert] .ignis-swarm/active/manifest.json is invalid or unreadable.` without echoing untrusted file contents.

> **Refined in v1.3.0.** The hint now shows the plan's age and tells the agent to ask before resuming; both the hint and the alert give the recovery `archive` command. Current texts from `hooks/session-start.mjs`:
>
> - Active plan: `[ignis-swarm][Active Plan] <sliceId> (goal=<goalArchetype>, mode=<executionMode>, status=<status>, base=<shortBase>, age=<N>d). Tell the user this plan exists and ask whether to resume it before acting on it. To resume, read .ignis-swarm/active/manifest.json. To abandon it, run in this workspace: node "<plugin-root>/scripts/ignis-workspace.mjs" archive --reason abandoned`
>   The `, age=<N>d` part is left out when `updatedAt` is missing, does not parse, or lies in the future.
> - Invalid or unreadable: `[ignis-swarm][Active Plan Alert] .ignis-swarm/active/manifest.json is invalid or unreadable. Tell the user. To move it aside, run in this workspace: node "<plugin-root>/scripts/ignis-workspace.mjs" archive`
>
> **Refined after v2.0.0.** In a session that starts in a subfolder, the paths of these texts, and those of the notices about `project-brief.md`, `project.json` and `backlog.json`, start at that folder: `../../.ignis-swarm/active/manifest.json`.

### 5. Git worktree isolation caveat
Because `.ignis-swarm/` is untracked and local to a checkout, git worktrees do not share `.ignis-swarm/active/`. In `/swarm` or worktree-based workflows, the Coordinator must post the full pre-baked brief text verbatim into each worker's board dispatch rather than passing only a relative file path, and archival at slice completion must target the main checkout explicitly via `--cwd <main-checkout>`.

### 6. Ephemeral-only boundary
`.ignis-swarm/` holds strictly transient execution artifacts (`manifest.json`, `plan.md`, `handoff.md`, `briefs/`). It never replaces committed decision records (`docs/adr/`, `docs/bdr/`), playbooks (`docs/playbooks/`), or repository rules (`AGENTS.md`).

> **Refined by ADR-013 (v1.3.0).** `handoff.md` is no longer written, so it is not part of this list in v1.3.0.

## Consequences
- **Positive:** Active plans and pre-baked briefs survive `/compact` and session restarts with zero git noise, zero `SessionStart` subprocess overhead, strong symlink/path-traversal containment, and prompt-injection-safe startup notices.
- **Negative / Risks:** Worktree workers cannot read `.ignis-swarm/active/briefs/*` directly from the main checkout; archival must pass `--cwd` if invoked from a worktree. Because `.ignis-swarm/` is ignored, deleting a checkout also removes its archived plans unless already captured in committed ADRs/BDRs or a tracker.

## Verification & Links
- **Code / Contracts:** `scripts/lib/workspace-state.mjs` (`resolveWorkspaceRoot`, `ensureWorkspaceStateDir`, `validateManifest`, `readActiveManifest`, `writeActiveManifest`, `prepareActivePlan`, `updateActiveStatus`, `readActiveFile`, `archiveActivePlan`), `scripts/ignis-workspace.mjs`, `hooks/session-start.mjs` (`findActivePlanHint`)
- **Tests:** `tests/workspace-state.test.mjs`, `tests/session-start.test.mjs`
- **Tracker:** AGYSWM-72

## Refined in v1.2.1
- **`replace` always archives:** `writeActiveManifest(..., { replace: true })` archives the prior active plan with `reason: "superseded"` even when the new manifest reuses the same `sliceId`, and the CLI reports it through `archivedPrevious`.
- **Invalid manifests no longer block:** `archive` and `--replace` move a bad-JSON or schema-invalid active plan to `.ignis-swarm/archive/<stamp>-invalid`. A plain rewrite is refused with a message naming `node <plugin-root>/scripts/ignis-workspace.mjs archive` and `--replace` as the recovery commands.
- **Missing plans are reported:** when nothing was archived, `archive` exits 1 and prints the resolved root; `--allow-missing` turns that into exit 0 with the same message, and `--json` returns `{ archived: false, root }`.
- **Stable stored base:** `write-manifest --auto-git` keeps the stored `baseSha` and `branch` of the same `sliceId` when the input omits them, so rewriting a manifest does not move the slice's review diff base. Since v1.3.0 the same rule covers `prepare` and every `write-manifest` (with or without `--replace`), with or without `--auto-git` (see ADR-015).
- **Help succeeds:** `--help` and `-h` print the usage and exit 0 with or without a command; a missing command without a help flag still exits 2.
