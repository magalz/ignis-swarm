# Goal Archetypes & Silent Triage

Phase 0 classifies every `/plan` request into one of **3 archetypes** plus the **Split Gate**, which is a stop rather than an archetype. Detect silently in Step 1; only ask the user to clarify when the goal is genuinely ambiguous or triggers the Split Gate.

## Quick Triage Map

| Signal in Request | Archetype | Manifest `goalArchetype` | Default Flow |
| :--- | :--- | :--- | :--- |
| New repo/project setup or adding repo governance/docs | **Bootstrap** | `bootstrap` | Full Steps 1–6 |
| Feature, bug fix, refactor, multi-slice epic, or mid-flight pivot | **Build / Change** (`+Fix` / `+Refactor` / `+Epic` / `+Replan`) | `build` (+ `modifiers`) | Full Steps 1–6 |
| Read-only questions, root-cause forensics, or whole-repository / large-change read-only audits | **Investigate** | `investigate` *(no manifest normally)* | Delegate to `ignis-investigate`; optional `prepare` for a long audit |
| Several unrelated goals or an overloaded multi-domain prompt | **Split Gate** (a stop, not an archetype) | **None (never writes a manifest)** | Propose the split and stop until the user selects a slice |

---

## 1. Bootstrap (Greenfield & Brownfield)
- **When:** Setting up a new repository/service (Greenfield) or retrofitting architecture governance, decision indexes, and conventions onto an existing codebase (Brownfield).
- **Committed docs rule:** Structural governance files (`AGENTS.md`, `docs/adr/INDEX.md`, `docs/bdr/INDEX.md`, and durable project specs) **must be committed in the repository**—never hide permanent specs or architecture decisions inside git-ignored `.ignis-swarm/`.
- **Phase 0.5 boundary:** Explicitly approved structural docs (`AGENTS.md`, `docs/{adr,bdr}/INDEX.md`) may be created in Phase 0.5. All production code scaffolding, build configs, and tests stay in **Wave 0** under TDD + `@verifier`.

## 2. Build / Change
- **When:** Implementing features, changing behavior, fixing defects, refactoring, delivering multi-slice epics, or replanning active work.
- **Composable modifiers** (combine 0 or more in `manifest.json` `modifiers`):
  - **`+Fix` (`fix`):** Bug or regression fix. Require a failing reproduction test (Red) before production edits, root-cause tracing, and `attack-the-premise` on 2× failure (cross-reference `ignis-bug-fix`).
  - **`+Refactor` (`refactor`):** Behavior-preserving restructuring. Require characterization/regression coverage before moving code and an explicit Subtract-First deletion list.
  - **`+Epic` (`epic`):** Multi-wave or multi-slice delivery. Freeze cross-module contracts upfront, decompose into vertical slices/waves, and sync epics/tasks to opt-in trackers (`ignis-audit-docs/references/tracker-profiles.md`).
  - **`+Replan` (`replan`):** Mid-flight scope or architecture pivot after a blocker or invalidated premise. Preserve completed SHAs and learnings, then run `prepare` for the new plan; it archives the previous plan as `superseded`. Keep the same `sliceId` so `prepare` carries the slice's `baseSha` and `branch` over; a new `sliceId` starts a new base.

## 3. Investigate
- **When:** Read-only questions, root-cause forensics, incident analysis, performance or architecture questions, or a whole-repository / large-change read-only audit where no code may be edited yet.
- **Execution:** Delegate to `ignis-investigate`. Strictly read-only. Skip the mode/plan ceremony; a manifest is normally not needed.
- **Audit deliverable:** A severity-ranked remediation backlog (`Critical`, `High`, `Medium`, `Low`) with `file:line` evidence, a fix outline for each item, and suggested follow-up `/plan` slices.
- **Optional manifest:** Write one (archetype `investigate`, through `prepare`) only for a long audit that must survive a `/compact` or a new session, and archive it when the backlog is delivered.
- **Follow-up:** Offer a follow-up `/plan` (`Build / Change` or `Build +Fix`) once root cause and scope are confirmed.

## 4. Split Gate
- **When:** The prompt bundles several unrelated goals (e.g., "redesign auth, migrate DB, and fix CSS bugs"), spans independent repos/domains, or exceeds what a single slice can verify cleanly.
- **Action:** Stop before drafting a monolithic plan. Propose 2–N crisp, independently verifiable slices in recommended execution order and ask the user via `ask_question` which slice to plan first. Send the unchosen slices the user wants kept to the backlog (`node "<plugin-root>/scripts/ignis-project.mjs" backlog add --title <t> --source plan --cwd "<repo root>"` for a local destination, or the confirmed batch in `ignis-audit-docs/references/tracker-profiles.md` for a tracker).
- **Manifest rule:** The Split Gate never writes a manifest. Do not run `prepare` until the user selects a slice and approves its plan.
