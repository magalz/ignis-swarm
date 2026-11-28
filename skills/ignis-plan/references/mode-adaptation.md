# Execution Mode Adaptation & Handoffs

Select the execution mode in **Step 2** before drafting the full plan so the plan's structure matches how the work will actually run.

## 1. Mode Catalog & Selection Matrix

Honor `onboarding.json` `executionModes.paidPlan`:
- Always tag `/boost` and `/teamwork` with **`(Paid plan)`**.
- `paidPlan === false`: recommend from `Solo` or `/swarm`; omit paid modes from the tradeoff table unless the user explicitly asks.
- `paidPlan === true` or `null`: include viable paid modes with the `(Paid plan)` tag.

| Mode | `executionMode` | Best Fit | Tradeoffs |
| :--- | :--- | :--- | :--- |
| **Solo** | `solo` | Small/cohesive changes (1–4 files), tight sequential logic, low coordination overhead | Fastest start, zero handoff overhead; no parallel speedup or multi-worker isolation |
| **`/swarm`** | `swarm` | Multi-module features, 2+ non-colliding parallel tracks, large refactors, or `Deep Review` lenses | High throughput, strict file ownership & `@verifier` gates; requires upfront contracts & wave planning |
| **`/boost`** *(Paid plan)* | `boost` | 1 hard, deeply coupled problem (tricky bug, algorithm, race condition, gnarly root cause) | Deep focused reasoning on one invariant; overkill for routine or parallel multi-file work |
| **`/teamwork`** *(Paid plan)* | `teamwork` | Outcome-driven multi-part tasks where the host orchestrates collaboration from a clear rubric | Minimal manual orchestration; needs crisp "what, not how" objectives & strict verification rubric |
| **Sequential Mixed** | `mixed` | Emergent 2-stage work (e.g., `/boost` or `Solo` to solve a core invariant, then `/swarm` to fan out) | Combines deep focus + parallel fan-out; adds an explicit stage gate between modes |

In Step 2, present **1 recommended mode** (1–2 sentence rationale) + a compact table containing only the viable modes for this task, then confirm via `ask_question` unless the user already chose a mode.

---

## 2. Mode-Native Plan Shapes

> **Strict rule:** Never generate Swarm 5-field worker briefs (`briefs/<task-id>.md`) for `Solo`, `/boost`, or `/teamwork`. Pre-baked worker briefs are **for `/swarm` ONLY** (and only for `/swarm` stages inside `Mixed`).

- **Solo:**
  - Ordered implementation steps, exact files to touch, Subtract-First/YAGNI section, BDD criteria (`Given / When / Then`), verification commands, and `[ADR]`/`[BDR]` flags.
- **`/swarm`:**
  - Subtract-First/YAGNI section, frozen interface contracts (with Wave 0 if needed), non-colliding Waves `0..N` of nuclear tasks (task/issue ID, exclusive files, model tier, BDD criteria, audit flags), plus pre-baked 5-field briefs in `.ignis-swarm/active/briefs/<task-id>.md` (`ignis-swarm/references/brief-template.md`).
- **`/boost` *(Paid plan)*:**
  - **1 focused problem specification:** exact symptom/goal, reproducible failing command/test, hard invariants & constraints, Subtract-First/YAGNI boundaries, and verification gate. No wave tables or worker briefs.
- **`/teamwork` *(Paid plan)*:**
  - **"What, not how" objectives** (outcomes and acceptance criteria, not micromanaged step-by-step choreography), explicit **verification rubric** (observable pass/fail checks), **integrity mode** (e.g., strict TDD Red→Green, read-only audit, or frozen contract preservation), and **workspace path note** (exact repo root + `.ignis-swarm/active/plan.md` pointer). No Swarm worker briefs.
- **Sequential Mixed:**
  - Explicit ordered stages (e.g., Stage 1 `boost`/`solo` → Stage Gate → Stage 2 `swarm`), using each stage's native shape and generating `briefs/<task-id>.md` only for `/swarm` stages.

---

## 3. Git Worktree Caveat (Critical for `/swarm`)

`.ignis-swarm/` is self-ignored (`.ignis-swarm/.gitignore` contains `*`) and lives **Coordinator-side** in the main checkout. Linked Git worktrees created with `workspace: "share"` or `workspace: "branch"` do **not** inherit git-ignored `.ignis-swarm/` files.

- In `/swarm`, the Coordinator **must** read each pre-baked brief via:
  ```bash
  node "<plugin-root>/scripts/ignis-workspace.mjs" read-file briefs/<task-id>.md
  ```
  and **post the full brief text verbatim onto the `/swarm` board**. Never instruct workers to read `.ignis-swarm/active/...`.

---

## 4. Payload-Only Handoffs & Non-Swarm Archival

Per **ADR-006**, agents cannot execute slash commands or `/effort`. **Never put `/compact`, `/swarm`, `/boost`, `/teamwork`, or `/effort` inside a fenced code block.** Instruct the user in prose to invoke the slash command via the slash menu, and emit **payload-only** blocks pre-filled with real live state (never `<placeholder>` text).

### Optional Effort Tip (Prose Only)
After Phase 0.5 prep, contracts and artifacts are frozen, so routine execution can drop effort:
- **CLI:** tell the user they can type `/effort medium` manually.
- **App:** tell the user they can select the balanced model/effort in the model picker.

### Optional Slim `/compact` Pointer Payload
Tell the user in prose: *"Run `/compact` (via the slash menu) with the following text in the same message:"*
```text
Preserve: active plan at .ignis-swarm/active/manifest.json (sliceId: <real-id>, mode: <real-mode>, branch: <real-branch>, baseSha: <real-sha>, trackerIds: <real-ids-or-none>). Next: <exact next action>.
```

### Mode-Specific Launch Payloads
- **`/swarm`:** Tell the user in prose: *"Run `/swarm` (via the slash menu) with the following text in the same message:"*
  ```text
  Execute the approved plan at .ignis-swarm/active/manifest.json starting at Wave 0/1 using ignis-swarm.
  ```
  *(Phase 5 of `ignis-swarm` archives `.ignis-swarm/active/` automatically.)*

- **`/boost` *(Paid plan)*:** Tell the user in prose: *"Run `/boost` (via the slash menu) with the following text in the same message:"*
  ```text
  Solve the focused spec in .ignis-swarm/active/plan.md (branch: <real-branch>, baseSha: <real-sha>). Follow TDD + verify the rubric, then archive the active plan by running: node "<plugin-root>/scripts/ignis-workspace.mjs" archive --reason completed
  ```

- **`/teamwork` *(Paid plan)*:** Tell the user in prose: *"Run `/teamwork` (via the slash menu) with the following text in the same message:"*
  ```text
  Deliver the objectives and verification rubric in .ignis-swarm/active/plan.md (workspace: <real-repo-root>, branch: <real-branch>, baseSha: <real-sha>, integrity mode: <real-integrity-mode>). When all rubric checks pass, archive the active plan by running: node "<plugin-root>/scripts/ignis-workspace.mjs" archive --reason completed
  ```

- **Solo:** No slash launch needed—continue in-session (or paste after `/compact`):
  ```text
  Execute .ignis-swarm/active/plan.md on branch <real-branch> (baseSha: <real-sha>) following TDD and YAGNI. When verified, archive the active plan by running: node "<plugin-root>/scripts/ignis-workspace.mjs" archive --reason completed
  ```

- **Sequential Mixed:** Emit Stage 1's payload-only launch block first with the explicit Stage Gate condition, followed by Stage 2's launch block. End the final non-Swarm stage (or the overall Mixed flow if it does not end in `/swarm` Phase 5) with:
  ```text
  node "<plugin-root>/scripts/ignis-workspace.mjs" archive --reason completed
  ```
