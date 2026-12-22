---
id: ADR-023
title: "Section-Isolated Tolerant Onboarding Load with Fail-Closed Review Routing and Diagnostics"
status: accepted
date: 2026-12-10
superseded_by: null
issues: [AGYSWM-106, AGYSWM-117]
scope: [scripts/broker/onboarding.mjs, hooks/session-start.mjs, scripts/ignis-broker.mjs, scripts/run-plan-review.mjs]
---

# ADR-023: Section-Isolated Tolerant Onboarding Load with Fail-Closed Review Routing and Diagnostics

**Refines ADR-014 and ADR-021.** Replaces quiet unknown-strategy handling and strict-throw load failures on `reviewRouting.strategy` with a single-read `loadOnboardingWithDiagnostics` loader that isolates invalid sections, degrades unknown `reviewRouting.strategy` fail-closed, preserves strict save refusal over un-repaired configs, and surfaces structured warnings across session startup, CLI inspection, and Phase 0 plan review.

## Context
- Under ADR-014, `loadOnboardingState` tolerated unknown `planReview.strategy` values silently (degrading to `disabled` with no diagnostic), while an unknown `reviewRouting.strategy` threw during `normalizeState` and caused callers such as `hooks/session-start.mjs` to lose the entire `onboarding.json` state (including unrelated `trackers`, `memtrace`, `workers`, and `updateAlerts` settings).
- `hooks/session-start.mjs` also performed multiple reads of `onboarding.json` to load state and separately detect legacy `planReview` and `reviewRouting` strategies.
- BOM-prefixed `onboarding.json` files failed `JSON.parse` on Windows editors.
- For Phase 4 review routing (ADR-021), silently defaulting an unknown `reviewRouting.strategy` to an active provider chain would violate fail-closed review enforcement; degrading it must block Phase 4 until `/ignis-onboarding` repairs it, without silently overwriting disk bytes on unrelated partial saves.

## Options Considered
1. **Keep strict throw on unknown `reviewRouting.strategy` and silent degrade on `planReview.strategy` (rejected):** A single typo or future strategy name in `reviewRouting` wipes out all unrelated onboarding sections at session start, while an unknown `planReview.strategy` fails silently without telling the user why Phase 0 review was skipped.
2. **Tolerantly default unknown `reviewRouting.strategy` to the default `agy/gemini-4-neon-high` chain (rejected):** Silently runs a provider the user did not choose instead of failing closed, and allows partial saves to silently overwrite the broken setting.
3. **Single-read `loadOnboardingWithDiagnostics` with section-isolated tolerant load, fail-closed `reviewRouting` degradation, strict save guard, and structured warnings (chosen):** Preserves all valid sections, keeps Phase 4 fail-closed (`mode: "unconfigured"` -> `BLOCKED`), prevents silent partial-save corruption, and surfaces actionable warnings wherever onboarding state is read.

## Decision

### 1. Single-read diagnostic loader (`loadOnboardingWithDiagnostics`)
`loadOnboardingWithDiagnostics(dataDir)` (`scripts/broker/onboarding.mjs`) reads `onboarding.json` once, strips any leading UTF-8 BOM via `stripBom`, and returns:

```text
{ state, warnings, legacyPlanReviewStrategy, legacyReviewRoutingStrategy }
```

- Missing `onboarding.json` (`ENOENT` or `ENOTDIR`) returns `defaultOnboardingState()`, empty `warnings`, and `null` legacy fields.
- Each warning is a structured `{ code, message }` object whose echoed raw value is sanitized and length-bounded with `boundedEcho` (`scripts/lib/common.mjs`).
- `loadOnboardingState(dataDir)` delegates to `loadOnboardingWithDiagnostics(dataDir).state`.
- Recognized legacy strategies (`LEGACY_REVIEW_STRATEGIES` for `reviewRouting`, and `planReview.strategy: "native_first"`) emit **zero** unknown-strategy warnings and continue to be reported through `legacyReviewRoutingStrategy` and `legacyPlanReviewStrategy`.

### 2. Section-isolated tolerant degradation
In `normalizeState(raw, { tolerantPlanReviewStrategy: true, warnings })`:
- **Unknown `planReview.strategy`:** degrades only `planReview` to `disabled` defaults (`{ strategy: "disabled", fallbackChain: null, headlessBackend: null, headlessModel: null, effort: DEFAULT_PHASE0_EFFORT }`), emits `{ code: "unknown_plan_review_strategy", message }`, and preserves all other sections.
- **Unknown `reviewRouting.strategy`:** degrades only `reviewRouting` fail-closed to `{ strategy: "chain", fallbackChain: null, headlessBackend: null, headlessModel: null, effort: "medium" }` (`DEFAULT_PHASE4_EFFORT`), emits `{ code: "unknown_review_routing_strategy", message }`, and preserves all other sections. Because `strategy: "chain"` with `fallbackChain: null` resolves in `resolveEffectiveChain` (`scripts/lib/review-chain.mjs`) to `mode: "unconfigured"`, Phase 4 runners return `BLOCKED` until `/ignis-onboarding` configures a valid chain.

### 3. Strict `saveOnboardingState` guard
`saveOnboardingState` merges incoming patches over the tolerant-loaded state and re-validates strictly with `normalizeState(merged)` (`tolerantPlanReviewStrategy: false`). When `onboarding.json` holds an unknown `reviewRouting.strategy`, its loaded `reviewRouting` has `strategy: "chain"` and `fallbackChain: null`, which fails strict `normalizeFallbackChainStrict`. A partial save that does not explicitly repair `reviewRouting` therefore throws and leaves `onboarding.json` untouched on disk.

### 4. Diagnostic surfaces
- **`hooks/session-start.mjs`:** calls `loadOnboardingWithDiagnostics(dataDir)` once (removing redundant disk reads for legacy detection) and emits each warning in interactive sessions as `[ignis-swarm][Onboarding Warning] <message>`.
- **`ignis-broker onboarding --get` (`scripts/ignis-broker.mjs`):** appends `warnings: warnings.map((w) => w.message)` to the JSON output when `warnings.length > 0`, and omits the field when empty.
- **`scripts/run-plan-review.mjs`:** when Phase 0 resolves to `disabled`, includes the `unknown_plan_review_strategy` warning message (or an unreadable `onboarding.json` error) in the skipped result's `reason` field.

## Consequences
- **Positive:** One invalid strategy in `onboarding.json` no longer discards unrelated settings; Phase 4 fails closed (`BLOCKED`) on unknown `reviewRouting.strategy`; partial saves cannot silently overwrite an un-repaired `reviewRouting` section; `SessionStart` reads `onboarding.json` once instead of up to three times; and users receive bounded, actionable warnings across startup, CLI inspection, and Phase 0 review.
- **Negative / Risks:** Any partial `onboarding --save` made while `reviewRouting.strategy` on disk is unknown will fail until `reviewRouting` is repaired in the save payload or via `/ignis-onboarding`. Consumers of `ignis-broker onboarding --get` must tolerate an optional top-level `warnings` string array.

## Verification & Links
- **Code / Contracts:** `scripts/broker/onboarding.mjs` (`loadOnboardingWithDiagnostics`, `loadOnboardingState`, `normalizeState`, `saveOnboardingState`, `detectLegacyPlanReviewStrategy`, `detectLegacyReviewRoutingStrategy`), `hooks/session-start.mjs`, `scripts/ignis-broker.mjs` (`cmdOnboarding`), `scripts/run-plan-review.mjs` (`runPlanReview`)
- **Tests:** `tests/onboarding-cli.test.mjs`, `tests/session-start.test.mjs`, `tests/plan-review-runner.test.mjs`
- **Tracker:** AGYSWM-106, AGYSWM-117; see also ADR-014 and ADR-021
