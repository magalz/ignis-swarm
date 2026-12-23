---
id: ADR-042
title: "Each Kind of Swarm Worker Has a Default Model"
status: accepted
date: 2026-12-22
superseded_by: null
issues: [AGYSWM-231]
scope: [scripts/lib/review-chain.mjs, scripts/broker/onboarding.mjs, skills/ignis-swarm/references/model-routing.md]
---

# ADR-042: Each Kind of Swarm Worker Has a Default Model

**Refines ADR-026.**

## Context
The guides named capability tiers for native `/swarm` workers, not models.

## Options Considered
1. **One model for all workers (rejected):** the writer and the reviewer would be the same model.
2. **Helium in the list of models onboarding offers for reviews (rejected):** reviews refuse Helium (ADR-026).
3. **A default model per kind of worker (chosen).**

## Decision
The user decided:
- Coding runs on Gemini Helium (Medium): by the benchmarks the user read, it is a little better and costs less per task.
- Reviews stay on Gemini Neon and on other model families, so the writer and the reviewer are different models.

`DEFAULT_WORKER_MODELS` holds the slugs. `skills/ignis-swarm/references/model-routing.md` says which kind of worker gets which. They are defaults: an explicit model on a coding worker is respected.

`onboarding --probe` lists Helium models in `agy.geminiHeliumModels` only, and sets `agy.workerNotice` when the list was read and has none.

## Consequences
- A new default model needs a change in the code and in the guide.
- On an account without Helium, coding workers and verifiers both run on Neon (Medium).
- `workerNotice` does not say that one of the two Helium slugs is missing, and it names the fallback without checking that the account lists it.

## Verification & Links
- **Code / Contracts:** `scripts/lib/review-chain.mjs` (`DEFAULT_WORKER_MODELS`, `parseAgyModelsOutput`), `scripts/broker/onboarding.mjs` (`agyWorkerNotice`)
- **Tests:** `tests/review-chain.test.mjs`, `tests/onboarding-cli.test.mjs`
- **Tracker:** AGYSWM-231
