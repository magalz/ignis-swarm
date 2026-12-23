---
id: ADR-036
title: "What a DeepSeek Worker May Read, and Permissions That Cover One Request"
status: accepted
date: 2026-12-22
superseded_by: null
issues: [AGYSWM-207, AGYSWM-214]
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
- A path on another network share is refused before it is looked up, because on Windows a lookup contacts the host and offers it the user's credentials. This includes the long form `\\?\UNC\host\share`, where host and share are compared. A workspace on a share keeps its own files.
- A path that starts or ends with white space is refused. On Windows, so is a name that ends in a dot or a space. On Linux and macOS, so is a `..` right after a link. A file with such a name inside the workspace is refused too.
- A path with a control character (U+0000 to U+001F) is refused, because a URL parser drops some of them and would then read another path.
- On Linux and macOS, a `file:` URL with a `..` segment is refused, also inside the workspace: the URL parser removes the segment before a link in front of it can be seen.
- A relative path is checked from the workspace as it was given and from its real folder, and must be inside from both. They differ when the workspace is reached through a link.
- The kind of a request counts only when it is a string. Any other value is an unknown kind and is refused.

In every mode, only an `allow_once` option approves. Without one, the request is refused.

A value of the wrong type from `agy` never ends the broker: a token count that does not convert to a number is read as 0, and a text of an unknown form as empty. Content nested deeper than 100 levels is read as empty.

A turn that had a refusal and ends without text returns one sentence that names the refused request and the reason. A cancelled turn returns no refusal text.

## Consequences
- With `sandbox: false` in `accept-edits`, every command is refused, and that ends the turn (measured on 2026-12-22, same setup).
- Only the requests that `agy` sends are checked. It sends none for the user's temp folder.
- A sandboxed command can still read other files. Search patterns are not inspected.
- A link that is created or changed between the check and the use is not caught.
- A link inside the workspace that points to another network share is still looked up, which contacts the host.
- A workspace that is itself given in a rare device form of a share (`\\?\GLOBALROOT\...`, `\\?\Global\UNC\...`) can still lead to a lookup on another host. The request is refused after it.
- The behaviour of `agy` on Linux and macOS was not measured.

## Verification & Links
- **Code / Contracts:** `scripts/workers/acp-client.mjs` (`isPathInsideCwd`, `collectPermissionPaths`, `evaluatePermissionDecision`, `selectPermissionOption`, `describeRefusedTurn`)
- **Tests:** `tests/workers-acp-client.test.mjs`
- **Real `agy`:** checked on 2026-12-22 at `bd14b2a`. A read outside was refused and the result named the file and the reason. An edit and a read inside the workspace went through without a request.
- **Tracker:** AGYSWM-207, AGYSWM-214
