---
id: ADR-053
title: "A Continued Deletion Passes Only When the Joined Lines Are Certain"
status: accepted
date: 2026-12-23
superseded_by: null
issues: [AGYSWM-290]
scope: [hooks/command-rules.mjs]
---

# ADR-053: A Continued Deletion Passes Only When the Joined Lines Are Certain

**Refines ADR-006.**

## Context
The command guard reads each command as bash, as PowerShell and as cmd. In bash a `\` at a line end continues the line. In the other two it is a word of its own and names the root of the drive, so the guard denied `rm -rf \` with an ordinary folder on the next line.

That denial also covered for the bash reading, which joins all lines before it looks at quotes, comments and here-documents. After a comment or an escaped backslash at a line end it can miss the deletion on the next lines.

## Decision
- **On Windows nothing changes.** A lone `\` is the root there for `Remove-Item`, and for the `rm.exe` of Git too. Neither the options nor the name of the command can tell a continuation from a target.
- **On Linux and macOS a lone `\` at a line end is not a target of `rm` and `rmdir`**, because there it is never the root for them.
- **This holds only for a command without quotes, `#`, `<`, `^`, `$`, braces, backticks, carriage returns and any other backslash.** bash does not continue a line that ends in CRLF: it ends the command there. An expansion can be empty and leave only the root. A lone brace is an argument for bash, and the guard reads it as the start or end of a block. In a command without all of these the joined lines are exactly what the shell runs, so the bash reading sees every target. The payload of `bash -c` is a command of its own and is judged in the same way.

## Rejected
- Deciding by the options that PowerShell refuses, such as `-rf`: cmd and PowerShell can start a native `rm` that accepts them.
- Joining lines inside the scanner: a larger change to the part every rule depends on, for a rare false denial.

## Consequences
- Still denied by mistake: any continued deletion on Windows, and on the other systems one in a command with a character named above. Writing the deletion on one line avoids it.
- From Linux or macOS a command handed to a Windows shell (WSL, `ssh`) is judged by the rule of Linux and macOS.

## Verification & Links
- **Code / Contracts:** `hooks/command-rules.mjs` (`NOT_JUST_JOINED_LINES`, `deletesRoot`)
- **Tests:** `tests/pre-tool-use.test.mjs`. Before the merge, 4,000 generated commands that the rule newly allows, made of pieces that include CRLF, expansions and braces, also ran in a real bash with a stand-in `rm`: none reached the root, and no recursive one reached the home folder.
- **Tracker:** AGYSWM-290
