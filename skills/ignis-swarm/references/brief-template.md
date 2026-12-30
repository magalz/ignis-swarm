# Nuclear Worker Brief Template (Mandatory 5 Fields)

Every coding or mechanical worker brief (in `task` of `worker_spawn`, or on the `/swarm` board for a native worker) MUST follow this exact 5-field structure:

```markdown
@<worker-name>

### 1. Task & Goal
- **Task / Issue:** #<id> — <title>
- **Objective:** <1–2 crisp sentences stating the exact nuclear responsibility>

### 2. Exclusive File Ownership & Frozen Contracts
- **You own (writable):** `<file1>`, `<file2>`
- **Frozen contracts (read-only, do not alter):** `<contract/types file or exact signatures>`
- **Out of scope (do NOT touch):** everything outside your owned files.

### 3. Requirements (BDD + TDD)
- **Skill to follow:** `ignis-tdd-bdd`
- **Targeted Discovery:** read `docs/adr/INDEX.md` / `docs/bdr/INDEX.md` (if relevant) and use targeted symbol search before broad file reads.
- **Code intelligence:** `<none | server name (kind)>`. With a server, ask it for callers and implementations as `<plugin-root>/skills/ignis-broker/references/code-intelligence.md` says, with your own worktree as `cwd`. Use `broker_call` if you have it, otherwise the shell command shown there. With neither, or after one failure, search text.
- **BDD Criteria:**
  - Given <precondition>, when <action>, then <observable outcome>.
  - Edge case: <boundary / failure condition>.
- **Testing policy:** Write failing test first (Red), minimal YAGNI implementation (Green), clean refactor. Cover all behavioral paths and edge cases; mock only external boundaries. Do NOT chase arbitrary coverage percentages.

### 4. Code & Documentation Constraints
- **Zero narrative inline comments.** Public API docstrings allowed only where idiomatic.
- **Audit flags:** `<none | [ADR] note technical choice | [BDR] note business rule>` — record any decision notes in your board report for `@doc-auditor`.

### 5. Done Gate & Board Report Format
Run `<exact test/check command>` and report back to `@verifier` and `@coordinator`:
- **Status:** `PASS` | `ISSUES` | `BLOCKED`
- **Evidence:** exact command(s) + real output (including Red → Green proof)
- **Observed coverage:** `<% reported factually>`
- **Decisions for `@doc-auditor`:** `<none or bullet list>`
```

## Pre-Baked Brief File (`.ignis-swarm/active/briefs/<task-id>.md`)

The planner pre-bakes one file per task. It holds **only the fields that vary per task**, never the fixed text from the template above:

- Worker name (it decides which models the hook accepts: see [model-routing.md](./model-routing.md))
- Task or issue id and title
- Objective (one or two sentences)
- Owned files
- Frozen contracts
- BDD criteria and edge cases
- Audit flags (`none`, `[ADR] …`, `[BDR] …`)
- Exact test or check command
- Model tier (`coding` or `mechanical`; only a native worker uses it)

Short example:

```markdown
Worker: @worker-auth
Task: #142 — Refresh an expired access token once
Objective: Refresh an expired access token once, then retry the failed request.
Owned files: `src/auth/refresh.ts`, `tests/refresh.test.ts`
Frozen contracts: `AuthClient` interface in `src/auth/types.ts`
BDD: Given an expired token, when a request fails with 401, then refresh once and retry. Edge case: the refresh returns 401 — surface the error.
Audit flags: [ADR] single retry only
Check: `node --test tests/refresh.test.ts`
Model tier: coding
```

**Rule:** the Coordinator builds the brief by filling the template above with the fields of the pre-baked file, the code-intelligence server with its kind and the real absolute path for `<plugin-root>`, and a worker always receives the full five-field brief. A planner never copies the fixed text into brief files.

**Code intelligence for plugin workers:** write `none` and leave out the rest of that line for a worker started with `worker_spawn`. It has no broker tool, and a refused read outside its worktree can end its turn.
