---
id: ADR-070
title: "The Conversation Is Told When a Worker Finishes"
status: accepted
date: 2026-12-29
superseded_by: null
issues: [AGYSWM-398]
scope: [mcp_config.json, scripts/broker/bridge.mjs, scripts/broker/server.mjs, scripts/workers/mcp-tools.mjs, scripts/workers/pool.mjs, skills/ignis-swarm/SKILL.md, skills/ignis-swarm/references/model-routing.md, README.md, tests/worker-wait.test.mjs]
---

# ADR-070: The Conversation Is Told When a Worker Finishes

**Refines ADR-020 and ADR-025 (number of tools) and ADR-044 (reported ends).**

## Context
- `worker_spawn` returns at once. The agent then called `worker_status` every 30 to 120 seconds. Each call was one more step of the main model, and the end of a worker was seen late.
- Antigravity can run an MCP tool as a background task. Measured on Antigravity CLI 1.6.5 with a test plugin: `"tools": {"<tool>": {"background": "always"}}` in the `mcp_config.json` of the plugin is read. The agent can end its turn, and the result of the call wakes it. The time limit of the server (180 s unless `timeoutSeconds` is set) also applies to a background call, and it is set per server, not per tool.
- The bridge ends a request to the daemon after 300 s, and Node's own `fetch` ends a request without headers after about the same time.

## Options Considered
1. **Go on polling `worker_status` (rejected):** it costs model steps and reports late.
2. **`wait: true` in `worker_spawn` (rejected):** it blocks the turn of the agent, covers one worker, and ends at the 300 s of the bridge.
3. **A terminal command in the background that waits (rejected):** it needs a terminal permission and the path of the plugin, and gives text of a program instead of a tool result.
4. **A background tool, `worker_wait` (chosen).**

## Decision
- **Tool:** `worker_wait` takes 1 to 20 worker ids. It ends as soon as one of them is not `starting` or `working`, and at once when one already is not. A worker that is being stopped counts as `working` until the stop is finished, so its entry in `finished` has the final `worktreeRemoved` and `worktreeError`. It answers with `finished` and `working`. An entry of `finished` is the summary of `worker_status` with an `outcome`: `answered`, `cancelled`, `failed` or `stopped`. `refusedPermission` has the kind and the reason of the last permission refused in that turn, or null, because a turn can end normally after a refusal. Only workers with a key report it; for `claude-code` it is always null. `stopReason` is the reason that ended the last turn, such as `end_turn` or `max_tokens` for a cut answer, or null when the turn gave none.
- **A start that fails:** the exit of the program does not end a worker that is `starting`. The rejection of the start does, with the real reason.
- **No work while it waits:** the change of state in the pool wakes the wait. It reads no file, runs no git and takes no model step.
- **Slices:** the daemon holds one request for 25 s and then answers `finished: []` with every id in `working`. The bridge asks again on that answer; no field is internal, and a direct client of the HTTP endpoint gets a correct answer too. The bridge ends the whole wait after 55 minutes with the same answer and a note to call again. `timeoutSeconds` is 3600 for the server; the other tools keep the 300 s of the bridge.
- **The broker ends:** after the first answer the bridge asks only the daemon that gave it and never starts another one, because the workers live in that daemon. When it is gone, the wait ends with a message that says so.
- **The request ends:** `notifications/cancelled` or the close of stdin ends the wait without an answer, and the daemon drops it when the connection closes.
- The broker has 11 worker tools now, and the model sees 8 of them.

## Consequences
- The agent goes on with other work or ends its turn, and is told once. A client that cannot run a tool in the background uses `worker_status`.
- Antigravity may ask the user once for permission to use `worker_wait`.
- With a limit of 3600 s, a call that hangs is ended by the bridge after 300 s and no longer by the host after 180 s.
- A wait asked before `worker_spawn` has answered can get `Worker not found`, as `worker_status` does.

## Verification & Links
- **Tests:** `tests/worker-wait.test.mjs`, `tests/broker-e2e.test.mjs`, `tests/workers-mcp-e2e.test.mjs`, `tests/doc-contracts.test.mjs`
- **Tracker:** AGYSWM-398
