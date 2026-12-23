---
id: ADR-051
title: "The Command Guard Reads Options After an Argument in Parentheses"
status: accepted
date: 2026-12-23
superseded_by: null
issues: [AGYSWM-197]
scope: [hooks/command-rules.mjs]
---

# ADR-051: The Command Guard Reads Options After an Argument in Parentheses

**Refines ADR-006.**

## Context
The command guard reads each command three times: as bash, as PowerShell and as cmd. In all three a `(` started a new command. In PowerShell it can also be an argument: `git commit -m (Get-Content x) --no-verify` passes `--no-verify` to git and the hooks are skipped (run on 2026-12-23 with PowerShell 7.7.1 and 5.1, git 2.54). The guard had no opinion on it. It also denied `git commit -uno`, because it read the `n` of a value as the option `-n`.

## Decision
- **Only the PowerShell reading takes `(...)` as an argument, and only once the command is known to be git.** The content is still checked as a command. The bash and cmd readings do not change.
- **When the shells disagree on where a quoted text ends, the earlier answer stays.** This is so after a quote that opens right after a backslash, `$` or `@`, after a double quote right after one of these or a backtick, and after an unquoted word that starts with `#`. A missed option is preferred to denying a commit message that only mentions one.
- **The letters `-u`, `-S` and `-U` of `git commit` take the text attached to them as their value**, as git does. `-nuno` still holds `-n` and is denied.
- **The reader never goes back over the word it is building**, so the time stays in proportion to the length of the command.

## Consequences
- Still missed: an option after `(...)` behind one of the quotes named above, and a git command that is the unquoted payload of another shell (`pwsh -Command git ...`). The quoted payload is read.
- A quoted message that itself holds a guarded git command with parentheses can now be denied. The same message without parentheses already was.

## Verification & Links
- **Code / Contracts:** `hooks/command-rules.mjs` (`scan`, `VALUE_LETTERS`)
- **Tests:** `tests/pre-tool-use.test.mjs`
- **Tracker:** AGYSWM-197
