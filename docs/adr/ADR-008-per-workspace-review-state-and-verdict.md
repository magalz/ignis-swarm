---
id: ADR-008
title: "Per-Workspace Review State and Explicit Verdict Contract"
status: accepted
date: 2026-11-27
superseded_by: null
issues: [AGYSWM-61]
scope: [scripts/broker/review-state.mjs, hooks/subagent-gate.mjs, scripts/run-blind-review.mjs, scripts/run-acceptance-review.mjs]
---

# ADR-008: Per-Workspace Review State and Explicit Verdict Contract

**Refines ADR-005 and ADR-006.** ADR-005 defines the headless runner and ADR-006 the `PreToolUse` gate. This ADR records the state contract between them and the verdict contract, without repeating their other rules (file modes, retries and pruning are in ADR-006).

**Changed later:** ADR-021 removed the `fallback` state and with it every direct call of a native reviewer. The states below are those of today.

## Context
- The v1.0.1 design was one marker file with a lockfile. Reviews of different workspaces contended on it, and a review of an older commit could unlock the native reviewer for newer code.
- A runner that exited cleanly with empty or free-form output could be counted as a review.

## Options Considered
1. **One shared marker with a lock (v1.0.1):** contention across workspaces, no link to the reviewed commit.
2. **Time-to-live only:** a new commit inside the window reuses the old state.
3. **One file per workspace root, bound to `HEAD`, plus a TTL (chosen).**

## Decision

### 1. State file
`scripts/broker/review-state.mjs` keeps one JSON file per workspace root and Phase 4 reviewer: `<dataDir>/blind-review/<sha256(key)>.json` for the blind reviewer and `<dataDir>/acceptance-review/<sha256(key)>.json` for the acceptance auditor, where `key` is the real path of the git top-level (lowercased on Windows). It holds `{version, role, key, status, reason, headSha, timestampMs, allowedSwarmModels}`, and for a `swarm_handoff` also the place in the chain and a hash of the chain. Nothing is shared and nothing is locked.

### 2. States
- `reviewed`: a reviewer returned a verdict. No swarm reviewer starts for it.
- `empty`: the diff was empty. No swarm reviewer starts for it.
- `swarm_handoff`: the next steps of the chain are swarm workers. The record names their models, and only these may start, besides those that need no record (section 4; ADR-021, ADR-029).
- `blocked`: no step gave a verdict (missing CLI, spawn error, non-zero exit, empty or verdict-less output, bad diff, unconfigured chain). The phase stops.

The runners derive the state from the result: a zero-byte diff gives `empty` (for the acceptance auditor only without a plan, because with a plan it still runs); otherwise `reviewStatus` gives `swarm_handoff` for a handoff, `blocked` for a blocked result and `reviewed` for anything else. Each runner is the only writer of the records of its reviewer.

### 3. Freshness
A state counts only while it is at most 10 minutes old and its `headSha` equals the workspace's current `HEAD`. A new commit voids every earlier state, whatever its age. A runner that goes on with the chain after a `swarm_handoff` (`--start-index`) accepts that record for 2 hours.

### 4. Multi-root rule
The models of the `agy` steps at the start of the configured chain need no record: a swarm reviewer with one of them starts at once. For any other model, `hooks/subagent-gate.mjs` resolves `cwd` and every workspace path to its git top-level and de-duplicates them. Then:
- a directory outside git is ignored;
- every git root must have a fresh state that is not `blocked`, so a missing or stale root denies;
- a swarm reviewer is allowed only when at least one root is `swarm_handoff` and every `swarm_handoff` root names its model; a record made for another chain does not count;
- any git or state error denies;
- if no supplied directory is in git, there is no record that could allow the model, so the gate denies.

### 5. Verdict contract
The runner's prompt asks the reviewer to end with exactly one line, `Status: PASS` or `Status: ISSUES`. `parseVerdict` (`scripts/lib/headless-cli.mjs`) looks for such lines (case-insensitive, markdown decoration tolerated) and ignores lines that look like the prompt's own template (for example `Status: PASS | ISSUES`). A `PASS` counts only as the last line that is not empty (a closing code fence may follow); otherwise any `ISSUES` line gives `ISSUES`. Output with neither, or empty output, counts as a failed step: the next step of the chain runs, and after the last one the result is `blocked`. A zero exit code alone never counts as a review.

## Consequences
- **Positive:** workspaces do not contend; a review of an older commit never unlocks anything; a reviewer that said nothing is not mistaken for one that approved.
- **Negative / Risks:**
  - After each commit the runner must run again, even if the external backend is down.
  - A recorded `swarm_handoff` allows its models for every call inside its window.
  - The state is bound to `HEAD`, not to the working tree. Staged, unstaged or untracked edits made after a review, inside the 10-minute window, do not void it.
    - After `swarm_handoff`, the swarm reviewer reads the live `git diff`, so it sees those edits.
    - After `reviewed` or `empty`, the record stays valid for the rest of its 10 minutes, and nothing tells the agent that files changed.
    - A fingerprint of the reviewed diff would close this gap, but the gate would have to recompute the diff inside the 5-second hook timeout. Accepted limit (AGYSWM-70).
  - The verdict contract checks form, not content: a reply that ends in a well-formed `Status:` line counts as reviewed.

## Verification & Links
- **Code / Contracts:** `scripts/broker/review-state.mjs`, `hooks/subagent-gate.mjs`, `scripts/run-blind-review.mjs` and `scripts/run-acceptance-review.mjs` (`reviewStatus`), `scripts/lib/headless-cli.mjs` (`parseVerdict`)
- **Tests:** `tests/review-state.test.mjs`, `tests/subagent-gate.test.mjs`, `tests/blind-review-runner.test.mjs`, `tests/blind-review-verdict.test.mjs`
- **Tracker:** AGYSWM-61; see ADR-005 and ADR-006
