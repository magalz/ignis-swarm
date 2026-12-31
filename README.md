<p align="center">
  <img src="assets/logo.svg" alt="Ignis Swarm Logo" width="88" height="88" />
</p>

<h1 align="center">Ignis Swarm (<code>ignis-swarm</code>)</h1>

<p align="center">
  <strong>See what your Google Antigravity <code>/swarm</code> is doing, and have the result reviewed before you trust it.</strong><br/>
  A free plugin. No setup needed to start.
</p>

<p align="center">
  <a href="https://github.com/magalz/ignis-swarm/releases/tag/v2.3.2"><img src="https://img.shields.io/badge/release-v2.3.2-orange" alt="Release v2.3.2" width="94" height="20" /></a>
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
- **Workers outside Antigravity, if you want them.** Use your own Claude plan, through the official `claude` CLI, or your own provider key. They are off by default. See [Worker Providers](#worker-providers).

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

You should see `ignis-swarm (enabled, 2.3.2)` with **11 skills, 4 agents, 1 rule, 5 hooks, and 1 MCP server**. The four agents are `verifier`, `acceptance-auditor`, `doc-auditor` and `blind-edge-hunter`.

### Updating & Opt-In Update Alerts

Update checks are **off by default** (zero network traffic and zero prompt tokens unless enabled). Enable them during `/ignis-onboarding` (Q6) or via CLI:

```bash
node <plugin-root>/scripts/ignis-update.mjs enable
node <plugin-root>/scripts/ignis-update.mjs check
node <plugin-root>/scripts/ignis-update.mjs install
```

When a new version is out, the agent offers four choices at the end of its turn: **Install now**, **Remind me tomorrow**, **Skip this version** or **Disable update alerts**. When the agent runs the install, you are asked to confirm. In your own terminal, it starts at once. To update from a version before v2.2.2, or when the plugin folder is locked, close Antigravity and run `agy plugin install https://github.com/magalz/ignis-swarm` from a terminal outside the plugin folder. Details: [Updating](docs/REFERENCE.md#updating).

---

## How It Works

Skills tell the agent how to do each step. Hooks run each time and check some of the rules:

- **Plan.** `/plan` classifies the request, chooses how to run it (`Solo`, `/swarm`, `/boost` or `/teamwork`) and writes the acceptance criteria. For a `/swarm`, it freezes the shared contracts and gives each task its own files.
- **Build.** Each worker gets a brief and starts with a failing test. A verifier checks each task.
- **Record.** Each technical decision or business rule gets one file in `docs/adr/` or `docs/bdr/`. A hook stops the turn when a new or changed one is missing from the index.
- **Review.** One reviewer is given only the diff. Another compares the result with the plan, the tests and the decisions. You choose the models and what runs when one fails.
- **Close.** The plan is archived, and the agent offers a summary to continue from.

More: [How it works](docs/REFERENCE.md#how-it-works) and [the 5-phase workflow](docs/REFERENCE.md#the-5-phase-workflow).

---

## Setup (Optional)

Ask for your task first: it runs with the default settings, and the agent offers the setup once, after the result. To start it yourself, open the Ignis Workers panel and press **Start setup**, or run `/ignis-onboarding`. It covers MCP servers, code intelligence, the review models, your Antigravity plan, the plan review, update alerts and workers. The Settings tab of the panel changes most of them later.

Each project can also have a short brief, with its commands and conventions, its issue tracker and its backlog: run `/ignis-project-setup`.

More: [first-run setup](docs/REFERENCE.md#first-run-setup-ignis-onboarding) and [project setup](docs/REFERENCE.md#project-setup-ignis-project-setup).

---

## Day-to-Day Commands & Skills

### 1. Primary Feature Workflow (Use Native Antigravity Commands)

`rules/AGENTS.md` automatically wires Antigravity's native commands to `ignis-swarm`:

| Step | Command you type | What happens |
| :--- | :--- | :--- |
| **1. Plan** | `/plan <feature or slice goal>` | Sizes the request, chooses how to run it (`Solo`, `/swarm`, `/boost`, `/teamwork`) and writes the plan for your approval, with an optional review by another model. After you approve, it saves the plan in `.ignis-swarm/active/`, with a brief for each `/swarm` task. A small `Solo` task saves nothing. For a large request written without `/plan`, the agent suggests it in one sentence and waits; a small one goes straight to the work. |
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

## Worker Providers

Plugin workers run beside the native `/swarm` workers, on a model that you pay for yourself. They are off by default. Turn them on in the Settings tab of the panel or in `/ignis-onboarding`. All the tests in this table were on Windows.

| Provider | What you need | What was tested |
| :--- | :--- | :--- |
| Claude Code (`claude-code`) | A Claude plan and your own `claude` program, 2.1.358 or newer. No key. | Real workers |
| DeepSeek (`deepseek`) | A key and balance | Real workers |
| Command Code (`commandcode`) | A key and a plan with API access | Real workers and reviews |
| OpenRouter (`openrouter`) | A key and credit | The model list and the refusal of a wrong key only |
| OpenCode (`opencode`) | A key with the OpenCode Go plan, or with balance | The model list, the key check and one short chat on the Go plan; no real worker |
| Anthropic (`anthropic`) | A key and credit | Not tested with a real account |

Type a key in the panel or in a terminal of your own, never in a chat. Then choose the provider and the model in **Settings**: with workers on, the coding tasks of a `/swarm` always run on that choice, and a change applies to the next worker, also in open conversations. Outside `/swarm`, ask for one: "Start a plugin worker for this task". A provider with a key can also review the plan, the diff and the result. For Claude Code workers, paid use beyond the limits of your plan (`workers.allowExtraUsage`) is off by default.

More: [commands, models and limits](docs/REFERENCE.md#worker-providers) and [the panel](docs/REFERENCE.md#unified-ignis-workers-mission-control--opt-in-plugin-workers).

## What It Costs

The plugin is free (MIT). What you pay depends on where the work runs:

- **Antigravity.** Native `/swarm` workers and `agy` reviews use the quota of your Antigravity sign-in.
- **Claude Code workers.** They use your Claude plan. With **Allow extra usage** off (the default), a worker stops when Claude Code reports extra usage, so the first request over the limit can still be billed. This switch does not cover `claude` reviews.
- **Workers and reviews on a key.** The provider bills you. The panel shows `Est. USD`, an estimate and not an invoice, or `no estimate` when the price is not known. DeepSeek costs double at peak hours. The check of a Command Code key, or of an OpenCode key without Go, sends one small request, which may be billed.
- **OpenCode Go.** The plugin finds the plan from the key and runs the models of the plan on it, without an amount. Models outside the plan are billed to your balance and show their price.
- **`claude` and `codex` reviews.** They run your own CLI on your plan, but a key in your environment is used first, and you pay for that. The panel names the variable. **Use my plan only**, in Settings, prevents it.

## Security

- The plugin runs on your computer: hooks, a local MCP broker on `127.0.0.1` and the programs that you choose. It has no telemetry and no npm dependencies. Workers and reviewers send code to the model provider that you choose.
- Hooks block `--no-verify`, a plain force-push that names `main` or `master`, `git reset --hard` and the deletion of the root or home folder. They ask before other force-pushes and `git clean -f`. This is a guard, not a sandbox.
- A broker config that comes with a repository is ignored until you review and trust it.
- Provider keys are saved as plain text in `~/.ignis-broker/.env`, and each one goes only to its own provider.

[SECURITY.md](SECURITY.md) has the limits of each protection and explains [what code scanners report](SECURITY.md#what-code-scanners-report).

## Also Included

- **[MCP broker](docs/REFERENCE.md#resilient-mcp-broker-ignis-swarm_broker).** Your MCP servers behind four small tools, with automatic reconnection. It keeps long outputs out of the conversation.
- **[Code intelligence](docs/REFERENCE.md#code-intelligence).** Agents can ask a language server where a function is defined and used. Off by default; the plugin installs nothing.
- **[Five lifecycle hooks](docs/REFERENCE.md#automatic-lifecycle-hooks-hooksjson).** They keep the reviews on the chain you chose, log file edits and commands, suggest `/compact` in time, and stop a turn that leaves skipped tests or new decisions that are not in the index.

---

## Full Documentation

The [reference](docs/REFERENCE.md) has the details of each part. Guides, schemas, CLI flags, environment variables and troubleshooting are in the **[wiki](https://github.com/magalz/ignis-swarm/wiki)**:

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
- Questions and ideas: [GitHub Discussions](https://github.com/magalz/ignis-swarm/discussions)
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
