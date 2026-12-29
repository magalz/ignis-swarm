---
id: ADR-071
title: "A Worker Opens Inside Its Own Card"
status: accepted
date: 2026-12-29
superseded_by: null
issues: [AGYSWM-396, AGYSWM-397]
scope: [ui/workers-panel.html, ui/swarm.js, ui/swarm.css, tests/workers-ui.test.mjs, tests/swarm-ui.test.mjs]
---

# ADR-071: A Worker Opens Inside Its Own Card

**Refines ADR-063 (Swarm tab and feed): the Workers tab has no board of the swarm any more.**

## Context
- The Workers tab had the whole list of workers and one shared details area below it. With many workers the area was out of view, so a click on a card seemed to do nothing.
- Every poll (each 3 s) built all cards and all rows again. The focus, the scroll position and a text selection were lost.
- The feed showed each event as a box with a number and the name of its type. The words of a worker were hard to read.
- The messages of the swarm were on two tabs. The goal and the threads of the plan were only in the shared area.

## Options Considered
1. **Details beside the list (rejected):** the panel usually lives in a side pane about 400 px wide. There is no room for two columns.
2. **Keep the area below the list and scroll to it on a click (rejected):** the user loses the place in the list with each click.
3. **The card opens in place (chosen).**

## Decision
- **Cards:** the header of a card is a button, and its details are a region beside the button. One card is open at a time. The clicked header keeps its place on the screen when the open card fits between the top bars and the bottom bar: the page scrolls by the distance that the card moved. When the card does not fit, the page scrolls just enough to show it whole, but the header never goes under the top bars. A card that a tool call opens comes into view in the same way, once. A poll never scrolls the page. The open area has one height from the start and its own scroll, so a feed that grows does not push its end behind the bottom bar.
- **Open and selected are two states.** The selected worker is the target of the bottom bar, which names it. No card is open at the start. A card opens by itself only when the arguments of the tool call (`ui/notifications/tool-input`) name a worker with `id` or `selectedId`, also on a later call. The `selectedId` of a snapshot does not count, because the broker fills it in when nobody asked for a worker.
- **Closing:** a card closes with a second click, when the filter hides it, when its worker is gone, and, for a native worker, when another swarm is shown.
- **Polls change only what differs:** there is one node per worker id and one node per row of the feed, and nodes that stay are not moved. `ui/swarm.js` uses the same helpers through `IgnisPanel.dom`.
- **Feed:** words are running text. An action is one quiet line that opens its details. A failure has a colour and a word. Another sender has a label. Thoughts are muted, and the first of a run has the label "Thinking". The line of a file tool names the file once: a path at the end of its title is left out. The newest line is at the end. The feed follows it until the user scrolls up. A round button, or a scroll to the end, starts it again, as on the Board (ADR-063).
- **Events:** the panel reads only the shapes that the broker sends. An event it does not know shows its data in the line, so a new kind of event is never hidden.
- **Plan of the swarm:** it is a closed part above the posts on the Swarm tab, and it is not there when the swarm has no plan.
- **Removed working folder:** a diff with `worktreeRemoved: true` is the last one that the broker kept. A line says so, and the names of its files are text, because there is nothing to open.

## Consequences
- The place in the list, the open tab, the focus and a selection survive a poll.
- When a long card above closes and the page is already near its top, the page cannot scroll far enough, and the clicked header moves up.
- The clicked header moves up when its card was too low on the screen to show its details.
- A card with a short feed has empty space below it.
- In a window too low for the smallest open area (240 px), the end of the card stays behind the bottom bar until the user scrolls.
- The panel no longer reads `swarm.boardMessages`. The broker still sends it.
