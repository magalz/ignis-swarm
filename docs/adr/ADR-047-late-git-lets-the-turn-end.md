---
id: ADR-047
title: "The Stop Gate Lets the Turn End When Git Is Late"
status: accepted
date: 2026-12-23
superseded_by: null
issues: [AGYSWM-108, AGYSWM-262]
scope: [hooks/stop-gate.mjs, scripts/lib/git-changes.mjs, tests/stop-gate.test.mjs, tests/git-changes.test.mjs]
---

# ADR-047: The Stop Gate Lets the Turn End When Git Is Late

**Refines ADR-006 and ADR-012.** It decides what ADR-040 had left open.

## Context
The stop gate gives each of its git calls a time limit: 1.5 s to find the repository, 1 s for each lookup of the base, 2.5 s for each call that collects the changes. On a loaded machine git can need longer, and then the gate cannot read the diff. It was open whether the gate should block the turn in that case.

## Decision
- **A late git is never the reason to block.** When it keeps the gate from reading the changes, or makes the gate compare with `HEAD`, the gate writes to stderr which git call failed and why.
- **Findings that do not need the late call still count.** A record that is missing from the decision index blocks the turn also when the diff is late. When the lookup of the repository is late, the gate looks for the index in the current folder only.
- **A late lookup of the upstream** goes on to `origin/HEAD`. When no lookup gives a base and one of them was late, the gate compares with `HEAD`, which leaves out what is committed but not pushed.

## Rejected
- Blocking when git is late: the agent cannot repair a slow machine, and every turn in a large repository could be held twice (ADR-012).
- A setting for the limits: nobody asked for one.

## Consequences
- On a slow machine a shortcut in the diff can pass the gate. The reviews of phase 4 read the whole diff with longer limits.
- The limits count per call, and all git calls together end 6 s after the start of the process (AGYSWM-262). Each call gets the smaller of its limit and the time left; with no time left git is not started, which counts as a late git. The other 2 s of the 8 s that `hooks.json` gives the hook are for removing the temporary index, scanning the diff and writing the answer. That work has no limit of its own.
- `tests/stop-gate.test.mjs` gives the git calls of the hook 30 s, so the speed of the machine does not decide its result. One test in `tests/program-lookup.test.mjs` still depends on it (AGYSWM-264). One test checks the limits that the hook itself sets, and the tests of a late git use a stand-in.

## Verification & Links
- **Code / Contracts:** `hooks/stop-gate.mjs` (`resolveBase`, `main`), `scripts/lib/git-changes.mjs` (`spawnGit`, `gitToplevel`, `collectChanges`)
- **Tests:** `tests/stop-gate.test.mjs`, `tests/git-changes.test.mjs`
- **Tracker:** AGYSWM-108, AGYSWM-262; follow-up AGYSWM-264
