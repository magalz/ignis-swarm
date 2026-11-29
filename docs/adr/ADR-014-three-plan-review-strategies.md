---
id: ADR-014
title: "Three Plan-Review Strategies and an Inert `--fallback` Flag"
status: accepted
date: 2026-11-29
superseded_by: null
issues: [AGYSWM-104]
scope: [scripts/broker/onboarding.mjs, scripts/run-plan-review.mjs, hooks/session-start.mjs, skills/ignis-onboarding]
---

# ADR-014: Three Plan-Review Strategies and an Inert `--fallback` Flag

**Refines ADR-011.** Drops `native_first` from the Phase 0 plan-review strategies, loads a stored `native_first` as `native_subagent`, refuses to save it, and keeps `--fallback` accepted but inert.

## Context
ADR-011 introduced four Phase 0 plan-review strategies: `disabled`, `native_subagent`, `native_first`, and `headless_always`. The onboarding skill described `native_first` as "native subagent first, external CLI when native quota runs out".

In v1.2.x, `native_first` returned the native subagent review together with a `fallbackBackend` field. The agent escalated to the headless CLI by re-running `scripts/run-plan-review.mjs` with `--fallback`: `skills/ignis-plan/SKILL.md` told it to do that, and `hooks/session-start.mjs` printed the command. The runner itself never detected native quota exhaustion.

v1.3.0 removed that branch. The runner returns no `fallbackBackend`, and `--fallback` is accepted but inert only because the branch that consumed it is gone. With the manual escalation removed, `native_first` and `native_subagent` name the same runner behavior, so the strategy was folded into `native_subagent`.

## Options Considered
1. **Keep `native_first` with the manual `--fallback` escalation:** preserves the v1.2.x two-step flow, but requires a second runner invocation and a `fallbackBackend` field that v1.3.0 no longer returns.
2. **Map `native_first` to `headless_always`:** forces an external CLI on users who chose a native review, changing behavior silently.
3. **Three strategies, alias on load, refuse on save (chosen):** existing configs keep working with the behavior they already had, and every new saved config uses one unambiguous name.

## Decision

### 1. Three valid strategies
`scripts/broker/onboarding.mjs` exposes `VALID_PLAN_REVIEW_STRATEGIES = { "disabled", "native_subagent", "headless_always" }`. `disabled` skips the review, `native_subagent` asks the caller to run one native review subagent, and `headless_always` runs the configured external CLI.

### 2. Load mapping
`loadOnboardingState` normalizes with `tolerantPlanReviewStrategy: true`. A stored `native_first` becomes `native_subagent` while every other field is preserved. Any other unrecognized stored strategy, including a non-string, loads as the default `disabled` instead of failing startup; `reviewRouting.strategy` keeps its strict validation.

### 3. Save refusal
`saveOnboardingState` throws `invalid planReview.strategy: native_first`; `parseOnboardingInput` and the `onboarding --stdin` path reject it with `planReview.strategy must be one of: disabled, native_subagent, headless_always`. A partial save over a stored `native_first` repairs the field to `native_subagent` on disk.

### 4. `--fallback` stays accepted and inert
`parseArgs` accepts `--fallback` and records `opts.fallback`, but `runPlanReview` never reads it, so the flag changes no result. The runner returns no `fallbackBackend` field. Every result carries `useNative`, `skipped` and `fallbackToNative`. The skipped, native and fallback results add `reason`, and the headless fallback results also add `planBytes`. A completed headless run instead adds `backend`, `model`, the Claude-only `effort`, `planBytes`, `verdict`, `output` and `stderr`. The flag stays for CLI compatibility with existing prompts and scripts.

### 5. Why the remaining names did not change
`planReview` and `reviewRouting` are separate settings: Phase 0 plan review is advisory, Phase 4 routing is enforced, and they keep separate backends, models, efforts, and notices. `reviewRouting` has its own `headless_always` and did not change in v1.3.0. Because `headless_always` already means "always run the external CLI" in both settings, the name was kept rather than renamed; only `native_first` was removed.

### 6. SessionStart notice
`hooks/session-start.mjs` emits the `[ignis-swarm][Phase 0 Plan Review]` headless notice only when the stored strategy is `headless_always`; `native_subagent` needs no startup notice because the planning skill runs the review itself. While `onboarding.json` still stores `native_first`, interactive sessions instead get one fixed line saying the strategy was removed, that it runs as `native_subagent` without the external CLI fallback, and pointing to `/ignis-onboarding` to choose `headless_always` or keep the native review. `storedLegacyPlanReviewStrategy` reads that stored value without changing the loaded state, and the line stops once onboarding is saved again, because a save writes `native_subagent`.

## Consequences
- **Positive:** Onboarding offers only choices the runner can honor. A v1.2.0 `native_first` config keeps the native review but loses the manual headless escalation, and session start says so while the stored value remains `native_first`; users who want the headless CLI choose `headless_always`. The runner result has one fallback signal, `fallbackToNative`, and no unused backend field.
- **Negative / Risks:** `--fallback` is a silent no-op, so a user who passes it gets no feedback that it is ignored. A stored unknown strategy still degrades to no review rather than failing startup (behavior since v1.2.1), which is safe but quiet.

## Verification & Links
- **Code / Contracts:** `scripts/broker/onboarding.mjs` (`VALID_PLAN_REVIEW_STRATEGIES`, `normalizeState`, `loadOnboardingState`, `saveOnboardingState`), `scripts/run-plan-review.mjs` (`parseArgs`, `runPlanReview`), `hooks/session-start.mjs` (`buildPlanReviewNotice`)
- **Tests:** `tests/onboarding-cli.test.mjs`, `tests/plan-review-runner.test.mjs`, `tests/session-start.test.mjs`
- **Tracker:** AGYSWM-104; see also ADR-011
