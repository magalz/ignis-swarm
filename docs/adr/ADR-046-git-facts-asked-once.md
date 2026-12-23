---
id: ADR-046
title: "Git Is Asked Once for Facts That Are Needed Together"
status: accepted
date: 2026-12-23
superseded_by: null
issues: [AGYSWM-217, AGYSWM-218]
scope: [scripts/lib/git-changes.mjs, hooks/stop-gate.mjs, scripts/ignis-workspace.mjs, scripts/workers/worktree.mjs, scripts/run-blind-review.mjs, scripts/run-acceptance-review.mjs, tests/helpers.mjs]
---

# ADR-046: Git Is Asked Once for Facts That Are Needed Together

## Context
One full run of the test suite started 5,766 git processes on Windows, about 1,800 of them only to read the top folder, the index path or HEAD. Each process also costs a console host and a virus scan. The stop gate and the reviews ask for the same facts in normal use.

## Decision
- **One call for one moment:** the top folder or the index path and HEAD come from one `git rev-parse`. HEAD is the last line; everything before it is the path. Exit 1 with a path means that HEAD does not lead to a commit, which counts as "no commit yet", as before. A review still asks for HEAD more than once: with the top folder, with the index path, and in a snapshot of the acceptance review also by itself.
- **No cache between moments:** the acceptance review reads HEAD and the changes before and after each reviewer, with separate calls, because it must notice a change. The blind review reads them once, before the reviewer, and records that HEAD.
- **The review gate** keeps its own calls: the top folder of each folder, then HEAD in each top folder.
- **The stop gate** asks `merge-base` for the upstream directly and goes on to `origin/HEAD` when git does not know the upstream or does not answer in time.
- **Test repositories:** `initGitRepo` runs git for the first repository with given files, and copies its `.git` folder for the next ones in the same process.

## Rejected
- A cache of git facts in the process: the acceptance review could miss a commit.
- One call for the review gate too: it saves one process, and a commit between two folders of one repository could let an old review pass.

## Consequences
- When reading HEAD takes too long in a review, the reason is a timeout of the shared call.
- When `core.worktree` of one repository points to the folder of another one, a review and a new worker read HEAD of the first. The review gate compares with the second and refuses the record.
- Within one test process, repositories with the same files have the same commit ID. A test that runs `git diff-index`, `git diff-files` or `git apply --index` on a copy needs `git update-index -q --refresh` first.

## Verification & Links
- **Code / Contracts:** `scripts/lib/git-changes.mjs` (`gitToplevelAndHead`, `collectChanges`), `hooks/stop-gate.mjs` (`resolveBase`), `scripts/ignis-workspace.mjs` (`probeGit`), `scripts/broker/review-state.mjs` (`reviewGateDecision`), `tests/helpers.mjs` (`initGitRepo`)
- **Tests:** `tests/git-changes.test.mjs`, `tests/stop-gate.test.mjs`, `tests/review-state.test.mjs`, `tests/workspace-cli.test.mjs`, `tests/blind-review-runner.test.mjs`, `tests/acceptance-review-runner.test.mjs`, `tests/workers-worktree.test.mjs`, `tests/helpers.test.mjs`
- **Tracker:** AGYSWM-217, AGYSWM-218
