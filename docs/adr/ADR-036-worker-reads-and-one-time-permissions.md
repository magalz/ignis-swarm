---
id: ADR-036
title: "What a DeepSeek Worker May Read, and Permissions That Cover One Request"
status: accepted
date: 2026-12-22
superseded_by: null
issues: [AGYSWM-207]
scope: [scripts/workers/acp-client.mjs]
---

# ADR-036: What a DeepSeek Worker May Read, and Permissions That Cover One Request

**Refines ADR-020** (section 2).

## Context
The broker approved every read, wherever the file was. It took the first option that started with "allow", which could be the permanent one. Measured on 2026-12-22 with `agy` 1.6.2 on Windows: `agy` asks before a read or a write outside the workspace and before each command. It does not ask for reads inside the workspace (nor for edits there in `accept-edits`), nor for anything under the user's temp folder. After a refusal it ends the turn without text.

## Options Considered
1. **Keep approving every read (rejected):** a worker could read any file of the user.
2. **Check reads like writes and approve one request at a time (chosen).**

## Decision
Outside the mode `full`, which still approves every kind:
- A `read` or `search` must name only paths inside the workspace. A read without a path is refused; a search without one is allowed.
- A write keeps its rule: it needs a path, inside the workspace. A command is allowed only with the sandbox on. Network requests are refused.
- The checked paths are the known path fields of the request, also in `args` and in its diffs. Paths nested deeper are not read: `agy` repeats the same path in all its fields.
- A path on another network share is refused before it is looked up, because on Windows a lookup contacts the host and offers it the user's credentials. A workspace on a share keeps its own files.
- A path that starts or ends with white space is refused. On Windows, so is a name that ends in a dot or a space. On Linux and macOS, so is a `..` right after a link. A file with such a name inside the workspace is refused too.

In every mode, only an `allow_once` option approves. Without one, the request is refused.

A turn that had a refusal and ends without text returns one sentence that names the refused request and the reason. A cancelled turn returns no refusal text.

## Consequences
- With `sandbox: false` in `accept-edits`, every command is refused, and that ends the turn (measured on 2026-12-22, same setup).
- Only the requests that `agy` sends are checked. It sends none for the user's temp folder.
- A sandboxed command can still read other files. Search patterns are not inspected.
- A link that is created or changed between the check and the use is not caught.
- A link inside the workspace that points to another network share is still looked up, which contacts the host.
- Some path forms that `agy` does not send are still to be closed (AGYSWM-214).
- The behaviour of `agy` on Linux and macOS was not measured.

## Verification & Links
- **Code / Contracts:** `scripts/workers/acp-client.mjs` (`isPathInsideCwd`, `collectPermissionPaths`, `evaluatePermissionDecision`, `selectPermissionOption`, `describeRefusedTurn`)
- **Tests:** `tests/workers-acp-client.test.mjs`
- **Real `agy`:** checked on 2026-12-22 at `bd14b2a`. A read outside was refused and the result named the file and the reason. An edit and a read inside the workspace went through without a request.
- **Tracker:** AGYSWM-207; follow-up AGYSWM-214
