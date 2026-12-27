---
id: ADR-037
title: "Failed Panel Actions and Finished Review Verdicts"
status: accepted
date: 2026-12-22
superseded_by: null
issues: [AGYSWM-208, AGYSWM-278, AGYSWM-376]
scope: [ui/workers-panel.html, scripts/workers/review-runs.mjs]
---

# ADR-037: Failed Panel Actions and Finished Review Verdicts

**Refines ADR-020** (section 3) and **ADR-025**.

## Context
The panel could report a refused action as sent, wait without end for an answer and lose the typed text. Reading or cancelling a review run could overwrite a verdict that was written at that moment.

## Options Considered
1. **A lock shared by the runner and the readers (not done):** it would close the race below.
2. **Read the record again just before writing it (chosen):** it makes the window smaller and needs no lock.

## Decision
- A tool result with `isError: true` is a failure. The banner names the action and the worker, and the message stays readable next to a snapshot error.
- `tools/call` and `ui/initialize` have 30 s, `ui/message` has 120 s. A late answer is ignored. For an action the message says that it may still have run.
- The typed text is cleared only after a send that worked, and only when the field did not change. Send is disabled while a send runs.
- A successful snapshot clears the snapshot error.
- The clean-up at the start of a review reads a record again before it writes `blocked` or `cancelled`. A snapshot also reads it again, but writes nothing (AGYSWM-376, ADR-025). For `blocked`, this read comes after the check that the processes are dead.
- A cancel writes the cancel file first, then reads the record again. If the review finished meanwhile, it removes the file and ends with a conflict; the verdict stays.
- A failed removal of a worktree can be repeated from the Diff tab (AGYSWM-278). The button repeats the stop with `removeWorktree`, once at a time. When the folder is still there afterwards, the banner reports the action as failed, with the new reason.

## Consequences
- A race remains. Measured on 2026-12-22 on Windows, with two processes and offsets chosen to hit it (1500 pairs): before, 358 of 822 written verdicts were lost; after, 96 of 807.
- None of the 96 was written before the last read of the canceller. From that read to the write took 0.57 ms at the median and 26 ms at most.
- These are not real-life rates. The rate in normal use is not known.
- A verdict that lands after `cancelled` was written stays, although the cancel call said "cancelled".
- A second click on Cancel ends with a conflict message although the cancel worked.
- When the host answers `ui/initialize` after 30 s, the panel does not start its updates until it is opened again.

## Verification & Links
- **Code / Contracts:** `ui/workers-panel.html` (`rpcRequest`, `callTool`, `runWorkerAction`, `sendSteeringNote`), `scripts/workers/review-runs.mjs` (`readReviewRunsSnapshot`, `removeOldReviewRuns`, `cancelReviewRun`)
- **Tests:** `tests/workers-ui.test.mjs`, `tests/workers-review-runs.test.mjs`
- **Tracker:** AGYSWM-208, AGYSWM-278, AGYSWM-376
