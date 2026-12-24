---
name: ignis-onboarding
description: Interactive first-run setup and reconfiguration wizard for ignis-swarm. Probes installed MCPs and local CLIs, asks concise preferences via ask_question, registers managed MCPs in ignis-broker, and persists opt-in integrations.
---

# Ignis Onboarding — First-Run Setup & Reconfiguration

Run this wizard on first use (when `SessionStart` reports onboarding is pending) or whenever the user asks to configure/reconfigure `ignis-broker`, Memtrace, execution mode preferences, Phase 0 plan review, Phase 4 reviewer routing, update alerts, or opt-in workers on a model provider. Issue trackers and the backlog are set per project by the `ignis-project-setup` skill.

## Step 0 — Find the broker CLI

Every command below is `node "<broker-cli>" <command>`, where `<broker-cli>` is the absolute path to `scripts/ignis-broker.mjs`. `run-blind-review.mjs`, `run-acceptance-review.mjs`, and `run-plan-review.mjs` sit in the same folder; `<broker-cli-dir>` below means that folder.

- Normal source: the `[ignis-swarm][First-Run Onboarding Required]` notice that `SessionStart` injected. It names the exact path (`node "<path>" onboarding --probe`); use that path. When it shows `<plugin-root>` instead, use the fallback below.
- Fallback (reconfiguration, or no notice in context): this skill's folder is `<plugin-root>/skills/ignis-onboarding/`, so the CLI is `<this SKILL.md's folder>/../../scripts/ignis-broker.mjs`. Resolve it to an absolute path.

Quote the path (it may contain spaces). Run the commands from the user's repository, or pass `--cwd <repo-dir>` where shown, because the probe looks for a repository-local config from the working directory.

## Step 1 — Probe Local Environment

Run the broker probe to inspect discovered MCPs (secrets redacted), local CLIs (`claude`, `codex`, `memtrace`, `agy`), probed Codex `solModels` + `configDefaultModel`, probed `agy models` (`agy.claudeModels`, `agy.geminiNeonModels` and `agy.geminiCarbonModels`, with refused reviewer models left out; `agy.geminiHeliumModels` for workers), which worker providers have a key (`workers.keys`), and any repository-local broker config:

```bash
node "<broker-cli>" onboarding --probe [--cwd <repo-dir>]
```

Then run `node "<broker-cli>" onboarding --get`. When the output has `warnings`, show them before the questions: they name stored settings that are damaged and ignored.

Parse the JSON output before asking any questions. Do **not** print raw secrets or tokens. Fields used later:

- `discoveredMcps[]`: `name`, `transport`, `alreadyManaged`, `disabled`, `suggestedPerWorkspace` (true when the server sets a `cwd` or its name looks workspace-bound, such as context, serena, lsp, git, fs, repo, sqlite).
- `agy`: `{ cliAvailable, available, error, claudeModels, geminiNeonModels, geminiCarbonModels, geminiHeliumModels, otherModels, allModels, reviewNotice, workerNotice }` parsed from `agy models`. Among Gemini models the reviewer lists hold only Neon and Carbon. The Helium models are only in `geminiHeliumModels`.
- `agy.error`: why the model list could not be read; `null` when it was read, and when `agy` was not found (`cliAvailable: false`). `agy.reviewNotice`: the list was read and has no Gemini reviewer, so the review needs a Claude or Codex step; otherwise `null`. When either is a string, show it before the review questions (Q3, Q5). With `reviewNotice`, do not offer an `agy` step as the recommended choice.
- `agy.workerNotice`: a sentence when the list was read and has no Helium model, otherwise `null`; show it like `reviewNotice`. One Helium model is enough to make it `null`, so when the list was read and `geminiHeliumModels` lacks `gemini-helium-medium` or `gemini-helium-low`, tell the user which model that kind of work uses instead (see `ignis-swarm/references/model-routing.md`). When `reviewNotice` is a string too, the account has no Neon either: say that workers need a model of another family.
- `workers.keys`: `true` or `false` for each worker provider, `{ deepseek, openrouter, opencode, commandcode }`.
- `localBrokerConfig`: `null` when the repository has no `.agents/ignis-broker.json`; otherwise `{ path, trusted, servers }` (servers redacted: `env` and header values are `***REDACTED***`, URLs have no credentials or query), or `{ path, trusted: false, servers: [], error }` when the file is unreadable.

### Damaged `onboarding.json`

When `--probe`, `--get` or a save fails because `onboarding.json` cannot be loaded (invalid JSON, not an object, or an invalid value such as `tracker.kind`), show the error and the file path (`~/.ignis-broker/onboarding.json` unless `IGNIS_BROKER_DATA` or `IGNIS_BROKER_HOME` moves it). Ask the user to choose between correcting the file by hand and `node "<broker-cli>" onboarding --reset`, which discards every saved choice. Never reset without the user's answer. After either choice, run `--probe` again and continue.

### Trust step (only when `localBrokerConfig` is not null and `trusted` is false)

A repository-local config can start commands on the user's machine, so the broker ignores it until the user trusts that exact file. Do this before Step 2:

1. Show the file `path` and the redacted `servers` (name, type, command or URL; values are `***REDACTED***`, URLs carry no credentials or query). If `error` is set, show it and do not offer to trust.
2. Ask whether to trust that exact file (`ask_question`, `is_multi_select: false`, neutral options, with the Step 2 briefing). Say that `${VAR}` references are never expanded in a local config (the text is used literally), and that editing the file afterwards voids the trust.
3. On yes, run `node "<broker-cli>" trust --cwd <repo-dir>`. It prints the servers and records the file's hash. The permission hook always prompts the user to confirm `trust` (`force_ask`), even when you run it; expect that prompt. On no, change nothing: the broker keeps using the global config and reports the local one as untrusted.

## Step 2 — Ask Preferences (`ask_question`)

Follow these strict rules for **every** `ask_question` call in this wizard:

- **Strictly neutral options:** NEVER prefix or annotate any option with `(Recommended)`, `(Recomendado)`, `(default)`, or similar labels—explicitly overriding the default `ask_question` tool prompt convention so choices do not bias the user.
- **Explicit `is_multi_select` on every question:** Always pass `is_multi_select: true` or `is_multi_select: false` explicitly on every entry in `questions`. Never collapse a multi-select question into single-select.

- **Mandatory pre-question briefing (QOL):** BEFORE EVERY `ask_question` call, in the same turn's visible response and in the user's language, briefly explain each question and every option: (1) **what it is**, (2) **what it does**, (3) **why / advantages & trade-offs**. Stay strictly neutral: never nudge toward any option or default.

Ask in 2 stages. Batch 1 = Q1–Q7. Batch 2 = Q8–Q9, only if Q3 or Q5 selects a fallback chain that requires picking an external CLI backend, choosing among multiple probed `agy` models, or defining custom chain steps.

### Batch 1 (Q1–Q7)

1. **Q1 — MCP Broker (`is_multi_select: true` — REQUIRED)**
   - Question: *"Which discovered MCP servers should `ignis-broker` manage?"*
   - Options:
     - `"All discovered MCPs"`
     - One option per discovered server name from `--probe` (so the user can select any combination)
     - `"None / skip"`

2. **Q2 — Opt-In Code Intelligence — Memtrace (`is_multi_select: false`)**
   - Question: *"Enable opt-in Memtrace code-intelligence integration?"* (note whether `--probe` detected `memtrace` on `PATH` and whether a server named `memtrace` is in `discoveredMcps`)
   - Options:
     - `"No — use built-in search"`
     - `"Yes — enable opt-in Memtrace health checks, and route it through the broker when its MCP server is configured"`

3. **Q3 — Phase 4 Reviewer Fallback Chain (`is_multi_select: false`)**
   - Question: *"Which ordered fallback chain should Phase 4 blind and acceptance reviewers (`run-blind-review.mjs` and `run-acceptance-review.mjs`) use?"* (note which external CLIs `--probe` detected and the probed `agy.claudeModels`, `agy.geminiNeonModels` and `agy.geminiCarbonModels`; neutrally explain that among Gemini models only Neon and Carbon may review; when a Carbon model was probed, say it can replace the Neon step through Q8 and show the Carbon cost notice below)
   - Options:
     - `"External CLI -> Internal Quota Claude -> Gemini Neon High"` → `reviewRouting.strategy: "chain"` with 3 ordered steps (external CLI from Q9 → probed `agy.claudeModels` slug from Q8 → probed `agy.geminiNeonModels` slug)
     - `"Internal Quota Claude -> Gemini Neon High"` → `reviewRouting.strategy: "chain"` with 2 `agy` steps (probed `agy.claudeModels` slug → probed `agy.geminiNeonModels` slug; include Q8 if multiple models were probed)
     - `"External CLI -> Gemini Neon High"` → `reviewRouting.strategy: "chain"` with 2 steps (external CLI from Q9 → probed `agy.geminiNeonModels` slug)
     - `"Gemini Neon High only"` → `reviewRouting.strategy: "chain"`, `fallbackChain: [{ provider: "agy", model: "<probed-gemini-neon-high>", effort: null }]` (e.g. `gemini-4-neon-high`), `headlessBackend: null`, `headlessModel: null`
     - `"Custom fallback chain"` → define 1–5 ordered steps (`claude`, `codex`, `agy`) in Batch 2 (Q8–Q9); among Gemini models only Neon and Carbon
   - **Carbon cost notice:** "Carbon reviews about as well as Neon and costs much more: Neon (high) matches Carbon (high) at less than half the cost per task (Artificial Analysis, 2026-11-18)."

4. **Q4 — Antigravity Plan Tier (`is_multi_select: false`)**
   - Question: *"Does your Antigravity plan include the paid execution modes `/boost` and `/teamwork`?"*
   - Options:
     - `"Yes — my plan includes /boost and /teamwork"` → `executionModes.paidPlan: true`: `/plan` includes `/boost` and `/teamwork` whenever they fit the task
     - `"No — my plan does not include /boost and /teamwork"` → `executionModes.paidPlan: false`: `/plan` lists them as not available on your plan and never recommends them
     - `"Not sure / skip"` → `executionModes.paidPlan: null`: `/plan` includes them tagged `(Paid plan)`, says the plan tier is not recorded, and offers to record it

5. **Q5 — Phase 0 Plan Review (`is_multi_select: false`)**
   - Question: *"Enable opt-in Phase 0 pre-proposal plan review before presenting a `/plan` for approval?"* (neutrally explain that Phase 0 plan review uses `planReview.effort: "medium"` for balanced pre-proposal checks, accepts `low`, `medium`, `high`, `xhigh`, or `max`, and accepts only Neon and Carbon among Gemini models; when a Carbon model was probed, offer it through Q8 and show the Carbon cost notice from Q3)
   - Options:
     - `"Disabled — skip automated Phase 0 plan review"` → `planReview.strategy: "disabled"`, `fallbackChain: null`, `headlessBackend: null`, `headlessModel: null`, `effort: "medium"`
     - `"Native subagent only — fresh-context Antigravity plan reviewer"` → `planReview.strategy: "native_subagent"`, `fallbackChain: null`, `headlessBackend: null`, `headlessModel: null`, `effort: "medium"`
     - `"Reuse Phase 4 fallback chain"` → `planReview.strategy: "chain"`, reuses the Q3 `fallbackChain` (with `effort: "medium"` on `claude` steps)
     - `"External CLI -> Internal Quota Claude -> Gemini Neon High"` → `planReview.strategy: "chain"` with the 3-step preset (uses Batch 2 Q8–Q9)
     - `"Internal Quota Claude -> Gemini Neon High"` → `planReview.strategy: "chain"` with the 2-step `agy` preset
     - `"External CLI -> Gemini Neon High"` → `planReview.strategy: "chain"` with the 2-step external + Gemini Neon High preset (uses Batch 2 Q9)
     - `"Gemini Neon High only"` → `planReview.strategy: "chain"`, `fallbackChain: [{ provider: "agy", model: "<probed-gemini-neon-high>", effort: null }]`, `headlessBackend: null`, `headlessModel: null`, `effort: "medium"`
     - `"Custom fallback chain"` → define 1–5 ordered steps (`claude`, `codex`, `agy`) in Batch 2 (Q8–Q9); among Gemini models only Neon and Carbon

6. **Q6 — Opt-In Update Alerts (`is_multi_select: false`)**
   - Question: *"Notify you at session start when a newer `ignis-swarm` release is published?"* (neutrally explain that update alerts check for new releases in the background at most once every 24 hours without blocking session start, and make no network request when off)
   - Options:
     - `"Yes, notify me on new releases"` → `updateAlerts.enabled: true`
     - `"No, keep update alerts off"` → `updateAlerts.enabled: false`

7. **Q7 — Opt-In Provider Workers (`is_multi_select: false`)**
   - Question: *"Enable opt-in workers on a model provider, with your own key?"* (note whether `--probe` detected `agy` on `PATH`; neutrally explain that workers run unmodified `agy acp` through a localhost gateway with zero OAuth extraction, that the provider bills the user's own key, and that the board shows estimated costs as `Est. USD` when the prices are known; say that no worker can be spawned until this is turned on, and that a spawn uses the saved provider, model, effort and sandbox when it names none)
   - Options:
     - `"No — use Antigravity native workers only"` → `workers.enabled: false`; save no other `workers` key, so a saved provider and model stay
     - `"Yes — enable opt-in provider workers"` → `workers.enabled: true`, then the steps below
   - After "Yes", go one step at a time:
     1. **Provider.** Ask which one, and say which have a key in `workers.keys`: DeepSeek (`deepseek`); OpenRouter (`openrouter`) and OpenCode (`opencode`), both not tested with a real account; or Command Code (`commandcode`), whose plan needs API access. The key is the user's own, under the terms of that provider.
     2. **Key.** When `workers.keys` is `false` for it, say that no worker can start until the key is saved, and show this command, with the real path, for a terminal of the user's own: `node "<broker-cli-dir>/ignis-workers.mjs" key set <id>`. Never ask for the key in the chat, and do not run the command yourself. Let the user save the key now or later; `key status <id>` of the same script says whether it is saved.
     3. **Model and effort.** With the key saved, run `node "<broker-cli-dir>/ignis-workers.mjs" models --provider <id>`. Let the user pick a model from that list, then one of its effort levels, or `null` for the default of the model; a model without known levels gets no effort. For a long list, ask what they look for and show the few that fit.
     4. **Later.** Without the key there is no list. For DeepSeek offer `deepseek-flash` and `deepseek-v4-pro`; for another provider ask for the exact model id, and say that the first spawn checks it. "Yes" can be saved like this; repeat at the end that no worker can start yet, with the command.

### Batch 2 (Q8–Q9 — ONLY when Q3 or Q5 needs `agy` model selection, custom steps, or an external CLI)

8. **Q8 — Internal Quota (`agy`) Models & Custom Chain Steps (`is_multi_select: false` — ONLY when Q3 or Q5 includes `agy` selection or a custom chain)**
   - Question: *"Which probed Antigravity (`agy`) model slugs should fill the internal-quota steps (or custom chain steps)?"*
   - Present the probed `agy.claudeModels` (e.g. `claude-opus-5-5-medium`), `agy.geminiNeonModels` (e.g. `gemini-4-neon-high`) and `agy.geminiCarbonModels` neutrally. When offering a Carbon slug, show the Carbon cost notice from Q3. If `--probe` found no `agy` models, note that `agy` was unavailable or returned no allowed models and let the user supply a slug the review accepts (among Gemini only Neon or Carbon) or switch to an external-CLI-only step.
   - For `"Custom fallback chain"`, confirm 1–5 ordered steps (`{ provider, model, effort }`: `provider` is `claude`, `codex`, or `agy`; `effort` is allowed only on `claude` steps; `agy` requires an explicit model slug; among Gemini only Neon or Carbon).

9. **Q9 — External CLI Backend (`is_multi_select: false` — whenever Q3 or Q5 chain includes an external CLI step)**
   - Question: *"Which external CLI should run the external step in the fallback chain?"* Options: `claude` (Claude Code CLI — Opus, `effort: "medium"` for Phase 4 and Phase 0 unless overridden; valid `low|medium|high|xhigh|max`) vs `codex` (Codex CLI — Sol / config default), noting which CLIs `--probe` detected.
   - Reuse the chosen external CLI backend (and model) for whichever of `reviewRouting` and `planReview` includes an external CLI step unless the user requested different chains.
   - If `codex` is chosen, follow with a dynamic model question (`is_multi_select: false`): the probed `codex.solModels` **plus** `"Use Codex config default (omit -m)"` (showing `configDefaultModel` if detected).
   - Offer a smoke test to verify auth and entitlement immediately for any configured provider (`claude`, `codex`, or `agy` with `--model <slug>`):
     ```bash
     node "<broker-cli-dir>/run-blind-review.mjs" --smoke-test --backend <claude|codex|agy> [--model <slug>]
     ```

## Step 3 — Apply Configuration Automatically

Execute the setup commands on the user's behalf based on their answers.

1. **Register Managed MCPs.** `register-mcp` reads `~/.gemini/config/mcp_config.json` (or `--from <path>`), moves literal `env`/`headers` secrets into `~/.ignis-broker/.env` as `IGNIS_<SERVER>_<KEY>`, and merges into `~/.ignis-broker/servers.json` (a server with the same name is replaced, and re-registering resets its `--per-workspace` and `--cli-fallback` settings, so pass them again). Pool a server per workspace with `--per-workspace <names>`: list the servers whose `suggestedPerWorkspace` is true in the probe, and let the user add or drop names. The flag takes a comma-separated list; a bare `--per-workspace` is ignored. Omit it when no registered server is suggested.
   - All discovered MCPs:
     ```bash
     node "<broker-cli>" register-mcp --all --per-workspace <comma-separated-names>
     ```
   - A subset:
     ```bash
     node "<broker-cli>" register-mcp --servers <comma-separated-names> --per-workspace <names-among-them>
     ```
   - `import-mcp` has no per-workspace flag, so use `register-mcp` in the wizard.
   - Show the registered server list printed by the command.

2. **Memtrace (when Q2 = Yes).** The CLI cannot create a stdio server; it registers one already present in `mcp_config.json`. If a server named `memtrace` was discovered, register it per workspace with the `memtrace` CLI as its failover (the broker calls the CLI when the server fails; it needs `memtrace` on `PATH`, or `IGNIS_MEMTRACE_CMD`):
   ```bash
   node "<broker-cli>" register-mcp --servers memtrace --per-workspace memtrace --cli-fallback memtrace=memtrace
   ```
   If it was not discovered, tell the user to add Memtrace's MCP server to their client config and re-run onboarding. Either way, save `memtrace.enabled: true` (it turns on the session-start Memtrace health check).

3. **Persist Choices & Resume.** Write the JSON to a temporary file and save it with `--save-file` (or pipe it with `--stdin`). Prefer these over `--save '<json>'`: Windows PowerShell 5.1 strips the inner double quotes from a native-command argument, which breaks the JSON. Only one of `--save`, `--save-file`, `--stdin` per call.
   ```bash
   node "<broker-cli>" onboarding --save-file <path-to-json>
   ```
   Example with every key the wizard writes (fill it from the answers):
   ```json
   {
     "version": 1,
     "completed": true,
     "skipped": false,
     "completedAt": null,
     "brokerManagedServers": ["context7", "serena"],
     "memtrace": { "enabled": true },
     "reviewRouting": {
       "strategy": "chain",
       "fallbackChain": [
         { "provider": "codex", "model": null, "effort": null },
         { "provider": "agy", "model": "claude-opus-5-5-medium", "effort": null },
         { "provider": "agy", "model": "gemini-4-neon-high", "effort": null }
       ],
       "headlessBackend": null,
       "headlessModel": null,
       "effort": "medium"
     },
     "compaction": { "transcriptThresholdKb": 550 },
     "planReview": {
       "strategy": "disabled",
       "fallbackChain": null,
       "headlessBackend": null,
       "headlessModel": null,
       "effort": "medium"
     },
     "executionModes": {
       "paidPlan": null
     },
     "updateAlerts": {
       "enabled": false
     },
     "workers": {
       "enabled": false,
       "provider": "deepseek",
       "defaultModel": "deepseek-flash",
       "defaultEffort": null,
       "maxWorkers": 4,
       "sandbox": true
     }
   }
   ```
   - A save sets `completed: true` unless the input has `skipped: true`; an explicit `completed: false` is kept. `completedAt` is filled in when `null`.
   - The wizard no longer writes `tracker` or `trackers`; a save without them keeps the stored global trackers, which projects without setup still use.
   - Unknown top-level keys are rejected, and unknown nested keys inside `reviewRouting`, `planReview`, `executionModes`, `updateAlerts`, or `workers` are strictly rejected on save. The one exception is a retired `workers` setting from an older copy of this skill: it is dropped.
   - Accepted field constraints: tracker `kind` is `none`, `linear`, `itsaplan`, `github`, or `other` (lowercase); `reviewRouting.strategy` is `chain` (legacy `antigravity_gemini_only`, `antigravity_first`, `headless_always` remain read-compatible); `reviewRouting.fallbackChain` is required when `strategy` is `chain` (1–5 steps of `{ provider: "claude" | "codex" | "agy", model, effort }`, where `agy` requires an explicit model slug, `effort` is allowed only on `claude`, and every Gemini model except Neon and Carbon is rejected, as are the bare aliases `pro` and `flash`); `reviewRouting.headlessBackend` is `null`, `claude`, or `codex`; `reviewRouting.headlessModel` is `null` or a model slug matching `MODEL_SLUG_RE` (`/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,63}$/`); `reviewRouting.effort` is `low`, `medium`, `high`, `xhigh`, or `max`; `memtrace.enabled` is a boolean; `compaction.transcriptThresholdKb` is a number; `planReview.strategy` is `disabled`, `native_subagent`, `chain` (or legacy `headless_always`); `planReview.fallbackChain` must be `null` when `strategy` is `disabled` or `native_subagent`, and a valid 1–5 step chain when `strategy` is `chain`; `planReview.headlessBackend` is `null`, `claude`, or `codex`; `planReview.headlessModel` is `null` or an allowed model slug matching `MODEL_SLUG_RE`; `planReview.effort` is `low`, `medium`, `high`, `xhigh`, or `max`; `executionModes.paidPlan` is `true`, `false`, or `null`; `updateAlerts.enabled` is a boolean; `workers.enabled` is a boolean; `workers.provider` is `deepseek`, `openrouter`, `opencode`, or `commandcode`, and a new one needs `workers.defaultModel` in the same save; `workers.defaultModel` is a model id of that provider; `workers.defaultEffort` is an effort level of that model, or `null` for the default of the model (a new model without it drops the old one); `workers.maxWorkers` is an integer between `1` and `8`; `workers.sandbox` is a boolean.
   - When the save output has `notices`, show them to the user.
   - A save refused with `not saved:` names a damaged stored chain. Show the message, ask Q3 (`reviewRouting`) or Q5 (`planReview`) if the user has not answered it, and save that answer. If the next refusal names the other chain, save both answers together. Never choose a chain for the user.
   - Invalid JSON reports only a line and column, not the text; fix the file and save again.
   - If the user chose to skip onboarding entirely:
     ```bash
     node "<broker-cli>" onboarding --skip
     ```
     When it is refused with `not saved:`, tell the user that a stored chain is damaged, and let them choose between repairing it (Q3 or Q5) and `onboarding --reset`, which erases every saved answer. After a `--reset`, run `--skip` again.
   - Confirm what was configured in 2–3 lines.
   - When the current folder is a project and `node "<broker-cli-dir>/ignis-project.mjs" status --json --cwd "<repo-dir>"` shows `setup: "pending"`, load skill `ignis-project-setup`; its step 2 offers now, later or never.
   - Then resume the user's original request.
