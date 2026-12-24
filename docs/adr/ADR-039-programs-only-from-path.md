---
id: ADR-039
title: "Programs Are Looked Up in PATH, Not in the Working Folder"
status: accepted
date: 2026-12-22
superseded_by: null
issues: [AGYSWM-226, AGYSWM-235]
scope: [scripts/lib/program-lookup.mjs, scripts/workers/constants.mjs, scripts/broker/adapters.mjs, scripts/broker/onboarding.mjs, scripts/review-tools-server.mjs]
---

# ADR-039: Programs Are Looked Up in PATH

**Refines ADR-038** (program lookup).

## Context
Windows looks a program named without a folder up in the working folder first. The working folder is often the repository under review.

## Options Considered
1. **An absolute path at each call site (rejected):** every call site would have to imitate the "not found" error.
2. **The variable only in the child's environment (rejected):** Node does not read it there.
3. **The variable in our own process, and passed on to children (chosen).**

## Decision
- Every `.mjs` file in `hooks/` and `scripts/` that uses `node:child_process` imports `scripts/lib/program-lookup.mjs`. On Windows the module sets `NoDefaultCurrentDirectoryInExePath` in our own process.
- Node's lookup reads the variable from the parent process. `cmd` reads it from its own environment, so it is also in `CHILD_ENV_ALLOWLIST`, which workers and checks receive.
- A test fails when such a file lacks the import.
- A name with an extension (`tool.cmd`) that `PATH` does not have is not opened from the working folder either, and is not reported as an installed CLI.
- On Windows, Linux and macOS the module also removes from `PATH`, in our own process, each entry that depends on the current folder or drive: `.`, `bin`, an empty entry on Linux and macOS, and on Windows `%NAME%\bin` with a variable nobody expanded, `\tools` and `C:tools` (AGYSWM-235). On Windows an entry with an unmatched quote before it, one in single quotes, and a network folder with a space before it go too, because programs read them in different ways. When nothing has to go, `PATH` is not touched.
- A Windows entry in double quotes is one folder, also when it holds a semicolon. `resolvePlatformCommand` splits `PATH` the same way.
- When no entry is left, no program is found by name: `PATH` becomes empty on Windows and `/nonexistent` on Linux and macOS, where an empty or missing `PATH` would search the working folder or the default folders.

## Consequences
- On Windows, these stop working for `servers.json` and for programs that a server, worker, reviewer or check starts:
  - a bare name (`x`, `x.exe`, `x.cmd`) that exists only in the server's `cwd`, also when the server itself starts it;
  - `cmd /c x.cmd` with the file in the `cwd`;
  - a `.cmd` that calls a program of its own folder by bare name.
- These still work: absolute paths, `.\x.exe`, `.\x.cmd`, `bin/x.exe`, `%~dp0x`, and everything in an absolute folder of `PATH`. The remedy is to write `.\` and the name with its extension, or the full path. In `servers.json` each backslash is doubled: `".\\x.exe"`.
- Setting the variable to another value in a server's `env` does not bring the old lookup back.
- A program in a relative folder of the user's `PATH` is no longer found by name, neither by us nor by the servers, workers, reviewers and checks we start. The remedy is the full folder in `PATH`, or `./name`. A `PATH` that a server sets in its own `env` in `servers.json` stays as it is.
- Antigravity itself finds `node` before any code of the plugin runs. Tested on 2026-12-24 with `agy` 1.6.4 on Windows and a harmless stand-in: it starts the hooks through `cmd` and the MCP server directly, both with the plugin folder as working folder. With the stand-in in the project folder it was never started (5 runs); with its folder in `PATH` it was started for the server and every hook. The desktop app was not tested.

## Verification & Links
- **Code / Contracts:** `scripts/lib/program-lookup.mjs`, `scripts/workers/constants.mjs` (`CHILD_ENV_ALLOWLIST`), `scripts/broker/adapters.mjs` (`resolvePlatformCommand`), `scripts/broker/onboarding.mjs` (`detectCli`), `scripts/review-tools-server.mjs`
- **Tests:** `tests/program-lookup.test.mjs`, `tests/review-tools-server.test.mjs`
- **Tracker:** AGYSWM-226, AGYSWM-235, AGYSWM-236
