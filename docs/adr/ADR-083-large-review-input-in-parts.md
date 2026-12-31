---
id: ADR-083
title: "Large Review Input Goes to agy in Several Messages"
status: accepted
date: 2026-12-30
superseded_by: null
issues: [AGYSWM-432]
scope: [scripts/lib/headless-cli.mjs, skills/ignis-review/SKILL.md, docs/REFERENCE.md]
---

# ADR-083: Large Review Input Goes to agy in Several Messages

## Context
- `agy` cuts one user message at 192,000 bytes and puts `<truncated N bytes>` in its place. A review of a diff of 209,858 bytes lost the last 19,323 bytes, and the runner still accepted its `PASS`. This concerns the blind, acceptance and plan reviews on `agy` and on the worker providers, which share the transport. `claude` and `codex` read their input from stdin in another way.
- Measured with `agy` on Windows, 2026-12-30: the limit counts UTF-8 bytes. Several `user` events on stdin become several turns of one conversation, each with its own `result` event, and the model still knows the first message in the second turn. The usage in the last `result` covers all the turns.
- The limit of 180 s for a step was too short for large diffs: two of three reviews of that diff by DeepSeek V4.1 Flash High ran out of time. Those that ended took from 169 to 437 s.

## Decision
- A message of more than 180,000 bytes is sent in parts of at most 175,000 bytes of input. The rest is room for the prompt and for the text that the host adds. A part ends at a line end when there is one in its last 10,000 bytes, otherwise between two characters. So long lines do not leave a part half empty.
- Every part has the headless review marker and its own token around the data (ADR-030). All but the last ask only for a short answer; the last asks for the review.
- An answer counts only when `agy` gave one successful result for each message. Only the last result has the verdict.
- At most three messages, which hold from 505,000 to 525,000 bytes of input. When the review text does not fit, the step fails before `agy` starts, with the reason, and the chain goes on.
- A review step may last 600 s by default. A `claude` acceptance step still gets the limits of its checks on top.

## Rejected
- Refuse every diff above the limit: a project whose chain has only `agy` steps would get no review for a change of a common size.
- Give the diff as a file: the blind reviewer has no read tool, on purpose.
- Separate reviews of each part: no reviewer would see a defect that lies between two parts.
- No upper limit: the host summarizes long conversations, and a summary would again hide a part of the diff. Three parts stay within the size of conversations seen without a summary, about 600 KB.

## Consequences
- A large review costs one short extra turn for each extra part, and reads the earlier parts from the cache.
- A step that hangs is stopped after 600 s instead of 180 s. `--timeout-ms` still sets another limit.
- The limits were measured on one version of `agy`. If a later version cuts earlier, a part can be cut again without a sign.

## Verification & Links
- **Code:** `scripts/lib/headless-cli.mjs` (`agyPromptMessages`, `splitUtf8`, `createAgyStreamParser`)
- **Tests:** `tests/headless-cli.test.mjs`, `tests/acceptance-review-runner.test.mjs`
- **Real run:** the same diff of 209,858 bytes arrived whole in two messages, and the review ended with a verdict in 427 s.
- **Tracker:** AGYSWM-432
