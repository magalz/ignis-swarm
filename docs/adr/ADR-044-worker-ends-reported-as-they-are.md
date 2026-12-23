---
id: ADR-044
title: "The End of a DeepSeek Worker Is Reported as It Is"
status: accepted
date: 2026-12-23
superseded_by: null
issues: [AGYSWM-191]
scope: [scripts/workers/acp-client.mjs, scripts/workers/pool.mjs, scripts/workers/worktree.mjs, scripts/workers/deepseek-gateway.mjs, scripts/ignis-workers.mjs]
---

# ADR-044: The End of a DeepSeek Worker Is Reported as It Is

**Refines ADR-020** (worker life cycle, worktrees and gateway).

## Context
Three ends were reported wrongly. A prompt stayed pending after `agy` exited, because a process that `agy` had started still held its output pipe. A worktree that was still in use was reported as removed. An answer whose connection to DeepSeek broke ended like a complete one.

## Decision
- **Exit of `agy`:** the client waits 2 s for the pipes to close, because the last answer can still be in them. Then it fails the prompt and reports the exit once. Output that arrives later is ignored.
- **Removal of a worktree:** `worktreeRemoved` says what is on disk. When the removal fails, the result of the stop has `worktreeError`, and the same stop can be repeated.
- **After a failed removal** the worker gives no diff in any mode. Part of its files may be gone, and `apply` would delete them in the user's repository. Its ID stays taken until the removal succeeds.
- **Broken stream:** when DeepSeek fails after the headers were sent, the gateway breaks the connection to `agy` instead of ending it.

## Rejected
- Failing the prompt at once on exit: it can lose the last answer.
- Leaving the diff available after a failed removal, with a warning: `apply` cannot tell a file that the worker deleted from one that the removal took.

## Consequences
- Apply the diff before asking for the removal. After a failed one, what is left of the work has to be taken from the folder by hand.
- A process that `agy` leaves behind is not stopped and can keep the worktree in use. The panel does not show a failed removal (AGYSWM-249).
- A stream that DeepSeek ends normally but without `[DONE]` still counts as complete.

## Verification & Links
- **Code / Contracts:** `scripts/workers/acp-client.mjs` (`EXIT_GRACE_MS`), `scripts/workers/worktree.mjs` (`removeWorktree`), `scripts/workers/pool.mjs` (`stop`, `diff`), `scripts/workers/deepseek-gateway.mjs`
- **Tests:** `tests/workers-acp-client.test.mjs`, `tests/workers-pool.test.mjs`, `tests/workers-worktree.test.mjs`, `tests/workers-gateway.test.mjs`, `tests/workers-cli.test.mjs`
- **Tracker:** AGYSWM-191; follow-up AGYSWM-249
