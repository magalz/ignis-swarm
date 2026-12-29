---
name: ignis-plan
description: Phase 0 adaptive planning orchestrator for /plan. Performs silent archetype triage and targeted discovery, selects the execution mode early (Solo, /swarm, /boost, or /teamwork), drafts mode-adapted YAGNI plans, runs one optional plan review, prepares .ignis-swarm/active/ through the prepare command after approval, and emits payload-only launch prompts.
---

# Ignis Plan (Phase 0 — Adaptive Planning)

Run during `/plan` (recommended: high-reasoning planning tier) before execution. Load `references/goal-archetypes.md` and `references/mode-adaptation.md` on demand rather than duplicating their tables inline.

## Step 1 — Silent Triage & Deterministic Discovery
1. **Silent archetype detection:** Classify the request silently into one of the three archetypes in `references/goal-archetypes.md`: **Bootstrap**, **Build / Change** (with composable modifiers `+Fix`, `+Refactor`, `+Epic`, `+Replan`), or **Investigate**. The **Split Gate** is a stop, not an archetype.
   - Read `references/goal-archetypes.md` whenever classification is non-obvious or involves `Bootstrap`, `Investigate`, or `Split Gate`.
   - Prompt the user **only** when intent is genuinely ambiguous or when the Split Gate triggers. On the Split Gate, propose the split and stop — **write no manifest** — and send the slices the user wants kept to the backlog (`--source plan` via `backlog add`, or the confirmed batch in `ignis-audit-docs/references/tracker-profiles.md` for a tracker).
   - On `Investigate` (read-only questions, root-cause forensics, whole-repository or large-change audits), delegate to `ignis-investigate` and do not continue to Steps 2–5. It normally needs no manifest; offer a follow-up `/plan` once the findings are confirmed.
2. **Targeted codebase map:** Use targeted symbol search, caller/callee tracing, and the code-intelligence server (if any) to map dependencies and blast radius before broad file reads. When to ask the server and when to search text: `ignis-broker/references/code-intelligence.md`.
3. **Existing decisions:** Read `docs/adr/INDEX.md` and `docs/bdr/INDEX.md` (if present). Open **only** the individual ADR/BDR files whose scope touches this slice.
4. **Opt-in Memtrace & trackers:**
   - Read `~/.ignis-broker/onboarding.json` (if present) for two keys only: `memtrace.enabled` for this step, and `executionModes.paidPlan` for Step 2.
   - Read the project's `trackers` and `trackerSource` from `node "<plugin-root>/scripts/ignis-project.mjs" status --json --cwd "<repo root>"`.
   - Only when `memtrace.enabled === true`, query Memtrace for prior slice context, decisions, or recurring gotchas.
   - Only when `trackers` is non-empty and `trackerSource` is not `refused` (see `ignis-audit-docs/references/tracker-profiles.md`), inspect the target epic/issues in every listed tracker. For `trackerSource: "refused"`, use no tracker and tell the user that git tracks files under `.ignis-swarm/`. Otherwise work strictly from the user's request and repo docs.
5. **Open backlog:** Skip when `trackerSource` is `"refused"`. Otherwise, from the same `status --json` output, read `backlog`: for `destination: "local"`, list open items with `node "<plugin-root>/scripts/ignis-project.mjs" backlog list --cwd "<repo root>"`; for `destination: "tracker"`, read the open issues of `backlog.tracker` through its row in `ignis-audit-docs/references/tracker-profiles.md`. Mention the items related to this slice in the plan.

## Step 2 — Early Mode Selection (Before Full Plan Drafting)
Read `references/mode-adaptation.md` for the mode catalog, the `paidPlan` rules, the selection procedure, and the mode-specific plan shapes; do not restate them here. Select the mode **before** drafting the full plan.

**Solo fast path:** when `Solo` is clearly right (a small cohesive change, no parallel tracks), state the mode in one line and continue without `ask_question`.

## Step 3 — Draft Mode-Adapted Plan + YAGNI Gate
Draft the plan natively for the selected mode (see `references/mode-adaptation.md` for its shape; never emit Swarm worker briefs for `Solo`, `/boost`, or `/teamwork`):
1. **Subtract-First & YAGNI Gate (Mandatory):** Explicitly list:
   - **Subtract first:** Dead code, obsolete adapters, duplicate validators, or unused flags to delete/simplify before adding code.
   - **Explicitly out of scope (YAGNI):** Speculative abstractions or future-proofing cut from this slice.
   - **Keep cut work:** Send what the YAGNI gate cuts and the user wants kept to the backlog — `node "<plugin-root>/scripts/ignis-project.mjs" backlog add --title <t> --source plan --cwd "<repo root>"` for a local destination, or the confirmed batch in `ignis-audit-docs/references/tracker-profiles.md` for a tracker.
2. **Freeze interface contracts (when 2+ modules/workers interact):** Define exact types, signatures, CLI flags, schemas, and error variants upfront. Schedule **Wave 0** if shared contracts/scaffolding must land before parallel waves.
3. **Mode-native body & verification:** Include observable BDD criteria (`Given / When / Then` + edge cases), verification commands, and `[ADR]` / `[BDR]` / `[PLAYBOOK]` audit flags. For `/swarm`, decompose into non-colliding waves of nuclear tasks (1–3 files, exclusive file ownership, model tier per `ignis-swarm/references/model-routing.md`). Cross-reference `ignis-bug-fix` for `+Fix` and `ignis-audit-docs` for doc audits.
4. **Quote the evidence:** Cite every fact the plan relies on as a `file:line` reference, plus command output or an ADR/BDR record where relevant. A plan reviewer sees only the plan text, never the repository.

## Step 4 — Plan Review (One Pass at Most)
Skip the review for `Investigate` (see Step 1) and for a Solo fast-path plan. Otherwise write the draft plan as a Markdown file in a scratch folder outside `.ignis-swarm/` (for example the conversation's artifact folder); Step 5 reuses this folder and this file. Run the runner with the file's absolute path:
```bash
node "<plugin-root>/scripts/run-plan-review.mjs" --plan <draft-plan.md> --backend auto --json
```
`--stdin` instead of `--plan <file>` is still accepted for a caller that already has the text in a pipe; prefer the file, because a plan holds pipes, backticks and quotes that a shell can mangle.
Then act on the result:
- `skipped: true` means no review ran: record the verdict as `SKIPPED`. When `reason` names an unreadable or damaged setting, show it to the user.
- `blocked: true` means the configured chain is unconfigured or every step failed: report the explicit block to the user with the runner's `reason` and `attempts` (directing them to `/ignis-onboarding` if unconfigured) — never silently drop to `"pro"` or another refused model.
- `useNative: true` means run exactly one read-only native review subagent with `Model: "inherit"` (never `"pro"`; among Gemini only Neon or Carbon) on the plan text with the **reviewer checklist** below.
- Otherwise use the returned `verdict` and `output` directly.
- If the runner exits non-zero (for example an empty or oversized plan), tell the user its message and either fix the input or run the native reviewer with `Model: "inherit"` (never `"pro"`) and the checklist instead.

**Reviewer checklist.** The reviewer has no repository access and reviews only the plan text. It checks:
- internal consistency;
- contract ambiguity;
- wave collisions and file-ownership overlaps;
- edge cases and security risks;
- YAGNI violations;
- BDD testability.

It ends with exactly one final line, `Status: PASS` or `Status: ISSUES`, using `PASS` only when there is no HIGH or MEDIUM issue.

Apply valid fixes to the same draft file, append a concise **Plan Review Delta** section listing accepted fixes and rejected findings with one-line reasons, and remember the verdict: `PASS`, `ISSUES` when findings were raised (even if fixed), or `SKIPPED`. It goes into the manifest as `planReviewVerdict`.

## Step 5 — Phase 0.5 Prep (Strictly AFTER Explicit User Approval)
Execute Phase 0.5 **only after explicit user approval**, while still at high reasoning effort:
1. **Opt-in tracker sync:** When `status --json` returns a non-empty `trackers` list with `trackerSource` other than `refused` (`ignis-audit-docs/references/tracker-profiles.md`), create/update the epic, tasks, and checklists in every listed tracker.
2. **Safe preflight & branch creation:** Create or switch to the approved feature branch (if part of the plan) so `branch` and `baseSha` capture the clean base commit (for a new slice; a same-slice replan that moves to another branch sets `branch` in its manifest).
3. **Phase 0.5 boundary (strict):** Production code scaffolding stays in **Wave 0** under TDD + `@verifier`. Only non-code `.ignis-swarm/` workspace state and explicitly approved `Bootstrap` structural files (`AGENTS.md`, `docs/adr/INDEX.md`, `docs/bdr/INDEX.md`) may be written here.
4. **Prepare the active plan:**
   1. Use the scratch folder from Step 4, outside `.ignis-swarm/` (for example the conversation's artifact folder): the plan file is the reviewed draft already there, updated with any change made before approval (write the plan there now if Step 4 was skipped), so add the manifest JSON and, for `/swarm` only, one brief file per task named `<task-id>.md` in a briefs folder (variable fields only, see `ignis-swarm/references/brief-template.md`).
   2. Run, with absolute paths for the three inputs (`prepare` resolves them against the shell's current folder, not against `--cwd`); leave `--briefs-dir` out when there are no briefs:
      ```bash
      node "<plugin-root>/scripts/ignis-workspace.mjs" prepare --manifest <manifest.json> --plan <plan.md> --briefs-dir <briefs-folder> --auto-git --cwd "<repo root>"
      ```
      `prepare` validates everything, archives any earlier plan automatically (so `+Replan` needs nothing special), and creates `.ignis-swarm/active/` with `manifest.json`, `plan.md`, and `briefs/<task-id>.md` in one step. When the earlier plan has the same `sliceId`, `prepare` keeps its `baseSha` and `branch` unless the new manifest sets them, so the final review still starts at the slice's first base.
5. **Language servers of the stack:** For a new project, or a plan that adds a language, run `node "<plugin-root>/scripts/ignis-project.mjs" languages --stack "<approved stack>" --json --cwd "<repo root>"` (language names separated by commas, such as `TypeScript,Go`). When `enabled` is true and `never` is false, show each `missing` or `broken` language with its `reason`, its `path` when `broken` (if present), `install.command` and `install.note` for the user to run, then go on: never install it yourself and never wait for an installation. If you showed one and `status --json` gives `setup: "done"`, record it with `node "<plugin-root>/scripts/ignis-project.mjs" languages --stack <ids> --answer shown --cwd "<repo root>"`, where `<ids>` are the ids of the `missing` or `broken` languages you showed, never the `unknown` ones, separated by commas. An error here does not stop the plan.

Manifest example (`prepare` fills `planPath` and `briefPaths`; `--auto-git` fills `baseSha` and `branch` when neither the manifest nor an earlier plan of the same slice has them):
```json
{
  "sliceId": "auth-session-refresh",
  "title": "Refresh expired auth sessions",
  "goalArchetype": "build",
  "executionMode": "swarm",
  "status": "prepared",
  "modifiers": ["fix"],
  "trackerIds": ["ABC-123"],
  "planReviewVerdict": "PASS"
}
```

**Solo fast path:** skip Phase 0.5 entirely when execution continues in the same conversation. Run `prepare` for a Solo plan only when a `/compact` or a new session comes before execution. Without Phase 0.5 there is no active plan, so the closure step has nothing to archive.

## Step 6 — Tailored Payload-Only Launch
Per **ADR-006**, agents cannot invoke slash commands or change effort, and a fenced code block starting with `/compact`, `/swarm`, `/boost`, `/teamwork`, or `/effort` pastes as plain text. **Never put slash commands inside fenced blocks.** Instruct in prose and emit **payload-only** blocks pre-filled with real live state (never `<placeholder>` text). Use `references/mode-adaptation.md` for the `/compact` pointer, the effort tip, the mode-specific launch payloads, and the closure step; do not repeat them here.
