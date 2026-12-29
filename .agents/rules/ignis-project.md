---
trigger: always_on
description: Project facts for this repository, kept by ignis-swarm. Commands, conventions and constraints that are hard to discover.
---
# Project brief

## Purpose
`ignis-swarm` is a zero-dependency, cross-platform Google Antigravity plugin implementing an adaptive `/plan` and contract-driven `/swarm` engineering workflow (also supporting `Solo`, `/boost`, and `/teamwork`), with BDD+TDD verification, 1-file ADR/BDR decision trails, blind diff review, lifecycle hooks, a local MCP broker daemon (`ignis-swarm_broker`), and a unified Ignis Workers Mission Control MCP App side panel (`ui://ignis-swarm/workers.html`) observing native `/swarm` workers (read-only), opt-in DeepSeek Direct API ACP workers, and Level 2 external/chain reviewers (`claude`, `codex`, `agy`).

## Commands
- Tests on this computer: only the test files of the change, `node --test --test-timeout=180000 tests/<name>.test.mjs`. Never run the full suite here: it runs in the CI of a pull request (`.github/workflows/ci.yml`), a draft one when the work is not ready (ADR-074). Push and pull request still need the user's permission; a security fix that may not be pushed yet runs its own test files, and the full suite after the user allows the push.
- Plugin validation (0 errors; the only warning allowed is the ignored root `plugin.json`): `agy plugin validate .`
- Zero inline comments check (CI gate): `node .github/scripts/check-comments.mjs hooks scripts`
- Broker diagnostics: `node scripts/ignis-broker.mjs status` and `node scripts/ignis-broker.mjs discover-mcp`
- DeepSeek ACP workers CLI: `node scripts/ignis-workers.mjs gateway --dry-run` and `node scripts/ignis-workers.mjs status`

## Layout (non-obvious locations only)
- `hooks/` and `hooks.json`: lifecycle hooks (`SessionStart`, `PreToolUse`, `PostToolUse`, `PostInvocation`, `Stop`) and `hooks/command-rules.mjs` command guard.
- `scripts/`: zero-dependency Node.js ESM CLIs (`ignis-broker.mjs`, `ignis-workers.mjs`, `ignis-update.mjs`, `ignis-workspace.mjs`, `ignis-project.mjs`, `run-blind-review.mjs`, `run-acceptance-review.mjs`, `run-plan-review.mjs`), `scripts/lib/` (including `review-chain.mjs` and async/sync `headless-cli.mjs`), `scripts/broker/`, and `scripts/workers/` (`board-aggregator.mjs`, `native-swarm.mjs`, `review-runs.mjs`, `pool.mjs`, `swarm-feed.mjs`, `mcp-tools.mjs`, `constants.mjs`).
- `ui/workers-panel.html`: single-file, zero-dependency SEP-1865 MCP App side panel served by `ignis-swarm_broker` at `ui://ignis-swarm/workers.html` (unified Mission Control across native `/swarm`, DeepSeek ACP workers, and reviewers). `scripts/workers/panel-html.mjs` puts the other scripts and styles of `ui/` (Settings, setup, Swarm tab) into it.
- `agents/`, `rules/`, `skills/`: Antigravity plugin components validated by `agy plugin validate .`.
- `.antigravity-plugin/plugin.json`: the manifest Antigravity reads. The root `plugin.json` is the same plus `icon` and `documentationUrl` for the HOL listing (ADR-068); change both together.
- `docs/adr/INDEX.md`: accepted Architecture Decision Records (1 file per decision).
- `.github/scripts/check-comments.mjs`: enforces zero inline comments across `hooks/` and `scripts/`.

## Conventions
- Pure Node.js ESM built-ins (`node:*`) with zero external dependencies and no `npm install` step.
- BDD + TDD: failing behavioral test first; assert observable behavior and mock only external boundaries.
- Zero narrative inline `//` comments in `.mjs`/`.js` files (enforced in CI for `hooks/` and `scripts/`); document architectural rationale in `docs/adr/ADR-NNN-slug.md` + `docs/adr/INDEX.md`.
- Minimal, single-slice PRs (YAGNI).

## Constraints
- Minimum runtime is Node.js >= 22 (CI matrix: Node 22, 24 & 26 on Ubuntu and Windows; Node 24 on macOS).
- Cross-platform parity (macOS, Linux, Windows) across `hooks/`, `scripts/ignis-broker.mjs`, `scripts/ignis-workers.mjs`, `scripts/ignis-update.mjs`, `scripts/broker/*`, `scripts/workers/*`, `scripts/run-plan-review.mjs`, `scripts/run-blind-review.mjs`, and `scripts/run-acceptance-review.mjs` (handle `.cmd`/`.bat` shims, `path.join`, Windows leading-slash host paths, and case-insensitive paths).
- Security boundaries (`SECURITY.md`): localhost-only broker and DeepSeek gateway with timing-safe Bearer auth; `${VAR}` expansion is global-only (never in repo-local `.agents/ignis-broker.json`); local broker configs require explicit SHA-256 trust; strict allowlisted child env for `agy acp` workers; forbidden `permissionMode: "full"` + `isolation: "shared"`; read-only `.system_generated/swarm/` observer with split `brainDir` realpath containment vs. `share`/`branch`-only git worktree validation; cooperative reviewer cancellation (atomic `.cancel` file only, no signal to a recorded process number); strict DeepSeek-only `Est. USD` cost accounting (`estimatedCostUsd: null` for native `/swarm` and reviewers); zero `innerHTML` and fixed-template `ui/message` in `ui/workers-panel.html`; secret redaction must hold across errors, probe output, native snapshots, review runs, and audit logs.
- Never report security vulnerabilities in public issues or PRs.

## Delivery
- Primary branch: `main` (`https://github.com/magalz/ignis-swarm`).
- Issue tracker and backlog: ItsAPlan (`ignis-dev.AGYSWM`).
- PRs target `main` and require all CI matrix cells, `check-comments.mjs`, `agy plugin validate`, and maintainer approval.
