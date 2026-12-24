---
id: ADR-012
title: "Stop-Gate Loop-Breaker by Observed Host Payloads and No File-Name Exemption"
status: accepted
date: 2026-11-29
superseded_by: null
issues: [AGYSWM-94, AGYSWM-83]
scope: [hooks/stop-gate.mjs, tests/stop-gate.test.mjs]
---

# ADR-012: Stop-Gate Loop-Breaker by Observed Host Payloads and No File-Name Exemption

**Refines ADR-006.** Replaces the unverified `Stop`-payload early returns in `hooks/stop-gate.mjs` with a loop-breaker driven by recorded host fields, keeps the gate running every hygiene check on a loop-break attempt, and removes the file-name exemption from the shortcut scan.

## Context
The `Stop` gate prints `{"decision":"continue","reason":…}` when it finds hygiene issues, so the agent keeps working. Review found three weak points:

1. The gate returned `{}` without running any check when `continuationActive === true` or `executionNum > 1`. Nobody had verified what the host actually sends, so the gate could stay blind for the rest of a conversation.
2. The gate then let everything through unless `terminationReason` was `NO_TOOL_CALL`, also unverified.
3. `scanDiff` exempted every file named `hooks.test.*` or `stop-gate.test.*`, in any repository, from the shortcut scan.

## Evidence
A probe on 2026-11-29 recorded nine `Stop` payloads from Antigravity CLI (`agy`) 1.5.18 on Windows, headless print mode, one conversation with three user turns. A temporary workspace `Stop` hook logged stdin and answered `{"decision":"continue","reason":…}` a set number of times, then `{}`.

Payload keys: `artifactDirectoryPath`, `continuationActive`, `conversationId`, `cwd`, `error`, `executionNum`, `fullyIdle`, `hookEventName`, `lastUserInput`, `modelName`, `terminationReason`, `transcriptPath`, `workspacePaths`.

Antigravity 2.43.0 also sends `rootConversationId` (recorded on 2026-12-23 in a live `/swarm`). For a swarm worker it differs from `conversationId`; for the main session and for a broker worker the two are equal. The worker payloads had the shared project folder as `cwd` and `terminationReason` `TERMINAL_CUSTOM_HOOK`.

| Turn | Payload | `executionNum` | `continuationActive` | `terminationReason` |
| :--- | :--- | :--- | :--- | :--- |
| 1 | 1 | 0 | `false` | `NO_TOOL_CALL` |
| 1 | 2 | 1 | `false` | `NO_TOOL_CALL` |
| 2 | 3 | 0 | `false` | `NO_TOOL_CALL` |
| 2 | 4 | 1 | `false` | `NO_TOOL_CALL` |
| 3 | 5 | 0 | `false` | `NO_TOOL_CALL` |
| 3 | 6 | 1 | `false` | `NO_TOOL_CALL` |
| 3 | 7 | 2 | `false` | `NO_TOOL_CALL` |
| 3 | 8 | 3 | `false` | `NO_TOOL_CALL` |
| 3 | 9 | 4 | `false` | `NO_TOOL_CALL` |

- `executionNum` is 0-based and restarts on every user turn: turn 1 was `0` then `1` after one `continue`; turn 2, with a tool call before the answer, was `0` then `1`; turn 3, where the probe asked to continue four times, ran `0, 1, 2, 3, 4`. The host did not cap the continuations.
- `continuationActive` was present and `false` in all nine payloads, including every `Stop` that followed a `continue` decision.
- `terminationReason` was `NO_TOOL_CALL` in all nine, including the turn that used a tool before its final answer. `fullyIdle` was `true` and `error` was `""` in all nine.
- Limits: the TUI, the desktop app, error and cancel terminations, and a payload with `continuationActive: true` were not observed. The evidence comes from one CLI, one version, one platform, and one mode.

## Options Considered
1. **Keep the early returns and rely on the host to stop looping:** cheapest, but leaves the gate blind on any attempt the host labels after the first, and the payload fields it relied on were never verified.
2. **Keep blocking on every attempt with issues:** fails safe on hygiene, but if the host never caps `executionNum`, a persistent issue becomes an unbounded loop.
3. **Block at most twice per turn using the observed payload fields, then run the checks anyway and report on stderr (chosen):** keeps the existing bound, never skips a check, and ends the turn with the unresolved issues still visible.

## Decision

### 1. Loop-breaker bound and detection
`hooks/stop-gate.mjs` names the bound `MAX_BLOCKS_PER_TURN = 2`. The gate may print `decision: "continue"` on `executionNum` `0` and `1`; a payload without `executionNum` remains a first attempt. A `Stop` is a loop-break attempt when `continuationActive === true`, or when `executionNum` is an integer of `2` or more.

### 2. Loop-break attempts still run every check
On a loop-break attempt the gate runs the decision-index checks and the diff shortcut scan exactly as on a first attempt. If issues remain, it prints `{}` on stdout so the turn may end, and writes to stderr the line `ignis-swarm stop-gate: not blocking again this turn; unresolved issues remain:` followed by the same issue text it would have put in `reason`. If no issues remain, it prints `{}`; stderr then holds only the reasons why a git call failed or was late, if there are any (ADR-047).

### 3. Preserved behavior
The `terminationReason` check is unchanged: a non-empty value other than `NO_TOOL_CALL` still returns `{}` before any check. First and second attempts keep the existing behavior: `decision: "continue"` with the reason when there are issues, `{}` otherwise. The outer `try/catch` that prints `{}` on any exception remains, and stdout always holds exactly one JSON object.

The gate does not judge the turn of a subagent (AGYSWM-83). When `conversationId` and `rootConversationId` are both non-empty strings and differ, or the payload carries a subagent mark of an older host (`isSubagent`, `subagent`, `parentConversationId`), it prints `{}` before any check, writes nothing to stderr and starts no git. A subagent shares the folder of the main session, so its changes are judged when the main session stops. A broker worker is a session of its own with equal ids and is judged as before. The check is shared, so session start and the compaction hook also treat a payload with two different ids as a subagent (AGYSWM-295, ADR-058).

### 4. Removed file-name exemption
`scanDiff` no longer exempts `hooks.test.*` or `stop-gate.test.*`; every such file is scanned like any other. The exemption for `.md`, `.markdown`, and `.txt` files stays. Because the gate's own test file is now scanned, its fixture literals are built at run time (`const ONLY = [".", "only"].join("");`) so the source holds no banned literal while the fixture bytes written to disk stay identical.

## Consequences
- **Positive:** The gate can no longer be skipped for a whole conversation by an unverified payload field: every attempt of a session that is not a subagent or a headless review, and whose `terminationReason` is `NO_TOOL_CALL` or absent, runs the checks. Blocking stays bounded at two decisions per user turn even when the host keeps increasing `executionNum`. Removing the file-name exemption closes a shortcut-scan bypass in any repository.
- **Negative / Risks:** On a third and later attempt in one turn, the turn ends with the unresolved issues on stderr only; the host may not surface that text to the user or the agent, so a persistent issue is reported but not enforced. Behavior under the TUI and the desktop app is assumed to match the observed CLI behavior and is unverified. The gate's own tests must keep their fixture literals built at run time, or the self-scan will flag them.

## Verification & Links
- **Code / Contracts:** `hooks/stop-gate.mjs` (`MAX_BLOCKS_PER_TURN`, `scanDiff`, loop-break stderr path)
- **Tests:** `tests/stop-gate.test.mjs` (loop-break stderr, clean-repository loop-break, shortcut-on-stderr, flipped fixture-file test, own-source self-scan)
- **Tracker:** AGYSWM-94, AGYSWM-83; see also ADR-006
