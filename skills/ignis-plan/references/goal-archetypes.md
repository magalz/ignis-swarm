# Goal Archetypes & Silent Triage

Phase 0 classifies every `/plan` request into one of **5 consolidated archetypes**. Detect silently in Step 1; only ask the user to clarify when the goal is genuinely ambiguous or triggers **Split Gate**.

## Quick Triage Map

| Signal in Request | Archetype | Manifest `goalArchetype` | Default Flow |
| :--- | :--- | :--- | :--- |
| New repo/project setup or adding repo governance/docs | **Bootstrap** | `bootstrap` | Full Steps 1–6 |
| Feature, bug fix, refactor, multi-slice epic, or mid-flight pivot | **Build / Change** (`+Fix` / `+Refactor` / `+Epic` / `+Replan`) | `build` (+ `modifiers`) | Full Steps 1–6 |
| Root-cause forensics, "why does X happen?", read-only architecture Q&A | **Investigate** | `investigate` *(optional)* | Delegate to `ignis-investigate`, skip Step 4 |
| Whole-repo or large-PR/subsystem read-only multi-lens audit | **Deep Review** | `deep-review` | Full Steps 1–6 (read-only backlog output) |
| Mixed unrelated goals or overloaded multi-domain prompt | **Split Gate** | **None (never writes manifest)** | Propose split & stop until slice chosen |

---

## 1. Bootstrap (Greenfield & Brownfield)
- **When:** Initializing a new repository/service (Greenfield) or retrofitting architecture governance, decision indexes, and conventions onto an existing codebase (Brownfield).
- **Committed docs rule:** Structural governance files (`AGENTS.md`, `docs/adr/INDEX.md`, `docs/bdr/INDEX.md`, and durable project specs) **must be committed in the repository**—never hide permanent specs or architecture decisions inside git-ignored `.ignis-swarm/`.
- **Phase 0.5 boundary:** Explicitly approved structural docs (`AGENTS.md`, `docs/{adr,bdr}/INDEX.md`) may be created in Phase 0.5. All production code scaffolding, build configs, and tests stay in **Wave 0** under TDD + `@verifier`.

## 2. Build / Change
- **When:** Implementing features, changing behavior, fixing defects, refactoring, delivering multi-slice epics, or replanning active work.
- **Composable modifiers** (combine 0 or more in `manifest.json` `modifiers`):
  - **`+Fix` (`fix`):** Bug or regression fix. Require a failing reproduction test (Red) before production edits, root-cause tracing, and `attack-the-premise` on 2× failure (cross-reference `ignis-bug-fix`).
  - **`+Refactor` (`refactor`):** Behavior-preserving restructuring. Require characterization/regression coverage before moving code and an explicit Subtract-First deletion list.
  - **`+Epic` (`epic`):** Multi-wave or multi-slice delivery. Freeze cross-module contracts upfront, decompose into vertical slices/waves, and sync epics/tasks to opt-in trackers (`ignis-audit-docs/references/tracker-profiles.md`).
  - **`+Replan` (`replan`):** Mid-flight scope or architecture pivot after a blocker or invalidated premise. Preserve completed SHAs/learnings and pass `--replace` to `ignis-workspace.mjs write-manifest` so the prior active plan archives cleanly as `superseded`.

## 3. Investigate
- **When:** Read-only root-cause forensics, incident analysis, performance/architecture questions, or pre-planning deep dives where no code should be edited yet.
- **Execution:** Delegate directly to `ignis-investigate` (targeted symbol search, optional parallel read-only tracks, strict **Observed / Inferred / Unknown** evidence labeling with `file:line` citations).
- **Plan Review & Follow-up:** Skip Step 4 Plan Review. End the investigation by offering a follow-up `/plan` (`Build / Change` or `Build +Fix`) once root cause and scope are confirmed.

## 4. Deep Review
- **When:** Whole-repo audit, large-implementation review, or subsystem health check across multiple lenses (architecture, correctness/edge cases, security, test quality, and ADR/BDR alignment).
- **Contract:** Strictly **read-only** during execution—no speculative edits.
- **Deliverable:** A **severity-ranked remediation backlog** (`Critical` / `High` / `Medium` / `Low`) with `file:line` evidence, concrete fix outlines, and suggested follow-up `/plan` slices.

## 5. Split Gate
- **When:** The prompt bundles unrelated goals (e.g., "redesign auth, migrate DB, and fix CSS bugs"), spans independent repos/domains, or exceeds what a single slice can verify cleanly.
- **Action:** Stop before drafting a monolithic plan. Propose 2–N crisp, independently verifiable slices in recommended execution order and ask the user via `ask_question` which slice to plan first.
- **Manifest rule:** **`Split Gate` never writes a manifest.** Do not run `ignis-workspace.mjs init` or `write-manifest` until the user selects a concrete slice and approves its plan.
