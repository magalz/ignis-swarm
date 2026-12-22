---
id: ADR-029
title: "Resuming a Hybrid Review Chain"
status: accepted
date: 2026-12-22
superseded_by: null
issues: [AGYSWM-183, AGYSWM-201]
scope: [hooks/subagent-gate.mjs, scripts/broker/review-state.mjs, scripts/run-blind-review.mjs, scripts/run-acceptance-review.mjs]
---

# ADR-029: Resuming a Hybrid Review Chain

**Refines ADR-021.** Extends ADR-008 (section 1, state record).

## Context
A run with `--start-index` that skipped an external CLI step never recorded a new handoff, so the gate could not authorize the `agy` reviewers that came after it.

## Options Considered
1. **Trust any `--start-index` (rejected):** a caller could skip the external steps and go straight to a native reviewer.
2. **Never record on such a resume (rejected):** the problem above.
3. **Record only when the stored handoff shows that the chain reached that point (chosen).**

## Decision
A `swarm_handoff` record also holds `startIndex`, `nextResumeIndex` and `chainHash` (a hash of the configured steps). `isSwarmResumeAllowed` accepts a resume that skips a non-agy step only when the stored record of that role has:
- the same `HEAD` and the same chain hash;
- an age of at most 2 hours (`SWARM_RESUME_MAX_AGE_MS`), because a native reviewer can work longer than 10 minutes before the coordinator resumes;
- `nextResumeIndex` or `startIndex` equal to the requested index. `startIndex` counts so that repeating an accepted resume keeps working.

The gate's own 10-minute limit does not change. A refused handoff is not recorded, and the runner result says why in `stateError`. The record is read when the run starts, so a slow reviewer cannot make it expire.

The gate compares the chain hash too. A handoff recorded under another chain counts as missing, so the gate asks for a new run.

The three fields are optional as a group. A record without them works as before for the gate, but a resume from it is refused. If one is given, all three are validated. Both runners write them.

## Consequences
- After a new commit or a chain change, the chain starts again without `--start-index`.
- The chain hash covers the configured steps, not one-off `--model` or `--effort` overrides.

## Verification & Links
- **Code / Contracts:** `scripts/broker/review-state.mjs` (`isSwarmResumeAllowed`, `canPersistSwarmHandoff`, `reviewChainHash`, `reviewGateDecision`, `SWARM_HANDOFF_REFUSED`), `hooks/subagent-gate.mjs` (`evaluateSwarm`), `scripts/run-blind-review.mjs`, `scripts/run-acceptance-review.mjs`
- **Tests:** `tests/review-state.test.mjs`, `tests/subagent-gate.test.mjs`, `tests/blind-review-runner.test.mjs`, `tests/acceptance-review-runner.test.mjs`
- **Tracker:** AGYSWM-183, AGYSWM-201
