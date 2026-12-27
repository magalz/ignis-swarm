---
id: ADR-049
title: "A Stop Wins Over the Start of a Worker"
status: accepted
date: 2026-12-23
superseded_by: null
issues: [AGYSWM-211, AGYSWM-257, AGYSWM-272, AGYSWM-370]
scope: [scripts/workers/pool.mjs, scripts/workers/acp-client.mjs, scripts/workers/board-aggregator.mjs]
---

# ADR-049: A Stop Wins Over the Start of a Worker

**Refines ADR-020 and ADR-044** (the states of a DeepSeek worker).

## Context
A spawn waits until `agy acp` has answered the first requests. A stop in that time was overwritten when the start ended: the worker became `error` and its ID needed a second stop. A cancel in that time was recorded and did nothing: the turn started, ran to its end and cost money.

## Decision
- A worker that is stopped while it starts ends as `stopped`, without an error, and runs no turn. Its spawn ends with a `conflict` that says so.
- The mark of a stop is that the worker no longer has its client. The state alone does not tell, because an exit of `agy` also sets it.
- The first prompt is sent in the same step as that check, so no stop fits between them.
- A cancel of a worker that runs no turn (starting, waiting, error or stopped) is refused with a `conflict`, records nothing, and is not offered in the panel.
- Every shutdown of the pool, also a second one after a crash, waits for all stops and closings that are running, the gateway included.
- Once a shutdown began, a spawn is refused with a `conflict`, also one that was waiting for the gateway: it makes no worktree and starts no `agy`.
- A client that is closed, or whose `agy` ends, while it sets the mode ends the start. A refusal or a timeout of the mode still costs only the mode.
- `close()` of the client answers every caller only after the attempt to end `agy`.
- A failed turn ends the program of its worker, for every provider: the worker takes no more messages and has no place in the worker limit, so its program would stay open for nothing. The worker stays in `error` with its first message, and its worktree, diff, apply and stop still work.

## Rejected
- Treating a cancel as a stop: it would end a worker that the caller wants to keep.
- Keeping a cancel until the turn starts: the turn would start and cost money.

## Consequences
- When a start fails by itself and a stop comes before the failure is recorded, the worker is `stopped` and the reason of the failure is lost.
- The ID and the place in the worker limit are free from the moment a stop is called. With isolation `shared`, a spawn sent before the stop has answered can share the folder with the old `agy` until that one has ended. Accepted limit.
- The first spawn of a daemon starts the gateway before the worker is listed. A stop in that short time answers `not_found`. Accepted limit.

## Verification & Links
- **Code / Contracts:** `scripts/workers/pool.mjs` (`spawn`, `cancel`, `shutdown`, `#runTurn`), `scripts/workers/acp-client.mjs` (`start`, `close`), `scripts/workers/board-aggregator.mjs` (`deepSeekCapabilities`)
- **Tests:** `tests/workers-pool.test.mjs`, `tests/workers-acp-client.test.mjs`, `tests/workers-board-aggregator.test.mjs`, `tests/workers-cli.test.mjs`, `tests/workers-ui.test.mjs`
- **Tracker:** AGYSWM-211, AGYSWM-257, AGYSWM-272, AGYSWM-370
