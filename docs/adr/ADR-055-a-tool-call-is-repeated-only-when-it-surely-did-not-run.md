---
id: ADR-055
title: "A Tool Call Is Repeated Only When It Surely Did Not Run"
status: accepted
date: 2026-12-23
superseded_by: null
issues: [AGYSWM-210]
scope: [scripts/broker/adapters.mjs, scripts/broker/supervisor.mjs]
---

# ADR-055: A Tool Call Is Repeated Only When It Surely Did Not Run

**Refines ADR-002** (item 4, the retry) **and ADR-033**, which left this open.

## Context
After a transport error the broker sent the same `tools/call` again: to the same server, then to the global one, then to the command-line fallback. The server may already have run the tool before the connection failed. A tool with an effect, such as one that creates an issue, then ran twice.

## Options Considered
1. **Repeat after every transport error (rejected):** hides short failures, but an effect can happen twice.
2. **Never repeat (rejected):** a server that restarted or an expired session would fail a call that is safe to send again.
3. **Repeat only when the call surely did not reach the tool (chosen).**

## Decision
- A `tools/call` is repeated only after: a connection that was refused or not made in time, a host name that is not found, a server that did not start or was gone before the request was written, or HTTP 404 without a redirect to a request that carried a session id. A tool call does not follow a redirect, unless `initialize` was redirected too; then a refused connection does not count as sure.
- After any other failure the error goes to the caller and says that the server may have run the tool. This covers HTTP 5xx, a connection lost after the request was sent, a time limit, a stdio server that ends during the call, and every case we cannot place.
- The adapter marks the error (`neverRan`, false unless it is sure); the supervisor decides in one place.
- The broken connection still leaves the pool, so the next call connects again. `tools/list` changes nothing on the server and keeps the retry of ADR-002.
- While the broker stops, a failed call starts no other server and no fallback program.

## Consequences
- The agent sees more errors than before, and decides whether to repeat the call.
- A server that closes an idle connection at the moment of a call gives such an error, although the tool did not run: the two cases look the same.

## Verification & Links
- **Code / Contracts:** `scripts/broker/adapters.mjs` (`BrokerError`), `scripts/broker/supervisor.mjs` (`call`)
- **Tests:** `tests/broker-supervisor.test.mjs`, `tests/broker-timeouts.test.mjs`
- **Tracker:** AGYSWM-210
