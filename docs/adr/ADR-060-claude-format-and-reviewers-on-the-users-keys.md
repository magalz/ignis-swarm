---
id: ADR-060
title: "Claude's Message Format in the Gateway, and Reviewers on the User's Own Keys"
status: accepted
date: 2026-12-25
superseded_by: null
issues: [AGYSWM-324, AGYSWM-325, AGYSWM-326, AGYSWM-327, AGYSWM-328, AGYSWM-329, AGYSWM-330, AGYSWM-331, AGYSWM-332, AGYSWM-333, AGYSWM-334, AGYSWM-317, AGYSWM-335]
scope: [scripts/workers/anthropic-format.mjs, scripts/workers/deepseek-gateway.mjs, scripts/workers/providers/commandcode.mjs, scripts/workers/providers/anthropic.mjs, scripts/workers/providers/index.mjs, scripts/workers/review-gateway.mjs, scripts/workers/provider-models.mjs, scripts/workers/constants.mjs, scripts/workers/pool.mjs, scripts/workers/review-runs.mjs, scripts/workers/board-aggregator.mjs, scripts/lib/review-chain.mjs, scripts/lib/provider-steps.mjs, scripts/lib/headless-cli.mjs, scripts/run-blind-review.mjs, scripts/run-plan-review.mjs, scripts/run-acceptance-review.mjs, scripts/ignis-broker.mjs, hooks/subagent-gate.mjs, ui/workers-panel.html]
---

# ADR-060: Claude's Message Format and Reviewers on the User's Own Keys

**Refines ADR-020, ADR-021, ADR-025, ADR-030, ADR-035 and ADR-058.**

## Context
- `agy` speaks one chat format. Claude models of Command Code and Anthropic answer only Anthropic's messages format, with signed thinking blocks that must come back unchanged.
- The review chains took `claude`, `codex` and `agy` steps only. A user with a key of a worker provider could not review with it.
- A worker's cost was added turn by turn, from the usage of `agy`, which does not say how much was written to the cache.

## Options Considered
1. **A second gateway for the messages format (rejected):** routes, tokens, keys and error texts would exist twice.
2. **One translator inside the one gateway (chosen):** `anthropic-format.mjs` turns requests and answers between the two formats and imports nothing of the constants.
3. **A reviewer as a plugin worker (rejected):** a reviewer must keep the isolation of the reviews and never get `worker_*` or `broker_call`.
4. **One isolated `agy` step behind a gateway of its own (chosen).**

## Decision
### Format
- A model has a format, `chat` or `messages`. A Command Code model that offers both uses `chat`. Anthropic models use `messages`.
- The gateway keeps the content blocks of the answers of a route (not of a refused, unsigned or cut one) and sends them back unchanged in the next request, without text blocks of white space. A 400 to a request that carries thinking is sent once more without the thinking blocks, and the route forgets its blocks. Reason: the system text of `agy` can change between two turns, when MCP servers finish loading, and Command Code then says only that the provider rejected the request. Any other 400 is passed on.
- With the messages format, the gateway closes the call to the provider as soon as the answer is finished.
- The gateway asks for the API version `2026-10-21` ([migration guide](https://platform.claude.com/docs/en/api/migration-2026-10-21)). That version has no `temperature`, `top_p` or `top_k`, and a forced tool choice is refused, so the translator sends none of them: `tool_choice` is `none` or `auto`. A model with effort levels thinks adaptively at the chosen effort; a side call uses the lowest level and no thinking.

### Cost
- A worker's cost is the sum of its requests, with cache writes at their own price. A request without usage marks the cost incomplete, shown as `at least $...`. This replaces the cost per turn of ADR-035.

### Review steps on a provider
- A chain step `{ provider, model, effort }` can name a provider. The provider's name is kept in every record, message and summary. The step runs as an `agy` step with the same isolation and, in a swarm, is never handed to native workers.
- Each step gets one gateway in the runner's own process, with its own token, closed when its `agy` has ended. The synchronous review functions and the synchronous smoke test refuse such a step, because a gateway in the same process cannot answer while a synchronous child blocks it.
- Any failure of the step (key, model, effort, balance, network, no verdict) moves the chain to its next step, with the reason in the attempts. A cancel and a changed working tree still end the review.
- The tokens of a review are the sum of all steps that reported usage. The cost counts the provider steps that spent something, and is `null` when there is none. The JSON result of a runner has the same `usage` when a provider step gave the verdict. There is no `usage` key when a subscription step gave it or when there is no verdict.

### Saving a chain
- A save checks the provider steps of its input against the model list and refuses a model or effort that the list does not have. It also refuses a missing effort for a model with levels: the default is often low, and a weaker review than the user thinks is worse than one more question. A step that cannot be checked (no key, refused key, no network, a part of the list missing) is saved with a notice. A file edited by hand is not checked at save and runs with the default.

### Cost of a review
- The card of a review with a provider step shows its cost. This changes the rule of ADR-025 that only plugin workers have a cost. The totals count plugin workers only, because review records are kept longer than workers. Native `/swarm` members and `claude`, `codex` and `agy` steps have no cost.

## Consequences
- A new provider with either format is one entry and one registry line.
- A provider step is billed to the user, the smoke test included.
- A running or cancelled review shows no cost, even when it spent something.
- The model list of Command Code answers also without a right key, so a save does not find a wrong key; a review or a worker then fails and the chain goes on. `key set` and `key status --check` use a small chat request.
- Anthropic gives no prices, so its models show no estimate.
- A sandboxed worker's first message says to write files with the file edit tools, because a terminal command may be unable to write in the folder. Measured on Windows only.
- Tried on Windows with Command Code: workers on `claude-haiku-5-5` (effort `low`) and `claude-sonnet-5-6` (effort `medium`), two turns each; the three reviews on `deepseek/deepseek-v4.1-flash` (effort `max`), about 5 to 30 seconds and less than one US cent each; a chain with a wrong key went on to its next step.
- Not tested with a real account: Anthropic, OpenRouter, a whole OpenCode turn.

## Verification & Links
- **Code / Contracts:** `scripts/workers/anthropic-format.mjs`, `scripts/workers/deepseek-gateway.mjs`, `scripts/workers/review-gateway.mjs`, `scripts/lib/provider-steps.mjs`, `scripts/lib/review-chain.mjs` (`isProviderStep`, `executionBackendOf`), `scripts/workers/provider-models.mjs` (`checkProviderSteps`), `scripts/workers/constants.mjs` (`openRequestCosts`)
- **Tests:** `tests/workers-anthropic-format.test.mjs`, `tests/workers-gateway.test.mjs`, `tests/workers-review-gateway.test.mjs`, `tests/workers-provider-anthropic.test.mjs`, `tests/workers-provider-commandcode.test.mjs`, `tests/headless-cli.test.mjs`, `tests/blind-review-runner.test.mjs`, `tests/plan-review-runner.test.mjs`, `tests/acceptance-review-runner.test.mjs`, `tests/onboarding-cli.test.mjs`, `tests/review-runs-integration.test.mjs`
- **Tracker:** AGYSWM-319; see ADR-058 and ADR-059
