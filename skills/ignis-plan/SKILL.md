---
name: ignis-plan
description: Phase 0 adaptive planning orchestrator for /plan. Performs silent archetype triage and targeted discovery, selects the execution mode early (Solo, /swarm, /boost, /teamwork, or Mixed), drafts mode-adapted YAGNI plans, runs optional 1-pass plan review, prepares .ignis-swarm/active/ after approval, and emits payload-only handoffs.
---

# Ignis Plan (Phase 0 — Adaptive Planning)

Run during `/plan` (recommended: high-reasoning planning tier) before execution. Load `references/goal-archetypes.md` and `references/mode-adaptation.md` on demand rather than duplicating their tables inline.

## Step 1 — Silent Triage & Deterministic Discovery
1. **Silent archetype detection:** Classify the request silently into one of the 5 archetypes in `references/goal-archetypes.md`: **Bootstrap**, **Build / Change** (with composable modifiers `+Fix`, `+Refactor`, `+Epic`, `+Replan`), **Investigate**, **Deep Review**, or **Split Gate**.
   - Read `references/goal-archetypes.md` whenever classification is non-obvious or involves `Bootstrap`, `Investigate`, `Deep Review`, or `Split Gate`.
   - Prompt the user **only** when intent is genuinely ambiguous or when `Split Gate` triggers (mixed/overloaded goals). On `Split Gate`, propose the split and stop—**never write a manifest**.
   - On `Investigate`, delegate to `ignis-investigate` (read-only), skip Steps 2–5, no manifest required; offer follow-up `/plan` once root cause is confirmed.
2. **Targeted codebase map:** Use targeted symbol search, caller/callee tracing, and connected code-intelligence MCPs (if available) to map dependencies and blast radius before broad file reads.
3. **Existing decisions:** Read `docs/adr/INDEX.md` and `docs/bdr/INDEX.md` (if present). Open **only** the individual ADR/BDR files whose scope touches this slice.
4. **Opt-in Memtrace & trackers:** Read `~/.ignis-broker/onboarding.json` (if present):
   - Only when `memtrace.enabled === true`, query Memtrace for prior slice context, decisions, or recurring gotchas.
   - Only when `trackers` is non-empty (see `ignis-audit-docs/references/tracker-profiles.md`), inspect the target epic/issues in every listed tracker. Otherwise work strictly from the user's request and repo docs.

## Step 2 — Early Mode Selection (Before Full Plan Drafting)
Read `references/mode-adaptation.md` and select the execution mode **before** writing the full plan:
1. Respect `onboarding.json` `executionModes.paidPlan`:
   - Always tag `/boost` and `/teamwork` with `(Paid plan)`.
   - When `paidPlan === false`, recommend from `Solo` / `/swarm` and omit paid modes unless the user explicitly asks.
   - When `paidPlan === true` or `null`, include viable paid modes (always tagged `(Paid plan)`).
2. Present **1 recommended mode** with a 1–2 sentence rationale plus a **compact tradeoff table** of viable modes (`Solo`, `/swarm`, `/boost (Paid plan)`, `/teamwork (Paid plan)`, or emergent sequential `Mixed`).
3. Confirm the mode via `ask_question` before drafting the full plan—**unless** the user already specified the mode in their prompt.

## Step 3 — Draft Mode-Adapted Plan + YAGNI Gate
Draft the plan natively for the confirmed mode (see `references/mode-adaptation.md` for mode-specific shapes; never emit Swarm worker briefs for `Solo`, `/boost`, or `/teamwork`):
1. **Subtract-First & YAGNI Gate (Mandatory):** Explicitly list:
   - **Subtract first:** Dead code, obsolete adapters, duplicate validators, or unused flags to delete/simplify before adding code.
   - **Explicitly out of scope (YAGNI):** Speculative abstractions or future-proofing cut from this slice.
2. **Freeze interface contracts (when 2+ modules/workers interact):** Define exact types, signatures, CLI flags, schemas, and error variants upfront. Schedule **Wave 0** if shared contracts/scaffolding must land before parallel waves.
3. **Mode-native body & verification:** Include observable BDD criteria (`Given / When / Then` + edge cases), verification commands, and `[ADR]` / `[BDR]` / `[PLAYBOOK]` audit flags. For `/swarm`, decompose into non-colliding waves of nuclear tasks (1–3 files, exclusive file ownership, model tier per `ignis-swarm/references/model-routing.md`). Cross-reference `ignis-bug-fix` for `+Fix` and `ignis-audit-docs` for doc audits.

## Step 4 — Optional 1-Pass Plan Review
Check `onboarding.json` `planReview.strategy`:
- **Skip** when `planReview.strategy === "disabled"`, for tiny `<= 3`-file `Solo` tasks, or for `Investigate`.
- **Run once (1-pass hard cap)** for non-trivial plans before presenting the plan for approval:
  - Invoke:
    ```bash
    node "<plugin-root>/scripts/run-plan-review.mjs" --plan <plan-path> --backend auto
    ```
  - If the runner returns `useNative: true` (e.g. `native_subagent`, `native_first`, or headless fallback), run 1 read-only native review subagent against the plan text. Under `native_first`, if the native subagent is unavailable, retry once with `--fallback`:
    ```bash
    node "<plugin-root>/scripts/run-plan-review.mjs" --plan <plan-path> --backend auto --fallback
    ```
- Apply valid fixes to the plan and append a concise **Plan Review Delta** section listing accepted fixes and rejected findings (with 1-line reasons) before asking the user to approve.

## Step 5 — Post-Approval Phase 0.5 Prep (Strictly AFTER Explicit User Approval)
Execute Phase 0.5 **only after explicit user approval**, while still at high reasoning effort:
1. **Opt-in tracker sync:** If `onboarding.json` `trackers` is non-empty (`ignis-audit-docs/references/tracker-profiles.md`), create/update the epic, tasks, and checklists in every listed tracker.
2. **Safe preflight & branch creation:** Create or switch to the approved feature branch (if part of the plan) so `branch` and `baseSha` capture the clean base commit.
3. **Phase 0.5 boundary (strict):** Production code scaffolding stays in **Wave 0** under TDD + `@verifier`. Only non-code `.ignis-swarm/` workspace state and explicitly approved `Bootstrap` structural files (`AGENTS.md`, `docs/adr/INDEX.md`, `docs/bdr/INDEX.md`) may be written here.
4. **Initialize `.ignis-swarm/active/` in strict order:**
   1. Run:
      ```bash
      node "<plugin-root>/scripts/ignis-workspace.mjs" init
      ```
   2. Write `.ignis-swarm/active/manifest.json` (`goalArchetype` ∈ `bootstrap | build | investigate | deep-review`; `modifiers` ∈ `fix | refactor | epic | replan`; `executionMode` ∈ `solo | swarm | boost | teamwork | mixed`; `status: "prepared"`) **BEFORE** writing `.ignis-swarm/active/plan.md`, `handoff.md`, or `briefs/<task-id>.md` (because `--replace` archives the entire prior `.ignis-swarm/active/` directory and recreates a fresh `active/` + `active/briefs/`):
      ```bash
      node "<plugin-root>/scripts/ignis-workspace.mjs" write-manifest --file <manifest-json-path> --auto-git
      ```
      Pass `--replace` when superseding an existing active plan (e.g., `+Replan`).
   3. Then write `.ignis-swarm/active/plan.md`, `.ignis-swarm/active/handoff.md`, and (**for `/swarm` ONLY**, or `/swarm` stages of `Mixed`) pre-bake 5-field worker briefs (`ignis-swarm/references/brief-template.md`) into `.ignis-swarm/active/briefs/<task-id>.md`.

## Step 6 — Tailored Payload-Only Handoff
Per **ADR-006**, agents cannot invoke slash commands or change effort, and a fenced code block starting with `/compact`, `/swarm`, `/boost`, `/teamwork`, or `/effort` pastes as plain text. **Never put slash commands inside fenced blocks.** Instruct in prose and emit **payload-only** blocks pre-filled with real live state (never `<placeholder>` text):
1. **Optional slim `/compact` (when context is heavy or switching modes):** Tell the user in prose to run `/compact` (via the slash menu) with a slim pointer payload referencing `.ignis-swarm/active/manifest.json` plus real slice ID, tracker IDs, branch, `baseSha`, and next action.
2. **Optional surface-accurate effort tip (prose only):** Note that since contracts/artifacts are pre-baked, routine execution can run at medium/balanced effort—**CLI:** type `/effort medium` yourself; **App:** select the balanced model/effort in the model picker.
3. **Mode-specific launch prompt:** Emit the tailored payload-only launch block from `references/mode-adaptation.md`. For every non-Swarm mode (`Solo`, `/boost`, `/teamwork`, and `Mixed` flows not ending in `/swarm` Phase 5), end the handoff payload with:
   `node "<plugin-root>/scripts/ignis-workspace.mjs" archive --reason completed`
