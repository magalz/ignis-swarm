---
id: ADR-025
title: "Unified Swarm and Reviewer Mission Control Board"
status: accepted
date: 2026-12-10
superseded_by: null
issues: [AGYSWM-166, AGYSWM-167, AGYSWM-168, AGYSWM-169, AGYSWM-170, AGYSWM-171, AGYSWM-172, AGYSWM-173, AGYSWM-174, AGYSWM-175, AGYSWM-193]
scope: [scripts/workers/constants.mjs, scripts/workers/pool.mjs, scripts/workers/native-swarm.mjs, scripts/workers/review-runs.mjs, scripts/workers/board-aggregator.mjs, scripts/workers/mcp-tools.mjs, scripts/broker/server.mjs, scripts/lib/headless-cli.mjs, scripts/run-plan-review.mjs, scripts/run-blind-review.mjs, scripts/run-acceptance-review.mjs, hooks/session-start.mjs, ui/workers-panel.html, skills/ignis-swarm/SKILL.md, skills/ignis-swarm/references/model-routing.md, README.md, SECURITY.md]
---

# ADR-025: Unified Swarm and Reviewer Mission Control Board

**Extends ADR-020 and ADR-021.** Upgrades the Ignis Workers MCP App side panel (`ui://ignis-swarm/workers.html`) and `ignis-swarm_broker` snapshot pipeline into a unified Mission Control board observing Native Antigravity `/swarm` workers (read-only), DeepSeek Direct API ACP workers (full control), and Level 2 external/chain reviewers (`claude`, `codex`, `agy` with live streaming and cooperative PID-safe cancellation) under an additive `version: 1` contract with strictly DeepSeek-only API cost accounting.

## Context
ADR-020 introduced `ui://ignis-swarm/workers.html` and 9 worker tools inside `ignis-swarm_broker`, but the board only surfaced DeepSeek ACP workers from `WorkerPool`. During real `/swarm` runs, Native Antigravity `/swarm` workers (persisted by the host under `.system_generated/swarm/` and `.system_generated/logs/transcript.jsonl`) and Phase 0 / Phase 4 headless review runners (`scripts/run-plan-review.mjs`, `scripts/run-blind-review.mjs`, `scripts/run-acceptance-review.mjs`) executed outside the panel with no unified telemetry, no live streaming or safe UI cancellation for external/chain reviewers, and no automatic panel launch when DeepSeek workers were disabled or `DEEPSEEK_API_KEY` was unset. At the same time, Antigravity native quota workers and external/chain reviewers do not bill per-token DeepSeek API USD, so applying USD cost calculations outside `source === "deepseek"` would misrepresent user spend.

## Options Considered
1. **Add separate MCP servers, tools, or side panels for native swarms and reviewers (rejected):** Breaks the frozen plugin inventory (`11 skills, 4 agents, 1 rule, 5 hooks, 1 MCP server`), adds permanent tool/skill prompt overhead, and fragments monitoring across multiple panels.
2. **Write to `.system_generated/swarm/*` or hijack `sidecar://swarm/swarm_board/` to control native workers (rejected):** Violates host boundaries on an undocumented internal format, risks corrupting Antigravity swarm state, and fails closed security guarantees.
3. **Cancel external reviewers directly from the broker via raw `SIGKILL`/`taskkill` on recorded PIDs (rejected):** Risks PID-reuse collateral damage, skips `finally` cleanup of temporary settings/MCP directories on Windows, and lets `executeFallbackChain` advance to the next fallback step after a user-initiated cancel.
4. **Aggregate all three sources in `BoardAggregator` under an additive `version: 1` snapshot with strict read-only native boundaries, DeepSeek-only USD accounting, and cooperative cancel-marker telemetry (chosen):** Preserves the exact 9 worker tools and zero-dependency Node.js >= 22 ESM design, keeps sync review exports 100% backwards-compatible, and delivers live unified visibility even when DeepSeek is disabled.

## Decision

### 1. Additive `version: 1` Unified Snapshot & `BoardAggregator` (`scripts/workers/board-aggregator.mjs`, `scripts/workers/constants.mjs`, `scripts/workers/pool.mjs`)
- Keep `snapshot.version === 1` and the exact 9 broker worker tools (`worker_board`, `worker_spawn`, `worker_send`, `worker_cancel`, `worker_status`, `worker_apply_diff`, `worker_stop`, plus app-only `worker_ui_snapshot` and `worker_ui_action`) with zero new MCP servers, skills, or external dependencies.
- Extract `boundSnapshotPayload(payload, maxBytes = MAX_SNAPSHOT_BYTES)` (`512 KiB`) from `scripts/workers/pool.mjs` into `scripts/workers/constants.mjs` so both `WorkerPool` and `BoardAggregator` enforce one strict 5-stage trim order: (1) `selected.events` tail binary search -> (2) `swarm.boardMessages` tail binary search -> (3) `selected.review.outputPreview` -> (4) `selected.diff.patch`, `stat`, and `files` -> (5) `workers[].lastResponsePreview` and `lastError`.
- Merge `WorkerPool` (`source: "deepseek"`), `readNativeSwarmSnapshot` (`source: "native"`), and `readReviewRunsSnapshot` (`source: "reviewer"`) in `BoardAggregator.snapshot()`, always returning the full `workers[]` roster and echoing validated `sourceFilter` (`"all" | "deepseek" | "native" | "reviewer"`) so `ui/workers-panel.html` filters client-side with accurate filter-pill counts.
- Preserve empty-pool pass-through: when DeepSeek workers are disabled or `DEEPSEEK_API_KEY` is unset (including `WorkerError("config")`), `BoardAggregator` returns an idle gateway and zero DeepSeek totals while still merging Native `/swarm` workers and Reviewers cleanly.
- Prefix non-DeepSeek board item IDs via strict regex validation (`parseBoardItemId`, `validateBoardItemId`, `SWARM_ID_RE`, `NATIVE_MEMBER_ID_RE`, `REVIEW_RUN_ID_RE`) to prevent path traversal and ID collisions across sources.

### 2. Strict DeepSeek-Only API Cost Boundary
- `usage.estimatedCostUsd` and `totals.estimatedCostUsd` apply **exclusively** to `source === "deepseek"` workers.
- Native `/swarm` workers and external/chain reviewers always carry `usage.estimatedCostUsd: null` at write time (`review-runs.mjs`), read time (`native-swarm.mjs`, `review-runs.mjs`), aggregation (`BoardAggregator`), and UI rendering (`ui/workers-panel.html` renders `DeepSeek Est. USD` and per-card `Est. $...` strictly when `worker.source === "deepseek"`, never rendering `$` or `Est. USD` on Native or Reviewer cards).

### 3. Read-Only Native `/swarm` Observer & Split Filesystem Security Boundary (`scripts/workers/native-swarm.mjs`)
- Read `.system_generated/swarm/{swarm.json,members.json,plan.json,board.jsonl}` and `.system_generated/logs/transcript.jsonl` strictly read-only, degrading gracefully on missing or malformed host files.
- Enforce `fs.realpathSync` containment strictly inside `brainDir` (`resolveSafeBrainPath`) for all host swarm metadata and transcripts, refusing symlinks or junctions that escape `brainDir`.
- Validate `member.workspace` separately and **only** for `workspace_mode` `"share"` or `"branch"` (skipping `"inherit"`): normalize Windows leading-slash host paths via `normalizeHostPath` (e.g., `"/C:/..."` -> `"C:/..."`), verify an existing directory and valid `gitToplevel`, and run `diffWorktree` read-only only for the selected native worker with a `2000ms` TTL cache (`diffCache`).
- Cap `transcript.jsonl` `PLANNER_RESPONSE` token scans to the tail `512 KiB` (`MAX_TRANSCRIPT_TAIL_BYTES`) cached in a 64-entry LRU keyed by `(realPath, mtimeMs, size)`.
- Redact broker `.env` secrets across native goals, tasks, threads, board messages, previews, and diffs via `redactSecretValues`.

### 4. Level 2 Async Review Streaming, Fail-Open Telemetry & Cooperative PID-Safe Cancel (`scripts/lib/headless-cli.mjs`, `scripts/workers/review-runs.mjs`, `scripts/run-*-review.mjs`)
- Add `invokeCliAsync`, `invokeBackendAsync`, and `executeFallbackChainAsync` alongside 100% backwards-compatible synchronous exports (`invokeCli`, `invokeBackend`, `executeFallbackChain`, `runSmokeTest`, `runPlanReview`, `runBlindReview`, `runAcceptanceReview`), sharing pure prompt/parsing/formatting helpers inside each runner to prevent drift.
- Persist atomic `0o600` run records under `<dataDir>/review-runs/<runId>.json` (resolved via shared `brokerDataDir(brokerHome())`) with `400ms` throttled stream flushes, immediate flushes on state transitions, 5x Windows/POSIX `EPERM`/`EBUSY`/`EACCES` retry backoff (`10..80ms`), stale-PID reconciliation (`state: "blocked"` when both `runnerPid` and `childPid` are dead), and TTL (`24h`) / count (`MAX_REVIEW_RUNS = 20`) pruning that always preserves active `"running"` runs.
- The states of a run are `running`, `passed`, `issues`, `blocked`, `handoff` and `cancelled`. `handoff` means that the step was given to a swarm worker: it is a finished state and not a failure. Old records are pruned when the panel reads them and when a review starts (AGYSWM-193).
- Mask secrets in what a review CLI prints before it is stored or shown. The environment variables that count as secrets are found with the audit log's own rule for names, so there is no second list. `PWD` and `OLDPWD` are left out, because that rule reads `pwd` as "password" and every path would be masked (AGYSWM-193).
- Keep telemetry strictly fail-open: an unwritable `IGNIS_BROKER_DATA` directory never changes exit codes or stdout JSON/text of any review runner, and `run-blind-review.mjs` retains its diff-only isolation boundary.
- Implement cooperative PID-safe cancellation: `cancelReviewRun` atomically writes `<runId>.cancel`, transitions `<runId>.json` to `"cancelled"`, and signals no process (ADR-048). Inside the runner, `watchCancel(abortController)` detects `.cancel` (it looks every `200ms`), aborts `invokeCliAsync` with full process-tree cleanup (`taskkill /T /F` on Windows, process-group kill on POSIX), guarantees `finally` temp-dir cleanup in `invokeBackendAsync`, halts `executeFallbackChainAsync` without advancing to step `i + 1` (ADR-048 names one exception), and enforces a monotonic terminal guard so `"cancelled"` is never overwritten by `"blocked"`.

### 5. Capability-Gated Unified MCP App UI & Unconditional Phase 1 Auto-Open (`ui/workers-panel.html`, `skills/ignis-swarm/SKILL.md`, `hooks/session-start.mjs`)
- Route `worker_ui_action` strictly by source and `worker.capabilities`: DeepSeek supports `send`/`cancel`/`stop` (`cancel` only while a turn runs, ADR-049); running Reviewers support `cancel` only; Native workers reject all mutating actions as read-only.
- Maintain all UI security invariants in `ui/workers-panel.html`: zero `innerHTML`/`outerHTML`/`insertAdjacentHTML`, zero external `http(s)://` URLs, single in-flight `worker_ui_snapshot` lock, fixed metadata-only `ui/message` payloads, and `com.google.antigravity/toggle-aux-pane` (`fileView`) diff clicks for both DeepSeek and Native workers.
- Emit a single-read `[ignis-swarm][Workers]` notice from `hooks/session-start.mjs` (`buildWorkersNotice`) on interactive sessions when `onboarding.workers.enabled === true`.
- Instruct the `/swarm` Coordinator (`skills/ignis-swarm/SKILL.md` Phase 1) to invoke `worker_board` unconditionally at swarm startup alongside native `open_board` so the unified `aux_pane` opens automatically regardless of DeepSeek configuration.

## Consequences
- **Positive:** Operators observe Native `/swarm` workers, DeepSeek ACP workers, and Level 2 external/chain reviewers in one hardened side panel with live streaming, read-only native worktree diffs, safe cooperative reviewer cancellation, accurate DeepSeek-only API cost reporting, and zero added dependencies or plugin inventory growth.
- **Negative / Risks:** `.system_generated/swarm/*.json(l)` and `transcript.jsonl` are undocumented Antigravity host internals; future host schema changes could degrade native observation until parser field mappings are updated (mitigated by strict read-only defensive parsing). Cooperative reviewer cancellation relies on `watchCancel` polling (`200ms` latency), so the runner itself cleans up its temporary directories.

## Verification & Links
- **Code / Contracts:** `scripts/workers/constants.mjs`, `scripts/workers/pool.mjs`, `scripts/workers/native-swarm.mjs`, `scripts/workers/review-runs.mjs`, `scripts/workers/board-aggregator.mjs`, `scripts/workers/mcp-tools.mjs`, `scripts/broker/server.mjs`, `scripts/lib/headless-cli.mjs`, `scripts/run-plan-review.mjs`, `scripts/run-blind-review.mjs`, `scripts/run-acceptance-review.mjs`, `hooks/session-start.mjs`, `ui/workers-panel.html`, `skills/ignis-swarm/SKILL.md`, `skills/ignis-swarm/references/model-routing.md`, `README.md`, `SECURITY.md`
- **Tests:** `tests/workers-constants.test.mjs`, `tests/workers-pool.test.mjs`, `tests/workers-native-swarm.test.mjs`, `tests/workers-review-runs.test.mjs`, `tests/headless-cli.test.mjs`, `tests/review-runs-integration.test.mjs`, `tests/workers-board-aggregator.test.mjs`, `tests/workers-mcp-e2e.test.mjs`, `tests/session-start.test.mjs`, `tests/workers-ui.test.mjs`, `tests/doc-contracts.test.mjs`
- **Verification:** `node --test --test-timeout=180000 tests/*.test.mjs` (`2367 pass / 0 fail / 23 platform skips`), `node .github/scripts/check-comments.mjs hooks scripts` (`exit 0`), `agy plugin validate --strict .` (`skills 11 · agents 4 · rules 1 · hooks 5 · mcpServers 1 · sidecars 0`, `Validation passed`)
- **Tracker:** ItsAPlan `ignis-dev.AGYSWM` — Epic `AGYSWM-166`; subtasks `AGYSWM-167`, `AGYSWM-168`, `AGYSWM-169`, `AGYSWM-170`, `AGYSWM-171`, `AGYSWM-172`, `AGYSWM-173`, `AGYSWM-174`, `AGYSWM-175`
