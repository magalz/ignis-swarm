---
id: ADR-034
title: "The Daemon Lock and a Newer Daemon"
status: accepted
date: 2026-12-22
superseded_by: null
issues: [AGYSWM-206, AGYSWM-219, AGYSWM-251, AGYSWM-261, AGYSWM-265, AGYSWM-270, AGYSWM-271, AGYSWM-282]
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
- Before the start of a client ends a daemon of ours that did not answer two probes of 400 ms, it asks once more, for up to 5 s: a long git call or the removal of a worktree can block a daemon that long (AGYSWM-282). Replacing one that really hangs takes that much longer.
- `stop` also ends a daemon that does not answer `/health`. It asks for a shutdown and waits; when the process is still there, it confirms once whose it is, and only then kills it.
- `daemon.json` holds the real path of the data folder. `stop` and the start of the daemon never ask, reuse or end a daemon that is registered for another existing folder, for example in a folder that was copied while its daemon ran. They remove the stale file.
- A registered folder that does not exist here does not make it a daemon of another folder: the data folder was renamed, or another system, for example a container, sees it under another path. Without this rule, each change between two such systems that share the local network would start one more daemon.
- Two paths name the same folder when their real paths are equal, or when both exist and have the same device and file number (a bind mount, a UNC path to a local folder). A path that cannot be resolved is compared as text.
- For a daemon that did not write the path, the command line is read before the request to shut down. Only when it names another existing folder is the daemon not asked.
- A zombie counts as ended: `/proc/<pid>/stat` on Linux, `ps` on macOS.
- The daemon is recognized by its command line, which must name this data folder. The answer must not depend on the locale or on the code page of the client:
  - Linux: `/proc/<pid>/cmdline`, compared argument by argument. An empty command line is another program. `ps` is not used, not even when the file cannot be read, because its answer depends on the locale.
  - macOS: `ps` with `LC_ALL=en_US.UTF-8`.
  - Windows: PowerShell, told to write UTF-8.
- Where the whole command line is one text (macOS and Windows), a quoted folder must match up to its closing quote, and any other one up to the end or the next option.
- When the command line cannot be read, or names no data folder, the process is left alone and `stop` fails. The error names the process number and says what to do. An update stops there too, before it installs (ADR-019). The same holds when `daemon.json` names this folder, but the command line of a process that hangs names a folder that does not exist.
- On Windows, EPERM on creating the lock is tried again, 50 times in a row.
- A lock holder that may not be signalled (EPERM) counts as alive until the lock reaches its age limit. The pid in `daemon.json` has no age limit and can belong to a system process after a restart of the computer, so there EPERM still counts as dead; otherwise the broker would refuse to start.

## Consequences
- After the change, the measurement had 0 overlaps of 750 (3 processes) and 0 of 346 (5 processes).
- Clients of older versions still remove the lock by renaming.
- Two holders are still possible when a process is frozen for more than 10 s inside the removal.
- The same holds when a process takes more than about 68 s on Windows between creating and writing the lock.
- A clock that jumps back keeps a marker young.
- A crash between the two removals leaves an empty marker file.
- Where Windows restricts PowerShell (Constrained Language Mode), the encoding cannot be set, and a folder with characters outside ASCII is still not recognized. When such a daemon hangs, `stop` and the start fail and name its process number, if it wrote the path. For an older one, `daemon.json` is removed while it runs.
- On macOS `ps` does not separate the arguments: a daemon of the folder `data -x` is taken for the one of `data` when the folder `data -x` no longer exists.
- `stop` waits about 3 s before it finds out that `daemon.json` names another live program. A process that ends in that time counts as stopped.
- A daemon that this user may not signal, for example one started with administrator rights, obeys the shutdown request, but `stop` says that it was not running.
- When a data folder is renamed while its daemon runs, `stop` and the start still reach that daemon. When it hangs, they fail and name its process number, if it wrote the path. This ends when a folder exists again at the old path: then the daemon counts as one of another folder, and one with an open worker must be ended by hand.
- In a copy whose original folder no longer exists or is not visible here, `stop` and the start still use the daemon of the original.
- A daemon that was started through a link that now points to another folder is not recognized when it hangs or did not write the path. `daemon.json` is removed while it runs, and the next start starts a second one.
- The same happens to a daemon that hangs, did not write the path, and was started through a path that no longer exists (a deleted link, a renamed folder).
- A client of an older version does not compare the folder: in a copy, it still ends the daemon of the original.
- In a copy of the folder of a daemon that did not write the path, the start still reuses that daemon when its version is accepted. A higher version number of the plugin ends this.
- The session-start hook does not compare the folder: in a copy it still asks the daemon of the original. Accepted limit.
- `stop` fails when the data folder is not writable. It waits about 121 s at most for the lock on Windows, and less on other systems.

## Verification & Links
- **Code / Contracts:** `scripts/broker/lifecycle.mjs` (`acquireLock`, `claimLockRemoval`, `removeLock`, `isReusable`, `ensureDaemon`, `stopDaemon`, `pidIdentity`, `isSameFolder`, `folderIdentity`)
- **Tests:** `tests/broker-lifecycle.test.mjs`, `tests/broker-data-folder.test.mjs`, `tests/update-cli.test.mjs`
- **Tracker:** AGYSWM-206, AGYSWM-219, AGYSWM-251, AGYSWM-261, AGYSWM-265, AGYSWM-270, AGYSWM-271
