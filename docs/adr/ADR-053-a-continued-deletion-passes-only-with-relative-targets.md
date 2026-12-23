---
id: ADR-053
title: "A Continued Deletion Passes Only With Relative Targets"
status: accepted
date: 2026-12-23
superseded_by: null
issues: [AGYSWM-290]
scope: [hooks/command-rules.mjs]
---

# ADR-053: A Continued Deletion Passes Only With Relative Targets

**Refines ADR-006.**

## Context
The command guard reads each command as bash, as PowerShell and as cmd. In bash a `\` at a line end continues the line. In the other two it is a word of its own and names the root of the drive, so the guard denied `rm -rf \` with an ordinary folder on the next line.

That denial also covers for limits of the bash reading: a target that comes from an expansion, a pattern or a pipe, a command behind a wrapper the guard does not know, or lines that are not joined where it seems so. Giving it up for any larger group of commands lets some of these pass.

## Decision
- **On Windows nothing changes.** A lone `\` is the root there for `Remove-Item`, and for the `rm.exe` of Git too. Neither the options nor the name of the command can tell a continuation from a target.
- **On Linux and macOS one form passes:** the whole command is a single `rm` or `rmdir`, and each word after it is an option or a relative path made of ASCII letters, digits and `_ @ . / -`, without `..`. The words are separated by spaces or tabs, and only between them can a `\` continue the line.
- This is checked on the text before the guard reads it. The reading itself knows nothing about continued deletions.

## Rejected
- Ignoring a lone `\` at a line end inside the reading, for commands without uncertain characters or for commands made of plain words only: two reviews and each measurement found another deletion of the root or the home that passed.
- Deciding by the options that PowerShell refuses, such as `-rf`: cmd and PowerShell can start a native `rm` that accepts them.

## Consequences
- Still denied by mistake: any continued deletion on Windows, and on the other systems one with an absolute path, a quote, a wrapper such as `sudo`, or another command before or after it. Writing the deletion on one line avoids it.
- A relative path is judged without the folder it starts from, as on one line.

## Verification & Links
- **Code / Contracts:** `hooks/command-rules.mjs` (`onlyDeletesRelativePaths`)
- **Tests:** `tests/pre-tool-use.test.mjs`. Before the merge, about 1.1 million generated commands were compared with the rule of before. The 1,265 that newly pass also ran in a real bash with a stand-in `rm`: none reached the root or the home folder.
- **Tracker:** AGYSWM-290
