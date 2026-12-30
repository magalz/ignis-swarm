---
id: ADR-079
title: "Coding Workers of a Swarm Run on the Saved Preset"
status: accepted
date: 2026-12-30
superseded_by: null
issues: [AGYSWM-423]
scope: [scripts/workers/mcp-tools.mjs, hooks/subagent-gate.mjs, hooks/session-start.mjs, skills/ignis-swarm/SKILL.md, skills/ignis-swarm/references/model-routing.md, skills/ignis-onboarding/SKILL.md, rules/AGENTS.md]
---

# ADR-079: Coding Workers of a Swarm Run on the Saved Preset

**Changes ADR-025 (section 5: the start note) and ADR-043 (who may be added to a swarm).**

## Context
The user chooses a worker preset in Settings: provider, model, effort and sandbox. A session was told about it once, at its start, so an open session kept the old one. The coordinator of a `/swarm` could also ignore it and code with native workers, or name another model in `worker_spawn`.

## Decision
- **The preset is read at the call, never taken from the session.** `worker_spawn` has no `provider`, `model`, `effort` or `sandbox`. The pool fills them in from `onboarding.json` at each call.
- **An old client is not refused.** Antigravity keeps the tool schemas of an open session. The tool drops these four fields before the validation, also invalid ones, and its answer names them in `note`.
- **The command line keeps its flags.** `validateSpawnInput` and `POST /v1/workers/spawn` do not change: there, the user chooses.
- **The gate sends coding to the preset.** With `workers.enabled: true`, `swarm` `add` is refused unless the name is a verifier, a reviewer or `monitor` (the name rule of ADR-043). This comes before the refusal for a missing model. With the workers off, or settings that cannot be read, ADR-043 applies as before.
- **No start note.** `buildWorkersNotice` of ADR-025 is gone and nothing replaces it. `worker_spawn` itself says that the workers are off or that a key is missing.
- **A preset that fails stops the work.** The coordinator tells the user, who changes the preset or turns the workers off. No native worker and no other provider takes its place.
- Another model for one task, when the user asks for it, goes through `invoke_subagent`.

## Rejected
- Refresh the note in an open session: the model could still ignore it.
- Let the hook start the worker or change the call: a `PreToolUse` hook can only allow or deny.
- Refuse the four fields: an open session would fail until it is restarted.

## Consequences
- With the workers on there is one coding tier, so an escalation goes to `attack-the-premise` and not to another model.
- The gate reads names. A coding worker with the name of a verifier passes, and a verifier with another name is refused; the reason tells which name to use.
- `action: "model"` and `invoke_subagent` are not checked against the preset.
- When the hook cannot load its gate, a native coding worker passes, as in ADR-043.
- `worker_apply_diff` always gives the whole change since the start of the worker. Before a corrected diff is applied, the files of the first one are put away.
