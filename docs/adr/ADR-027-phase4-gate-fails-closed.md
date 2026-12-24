---
id: ADR-027
title: "The Phase 4 Gate and Review Settings Fail Closed"
status: accepted
date: 2026-12-22
superseded_by: null
issues: [AGYSWM-181, AGYSWM-183, AGYSWM-198, AGYSWM-200, AGYSWM-201]
scope: [hooks/pre-tool-use.mjs, hooks/subagent-gate.mjs, scripts/broker/onboarding.mjs, scripts/run-blind-review.mjs, scripts/run-acceptance-review.mjs]
---

# ADR-027: The Phase 4 Gate and Review Settings Fail Closed

**Refines ADR-023.** Also refines ADR-006, whose failure table left an unreadable `onboarding.json` and a failed gate open, ADR-019 (decision 4: `disable` always works), and ADR-005 (decision 5: the result of an empty diff).

## Context
- The gate and the runners used the default chain when `onboarding.json` could not be read, which runs a provider the user may not have chosen.
- When the gate threw, the dispatcher answered `allow`, its "no opinion" answer.
- An empty diff, for example from a wrong `--base`, gave `PASS` although no reviewer ran.
- A damaged stored chain lost its bad steps, or was replaced by the default chain.

## Options Considered
1. **Use the default chain on an unreadable file (rejected):** runs a provider the user did not choose.
2. **Deny every `swarm` call when the gate fails (rejected):** stops ordinary workers.
3. **Deny only what may start or switch a reviewer, and treat damaged settings as unconfigured (chosen).**

## Decision

### 1. Unreadable `onboarding.json` and empty diffs
A file that exists and cannot be read or parsed makes the gate deny reviewers and makes both Phase 4 runners return `blocked: true`. A missing file still means the defaults. Phase 0 is different: `run-plan-review.mjs` skips the review and puts the error in `reason`.

An empty diff also makes both runners return `blocked: true`, with no verdict and a `reason` that names `--base`. The acceptance runner still starts the reviewer when there is a plan, because the plan can be checked against the code.

The state record stays `empty`, not `blocked`. It replaces an earlier handoff and authorizes no model, so the gate still denies the reviewer when no repository has a handoff. It does not close the gate for the other repositories of the same workspace: one without changes must not stop the review of one with changes. A model in the leading `agy` steps of the chain never needs a handoff (ADR-021).

### 2. Failed gate
`hooks/pre-tool-use.mjs` prints `{"decision":"deny"}` and exits 0 when the gate module fails to load or throws. It keeps its own reviewer-name pattern, because the gate module may be what failed.
- `invoke_subagent`: denied when the subagent type is a reviewer or cannot be read.
- `swarm`: only `add` and `model` (or an unreadable action) can be denied: for a reviewer name, an unreadable name, or `model` on `all`. Every other action gets no opinion.

A non-zero exit is not used: ADR-006 observed that it fails the call, which would also stop the calls that must pass.

### 3. Reviewers in `/swarm`
A reviewer cannot be added with `fork`. `swarm{action:"model", name:"all"}` with a refused model is denied, because it would also move live reviewers.

### 4. Damaged review settings
- `reviewRouting` or its chain damaged (not an object, an invalid step, a refused model, too many steps): Phase 4 is unconfigured, with a warning. No step is dropped and no default is used.
- A damaged `planReview` chain makes Phase 0 unconfigured (`blocked`). A `planReview` that is not an object stays disabled, with a warning.
- A legacy strategy with a damaged chain is unconfigured too. Without a chain it keeps its old default.
- `strategy: "chain"` with a null or missing chain gives no loader warning; session start reports Phase 4 as unconfigured.
- A damaged `headlessBackend`, `headlessModel` or `effort`, and an unknown key directly in `reviewRouting` or `planReview`, still load as if they were missing. Each gives one warning that says what is used instead. The two headless fields give a warning only when the strategy reads them. These warnings never refuse a save (AGYSWM-200). A save whose input has an unknown key in `reviewRouting` is refused, as for `planReview` (AGYSWM-300).

### 5. Saves over damaged settings
While a stored chain is damaged, a save that neither replaces that chain nor changes that section to a strategy that needs no chain is refused with `not saved:` and the stored problem. This includes `ignis-update disable`, an exception to ADR-019: the save would replace the damaged chain with something the user did not choose. The way out is to correct the chain with `/ignis-onboarding`. An unknown `reviewRouting.strategy` already behaved this way (ADR-023).

A file that is not valid JSON or not an object makes `onboarding --get` and `--save` fail, so `/ignis-onboarding` alone cannot repair it. The user corrects the file, or runs `ignis-broker onboarding --reset`, which discards every saved choice. Both loader errors say this. An invalid value such as `tracker.kind` also makes the load fail; that error does not name the way out.

## Consequences
- A broken setting or gate stops reviews until someone repairs it.
- With a broken gate, a call with an unreadable action or name is denied even if it was harmless.

## Verification & Links
- **Code / Contracts:** `hooks/pre-tool-use.mjs` (`GATE_FAILED`, `swarmMayTouchReviewer`, `subagentMayBeReviewer`), `hooks/subagent-gate.mjs` (`evaluateSubagent`, `evaluateSwarm`), `scripts/broker/onboarding.mjs` (`loadOnboardingWithDiagnostics`, `saveOnboardingState`), `scripts/run-blind-review.mjs`, `scripts/run-acceptance-review.mjs`
- **Tests:** `tests/subagent-gate.test.mjs`, `tests/pre-tool-use-dispatch.test.mjs`, `tests/onboarding-cli.test.mjs`, `tests/blind-review-runner.test.mjs`, `tests/acceptance-review-runner.test.mjs`
- **Tracker:** AGYSWM-181, AGYSWM-183, AGYSWM-198, AGYSWM-201
