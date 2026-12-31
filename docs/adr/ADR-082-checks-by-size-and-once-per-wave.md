---
id: ADR-082
title: "A Fix Gets the Check of Its Size, and Native Workers Are Handled Once per Wave"
status: accepted
date: 2026-12-30
superseded_by: null
issues: [AGYSWM-428]
scope: [skills/ignis-review/SKILL.md, skills/ignis-swarm/SKILL.md, agents/verifier.md, agents/blind-edge-hunter.md, docs/REFERENCE.md]
---

# ADR-082: A Fix Gets the Check of Its Size, and Native Workers Are Handled Once per Wave

## Context
In a recorded `/swarm` run on a task of four features, coordination was the largest part of the cost: 75 calls of the coordinator, each with 105 to 198 thousand tokens of context. Three causes were rules of the plugin:
- One comment in a test went back to the worker and through the verifier again: five calls.
- Each native worker that ended caused three calls: read the board, integrate its commit, wait again. The verifier ran once per wave anyway.
- In another run, the final review reported a refund with negative tax as `LOW`. The rules sent every `LOW` to the backlog, so the defect was delivered.

## Decision
- **Three sizes of a fix**, in `ignis-review`: text only, small, full. The kind of change decides, not the number of lines, because a small change of logic can do much harm. In doubt, the larger size.
- **A small fix is closed by its tests.** The worker makes it, and its passing affected tests count as the `PASS`.
- **The verifier passes a change whose only problem is text**, and lists it. The coordinator corrects it.
- **One whole test run closes the slice** when a fix changed code after the last complete one.
- **A `LOW` with a concrete wrong result is fixed before the slice closes.** The backlog gets the rest. The blind reviewer may now report `LOW` in its format.
- **Native workers are integrated and verified together, once per wave.** A wave needs its `PASS` before the next one starts.

## Rejected
- Leave the size to the judgement of the coordinator, without a table: a model calls its own fix harmless too easily.
- The same rule per wave for plugin workers: their diffs land uncommitted in one folder, so they stay one at a time.

## Consequences
- The coordinator edits comments and documents itself. It still writes no production code.
- A defect in one native worker is found when the whole wave has ended, so later than before.
- The host still wakes the coordinator for each report. The rule makes that one call instead of three.
- These are instructions for a model, not checks of a hook. How much they save has to be measured in new runs.
