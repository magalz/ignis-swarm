---
id: ADR-043
title: "A Swarm Worker Needs an Explicit Model"
status: accepted
date: 2026-12-22
superseded_by: null
issues: [AGYSWM-232]
scope: [hooks/subagent-gate.mjs, hooks/pre-tool-use.mjs]
---

# ADR-043: A Swarm Worker Needs an Explicit Model

**Refines ADR-006 and ADR-026.**

## Context
Without a named model, a worker runs on the coordinator's model. In 27 local swarms, 213 of 232 workers (92%) and 21 of 23 verifiers did (roles taken from the names). So a guide alone does not route work.

## Options Considered
1. **Documentation only (rejected):** does not route work.
2. **The hook chooses the model (rejected):** the hook answers with a decision and a reason; it does not change the call.
3. **Force Helium on coding workers (rejected):** the models of ADR-042 are defaults.
4. **Refuse a call without a model (chosen).**

## Decision
`PreToolUse` on `swarm` (`evaluateSwarm`):
- `add` without `model` is refused, with `fork` too, and the reason names the models. `inherit` names no model. A worker named `monitor` or `@monitor` is exempt.
- `add` and `model` refuse, for a verifier or reviewer, every model that reviews refuse (ADR-026).
- A name is a verifier or reviewer when, after a leading `@`, a plugin prefix and trailing numbers (`-2`, `-t1`) are dropped, its first part is `verifier`, `reviewer`, `auditor`, `rev` or `review`, or its last part is `verifier`, `reviewer` or `auditor`. A name whose first part is `worker` or `impl` never is one, so a refused coding worker has a way out.
- Phase 4 reviewer names keep their own, stricter rules (ADR-006, ADR-026).

## Consequences
- A fork of a verifier or reviewer that names a refused model is refused. The hook does not compare the model of a fork with the coordinator's.
- `inherit` is looked at only on `add`: switching a running worker to it is not refused.
- The rule reads names. A verifier with another name (`verifier2`, `verify-slice`) is not recognized, and a coding worker named `fix-blind-reviewer` counts as a reviewer.
- It does not check that the model exists or that the account lists it.
- When the hook cannot load its gate, every worker without a Phase 4 reviewer name passes, verifiers too.

## Verification & Links
- **Code / Contracts:** `hooks/subagent-gate.mjs` (`evaluateSwarm`, `evaluateWorkerModel`, `isVerifierName`), `hooks/pre-tool-use.mjs` (`evaluate`)
- **Tests:** `tests/subagent-gate.test.mjs`
- **Tracker:** AGYSWM-232
