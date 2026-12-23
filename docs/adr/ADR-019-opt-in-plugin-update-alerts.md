---
id: ADR-019
title: "Opt-In, Token-Minimal Plugin Update Alerts"
status: accepted
date: 2026-11-30
superseded_by: null
issues: [AGYSWM-139, AGYSWM-140, AGYSWM-141, AGYSWM-142, AGYSWM-143, AGYSWM-144, AGYSWM-145, AGYSWM-146, AGYSWM-194]
scope: [scripts/lib/update-check.mjs, scripts/ignis-update.mjs, scripts/broker/onboarding.mjs, hooks/session-start.mjs, hooks/command-rules.mjs, skills/ignis-onboarding/SKILL.md, rules/AGENTS.md]
---

# ADR-019: Opt-In, Token-Minimal Plugin Update Alerts

**Extends ADR-004 and updates the wizard numbering in ADR-018.** Adds opt-in release notifications at session start with zero steady-state token overhead, a rate-limit-free `HEAD` redirect check, two-file state separation, and a guarded CLI upgrade path supporting both GitHub and Marketplace installations.

## Context
Users who install `ignis-swarm` had no built-in way to learn when a newer stable release was published. Checking for updates naively—by adding a dedicated skill, calling the GitHub REST API, injecting release notes into `SessionStart`, or auto-installing in the background—would inflate every session's prompt budget, hit unauthenticated API rate limits, expose `SessionStart` to untrusted remote text, or risk clobbering local development checkouts and Marketplace-managed installs.

## Options Considered
1. **GitHub REST API (`releases/latest` JSON) + dedicated `ignis-update` skill (rejected):** Consumes the 60 req/hr unauthenticated IP rate limit, parses remote response bodies (prompt-injection surface if release notes are surfaced), and adds a 12th skill description to every session's `<skills>` block permanently.
2. **Silent background auto-upgrade or detached update daemon (rejected):** Violates ADR-004's explicit opt-in principle, risks replacing files while `ignis-broker` holds locks on Windows, and could overwrite local git checkouts without consent.
3. **Opt-in `HEAD` redirect check with token-minimal `SessionStart` directive and guarded CLI (chosen):** Zero outbound requests when off, zero tokens when disabled or current, no GitHub API quota usage, no remote body parsing, and explicit user confirmation before any install.

## Decision

### 1. Single source of truth for opt-in and hard kill switch
`onboarding.json` (`scripts/broker/onboarding.mjs`) adds a strictly validated `updateAlerts: { enabled: boolean }` section defaulting to `{ enabled: false }`. Unknown nested keys and non-boolean values are rejected on save; legacy `onboarding.json` files without `updateAlerts` normalize to `{ enabled: false }`.

Setting `IGNIS_DISABLE_UPDATE_CHECK=1` or `true` (case-insensitive) acts as a hard kill switch that guarantees zero outbound network requests from both `SessionStart` and manual `node scripts/ignis-update.mjs check` (which exits `1` with `disabledByEnv: true`).

### 2. Zero steady-state token overhead and end-of-turn UX
- **No new skill:** `skills/` remains at 11 skills so the permanent `<skills>` prompt block grows by 0 tokens.
- **No new lines in `rules/AGENTS.md`:** Line 34 is updated in-place to mention `update alerts`, keeping `rules/AGENTS.md` at 53 lines (under the 60-line doc-contract cap).
- **Zero `SessionStart` tokens when idle:** `hooks/session-start.mjs` injects nothing when alerts are disabled, `IGNIS_DISABLE_UPDATE_CHECK` is active, the session is non-interactive (subagents or `/swarm` workers), the installed version is current, the alert is snoozed or skipped, or the check is offline without a cached newer version. The check does not require `onboardingDone`, so opting in directly via `ignis-update.mjs enable` works immediately.
- **Compact ~80-token directive when an update is available:** Injects only validated semver strings, a hardcoded `https://github.com/magalz/ignis-swarm/releases/tag/v<latest>` URL, and the exact `scripts/ignis-update.mjs` path. It instructs the agent to finish the user's request first, then show a 1-line note and call `ask_question` (`is_multi_select: false`, strictly neutral options) with `"Install now"`, `"Remind me tomorrow"`, `"Skip v<latest>"`, and `"Disable update alerts"`.

### 3. Rate-limit-free `HEAD` redirect check with bounded latency
`fetchLatestVersion` (`scripts/lib/update-check.mjs`) sends `HEAD https://github.com/magalz/ignis-swarm/releases/latest` with `redirect: "manual"` and never reads a response body. Only `https:` URLs (plus `http:` on loopback hosts `127.0.0.1`, `localhost`, `::1`, `[::1]` for local tests) are accepted. On HTTP `301`, `302`, `303`, `307`, or `308`, it resolves `Location` via `new URL(location, url)` and matches the pathname against an anchored stable semver pattern (`/\/releases\/tag\/v?((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))$/`), validated through `parseStableSemver` (strict `MAJOR.MINOR.PATCH` with safe-integer segments; prereleases like `-rc.1` are rejected as `no_stable_release`).

Inside `SessionStart`, the network check runs concurrently under a `1200` ms timeout (`SESSION_CHECK_TIMEOUT_MS`) inside the hook's `3500` ms `CHECKS_DEADLINE_MS` budget (`CLI_CHECK_TIMEOUT_MS = 5000` ms for manual `check`). Cache refresh uses a 24-hour TTL (`CHECK_TTL_MS`), a 6-hour error backoff (`ERROR_BACKOFF_MS`), and backward clock-skew safety (`elapsed >= 0` required before skipping a refresh so a backward clock jump cannot freeze checks indefinitely).

### 4. Two-file state separation
Enable/disable preference stays in `~/.ignis-broker/onboarding.json`; ephemeral cache and deferrals live in `~/.ignis-broker/update-state.json` (schema v1: `version`, `lastCheckedAt`, `lastErrorAt`, `latestVersion`, `snoozeUntil`, `skippedVersions` capped at 50 unique semvers). `update-state.json` is written atomically with mode `0600`, capped at `16_384` bytes, and refuses symlinks and non-regular files on both read and write. `SessionStart` fails open silently without overwriting an invalid or symlinked state file; `scripts/ignis-update.mjs` refuses invalid/symlinked state with exit `1` on every command except `disable`, which only updates `onboarding.json` so users can always turn alerts off.

### 5. Safe CLI upgrade (`scripts/ignis-update.mjs install`)
`install` enforces a five-step safety sequence:
1. **Local dev checkout guard (`classifyInstallLocation`):** Refuses with `status: "local_checkout"` (exit `1`) if `pluginRoot` is a symlink, contains a `.git` directory or worktree/submodule pointer file (`lstatOrNull`), or its canonical parent via `fs.realpathSync.native` does not match `<homedir>/.gemini/config/plugins` (compared case-insensitively on Windows).
2. **CLI availability & Marketplace provenance (`resolveInstallTarget`):** Verifies `agy` on `PATH` (`manual_required` if absent) and queries `agy plugin list --json` (15s timeout, `cwd: os.tmpdir()`). If `ignis-swarm` reports a `source` other than `"antigravity"` matching `/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/`, it upgrades via `ignis-swarm@<source>` instead of clobbering Marketplace provenance; otherwise it falls back to `https://github.com/magalz/ignis-swarm`.
3. **Daemon stop before install:** Calls `stopDaemon(dataDir)` first to prevent Windows file locks during plugin replacement (`daemon_stop_failed` on error, also when it cannot be confirmed that the registered process is the daemon; the message says what to do, ADR-034).
4. **Bounded execution:** Runs `agy plugin install <target>` with `cwd: os.tmpdir()`, 120s timeout, and 64 KiB stdout/stderr capture caps.
5. **Post-install verification:** Re-reads `<pluginRoot>/plugin.json` via `readInstalledVersion`. If missing or corrupt, exits `1` with `status: "verify_failed"` without marking success in `update-state.json`. When the version is the same as before, for example because a Marketplace does not offer the new one yet, the result is `status: "unchanged"`, `installed: false`: exit `1` when a newer version is known, `0` otherwise. `update-state.json` stays as it is, so a snooze still holds (AGYSWM-194).

`check` and `install` read `update-state.json` again after the wait for the network or for `agy`, so a snooze, or a skip of a version that was not installed just then, made meanwhile is kept. When that second read finds the state damaged, neither writes it: `check` exits `1`, and `install` still reports what `agy` did (AGYSWM-194).

### 6. `PreToolUse` `force_ask` command guard
`hooks/command-rules.mjs` adds `installsPluginUpdate` matching `node ... ignis-update.mjs ... install` (including flags before `install` and nested shell wrappers) and returns `force_ask` with `UPDATE_INSTALL_REASON`. Non-installing subcommands (`status`, `check`, `snooze`, `skip`, `enable`, `disable`) remain unprompted. This prevents prompt injection from silently triggering a plugin download or install.

### 7. Onboarding wizard renumbering
`skills/ignis-onboarding/SKILL.md` adds strictly neutral **Q6 — Opt-In Update Alerts** (`is_multi_select: false`) to Batch 1 (Q1–Q6) and renumbers conditional Batch 2 to Q7–Q8.

## Consequences
- **Positive:** Opt-in users get reliable, low-latency update alerts with 0 token overhead when idle, no GitHub API rate-limit failures, no untrusted remote text in context, safe Windows/POSIX upgrades that preserve Marketplace provenance, and defense-in-depth confirmation before installing.
- **Negative / Risks:** Version checks track stable GitHub releases (`releases/latest`) rather than a Marketplace-specific catalog API, so a Marketplace mirror that lags behind GitHub could briefly advertise a version not yet published on that Marketplace. Users on local git checkouts must pull/update manually.

## Verification & Links
- **Code / Contracts:** `scripts/lib/update-check.mjs`, `scripts/ignis-update.mjs`, `scripts/broker/onboarding.mjs`, `hooks/session-start.mjs`, `hooks/command-rules.mjs`, `skills/ignis-onboarding/SKILL.md`, `rules/AGENTS.md`, `README.md`, `SECURITY.md`
- **Tests:** `tests/update-check.test.mjs`, `tests/update-cli.test.mjs`, `tests/onboarding-cli.test.mjs`, `tests/session-start.test.mjs`, `tests/pre-tool-use.test.mjs`, `tests/project-setup-docs.test.mjs`, `tests/doc-contracts.test.mjs`
- **Tracker:** AGYSWM-139; subtasks AGYSWM-140, AGYSWM-141, AGYSWM-142, AGYSWM-143, AGYSWM-144, AGYSWM-145, AGYSWM-146; follow-up AGYSWM-194
