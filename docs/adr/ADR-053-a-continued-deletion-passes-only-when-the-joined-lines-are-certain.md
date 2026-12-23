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
- **This holds only for a command made of plain words:** ASCII letters, digits, spaces, tabs, line ends and `_ . , : ; = @ % + / & ( ) -`, without `..` and without any other backslash. There the joined lines are what the shell runs, and each target is written out in full. With any other character the denial stays: a quote, a comment, a here-document or a CRLF can change which lines are joined, an expansion, a pattern, `~` or a pipe can bring a target that is not in the text, and a redirection can stand before the command.

## Rejected
- A list of the characters that make the reading uncertain: each review and each measurement found another one.
- Deciding by the options that PowerShell refuses, such as `-rf`: cmd and PowerShell can start a native `rm` that accepts them.
- Joining lines inside the scanner: a larger change to the part every rule depends on, for a rare false denial.

## Consequences
- Still denied by mistake: any continued deletion on Windows, and on the other systems one in a command with any other character than those above. Writing the deletion on one line avoids it.
- From Linux or macOS a command handed to a Windows shell (WSL, `ssh`) is judged by the rule of Linux and macOS.

## Verification & Links
- **Code / Contracts:** `hooks/command-rules.mjs` (`NOT_PLAIN_WORDS`, `deletesRoot`)
- **Tests:** `tests/pre-tool-use.test.mjs`. Before the merge, about 3,500 generated commands that the rule newly allows, made of pieces that include CRLF, expansions, pipes and redirections, also ran in a real bash with a stand-in `rm`: none reached the root, and no recursive one reached the home folder.
- **Tracker:** AGYSWM-290
