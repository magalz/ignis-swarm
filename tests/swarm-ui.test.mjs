import test from "node:test";
import assert from "node:assert/strict";
import { buildPanelHtml } from "../scripts/workers/panel-html.mjs";
import { PANEL_PATH, bootPanelSandbox } from "./helpers/mock-dom.mjs";
import { OLDER_SWARM_ID, makeLargeSnapshot, makeSwarmSnapshot, nativeWorker, pluginWorker, post, reviewerWorker } from "./helpers/swarm-feed.mjs";

const POLL_MS = 3000;
const html = buildPanelHtml({ htmlPath: PANEL_PATH, token: "t" });

const flush = async () => {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
};

const localTime = (iso) => {
  const date = new Date(iso);
  return [date.getHours(), date.getMinutes()].map((part) => String(part).padStart(2, "0")).join(":");
};

function withPosts(added, changes = {}) {
  const base = makeSwarmSnapshot();
  return { ...base, feed: { ...base.feed, posts: [...base.feed.posts, ...added] }, ...changes };
}

function withWorkers(workers, changes = {}) {
  const base = makeSwarmSnapshot();
  return { ...base, workers, feed: { ...base.feed, posts: [], memberIds: workers.map((w) => w.id) }, ...changes };
}

const later = (n) => post(`later-${n}`, "native:builder", ["native:coordinator"], `later text ${n}`, { seq: 10 + n, at: `2026-01-05T13:0${n}:00.000Z` });

async function openSwarm({ snapshot = makeSwarmSnapshot(), capabilities, globals, prepare } = {}) {
  const panel = bootPanelSandbox({ html, globals });
  prepare?.(panel);
  panel.completeHandshake(capabilities ? { capabilities } : {});
  await flush();
  const calls = (name) => panel.postedMessages.map((m) => m.msg).filter((m) => m.method === "tools/call" && m.params.name === name);
  const answer = async (message, structuredContent) => {
    panel.deliverFromHost({ jsonrpc: "2.0", id: message.id, result: { structuredContent } });
    await flush();
  };
  const poll = async (next) => {
    panel.tickIntervals();
    await flush();
    await answer(calls("worker_ui_snapshot").at(-1), next);
  };
  const show = async (next) => {
    panel.byId.get("nav-swarm").click();
    await flush();
    await answer(calls("worker_ui_snapshot").at(-1), next);
  };
  for (const call of calls("worker_ui_snapshot")) await answer(call, makeSwarmSnapshot({ feed: undefined }));
  const $ = (id) => panel.byId.get(id);
  const board = $("swarm-pane-board");
  const members = $("swarm-pane-members");
  if (snapshot) await show(snapshot);
  return {
    ...panel,
    $,
    calls,
    answer,
    poll,
    show,
    board,
    members,
    list: () => part(board, ".swarm-list"),
    rows: () => board.querySelectorAll(".swarm-post"),
    shownRows: () => board.querySelectorAll(".swarm-post").filter((row) => !row.hidden),
    openMember: (name) => {
      $("swarm-tab-members").click();
      memberRow(members, name).click();
    },
    beeTimers: () => [...panel.intervals.values()].filter((entry) => entry.ms !== POLL_MS).length,
  };
}

const textOf = (node, selector) => node.querySelector(selector)?.textContent ?? null;
const found = (node, what) => {
  assert.ok(node, `${what} is in the page`);
  return node;
};
const part = (root, selector) => found(root.querySelector(selector), selector);
const memberRow = (root, name) => found(root.querySelectorAll(".swarm-member").find((row) => textOf(row, ".swarm-name") === name), name);
const buttonOf = (root, text) => found(root.querySelectorAll("button").find((node) => node.textContent === text), text);
const isShown = (node) => Boolean(node) && !node.hidden && (!node.parentNode || isShown(node.parentNode));

function type(input, value, event = "input") {
  input.value = value;
  input.dispatchEvent({ type: event });
}

function scrollTo(list, top) {
  list.scrollTop = top;
  list.dispatchEvent({ type: "scroll" });
}

function groupsOf(members) {
  return Object.fromEntries(
    members
      .querySelectorAll(".swarm-group")
      .filter((group) => !group.hidden)
      .map((group) => [textOf(group, ".swarm-group-title"), group.querySelectorAll(".swarm-member").map((row) => textOf(row, ".swarm-name"))]),
  );
}

test("board rows show author, recipients, number, time, mark and text for every source", async () => {
  const panel = await openSwarm();
  const rows = panel.rows();
  const { posts } = makeSwarmSnapshot().feed;
  assert.equal(rows.length, posts.length);
  const shown = rows.map((row) => [".swarm-from", ".swarm-to", ".swarm-mark", ".swarm-when", ".swarm-text"].map((selector) => textOf(row, selector)));

  assert.deepEqual(shown[0], ["@coordinator", "→ @builder @checker", null, `#1 · ${localTime(posts[0].at)}`, posts[0].text]);
  assert.deepEqual(shown[1], ["@coordinator", "→ @helper", "Plugin · task", localTime(posts[1].at), posts[1].text]);
  assert.equal(shown[3][1], "→ @all");
  assert.deepEqual(shown[6].slice(0, 3), ["@coordinator", "→ @Blind Reviewer", "Reviewer · review"]);
  assert.deepEqual(shown[7], ["You", "→ @helper", "Plugin · note", localTime(posts[7].at), posts[7].text]);
  assert.equal(rows[0].querySelector(".swarm-when").title, new Date(posts[0].at).toLocaleString());
  assert.ok(rows.every((row) => part(row, "canvas")), "each row has a bee");
});

test("a post without a time shows only its number, and markup in a text stays text", async () => {
  const markup = "<img src=x onerror=alert(1)><b>bold</b>";
  const panel = await openSwarm({ snapshot: withPosts([post("m1", "native:builder", [], markup, { seq: 5, at: null })]) });
  const row = found(panel.rows().at(-1), "a row");
  assert.equal(textOf(row, ".swarm-when"), "#5");
  assert.equal(textOf(row, ".swarm-to"), null);
  assert.equal(textOf(row, ".swarm-text"), markup);
  assert.equal(row.querySelectorAll("img").length + row.querySelectorAll("b").length, 0);
});

test("a rich text has code, bold, lists, fences and the names of members as nodes, and nothing else", async () => {
  const panel = await openSwarm();
  const { richText } = panel.window.IgnisSwarm.parts;
  const names = new Map([["builder", "native:builder"], ["all", null]]);
  const render = (text) => {
    const node = panel.document.createElement("div");
    richText(node, text, names);
    return node;
  };
  const partsOf = (node, tag) => node.querySelectorAll(tag).map((part) => part.textContent);

  const line = render("@builder ran `npm **test**` and **all `12` pass**, @nobody a@builder.example @builder.");
  assert.deepEqual(partsOf(line, "code"), ["npm **test**", "12"]);
  assert.deepEqual(partsOf(line, "strong"), ["all 12 pass"]);
  assert.deepEqual(partsOf(line, ".swarm-mention"), ["@builder", "@builder"]);
  assert.equal(line.textContent, "@builder ran npm **test** and all 12 pass, @nobody a@builder.example @builder.");
  assert.deepEqual(partsOf(render("@builder-2 @builder.example @builder: @builder:go @builder-"), ".swarm-mention"), ["@builder", "@builder", "@builder"]);

  const list = render("Done:\n- one\n- `two`\n\n3. three\nafter");
  assert.deepEqual(partsOf(list, "li"), ["one", "two", "three"]);
  assert.equal(part(list, "ol").querySelector("li").value, 3);
  assert.equal(list.textContent, "Done:onetwothreeafter");

  const fence = render("see\n```js\n- a **b** @builder\n```\nend");
  assert.deepEqual(partsOf(fence, "pre"), ["- a **b** @builder"]);
  assert.equal(fence.querySelectorAll("li").length + fence.querySelectorAll("strong").length, 0);

  assert.equal(render("[`a.js`](file:///C:/work/a.js) is **ready**").textContent, "a.js is ready");
  assert.equal(render("** not bold ** and ` alone and **open").textContent, "** not bold ** and ` alone and **open");
  assert.equal(render("").textContent, "");
});

test("a very long line of marks is shown without a delay", async () => {
  const panel = await openSwarm();
  const started = performance.now();
  for (const mark of ["`", "**", "**a", "@", "[", "- "]) {
    panel.window.IgnisSwarm.parts.richText(panel.document.createElement("div"), mark.repeat(8000), new Map());
  }
  assert.ok(performance.now() - started < 2000);
});

test("a long text is cut, and a button opens and closes it", async () => {
  const panel = await openSwarm({ snapshot: withPosts([post("long", "native:builder", [], "word ".repeat(200), { seq: 5 })]) });
  const row = found(panel.rows().at(-1), "a row");
  assert.equal(panel.rows()[0].querySelector(".swarm-more"), null, "a short text has no button");
  const more = part(row, ".swarm-more");
  assert.equal(more.tagName, "BUTTON");
  assert.deepEqual([more.textContent, more.getAttribute("aria-expanded")], ["Show more", "false"]);
  assert.equal(part(row, ".swarm-text").classList.contains("is-cut"), true);
  more.click();
  assert.deepEqual([more.textContent, more.getAttribute("aria-expanded")], ["Show less", "true"]);

  await panel.poll(withPosts([post("long", "native:builder", [], "word ".repeat(200), { seq: 5 }), later(1)]));
  assert.equal(part(row, ".swarm-text").classList.contains("is-cut"), false, "it stays open over a poll");
  more.click();
  assert.equal(part(row, ".swarm-text").classList.contains("is-cut"), true);
});

test("the search and the filters hold over the next snapshot, and rows with the same key are the same nodes", async () => {
  const panel = await openSwarm();
  const before = panel.rows();
  const search = part(panel.board, ".swarm-search");
  search.focus();
  type(search, "PARSER");
  assert.deepEqual(panel.shownRows().map((row) => row.dataset.key), ["n1", "n2", "n4"]);

  await panel.poll(withPosts([later(1), post("later-2", "native:builder", [], "the parser again", { seq: 12 })]));
  assert.deepEqual(panel.shownRows().map((row) => row.dataset.key), ["n1", "n2", "n4", "later-2"]);
  assert.deepEqual(panel.rows().slice(0, before.length), before);
  assert.equal(search.value, "PARSER");
  assert.equal(panel.document.activeElement, search);

  type(search, "");
  const [author, source] = panel.board.querySelectorAll("select");
  type(source, "reviewer", "change");
  assert.deepEqual(panel.shownRows().map((row) => row.dataset.key), ["r:blind-review-abc-1234:start"]);
  type(source, "deepseek", "change");
  type(author, "user", "change");
  assert.deepEqual(panel.shownRows().map((row) => row.dataset.key), ["p:helper:3"]);
  await panel.poll(makeSwarmSnapshot());
  assert.deepEqual([author.value, source.value], ["user", "deepseek"]);
  assert.deepEqual(panel.shownRows().map((row) => row.dataset.key), ["p:helper:3"]);

  type(search, "no such text");
  const empty = part(panel.board, ".swarm-empty");
  assert.deepEqual([isShown(empty), empty.textContent], [true, "No posts match."]);
});

test("the board says how many posts are left out, and what it shows when there is none", async () => {
  const panel = await openSwarm({ snapshot: null });
  const empty = part(panel.board, ".swarm-empty");
  assert.deepEqual([isShown(empty), empty.textContent], [true, "The posts of the swarm are on their way."]);

  const base = makeSwarmSnapshot();
  await panel.show({ ...base, feed: { ...base.feed, posts: [] } });
  assert.deepEqual([isShown(empty), empty.textContent], [true, "No posts yet."]);
  const leftOut = part(panel.board, ".swarm-left-out");
  assert.equal(leftOut.hidden, true);

  await panel.poll({ ...base, feed: { ...base.feed, posts: base.feed.posts.slice(3), leftOut: 3 } });
  assert.equal(empty.hidden, true);
  assert.deepEqual([leftOut.hidden, leftOut.textContent], [false, "3 earlier posts are not shown."]);
  await panel.poll({ ...base, feed: { ...base.feed, leftOut: 1 } });
  assert.equal(leftOut.textContent, "1 earlier post is not shown.");
});

test("Follow keeps the newest post in view; scrolling up ends it and counts the new posts", async () => {
  const panel = await openSwarm();
  const list = panel.list();
  const follow = buttonOf(panel.board, "Follow");
  const jump = part(panel.board, ".swarm-jump");
  Object.assign(list, { scrollHeight: 1000, clientHeight: 300 });
  assert.equal(follow.getAttribute("aria-pressed"), "true");
  await panel.poll(withPosts([later(1)]));
  assert.equal(list.scrollTop, 1000);
  assert.equal(jump.hidden, true);

  scrollTo(list, 700);
  scrollTo(list, 200);
  assert.equal(follow.getAttribute("aria-pressed"), "false");
  await panel.poll(withPosts([later(1), later(2)]));
  assert.deepEqual([jump.hidden, jump.textContent, list.scrollTop], [false, "1 new post", 200]);
  await panel.poll(withPosts([later(1), later(2), later(3)]));
  assert.equal(jump.textContent, "2 new posts");
  await panel.poll(withPosts([later(1), later(2), later(3)]));
  assert.deepEqual([jump.textContent, list.scrollTop, follow.getAttribute("aria-pressed")], ["2 new posts", 200, "false"]);

  jump.click();
  assert.deepEqual([jump.hidden, list.scrollTop, follow.getAttribute("aria-pressed")], [true, 1000, "true"]);
  follow.click();
  assert.equal(follow.getAttribute("aria-pressed"), "false");
  scrollTo(list, 100);
  scrollTo(list, 700);
  assert.equal(follow.getAttribute("aria-pressed"), "true", "the end of the list is where Follow is");
});

test("a list that gets shorter does not change Follow", async () => {
  const panel = await openSwarm();
  const list = panel.list();
  Object.assign(list, { scrollHeight: 1000, clientHeight: 300 });
  scrollTo(list, 700);
  scrollTo(list, 200);
  list.scrollHeight = 300;
  scrollTo(list, 0);
  assert.equal(buttonOf(panel.board, "Follow").getAttribute("aria-pressed"), "false");
});

test("a line stands before the first post that came since the user looked last", async () => {
  const panel = await openSwarm();
  const lineBefore = () => {
    const nodes = panel.list().children.filter((node) => !node.hidden);
    const at = nodes.findIndex((node) => node.classList.contains("swarm-new"));
    return at === -1 ? null : nodes[at + 1].dataset.key;
  };
  await panel.poll(withPosts([later(1)]));
  assert.equal(lineBefore(), null, "the user was looking");

  panel.$("swarm-tab-members").click();
  await panel.poll(withPosts([later(1), later(2)]));
  await panel.poll(withPosts([later(1), later(2), later(3)]));
  panel.$("swarm-tab-board").click();
  assert.equal(lineBefore(), "later-2");
  await panel.poll(withPosts([later(1), later(2), later(3), later(4)]));
  assert.equal(lineBefore(), "later-2", "it stays while the user reads");
  panel.$("swarm-tab-members").click();
  panel.$("swarm-tab-board").click();
  assert.equal(lineBefore(), null, "it is gone after the user has read and left");

  panel.$("nav-workers").click();
  await flush();
  await panel.answer(panel.calls("worker_ui_snapshot").at(-1), makeSwarmSnapshot({ feed: undefined }));
  await panel.show(withPosts([later(1), later(2), later(3), later(4), later(5)]));
  assert.equal(lineBefore(), "later-5", "posts that came while another view was open");

  panel.document.hidden = true;
  panel.document.dispatchEvent({ type: "visibilitychange" });
  panel.document.hidden = false;
  panel.document.dispatchEvent({ type: "visibilitychange" });
  await flush();
  await panel.answer(panel.calls("worker_ui_snapshot").at(-1), withPosts([later(5), later(6)]));
  assert.equal(lineBefore(), "later-6", "posts that came while the page was hidden");

  panel.tickIntervals();
  await flush();
  const call = panel.calls("worker_ui_snapshot").at(-1);
  panel.document.hidden = true;
  panel.document.dispatchEvent({ type: "visibilitychange" });
  await panel.answer(call, withPosts([later(6), later(7)]));
  panel.document.hidden = false;
  panel.document.dispatchEvent({ type: "visibilitychange" });
  assert.equal(part(panel.board, ".swarm-jump").hidden, true, "Follow is on, so there is nothing to jump to");
  assert.equal(panel.list().scrollTop, panel.list().scrollHeight);
});

test("the head shows the title, the swarms to choose from, the counts, and Live while someone works", async () => {
  const panel = await openSwarm();
  assert.equal(panel.$("swarm-title").textContent, "Swarm", "the select shows the title");
  assert.equal(panel.$("swarm-live").hidden, false);
  assert.deepEqual(["board", "members"].map((tab) => panel.$("swarm-tab-" + tab).textContent), ["Board 8", "Members 5"]);

  const picker = panel.$("swarm-picker");
  assert.equal(picker.hidden, false);
  assert.deepEqual(picker.options.map((option) => option.textContent), ["Parser and docs", "Older work"]);
  const options = picker.options;
  await panel.poll(makeSwarmSnapshot());
  assert.deepEqual(picker.options, options, "the open select is left alone");
  type(picker, OLDER_SWARM_ID, "change");
  await flush();
  assert.equal(panel.calls("worker_ui_snapshot").at(-1).params.arguments.swarmId, OLDER_SWARM_ID);

  const quiet = withWorkers([nativeWorker("coordinator", { state: "stopped" })], { swarm: null });
  await panel.answer(panel.calls("worker_ui_snapshot").at(-1), quiet);
  assert.deepEqual([picker.hidden, panel.$("swarm-live").hidden, panel.$("swarm-title").textContent], [true, true, "Swarm"]);

  const { swarm } = makeSwarmSnapshot();
  await panel.poll(makeSwarmSnapshot({ swarm: { ...swarm, availableSwarms: swarm.availableSwarms.slice(0, 1) } }));
  assert.deepEqual([picker.hidden, panel.$("swarm-title").textContent], [true, "Parser and docs"]);
});

test("the tabs move with the arrow keys", async () => {
  const panel = await openSwarm();
  const tabs = ["board", "members", "graph"].map((name) => panel.$("swarm-tab-" + name));
  const press = (key) => panel.document.activeElement.dispatchEvent({ type: "keydown", key });
  const state = () => tabs.map((tab) => [tab.getAttribute("aria-selected"), tab.getAttribute("tabindex")].join(" "));
  tabs[0].focus();
  press("ArrowRight");
  assert.deepEqual(state(), ["false -1", "true 0", "false -1"]);
  assert.equal(panel.document.activeElement, tabs[1]);
  assert.deepEqual([panel.board.hidden, panel.members.hidden], [true, false]);
  press("End");
  assert.equal(panel.document.activeElement, tabs[2]);
  press("ArrowRight");
  assert.equal(panel.document.activeElement, tabs[0]);
  press("ArrowLeft");
  press("Home");
  assert.deepEqual(state(), ["true 0", "false -1", "false -1"]);
});

test("members are in their groups with counts, also those without a worker", async () => {
  const base = makeSwarmSnapshot();
  const snapshot = {
    ...base,
    workers: base.workers.filter((w) => w.id !== "native:coordinator"),
    feed: { ...base.feed, memberIds: [...base.feed.memberIds, "native:gone"] },
  };
  const panel = await openSwarm({ snapshot });
  assert.deepEqual(groupsOf(panel.members), {
    "Coordinator 1": ["coordinator"],
    "Active 2": ["builder", "Blind Reviewer"],
    "Standing by 2": ["helper", "gone"],
    "Finished 1": ["checker"],
  });
  assert.equal(panel.$("swarm-tab-members").textContent, "Members 6", "the user is no member of the list");
  const row = memberRow(panel.members, "builder");
  assert.equal(row.tagName, "BUTTON");
  assert.deepEqual(
    [".swarm-state", ".swarm-model", ".swarm-work", ".swarm-last"].map((selector) => textOf(row, selector)),
    ["Working", "Native · gemini-4-neon-high", "Write the parser", localTime("2026-01-05T12:03:00.000Z")],
  );
  const helper = memberRow(panel.members, "helper");
  assert.equal(textOf(helper, ".swarm-model"), "Command Code · deepseek/deepseek-v4.1-flash");
  assert.equal(textOf(helper, ".swarm-work"), "helper-task-text: write the docs");
});

async function workOfTask(text, worker = {}) {
  const workers = [nativeWorker("coordinator"), nativeWorker("builder", worker)];
  const base = withWorkers(workers);
  const task = post("t1", "native:coordinator", ["native:builder"], text, { kind: "task" });
  const panel = await openSwarm({ snapshot: { ...base, feed: { ...base.feed, posts: [task] } } });
  return textOf(memberRow(panel.members, "builder"), ".swarm-work");
}

test("the work of a member without a summary and a title is the text of its task, without the marks of Markdown", async () => {
  assert.equal(await workOfTask("Fix `parser.mjs` and **test it**"), "Fix parser.mjs and test it");
  const text = "## Fix **the** `parser`\n> as said\n```js\nconst a = 1;\n```\n- item *one* and _two_ snake_case_name";
  assert.equal(await workOfTask(text), "Fix the parser as said const a = 1; item *one* and _two_ snake_case_name");
  assert.equal(await workOfTask("> - quoted item\n> ## quoted title"), "quoted item quoted title");
  assert.equal(await workOfTask("`x` ".repeat(200)), "x ".repeat(80).trim(), "the cut counts the visible text");
});

test("a task summary and the title of a thread are shown as they are", async () => {
  assert.equal(await workOfTask("the task", { taskSummary: "Fix **the** `parser`" }), "Fix **the** `parser`");
  assert.equal(await workOfTask("the task", { threadTitle: "# Parser" }), "# Parser");
});

for (const [label, text, shown] of [
  ["names with underscores", "Fix `__init__.py`, **now**, in __main__.py and my_file_name", "Fix __init__.py, now, in __main__.py and my_file_name"],
  ["a glob in code", "Fix `src/**/*.js`, then `lib/**`", "Fix src/**/*.js, then lib/**"],
  ["two globs in one line", "Fix src/**/*.js and lib/**/*.js", "Fix src/**/*.js and lib/**/*.js"],
  ["globs of file types", "Fix *.ts and *.js", "Fix *.ts and *.js"],
  ["a deep glob before the glob of a folder", "Fix **/*.js, lib/** and docs/*", "Fix **/*.js, lib/** and docs/*"],
  ["bold names of a file and of a folder", "Fix **.env** in **src/**", "Fix .env in src/"],
  ["an index before a call", "Fix arr[i](x) call and [docs](https://example.test)", "Fix arr[i](x) call and [docs](https://example.test)"],
]) {
  test("the work of a member keeps its names whole: " + label, async () => {
    assert.equal(await workOfTask(text), shown);
  });
}

test("the marks of a very long task are read without a delay", async () => {
  const started = performance.now();
  for (const mark of ["[", "**a", "`", "# ", "> "]) await workOfTask(mark.repeat(100_000));
  assert.ok(performance.now() - started < 2_000);
});

test("every state has its group and its bee", async () => {
  const panel = await openSwarm();
  const expected = {
    working: "active working", starting: "active working", running: "active working",
    waiting: "standby waiting", unheard: "standby waiting",
    passed: "done done", stopped: "done done", handoff: "done done", cancelled: "done done",
    error: "done issue", blocked: "done issue", issues: "done issue",
  };
  const workers = Object.keys(expected).map((state) => pluginWorker(`w-${state}`, { state }));
  const view = panel.window.IgnisSwarm.parts.makeView(withWorkers(workers));
  assert.deepEqual(Object.fromEntries(view.members.map((m) => [m.id.slice(2), `${m.group} ${m.beeState}`])), expected);
});

test("Finished is closed when it is long, stays as the user left it, and a long list can be searched", async () => {
  const stopped = Array.from({ length: 7 }, (_, i) => nativeWorker(`old-${i}`, { state: "stopped" }));
  const workers = [nativeWorker("coordinator"), nativeWorker("builder"), ...stopped];
  const panel = await openSwarm({ snapshot: withWorkers(workers) });
  panel.$("swarm-tab-members").click();
  const toggle = buttonOf(panel.members, "Finished 7");
  assert.equal(toggle.getAttribute("aria-expanded"), "false");
  assert.equal(isShown(memberRow(panel.members, "old-3")), false);
  toggle.click();
  assert.equal(isShown(memberRow(panel.members, "old-3")), true);
  await panel.poll(withWorkers(workers));
  assert.equal(toggle.getAttribute("aria-expanded"), "true");
  toggle.click();

  const search = part(panel.members, ".swarm-search");
  assert.equal(isShown(search), true);
  type(search, "OLD-3");
  assert.deepEqual(groupsOf(panel.members), { "Finished 1": ["old-3"] });
  assert.equal(isShown(memberRow(panel.members, "old-3")), true, "a search looks in the closed group too");
  type(search, "zzz");
  assert.match(panel.members.textContent, /No members match\./);

  await panel.poll(withWorkers(workers.slice(0, 4)));
  assert.equal(isShown(search), false);
  assert.equal(panel.members.querySelectorAll(".swarm-member").length, 4, "a hidden search does not filter");
});

test("Back from a member that the search no longer finds goes to the search", async () => {
  const workers = [nativeWorker("coordinator"), ...Array.from({ length: 9 }, (_, i) => nativeWorker(`w-${i}`))];
  const panel = await openSwarm({ snapshot: withWorkers(workers) });
  const search = part(panel.members, ".swarm-search");
  panel.$("swarm-tab-members").click();
  type(search, "working");
  memberRow(panel.members, "w-3").click();
  await panel.poll(withWorkers(workers.map((w) => (w.id === "native:w-3" ? { ...w, state: "stopped" } : w))));
  buttonOf(panel.members, "Back").click();
  assert.equal(panel.document.activeElement, search);
  assert.equal(isShown(search), true);
});

test("a member that is closed by a change of swarm gives the focus to its tab, and its open question ends", async () => {
  const base = makeSwarmSnapshot();
  const other = { ...base, swarm: { ...base.swarm, id: OLDER_SWARM_ID } };
  const panel = await openSwarm();
  panel.openMember("builder");
  buttonOf(panel.members, "Back").focus();
  await panel.poll(other);
  assert.equal(panel.members.querySelector(".swarm-detail"), null);
  assert.equal(panel.document.activeElement, panel.$("swarm-tab-members"));

  panel.openMember("helper");
  const stop = buttonOf(panel.members, "Stop worker");
  stop.click();
  assert.equal(stop.textContent, "Stop now?");
  await panel.poll({ ...other, workers: [], feed: { posts: [], leftOut: 0, memberIds: [] } });
  assert.equal(stop.textContent, "Stop worker");
});

const FIVE_HOUR_RESET = "2026-01-05T15:00:00.000Z";

for (const [label, planQuota, use] of [
  ["no quota yet", null, undefined],
  [
    "each limit with its reset, and who pays the extra usage",
    {
      windows: [
        { name: "five_hour", used: 0.42, resetsAt: FIVE_HOUR_RESET },
        { name: "seven_day", used: 0.1, resetsAt: null },
      ],
      extraUsage: true,
    },
    `5-hour limit 42%, resets ${new Date(FIVE_HOUR_RESET).toLocaleString()} · weekly limit 10% · using extra usage, which your Claude account pays`,
  ],
]) {
  test("the facts of a plan worker say that it is included in the plan: " + label, async () => {
    const usage = { ...pluginWorker("helper").usage, estimatedCostUsd: null, costIncomplete: false };
    const worker = pluginWorker("helper", { provider: "claude-code", providerLabel: "Claude Code (your plan)", billing: "plan", planQuota, usage });
    const panel = await openSwarm({ snapshot: withWorkers([worker]) });
    panel.openMember("helper");
    const values = panel.members.querySelectorAll("dd").map((dd) => dd.textContent);
    const facts = Object.fromEntries(panel.members.querySelectorAll("dt").map((dt, i) => [dt.textContent, values[i]]));
    assert.deepEqual([facts.Provider, facts.Cost, facts["Plan use"]], ["Claude Code (your plan)", "included in your plan", use]);
  });
}

test("an opened member shows its facts and posts, stays open over polls, and gives the focus back", async () => {
  const panel = await openSwarm();
  panel.openMember("helper");
  const detail = part(panel.members, ".swarm-detail");
  const title = part(detail, ".swarm-detail-title");
  assert.equal(title.textContent, "helper");
  assert.equal(panel.document.activeElement, title);
  assert.equal(isShown(memberRow(panel.members, "builder")), false, "it is in place of the list");
  const facts = () => detail.querySelectorAll("dt").map((dt, i) => [dt.textContent, detail.querySelectorAll("dd")[i].textContent]);
  assert.deepEqual(Object.fromEntries(facts()), {
    Source: "Plugin",
    Provider: "Command Code",
    Model: "deepseek/deepseek-v4.1-flash",
    Effort: "high",
    Workspace: "worktree · C:/work/helper",
    Tokens: "1,500 (1,200 in, 300 out)",
    Cost: "Est. $0.0123",
  });
  assert.deepEqual(detail.querySelectorAll(".swarm-post").map((row) => row.dataset.key), ["p:helper:1", "p:helper:2", "p:helper:3"]);

  const note = part(detail, "textarea");
  type(note, "half a no");
  note.focus();
  const base = makeSwarmSnapshot();
  const answer = post("p:helper:4", "helper", ["native:coordinator"], "more", { kind: "answer" });
  await panel.poll({
    ...base,
    workers: base.workers.map((w) => (w.id === "helper" ? { ...w, state: "working", capabilities: { ...w.capabilities, cancel: true } } : w)),
    feed: { ...base.feed, posts: [...base.feed.posts, answer] },
  });
  assert.equal(part(panel.members, ".swarm-detail"), detail);
  assert.deepEqual([note.value, panel.document.activeElement], ["half a no", note]);
  assert.equal(textOf(detail, ".swarm-state"), "Working");
  assert.equal(detail.querySelectorAll(".swarm-post").length, 4);

  buttonOf(detail, "Back").click();
  assert.equal(panel.members.querySelector(".swarm-detail"), null);
  assert.equal(panel.document.activeElement, memberRow(panel.members, "helper"));

  panel.openMember("builder");
  const costly = base.workers.map((w) => ({ ...w, usage: { ...w.usage, estimatedCostUsd: 0.5 } }));
  await panel.poll({ ...base, workers: costly });
  assert.equal(panel.members.querySelectorAll("dt").some((dt) => dt.textContent === "Cost"), false, "only plugin workers have a cost");
  await panel.poll({ ...base, workers: base.workers.filter((w) => w.id !== "native:builder"), feed: { posts: [], leftOut: 0, memberIds: ["helper"] } });
  assert.equal(panel.members.querySelector(".swarm-detail"), null, "it closes when the member is gone");
  assert.equal(isShown(memberRow(panel.members, "helper")), true);
});

test("a plugin worker gets a note, a cancel and a stop that asks once more", async () => {
  const worker = pluginWorker("helper", { state: "working" });
  worker.capabilities.cancel = true;
  const panel = await openSwarm({ snapshot: withWorkers([worker]) });
  panel.openMember("helper");
  const detail = part(panel.members, ".swarm-detail");
  const note = part(detail, "textarea");
  const [send, cancel, stop] = ["Send", "Cancel turn", "Stop worker"].map((text) => buttonOf(detail, text));
  const actions = () => panel.calls("worker_ui_action").map((call) => call.params.arguments);
  const fail = async () => {
    panel.deliverFromHost({ jsonrpc: "2.0", id: panel.calls("worker_ui_action").at(-1).id, error: { code: -1, message: "no" } });
    await flush();
  };
  assert.deepEqual([send, cancel, stop].map(isShown), [true, true, true]);

  send.click();
  await flush();
  assert.equal(actions().length, 0, "an empty note is not sent");
  type(note, "add a test");
  send.click();
  await flush();
  assert.deepEqual([actions().at(-1).action, actions().at(-1).id, actions().at(-1).message], ["send", "helper", "add a test"]);
  assert.deepEqual([send, cancel, stop].map((node) => node.disabled), [true, true, true]);
  await fail();
  assert.equal(note.value, "add a test", "the text is kept when it fails");
  assert.deepEqual([send, cancel, stop].map((node) => node.disabled), [false, false, false]);

  send.click();
  await flush();
  await panel.answer(panel.calls("worker_ui_action").at(-1), withWorkers([worker]));
  assert.equal(note.value, "");

  cancel.click();
  await flush();
  assert.equal(actions().at(-1).action, "cancel");
  await fail();

  const before = actions().length;
  stop.click();
  await flush();
  assert.deepEqual([stop.textContent, actions().length], ["Stop now?", before]);
  await panel.poll(withWorkers([worker]));
  assert.equal(stop.textContent, "Stop now?");
  stop.dispatchEvent({ type: "blur" });
  assert.equal(stop.textContent, "Stop worker");
  stop.click();
  stop.click();
  await flush();
  assert.equal(actions().at(-1).action, "stop");
  assert.equal(stop.textContent, "Stop worker");
});

test("only the allowed actions are offered", async () => {
  const panel = await openSwarm();
  const offered = (name) => {
    panel.openMember(name);
    const detail = part(panel.members, ".swarm-detail");
    const shown = detail.querySelectorAll("button").filter(isShown).map((node) => node.textContent);
    const result = [isShown(part(detail, "textarea")), ...shown.filter((text) => !["Back", "Show more"].includes(text))];
    buttonOf(detail, "Back").click();
    return result;
  };
  assert.deepEqual(offered("helper"), [true, "Send", "Stop worker"]);
  assert.deepEqual(offered("Blind Reviewer"), [false, "Cancel turn"]);
  assert.deepEqual(offered("builder"), [true, "Send"]);

  const silent = await openSwarm({ capabilities: { serverTools: true } });
  silent.openMember("builder");
  assert.equal(isShown(part(silent.members, "textarea")), false, "no note without the right to write to the chat");
});

test("a note for a native member goes to the chat", async () => {
  const panel = await openSwarm();
  panel.openMember("builder");
  const detail = part(panel.members, ".swarm-detail");
  assert.match(detail.textContent, /Send a note to this chat/);
  assert.match(detail.textContent, /Goes to the chat that opened this panel; its coordinator passes it on\./);
  const note = part(detail, "textarea");
  type(note, "please add a test");
  note.dispatchEvent({ type: "keydown", key: "Enter" });
  await flush();
  const message = panel.postedMessages.map((m) => m.msg).filter((m) => m.method === "ui/message").at(-1);
  assert.match(message.params.content[0].text, /worker: builder\n.*\nplease add a test$/);
  assert.equal(panel.calls("worker_ui_action").length, 0);
  panel.deliverFromHost({ jsonrpc: "2.0", id: message.id, result: {} });
  await flush();
  assert.equal(note.value, "");
});

test("the colours of the bees are stable, well apart, and shared only when there are too many members", async () => {
  const panel = await openSwarm();
  const { colorOf, setMembers } = panel.window.IgnisBees;
  const ids = Array.from({ length: 30 }, (_, i) => `native:worker-${i}`);
  const honey = colorOf("native:coordinator");
  assert.ok(honey);
  setMembers(["native:coordinator", ...ids.slice(0, 10)]);
  const first = ids.slice(0, 10).map(colorOf);
  assert.equal(new Set([honey, ...first]).size, 11);
  setMembers(["native:coordinator", ...ids]);
  assert.deepEqual(ids.slice(0, 10).map(colorOf), first, "members that come later change nothing");
  setMembers(["other-1", "other-2"]);
  assert.notEqual(colorOf("other-1"), colorOf("other-2"));
  setMembers(["native:coordinator", ...ids.slice(0, 10)]);
  assert.deepEqual(ids.slice(0, 10).map(colorOf), first);
  assert.equal(colorOf("native:coordinator"), honey);

  const again = await openSwarm();
  assert.equal(again.window.IgnisBees.colorOf("native:builder"), (await openSwarm()).window.IgnisBees.colorOf("native:builder"));
});

test("one timer moves the bees, only while they can be seen", async () => {
  const listeners = [];
  const motion = { matches: false, addEventListener: (_type, fn) => listeners.push(fn) };
  const panel = await openSwarm({ snapshot: null, globals: { matchMedia: () => motion } });
  assert.equal(panel.beeTimers(), 0);
  await panel.show(makeSwarmSnapshot());
  assert.equal(panel.beeTimers(), 1);

  const setHidden = (isHidden) => {
    panel.document.hidden = isHidden;
    panel.document.dispatchEvent({ type: "visibilitychange" });
  };
  setHidden(true);
  assert.equal(panel.beeTimers(), 0);
  setHidden(false);
  assert.equal(panel.beeTimers(), 1);

  const setReduced = (isReduced) => {
    motion.matches = isReduced;
    for (const fn of listeners) fn(motion);
  };
  setReduced(true);
  assert.equal(panel.beeTimers(), 0);
  setReduced(false);
  assert.equal(panel.beeTimers(), 1);

  panel.$("nav-workers").click();
  assert.equal(panel.beeTimers(), 0);
  await panel.show(withWorkers([nativeWorker("coordinator", { state: "stopped" })]));
  panel.tickIntervals();
  assert.equal(panel.beeTimers(), 0, "nothing in the page moves");
});

test("a bee is drawn on whole pixels, moves only when its member works or waits, and is no more drawn when it is gone", async () => {
  const drawn = new Map();
  const inks = new Set();
  const panel = await openSwarm({
    snapshot: null,
    globals: { devicePixelRatio: 1.25 },
    prepare: ({ document }) => {
      const create = document.createElement;
      document.createElement = (tag) => {
        const node = create(tag);
        if (tag === "canvas") {
          drawn.set(node, []);
          node.getContext = () => ({
            clearRect: () => {},
            fillRect(...rect) {
              drawn.get(node).push(rect);
              inks.add(this.fillStyle);
            },
          });
        }
        return node;
      };
    },
  });
  await panel.show(makeSwarmSnapshot());
  const { bee } = panel.window.IgnisBees;
  const bees = Object.fromEntries(["working", "waiting", "done", "issue"].map((state) => [state, bee({ id: "helper", state, size: 32 })]));
  for (const node of Object.values(bees)) panel.document.body.appendChild(node);
  assert.equal(bees.working.width, 40);
  assert.equal(bees.working.getAttribute("aria-hidden"), "true");
  assert.ok(drawn.get(bees.working).length > 0);
  assert.ok(drawn.get(bees.working).flat().every(Number.isInteger));

  inks.clear();
  bee({ id: "native:coordinator", state: "waiting", size: 32 });
  assert.deepEqual([...inks].sort(), ["#674903", "#A9C4DE", "#C28905", "#FFFFFF"], "the stripes are a dark shade of the body, so they show in both themes");

  const redrawn = (ticks) => {
    const before = Object.values(bees).map((node) => drawn.get(node).length);
    for (let i = 0; i < ticks; i += 1) panel.tickIntervals();
    return Object.values(bees).map((node, i) => drawn.get(node).length > before[i]);
  };
  assert.deepEqual(redrawn(20), [true, true, false, false]);
  panel.document.body.removeChild(bees.working);
  assert.deepEqual(redrawn(20), [false, true, false, false]);
});

test("the graph gets the view of the contract, and is visible only with its tab and the view", async () => {
  const seen = { views: [], visible: [] };
  const panel = await openSwarm({
    snapshot: null,
    prepare: ({ window }) => {
      window.IgnisSwarmGraph = { update: (view) => seen.views.push(view), setVisible: (isVisible) => seen.visible.push(isVisible) };
    },
  });
  const snapshot = makeSwarmSnapshot();
  await panel.show(snapshot);
  const view = found(seen.views.at(-1), "the view");
  assert.deepEqual(Object.keys(view).sort(), ["leftOut", "members", "posts", "swarm"]);
  assert.deepEqual([view.posts.length, view.leftOut, view.swarm.id], [8, 0, snapshot.swarm.id]);
  assert.deepEqual(Array.from(view.members, (m) => m.id), [
    "native:coordinator", "helper", "native:builder", "native:checker", "reviewer:blind-review-abc-1234", "user",
  ]);
  const { worker, ...builder } = view.members[2];
  assert.equal(worker.id, "native:builder");
  assert.deepEqual({ ...builder }, {
    id: "native:builder", name: "builder", source: "native", role: "worker", state: "working", group: "active", beeState: "working", model: "gemini-4-neon-high",
  });
  assert.deepEqual([view.members.at(-1).name, view.members.at(-1).worker], ["You", null]);

  assert.equal(seen.visible.at(-1), false);
  panel.$("swarm-tab-graph").click();
  assert.equal(seen.visible.at(-1), true);
  panel.$("nav-workers").click();
  assert.equal(seen.visible.at(-1), false);
  await flush();
  await panel.answer(panel.calls("worker_ui_snapshot").at(-1), makeSwarmSnapshot({ feed: undefined }));
  assert.equal(seen.views.length, 1, "a snapshot without a feed is not for the graph");
  await panel.show(snapshot);
  assert.equal(seen.visible.at(-1), true);
  panel.$("swarm-tab-board").click();
  assert.equal(seen.visible.at(-1), false);
});

test("a poll with nothing new makes no node, and another swarm starts afresh", async () => {
  const panel = await openSwarm({ snapshot: makeLargeSnapshot() });
  assert.equal(panel.rows().length, 74);
  const boardNodes = panel.rows();
  const memberNodes = panel.members.querySelectorAll("span");
  await panel.poll(makeLargeSnapshot());
  assert.deepEqual(panel.rows(), boardNodes);
  assert.deepEqual(panel.members.querySelectorAll("span"), memberNodes);

  const base = makeSwarmSnapshot();
  await panel.poll({ ...base, swarm: { ...base.swarm, id: OLDER_SWARM_ID } });
  assert.equal(panel.rows().length, 8);
  assert.equal(panel.board.querySelectorAll(".swarm-new").filter((node) => !node.hidden).length, 0);
});

test("the review of a second reviewer can be told from the first in the author filter", async () => {
  const base = makeSwarmSnapshot();
  const second = reviewerWorker("blind-review-abc-5678");
  const said = (run) => post(`r:${run}:verdict`, `reviewer:${run}`, ["native:coordinator"], "PASS", { kind: "verdict" });
  const panel = await openSwarm({
    snapshot: {
      ...base,
      workers: [...base.workers, second],
      feed: { ...base.feed, posts: [...base.feed.posts, said("blind-review-abc-1234"), said("blind-review-abc-5678")] },
    },
  });
  const labels = part(panel.board, "select").options.map((option) => option.textContent);
  assert.equal(new Set(labels).size, labels.length);
});

test("the plan of the swarm is a closed part above the posts, with its goal, threads and members, and only when there is one", async () => {
  const markup = "<b>x</b>";
  const plan = {
    goal: { title: "Ship the parser", summary: "One grammar " + markup },
    threads: [{ id: "t1", title: "Parser", goal: "Write it", tasks: ["builder", "checker"] }, null, { id: "t2" }],
  };
  const withPlan = (next) => {
    const base = makeSwarmSnapshot();
    return { ...base, swarm: { ...base.swarm, plan: next } };
  };
  const panel = await openSwarm({ snapshot: withPlan(plan) });
  const details = part(panel.board, "details");
  assert.equal(panel.board.children[0], details, "it stands above the posts");
  assert.deepEqual([isShown(details), Boolean(details.open), textOf(details, "summary")], [true, false, "Plan"]);
  assert.equal(textOf(details, "p"), "Ship the parser\nOne grammar " + markup);
  assert.deepEqual(details.querySelectorAll("li").map((node) => node.textContent), ["ParserWrite itMembers: builder, checker", "t2"]);
  assert.equal(details.querySelectorAll("b").length, 0);

  details.open = true;
  const threads = details.querySelectorAll("li");
  await panel.poll(withPlan(plan));
  assert.equal(details.open, true);
  assert.deepEqual(details.querySelectorAll("li"), threads, "a poll leaves it alone");

  await panel.poll(withPlan({ goal: "Only words", threads: [] }));
  assert.deepEqual([textOf(details, "p"), details.querySelectorAll("li").length], ["Only words", 0]);
  for (const none of [null, { goal: null, threads: [] }]) {
    await panel.poll(withPlan(none));
    assert.equal(isShown(details), false);
  }
});
