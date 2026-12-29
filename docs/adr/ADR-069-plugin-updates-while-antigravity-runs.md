---
id: ADR-069
title: "Plugin Updates While Antigravity Runs"
status: accepted
date: 2026-12-28
superseded_by: null
issues: [AGYSWM-387, AGYSWM-388]
scope: [scripts/ignis-broker.mjs, scripts/ignis-update.mjs, scripts/broker/config.mjs, scripts/lib/common.mjs, tests/broker-bridge.test.mjs, tests/update-cli.test.mjs]
---

# ADR-069: Plugin Updates While Antigravity Runs

**Refines ADR-019 §5.1 (local checkout guard) and §5.3 (daemon stop before install).**

## Context
- `ignis-update install` runs from an agent turn, so Antigravity is always open when it runs. `agy plugin install` renames the plugin folder aside before it copies the new version.
- Antigravity starts `ignis-broker.mjs mcp-bridge` with the plugin root as its current directory. On Windows the current directory of a live process locks that folder against rename, and the install fails with `EBUSY` / "in use by another process". `stopDaemon` ends only the daemon, whose current directory is the data folder (`lifecycle.mjs`); the bridge belongs to Antigravity and cannot be stopped without breaking the session.
- `agy plugin install https://github.com/magalz/ignis-swarm` installs a git clone. The guard refused any `.git`, so every update after a GitHub install was refused as `local_checkout`.

## Options Considered
1. **Stop or restart the bridge from the updater (rejected):** it is Antigravity's child; ending it breaks the running session.
2. **Stage the update for the next start (rejected):** a second install path and state to keep; YAGNI.
3. **The bridge leaves the plugin folder at start (chosen):** one `process.chdir` after the default workspace `cwd` is captured, so the injected `cwd` of tool calls does not change.
4. **Update a clone with `git fetch` + `checkout` in place (rejected):** avoids the rename, but adds a second install path outside `agy`.
5. **Accept a clean official clone in the guard and keep `agy plugin install` (chosen).**

## Decision
- `mcp-bridge` and `ignis-update install` change their current directory to the user's home folder (falling back to the OS temp folder if home is unavailable) before reading stdin or running `agy`. Both sit outside the plugin folder, even when the broker data folder cannot be created. A relative `IGNIS_BROKER_HOME`, `IGNIS_BROKER_DATA` or `IGNIS_PLUGIN_ROOT` is resolved before the change, against the folder the process started in.
- `classifyInstallLocation` still refuses a symbolic link, a `.git` file (worktree or submodule) and a plugin root outside the managed folder. A `.git` directory passes only when `git` (with `-c core.fsmonitor=false`, a 5 s timeout, and the git target variables removed) shows that the plugin root is the top of its own work tree, local `remote.origin.url` has a single entry pointing to the official repository (HTTPS or SSH form, with or without `.git`), `git status --porcelain` is empty, `git ls-files -v` marks no file `assume-unchanged` or `skip-worktree` (either hides an edit from `git status`), and `git rev-list --count HEAD --all --reflog --not --remotes=origin` is `0`. The reflog and all refs are counted because the install replaces `.git` too: a commit dropped by a reset, or kept only under a custom ref, would be lost. Ignored files (such as OS-created `.DS_Store` or `Thumbs.db`) are intentionally not treated as local changes. Any failure, a missing `git` included, keeps `local_checkout` (fail-closed), with a reason that names the problem, or says that the checkout could not be verified when a git probe fails.

## Consequences
- Updates succeed with Antigravity open once the running bridge is a fixed one; the update **to** the first fixed version still meets the old bridge and needs a restart or the manual command once.
- Developer checkouts stay protected: local changes, local commits or another origin are refused before `agy` runs.
- Other Antigravity sessions each run their own bridge; all of them leave the folder from the fixed version on.
