---
id: ADR-062
title: "A Codex Review Step May Have an Effort"
status: accepted
date: 2026-12-25
superseded_by: null
issues: [AGYSWM-345]
scope: [scripts/lib/review-chain.mjs, scripts/lib/headless-cli.mjs, scripts/run-blind-review.mjs, scripts/run-acceptance-review.mjs, scripts/run-plan-review.mjs, ui/settings.js, ui/setup.js]
---

# ADR-062: A Codex Review Step May Have an Effort

**Refines ADR-005, ADR-011, ADR-021 and ADR-061.**

## Context
- A step on Codex refused an effort, and `--effort` was ignored for it. Codex used the effort of the user's `config.toml`, or the default of the model.
- `codex exec` takes any setting for one call with `-c key=value`. Measured with codex-cli 0.163 on Windows, without an account: with `-c model_reasoning_effort=high` its header says `reasoning effort: high`.

## Options Considered
1. **A default effort, as a Claude Code step has (rejected):** it would silently change the reviews of everyone who already has a Codex step.
2. **The levels of each model, read from `models_cache.json` (rejected):** the file can be old or missing. All models listed there take `low` to `max`; `ultra`, which only some have, is not offered.
3. **An optional effort with the levels of a Claude Code step (chosen).**

## Decision
- A Codex step takes `low`, `medium`, `high`, `xhigh`, `max` or `null`. `null` is the default and leaves the effort to Codex: the command is the same as before.
- The effort goes as `-c model_reasoning_effort=<level>`, for the code review, the acceptance review, the plan review and the smoke test. The settings of the user are not changed.
- `--effort` also applies to Codex: to a call with `--backend codex`, and to the Codex steps of a chain.
- The result has the field `effort` for Codex only when an effort was sent.
- The `effort` of the old settings with `headlessBackend: "codex"` is still not used. It was saved with a default that nobody chose for Codex.

## Consequences
- A version before this one ignores a saved chain with a Codex effort, so after a downgrade that chain has to be saved again.
- When Codex fails, also for a level it does not accept, the review goes on to the next step.
