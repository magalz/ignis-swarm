---
id: ADR-058
title: "Worker Providers Behind One Contract, One Route per Worker, and a Cost That Can Be Unknown"
status: accepted
date: 2026-12-24
superseded_by: null
issues: [AGYSWM-308, AGYSWM-309, AGYSWM-292, AGYSWM-310, AGYSWM-311, AGYSWM-312, AGYSWM-313, AGYSWM-314, AGYSWM-315, AGYSWM-306, AGYSWM-300, AGYSWM-295, AGYSWM-316]
scope: [scripts/workers/providers/index.mjs, scripts/workers/providers/deepseek.mjs, scripts/workers/providers/openrouter.mjs, scripts/workers/providers/opencode.mjs, scripts/workers/providers/commandcode.mjs, scripts/workers/provider-models.mjs, scripts/workers/provider-keys.mjs, scripts/workers/deepseek-gateway.mjs, scripts/workers/pool.mjs, scripts/workers/constants.mjs, hooks/lib.mjs]
---

# ADR-058: Worker Providers Behind One Contract

**Refines ADR-020, ADR-025, ADR-032 and ADR-035.** Plugin workers can run on DeepSeek, OpenRouter, OpenCode or Command Code, each with the user's own key.

## Context
- Workers ran on DeepSeek only. The model names, the address, the prices, the parameters and the error texts were spread over the gateway, the pool and the constants.
- The other providers list their models, price them and refuse requests in different ways. Some prices cannot be known from the list, and a wrong cost is worse than none.
- A key and a model must never meet at another provider than the one the user chose.

## Options Considered
1. **One branch per provider inside the gateway and the pool (rejected):** every new provider would change shared code, and the rules of one would leak into another.
2. **One frozen entry per provider in a registry (chosen):** the shared code asks the entry for the list, the parameters, the key check and the sentences for errors.
3. **Look a model up at every provider that has a key (rejected):** the same name can be another model with another price, and the request would go to a provider the user did not pick.
4. **Count an unknown price as 0 (rejected):** the total would look complete and be too low.

## Decision
- **Registry:** `scripts/workers/providers/` holds one file per provider and `index.mjs`. No file there imports `constants.mjs`. An entry has fixed addresses; only DeepSeek's can be changed, with `DEEPSEEK_BASE_URL`. An address found inside a list is never used.
- **Route per worker:** the gateway gives each worker its own token with its provider, model, effort and key. The route decides, not the request. It closes before the worker's process ends. A redirect of a provider is an error. A request without tools, or a small one, is a side call of `agy` and goes without effort.
- **Choice:** the provider of a spawn is the one named; else DeepSeek for `deepseek-flash` and `deepseek-v4-pro`; else the saved one; else the spawn is refused. A provider is never searched. The saved effort goes with the saved model only. A model that is not built in must be in the provider's list.
- **Unknown cost is `null`:** a model without known prices gives `estimatedCostUsd: null`, and totals say when they are incomplete. Prices are unknown when they are missing or negative, depend on the size of a request, or when writing the cache costs more than the input, because the usage of a turn does not say how much was written. Peak hours double only DeepSeek prices.
- **Keys:** `ignis-workers key` reads a key in a terminal only, checks it and saves it. DeepSeek and OpenRouter answer the check from an account address. OpenCode and Command Code answer their model list to any key, so their check is a very small real chat request, on the cheapest model when the list is known.
- **Command Code's second list:** effort levels, prices and hidden models come from a list that Command Code does not document. The documented list decides which models are offered. When the second list fails, the models are still offered without prices or levels, and hidden ones cannot be recognised.
- **Offered models:** OpenRouter and OpenCode offer only models that can use tools. OpenCode's free models work only inside OpenCode and are left out.
- **Claude models on Command Code and Anthropic as a provider** need another API and are left for a later version. Phase 0 and Phase 4 reviewers do not run on these providers.
- **Native swarm workers get no session notices:** a hook payload whose two conversation ids differ counts as a subagent in every hook that uses the shared check, so session start and the compaction hook stay quiet for it (AGYSWM-295).
- **Saved settings:** a saved model is never replaced, except the two retired DeepSeek names and values that are no model id. A model belongs to its provider and an effort to its model.
- **Panel and status:** consecutive pieces of a thought or message are one feed event of at most 4 KB that keeps its `id` and takes a new `seq`, so a reader replaces it by `id`. `worker_status` gives the newest events up to 64 KB and counts the rest in `eventsLeftOut`.

## Consequences
- A new provider is one file, one registry line and its tests.
- A user with several keys must still say which provider a model is from.
- Some models show no estimate although the provider bills them.
- OpenCode's and Command Code's key check can cost a little.
- Not tested with a real account: OpenRouter (only the public list and the refusal of a wrong key). OpenCode: the address, the list and the key check were tried with a real key without balance; no whole turn. Real workers ran on DeepSeek and Command Code.

## Verification & Links
- **Code / Contracts:** `scripts/workers/providers/`, `scripts/workers/provider-models.mjs`, `scripts/workers/provider-keys.mjs`, `scripts/workers/deepseek-gateway.mjs` (`addRoute`, `removeRoute`, `setProviderKey`), `scripts/workers/pool.mjs`, `hooks/lib.mjs` (`isSubagentPayload`)
- **Tests:** `tests/workers-providers.test.mjs`, `tests/workers-provider-openrouter.test.mjs`, `tests/workers-provider-opencode.test.mjs`, `tests/workers-provider-commandcode.test.mjs`, `tests/workers-provider-models.test.mjs`, `tests/workers-provider-keys.test.mjs`, `tests/workers-gateway.test.mjs`, `tests/workers-pool.test.mjs`, `tests/session-start.test.mjs`
- **Tracker:** AGYSWM-308 to AGYSWM-316; see ADR-012 and ADR-052
