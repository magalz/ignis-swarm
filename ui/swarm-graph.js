(function () {
  "use strict";

  const controlsRoot = document.getElementById("swarm-graph-controls");
  const stage = document.getElementById("swarm-graph-stage");
  const svg = document.getElementById("swarm-graph-svg");
  const nodesRoot = document.getElementById("swarm-graph-nodes");
  const legendRoot = document.getElementById("swarm-graph-legend");

  const DEFAULT_WIDTH = 380;
  const COMPACT_FROM = 13;
  const SHORT_NAME = 8;
  const NODE_GAP = 12;
  const STAGE_EDGE = 8;
  const MIN_RADIUS_Y = 120;
  const MAX_RADIUS_X = 320;
  const MAX_SLIMNESS = 8;
  const ARC_SAMPLES = 360;
  const MAX_LINE_WIDTH = 5;
  const POST_SIGNS = 200;
  const EVEN_GAP_MS = 1000;
  const MEDIAN_GAP_MS = 600;
  const MIN_GAP_MS = 100;
  const MAX_GAP_MS = 2000;
  const FLIGHT_MS = 600;
  const FLIGHT_BEE = 20;
  const MAX_FLIGHTS = 6;
  const HINT = "Arrows go from the author of a post to its recipients. A dashed ring marks an author with a post for nobody.";
  const ICONS = {
    first: "M3 3h2v10H3zM13 3v10L6 8z",
    previous: "M11 3v10L4 8z",
    play: "M5 3v10l8-5z",
    pause: "M4 3h3v10H4zM9 3h3v10H9z",
    next: "M5 3v10l7-5z",
  };

  const nodes = new Map();
  const edges = new Map();
  const flights = new Map();

  let view = { swarm: null, members: [], posts: [], leftOut: 0 };
  let lastSignature = null;
  let isVisible = false;
  let isPlaying = false;
  let timer = null;
  let replayKey = null;
  let arrivedKeys = new Set();
  let pacing = "even";
  let speed = 1;
  let hidesInactive = false;
  let expandsAll = false;
  let selectedId = null;
  let hoveredId = null;
  let focusedId = null;
  let drawnWidth = 0;
  let places = { key: "", height: 0, positions: new Map() };

  function el(tag, { className, text, attrs, on } = {}, children = []) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    for (const [name, value] of Object.entries(attrs || {})) node.setAttribute(name, value);
    for (const [type, fn] of Object.entries(on || {})) node.addEventListener(type, fn);
    for (const child of children) node.appendChild(child);
    return node;
  }

  function svgEl(tag, attrs, children = []) {
    const node = document.createElementNS(svg.namespaceURI, tag);
    for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, value);
    for (const child of children) node.appendChild(child);
    return node;
  }

  function nodeSize(count) {
    return count < COMPACT_FROM
      ? { width: 84, height: 60, bee: 36, isCompact: false }
      : { width: 56, height: 44, bee: 26, isCompact: true };
  }

  function makeRing(radiusX, radiusY) {
    const points = Array.from({ length: ARC_SAMPLES + 1 }, (_, i) => {
      const angle = (i / ARC_SAMPLES) * 2 * Math.PI - Math.PI / 2;
      return { x: Math.cos(angle) * radiusX, y: Math.sin(angle) * radiusY };
    });
    const lengths = [0];
    for (let i = 1; i <= ARC_SAMPLES; i += 1) {
      lengths.push(lengths[i - 1] + Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y));
    }
    return { points, lengths, around: lengths[ARC_SAMPLES] };
  }

  function ringPoints({ points, lengths, around }, count, offset) {
    let sample = 0;
    return Array.from({ length: count }, (_, i) => {
      const wanted = ((i + offset) / count) * around;
      while (lengths[sample + 1] < wanted) sample += 1;
      const [a, b] = [points[sample], points[sample + 1]];
      const part = (wanted - lengths[sample]) / (lengths[sample + 1] - lengths[sample]);
      return { x: Math.round(a.x + (b.x - a.x) * part), y: Math.round(a.y + (b.y - a.y) * part) };
    });
  }

  function fillRing(ring, count, placed, pitch) {
    const isFree = (point, others) => !others.some((other) => Math.abs(point.x - other.x) < pitch.x && Math.abs(point.y - other.y) < pitch.y);
    for (const offset of [0, 0.5]) {
      const points = ringPoints(ring, count, offset);
      if (points.every((point, i) => isFree(point, [...placed, ...points.slice(i + 1)]))) return points;
    }
    const points = [];
    for (const { x, y } of ring.points.slice(0, ARC_SAMPLES / 2 + 1)) {
      for (const side of [1, -1]) {
        const point = { x: Math.round(x) * side, y: Math.round(y) };
        if (points.length < count && isFree(point, [...placed, ...points])) points.push(point);
      }
    }
    return points;
  }

  function placeAround(count, minRadiusX, size) {
    const pitch = { x: size.width + NODE_GAP, y: size.height + NODE_GAP };
    for (let radiusY = MIN_RADIUS_Y; ; radiusY += 8) {
      const radiusX = Math.max(minRadiusX, Math.round(radiusY / MAX_SLIMNESS));
      const points = [];
      for (let i = 0; radiusX - i * pitch.x >= 0 && radiusY - i * pitch.y >= pitch.y && points.length < count; i += 1) {
        const ring = makeRing(radiusX - i * pitch.x, radiusY - i * pitch.y);
        points.push(...fillRing(ring, count - points.length, [{ x: 0, y: 0 }, ...points], pitch));
      }
      if (points.length === count) return { points, radiusX, radiusY };
    }
  }

  function layout(members, width) {
    const size = nodeSize(members.length);
    const middle = members.find((member) => member.group === "coordinator");
    const others = members
      .filter((member) => member !== middle)
      .map((member) => member.id)
      .sort();
    const widest = Math.min(width / 2 - size.width / 2 - STAGE_EDGE, MAX_RADIUS_X);
    const { points, radiusX, radiusY } = placeAround(others.length, Math.max(widest, size.width + 2 * NODE_GAP), size);
    const center = {
      x: Math.round(Math.max(width / 2, radiusX + size.width / 2 + STAGE_EDGE)),
      y: radiusY + size.height / 2 + STAGE_EDGE,
    };
    const positions = new Map(others.map((id, i) => [id, { x: center.x + points[i].x, y: center.y + points[i].y }]));
    if (middle) positions.set(middle.id, center);
    return { height: center.y * 2, positions };
  }

  function broadcastRecipients(sender, members) {
    return members.map((member) => member.id).filter((id) => id !== sender && id !== "user");
  }

  function recipientsOf(post, members, isExpanded) {
    return new Set([...post.to, ...(post.toAll && isExpanded ? broadcastRecipients(post.from, members) : [])]);
  }

  function edgeKey(from, to) {
    return JSON.stringify([from, to]);
  }

  function graphUpTo(posts, count, members, isExpanded) {
    const found = new Map();
    const broadcasts = new Map();
    const asides = new Set();
    const active = new Set();
    for (const post of posts.slice(0, count)) {
      active.add(post.from);
      if (post.toAll) broadcasts.set(post.from, (broadcasts.get(post.from) || 0) + 1);
      else if (post.to.length === 0) asides.add(post.from);
      for (const id of post.to) active.add(id);
      for (const to of recipientsOf(post, members, isExpanded)) {
        const key = edgeKey(post.from, to);
        const edge = found.get(key) || { key, from: post.from, to, count: 0, isBroadcast: true };
        edge.count += 1;
        if (post.to.includes(to)) edge.isBroadcast = false;
        found.set(key, edge);
      }
    }
    return { edges: [...found.values()], broadcasts, asides, active };
  }

  function replayDelays(posts, pace, rate) {
    const gaps = posts.slice(1).map((post, i) => {
      const gap = Date.parse(post.at) - Date.parse(posts[i].at);
      return gap > 0 ? gap : 0;
    });
    if (pace === "even") return gaps.map(() => EVEN_GAP_MS / rate);
    const sorted = gaps.filter(Boolean).sort((a, b) => a - b);
    const scale = MEDIAN_GAP_MS / (sorted[Math.floor((sorted.length - 1) / 2)] || 1);
    return gaps.map((gap) => Math.min(MAX_GAP_MS, Math.max(MIN_GAP_MS, gap * scale)) / rate);
  }

  function edgePoint(node, towards, size, gap) {
    const dx = towards.x - node.x;
    const dy = towards.y - node.y;
    const reach = Math.min(size.width / 2 / Math.abs(dx), size.height / 2 / Math.abs(dy)) + gap / Math.hypot(dx, dy);
    return { x: node.x + dx * reach, y: node.y + dy * reach };
  }

  function curveBetween(from, to, size) {
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const bend = Math.min(0.16, 36 / Math.hypot(dx, dy));
    const control = { x: (from.x + to.x) / 2 - dy * bend, y: (from.y + to.y) / 2 + dx * bend };
    return { start: edgePoint(from, control, size, 1), control, end: edgePoint(to, control, size, 2) };
  }

  function curvePoint({ start, control, end }, t) {
    const along = (axis) => (1 - t) ** 2 * start[axis] + 2 * t * (1 - t) * control[axis] + t ** 2 * end[axis];
    return { x: along("x"), y: along("y") };
  }

  function pair({ x, y }) {
    return x.toFixed(1) + " " + y.toFixed(1);
  }

  function clock(at) {
    const time = new Date(at);
    return [time.getHours(), time.getMinutes()].map((part) => String(part).padStart(2, "0")).join(":");
  }

  function duration(ms) {
    const seconds = Math.round(ms / 1000);
    const parts = [
      [Math.floor(seconds / 86400), "d"],
      [Math.floor(seconds / 3600) % 24, "h"],
      [Math.floor(seconds / 60) % 60, "m"],
      [seconds % 60, "s"],
    ];
    const first = parts.findIndex(([value]) => value > 0);
    return (first < 0 ? parts.slice(3) : parts.slice(first, first + 2)).map(([value, unit]) => value + unit).join(" ");
  }

  function isLive() {
    return replayKey === null;
  }

  function position() {
    return isLive() ? view.posts.length - 1 : view.posts.findIndex((post) => post.key === replayKey);
  }

  function isShown() {
    return isVisible && !document.hidden;
  }

  function statusText() {
    const { posts, leftOut } = view;
    if (posts.length === 0) return "No posts yet.";
    if (!isLive()) {
      const { at } = posts[position()];
      return "Post " + (position() + 1) + " of " + posts.length + (at ? " · " + clock(at) : "");
    }
    const times = posts.filter((post) => post.at).map((post) => Date.parse(post.at));
    const over = times.length > 1 ? " over " + duration(times.at(-1) - times[0]) : "";
    const missing = leftOut > 0 ? " · " + leftOut + (leftOut === 1 ? " earlier post" : " earlier posts") + " not shown" : "";
    return posts.length + (posts.length === 1 ? " post" : " posts") + over + missing;
  }

  function memberFacts(member) {
    return [member.name, member.state, member.model].filter(Boolean);
  }

  function makeBee(options) {
    if (window.IgnisBees) return window.IgnisBees.bee(options);
    const dot = el("span", { className: "swarm-dot", attrs: { "aria-hidden": "true" } });
    dot.style.width = dot.style.height = Math.round(options.size / 2) + "px";
    return dot;
  }

  function select(id) {
    selectedId = id;
    draw();
  }

  function makeNode(id) {
    const setHovered = (value) => () => {
      hoveredId = value;
      drawDetail();
    };
    const setFocused = (value) => () => {
      focusedId = value;
      drawDetail();
    };
    const bee = el("span", { className: "swarm-node-bee" });
    const name = el("span", { className: "swarm-node-name" });
    const badge = el("span", { className: "swarm-node-badge" });
    const node = el(
      "button",
      {
        className: "swarm-node",
        attrs: { type: "button", "data-id": id },
        on: {
          click: () => select(selectedId === id ? null : id),
          mouseenter: setHovered(id),
          mouseleave: setHovered(null),
          focus: setFocused(id),
          blur: setFocused(null),
        },
      },
      [bee, name, badge],
    );
    nodesRoot.appendChild(node);
    return { node, bee, name, badge, drawnBee: "" };
  }

  function drawNodes(size, graph, isHidden, isLinked) {
    for (const member of view.members) {
      if (!nodes.has(member.id)) nodes.set(member.id, makeNode(member.id));
      const parts = nodes.get(member.id);
      const { node, bee, name, badge } = parts;
      const { x, y } = places.positions.get(member.id);
      node.style.width = size.width + "px";
      node.style.height = size.height + "px";
      node.style.left = x - size.width / 2 + "px";
      node.style.top = y - size.height / 2 + "px";
      node.hidden = isHidden(member);
      node.title = memberFacts(member).join(" · ");
      node.setAttribute("aria-label", memberFacts(member).join(", "));
      node.setAttribute("aria-pressed", String(selectedId === member.id));
      node.classList.toggle("is-compact", size.isCompact);
      node.classList.toggle("is-dim", !isLinked(member.id));
      node.classList.toggle("has-aside", graph.asides.has(member.id));
      name.textContent = size.isCompact ? Array.from(member.name).slice(0, SHORT_NAME).join("") : member.name;
      const broadcasts = graph.broadcasts.get(member.id);
      badge.textContent = broadcasts ? "@all " + broadcasts : "";
      badge.hidden = !broadcasts;
      const wantedBee = member.beeState + size.bee;
      if (parts.drawnBee !== wantedBee) {
        parts.drawnBee = wantedBee;
        bee.replaceChildren(makeBee({ id: member.id, state: member.beeState, size: size.bee }));
      }
    }
    for (const [id, { node }] of nodes) {
      if (places.positions.has(id)) continue;
      nodesRoot.removeChild(node);
      nodes.delete(id);
    }
  }

  function makeEdge({ from, to }) {
    const line = svgEl("path", { class: "swarm-edge-line" });
    const head = svgEl("path", { class: "swarm-edge-head" });
    const label = svgEl("text", { class: "swarm-edge-count" });
    const node = svgEl("g", { class: "swarm-edge", "data-from": from, "data-to": to }, [line, head, label]);
    svg.appendChild(node);
    return { node, line, head, label };
  }

  function drawEdges(shownEdges, size, currentKeys) {
    const drawn = new Set(shownEdges.map((edge) => edge.key));
    for (const edge of shownEdges) {
      if (!edges.has(edge.key)) edges.set(edge.key, makeEdge(edge));
      const parts = edges.get(edge.key);
      const { node, line, head, label } = parts;
      const curve = curveBetween(places.positions.get(edge.from), places.positions.get(edge.to), size);
      const { control, end } = curve;
      const lineWidth = Math.min(1.2 + (edge.count - 1) * 0.6, MAX_LINE_WIDTH);
      const length = 5 + lineWidth;
      const far = Math.hypot(end.x - control.x, end.y - control.y);
      const unit = { x: (end.x - control.x) / far, y: (end.y - control.y) / far };
      const base = { x: end.x - unit.x * length, y: end.y - unit.y * length };
      const wing = (side) => ({ x: base.x - unit.y * side * length * 0.5, y: base.y + unit.x * side * length * 0.5 });
      parts.curve = curve;
      line.setAttribute("d", "M " + pair(curve.start) + " Q " + pair(control) + " " + pair(base));
      line.setAttribute("stroke-width", lineWidth.toFixed(1));
      head.setAttribute("d", "M " + pair(end) + " L " + pair(wing(1)) + " L " + pair(wing(-1)) + " Z");
      const middle = curvePoint(curve, 0.5);
      label.setAttribute("x", (middle.x - unit.y * 8).toFixed(1));
      label.setAttribute("y", (middle.y + unit.x * 8).toFixed(1));
      label.textContent = edge.count > 1 ? String(edge.count) : "";
      const isLinked = selectedId === edge.from || selectedId === edge.to;
      node.classList.toggle("is-broadcast", edge.isBroadcast);
      node.classList.toggle("is-current", currentKeys.has(edge.key));
      node.classList.toggle("is-lit", isLinked);
      node.classList.toggle("is-dim", selectedId !== null && !isLinked);
      if (currentKeys.has(edge.key)) svg.appendChild(node);
    }
    for (const [key, { node }] of edges) {
      if (drawn.has(key)) continue;
      svg.removeChild(node);
      edges.delete(key);
    }
  }

  function draw() {
    if (!isShown()) return;
    const { members, posts } = view;
    drawnWidth = stage.clientWidth || DEFAULT_WIDTH;
    const placesKey = JSON.stringify([drawnWidth, members.map((member) => [member.id, member.group === "coordinator"])]);
    if (places.key !== placesKey) places = { key: placesKey, ...layout(members, drawnWidth) };
    stage.style.height = places.height + "px";

    const size = nodeSize(members.length);
    const graph = graphUpTo(posts, position() + 1, members, expandsAll);
    const isHidden = (member) => hidesInactive && !graph.active.has(member.id) && !(isLive() && member.group === "active");
    const shownIds = new Set(members.filter((member) => !isHidden(member)).map((member) => member.id));
    if (!shownIds.has(selectedId)) selectedId = null;
    if (!shownIds.has(hoveredId)) hoveredId = null;
    if (!shownIds.has(focusedId)) focusedId = null;
    const shownEdges = graph.edges.filter((edge) => shownIds.has(edge.from) && shownIds.has(edge.to));
    const linked = new Set([selectedId]);
    for (const { from, to } of shownEdges) {
      if (from === selectedId) linked.add(to);
      if (to === selectedId) linked.add(from);
    }
    const currentKeys = new Set(
      currentPosts().flatMap((post) => [...recipientsOf(post, members, expandsAll)].map((to) => edgeKey(post.from, to))),
    );
    drawNodes(size, graph, isHidden, (id) => selectedId === null || linked.has(id));
    drawEdges(shownEdges, size, currentKeys);
    drawControls();
    drawPost();
    drawDetail();
  }

  function currentPosts() {
    const arrived = view.posts.filter((post) => arrivedKeys.has(post.key));
    return arrived.length > 0 ? arrived : view.posts.slice(position()).slice(0, 1);
  }

  function endFlight(animation) {
    const bee = flights.get(animation);
    if (!bee) return;
    flights.delete(animation);
    stage.removeChild(bee);
  }

  function cancelFlights() {
    for (const animation of [...flights.keys()]) {
      endFlight(animation);
      animation.cancel();
    }
  }

  function flyAlong(id, curve) {
    const bee = makeBee({ id, state: "working", size: FLIGHT_BEE });
    if (typeof bee.animate !== "function") return;
    bee.classList.add("swarm-flight");
    bee.setAttribute("aria-hidden", "true");
    stage.appendChild(bee);
    const frames = Array.from({ length: 9 }, (_, i) => {
      const { x, y } = curvePoint(curve, i / 8);
      return { transform: "translate(" + (x - FLIGHT_BEE / 2).toFixed(1) + "px, " + (y - FLIGHT_BEE / 2).toFixed(1) + "px)" };
    });
    const animation = bee.animate(frames, { duration: FLIGHT_MS / Math.max(1, speed), easing: "ease-in-out" });
    flights.set(animation, bee);
    animation.onfinish = () => endFlight(animation);
  }

  function fly() {
    if (!isShown() || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    for (const post of currentPosts()) {
      for (const to of recipientsOf(post, view.members, expandsAll)) {
        const edge = edges.get(edgeKey(post.from, to));
        if (edge && flights.size < MAX_FLIGHTS) flyAlong(post.from, edge.curve);
      }
    }
  }

  function stopTimer() {
    clearTimeout(timer);
    timer = null;
  }

  function pause() {
    isPlaying = false;
    stopTimer();
  }

  function schedule() {
    stopTimer();
    if (!isPlaying) return;
    if (position() >= view.posts.length - 1) {
      isPlaying = false;
      return;
    }
    timer = setTimeout(() => moveTo(position() + 1, { canFly: true }), replayDelays(view.posts, pacing, speed)[position()]);
  }

  function moveTo(index, { canFly }) {
    if (!view.posts[index]) return;
    replayKey = view.posts[index].key;
    arrivedKeys = new Set();
    schedule();
    draw();
    if (canFly) fly();
  }

  function step(index, canFly) {
    pause();
    moveTo(index, { canFly });
  }

  function togglePlay() {
    if (view.posts.length === 0) return;
    isPlaying = !isPlaying;
    if (isPlaying && position() === view.posts.length - 1) {
      moveTo(0, { canFly: true });
      return;
    }
    schedule();
    draw();
  }

  function goLive() {
    pause();
    replayKey = null;
    arrivedKeys = new Set();
    draw();
  }

  function iconButton(label, icon, onClick) {
    const path = svgEl("path", { d: ICONS[icon] });
    const node = el(
      "button",
      { className: "btn swarm-graph-button", attrs: { type: "button", "aria-label": label, title: label }, on: { click: onClick } },
      [svgEl("svg", { viewBox: "0 0 16 16", "aria-hidden": "true" }, [path])],
    );
    return { node, path };
  }

  function checkbox(label, onChange) {
    const input = el("input", { attrs: { type: "checkbox", "aria-label": label }, on: { change: () => onChange(input.checked) } });
    return el("label", { className: "swarm-graph-switch" }, [input, el("span", { text: label })]);
  }

  function picker(label, options, value, onChange) {
    const node = el("select", { className: "swarm-select", attrs: { "aria-label": label, title: label }, on: { change: () => onChange(node.value) } });
    for (const [optionValue, text] of options) node.appendChild(el("option", { text, attrs: { value: optionValue } }));
    node.value = value;
    return node;
  }

  const first = iconButton("First post", "first", () => step(0, false));
  const previous = iconButton("Previous post", "previous", () => {
    if (position() > 0) step(position() - 1, false);
  });
  const play = iconButton("Play", "play", togglePlay);
  const next = iconButton("Next post", "next", () => {
    if (position() < view.posts.length - 1) step(position() + 1, true);
  });
  const slider = el("input", {
    className: "swarm-graph-slider",
    attrs: { type: "range", "aria-label": "Post", step: "1" },
    on: { input: () => step(Number(slider.value) - 1, false) },
  });
  const live = el("button", { className: "btn swarm-graph-live", text: "Live", attrs: { type: "button", "aria-label": "Live" }, on: { click: goLive } });
  const status = el("div", { className: "swarm-graph-status" });
  controlsRoot.replaceChildren(
    el("div", { className: "swarm-graph-row" }, [first.node, previous.node, play.node, next.node, slider, live]),
    status,
    el("div", { className: "swarm-graph-row" }, [
      checkbox("Hide inactive", (isOn) => {
        hidesInactive = isOn;
        draw();
      }),
      checkbox("Expand @all", (isOn) => {
        expandsAll = isOn;
        draw();
      }),
      picker("Pacing", [["even", "Even"], ["real", "Real time"]], pacing, (value) => {
        pacing = value;
        schedule();
      }),
      picker("Speed", [["0.5", "0.5x"], ["1", "1x"], ["2", "2x"], ["4", "4x"]], "1", (value) => {
        speed = Number(value);
        schedule();
      }),
    ]),
  );

  const postAuthor = el("span", { className: "swarm-graph-post-author" });
  const postRecipients = el("span", { className: "swarm-graph-post-to" });
  const postText = el("p", { className: "swarm-graph-post-text" });
  const postBox = el("div", { className: "swarm-graph-post" }, [postAuthor, postRecipients, postText]);
  const detail = el("p", { className: "swarm-graph-detail" });
  legendRoot.replaceChildren(detail, postBox);

  function drawControls() {
    const count = view.posts.length;
    const text = statusText();
    const setOff = ({ node }, isOff) => node.setAttribute("aria-disabled", String(isOff));
    setOff(first, count === 0);
    setOff(previous, position() < 1);
    setOff(play, count === 0);
    setOff(next, position() >= count - 1);
    play.node.setAttribute("aria-label", isPlaying ? "Pause" : "Play");
    play.node.title = isPlaying ? "Pause" : "Play";
    play.path.setAttribute("d", isPlaying ? ICONS.pause : ICONS.play);
    slider.min = "1";
    slider.max = String(Math.max(1, count));
    slider.value = String(position() + 1);
    slider.disabled = count === 0;
    slider.setAttribute("aria-valuetext", isLive() ? "Live, " + text : text);
    live.setAttribute("aria-pressed", String(isLive()));
    status.setAttribute("aria-live", isLive() || isPlaying ? "off" : "polite");
    status.textContent = text;
  }

  function drawPost() {
    postBox.hidden = isLive();
    if (isLive()) return;
    const post = view.posts[position()];
    const nameOf = (id) => view.members.find((member) => member.id === id).name;
    const recipients = [...(post.toAll ? ["@all"] : []), ...post.to.map(nameOf)];
    const signs = Array.from(post.text);
    postAuthor.textContent = nameOf(post.from);
    postRecipients.textContent = recipients.length > 0 ? " → " + recipients.join(", ") : "";
    postText.textContent = signs.slice(0, POST_SIGNS).join("") + (signs.length > POST_SIGNS ? "…" : "");
  }

  function drawDetail() {
    const id = hoveredId ?? focusedId ?? selectedId;
    const member = view.members.find((candidate) => candidate.id === id);
    detail.textContent = member ? memberFacts(member).join(" · ") : HINT;
  }

  function signatureOf({ swarm, members, posts, leftOut }) {
    return JSON.stringify([
      swarm && swarm.id,
      leftOut,
      members.map(({ id, name, state, group, beeState, model }) => [id, name, state, group, beeState, model]),
      posts.map(({ key, from, to, toAll, at, text }) => [key, from, to, toAll, at, text]),
    ]);
  }

  function keepReplayPost(before) {
    const keys = new Set(view.posts.map((post) => post.key));
    if (keys.has(replayKey)) return;
    const at = before.posts.findIndex((post) => post.key === replayKey);
    const kept = before.posts.slice(0, at).findLast((post) => keys.has(post.key)) || view.posts[0];
    replayKey = kept ? kept.key : null;
    if (!kept) pause();
  }

  function arrivals(before) {
    const known = new Set(before.posts.map((post) => post.key));
    const oldest = view.posts.findIndex((post) => known.has(post.key));
    return view.posts.slice(oldest + 1).filter((post) => !known.has(post.key));
  }

  function update(nextView) {
    const signature = signatureOf(nextView);
    if (signature === lastSignature) return;
    const isOtherSwarm = lastSignature === null || view.swarm?.id !== nextView.swarm?.id;
    const before = view;
    lastSignature = signature;
    view = nextView;
    if (isOtherSwarm) {
      cancelFlights();
      selectedId = null;
      goLive();
      return;
    }
    if (!isLive()) {
      keepReplayPost(before);
      if (position() >= view.posts.length - 1) pause();
      draw();
      return;
    }
    const arrived = isShown() ? arrivals(before) : [];
    if (arrived.length > 0) arrivedKeys = new Set(arrived.map((post) => post.key));
    draw();
    if (arrived.length > 0) fly();
  }

  function showOrRest() {
    if (isShown()) {
      draw();
      return;
    }
    pause();
    cancelFlights();
    arrivedKeys = new Set();
  }

  function setVisible(isNowVisible) {
    if (isVisible === isNowVisible) return;
    isVisible = isNowVisible;
    showOrRest();
  }

  function followWidth() {
    if (!isShown() || !stage.clientWidth || stage.clientWidth === drawnWidth) return;
    cancelFlights();
    draw();
  }

  document.addEventListener("visibilitychange", showOrRest);
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && selectedId !== null && isShown()) select(null);
  });
  stage.addEventListener("click", (event) => {
    const isBeside = event.target === nodesRoot || !nodesRoot.contains(event.target);
    if (isBeside && selectedId !== null) select(null);
  });
  if (window.ResizeObserver) new window.ResizeObserver(followWidth).observe(stage);
  else window.addEventListener("resize", followWidth);

  window.IgnisSwarmGraph = { update, setVisible, parts: { nodeSize, layout, graphUpTo, replayDelays } };
})();
