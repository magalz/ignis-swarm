---
id: ADR-077
title: "A Short README, and the Details in a Reference"
status: accepted
date: 2026-12-29
superseded_by: null
issues: [AGYSWM-422]
scope: [README.md, docs/REFERENCE.md, tests/doc-contracts.test.mjs]
---

# ADR-077: A Short README, and the Details in a Reference

## Context
The README had 52 KB. The community registry of Antigravity plugins reads the first 32 KB of a README, so its page lost the end: the worker providers, what they cost and the hooks. A new visitor also met settings and limits before knowing what the plugin does.

## Decision
- **The README stays below 32 KB.** A test checks it. It has the first use, the installation, the commands, a summary of each part, what it costs and the security summary.
- **The details are in `docs/REFERENCE.md`**, moved word for word. The README links to the section of each part.
- **A detail changes in the reference.** The README changes only when its summary is no longer true.
- The tests that protected the detailed texts now read the reference. One more test follows the links of both files, headings included.

## Rejected
- Only the wiki: it is outside the repository, so no test or pull request protects its text.
- A shorter text with no reference: limits that a user needs, such as how a worktree is removed, would be lost.

## Consequences
- The wiki guides and the reference overlap, as the wiki and the README did before.
