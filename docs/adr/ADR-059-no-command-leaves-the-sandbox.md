---
id: ADR-059
title: "No Command of a Worker or a Reviewer Leaves the Sandbox"
status: accepted
date: 2026-12-25
superseded_by: null
issues: [AGYSWM-336]
scope: [scripts/workers/acp-client.mjs, scripts/lib/headless-cli.mjs, scripts/run-acceptance-review.mjs]
---

# ADR-059: No Command of a Worker or a Reviewer Leaves the Sandbox

**Refines ADR-030 and ADR-036.**

## Context
- The terminal tool of `agy` lets the model ask that one command runs outside the sandbox. The permission request that the broker gets has the same kind as any other command and carries that wish in its input.
- The broker allowed every command of a worker with the sandbox on, without looking at that wish. A model can ask on its own, after a command failed in the sandbox.
- The acceptance review by `agy` ran in the agent mode `auto`, in which `agy` can approve such a request itself. No record gave a reason for that mode.
- Measured on Windows with `agy`, 2026-12-24 and 2026-12-25: in `auto` a sandboxed command could also write in the repository; in the default mode it could not. In the default mode three models (`gemini-4-neon-high`, `claude-opus-5-5-medium`, `deepseek/deepseek-v4.1-flash`) read the files, ran `node --test` and `git show`, and gave the right verdict. A deny rule for commands outside the sandbox had no effect.

## Options Considered
1. **Show the wish to the user and ask:** workers and headless reviews run without a person who could answer.
2. **Refuse every command:** workers and reviewers could no longer run tests.
3. **Refuse only the commands that ask to leave the sandbox (chosen).**

## Decision
- Outside the permission mode `full`, the broker refuses a command whose input has the field `BypassSandbox`, in any spelling with capitals, `_` or `-`, unless its value is `false`. The reason is "execute outside the sandbox denied".
- The acceptance review by `agy` uses the default agent mode. In a headless run nobody can approve a command outside the sandbox, so `agy` refuses it.
- The prompt of the acceptance review says that commands run in a sandbox and that a request to leave it is refused.

## Consequences
- **Positive:** the sandbox holds for every command of a worker with the sandbox on and of an acceptance review by `agy`, and on Windows, as measured, a review by `agy` cannot write in the repository with a command.
- **Negative / Risks:**
  - A check that writes in the repository fails in an acceptance review by `agy` on Windows. The reviewer reports it.
  - After a refusal, `agy` can end a headless review without an answer. The review then has no verdict, and the chain goes on to its next step.
  - The broker knows the field by its name. A version of `agy` with another name for it needs a change here.
- macOS and Linux were not measured with a real `agy`.

## Verification & Links
- **Tests:** `tests/workers-acp-client.test.mjs`, `tests/headless-cli.test.mjs`, `tests/acceptance-review-runner.test.mjs`
- **Tracker:** AGYSWM-336
