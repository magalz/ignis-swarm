# Execution Mode Adaptation & Handoffs

Select the execution mode in **Step 2** before drafting the full plan so the plan's structure matches how the work will actually run.

## 1. Mode Catalog & Selection Matrix

There are four modes only.

| Mode | `executionMode` | Best Fit | Tradeoffs |
| :--- | :--- | :--- | :--- |
| **Solo** | `solo` | Small/cohesive changes (1–4 files), tight sequential logic, low coordination overhead | Fastest start, zero handoff overhead; no parallel speedup or multi-worker isolation |
| **`/swarm`** | `swarm` | Multi-module features, 2+ non-colliding parallel tracks, or large refactors | High throughput, strict file ownership & `@verifier` gates; requires upfront contracts & wave planning |
| **`/boost`** *(Paid plan)* | `boost` | 1 hard, deeply coupled problem (tricky bug, algorithm, race condition, gnarly root cause) | Deep focused reasoning on one invariant; overkill for routine or parallel multi-file work |
| **`/teamwork`** *(Paid plan)* | `teamwork` | Outcome-driven multi-part tasks where the host orchestrates collaboration from a clear rubric | Minimal manual orchestration; needs crisp "what, not how" objectives & strict verification rubric |

When work needs one mode and then another (for example `/boost` to settle one hard invariant, then `/swarm` to fan out), plan it as **two consecutive slices**: plan, run and archive the first slice, then run `/plan` again for the second. There is no combined mode.

`executionModes.paidPlan` in `onboarding.json` tells whether the paid modes (`/boost`, `/teamwork`) are available to the user:
- `true`: the paid modes are available; include them whenever they fit.
- `false`: the paid modes are not available on the user's plan; keep them in the tradeoff table marked "not available on your plan" and never recommend them.
- `null`: the plan tier is not recorded; include the paid modes with the tag, and say once that the tier is not recorded and that `/ignis-onboarding` records it. Ask no setup question here: the plan goes on.

Always tag `/boost` and `/teamwork` with `(Paid plan)`.

In Step 2, present **1 recommended mode** (1–2 sentence rationale) + a compact table containing only the viable modes for this task (with `paidPlan` `false`, the paid modes stay in it, marked as above), then confirm via `ask_question` unless the user already chose a mode.

Solo fast path: when `Solo` is clearly the right mode (a small cohesive change, about one to four files, no parallel tracks), state the mode in one line and go on without asking.

---

## 2. Mode-Native Plan Shapes

> **Strict rule:** Brief files (`briefs/<task-id>.md`) are for `/swarm` only. Never generate worker briefs for `Solo`, `/boost`, or `/teamwork`.

- **Solo:**
  - Ordered implementation steps, exact files to touch, Subtract-First/YAGNI section, BDD criteria (`Given / When / Then`), verification commands, and `[ADR]`/`[BDR]` flags.
- **`/swarm`:**
  - Subtract-First/YAGNI section, frozen interface contracts (with Wave 0 if needed), non-colliding Waves `0..N` of nuclear tasks (task/issue ID, exclusive files, model tier, BDD criteria, audit flags), plus one pre-baked brief file per task in `.ignis-swarm/active/briefs/<task-id>.md`, holding only that task's variable fields (`ignis-swarm/references/brief-template.md`).
- **`/boost` *(Paid plan)*:**
  - **1 focused problem specification:** exact symptom/goal, reproducible failing command/test, hard invariants & constraints, Subtract-First/YAGNI boundaries, and verification gate. No wave tables or worker briefs.
- **`/teamwork` *(Paid plan)*:**
  - The host starts a `/teamwork` run with a **scoping interview** and enforces one of three **integrity modes**. Pre-answer the interview in the plan so the run starts without a long question round. The plan shape is:
    - the idea in one or two sentences: what is to be built or done, for what purpose, for whom;
    - "what, not how" objectives with acceptance criteria;
    - scope and hard constraints (languages, dependencies, what must not change);
    - a verification rubric of observable pass/fail checks, with the commands to run;
    - the integrity mode, one of `development`, `demo`, `benchmark`:
      - `development` allows reuse of existing code and libraries and is the normal choice for work inside an existing repository;
      - `demo` requires a genuine implementation of what was asked, without copying core logic from elsewhere;
      - `benchmark` requires a from-scratch implementation with the language's standard library only;
    - the repository root as an absolute path, and the pointer to `.ignis-swarm/active/plan.md`.

---

## 3. Git Worktree Caveat (Critical for `/swarm`)

`.ignis-swarm/` is self-ignored (`.ignis-swarm/.gitignore` contains `*`) and lives **Coordinator-side** in the main checkout. Linked Git worktrees created with `workspace: "share"` or `workspace: "branch"` do **not** inherit git-ignored `.ignis-swarm/` files.

- In `/swarm`, the Coordinator **must** read each pre-baked brief with a plain file read of `<main-checkout>/.ignis-swarm/active/briefs/<task-id>.md`, fill the template in `ignis-swarm/references/brief-template.md` with its fields, and **give the worker the full brief**: in `task` of `worker_spawn`, or on the `/swarm` board for a native worker. Never instruct workers to read `.ignis-swarm/active/...`.

---

## 4. Payload-Only Handoffs & Non-Swarm Archival

Per **ADR-006**, agents cannot execute slash commands or `/effort`. **Never put `/compact`, `/swarm`, `/boost`, `/teamwork`, or `/effort` inside a fenced code block.** This file is the only place that defines the launch payloads; other skills link here. Instruct the user in prose to run the slash command from the slash menu with the payload text in the same message, and emit **payload-only** blocks pre-filled with real live values (never `<placeholder>` text).

### Optional Effort Tip (Prose Only)

Offer an effort change only together with the `/compact` pointer, or when the user starts a new session. Changing effort in the middle of a conversation discards the prompt cache, and a `/compact` rebuilds the context anyway.
- **CLI:** the user types `/effort medium` via the slash menu.
- **App:** the user selects the balanced model/effort in the model picker.

### Slim `/compact` Pointer Payload

Tell the user in prose: *"Run `/compact` (via the slash menu) with the following text in the same message:"*
```text
Preserve: active plan at .ignis-swarm/active/manifest.json (sliceId: <real-id>, mode: <real-mode>, branch: <real-branch>, baseSha: <real-sha>, trackerIds: <real-ids-or-none>). Next: <exact next action>.
```

### Mode-Specific Launch Payloads

- **`/swarm`:** Tell the user in prose: *"Run `/swarm` (via the slash menu) with the following text in the same message:"*
  ```text
  Execute the approved plan at .ignis-swarm/active/manifest.json starting at Wave 0/1 using ignis-swarm.
  ```
  Phase 5 of `ignis-swarm` archives the plan automatically.

- **`/boost` *(Paid plan)*:** Tell the user in prose: *"Run `/boost` (via the slash menu) with the following text in the same message:"*
  ```text
  Solve the focused spec in .ignis-swarm/active/plan.md (branch: <real-branch>, baseSha: <real-sha>). Follow TDD and verify the rubric. Then close out in this order: (1) write the ADR/BDR files the plan flagged and add them to the INDEX.md; (2) first read node "<plugin-root>/scripts/ignis-project.mjs" status --json --cwd "<real-repo-root>", and skip this step when that command fails, when brief is null, when brief.location is null, or when brief.exists is false; when this slice changed what the brief states, edit a copy of the file at brief.path and save it with node "<plugin-root>/scripts/ignis-project.mjs" write-brief --file <edited copy> --location <brief.location> --cwd "<real-repo-root>"; otherwise, when stale counts any change, run node "<plugin-root>/scripts/ignis-project.mjs" mark-fresh --cwd "<real-repo-root>"; (3) run ignis-review scaled to the change (a small change gets one quick pass, a large one the full review); (4) archive the plan with node "<plugin-root>/scripts/ignis-workspace.mjs" archive --reason completed --cwd "<real-repo-root>".
  ```

- **`/teamwork` *(Paid plan)*:** Tell the user in prose: *"Run `/teamwork` (via the slash menu) with the following text in the same message:"*
  ```text
  Deliver the objectives and verification rubric in .ignis-swarm/active/plan.md (workspace: <real-repo-root>, branch: <real-branch>, baseSha: <real-sha>, integrity mode: <real-integrity-mode>). Then close out in this order: (1) write the ADR/BDR files the plan flagged and add them to the INDEX.md; (2) first read node "<plugin-root>/scripts/ignis-project.mjs" status --json --cwd "<real-repo-root>", and skip this step when that command fails, when brief is null, when brief.location is null, or when brief.exists is false; when this slice changed what the brief states, edit a copy of the file at brief.path and save it with node "<plugin-root>/scripts/ignis-project.mjs" write-brief --file <edited copy> --location <brief.location> --cwd "<real-repo-root>"; otherwise, when stale counts any change, run node "<plugin-root>/scripts/ignis-project.mjs" mark-fresh --cwd "<real-repo-root>"; (3) run ignis-review scaled to the change (a small change gets one quick pass, a large one the full review); (4) archive the plan with node "<plugin-root>/scripts/ignis-workspace.mjs" archive --reason completed --cwd "<real-repo-root>".
  ```

- **Solo:** No slash launch is needed; tell the user to continue in-session (or paste after `/compact`). On the Solo fast path without Phase 0.5 there is no active plan: give no payload, and close out with the ADR/BDR files, the brief refresh and the review only; no archive.
  ```text
  Execute .ignis-swarm/active/plan.md on branch <real-branch> (baseSha: <real-sha>) following TDD and YAGNI. Then close out in this order: (1) write the ADR/BDR files the plan flagged and add them to the INDEX.md; (2) first read node "<plugin-root>/scripts/ignis-project.mjs" status --json --cwd "<real-repo-root>", and skip this step when that command fails, when brief is null, when brief.location is null, or when brief.exists is false; when this slice changed what the brief states, edit a copy of the file at brief.path and save it with node "<plugin-root>/scripts/ignis-project.mjs" write-brief --file <edited copy> --location <brief.location> --cwd "<real-repo-root>"; otherwise, when stale counts any change, run node "<plugin-root>/scripts/ignis-project.mjs" mark-fresh --cwd "<real-repo-root>"; (3) run ignis-review scaled to the change (a small change gets one quick pass, a large one the full review); (4) archive the plan with node "<plugin-root>/scripts/ignis-workspace.mjs" archive --reason completed --cwd "<real-repo-root>".
  ```
