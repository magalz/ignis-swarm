---
id: ADR-071
title: "A Worker Opens Inside Its Own Card"
status: accepted
date: 2026-12-29
superseded_by: null
issues: [AGYSWM-396, AGYSWM-397]
scope: [scripts/workers/mcp-tools.mjs, ui/workers-panel.html, ui/swarm.js, ui/swarm.css, tests/workers-ui.test.mjs, tests/workers-pool.test.mjs, tests/swarm-ui.test.mjs]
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
- **Cards:** the header of a card is a button, and its details are a region beside the button. One card is open at a time. The clicked header keeps its place on the screen when the open card fits between the top bars and the bottom bar: the page scrolls by the distance that the card moved. When the card does not fit, the page scrolls just enough to show it whole, but the header never goes under the top bars. A card that a tool call opens comes into view in the same way, once. After that, the page scrolls by itself only to keep whole an open card that was whole: when a render changes the height of the cards above it or of its header, or when a bar or the window changes, the page moves just enough. A card that the user scrolled partly away stays where it is. The open area has its own scroll and one height, which does not depend on its content. The panel measures the top bars, the bottom bar and the header of the card, and gives the area the room that is left: at least 240 px, and at most 520 px or 60% of the window. It measures again when one of them or the window changes its height, because the bars wrap in a narrow panel.
- **Open and selected are two states.** The selected worker is the target of the bottom bar, which names it. No card is open at the start. A card opens by itself only with the result of a call of `worker_board` or `worker_spawn` that asked for its worker. The answer says so itself: its `structuredContent` has `asked`, with the `id`, `sourceFilter` and `swarmId` that the caller sent, or null for each. The `selectedId` of a snapshot does not count, because the broker fills it in when nobody asked for a worker. The panel does not read the arguments of a call (`ui/notifications/tool-input`), because no message says which result belongs to which arguments. So a refused or lost call changes nothing, and of several results the last one that asked for a worker wins. A result without a valid `asked` opens nothing. When a result is older than the view (`generatedAt`), the panel uses only its `asked`, on the workers that it shows now, and asks for a fresh view. The swarm of a call counts only when the answer shows that swarm. The bar keeps its target while that worker is in the list, also when a call names no worker or only a filter. A target that is no longer in the list is replaced by the first worker. A native target is not kept when another swarm is shown, because its id can be another worker there. When the filter hides the named worker, the filter goes back to All.
- **A call of the agent does not take the panel away from the user.** When the user opened the card that is open now, or the note box holds text, the call changes neither the open card, the target of the bar, the filter nor the swarm. A new worker only appears in the list. A result that does not hold the target of the bar, or that shows another swarm, is not shown: the panel asks for its own view.
- **A note never changes its worker by itself.** When the target leaves the list while the note box holds text, the bar has no target: it says "No worker selected", Send, Cancel and Stop are off, and the text stays. The user picks a worker, or empties the box, and then the bar goes to the first worker. While the box holds text it can be edited, also when the target takes no notes; Send is off then.
- **The bar and its buttons always have the same worker.** The tooltip has the id. The label has it too when another entry has the same name.
- **Closing:** a card closes with a second click, when the filter hides it, when its worker is gone, and, for a native worker, when another swarm is shown.
- **Polls change only what differs:** there is one node per worker id and one node per row of the feed, and nodes that stay are not moved. `ui/swarm.js` uses the same helpers through `IgnisPanel.dom`.
- **Feed:** words are running text. An action is one quiet line that opens its details. A failure has a colour and a word. Another sender has a label. Thoughts are muted, with a contrast of at least 4.5:1 in both themes, and the first of a run has the label "Thinking". The line of a file tool names the file once: a path at the end of its title is left out. The newest line is at the end. The feed follows it until the user scrolls up. A round button, or a scroll to the end, starts it again, as on the Board (ADR-063).
- **Events:** the panel reads only the shapes that the broker sends. An event it does not know shows its data in the line, so a new kind of event is never hidden.
- **Plan of the swarm:** it is a closed part above the posts on the Swarm tab, and it is not there when the swarm has no plan.
- **Removed working folder:** a diff with `worktreeRemoved: true` is the last one that the broker kept. A line says so, and the names of its files are text, because there is nothing to open.

## Consequences
- The place in the list, the open tab, the focus and a selection survive a poll.
- When a long card above closes and the page is already near its top, the page cannot scroll far enough, and the clicked header moves up.
- The clicked header moves up when its card was too low on the screen to show its details.
- A card with a short feed has empty space below it.
- When less than 240 px are left between the bars and the header of the card, the end of the card stays behind the bottom bar until the user scrolls.
- The panel no longer reads `swarm.boardMessages`. The broker still sends it.
