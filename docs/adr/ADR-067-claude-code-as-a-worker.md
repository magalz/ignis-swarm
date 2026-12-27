---
id: ADR-067
title: "Claude Code Runs as a Worker on the User's Own Plan"
status: accepted
date: 2026-12-26
superseded_by: null
issues: [AGYSWM-294, AGYSWM-364]
scope: [scripts/workers/claude-code-cli.mjs, scripts/workers/claude-code-client.mjs, scripts/workers/pool.mjs]
---

# ADR-067: Claude Code Runs as a Worker on the User's Own Plan

**Refines ADR-005 and ADR-061.**

## Context
- Workers have one executor, `agy acp`, which reaches a model through the loopback gateway with an API key. A user with a Claude plan pays a second time for the work of a worker.
- Claude Code has a headless mode that keeps a conversation open, reports its limits at the start of each turn, and can confine its file tools to one folder.

## Options Considered
1. **Use the login of the plan in our own gateway (rejected):** the plugin would have to read the login of another program.
2. **An adapter of the Agent SDK (rejected):** a dependency, and one more program between the plugin and the CLI.
3. **Start the program that the user installed and signed in to (chosen).**

## Decision
- `claude-code` is one more provider of workers, without a key and without the gateway. It is off until the user chooses it. It is not a new step of the review chain, where `claude` exists already.
- The program is started with fixed limits: five file tools (Read, Glob, Grep, Edit, Write), files only inside the worktree, no terminal, no settings, hooks, MCP servers or skills of the user or the project. A worker always has its own worktree and the mode `accept-edits`.
- No provider key reaches the program. The login must be one of a Claude plan. The plugin never reads, copies or stores it, and drops the e-mail and the organisation that the program reports.
- What the program reports is checked before the task is sent (version, login, model, mode) and again at the start of each turn (tools, servers, key, folders). A difference ends the worker, and so does a turn that answers without that report. An error that comes before the report is shown as it is.
- Nothing is spent beyond the plan by default: a model that needs usage credits is refused, and a turn that starts to use extra usage is stopped. An option of the user allows both.
- Nothing falls back from the plan to a paid key.
- The saved option at the moment of use decides, for workers that are already open too. A spawn checks the model against the option as saved at that moment. Settings that cannot be read count as off. A turn refused for this reason ends the worker.
- A save that turns the option off and changes no choice reads no program, so neither the program nor the saved model can refuse or delay it. A save turns the option on only when the settings file is still the one it started from: any other save meanwhile refuses it, and nothing is written. Two programs that save in the same instant can still pass each other, because the file has no lock.
- The choice is checked again after the program was read, on the settings as they are then.
- Only Settings in the panel turns extra usage on. A spawn has no parameter for it, and the `onboarding` save commands of the broker refuse to turn it on; they may keep it or turn it off. A program that runs with the user's rights can change the settings file itself: the rule stops the normal commands, not a program that sets out to go around them.
- A total made only of plan workers is `null` with `costIncomplete: false`. Plan workers are never added to the paid ones.

## Consequences
- The worker cannot run tests. The coordinator or the review runs them.
- The program does not load `CLAUDE.md`, so the first message has to name the rules of the project.
- The program does not report whether its file tools are confined. The plugin relies on a minimum version, on the refusal of unknown options, and on the tests made with that version.
- The first request of a turn on extra usage can be spent before the program reports it.
- The control messages for the handshake and the interruption are those of the Agent SDK. The reference of the CLI does not describe them, so a new version can change them.
