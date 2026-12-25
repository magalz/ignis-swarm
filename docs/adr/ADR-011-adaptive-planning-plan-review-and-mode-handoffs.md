---
id: ADR-011
title: "Adaptive Planning, Phase 0 Plan Review, and Mode Handoffs"
status: accepted
date: 2026-11-28
superseded_by: null
issues: [AGYSWM-72]
scope: [scripts/lib/headless-cli.mjs, scripts/run-blind-review.mjs, scripts/run-plan-review.mjs, scripts/broker/onboarding.mjs, hooks/session-start.mjs, skills/ignis-plan, skills/ignis-swarm, skills/ignis-onboarding, tests/doc-contracts.test.mjs]
---

# ADR-011: Adaptive Planning, Phase 0 Plan Review, and Mode Handoffs

**Refines ADR-004, ADR-005, and ADR-006.** Extracts the shared headless CLI transport from `scripts/run-blind-review.mjs`, adds opt-in Phase 0 plan review and execution-mode config to `onboarding.json` (`version: 1`), and extends payload-only slash-command handoffs across Antigravity execution modes.

**Refined by ADR-013, ADR-014 and ADR-016.** ADR-013 removes the `Deep Review` archetype and the `Mixed` mode, ADR-014 replaces the `native_first` strategy, and ADR-016 unifies the closure step and the launch-payload source. Where this ADR differs from those, the later ADR wins.

## Context
The prior `/plan` flow treated every request as a single `/swarm` build slice, drafted full multi-wave briefs before the user chose an execution mode, offered no cross-model pre-execution plan review, and had no mechanical test verifying that skills, onboarding examples, and rules stayed aligned with code contracts. Meanwhile, `scripts/run-blind-review.mjs` owned all headless CLI argument building and verdict parsing inline, preventing reuse for Phase 0 plan review without duplication.

## Options Considered
1. **Keep one monolithic `/plan` template and duplicate CLI spawning for plan review:** simpler initially, but causes drift between Phase 0 and Phase 4 CLI flags, wastes tokens drafting swarm briefs for solo tasks, and forces users into paid modes without warning.
2. **Fork coordinator context onto a higher-reasoning model on escalation:** appears convenient, but switching model or effort on a forked context invalidates the KV prompt cache and increases cost and latency.
3. **Adaptive 6-step `/plan` orchestrator + shared `headless-cli.mjs` + opt-in Phase 0 runner + fresh-context escalations (chosen):** tailors planning to goal and mode early, shares one zero-dependency CLI transport, isolates Phase 0 from Phase 4 enforcement state, and preserves prompt cache on the Coordinator.

## Decision

### 1. Adaptive `/plan` 6-step orchestrator
`skills/ignis-plan` organizes Phase 0 into a 6-step orchestrator backed by modular reference guides (`references/goal-archetypes.md`, `references/mode-adaptation.md`):
- **5 consolidated goal archetypes:**
  1. `Bootstrap` (greenfield setup and scaffolding)
  2. `Build/Change` (default implementation slice, composable with modifiers `+Fix`, `+Refactor`, `+Epic`, `+Replan`)
  3. `Investigate` (read-only root-cause or architecture forensics)
  4. `Deep Review` (audit/review pass without production edits)
  5. `Split Gate` (oversized scope decomposition — **never** writes an active `.ignis-swarm/active/manifest.json` because the user must pick one child slice first)
- **Early mode selection before full drafting:** Before drafting detailed wave briefs, `/plan` selects the execution mode — `Solo`, `/swarm`, `/boost` [Paid], `/teamwork` [Paid], or emergent sequential `Mixed` — taking `onboarding.json` `executionModes.paidPlan` into account so paid-only modes are labeled and never assumed.

> **Refined by ADR-013 (v1.3.0).** The archetype list above is the v1.2.0 vocabulary. Phase 0 now has three archetypes (`Bootstrap`, `Build / Change`, `Investigate`) plus the `Split Gate` stop; `Deep Review` is part of `Investigate`.
>
> The `Mixed` mode was removed. Work that needs two modes is planned as two consecutive slices.

### 2. Shared zero-dependency headless CLI runner (`scripts/lib/headless-cli.mjs`)
Extracted `buildClaudeArgs`, `buildCodexArgs`, `resolveCommand`, `invokeCli`, `invokeBackend`, `parseVerdict`, `noVerdictReason`, and `runSmokeTest` into `scripts/lib/headless-cli.mjs`. `scripts/run-blind-review.mjs` imports from `headless-cli.mjs` and re-exports `buildClaudeArgs`, `buildCodexArgs`, `parseVerdict`, and `noVerdictReason` to preserve backwards compatibility for callers and tests.

### 3. Opt-in 1-pass Phase 0 plan review runner (`scripts/run-plan-review.mjs`)
- **Validation-first order:** `parseArgs`, `validateOptions`, and `readAndValidatePlan` run **before** reading `onboarding.json`. Invalid flags, mutually exclusive `--plan` + `--stdin`, missing/empty plan input, or oversized plans (default `DEFAULT_MAX_PLAN_BYTES = 512 KiB`, overridable via `IGNIS_PLAN_REVIEW_MAX_BYTES`) always exit `1` even when `planReview.strategy` is `"disabled"`.
- **Stdin transport & default effort:** The plan text is passed on `stdin` (for `claude`, `-p` carries only the short `PLAN_REVIEW_PROMPT` `< 2 KB`, avoiding OS `argv` length limits; for `codex`, `stdin` carries `PLAN_REVIEW_PROMPT + "\n\n" + planText`). Default effort is `"medium"` (`opts.effort || planReview.effort || "medium"`).
- **Strict isolation from Phase 4 review state:** `run-plan-review.mjs` never imports or writes `scripts/broker/review-state.mjs` (`<dataDir>/blind-review/`). Phase 0 plan review is advisory and 1-pass; it cannot unlock or interfere with Phase 4's `PreToolUse` `blind-edge-hunter` gate (ADR-006).

### 4. Backwards-compatible `onboarding.json` `version: 1` additions
`scripts/broker/onboarding.mjs` extends `version: 1` with two additive, opt-in fields that default safely when absent in older configs:
- `planReview`: `{ strategy: "disabled" | "native_subagent" | "native_first" | "headless_always", headlessBackend: "claude" | "codex" | null, headlessModel: string | null, effort: "low" | "medium" | "high" | "xhigh" | "max" }` (default `strategy: "disabled"`, `effort: "medium"`).
- `executionModes`: `{ paidPlan: boolean | null }` (default `null`).
Writes strictly reject unknown top-level/nested keys and invalid model slugs (`MODEL_SLUG_RE = /^[A-Za-z0-9._:/-]{1,64}$/`). `skills/ignis-onboarding/SKILL.md` keeps neutral briefing and option labels (no `(Recommended)` or `(default)` bias), and `hooks/session-start.mjs` emits `[ignis-swarm][Phase 0 Plan Review]` notices when `planReview.strategy` is `headless_always` or `native_first`.

> **Refined by ADR-014 (v1.3.0).** The valid strategies are now `disabled`, `native_subagent`, and `headless_always`. A stored `native_first` loads as `native_subagent` and is refused on save. The Phase 0 Plan Review notice is emitted only for `headless_always`, apart from the one-line downgrade notice shown while `onboarding.json` still stores `native_first` (ADR-014, section 6).

### 5. Cache-preserving escalation subagent routing
`skills/ignis-swarm/references/model-routing.md` keeps the Coordinator at `medium` effort when executing pre-baked briefs so its prompt cache stays hot across waves. On `attack-the-premise` escalations (2 failed attempts on the same gate), the Coordinator dispatches a **fresh-context** high-reasoning specialist subagent with a concise problem packet rather than forking its own conversation — explicitly prohibiting `fork: "coordinator"` onto a different model or effort. Human pauses are reserved for slice-level Replans (`+Replan`).

### 6. Extended payload-only slash-command handoffs & doc-contract tests
Extends ADR-006's payload-only handoff convention across `/compact`, `/swarm`, `/boost`, `/teamwork`, and `/effort` (noting CLI `/effort medium` vs Desktop App model picker). `tests/doc-contracts.test.mjs` mechanically enforces inventory counts, `rules/AGENTS.md` line budget (`<= 60` lines), required anchors in `skills/ignis-plan` and `skills/ignis-swarm` (including the `fork: "coordinator"` prohibition), neutral option wording in `skills/ignis-onboarding/SKILL.md`, and schema validity of its fenced JSON save example via `parseOnboardingInput`.

## Consequences
- **Positive:** Planning adapts to task shape and user plan tier before spending tokens on full wave briefs. Phase 0 and Phase 4 share one headless CLI transport with zero duplication while keeping Phase 4's enforcement state isolated. Coordinator KV cache is preserved across waves, and documentation invariants are verified in CI.
- **Negative / Risks:** Plan review is strictly plan-text-only (`--tools ""` on Claude), so it cannot verify unstated repository facts. `executionModes.paidPlan` is self-reported in `onboarding.json` rather than probed from the host.

## Verification & Links
- **Code / Contracts:** `scripts/lib/headless-cli.mjs`, `scripts/run-blind-review.mjs`, `scripts/run-plan-review.mjs`, `scripts/broker/onboarding.mjs`, `hooks/session-start.mjs` (`buildPlanReviewNotice`), `skills/ignis-plan/`, `skills/ignis-swarm/`, `skills/ignis-onboarding/SKILL.md`
- **Tests:** `tests/plan-review-runner.test.mjs`, `tests/blind-review-runner.test.mjs`, `tests/onboarding-cli.test.mjs`, `tests/session-start.test.mjs`, `tests/doc-contracts.test.mjs`
- **Tracker:** AGYSWM-72; see also ADR-004, ADR-005, ADR-006, ADR-010

## Refined in v1.2.1
- **Configured model only for the configured backend:** `scripts/run-plan-review.mjs` applies the stored `planReview.headlessModel` only when the invoked backend equals `planReview.headlessBackend`; otherwise it uses the backend default (`opus` for Claude, none for Codex). An explicit `--model` still overrides.
- **No `effort` for Codex:** *Superseded by ADR-062: a Codex step may have an effort, and its result reports it.* A successful Codex result carries no `effort` field; the runner reports `effort` only for Claude.
- **Corrupt `onboarding.json` is named in `reason`:** when the config cannot be read, the `disabled` result's `reason` includes `onboarding.json unreadable: <message>` instead of only `strategy=disabled`.
- **Unknown stored strategy loads as `disabled`:** `loadOnboardingState` maps an unrecognized `planReview.strategy` to the default instead of failing startup; `reviewRouting.strategy` keeps strict validation.
