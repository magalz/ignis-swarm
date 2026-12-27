# Saved fields of `onboarding.json`

Accepted values when `onboarding --save-file` or `--stdin` saves the answers.

- Tracker `kind` is `none`, `linear`, `itsaplan`, `github`, or `other` (lowercase).
- `reviewRouting.strategy` is `chain` (legacy `antigravity_gemini_only`, `antigravity_first`, `headless_always` remain read-compatible).
- `reviewRouting.fallbackChain` is required when `strategy` is `chain` (1–5 steps of `{ provider, model, effort }`). For every provider, each Gemini model except Neon and Carbon is rejected, as are the bare aliases `pro` and `flash`. By `provider`:
  - `claude`: `model` is a slug or `null`; `effort` is `low`, `medium`, `high`, `xhigh`, `max`, or `null`.
  - `codex`: `model` is a slug or `null`; `effort` is `low`, `medium`, `high`, `xhigh`, `max`, or `null`, which leaves it to the settings of Codex.
  - `agy`: `model` is required, an explicit slug; no `effort`.
  - `deepseek`, `openrouter`, `opencode`, `commandcode`, `anthropic` (worker providers): `model` is required, a model id of that provider that matches `MODEL_ID_RE` (`/^[~A-Za-z0-9][A-Za-z0-9._:/@+~-]{0,127}$/`). `effort` is one of the levels of that model, required when it has levels; otherwise it is `null`.
- A save checks each step on a worker provider that its input gives, in both chains, against the model list of the provider. An unknown model, a wrong effort or a missing one is refused, and nothing is saved. Without a key, or when the list cannot be read, the step is saved, and `notices` says that it was not checked and why. A review goes on to its next step when such a step fails.
- `reviewRouting.headlessBackend` is `null`, `claude`, or `codex`.
- `reviewRouting.headlessModel` is `null` or a model slug matching `MODEL_SLUG_RE` (`/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,63}$/`).
- `reviewRouting.effort` is `low`, `medium`, `high`, `xhigh`, or `max`.
- `memtrace.enabled` is a boolean.
- `compaction.transcriptThresholdKb` is a number.
- `planReview.strategy` is `disabled`, `native_subagent`, `chain` (or legacy `headless_always`).
- `planReview.fallbackChain` must be `null` when `strategy` is `disabled` or `native_subagent`, and a valid 1–5 step chain when `strategy` is `chain`.
- `planReview.headlessBackend` is `null`, `claude`, or `codex`.
- `planReview.headlessModel` is `null` or an allowed model slug matching `MODEL_SLUG_RE`.
- `planReview.effort` is `low`, `medium`, `high`, `xhigh`, or `max`.
- `executionModes.paidPlan` is `true`, `false`, or `null`.
- `updateAlerts.enabled` is a boolean.
- `externalCli.planOnly` is a boolean. `true` starts Claude Code and Codex reviews without the API keys of the environment, so only the user's plan pays. No question asks for it: keep the saved value.
- `codeIntelligence.server` is a server name, or `null` for none. The code-intelligence step of the panel and `ignis-broker code-intelligence` write it, after the other answers: leave it out of the JSON.
- `workers.enabled` is a boolean.
- `workers.provider` is `deepseek`, `openrouter`, `opencode`, `commandcode`, `anthropic`, or `claude-code`, and a new one needs `workers.defaultModel` in the same save. A save that changes the choice of `claude-code` (provider, model or effort) reads Claude Code, and is refused when it cannot run or does not offer the choice.
- `workers.defaultModel` is a model id of that provider.
- `workers.defaultEffort` is an effort level of that model, or `null` for the default of the model (a new model without it drops the old one).
- `workers.maxWorkers` is an integer between `1` and `8`.
- `workers.sandbox` is a boolean. Claude Code workers ignore it.
- `workers.allowExtraUsage` is a boolean, off by default. `true` lets Claude Code workers go on past the limits of the plan, and the Claude account pays. No question asks for it and you never set it: leave it out, which keeps the saved value. Only Settings in the panel turns it on: a save here that would turn it on is refused, and nothing is saved.

## Save rules

- A save sets `completed: true` unless the input has `skipped: true`; an explicit `completed: false` is kept. A `null` `completedAt` is filled in.
- Leave out `tracker` and `trackers`: the save keeps the stored ones, which projects without setup still use.
- Unknown keys are rejected on save, at the top level and inside `reviewRouting`, `planReview`, `executionModes`, `updateAlerts`, `externalCli`, `codeIntelligence`, and `workers`.
- Invalid JSON reports only a line and column, not the text; fix the file and save again.
