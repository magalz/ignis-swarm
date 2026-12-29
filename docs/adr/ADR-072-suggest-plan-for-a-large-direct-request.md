---
id: ADR-072
title: "Suggest /plan for a Large Direct Request"
status: accepted
date: 2026-12-29
superseded_by: null
issues: [AGYSWM-395, AGYSWM-399]
scope: [rules/AGENTS.md, README.md]
---

# ADR-072: Suggest /plan for a Large Direct Request

**Refines ADR-011 (adaptive planning).**

## Context
- The triage of a request and the choice of a mode (Solo, `/swarm`, `/boost`, `/teamwork`) live in `skills/ignis-plan/SKILL.md`, which is read only for `/plan` or when the user asks for a plan.
- A user who writes a request directly never sees the modes, also when the request is large. In a trial of ten direct requests the agent never named them.
- Agents cannot start a slash command (ADR-006).

## Options Considered
1. **Run the whole triage for every request (rejected):** it costs a skill file and a question for each small request.
2. **A hook that measures the request (rejected):** the size of a text says little about the size of the work.
3. **One rule in `rules/AGENTS.md` (chosen):** the agent already reads that file and already looks at the code before it changes something.

## Decision
- When a direct request touches several areas, or has parts that can run in parallel, the agent says in one sentence why it is large, suggests that the user type `/plan`, and waits before it changes a file.
- A small or cohesive request goes straight to the work, with no question about modes.
- A user who declines gets the work done directly, with no second suggestion for that request. Inside `/plan` or an approved plan the rule does not apply.
- The text never says that the agent can start `/plan` or another slash command.

## Consequences
- The suggestion depends on the judgment of the model; there is no test that can prove it, only checks in Antigravity.
- The rules file stays under its limit of 60 lines.
