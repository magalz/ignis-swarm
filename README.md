<p align="center">
  <img src="assets/logo.svg" alt="Ignis Swarm Logo" width="88" height="88" />
</p>

<h1 align="center">Ignis Swarm (<code>ignis-swarm</code>)</h1>

<p align="center">
  <strong>See what your Google Antigravity <code>/swarm</code> is doing, and have the result reviewed before you trust it.</strong><br/>
  A free plugin. No setup needed to start.
</p>

<p align="center">
  <a href="https://github.com/magalz/ignis-swarm/releases/tag/v2.3.1"><img src="https://img.shields.io/badge/release-v2.3.1-orange" alt="Release v2.3.1" width="94" height="20" /></a>
  <a href="https://codecov.io/gh/magalz/ignis-swarm"><img src="https://codecov.io/gh/magalz/ignis-swarm/graph/badge.svg" alt="Codecov Coverage" width="112" height="20" /></a>
  <img src="https://img.shields.io/badge/node-%3E%3D22-brightgreen" alt="Node >= 22" width="78" height="20" />
  <img src="https://img.shields.io/badge/dependencies-zero-blue" alt="Zero Dependencies" width="118" height="20" />
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-lightgrey" alt="MIT License" width="78" height="20" /></a>
</p>

<p align="center">
  <img src="assets/swarm-graph.gif" alt="Replay of a real swarm: a coordinator, three workers and a reviewer, with arrows for who writes to whom" width="960" height="382" />
</p>

<p align="center"><em>The Graph tab, replaying a real run: Gemini coordinates, three DeepSeek workers build, and Claude reviews.</em></p>

## Try It

You need Google Antigravity (the app or the `agy` CLI) and Node.js 22 or newer.

```bash
agy plugin install https://github.com/magalz/ignis-swarm
```

Open a new conversation in a repository with uncommitted changes and run:

```text
/ignis-review Review my uncommitted changes.
```

The review runs in a clean context, separate from the agent that wrote the code. With no setup, it uses Gemini 4 Neon (High) on your Antigravity sign-in.

To see a swarm, use the Antigravity app or the web interface of the CLI (`agy --hub`): run a `/swarm` and ask the agent to open the Ignis Workers panel.

## What You Get

- **A view of your swarm.** The board shows the posts in order, the members list shows each worker and its model, and the graph replays who wrote to whom.
- **Independent reviews.** One reviewer is given only the diff; another checks the result against what you asked for. You can give the reviews to another model, such as Claude or GPT.
- **A plan before the code.** `/plan` sets the acceptance criteria and splits large work into tasks that do not touch the same files.
- **Workers outside Antigravity, if you want them.** Use your own Claude plan, through the official `claude` CLI, or your own provider key. They are off by default. See [Worker providers](#worker-providers).

<p align="center">
  <img src="assets/swarm-members.png" alt="Members tab: a Gemini coordinator, three DeepSeek workers and a Claude Code reviewer, each with its model" width="960" height="384" />
</p>

---

## Prerequisites & Installation

- **Google Antigravity** (App or `agy` CLI)
- **Node.js `>= 22`** (powers the zero-dependency hooks and bundled MCP broker). CI runs Node 22, 24 and 26 on Ubuntu and Windows, and Node 24 on macOS.

### Install via Antigravity CLI

```bash
# Install directly from GitHub
agy plugin install https://github.com/magalz/ignis-swarm

# Or install from a local clone
git clone https://github.com/magalz/ignis-swarm.git
agy plugin install ./ignis-swarm
```

### Verify Installation

```bash
agy plugin list
```

You should see `ignis-swarm (enabled, 2.3.1)` with **11 skills, 4 agents, 1 rule, 5 hooks, and 1 MCP server**. The four agents are `verifier`, `acceptance-auditor`, `doc-auditor` and `blind-edge-hunter`.

### Updating & Opt-In Update Alerts

Update checks are **off by default** (zero network traffic and zero prompt tokens unless enabled). Enable them during `/ignis-onboarding` (Q6) or via CLI:

```bash
node <plugin-root>/scripts/ignis-update.mjs enable
node <plugin-root>/scripts/ignis-update.mjs check
node <plugin-root>/scripts/ignis-update.mjs install
```

When enabled, `SessionStart` checks for newer stable releases at most once every 24 hours via a bounded, rate-limit-free `HEAD` redirect check. When an update is available, the agent presents 4 choices at the end of its turn (**Install now**, **Remind me tomorrow**, **Skip this version**, or **Disable update alerts**). `install` stops the local broker daemon first, detects Antigravity Marketplace installs (`ignis-swarm@<source>`) or falls back to GitHub, refuses to overwrite symlinks and git checkouts with local work (a clean clone of this repository, which is what `agy plugin install` leaves, is fine), and requires explicit confirmation via `PreToolUse`. From v2.2.2 on, the update also works on Windows while Antigravity is open. To update from a version before v2.2.2, close Antigravity and run `agy plugin install https://github.com/magalz/ignis-swarm` once, from a terminal outside the plugin folder. Do the same if the folder is still locked. Set `IGNIS_DISABLE_UPDATE_CHECK=1` to suppress all checks regardless of config.

---

## How It Works

Most multi-agent setups rely on verbose personas and hope the model remembers every rule across long sessions. **`ignis-swarm`** enforces engineering rigor through **structural mechanisms** instead:

- **Adaptive `/plan` with silent triage & early mode selection** — `/plan` classifies work into three archetypes (`Bootstrap`, `Build / Change`, `Investigate`) plus the `Split Gate`, picks `Solo`, `/swarm`, `/boost`, or `/teamwork` early, and offers an opt-in 1-pass plan review.
- **Ephemeral `.ignis-swarm/` workspace state (`scripts/ignis-workspace.mjs`)** — Post-approval Phase 0.5 creates self-ignored `.ignis-swarm/active/` artifacts (`manifest.json`, `plan.md`, and for `/swarm` only, pre-baked `briefs/<task-id>.md`) in one atomic `prepare` step, enabling slim pointer-based `/compact` handoffs, automatic `SessionStart` resume detection, and clean archival on completion. The same machine-local, git-ignored folder holds `project.json` (project setup, fingerprint, trackers and backlog destination), `backlog.json` (local backlog) and, for a local brief, `project-brief.md`; the default brief is the committed `.agents/rules/ignis-project.md`.
- **Outer-loop BDD + inner-loop TDD & cache-preserving escalation** — Every task starts with observable `Given / When / Then` criteria and a failing test first, while `/swarm` keeps the Coordinator at `medium` effort and escalates repeated gate failures to a fresh-context specialist.
- **Auditable decision trails** — Technical choices (`docs/adr/ADR-NNN-*.md`) and business rules (`docs/bdr/BDR-NNN-*.md`) live in 1 file per decision with a lean `INDEX.md`, enforced by a deterministic `Stop` hook.
- **Unbiased 3-lens final audit** — Configurable multi-step fallback chains (`claude`, `codex`, `agy`, and [worker provider](#worker-providers) steps; among Gemini models only Neon and Carbon) drive both the diff-only blind reviewer (`scripts/run-blind-review.mjs` / `@blind-edge-hunter`) and the independent acceptance auditor (`scripts/run-acceptance-review.mjs` / `@acceptance-auditor`), using hybrid `/swarm` handoffs (`--execution-context swarm`) in swarm sessions and headless `agy` CLI execution in standalone runs.
- **Resilient local MCP broker (`ignis-swarm_broker`)** — Supervises `stdio` and Streamable HTTP MCP servers behind 4 compact meta-tools with auto-reconnect, per-workspace pooling, local-first/global-fallback config, and spill-to-file output truncation.
- **Code intelligence, if you want it:** Agents can ask the language servers of your computer for definitions, uses and errors, through [mcpls or a server you already have](#code-intelligence). Each project names the servers it lacks; the plugin installs nothing by itself.
- **One panel for the whole team:** The Ignis Workers panel shows native `/swarm` workers, optional plugin workers on [your own provider key or your Claude plan](#worker-providers) and external reviewers side by side. Its **Swarm** tab has a board, the members and a graph with a replay; its **Settings** tab holds the setup, one question per screen.

---

## First-Run Setup (`/ignis-onboarding`)

The setup is optional. Ask for your task first: it runs with the default settings, and the agent offers **`/ignis-onboarding`** once, after the result. You can run it at any time, also to reconfigure. Subagents and `/swarm` workers never receive the offer.

A new user can start in either place: open the Ignis Workers panel and press **Start setup**, or run `/ignis-onboarding` in the chat.

**In the panel.** Ask the agent to open the Ignis Workers panel (it calls `worker_board`). The first screen offers **Start setup** until the setup is done or skipped. The setup asks one question per screen. Keys and MCP servers are saved at once, and so is mcpls when you choose **Set up**; everything else, the choice of code intelligence included, is saved at the end. The **Settings** tab changes the same settings later:

- provider keys: add, replace or remove
- workers: on or off, provider, model, effort, how many at once, sandbox
- the steps of the code review and of the plan review
- MCP servers: add them to the broker
- [code intelligence](#code-intelligence): a server you already have, mcpls set up by the plugin, or none
- update alerts, `/boost` and `/teamwork`, and the transcript size of the compaction notice

Changes in Settings are saved with **Save**; keys, MCP servers and code intelligence are saved at once. A key is typed in the panel or in a terminal of your own, never in the chat. A key that is set in the environment is changed where it is set. The panel does not offer to trust a repository's broker config and does not set up a project: the chat skills do that.

The wizard probes your environment (with secrets redacted), briefs you neutrally before every question (no default labels), and configures 7 areas across Batch 1 (Q1–Q7) + conditional Batch 2 (Q8–Q9), saved to `~/.ignis-broker/onboarding.json`:

1. **Managed MCP Servers (Q1)** — Selectively register discovered MCP servers into `ignis-broker` without modifying your existing `~/.gemini/config/mcp_config.json`.
2. **Code Intelligence (Q2)** — Use a server you already have (such as Memtrace or Serena), set up mcpls, or use none (the default). See [Code Intelligence](#code-intelligence).
3. **Phase 4 Reviewer Fallback Chain (`reviewRouting`, Q3 + Q8–Q9)** — Q3 chooses an ordered 1–5 step fallback chain (`reviewRouting.strategy: "chain"`, `fallbackChain`) across external CLIs (`claude` / `codex`, each with an optional effort; without one, Codex uses its own settings), models of a [worker provider](#worker-providers) with your own key (`{ provider, model, effort }`), and probed `agy models` (`agy.claudeModels`, `agy.geminiNeonModels`, `agy.geminiCarbonModels`; among Gemini models only Neon and Carbon may review): `External CLI -> Internal Quota Claude -> Gemini Neon High`, `Internal Quota Claude -> Gemini Neon High`, `External CLI -> Gemini Neon High`, `Gemini Neon High only`, or a `Custom fallback chain`. Batch 2 Q8–Q9 selects concrete `agy` slugs, provider steps and external CLI backend/model with an optional `--smoke-test`:
   - Drives both `scripts/run-blind-review.mjs` (diff-only blind review) and `scripts/run-acceptance-review.mjs` (plan + diff + ADR/BDR acceptance review).
   - **Hybrid `/swarm` + `agy` CLI execution:** Standalone runs execute `agy` steps headlessly via `agy --settings`; inside `/swarm`, `--execution-context swarm` yields `swarmHandoff: true` on `agy` segments so the coordinator spawns native `/swarm` reviewer workers with the authorized model slug and resumes at `--start-index` if needed. Steps on a worker provider are never handed to the swarm: the runner runs them itself.
   - `PreToolUse` (`run_command|invoke_subagent|swarm`) blocks un-routed `invoke_subagent` Phase 4 reviewer calls, blocks unauthorized `swarm` `add`/`model` reviewer spawns until `swarm_handoff` is recorded, and rejects refused reviewer models (every Gemini model except Neon and Carbon). `SessionStart` injects `[ignis-swarm][Phase 4 Review Routing]` with the resolved chain and script paths.
4. **Antigravity Plan Tier (`executionModes.paidPlan`, Q4)** — Record whether the paid modes (`/boost`, `/teamwork`) are available: `true` means they are available, `false` means they are not available on the user's plan, and `null` means the plan tier is not recorded.
5. **Opt-In Phase 0 Plan Review (`planReview`, Q5 + Q8–Q9)** — Configure optional 1-pass pre-proposal plan review via `scripts/run-plan-review.mjs` (`disabled`, `native_subagent`, or `chain` with `fallbackChain` reusing Phase 4 or a separate preset/custom chain; default `effort: "medium"`, bounded 512 KiB plan input, Claude `--tools ""`, Codex isolated empty temp `cwd`, and `agy` deny-all `--settings`). Q8–Q9 picks `agy` slugs and external CLI backend when Q5 uses a chain. Legacy `headless_always` and v1.2.x stored strategies remain read-compatible.
6. **Opt-In Update Alerts (`updateAlerts`, Q6)** — Optionally check for newer `ignis-swarm` releases at session start (off by default, at most once every 24 hours via a bounded `HEAD` redirect check; no network request when off). Manage alerts or upgrade with `scripts/ignis-update.mjs`.
7. **Opt-In Worker Providers (`workers`, Q7)**: optionally run coding workers, off by default. With your own key, they run on DeepSeek, OpenRouter, OpenCode, Command Code or Anthropic over unmodified `agy acp` (zero OAuth extraction). **Claude Code (your plan)** needs no key and runs the `claude` program you signed in to. See [Worker providers](#worker-providers).

Issue trackers and the backlog are no longer global: the wizard ends by checking the project's setup status and offering `ignis-project-setup` when setup is pending.

> Deep dive into `onboarding.json` schema, CLI probing, and smoke tests: **[Getting Started & Onboarding](https://github.com/magalz/ignis-swarm/wiki/Getting-Started-and-Onboarding)**.

---

## Project Setup (`ignis-project-setup`)

After onboarding is done or skipped, the first interactive session in a project offers **`ignis-project-setup`** after the result of your request; run it any time to reconfigure. It detects the stack from `git ls-files`, lockfiles, key files, CI files, `package.json` scripts and the git remote, reads a bounded set of those files, and drafts a short brief. It asks at most four open questions (purpose; conventions no tool enforces; fragile or do-not-touch areas; delivery) plus two choices: where the brief lives and where deferred work goes. A question the investigation already answered is skipped.

The brief holds only facts an agent cannot cheaply discover: purpose, commands, non-obvious layout, conventions, constraints and delivery. It is never a generated codebase summary and never a secret value. The default is the committed `.agents/rules/ignis-project.md` with `trigger: always_on`, which Antigravity loads in the App, CLI and IDE and `/swarm` workers see once it is committed. The alternative is machine-local `.ignis-swarm/project-brief.md`, for a repository you do not want to commit to; `SessionStart` then points the agent at it, and only when git confirms nothing under `.ignis-swarm/` is tracked.

Freshness is deterministic. Setup records SHA-256 hashes of the key files (manifests, lockfiles, CI files, tool-version files) in `.ignis-swarm/project.json`; `SessionStart` compares them with plain file reads and prints only a count and a command. At closure, every mode refreshes the brief when the slice changed what it states, or runs `mark-fresh` when `status` reports a stale fingerprint; `/swarm` does this at the end of Phase 3, before its Phase 4 review.

Trackers and the backlog are per project, in machine-local `.ignis-swarm/project.json`, never in a committed file. A project without setup, or with setup skipped, keeps using the global `onboarding.json` trackers. If git tracks any file under `.ignis-swarm/`, or git fails, the project state is refused. The backlog goes to the local `.ignis-swarm/backlog.json` or the project's first tracker; issues in an external tracker are created only after you confirm one batch that names the tracker kind and `ref`, and a failed tracker call falls back to the local backlog.

```bash
node <plugin-root>/scripts/ignis-project.mjs status --json
```

---

## Day-to-Day Commands & Skills

### 1. Primary Feature Workflow (Use Native Antigravity Commands)

`rules/AGENTS.md` automatically wires Antigravity's native commands to `ignis-swarm`:

| Step | Command you type | What happens |
| :--- | :--- | :--- |
| **1. Plan** | `/plan <feature or slice goal>` | Loads `ignis-plan` (Phase 0): silent three-archetype triage plus the `Split Gate`, early mode selection (`Solo`, `/swarm`, `/boost`, `/teamwork`), YAGNI gate, frozen contracts, optional 1-pass `run-plan-review.mjs`, and post-approval Phase 0.5 `.ignis-swarm/active/` creation via `ignis-workspace.mjs prepare`. For a large request written without `/plan`, the agent suggests it in one sentence and waits; a small one goes straight to the work. |
| **2. Compact** | Run `/compact` via the slash menu with the slim `Preserve: ...` pointer payload *(from Phase 0)* | Compacts the conversation cleanly while pointing to `.ignis-swarm/active/manifest.json`, real branch, `baseSha`, and tracker IDs. |
| **3. Execute** | Run `/swarm` *(or `/boost`, `/teamwork`, or continue in `Solo`)* via the slash menu with the payload-only launch block | Executes the approved plan natively in the chosen mode. For `/swarm`, loads `ignis-swarm` to read pre-baked briefs from `.ignis-swarm/active/`, dispatch waves, verify each task, write ADRs/BDRs, refresh the project brief, run the 3-lens final audit, and archive `.ignis-swarm/active/`. |

> [!IMPORTANT]
> **Handoffs are payload-only:** pasting text that starts with `/compact`, `/swarm`, `/boost`, `/teamwork`, or `/effort` sends plain text and does not trigger the command; pick the command from the slash menu and paste only the payload.
>
> **Always use native `/swarm` (not `/ignis-swarm` alone) to run a swarm.**
> Antigravity only activates the native Swarm message board and `swarm` tool when you invoke `/swarm` explicitly. Once `/swarm` starts, `rules/AGENTS.md` automatically loads the `ignis-swarm` coordinator playbook.

### 2. Standalone On-Demand Playbooks

Call these directly whenever you don't need a full multi-wave slice:

| Command | When to use it |
| :--- | :--- |
| **`/ignis-onboarding`** | First-run setup or reconfiguring MCP broker servers, code intelligence, `reviewRouting`, plan review, update alerts, or worker providers. |
| **`/ignis-project-setup`** | Detect the project stack, confirm the project brief, and bind per-project trackers and backlog. |
| **`/ignis-bug-fix`** | Standalone bugs or regressions: failing repro test first (Red), root-cause trace, `attack-the-premise` after 2 failed attempts, minimal fix, runtime proof. |
| **`/ignis-investigate`** | Read-only architectural questions or incident forensics (optionally parallelized), separating **Observed**, **Inferred**, and **Unknown** facts. |
| **`/ignis-benchmark`** | Methodological audit (*"Explain the Number"*) before trusting or reporting any latency, throughput, memory, or speedup claim. |

### 3. Stage Skills (Auto-Triggered & Usable Directly)

These skills trigger automatically during `/plan` and `/swarm`, and also work standalone when called directly:

| Command | Standalone use |
| :--- | :--- |
| **`/ignis-tdd-bdd`** | Implement a task with strict BDD + TDD, boundary-only mocking, and zero narrative inline comments. |
| **`/ignis-review`** | Run `@verifier` checks or the 3-lens final audit (`blind-edge-hunter` + `@acceptance-auditor`) on your current diff. |
| **`/ignis-audit-docs`** | Create/update `docs/adr/ADR-NNN-*.md`, `docs/bdr/BDR-NNN-*.md`, `INDEX.md`, and optional tracker links. |
| **`/ignis-broker`** | Query/call managed MCP servers via `ignis-swarm_broker` or troubleshoot the broker daemon. |
| **`/ignis-plan`** | Run Phase 0 planning rules directly outside Antigravity's native `/plan` UI mode. |

> Full reference with examples and trigger matrix: **[Commands & Skills Reference](https://github.com/magalz/ignis-swarm/wiki/Commands-and-Skills-Reference)**.

---

## The 5-Phase Workflow

```mermaid
flowchart LR
    P0["Phase 0: /plan\n3 Archetypes + Split Gate · Mode Select\nYAGNI · Optional Plan Review\nPhase 0.5 .ignis-swarm/active/"]
    HO["Pointer Handoff\nSlim /compact + payload\nMode Launch + payload"]
    P12["Phases 1-2: /swarm Waves\nPre-Baked 5-Field Briefs\nBDD+TDD · @verifier · Escalation"]
    P3["Phase 3: @doc-auditor\n1-File ADRs/BDRs · INDEX.md\nCoordinator: Brief Refresh · Opt-In Sync"]
    P4["Phase 4: 3-Lens Audit\nblind-edge-hunter (diff-only)\n@acceptance-auditor"]
    P5["Phase 5: Closure\nArchive .ignis-swarm/active/\nSummary & Final /compact"]

    P0 --> HO --> P12 --> P3 --> P4 --> P5
```

1. **Phase 0 (`/plan` + Post-Approval Phase 0.5):** Silently classifies the request into 1 of 3 archetypes (`Bootstrap`, `Build / Change` + modifiers, `Investigate`) or stops at the `Split Gate`, selects the execution mode early (`Solo`, `/swarm`, `/boost`, or `/teamwork`), maps callers/callees and `docs/{adr,bdr}/INDEX.md`, enforces `subtract-before-you-add` and YAGNI, freezes shared contracts (Wave 0), and optionally runs a 1-pass pre-proposal review via `scripts/run-plan-review.mjs`. After explicit user approval, Phase 0.5 creates ephemeral `.ignis-swarm/active/` (`manifest.json`, `plan.md`, and `/swarm` worker briefs) in one atomic `prepare` step via `scripts/ignis-workspace.mjs`.
2. **Phases 1–2 (`/swarm` Coordinator + Workers):** Marks the active plan `in_progress` (`ignis-workspace.mjs set-status`), reads pre-baked briefs and posts them verbatim onto the `/swarm` board (since linked git worktrees don't inherit git-ignored `.ignis-swarm/`), runs at Balanced / `medium` effort when briefs are pre-baked, gives every worker an explicit `model` ([defaults per kind of worker](skills/ignis-swarm/references/model-routing.md)), pairs waves with `@verifier` (Red → Green proof, scope check, anti-mock check, factual coverage), delegates 2× gate failures (`attack-the-premise`) to a fresh-context high-reasoning escalation subagent (never `fork: "coordinator"`), and pauses for `/compact` at wave boundaries when context pressure rises.
3. **Phase 3 (`@doc-auditor`):** `@doc-auditor` writes 1 file per `[ADR]`/`[BDR]` decision, updates `INDEX.md` and optionally mirrors links/comments into your connected issue tracker; the coordinator then refreshes the project brief (or runs `mark-fresh`) so the four-step closure runs in the same order in every mode.
4. **Phase 4 (3-Lens Final Audit):** Runs the configured `reviewRouting.fallbackChain` (`claude` / `codex` / `agy` / a worker provider; among Gemini models only Neon and Carbon) for both **`scripts/run-blind-review.mjs`** (diff-only blind audit: committed, staged, unstaged, and untracked non-ignored changes) and **`scripts/run-acceptance-review.mjs`** (independent acceptance audit against the plan, tests, and `docs/{adr,bdr}/`, with working-tree immutability checks). In `/swarm`, `--execution-context swarm` hands `agy` segments off to native `@blind-edge-hunter` and `@acceptance-auditor` workers authorized via `swarm_handoff`; in standalone runs, `agy` steps execute headlessly with `--settings`. A step on a worker provider always runs headlessly inside the runner, also in `/swarm`.

   A `claude` acceptance step has no shell. To let it run your tests, pass `--checks <file>` to `run-acceptance-review.mjs`:

   ```json
   {
     "checks": [
       { "name": "test", "command": ["npm", "test"], "timeoutMs": 600000 },
       { "name": "lint", "command": ["npm", "run", "lint"] }
     ]
   }
   ```

   `command` is the program and then each argument, not a shell command line. `timeoutMs` is optional (default 120000, at most 1800000). A `claude` step may last 180 s plus the limits of all checks: 900 s in this example. A relative `--checks` path is read from `--cwd`. Keep the file outside the repository, or in `.ignis-swarm/active/` once Phase 0.5 has created it (git ignores that folder). Git must not track it, or the runner refuses it. A check runs the code under review with your rights: see [SECURITY.md](SECURITY.md). Hook messages show `--checks <checks-file>` as a placeholder: put your file there, or remove the option when you have none.
5. **Phase 5 (Closure):** Fixes proven `HIGH`/`MEDIUM` findings, archives `.ignis-swarm/active/` from the main checkout via `scripts/ignis-workspace.mjs archive --reason completed`, reports observed coverage and audit verdicts, and emits a pre-filled post-slice `/compact` checkpoint.

> Detailed walkthrough, brief templates, model routing, and compaction checkpoints: **[Five-Phase Swarm Workflow](https://github.com/magalz/ignis-swarm/wiki/Five-Phase-Swarm-Workflow)**.

---

## Built-In Resilience & Safety at a Glance

### Resilient MCP Broker (`ignis-swarm_broker`)
Exposes **4 compact meta-tools** (`broker_list`, `broker_describe`, `broker_call`, `broker_status`) backed by a detached localhost Node.js daemon with lazy auto-start, crash recovery, per-workspace pooling, local-first (`.agents/ignis-broker.json`) + global-fallback (`~/.ignis-broker/servers.json`) config, `${VAR}` secret expansion from `~/.ignis-broker/.env` (global config only), and spill-to-file output truncation.

```bash
# Quick CLI diagnostics
node scripts/ignis-broker.mjs status
node scripts/ignis-broker.mjs discover-mcp
```

How the broker behaves:

- **Local configs need a git repo and your trust.** `.agents/ignis-broker.json` is found only inside a git repository, and is ignored until you review it and run `node scripts/ignis-broker.mjs trust --cwd <repo>`. Trust is bound to the file's exact bytes, so editing it voids trust. `trust --list` shows each entry as `trusted`, `changed` or `missing`. `${VAR}` is never expanded in a local config; keep secrets in the global `servers.json`. See [SECURITY.md](SECURITY.md) for the limits of this trust.
- **`import-mcp` merges** into `~/.ignis-broker/servers.json` and keeps servers registered earlier (a server with the same name is replaced). Literal env/header secrets move to `~/.ignis-broker/.env` as `IGNIS_<SERVER>_<KEY>`; the import is rejected if a generated variable name collides with another server's variable or a value contains a line break.
- **Working directory.** A stdio server without a `cwd` starts in the broker data directory (the daemon's working directory); a `perWorkspace` server without one starts in the workspace's repository root.
- **Program names on Windows.** A variable in the `env` of a server replaces the one of the broker whatever its spelling (`Path`, `PATH`), and the program is searched in that same `PATH`. A program named without a folder is looked up in `PATH`, not in the server's working directory. For a program in that directory, write its relative name with the extension, or the full path. JSON needs each backslash doubled: `"command": ".\\server.exe"`. On every system, relative folders in your own `PATH` are ignored, and on Windows also entries in single quotes; write the full folder, without quotes or in double quotes. A `PATH` in the server's `env` is used as written.
- **Lifecycle.** `stop` ends the daemon, also one that hangs, waits for it and fails, naming its pid, if it survives. It also fails when it cannot confirm that the registered process is the daemon, and then leaves that process running and says what to do. The daemon is started with `--data-dir <dir>`, and the broker hard-kills only a daemon that serves the same data dir. Every `ignis-broker` command takes `--data-dir <dir>` (or `--data-dir=<dir>`), which wins over `IGNIS_BROKER_DATA`: `stop --data-dir <dir>` stops the daemon of that folder. The folder must be an absolute path; otherwise the command is refused, and nothing is started or stopped. A daemon started by an older version has no `--data-dir`: it is asked to shut down, and if it ignores that, end it by hand once. An explicit `restart` stops busy servers at once. A config change lets in-flight calls finish first. The daemon exits after `idleTimeoutSecs` (default 900) without traffic.
- **Errors mask known secrets.** In errors the broker returns, including fallback errors, expanded `${VAR}` values, header values, URL credentials and query values, and every stdio `env` value are replaced with `***` when they are 4 or more characters long. `import-mcp --dry-run`, `trust` and `onboarding --probe` print server configs with every `env` and header value as `***REDACTED***` and URLs without credentials or query; `discover-mcp` prints only server names and flags.

### Code Intelligence

A code-intelligence server tells the agents which code uses a function, where text search only finds words. You choose once per computer, in the setup or in Settings of the Ignis Workers panel, in `/ignis-onboarding` (Q2), or with the commands below:

- **A server you already have**, such as Memtrace, Serena or your own `mcpls`. It is used as you configured it. When it is only in your MCP settings, it is first registered in the broker, with one instance per workspace.
- **[mcpls](https://github.com/bug-ops/mcpls), set up by the plugin.** It connects the agents to the language servers of your computer. The plugin writes `~/.ignis-broker/mcpls.toml` (a file that differs is kept as `mcpls.toml.bak`), registers the program and checks that it answers. When the check fails, everything is put back. When the program was moved or its registration was turned off, set it up again in the same way.
- **None.** The agents search text. Registered servers stay registered.

| Command | What it does |
| :--- | :--- |
| `node scripts/ignis-broker.mjs code-intelligence [--json]` | Shows the choice, the servers that were found, and how to install mcpls when it is missing |
| `node scripts/ignis-broker.mjs code-intelligence --use <server>` | Uses a server you already have |
| `node scripts/ignis-broker.mjs code-intelligence --set-up-mcpls` | Sets up mcpls, checks it and uses it |
| `node scripts/ignis-broker.mjs code-intelligence --none` | Uses no server |

With mcpls set up by the plugin, each project is checked for the language servers it needs: in `/ignis-project-setup`, after the approval of a plan for a new project or of one that adds a language, and once at session start when a new language appears. To check by hand: `node <plugin-root>/scripts/ignis-project.mjs languages [--stack TypeScript,Go] [--json]`. To stop the question in one project, add `--answer never`.

The plugin installs nothing, neither mcpls nor a language server: it shows the command, and you run it. The choice is saved in `onboarding.json` (`codeIntelligence.server`). Language servers can run code of the project they open: see [SECURITY.md](SECURITY.md) and [ADR-066](docs/adr/ADR-066-code-intelligence-by-a-language-server.md).

### Unified Ignis Workers Mission Control & Opt-In Plugin Workers
The existing `ignis-swarm_broker` MCP server powers the unified Ignis Workers Mission Control side panel (`ui://ignis-swarm/workers.html`), opened automatically via `worker_board` in `/swarm` Phase 1 (also when plugin workers are off or no provider key is set). It also opens beside the conversation when the agent starts a plugin worker with `worker_spawn`, in the same tab. In a conversation it first shows the workers of that conversation, and the switch **All conversations** shows the others. It brings three execution sources into one zero-external-URL, zero-`innerHTML` `aux_pane`:

- **Native `/swarm` (read-only observer):** Tracks the active swarm roster, board messages, per-member token usage, and read-only worktree diffs for `share`/`branch` workers without mutating host swarm state.
- **Opt-in plugin workers:** When enabled via `/ignis-onboarding` (Q7), dispatches workers on the provider and model you choose. With your own key they run over unmodified `agy acp` (ToS-compliant: zero OAuth extraction, routed through a `127.0.0.1` loopback gateway with an ephemeral Bearer token per worker). Claude Code workers run your own `claude` program, without a key or gateway. See [Worker providers](#worker-providers).
- **Level 2 external/chain reviewers (`claude`, `codex`, `agy`, worker providers):** Shows live streaming output, fallback-chain attempts, and cooperative cancel controls for active plan, blind, and acceptance review runs. A `claude` or `codex` step shows `may bill <variable>` when a key of the environment may pay for it.
- **Swarm tab:** The same team in the style of Antigravity's own swarm page, with the plugin workers and the reviewers in it too. **Board** has the posts of everyone in order of time, with a search and filters. **Members** shows who works on what; open one to read its posts, send a note, cancel or stop. A native worker is read-only: a note to it goes to your chat, and the coordinator passes it on. **Graph** shows who wrote to whom and can play the posts back. The posts of plugin workers are kept only while the broker runs, the last 40 of each worker ([ADR-063](docs/adr/ADR-063-swarm-tab-and-feed.md)).
- **Saved worker settings:** Plugin workers are off until you turn them on in the Settings tab of the Ignis Workers panel or in `/ignis-onboarding` (Q7); until then a spawn is refused. The saved settings are read at each spawn, so a change needs no restart. A spawn that names no `model` or `sandbox` uses the saved ones (the saved model only when it also names no other provider; Claude Code workers ignore the saved `sandbox`), and the saved effort goes with the saved model. The saved `maxWorkers` limits how many are open at once; a worker that waits for a message counts until `worker_stop`. A changed key in `~/.ignis-broker/.env` is used from the next spawn of that provider, without a restart. A key in the environment of the broker daemon wins over that file, and changing it needs a restart of the daemon.
- **Worker permissions:** for workers with a key, outside `permissionMode: "full"`, a worker's requests to read, search or write outside its workspace are refused. A refusal can end the turn; when there is no other answer, the result says what was refused, and the next `worker_send` continues. These checks have limits: see [SECURITY.md](SECURITY.md).
- **Worker MCP tools (`ignis-swarm_broker`):** `worker_board`, `worker_spawn`, `worker_send`, `worker_cancel`, `worker_status`, `worker_wait`, `worker_apply_diff`, and `worker_stop`. `worker_cancel` ends a running turn; it fails when no turn is running. To end the worker itself, use `worker_stop`. `worker_status` of one worker gives its newest events, up to 64 KB; `eventsLeftOut` counts the older ones it left out.
- **The end of a worker:** the conversation is told by itself when a worker finishes, because the agent waits with `worker_wait` in the background. Antigravity may ask you once for permission to use `worker_wait` ([ADR-070](docs/adr/ADR-070-worker-wait-in-the-background.md)).
- **Removing a worktree:** apply the diff first, and read what the answer leaves out: `submodulesNotApplied` names submodules whose change was not applied, and `nestedRepos` names new folders that are git repositories of their own. Both exist only in the worktree, so save them first. When `worker_stop` with `removeWorktree: true` answers a `worktreeError` that is not null, the folder is still there, mostly because a program still uses it: end that program and repeat that stop. Repeat it also after deleting the folder by hand. Until then the worker gives no diff, and its ID stays taken. The Diff tab of the panel shows the same reason and a button, Retry removal, that repeats that stop. It deletes the folder with all changes in it that were not applied. The broker forgets its workers when its daemon ends, and then their folders stay. After a failed removal, take what you still need from the folder, delete it by hand and run `git worktree prune` in the repository. In any other case the folder can hold the only copy of the worker's changes: look at `git status --ignored` and `git log` in it, save what you need (commits on a branch), and then run `git worktree remove --force <folder>` in the repository.
- **Standalone CLI (`scripts/ignis-workers.mjs`):** Run `node "<plugin-root>/scripts/ignis-workers.mjs" <gateway|status|spawn|send|cancel|diff|stop|key|models>` from any terminal. `gateway` serves DeepSeek only.
- **API cost transparency:** `Est. USD` is shown for plugin workers and for review steps on a worker provider (a Claude Code worker shows `included in your plan` instead), as an estimate from published token rates, not a billing invoice. A worker's cost is the sum of its requests, with what is written to the cache. A worker whose model has no known price shows `no estimate`. When a request reports no usage, or a total includes a worker without a price, the value reads `at least $...`. The double rate of peak hours (01-04 and 06-10 UTC, Monday to Friday) applies exclusively to DeepSeek. The cost of a review shows on its own card when the review ends, and is never part of the totals; a running or cancelled review shows none. Native `/swarm` workers and review steps on `claude`, `codex` or `agy` report `estimatedCostUsd: null` and show no cost. See [SECURITY.md](SECURITY.md) for keys, isolation, observer, and cancellation boundaries.

### Worker providers

Plugin workers are coding workers that run on a model you pay for yourself: with your own key, or on your Claude plan (see **Claude Code on your plan** below). They are optional and off by default. Turn them on in the Settings tab of the Ignis Workers panel or in `/ignis-onboarding` (Q7). The Phase 0 and Phase 4 reviewers use these providers only through a step of their chain, also when workers are off.

`ignis-workers` is not a command on your `PATH`. Run the script of the installed plugin, where `<plugin-root>` is the plugin folder, normally `~/.gemini/config/plugins/ignis-swarm` (`%USERPROFILE%\.gemini\config\plugins\ignis-swarm` on Windows). Onboarding shows the command with the full path.

Steps 1 to 3 are for the providers with a key: `deepseek`, `openrouter`, `opencode`, `commandcode` and `anthropic`. Claude Code (`claude-code`) has no key.

**1. Save a key.** Type it in the Settings tab of the Ignis Workers panel, or run this in a terminal of your own. Never paste a key into a chat:

```bash
node "<plugin-root>/scripts/ignis-workers.mjs" key set <provider>   # deepseek, openrouter, opencode, commandcode or anthropic
node "<plugin-root>/scripts/ignis-workers.mjs" key status --check
node "<plugin-root>/scripts/ignis-workers.mjs" key remove <provider>
```

The key is not shown while you type it. It is checked with the provider and saved in `~/.ignis-broker/.env`; if the check gets no answer, you are asked whether to save it anyway. An environment variable with the same name (`DEEPSEEK_API_KEY`, `OPENROUTER_API_KEY`, `OPENCODE_API_KEY`, `COMMANDCODE_API_KEY`, `ANTHROPIC_API_KEY`) wins over the file. For OpenCode and Command Code the check sends one very small chat request, which the provider may bill. The Anthropic check is free and does not see the balance.

`ANTHROPIC_API_KEY` is often already set for other tools. Anthropic then counts as having a key: `models` asks it too. No worker, and no review step on the `anthropic` provider, runs on it unless you name it or save it. A `claude` step is different: Claude Code itself uses the variable (see **Who pays for a `claude` or `codex` review** below).

**2. List the models.** This asks every provider that has a key and your Claude Code, when it is installed, or only the one you name:

```bash
node "<plugin-root>/scripts/ignis-workers.mjs" models [--provider <provider>]
```

Each line shows the model id, its context and output limits, its effort levels and its price per 1M tokens. When a DeepSeek list cannot be read, the two built-in models are shown.

**3. Start a worker.** Ask the agent, or call `worker_spawn` with `provider`, `model` and `effort`. From a terminal:

```bash
node "<plugin-root>/scripts/ignis-workers.mjs" spawn --id <id> --task "<text>" --provider <provider> --model <model> --effort <level>
```

- Without `provider`, `deepseek-flash` and `deepseek-v4-pro` run on DeepSeek, and every other model runs on the provider saved in onboarding. No provider is ever searched for a model.
- `effort` must be one of the levels of the model. A model without known levels takes none.

**Claude Code on your plan.** A worker can run on the `claude` program that you installed yourself, on your Claude plan. Choose **Claude Code (your plan)** in the Settings tab of the Ignis Workers panel or in the setup, or name it in one spawn: `worker_spawn`, or `ignis-workers spawn --provider claude-code --model <model>`. Plugin workers must be on.

- **What you need:** no key. Run `claude` in a terminal and sign in with a Claude plan. The version must be 2.1.358 or newer. The plugin does not install or update it. The messages of 2.1.358 were recorded on Windows; other versions and systems were not tested.
- **Models:** `node "<plugin-root>/scripts/ignis-workers.mjs" models --provider claude-code` lists what your Claude Code offers. Some models need usage credits.
- **Cost:** it uses your plan. The panel says `included in your plan` and shows the limits of the plan as Claude Code reports them. No amount is shown. A worker that stops at a limit has ended, and its changes stay in its worktree: apply them or stop it, and start a new worker after the reset.
- **Allow extra usage** (`workers.allowExtraUsage`) is off by default. Off: a worker stops when the limits of your plan are reached, and models that need usage credits are refused. On: it goes on, and your Claude account pays. Only Settings in the panel turns it on; `ignis-broker onboarding` can keep it or turn it off, and a spawn has no option for it. A program that runs with your rights can still change the settings file itself.
- **Turning it off** also reaches workers that are already open: the next message is refused when the model needs usage credits or extra usage was already in use, and a running turn is stopped at the next report of its use, so part of that turn can be paid. A worker refused that way ends; start a new one.
- **Limits:** only `permissionMode: "accept-edits"`, in a worktree of its own. It has no terminal, so it cannot run tests or git: you or the review run the checks. The sandbox setting is not for it. Claude Code does not load your settings, hooks, MCP servers, skills, `CLAUDE.md` or `AGENTS.md`; the first message tells the worker to read the project's files. The name of your organisation, when it has four or more characters, is masked with `***` in all its texts, also where a project or a folder has the same name.
- A step of a review chain cannot use it. The `claude` step of a chain is a separate thing and does not change.
- **Which program:** set the `IGNIS_CLAUDE_CMD` environment variable to the `claude` executable that the plugin runs. When it is unset or blank, the plugin runs `claude`. The same variable also applies to `claude` steps in review chains.

**What each provider needs, and what was tested** (24 and 25 December 2026, on Windows):

| Provider | What you need | What was tested |
| :--- | :--- | :--- |
| DeepSeek (`deepseek`) | A key and balance | Real workers ran two turns (`deepseek-flash`, effort `low`). |
| Command Code (`commandcode`) | A key and a plan with API access. Claude models with effort levels think (adaptive thinking). | Real workers ran two turns (`deepseek/deepseek-v4-flash-fast`; `gpt-6-luna` with effort `low`; `z-ai/glm-5.3-flash` without effort; `claude-haiku-5-5` with effort `low`; `claude-sonnet-5-6` with effort `medium`). Real blind, plan and acceptance reviews ran on `deepseek/deepseek-v4.1-flash` with effort `max` (about 5 to 30 seconds and less than one US cent each); a chain with a wrong key went on to its next step. |
| OpenRouter (`openrouter`) | A key and credit | Not tested with a real account: only its public model list and the refusal of a wrong key. |
| OpenCode (`opencode`) | A key and balance | No whole turn was tested, for lack of balance: only the address, the model list and the key check. |
| Anthropic (`anthropic`) | A key and credit. Models show `no estimate`. | Not tested with a real account. |

- **Command Code** needs a plan with API access. A model above your plan is refused with a message that says so. Its model list answers also without a right key, so a wrong key shows when a worker or a review runs, or at `key set` and `key status --check`.
- **Claude models** on Command Code and Anthropic use Anthropic's message format. The gateway translates it, and `agy` sees the same chat format as for the other models.
- **OpenCode**'s free models work only inside OpenCode, so they are not offered.
- **OpenRouter** and **OpenCode** list only models that can use tools.
- A provider key is your own: the provider bills you and its terms apply.
- On Windows, a sandboxed worker's shell commands cannot write in the worktree; its file edit tools can. The worker is told so in its first message.

**Who pays for a `claude` or `codex` review.** These steps start your own CLI. When a key is set in the environment, the CLI uses it before the login of your plan: `ANTHROPIC_AUTH_TOKEN` or `ANTHROPIC_API_KEY` for Claude Code, `CODEX_API_KEY` for Codex. The review then names the variable, on stderr or in the JSON result (`keyVariable`), and in the panel. To use the plan only, turn on **Use my plan only** in the code-review section of Settings (`externalCli.planOnly`). The CLI then starts without those variables. If it is not signed in, the step fails and the chain goes on.

**Reviewers on your own key.** A step `{ "provider": "commandcode", "model": "deepseek/deepseek-v4.1-flash", "effort": "max" }` in a review chain runs that model for the plan, blind or acceptance review, with the isolation of an `agy` step. When the step fails, the chain goes on to its next step; a cancel, or a changed working tree in an acceptance review, still ends the review. Saving a chain checks the provider steps you give: a model or effort that the model list does not have is refused, and so is a missing effort when the model has levels. When a step cannot be checked (no key, refused key, no network, a part of the list missing), it is saved with a notice.

**What `no estimate` means.** The plugin does not know the price of that model; the provider still bills you. DeepSeek estimates cover the two built-in models, from a table in the plugin. The other providers' estimates come from their model lists, and a model has none when the list does not state one fixed price for it.

### Automatic Lifecycle Hooks (`hooks.json`)
| Hook | What it does automatically |
| :--- | :--- |
| **`SessionStart`** | Asks the agent to offer the first-run setup, or the project setup when the project has none, after the result of the user's request; injects `[ignis-swarm][Phase 4 Review Routing]` notices (including a one-line legacy `reviewRouting.strategy` migration notice while a legacy strategy is still stored) and, for `strategy: "chain"` or `headless_always` (plus a one-line notice while a strategy removed in v1.3.0 is still stored), `[ignis-swarm][Phase 0 Plan Review]` (main session only); reports how many key files changed since the project brief was last checked; points at `.ignis-swarm/project-brief.md` for a local brief, only when git tracks nothing under `.ignis-swarm/`; reports the number of open local backlog items; surfaces active `.ignis-swarm/active/manifest.json` state with the plan's age and an ask-before-resuming hint (including greenfield dirs containing only `.ignis-swarm/`), detects `docs/{adr,bdr}/INDEX.md`, warns on local broker config errors/fallbacks, checks opt-in Memtrace health, names once a language of the project without a language server (only when mcpls was set up by the plugin), and surfaces opt-in update alerts when enabled. |
| **`PreToolUse`** (`run_command\|invoke_subagent\|swarm`) | Enforces Phase 4 fallback-chain routing (blocks un-routed `invoke_subagent` Phase 4 reviewer calls, blocks unauthorized `swarm` `add`/`model` reviewer spawns until `swarm_handoff` is recorded for the current `HEAD`, and rejects refused reviewer models: every Gemini model except Neon and Carbon). Refuses a `swarm` `add` without `model` or with `inherit` (except for a worker named `monitor`), and a refused reviewer model on a worker whose name marks it as a verifier or reviewer. Also blocks `--no-verify`, plain force-push to `main`/`master`, `git reset --hard`, and destructive root deletions; asks confirmation before other force pushes, `git clean -f`, or `ignis-update.mjs install`. |
| **`PostToolUse`** | Logs lightweight per-conversation JSONL audit entries (`~/.ignis-broker/audit/<id>.jsonl`) and tags test executions. |
| **`PostInvocation`** | Deterministic `compaction-watch.mjs` monitors active transcript size (default `550 KB`) and prompts a pre-filled `/compact` checkpoint. |
| **`Stop`** | Blocks finishing, at most twice per user turn, if any `ADR-NNN`/`BDR-NNN` file is missing from `INDEX.md` or if added git diff lines contain `.only`, `.skip`, `#[ignore]`, `t.Skip`, `@ts-ignore`, `eslint-disable`, bare `// nolint`, or new `TODO`/`FIXME`; on a third or later attempt in the same turn it stops blocking and writes the remaining issues to stderr. No test file is exempt; Markdown and text files are. When git is too slow for the diff to be checked in full, that does not block the turn, and the reason goes to stderr. |

---

## Full Documentation (GitHub Wiki)

Detailed guides, schemas, CLI flags, environment variables, and troubleshooting live in the **[GitHub Wiki](https://github.com/magalz/ignis-swarm/wiki)**:

| Wiki Page | What you'll find |
| :--- | :--- |
| **[Home](https://github.com/magalz/ignis-swarm/wiki)** | Documentation map by role and task |
| **[Getting Started & Onboarding](https://github.com/magalz/ignis-swarm/wiki/Getting-Started-and-Onboarding)** | Install methods, setup in the panel, Q1–Q7 + Q8–Q9 wizard walkthrough, project setup, `onboarding.json` schema, CLI management |
| **[Commands & Skills Reference](https://github.com/magalz/ignis-swarm/wiki/Commands-and-Skills-Reference)** | All 11 skills, native `/plan` & `/swarm` rules, triggers, and standalone examples |
| **[Five-Phase Swarm Workflow](https://github.com/magalz/ignis-swarm/wiki/Five-Phase-Swarm-Workflow)** | Adaptive `/plan` (3 archetypes plus Split Gate, mode selection, Phase 0.5 `.ignis-swarm/`), 5-field nuclear briefs, cache-preserving escalation, compaction checkpoints |
| **[TDD/BDD & Audit Documentation](https://github.com/magalz/ignis-swarm/wiki/TDD-BDD-and-Audit-Documentation)** | BDD+TDD loop, anti-Goodhart rules, mutation testing, ADR/BDR templates, tracker profiles |
| **[Blind Review & Final Audit](https://github.com/magalz/ignis-swarm/wiki/Blind-Review-and-Final-Audit)** | `@verifier`, `blind-edge-hunter`, `@acceptance-auditor`, `run-blind-review.mjs`, `run-acceptance-review.mjs` & `run-plan-review.mjs` (fallback chains across Claude, Codex, `agy` & worker providers) |
| **[Resilient MCP Broker](https://github.com/magalz/ignis-swarm/wiki/Resilient-MCP-Broker)** | Architecture, 4 meta-tools, the Ignis Workers panel, all 16 CLI commands, config precedence, `.env` secrets, spill-to-file |
| **[Lifecycle Hooks & Guardrails](https://github.com/magalz/ignis-swarm/wiki/Lifecycle-Hooks-and-Guardrails)** | Exact rules for all 5 hooks, audit logs, and all environment variables |
| **[Architecture, Troubleshooting & FAQ](https://github.com/magalz/ignis-swarm/wiki/Architecture-Troubleshooting-and-FAQ)** | 8 engineering principles, ADR index, common issues & fixes, FAQ |

---

## Validation, Tests & Architecture Decisions

```bash
# Antigravity plugin validation (its one warning, the ignored root plugin.json, is expected: ADR-068)
agy plugin validate .

# The test files of your change. The full suite runs in the CI of a pull request, also a draft one (ADR-074)
node --test --test-timeout=180000 tests/doc-contracts.test.mjs
```

- Architecture Decision Records: [docs/adr/INDEX.md](docs/adr/INDEX.md)
- Support & Issue Reporting: [agyswarm.magalz.space](https://agyswarm.magalz.space)
- Security Policy: [SECURITY.md](SECURITY.md) · Contributing: [CONTRIBUTING.md](CONTRIBUTING.md)

## Support & External Listings

<p>
  <a href="https://github.com/magalz/ignis-swarm/wiki"><img src="https://img.shields.io/badge/docs-GitHub%20Wiki-informational" alt="GitHub Wiki" width="110" height="20" /></a>
  <a href="https://agyswarm.magalz.space"><img src="https://img.shields.io/badge/support-Report%20Issue-red" alt="Support Portal" width="134" height="20" /></a>
  <a href="https://m8ven.ai/mcp/magalz-ignis-swarm-xuu7dm?s=readme"><img src="https://m8ven.ai/badge/mcp/magalz-ignis-swarm-xuu7dm?v=04b8ffb245fa4157fb459c1e3fb650db" alt="M8ven Score" width="245" height="20" /></a>
  <a href="https://github.com/hashgraph-online/hol-guard"><img src="https://img.shields.io/badge/HOL%20Guard-passing-00a67e" alt="HOL Guard Scanner" width="122" height="20" /></a>
  <a href="https://hol.org/registry/plugins/magalz%2Fignis-swarm"><img src="https://img.shields.io/endpoint?url=https%3A%2F%2Fhol.org%2Fapi%2Fregistry%2Fbadges%2Fplugin%3Fslug%3Dmagalz%252Fignis-swarm%26metric%3Dverified" alt="HOL verified" width="97" height="20" /></a>
</p>

## License

[MIT](LICENSE) © 2026 [magalz](https://github.com/magalz)
