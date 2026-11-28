# Context Compaction Checkpoints

Keeping the Coordinator's active context lean yields higher-quality summaries, lower latency, and sharper attention across multi-wave slices.

> **Important Antigravity fact:** `/compact`, which only the user can run (via the slash menu), **never removes** `AGENTS.md` / `GEMINI.md` rules, skills, built-in tools, MCP servers, artifacts, or live subagents. Do **not** waste compaction prompt tokens trying to preserve static rules or MCP lists—focus strictly on **dynamic workflow state**.

## 1. Hard Checkpoints (Always Compact Regardless of Token Count)
Ask the user to run a clean `/compact` at every natural phase boundary:
1. **Post-`/plan` (Hard Checkpoint for `/swarm`, `/teamwork`, and Large Plans; Optional for Tiny Solo Plans):** Right after plan approval, `.ignis-swarm/active/manifest.json` + plan/brief write-out, and opt-in issue sync, before launching execution. Agents cannot launch `/compact`, `/swarm`, `/boost`, `/teamwork`, or `/effort`, and a pasted fenced block starting with any slash command is sent as plain text (ADR-006). Always instruct in prose ("Run `/compact` (via the slash menu) with the following text in the same message:") and keep **every** fenced block strictly payload-only:
   - **Step 1:** a slim, pointer-based `Preserve: ...` payload referencing `.ignis-swarm/active/manifest.json` (plus real issue IDs, branch, and `baseSha`) instead of repeating full briefs inline.
   - **Optional effort tip (prose only, when contracts & briefs are pre-baked):** in CLI, run `/effort medium` via the slash menu; in the App, switch to Balanced / `medium` via the model picker.
   - **Step 2 (Mode Launch):** launch the chosen execution mode (`/swarm`, `/boost`, `/teamwork`, or Solo) using a payload-only block.
2. **Pre-Phase 4:** Right after all coding waves and `@doc-auditor` (Phase 3) complete, before running the Phase 4 Final 3-Lens Audit.
3. **Post-Slice / Post-PR Merge:** Right after Phase 4 Final Audit passes, `.ignis-swarm/active/` is archived, and the slice is closed/merged, before starting the next slice.

## 2. Deterministic Watcher & Active Threshold Checkpoints
- **Deterministic `PostInvocation` watcher (`hooks/compaction-watch.mjs`):** On interactive sessions, counts transcript bytes since the last `CHECKPOINT` line; once that passes `compaction.transcriptThresholdKb` in `onboarding.json` (default 550 KB), it injects a `[ignis-swarm][Compaction Checkpoint]` message asking you to pause and have the user compact, then stays quiet until the transcript has grown another 150 KB.
- At the end of each wave (or whenever the watcher alerts), `@coordinator` must check context budget:
  - Inspect current context usage (`/context` in CLI, or context indicator in App; if not directly visible, rely on the watcher's alerts and wave count — e.g., after every 2 waves or 5+ verbose verifier reports).
  - **Target band:** keep active context well below 50% of the model's window (e.g., ~150k–250k tokens on a 512k window).
  - If approaching or above the threshold: **do NOT start the next wave**. Pause at the wave boundary and present a ready-to-paste `Preserve: ...` payload and ask the user to run `/compact`.

## 3. Mandatory Rule: Always Emit Complete, Pre-Filled Compact Payloads
At **every** checkpoint (Post-`/plan`, Wave boundary alert, Pre-Phase 4, Post-Slice), `@coordinator` **MUST** tell the user in prose to run `/compact` (via the slash menu) with the following text in the same message, and emit a **complete, pre-filled payload-only `Preserve: ...` block** populated with the real live state (pointer to `.ignis-swarm/active/manifest.json`, actual issue IDs, branch, `baseSha`, task IDs, commit SHAs, file paths, and next action). **Never** emit raw `<placeholder>` text, and **never** emit a fenced block starting with `/compact`, `/swarm`, `/boost`, `/teamwork`, or `/effort` (pasted, a leading slash command is sent as plain text).

### Reference Shapes (Replace Every Detail With Live State Before Emitting)

#### Post-`/plan` → Start Execution (Pointer-Based 2-Step Handoff)
- **Step 1:** Run `/compact` (via the slash menu) with the following text in the same message:
  ```text
  Preserve: active plan at .ignis-swarm/active/manifest.json, issues=[real IDs or "local-only"], branch=[real branch], baseSha=[real baseSha], mode=[swarm|boost|teamwork|solo]. Load tasks, contracts, and briefs from .ignis-swarm/active/ on resume.
  ```
- **Optional effort tip (prose only, when briefs are pre-baked in `.ignis-swarm/active/`):** In CLI, switch to `medium` via `/effort medium`; in the App, pick Balanced / `medium` in the model picker.
- **Step 2 (Choose the matching execution mode — payload-only):**
  - **`/swarm`:** Run `/swarm` (via the slash menu) with the following text in the same message:
    ```text
    Execute the approved plan from .ignis-swarm/active/manifest.json starting at Wave 0/1 using ignis-swarm.
    ```
  - **`/boost` *(Paid plan)*:** Run `/boost` (via the slash menu) with the following text in the same message:
    ```text
    Solve the focused spec in .ignis-swarm/active/plan.md (branch: [real branch], baseSha: [real baseSha]). Follow TDD + verify the rubric, then archive the active plan by running: node "<plugin-root>/scripts/ignis-workspace.mjs" archive --reason completed
    ```
  - **`/teamwork` *(Paid plan)*:** Run `/teamwork` (via the slash menu) with the following text in the same message:
    ```text
    Deliver the objectives and verification rubric in .ignis-swarm/active/plan.md (workspace: [real repo root], branch: [real branch], baseSha: [real baseSha], integrity mode: [real integrity mode]). When all rubric checks pass, archive the active plan by running: node "<plugin-root>/scripts/ignis-workspace.mjs" archive --reason completed
    ```
  - **Solo (no slash command needed):** Send the following message directly (or continue in-session for tiny Solo plans):
    ```text
    Execute .ignis-swarm/active/plan.md on branch [real branch] (baseSha: [real baseSha]) following TDD and YAGNI. When verified, archive the active plan by running: node "<plugin-root>/scripts/ignis-workspace.mjs" archive --reason completed
    ```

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

#### Post-Slice / Post-PR Merge
Run `/compact` (via the slash menu) with:
```text
Preserve: closed slice summary, archived plan path, merged commit/PR SHA, created ADR/BDR paths, and any deferred follow-up items. Ready for next /plan.
```
