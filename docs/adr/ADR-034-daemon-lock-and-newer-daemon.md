---
id: ADR-034
title: "The Daemon Lock and a Newer Daemon"
status: accepted
date: 2026-12-22
superseded_by: null
issues: [AGYSWM-206, AGYSWM-219, AGYSWM-251]
scope: [scripts/broker/lifecycle.mjs]
---

# ADR-034: The Daemon Lock and a Newer Daemon

**Refines ADR-001** (the start of the daemon).

## Context
A stale `daemon.lock` was removed by renaming it. With three processes, 16 of 333 rounds had two holders of the lock at once.

## Options Considered
1. **Keep the rename (rejected):** it gave two holders.
2. **Change the content or the form of the lock file (rejected):** older clients must still understand it.
3. **Keep the lock file and guard its removal with a marker (chosen).**

## Decision
- A lock file is removed, at release or when stale, only by the process that holds the marker of its exact content. The marker is `daemon.lock.evict-<hash>-<n>`, created exclusively; the hash is the first 16 hex characters of the SHA-256 of the content.
- The holder of the marker reads the lock again, removes it only when the content is the same (and, for a stale lock, still stale), and then removes its markers.
- A marker older than 10 s counts as abandoned. The next process takes the marker with the next number.
- `stop` takes the same lock. It removes `daemon.json` only when it names the process that was stopped, or one that is dead or not this broker.
- A daemon of a newer major version that answers `/health` is left running: before the lock, under it and while the client waits for a started daemon. The error names both versions and says what to do. One that does not answer is replaced, like any other daemon.
- The daemon is recognized by its command line, which must name this data folder. On Windows PowerShell gives it and is told to write UTF-8; otherwise a folder with characters outside ASCII did not match, and `stop` removed `daemon.json` of a daemon that still ran. When the command line cannot be read, the process is left alone.
- On Windows, EPERM on creating the lock is tried again, 50 times in a row.
- A lock holder that may not be signalled (EPERM) counts as alive until the lock reaches its age limit. The pid in `daemon.json` has no age limit and can belong to a system process after a restart of the computer, so there EPERM still counts as dead; otherwise the broker would refuse to start.

## Consequences
- After the change, the measurement had 0 overlaps of 750 (3 processes) and 0 of 346 (5 processes).
- Clients of older versions still remove the lock by renaming.
- Two holders are still possible when a process is frozen for more than 10 s inside the removal.
- The same holds when a process takes more than about 48 s on Windows between creating and writing the lock.
- A clock that jumps back keeps a marker young.
- A crash between the two removals leaves an empty marker file.
- Where Windows restricts PowerShell (Constrained Language Mode), the encoding cannot be set, and a folder with characters outside ASCII is still not recognized. On Linux and macOS the same can happen when no UTF-8 locale is set (AGYSWM-261).
- `stop` fails when the data folder is not writable. It waits about 81 s at most for the lock on Windows, and less on other systems.

## Verification & Links
- **Code / Contracts:** `scripts/broker/lifecycle.mjs` (`acquireLock`, `claimLockRemoval`, `removeLock`, `isReusable`, `ensureDaemon`, `stopDaemon`, `queryCommandLine`)
- **Tests:** `tests/broker-lifecycle.test.mjs`
- **Tracker:** AGYSWM-206, AGYSWM-219, AGYSWM-251; follow-up AGYSWM-261
