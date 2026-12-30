---
id: ADR-080
title: "The Live Feed and the Diff of a Native Worker Come from Its Transcript"
status: accepted
date: 2026-12-30
superseded_by: null
issues: [AGYSWM-424]
scope: [scripts/workers/native-transcript.mjs, scripts/workers/native-swarm.mjs, scripts/workers/worktree.mjs, scripts/workers/constants.mjs, ui/workers-panel.html]
---

# ADR-080: The Live Feed and the Diff of a Native Worker Come from Its Transcript

## Context
For a native `/swarm` worker the panel showed only the posts of the board, and no change at all in the workspace mode `inherit`, the default. The host writes each step of a worker to `transcript_full.jsonl`, and a copy with long fields cut to `transcript.jsonl`.

## Decision
- **Feed.** The selected worker shows its text, thinking, tool calls and results together with its board posts, in order of time. Only the full file is read; without it the panel shows the board posts. The host cuts nothing in it (`truncated_fields` is only in the short one) and its arguments are plain values, so text that looks like JSON is kept as it is. Calls that repeat a post or only update the plan of the host are left out.
- **Pairing.** Calls have no id. The Nth call of step S has its result at step S+1+N. After a rewind the last line of a step counts, and a result written before its call does not.
- **Background.** A result that says `RUNNING` is shown as `background`. Its end comes later in a message of the host that names the task id; the call then gets a second result, `completed`, with that text, and a successful edit goes into the diff. Other messages of the host stay hidden.
- **Stopped worker.** Its calls without a result are shown as `cancelled`.
- **Only what is new is parsed.** The state of the last 8 files is kept. A read starts at the last whole line. It starts again when the file shrank, when the last bytes read are no longer there, or when the secrets changed. Above 16 MB only the last 16 MB are read, and the diff is marked as truncated. A file that grows past that is read again in the same way, and then after each further 4 MB, not at every poll. Without a new line the last result is used again.
- **Diff in `inherit`.** It is made of the successful `edit_file` and `write_file` calls. The folder is shared, so git cannot tell who changed what. A note says that changes made through the terminal are not in it. No line numbers are shown, because the transcript has none that stay true.
- **`A` or `M` in `inherit` is a judgement.** The host answers `Created file.` for every write, and nearly every write asks to overwrite. A file is `A` when a `write_file` that does not append is the first call that names its path, and the transcript was read from its start; else `M`. So a file that was overwritten without being read before shows as `A`.
- **Room in the snapshot.** When it is too large, the board messages, which the panel does not read, are cut before the events of the selected worker.
- **Diff in `share` and `branch`.** It starts at the merge base with the `HEAD` of the main checkout, so commits of the worker stay visible.
- **Secrets** are redacted in each value before it is cut or stored, and in the whole patch of git before its cut.

## Rejected
- `git diff` of the shared folder: it mixes the work of all workers and of the user.
- The short transcript, alone or when the full one is missing: it cuts edits, so the diff would have holes, and a cut can go through a secret. All 814 conversations on the development machine (495 of the app, 319 of the CLI) had the full one, without a cut field.
- A file watcher: the panel asks every 3 seconds anyway.

## Consequences
- The transcript is an internal format of the host. When it changes, the feed falls back to the board posts.
- A worker that edits through the terminal shows no such edits in `inherit`.
- Once the main checkout has merged the commits of a worker, they leave its diff.
