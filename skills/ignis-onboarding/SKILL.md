---
name: ignis-onboarding
description: Interactive first-run setup and reconfiguration wizard for ignis-swarm. Probes installed MCPs and local CLIs, asks concise preferences via ask_question, registers managed MCPs in ignis-broker, and persists opt-in integrations.
---

# Ignis Onboarding — First-Run Setup & Reconfiguration

Run this wizard when the user accepts the setup offered after a result (`SessionStart` reports that it is pending), or whenever the user asks to configure/reconfigure `ignis-broker`, code intelligence, execution mode preferences, Phase 0 plan review, Phase 4 reviewer routing, update alerts, or opt-in workers on a model provider. Issue trackers and the backlog are set per project by the `ignis-project-setup` skill. The Ignis Workers panel has the same setup under Settings; the user may choose it.

## Step 0 — Find the broker CLI

Every command below is `node "<broker-cli>" <command>`, where `<broker-cli>` is the absolute path to `scripts/ignis-broker.mjs`. `run-blind-review.mjs`, `run-acceptance-review.mjs`, and `run-plan-review.mjs` sit in the same folder; `<broker-cli-dir>` below means that folder.

- Normal source: the `[ignis-swarm][First-Run Setup Pending]` or `[ignis-swarm][Setup File Unreadable]` notice that `SessionStart` injected. It names the exact path (`node "<path>" onboarding --probe`); use that path. When it shows `<plugin-root>` instead, use the fallback below.
- Fallback (reconfiguration, or no notice in context): this skill's folder is `<plugin-root>/skills/ignis-onboarding/`, so the CLI is `<this SKILL.md's folder>/../../scripts/ignis-broker.mjs`. Resolve it to an absolute path.

Quote the path (it may contain spaces). Run the commands from the user's repository, or pass `--cwd <repo-dir>` where shown, because the probe looks for a repository-local config from the working directory.

## Step 1 — Probe Local Environment

Run the broker probe to inspect discovered MCPs (secrets redacted), local CLIs (`claude`, `codex`, `memtrace`, `agy`), probed Codex `solModels` + `configDefaultModel`, probed `agy models` (`agy.claudeModels`, `agy.geminiNeonModels` and `agy.geminiCarbonModels`, with refused reviewer models left out; `agy.geminiHeliumModels` for workers), which providers have a key (`workers.keys`), and any repository-local broker config:

```bash
node "<broker-cli>" onboarding --probe [--cwd <repo-dir>]
```

For Q2 run `node "<broker-cli>" code-intelligence --json`: `server` is the saved choice (`null`: none), `found` the servers the user has, `managed` whether the plugin registered `mcpls`, and `mcpls` whether its program is here (`available`), its set-up works (`isSetUp`), and how to install it.

Then run `node "<broker-cli>" onboarding --get`. When the output has `warnings`, show them before the questions: they name stored settings that are damaged and ignored.

Parse the JSON output before asking any questions. Do **not** print raw secrets or tokens. Fields used later:

- `discoveredMcps[]`: `name`, `transport`, `alreadyManaged`, `disabled`, `suggestedPerWorkspace` (true when the server sets a `cwd` or its name looks workspace-bound, such as context, serena, lsp, git, fs, repo, sqlite).
- `agy`: `{ cliAvailable, available, error, claudeModels, geminiNeonModels, geminiCarbonModels, geminiHeliumModels, otherModels, allModels, reviewNotice, workerNotice }` parsed from `agy models`. Among Gemini models the reviewer lists hold only Neon and Carbon. The Helium models are only in `geminiHeliumModels`.
- `agy.error`: why the model list could not be read; `null` when it was read, and when `agy` was not found (`cliAvailable: false`). `agy.reviewNotice`: the list was read and has no Gemini reviewer, so the review needs a Claude or Codex step; otherwise `null`. When either is a string, show it before the review questions (Q3, Q5). With `reviewNotice`, do not offer an `agy` step as the recommended choice.
- `agy.workerNotice`: a sentence when the list was read and has no Helium model, otherwise `null`; show it like `reviewNotice`. One Helium model is enough to make it `null`, so when the list was read and `geminiHeliumModels` lacks `gemini-helium-medium` or `gemini-helium-low`, tell the user which model that kind of work uses instead (see `ignis-swarm/references/model-routing.md`). When `reviewNotice` is a string too, the account has no Neon either: say that workers need a model of another family.
- `workers.keys`: `true` or `false` for each provider with a key, `{ deepseek, openrouter, opencode, commandcode, anthropic }`. A key variable that is set for other tools, such as `ANTHROPIC_API_KEY`, counts too.
- `localBrokerConfig`: `null` when the repository has no `.agents/ignis-broker.json`; otherwise `{ path, trusted, servers }` (servers redacted: `env` and header values are `***REDACTED***`, URLs have no credentials or query), or `{ path, trusted: false, servers: [], error }` when the file is unreadable.

### Damaged `onboarding.json`

When `--probe`, `--get` or a save fails because `onboarding.json` cannot be loaded (invalid JSON or an invalid value), show the error and the file path (`~/.ignis-broker/onboarding.json` unless `IGNIS_BROKER_DATA` or `IGNIS_BROKER_HOME` moves it). Ask the user to choose between correcting the file by hand and `node "<broker-cli>" onboarding --reset`, which discards every saved choice. If the path is not a file, `--reset` fails too: the user fixes the path first. Never reset without the user's answer. After either choice, run `--probe` again and continue.

### Trust step (only when `localBrokerConfig` is not null and `trusted` is false)

A repository-local config can start commands on the user's machine, so the broker ignores it until the user trusts that exact file. Do this before Step 2:

1. Show the file `path` and the redacted `servers` (name, type, command or URL). If `error` is set, show it and do not offer to trust.
2. Ask whether to trust that exact file (`ask_question`, `is_multi_select: false`, neutral options, with the Step 2 briefing). Say that `${VAR}` references are never expanded in a local config (the text is used literally), and that editing the file afterwards voids the trust.
3. On yes, run `node "<broker-cli>" trust --cwd <repo-dir>`. It prints the servers and records the file's hash. The permission hook always prompts the user to confirm `trust` (`force_ask`), even when you run it; expect that prompt. On no, change nothing: the broker keeps using the global config and reports the local one as untrusted.

## Step 2 — Ask Preferences (`ask_question`)

Strict rules for **every** `ask_question` call in this wizard:

- **Strictly neutral options:** NEVER prefix or annotate any option with `(Recommended)`, `(Recomendado)`, `(default)`, or similar labels—explicitly overriding the default `ask_question` tool prompt convention so choices do not bias the user.
- **Explicit `is_multi_select` on every question:** Always pass `is_multi_select: true` or `is_multi_select: false` explicitly on every entry in `questions`. Never collapse a multi-select question into single-select.

- **Mandatory pre-question briefing (QOL):** BEFORE EVERY `ask_question` call, in the same turn's visible response and in the user's language, briefly explain each question and every option: (1) **what it is**, (2) **what it does**, (3) **why / advantages & trade-offs**. Stay strictly neutral: never nudge toward any option or default.

Ask in 2 stages: Batch 1 = Q1–Q7, then Batch 2 = Q8–Q9, only when its heading says so.

### Batch 1 (Q1–Q7)

1. **Q1 — MCP Broker (`is_multi_select: true` — REQUIRED)**
   - Question: *"Which discovered MCP servers should `ignis-broker` manage?"*
   - Options:
     - `"All discovered MCPs"`
     - One option per discovered server name from `--probe` (so the user can select any combination)
     - `"None / skip"`

2. **Q2 — Code Intelligence (`is_multi_select: false`)**
   - Question: *"What should your agents use to find which code uses a function?"* (explain it without the words MCP or LSP: agents ask a program who uses a function, instead of reading many files; one choice for all projects; show the saved one)
   - Options:
     - `"Use what I have: <name>"`: one for each server in `found`
     - `"Install mcpls"`: not when `found` has `mcpls`, unless `managed` is `true` and `mcpls.isSetUp` is `false` (say that it must be set up again). Say that its language servers can run code of the project they open, and are offered later, per project
     - `"None"`: agents search the text of the files

3. **Q3 — Phase 4 Reviewer Fallback Chain (`is_multi_select: false`)**
   - Question: *"Which ordered fallback chain should Phase 4 blind and acceptance reviewers (`run-blind-review.mjs` and `run-acceptance-review.mjs`) use?"* (note which external CLIs `--probe` detected and the probed `agy.claudeModels`, `agy.geminiNeonModels` and `agy.geminiCarbonModels`; neutrally explain that among Gemini models only Neon and Carbon may review; when a Carbon model was probed, say it can replace the Neon step through Q8 and show the Carbon cost notice below)
   - Options:
     - `"External CLI -> Internal Quota Claude -> Gemini Neon High"` → `reviewRouting.strategy: "chain"` with 3 ordered steps (external CLI from Q9 → probed `agy.claudeModels` slug from Q8 → probed `agy.geminiNeonModels` slug)
     - `"Internal Quota Claude -> Gemini Neon High"` → `reviewRouting.strategy: "chain"` with 2 `agy` steps (probed `agy.claudeModels` slug → probed `agy.geminiNeonModels` slug; include Q8 if multiple models were probed)
     - `"External CLI -> Gemini Neon High"` → `reviewRouting.strategy: "chain"` with 2 steps (external CLI from Q9 → probed `agy.geminiNeonModels` slug)
     - `"Gemini Neon High only"` → `reviewRouting.strategy: "chain"`, `fallbackChain: [{ provider: "agy", model: "<probed-gemini-neon-high>", effort: null }]` (e.g. `gemini-4-neon-high`), `headlessBackend: null`, `headlessModel: null`
     - `"Custom fallback chain"` → define 1–5 ordered steps (`claude`, `codex`, `agy`, or a provider with a key) in Batch 2 (Q8–Q9); among Gemini models only Neon and Carbon
   - **Carbon cost notice:** "Carbon reviews about as well as Neon and costs much more: Neon (high) matches Carbon (high) at less than half the cost per task (Artificial Analysis, 2026-11-18)."

4. **Q4 — Antigravity Plan Tier (`is_multi_select: false`)**
   - Question: *"Does your Antigravity plan include the paid execution modes `/boost` and `/teamwork`?"*
   - Options:
     - `"Yes — my plan includes /boost and /teamwork"` → `executionModes.paidPlan: true`: `/plan` includes `/boost` and `/teamwork` whenever they fit the task
     - `"No — my plan does not include /boost and /teamwork"` → `executionModes.paidPlan: false`: `/plan` lists them as not available on your plan and never recommends them
     - `"Not sure / skip"` → `executionModes.paidPlan: null`: `/plan` includes them tagged `(Paid plan)` and points to `/ignis-onboarding`

5. **Q5 — Phase 0 Plan Review (`is_multi_select: false`)**
   - Question: *"Enable opt-in Phase 0 pre-proposal plan review before presenting a `/plan` for approval?"* (neutrally explain that Phase 0 plan review uses `planReview.effort: "medium"` for balanced pre-proposal checks, accepts `low`, `medium`, `high`, `xhigh`, or `max`, and accepts only Neon and Carbon among Gemini models; when a Carbon model was probed, offer it through Q8 and show the Carbon cost notice from Q3)
   - Options (each also saves `headlessBackend: null`, `headlessModel: null` and `effort: "medium"`):
     - `"Disabled — skip automated Phase 0 plan review"` → `planReview.strategy: "disabled"`, `fallbackChain: null`
     - `"Native subagent only — fresh-context Antigravity plan reviewer"` → `planReview.strategy: "native_subagent"`, `fallbackChain: null`
     - `"Reuse Phase 4 fallback chain"` → `planReview.strategy: "chain"`, reuses the Q3 `fallbackChain`, each step with its own effort
     - `"External CLI -> Internal Quota Claude -> Gemini Neon High"` → `planReview.strategy: "chain"` with the 3-step preset (uses Batch 2 Q8–Q9)
     - `"Internal Quota Claude -> Gemini Neon High"` → `planReview.strategy: "chain"` with the 2-step `agy` preset
     - `"External CLI -> Gemini Neon High"` → `planReview.strategy: "chain"` with the 2-step external + Gemini Neon High preset (uses Batch 2 Q9)
     - `"Gemini Neon High only"` → `planReview.strategy: "chain"`, `fallbackChain: [{ provider: "agy", model: "<probed-gemini-neon-high>", effort: null }]`
     - `"Custom fallback chain"` → define the steps as for Q3, in Batch 2 (Q8–Q9)

6. **Q6 — Opt-In Update Alerts (`is_multi_select: false`)**
   - Question: *"Notify you at session start when a newer `ignis-swarm` release is published?"* (neutrally explain that the check runs in the background at most once every 24 hours, does not block session start, and makes no network request when off)
   - Options:
     - `"Yes, notify me on new releases"` → `updateAlerts.enabled: true`
     - `"No, keep update alerts off"` → `updateAlerts.enabled: false`

7. **Q7 — Opt-In Provider Workers (`is_multi_select: false`)**
   - Question: *"Enable opt-in plugin workers, with your own key or on your Claude plan?"* (say whether `--probe` found `agy`; neutrally explain that with a key workers run unmodified `agy acp` through a localhost gateway (zero OAuth extraction), the provider bills it and the board shows `Est. USD` when prices are known, or an OpenCode Go plan covers its own models, without an amount; `claude-code` runs the user's `claude` on their plan; say that no worker starts before "Yes"; then the coding tasks of a `/swarm` always run on this preset, a change applies to the next worker, also in open sessions, and only the CLI can name another provider)
   - Options:
     - `"No — use Antigravity native workers only"` → `workers.enabled: false`; save no other `workers` key, so a saved provider and model stay
     - `"Yes — enable opt-in provider workers"` → `workers.enabled: true`, then the steps below
   - After "Yes", go one step at a time:
     1. **Provider.** Ask which one, and say which have a key in `workers.keys`: DeepSeek (`deepseek`); Command Code (`commandcode`), whose plan needs API access; or one that is not tested with a real account: OpenRouter (`openrouter`), OpenCode (`opencode`) or Anthropic (`anthropic`). Anthropic gives no cost estimate, and its key check does not see the balance. A key is the user's own, under the terms of that provider. Or Claude Code (your plan) (`claude-code`): no key (the user runs `claude` and signs in), only `accept-edits` in a worktree, no terminal or sandbox.
     2. **Key** (not for `claude-code`). When `workers.keys` is `false` for it, say that no worker can start until the key is saved, and show this command, with the real path, for a terminal of the user's own: `node "<broker-cli-dir>/ignis-workers.mjs" key set <id>`. Never ask for the key in the chat, and do not run the command yourself. Let the user save the key now or later; `key status <id>` of the same script says whether it is saved.
     3. **Model and effort.** With the key saved, run `node "<broker-cli-dir>/ignis-workers.mjs" models --provider <id>`. Let the user pick a model from that list, then one of its effort levels, or `null` for the default of the model; a model without known levels gets no effort. A new choice of `claude-code` needs this list to be saved. For a long list, ask what they look for and show the few that fit.
     - **Never set `workers.allowExtraUsage`** (spending past the plan): only the user does, in Settings of the panel.
     4. **Later** (not for `claude-code`). Without the key there is no list. For DeepSeek offer `deepseek-flash` and `deepseek-v4-pro`; for another provider ask for the exact model id, and say that the first spawn checks it. "Yes" can be saved like this; repeat at the end that no worker can start yet, with the command.

### Batch 2 (Q8–Q9 — ONLY when Q3 or Q5 needs a choice among several `agy` models, custom steps, or an external CLI)

8. **Q8 — Internal Quota (`agy`) Models & Custom Chain Steps (`is_multi_select: false` — ONLY when Q3 or Q5 includes `agy` selection or a custom chain)**
   - Question: *"Which probed Antigravity (`agy`) model slugs should fill the internal-quota steps (or custom chain steps)?"*
   - Present the probed `agy.claudeModels` (e.g. `claude-opus-5-5-medium`), `agy.geminiNeonModels` (e.g. `gemini-4-neon-high`) and `agy.geminiCarbonModels` neutrally. When offering a Carbon slug, show the Carbon cost notice from Q3. If `--probe` found no allowed `agy` model, say so and let the user supply a slug the review accepts, or use a step on an external CLI or a worker provider instead.
   - For `"Custom fallback chain"`, confirm 1–5 ordered steps (`{ provider, model, effort }`: `provider` is `claude`, `codex`, `agy`, or the id of a provider with a key, never `claude-code`; `agy` takes no `effort`; `agy` requires an explicit model slug; among Gemini only Neon or Carbon).
   - **A step on a worker provider** runs with the user's own key, and the provider bills each review, unless an OpenCode Go plan covers the model; `workers.enabled` can stay `false`. Offer only providers that are `true` in `workers.keys`. For another one, show the `key set <id>` command of Q7 for a terminal of the user's own; the key never goes in the chat. Let the user pick a model from `node "<broker-cli-dir>/ignis-workers.mjs" models --provider <id>`. When it has effort levels, always ask for one and name its default, if it has one; otherwise save `effort: null`. The save checks these steps. Then offer the smoke test of Q9.

9. **Q9 — External CLI Backend (`is_multi_select: false` — whenever Q3 or Q5 chain includes an external CLI step)**
   - Question: *"Which external CLI should run the external step in the fallback chain?"* Options: `claude` (Claude Code CLI — Opus, `effort: "medium"` for Phase 4 and Phase 0 unless overridden; valid `low|medium|high|xhigh|max`) vs `codex` (Codex CLI — Sol / config default; `null` or a level), noting which CLIs `--probe` detected.
   - Reuse the chosen external CLI backend (and model) for whichever of `reviewRouting` and `planReview` includes an external CLI step unless the user requested different chains.
   - If `codex` is chosen, follow with a dynamic model question (`is_multi_select: false`): the probed `codex.solModels` **plus** `"Use Codex config default (omit -m)"` (showing `configDefaultModel` if detected).
   - Offer a smoke test to verify auth and entitlement of any configured step. `agy` needs `--model <slug>`. A worker provider needs `--model <id>`, and `--effort <level>` when the model has levels; its test costs the user a little, or counts toward an OpenCode Go plan:
     ```bash
     node "<broker-cli-dir>/run-blind-review.mjs" --smoke-test --backend <claude|codex|agy|provider id> [--model <model>] [--effort <level>]
     ```

## Step 3 — Apply Configuration Automatically

1. **Register Managed MCPs.** `register-mcp` reads `~/.gemini/config/mcp_config.json` (or `--from <path>`), moves literal `env`/`headers` secrets into `~/.ignis-broker/.env` as `IGNIS_<SERVER>_<KEY>`, and merges into `~/.ignis-broker/servers.json` (a server with the same name is replaced, and re-registering resets its `--per-workspace` and `--cli-fallback` settings, so pass them again). Pool a server per workspace with `--per-workspace <names>`: list the servers whose `suggestedPerWorkspace` is true in the probe, and let the user add or drop names. The flag takes a comma-separated list; a bare `--per-workspace` is ignored. Omit it when no registered server is suggested.
   - All discovered MCPs:
     ```bash
     node "<broker-cli>" register-mcp --all --per-workspace <comma-separated-names>
     ```
   - A subset:
     ```bash
     node "<broker-cli>" register-mcp --servers <comma-separated-names> --per-workspace <names-among-them>
     ```
   - When `memtrace` is among the servers, add `--cli-fallback memtrace=memtrace`.
   - `import-mcp` has no per-workspace flag, so use `register-mcp` in the wizard.
   - Show the server list it prints.

2. **Persist Choices.** Save the JSON from a temporary file with `--save-file` (or pipe it with `--stdin`). Prefer these over `--save '<json>'`: Windows PowerShell 5.1 strips its inner double quotes. Only one of `--save`, `--save-file`, `--stdin` per call.
   ```bash
   node "<broker-cli>" onboarding --save-file <path-to-json>
   ```
   Example (fill it from the answers):
   ```json
   {
     "version": 1,
     "completed": true,
     "skipped": false,
     "completedAt": null,
     "brokerManagedServers": ["context7", "serena"],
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
     "externalCli": { "planOnly": false },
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
   - `brokerManagedServers` replaces the saved list: keep its servers (`--get`) and add those registered in 3.1.
   - Leave out `codeIntelligence` and `memtrace`: 3.3 saves them.
   - No question asks for `externalCli`: leave it out to keep it.
   - The accepted values and the save rules are in [saved-fields.md](./references/saved-fields.md); read it before writing the JSON.
   - When the save output has `notices`, show them to the user. A refusal that names a step, such as `reviewRouting.fallbackChain[0]`, saved nothing: ask for that step again.
   - A save refused with `not saved:` names a damaged stored chain. Show the message, ask Q3 (`reviewRouting`) or Q5 (`planReview`) if the user has not answered it, and save that answer. If the next refusal names the other chain, save both answers together. Never choose a chain for the user.
   - If the user chose to skip onboarding entirely:
     ```bash
     node "<broker-cli>" onboarding --skip
     ```
     When it is refused with `not saved:`, tell the user that a stored chain is damaged, and let them choose between repairing it (Q3 or Q5) and `onboarding --reset`, which erases every saved answer. After a `--reset`, run `--skip` again.

3. **Code intelligence (Q2).** After `--skip`, go to 3.4. Once 3.2 has saved, run the command of the answer, which saves it too:
   - A server the user has: `node "<broker-cli>" code-intelligence --use <name>`
   - None: `node "<broker-cli>" code-intelligence --none`
   - mcpls: when `mcpls.available` is `false`, show `mcpls.install.command` and its `note` for a terminal of the user's own; do not run it yourself. Once installed, run `node "<broker-cli>" code-intelligence --set-up-mcpls`.

   Show its message or error. After an error the earlier choice stays: ask Q2 again or go on.

4. **Resume.**
   - Confirm what was configured in 2–3 lines.
   - When the current folder is a project and `node "<broker-cli-dir>/ignis-project.mjs" status --json --cwd "<repo-dir>"` shows `setup: "pending"`, load skill `ignis-project-setup`; its step 2 offers now, later or never.
   - Then resume the user's request, unless it is already done.
