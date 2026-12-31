# Context Compaction Checkpoints

Keeping the Coordinator's active context lean yields higher-quality summaries, lower latency, and sharper attention across multi-wave slices.

> **Important Antigravity fact:** `/compact`, which only the user can run (via the slash menu), **never removes** `AGENTS.md` / `GEMINI.md` rules, skills, built-in tools, MCP servers, artifacts, or live subagents. Do **not** waste compaction prompt tokens trying to preserve static rules or MCP lists—focus strictly on **dynamic workflow state**.

## 1. Hard Checkpoints (Always Compact Regardless of Token Count)
Ask the user to run a clean `/compact` at every natural phase boundary:
1. **Post-`/plan` (Hard Checkpoint for `/swarm`, `/teamwork`, and Large Plans; Optional for Tiny Solo Plans):** Right after plan approval, `.ignis-swarm/active/manifest.json` + plan/brief write-out, and opt-in issue sync, before launching execution. Agents cannot launch `/compact`, `/swarm`, `/boost`, `/teamwork`, or `/effort`, and a pasted fenced block starting with any slash command is sent as plain text (ADR-006). Always instruct in prose ("Run `/compact` (via the slash menu) with the following text in the same message:") and keep **every** fenced block strictly payload-only:
   - **Step 1:** the slim, pointer-based `Preserve: ...` payload defined in [mode-adaptation.md](../../ignis-plan/references/mode-adaptation.md#slim-compact-pointer-payload) ("Slim `/compact` Pointer Payload"), which points at `.ignis-swarm/active/manifest.json` instead of repeating full briefs inline.
   - **Optional effort tip (prose only, when contracts & briefs are pre-baked):** offer `/effort medium` (CLI) or Balanced / `medium` (App) next to this `/compact` step: changing effort in the middle of a conversation discards the prompt cache, and a `/compact` rebuilds the context anyway.
   - **Step 2 (Mode Launch):** launch the chosen execution mode with the payload defined in [mode-adaptation.md](../../ignis-plan/references/mode-adaptation.md#mode-specific-launch-payloads) ("Mode-Specific Launch Payloads"), the only place that defines them.
2. **Pre-Phase 4:** Right after all coding waves and `@doc-auditor` (Phase 3) complete, before running the Phase 4 Final 3-Lens Audit.
3. **Post-Slice / Post-PR Merge:** Right after the Phase 4 Final Audit ends, `.ignis-swarm/active/` is archived, and the slice is closed/merged, before starting the next slice.

## 2. Deterministic Watcher & Active Threshold Checkpoints
- **Deterministic `PostInvocation` watcher (`hooks/compaction-watch.mjs`):** On interactive sessions, counts transcript bytes since the last `CHECKPOINT` line; once that passes `compaction.transcriptThresholdKb` in `onboarding.json` (default 550 KB), it injects a `[ignis-swarm][Compaction Checkpoint]` message asking you to pause and have the user compact, then stays quiet until the transcript has grown another 150 KB.
- At the end of each wave (or whenever the watcher alerts), `@coordinator` must check context budget:
  - Inspect current context usage (`/context` in CLI, or context indicator in App; if not directly visible, rely on the watcher's alerts and wave count — e.g., after every 2 waves or 5+ verbose verifier reports).
  - **Target band:** keep active context well below 50% of the model's window (e.g., ~150k–250k tokens on a 512k window).
  - If approaching or above the threshold: **do NOT start the next wave**. Pause at the wave boundary and present a ready-to-paste `Preserve: ...` payload and ask the user to run `/compact`.

## 3. Mandatory Rule: Always Emit Complete, Pre-Filled Compact Payloads
At **every** checkpoint (Post-`/plan`, Wave boundary alert, Pre-Phase 4, Post-Slice), `@coordinator` **MUST** tell the user in prose to run `/compact` (via the slash menu) with the following text in the same message, and emit a **complete, pre-filled payload-only `Preserve: ...` block** populated with the real live state (pointer to `.ignis-swarm/active/manifest.json`, actual issue IDs, branch, `baseSha`, task IDs, commit SHAs, file paths, and next action; at Post-`/plan`, where no task has run yet, that is the slim pointer payload linked below). **Never** emit raw `<placeholder>` text, and **never** emit a fenced block starting with `/compact`, `/swarm`, `/boost`, `/teamwork`, or `/effort` (pasted, a leading slash command is sent as plain text).

### Reference Shapes (Replace Every Detail With Live State Before Emitting)

#### Post-`/plan` → Start Execution (Pointer-Based 2-Step Handoff)
- **Step 1:** Run `/compact` (via the slash menu) with the pointer payload defined in [mode-adaptation.md](../../ignis-plan/references/mode-adaptation.md#slim-compact-pointer-payload) ("Slim `/compact` Pointer Payload"), filled with the real values. It is defined there only, so the planner and the Coordinator emit the same shape.
- **Step 2:** Launch the chosen mode (`/swarm`, `/boost`, `/teamwork`, or Solo) with the payload defined in [mode-adaptation.md](../../ignis-plan/references/mode-adaptation.md#mode-specific-launch-payloads) ("Mode-Specific Launch Payloads"), the only place that defines them.

#### Between Waves (Wave N → Wave N+1)
Run `/compact` (via the slash menu) with:
```text
Preserve: active plan at .ignis-swarm/active/manifest.json, issues=[real epic/issue IDs], branch=[real branch], baseSha=[real baseSha], completed tasks & SHAs (Waves 0..N), remaining tasks (Waves N+1..end), rejected approaches/escalations, and pending [ADR]/[BDR] notes. Now dispatch Wave N+1.
```

#### Pre-Phase 4 (All Coding + Docs Done → Final Audit)
Run `/compact` (via the slash menu) with:
```text
Preserve: active plan at .ignis-swarm/active/manifest.json, issues=[real epic/issue IDs], baseSha=[real baseSha] vs HEAD for full slice diff, created ADR/BDR paths, and observed coverage summary. Now run Phase 4 Final 3-Lens Audit.
```
When the audit has already started, write instead which round ended, the commit it reviewed, its open findings and the next step, so that round 1 does not start again.

#### Post-Slice / Post-PR Merge
Run `/compact` (via the slash menu) with:
```text
Preserve: closed slice summary, archived plan path, merged commit/PR SHA, created ADR/BDR paths, and any deferred follow-up items. Ready for next /plan.
```
