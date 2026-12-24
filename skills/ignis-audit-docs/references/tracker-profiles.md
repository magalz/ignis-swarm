# Opt-In Issue Tracker Profiles

> **All trackers are opt-in.** Read the project's trackers from `node "<plugin-root>/scripts/ignis-project.mjs" status --json --cwd "<repo root>"`: `trackers` is a list of `{ kind, mcpServer, ref }` entries and `trackerSource` is `project`, `global`, `none`, or `refused`. A role without commands takes both values from its brief. `ref` is GitHub `owner/repo`, GitLab `group/project`, the Linear team key, or ItsAPlan `team.KEY`; `mcpServer` is `null` for a CLI-backed GitHub (`gh`) or GitLab (`glab`); when `ref` is `null` (`trackerSource: "global"`), omit `-R` to use the current repository, and name that repository in the confirmation. When `trackers` is empty (the default), skip all tracker calls and keep plans, ADRs (`docs/adr/`), BDRs (`docs/bdr/`), and playbooks (`docs/playbooks/`) strictly in the local repository. When `trackerSource` is `refused`, use no tracker and tell the user that git tracks files under `.ignis-swarm/`. When `trackers` has entries, apply each action to **every** entry using that entry's profile column (`tracker` is a legacy single-entry field; use `trackers`).

## Action Mapping by Tracker Profile

| Action | none (empty `trackers`) | linear (`https://mcp.linear.app/mcp`) | itsaplan (Streamable HTTP MCP) | github (GitHub Issues MCP, or `gh` when `mcpServer` is `null`) | gitlab (`glab` CLI or GitLab MCP) |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **1. Fetch epic / issues** | Skip — read local plan & `docs/adr/INDEX.md`, `docs/bdr/INDEX.md` | `list_issues` / `get_issue` / `get_project` for the `ref` team key | `list_projects` / `get_project` / `list_issues` / `search_issues` / `get_issue` / `get_issue_by_number` for the `ref` `team.KEY` | `list_issues` / `search_issues` / `issue_read`, or `gh issue list -R <ref>` / `gh issue view <n> -R <ref>` | `list_issues` / `get_issue`, or `glab issue list -R <ref>` / `glab issue view <n> -R <ref>` |
| **2. Create / update tasks** | Skip — track tasks in local plan / `/swarm` board | `save_issue` for the `ref` team key (without `id` it creates, with `id` it updates) | `create_issue` / `update_issue` / `move_issue` for the `ref` `team.KEY` | `issue_write` with `method` `create` or `update`, or `gh issue create -R <ref> --title <t> --body-file <f>` | `create_issue` / `update_issue`, or `glab issue create -R <ref> -t <t> --description-file <f>` |
| **3. Create ADR / BDR doc** | Write `docs/adr/ADR-NNN-*.md` or `docs/bdr/BDR-NNN-*.md` + update `INDEX.md` | Write repo file + `INDEX.md`, optionally mirror via `create_document` for the `ref` team key | Write repo file + `INDEX.md`, optionally mirror via `create_document` for the `ref` `team.KEY` | Write repo file + `INDEX.md` (repo is source of truth) | Write repo file + `INDEX.md` (repo is source of truth) |
| **4. Link doc to issue** | Skip — cross-reference in `INDEX.md` | `save_issue` / `create_attachment` with repo path or doc URL for the `ref` team key | `link_document_issue` (doc to issue) / `link_issues` (issue to issue) for the `ref` `team.KEY` | Reference repo path / commit URL in the issue (`gh issue comment <n> -R <ref> --body-file <f>`) | Reference repo path / commit URL in the issue (`glab issue note <n> -R <ref> -m <text>`) |
| **5. Post decision audit comment** | Skip — record in `INDEX.md` & board report | `save_comment` with `ADR-NNN`/`BDR-NNN`, repo path, 1–2 line rationale, verification proof for the `ref` team key | `add_comment` with the same content for the `ref` `team.KEY` | `add_issue_comment` with the same content, or `gh issue comment <n> -R <ref> --body-file <f>` | `add_issue_comment` with the same content, or `glab issue note <n> -R <ref> -m <text>` |
| Add a backlog item | `ignis-project.mjs backlog add ... --source <s>` | Create an issue after the batch confirmation, for the `ref` team key | Create an issue after the batch confirmation, for the `ref` `team.KEY` | Create an issue after the batch confirmation (`gh issue create -R <ref> --title <t> --body-file <f>`) | Create an issue after the batch confirmation (`glab issue create -R <ref> -t <t> --description-file <f>`) |

Tool names change between versions of these servers. When the connected server lists other names, use its tool for the same action.

For `Add a backlog item`, use the `none` cell when `backlog.destination` is `local`, and only the column of `backlog.tracker` when it is `tracker`.

When creating a backlog issue fails, add the item to the local backlog with `backlog add` and tell the user.

For `other`, use the tools of the entry's `mcpServer` that match each action; skip an action that has no tool.

Never create issues in an external tracker without confirmation: list them as one batch that names the tracker kind and `ref`, and create them only after the user confirms.

Only the coordinator writes the backlog, from the main checkout: workers report follow-ups on the board, because a worktree's `.ignis-swarm/` is deleted with it.

## Notes
- Prefer routing managed MCP calls through `ignis-broker` (`ignis-swarm_broker` meta-tools or CLI) when registered.
- Never block Phase 3 (`@doc-auditor`) on a tracker outage; commit the local repo ADR/BDR + `INDEX.md` first and report any skipped tracker sync in the board report.
