(function () {
  "use strict";

  const panel = window.IgnisPanel;
  const bees = window.IgnisBees;
  const { el, put, arrange, keepFocus } = panel.dom;

  const USER = "user";
  const COORDINATOR = "native:coordinator";
  const TABS = ["board", "members", "graph"];
  const BEE_PX = 32;
  const CUT_LINES = 3;
  const CHARS_PER_LINE = 60;
  const END_PX = 8;
  const MAX_OPEN_FINISHED = 6;
  const MAX_UNSEARCHED_MEMBERS = 8;
  const WORK_CHARS = 160;
  const STOP_QUESTION_MS = 5000;
  const STATES = {
    working: ["active", "working"],
    starting: ["active", "working"],
    running: ["active", "working"],
    waiting: ["standby", "waiting"],
    passed: ["done", "done"],
    stopped: ["done", "done"],
    handoff: ["done", "done"],
    cancelled: ["done", "done"],
    error: ["done", "issue"],
    blocked: ["done", "issue"],
    issues: ["done", "issue"],
  };
  const STATE_WORDS = { handoff: "Handed over", issues: "Found issues" };
  const GROUPS = [
    ["coordinator", "Coordinator"],
    ["active", "Active"],
    ["standby", "Standing by"],
    ["done", "Finished"],
  ];
  const SOURCES = [
    { value: "", label: "All sources" },
    { value: "native", label: "Native" },
    { value: "deepseek", label: "Plugin" },
    { value: "reviewer", label: "Reviewer" },
  ];
  const LIST_LINE = /^(\s*)(?:[-*•]|(\d{1,3})[.)])\s+(\S.*)$/;
  const FENCE_LINE = /^\s*```/;
  const INLINE = /`([^`\n]+)`|\*\*(?=\S)([^\n]{1,500}?)(?<=\S)\*\*|(?<![\p{L}\p{N}_])@([\p{L}\p{N}_][\p{L}\p{N}_.:-]{0,79})/gu;

  const elTitle = document.getElementById("swarm-title");
  const elPicker = document.getElementById("swarm-picker");
  const elLive = document.getElementById("swarm-live");
  const tabs = Object.fromEntries(TABS.map((name) => [name, document.getElementById("swarm-tab-" + name)]));
  const panes = Object.fromEntries(TABS.map((name) => [name, document.getElementById("swarm-pane-" + name)]));

  let view = null;
  let byId = new Map();
  let isVisible = false;
  let activeTab = "board";

  function button(text, onClick, className = "btn") {
    return el("button", { className, text, attrs: { type: "button" }, on: { click: onClick } });
  }

  function fillOptions(select, options, value) {
    const look = JSON.stringify(options);
    if (select.dataset.look !== look) {
      select.dataset.look = look;
      select.replaceChildren(...options.map((option) => el("option", { text: option.label, attrs: { value: option.value } })));
      options.forEach((option, i) => {
        select.children[i].value = option.value;
      });
    }
    if (select.value !== value) select.value = value;
  }

  function dateOf(iso) {
    const date = iso ? new Date(iso) : null;
    return date && !Number.isNaN(date.getTime()) ? date : null;
  }

  function clock(iso) {
    const date = dateOf(iso);
    return date ? [date.getHours(), date.getMinutes()].map((part) => String(part).padStart(2, "0")).join(":") : "";
  }

  function fullDate(iso) {
    const date = dateOf(iso);
    return date ? date.toLocaleString() : "";
  }

  function countText(count, one, many) {
    return count + " " + (count === 1 ? one : many);
  }

  function handleOf(member) {
    return member.id === USER ? member.name : "@" + member.name;
  }

  function stateWord(state) {
    if (!state) return "";
    return STATE_WORDS[state] || state[0].toUpperCase() + state.slice(1);
  }

  function makeMember(id, worker) {
    const [prefix, ...rest] = id.split(":");
    const isPrefixed = rest.length > 0 && (prefix === "native" || prefix === "reviewer");
    const isCoordinator = id === COORDINATOR || worker?.role === "coordinator";
    const [group, beeState] = (Object.hasOwn(STATES, worker?.state) && STATES[worker.state]) || ["standby", "waiting"];
    return {
      id,
      name: id === USER ? "You" : String(worker?.displayName || (isPrefixed ? rest.join(":") : id)),
      source: worker?.source || (isPrefixed ? prefix : id === USER ? USER : "deepseek"),
      role: worker?.role || (isCoordinator ? "coordinator" : id === USER ? USER : "worker"),
      state: worker?.state || null,
      group: isCoordinator ? "coordinator" : group,
      beeState,
      model: worker?.model || null,
      worker: worker || null,
    };
  }

  function makeView({ swarm, workers, feed }) {
    const workerById = new Map((workers || []).map((worker) => [worker.id, worker]));
    const ids = new Set([...feed.memberIds, ...feed.posts.flatMap((post) => [post.from, ...post.to])]);
    const all = [...ids].map((id) => makeMember(id, workerById.get(id)));
    const isFirst = (member) => member.group === "coordinator";
    return {
      swarm: swarm || null,
      members: [...all.filter(isFirst), ...all.filter((member) => !isFirst(member))],
      posts: feed.posts,
      leftOut: feed.leftOut || 0,
    };
  }

  function mentionName(token, names) {
    let name = token;
    while (!names.has(name)) {
      const shorter = name.replace(/(?::[^:]*|[.-])$/, "");
      if (shorter === name) return "";
      name = shorter;
    }
    return name;
  }

  function inlineNodes(text, names) {
    const nodes = [];
    let shown = 0;
    for (const { 0: whole, 1: code, 2: bold, 3: token, index } of text.matchAll(INLINE)) {
      let node;
      let end = index + whole.length;
      if (code) {
        node = el("code", { text: code });
      } else if (bold) {
        node = el("strong");
        node.replaceChildren(...inlineNodes(bold, names));
      } else {
        const name = mentionName(token, names);
        if (!name) continue;
        node = el("span", { className: "swarm-mention", text: "@" + name });
        if (names.get(name)) node.style.setProperty("--bee", bees.colorOf(names.get(name)));
        end = index + 1 + name.length;
      }
      if (index > shown) nodes.push(text.slice(shown, index));
      nodes.push(node);
      shown = end;
    }
    if (shown < text.length) nodes.push(text.slice(shown));
    return nodes;
  }

  function decorate(node, names) {
    const parts = [...(node.childNodes || node.children)];
    const nodes =
      parts.length === 0
        ? inlineNodes(node.textContent, names)
        : parts.flatMap((part) => (part.tagName === "SPAN" ? [decorate(part, names)] : inlineNodes(part.textContent, names)));
    if (nodes.some((part) => typeof part !== "string")) node.replaceChildren(...nodes);
    return node;
  }

  function richText(node, value, names) {
    const lines = String(value).replace(/\r\n?/g, "\n").split("\n");
    let paragraph = [];
    let list = null;
    const block = (tag, text) => {
      const part = el(tag);
      panel.setText(part, text);
      return decorate(part, names);
    };
    const endParagraph = () => {
      const first = paragraph.findIndex((line) => line.trim());
      const last = paragraph.findLastIndex((line) => line.trim());
      if (first >= 0) node.appendChild(block("p", paragraph.slice(first, last + 1).join("\n")));
      paragraph = [];
    };
    for (let i = 0; i < lines.length; i += 1) {
      const item = LIST_LINE.exec(lines[i]);
      if (item) {
        const [, indent, number, text] = item;
        const tag = number ? "OL" : "UL";
        endParagraph();
        if (!list || list.tagName !== tag) list = node.appendChild(el(tag.toLowerCase()));
        const line = block("li", text);
        if (number) line.value = Number(number);
        line.style.marginLeft = Math.min(3, Math.floor(indent.length / 2)) + "em";
        list.appendChild(line);
        continue;
      }
      list = null;
      if (!FENCE_LINE.test(lines[i])) {
        paragraph.push(lines[i]);
        continue;
      }
      endParagraph();
      const start = i + 1;
      i = start;
      while (i < lines.length && !FENCE_LINE.test(lines[i])) i += 1;
      node.appendChild(el("pre", { text: lines.slice(start, i).join("\n") }));
    }
    endParagraph();
  }

  function paintBee(holder, member) {
    const look = member.beeState + " " + bees.colorOf(member.id);
    if (holder.dataset.look === look) return;
    holder.dataset.look = look;
    holder.replaceChildren(bees.bee({ id: member.id, state: member.beeState, size: BEE_PX }));
  }

  function isLong(text) {
    const count = text.split("\n").reduce((sum, line) => sum + Math.max(1, Math.ceil(line.length / CHARS_PER_LINE)), 0);
    return count > CUT_LINES;
  }

  function postRow(key) {
    const holder = el("span", { className: "swarm-bee" });
    const head = el("div", { className: "swarm-post-head" });
    const body = el("div", { className: "swarm-post-body" }, [head]);
    const node = el("li", { className: "swarm-post", attrs: { "data-key": key } }, [holder, body]);
    let headLook = null;
    let textLook = null;
    let isOpen = false;

    function paintHead(post, author, recipients) {
      const mark = post.source === "native" ? "" : panel.sourceLabel({ source: post.source }) + " · " + post.kind;
      const when = [post.seq === null ? "" : "#" + post.seq, clock(post.at)].filter(Boolean).join(" · ");
      const parts = [
        el("strong", { className: "swarm-from", text: handleOf(author) }),
        recipients && el("span", { className: "swarm-to", text: "→ " + recipients, attrs: { title: recipients } }),
        mark && el("span", { className: "swarm-mark", text: mark }),
        when && el("time", { className: "swarm-when", text: when, attrs: { title: fullDate(post.at) } }),
      ];
      head.replaceChildren(...parts.filter(Boolean));
    }

    function paintText(post, names) {
      const text = el("div", { className: "swarm-text" });
      richText(text, post.text, names);
      const parts = [head, text];
      if (isLong(post.text)) {
        const paintCut = () => {
          text.classList.toggle("is-cut", !isOpen);
          more.textContent = isOpen ? "Show less" : "Show more";
          more.setAttribute("aria-expanded", String(isOpen));
        };
        const flip = () => {
          isOpen = !isOpen;
          paintCut();
        };
        const more = button("", flip, "swarm-more");
        paintCut();
        parts.push(more);
      }
      body.replaceChildren(...parts);
    }

    function update(post) {
      const author = byId.get(post.from);
      const to = post.to.map((id) => byId.get(id));
      const recipients = [...(post.toAll ? ["@all"] : []), ...to.map(handleOf)].join(" ");
      paintBee(holder, author);
      const nextHead = JSON.stringify([author.name, recipients, post.source, post.kind, post.seq, post.at]);
      if (headLook !== nextHead) {
        headLook = nextHead;
        paintHead(post, author, recipients);
      }
      const names = new Map([...(post.toAll ? [["all", null]] : []), ...to.map((member) => [member.name, member.id])]);
      const nextText = JSON.stringify([...names].map(([name, id]) => [name, id && bees.colorOf(id)])) + post.text;
      if (textLook !== nextText) {
        textLook = nextText;
        paintText(post, names);
      }
    }

    return { node, update };
  }

  function postList(label) {
    const node = el("ol", { className: "swarm-list", attrs: { "aria-label": label } });
    const rows = new Map();
    function update(posts) {
      const keys = new Set(posts.map((post) => post.key));
      for (const key of [...rows.keys()]) {
        if (!keys.has(key)) rows.delete(key);
      }
      for (const post of posts) {
        if (!rows.has(post.key)) rows.set(post.key, postRow(post.key));
        rows.get(post.key).update(post);
      }
    }
    return { node, rows, update };
  }

  function searchField(label, onInput) {
    return el("input", {
      className: "swarm-search",
      attrs: { type: "search", placeholder: label, "aria-label": label, autocomplete: "off", spellcheck: "false" },
      on: { input: onInput },
    });
  }

  function choice(label, onChange) {
    return el("select", { className: "swarm-select", attrs: { "aria-label": label }, on: { change: onChange } });
  }

  function goalText(goal) {
    if (!goal || typeof goal !== "object") return String(goal || "");
    const parts = [goal.title, goal.summary, goal.description].filter(Boolean).map(String);
    return parts.length > 0 ? parts.join("\n") : JSON.stringify(goal);
  }

  function planThread(thread) {
    const members = Array.isArray(thread.tasks) ? thread.tasks.join(", ") : "";
    return el("li", {}, [
      el("strong", { text: thread.title || thread.id || "Thread" }),
      thread.goal && el("div", { text: thread.goal }),
      members && el("div", { className: "swarm-plan-members", text: "Members: " + members }),
    ]);
  }

  function planNodes(plan) {
    const goal = goalText(plan?.goal);
    const threads = (Array.isArray(plan?.threads) ? plan.threads : []).filter((thread) => thread && typeof thread === "object");
    return [
      goal && el("p", { className: "swarm-plan-goal", text: goal }),
      threads.length > 0 && el("ul", { className: "swarm-plan-threads" }, threads.map(planThread)),
    ].filter(Boolean);
  }

  function makeBoard() {
    const list = postList("Posts");
    const newLine = el("li", { className: "swarm-new", text: "New" });
    const search = searchField("Search posts", refilter);
    const author = choice("Author", refilter);
    const source = choice("Source", refilter);
    const followButton = button("Follow", () => (isFollowing ? setFollowing(false) : goToNewest()), "filter-pill swarm-follow");
    const jumpToNewest = () => {
      goToNewest();
      list.node.focus({ preventScroll: true });
    };
    const jump = button("", jumpToNewest, "btn swarm-jump");
    const leftOut = el("p", { className: "swarm-left-out" });
    const empty = el("p", { className: "empty-state swarm-empty" });
    const planBody = el("div", { className: "swarm-plan-body" });
    const plan = el("details", { className: "swarm-plan" }, [el("summary", { text: "Plan" }), planBody]);

    let seen = null;
    let unseen = new Set();
    let lineKey = null;
    let isFollowing = true;
    let isAway = false;
    let lastTop = 0;
    let planLook = null;

    function isLooking() {
      return isVisible && activeTab === "board" && !document.hidden;
    }

    function setFollowing(next) {
      isFollowing = next;
      followButton.setAttribute("aria-pressed", String(next));
      followButton.classList.toggle("active", next);
    }

    function scrollToEnd() {
      list.node.scrollTop = list.node.scrollHeight;
      lastTop = list.node.scrollTop;
    }

    function goToNewest() {
      setFollowing(true);
      unseen.clear();
      paint();
      scrollToEnd();
    }

    function handleScroll() {
      if (!isLooking()) return;
      const { scrollTop, scrollHeight, clientHeight } = list.node;
      const isAtEnd = scrollHeight - scrollTop - clientHeight <= END_PX;
      if (scrollTop < lastTop && !isAtEnd) setFollowing(false);
      else if (scrollTop > lastTop && isAtEnd && !isFollowing) goToNewest();
      lastTop = scrollTop;
    }

    function refilter() {
      paint();
      if (isFollowing) scrollToEnd();
    }

    function matches(post) {
      if (author.value && post.from !== author.value) return false;
      if (source.value && post.source !== source.value) return false;
      const query = search.value.trim().toLowerCase();
      if (!query) return true;
      const names = [post.from, ...post.to].map((id) => handleOf(byId.get(id)));
      return [post.text, ...names].join("\n").toLowerCase().includes(query);
    }

    function authorOptions(posts) {
      const authors = [...new Set(posts.map((post) => post.from))].map((id) => byId.get(id));
      const isShared = (name) => authors.filter((member) => member.name === name).length > 1;
      return [
        { value: "", label: "All authors" },
        ...authors.map(({ id, name }) => ({ value: id, label: isShared(name) ? name + " (" + id.slice(-4) + ")" : name })),
      ];
    }

    function emptyText() {
      if (!view) return "The posts of the swarm are on their way.";
      return view.posts.length === 0 ? "No posts yet." : "No posts match.";
    }

    function paint() {
      const posts = view ? view.posts : [];
      const shown = new Set(posts.filter(matches).map((post) => post.key));
      const nodes = [];
      let isAfterLine = false;
      newLine.hidden = true;
      for (const { key } of posts) {
        const { node } = list.rows.get(key);
        node.hidden = !shown.has(key);
        if (key === lineKey) {
          nodes.push(newLine);
          isAfterLine = true;
        }
        if (isAfterLine && shown.has(key)) newLine.hidden = false;
        nodes.push(node);
      }
      arrange(list.node, nodes);
      const count = [...unseen].filter((key) => shown.has(key)).length;
      jump.hidden = count === 0;
      put(jump, countText(count, "new post", "new posts"));
      leftOut.hidden = !view || view.leftOut === 0;
      put(leftOut, view ? countText(view.leftOut, "earlier post is not shown.", "earlier posts are not shown.") : "");
      empty.hidden = shown.size > 0;
      put(empty, emptyText());
    }

    function markLooked() {
      if (!isLooking()) return;
      isAway = false;
      if (isFollowing) unseen.clear();
    }

    function receive(posts) {
      const keys = posts.map((post) => post.key);
      const fresh = seen ? keys.filter((key) => !seen.has(key)) : keys;
      const isNew = seen !== null && (isAway || !isFollowing);
      seen = new Set(keys);
      unseen = new Set([...unseen].filter((key) => seen.has(key)));
      if (isNew && fresh.length > 0) {
        if (unseen.size === 0) lineKey = fresh[0];
        for (const key of fresh) unseen.add(key);
      }
      if (!seen.has(lineKey)) lineKey = unseen.values().next().value ?? null;
      markLooked();
      return fresh.length > 0;
    }

    function paintPlan() {
      const nextLook = JSON.stringify(view.swarm?.plan ?? null);
      if (planLook === nextLook) return;
      planLook = nextLook;
      const parts = planNodes(view.swarm?.plan);
      plan.hidden = parts.length === 0;
      planBody.replaceChildren(...parts);
    }

    function update() {
      const options = authorOptions(view.posts);
      paintPlan();
      list.update(view.posts);
      fillOptions(author, options, options.some(({ value }) => value === author.value) ? author.value : "");
      const hasNew = receive(view.posts);
      paint();
      if (hasNew && isFollowing) scrollToEnd();
    }

    function reset() {
      seen = null;
      unseen.clear();
      lineKey = null;
      author.value = "";
      plan.open = false;
      setFollowing(true);
    }

    function leave() {
      isAway = true;
      if (unseen.size === 0) lineKey = null;
    }

    function open(isDataCurrent) {
      if (!isLooking()) return;
      if (isDataCurrent) markLooked();
      if (isFollowing) unseen.clear();
      paint();
      if (isFollowing) scrollToEnd();
      else list.node.scrollTop = lastTop;
    }

    list.node.setAttribute("tabindex", "0");
    list.node.addEventListener("scroll", handleScroll);
    fillOptions(source, SOURCES, "");
    plan.hidden = true;
    setFollowing(true);
    paint();
    panes.board.replaceChildren(
      plan,
      el("div", { className: "swarm-tools" }, [search, author, source, followButton]),
      leftOut,
      empty,
      el("div", { className: "swarm-board" }, [list.node, jump]),
    );
    return { update, reset, leave, open };
  }

  function plainMarkdown(text) {
    return text
      .replace(/^[ \t]*(?:`{3,}|~{3,}).*$/gm, "")
      .replace(/^[ \t]{0,3}#{1,6}[ \t]+/gm, "")
      .replace(/^[ \t]*>[ \t]?/gm, "")
      .replace(/^[ \t]*[-*+][ \t]+/gm, "")
      .replace(/!?\[([^\]\n]*)\]\([^)\n]*\)/g, "$1")
      .replace(/`([^`\n]+)`/g, "$1")
      .replace(/(^|[\s([{"'])\*\*(?![\s/])(.+?)(?<=\S)\*\*(?=$|[\s).,;:!?"'\]}])/gm, "$1$2")
      .replace(/(^|[\s([{"'])\*(?![\s/.*])(.+?)(?<=\S)\*(?=$|[\s).,;:!?"'\]}])/gm, "$1$2");
  }

  function workOf(member) {
    const task = view.posts.find((post) => (post.kind === "task" || post.kind === "review") && post.to.includes(member.id));
    const text = member.worker?.taskSummary || member.worker?.threadTitle || (task ? task.text : "");
    return plainMarkdown(String(text)).slice(0, WORK_CHARS).replace(/\s+/g, " ").trim();
  }

  function providerOf(worker) {
    return worker && (worker.providerLabel || worker.provider) ? panel.providerLabel(worker) : "";
  }

  function memberRow(id) {
    const holder = el("span", { className: "swarm-bee" });
    const [name, state, model, work, last] = ["name", "state", "model", "work", "last"].map((part) => el("span", { className: "swarm-" + part }));
    const line = el("span", { className: "swarm-member-line" }, [name, state, last]);
    const body = el("span", { className: "swarm-member-body" }, [line, work, model]);
    const node = el("button", { className: "swarm-member", attrs: { type: "button" }, on: { click: () => openMember(id) } }, [holder, body]);
    function update(member) {
      const lastPost = view.posts.findLast((post) => post.from === id && post.at);
      paintBee(holder, member);
      put(name, member.name);
      put(state, stateWord(member.state));
      put(model, [providerOf(member.worker) || panel.sourceLabel({ source: member.source }), member.model].filter(Boolean).join(" · "));
      put(work, workOf(member));
      put(last, lastPost ? clock(lastPost.at) : "");
      last.title = lastPost ? "Last post: " + fullDate(lastPost.at) : "";
    }
    return { node, update };
  }

  const rows = new Map();
  const drafts = new Map();
  let isFinishedOpen = null;
  let detail = null;
  let isBusy = false;

  const memberSearch = searchField("Search members", paintMembers);
  const noMembers = el("p", { className: "empty-state" });
  const finishedToggle = button("", toggleFinished, "swarm-group-title swarm-group-toggle");
  const groups = GROUPS.map(([id, label]) => {
    const title = id === "done" ? finishedToggle : el("h3", { className: "swarm-group-title" });
    const list = el("div", { className: "swarm-group-list" });
    return { id, label, title, list, node: el("section", { className: "swarm-group", attrs: { "aria-label": label } }, [title, list]) };
  });
  const roster = el("div", { className: "swarm-roster" }, [memberSearch, noMembers, ...groups.map((group) => group.node)]);

  function people() {
    return view ? view.members.filter((member) => member.id !== USER) : [];
  }

  function toggleFinished() {
    isFinishedOpen = finishedToggle.getAttribute("aria-expanded") !== "true";
    paintMembers();
  }

  function paintMembers() {
    const all = people();
    const isSearchable = all.length > MAX_UNSEARCHED_MEMBERS;
    const query = isSearchable ? memberSearch.value.trim().toLowerCase() : "";
    const shown = all.filter((member) => !query || rows.get(member.id).node.textContent.toLowerCase().includes(query));
    memberSearch.hidden = !isSearchable;
    noMembers.hidden = shown.length > 0;
    put(noMembers, all.length > 0 ? "No members match." : "No members yet.");
    for (const { id, label, title, list, node } of groups) {
      const inGroup = shown.filter((member) => member.group === id);
      node.hidden = inGroup.length === 0;
      put(title, label + " " + inGroup.length);
      arrange(list, inGroup.map((member) => rows.get(member.id).node));
      if (id !== "done") continue;
      const isOpen = Boolean(query) || (isFinishedOpen ?? inGroup.length <= MAX_OPEN_FINISHED);
      list.hidden = !isOpen;
      title.setAttribute("aria-expanded", String(isOpen));
    }
  }

  function updateMembers() {
    const all = people();
    const ids = new Set(all.map((member) => member.id));
    for (const id of [...rows.keys()]) {
      if (!ids.has(id)) rows.delete(id);
    }
    for (const member of all) {
      if (!rows.has(member.id)) rows.set(member.id, memberRow(member.id));
      rows.get(member.id).update(member);
    }
    paintMembers();
    if (!detail) return;
    if (ids.has(detail.id)) {
      detail.update();
      return;
    }
    dropMember();
  }

  function openMember(id) {
    detail = memberDetail(id);
    detail.update();
    roster.hidden = true;
    panes.members.appendChild(detail.node);
    detail.title.focus();
  }

  function dropMember() {
    const hadFocus = detail.node.contains(document.activeElement);
    closeMember();
    if (hadFocus) tabs.members.focus();
  }

  function closeMember() {
    detail.endQuestion();
    panes.members.removeChild(detail.node);
    detail = null;
    roster.hidden = false;
  }

  function goBack() {
    const { node } = rows.get(detail.id);
    closeMember();
    if (!node.parentNode) memberSearch.focus();
    else (node.parentNode.hidden ? finishedToggle : node).focus();
  }

  function factsOf({ source, model, worker }) {
    const usage = worker?.usage || {};
    const number = (value) => Number(value || 0).toLocaleString("en-US");
    const [planCost, ...planUse] = panel.planParts(worker, true);
    const hasCost = source === "deepseek" && Number.isFinite(usage.estimatedCostUsd);
    return [
      ["Source", panel.sourceLabel({ source })],
      ["Provider", providerOf(worker)],
      ["Model", model],
      ["Effort", worker?.effort],
      ["Workspace", [worker?.isolation || worker?.workspaceMode, worker?.cwd || worker?.repoRoot].filter(Boolean).join(" · ")],
      ["Tokens", usage.totalTokens > 0 && `${number(usage.totalTokens)} (${number(usage.inputTokens)} in, ${number(usage.outputTokens)} out)`],
      ["Cost", planCost || (hasCost && (usage.costIncomplete ? "at least $" : "Est. $") + usage.estimatedCostUsd.toFixed(4))],
      ["Plan use", planUse.join(" · ")],
    ].filter(([, value]) => value);
  }

  function memberDetail(id) {
    const isNative = byId.get(id).source === "native";
    const holder = el("span", { className: "swarm-bee" });
    const title = el("h3", { className: "swarm-detail-title", attrs: { tabindex: "-1" } });
    const state = el("span", { className: "swarm-state" });
    const facts = el("dl", { className: "swarm-facts" });
    const list = postList("Posts of this member");
    const noPosts = el("p", { className: "empty-state", text: "No posts yet." });
    const note = el("textarea", { className: "swarm-note", attrs: { rows: "2" } });
    const send = button("Send", sendNote, "btn btn-primary");
    const cancel = button("Cancel turn", () => run(() => panel.runAction(id, "cancel")));
    const stop = button("Stop worker", askOrStop, "btn btn-danger");
    const buttons = el("div", { className: "action-buttons" }, [send, cancel, stop]);
    const noteLabel = el("span", { text: isNative ? "Send a note to this chat" : "Send a note to this worker" });
    const noteBox = el("div", {}, [
      el("label", { className: "swarm-note-label" }, [noteLabel, note]),
      isNative && el("p", { className: "swarm-hint", text: "Goes to the chat that opened this panel; its coordinator passes it on." }),
    ]);
    const node = el("div", { className: "swarm-detail" }, [
      button("Back", goBack, "btn swarm-back"),
      el("div", { className: "swarm-detail-head" }, [holder, title, state]),
      facts,
      noteBox,
      buttons,
      el("h4", { className: "swarm-group-title", text: "Posts" }),
      noPosts,
      list.node,
    ]);
    let stopTimer = null;
    let factsLook = null;

    note.value = drafts.get(id) || "";
    note.addEventListener("input", () => drafts.set(id, note.value));
    note.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
      event.preventDefault();
      sendNote();
    });
    stop.addEventListener("blur", endQuestion);

    function endQuestion() {
      clearTimeout(stopTimer);
      stopTimer = null;
      put(stop, "Stop worker");
    }

    function askOrStop(event) {
      if (event.detail > 1) return;
      if (stopTimer === null) {
        put(stop, "Stop now?");
        stopTimer = setTimeout(endQuestion, STOP_QUESTION_MS);
        return;
      }
      endQuestion();
      run(() => panel.runAction(id, "stop"));
    }

    async function sendNote() {
      const typed = note.value;
      const text = typed.trim();
      if (!text) return;
      const isSent = await run(() => (isNative ? panel.messageChat(id, text) : panel.runAction(id, "send", { message: text })));
      if (!isSent) return;
      if (drafts.get(id) === typed) drafts.delete(id);
      if (note.value === typed) note.value = "";
    }

    async function run(action) {
      if (isBusy) return false;
      const focused = document.activeElement;
      isBusy = true;
      paintActions();
      try {
        return await action();
      } finally {
        isBusy = false;
        if (detail) detail.paintActions();
        const isFocusLost = document.activeElement === focused || document.activeElement === document.body;
        if (detail && detail.node === node && buttons.contains(focused) && isFocusLost) (focused.hidden ? title : focused).focus();
      }
    }

    function paintActions() {
      const { worker } = byId.get(id);
      const can = panel.capabilities(worker);
      const canSend = isNative ? Boolean(worker) && panel.canMessageChat() : can.send;
      noteBox.hidden = !canSend;
      send.hidden = !canSend;
      cancel.hidden = !can.cancel;
      stop.hidden = !can.stop;
      for (const action of [send, cancel, stop]) action.disabled = isBusy;
    }

    function isOfMember(post) {
      return post.from === id || (post.source !== "native" && post.source === byId.get(id).source && post.to.includes(id));
    }

    function update() {
      const member = byId.get(id);
      const posts = view.posts.filter(isOfMember);
      const nextFacts = factsOf(member);
      const nextLook = JSON.stringify(nextFacts);
      paintBee(holder, member);
      put(title, member.name);
      put(state, stateWord(member.state));
      if (factsLook !== nextLook) {
        factsLook = nextLook;
        facts.replaceChildren(...nextFacts.flatMap(([name, value]) => [el("dt", { text: name }), el("dd", { text: value })]));
      }
      paintActions();
      list.update(posts);
      arrange(list.node, posts.map((post) => list.rows.get(post.key).node));
      noPosts.hidden = posts.length > 0;
    }

    return { id, node, title, update, paintActions, endQuestion };
  }

  const board = makeBoard();

  function paintTab(name, count) {
    const label = name[0].toUpperCase() + name.slice(1) + " ";
    if (tabs[name].textContent === label + count) return;
    tabs[name].replaceChildren(document.createTextNode(label), el("span", { className: "swarm-count", text: count }));
  }

  function paintHead() {
    const { swarm, members, posts } = view;
    const available = (swarm && swarm.availableSwarms) || [];
    elPicker.hidden = available.length < 2;
    put(elTitle, String((elPicker.hidden && swarm && swarm.title) || "Swarm"));
    fillOptions(elPicker, available.map((item) => ({ value: item.id, label: String(item.title || item.id) })), swarm ? swarm.id : "");
    elLive.hidden = !members.some((member) => member.beeState === "working");
    paintTab("board", posts.length);
    paintTab("members", people().length);
  }

  function syncGraph() {
    if (window.IgnisSwarmGraph) window.IgnisSwarmGraph.setVisible(isVisible && activeTab === "graph");
  }

  function selectTab(name) {
    if (activeTab === "board" && name !== "board") board.leave();
    activeTab = name;
    for (const tab of TABS) {
      const isActive = tab === name;
      tabs[tab].classList.toggle("active", isActive);
      tabs[tab].setAttribute("aria-selected", String(isActive));
      tabs[tab].setAttribute("tabindex", isActive ? "0" : "-1");
      panes[tab].hidden = !isActive;
    }
    board.open(true);
    syncGraph();
  }

  function moveTab(event) {
    const at = TABS.indexOf(activeTab);
    const next = { ArrowRight: at + 1, ArrowLeft: at - 1 + TABS.length, Home: 0, End: TABS.length - 1 }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    selectTab(TABS[next % TABS.length]);
    tabs[activeTab].focus();
  }

  function startAfresh() {
    board.reset();
    for (const id of [...drafts.keys()]) {
      if (id.startsWith("native:")) drafts.delete(id);
    }
    if (detail && detail.id.startsWith("native:")) dropMember();
    isFinishedOpen = null;
  }

  function update(snapshot) {
    if (!snapshot.feed) return;
    const next = makeView(snapshot);
    const isOther = view !== null && view.swarm?.id !== next.swarm?.id;
    view = next;
    byId = new Map(view.members.map((member) => [member.id, member]));
    bees.setMembers([...byId.keys()]);
    keepFocus(() => {
      if (isOther) startAfresh();
      paintHead();
      board.update();
      updateMembers();
    });
    bees.setMoving(isVisible);
    if (window.IgnisSwarmGraph) window.IgnisSwarmGraph.update(view);
  }

  function setVisible(next) {
    if (isVisible && !next) board.leave();
    isVisible = next;
    bees.setMoving(isVisible);
    board.open(false);
    syncGraph();
  }

  panes.members.replaceChildren(roster);
  paintMembers();
  selectTab("board");
  for (const name of TABS) {
    tabs[name].addEventListener("click", () => selectTab(name));
    tabs[name].addEventListener("keydown", moveTab);
  }
  elPicker.addEventListener("change", () => panel.setSwarm(elPicker.value));
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) board.leave();
    else board.open(false);
  });
  panel.onSnapshot(update);

  window.IgnisSwarm = { setVisible, parts: { makeView, richText } };
})();
