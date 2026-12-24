# Saved fields of `onboarding.json`

Accepted values when `onboarding --save-file` or `--stdin` saves the answers.

- Tracker `kind` is `none`, `linear`, `itsaplan`, `github`, or `other` (lowercase).
- `reviewRouting.strategy` is `chain` (legacy `antigravity_gemini_only`, `antigravity_first`, `headless_always` remain read-compatible).
- `reviewRouting.fallbackChain` is required when `strategy` is `chain` (1–5 steps of `{ provider: "claude" | "codex" | "agy", model, effort }`, where `agy` requires an explicit model slug, `effort` is allowed only on `claude`, and every Gemini model except Neon and Carbon is rejected, as are the bare aliases `pro` and `flash`).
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
- `workers.enabled` is a boolean.
- `workers.provider` is `deepseek`, `openrouter`, `opencode`, or `commandcode`, and a new one needs `workers.defaultModel` in the same save.
- `workers.defaultModel` is a model id of that provider.
- `workers.defaultEffort` is an effort level of that model, or `null` for the default of the model (a new model without it drops the old one).
- `workers.maxWorkers` is an integer between `1` and `8`.
- `workers.sandbox` is a boolean.
