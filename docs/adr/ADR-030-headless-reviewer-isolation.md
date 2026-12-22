---
id: ADR-030
title: "Headless Reviewers Are Isolated from the Plugin Hooks"
status: accepted
date: 2026-12-22
superseded_by: null
issues: [AGYSWM-184]
scope: [hooks/lib.mjs, hooks/session-start.mjs, hooks/stop-gate.mjs, scripts/lib/headless-cli.mjs]
---

# ADR-030: Headless Reviewers Are Isolated from the Plugin Hooks

**Refines ADR-005, ADR-012 and ADR-021** (section 4, fixed input markers).

## Context
- A headless `agy` reviewer loads this plugin, so its session received the plugin's notices, compaction reminder and stop checks. On 2026-12-22 (agy 1.6.2) a review without the fix ended in a compaction request instead of its verdict; the same review with the marker ended in the verdict.
- Fixed `BEGIN`/`END` lines around the untrusted input could be written inside a diff.

## Options Considered
1. **An environment variable (rejected):** it reaches the hooks, but the test runs that a reviewer starts inherit it and would silence the hooks under test.
2. **Fixed marker lines around the input (rejected):** a diff can contain them.
3. **A marker at the start of the prompt, and a random token around the input (chosen).**

## Decision
- The `agy` prompt starts with `[ignis-swarm:headless-review]` (`HEADLESS_REVIEW_MARKER`). Measured on agy 1.6.2: that text arrives in `lastUserInput` in `SessionStart`, `PreToolUse`, `PostInvocation` and `Stop`.
- With the marker, `SessionStart`, `PostInvocation` (compaction watch) and `Stop` stand down. `PreToolUse` and `PostToolUse` still apply, so the safety rules and the audit log stay.
- For `claude`, `codex` and `agy`, the input sits between `BEGIN` and `END` lines that carry a random token made for each call. `claude` receives the block on standard input and the prompt on the command line. For `codex`, the known prompt is taken from the front of the combined text and only the rest is wrapped.
- The constant lives in `hooks/lib.mjs`, because the `PreToolUse` dispatcher loads that file and must not depend on anything outside `hooks/` (ADR-006, section 3). `scripts/` therefore needs `hooks/` beside it.

## Consequences
- A user who types the marker at the start of a message turns those three hooks off for that message.
- The measurement covers one CLI version.
- The token marks the data; it does not force a model to obey the boundary.
- The Claude acceptance reviewer keeps `Bash` in v1.5.0 so it can run the tests (user's decision, 2026-12-22); `SECURITY.md` describes the risk. ADR-038 replaces this.

## Verification & Links
- **Code / Contracts:** `hooks/lib.mjs` (`HEADLESS_REVIEW_MARKER`, `isHeadlessReviewSession`), `hooks/session-start.mjs`, `hooks/stop-gate.mjs`, `scripts/lib/headless-cli.mjs` (`formatAgyPromptMessage`, `wrapUntrustedInput`, `formatCodexStdin`)
- **Tests:** `tests/headless-cli.test.mjs`, `tests/stop-gate.test.mjs`, `tests/session-start.test.mjs`, `tests/compaction-watch.test.mjs`
- **Tracker:** AGYSWM-184
