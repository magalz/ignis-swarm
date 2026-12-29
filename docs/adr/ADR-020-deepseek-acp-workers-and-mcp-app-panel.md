---
id: ADR-020
title: "DeepSeek ACP Worker Pool, Loopback Gateway Shim, and MCP App Side Panel"
status: accepted
date: 2026-12-09
superseded_by: null
issues: [AGYSWM-149, AGYSWM-150, AGYSWM-151, AGYSWM-152, AGYSWM-153, AGYSWM-154, AGYSWM-155, AGYSWM-156, AGYSWM-157, AGYSWM-158, AGYSWM-159]
scope: [scripts/workers/deepseek-gateway.mjs, scripts/workers/acp-client.mjs, scripts/workers/constants.mjs, scripts/workers/worktree.mjs, scripts/workers/pool.mjs, scripts/workers/mcp-tools.mjs, scripts/ignis-workers.mjs, scripts/broker/server.mjs, scripts/broker/onboarding.mjs, ui/workers-panel.html, skills/ignis-swarm/SKILL.md, skills/ignis-swarm/references/model-routing.md, skills/ignis-onboarding/SKILL.md, README.md, SECURITY.md]
---

# ADR-020: DeepSeek ACP Worker Pool, Loopback Gateway Shim, and MCP App Side Panel

**Extends ADR-001, ADR-003, ADR-004, and ADR-009.** Adds an opt-in DeepSeek Direct API coding worker pool managed by `ignis-swarm_broker`, backed by an unmodified `agy acp` client, a loopback OpenAI-to-DeepSeek translation shim, isolated git worktrees, and a zero-dependency SEP-1865 MCP App side panel.

## Context
During `/swarm` waves, users on Google AI Pro/Ultra Antigravity sessions may want to offload high-volume coding worker execution to DeepSeek's Direct API (`https://api.deepseek.com`) without spending Gemini quota on worker turns and while remaining strictly ToS-compliant (zero Google OAuth token extraction or proxying). Running unmodified `agy acp` directly against DeepSeek's API fails on protocol and parameter mismatches (`agy v1.5.20` `/v1/models` expectations, `max_completion_tokens`, reasoner parameter restrictions, and multi-turn `reasoning_content` replay), while exposing worker telemetry and controls in Antigravity requires a safe, self-contained MCP App surface that cannot inject untrusted worker output into the Coordinator's context.

## Options Considered
1. **Extract or proxy Google AI Pro/Ultra OAuth credentials into worker processes (rejected):** Violates Terms of Service and security boundaries, and still consumes Gemini quota.
2. **Point `agy acp` directly at `https://api.deepseek.com` without a local shim (rejected):** Breaks on `agy v1.5.20` model discovery/ordering, sends `max_completion_tokens` and unsupported parameters to `deepseek-reasoner`, and drops `reasoning_content` across multi-turn tool calls.
3. **Add a second standalone MCP server and dedicated worker skill (rejected):** Expands the plugin inventory beyond `11 skills, 4 agents, 1 rule, 5 hooks, and 1 MCP server`, duplicates broker daemon lifecycle/auth/port handling, and adds permanent `<skills>` prompt overhead to every session.
4. **Host a loopback DeepSeek gateway shim, persistent unmodified `agy acp` pool, and single-file SEP-1865 MCP App inside `ignis-swarm_broker` (chosen):** Preserves zero-dependency Node.js >= 22 ESM architecture and plugin inventory, keeps OAuth completely untouched, enforces deterministic permission/worktree boundaries, and renders live telemetry in a hardened side panel.

## Decision

### 1. Loopback Gateway Shim (`scripts/workers/deepseek-gateway.mjs`)

Since ADR-058 the gateway serves several providers, with one route and one token per worker.

- Binds exclusively to `127.0.0.1:0` with timing-safe Bearer token authentication and a `16 MiB` request body cap.
- Serves `/v1/models` returning `deepseek-chat` (`131072` context / `8192` max output) first, followed by `deepseek-reasoner` (`131072` context / `65536` max output), satisfying `agy v1.5.20` model selection requirements.
- Translates `max_completion_tokens` to clamped `max_tokens` and strips unsupported sampling/penalty parameters for `deepseek-reasoner`.
- Maintains a bounded LRU + TTL cache for `reasoning_content` replay keyed by all emitted `tool_calls[].id` values, and never fabricates an empty string (`""`) on cache miss.
- Streams upstream responses via live SSE passthrough, propagates client aborts to cancel upstream DeepSeek requests, and redacts secrets from errors and logs.

### 2. Persistent Unmodified `agy acp` Client & Security Boundaries (`scripts/workers/acp-client.mjs`, `scripts/workers/constants.mjs`, `scripts/workers/worktree.mjs`)
- Drives unmodified `agy acp` over stdio using the ACP JSON-RPC 2.0 lifecycle: `initialize` -> `session/new` -> `session/set_model` -> optional `session/set_mode` -> `session/prompt` / `session/cancel`.
- Constructs a strictly allowlisted child environment (`buildWorkerChildEnv`) so unrelated host environment variables and credentials are not inherited by workers.
- Enforces a deterministic fail-closed `session/request_permission` gate evaluated by permission kind and `path.relative` workspace containment.
- Isolates workers by default in detached git worktrees (`scripts/workers/worktree.mjs`), computing previews, checks, and patches via a scratch `GIT_INDEX_FILE` + `git add -N` + `--binary` diff/check/apply so untracked and binary files are handled cleanly without mutating the worktree index.
- Rejects the unsafe combination `permissionMode: "full"` with `isolation: "shared"`.
- Explicitly documents the accepted risk on Windows or when `sandbox: false`: a worker running as the same OS user can read user-readable `~/.ignis-broker/.env` and `daemon.json`; `SECURITY.md` therefore recommends `sandbox: true` with `isolation: "worktree"`.

### 3. Zero-Dependency Single-File SEP-1865 MCP App Side Panel (`ui/workers-panel.html`)
- Ships as a single self-contained HTML file with zero external `http(s)://` URLs, an embedded Ignis flame SVG, and Antigravity host CSS variable theming.
- Builds all DOM nodes exclusively via `document.createElement` and `textContent` (zero `innerHTML`) to eliminate DOM XSS from worker output.
- Guards background refreshes with a single in-flight `worker_ui_snapshot` polling lock.
- Displays explicit `Est. USD` cost estimates derived from reported token usage.
- Applies a prompt-injection defense on `ui/message`: only fixed, metadata-only control summaries are sent back to the host chat—raw DeepSeek output is never forwarded to the Coordinator.

### 4. Reusing `ignis-swarm_broker` MCP Server (`scripts/broker/server.mjs`, `scripts/workers/mcp-tools.mjs`, `scripts/workers/pool.mjs`)
- Hosts all 11 worker MCP tools directly in `ignis-swarm_broker`: 8 model-visible tools (`worker_board`, `worker_spawn`, `worker_send`, `worker_cancel`, `worker_status`, `worker_wait` of ADR-070, `worker_apply_diff`, `worker_stop`) and 3 app-only tools (`worker_ui_snapshot`, `worker_ui_action`, `worker_ui_settings` of ADR-061, with `visibility: ["app"]`).
- Serves `ui://ignis-swarm/workers.html` with MIME type `text/html;profile=mcp-app`, exposes authenticated `/v1/workers/*` HTTP routes for `scripts/ignis-workers.mjs`, and extends broker idle-shutdown logic to stay alive while workers are active while preserving unapplied worktrees on daemon shutdown.
- Preserves the exact plugin inventory (`11 skills, 4 agents, 1 rule, 5 hooks, and 1 MCP server`) and zero-dependency Node.js >= 22 ESM architecture.

## Consequences
- **Positive:** Teams can run parallel DeepSeek Direct API coding workers from unmodified Antigravity sessions with zero OAuth extraction, zero Gemini worker token spend, isolated binary-safe git diffs, deterministic permission enforcement, and a live hardened side-panel dashboard without adding dependencies or extra MCP servers.
- **Negative / Risks:** Running with `sandbox: false` (or on Windows where OS-level user isolation is weaker) leaves `~/.ignis-broker/.env` and `daemon.json` readable to a compromised worker process; users should keep `sandbox: true` and `isolation: "worktree"`. The loopback shim also couples model metadata and parameter translation to DeepSeek's API and `agy` ACP client behavior, requiring targeted updates if either upstream contract changes.

## Verification & Links
- **Code / Contracts:** `scripts/workers/deepseek-gateway.mjs`, `scripts/workers/acp-client.mjs`, `scripts/workers/constants.mjs`, `scripts/workers/worktree.mjs`, `scripts/workers/pool.mjs`, `scripts/workers/mcp-tools.mjs`, `scripts/ignis-workers.mjs`, `scripts/broker/server.mjs`, `scripts/broker/onboarding.mjs`, `ui/workers-panel.html`, `skills/ignis-swarm/SKILL.md`, `skills/ignis-swarm/references/model-routing.md`, `skills/ignis-onboarding/SKILL.md`, `README.md`, `SECURITY.md`
- **Tests:** `tests/workers-constants.test.mjs`, `tests/workers-gateway.test.mjs`, `tests/workers-worktree.test.mjs`, `tests/workers-acp-client.test.mjs`, `tests/workers-pool.test.mjs`, `tests/workers-ui.test.mjs`, `tests/workers-cli.test.mjs`, `tests/workers-mcp-e2e.test.mjs`, `tests/onboarding-cli.test.mjs`, `tests/doc-contracts.test.mjs`
- **Tracker:** AGYSWM-149; subtasks AGYSWM-150, AGYSWM-151, AGYSWM-152, AGYSWM-153, AGYSWM-154, AGYSWM-155, AGYSWM-156, AGYSWM-157, AGYSWM-158, AGYSWM-159
