import test from "node:test";
import assert from "node:assert/strict";
import { buildPanelHtml } from "../scripts/workers/panel-html.mjs";
import { PANEL_PATH, bootPanelSandbox } from "./helpers/mock-dom.mjs";
import { OLDER_SWARM_ID, makeLargeSnapshot, makeSwarmSnapshot, post } from "./helpers/swarm-feed.mjs";

const COORDINATOR = "native:coordinator";
const BUILDER = "native:builder";
const CHECKER = "native:checker";
const REVIEWER = "reviewer:blind-review-abc-1234";
const EPOCH = Date.UTC(2026, 0, 5, 12);

const at = (minutes, seconds = 0) => new Date(EPOCH + (minutes * 60 + seconds) * 1000).toISOString();
const clock = (iso) => {
  const time = new Date(iso);
  return [time.getHours(), time.getMinutes()].map((part) => String(part).padStart(2, "0")).join(":");
};

function memberOf(id, worker) {
  const name = worker?.displayName ?? (id === "user" ? "You" : id.replace("native:", ""));
  const isWorking = ["working", "running"].includes(worker?.state);
  const isDone = worker?.state === "stopped";
  return {
    id,
    name,
    source: worker?.source ?? "native",
    role: worker?.role ?? "",
    state: worker?.state ?? "",
    group: id === COORDINATOR ? "coordinator" : isWorking ? "active" : isDone ? "done" : "standby",
    beeState: isWorking ? "working" : isDone ? "done" : "waiting",
    model: worker?.model ?? null,
    worker: worker ?? null,
  };
}

function viewOf(snapshot) {
  const { posts, leftOut, memberIds } = snapshot.feed;
  const ids = [...new Set([COORDINATOR, ...memberIds, ...posts.flatMap((p) => [p.from, ...p.to])])];
  return structuredClone({
    swarm: snapshot.swarm,
    members: ids.map((id) => memberOf(id, snapshot.workers.find((w) => w.id === id))),
    posts,
    leftOut,
  });
}

function viewWith(change) {
  const snapshot = makeSwarmSnapshot();
  change(snapshot);
  return viewOf(snapshot);
}

const madeUpView = () => viewWith(() => {});
const withPosts = (...added) => viewWith((snapshot) => snapshot.feed.posts.push(...added));

function addWorker(snapshot, name, state) {
  snapshot.workers.push({ ...snapshot.workers[2], id: `native:${name}`, displayName: name, state });
  snapshot.feed.memberIds.push(`native:${name}`);
}

function openGraph({ view = madeUpView(), bees = true, reducedMotion = false, canAnimate = true, globals = {} } = {}) {
  const panel = bootPanelSandbox({
    html: buildPanelHtml({ htmlPath: PANEL_PATH, token: "t" }),
    globals: { matchMedia: (query) => ({ matches: reducedMotion && query.includes("reduce"), addEventListener() {} }), ...globals },
  });
  const { document, window, byId } = panel;
  const stage = byId.get("swarm-graph-stage");
  const controls = byId.get("swarm-graph-controls");
  const legend = byId.get("swarm-graph-legend");
  const nodesRoot = byId.get("swarm-graph-nodes");
  const svg = byId.get("swarm-graph-svg");

  const made = [];
  const bee = (options) => {
    made.push({ ...options });
    return document.createElement("canvas");
  };
  window.IgnisBees = bees ? { colorOf: () => "teal", setMoving: () => {}, bee } : undefined;

  const flights = [];
  if (canAnimate) {
    Object.getPrototypeOf(stage).animate = function (frames, options) {
      const flight = { node: this, frames, duration: options.duration, isCancelled: false, cancel: () => (flight.isCancelled = true) };
      flights.push(flight);
      return flight;
    };
  }

  const idleTimers = panel.pendingTimeouts();
  const labelled = (label) => controls.querySelector(`[aria-label="${label}"]`);
  const edges = () => svg.querySelectorAll(".swarm-edge");
  const nameOf = (edge) => `${edge.dataset.from}>${edge.dataset.to}`;
  const graph = window.IgnisSwarmGraph;
  graph.update(view);
  graph.setVisible(true);
  return {
    ...panel,
    ...graph,
    stage,
    made,
    flights,
    legend,
    labelled,
    press: (label) => labelled(label).click(),
    pick: (label, value) => {
      const node = labelled(label);
      node.value = String(value);
      node.dispatchEvent({ type: node.tagName === "SELECT" ? "change" : "input" });
    },
    toggle: (label) => {
      const box = labelled(label);
      box.checked = !box.checked;
      box.dispatchEvent({ type: "change" });
    },
    timers: () => panel.pendingTimeouts() - idleTimers,
    status: () => controls.querySelector(".swarm-graph-status")?.textContent,
    isLive: () => labelled("Live")?.getAttribute("aria-pressed") === "true",
    nodes: () => nodesRoot.querySelectorAll(".swarm-node"),
    node: (id) => nodesRoot.querySelector(`[data-id="${id}"]`),
    shown: () =>
      nodesRoot
        .querySelectorAll(".swarm-node")
        .filter((node) => !node.hidden)
        .map((node) => node.dataset.id)
        .sort(),
    edge: (from, to) => edges().find((edge) => nameOf(edge) === `${from}>${to}`),
    arrows: () => edges().map(nameOf).sort(),
    current: () => svg.querySelectorAll(".is-current").map(nameOf).sort(),
    dimmed: () => svg.querySelectorAll(".is-dim").map(nameOf).sort(),
    shownPost: () => legend.querySelector(".swarm-graph-post"),
    detail: () => legend.querySelector(".swarm-graph-detail").textContent,
    setPageHidden: (hidden) => {
      document.hidden = hidden;
      document.dispatchEvent({ type: "visibilitychange" });
    },
  };
}

const ALL_ARROWS = [
  `${COORDINATOR}>helper`,
  `${COORDINATOR}>${BUILDER}`,
  `${COORDINATOR}>${CHECKER}`,
  `${COORDINATOR}>${REVIEWER}`,
  `${BUILDER}>${CHECKER}`,
  `${CHECKER}>${COORDINATOR}`,
  `helper>${COORDINATOR}`,
  "user>helper",
].sort();

test("Live shows every member and one arrow per sender and recipient, also of the user", () => {
  const graph = openGraph();
  assert.deepEqual(graph.shown(), [COORDINATOR, BUILDER, CHECKER, "helper", REVIEWER, "user"].sort());
  assert.deepEqual(graph.arrows(), ALL_ARROWS);
  assert.match(graph.node("user").textContent, /You/);
  assert.equal(graph.node(BUILDER).tagName, "BUTTON");
  assert.match(graph.node(BUILDER).getAttribute("aria-label"), /builder.*working.*gemini-4-neon-high/);
  assert.equal(graph.status(), "8 posts over 7m 0s");
  assert.equal(graph.isLive(), true);
  assert.equal(graph.shownPost().hidden, true);
});

test("an arrow with more posts has a number and is wider, up to a limit", () => {
  const repeated = (count) =>
    openGraph({ view: withPosts(...Array.from({ length: count }, (_, i) => post(`m${i}`, BUILDER, [CHECKER], "again", { at: at(10 + i) }))) });
  const [one, two, thirty, forty] = [0, 1, 29, 39].map((count) => repeated(count).edge(BUILDER, CHECKER));
  assert.ok(one, "the arrow is there");
  assert.deepEqual([one, two, thirty].map((edge) => edge.textContent), ["", "2", "30"]);
  const width = (edge) => Number(edge.querySelector(".swarm-edge-line").getAttribute("stroke-width"));
  assert.ok(width(one) < width(two) && width(two) < width(thirty));
  assert.equal(width(thirty), width(forty));
});

test("the two directions between two members are different curves", () => {
  const graph = openGraph();
  const bend = (from, to) => {
    const line = graph.edge(from, to)?.querySelector(".swarm-edge-line").getAttribute("d");
    return /Q ([-\d.]+) ([-\d.]+)/.exec(line)?.[0];
  };
  assert.ok(bend(COORDINATOR, "helper"));
  assert.notEqual(bend(COORDINATOR, "helper"), bend("helper", COORDINATOR));
});

test("a member without a worker, a missing IgnisBees and a graph without posts are drawn", () => {
  const graph = openGraph({ view: withPosts(post("gone", "native:left-early", [BUILDER], "bye", { at: at(9) })), bees: false });
  assert.match(graph.node("native:left-early")?.textContent ?? "", /left-early/);
  assert.ok(graph.edge("native:left-early", BUILDER));
  assert.equal(graph.nodes().every((node) => node.querySelector(".swarm-dot")), true);

  const quiet = openGraph({ view: viewWith((snapshot) => (snapshot.feed.posts = [])) });
  assert.equal(quiet.status(), "No posts yet.");
  for (const label of ["First post", "Previous post", "Play", "Next post"]) {
    assert.equal(quiet.labelled(label).getAttribute("aria-disabled"), "true", label);
    quiet.press(label);
  }
  assert.equal(quiet.labelled("Post").disabled, true);
  assert.equal(quiet.timers(), 0);
});

test("a post for nobody marks its sender, a post for @all counts on a badge", () => {
  const graph = openGraph({ view: withPosts(post("open", BUILDER, [], "thinking aloud", { at: at(9) })) });
  assert.equal(graph.node(BUILDER)?.classList.contains("has-aside"), true);
  assert.equal(graph.node(COORDINATOR).classList.contains("has-aside"), false);
  assert.match(graph.node(COORDINATOR).textContent, /@all 1/);
  assert.doesNotMatch(graph.node(BUILDER).textContent, /@all/);
});

test("posts that were left out are named", () => {
  const graph = openGraph({ view: viewWith((snapshot) => (snapshot.feed.leftOut = 3)) });
  assert.equal(graph.status(), "8 posts over 7m 0s · 3 earlier posts not shown");
});

test("the step buttons and the slider show only what had happened by then", () => {
  const graph = openGraph();
  assert.ok(graph.labelled("First post"), "the controls are there");
  graph.press("First post");
  assert.equal(graph.status(), `Post 1 of 8 · ${clock(at(1))}`);
  assert.deepEqual(graph.arrows(), [`${COORDINATOR}>${BUILDER}`, `${COORDINATOR}>${CHECKER}`]);
  assert.deepEqual(graph.current(), graph.arrows());
  assert.equal(graph.isLive(), false);
  assert.equal(graph.labelled("Previous post").getAttribute("aria-disabled"), "true");
  graph.press("Previous post");
  assert.match(graph.status(), /^Post 1 /);

  graph.press("Next post");
  assert.match(graph.status(), /^Post 2 of 8/);
  assert.deepEqual(graph.current(), [`${COORDINATOR}>helper`]);
  assert.equal(graph.shownPost().hidden, false);
  assert.match(graph.shownPost().textContent, /coordinator → helper.*helper-task-text: write the docs/);

  const slider = graph.labelled("Post");
  assert.deepEqual([slider.min, slider.max, slider.value].map(String), ["1", "8", "2"]);
  assert.equal(slider.getAttribute("aria-valuetext"), `Post 2 of 8 · ${clock(at(2))}`);
  graph.pick("Post", 5);
  assert.match(graph.status(), /^Post 5 of 8/);
  assert.deepEqual(graph.current(), [`${CHECKER}>${COORDINATOR}`]);
  graph.press("Previous post");
  assert.match(graph.status(), /^Post 4 of 8/);
  assert.match(graph.shownPost().textContent, /coordinator → @all/);
  graph.pick("Post", 8);
  graph.press("Next post");
  assert.match(graph.status(), /^Post 8 of 8/);

  graph.press("Live");
  assert.equal(graph.status(), "8 posts over 7m 0s");
  assert.deepEqual(graph.arrows(), ALL_ARROWS);
  assert.equal(graph.shownPost().hidden, true);
  graph.press("Previous post");
  assert.match(graph.status(), /^Post 7 of 8/, "from Live, the post before the last");
});

test("the text of the post is cut after 200 signs and stays text", () => {
  const text = "<b>" + "\u{1F41D}".repeat(300);
  const graph = openGraph({ view: viewWith((snapshot) => (snapshot.feed.posts[0].text = text)) });
  assert.ok(graph.labelled("First post"), "the controls are there");
  graph.press("First post");
  assert.equal(graph.shownPost().querySelector(".swarm-graph-post-text").textContent, [...text].slice(0, 200).join("") + "…");
});

test("Play goes from the first post to the last one and stops there", () => {
  const graph = openGraph();
  assert.ok(graph.labelled("Play"), "the controls are there");
  graph.press("Play");
  assert.match(graph.status(), /^Post 1 of 8/);
  assert.equal(graph.timers(), 1);
  graph.advanceTime(1000);
  assert.match(graph.status(), /^Post 2 of 8/);
  graph.press("Pause");
  assert.equal(graph.timers(), 0);
  graph.press("Play");
  assert.match(graph.status(), /^Post 2 of 8/, "Play goes on from a post in the middle");
  for (let i = 0; i < 6; i += 1) graph.advanceTime(1000);
  assert.match(graph.status(), /^Post 8 of 8/);
  assert.equal(graph.timers(), 0);
  assert.ok(graph.labelled("Play"));
  assert.equal(graph.isLive(), false);
  graph.press("Play");
  assert.match(graph.status(), /^Post 1 of 8/);
  graph.press("Next post");
  assert.equal(graph.timers(), 0, "a step stops Play");
  graph.press("Play");
  graph.press("Live");
  assert.equal(graph.timers(), 0);
});

test("a new speed counts at once, also during Play", () => {
  const graph = openGraph();
  assert.ok(graph.labelled("Speed"), "the controls are there");
  graph.press("Play");
  graph.pick("Speed", 4);
  assert.equal(graph.timers(), 1);
  graph.advanceTime(250);
  assert.match(graph.status(), /^Post 2 of 8/);
  graph.pick("Speed", 0.5);
  graph.advanceTime(1999);
  assert.match(graph.status(), /^Post 2 of 8/);
  graph.advanceTime(1);
  assert.match(graph.status(), /^Post 3 of 8/);
});

test("Even gives equal times; Real time scales the gaps and cuts the long ones", () => {
  const { replayDelays } = openGraph().parts;
  const posts = [0, 10, 30, 40, 50, 36_000].map((seconds, i) => post(`t${i}`, BUILDER, [CHECKER], "x", { at: at(0, seconds) }));
  posts.push(post("none", BUILDER, [CHECKER], "x", { at: null }));
  assert.deepEqual([...replayDelays(posts, "even", 2)], [500, 500, 500, 500, 500, 500]);
  const real = [...replayDelays(posts, "real", 1)];
  assert.equal(real[1], real[0] * 2, "gaps keep their proportion");
  assert.equal(real[4], 2000, "a long gap is cut");
  assert.ok(real.every((ms) => ms > 0 && ms <= 2000));
  assert.deepEqual([...replayDelays(posts, "real", 2)], real.map((ms) => ms / 2));

  const graph = openGraph({ view: viewWith((snapshot) => (snapshot.feed.posts[1].at = at(600))) });
  graph.press("First post");
  graph.pick("Pacing", "real");
  graph.press("Play");
  graph.advanceTime(1999);
  assert.match(graph.status(), /^Post 1 of 8/);
  graph.advanceTime(1);
  assert.match(graph.status(), /^Post 2 of 8/);
});

test("a replay at rest stays on its post when posts come and old ones go", () => {
  const graph = openGraph();
  assert.ok(graph.labelled("Post"), "the controls are there");
  graph.pick("Post", 3);
  const isOnItsPost = () => graph.shownPost().textContent.includes("the parser is ready");
  assert.equal(isOnItsPost(), true);

  graph.update(withPosts(post("n5", BUILDER, [COORDINATOR], "@coordinator done", { at: at(9) })));
  assert.match(graph.status(), /^Post 3 of 9/);
  assert.equal(isOnItsPost(), true);
  assert.equal(graph.flights.length, 0);
  assert.equal(graph.edge(BUILDER, COORDINATOR), undefined);

  graph.update(viewWith((snapshot) => snapshot.feed.posts.splice(0, 2)));
  assert.match(graph.status(), /^Post 1 of 6/);
  assert.equal(isOnItsPost(), true);
  assert.equal(String(graph.labelled("Post").value), "1");

  graph.update(viewWith((snapshot) => snapshot.feed.posts.splice(0, 4)));
  assert.match(graph.status(), /^Post 1 of 4/, "its post is gone: the oldest one left");
});

test("when a post in the middle is left out, the replay stands on the one before it", () => {
  const graph = openGraph();
  assert.ok(graph.labelled("Post"), "the controls are there");
  graph.pick("Post", 6);
  graph.update(viewWith((snapshot) => snapshot.feed.posts.splice(5, 1)));
  assert.match(graph.status(), /^Post 5 of 7/);
  graph.update(viewWith((snapshot) => (snapshot.feed.posts = [])));
  assert.equal(graph.status(), "No posts yet.");
});

test("another swarm starts in Live", () => {
  const graph = openGraph();
  assert.ok(graph.labelled("Play"), "the controls are there");
  graph.press("Play");
  graph.node(BUILDER).click();
  graph.update(viewWith((snapshot) => (snapshot.swarm.id = OLDER_SWARM_ID)));
  assert.equal(graph.isLive(), true);
  assert.equal(graph.timers(), 0);
  assert.equal(graph.flights.every((flight) => flight.isCancelled), true);
  assert.equal(graph.node(BUILDER).getAttribute("aria-pressed"), "false");
});

test("new data keeps the nodes, the arrows and the focus; the same data does nothing", () => {
  const graph = openGraph();
  const node = graph.node(BUILDER);
  const edge = graph.edge(BUILDER, CHECKER);
  assert.ok(node && edge);
  const canvas = node.querySelector("canvas");
  node.focus();
  node.title = "untouched";
  graph.update(madeUpView());
  assert.equal(node.title, "untouched");

  const madeBefore = graph.made.length;
  graph.update(
    viewWith((snapshot) => {
      snapshot.workers.find((w) => w.id === "helper").state = "working";
      snapshot.feed.posts.push(post("n5", BUILDER, [], "thinking aloud", { at: at(9) }), post("n6", BUILDER, [CHECKER], "@checker again", { at: at(9) }));
    }),
  );
  assert.equal(graph.node(BUILDER), node);
  assert.equal(node.querySelector("canvas"), canvas);
  assert.equal(graph.edge(BUILDER, CHECKER), edge);
  assert.equal(edge.textContent, "2");
  assert.equal(graph.document.activeElement, node);
  assert.deepEqual(
    graph.made.slice(madeBefore).map((bee) => [bee.id, bee.state]),
    [
      ["helper", "working"],
      [BUILDER, "working"],
    ],
    "the changed node, and the flight of the new post",
  );

  graph.update(viewWith((snapshot) => snapshot.feed.posts.pop()));
  assert.equal(graph.node("user"), null);
  assert.equal(graph.edge("user", "helper"), undefined);
});

test("Hide inactive hides members without a post by then, but in Live not one that works", () => {
  const graph = openGraph({
    view: viewWith((snapshot) => {
      addWorker(snapshot, "quiet", "stopped");
      addWorker(snapshot, "busy", "working");
    }),
  });
  assert.equal(graph.shown().length, 8);
  const place = () => [graph.node(BUILDER).style.left, graph.node(BUILDER).style.top];
  const before = place();
  graph.toggle("Hide inactive");
  assert.deepEqual(graph.shown(), [COORDINATOR, BUILDER, CHECKER, "helper", REVIEWER, "user", "native:busy"].sort());
  graph.press("First post");
  assert.deepEqual(graph.shown(), [COORDINATOR, BUILDER, CHECKER].sort());
  assert.deepEqual(place(), before, "nothing moves");
  graph.toggle("Hide inactive");
  assert.equal(graph.shown().length, 8);
});

test("Expand @all draws dashed arrows to the other members, but not to the user or a hidden one", () => {
  const graph = openGraph({ view: viewWith((snapshot) => addWorker(snapshot, "quiet", "stopped")) });
  assert.ok(graph.labelled("Expand @all"), "the controls are there");
  assert.equal(graph.edge(COORDINATOR, "native:quiet"), undefined);
  graph.toggle("Expand @all");
  const isDashed = (id) => graph.edge(COORDINATOR, id).classList.contains("is-broadcast");
  assert.equal(isDashed("native:quiet"), true);
  assert.equal(isDashed(BUILDER), false, "one arrow per pair, and this pair also has a post of its own");
  assert.equal(graph.edge(COORDINATOR, BUILDER).textContent, "2");
  assert.equal(graph.edge(COORDINATOR, "user"), undefined);
  graph.pick("Post", 4);
  assert.equal(graph.current().length, 5);
  graph.toggle("Hide inactive");
  assert.equal(graph.edge(COORDINATOR, "native:quiet"), undefined);
  graph.toggle("Expand @all");
  assert.deepEqual(graph.current(), []);
});

test("a click on a node lights its arrows; a second click, Escape or a click beside it ends that", () => {
  const graph = openGraph();
  const node = graph.node(BUILDER);
  assert.ok(node);
  const others = ALL_ARROWS.filter((name) => !name.includes(BUILDER));
  const ends = [
    () => node.click(),
    () => graph.document.dispatchEvent({ type: "keydown", key: "Escape" }),
    () => graph.stage.dispatchEvent({ type: "click" }),
  ];
  for (const end of ends) {
    node.click();
    graph.stage.dispatchEvent({ type: "click", target: node });
    assert.equal(node.getAttribute("aria-pressed"), "true");
    assert.deepEqual(graph.dimmed(), others);
    assert.equal(graph.node("helper").classList.contains("is-dim"), true);
    assert.equal(graph.node(CHECKER).classList.contains("is-dim"), false);
    assert.match(graph.detail(), /builder · working · gemini-4-neon-high/);
    end();
    assert.equal(node.getAttribute("aria-pressed"), "false");
    assert.deepEqual(graph.dimmed(), []);
  }
});

test("the full name, the state and the model are shown on focus and on hover", () => {
  const graph = openGraph();
  const node = graph.node(CHECKER);
  assert.ok(node);
  for (const [enter, leave] of [
    ["focus", "blur"],
    ["mouseenter", "mouseleave"],
  ]) {
    node.dispatchEvent({ type: enter });
    assert.match(graph.detail(), /checker · stopped · gemini-4-neon-high/);
    node.dispatchEvent({ type: leave });
    assert.doesNotMatch(graph.detail(), /checker/);
  }
});

test("no two nodes overlap for 1 to 40 members, and each member keeps its place", () => {
  const { layout, nodeSize } = openGraph().parts;
  for (const width of [356, 380, 476, 500]) {
    for (let count = 1; count <= 40; count += 1) {
      const label = `${count} members at ${width} px`;
      const members = Array.from({ length: count }, (_, i) => memberOf(i === 0 ? COORDINATOR : `native:worker-${i}`));
      const size = nodeSize(count);
      const { height, positions } = layout(members, width);
      assert.equal(positions.size, count, label);
      const places = members.map(({ id }) => positions.get(id));
      places.forEach((a, i) => {
        assert.ok(a.x - size.width / 2 >= 0 && a.x + size.width / 2 <= width, `${label}: inside from side to side`);
        assert.ok(a.y - size.height / 2 >= 0 && a.y + size.height / 2 <= height, `${label}: inside from top to bottom`);
        for (const b of places.slice(i + 1)) {
          assert.ok(Math.abs(a.x - b.x) >= size.width || Math.abs(a.y - b.y) >= size.height, `${label}: no overlap`);
        }
      });
      assert.ok(Math.abs(places[0].x - width / 2) <= 1 && Math.abs(places[0].y - height / 2) <= 1, `${label}: coordinator in the middle`);
      const again = layout([members[0], ...members.slice(1).reverse()], width);
      for (const [id, place] of positions) assert.deepEqual({ ...again.positions.get(id) }, { ...place }, label);
    }
  }
});

test("a crowd on a stage that is too narrow still gets a place for everyone", () => {
  const { layout } = openGraph().parts;
  const members = Array.from({ length: 80 }, (_, i) => memberOf(i === 0 ? COORDINATOR : `native:worker-${i}`));
  const { positions } = layout(members, 200);
  assert.equal(new Set([...positions.values()].map(({ x, y }) => `${x},${y}`)).size, 80);
});

test("nodes have the size of the layout, and short names when there are many", () => {
  const graph = openGraph({ view: viewOf(makeLargeSnapshot()) });
  assert.equal(graph.nodes().length, 37);
  const size = graph.parts.nodeSize(37);
  const node = graph.node("native:worker-12-of-the-large-swarm");
  assert.deepEqual([node.style.width, node.style.height], [`${size.width}px`, `${size.height}px`]);
  assert.equal(node.querySelector(".swarm-node-name").textContent, "worker-1");
  assert.match(node.title, /worker-12-of-the-large-swarm/);
  assert.equal(openGraph().node(REVIEWER).querySelector(".swarm-node-name").textContent, "Blind Reviewer");
});

test("a new width moves the nodes", () => {
  let resized;
  class ResizeObserver {
    constructor(fn) {
      resized = fn;
    }
    observe() {}
  }
  const graph = openGraph({ globals: { ResizeObserver } });
  assert.ok(resized, "the width is watched");
  const left = parseFloat(graph.node(COORDINATOR).style.left);
  graph.stage.clientWidth = 500;
  resized();
  assert.equal(parseFloat(graph.node(COORDINATOR).style.left) - left, 60);
});

test("a bee flies to each recipient of a post that is played, stepped to or new, and is gone after it", () => {
  const graph = openGraph();
  assert.ok(graph.labelled("Play"), "the controls are there");
  assert.equal(graph.flights.length, 0, "not for the posts that were there");
  graph.press("Play");
  assert.equal(graph.flights.length, 2);
  assert.equal(graph.flights[0].duration, 600);
  const layer = graph.flights[0].node.parentNode;
  assert.equal(layer.querySelectorAll(".swarm-flight").length, 2);
  for (const flight of graph.flights) flight.onfinish();
  assert.equal(layer.querySelectorAll(".swarm-flight").length, 0);

  graph.press("Next post");
  assert.equal(graph.flights.length, 3);
  graph.press("Previous post");
  graph.pick("Post", 5);
  assert.equal(graph.flights.length, 3, "not backward and not with the slider");
  graph.pick("Speed", 4);
  graph.press("Next post");
  assert.ok(graph.flights.at(-1).duration < 600);

  graph.press("Live");
  const flown = graph.flights.length;
  const news = [1, 2, 3, 4].map((n) => post(`new${n}`, COORDINATOR, [BUILDER, CHECKER], "go", { at: at(8 + n) }));
  graph.update(withPosts(...news, post("last", BUILDER, [CHECKER], "go", { at: at(13) })));
  assert.ok(graph.flights.length > flown);
  assert.ok(graph.flights.filter((flight) => flight.node.parentNode).length <= 6);
  assert.deepEqual(graph.current(), [`${BUILDER}>${CHECKER}`, `${COORDINATOR}>${BUILDER}`, `${COORDINATOR}>${CHECKER}`].sort());
});

test("a flight that ends just after it was cancelled does no harm", () => {
  const panel = openGraph();
  panel.press("Previous post");
  panel.press("Next post");
  const [flight] = panel.flights;
  panel.setVisible(false);
  assert.equal(flight.isCancelled, true);
  panel.stage.removeChild = () => assert.fail("its bee is gone already");
  flight.onfinish();
});

test("with reduced motion, or without the Web Animations API, only the arrow lights up", () => {
  for (const options of [{ reducedMotion: true }, { canAnimate: false }]) {
    const graph = openGraph(options);
    assert.ok(graph.labelled("Play"), "the controls are there");
    graph.press("Play");
    assert.equal(graph.flights.length, 0);
    assert.deepEqual(graph.current(), [`${COORDINATOR}>${BUILDER}`, `${COORDINATOR}>${CHECKER}`]);
    assert.equal(graph.document.querySelectorAll(".swarm-flight").length, 0);
  }
});

test("nothing runs while the graph cannot be seen, and Play pauses", () => {
  const ways = {
    "another tab": (graph, isSeen) => graph.setVisible(isSeen),
    "a hidden page": (graph, isSeen) => graph.setPageHidden(!isSeen),
  };
  for (const [name, setSeen] of Object.entries(ways)) {
    const graph = openGraph();
    assert.ok(graph.labelled("Play"), "the controls are there");
    graph.press("Play");
    setSeen(graph, false);
    assert.equal(graph.timers(), 0, name);
    assert.equal(graph.flights.every((flight) => flight.isCancelled && !flight.node.parentNode), true, name);
    const flown = graph.flights.length;
    graph.update(withPosts(post("n5", BUILDER, [COORDINATOR], "x", { at: at(9) })));
    setSeen(graph, true);
    assert.equal(graph.timers(), 0, name);
    assert.ok(graph.labelled("Play"), name);
    assert.match(graph.status(), /^Post 1 of 9/, name);
    graph.press("Live");
    assert.ok(graph.edge(BUILDER, COORDINATOR), name);
    assert.equal(graph.flights.length, flown, name);
  }
});

test("Previous does nothing at the first post, in Live and during Play", () => {
  const panel = openGraph({ view: viewWith((snapshot) => snapshot.feed.posts.splice(1)) });
  panel.press("Previous post");
  assert.equal(panel.isLive(), true);

  panel.update(madeUpView());
  panel.press("First post");
  panel.press("Play");
  panel.press("Previous post");
  assert.ok(panel.labelled("Pause"), "it still plays");
  assert.equal(panel.timers(), 1);
});

test("the arrow of the newest post is lit after new posts came unseen, or the lit one is left out", () => {
  const newer = (n, from, to) => post(`new-${n}`, from, [to], "new", { seq: 10 + n, at: at(20 + n) });
  const [one, two] = [newer(1, BUILDER, COORDINATOR), newer(2, CHECKER, BUILDER)];
  const panel = openGraph();
  panel.update(withPosts(one));
  assert.deepEqual(panel.current(), [`${BUILDER}>${COORDINATOR}`]);
  panel.setVisible(false);
  panel.update(withPosts(one, two));
  panel.setVisible(true);
  assert.deepEqual(panel.current(), [`${CHECKER}>${BUILDER}`]);

  panel.update(withPosts(one, two, newer(3, COORDINATOR, BUILDER)));
  panel.update(withPosts(one, two));
  assert.deepEqual(panel.current(), [`${CHECKER}>${BUILDER}`]);
});

test("Play ends when the posts after its place are gone", () => {
  const panel = openGraph();
  panel.pick("Post", 3);
  panel.press("Play");
  panel.update(viewWith((snapshot) => snapshot.feed.posts.splice(3)));
  assert.ok(panel.labelled("Play"));
  assert.equal(panel.timers(), 0);
});

test("Escape in another tab keeps the choice, and a hidden member is no more described", () => {
  const panel = openGraph();
  const hint = panel.detail();
  panel.node(BUILDER).click();
  panel.setVisible(false);
  panel.document.dispatchEvent({ type: "keydown", key: "Escape" });
  panel.setVisible(true);
  assert.equal(panel.node(BUILDER).getAttribute("aria-pressed"), "true");
  panel.node(BUILDER).click();

  panel.press("First post");
  panel.node("helper").dispatchEvent({ type: "mouseenter" });
  assert.match(panel.detail(), /^helper/);
  panel.toggle("Hide inactive");
  assert.equal(panel.node("helper").hidden, true);
  assert.equal(panel.detail(), hint);
});
