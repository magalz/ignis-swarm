---
id: ADR-064
title: "A Review Says When a Key of the Environment May Pay, and Can Use the Plan Only"
status: accepted
date: 2026-12-26
superseded_by: null
issues: [AGYSWM-352]
scope: [scripts/lib/cli-credentials.mjs, scripts/lib/headless-cli.mjs, scripts/broker/onboarding.mjs, scripts/run-blind-review.mjs, scripts/run-acceptance-review.mjs, scripts/run-plan-review.mjs, scripts/workers/review-runs.mjs, scripts/workers/settings-service.mjs, ui/settings.js, ui/workers-panel.html]
---

# ADR-064: A Review Says When a Key of the Environment May Pay, and Can Use the Plan Only

**Refines ADR-005, ADR-021 and ADR-061.**

## Context
- A review step on `claude` or `codex` starts the user's own CLI, which inherits the environment. A key there wins over the user's plan and is billed for each review, and nothing says so.
- Claude Code uses `ANTHROPIC_AUTH_TOKEN`, then `ANTHROPIC_API_KEY`, before the login of the plan. With `-p` a key that is set is always used.
- `codex exec` uses `CODEX_API_KEY` before any saved login. It does not use `OPENAI_API_KEY`.

## Options Considered
1. **Always remove the keys (rejected):** a user without a plan depends on them, and their reviews would stop.
2. **Only document it (rejected):** the person who pays does not see it when it happens.
3. **Say it on each review, and offer a setting that removes the keys (chosen).**

## Decision
- `scripts/lib/cli-credentials.mjs` holds the names of the variables. A variable that is empty or blank does not count. Only the name is read out, never the value.
- By default the environment of the CLI does not change. When a variable is set, the attempt of that step has `keyVariable` with its name, in the JSON result and in the run record. The text output says it in one line on stderr, before the verdict. The panel shows `may bill <NAME>` on the step, and on the card while that attempt is the last one.
- Without a variable the field is absent, and the output is the same as before.
- `onboarding.json` has a section `externalCli: { planOnly }`, `false` by default. It is strict on save and tolerant on load, as in ADR-023. The name is neutral because it is about the CLIs, not about reviews.
- With `planOnly: true` the CLI starts without the variables of its provider, whatever the case of their names, because Windows ignores case. The variables of other programs stay. No `keyVariable` is given.
- The setting applies to every `claude` and `codex` step of the plan, blind and acceptance reviews, and to the smoke test. It is a toggle in the code-review section of Settings. The setup wizard does not ask about it and keeps the saved value.
- The setting is read once, at the start of a review. All its steps use the same value.
- The panel shows only names of a fixed list, so other text in a stored record is ignored.

## Consequences
- The notice says "may": the plugin sees that a variable is set, not what the CLI bills. A step that failed before it reached the service has the notice too.
- With `planOnly: true` and no login, the step fails with the message of the CLI, and the review goes on to its next step.
- Only these three variables count. A key in the CLI's own configuration, or a cloud provider that is set up there or in other variables, is not noticed and not removed.
- When `onboarding.json` cannot be read, a smoke test, and a plan review with an explicit `--backend`, run as if the setting were off. The variable is then named in the result.
