---
id: ADR-076
title: "The Panel Reads the Swarms of the App and of the CLI"
status: accepted
date: 2026-12-29
superseded_by: null
issues: [AGYSWM-419]
scope: [scripts/workers/native-swarm.mjs, SECURITY.md]
---

# ADR-076: The Panel Reads the Swarms of the App and of the CLI

**Refines ADR-025.**

## Context
The desktop app of Antigravity keeps its conversations in `~/.gemini/antigravity/brain`. The `agy` CLI, its web interface (`agy --hub`) included, keeps them in `~/.gemini/antigravity-cli/brain`, with the same files. Seen in agy 1.6.5 on Windows. The panel read only the first folder, so a `/swarm` started from the CLI had no native worker, no board and no graph.

## Decision
- The panel reads both folders and treats their swarms as one list. The choice of the shown swarm is unchanged: the named one, else one of this project among the newest, else the newest.
- Each swarm is read, and checked for links that lead out, against the folder where it was found.
- A folder that is missing or cannot be read is skipped.
- A swarm id that is in both folders is listed once, as its newest copy.
- `IGNIS_SWARM_BRAIN_DIR` still names the only folder to read.

## Rejected
- Finding out which program started the broker: one broker serves the app and the CLI at the same time.
- A setting: a new user would see an empty panel until they found it.

## Consequences
- The swarm selector of the panel can list swarms of both programs.
- A third folder name needs one entry in `HOST_DATA_DIRS`.

## Verification & Links
- **Code / Contracts:** `scripts/workers/native-swarm.mjs` (`resolveBrainDirs`, `discoverAllCandidates`)
- **Tests:** `tests/workers-native-swarm.test.mjs`
- **Tracker:** AGYSWM-419
