---
id: ADR-041
title: "JSON Messages End at a Newline Only"
status: accepted
date: 2026-12-22
superseded_by: null
issues: [AGYSWM-228, AGYSWM-239]
scope: [scripts/lib/json-lines.mjs, scripts/broker/bridge.mjs, scripts/broker/adapters.mjs, scripts/workers/acp-client.mjs, scripts/review-tools-server.mjs]
---

# ADR-041: JSON Messages End at `\n` Only

**Refines ADR-001, ADR-020 and ADR-038** (reading messages).

## Context
Node 24 and 26 end a `readline` line also at U+2028 and U+2029, which JSON allows unescaped in a string. Such a message was cut in two and never answered.

## Decision
- The bridge, the adapter for stdio servers, the worker client and the review tools server read messages with `readLines` of `scripts/lib/json-lines.mjs`. It splits at `\n` only.
- `readline` stays only for stderr.
- A lone `\r` no longer ends a message.
- A stream that closes without an end counts as ended, so a pending call fails after the short fallback time instead of its full timeout.

## Consequences
- Our side writes messages with `jsonLine` of the same module, which escapes U+2028 and U+2029, so a program that reads with `readline` gets them whole (AGYSWM-239).

## Verification & Links
- **Code / Contracts:** `scripts/lib/json-lines.mjs` (`readLines`, `jsonLine`), `scripts/broker/bridge.mjs`, `scripts/broker/adapters.mjs` (`McpStdioAdapter`), `scripts/workers/acp-client.mjs`, `scripts/lib/headless-cli.mjs`, `scripts/review-tools-server.mjs`
- **Tests:** `tests/json-lines.test.mjs`
- **Tracker:** AGYSWM-228, AGYSWM-239
