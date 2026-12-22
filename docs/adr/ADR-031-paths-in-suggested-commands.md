---
id: ADR-031
title: "Unsafe Paths Are Left Out of Suggested Commands"
status: accepted
date: 2026-12-22
superseded_by: null
issues: [AGYSWM-185]
scope: [scripts/lib/common.mjs, hooks/session-start.mjs, hooks/subagent-gate.mjs, scripts/broker/config.mjs]
---

# ADR-031: Unsafe Paths Are Left Out of Suggested Commands

**Refines ADR-007** (section 3, the trust command), **ADR-017** (when a notice leaves out `--cwd`) and **ADR-014** (the text of the `native_first` notice).

## Context
Session notices, gate denials and the trust message print commands for a model or a user to paste. A folder named like `a$(touch MARK)b` would run in the shell, and a repository can bring such a folder.

## Options Considered
1. **Escape the path (rejected):** the reader's shell is not known, and PowerShell, cmd and bash quote differently.
2. **Leave the path out (chosen).**

## Decision
`isQuotablePath` (`scripts/lib/common.mjs`) refuses a path that holds a control character, `"`, a curly double quote (PowerShell reads it as `"`), `$`, a backtick, `%` or `!` (an interactive bash expands history between double quotes), or that ends in a backslash. Safe paths print as before.

- **Unsafe folder:** the command has no `--cwd`. The gate denial adds that such a command must be run from the repository folder, and the trust message says to run `ignis-broker trust` in that folder.
- **Unsafe plugin path:** the command names `<plugin-root>/scripts/<file>` (`pluginScript`). The update notice gives the manual `agy plugin install` command instead.

The same change also updated the `native_first` notice of ADR-014: it now offers a review chain or keeping the native review.

`pluginScript` is in `scripts/lib/common.mjs`, not in `hooks/lib.mjs`, because `hooks/lib.mjs` must not import from `scripts/` (ADR-006, section 3).

## Consequences
- For commands that a model builds from a skill, the rule is in `rules/AGENTS.md`. It is an instruction; code does not enforce it.
- The reader has to choose the folder, or resolve `<plugin-root>`.
- The path of the untrusted config file still appears in the prose of the trust message.
- With several workspace roots, the denial does not say which folder a command without `--cwd` belongs to.

## Verification & Links
- **Code / Contracts:** `scripts/lib/common.mjs` (`isQuotablePath`, `pluginScript`), `hooks/session-start.mjs`, `hooks/subagent-gate.mjs` (`folderHint`), `scripts/broker/config.mjs` (`resolveConfig`)
- **Tests:** `tests/session-start.test.mjs`, `tests/subagent-gate.test.mjs`, `tests/broker-trust.test.mjs`
- **Tracker:** AGYSWM-185
