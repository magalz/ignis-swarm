---
id: ADR-068
title: "A Second Manifest and Files per Skill for the HOL Listing"
status: accepted
date: 2026-12-28
superseded_by: null
issues: [AGYSWM-384, AGYSWM-385]
scope: [plugin.json, .antigravity-plugin/plugin.json, assets/icon.png, skills/*/LICENSE, skills/*/SECURITY.md, scripts/broker/server.mjs, scripts/workers/mcp-tools.mjs, scripts/review-tools-server.mjs]
---

# ADR-068: A Second Manifest and Files per Skill for the HOL Listing

**Refines ADR-065: replaces its decision not to put `LICENSE` and `SECURITY.md` into every skill folder.**

## Context
- The HOL listing asks for `icon` and `documentationUrl` in `plugin.json`. The Antigravity schema has neither field: `agy plugin validate` warns about each one, and Google asks for no open warning on Antigravity files before a plugin is submitted to the Marketplace.
- HOL shows a weighted score of 60 for the plugin. Its scanner sees each skill as a package of its own, and the only findings are the missing `LICENSE` and `SECURITY.md` of the 11 skills.
- Measured with `plugin-scanner` 3.64.0a31 on a copy: the files raise the scan from 82 to 100 and the weighted score from 58 to 68.
- `SECURITY.md` of the plugin has 40 KB and links that are relative to the root.

## Options Considered
1. **Both fields in the one manifest (rejected):** two warnings about the file Antigravity reads.
2. **Agent Plugins manifest in the root (rejected):** the scanner then reads the whole repository as one plugin, and the scan falls to 69: it takes test values for secrets.
3. **`.antigravity-plugin/plugin.json` for Antigravity, and the root manifest with the two fields more (chosen).** Google documents this layout: the first file wins, and becomes the root manifest of the Marketplace bundle.
4. **For the skills, a full copy of `SECURITY.md` (rejected):** 440 KB of copies with broken links.
5. **For the skills, the full `LICENSE` and a short `SECURITY.md` that links to the policy (chosen).**

## Decision
- The two manifests are equal but for `icon` and `documentationUrl`, which only the root one has. The root one stays complete, because `ignis-update` reads its version.
- Each folder of `skills/` has the `LICENSE` of the root, and the same short `SECURITY.md`: where to report a vulnerability, and the link to the full policy.
- Tests compare the manifests and the files.
- Every MCP tool a model can call says when to use it. The three tools of the panel (`visibility: ["app"]`) do not, because no model chooses them.
- Validation runs without `--strict`, as CI already did.

## Consequences
- `agy plugin validate` gives one warning, that the root `plugin.json` is ignored. `--strict` fails on it. Google's guide permits this warning and does not block an installation or a bundle for it.
- A release changes the version in both manifests.
- It is not known whether HOL reads the root manifest: the listing did not show its keywords on 2026-12-28. If the icon does not appear after a new scan, the second manifest can go.
- The rest of the HOL score needs evidence that this repository cannot give by itself: a behavior check (15%), and maintenance (10%), which that scanner version always counts as 0.

## Verification & Links
- **Tests:** `tests/doc-contracts.test.mjs`, `tests/broker-e2e.test.mjs`, `tests/review-tools-server.test.mjs`
- **Checks:** `agy plugin validate .`, `uvx --from plugin-scanner plugin-scanner scan . --min-score 75`
- **Guide:** https://antigravity.google/docs/build-plugins/
- **Tracker:** AGYSWM-384, AGYSWM-385
