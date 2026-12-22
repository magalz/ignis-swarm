---
id: ADR-033
title: "A Tool Call Whose HTTP Answer Is Lost Is Not Repeated"
status: accepted
date: 2026-12-22
superseded_by: null
issues: [AGYSWM-205]
scope: [scripts/broker/adapters.mjs]
---

# ADR-033: A Tool Call Whose HTTP Answer Is Lost Is Not Repeated

**Refines ADR-002** (item 4, the retry).

## Context
After an HTTP server sends the headers of a `tools/call`, it may already have run the tool. A body that broke off was treated as a transport error, so the broker could send the same call again, to the next server or to the command-line fallback.

## Options Considered
1. **Retry as for any transport error (rejected):** a tool with an effect could run twice.
2. **End the call with an error that is not retried (chosen).**

## Decision
- The time limit covers the body too. A body that stalls ends as `timeout`. A `tools/call` that times out is not repeated.
- A `tools/call` whose answer broke off, or is not a JSON-RPC answer, ends as `protocol`. It is not repeated and not sent to the global server or the command-line fallback. The message says that the server may have run the tool.
- For other methods the same failures stay `transport`, so a tool list still goes to the next server.
- A request of the server that carries our id, on an event stream, is not taken as the answer.

## Consequences
- The caller decides whether to repeat a call after these errors.
- Not decided here, and still repeated as in ADR-002: HTTP 5xx, a connection closed before the headers, and a stdio server that exits (AGYSWM-210).
- An event stream that stays open after the answer runs into the time limit.

## Verification & Links
- **Code / Contracts:** `scripts/broker/adapters.mjs` (`McpHttpAdapter`, `parseSseJsonRpc`), `scripts/broker/supervisor.mjs` (`call`)
- **Tests:** `tests/broker-supervisor.test.mjs`
- **Tracker:** AGYSWM-205; follow-up AGYSWM-210
