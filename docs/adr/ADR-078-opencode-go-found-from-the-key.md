---
id: ADR-078
title: "OpenCode Go Is Found From the Key"
status: accepted
date: 2026-12-30
superseded_by: null
issues: [AGYSWM-353]
scope: [scripts/workers/providers/opencode.mjs, scripts/workers/provider-models.mjs, scripts/workers/provider-keys.mjs, scripts/workers/deepseek-gateway.mjs, scripts/workers/constants.mjs, scripts/workers/pool.mjs, scripts/workers/review-runs.mjs, scripts/workers/settings-service.mjs, ui/settings.js, ui/setup.js, ui/workers-panel.html]
---

# ADR-078: OpenCode Go Is Found From the Key

**Refines ADR-058.**

## Context
OpenCode has one key for two addresses: pay-as-you-go and the OpenCode Go plan. The plugin knew only the first, so a user with Go and no balance read "The OpenCode balance is empty". The two model lists differ in both directions.

## Decision
- **The key says it.** `GET /inference/go/v1/usage` is free: 200 is Go, 403 `EntitlementError` is no Go, 401 is a refused key. The optional `planCheck` of a provider entry holds this; other providers do not change.
- **One merged list.** Models of Go come first, with `plan`, their own `chatPath` and no prices; then the models that only the balance pays, marked `outsidePlan`. A model in both runs on Go. The user picks a model, not an address, and nothing paid by the plan is charged twice.
- **Detection fails closed.** Any other answer is an error, with no list, no chat request and nothing cached. A guess of "no Go" would charge the balance; a guess of "Go" would fail later with a wrong reason.
- **A missing half fails closed too.** When the list of Go cannot be read or has no usable model, the list is `incomplete` and a worker or review on a model that is not known to be in the plan is refused. When only the other list fails, models of Go run.
- **Limits are read when a request fails.** After any error on a Go route except a 401, also one inside an answer of 200, the gateway reads the usage once and names the reached limit that resets last. It never tries the pay-as-you-go address, and never says that the balance is empty for a Go route.
- **Key check:** 200 of the usage is good, without a paid request. Without Go, the small chat request stays. Without a model to ask, the key is "not checked": the model list may be public and proves nothing.
- Every request to OpenCode names the plugin and its version, and carries one session id per worker or review.
- **People see which plan pays.** A worker or review on Go has the label of the plan (`planLabel`), counts its tokens, shows no price and stays out of the paid totals. The words are "on your OpenCode Go plan", never "included": see "Use balance" below. The address and `outsidePlan` stay inside the plugin.
- **Settings asks when it opens.** With an OpenCode key, it reads the model list (free, kept for 10 minutes) to say whether the key has Go.

## Rejected
- A second provider `opencode-go`, or a setting: the user would have to know which address the key belongs to.
- Falling back to the balance at a limit: it spends money that the user did not agree to.

## Consequences
- OpenCode's own "Use balance" setting can still charge the balance past the limits of Go. That happens on their side; the plugin does not see it.
- A list is kept for 10 minutes, so a plan bought or ended in that time is seen late. A running worker keeps its address.
- OpenCode does not document its answer past a limit. That is why every error asks the usage; without a reached limit there, the error is shown as before.

## Verification
`tests/workers-opencode-go.test.mjs`, `tests/workers-opencode-plan.test.mjs`, `tests/workers-provider-opencode.test.mjs`, and the tests of the panel and the review runners. Local servers only; no real Go turn was run.
