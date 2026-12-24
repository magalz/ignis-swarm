---
id: ADR-038
title: "The Claude Acceptance Reviewer Has No Shell and Gets Its Tools From a Server Made for One Review"
status: accepted
date: 2026-12-22
superseded_by: null
issues: [AGYSWM-216, AGYSWM-223, AGYSWM-224, AGYSWM-242]
scope: [scripts/review-tools-server.mjs, scripts/lib/review-tools.mjs, scripts/lib/headless-cli.mjs, scripts/run-acceptance-review.mjs]
---

# ADR-038: The Claude Acceptance Reviewer Has No Shell

**Refines ADR-005, ADR-021 and ADR-030.**

## Context
AGYSWM-216 asked: can headless agents read through the broker instead of running with wider permissions? Measured on 2026-12-22 on Windows:

- `claude` 2.1.356: with the old flags the acceptance reviewer could run any command, and `Read` reached files outside the repository. `--restricted` (Claude Code 2.1.248 or later) refused outside paths in `Read`, `Grep` and `Glob`, also through a junction. An allowlist such as `Bash(git log:*)` still wrote a file through `--output`. When an MCP server does not start, `claude` goes on without its tools and ends in success.
- `agy` 1.6.2: `--settings` refuses `mcpServers`. The sandbox already denied a shell read outside. Without `deny mcp(*)`, a read-only call of a globally configured server ran with no allow rule.
- Codex was not on `PATH` and was not measured.
- DeepSeek workers already read inside their limits (ADR-036). That was not measured again.

## Options Considered
1. **The broker's own MCP server for the reviewers (rejected):** it also carries `broker_call` and `worker_*`, and the reviewer would need the daemon and its secrets.
2. **A `Bash` allowlist (rejected):** see the measurement above.
3. **No shell and no tests (rejected):** the user wants the reviewer to run tests.
4. **A small MCP server for one review, with git history and named checks (chosen by the user, 2026-12-22).**

## Decision
This changes the headless Claude acceptance step only. Codex, `agy`, the blind reviewer and the plan reviewer are unchanged.

**Tools**
- `claude` runs with `--restricted`, `--tools Read,Grep,Glob`, `--strict-mcp-config` and an MCP config that names one server, `ignis-review`, written for that call.
- The server offers `git_log` and `git_show`. It offers `run_check` only when there are checks.
- `git_show` shows a merge as its diff against the first parent. Submodule changes are always shown. `refs/replace` is ignored.
- When a patch has a `Binary files ... differ` line, `git_show` adds that lines are left out and how to read the file: with `path`, at the commit and at its first parent (AGYSWM-242).
- Paths are relative to the repository root and taken literally. An answer is at most 50,000 characters, and each tool sets `_meta["anthropic/maxResultSizeChars"]` to that number, so Claude Code keeps it in the conversation even above 25,000 tokens. A check returns the end of its output, with known broker secrets masked.

**Not ready**
- A Claude step counts only if the server reported that it listed its tools. Without that report the step fails and the chain goes on.

**Checks file**
- `--checks <file>` is JSON: `{"checks": [{"name", "command", "timeoutMs"}]}`, with 1 to 20 checks and at most 64 KiB. `command` is a list: the program, then each argument. It is not a shell command line. On Windows a `.cmd` program may run through `cmd`; then double quotes and line breaks in arguments are refused. Unknown keys are refused.
- The caller of the runner writes the file and chooses its path. The reviewer can only name a check.
- The runner refuses a file that git tracks in the repository under review, because the change could then set the commands. The comparison ignores case. If git cannot answer, the file is refused.
- A failed check is reported in `checks` and does not change the verdict by itself.
- When the chain has a `claude` step, the gate denials and the session notice print the acceptance command with `--checks <checks-file>` (AGYSWM-229); the blind command never has it.

**Time limit**
- A check has 120 s unless it sets `timeoutMs` (at most 1,800,000). Git commands have 30 s.
- Without `--timeout-ms`, a Claude step has 180 s plus the limits of all checks. Codex and `agy` steps keep 180 s.
- The server's entry in the MCP config has a `timeout` of 150 s plus the limits of all checks, because calls wait for each other. The 150 s let the longest git tool, four git commands of 30 s, end by its own limit first. It overrides `MCP_TOOL_TIMEOUT` and the idle limit of the user's environment.
- The Claude acceptance call, and only that one, runs with `CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS=0`. With `CLAUDE_AUTO_BACKGROUND_TASKS=1` in the user's environment, the result of a 135 s check was lost and the step ended without a verdict.

**End of the review**
- At its own time limit a check gets SIGTERM first on POSIX, and SIGKILL 1.5 s later. When the server ends on POSIX, it stops the process groups of its checks with SIGKILL at once: the runner kills the server itself 1.5 s after SIGTERM, so a longer wait would leave the check running. On Windows `taskkill` ends the process tree in both cases, unless the check has already exited (ADR-045).
- The server reports each check when it starts and again when it ends. A check without the second event is in `checks` with `exitCode: null`, `timedOut: false` and `durationMs: null`: it did not finish. The server writes nothing while it stops, because the runner reads the report and removes its folder as soon as `claude` ends.
- When the client cancels a call (`notifications/cancelled`), the server sends no answer for it. A running check is ended with its children as at its time limit and is reported as a check that did not finish. A check that still waits never starts and is not in the report. A cancelled git command runs on until it ends or reaches its 30 s (AGYSWM-242).

**Git and program lookup**
- The server searches only the absolute folders of `PATH`, with the code that every hook and script uses. On Windows, `scripts/lib/program-lookup.mjs` sets `NoDefaultCurrentDirectoryInExePath`, so a program in the working folder is not started (ADR-039).
- Git is looked up only in folders whose real path is outside the repository.
- Git runs with settings against external diff and text conversion programs, pagers, signature programs, `core.fsmonitor`, lazy fetch and every transport.

**Environment**
- Checks get an allowlist of variables, not the environment of the runner.

## Consequences
- A check runs code of the change under review with the user's rights and without a sandbox. What is removed is the free command.
- A check must leave `HEAD`, `git status` and the diff as they were, or the review is aborted. Ignored files and places outside the repository are not watched.
- Claude Code before 2.1.248 does not have `--restricted`. A non-zero exit of `claude` fails the step, and the chain goes on. An older version was not run here.
- `--smoke-test --backend claude` uses the blind arguments. It does not prove that `--restricted` works.
- The refusal of a tracked checks file compares names. A UNC path, a hard link, a chain of links, or a file removed from the index can pass it. The caller chooses the path.
- If the only git on `PATH` lies inside the repository under review, every git tool is refused. If `PATH` has no absolute folder, a check program named without a folder does not start. The system's default folders are not searched instead.
- `git_show` without a path needs Git 2.31 or later.
- A check whose script calls its own program through `cmd` must write `.\name`.
- `HTTP_PROXY` and `HTTPS_PROXY` reach the checks, with any password they contain.
- On POSIX the process group is stopped after every check; a process that moved to another group survives. On Windows, a background child of a check that ended normally survives.
- If something outside the review kills the server by force, a running check is not stopped by it. The report still names it as a check that did not finish.
- AGYSWM-226 (program lookup) is closed by ADR-039, AGYSWM-227 (submodule changes) by ADR-040, and AGYSWM-228 (U+2028) by ADR-041.

## Verification & Links
- **Code / Contracts:** `scripts/review-tools-server.mjs`, `scripts/lib/review-tools.mjs` (`parseChecks`, `writeReviewToolsFiles`, `readReviewToolsReport`), `scripts/lib/headless-cli.mjs` (`buildClaudeAcceptanceArgs`, `withReviewTools`), `scripts/run-acceptance-review.mjs` (`loadChecksFile`, `claudeAcceptancePrompt`, `parseAcceptanceStepResult`)
- **Tests:** `tests/review-tools-server.test.mjs`, `tests/review-tools.test.mjs`, `tests/headless-cli.test.mjs`, `tests/acceptance-review-runner.test.mjs`, `tests/review-runs-integration.test.mjs`
- **Real `claude` 2.1.356, Windows, 2026-12-22:** three reviews ran their checks and ended in a verdict, one of them on this change. With the server file removed, the step failed with "the review tools server did not start, so the reviewer worked without its tools". Asked directly, `Read`, `Grep`, `Glob` and `git_show` refused a file outside the repository. The automated tests use stand-in CLIs.
- **Tracker:** AGYSWM-216, AGYSWM-223, AGYSWM-224, AGYSWM-242
