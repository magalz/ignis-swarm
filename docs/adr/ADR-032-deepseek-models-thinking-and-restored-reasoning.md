---
id: ADR-032
title: "DeepSeek Models, Thinking and Restored Reasoning"
status: accepted
date: 2026-12-22
superseded_by: null
issues: [AGYSWM-202, AGYSWM-203]
scope: [scripts/workers/constants.mjs, scripts/workers/deepseek-gateway.mjs, scripts/broker/onboarding.mjs]
---

# ADR-032: DeepSeek Models, Thinking and Restored Reasoning

**Refines ADR-020** (section 1). ADR-058 adds other providers; this record covers DeepSeek.

## Context
DeepSeek scheduled the end of the names `deepseek-chat` and `deepseek-reasoner` for 2026-07-24. On 2026-12-22 the API still answered them, as `deepseek-flash`. Its documentation says that a history without `reasoning_content` gets a 400. On 2026-12-22 the API answered 200 for both models, streamed and not, at every effort.

## Options Considered
1. **Turn thinking off in advance when a reasoning is unknown (rejected):** an unknown message stays in the history, so thinking would stay off for the rest of the conversation.
2. **Send the request as it is, and retry without thinking only after a 400 (chosen).**

## Decision
- **Models:** `deepseek-flash` (default) and `deepseek-v4-pro`, each with 1,000,000 tokens of context and 384,000 of output. A spawn with another name needs a provider that has it (ADR-058). The two retired names, and a stored value that is no model id, become the default without a warning.
- **Prices:** estimates from the published table of 2026-12-22. They double in peak hours: 01-04 and 06-10 UTC, Monday to Friday.
- **Parameters:** the caller's parameters pass through. `max_completion_tokens` becomes `max_tokens`, limited to the model's output. `reasoning_effort` accepts `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `ultra` and `max`; any other value is removed.
- **Restored reasoning:** for a model in `DEEPSEEK_MODELS`, it goes back on every assistant message that has a known key and no `reasoning_content`. The key is a tool call id first, otherwise the hash of the trimmed text.
- **Cache:** 8192 entries. Each read renews the lifetime. An answer without reasoning is stored as `""`. A miss never invents one.
- **Streams:** an answer is complete only at `[DONE]`, and it is stored before `[DONE]` goes to the client.
- **Retry:** once, after a 400 from DeepSeek, when the request has a model in `DEEPSEEK_MODELS`, tools, an unknown reasoning and thinking not already off. The second request turns thinking off.
- **Bad requests:** an invalid request target gets 400. An unexpected error gets 500 with a redacted message. The gateway keeps running.

## Consequences
- A 400 with another cause also costs a second request, and the client sees the second error.
- `stats()` does not count retries.
- The cache is limited by entries and age, not by bytes. Accepted limit.
- Two messages with the same text and no tool call share one entry, also between workers of the same key.
- An answer with reasoning but no text and no tool call cannot be restored.
- Text that comes back with other inner whitespace, line endings or Unicode form is a miss.
- Chinese holidays are ignored, so the estimate can be too high on those days.
- It is not known whether or when DeepSeek will enforce the documented 400.

## Verification & Links
- **Code / Contracts:** `scripts/workers/constants.mjs` (`DEEPSEEK_MODELS`, `estimateCostUsd`), `scripts/workers/providers/deepseek.mjs` (`isPeakHour`, `adaptRequest`, `retryRequest`), `scripts/workers/deepseek-gateway.mjs` (`translateChatRequest`, `ReasoningCache`), `scripts/broker/onboarding.mjs` (`normalizeWorkerChoice`)
- **Tests:** `tests/workers-constants.test.mjs`, `tests/workers-gateway.test.mjs`
- **Tracker:** AGYSWM-202, AGYSWM-203
