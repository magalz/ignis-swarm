---
id: ADR-073
title: "The Panel Opens Beside the Conversation and Shows Its Workers"
status: accepted
date: 2026-12-29
superseded_by: null
issues: [AGYSWM-393]
scope: [scripts/workers/mcp-tools.mjs, scripts/workers/pool.mjs, scripts/workers/board-aggregator.mjs, scripts/broker/server.mjs, ui/workers-panel.html, README.md, tests/workers-pool.test.mjs, tests/workers-board-aggregator.test.mjs, tests/workers-mcp-e2e.test.mjs, tests/workers-ui.test.mjs]
---

# ADR-073: The Panel Opens Beside the Conversation and Shows Its Workers

**Refines ADR-025 §5 (opening of the panel) and ADR-071 (which card opens by itself).**

## Context
- Only `worker_board` opened the panel. A worker started with `worker_spawn` outside a swarm was not visible until the user asked for the panel.
- One broker serves all conversations, so the panel listed the workers of every conversation together.
- Measured on Antigravity 1.6.5: a tool with `_meta.ui.resourceUri` and an `aux_pane` entrypoint opens its page beside the conversation when the agent calls it. With `"tabKey": "resourceUri"`, two tools with the same resource share one tab, and a second call updates that tab. The menu of plugins has one entry for both tools and calls the first one in the catalog, with `{}`.
- Every `tools/call`, of the agent and of the panel, has `params._meta["antigravity.google/conversation_id"]`. A call of the agent also has `antigravity.google/root_conversation_id`, which is the main conversation when a subagent calls. A page that is opened in full width is in no conversation.

## Options Considered
1. **Ask the agent to call `worker_board` after each spawn (rejected):** one more call each time, and the agent can forget it.
2. **Take the conversation from an argument of the tool (rejected):** the model would have to know it, and could give a wrong one.
3. **Give the id of the conversation to the panel, which compares (rejected):** the panel and the model do not need the id.
4. **The broker reads the metadata, compares, and answers yes, no or unknown (chosen).**

## Decision
- **Opening:** `worker_board` and `worker_spawn` have the `aux_pane` entrypoint with `tabKey: "resourceUri"`. Only `worker_board` has the `global` one, and it stays before `worker_spawn` in the catalog, because the menu calls the first tool.
- **Conversation of a worker:** the pool keeps it in memory, from the metadata of the spawn: the root id, else the conversation id. An id must have only letters, digits, `-` and `_`, at most 128 characters. Any other value counts as none. It is never read from the arguments and never written to disk.
- **Answers:** a snapshot has `conversation` (the asking call has one: true or false), and each worker has `inConversation`: `true`, `false`, or `null` when one of the two sides is unknown. No answer has the conversation id of a plugin worker or of the call. A native swarm has the id of its conversation as its own id, so that id is compared. A reviewer has `null`, because its run does not know its conversation.
- **Panel:** in a conversation there is a switch beside the source filters, "This conversation" or "All conversations", and it starts with the first. It hides only workers with `inConversation: false`. The counts of the filters follow it. The totals stay over all workers, and a note says so when the switch hides some. The choice is kept while the page lives.
- **A worker that the agent named is always listed,** also when the user holds the panel. The rules of ADR-071 still say when its card opens and when the bar changes.
- **The bar never has a hidden worker as its target.** When the switch hides the target, the bar goes to the first worker in the list, or to none.
- **Without the metadata** there is no switch, and every worker is listed as before.

## Consequences
- The panel appears when the first worker starts, and it shows the work of the open conversation.
- Workers started from the command line, and all reviewers, have no known conversation, so every conversation lists them.
- The Swarm tab does not use the switch: it shows the swarm that is chosen there.
- The snapshot still has the id of the shown native swarm, as since ADR-025, because the panel needs it to choose a swarm.
