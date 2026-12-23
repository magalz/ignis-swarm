---
id: ADR-054
title: "Redirections Get a Second Reading"
status: accepted
date: 2026-12-23
superseded_by: null
issues: [AGYSWM-297]
scope: [hooks/command-rules.mjs]
---

# ADR-054: Redirections Get a Second Reading

**Refines ADR-006.**

## Context
A shell accepts a redirection before, between and after the words of a command. The command guard ends a word at `>` or `<` and reads the file as the next word. With a redirection in front, it took the file for the command, and no rule was applied to what followed.

What belongs to a redirection differs between bash, PowerShell and cmd. A guard that leaves out one word too many lets a guarded command pass.

## Decision
- The guard reads a command twice. **The first reading does not change:** the file of a redirection is a word like any other.
- The second reading runs only when the text holds `<` or `>` and the first did not deny. It leaves out the file of each redirection and a number glued before the sign.
- The stronger verdict of the two wins. So the second reading can only add a denial or a question, and an error in it cannot let through what the first one stops.

## Rejected
- Teaching the one reading the rules of redirections in all three shells. It was built and reviewed twice. Each time it let commands pass that were denied before, and at the end it also denied ordinary here-documents.

## Consequences
- The file of a redirection is still judged as a target: `rm -rf ./a > /` is denied, although it deletes only `./a`.
- A PowerShell comment that holds only a guarded command is denied. So can be a quoted line that names one, inside a here-document whose end mark is not a plain word.
- Some rare forms are still missed, as before; `SECURITY.md` names them in general words.
- A command with a redirection takes up to twice the time to judge.

## Verification & Links
- **Code / Contracts:** `hooks/command-rules.mjs` (`evaluateCommand`, `scan`)
- **Tests:** `tests/pre-tool-use.test.mjs`. Before the merge, about 46,000 commands that agents had really run were judged with and without the second reading: no verdict differed.
- **Tracker:** AGYSWM-297
