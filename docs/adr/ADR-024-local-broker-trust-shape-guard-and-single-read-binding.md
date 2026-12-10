---
id: ADR-024
title: "Local Broker Trust Servers Shape Guard and Single-Read Hash-Summary Binding"
status: accepted
date: 2026-12-10
superseded_by: null
issues: [AGYSWM-67]
scope: [scripts/broker/trust.mjs, scripts/broker/config.mjs, scripts/ignis-broker.mjs]
---

# ADR-024: Local Broker Trust Servers Shape Guard and Single-Read Hash-Summary Binding

**Refines ADR-007.** Enforces a plain-object `servers` (and optional `defaults`) shape check inside `trustLocalConfig` before recording trust, binds `cmdTrust`'s redacted summary to the exact parsed bytes that were hashed, shares `validateServersShape` across global and daemon-side local config loading, and writes `servers.json` via `writePrivateFileAtomic`.

## Context
- ADR-007 required `trustLocalConfig` (`scripts/broker/trust.mjs`) to verify that `.agents/ignis-broker.json` was a JSON object, but did not check that `servers` was present and a plain object (or that `defaults`, when present, was a plain object). A config using `"mcpServers"` (copied from Antigravity/Claude MCP config) or a non-object `servers` value could be trusted and only fail or silently load zero servers later.
- `cmdTrust` (`scripts/ignis-broker.mjs`) called `trustLocalConfig` and then re-read `.agents/ignis-broker.json` from disk to render `describeServers`, introducing a TOCTOU window where the displayed server list could differ from the hashed bytes stored in `trusted-local-configs.json`.
- `readServersFile` and daemon-side `resolveConfig` (`scripts/broker/config.mjs`) lacked a shared shape guard for malformed `servers` or `defaults` fields in global `servers.json` or pre-trusted local configs, and `writeServersFile` did not tighten existing file permissions to `0600` on POSIX.

## Options Considered
1. **Validate `servers` only in `resolveConfig` and keep `trustLocalConfig` permissive (rejected):** Lets users trust broken or `"mcpServers"` configs without immediate feedback and leaves the `cmdTrust` double-read TOCTOU window open.
2. **Accept `"mcpServers"` as an alias for `"servers"` in local configs (rejected):** Splits the broker config schema across two top-level keys and complicates trust/audit tooling.
3. **Strict shape guard in `trustLocalConfig` with `"mcpServers"` hint, single-read `{ path, sha256, parsed }` return, shared `validateServersShape`, and `writePrivateFileAtomic` (chosen):** Catches misconfigured local configs at trust time with a direct fix hint, guarantees hash-summary binding in one read, and enforces the same object invariants in the daemon and CLI.

## Decision

### 1. Shape guard and single-read return in `trustLocalConfig`
`trustLocalConfig` (`scripts/broker/trust.mjs`) reads the target file once into `bytes`, parses with `parseObject` (`isPlainObject(parsed)`), and runs `validateLocalTrustShape(parsed, file)` before writing `trusted-local-configs.json`:
- requires an own `servers` property that is a plain object; if `servers` is missing and `"mcpServers"` is present, throws an actionable error (`missing "servers" object (found "mcpServers"; use "servers" instead)`);
- if `defaults` is present, requires `isPlainObject(parsed.defaults)`.

On success, `trustLocalConfig` returns `{ path, sha256, parsed }` computed from that exact `bytes` buffer.

### 2. Hash-summary binding in `cmdTrust`
`cmdTrust` (`scripts/ignis-broker.mjs`) passes the `parsed` object returned by `trustLocalConfig` directly to `describeServers(parsed)` without re-reading the file from disk. The server summary printed to the user is guaranteed to reflect the exact bytes whose SHA-256 was recorded in the trust store.

### 3. Shared `validateServersShape` and `0600` atomic writes
- `validateServersShape(parsed, filePath)` (`scripts/broker/config.mjs`) enforces that the top-level value is a plain object and that `servers` and `defaults` (when present) are plain objects.
- `readServersFile` and `resolveConfig` both call `validateServersShape`:
  - a malformed global `servers.json` throws an error with `err.kind = "config"`;
  - a malformed pre-trusted local config sets `localConfigError` (`invalid local config ...`) and falls back to the global config alone.
- `writeServersFile` writes via `writePrivateFileAtomic` (`scripts/lib/common.mjs`), ensuring new and existing `servers.json` files are tightened to mode `0600` on POSIX.

## Consequences
- **Positive:** Misconfigured local configs (including `"mcpServers"` copy-paste errors) are rejected before entering the trust store; `cmdTrust` eliminates the TOCTOU window between hashing and displaying trusted servers; malformed global or pre-trusted local configs fail cleanly with consistent diagnostics; and `servers.json` maintains `0600` permissions on POSIX.
- **Negative / Risks:** A minimal local config that previously relied on omitting `"servers"` to override only `"defaults"` must now include `"servers": {}` before `ignis-broker trust` will accept it.

## Verification & Links
- **Code / Contracts:** `scripts/broker/trust.mjs` (`validateLocalTrustShape`, `trustLocalConfig`), `scripts/ignis-broker.mjs` (`cmdTrust`), `scripts/broker/config.mjs` (`validateServersShape`, `resolveConfig`, `readServersFile`, `writeServersFile`)
- **Tests:** `tests/broker-trust.test.mjs`, `tests/broker-trust-cli.test.mjs`, `tests/broker-config-spill.test.mjs`
- **Tracker:** AGYSWM-67; see also ADR-007
