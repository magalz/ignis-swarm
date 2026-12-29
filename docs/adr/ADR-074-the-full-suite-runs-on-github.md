---
id: ADR-074
title: "The Full Suite Runs on GitHub, Not on a Computer at Work"
status: accepted
date: 2026-12-29
superseded_by: null
issues: [AGYSWM-404, AGYSWM-409]
scope: [CONTRIBUTING.md, README.md, .agents/rules/ignis-project.md, .github/workflows/ci.yml]
---

# ADR-074: The Full Suite Runs on GitHub, Not on a Computer at Work

## Context
The full suite keeps a computer busy even with the limit of ADR-056. Measured on Windows with 32 threads, one run starts about 7,900 `git` commands of some 35 ms each, and as many starter processes of Git for Windows. `git` and its console hosts take about 36% of the processor use of a run, and Node about half. Without the limit the use reached 94%, with it 73%, and more than half of the full runs of the week before had left the limit out (an approximate count).

The CI of a pull request runs the same suite on Linux, Windows and macOS in about 9 minutes, also for a draft.

## Decision
- **On a computer** run only the test files of the change.
- **The full suite** runs in the CI of a pull request, a draft one when the work is not ready.
- **A security fix that may not be public yet** runs its own test files locally. The full suite runs when the maintainer allows the push, and before the merge.
- Who still needs a full local run keeps to ADR-056: one at a time, 8 files at once.

## Rejected
- A command that sets the limit by itself: with no local full runs there is little left for it to do.
- A Windows Defender exclusion for the test folder: less protection for a small gain.

## Consequences
- A break in another part of the code shows some minutes later, in the pull request.
- Work without a network, or without permission to push, has no full run until it is pushed. A report says so.

## Verification & Links
- **Code / Contracts:** `.github/workflows/ci.yml` (`pull_request`, drafts included)
- **Tracker:** AGYSWM-404, AGYSWM-409
