---
id: ADR-061
title: "The Panel Changes Settings, and Receives Keys Only Sealed"
status: accepted
date: 2026-12-25
superseded_by: null
issues: [AGYSWM-320, AGYSWM-338, AGYSWM-339, AGYSWM-340, AGYSWM-341, AGYSWM-342, AGYSWM-343, AGYSWM-344]
scope: [ui/workers-panel.html, ui/settings.js, ui/settings.css, ui/setup.js, scripts/lib/key-box.mjs, scripts/workers/panel-token.mjs, scripts/workers/panel-html.mjs, scripts/workers/settings-service.mjs, scripts/workers/provider-keys.mjs, scripts/broker/onboarding-save.mjs, scripts/broker/cli-models.mjs, scripts/broker/server.mjs, scripts/workers/mcp-tools.mjs, scripts/ignis-broker.mjs]
---

# ADR-061: The Panel Changes Settings, and Receives Keys Only Sealed

**Refines ADR-020 and ADR-025.**

## Context
- The setup ran in the chat only, and a key was typed in a terminal. The Ignis Workers panel showed workers and could not change a setting.
- The panel reaches the broker only through the host, with `tools/call`.
- The host is closed and updates itself. What it keeps from a call cannot be relied on.
- Measured in the Antigravity app on Windows, 2026-12-25, with a test plugin: none of the panel's calls, arguments or answers was in the app's files (398 with the app open, 720 with it closed) or in the hook payloads. A call of the model, made as a control, was in both. The keys stay sealed, because an update of the app can change this.

## Options Considered
1. **The key in plain text in the call (rejected):** the host would see it.
2. **A local web page of the broker (rejected):** a second interface and a second way in, outside the panel.
3. **The terminal only (rejected):** the setup in the panel would stop at every key. It stays as a way, and as the fallback.
4. **A box sealed in the panel for the broker (chosen).**

## Decision
### One app tool
- `worker_ui_settings` is marked for the panel only (`visibility: ["app"]`). Its actions are `read`, `detect`, `models`, `save`, `key_open`, `key_save`, `key_remove`, `register_mcps`, and for the code intelligence of [ADR-066](ADR-066-code-intelligence-by-a-language-server.md) `code_status`, `code_use` and `code_set_up`. No answer holds a key or the token.

### A token for every change
- `save`, `key_open`, `key_save`, `key_remove`, `register_mcps`, `code_use` and `code_set_up` need the token of the panel's page. `read`, `detect`, `models` and `code_status` change nothing and need none, so the panel sends it only with a change. The broker puts the token in the page when it serves it.
- The token is in the file `panel-token` of the broker data folder, because a host may keep the page longer than the broker lives.
- It keeps a tool call of a model or of another MCP client from changing the settings by itself. It does not stop a program with the user's rights: that can read the file, or run the command line.

### Sealed keys
- For each key the broker opens a box and gives its public key (ECDH on P-256). The panel makes its own pair and encrypts with AES-256-GCM, with a key derived by HKDF-SHA256. The box is bound to the provider.
- A box works once, for 5 minutes, and at most 8 are open. Its private half is only in memory.
- The panel empties the field when it reads it. A key that could not be checked is typed again to be saved without a check, so the panel keeps no plain text.
- The panel does not send settings with a model or an effort that looks like a key: `sk-` at the start, or 16 letters and digits without a break. No model of the public lists (4,498 ids of models.dev on 2026-12-25) has that form.
- A panel without `crypto.subtle` shows no key field. It shows the `key set` command.

### One path for save and check
- The panel, `onboarding --save*` and `register-mcp` use the same functions (`onboarding-save.mjs`). The panel and `key set` check and save a key with the same function. Only the panel can turn on extra usage of Claude Code workers ([ADR-067](ADR-067-claude-code-as-a-worker.md)).
- The panel can change only the listed sections. A change in Settings does not mark the setup as done. A refusal keeps the field path and shows `***` for a typed model or effort, because a key can be pasted there by mistake.
- The model list of a review step leaves out the models that a review refuses.

### The look at the computer
- `detect` runs `onboarding --probe` in a child process, because the probe blocks its process. It has 60 seconds, a second call shares the running one, and the daemon ends it when it stops. The answer holds no environment value, URL, command or header of a server.

### The models of a review step
- Antigravity: what `agy models` lists.
- Claude Code and Codex: the newest two versions of each model. Neither program has a command that lists its models, so `detect` reads the names from the files they keep: `additionalModelCostsCache` in `.claude.json`, and `models_cache.json`. Only the names leave the Claude file.
- These files are not documented. The plugin also has a list of its own, read at each release: it completes the Claude file, and it completes a Codex file that is older than it. A newer Codex file is used alone, because it holds what the account can use. An empty field stays the latest Opus, and a name can always be typed.
- Every list has two groups, "Latest" and "Older versions". A model is latest until a newer version of the same name exists, whatever its age. The providers do not say this, so the panel reads the version in the name: a date or a size (`-20260514`, `-08-2024`, `-70b`) is not a version. A name without a version, or that it cannot compare, stays in "Latest".

### Drafts and polling
- Settings keeps the changes in the panel until Save. Keys, MCP servers and the code intelligence (its choice and the set-up of mcpls) are saved at once.
- The panel reads the settings at its start and again when Settings is opened, and then shows a change made elsewhere if there is no draft. The polling of the workers stops while Settings is shown and never redraws it.

### The setup
- One step per screen. It saves at the end, except keys, MCP servers and the set-up of mcpls, which are saved at once. Skip setup saves that it was skipped.
- The choice of code intelligence is saved at the end too, right after the other answers: a damaged stored review chain refuses every save until the answers of the review steps replace it. When only this choice cannot be saved, the setup is done, and the last screen gives the reason and points to Settings.
- It differs from `/ignis-onboarding`: it does not offer to trust a repository's broker config and does not set up a project's trackers. Both stay in the skills. It runs no smoke test.

## Consequences
- The skill and the panel write the same files, so either one can be used.
- A key set in the environment is changed where it is set; the panel offers no Replace or Remove for it.
- A program that runs with the user's rights, an agent's commands included, can read the token file and `.env`, as before.
- One daemon per data folder (`daemon.lock`), so two processes do not make two tokens.
- A refused `servers.json` in `register_mcps` can leave an `onboarding.json` with the defaults.

## Verification & Links
- **Code / Contracts:** `scripts/workers/settings-service.mjs`, `scripts/lib/key-box.mjs`, `scripts/workers/panel-token.mjs`, `scripts/workers/panel-html.mjs`, `scripts/broker/onboarding-save.mjs`, `scripts/broker/cli-models.mjs`, `ui/settings.js`, `ui/setup.js`
- **Tests:** `tests/settings-service.test.mjs`, `tests/onboarding-cli.test.mjs`, `tests/key-box.test.mjs`, `tests/panel-token.test.mjs`, `tests/panel-html.test.mjs`, `tests/settings-ui.test.mjs`, `tests/setup-ui.test.mjs`, `tests/workers-provider-keys.test.mjs`
- **Tracker:** AGYSWM-320; see ADR-020 and ADR-025
