---
id: ADR-035
title: "Worker Settings and Cost"
status: accepted
date: 2026-12-22
superseded_by: null
issues: [AGYSWM-204, AGYSWM-207, AGYSWM-213, AGYSWM-219]
scope: [scripts/broker/onboarding.mjs, scripts/workers/pool.mjs, scripts/workers/mcp-tools.mjs, scripts/workers/constants.mjs, scripts/workers/acp-client.mjs, scripts/workers/deepseek-gateway.mjs]
---

# ADR-035: Worker Settings and Cost

**Refines ADR-020** (sections 3 and 4) and **ADR-023** (only a missing file counts as "off").

## Context
The broker did not read the `workers` section of `onboarding.json`. A worker started with the feature off, on the default model and with a limit of 4. A starting worker counted twice against the limit, and old turns were priced again at the current rate.

## Options Considered
1. **Read the settings when the daemon starts (rejected):** a change would need a restart.
2. **Read them at each spawn (chosen).**

## Decision
- The settings of `/ignis-onboarding` are read at each spawn.
- No file means off. A file that cannot be loaded refuses the spawn; it does not fall back to the defaults.
- Only the spawn is gated. A running worker can always be read and stopped; a cancel needs a running turn (ADR-049).
- The saved provider, model, effort and sandbox apply when the caller names none (ADR-058 has the rules). The saved maximum of workers always applies. A worker that is starting counts once.
- The key of the worker's provider is read at each spawn too. A changed key goes to the running gateway, which uses it for the next request of every worker of that provider; the gateway is not restarted, and the old keys stay redacted.
- Each turn is priced when it ends, at the rate of that moment, and added to the worker's cost. A turn that still runs is priced at the rate of the read.
- The numbers of a running turn come from `_meta.antigravity.turnUsage` of the `usage_update` messages, or from `usage` when that is absent. An update with neither changes nothing.
- `inputTokens` of Antigravity does not include cached tokens; `prompt_tokens` of DeepSeek does. The estimate prices cached tokens apart from the other input tokens.

## Consequences
- Before this change, the estimate was 2 to 3 times too low for a turn with a warm cache.
- After an upgrade, a user who did not turn workers on in onboarding is refused, with a message that names `/ignis-onboarding`.
- In a file that loads, a `workers` field with a wrong type takes its default. The default of `enabled` is off.
- `workers.reasoningModel` was removed, because no worker ever used it. A saved file that has it still loads, and the next save drops it. An onboarding input that has it is accepted without the field; any other unknown `workers` key is refused.
- The cost is an estimate, not a bill.

## Verification & Links
- **Code / Contracts:** `scripts/workers/pool.mjs` (`#requireEnabledSettings`, `#commitTurnUsage`, `spawn`), `scripts/workers/mcp-tools.mjs` (`validateSpawnInput`), `scripts/workers/constants.mjs` (`estimateCostUsd`, `addCostUsd`, `sumWorkerCosts`), `scripts/workers/providers/index.mjs`, `scripts/broker/onboarding.mjs` (`loadOnboardingState`)
- **Tests:** `tests/workers-pool.test.mjs`, `tests/workers-constants.test.mjs`, `tests/onboarding-cli.test.mjs`
- **Tracker:** AGYSWM-204, AGYSWM-213, AGYSWM-219
