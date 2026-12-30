# Ignis Swarm — Core Rules

## 1. Discovery & Context Discipline
- Before broad file dumps, read `docs/adr/INDEX.md` and `docs/bdr/INDEX.md` (if present) and use targeted symbol/code search (built-in search or connected MCPs via `ignis-swarm_broker`) to map callers, callees, and blast radius.
- If `SessionStart` reported an `ignis-broker` local config error or fallback, note it clearly before relying on local MCP overrides.
- **Unsafe paths in commands (ADR-031):** never put a path into a command when it holds a double quote (straight or curly), `$`, a backtick, `%`, `!` or a control character, or ends in a backslash, also where a skill shows `--cwd "<...>"`. Leave `--cwd` out and set that folder as the working directory of the command tool, not with `cd` in the command.

## 2. Core Principles (Cite only when a principle changed a concrete decision)
1. **subtract-before-you-add**: Remove dead weight and redundant layers before adding new code.
2. **laziness-protocol (YAGNI)**: Build the smallest change satisfying the requirement; no speculative abstractions.
3. **prove-it-works**: Verify the real artifact (tests, runtime output, diff), never "it compiles".
4. **fix-root-causes**: Reproduce and trace to the origin before editing.
5. **test-behavior-not-implementation**: Assert observable behavior; mock only external boundaries (network, clock, I/O).
6. **boundary-discipline**: Validate at boundaries; trust internal types and keep core logic pure.
7. **attack-the-premise**: After 2 failed attempts on the same gate, test the shared premise directly before fix #3.
8. **encode-lessons-in-structure**: Turn repeated corrections into a lint, test, script, or hook—not prose.

## 3. Code & Audit Documentation Policy
- **Zero narrative inline comments** in code. Exported API docstrings (`///`, Go doc comments, JSDoc) are allowed when idiomatic.
- Record **why** in auditable files (**1 file per decision + `INDEX.md`**):
  - Technical decisions → `docs/adr/ADR-NNN-slug.md` + `docs/adr/INDEX.md`
  - Business rules → `docs/bdr/BDR-NNN-slug.md` + `docs/bdr/INDEX.md`
- Mirror/link decisions in every tracker from `node "<plugin-root>/scripts/ignis-project.mjs" status --json --cwd "<main-checkout>"` `trackers`; when `trackerSource` is `"refused"`, tell the user that git tracks files under `.ignis-swarm/` and use no tracker (see `skills/ignis-audit-docs/references/tracker-profiles.md`).
- `.ignis-swarm/` is git-ignored and machine-local: `active/` (ephemeral plan state), `project.json` (setup, fingerprint, trackers, backlog destination), `backlog.json` (local backlog) and `project-brief.md` (local brief). It never replaces committed `docs/adr/`, `docs/bdr/`, or `AGENTS.md`.
- The shared project brief lives at `.agents/rules/ignis-project.md` and is loaded natively.

## 4. Model Routing (Antigravity Capability Tiers)
- `@coordinator` is the main session: the agent the user talks to, which runs `/plan` and `/swarm`, dispatches workers and subagents, and judges their reports. It does not write production code during a swarm.
- `/plan` & `/swarm` Coordinator: High-reasoning tier by default; can run at `medium` effort when `.ignis-swarm/active/` contracts & briefs are pre-baked, delegating `attack-the-premise` escalations to a fresh-context high-reasoning subagent (`invoke_subagent` with `Model: "inherit"`, or a fresh `swarm` worker with a reviewer name and a named model; never `"pro"`).
- Coding Workers: with plugin workers on, always the user's preset, through `worker_spawn`. With them off, native: Fast/low-effort coding tier (default); Mechanical Workers (allowlist only): Lightweight tier. `swarm` `add` needs `model`: see `skills/ignis-swarm/references/model-routing.md`
- Per-Task `@verifier` & `@doc-auditor`: Balanced verification tier
- Final `@acceptance-auditor` & `@blind-edge-hunter`: Both routed via `reviewRouting.fallbackChain` (default `agy/gemini-4-neon-high` (Gemini Neon High), configurable via onboarding, e.g. `agy/claude-opus-5-5-medium` → `agy/gemini-4-neon-high` or external CLI → internal Claude → Gemini Neon High; hybrid `/swarm` + CLI; fail-closed `BLOCKED`; never `"pro"`, and among Gemini only Neon or Carbon — see `skills/ignis-review/SKILL.md` and `skills/ignis-swarm/references/model-routing.md`).

## 5. Triggers → On-Demand Skills
- The user accepts or asks for the first-run setup, or for reconfiguring the MCP broker, update alerts, or opt-in integrations → read `ignis-onboarding`. A pending setup never comes before the user's request: offer it after the result.
- The user answers now or never to the offered project setup, or asks to set up or reconfigure the project brief, tracker or backlog → read `ignis-project-setup`
- Planning an epic/slice or `/plan` → read `ignis-plan`
- Large direct request (no `/plan`, no approved plan) that touches several areas or has parts that can run in parallel → before you change a file, say in one sentence why it is large and suggest that the user type `/plan`, then wait for the answer. If they decline, do the work and do not suggest it again for that request. A small or cohesive request goes straight to the work, with no question about modes.
- Running a `/swarm` slice in waves → read `ignis-swarm`
- Calling managed MCPs via resilient broker → read `ignis-broker`
- Implementing code or tests → read `ignis-tdd-bdd`
- Creating/updating ADRs, BDRs, playbooks, or tracker docs → read `ignis-audit-docs`
- Reviewing a task (`@verifier`) or closing a slice → read `ignis-review`
- Standalone bug/regression → read `ignis-bug-fix`
- Parallel read-only investigation → read `ignis-investigate`
- Performance measurement or speedup claim → read `ignis-benchmark`

> **Plan → Execute Handoff:** After an approved `/plan`, tell the user in prose to run `/compact` and the chosen execution mode manually: `/swarm`, `/boost` and `/teamwork` are launched by the user from the slash menu; `Solo` continues in the conversation. On the Solo fast path (no Phase 0.5, so no active plan) do not ask for `/compact` and give no payload: nothing was saved to resume from. Otherwise give copyable fenced blocks holding the payload only (`Preserve: ...` / `Execute the approved plan...`). Never put slash commands inside fenced blocks (pasted, they are plain text and do not trigger). Agents cannot launch slash commands or `/effort` themselves. Every mode ends with the same closure, in order: (1) the ADR/BDR files the plan flagged are written and indexed; (2) the project brief is refreshed when the project has one (edited and saved with `write-brief` when this slice changed it, otherwise `mark-fresh` when the project `status` reports it stale); (3) `ignis-review` runs scaled to the change; (4) the active plan is archived (when one exists). `/swarm` does this in its Phases 3 to 5; the other modes do it as the last step of their launch payload.

## 6. Board Report Contract
Every worker/verifier report on `/swarm` must end with:
- **Status:** `PASS` | `ISSUES` | `BLOCKED`
- **Evidence:** exact commands + real outputs
- **Coverage (if tests ran):** observed % factually
- **Issues (if any):** `file:line` + minimal repro
