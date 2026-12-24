---
id: ADR-045
title: "On Windows a Child Is Ended Only While It Still Runs"
status: accepted
date: 2026-12-23
superseded_by: null
issues: [AGYSWM-252, AGYSWM-196, AGYSWM-190, AGYSWM-254]
scope: [scripts/broker/adapters.mjs, scripts/broker/supervisor.mjs, scripts/broker/server.mjs, scripts/workers/acp-client.mjs, scripts/workers/pool.mjs, scripts/lib/headless-cli.mjs, scripts/ignis-update.mjs, scripts/review-tools-server.mjs, hooks/session-start.mjs]
---

# ADR-045: On Windows a Child Is Ended Only While It Still Runs

**Refines ADR-003** (end of a process tree) **and ADR-020** (end of a worker).

## Context
On Windows the plugin ends a process tree with `taskkill`, which takes a process number. Windows gives the number of an ended process to a new one within seconds, sometimes in under half a second, and `taskkill` needs about as long to start. A server that had its input closed often ended by itself in that time, and `taskkill` then ended the next owner of the number. In a recording of 42 minutes on a developer machine (AGYSWM-252) this happened 3 times in 1,086 calls. One of the ended processes was a hook of a test run: this was the cause of tests that failed with status 1 and no output.

While Node has not reported the exit of a child, it holds a handle to it, and Windows does not reuse the number.

## Decision
- **Check first:** on Windows a child is ended through `endChildTree`, which does nothing once the child has exited. It gives Node one turn of the event loop first, because an exit can have happened without being reported yet. `hooks/session-start.mjs` makes the same check itself. It waits for `taskkill` without returning to the event loop, so the handle stays open and it needs no extra turn.
- **Time limits and cancels** give no time to end: the tree is ended at once.
- **MCP server on Windows:** its input is closed, and it has 1.5 s to end by itself. Only then its tree is ended.
- **Worker on Windows:** its tree is ended first and its input is closed afterwards. A closed worker is thrown away, so it needs no clean end, and its children are reached while its number is still its own.
- **Crash of the daemon:** the servers are ended like a worker, without the 1.5 s, and the daemon waits at most 5 s for them. A server that a normal shutdown is already stopping keeps its 1.5 s.
- **Shutdown:** the servers are ended at the same time, not one after the other. `restart` does the same.
- **A server that is still being opened** is ended too, by `shutdown` and by `restart` (AGYSWM-190). After a restart the callers that waited for it connect again. During a shutdown they get an error of the kind `stopping`, and so does every new call: it leads to no other server, no fallback and no retry.
- **Linux and macOS** keep the signals to the process group and their order. The checks of `hooks/session-start.mjs` run in their own group too (AGYSWM-195). At the time limit the group gets SIGKILL at once, only while the check has not ended. A small watcher in the group ends it when the hook itself ends early; it names the group by number, so it never reaches the group of the hook.
- **A failed `taskkill` is reported** (AGYSWM-254): `killProcessTree` resolves to false when `taskkill` is missing, fails or runs out of time; "no such process" is no failure. `ignis-broker stop` and an update then end with an error, also when the daemon itself is gone, because a server that it started may still run. A new daemon is started when the old one is gone, and refused only while it still runs.
- **A command that timed out** is ended and our side of its pipes is closed, so a child that holds its output keeps neither `ignis-update` nor a pipe of the daemon open (AGYSWM-254).
- **`ignis-update` on Linux and macOS** starts `agy` in its own process group and ends the group. SIGINT, SIGTERM and SIGHUP to the updater are passed to that group. `agy` therefore has no terminal during an installation, so a password prompt of git or ssh fails.

## Rejected
- No grace for MCP servers: a server may have to save its state.
- Looking up the command line before each `taskkill`: it starts PowerShell each time, and the number can still change after the look.
- A job object of Windows: it needs a native module or a helper program, and the plugin has no dependencies.

## Consequences
- When a server or a program ends by itself and leaves children behind, the plugin does not look for them on Windows.
- A server that ignores its closed input takes about 2 s to stop. The limit is 5.5 s, because `taskkill` may take up to 4 s. `ignis-broker stop` waits 3 s for the daemon; after that it ends the daemon, on Windows with its tree, but only when it can confirm that the process is the daemon. When it cannot tell, it reports an error and leaves the process running.
- `agy` ends with an error code when a worker is closed. A worker that already has an error keeps it.
- One window is left: a child that still runs at the check and ends while `taskkill` starts. It is now limited to children that were still running when the plugin decided to end them.

## Verification & Links
- **Code / Contracts:** `scripts/broker/adapters.mjs` (`endChildTree`, `STDIN_CLOSE_GRACE_MS`, `McpStdioAdapter.shutdown`), `scripts/broker/server.mjs` (`CRASH_SHUTDOWN_MS`), `scripts/broker/supervisor.mjs` (`shutdown`), `scripts/workers/acp-client.mjs` (`close`), `scripts/workers/pool.mjs` (`onExit`)
- **Tests:** `tests/broker-kill-tree.test.mjs`, `tests/broker-supervisor.test.mjs`, `tests/broker-idle.test.mjs`, `tests/broker-pool.test.mjs`, `tests/broker-protocol.test.mjs`, `tests/headless-cli.test.mjs`, `tests/review-tools-server.test.mjs`, `tests/session-start.test.mjs`, `tests/update-cli.test.mjs`, `tests/workers-acp-client.test.mjs`, `tests/workers-pool.test.mjs`
- **Tracker:** AGYSWM-252, AGYSWM-196, AGYSWM-190, AGYSWM-254
