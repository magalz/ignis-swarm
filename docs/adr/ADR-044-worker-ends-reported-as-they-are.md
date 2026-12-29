---
id: ADR-044
title: "The End of a DeepSeek Worker Is Reported as It Is"
status: accepted
date: 2026-12-23
superseded_by: null
issues: [AGYSWM-191, AGYSWM-249, AGYSWM-282]
scope: [scripts/workers/acp-client.mjs, scripts/workers/pool.mjs, scripts/workers/worktree.mjs, scripts/workers/deepseek-gateway.mjs, scripts/ignis-workers.mjs, ui/workers-panel.html]
---

# ADR-044: The End of a DeepSeek Worker Is Reported as It Is

**Refines ADR-020** (worker life cycle, worktrees and gateway).

## Context
Three ends were reported wrongly. A prompt stayed pending after `agy` exited, because a process that `agy` had started still held its output pipe. A worktree that was still in use was reported as removed. An answer whose connection to DeepSeek broke ended like a complete one.

## Decision
- **Exit of `agy`:** the client waits 2 s for the pipes to close, because the last answer can still be in them. Then it fails the prompt and reports the exit once. Output that arrives later is ignored.
- **Removal of a worktree:** `worktreeRemoved` says what is on disk. When the removal fails, the worker keeps the reason in `worktreeError`, and the stop with `removeWorktree` can be repeated. The result of a stop, `worker_status`, the snapshots and the panel read this one field. It stays, also through a stop that does not ask for the removal, until a stop with `removeWorktree` removes the folder or finds it gone; then it is null.
- **The removal waits a little.** It tries again for about 1 s while a program still uses the folder; the broker answers nobody in that time, and only a removal that failed waits. The end of a worker waits for the exit of `agy`, at most 1 s after the attempt to end it (AGYSWM-282).
- **After a failed removal** the worker gives no diff in any mode. Part of its files may be gone, and `apply` would delete them in the user's repository. Its ID stays taken until the removal succeeds. The broker forgets its workers when its daemon ends, and then their folders stay. After a failed removal the user deletes the folder and runs `git worktree prune`, because git's record of the worktree is already gone and `git worktree remove` refuses. In any other case the folder can hold the only copy of the changes, so the documents tell the user to look at it first.
- **After a removal that worked** the last diff that could be read, taken just before the removal or before the failed removal that is tried again, stays in memory for as long as the worker is in the list (AGYSWM-397). The panel and `worker_status` with the ID of the worker give it, marked `worktreeRemoved: true`; the status of all workers leaves it out, so that its answer does not grow with every stopped worker. It can be read, not applied.
- **Broken stream:** when DeepSeek fails after the headers were sent, the gateway breaks the connection to `agy` instead of ending it.

## Rejected
- Failing the prompt at once on exit: it can lose the last answer.
- Leaving the diff available after a failed removal, with a warning: `apply` cannot tell a file that the worker deleted from one that the removal took.

## Consequences
- Apply the diff before asking for the removal. After a failed one, what is left of the work has to be taken from the folder by hand.
- A process that `agy` leaves behind is not stopped and can keep the worktree in use. It is not ended for the user, because its number can belong to another program by then (ADR-045). The Diff tab of the panel shows a failed removal and can repeat it (ADR-037).
- A stream that DeepSeek ends normally but without `[DONE]` still counts as complete.

## Verification & Links
- **Code / Contracts:** `scripts/workers/acp-client.mjs` (`EXIT_GRACE_MS`), `scripts/workers/worktree.mjs` (`removeWorktree`), `scripts/workers/pool.mjs` (`stop`, `diff`), `scripts/workers/deepseek-gateway.mjs`
- **Tests:** `tests/workers-acp-client.test.mjs`, `tests/workers-pool.test.mjs`, `tests/workers-worktree.test.mjs`, `tests/workers-gateway.test.mjs`, `tests/workers-cli.test.mjs`, `tests/workers-ui.test.mjs`
- **Tracker:** AGYSWM-191, AGYSWM-249, AGYSWM-282; follow-up AGYSWM-278
