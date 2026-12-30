(function () {
  "use strict";

  const panel = window.IgnisPanel;
  const settingsRoot = document.getElementById("settings-root");
  const setupRoot = document.getElementById("setup-root");
  const settingsTitle = document.getElementById("settings-title");
  const setupNotice = document.getElementById("setup-notice");

  const MAX_MODEL_ROWS = 100;
  const SAVED_BAR_MS = 5000;
  const MODEL_DATE = /-(?:\d{8}|(?:0[1-9]|1[0-2])-20\d{2}(?!-\d{2}-\d{2})|\d{4}(?:-\d{2}-\d{2})?)(?=[-:]|$)/;
  const MODEL_VERSION = /\d+(?:\.\d+)*(?![\d.]*[bx])(?:-\d{1,2}(?=[-:]|$))?/;
  const DECIMAL_MINOR = /\.([2-9])0$/;
  const SAVE_TIMEOUT_MS = 90_000;
  const DETECT_TIMEOUT_MS = 90_000;
  const CLI_LABELS = { agy: "Antigravity", claude: "Claude Code", codex: "Codex" };
  const KEY_STATES = { none: "No key", file: "Key saved", environment: "Key set in the environment" };
  const SECTION_KEYS = {
    workers: ["workers"],
    review: ["reviewRouting", "externalCli"],
    plan: ["planReview"],
    more: ["executionModes", "updateAlerts", "compaction"],
  };
  const DRAFT_KEYS = Object.values(SECTION_KEYS).flat();
  const CHOICE_NAMES = ["provider", "defaultModel", "defaultEffort"];
  const UNSURE_TEXT = "It is not known if your last save was made. Save again to set what this page shows.";
  const TYPED_FIELDS = ["model", "effort", "defaultModel", "defaultEffort"];
  const KEY_LIKE = /^sk-|(?=[A-Za-z]*\d)(?=\d*[A-Za-z])[A-Za-z0-9]{16,}/;
  const INSTALL_MCPLS = Symbol("install mcpls");
  const NAMED_KEY = new RegExp("\\b(" + DRAFT_KEYS.join("|") + ")\\.[a-z]", "i");

  let nextName = 1;

  function el(tag, options, children) {
    const { className, text, attrs, on } = options || {};
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    for (const [name, value] of Object.entries(attrs || {})) {
      if (value === null || value === undefined) continue;
      if (name.startsWith("aria-")) node.setAttribute(name, String(value));
      else if (value !== false) node.setAttribute(name, value === true ? "" : String(value));
    }
    for (const [type, fn] of Object.entries(on || {})) node.addEventListener(type, fn);
    for (const child of children || []) {
      if (child) node.appendChild(typeof child === "string" ? document.createTextNode(child) : child);
    }
    return node;
  }

  function button(text, onClick, { className = "btn", label } = {}) {
    return el("button", { className, text, attrs: { type: "button", "aria-label": label }, on: { click: onClick } });
  }

  function hintLine(text) {
    return el("p", { className: "settings-hint", text });
  }

  function live() {
    return el("div", { className: "settings-live", attrs: { "aria-live": "polite" } });
  }

  function say(node, lines, isError) {
    node.classList.toggle("settings-error", Boolean(isError));
    node.replaceChildren(...lines.filter(Boolean).map((text) => el("p", { text })));
  }

  function errorText(err) {
    return String(err && err.message ? err.message : err);
  }

  function changeErrorText(err) {
    return errorText(err) + (err && err.timedOut ? "; the change may still have been made" : "");
  }

  function textField({ label, value, hint, type = "text", attrs, onInput }) {
    const input = el("input", {
      className: "settings-input",
      attrs: { type, autocomplete: "off", spellcheck: "false", ...attrs },
      on: { input: () => onInput && onInput(input.value) },
    });
    input.value = value === null || value === undefined ? "" : String(value);
    const node = el("label", { className: "settings-field" }, [
      el("span", { className: "settings-label", text: label }),
      input,
      hint && el("span", { className: "settings-hint", text: hint }),
    ]);
    return { node, input };
  }

  function fillOptions(select, options, value) {
    select.replaceChildren(...options.map((option) => el("option", { text: option.label, attrs: { value: option.value } })));
    options.forEach((option, i) => {
      select.children[i].value = option.value;
    });
    select.value = value;
  }

  function selectField({ label, value, options, onChange }) {
    const select = el("select", { className: "settings-input", on: { change: () => onChange(select.value) } });
    fillOptions(select, options, value);
    return el("label", { className: "settings-field" }, [el("span", { className: "settings-label", text: label }), select]);
  }

  function toggle({ label, name, hint, checked, onChange }) {
    const input = el("input", { attrs: { type: "checkbox", "aria-label": name }, on: { change: () => onChange(input.checked) } });
    input.checked = checked;
    return el("label", { className: "settings-toggle" }, [
      input,
      el("span", { className: "settings-choice-text" }, [
        el("span", { text: label }),
        hint && el("span", { className: "settings-hint", text: hint }),
      ]),
    ]);
  }

  function splitModelId(id) {
    const at = id.lastIndexOf("/") + 1;
    const vendor = id.slice(0, at).toLowerCase();
    const name = id.slice(at).toLowerCase().replace(MODEL_DATE, "");
    const version = (MODEL_VERSION.exec(name)?.[0] ?? "").replace(DECIMAL_MINOR, ".$1");
    const words = name.replace(MODEL_VERSION, "#").split(/[-:]/).filter((word) => word !== "#");
    return { family: vendor + words.sort().join("-"), version: (version.match(/\d+/g) ?? []).map(Number) };
  }

  function compareVersions(a, b) {
    const at = Array.from({ length: Math.max(a.length, b.length) }, (_, i) => i).find((i) => (a[i] ?? 0) !== (b[i] ?? 0));
    return at === undefined ? 0 : (a[at] ?? 0) - (b[at] ?? 0);
  }

  function olderModels(ids) {
    const parts = ids.map((id) => ({ id, ...splitModelId(id) })).filter(({ version }) => version.length > 0);
    const newest = new Map();
    for (const { family, version } of parts) {
      if (!newest.has(family) || compareVersions(version, newest.get(family)) > 0) newest.set(family, version);
    }
    return new Set(parts.filter(({ family, version }) => compareVersions(version, newest.get(family)) < 0).map(({ id }) => id));
  }

  function modelGroups(ids, older = olderModels(ids)) {
    const groups = [
      { title: "Latest", ids: ids.filter((id) => !older.has(id)) },
      { title: "Older versions", ids: ids.filter((id) => older.has(id)) },
    ];
    return groups.filter((group) => group.ids.length > 0).map((group) => ({ ...group, title: older.size > 0 && group.title }));
  }

  function groupTitle(title) {
    return title && el("div", { className: "model-group", text: title });
  }

  function modelOptions(ids, labelOf) {
    return modelGroups(ids).flatMap(({ title, ids: grouped }) =>
      grouped.map((id, i) => ({ value: id, label: labelOf(id), title: i === 0 && title })),
    );
  }

  function choice({ name, legend, options, value, onChange }) {
    const group = name + "-" + nextName++;
    return el("fieldset", { className: "settings-choice" }, [
      el("legend", { className: "settings-label", text: legend }),
      el(
        "div",
        { className: "settings-choice-cards" },
        options.flatMap((option) => {
          const input = el("input", { attrs: { type: "radio", name: group }, on: { change: () => onChange(option.value) } });
          input.checked = option.value === value;
          const card = el("label", { className: "settings-choice-card" }, [
            input,
            el("span", { className: "settings-choice-text" }, [
              el("span", { text: option.label }),
              option.hint && el("span", { className: "settings-hint", text: option.hint }),
            ]),
          ]);
          return [groupTitle(option.title), card].filter(Boolean);
        }),
      ),
    ]);
  }

  function commandLine(command) {
    const result = live();
    const copy = button("Copy", async () => {
      const isCopied = await panel.copy(command);
      say(result, [isCopied ? "Copied." : "Could not copy. Select the text and copy it."], !isCopied);
    });
    return el("div", {}, [
      el("div", { className: "settings-command" }, [el("code", { text: command }), copy]),
      result,
    ]);
  }

  const modelLists = new Map();
  let detecting = null;
  let reading = null;

  function keyLikePath(value, path) {
    for (const [name, inner] of Object.entries(value ?? {})) {
      const at = Array.isArray(value) ? path + "[" + name + "]" : [path, name].filter(Boolean).join(".");
      if (typeof inner === "string" && TYPED_FIELDS.includes(name) && KEY_LIKE.test(inner)) return at;
      const found = typeof inner === "object" && keyLikePath(inner, at);
      if (found) return found;
    }
    return null;
  }

  const store = {
    data: null,
    detected: null,
    workerProviders() {
      return [...store.data.providers, ...(store.data.planProviders ?? [])];
    },
    usesPlan(id) {
      return (store.data.planProviders ?? []).some((provider) => provider.id === id);
    },
    load() {
      reading ??= panel
        .callSettings("read", {})
        .then((answer) => {
          store.data = answer;
          renderSetupNotice();
          return answer;
        })
        .finally(() => {
          reading = null;
        });
      return reading;
    },
    detect() {
      detecting ??= panel
        .callSettings("detect", {}, DETECT_TIMEOUT_MS)
        .then((answer) => {
          store.detected = answer;
          return answer;
        })
        .finally(() => {
          detecting = null;
        });
      return detecting;
    },
    models(providerId) {
      if (!modelLists.has(providerId)) {
        const list = panel.callSettings("models", { provider: providerId }, SAVE_TIMEOUT_MS);
        modelLists.set(providerId, list);
        const forget = () => {
          if (modelLists.get(providerId) === list) modelLists.delete(providerId);
        };
        list.then((answer) => answer.models.length === 0 && forget(), forget);
      }
      return modelLists.get(providerId);
    },
    mayHavePlan(id) {
      return store.data.providers.some((provider) => provider.id === id && provider.mayHavePlan);
    },
    async planSentence(id) {
      const { key } = store.data.providers.find((provider) => provider.id === id);
      if (!store.mayHavePlan(id) || key === "none") return "";
      const answer = await store.models(id).catch(() => null);
      return answer ? planSentenceOf(answer.models) : "";
    },
    async save(patch) {
      const path = keyLikePath(patch, "");
      if (path) {
        const err = new Error(path + " looks like a key, so nothing was sent. A key goes only in the field of its provider.");
        err.isRefusal = true;
        throw err;
      }
      const answer = await panel.callSettings("save", { patch }, SAVE_TIMEOUT_MS);
      store.patchData({ settings: answer.settings });
      return answer;
    },
    async codeAnswer(isAnswered) {
      const status = await panel.callSettings("code_status", {});
      const saved = status.server ?? (isAnswered ? null : undefined);
      return { status, saved, picked: saved };
    },
    async changeCode(answer, action, args) {
      const { settings, message, ...status } = await panel.callSettings(action, args, SAVE_TIMEOUT_MS);
      store.patchData({ settings });
      Object.assign(answer, { status, saved: status.server, picked: status.server });
      return message;
    },
    patchData(partial) {
      Object.assign(store.data, partial);
      renderSetupNotice();
    },
  };

  function applyKeyChange(providerId, providers) {
    modelLists.delete(providerId);
    store.patchData({ providers });
  }

  function toBase64(bytes) {
    return btoa(String.fromCharCode(...bytes));
  }

  async function sealKey(typed, { boxId, publicKey }, label) {
    const { subtle } = window.crypto;
    const utf8 = new TextEncoder();
    const curve = { name: "ECDH", namedCurve: "P-256" };
    const brokerPoint = Uint8Array.from(atob(publicKey), (char) => char.charCodeAt(0));
    const brokerKey = await subtle.importKey("raw", brokerPoint, curve, false, []);
    const pair = await subtle.generateKey(curve, false, ["deriveBits"]);
    const panelPoint = new Uint8Array(await subtle.exportKey("raw", pair.publicKey));
    const secret = await subtle.deriveBits({ name: "ECDH", public: brokerKey }, pair.privateKey, 256);
    const salt = new Uint8Array([...brokerPoint, ...panelPoint]);
    const derivation = { name: "HKDF", hash: "SHA-256", salt, info: utf8.encode("ignis-panel-key/1") };
    const hkdf = await subtle.importKey("raw", secret, "HKDF", false, ["deriveKey"]);
    const key = await subtle.deriveKey(derivation, hkdf, { name: "AES-GCM", length: 256 }, false, ["encrypt"]);
    const iv = window.crypto.getRandomValues(new Uint8Array(12));
    const additionalData = utf8.encode(boxId + "|" + label);
    const data = new Uint8Array(await subtle.encrypt({ name: "AES-GCM", iv, additionalData }, key, typed));
    return { boxId, panelKey: toBase64(panelPoint), iv: toBase64(iv), data: toBase64(data) };
  }

  function takeTyped(input) {
    const typed = new TextEncoder().encode(input.value.trim());
    input.value = "";
    return typed;
  }

  function keyForm({ provider, onChange, onBusy = () => {} }) {
    if (!window.crypto || !window.crypto.subtle) {
      return el("div", { className: "settings-stack" }, [
        hintLine("This panel cannot protect a key here. Save the key with this command, in a terminal of your own:"),
        commandLine(provider.keyCommand),
      ]);
    }
    const { node: field, input } = textField({
      label: "Key for " + provider.label,
      type: "password",
      hint: "The key is sealed in this panel. It never goes through the chat.",
    });
    const result = live();
    const saveButton = button("Save key", () => send(false));
    const uncheckedButton = button("Save without a check", () => send(true));
    uncheckedButton.hidden = true;

    async function send(unchecked) {
      if (saveButton.disabled) return;
      const typed = takeTyped(input);
      if (typed.length === 0) {
        say(result, ["Type the key first."], true);
        input.focus();
        return;
      }
      for (const control of [input, saveButton, uncheckedButton]) control.disabled = true;
      onBusy(true);
      say(result, [unchecked ? "Saving the key…" : "Checking the key…"]);
      let needsAnswer = false;
      try {
        const box = await panel.callSettings("key_open", { provider: provider.id });
        const sealed = await sealKey(typed, box, provider.id);
        const answer = await panel.callSettings(
          "key_save",
          { provider: provider.id, ...sealed, ...(unchecked && { unchecked: true }) },
          SAVE_TIMEOUT_MS,
        );
        needsAnswer = !answer.saved && answer.check === "unavailable";
        const question = needsAnswer && "Save it without a check? Type the key again and choose “Save without a check”.";
        say(result, [answer.message, ...answer.warnings, question], !answer.saved);
        if (answer.saved) {
          applyKeyChange(provider.id, answer.providers);
          onChange(answer.providers, [answer.message, ...answer.warnings]);
        }
      } catch (err) {
        say(result, [changeErrorText(err)], true);
      } finally {
        typed.fill(0);
        for (const control of [input, saveButton, uncheckedButton]) control.disabled = false;
        uncheckedButton.hidden = !needsAnswer;
        onBusy(false);
      }
    }

    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") send(false);
    });
    return el("div", { className: "settings-stack" }, [
      field,
      el("div", { className: "settings-actions" }, [saveButton, uncheckedButton]),
      result,
    ]);
  }

  function codeOptions({ status, saved }) {
    const { managed, mcpls, found } = status;
    const names = found.map(({ name }) => name);
    const hintOf = (name) => {
      if (managed && !mcpls.isSetUp && name === "mcpls") return "It is turned off or its program is gone. It must be set up again: choose “Install mcpls”.";
      return names.includes(name) ? null : "It was not found now.";
    };
    const servers = [...new Set([...names, saved].filter(Boolean))].map((name) => ({
      value: name,
      label: managed && name === "mcpls" ? "mcpls, set up by Ignis" : "Use what I have: " + name,
      hint: hintOf(name),
    }));
    const hasMcpls = managed ? mcpls.isSetUp : names.some((name) => name.toLowerCase() === "mcpls");
    const install = { value: INSTALL_MCPLS, label: "Install mcpls", hint: "A program that you install once. Ignis then sets it up." };
    return [...servers, ...(hasMcpls ? [] : [install]), { value: null, label: "None", hint: "Agents search the text of your files." }];
  }

  function isCodePicked({ picked }) {
    return picked !== undefined && picked !== INSTALL_MCPLS;
  }

  function codeChoice({ answer, hasUse = false, onPick = () => {}, onSaved = () => {}, onBusy = () => {} }) {
    const options = el("div");
    const details = el("div", { className: "settings-stack" });
    const result = live();
    result.setAttribute("tabindex", "-1");
    let isBusy = false;

    async function run(text, work, problemText = changeErrorText) {
      if (isBusy) return;
      isBusy = true;
      const controls = [...options.querySelectorAll("input"), ...details.querySelectorAll("button")];
      for (const control of controls) control.disabled = true;
      onBusy(true);
      say(result, [text]);
      try {
        const message = await work();
        render();
        say(result, [message]);
      } catch (err) {
        for (const control of controls) control.disabled = false;
        say(result, [problemText(err)], true);
      }
      isBusy = false;
      onBusy(false);
      (details.querySelector(".btn-primary") ?? result).focus();
    }

    async function lookAgain() {
      answer.status = await panel.callSettings("code_status", {});
      const values = codeOptions(answer).map(({ value }) => value);
      if (values.includes(INSTALL_MCPLS)) return answer.status.mcpls.available ? null : "mcpls was not found yet.";
      const name = values.find((value) => value?.toLowerCase() === "mcpls");
      pick(name ?? answer.saved);
      return answer.status.managed ? "mcpls was found on this computer." : "Your own server " + name + " was found.";
    }

    function pick(picked) {
      answer.picked = picked;
      say(result, []);
      renderDetails();
      onPick();
    }

    async function change(action, args) {
      const message = await store.changeCode(answer, action, args);
      onSaved();
      return message;
    }

    function installSteps() {
      const { available, install } = answer.status.mcpls;
      const notes = [
        hintLine("mcpls uses language servers, programs that know one language each. They can run code of the project that they open."),
        hintLine("The language servers for your code are offered later, in each project."),
      ];
      if (available) {
        const setUp = () => run("Setting up mcpls. This takes a few seconds…", () => change("code_set_up", {}));
        return [...notes, el("p", { text: "mcpls was found on this computer." }), button("Set up", setUp, { className: "btn btn-primary" })];
      }
      return [
        ...notes,
        el("p", { text: "Run this command in a terminal of your own. Then choose “Check again”." }),
        commandLine(install.command),
        hintLine(install.note),
        button("Check again", () => run("Looking for mcpls…", lookAgain, errorText)),
      ];
    }

    function useButton() {
      const node = button("Use this choice", () => run("Saving…", () => change("code_use", { server: answer.picked })));
      node.disabled = answer.picked === answer.saved;
      return node;
    }

    function renderDetails() {
      const shown = answer.picked === INSTALL_MCPLS ? installSteps() : hasUse ? [useButton()] : [];
      details.replaceChildren(
        ...shown.map((node) => (node.tagName === "BUTTON" ? el("div", { className: "settings-actions" }, [node]) : node)),
      );
    }

    function render() {
      options.replaceChildren(
        choice({ name: "code", legend: "What do your agents use?", options: codeOptions(answer), value: answer.picked, onChange: pick }),
      );
      renderDetails();
    }

    render();
    return el("div", { className: "settings-stack" }, [options, details, result]);
  }

  function formatContext(tokens) {
    if (!Number.isFinite(tokens)) return null;
    const size = tokens >= 1_000_000 ? Number((tokens / 1_000_000).toFixed(1)) + "M" : Math.round(tokens / 1000) + "K";
    return size + " context";
  }

  function formatUsd(usd) {
    const short = String(Number(usd.toFixed(4)));
    return "$" + (/\.\d\d/.test(short) ? short : usd.toFixed(2));
  }

  function formatPrices(prices) {
    return prices ? formatUsd(prices.inputUsdPer1M) + " in, " + formatUsd(prices.outputUsdPer1M) + " out per 1M" : "price not known";
  }

  function planSentenceOf(models) {
    const plan = models.find((spec) => spec.plan)?.plan;
    return plan ? "Your key has the " + plan.label + " plan." : "";
  }

  function describeModel({ contextWindow, prices, efforts, needsCredits, plan }, usesPlan) {
    const price = plan ? "on your plan" : formatPrices(prices);
    return [
      formatContext(contextWindow),
      usesPlan ? needsCredits && "needs usage credits" : price,
      efforts ? "effort " + efforts.join(", ") : null,
    ]
      .filter(Boolean)
      .join(" · ");
  }

  function modelPicker({ providerId, model, effort, needsEffort, forReview = false, onChange, onEffortMissing = () => {} }) {
    let models = null;
    let isOpen = !model;
    let request = 0;
    const usesPlan = store.usesPlan(providerId);
    const summary = el("div", { className: "model-summary" });
    const status = live();
    const listArea = el("div", { className: "settings-stack" });
    const effortArea = el("div", { className: "settings-stack" });
    const node = el("div", { className: "model-picker" }, [summary, status, listArea, effortArea]);

    function emit() {
      onChange({ model, effort });
    }

    function renderSummary() {
      const change = button(isOpen ? "Close" : model ? "Change" : "Choose", () => (isOpen ? close() : openByUser()), {
        label: isOpen ? "Close the list of models" : model ? "Change the model" : "Choose a model",
      });
      summary.replaceChildren(
        el("div", { className: "model-current" }, [
          el("span", { className: "settings-label", text: "Model" }),
          model ? el("code", { text: model }) : el("span", { text: "No model chosen" }),
          !isOpen && models === null && effort && el("span", { className: "settings-hint", text: "Effort: " + effort }),
        ]),
        change,
      );
      return change;
    }

    function close() {
      isOpen = false;
      listArea.replaceChildren();
      say(status, []);
      renderSummary().focus();
      if (needsEffort && models === null) loadEfforts();
    }

    function choose(spec) {
      const isNew = spec.id !== model;
      model = spec.id;
      if (isNew) effort = null;
      isOpen = false;
      listArea.replaceChildren();
      renderSummary().focus();
      renderEfforts();
      if (isNew) emit();
    }

    function renderEfforts() {
      const spec = models.find(({ id }) => id === model);
      const isMissing = Boolean(needsEffort && spec?.efforts && !spec.efforts.includes(effort));
      onEffortMissing(isMissing);
      if (!spec) {
        effortArea.replaceChildren(...(model ? [hintLine("The saved model is not in this list.")] : []));
        return;
      }
      if (!spec.efforts) {
        effortArea.replaceChildren(hintLine("This model has no effort levels."));
        return;
      }
      const missing = hintLine("Choose an effort level.");
      missing.hidden = !isMissing;
      effortArea.replaceChildren(
        choice({
          name: "effort",
          legend: "Effort",
          options: [
            ...(needsEffort ? [] : [{ value: null, label: "Let the model decide" }]),
            ...spec.efforts.map((level) => ({ value: level, label: level })),
          ],
          value: effort,
          onChange: (level) => {
            effort = level;
            missing.hidden = true;
            onEffortMissing(false);
            emit();
          },
        }),
        missing,
      );
    }

    function renderList() {
      const count = live();
      const rows = el("div", { className: "model-rows", attrs: { role: "group", "aria-label": "Models" } });
      const search = textField({ label: "Search", type: "search", onInput: renderRows });
      const specs = new Map(models.map((spec) => [spec.id, spec]));
      const ids = [...specs.keys()];
      const older = olderModels(ids);

      function renderRow(spec) {
        return el(
          "button",
          {
            className: "model-row" + (spec.id === model ? " selected" : ""),
            attrs: { type: "button", "aria-pressed": spec.id === model },
            on: { click: () => choose(spec) },
          },
          [el("code", { text: spec.id }), el("span", { className: "settings-hint", text: describeModel(spec, usesPlan) })],
        );
      }

      function renderRows(typed) {
        const words = typed.toLowerCase().split(/\s+/).filter(Boolean);
        const found = ids.filter((id) => words.every((word) => id.toLowerCase().includes(word)));
        const inPlan = found.filter((id) => specs.get(id).plan);
        const others = modelGroups(found.filter((id) => !specs.get(id).plan), older);
        const groups =
          inPlan.length > 0
            ? [{ title: "On your plan", ids: inPlan }, ...others.map((group) => ({ ...group, title: group.title || "Other models" }))]
            : others;
        const shown = groups.map((group) => ({ ...group, ids: group.ids.slice(0, MAX_MODEL_ROWS) }));
        rows.hidden = found.length === 0;
        rows.replaceChildren(
          ...shown.flatMap((group) => [groupTitle(group.title), ...group.ids.map((id) => renderRow(specs.get(id)))]).filter(Boolean),
        );
        const hidden = found.length - shown.reduce((sum, group) => sum + group.ids.length, 0);
        if (found.length === 0) say(count, ["No model matches."]);
        else if (hidden > 0) say(count, [hidden + (hidden === 1 ? " more model matches" : " more models match") + ". Type more to find it."]);
        else say(count, []);
      }

      renderRows("");
      listArea.replaceChildren(search.node, rows, count);
    }

    function renderProblem(problem) {
      models = null;
      onEffortMissing(false);
      effortArea.replaceChildren();
      say(status, [problem], true);
      const again = el("div", { className: "settings-actions" }, [button("Try again", openByUser)]);
      listArea.replaceChildren(...(usesPlan ? [] : freeFields()), again);
    }

    function freeFields() {
      const change = () => {
        renderSummary();
        emit();
      };
      return [
        textField({
          label: "Model id",
          value: model,
          hint: "The exact id that the provider uses.",
          onInput: (typed) => {
            model = typed.trim() || null;
            change();
          },
        }).node,
        textField({
          label: "Effort level",
          value: effort,
          hint: "Leave it empty when the model has no levels.",
          onInput: (typed) => {
            effort = typed.trim() || null;
            change();
          },
        }).node,
      ];
    }

    function openByUser() {
      open();
      summary.querySelector("button").focus();
    }

    function offered(list) {
      return list.filter((spec) => !forReview || spec.review !== false);
    }

    async function loadEfforts() {
      const mine = ++request;
      const answer = await store.models(providerId).catch(() => null);
      if (!answer || answer.models.length === 0 || mine !== request) return;
      models = offered(answer.models);
      renderSummary();
      renderEfforts();
    }

    async function open() {
      const mine = ++request;
      const isStale = () => !isOpen || mine !== request;
      isOpen = true;
      renderSummary();
      listArea.replaceChildren();
      say(status, ["Reading the list of models…"]);
      try {
        const answer = await store.models(providerId);
        if (isStale()) return;
        if (answer.models.length === 0) {
          renderProblem(answer.error || "The provider gave no models.");
          return;
        }
        models = offered(answer.models);
        const part = answer.incomplete && "A part of the list could not be read: " + answer.incomplete;
        say(status, [planSentenceOf(models), answer.error, part], Boolean(answer.error || part));
        renderList();
        renderEfforts();
      } catch (err) {
        if (!isStale()) renderProblem(errorText(err));
      }
    }

    renderSummary();
    if (isOpen) open();
    else if (needsEffort) loadEfforts();
    return node;
  }

  function providerLabel(providers, id) {
    const entry = providers.find((provider) => provider.id === id);
    return CLI_LABELS[id] ?? (entry ? entry.label : id);
  }

  function chainEditor({ steps: given, providers: offeredFirst, detected: known = null, startsOpen = false, onChange, onEffortMissing = () => {} }) {
    let providers = offeredFirst;
    const steps = given.map((step) => ({ ...step }));
    const maxSteps = store.data.limits.chainSteps;
    const node = el("div", { className: "settings-stack" });
    const list = el("ol", { className: "chain-edit-list" });
    const status = live();
    const addButton = button("Add a step", () => change(() => steps.push({ provider: "agy", model: null, effort: null }), steps.length));
    let detected = known;
    let fillers = [];
    let offers = [];
    let withoutEffort = new Set();

    node.setProviders = (next) => {
      providers = next;
      for (const fill of offers) fill();
    };

    node.setDetected = (next) => {
      detected = next;
      for (const fill of fillers) fill();
    };

    function emit() {
      onChange(steps.map((step) => ({ ...step })));
    }

    function change(edit, focusAt) {
      edit();
      renderSteps();
      emit();
      list.children[Math.min(focusAt, steps.length - 1)].querySelector("h4").focus();
    }

    function onDetected(fill) {
      fillers.push(fill);
      if (detected) fill();
    }

    function modelField(step, hintOf, modelsOf) {
      const suggestions = el("div", { className: "chain-suggestions" });
      const hint = el("span", { className: "settings-hint", text: hintOf() });
      const { node: field, input } = textField({
        label: "Model",
        value: step.model,
        onInput: (typed) => {
          step.model = typed.trim() || null;
          onModel();
        },
      });
      field.appendChild(hint);

      function suggestion(id) {
        const pickIt = () => {
          input.value = id;
          step.model = id;
          onModel();
        };
        return button(id, pickIt, { className: "chain-suggestion" });
      }

      function markChosen() {
        for (const item of suggestions.querySelectorAll(".chain-suggestion")) item.setAttribute("aria-pressed", item.textContent === step.model);
      }

      function onModel() {
        hint.textContent = hintOf();
        markChosen();
        emit();
      }

      onDetected(() => {
        hint.textContent = hintOf();
        suggestions.replaceChildren(
          ...modelGroups(modelsOf()).flatMap(({ title, ids }) => [groupTitle(title), ...ids.map(suggestion)]).filter(Boolean),
        );
        markChosen();
      });
      return [field, suggestions];
    }

    function cliNote(step) {
      const note = hintLine("");
      note.hidden = true;
      onDetected(() => {
        const agyProblem = step.provider === "agy" && (detected.agy.error || detected.agy.reviewNotice);
        const isMissing = !detected.clis[step.provider];
        note.textContent = isMissing ? CLI_LABELS[step.provider] + " was not found on this computer." : agyProblem || "";
        note.hidden = !note.textContent;
      });
      return note;
    }

    function cliEffort(step, unsetLabel) {
      return choice({
        name: "effort",
        legend: "Effort",
        options: [{ value: null, label: unsetLabel }, ...store.data.limits.reviewEfforts.map((level) => ({ value: level, label: level }))],
        value: step.effort,
        onChange: (level) => {
          step.effort = level;
          emit();
        },
      });
    }

    function stepFields(step) {
      if (step.provider === "agy") {
        const models = () => [...detected.agy.claudeModels, ...detected.agy.geminiNeonModels, ...detected.agy.geminiCarbonModels];
        return [cliNote(step), ...modelField(step, () => (step.model ? "" : "The step needs a model."), models)];
      }
      if (step.provider === "claude") {
        return [
          cliNote(step),
          ...modelField(step, () => "Empty: the latest Opus.", () => detected.claude.models),
          cliEffort(step, "Not set"),
        ];
      }
      if (step.provider === "codex") {
        const configured = () => detected && detected.codex.configDefaultModel;
        const hint = () => "Empty: Codex uses the model of its own settings" + (configured() ? " (" + configured() + ")." : ".");
        return [cliNote(step), ...modelField(step, hint, () => detected.codex.models), cliEffort(step, "Of its own settings")];
      }
      const missing = withoutEffort;
      return [
        hintLine(
          store.mayHavePlan(step.provider)
            ? "Each review uses your key: its plan, when the model is on it, or its balance."
            : "The provider bills each review to your key.",
        ),
        modelPicker({
          providerId: step.provider,
          model: step.model,
          effort: step.effort,
          needsEffort: true,
          forReview: true,
          onChange: (chosen) => {
            Object.assign(step, chosen);
            emit();
          },
          onEffortMissing: (isMissing) => {
            if (isMissing) missing.add(step);
            else missing.delete(step);
            if (missing === withoutEffort) onEffortMissing(missing.size > 0);
          },
        }),
      ];
    }

    function renderStep(step, i) {
      const number = i + 1;
      const offered = () => {
        const usable = providers.filter(({ id, key }) => key !== "none" || id === step.provider).map(({ id }) => id);
        const ids = [...new Set([...Object.keys(CLI_LABELS), ...usable, step.provider])];
        return ids.map((id) => ({ value: id, label: providerLabel(providers, id) }));
      };
      const provider = selectField({
        label: "Provider",
        value: step.provider,
        options: offered(),
        onChange: (id) => change(() => Object.assign(step, { provider: id, model: null, effort: null }), i),
      });
      offers.push(() => fillOptions(provider.querySelector("select"), offered(), step.provider));
      const moveTo = (place) => change(() => steps.splice(place, 0, ...steps.splice(i, 1)), place);
      const up = button("Up", () => moveTo(i - 1), { label: "Move step " + number + " up" });
      const down = button("Down", () => moveTo(i + 1), { label: "Move step " + number + " down" });
      const remove = button("Remove", () => change(() => steps.splice(i, 1), i), { label: "Remove step " + number });
      up.disabled = i === 0;
      down.disabled = i === steps.length - 1;
      remove.disabled = steps.length === 1;
      return el("li", { className: "chain-edit-step" }, [
        el("div", { className: "chain-edit-head" }, [
          el("h4", { text: "Step " + number, attrs: { tabindex: "-1" } }),
          el("div", { className: "settings-actions" }, [up, down, remove]),
        ]),
        provider,
        ...stepFields(step),
      ]);
    }

    function renderSteps() {
      fillers = [];
      offers = [];
      withoutEffort = new Set();
      onEffortMissing(false);
      list.replaceChildren(...steps.map(renderStep));
      addButton.disabled = steps.length >= maxSteps;
    }

    async function detect() {
      say(status, ["Looking for the programs and models on this computer. This takes a few seconds…"]);
      try {
        node.setDetected(store.detected ?? (await store.detect()));
        say(status, []);
      } catch (err) {
        say(status, ["The programs and models of this computer could not be read: " + errorText(err)], true);
        status.appendChild(button("Try again", detect));
      }
    }

    function open() {
      renderSteps();
      node.replaceChildren(status, list, el("div", { className: "settings-actions" }, [addButton]));
      if (!detected && !startsOpen) detect();
    }

    function openByUser() {
      open();
      const heading = list.querySelector("h4");
      (heading ?? addButton).focus();
    }

    if (startsOpen) {
      open();
      return node;
    }
    node.replaceChildren(
      steps.length > 0
        ? el(
            "ol",
            { className: "chain-summary" },
            steps.map((step) =>
              el("li", {}, [
                el("span", { text: providerLabel(providers, step.provider) }),
                el("code", { text: [step.model, step.effort].filter(Boolean).join(" · ") }),
              ]),
            ),
          )
        : hintLine("There are no steps yet."),
      el("div", { className: "settings-actions" }, [button("Edit the steps", openByUser)]),
    );
    return node;
  }

  let base = null;
  let draft = null;
  let unsure = {};
  let bodies = {};
  let errors = {};
  let keyRows = [];
  let chains = {};
  let bar = null;
  let isSaving = false;

  function draftOf(settings) {
    const copy = JSON.parse(JSON.stringify(Object.fromEntries(DRAFT_KEYS.map((key) => [key, settings[key]]))));
    copy.workers.defaultEffort ??= null;
    return copy;
  }

  function isSame(a, b) {
    return JSON.stringify(a) === JSON.stringify(b);
  }

  function isUnsure() {
    return Object.keys(unsure).length > 0;
  }

  function isUnsureField(name) {
    return Object.hasOwn(unsure.workers ?? {}, name);
  }

  function isChanged(key) {
    return Object.hasOwn(unsure, key) || !isSame(draft[key], base[key]);
  }

  function changedSections() {
    return Object.keys(SECTION_KEYS).filter((id) => SECTION_KEYS[id].some(isChanged));
  }

  function workersPatch() {
    const changed = Object.keys(draft.workers).filter((name) => isUnsureField(name) || draft.workers[name] !== base.workers[name]);
    const isNewChoice = CHOICE_NAMES.some((name) => changed.includes(name));
    const names = Object.keys(draft.workers).filter((name) => (CHOICE_NAMES.includes(name) ? isNewChoice : changed.includes(name)));
    return Object.fromEntries(names.map((name) => [name, draft.workers[name]]));
  }

  function draftPatch() {
    const keys = DRAFT_KEYS.filter(isChanged);
    const patch = Object.fromEntries(keys.map((key) => [key, key === "workers" ? workersPatch() : draft[key]]));
    for (const key of ["reviewRouting", "planReview"]) {
      if (patch[key]) patch[key] = { ...patch[key], headlessBackend: null, headlessModel: null };
    }
    return patch;
  }

  function closeBar() {
    renderBar();
    settingsTitle.focus();
  }

  function closeLater(shown) {
    setTimeout(() => {
      if (!base || bar.firstChild !== shown) return;
      const hadFocus = bar.contains(document.activeElement);
      renderBar();
      if (hadFocus) settingsTitle.focus({ preventScroll: true });
    }, SAVED_BAR_MS);
  }

  function renderBar({ lines = [], isError = false } = {}) {
    const count = changedSections().length;
    const result = live();
    say(result, [...lines, isUnsure() && !isSaving && UNSURE_TEXT], isError);
    result.setAttribute("tabindex", "-1");
    const saveButton = button(isSaving ? "Saving…" : "Save", save, { className: "btn btn-primary" });
    const discardButton = button("Discard", discard);
    saveButton.disabled = isSaving;
    discardButton.disabled = isSaving;
    bar.hidden = count === 0 && lines.length === 0;
    bar.replaceChildren(
      result,
      el("div", { className: "settings-bar-row" }, [
        el("span", { text: count === 0 ? "" : count + (count === 1 ? " section changed" : " sections changed") }),
        el("div", { className: "settings-actions" }, count > 0 ? [discardButton, saveButton] : [button("Close", closeBar)]),
      ]),
    );
    return result;
  }

  function onDraftChange() {
    renderBar();
  }

  function renderDraft() {
    for (const [id, render] of Object.entries(DRAFT_SECTIONS)) {
      bodies[id].replaceChildren(...render());
      say(errors[id], []);
    }
  }

  function showsExtraUsage(provider) {
    return store.usesPlan(provider) || base.workers.allowExtraUsage === true || isUnsureField("allowExtraUsage");
  }

  function savedOfHidden(provider) {
    return {
      ...(store.usesPlan(provider) && !isUnsureField("sandbox") && { sandbox: base.workers.sandbox }),
      ...(!showsExtraUsage(provider) && { allowExtraUsage: base.workers.allowExtraUsage }),
    };
  }

  function settle() {
    const isMade = Object.entries(unsure).every(([key, fields]) =>
      Object.entries(fields).every(([name, values]) => values.every((value) => isSame(base[key][name], value))),
    );
    if (isMade) unsure = {};
  }

  function rebase(settings) {
    const next = draftOf(settings);
    const isTouched = (name) => isUnsureField(name) || !isSame(draft.workers[name], base.workers[name]);
    const isNewChoice = CHOICE_NAMES.some(isTouched);
    const kept = Object.keys(draft.workers).filter((name) => (CHOICE_NAMES.includes(name) ? isNewChoice : isTouched(name)));
    const merged = Object.fromEntries(DRAFT_KEYS.map((key) => [key, isChanged(key) ? draft[key] : next[key]]));
    merged.workers = { ...next.workers, ...Object.fromEntries(kept.map((name) => [name, draft.workers[name]])) };
    const hadExtraUsage = showsExtraUsage(draft.workers.provider);
    base = next;
    settle();
    Object.assign(merged.workers, savedOfHidden(merged.workers.provider));
    if (isSame(merged, draft) && showsExtraUsage(draft.workers.provider) === hadExtraUsage) return;
    draft = JSON.parse(JSON.stringify(merged));
    renderDraft();
  }

  async function readAgain() {
    const answer = await panel.callSettings("read", {}).catch(() => null);
    if (!answer?.settings) return false;
    const { brokerManagedServers } = store.data.settings;
    store.patchData({ settings: answer.settings });
    updateCode();
    if (!isSame(answer.settings.brokerManagedServers, brokerManagedServers)) updateManaged();
    rebase(answer.settings);
    return true;
  }

  async function settleFailure(err, patch) {
    if (!err.isRefusal) {
      for (const [key, fields] of Object.entries(patch)) {
        unsure[key] ??= {};
        for (const [name, value] of Object.entries(fields)) unsure[key][name] = [...(unsure[key][name] ?? []), value];
      }
    }
    await readAgain();
    return err.isRefusal || isUnsure() ? null : "The settings were read again: the change is saved.";
  }

  async function discard() {
    if (isUnsure()) {
      settingsRoot.inert = true;
      if (await readAgain()) {
        const values = unsure.workers?.allowExtraUsage;
        unsure = values ? { workers: { allowExtraUsage: values } } : {};
        settle();
      }
      settingsRoot.inert = false;
    }
    draft = draftOf(base);
    renderDraft();
    renderBar();
    settingsTitle.focus();
  }

  async function save() {
    if (isSaving) return;
    isSaving = true;
    settingsRoot.firstChild.inert = true;
    for (const node of Object.values(errors)) say(node, []);
    renderBar();
    let report;
    const patch = draftPatch();
    try {
      const { settings, notices } = await store.save(patch);
      unsure = {};
      base = draftOf(settings);
      draft = draftOf(settings);
      renderDraft();
      report = { lines: ["Saved.", ...notices] };
    } catch (err) {
      const text = changeErrorText(err);
      const outcome = await settleFailure(err, patch);
      const named = NAMED_KEY.exec(text);
      const id = named && Object.keys(SECTION_KEYS).find((section) => SECTION_KEYS[section].includes(named[1]));
      if (id) say(errors[id], [text], true);
      report = { lines: [text, outcome], isError: true };
    }
    isSaving = false;
    settingsRoot.firstChild.inert = false;
    const shown = renderBar(report);
    shown.focus();
    if (report.lines.length === 1 && !report.isError) closeLater(shown);
  }

  function onProvidersChange() {
    for (const update of keyRows) update();
    for (const chain of Object.values(chains)) chain.setProviders(store.data.providers);
    updateWorkersKey();
  }

  function providerOf(id) {
    return store.data.providers.find((provider) => provider.id === id);
  }

  function keyRow({ id, label }) {
    const state = el("span", { className: "settings-hint" });
    const actions = el("div", { className: "settings-actions" });
    const environment = hintLine("The environment wins over a key that is saved here. Change the key where it is set.");
    const area = el("div", { className: "settings-stack" });
    const result = live();
    const plan = hintLine("");
    let planRequest = 0;
    let isOpen = false;
    let isAsking = false;

    async function showPlan() {
      const mine = ++planRequest;
      plan.hidden = true;
      const sentence = await store.planSentence(id);
      if (mine !== planRequest) return;
      plan.textContent = sentence;
      plan.hidden = !sentence;
    }

    function showForm() {
      isOpen = !isOpen;
      say(result, []);
      const form = isOpen && keyForm({ provider: providerOf(id), onChange: onProvidersChange });
      area.replaceChildren(...(form ? [form] : []));
      update();
      (form ? form.querySelector("input") ?? form.querySelector("button") : actions.querySelector("button"))?.focus();
    }

    function ask() {
      isOpen = false;
      isAsking = true;
      say(result, []);
      const leave = () => {
        isAsking = false;
        area.replaceChildren();
        update();
        actions.querySelector("button")?.focus();
      };
      const keep = button("Keep", leave);
      const remove = button("Remove", async () => {
        keep.disabled = true;
        remove.disabled = true;
        try {
          const answer = await panel.callSettings("key_remove", { provider: id });
          say(result, [answer.message, ...answer.warnings]);
          applyKeyChange(id, answer.providers);
          onProvidersChange();
        } catch (err) {
          say(result, [changeErrorText(err)], true);
        }
        leave();
      }, { className: "btn btn-danger" });
      actions.replaceChildren();
      area.replaceChildren(el("p", { text: "Remove the key?" }), el("div", { className: "settings-actions" }, [remove, keep]));
      keep.focus();
    }

    function update() {
      const { key } = providerOf(id);
      const verb = key === "none" ? "Add" : "Replace";
      state.textContent = KEY_STATES[key];
      environment.hidden = key !== "environment";
      if (isAsking) return;
      if (key === "environment" && !isOpen) {
        actions.replaceChildren();
        return;
      }
      const open = isOpen
        ? button("Close", showForm, { label: "Close the key of " + label })
        : button(verb, showForm, { label: verb + " the key of " + label });
      const remove = key === "file" && !isOpen && button("Remove", ask, { className: "btn btn-danger", label: "Remove the key of " + label });
      actions.replaceChildren(...[open, remove].filter(Boolean));
    }

    update();
    showPlan();
    keyRows.push(() => {
      update();
      showPlan();
    });
    return el("div", { className: "settings-row", attrs: { "data-provider": id } }, [
      el("div", { className: "settings-row-head" }, [
        el("div", { className: "settings-choice-text" }, [el("span", { text: label }), state]),
        actions,
      ]),
      plan,
      environment,
      area,
      result,
    ]);
  }

  let updateWorkersKey = () => {};
  let updateManaged = () => {};
  let updateCode = () => {};
  let isCodeBusy = false;

  function workersSection() {
    const { workers } = draft;
    const change = (partial) => {
      Object.assign(workers, partial);
      onDraftChange();
    };
    const keyNote = live();
    keyNote.setAttribute("tabindex", "-1");
    const keyArea = el("div", { className: "settings-stack" });
    const modelArea = el("div");
    const extraArea = el("div");
    const limitsArea = el("div");
    let shownKey;

    function renderModel() {
      modelArea.replaceChildren(
        ...(workers.provider
          ? [
              modelPicker({
                providerId: workers.provider,
                model: workers.defaultModel,
                effort: workers.defaultEffort,
                needsEffort: false,
                onChange: (chosen) => change({ defaultModel: chosen.model, defaultEffort: chosen.effort }),
              }),
            ]
          : []),
      );
    }

    function renderLimits() {
      const usesPlan = store.usesPlan(workers.provider);
      const extraUsage = toggle({
        label: "Allow extra usage",
        hint: (usesPlan ? "" : "For Claude Code workers. ") + "Off: a worker stops when the limits of your plan are reached. On: it goes on, and your Claude account pays for it.",
        checked: workers.allowExtraUsage === true,
        onChange: (allowExtraUsage) => change({ allowExtraUsage }),
      });
      const sandbox = toggle({
        label: "Sandbox",
        hint: "Limits what the commands of a worker can reach. Off: they run with your rights on this computer.",
        checked: workers.sandbox,
        onChange: (sandbox) => change({ sandbox }),
      });
      extraArea.replaceChildren(...(showsExtraUsage(workers.provider) ? [extraUsage] : []));
      limitsArea.replaceChildren(usesPlan ? hintLine("These workers edit files in a worktree of their own and have no terminal.") : sandbox);
    }

    function renderProvider() {
      const provider = providerOf(workers.provider);
      shownKey = provider && provider.key;
      const onSaved = (_, lines) => {
        onProvidersChange();
        if (workers.provider !== provider.id) return;
        say(keyNote, lines);
        keyNote.focus();
      };
      say(keyNote, [shownKey === "none" && provider.label + " has no key. No worker can start without one."]);
      keyArea.replaceChildren(...(shownKey === "none" ? [keyForm({ provider, onChange: onSaved })] : []));
      renderModel();
      renderLimits();
    }

    updateWorkersKey = () => {
      const provider = providerOf(workers.provider);
      if (!provider || provider.key === shownKey) return;
      if (provider.key === "none") {
        renderProvider();
        return;
      }
      shownKey = provider.key;
      say(keyNote, [KEY_STATES[shownKey] + "."]);
      keyArea.replaceChildren();
      renderModel();
    };

    renderProvider();
    const providers = store.workerProviders().map(({ id, label }) => ({ value: id, label }));
    if (!providers.some(({ value }) => value === workers.provider)) providers.unshift({ value: workers.provider ?? "", label: workers.provider ?? "Choose a provider" });
    return [
      toggle({
        label: "Use plugin workers",
        hint: "Off: no plugin worker can start.",
        checked: workers.enabled,
        onChange: (enabled) => change({ enabled }),
      }),
      selectField({
        label: "Provider",
        value: workers.provider ?? "",
        options: providers,
        onChange: (id) => {
          const saved = id === base.workers.provider;
          change({
            provider: id || null,
            defaultModel: saved ? base.workers.defaultModel : null,
            defaultEffort: saved ? base.workers.defaultEffort : null,
            ...savedOfHidden(id),
          });
          renderProvider();
        },
      }),
      keyNote,
      keyArea,
      modelArea,
      extraArea,
      selectField({
        label: "Workers at once",
        value: String(workers.maxWorkers),
        options: Array.from({ length: store.data.limits.maxWorkers }, (_, i) => ({ value: String(i + 1), label: String(i + 1) })),
        onChange: (count) => change({ maxWorkers: Number(count) }),
      }),
      limitsArea,
    ];
  }

  function draftChain(key) {
    chains[key] = chainEditor({
      steps: draft[key].fallbackChain ?? [],
      providers: store.data.providers,
      onChange: (steps) => {
        draft[key] = { ...draft[key], strategy: "chain", fallbackChain: steps };
        onDraftChange();
      },
    });
    return chains[key];
  }

  function reviewSection() {
    return [
      draftChain("reviewRouting"),
      toggle({
        label: "Use my plan only",
        hint: "Claude Code and Codex steps ignore API keys set on this computer, so a review never bills them.",
        checked: draft.externalCli.planOnly,
        onChange: (planOnly) => {
          draft.externalCli = { planOnly };
          onDraftChange();
        },
      }),
    ];
  }

  function planSection() {
    const area = el("div", { className: "settings-stack" });
    let keptChain = draft.planReview.fallbackChain;

    function renderChain() {
      if (draft.planReview.strategy !== "chain") {
        area.replaceChildren();
        return;
      }
      const copy = button("Copy the steps of the code review", () => {
        const steps = (draft.reviewRouting.fallbackChain ?? []).map((step) => ({ ...step }));
        draft.planReview = { ...draft.planReview, fallbackChain: steps };
        onDraftChange();
        renderChain();
        area.querySelector("button").focus();
      });
      area.replaceChildren(draftChain("planReview"), el("div", { className: "settings-actions" }, [copy]));
    }

    renderChain();
    return [
      choice({
        name: "plan-review",
        legend: "Who reviews a plan",
        options: [
          { value: "disabled", label: "Off", hint: "Plans are not reviewed." },
          { value: "native_subagent", label: "Native subagent", hint: "A new Antigravity agent reviews the plan." },
          { value: "chain", label: "Steps of its own", hint: "Tried in order, like the code review." },
        ],
        value: draft.planReview.strategy,
        onChange: (strategy) => {
          keptChain = draft.planReview.fallbackChain ?? keptChain;
          draft.planReview = { ...draft.planReview, strategy, fallbackChain: strategy === "chain" ? keptChain : null };
          onDraftChange();
          renderChain();
        },
      }),
      area,
    ];
  }

  function moreSection() {
    const change = (key, partial) => {
      Object.assign(draft[key], partial);
      onDraftChange();
    };
    return [
      toggle({
        label: "Update alerts",
        hint: "Looks for a new release at most once a day.",
        checked: draft.updateAlerts.enabled,
        onChange: (enabled) => change("updateAlerts", { enabled }),
      }),
      choice({
        name: "paid-plan",
        legend: "Does your Antigravity plan include /boost and /teamwork?",
        options: [
          { value: true, label: "Yes" },
          { value: false, label: "No" },
          { value: null, label: "Not sure" },
        ],
        value: draft.executionModes.paidPlan,
        onChange: (paidPlan) => change("executionModes", { paidPlan }),
      }),
      textField({
        label: "Transcript size for the compaction notice (KB)",
        type: "number",
        value: draft.compaction.transcriptThresholdKb,
        attrs: { min: "1", inputmode: "numeric" },
        hint: "A longer transcript brings a notice to compact the session.",
        onInput: (typed) => change("compaction", { transcriptThresholdKb: Number(typed) > 0 ? Number(typed) : null }),
      }).node,
    ];
  }

  const DRAFT_SECTIONS = { workers: workersSection, review: reviewSection, plan: planSection, more: moreSection };

  function mcpSection() {
    const managed = el("p");
    const list = el("div", { className: "settings-stack" });
    const result = live();
    const look = button("Look for MCP servers", async () => {
      look.disabled = true;
      list.replaceChildren();
      say(result, ["Looking for MCP servers. This takes a few seconds…"]);
      try {
        await store.detect();
        say(result, []);
        renderFound();
      } catch (err) {
        say(result, [errorText(err)], true);
      }
      look.disabled = false;
    });

    function renderManaged() {
      const names = store.data.settings.brokerManagedServers;
      managed.textContent = names.length > 0 ? "Managed now: " + names.join(", ") : "No server is managed yet.";
    }

    function renderFound() {
      const names = store.data.settings.brokerManagedServers;
      const found = store.detected.mcps.filter(({ name, alreadyManaged }) => !alreadyManaged && !names.includes(name));
      if (found.length === 0) {
        list.replaceChildren(hintLine("There are no other servers."));
        return;
      }
      const chosen = new Set();
      let isRegistering = false;
      const showRegister = () => {
        register.disabled = isRegistering || chosen.size === 0;
      };
      const perWorkspace = new Set(found.filter((server) => server.suggestedPerWorkspace).map(({ name }) => name));
      const mark = (set, name) => (isOn) => {
        if (isOn) set.add(name);
        else set.delete(name);
        showRegister();
      };
      const register = button("Register", async () => {
        const servers = [...chosen];
        isRegistering = true;
        showRegister();
        look.disabled = true;
        say(result, ["Registering…"]);
        try {
          const args = { servers, perWorkspace: servers.filter((name) => perWorkspace.has(name)) };
          const { registered, settings } = await panel.callSettings("register_mcps", args, SAVE_TIMEOUT_MS);
          store.patchData({ settings });
          say(result, ["Registered: " + registered.join(", ")]);
          renderManaged();
          renderFound();
          look.focus();
        } catch (err) {
          say(result, [changeErrorText(err)], true);
          isRegistering = false;
          showRegister();
        }
        look.disabled = false;
      });
      showRegister();
      list.replaceChildren(
        hintLine("“One per workspace” starts a copy of the server for each project. Register works at once, without Save."),
        ...found.map(({ name, transport, disabled }) =>
          el("div", { className: "mcp-row", attrs: { "data-server": name } }, [
            toggle({
              label: name,
              hint: transport + (disabled ? ", turned off in your MCP settings" : ""),
              checked: false,
              onChange: mark(chosen, name),
            }),
            toggle({
              label: "One per workspace",
              name: "One per workspace: " + name,
              checked: perWorkspace.has(name),
              onChange: mark(perWorkspace, name),
            }),
          ]),
        ),
        el("div", { className: "settings-actions" }, [register]),
      );
    }

    updateManaged = () => {
      renderManaged();
      if (list.firstChild) renderFound();
    };
    renderManaged();
    return [managed, el("div", { className: "settings-actions" }, [look]), list, result];
  }

  function codeSection() {
    const state = el("p");
    const area = el("div", { className: "settings-stack" });
    const result = live();
    result.setAttribute("tabindex", "-1");
    const change = button("Change", async () => {
      say(result, []);
      if (area.firstChild) {
        area.replaceChildren();
        renderState();
        change.focus();
        return;
      }
      change.disabled = true;
      try {
        const answer = await store.codeAnswer(true);
        store.patchData({ settings: { ...store.data.settings, codeIntelligence: { server: answer.saved } } });
        area.replaceChildren(codeChoice({ answer, hasUse: true, onSaved, onBusy }));
        renderState();
        const inputs = [...area.querySelectorAll("input")];
        (inputs.find(({ checked }) => checked) ?? inputs[0]).focus();
      } catch (err) {
        say(result, [errorText(err)], true);
        result.focus();
      }
      change.disabled = false;
    });

    function renderState() {
      const verb = area.firstChild ? "Close" : "Change";
      state.textContent = "In use: " + (store.data.settings.codeIntelligence.server ?? "none");
      change.textContent = verb;
      change.setAttribute("aria-label", verb + " code intelligence");
    }

    function onSaved() {
      renderState();
      updateManaged();
    }

    function onBusy(isOn) {
      isCodeBusy = isOn;
      change.disabled = isOn;
    }

    updateCode = renderState;
    renderState();
    return [state, el("div", { className: "settings-actions" }, [change]), result, area];
  }

  function card(id, title, purpose, children) {
    bodies[id] = el("div", { className: "settings-stack" }, children);
    errors[id] = live();
    return el("section", { className: "settings-card", attrs: { "data-section": id, "aria-labelledby": "settings-" + id } }, [
      el("h3", { text: title, attrs: { id: "settings-" + id } }),
      el("p", { className: "settings-purpose", text: purpose }),
      errors[id],
      bodies[id],
    ]);
  }

  function setupButton(text) {
    return window.IgnisSetup ? button(text, startSetup) : null;
  }

  function startSetup() {
    if (!setupRoot.hidden) {
      panel.showView("settings");
      return;
    }
    if (base && hasDraft()) {
      panel.showView("settings");
      const first = isCodeBusy ? "Wait until the code intelligence is saved." : "Save or discard your changes first.";
      renderBar({ lines: [first], isError: true }).focus();
      return;
    }
    settingsRoot.hidden = true;
    setupRoot.hidden = false;
    panel.showView("settings");
    window.IgnisSetup.start();
  }

  function renderSetupNotice() {
    const settings = store.data.settings;
    const isOffered = Boolean(window.IgnisSetup && settings && !settings.completed && !settings.skipped);
    setupNotice.hidden = !isOffered;
    setupNotice.replaceChildren(
      ...(isOffered ? [el("p", { text: "Ignis Swarm is not set up yet." }), button("Start setup", startSetup)] : []),
    );
  }

  function renderDamaged({ message, path, resetCommand }) {
    settingsRoot.replaceChildren(
      el("section", { className: "settings-card settings-stack" }, [
        el("p", { className: "settings-error", text: message }),
        el("p", {}, [el("code", { text: path })]),
        hintLine("Correct the file, or run this command to discard every saved choice:"),
        commandLine(resetCommand),
      ]),
    );
  }

  function renderPage() {
    const { settings, warnings, damaged, providers } = store.data;
    if (damaged) {
      base = null;
      renderDamaged(damaged);
      return;
    }
    base = draftOf(settings);
    draft = draftOf(settings);
    bodies = {};
    errors = {};
    keyRows = [];
    chains = {};
    bar = el("div", { className: "settings-bar", attrs: { role: "region", "aria-label": "Unsaved changes" } });
    const again = settings.completed && setupButton("Run the setup again");
    settingsRoot.replaceChildren(
      el("div", { className: "settings-page" }, [
        !settings.completed &&
          el("div", { className: "settings-notice" }, [el("p", { text: "Ignis Swarm is not set up yet." }), setupButton("Start setup")]),
        warnings.length > 0 && el("div", { className: "settings-notice" }, [el("div", {}, warnings.map((text) => el("p", { text })))]),
        card("keys", "Provider keys", "Your own keys for the model providers. Each provider bills its key, or counts the use against the plan of that key.", providers.map(keyRow)),
        card("workers", "Workers", "Extra agents that work on a provider of your choice.", []),
        card("review", "Code review", "Who reviews finished code. The next step runs when a step fails.", []),
        card("plan", "Plan review", "Who reviews a plan before you see it.", []),
        card("mcp", "MCP servers", "Servers that Ignis runs once and shares between your sessions.", mcpSection()),
        card("code", "Code intelligence", "Agents can ask who uses a function, instead of reading many files.", codeSection()),
        card("more", "More", "Small settings of the plugin.", []),
        again && el("div", { className: "settings-actions" }, [again]),
      ]),
      bar,
    );
    renderDraft();
    renderBar();
  }

  async function load() {
    settingsRoot.replaceChildren(hintLine("Reading the settings…"));
    try {
      await store.load();
    } catch (err) {
      const result = live();
      say(result, ["The settings could not be read: " + errorText(err)], true);
      const retry = () => {
        load();
        settingsTitle.focus();
      };
      settingsRoot.replaceChildren(result, el("div", { className: "settings-actions" }, [button("Try again", retry)]));
      return;
    }
    renderPage();
  }

  function open() {
    setupRoot.hidden = true;
    settingsRoot.hidden = false;
    settingsTitle.focus();
    if (store.data) {
      renderPage();
      return;
    }
    settingsRoot.replaceChildren(hintLine("Reading the settings…"));
    panel.onReady(load);
  }

  function hasDraft() {
    return isSaving || isCodeBusy || changedSections().length > 0;
  }

  async function refresh() {
    if (hasDraft()) return;
    const before = JSON.stringify(store.data);
    const answer = await panel.callSettings("read", {}).catch(() => null);
    if (!answer || !base || hasDraft() || !setupRoot.hidden) return;
    if (JSON.stringify(store.data) !== before) return;
    if (JSON.stringify(answer) === before && isSame(draftOf(answer.settings), base)) return;
    store.data = answer;
    renderSetupNotice();
    renderPage();
  }

  function show() {
    if (!setupRoot.hidden) return;
    if (base) {
      refresh();
      return;
    }
    settingsRoot.replaceChildren(hintLine("Reading the settings…"));
    panel.onReady(load);
  }

  panel.onReady(() => store.load().catch(() => {}));

  window.IgnisSettings = { open, show, parts: { el, choice, modelOptions, keyForm, modelPicker, chainEditor, codeChoice, isCodePicked, store } };
})();
