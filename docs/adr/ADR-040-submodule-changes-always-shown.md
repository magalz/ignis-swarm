---
id: ADR-040
title: "Submodule Changes Are Always Shown to Reviewers"
status: accepted
date: 2026-12-22
superseded_by: null
issues: [AGYSWM-227, AGYSWM-238]
scope: [scripts/lib/git-changes.mjs, scripts/workers/worktree.mjs, scripts/run-acceptance-review.mjs]
---

# ADR-040: Submodule Changes Are Always Shown

**Refines ADR-005, ADR-020 and ADR-021.**

## Context
`ignore` in `.gitmodules`, `submodule.<name>.ignore` and `diff.ignoreSubmodules` could remove a submodule change from what a review sees. The repository under review writes `.gitmodules`.

## Decision
- The flag on the command line wins over those settings, so they no longer decide what a review sees. `ignore = none` is overridden too.
- Diffs use `--ignore-submodules=untracked`: a moved submodule and a changed tracked file show. A file that is only untracked inside a submodule does not, or build output would count as a change.
  - This covers `collectChanges` (stop gate, blind and acceptance review), the worker diff with its file list and summary, and the acceptance runner's list of changed paths.
- Diffs use `--submodule=short`, so their form does not depend on the user's config.
- The status that compares the working tree before and after a review uses `--ignore-submodules=none` and `status.showUntrackedFiles=all`: it must notice an untracked file in a submodule.

## Consequences
- With `ignore = all`, git now looks into each submodule. With 40 submodules a collection took 1.0 s instead of 0.17 s (git 2.54, Windows).
- When git fails in one submodule, for example because its git folder is missing, or when it takes longer than its time limit, no diff is collected at all. Repositories with `ignore = all` did not reach these cases before.
  - The reviewers report the error.
  - The stop gate writes it to stderr and lets the turn end without a scan (ADR-006). It gives git 2.5 s: 120 small submodules passed and 160 did not (git 2.54, Windows). ADR-047 keeps it that way.
- A changed submodule shows as `-dirty`, without its lines (AGYSWM-237).
- A submodule inside a submodule can still hide a change (AGYSWM-237).
- The snapshot does not notice a second change in a submodule that was already dirty (AGYSWM-237).
- A worker's apply does not touch a submodule: its change stays out of the patch, and the answers of `check` and `apply` name it in `submodulesNotApplied`. This holds too when files take the place of a submodule or a submodule takes the place of files: nothing at that path is applied. A file that the worker moved to such a path is removed from its old place by the apply; its content stays in the worktree of the worker. Where git ignores letter case (`core.ignoreCase`), so does this rule. A submodule that the user added after the worker started is not known to the worker's base: files that the worker made at that path are written into it, and at most `baseDrifted` hints at it (AGYSWM-238).
- Other ways to keep lines out of a diff are the subject of ADR-050.

## Verification & Links
- **Code / Contracts:** `scripts/lib/git-changes.mjs` (`DIFF_FLAGS`, `collectChanges`), `scripts/workers/worktree.mjs`, `scripts/run-acceptance-review.mjs` (`snapshotWorkingTree`)
- **Tests:** `tests/git-changes.test.mjs`, `tests/workers-worktree.test.mjs`, `tests/acceptance-review-runner.test.mjs`
- **Tracker:** AGYSWM-227, AGYSWM-238; follow-up AGYSWM-237
