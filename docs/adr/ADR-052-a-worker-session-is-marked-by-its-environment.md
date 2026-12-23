---
id: ADR-052
title: "A Worker Session Is Marked by Its Environment"
status: accepted
date: 2026-12-23
superseded_by: null
issues: [AGYSWM-221]
scope: [scripts/workers/constants.mjs, hooks/lib.mjs]
---

# ADR-052: A Worker Session Is Marked by Its Environment

**Refines ADR-020** (the environment of a DeepSeek worker).

## Context
A DeepSeek worker is a session of `agy acp`, so the hooks of the installed plugin run in it. The session-start hook took it for a session of the user and added the notices meant for the user. The first answer of a worker could then start with the note that the project has no setup. The payload of a hook does not say that the session belongs to a worker.

## Decision
- The pool sets `IGNIS_SWARM_WORKER=1` in the environment of each worker, whatever its own environment holds.
- With exactly this value, `isInteractiveUserSession` says no, as for a subagent. The session-start hook then gives no notices for the user and runs no checks; the hint about the decision index stays. The compaction hook does not ask for `/compact`, which only a user can run.
- Nothing else reads the variable. It is a mark for text and not a security control: the command guard, the reviewer gates and the trust check of a broker config decide as without it.

## Rejected
- Recognising a worker by the gateway variables: a user can set them for their own sessions.
- Leaving the notices in and telling the worker to ignore them: this costs tokens in each worker and does not always work.

## Consequences
- A worker does not see the notices about memtrace, the broker, updates, the project setup and its state, the active plan, the backlog and the workers. A subagent does not see them either.
- A user who sets the variable for their own session loses these notices, also the one about a broker config that is not trusted. Such a config is still not loaded.

## Verification & Links
- **Code / Contracts:** `scripts/workers/constants.mjs` (`buildWorkerChildEnv`), `hooks/lib.mjs` (`isInteractiveUserSession`)
- **Tests:** `tests/workers-constants.test.mjs`, `tests/session-start.test.mjs`, `tests/compaction-watch.test.mjs`
- **Tracker:** AGYSWM-221
