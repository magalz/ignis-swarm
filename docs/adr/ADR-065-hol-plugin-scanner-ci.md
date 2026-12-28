---
id: ADR-065
title: "HOL Plugin Scanner CI with a Pinned Action and a Read-Only Token"
status: accepted
date: 2026-12-26
superseded_by: null
issues: [AGYSWM-362]
scope: [.github/workflows/hol-plugin-scanner.yml]
---

# ADR-065: HOL Plugin Scanner CI with a Pinned Action and a Read-Only Token

Refined by ADR-068, which puts `LICENSE` and `SECURITY.md` into every skill folder.

## Context
- The `hashgraph-online/awesome-ai-plugins` catalog requires a centralized source scan with a normalized score of at least 75 before a listing can merge.
- Projects that run the scanner in their own CI keep the full Registry trust score; projects without it receive a 10% reduction.
- The local scanner baseline for this repository is 82/100. The scanner does not recognize the Antigravity `plugin.json` manifest, so `verify` reports a missing Codex manifest; the catalog gate uses `scan`, not `verify`.
- The recommended workflow pins every action to a commit SHA, grants only `contents: read`, requires no repository secrets, and runs no online probing.

## Options Considered
1. **No scanner CI (rejected):** the listing stays eligible, but loses the trust-score benefit and has no continuous scan in the repository.
2. **Scanner CI with mutable action tags (rejected):** a moved tag could change the code that runs on every push.
3. **Scanner CI with pinned action SHAs and a read-only token (chosen).**

## Decision
- Add `.github/workflows/hol-plugin-scanner.yml` from the catalog's `templates/hol-plugin-scanner.yml`: triggers on `push`, `pull_request`, and `workflow_dispatch`; `permissions: contents: read`; checkout credentials are not persisted; `actions/checkout` and `hashgraph-online/ai-plugin-scanner-action` are pinned to full commit SHAs.
- Run `plugin_dir: "."` with `min_score: 75` and `fail_on_severity: none`, matching the catalog threshold while keeping findings advisory.
- Accept the scanner's low-severity per-skill `SECURITY.md`/`LICENSE` warnings: the files exist at the repository root. Do not duplicate them into every skill directory.
- Do not add a `.codex-plugin/plugin.json` to satisfy `verify`; this project supports the Antigravity runtime, not the Codex runtime.

## Consequences
- Every push and pull request runs the scanner and reports its score and findings.
- A score below 75 fails the workflow; a later drop must be fixed before the listing source scan.
- Updating the scanner action requires updating the pinned commit SHA deliberately.
- The catalog detects this workflow on the default branch and keeps the full Registry trust score.

## Verification & Links
- **Code / Contracts:** `.github/workflows/hol-plugin-scanner.yml`
- **Checks:** `uvx --from plugin-scanner plugin-scanner lint .`, `uvx --from plugin-scanner plugin-scanner scan . --min-score 75`
- **Tracker:** AGYSWM-362
