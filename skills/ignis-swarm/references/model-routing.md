# Model Routing Policy (Capability Tiers)

Centralized model policy for `ignis-swarm`. Map these capability tiers to whichever Antigravity models are active in your plan.

## 1. Planning & Orchestration
| Role | Capability Tier | Rationale |
| :--- | :--- | :--- |
| `/plan` (Phase 0) | **High-Reasoning Planning** (`pro` / highest reasoning effort) | Single high-leverage pass to freeze contracts, enforce YAGNI, and eliminate worker guesswork. |
| `/swarm` Coordinator | **Balanced / `medium` effort** (pre-baked `.ignis-swarm/active/`) · **High-Reasoning** (planning on the fly) | Routine dispatch, tracking, and verdict review run cleanly at `medium` effort once contracts and 5-field briefs are pre-baked in `.ignis-swarm/active/`. Use High-Reasoning only when planning on the fly without pre-baked briefs; escalate hard failures via Section 3 instead of raising Coordinator effort. |
| Per-Task `@verifier` | **Balanced Verification** | Fast, clean-context verification per nuclear task. |
| `@doc-auditor` (Phase 3) | **Balanced Verification** | Structured ADR/BDR/INDEX drafting + optional issue-tracker sync. |

## 2. Coding Workers: Standard Coding Tier (Default) vs. Mechanical Tier (Allowlist)
**Default is ALWAYS the Standard Coding Tier.** If a task sits in any gray area, use the standard coding tier.

Assign a **Lightweight / Mechanical Tier** ONLY when the task matches this strict allowlist (zero domain logic decisions):
- Mechanical exploration / data gathering (listing callers/imports, tabulating logs)
- Mechanical signature/import renames already fully specified in the plan
- Pure boilerplate / scaffolding: DTOs, simple schemas, fixtures, file moves
- Mechanical index/table updates (`INDEX.md`) or obvious formatting/lint fixes
- Running repetitive build/test/coverage commands and formatting results

Assign the **Standard Coding Tier** for everything else:
- Any business logic, domain branching, invariant validation, or non-trivial error handling
- Writing **BDD/TDD** tests (requires selecting real edge cases and meaningful assertions)
- Local refactors that must preserve subtle semantics
- Cross-module integration, state management, persistence, concurrency, or security boundaries

**Escalation:**
- Mechanical worker gets logic `ISSUES` from `@verifier` → immediately re-run task on the Standard Coding Tier.
- Coding worker fails the same verification gate 2x → trigger **`attack-the-premise`** via the **Cache-Preserving Escalation Subagent** (Section 3) instead of switching Coordinator effort.

## 3. Cache-Preserving Escalation Subagent
Do **not** ask the user to switch Coordinator effort up for a single failure and back down afterward: changing the Coordinator's model or reasoning effort busts the Coordinator's entire KV/prompt cache **twice** (once on escalation, once on return), paying full cold-prefill cost over the whole accumulated orchestration history.

Instead, keep the Coordinator on its current model/effort and spawn a **fresh-context**, read-only high-reasoning specialist:
- **Subagent path:** `invoke_subagent(..., Model: "pro")`
- **Swarm worker path:** `swarm(action: "add", model: "<high-reasoning model>", workspace: "inherit")`

**Strict rules:**
1. **Tight failure bundle only:** Pass ONLY the frozen interface contract, the 2 failed attempts with their real command/verifier outputs, and the explicit shared premise to test.
2. **Never `fork: "coordinator"` onto a different model or effort:** Forking the Coordinator's conversation onto another model/effort busts the prompt cache and drags irrelevant wave history into the diagnosis.
3. **Apply & retry vs. human pause:** Use the specialist's diagnosis to fix the contract or brief and retry. Reserve pausing the human for slice-level **Replans** that require scope approval.

## 4. Phase 4 Final Slice Audit (Independent Cross-Check)

| Lens | Subagent / Role | Isolation & Tier |
| :--- | :--- | :--- |
| **`@blind-edge-hunter`** *(100% blind — ONLY `git diff`, zero plan or tracker)* | Native `blind-edge-hunter` subagent (`inheritMcp: false`, read-only tools) runs **Gemini Pro** (`model: pro`), not Claude Opus; choose the cross-family reviewers (Claude Opus / Codex Sol) when you want a different model family, and they run only via `scripts/run-blind-review.mjs` | Routed by `reviewRouting.strategy`; see "Phase 4 Review Routing" in `skills/ignis-review/SKILL.md` |
| **`@acceptance-auditor`** *(full access to plan, issue tracker, and ADRs/BDRs)* | Independent acceptance & integration reviewer | `model: pro` / highest reasoning tier |
