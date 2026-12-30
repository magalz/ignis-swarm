---
name: ignis-investigate
description: On-demand read-only playbook for parallel codebase investigations, root-cause forensics, and whole-repository or large-change read-only audits using targeted symbol lookup and read-only subagents or /swarm workers. Never modifies code; separates verified facts from inferences.
---

# Ignis Investigate (On-Demand Read-Only Playbook)

Use for read-only architectural questions, incident forensics, pre-planning deep dives, or a whole-repository / large-change audit.

## Steps
1. **Targeted Map:** Use symbol/code search and read `docs/adr/INDEX.md` / `docs/bdr/INDEX.md` to partition the question cleanly before broad file reads. For callers and implementations, follow `ignis-broker/references/code-intelligence.md`.
2. **Parallel Read-Only Tracks (when broad):**
   - With plugin workers on, start 2–4 read-only `invoke_subagent` calls: the hook refuses native `/swarm` workers that are not verifiers or reviewers. With them off, spawn 2–4 read-only `/swarm` workers (mechanical model for log/import collection, coding model for semantic tracing; slugs in `ignis-swarm/references/model-routing.md`).
   - Every brief explicitly states: **read-only — do not edit any files**.
3. **Evidence Discipline:**
   - Every claim must cite `file:line`, command output, or git commit/ADR record.
   - Explicitly label each statement as **Observed**, **Inferred**, or **Unknown**.
4. **Consolidated Report:** Synthesize into a single ranked answer without pasting raw worker dumps.

## Audit Mode (Read-Only)
For a whole-repository or large-change review, cover the same question through these lenses: architecture, correctness and edge cases, security, test quality, and ADR/BDR alignment.
- **Strictly read-only:** do not edit code, tests, or docs during the audit.
- **Deliverable:** a severity-ranked remediation backlog (`Critical`, `High`, `Medium`, `Low`) with `file:line` evidence, a fix outline for each item, and suggested follow-up `/plan` slices.
- **Optional manifest:** only for a long audit that must survive a `/compact` or a new session. Create it with `node "<plugin-root>/scripts/ignis-workspace.mjs" prepare` (archetype `investigate`; `executionMode` `swarm` when read-only workers run in parallel, otherwise `solo`; as `ignis-plan` Step 5 describes), and archive it with `node "<plugin-root>/scripts/ignis-workspace.mjs" archive --reason completed --cwd "<repo root>"` when the backlog is delivered.
