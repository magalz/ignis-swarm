---
id: ADR-026
title: "Reviewer Model Policy: Neon or Carbon Among Gemini Models"
status: accepted
date: 2026-12-22
superseded_by: null
issues: [AGYSWM-180]
scope: [scripts/lib/review-chain.mjs, scripts/broker/onboarding.mjs, scripts/ignis-broker.mjs]
---

# ADR-026: Reviewer Model Policy: Neon or Carbon Among Gemini Models

**Refines ADR-021.** Its section 1 names `DISALLOWED_REVIEW_MODEL_PATTERNS`, which no longer exists.

## Context
- The old list of patterns let through every Gemini name it did not know, and a new model, Helium, was about to appear.
- The user decided that reviews stay on Gemini Neon and on other model families.
- Price per 1M tokens (input/output) on 2026-12-22: Carbon $4/$20, Neon $3/$15. Artificial Analysis (2026-11-18): Neon (high) matches Carbon (high) at less than half the cost per task.

## Options Considered
1. **A longer pattern list (rejected):** still allows the next unknown name.
2. **Refuse Carbon (rejected):** Carbon reviews well; the user keeps it as a choice.
3. **Allow Gemini by name, refuse the rest of Gemini (chosen).**

## Decision
`isDisallowedReviewModel` (`scripts/lib/review-chain.mjs`) splits the name into tokens (runs of letters or digits, lowercased) and refuses:
- any name with the token `helium`, `hydrogen` or `orchestrator`;
- a Gemini name (a token that starts with `gemini`) without the token `neon` or `carbon`, so a new Gemini family is refused until it is allowed on purpose;
- a bare alias: the last `/` or `:` part is `pro` or `flash`, alone or followed by a review effort.

Every other name is allowed, so Claude, Codex and GPT models pass.

Carbon stays a choice with a cost notice (`reviewModelNotice`). A save that leaves a Carbon model in a stored chain prints the notice in the `notices` array of the `ignis-broker onboarding` save output. `onboarding --probe` lists Carbon models apart, in `agy.geminiCarbonModels`, and Helium models, which are for workers, in `agy.geminiHeliumModels` (ADR-042).

## Consequences
- A new allowed Gemini family needs a code change.
- The check reads names, not what a provider serves behind an alias.
- The prices and the comparison are facts of their dates.

## Verification & Links
- **Code / Contracts:** `scripts/lib/review-chain.mjs` (`isDisallowedReviewModel`, `reviewModelNotice`, `reviewChainNotices`, `parseAgyModelsOutput`), `scripts/ignis-broker.mjs` (`cmdOnboarding`)
- **Tests:** `tests/review-chain.test.mjs`, `tests/onboarding-cli.test.mjs`
- **Tracker:** AGYSWM-180
