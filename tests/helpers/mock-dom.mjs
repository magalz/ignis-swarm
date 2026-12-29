// The DOM and the host of the panel tests. Importing this module has no side effects.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

export const PANEL_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "ui", "workers-panel.html");

/** A DOM that is enough for the scripts of the panel; every element of `html` with an id, and each meta tag, is a child of body. */
export function createMockDom(html) {
  const byId = new Map();

  class MockClassList {
    constructor(el) {
      this._el = el;
      this._set = new Set();
    }
    _syncFromAttr(val) {
      this._set = new Set(String(val || "").split(/\s+/).filter(Boolean));
    }
    add(...names) {
      for (const n of names) {
        if (n) this._set.add(n);
      }
      this._el._className = [...this._set].join(" ");
    }
    remove(...names) {
      for (const n of names) this._set.delete(n);
      this._el._className = [...this._set].join(" ");
    }
    toggle(name, force) {
      if (force === undefined) {
        if (this._set.has(name)) {
          this._set.delete(name);
          this._el._className = [...this._set].join(" ");
          return false;
        }
        this._set.add(name);
        this._el._className = [...this._set].join(" ");
        return true;
      }
      if (force) this._set.add(name);
      else this._set.delete(name);
      this._el._className = [...this._set].join(" ");
      return Boolean(force);
    }
    contains(name) {
      return this._set.has(name);
    }
  }

  class MockStyle {
    constructor() {
      this._props = new Map();
      this.colorScheme = "";
      this.display = "";
    }
    setProperty(name, value) {
      this._props.set(String(name), String(value));
    }
    getPropertyValue(name) {
      return this._props.get(String(name)) || "";
    }
    removeProperty(name) {
      this._props.delete(String(name));
    }
  }

  class MockElement {
    constructor(tagName) {
      this.tagName = String(tagName || "div").toUpperCase();
      this.id = "";
      this._className = "";
      this.classList = new MockClassList(this);
      this.attributes = new Map();
      this.dataset = {};
      this.style = new MockStyle();
      this.children = [];
      this.parentNode = null;
      this._textContent = "";
      this.listeners = new Map();
      this.value = "";
      this.checked = false;
      this.disabled = false;
      this.hidden = false;
      this.selected = false;
      this.type = "";
      this.title = "";
      this.placeholder = "";
      this.scrollTop = 0;
      this.scrollHeight = 0;
      this.clientHeight = 0;
      this.clientWidth = 0;
    }
    get options() {
      return this.children.filter((c) => c.tagName === "OPTION");
    }
    get className() {
      return this._className;
    }
    set className(val) {
      this._className = String(val || "");
      this.classList._syncFromAttr(this._className);
    }
    get innerHTML() {
      throw new Error("XSS policy violation: innerHTML read is forbidden");
    }
    set innerHTML(_val) {
      throw new Error("XSS policy violation: innerHTML assignment is forbidden");
    }
    get outerHTML() {
      throw new Error("XSS policy violation: outerHTML is forbidden");
    }
    set outerHTML(_val) {
      throw new Error("XSS policy violation: outerHTML is forbidden");
    }
    insertAdjacentHTML() {
      throw new Error("XSS policy violation: insertAdjacentHTML is forbidden");
    }
    get textContent() {
      if (this.children.length === 0) return this._textContent;
      return this._textContent + this.children.map((c) => c.textContent).join("");
    }
    set textContent(val) {
      this.children = [];
      this._textContent = val === null || val === undefined ? "" : String(val);
    }
    get firstChild() {
      return this.children[0] || null;
    }
    appendChild(child) {
      if (child.parentNode) {
        const idx = child.parentNode.children.indexOf(child);
        if (idx >= 0) child.parentNode.children.splice(idx, 1);
      }
      child.parentNode = this;
      this.children.push(child);
      if (child.id) byId.set(child.id, child);
      return child;
    }
    insertBefore(child, ref) {
      if (child === ref) return child;
      this.appendChild(child);
      if (ref) {
        const at = this.children.indexOf(ref);
        if (at < 0) throw new Error("NotFoundError: the reference is no child of this node");
        this.children.splice(at, 0, this.children.pop());
      }
      return child;
    }
    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx >= 0) {
        this.children.splice(idx, 1);
        child.parentNode = null;
      }
      return child;
    }
    replaceChildren(...nodes) {
      this.children = [];
      this._textContent = "";
      for (const node of nodes) {
        if (typeof node === "string") {
          const span = new MockElement("span");
          span.textContent = node;
          this.appendChild(span);
        } else if (node) {
          this.appendChild(node);
        }
      }
    }
    setAttribute(name, value) {
      const k = String(name);
      const v = String(value);
      this.attributes.set(k, v);
      if (k === "id") {
        this.id = v;
        byId.set(v, this);
      } else if (k === "class") {
        this.className = v;
      } else if (k.startsWith("data-")) {
        const prop = k
          .slice(5)
          .replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        this.dataset[prop] = v;
      } else if (k === "disabled") {
        this.disabled = true;
      } else if (k === "hidden") {
        this.hidden = true;
      } else if (k === "type") {
        this.type = v;
      } else if (k === "title") {
        this.title = v;
      }
    }
    getAttribute(name) {
      return this.attributes.has(name) ? this.attributes.get(name) : null;
    }
    removeAttribute(name) {
      this.attributes.delete(name);
      if (name === "disabled") this.disabled = false;
      if (name === "hidden") this.hidden = false;
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    dispatchEvent(event) {
      const evt = event || { type: "click" };
      evt.target = evt.target || this;
      evt.currentTarget = this;
      evt.preventDefault = evt.preventDefault || (() => {});
      const list = this.listeners.get(evt.type) || [];
      for (const fn of list) fn(evt);
    }
    focus(options) {
      document.activeElement = this;
      this.focusOptions = options;
    }
    contains(node) {
      return node === this || Boolean(node?.parentNode && this.contains(node.parentNode));
    }
    click() {
      if (this.disabled) return;
      this.dispatchEvent({ type: "click" });
    }
    querySelectorAll(selector) {
      const out = [];
      const walk = (node) => {
        for (const child of node.children) {
          if (matchesSimpleSelector(child, selector)) out.push(child);
          walk(child);
        }
      };
      walk(this);
      return out;
    }
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    }
  }

  function matchesSimpleSelector(el, selector) {
    if (selector.startsWith(".")) {
      return el.classList.contains(selector.slice(1));
    }
    if (selector.startsWith("[") && selector.endsWith("]")) {
      const inner = selector.slice(1, -1);
      const eq = inner.indexOf("=");
      if (eq === -1) return el.attributes.has(inner);
      const attr = inner.slice(0, eq).trim();
      const val = inner.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
      return el.getAttribute(attr) === val;
    }
    const withAttribute = /^([a-z]+)(\[.+\])$/i.exec(selector);
    if (withAttribute) return matchesSimpleSelector(el, withAttribute[1]) && matchesSimpleSelector(el, withAttribute[2]);
    return el.tagName.toLowerCase() === selector.toLowerCase();
  }

  const documentElement = new MockElement("html");
  const body = new MockElement("body");
  documentElement.appendChild(body);

  const tagRe = /<([a-z][a-z0-9-]*)\b([^>]*)>/gi;
  let match;
  while ((match = tagRe.exec(html)) !== null) {
    const tag = match[1].toLowerCase();
    const attrs = match[2] || "";
    const idMatch = /\bid=["']([^"']+)["']/i.exec(attrs);
    if (!idMatch && tag !== "meta") continue;
    const el = new MockElement(tag);
    if (idMatch) el.setAttribute("id", idMatch[1]);
    if (tag === "meta") {
      for (const [, name, value] of attrs.matchAll(/\b(name|content)=["']([^"']*)["']/gi)) el.setAttribute(name, value);
    }
    const typeMatch = /\btype=["']([^"']+)["']/i.exec(attrs);
    if (typeMatch) el.setAttribute("type", typeMatch[1]);
    const classMatch = /\bclass=["']([^"']+)["']/i.exec(attrs);
    if (classMatch) el.setAttribute("class", classMatch[1]);
    const dataRe = /\b(data-[a-z0-9-]+)=["']([^"']+)["']/gi;
    let dataMatch;
    while ((dataMatch = dataRe.exec(attrs)) !== null) {
      el.setAttribute(dataMatch[1], dataMatch[2]);
    }
    if (/\bchecked\b/i.test(attrs)) el.checked = true;
    if (/\bdisabled\b/i.test(attrs)) el.disabled = true;
    if (/\bhidden\b/i.test(attrs)) el.hidden = true;
    body.appendChild(el);
  }

  const docListeners = new Map();
  const document = {
    documentElement,
    body,
    readyState: "complete",
    createElement: (tag) => new MockElement(tag),
    createElementNS: (_namespace, tag) => new MockElement(tag),
    createTextNode: (text) => {
      const node = new MockElement("#text");
      node._textContent = String(text);
      return node;
    },
    getElementById: (id) => byId.get(id) || null,
    querySelectorAll: (sel) => body.querySelectorAll(sel),
    querySelector: (sel) => body.querySelector(sel),
    addEventListener: (type, fn) => {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    dispatchEvent: (event) => {
      for (const fn of docListeners.get(event.type) || []) fn(event);
    },
    write: () => {
      throw new Error("XSS policy violation: document.write is forbidden");
    },
  };

  return { document, byId, MockElement };
}

/**
 * Run the scripts of `html` (the raw panel when it is not given) as the page of a host.
 * `globals` are added to the window, and `onPost` sees each message that the page sends.
 */
export function bootPanelSandbox({ html = fs.readFileSync(PANEL_PATH, "utf8"), globals = {}, onPost } = {}) {
  const scriptMatches = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)];

  const { document, byId } = createMockDom(html);
  const postedMessages = [];
  const winListeners = new Map();
  let nextTimerId = 1;
  let nowMs = 0;
  const intervals = new Map();
  const timeouts = new Map();

  const windowObj = {
    document,
    parent: {
      postMessage(msg, targetOrigin) {
        postedMessages.push({ msg: structuredClone(msg), targetOrigin });
        onPost?.(structuredClone(msg));
      },
    },
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = winListeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    setInterval(fn, ms) {
      const id = nextTimerId++;
      intervals.set(id, { fn, ms });
      return id;
    },
    clearInterval(id) {
      intervals.delete(id);
    },
    setTimeout(fn, ms) {
      const id = nextTimerId++;
      timeouts.set(id, { fn, at: nowMs + ms });
      return id;
    },
    clearTimeout(id) {
      timeouts.delete(id);
    },
  };
  Object.assign(windowObj, globals);
  windowObj.self = windowObj;
  windowObj.window = windowObj;

  const sandbox = {
    window: windowObj,
    self: windowObj,
    document,
    console,
    setInterval: windowObj.setInterval,
    clearInterval: windowObj.clearInterval,
    setTimeout: windowObj.setTimeout,
    clearTimeout: windowObj.clearTimeout,
    URL,
    encodeURI,
    encodeURIComponent,
    Promise,
    Date,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Map,
    Set,
    JSON,
    Error,
    RegExp,
    ...globals,
  };

  vm.createContext(sandbox);
  scriptMatches.forEach(([, code], i) => vm.runInContext(code, sandbox, { filename: `workers-panel.inline-${i}.js` }));

  function deliverFrom(source, data) {
    const list = winListeners.get("message") || [];
    for (const fn of list) {
      fn({ data: structuredClone(data), source });
    }
  }

  const deliverFromHost = (data) => deliverFrom(windowObj.parent, data);

  function tickIntervals() {
    for (const entry of [...intervals.values()]) {
      entry.fn();
    }
  }

  function advanceTime(ms) {
    nowMs += ms;
    for (const [id, entry] of [...timeouts]) {
      if (entry.at <= nowMs && timeouts.delete(id)) entry.fn();
    }
  }

  function completeHandshake({
    theme = "dark",
    variables = {
      "--color-background-primary": "#0D0E11",
      "--color-text-primary": "#F3F4F6",
      "--font-sans": "Inter, sans-serif",
    },
    capabilities = { message: true, serverTools: true },
  } = {}) {
    const initMsg = postedMessages.find((m) => m.msg.method === "ui/initialize");
    assert.ok(initMsg, "Expected ui/initialize message on startup");
    deliverFromHost({
      jsonrpc: "2.0",
      id: initMsg.msg.id,
      result: {
        protocolVersion: "2026-01-26",
        hostCapabilities: capabilities,
        hostContext: {
          theme,
          styles: { variables },
        },
      },
    });
    return initMsg.msg;
  }

  return {
    html,
    window: windowObj,
    document,
    byId,
    postedMessages,
    deliverFrom,
    deliverFromHost,
    tickIntervals,
    advanceTime,
    pendingTimeouts: () => timeouts.size,
    completeHandshake,
    intervals,
  };
}
