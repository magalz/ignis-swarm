---
id: ADR-017
title: "Project Brief in Native Rules, Deterministic Freshness and a Four-Step Closure"
status: accepted
date: 2026-11-30
superseded_by: null
issues: [AGYSWM-120, AGYSWM-121, AGYSWM-122, AGYSWM-124, AGYSWM-126, AGYSWM-127, AGYSWM-129]
scope: [scripts/lib/project-brief.mjs, scripts/lib/project-detect.mjs, scripts/ignis-project.mjs, hooks/session-start.mjs, skills/ignis-project-setup, skills/ignis-plan/references/mode-adaptation.md]
---

# ADR-017: Project Brief in Native Rules, Deterministic Freshness and a Four-Step Closure

**Refines ADR-010 and ADR-016.** Keeps ADR-010 §4's rule that a hook injects no free text, and adds a brief refresh to ADR-016's closure. The brief lives where Antigravity loads rules natively, freshness is a SHA-256 fingerprint, and every execution mode closes in the same four steps.

## Context
A session starts in a project with no cheap way to learn its commands, conventions, fragile areas and delivery path. The agent spends tool calls rediscovering them, or guesses. `onboarding.json` records user preferences, not project facts, and one machine hosts several repositories with different answers.

The brief also has to stay true. A document that a session reads but nobody refreshes silently describes a repository that no longer exists. ADR-016 closed a slice in three steps and had no place for a brief. ADR-010 §4 already forbids `SessionStart` from injecting free text: it may print validated identifiers, counts and fixed sentences, never file contents.

## Options Considered
1. **Let the `SessionStart` hook inject the brief text (rejected):** the brief would arrive as free text in the system message. A cloned or edited brief would become instructions the user never approved, which breaks ADR-010 §4 and adds a prompt-injection surface.
2. **Put the brief in `AGENTS.md` (rejected):** `AGENTS.md` is a shared, user-owned file. The plugin would rewrite or merge a document users maintain, and a second writer invites conflicts.
3. **Generate a codebase summary as the brief (rejected):** D2 rejected it. The ETH study "Evaluating AGENTS.md" found that generated context files lowered task success and raised cost. A summary also goes stale with every refactor and consumes the rule budget.
4. **A project rule at `.agents/rules/ignis-project.md` with `trigger: always_on` (chosen):** Antigravity loads `.agents/rules/*.md` in the App, CLI and IDE, so the host injects the brief and the plugin never does. Once committed, the rule reaches `/swarm` worktrees and appears in pull requests.

## Decision

### 1. Two brief locations
The default is `shared`: the committed file `.agents/rules/ignis-project.md`. It is the repository's brief, it is reviewed like any other change, and `/learn` writes to the same location. Setup offers to commit it, only on the user's yes; until it is committed, worktrees do not have it, blind reviews see it as an untracked file, and `/swarm` Phase 1 warns when `status --json` reports it untracked.

The alternative is `local`: `.ignis-swarm/project-brief.md`, for a repository the user does not want to commit to. It is machine-local and git-ignored. Because `SessionStart` points the agent at it, local mode requires a git repository: the pointer is shown only when the workspace has a `.git` entry and git confirms that nothing under `.ignis-swarm/` is tracked. The chosen location is stored in `.ignis-swarm/project.json`.

### 2. Why native rules
Antigravity loads `.agents/rules/*.md` with `trigger: always_on` in the App, CLI and IDE. The brief therefore reaches every surface without a hook, a slash command or a copy per surface. A committed brief travels with the branch, which is what makes it visible to `/swarm` workers. The plugin only writes and validates the file; the host decides when to load it.

### 3. Content limits
The brief holds only facts an agent cannot cheaply discover: purpose, commands, non-obvious layout, conventions, constraints and delivery. Each fact is read from a file or confirmed by the user. It is never a generated codebase summary and never a secret value.

- **Size:** at most 8,192 bytes (8 KB), below the 24 KB rules cap, so the rule stays cheap to load.
- **Frontmatter:** the file starts with YAML frontmatter holding only `trigger` and `description`. `trigger` must be exactly `always_on`; `description` must be non-empty.
- **YAML-safe values:** an unquoted value that starts with one of `` " ' # [ ] { } & * ! | > % @ ` `` is refused; so is one containing `: ` or ` #`, or ending with `:`, because a strict rules loader could otherwise drop the brief. The template was amended after review for exactly this: its description no longer contains a second `: `. A quoted `always_on` is also refused, which is stricter than YAML and matches the brief.
- **Secret-pattern guard:** the validator refuses a line matching a private-key or certificate header, an AWS key, a GitHub token (`ghp_` or `github_pat_`), a GitLab token (`glpat-`), a Slack token (`xox[abprs]-`) or an OpenAI-style key (`sk-`). The patterns are a guard, not a guarantee; the setup skill also forbids copying values from `.env` or config files, and names a variable instead of its value.

### 4. Fingerprint staleness
Setup records SHA-256 hashes of key files in `.ignis-swarm/project.json` under `fingerprint.files`: manifests, lockfiles, CI files and tool-version files, at the root and in first-level package directories. Recorded paths are POSIX relative paths, at most three segments, with no `..`, no leading `/` and no control characters; every segment is checked against symlinks and junctions before a file is read.

`compareFingerprint` re-hashes the recorded files and lists key files that are new, with pure file reads and no spawn. It reports `changed`, `added` and `removed` counts. A recorded path that is no longer a regular file under a real directory, including one replaced by a symlink or junction, counts as removed and is never read. Detection reports languages from `git ls-files`, package managers from lockfiles, key files, CI files, `package.json` script names, the origin remote's host and kind, and whether the repository is empty.

### 5. A four-step closure
ADR-016's order becomes four steps in every mode:

1. write the ADR/BDR files the plan flagged and add them to `INDEX.md`;
2. refresh the project brief when the project has one;
3. run `ignis-review` scaled to the change;
4. archive the plan.

The Solo fast path has no active plan and closes in three steps: the ADR/BDR files, the brief refresh and the review.

The brief step reads `ignis-project.mjs status --json` first. It is skipped when the command fails, when `brief` is null, when `brief.location` is null, or when `brief.exists` is false. When the slice changed what the brief states, the agent edits a copy of the file at `brief.path` and saves it with `write-brief`; otherwise, when `stale` reports any change, it runs `mark-fresh`. Editing a copy means a refused brief writes nothing.

### 6. `/swarm` runs the same closure
`/swarm` refreshes the brief at the end of Phase 3, before its Phase 4 review, so every mode runs the closure in the same order. Phase 1 warns when the shared brief is untracked.

In local brief mode, `/swarm` workers do not see the brief, because worktrees have no `.ignis-swarm/` (ADR-010 §5). The coordinator copies the facts a worker needs into that worker's brief; it never tells the worker to read the local file.

### 7. `SessionStart` notices
The new notices keep ADR-010 §4: interactive main sessions only, fixed text, counts and the absolute CLI path, never project-file text. In a subfolder session their `.ignis-swarm/` paths start at that folder (ADR-010 §4).

- **Project setup:** *(ADR-075: offered after the user's request.)* offered only when global onboarding is completed or skipped and `.ignis-swarm/project.json` is missing. While onboarding is pending, only the onboarding notice appears.
- **Stale brief:** `<n> key files changed since the brief was last checked`, with the count and the `status --json` command. File names are not printed.
- **Local brief pointer:** `Read .ignis-swarm/project-brief.md before planning or editing.` shown only after the workspace has a `.git` entry and git confirms that nothing under `.ignis-swarm/` is tracked.
- **Tracked state:** if git tracks any file under `.ignis-swarm/`, a static alert says the project state is ignored. If git fails inside a git repository, the tracked state is unknown: there is no brief pointer, and trackers are refused.
- **Backlog:** the open local count, printed only when it is above zero.
- **Invalid files:** a `project.json` or `backlog.json` that does not validate produces a static alert naming the file and never echoes its content.
- **Workspace root:** added to a notice as `--cwd "<root>"` only when the root contains no double quote or control character. Otherwise the command omits `--cwd`.

### 8. Implementation notes
The implementation is authoritative where the phase plan and this record differ. `detect` also reports `git`, and it treats a repository with no tracked files as empty; the key-file list includes `bun.lock`, `settings.gradle` and `settings.gradle.kts`; the brief validator strips a leading UTF-8 BOM; and the stale count is the sum of `changed`, `added` and `removed`.

## Consequences
- **Positive:** the brief loads natively on every Antigravity surface without hook injection, a committed brief reaches `/swarm` workers, freshness is deterministic and cheap, and every mode closes in the same order. The local location serves repositories the user will not commit to.
- **Negative / Risks:** a committed brief is visible in pull requests and history, which is intended but must not hold secrets. A local brief needs git, is invisible to `/swarm` workers, and is lost with the checkout. The fingerprint covers the listed key files only, not source code, conventions or user intent. The secret patterns are a guard, not a guarantee. A key file that can be stat-ed but not read makes the fingerprint comparison fail, and `SessionStart` then shows the static invalid alert. The stale notice gives a count, not names, until the agent runs `status`.

## Verification & Links
- **Code / Contracts:** `scripts/lib/project-brief.mjs` (locations, 8 KB limit, frontmatter and secret validation, atomic write), `scripts/lib/project-detect.mjs` (key files, `computeFingerprint`, `compareFingerprint`, `detectProject`), `scripts/ignis-project.mjs` (`status`, `write-brief`, `mark-fresh`), `hooks/session-start.mjs` (`buildProjectNotices`), `skills/ignis-project-setup/SKILL.md`, `skills/ignis-plan/references/mode-adaptation.md` (four-step closure and the Solo fast path)
- **Tests:** `tests/project-cli.test.mjs`, `tests/project-detect.test.mjs`, `tests/session-start.test.mjs`, `tests/project-setup-docs.test.mjs`, `tests/doc-contracts.test.mjs`
- **Tracker:** AGYSWM-120; issues AGYSWM-121, AGYSWM-122, AGYSWM-124, AGYSWM-126, AGYSWM-127 and AGYSWM-129
