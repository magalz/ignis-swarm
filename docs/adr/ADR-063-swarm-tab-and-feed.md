---
id: ADR-063
title: "A Swarm Tab with the Posts of Every Worker"
status: accepted
date: 2026-12-25
superseded_by: null
issues: [AGYSWM-346, AGYSWM-347, AGYSWM-348, AGYSWM-349]
scope: [scripts/workers/swarm-feed.mjs, scripts/workers/board-aggregator.mjs, scripts/workers/native-swarm.mjs, scripts/workers/review-runs.mjs, scripts/workers/pool.mjs, scripts/workers/constants.mjs, scripts/workers/mcp-tools.mjs, scripts/workers/panel-html.mjs, ui/workers-panel.html, ui/bees.js, ui/swarm.js, ui/swarm.css, ui/swarm-graph.js, ui/swarm-graph.css]
---

# ADR-063: A Swarm Tab with the Posts of Every Worker

**Refines ADR-025 and ADR-061.**

## Context
- Antigravity has its own page for a swarm, with a board, the members and a graph. It shows only its own workers. Some users prefer that look, and want the plugin workers and the reviewers in it too.
- Plugin workers and reviewers do not write on the native board. The task of a plugin worker was not kept anywhere.
- The host gives a panel no call that opens the conversation of a worker.
- Measured on 34 real swarms: a board has at most 74 posts and 259 KB. The times on the board are local, without a zone, in steps of one second.

## Options Considered
1. **Write what plugin workers do on the native board (rejected):** ADR-025 keeps the files of the host read-only.
2. **A new tool for the posts (rejected):** the list of tools is fixed, and the snapshot already reads every source.
3. **Mix the sources in the panel (rejected):** the order, the recipients and the time zone would be worked out in a page that is harder to test.
4. **A feed in the snapshot, only when it is asked for (chosen).**

## Decision

### The feed
- `worker_ui_snapshot` and `worker_ui_action` take `posts: true`. `worker_board`, which a model calls, does not have it. Without it the snapshot is the same as before.
- With it the snapshot has a `feed`, `selected` is null and `swarm.boardMessages` is empty, so that no text is sent twice. The panel fills the board of its Workers tab from the native posts of the feed.
- `feed` is `{ posts, leftOut, memberIds }`. A post is `{ key, source, seq, from, to, toAll, at, kind, text }`:
  - `key`: unique, and the same in every snapshot. `source`: `native`, `deepseek` (plugin worker) or `reviewer`, the side the post belongs to. `seq`: the number on the native board, else null.
  - `from` and `to`: ids of board items. `native:coordinator` is also the sender of the tasks of plugin workers and reviews, even when there is no native swarm. `user` is the sender of a note from the panel, so no worker can have that id. A sender on the native board who is no member any more keeps its `native:<name>`.
  - `to`: who a native post mentions with `@name`, by the display name of a native member or the id of a plugin worker, without the sender. `toAll`: the post has `@all`. Both are read before the text is cut.
  - `at`: ISO time in UTC, or null. `kind`: `post`; `task`, `note`, `answer`, `error`, `cancelled`, `stopped` of a plugin worker; `review`, `step`, `verdict` of a reviewer.
- Posts are ordered by time; a post without a time stays after the one before it on its board; equal times keep the order of `seq`.
- A plugin worker keeps its last 40 posts. The text of a post is at most 16 KiB. When a snapshot is too large, the oldest posts go first and `leftOut` counts them.
- `swarm` gets `isCurrent` (it is the one shown without a choice), `startedAt` and `updatedAt`, in UTC.

### Who is in the feed
- Plugin workers and reviews do not know their swarm. With the current swarm, or without a swarm, all of them are shown. With an older swarm, only those that ran between its first and its last post.
- `feed.memberIds` has the ids that belong to what is shown.

### The tab
- The tab is made of `ui/swarm.js` (Board and Members), `ui/swarm-graph.js` (Graph), `ui/bees.js` and their styles. The drawings and the code are our own; nothing is taken from Antigravity.
- Native workers stay read-only. For one of them the panel offers a note to the chat that owns the panel: fixed words, the name of the worker, and the text that the user typed. Text of a worker is never put in it.
- Bees move only while they can be seen, and not when the system asks for less motion.

## Consequences
- **Positive:** One place shows the whole team, whatever program runs it, and can play back who asked what of whom.
- **Negative / Risks:** The posts of plugin workers live in the broker and end with it. The native files are not documented (ADR-025). While the tab is open, a poll carries the whole board.

## Verification & Links
- **Code / Contracts:** the files in `scope`.
- **Tests:** `tests/swarm-feed.test.mjs`, `tests/swarm-shell.test.mjs`, `tests/swarm-ui.test.mjs`, `tests/swarm-graph.test.mjs`
- **Tracker:** AGYSWM-346
