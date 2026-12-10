---
id: ADR-021
title: "Configurable Review Fallback Chains"
status: accepted
date: 2026-12-10
superseded_by: null
issues: [AGYSWM-164, AGYSWM-135]
scope: [scripts/lib/review-chain.mjs, scripts/broker/review-state.mjs, scripts/broker/onboarding.mjs, scripts/lib/headless-cli.mjs, scripts/broker/adapters.mjs, scripts/run-blind-review.mjs, scripts/run-acceptance-review.mjs, scripts/run-plan-review.mjs, hooks.json, hooks/pre-tool-use.mjs, hooks/subagent-gate.mjs, hooks/session-start.mjs, agents/blind-edge-hunter.md, agents/acceptance-auditor.md]
---

# ADR-021: Configurable Review Fallback Chains

**Refines ADR-005, ADR-006, ADR-008, ADR-011, and ADR-014.** Replaces single-backend review routing with an ordered 1–5 step fallback chain across `claude`, `codex`, and `agy`, adds a dedicated headless acceptance-review runner (`scripts/run-acceptance-review.mjs`), enforces a hard ban on `pro`/Hydrogen/Gemini Pro Orchestrator review models, and unifies standalone and `/swarm` execution with role-scoped review state and deterministic `PreToolUse` gating.

## Context
Prior ADRs modeled Phase 4 blind review and Phase 0 plan review around a single external CLI backend (`claude` or `codex`) with a binary fallback to a native subagent (`ADR-005`, `ADR-006`, `ADR-008`, `ADR-011`, `ADR-014`), while acceptance auditing lacked a headless runner and relied on an unconstrained native subagent. In practice, users need ordered multi-provider fallback across `claude`, `codex`, and Antigravity's `agy` CLI when quotas or binaries are unavailable, strict isolation between blind and acceptance review states, deterministic working-tree immutability checks during acceptance audits, and an unconditional guard against routing review roles to `pro`, Hydrogen, or Gemini Pro Orchestrator models.

## Options Considered
1. **Keep single-backend routing plus boolean `fallback` state (rejected):** Cannot express ordered multi-provider chains (e.g., `claude` -> `codex` -> `agy`), leaves the dead `"fallback"` state conflating unrelated failures, and provides no headless path or immutability check for acceptance auditing.
2. **Bump `onboarding.json` schema to `version: 2` and drop legacy strategies (rejected):** Breaks existing v1.x configs on upgrade and forces immediate re-onboarding before any review can run.
3. **Additive `strategy: "chain"` + `fallbackChain` on `version: 1`, single-source chain contract, `agy` headless backend, and role-scoped `swarm_handoff` gating (chosen):** Preserves backwards compatibility for v1.5 configs through deterministic translation, enforces one shared validation and ban contract across onboarding, runners, and hooks, and supports hybrid standalone vs `/swarm` handoff without losing read-only safety.

## Decision

### 1. Single-Source Chain Contract (`scripts/lib/review-chain.mjs`)
- Defines `fallbackChain` as an ordered array of `1` to `5` (`MAX_FALLBACK_CHAIN_LENGTH`) validated steps across `VALID_CHAIN_PROVIDERS = {"claude", "codex", "agy"}`.
- Validates every model slug against `MODEL_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,63}$/`, blocking leading `-` values so model slugs can never inject CLI flags.
- Enforces a hard ban on `pro`, Hydrogen, and Gemini Pro Orchestrator via `DISALLOWED_REVIEW_MODEL_PATTERNS` (`/(?:^|[:/])pro$/i`, `/hydrogen/i`, `/gemini[-_\s.]*pro[-_\s.]*orchestrator/i`) and `isDisallowedReviewModel`.
- Enforces Phase 0 strict precedence: `planReview.strategy` values `disabled` and `native_subagent` take strict precedence over any stale `fallbackChain` stored in `onboarding.json`.
- Translates legacy v1.5 routing strategies deterministically into chains ending with `agy/gemini-4-neon-high` (`DEFAULT_AGY_GEMINI_MODEL`), never `pro` or Hydrogen.
- Exports `parseAgyModelsOutput` to parse available `agy` model slugs for onboarding discovery.

### 2. Role-Scoped Review State (`scripts/broker/review-state.mjs`)
- Scopes persisted per-workspace review state into separate `blind` and `acceptance` directories so a blind diff review can never satisfy or overwrite an acceptance audit state (and vice versa).
- Subtracts the dead `"fallback"` status; valid states are `reviewed`, `empty`, `swarm_handoff`, and `blocked`.
- Requires `swarm_handoff` records to carry a valid, non-empty `allowedSwarmModels` list and gates native/swarm invocations via case-insensitive model-intersection matching against the requested model.

### 3. Onboarding (`scripts/broker/onboarding.mjs`)
- Keeps `onboarding.json` at `version: 1` and adds `strategy: "chain"` alongside `fallbackChain` for both `reviewRouting` and `planReview`.
- Exposes `storedLegacyReviewRoutingStrategy` so startup notices can report when a legacy v1.5 strategy is still stored on disk and stop once onboarding is re-saved.
- Adds `probeAgyModels()` (using `parseAgyModelsOutput`) to discover valid non-banned `agy` models during onboarding.

### 4. Headless CLI & Windows Parity (`scripts/lib/headless-cli.mjs`, `scripts/broker/adapters.mjs`)
- Adds `agy` stream-json headless execution backed by a temporary `--settings` file and `formatAgyPromptMessage` untrusted-input boundary markers.
- Applies role-specific sandboxing for `agy`: deny-all tools with an empty temporary `cwd` for blind diff and Phase 0 plan reviews; `--sandbox` with explicit deny rules for `write_file(*)`, `mcp(*)`, `execute_url(*)`, and `read_url(*)` for acceptance reviews.
- Hardens Windows `.cmd` argument quoting in `scripts/broker/adapters.mjs` to quote `,` and `;` delimiters without over-quoting `=` key-value flags, and hardens Windows blind-review test stability (`AGYSWM-135`).
- Implements `executeFallbackChain` to iterate ordered chain steps, emit hybrid `--execution-context swarm` handoffs when an `agy` segment should execute inside `/swarm`, and stop immediately on fatal `abort: true` errors without falling through to later steps.

### 5. Runners (`scripts/run-blind-review.mjs`, `scripts/run-acceptance-review.mjs`, `scripts/run-plan-review.mjs`)
- Supports hybrid standalone execution vs `/swarm` handoff with `--start-index` resume so a chain paused for `/swarm` execution can resume cleanly at the remaining steps if needed.
- Introduces `scripts/run-acceptance-review.mjs` with `snapshotWorkingTree` before and after review execution, triggering a fatal working-tree immutability abort (`abort: true`) if a reviewer mutates tracked or untracked workspace files.
- Prevents empty-diff short-circuiting when a plan artifact is present so acceptance verification still audits plan compliance even when `git diff` is empty.
- Keeps Phase 0 plan review (`scripts/run-plan-review.mjs`) state-isolated from Phase 4 review state and emits `modelHint: "inherit"` for native plan-review delegation.

### 6. Enforcement & UX (`hooks.json`, `hooks/pre-tool-use.mjs`, `hooks/subagent-gate.mjs`, `hooks/session-start.mjs`, `agents/blind-edge-hunter.md`, `agents/acceptance-auditor.md`)
- Sets `model: inherit` in both `agents/blind-edge-hunter.md` and `agents/acceptance-auditor.md` so agent definitions do not hardcode banned or stale models.
- Expands `hooks.json` `PreToolUse` matcher to `run_command|invoke_subagent|swarm` and routes `invoke_subagent`/`swarm` checks through `hooks/pre-tool-use.mjs` and `hooks/subagent-gate.mjs`.
- Enforces the `pro`/Hydrogen/Gemini Pro Orchestrator ban unconditionally for matched reviewer invocations while never blocking unrelated subagents.
- Unifies `swarm` gating to distinguish leading-`agy` chains (allowed directly when the requested model matches the leading `agy` segment) from `swarm_handoff` states (requiring fresh role-scoped state and case-insensitive `allowedSwarmModels` intersection).
- Updates `hooks/session-start.mjs` to emit concise effective-chain summaries and one-line legacy migration notices until onboarding is re-saved.

## Consequences
- **Positive:** Teams can configure resilient 1–5 step review chains across `claude`, `codex`, and `agy` with identical validation across CLI, onboarding, and hooks; blind and acceptance reviews cannot collide in state; acceptance audits fail closed on working-tree mutations; banned `pro`/Hydrogen models are blocked deterministically; and legacy v1.5 configs continue working with clear migration prompts.
- **Negative / Risks:** Running `agy` headless depends on `--settings` schema and `agy` model-list output format; upstream `agy` CLI flag or output changes will require targeted updates in `scripts/lib/headless-cli.mjs` and `parseAgyModelsOutput`. Stricter `PreToolUse` gating on `swarm` also requires callers to pass explicit allowed models rather than relying on implicit defaults.

## Verification & Links
- **Code / Contracts:** `scripts/lib/review-chain.mjs`, `scripts/broker/review-state.mjs`, `scripts/broker/onboarding.mjs`, `scripts/lib/headless-cli.mjs`, `scripts/broker/adapters.mjs`, `scripts/run-blind-review.mjs`, `scripts/run-acceptance-review.mjs`, `scripts/run-plan-review.mjs`, `hooks.json`, `hooks/pre-tool-use.mjs`, `hooks/subagent-gate.mjs`, `hooks/session-start.mjs`, `agents/blind-edge-hunter.md`, `agents/acceptance-auditor.md`
- **Tests:** `tests/review-chain.test.mjs`, `tests/review-state.test.mjs`, `tests/onboarding-cli.test.mjs`, `tests/headless-cli.test.mjs`, `tests/blind-review-runner.test.mjs`, `tests/acceptance-review-runner.test.mjs`, `tests/plan-review-runner.test.mjs`, `tests/subagent-gate.test.mjs`, `tests/session-start.test.mjs`, `tests/doc-contracts.test.mjs`
- **Tracker:** AGYSWM-164; AGYSWM-135 (Windows blind-review test stability)
