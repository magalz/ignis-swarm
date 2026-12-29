import test from "node:test";
import assert from "node:assert/strict";
import { buildPanelHtml } from "../scripts/workers/panel-html.mjs";
import { PANEL_PATH, bootPanelSandbox } from "./helpers/mock-dom.mjs";
import { makeSwarmSnapshot } from "./helpers/swarm-feed.mjs";

const flush = async () => {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
};

async function openPanel({ snapshot = makeSwarmSnapshot(), capabilities } = {}) {
  const panel = bootPanelSandbox({ html: buildPanelHtml({ htmlPath: PANEL_PATH, token: "t" }) });
  panel.completeHandshake(capabilities ? { capabilities } : {});
  await flush();
  const calls = (name) => panel.postedMessages.map((m) => m.msg).filter((m) => m.method === "tools/call" && m.params.name === name);
  const answer = async (message, structuredContent) => {
    panel.deliverFromHost({ jsonrpc: "2.0", id: message.id, result: { structuredContent } });
    await flush();
  };
  const openSwarm = async () => {
    for (const call of calls("worker_ui_snapshot")) await answer(call, makeSwarmSnapshot({ feed: undefined }));
    panel.byId.get("nav-swarm").click();
    await flush();
    await answer(calls("worker_ui_snapshot").at(-1), snapshot);
  };
  return { ...panel, calls, answer, openSwarm };
}

function nameWorker(panel, id) {
  panel.deliverFromHost({ jsonrpc: "2.0", method: "ui/notifications/tool-input", params: { arguments: { id } } });
}

const openCards = (panel) =>
  panel.byId
    .get("roster-list")
    .querySelectorAll(".worker-card")
    .filter((card) => card.querySelector(".worker-card-head")?.getAttribute("aria-expanded") === "true");

test("the Swarm tab shows its view, asks for the posts and keeps polling; the other tabs do not ask for them", async () => {
  const panel = await openPanel();
  const view = panel.byId.get("view-swarm");
  assert.equal(view.hidden, true);
  await panel.openSwarm();

  assert.equal(view.hidden, false);
  assert.equal(panel.byId.get("view-workers").hidden, true);
  assert.equal(panel.byId.get("nav-swarm").getAttribute("aria-selected"), "true");
  assert.equal(panel.byId.get("header-controls").hidden, false, "Refresh and Auto-poll serve this view too");
  assert.equal(panel.byId.get("status-area").hidden, false);
  assert.equal(panel.byId.get("telemetry-bar").hidden, true);
  assert.equal(panel.calls("worker_ui_snapshot").at(-1).params.arguments.posts, true);

  panel.tickIntervals();
  await flush();
  assert.equal(panel.calls("worker_ui_snapshot").at(-1).params.arguments.posts, true);

  await panel.answer(panel.calls("worker_ui_snapshot").at(-1), makeSwarmSnapshot());
  panel.byId.get("nav-workers").click();
  await flush();
  assert.equal(panel.calls("worker_ui_snapshot").at(-1).params.arguments.posts, undefined);
});

test("a snapshot with posts keeps the open worker of the Workers tab", async () => {
  const panel = await openPanel();
  const selected = { id: "helper", events: [{ seq: 1, ts: "2026-01-05T12:00:00.000Z", type: "message", data: { text: "kept answer" } }], diff: null };
  for (const call of panel.calls("worker_ui_snapshot")) await panel.answer(call, makeSwarmSnapshot({ feed: undefined, selectedId: "helper", selected }));
  nameWorker(panel, "helper");
  panel.deliverFromHost({
    jsonrpc: "2.0",
    method: "ui/notifications/tool-result",
    params: { structuredContent: makeSwarmSnapshot({ feed: undefined, selectedId: "helper", selected }) },
  });
  panel.byId.get("nav-swarm").click();
  await flush();
  await panel.answer(panel.calls("worker_ui_snapshot").at(-1), makeSwarmSnapshot({ selectedId: "helper" }));

  panel.byId.get("nav-workers").click();
  const [open, ...others] = openCards(panel);
  assert.deepEqual([open?.getAttribute("data-worker-id"), others.length], ["helper", 0]);
  assert.match(open.textContent, /kept answer/);
});

test("the open native worker of one swarm is not shown as the worker of another swarm", async () => {
  const panel = await openPanel();
  const selected = { id: "native:builder", events: [{ seq: 1, ts: "2026-01-05T12:00:00.000Z", type: "message", data: { text: "kept answer" } }], diff: null };
  const first = makeSwarmSnapshot({ feed: undefined, selectedId: "native:builder", selected });
  nameWorker(panel, "native:builder");
  panel.deliverFromHost({ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: { structuredContent: first } });
  assert.match(openCards(panel)[0]?.textContent ?? "", /kept answer/);
  panel.byId.get("nav-swarm").click();
  await flush();
  const other = makeSwarmSnapshot({ selectedId: "native:builder" });
  other.swarm = { ...other.swarm, id: "22222222-2222-4222-8222-222222222222" };
  await panel.answer(panel.calls("worker_ui_snapshot").at(-1), other);
  panel.byId.get("nav-workers").click();
  assert.equal(openCards(panel).length, 0);
  assert.doesNotMatch(panel.byId.get("roster-list").textContent, /kept answer/);
});

test("a change of tab asks for a snapshot also when Auto-poll is off", async () => {
  const panel = await openPanel();
  const poll = panel.byId.get("toggle-poll");
  poll.checked = false;
  poll.dispatchEvent({ type: "change" });
  for (const call of panel.calls("worker_ui_snapshot")) await panel.answer(call, makeSwarmSnapshot({ feed: undefined }));
  const before = panel.calls("worker_ui_snapshot").length;
  panel.byId.get("nav-swarm").click();
  await flush();
  assert.equal(panel.calls("worker_ui_snapshot").length, before + 1);
  assert.equal(panel.calls("worker_ui_snapshot").at(-1).params.arguments.posts, true);
  await panel.answer(panel.calls("worker_ui_snapshot").at(-1), makeSwarmSnapshot());

  panel.byId.get("nav-settings").click();
  await flush();
  assert.equal(panel.calls("worker_ui_snapshot").length, before + 1);
  panel.byId.get("nav-workers").click();
  await flush();
  assert.equal(panel.calls("worker_ui_snapshot").length, before + 2);
  assert.equal(panel.calls("worker_ui_snapshot").at(-1).params.arguments.posts, undefined);
});

test("a poll that was asked before an action does not undo what the action answered", async () => {
  const panel = await openPanel();
  await panel.openSwarm();
  const { IgnisPanel } = panel.window;
  panel.tickIntervals();
  await flush();
  const poll = panel.calls("worker_ui_snapshot").at(-1);
  const done = IgnisPanel.runAction("helper", "send", { message: "one more thing" });
  await flush();
  await panel.answer(panel.calls("worker_ui_action").at(-1), makeSwarmSnapshot({ generatedAt: "after the action" }));
  assert.equal(await done, true);
  await panel.answer(poll, makeSwarmSnapshot({ generatedAt: "before the action" }));
  assert.equal(IgnisPanel.snapshot().generatedAt, "after the action");
});

test("while the Swarm tab is open, a poll leaves the hidden Workers tab alone, and it is right when it is opened", async () => {
  const panel = await openPanel();
  panel.deliverFromHost({ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: { structuredContent: makeSwarmSnapshot({ feed: undefined }) } });
  await panel.openSwarm();
  const roster = panel.byId.get("roster-list");
  const before = [...roster.children];
  const text = roster.textContent;
  const next = makeSwarmSnapshot();
  next.workers = next.workers.filter((worker) => worker.id !== "native:checker");
  next.workers[0].taskSummary = "a new task";
  panel.tickIntervals();
  await flush();
  await panel.answer(panel.calls("worker_ui_snapshot").at(-1), next);
  assert.deepEqual([...roster.children], before);
  assert.equal(roster.textContent, text);
  panel.byId.get("nav-workers").click();
  assert.match(roster.textContent, /a new task/);
  assert.equal(roster.children.length, before.length - 1);
});

test("the panel gives its scripts the snapshot, now and after each change", async () => {
  const panel = await openPanel();
  await panel.openSwarm();
  const { IgnisPanel } = panel.window;
  assert.equal(IgnisPanel.snapshot().feed.posts.length, makeSwarmSnapshot().feed.posts.length);

  const seen = [];
  IgnisPanel.onSnapshot((next) => seen.push(next.generatedAt));
  panel.tickIntervals();
  await flush();
  await panel.answer(panel.calls("worker_ui_snapshot").at(-1), makeSwarmSnapshot({ generatedAt: "2026-01-05T13:00:00.000Z" }));
  assert.deepEqual(seen, ["2026-01-05T13:00:00.000Z"]);
});

test("an action of the Swarm tab names its worker, asks for the posts, and is refused where the worker does not allow it", async () => {
  const panel = await openPanel();
  await panel.openSwarm();
  const { IgnisPanel } = panel.window;
  const done = IgnisPanel.runAction("helper", "send", { message: "one more thing" });
  await flush();
  const call = panel.calls("worker_ui_action").at(-1);
  assert.deepEqual(
    { ...call.params.arguments },
    { action: "send", id: "helper", sourceFilter: "all", posts: true, message: "one more thing" },
  );
  await panel.answer(call, makeSwarmSnapshot());
  assert.equal(await done, true);

  assert.equal(await IgnisPanel.runAction("native:builder", "send", { message: "x" }), false);
  assert.equal(await IgnisPanel.runAction("no-such", "stop"), false);
  assert.equal(panel.calls("worker_ui_action").length, 1);
});

test("a note for a native worker goes to the chat with fixed words around the text of the user", async () => {
  const panel = await openPanel({ capabilities: { message: true, serverTools: true } });
  await panel.openSwarm();
  const { IgnisPanel } = panel.window;
  assert.equal(IgnisPanel.canMessageChat(), true);
  const sent = IgnisPanel.messageChat("native:builder", "  please add a test  ");
  await flush();
  const message = panel.postedMessages.map((m) => m.msg).filter((m) => m.method === "ui/message").at(-1);
  assert.deepEqual(message.params.content, [
    { type: "text", text: "[ignis-swarm note from the user]\nworker: builder\nPass this note to the worker on the swarm board:\nplease add a test" },
  ]);
  panel.deliverFromHost({ jsonrpc: "2.0", id: message.id, result: {} });
  assert.equal(await sent, true);

  assert.equal(await IgnisPanel.messageChat("native:builder", "   "), false);
  assert.equal(await IgnisPanel.messageChat("helper", "text"), false, "a plugin worker takes the note itself");
});

test("without the right to write to the chat no note is sent", async () => {
  const panel = await openPanel({ capabilities: { serverTools: true } });
  await panel.openSwarm();
  assert.equal(panel.window.IgnisPanel.canMessageChat(), false);
  assert.equal(await panel.window.IgnisPanel.messageChat("native:builder", "text"), false);
  assert.equal(panel.postedMessages.some((m) => m.msg.method === "ui/message"), false);
});

test("another swarm can be chosen from a script", async () => {
  const panel = await openPanel();
  await panel.openSwarm();
  panel.window.IgnisPanel.setSwarm("22222222-2222-4222-8222-222222222222");
  await flush();
  assert.equal(panel.calls("worker_ui_snapshot").at(-1).params.arguments.swarmId, "22222222-2222-4222-8222-222222222222");
});

test("the svg of the graph is in the page, so no script needs the address of its namespace", () => {
  const html = buildPanelHtml({ htmlPath: PANEL_PATH, token: "t" });
  assert.ok(/<svg[^>]*\bid="swarm-graph-svg"/.test(html), "the page has the svg");
  assert.equal(/https?:\/\//.test(html), false);
});
