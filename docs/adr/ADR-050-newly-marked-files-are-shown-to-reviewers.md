---
id: ADR-050
title: "A Change Cannot Keep Its Own Lines Out of the Review"
status: accepted
date: 2026-12-23
superseded_by: null
issues: [AGYSWM-241]
scope: [scripts/lib/git-changes.mjs, scripts/run-blind-review.mjs, scripts/run-acceptance-review.mjs, agents/blind-edge-hunter.md]
---

# ADR-050: A Change Cannot Keep Its Own Lines Out of the Review

**Refines ADR-005, ADR-040 and ADR-047.**

## Context
The change under review writes `.gitattributes`. A line such as `*.js -diff` made git print `Binary files ... differ` in place of the changed lines, so both reviewers and the stop gate passed code they had not seen. A new folder that is a git repository of its own, or a linked worktree, was left out without a word.

## Options Considered
1. **`--text` for the whole diff (rejected):** the bytes of real binary files fill the diff.
2. **Ignore all attributes (rejected):** a project marks lock files and generated files on purpose, and those marks were reviewed when they were added.
3. **Override only the marks that the base does not have (chosen).**

## Decision
- **The base decides.** `collectChanges` lets git classify the files twice, with the current attributes and with those of the base (`--attr-source`). A file that is binary only with the current ones is newly marked, and its lines are shown.
- **The current name counts.** A file that is renamed from a marked name to an unmarked one is shown.
- **`--text` is used only for the newly marked files.** When one of them is renamed, the whole diff is read once with `--text`, so that git pairs the renames as in the first diff. A text replaces only the entry that names the same files with the same mode, rename and index lines. When git gives no text for such a file, the diff counts as not collected and the error names the file.
- **The usual case costs nothing.** The extra git calls run only when the diff has a `Binary files` entry. When one of them is late or fails, the diff counts as not collected, as with any other git call: the reviewers report it, and the stop gate lets the turn end and says so. Only the call with `--attr-source` may exit with an error: that counts as an old git.
- **An old git shows more.** Git before 2.41 cannot read the attributes of the base. Then the lines of every marked file are shown, unless the file has binary content.
- **New repository folders are named beside the diff.** The external reviewers read their names before the diff, and the result of the runner lists them in `nestedRepos`, unless the run ends before the changes are read. Alone they start no review, except an acceptance review that has a plan: the result stays `blocked` with "no changes", because a wrong `--base` must stay visible, and the reason names them. The diff, check and apply of a worker have the same field. The panel and the text of `ignis-workers diff` name the first 20 and say how many more there are; the snapshot that the panel reads holds that number in `nestedReposMore` (AGYSWM-238).

## Consequences
- A change with a real binary file costs two more git calls. A very large one next to a newly marked rename can make the diff too large. The reviewers report it, and the stop gate holds the turn and asks for a manual review.
- A native or swarm reviewer does not get the diff of the runner: it runs `git diff` itself. Its instructions tell it to read a marked text file with `git diff --text`, and the coordinator passes on the names in `nestedRepos` (`agents/blind-edge-hunter.md`, `skills/ignis-review`). Nothing enforces either.
- Still hidden, though the diff names the file: a UTF-16 file that the change gives both `working-tree-encoding` and a mark, a marked file whose name is not valid UTF-8, and a file renamed from one that is binary at the base, when a NUL byte is in or next to a changed part (AGYSWM-275). With git before 2.41 the last limit holds for every newly marked file.
- The diff of a worker still follows the marks (AGYSWM-275). `git_show` of the review tools follows them too, but says that lines are left out and how to read them (AGYSWM-242).
- The flags `assume-unchanged` and `skip-worktree`, and submodules that are not initialized, can hide a change. They are local to one clone and cannot arrive with a commit.

## Verification & Links
- **Code / Contracts:** `scripts/lib/git-changes.mjs` (`collectChanges`, `showNewlyMarked`, `nestedReposNote`), `scripts/run-blind-review.mjs`, `scripts/run-acceptance-review.mjs`
- **Tests:** `tests/git-changes.test.mjs`, `tests/blind-review-runner.test.mjs`, `tests/acceptance-review-runner.test.mjs`
- **Tracker:** AGYSWM-241; follow-up AGYSWM-275
