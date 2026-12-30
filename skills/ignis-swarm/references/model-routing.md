# Model Routing Policy (Capability Tiers)

Centralized model policy for `ignis-swarm`. Map these capability tiers to whichever Antigravity models are active in your plan.

## 1. Planning & Orchestration
| Role | Capability Tier | Rationale |
| :--- | :--- | :--- |
| `/plan` (Phase 0) | **High-Reasoning Planning** (highest reasoning effort) | Single high-leverage pass to freeze contracts, enforce YAGNI, and eliminate worker guesswork. |
| `/swarm` Coordinator | **Balanced / `medium` effort** (pre-baked `.ignis-swarm/active/`) · **High-Reasoning** (planning on the fly) | Routine dispatch, tracking, and verdict review run cleanly at `medium` effort once contracts and brief files are pre-baked in `.ignis-swarm/active/`. Use High-Reasoning only when planning on the fly without pre-baked briefs; escalate hard failures via Section 3 instead of raising Coordinator effort. |
| Per-Task `@verifier` | **Balanced Verification** | Fast, clean-context verification per nuclear task. |
| `@doc-auditor` (Phase 3) | **Balanced Verification** | Structured ADR/BDR/INDEX drafting + optional issue-tracker sync. |

## 2. Coding Workers: Standard Coding Tier (Default) vs. Mechanical Tier (Allowlist)
**With plugin workers on, coding and mechanical tasks run on the user's preset (Section 5), and these tiers do not apply.** With them off, the default is ALWAYS the Standard Coding Tier: if a task sits in any gray area, use the standard coding tier.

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
- Native mechanical worker gets logic `ISSUES` from `@verifier` → immediately re-run task on the Standard Coding Tier. With plugin workers on there is no other tier to switch to.
- Coding worker fails the same verification gate 2x → trigger **`attack-the-premise`** via the **Cache-Preserving Escalation Subagent** (Section 3) instead of switching Coordinator effort.

### Models of native `/swarm` workers
| Worker | `model` |
| :--- | :--- |
| Coding | `gemini-helium-medium` |
| Mechanical (allowlist above) | `gemini-helium-low` |
| Per-task `@verifier`, `@doc-auditor` | `gemini-4-neon-medium`, or another family |
| Escalation specialist (Section 3) | `gemini-4-neon-high`, or another family |
| Coding and mechanical on an account without Helium | `gemini-4-neon-medium` |

- The coding and mechanical rows apply only when `worker_spawn` answers that plugin workers are turned off. Then, before the first `add`, run `agy models`. When it does not list a Helium model of this table, use the last row for that kind of work. When it lists no Neon model either, use a model of another family that it lists. These are defaults: any explicit model on a native coding worker is respected.
- Phase 4 and Phase 0 reviewers follow their configured chain (Section 4).

`PreToolUse` checks `swarm` calls (ADR-043, ADR-079):
- With plugin workers on, `add` is refused for every worker that is not a verifier, a reviewer or `monitor`.
- `add` without `model`, or with `inherit`, is refused, except for a worker named `monitor` or `@monitor`. With `fork`, pass the coordinator's model; add a verifier without `fork`.
- `add` and `model` refuse, for a verifier or reviewer, Helium, Hydrogen, `pro`, `flash` and every other model that reviews refuse.
- **The name decides.** A leading `@`, a plugin prefix and trailing numbers (`-2`, `-t1`) are dropped. The worker is a verifier or reviewer when the first part of what remains is `verifier`, `reviewer`, `auditor`, `rev` or `review`, or the last part is `verifier`, `reviewer` or `auditor`. A name that starts with `worker-` or `impl-` never is one: name coding workers that way, and verifiers `verifier-N`.
- Phase 4 reviewer names keep their own, stricter rules (ADR-006, ADR-026).

## 3. Cache-Preserving Escalation Subagent
Do **not** ask the user to switch Coordinator effort up for a single failure and back down afterward. We assume that changing the Coordinator's model or reasoning effort discards its prompt cache, so an escalation and return would pay for the whole orchestration history twice; this has not been measured.

Instead, keep the Coordinator on its current model/effort and spawn a **fresh-context**, read-only high-reasoning specialist (never `Model: "pro"`; among Gemini only Neon or Carbon):
- **Subagent path:** `invoke_subagent(..., Model: "inherit")`
- **Swarm worker path:** `swarm(action: "add", name: "reviewer-escalation", model: "<slug of the escalation row in Section 2>", workspace: "inherit")`. With plugin workers on, prefer the subagent path; this one needs a reviewer name.

**Strict rules:**
1. **Tight failure bundle only:** Pass ONLY the frozen interface contract, the 2 failed attempts with their real command/verifier outputs, and the explicit shared premise to test.
2. **Never `fork: "coordinator"` onto a different model or effort:** we assume that forking the Coordinator's conversation onto another model/effort discards its prompt cache, and it drags irrelevant wave history into the diagnosis.
3. **Apply & retry vs. human pause:** Use the specialist's diagnosis to fix the contract or brief and retry. Reserve pausing the human for slice-level **Replans** that require scope approval.

## 4. Phase 4 Final Slice Audit (Independent Cross-Check)

Both Phase 4 reviewers route through `reviewRouting.fallbackChain` in `~/.ignis-broker/onboarding.json` (default: `agy/gemini-4-neon-high` (Gemini Neon High), configurable via `/ignis-onboarding`, e.g. `agy/claude-opus-5-5-medium` → `agy/gemini-4-neon-high` or external CLI → internal Claude → Gemini Neon High). **Phase 4 review accepts Gemini Neon or Carbon, or another family; never `Model: "pro"` or `model: pro`** (full rule in `skills/ignis-review/SKILL.md`). When the chain is unconfigured or exhausted, report `BLOCKED` (fail closed).

A chain can also have steps on a worker provider (Section 5), with the user's own key. The runner runs them itself, in `/swarm` too: never as swarm or plugin workers, and never with `worker_*` or `broker_call`.

| Lens | Runner & Isolation | Routing & Fallback |
| :--- | :--- | :--- |
| **`@blind-edge-hunter`** *(100% blind — ONLY `git diff`, zero plan or tracker)* | `scripts/run-blind-review.mjs` (diff-only; `agents/blind-edge-hunter.md` isolation preserved on swarm handoff) | Configured `reviewRouting.fallbackChain` (`--execution-context swarm` in `/swarm`, `standalone` outside); see "Phase 4 Review Routing" in `skills/ignis-review/SKILL.md` |
| **`@acceptance-auditor`** *(read-only access to plan, issue tracker, and ADRs/BDRs; aborts on `mutatedWorkingTree`)* | `scripts/run-acceptance-review.mjs` (working-tree immutability enforced) | Same `reviewRouting.fallbackChain` (`--execution-context swarm` in `/swarm`, `standalone` outside); among Gemini only Neon or Carbon |

## 5. Unified Mission Control & Opt-In Plugin Workers
The `ignis-swarm_broker` tool `worker_board` opens the unified Ignis Workers Mission Control side panel (`ui://ignis-swarm/workers.html`) in `/swarm` Phase 1 whether or not plugin workers are on, aggregating three live sources in one view:
- **Native `/swarm` (read-only observer):** Live swarm roster, board messages, token telemetry, and read-only worktree diffs for `share`/`branch` workers.
- **Opt-in plugin workers:** When `workers.enabled` is `true` in `~/.ignis-broker/onboarding.json`, coding and mechanical tasks run on the saved preset: a worker on `deepseek`, `openrouter`, `opencode`, `commandcode` or `anthropic`, with the user's own key, over unmodified `agy acp` through the broker's localhost loopback gateway (ToS-compliant: zero OAuth extraction). Anthropic gives no cost estimate. An OpenCode key with the Go plan runs the models of the plan on it, without an amount. OpenRouter, OpenCode and Anthropic are not tested with a real account. Phase 0 and Phase 4 reviewers use these providers only through their chain (Section 4), also when `workers.enabled` is `false`.
- **Claude Code workers (`claude-code`):** the user's own `claude` program on their Claude plan, without a key. It has no terminal, so `verifier-N` runs the tests and you run git. Only `accept-edits` in a `worktree`. Cost: included in the plan, no amount. Past the limits of the plan it stops unless the user turned on `workers.allowExtraUsage` in Settings; never turn it on. Not a review step.
- **Level 2 external/chain reviewers (`claude`, `codex`, `agy`, worker providers):** Live streaming telemetry, fallback-chain progress, and cooperative cancel for active plan, blind, and acceptance review runs.

Tools, CLI, and cost boundaries:
- **Broker MCP tools:** `worker_board`, `worker_spawn`, `worker_send`, `worker_cancel`, `worker_status`, `worker_wait`, `worker_apply_diff`, and `worker_stop`. `worker_cancel` ends a running turn; it fails when no turn is running. To end the worker itself, use `worker_stop`.
- **Waiting for workers:** after `worker_spawn` or `worker_send`, call `worker_wait` with the `ids` you wait for, then go on with other work or end your turn. It runs in the background, and the result arrives by itself when the first of them ends. To go on, call it again with the ids in `working`. Do not poll `worker_status`. When it says that the broker was restarted, the workers have ended: start them again.
- **Saved preset:** each `worker_spawn` reads the provider, model, effort and sandbox that the user saved in Settings or `/ignis-onboarding`, and ignores these fields in the call. Without `workers.enabled: true` it is refused. `workers.maxWorkers` limits how many are open at once; a worker that waits for a message counts until `worker_stop`. The cycle, and what to do when the preset fails, are in Phase 1 of the skill.
- **Keys:** the key is saved by the user with `key set <provider>` in a terminal of their own, never in the chat.
- **Timeouts:** a timeout message does not say that the turn stopped. Read `worker_status` before you send the message again.
- **Permissions:** for workers with a key, outside `permissionMode: "full"`, reads, searches and writes outside the worker's workspace are refused, so put the files a task needs inside it. With the sandbox off in the preset, every command is refused, except in `permissionMode: "sandbox"`, which always turns the sandbox on. `permissionMode: "full"` with `isolation: "shared"` is rejected.
- **Refused permission:** it can end a turn; when there is no other answer, the message names what was refused. The next `worker_send` continues.
- **Removing a worktree:** apply the diff before `worker_stop` with `removeWorktree: true`, and read what the answer leaves out: `submodulesNotApplied` names submodules whose change was not applied, and `nestedRepos` names new folders that are git repositories of their own. Both exist only in the worktree: tell the user before you remove it. When `worktreeError` in the answer of that stop is not null, the folder is still there: a program uses it, or a file in it cannot be deleted. Tell the user, and repeat the stop with `removeWorktree: true` once that is solved. Until then the worker gives no diff and its ID stays taken. When `worker_stop` answers `Worker not found` for a worker whose folder is still there, the daemon has ended since. If the removal had failed before, tell the user to take what is still needed from the folder, to delete it and to run `git worktree prune` in the repository. In any other case the folder can hold the only copy of the worker's changes: show the user `git status --ignored` and `git log` of the folder, and do not remove it or advise it before the user has decided about them.
- **Standalone CLI:** `node "<plugin-root>/scripts/ignis-workers.mjs"` (`gateway`, `status`, `spawn`, `send`, `cancel`, `diff`, `stop`, `key`, `models`).
- **API cost rule:** `Est. USD` is shown for plugin workers and for review steps on a worker provider (estimates from published token rates, not billing invoices; added request by request). A model without a known price shows `no estimate`; `at least $...` means that a price or a usage is missing. The double rate of DeepSeek's peak hours applies exclusively to DeepSeek. Native `/swarm` workers and review steps on `claude`, `codex` or `agy` report `estimatedCostUsd: null` and show no cost. The cost of a review shows on its own card when the review ends, never in the totals; a running or cancelled review shows none.
