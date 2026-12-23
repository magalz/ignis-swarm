---
id: ADR-048
title: "Cancelling a Review Sends No Signal"
status: accepted
date: 2026-12-23
superseded_by: null
issues: [AGYSWM-258]
scope: [scripts/workers/review-runs.mjs, scripts/run-blind-review.mjs, scripts/run-acceptance-review.mjs, scripts/run-plan-review.mjs]
---

# ADR-048: Cancelling a Review Sends No Signal

**Refines ADR-025** (the cancel of a review).

## Context
A cancel wrote the `<runId>.cancel` file, and on Linux and macOS it also sent `SIGTERM` to the process number stored in the run file. When a runner has been killed, its run file stays, and the system can give its number to another program. The cancel could then end that program. A check that the number is alive does not tell whose it is.

## Decision
- `cancelReviewRun` writes the cancel file and the record, on every system, and signals no process.
- The runner looks for the cancel file every 200 ms, and once more when a CLI ends, and then ends itself and its child. So a cancel that arrives just before a CLI ends starts no further CLI and lets no verdict through.
- While a review is recorded, a runner that gets `SIGINT`, or on Linux and macOS `SIGTERM`, still ends cleanly.

## Rejected
- Looking up the command line before the signal: it costs a process, and the number can still change after the look (ADR-045).

## Consequences
- On Linux and macOS a cancel is noticed up to 200 ms later than before.
- A runner that is busy in a synchronous call notices the cancel only after that call.
- A cancel that arrives after the check at the end of one CLI and before the next one has started does not stop that start; a signal did not either. The next poll ends that CLI, at most 200 ms after the runner is free again.
- A cancel that arrives after the check at the end of the last CLI changes only the record: the result is still printed and stored for the gate. Once the record is final, the cancel is refused.

## Verification & Links
- **Code / Contracts:** `scripts/workers/review-runs.mjs` (`cancelReviewRun`, `watchCancel`), and `onStepEnd` in the three `scripts/run-*-review.mjs` runners of `scope`
- **Tests:** `tests/workers-review-runs.test.mjs`, `tests/review-runs-integration.test.mjs`
- **Tracker:** AGYSWM-258
