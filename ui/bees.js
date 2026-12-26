(function () {
  "use strict";

  const COORDINATOR = "native:coordinator";
  const HONEY = "#C28905";
  const COLORS = [
    "#EB5247", "#1591BE", "#47982C", "#AD67E9", "#789115", "#E64D94",
    "#169886", "#7F76F4", "#279B51", "#4086F0", "#D350CF",
  ];
  const TICK_MS = 125;
  const TICKS_PER_FRAME = { working: 1, waiting: 6 };
  const INKS = { W: "#A9C4DE", E: "#FFFFFF" };
  const STRIPE_SHADE = 0.53;
  const DOTS = { done: "#22C55E", issue: "#EF4444" };
  const WIDTH = 14;
  const HEIGHT = 13;
  const DOT_CELLS = 4;

  const WINGS_UP = [
    "..WW...WW.....",
    ".WWWW.WWWW....",
    ".WWWW.WWWW....",
    "..WWW.WWW...K.",
    "...WW.WW...K..",
  ];
  const WINGS_DOWN = [
    "..............",
    "..............",
    "..............",
    ".WWWW.WWWW..K.",
    "WWWWW.WWWW.K..",
  ];
  const BODY = [
    "..BKKBBKKBBB..",
    ".BBKKBBKKBBBB.",
    "KBBKKBBKKBKEB.",
    ".BBKKBBKKBKKB.",
    ".BBKKBBKKBBBB.",
    "..BKKBBKKBBB..",
    "...K..K..K....",
  ];
  const FRAMES = [WINGS_UP, WINGS_DOWN].map((wings) =>
    [...wings, ...BODY].flatMap((line, y) =>
      [...line.matchAll(/([A-Z])\1*/g)].map(({ 0: run, 1: ink, index: x }) => ({ x, y, width: run.length, ink })),
    ),
  );

  const colors = new Map();
  let members = new Set();
  const drawings = new WeakMap();
  const reducedMotion = window.matchMedia ? window.matchMedia("(prefers-reduced-motion: reduce)") : null;
  let pixelRatio = window.devicePixelRatio;
  let isMoving = false;
  let timerId = null;
  let tick = 0;

  function hashOf(id) {
    let hash = 2166136261;
    for (const char of id) hash = Math.imul(hash ^ char.codePointAt(0), 16777619) >>> 0;
    return hash;
  }

  function pickColor(id, used) {
    const start = hashOf(id) % COLORS.length;
    const inOrder = COLORS.map((_, i) => COLORS[(start + i) % COLORS.length]);
    return inOrder.find((color) => !used.has(color)) || colors.get(id) || inOrder[0];
  }

  function setMembers(ids) {
    members = new Set(ids);
    members.delete(COORDINATOR);
    const used = new Set();
    const open = [];
    for (const id of members) {
      const color = colors.get(id);
      if (color && !used.has(color)) used.add(color);
      else open.push(id);
    }
    for (const id of open) {
      const color = pickColor(id, used);
      colors.set(id, color);
      used.add(color);
    }
  }

  function colorOf(id) {
    if (id === COORDINATOR) return HONEY;
    if (!colors.has(id)) {
      colors.set(id, pickColor(id, new Set([...members].map((member) => colors.get(member)))));
      members.add(id);
    }
    return colors.get(id);
  }

  function shadeOf(color) {
    const channels = color.match(/[0-9A-F]{2}/g).map((channel) => Math.round(parseInt(channel, 16) * STRIPE_SHADE));
    return "#" + channels.map((channel) => channel.toString(16).padStart(2, "0")).join("").toUpperCase();
  }

  function draw(canvas, frame) {
    const { context, inks, state, size } = drawings.get(canvas);
    const pixels = Math.round(size * (window.devicePixelRatio || 1));
    if (canvas.width !== pixels) canvas.width = canvas.height = pixels;
    if (!context) return;
    const cell = Math.max(1, Math.floor(pixels / WIDTH));
    const left = Math.floor((pixels - WIDTH * cell) / 2);
    const isUp = state === "working" && frame % 4 > 1;
    const top = Math.floor((pixels - HEIGHT * cell) / 2) + (isUp ? 0 : cell);
    context.clearRect(0, 0, pixels, pixels);
    for (const { x, y, width, ink } of FRAMES[frame % 2]) {
      context.fillStyle = inks[ink];
      context.fillRect(left + x * cell, top + y * cell, width * cell, cell);
    }
    if (!DOTS[state]) return;
    const side = DOT_CELLS * cell;
    context.fillStyle = DOTS[state];
    context.fillRect(pixels - side + cell, pixels - side, side - 2 * cell, side);
    context.fillRect(pixels - side, pixels - side + cell, side, side - 2 * cell);
  }

  function beesInPage() {
    return [...document.querySelectorAll("canvas[data-bee]")];
  }

  function doesMove(canvas) {
    return Boolean(TICKS_PER_FRAME[canvas.dataset.bee]);
  }

  function stop() {
    if (timerId !== null) clearInterval(timerId);
    timerId = null;
  }

  function beat() {
    const moving = beesInPage().filter(doesMove);
    if (moving.length === 0) {
      stop();
      return;
    }
    tick += 1;
    for (const canvas of moving) {
      const ticks = TICKS_PER_FRAME[canvas.dataset.bee];
      if (tick % ticks === 0 && canvas.offsetParent !== null) draw(canvas, tick / ticks);
    }
  }

  function sync(isBeeComing) {
    const isAllowed = isMoving && !document.hidden && !(reducedMotion && reducedMotion.matches);
    if (!isAllowed) stop();
    else if (timerId === null && (isBeeComing || beesInPage().some(doesMove))) timerId = setInterval(beat, TICK_MS);
  }

  function bee({ id, state, size }) {
    const canvas = document.createElement("canvas");
    const color = colorOf(id);
    canvas.className = "bee";
    canvas.setAttribute("aria-hidden", "true");
    canvas.setAttribute("data-bee", state);
    canvas.style.width = canvas.style.height = size + "px";
    canvas.style.setProperty("--bee", color);
    drawings.set(canvas, { context: canvas.getContext ? canvas.getContext("2d") : null, inks: { ...INKS, B: color, K: shadeOf(color) }, state, size });
    draw(canvas, 0);
    if (doesMove(canvas)) sync(true);
    return canvas;
  }

  function setMoving(next) {
    isMoving = Boolean(next);
    sync(false);
  }

  document.addEventListener("visibilitychange", () => sync(false));
  if (reducedMotion) reducedMotion.addEventListener("change", () => sync(false));
  window.addEventListener("resize", () => {
    if (window.devicePixelRatio === pixelRatio) return;
    pixelRatio = window.devicePixelRatio;
    for (const canvas of beesInPage()) draw(canvas, 0);
  });

  window.IgnisBees = { colorOf, setMembers, bee, setMoving };
})();
