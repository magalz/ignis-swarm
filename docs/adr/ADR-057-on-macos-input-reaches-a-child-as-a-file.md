---
id: ADR-057
title: "On macOS the Input of a Synchronous Child Reaches It as a File"
status: accepted
date: 2026-12-24
superseded_by: null
issues: [AGYSWM-260]
scope: [scripts/lib/spawn-input.mjs, scripts/lib/git-changes.mjs, scripts/lib/headless-cli.mjs, scripts/workers/worktree.mjs, tests/helpers.mjs]
---

# ADR-057: On macOS the Input of a Synchronous Child Reaches It as a File

## Context
- On macOS a test that sends 70,000 bytes to `ignis-project save --stdin` sometimes ran into its time limit, and so did a `git` call of the worker worktrees, after 30 seconds.
- Measured on the macOS machine of the CI (macOS 26.7, arm64, Node 24): 9 of 500 calls with 70,000 bytes hung, 0 of 125 with 10 bytes, and 0 of 4,000 calls without a large input (`true`, `git`, `node`). A sample of three hung processes showed the same place each time: the child waits in `read` on its standard input.
- `spawnSync` with `input` sends the bytes through a socket pair. On macOS the child then sometimes gets every byte but never the end of the input. The report to Node is [nodejs/node#67280](https://github.com/nodejs/node/issues/67280), open on the date of this record. Whether libuv or the macOS kernel loses the end is not settled there.
- This is not only a problem of the tests. The plugin sends the patch of a worker to `git apply`, a list of new files to `git add`, and the diff to a reviewer CLI in the same way.

## Options Considered
1. **A limit on what `save --stdin` reads:** it hides one symptom. An input below the limit, and every other program (`git`, a reviewer CLI), still waits for the end.
2. **Repeat a call that ran into its time limit:** up to 30 seconds lost each time, and a repeated `git apply` needs proof that the first one changed nothing.
3. **Asynchronous `spawn`:** it closes the socket after the last byte. The callers are synchronous, and all of them would have to change.
4. **A file as the standard input, on macOS only (chosen).** The end of a file does not depend on a notice.

## Decision
- `spawnSyncWithInput` in `scripts/lib/spawn-input.mjs` is the only way a synchronous child gets an input in `scripts/`. On macOS it writes the input to a file in a new private temporary folder, opens it, removes the folder, and gives the open file to the child. On other systems, and with an empty input, it calls `spawnSync` as before.
- The file has mode `0600` and has no name any more when the child starts, so a patch or a diff does not stay on the disk when a run is interrupted. A folder that cannot be removed does not stop the call: it stays in the temporary folder, readable only by the user.
- An input that cannot be written (a full disk, no temporary folder) is the error of the call, and the program does not start.
- `runNode` in `tests/helpers.mjs` uses the same function.

- Measured on the same CI machine, one call after the other in turns: 22 of 2,200 calls with the socket hung, 0 of 2,200 with the file.

## Consequences
- **Positive:** applying a worker's changes and reading the changes for a review no longer depend on the lost notice on macOS.
- **Negative / Risks:**
  - On macOS each call with an input writes a temporary file, and the disk needs room for it.
  - A program outside the plugin that starts one of its scripts with `spawnSync` and a large input on macOS can still make the script wait. The script cannot see that the input has ended.
- When Node closes its issue and the oldest supported version has the correction, the macOS branch can go.

## Verification & Links
- **Code / Contracts:** `scripts/lib/spawn-input.mjs`
- **Tests:** `tests/spawn-input.test.mjs`
- **Tracker:** AGYSWM-260; see ADR-039 (programs only from `PATH`)
