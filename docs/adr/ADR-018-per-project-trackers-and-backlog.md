---
id: ADR-018
title: "Per-Project Tracker Binding and a Local Backlog"
status: accepted
date: 2026-11-30
superseded_by: null
issues: [AGYSWM-120, AGYSWM-121, AGYSWM-123, AGYSWM-125, AGYSWM-127, AGYSWM-128]
scope: [scripts/lib/project-state.mjs, scripts/lib/backlog.mjs, scripts/ignis-project.mjs, skills/ignis-audit-docs/references/tracker-profiles.md, skills/ignis-onboarding]
---

# ADR-018: Per-Project Tracker Binding and a Local Backlog

**Refines the tracker part of ADR-004.** Moves the tracker binding from the global `onboarding.json` to each project, keeps it in machine-local state, and adds a local JSON backlog so deferred work is not lost.

## Context
v1.3.0 stored the issue trackers in `~/.ignis-broker/onboarding.json`, one binding for every repository on the machine. That works for a single project and fails for a machine with several: a GitHub repository, a GitLab group and a Linear team cannot each get their own tracker. A `ref` such as `owner/repo` is project data, not a user preference. The global wizard also asked the tracker question, which forced one answer for all projects.

Work deferred along the way had no durable home either. Findings that were not fixed and items the YAGNI and Split gates cut disappeared when the conversation ended. A local JSON backlog, or the project's own tracker, keeps them without adding a service.

## Options Considered
1. **Keep the tracker global only (rejected):** one binding for every project, so a `ref` that belongs to one repository is wrong for the next, and setup per project is impossible.
2. **Add a local SQLite tracker (rejected):** U1 dropped it. It is overkill for a short backlog, adds a storage format, and duplicates what the project's issue tracker already does.
3. **A per-project binding in machine-local state plus a local JSON backlog (chosen):** each project names its own tracker, a cloned repository cannot redirect it, and a JSON file covers projects with no tracker.

## Decision

### 1. The binding lives in machine-local state
The trackers, the backlog destination and the brief location live in `.ignis-swarm/project.json`, never in a committed file. The file is version 1, refuses unknown keys, is written atomically with mode `0600`, and refuses a symlink. `setup` is `done` or `skipped`; no file means `pending`. `trackers` is a list of `{ kind, mcpServer, ref }`, where `kind` is `github`, `gitlab`, `linear`, `itsaplan` or `other`, `mcpServer` is a string or `null` (CLI-backed GitHub or GitLab), and `ref` is a string up to 200 characters or `null`. `backlog` is `local` or `tracker`, and `tracker` requires at least one tracker.

`save` takes only `setup`, `brief`, `trackers` and `backlog`. `version`, `updatedAt` and `fingerprint` are written by the CLI and refused from input, so a caller cannot forge the bookkeeping.

### 2. A tracked or unknown state is refused
`listTrackedStateFiles` runs `git --icase-pathspecs ls-files -z -- .ignis-swarm` with `env: gitEnv()`, so `.ignis-swarm/` spelled in any letter case is found. The plan's `:(icase)` pathspec was replaced because `GIT_LITERAL_PATHSPECS=1` turns pathspec magic into a literal path and would hide tracked files; the global `--icase-pathspecs` flag makes git fail in that case, so the result is null and the state is refused. It returns the entries even when the output buffer overflows. It returns an empty list when the root has no `.git` entry, and `null` only when git failed and printed nothing.

If any file under `.ignis-swarm/` is tracked, or the tracked state is unknown (`null`), `trackerSource` is `refused`: no trackers are used, the backlog destination is `local`, and no brief pointer is shown. A cloned git repository therefore cannot plant a `project.json` or a `project-brief.md` and point the agent at someone else's tracker. A failed git command fails closed instead of quietly trusting the file. `status` asks git before it reads `project.json`, so a tracked file that is malformed is refused too (AGYSWM-195).

### 3. Project state commands refuse in that state
Every command that writes project state, plus `backlog list`, refuses when the tracked state is non-empty or unknown: `write-brief`, `mark-fresh`, `save`, `skip`, `backlog add`, `backlog list` and `backlog close`. A clone cannot get its committed state rewritten, untrusted tracked backlog items are never read, and a git failure never turns into a write or a read.

### 4. Back-compat with the global binding
A project without setup (`pending`) or with setup `skipped` keeps using the global `onboarding.json` `trackers`, as in v1.3.0. Those entries apply as `{ kind, mcpServer, ref: null }`; when they are empty the source is `none`. A project with setup `done` uses only its own binding, even when that binding is empty, so an empty project list does not fall back to the global one.

`onboarding --get` still prints the global trackers, and a save without `trackers` keeps the stored list, so a v1.3.0 `onboarding.json` keeps working. The global tracker schema is unchanged. The wizard no longer asks the tracker question.

### 5. The backlog destination
The destination is `local` (the default) or the project's first tracker (`trackers[0]`). External issues are created only after the user confirms one batch that names the tracker kind and `ref`, because the issues may be public.

The local backlog is `.ignis-swarm/backlog.json`, version 1, with `nextId` and `items`. An item has `id` (`B-<n>`), `title` (1-200 characters, no line breaks or control characters), `notes` (up to 4,000 characters), `source` (`plan`, `review`, `swarm` or `user`), `status` (`open`, `done`, `dropped` or `moved`; `moved` requires `ref`), `createdAt`, `updatedAt`, `closedAt` and `ref`. Ids are never reused. A file that does not parse or validate is never overwritten: the command fails and names the file.

`backlog add`, `backlog list` (open by default, or a status or all) and `backlog close <id> --reason done|dropped|moved [--ref <text>]` are the CLI surface. `/plan` Step 1 lists open items, and the YAGNI and Split gates send kept items to the backlog. Items a worker reports use `--source swarm`; unfixed Phase 4 findings are recorded once with `--source review`.

### 6. External issues and failure
A backlog item whose destination is a tracker is proposed to the user as one batch naming the tracker kind and `ref`; the issue is created only after that confirmation. When the tracker call fails, the item goes to the local backlog and the agent says so. Moving local items to a tracker later stays manual: create the issue, then close the local item as `moved` with its reference.

### 7. Only the coordinator writes the backlog
The coordinator writes the backlog from the main checkout. A `/swarm` worker reports a follow-up on the board and never writes `.ignis-swarm/backlog.json` itself, because a worktree's `.ignis-swarm/` is deleted with the worktree.

### 8. The global wizard and GitLab
The global wizard drops the tracker question and renumbers to Q1-Q5 plus the conditional Batch 2 Q6-Q7, covering the MCP broker, Memtrace, blind review routing, the plan tier and Phase 0 plan review. It ends by checking the project setup status and offering `ignis-project-setup` when setup is pending. The renumbering also shifts older references: ADR-006 decision 7's "Batch 1 Q4" is now Q3. ADR-006 itself is not edited.

GitLab becomes a project tracker kind next to GitHub, Linear, ItsAPlan and other: the `glab` CLI when `mcpServer` is `null`, or a GitLab MCP server otherwise. `skills/ignis-audit-docs/references/tracker-profiles.md` has a `gitlab` column. The legacy global list keeps its existing kinds.

## Consequences
- **Positive:** each project binds its own tracker and backlog, a cloned repository cannot redirect the binding, and deferred work has a durable local home with no new dependency. Projects without setup keep the v1.3.0 behavior.
- **Negative / Risks:** the binding is machine-local, so a teammate or a fresh clone starts `pending`; a committed shared brief shortens that path, but the teammate still chooses the tracker. The local backlog is not shared and is lost with the checkout. External issues need a confirmation round, and a tracker outage delays them until they fall back locally. In a folder without a `.git` entry (for example an unpacked archive), `.ignis-swarm/project.json` is trusted, so its trackers apply; the external-issue confirmation that names the tracker kind and `ref` is the safeguard. Only the coordinator can persist follow-ups from `/swarm`. Unknown tracked state refuses trackers until git works again.

## Verification & Links
- **Code / Contracts:** `scripts/lib/project-state.mjs` (schema, `listTrackedStateFiles`, `resolveProjectTrackers`, `writeProjectState`), `scripts/lib/backlog.mjs` (schema, add, list, close), `scripts/ignis-project.mjs` (`status`, `save`, `skip`, `backlog add`, `backlog list`, `backlog close`), `skills/ignis-audit-docs/references/tracker-profiles.md` (tracker columns, backlog row, confirmation rule), `skills/ignis-onboarding/SKILL.md` (Q1-Q5 + Q6-Q7, project setup offer)
- **Tests:** `tests/project-state.test.mjs`, `tests/backlog.test.mjs`, `tests/project-cli.test.mjs`, `tests/tracker-docs.test.mjs`, `tests/project-setup-docs.test.mjs`, `tests/onboarding-cli.test.mjs`
- **Tracker:** AGYSWM-120; issues AGYSWM-121, AGYSWM-123, AGYSWM-125, AGYSWM-127 and AGYSWM-128
