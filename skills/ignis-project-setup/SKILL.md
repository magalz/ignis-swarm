---
name: ignis-project-setup
description: Use when the user answers the setup offer of the [ignis-swarm][Project Setup] notice, or when the user asks to set up or reconfigure the project brief, the project's tracker or its backlog.
---

# Ignis Project Setup — Brief, Tracker & Backlog

Run this skill when the user answers the offer that the `[ignis-swarm][Project Setup]` notice of `SessionStart` asks for, or when the user asks to set up or reconfigure the project brief, the project's tracker or its backlog. The offer comes after the result of the user's request, never before it. It drives `scripts/ignis-project.mjs`.

## Step 0 — Find the CLI

Every command below is `node "<cli>" <command> ... --cwd "<root>"`, where `<cli>` is the absolute path to `scripts/ignis-project.mjs` and `<root>` is the repository root. `<broker-cli>` means `scripts/ignis-broker.mjs` in the same folder.

- Normal source: the `[ignis-swarm][Project Setup]` notice that `SessionStart` injected prints `node "<cli>" status --json --cwd "<root>"`. Use that path and root. When it shows `<plugin-root>` instead of a path, use the fallback below. When it has no `--cwd`, the folder name is not safe in a command: leave `--cwd` out of every command in this skill and run them with the repository folder as the working directory.
- Fallback (reconfiguration, or no notice in context): this skill's folder is `<plugin-root>/skills/ignis-project-setup/`, so the CLI is `<this SKILL.md's folder>/../../scripts/ignis-project.mjs`. Resolve it to an absolute path.

Quote every path (it may contain spaces).

## Step 1 — Status

```bash
node "<cli>" status --json --cwd "<root>"
```

Parse the JSON before doing or writing anything.

- The user already answered "never" to the offer: run `node "<cli>" skip --cwd "<root>"` and stop, unless `trackerSource` is `"refused"`. This comes before the short path below.
- `trackerSource` is `"refused"`: stop. Tell the user that git tracks files under `.ignis-swarm/`, so the project state is ignored. Write nothing.
- `setup` is `"done"` or `"skipped"`: stop unless the user asked to reconfigure.
  - To reconfigure when `brief` is not null and `brief.exists` is true, go to step 6 with the current values; in step 8 run `write-brief` only if the brief text or its location changes, and when `write-brief` is skipped include `"setup": "done"` (and `"brief": { "location": "shared" }` when `brief.location` is null) in the `save` JSON.
  - When `brief` is null or `brief.exists` is false (for example after an earlier skip), go to step 3.
- **Short path.** `setup` is `"pending"`, and `brief.exists` and `brief.tracked` are both true: a teammate committed the brief. Skip steps 2 to 5, except the language servers part of step 3. Ask only the tracker and backlog choice from step 6. Run step 7 when the chosen tracker needs a connection, then run `save` with `{ "setup": "done", "brief": { "location": "shared" }, "trackers": [...], "backlog": ... }`, then run `node "<cli>" mark-fresh --cwd "<root>"`. Skip step 8, so the committed brief is not rewritten; only its command that records the answer about language servers still runs. Then report and resume.

## Step 2 — Offer

When the user already answered the offer, use that answer. Otherwise ask now, later or never with `ask_question`.

- Now: continue with step 3.
- Later: change nothing and resume the user's request, unless it is already done. The offer comes back next session.
- Never: run `node "<cli>" skip --cwd "<root>"`, then resume the user's request, unless it is already done.

## Step 3 — Detect

```bash
node "<cli>" detect --json --cwd "<root>"
```

When `empty` is true, skip step 4. The questions cover only the purpose and the planned stack.

### Language servers

```bash
node "<cli>" languages --json --cwd "<root>"
```

A language server is installed once per computer; the project only decides which ones matter. Never install a language server yourself, and never let this stop the setup.

- `enabled` is false, `never` is true, or every `status` is `"ready"`: say nothing and go on.
- `"missing"` or `"broken"`: show the language, its `reason`, its `path` when `"broken"` (if present), and `install.command` with `install.note`. Ask with `ask_question`: "I ran the command", "Later", "Never for this project". After "I ran the command", run the check once more, tell the result in one line and go on, whatever it is.
- `"unknown"`: tell the `reason` in one line and go on. Record nothing for that language.

Keep the answer for step 8, because it can only be saved after the project setup: `shown` when the user ran the command, `later`, or `never`.

## Step 4 — Bounded investigation

Read the README and the files `detect` lists: key files, CI files and package script names. About a dozen reads at most.

Do not walk the source tree. When Memtrace is enabled and indexed for the repository, its codebase briefing may replace reads.

No codebase summary: the brief holds only facts an agent cannot cheaply discover.

## Step 5 — Draft

Fill the template below. Drop empty sections. Keep the brief under 8 KB.

Each fact is read from a file in step 4 or confirmed by the user. Never write a secret value in the brief, and never copy values from `.env` or config files; name a variable, never its value.

```markdown
---
trigger: always_on
description: Project facts for this repository, kept by ignis-swarm. Commands, conventions and constraints that are hard to discover.
---
# Project brief

## Purpose
## Commands
## Layout (non-obvious locations only)
## Conventions
## Constraints
## Delivery
```

## Step 6 — Questions

Ask at most four open questions and the two choices, and skip any the investigation already answered.

The four open questions:

1. Purpose: what the project is for and who uses it.
2. Conventions no tool enforces: naming, review or commit habits.
3. Fragile or do-not-touch areas.
4. Delivery: branches, release and deploy.

Choice 1 — the brief location:

- `shared` is the default. It is committed, and Antigravity loads it in the App, CLI and IDE.
- `local` is for a repository the user does not want to commit to. It is git-ignored, and `SessionStart` points the agent to it. Offer `local` only when `detect` reports `git: true`, because the pointer needs git.

Choice 2 — the tracker and backlog destination: local backlog, GitHub, GitLab, Linear, ItsAPlan, or another MCP server. It is one choice (`is_multi_select: false`). A tracker entry is `{ "kind": "github"|"gitlab"|"linear"|"itsaplan"|"other", "mcpServer": <server name>|null, "ref": <string>|null }`: `ref` is GitHub `owner/repo`, GitLab `group/project`, the Linear team key, or ItsAPlan `team.KEY`; `mcpServer` is `null` for `gh` or `glab`. A local backlog saves `{ "trackers": [], "backlog": "local" }`.

- Suggest from `detect.remote.kind`, from the CLIs found (check `gh --version` and `glab --version`), and from the MCP servers the probe lists:
  ```bash
  node "<broker-cli>" onboarding --probe --cwd "<root>"
  ```
- The backlog goes to `local`, or to the first tracker (`tracker`). Issues in an external tracker are created only after the user confirms them, in one batch, because they may be public.

Use the same `ask_question` rules as the onboarding wizard: neutral options with no `(Recommended)` or `(default)` label, explicit `is_multi_select`, and a short briefing before each call.

## Step 7 — Connect a tracker

The broker sends a static `Authorization: Bearer` header; it does not run an OAuth flow. Never ask the user to paste a token into chat: tell them to add `NAME="value"` to `~/.ignis-broker/.env` themselves.

- **Linear:** either (a) show the official Marketplace card on its own line and let the host handle sign-in:
  ```markdown
  <plugin-card catalog-id="antigravity-plugins-partners/plugin/linear"></plugin-card>
  ```
  or (b) register it in the broker, with a Linear API key or OAuth token in `LINEAR_API_KEY`:
  ```bash
  node "<broker-cli>" add-http-mcp linear https://mcp.linear.app/mcp --auth-env LINEAR_API_KEY
  ```
  Linear's MCP takes interactive OAuth or `Authorization: Bearer <token>` with an OAuth token or API key.
- **ItsAPlan:** if not already in `mcp_config.json`, ask only for the Streamable HTTP URL. The token variable is fixed as `ITSAPLAN_TOKEN`:
  ```bash
  node "<broker-cli>" add-http-mcp itsaplan <url> --auth-env ITSAPLAN_TOKEN
  ```
- **GitHub and GitLab through `gh` or `glab`:** no registration; `mcpServer` is `null`.
- **Another MCP server:** no registration; use its name from the probe list as `mcpServer`.
- `add-http-mcp` registers a shared server (not per workspace).

## Step 8 — Write

Show the final brief. Write it to a temporary file and run:

```bash
node "<cli>" write-brief --file <tmp> --location <shared|local> --cwd "<root>"
```

On a refusal, fix the line the error names and run it again.

Write the choices to a temporary JSON file and run:

```bash
node "<cli>" save --file <tmp.json> --cwd "<root>"
```

For example:

```json
{ "trackers": [ { "kind": "github", "mcpServer": null, "ref": "owner/repo" } ], "backlog": "tracker" }
```

The tracker entry shape and the local-backlog form are in step 6, choice 2.

When step 3 asked about language servers, record the answer now. `<ids>` are the ids of the `missing` or `broken` languages you asked about, never the `unknown` ones, separated by commas, and `<answer>` is `shown`, `later` or `never`:

```bash
node "<cli>" languages --stack <ids> --answer <answer> --cwd "<root>"
```

Shared location: offer to commit `.agents/rules/ignis-project.md` now. `/swarm` workers and blind reviews only see the brief once it is committed. Commit only on the user's yes.

Report in two or three lines, then resume the user's request, unless it is already done.
