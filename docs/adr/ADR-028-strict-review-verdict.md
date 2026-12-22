---
id: ADR-028
title: "Strict Approval, Loose Rejection in the Review Verdict"
status: accepted
date: 2026-12-22
superseded_by: null
issues: [AGYSWM-182, AGYSWM-184]
scope: [scripts/lib/headless-cli.mjs]
---

# ADR-028: Strict Approval, Loose Rejection in the Review Verdict

**Refines ADR-008** (decision 5).

## Context
`parseVerdict` took the last `Status:` line anywhere in the answer, so a quoted template or a line about another review could approve.

## Options Considered
1. **Last matching line anywhere (rejected):** the problem above.
2. **One strict rule for both verdicts (rejected):** drops an annotated rejection, and the next model in the chain could approve.
3. **Strict approval, loose rejection (chosen).**

## Decision
This contract covers the headless runners. For a `/swarm` reviewer, the coordinator reads the `**Status:**` line of its report.

`parseVerdict` (`scripts/lib/headless-cli.mjs`) ignores blank lines.
- **PASS:** the last line is `Status: PASS` with nothing after it but spaces and `*`, `_` or backticks. Quote marks (`>`) and `-`, `*`, `+` bullets may come before it; a heading or a numbered item does not approve. One exception: when the last line is a bare closing code fence and the number of fence lines is even, the line before it is judged.
- **ISSUES:** otherwise, when any line reads `Status: ISSUES`, with any text after it, also as a heading or a numbered item. The quoted template (`ISSUES | PASS`, `ISSUES or PASS`, also with `/` or `,`) does not count.
- **No verdict:** anything else. It is not an approval.

## Consequences
- A reviewer that writes text after its approval gives no verdict.
- Known limit: a `~~~` block that contains a ``` line can be counted wrongly.
- The contract checks form, not content.

## Verification & Links
- **Code / Contracts:** `scripts/lib/headless-cli.mjs` (`parseVerdict`, `noVerdictReason`)
- **Tests:** `tests/blind-review-verdict.test.mjs`
- **Tracker:** AGYSWM-182, AGYSWM-184
