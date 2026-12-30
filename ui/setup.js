(function () {
  "use strict";

  const panel = window.IgnisPanel;
  const { el, choice, modelOptions, keyForm, modelPicker, chainEditor, codeChoice, isCodePicked, store } = window.IgnisSettings.parts;
  const root = document.getElementById("setup-root");
  const viewTitle = document.getElementById("settings-title");

  const SAVE_TIMEOUT_MS = 90_000;
  const PROGRAMS = { agy: "Antigravity", claude: "Claude Code", codex: "Codex", memtrace: "Memtrace" };
  const REVIEW_CLIS = ["claude", "codex"];
  const KEY_STATES = { none: "No key", file: "Key saved", environment: "Key set in the environment" };
  const PROVIDER_NOTES = {
    commandcode: "Your plan there needs API access.",
    openrouter: "Not tested with a real account.",
    opencode: "Not tested with a real account.",
    anthropic: "Not tested with a real account. No cost estimate, and the key check does not see the balance.",
  };
  const DEEPSEEK_MODELS = ["deepseek-flash", "deepseek-v4-pro"];
  const PRESETS = {
    all: ["external", "claude", "gemini"],
    claude: ["claude", "gemini"],
    external: ["external", "gemini"],
    gemini: ["gemini"],
  };
  const CARBON_NOTICE =
    "Carbon reviews about as well as Neon and costs much more: Neon (high) matches Carbon (high) at less than half the cost per task (Artificial Analysis, 2026-11-18).";
  const DEFAULT_CLAUDE_EFFORT = "medium";
  const YES_NO = { true: "Yes", false: "No", null: "Not sure" };
  const FIELD_STEPS = [
    [/\breviewRouting\b/, "review"],
    [/\bplanReview\b/, "plan"],
    [/\bworkers\.default(Model|Effort)\b/, "model"],
    [/\bworkers\.provider\b/, "provider"],
    [/\bworkers\.(enabled|maxWorkers|sandbox)\b/, "workers"],
    [/\bexecutionModes\b/, "modes"],
    [/\bupdateAlerts\b/, "updates"],
    [/\bneeds usage credits\b|\bhas no (model|effort) "|\bhas no known effort levels\b/, "model"],
  ];

  function button(text, onClick, { className = "btn", label } = {}) {
    return el("button", { className, text, attrs: { type: "button", "aria-label": label }, on: { click: onClick } });
  }

  function paragraph(text) {
    return el("p", { text });
  }

  function live() {
    return el("div", { className: "settings-live settings-stack", attrs: { "aria-live": "polite", tabindex: "-1" } });
  }

  function errorText(err) {
    return err.message + (err.timedOut ? "; the change may still have been made" : "");
  }

  function checkbox({ label, hint, checked, onChange }) {
    const input = el("input", { attrs: { type: "checkbox" }, on: { change: () => onChange(input.checked) } });
    input.checked = checked;
    return el("label", { className: "settings-toggle" }, [
      input,
      el("span", { className: "settings-choice-text" }, [
        el("span", { text: label }),
        hint && el("span", { className: "settings-hint", text: hint }),
      ]),
    ]);
  }

  function providerOf(id) {
    return store.workerProviders().find((provider) => provider.id === id);
  }

  function lacksKey(id) {
    return providerOf(id).key === "none";
  }

  function stepText({ provider, model, effort }) {
    const name = PROGRAMS[provider] ?? providerOf(provider)?.label ?? provider ?? "Claude Code or Codex";
    return [name, model === undefined ? "(choose below)" : model, effort].filter(Boolean).join(" ");
  }

  function chainText(steps) {
    return steps.map(stepText).join(", then ");
  }

  function stepList(steps) {
    return el("ol", { className: "chain-summary" }, steps.map((step) => el("li", { text: stepText(step) })));
  }

  function isChainReady(steps) {
    return steps.length > 0 && steps.every(({ provider, model }) => model || (REVIEW_CLIS.includes(provider) && model !== undefined));
  }

  function savedAnswers({ completed, workers, reviewRouting, planReview, executionModes, updateAlerts }) {
    if (!completed) return { review: { own: [], picks: {} }, plan: { own: [] } };
    const reviewSteps = reviewRouting.fallbackChain ?? [];
    const planSteps = planReview.fallbackChain ?? [];
    const isSame = planSteps.length > 0 && JSON.stringify(planSteps) === JSON.stringify(reviewSteps);
    const provider = providerOf(workers.provider)?.id;
    const planKinds = { disabled: "disabled", native_subagent: "native_subagent", chain: isSame ? "same" : "own" };
    return {
      workers: workers.enabled,
      provider,
      model: provider ? workers.defaultModel : null,
      effort: (provider && workers.defaultEffort) ?? null,
      review: { kind: reviewSteps.length > 0 ? "own" : undefined, own: reviewSteps, picks: {} },
      plan: { kind: planKinds[planReview.strategy], own: planSteps },
      paidPlan: executionModes.paidPlan,
      updateAlerts: updateAlerts.enabled,
    };
  }

  function start() {
    const saved = store.data.settings;
    const answers = savedAnswers(saved);
    const chosenServers = new Set();
    const perWorkspace = new Set();
    const registered = [];
    const shownKeys = new Set();
    let lookProblem = null;
    let code = null;
    let codeProblem = null;
    let hasSuggested = false;
    let isEditing = false;
    let isBusy = false;
    let screen = null;
    let ownEditor = null;
    let ownEditorCount = 0;

    function look() {
      lookProblem = null;
      const done = () => {
        if (!screen) return;
        screen.onFound();
        if (store.detected) ownEditor?.setDetected(store.detected);
        refresh();
      };
      store.detect().then(done, (err) => {
        lookProblem = err.message;
        done();
      });
    }

    async function lookCode() {
      codeProblem = null;
      try {
        code = await store.codeAnswer(saved.completed);
      } catch (err) {
        codeProblem = err.message;
      }
      if (!screen) return;
      screen.onCode();
      refresh();
    }

    function lookStatus() {
      if (store.detected) return [];
      if (!lookProblem) return [paragraph("Looking for programs and MCP servers on this computer. This takes a few seconds…")];
      const again = button("Try again", () => {
        look();
        screen.onFound();
        screen.heading.focus();
      });
      return [
        el("p", { className: "settings-error", text: lookProblem }),
        el("div", { className: "settings-actions" }, [again]),
      ];
    }

    function foundArea(lines) {
      const node = live();
      const fill = () => node.replaceChildren(...lookStatus(), ...(store.detected ? lines(store.detected).filter(Boolean).map(paragraph) : []));
      fill();
      return { node, fill };
    }

    function otherServers() {
      const managed = store.data.settings.brokerManagedServers;
      return store.detected.mcps.filter(({ name, alreadyManaged }) => !alreadyManaged && !managed.includes(name));
    }

    function serverCount(count) {
      return count + (count === 1 ? " MCP server" : " MCP servers") + " to add.";
    }

    function reviewNotes({ clis, agy }) {
      return [
        !clis.agy && "Antigravity (agy) was not found on this computer.",
        agy.error,
        agy.reviewNotice,
        agy.geminiCarbonModels.length > 0 && CARBON_NOTICE,
      ];
    }

    function slotOptions(slot) {
      const { clis, agy, claude, codex } = store.detected;
      if (slot === "external") return REVIEW_CLIS.filter((id) => clis[id]);
      if (slot === "claudeCode") return [null, ...claude.models];
      if (slot === "codex") return [null, ...codex.models];
      if (slot === "claudeCodeEffort") return store.data.limits.reviewEfforts;
      if (slot === "codexEffort") return [null, ...store.data.limits.reviewEfforts];
      if (slot === "claude") return agy.claudeModels;
      return agy.geminiNeonModels.length > 0 ? [...agy.geminiNeonModels, ...agy.geminiCarbonModels] : [];
    }

    function pickOf(slot) {
      const options = slotOptions(slot);
      const { picks } = answers.review;
      if (options.includes(picks[slot])) return picks[slot];
      if (slot === "claudeCodeEffort") return DEFAULT_CLAUDE_EFFORT;
      if (options.length === 1 || slot === "claudeCode" || slot === "codexEffort") return options[0];
      return slot === "gemini" ? store.detected.agy.geminiNeonModels.find((id) => id.endsWith("-high")) : undefined;
    }

    function presetSteps(kind) {
      return PRESETS[kind].map((slot) => {
        if (slot !== "external") return { provider: "agy", model: pickOf(slot), effort: null };
        const provider = pickOf("external");
        if (provider === "claude") return { provider, model: pickOf("claudeCode"), effort: pickOf("claudeCodeEffort") };
        return { provider, model: provider && pickOf("codex"), effort: provider ? pickOf("codexEffort") : null };
      });
    }

    function presetOptions() {
      if (!store.detected) return [];
      const names = {
        external: slotOptions("external").map((id) => PROGRAMS[id]).join(" or "),
        claude: "Claude in Antigravity",
        gemini: "Gemini Neon in Antigravity",
      };
      return Object.entries(PRESETS)
        .filter(([, slots]) => slots.every((slot) => slotOptions(slot).length > 0))
        .map(([value, slots]) => ({ value, label: slots.map((slot) => names[slot]).join(", then ") + (slots.length === 1 ? " only" : "") }));
    }

    function presetEditor(kind) {
      const { review } = answers;
      const list = el("div");
      const programArea = el("div", { className: "settings-stack" });
      const pick = (slot, legend, labelOf = (id) => id) => {
        const options = slotOptions(slot);
        if (options.length < 2) return null;
        return choice({
          name: slot,
          legend,
          options: [
            ...options.filter((id) => id === null).map((id) => ({ value: id, label: labelOf(id) })),
            ...modelOptions(options.filter((id) => id !== null), labelOf),
          ],
          value: pickOf(slot),
          onChange: (id) => {
            review.picks[slot] = id;
            update();
            if (slot === "external") renderProgram();
          },
        });
      };

      function update() {
        review.steps = presetSteps(kind);
        list.replaceChildren(stepList(review.steps));
        refresh();
      }

      function programFields() {
        const program = PRESETS[kind].includes("external") && pickOf("external");
        if (program === "claude") {
          return [
            pick("claudeCode", "Model of Claude Code", (id) => id ?? "The latest Opus"),
            pick("claudeCodeEffort", "Effort of Claude Code", (level) => (level === DEFAULT_CLAUDE_EFFORT ? level + " (default)" : level)),
          ];
        }
        if (program !== "codex") return [];
        const configured = store.detected.codex.configDefaultModel;
        const ownModel = "The model of its own settings" + (configured ? " (" + configured + ")" : "");
        return [
          pick("codex", "Model of Codex", (id) => id ?? ownModel),
          pick("codexEffort", "Effort of Codex", (level) => level ?? "The effort of its own settings"),
        ];
      }

      function renderProgram() {
        programArea.replaceChildren(...programFields().filter(Boolean));
      }

      update();
      renderProgram();
      return el("div", { className: "settings-stack" }, [
        list,
        PRESETS[kind].includes("external") && pick("external", "Program of step 1", (id) => PROGRAMS[id]),
        programArea,
        PRESETS[kind].includes("claude") && pick("claude", "Claude model"),
        pick("gemini", "Gemini model"),
      ]);
    }

    function ownSteps(answer) {
      const number = ++ownEditorCount;
      ownEditor = chainEditor({
        steps: answer.own,
        providers: store.data.providers,
        detected: store.detected,
        startsOpen: true,
        onChange: (steps) => {
          answer.own = steps;
          refresh();
        },
        onEffortMissing: (isMissing) => {
          if (number !== ownEditorCount) return;
          answer.isEffortMissing = isMissing;
          refresh();
        },
      });
      return ownEditor;
    }

    function isOwnReady({ kind, own, isEffortMissing }) {
      return kind !== "own" || (isChainReady(own) && !isEffortMissing);
    }

    function reviewSteps() {
      return answers.review.kind === "own" ? answers.review.own : (answers.review.steps ?? []);
    }

    function planSteps() {
      if (answers.plan.kind === "same") return reviewSteps();
      return answers.plan.kind === "own" ? answers.plan.own : null;
    }

    function yesNo(name, legend, options) {
      return choice({
        name,
        legend,
        options,
        value: answers[name],
        onChange: (value) => {
          answers[name] = value;
          refresh();
        },
      });
    }

    function welcomeBody() {
      const { node, fill } = foundArea(({ clis, agy }) => {
        const ids = Object.keys(PROGRAMS).filter((id) => clis[id] || id !== "memtrace");
        const names = (isFound) => ids.filter((id) => clis[id] === isFound).map((id) => PROGRAMS[id]).join(", ");
        const servers = otherServers().length;
        return [
          names(true) && "Found: " + names(true) + ".",
          names(false) && "Not found: " + names(false) + ".",
          servers === 0 ? "No MCP servers to add." : serverCount(servers),
          agy.error,
        ];
      });
      return { nodes: [node], onFound: fill };
    }

    function serversBody() {
      const area = el("div", { className: "settings-stack" });
      const { node, fill: fillStatus } = foundArea(() => {
        const count = otherServers().length;
        return [count === 0 ? "There are no other servers to add." : serverCount(count)];
      });
      const mark = (set, name) => (isOn) => {
        if (isOn) set.add(name);
        else set.delete(name);
        refresh();
      };

      function fill() {
        fillStatus();
        if (!store.detected) return;
        const servers = otherServers();
        if (!hasSuggested) {
          for (const { name, suggestedPerWorkspace } of servers) {
            if (suggestedPerWorkspace) perWorkspace.add(name);
          }
          hasSuggested = true;
        }
        area.replaceChildren(
          ...[
            registered.length > 0 && paragraph("Registered: " + registered.join(", ")),
            ...servers.map(({ name, transport, disabled }) =>
              el("div", { className: "mcp-row", attrs: { "data-server": name, role: "group", "aria-label": name } }, [
                checkbox({
                  label: name,
                  hint: transport + (disabled ? ", turned off in your MCP settings" : ""),
                  checked: chosenServers.has(name),
                  onChange: mark(chosenServers, name),
                }),
                checkbox({ label: "One per workspace", checked: perWorkspace.has(name), onChange: mark(perWorkspace, name) }),
              ]),
            ),
          ].filter(Boolean),
        );
      }

      fill();
      return { nodes: [node, area], onFound: fill };
    }

    async function register() {
      const servers = [...chosenServers];
      const args = { servers, perWorkspace: servers.filter((name) => perWorkspace.has(name)) };
      const { registered: names, settings } = await panel.callSettings("register_mcps", args, SAVE_TIMEOUT_MS);
      store.patchData({ settings });
      registered.push(...names);
      chosenServers.clear();
    }

    function codeBody() {
      const status = live();
      const area = el("div", { className: "settings-stack" });
      const again = () => {
        lookCode();
        showCode();
        refresh();
        screen.heading.focus();
      };
      const showCode = () => {
        const problem = codeProblem && [
          errorLine(codeProblem),
          paragraph("You can go on, and choose later in Settings."),
          el("div", { className: "settings-actions" }, [button("Try again", again)]),
        ];
        status.replaceChildren(...(code ? [] : (problem ?? [paragraph("Looking for programs on this computer…")])));
        area.replaceChildren(...(code ? [codeChoice({ answer: code, onPick: refresh, onBusy: setBusy })] : []));
      };
      showCode();
      return { nodes: [status, area], onCode: showCode };
    }

    function workersBody() {
      const { node, fill } = foundArea(({ clis, agy }) => [
        !clis.agy && "Antigravity (agy) was not found on this computer. Workers need it" + (offersPlan() ? ", except the ones on Claude Code." : "."),
        agy.workerNotice,
      ]);
      const options = [
        { value: true, label: "Yes", hint: "You choose the provider and the model next." },
        { value: false, label: "No", hint: "Only the native workers of Antigravity." },
      ];
      return { nodes: [yesNo("workers", "Use provider workers?", options), node], onFound: fill };
    }

    function readKeyPlans() {
      for (const { id } of store.data.providers.filter(({ mayHavePlan }) => mayHavePlan)) {
        store.planSentence(id).then((sentence) => {
          keyPlans[id] = sentence;
          refresh();
        });
      }
    }

    function providerBody() {
      readKeyPlans();
      const options = store.workerProviders().map(({ id, label, key }) => ({
        value: id,
        label,
        hint: store.usesPlan(id)
          ? "No key needed. It uses the Claude Code of this computer, with your sign-in."
          : [KEY_STATES[key] + ".", PROVIDER_NOTES[id]].filter(Boolean).join(" "),
      }));
      const onChange = (id) => {
        const isSaved = saved.completed && id === saved.workers.provider;
        answers.provider = id;
        answers.model = isSaved ? saved.workers.defaultModel : null;
        answers.effort = isSaved ? (saved.workers.defaultEffort ?? null) : null;
        refresh();
      };
      return { nodes: [choice({ name: "provider", legend: "Which provider?", options, value: answers.provider, onChange })] };
    }

    function keyBody() {
      const provider = providerOf(answers.provider);
      shownKeys.add(provider.id);
      const form = () => keyForm({ provider, onChange: refresh, onBusy: setBusy });
      return { nodes: [lacksKey(provider.id) ? form() : paragraph(provider.label + " has a key.")] };
    }

    function modelBody() {
      const { provider, model, effort } = answers;
      const change = (chosen) => {
        Object.assign(answers, chosen);
        refresh();
      };
      if (!lacksKey(provider)) {
        return { nodes: [modelPicker({ providerId: provider, model, effort, needsEffort: false, onChange: change })] };
      }
      const pick = (id) => change({ model: id, effort: null });
      if (provider === "deepseek") {
        const ids = [...new Set([...DEEPSEEK_MODELS, model].filter(Boolean))];
        const options = modelOptions(ids, (id) => id);
        return { nodes: [choice({ name: "model", legend: "Which model?", options, value: model, onChange: pick })] };
      }
      const input = el("input", {
        className: "settings-input",
        attrs: { type: "text", autocomplete: "off", spellcheck: "false" },
        on: { input: () => pick(input.value.trim() || null) },
      });
      input.value = model ?? "";
      const hint = "The exact id that the provider uses. The first worker checks it.";
      const field = el("label", { className: "settings-field" }, [
        el("span", { className: "settings-label", text: "Model id" }),
        input,
        el("span", { className: "settings-hint", text: hint }),
      ]);
      return { nodes: [field] };
    }

    function reviewBody() {
      const { review } = answers;
      const options = el("div");
      const details = el("div", { className: "settings-stack" });
      const { node: notes, fill } = foundArea(reviewNotes);

      function renderDetails() {
        details.replaceChildren(...(review.kind ? [review.kind === "own" ? ownSteps(review) : presetEditor(review.kind)] : []));
      }

      function renderOptions() {
        const hadFocus = [...options.querySelectorAll("input")].includes(document.activeElement);
        options.replaceChildren(
          choice({
            name: "review",
            legend: "Who reviews finished code?",
            options: [...presetOptions(), { value: "own", label: "My own steps", hint: "1 to " + store.data.limits.chainSteps + " steps that you choose." }],
            value: review.kind,
            onChange: (kind) => {
              review.kind = kind;
              renderDetails();
              refresh();
            },
          }),
        );
        const inputs = [...options.querySelectorAll("input")];
        if (hadFocus) (inputs.find(({ checked }) => checked) ?? inputs.at(-1)).focus();
      }

      renderOptions();
      return {
        nodes: [options, details, notes],
        onShown: renderDetails,
        onFound() {
          fill();
          renderOptions();
        },
      };
    }

    function planBody() {
      const { plan } = answers;
      const details = el("div", { className: "settings-stack" });
      const { node: notes, fill } = foundArea((found) => (plan.kind === "own" ? reviewNotes(found) : []));

      function renderDetails() {
        const shown = { same: () => stepList(planSteps()), own: () => ownSteps(plan) }[plan.kind];
        details.replaceChildren(...(shown ? [shown()] : []));
        fill();
      }

      const options = [
        { value: "disabled", label: "Off", hint: "Plans are not reviewed." },
        { value: "native_subagent", label: "Native subagent", hint: "A new Antigravity agent reviews the plan." },
        { value: "same", label: "The same steps as the code review" },
        { value: "own", label: "My own steps", hint: "1 to " + store.data.limits.chainSteps + " steps, only for plans." },
      ];
      const onChange = (kind) => {
        plan.kind = kind;
        renderDetails();
        refresh();
      };
      return {
        nodes: [choice({ name: "plan", legend: "Who reviews a plan?", options, value: plan.kind, onChange }), details, notes],
        onShown: renderDetails,
        onFound: fill,
      };
    }

    function modesBody() {
      const options = [
        { value: true, label: "Yes", hint: "/plan offers them when they fit the task." },
        { value: false, label: "No", hint: "/plan never recommends them." },
        { value: null, label: "Not sure", hint: "/plan shows them with the mark “Paid plan”." },
      ];
      return { nodes: [yesNo("paidPlan", "Does your Antigravity plan include /boost and /teamwork?", options)] };
    }

    function updatesBody() {
      const options = [
        { value: true, label: "Yes", hint: "Ignis looks for a new release at most once a day, in the background." },
        { value: false, label: "No", hint: "Ignis makes no network request for this." },
      ];
      return { nodes: [yesNo("updateAlerts", "Tell you about new releases?", options)] };
    }

    function summaryBody() {
      const area = el("div");
      const rowOf = (step) => {
        const change = () => {
          isEditing = true;
          show(step.id);
        };
        return el("div", { className: "setup-answer", attrs: { "data-step": step.id } }, [
          el("div", { className: "settings-choice-text" }, [
            el("span", { className: "settings-label", text: step.name }),
            el("span", { text: step.summary() }),
          ]),
          button("Change", change, { label: "Change " + step.name }),
        ]);
      };
      const onShown = () => area.replaceChildren(...steps().filter((step) => step.summary).map(rowOf));
      return { nodes: [area], onShown };
    }

    const always = () => true;
    const usesWorkers = () => answers.workers === true;
    const offersPlan = () => store.workerProviders().some(({ id }) => store.usesPlan(id));
    const extraUsageLine = () =>
      saved.workers.allowExtraUsage === true
        ? "Extra usage is on, as you saved it: a worker goes on past the limits of your plan, and your Claude account pays for it. You can change it in Settings."
        : "Extra usage is off: a worker stops when the limits of your plan are reached. You can change it in Settings.";
    const keyPlans = {};
    const payLine = (id) => {
      if (store.usesPlan(id)) return "The usage counts against your Claude plan.";
      return store.mayHavePlan(id)
        ? "It uses your own key, under its own terms: the plan of the key, when the model is on it, or its balance."
        : "It bills your own key, under its own terms.";
    };
    const effortLine = () => {
      if (store.usesPlan(answers.provider)) return "A higher effort thinks longer and uses more of your plan.";
      if (lacksKey(answers.provider)) return "With a key you can also choose an effort level, in Settings.";
      return store.mayHavePlan(answers.provider)
        ? "A higher effort thinks longer, and costs more or uses more of your plan."
        : "A higher effort thinks longer and costs more.";
    };
    const STEPS = [
      {
        id: "welcome",
        title: "Set up Ignis Swarm",
        lines: () => [
          "Short questions about MCP servers, code intelligence, workers, reviews and update alerts.",
          "Keys and MCP servers are saved at once, and so is mcpls when you choose “Set up”. Everything else is saved at the end.",
          saved.completed && "Your saved answers are filled in.",
        ],
        body: welcomeBody,
      },
      {
        id: "mcp",
        name: "MCP servers",
        title: "MCP servers",
        lines: () => [
          "Ignis can run your MCP servers once and share them between your sessions.",
          "A chosen server is copied into the settings of Ignis. Keys that are written in it move to a private file.",
          "“One per workspace” starts a copy for each project. It keeps projects apart and uses more memory.",
        ],
        applies: () => !store.detected || registered.length > 0 || otherServers().length > 0,
        body: serversBody,
        summary: () => (registered.length > 0 ? "Registered: " + registered.join(", ") : "None added"),
        nextText: () => (chosenServers.size > 0 ? "Register and continue" : "Next"),
      },
      {
        id: "code",
        name: "Code intelligence",
        title: "Code intelligence",
        lines: () => ["Agents can ask who uses a function, instead of reading many files.", "A program on this computer answers them. You choose it once for all projects."],
        body: codeBody,
        isDone: () => (code ? isCodePicked(code) : codeProblem !== null),
        summary: () => (code ? (code.picked ?? "None") : "Not changed"),
      },
      {
        id: "workers",
        name: "Provider workers",
        title: "Provider workers",
        lines: () => [
          "Extra agents that run Antigravity (agy) with a model of another provider.",
          "Your own key pays, under the terms of its provider. The panel shows an estimated cost when the prices are known.",
          "Ignis does not read your Antigravity sign-in.",
          offersPlan() && "They can also run Claude Code on your Claude plan, without a key.",
        ],
        body: workersBody,
        isDone: () => answers.workers !== undefined,
        summary: () => YES_NO[answers.workers],
      },
      {
        id: "provider",
        name: "Provider",
        title: "Provider",
        lines: () => [
          "The workers use the models of this provider.",
          payLine(answers.provider),
          keyPlans[answers.provider],
        ],
        applies: usesWorkers,
        body: providerBody,
        isDone: () => Boolean(answers.provider),
        summary: () => providerOf(answers.provider).label,
      },
      {
        id: "key",
        name: "Key",
        title: () => "Key for " + providerOf(answers.provider).label,
        lines: () =>
          lacksKey(answers.provider)
            ? ["No worker can start until a key is saved.", "You can also add it later in Settings."]
            : ["You can replace or remove this key in Settings."],
        applies: () => usesWorkers() && Boolean(answers.provider) && (lacksKey(answers.provider) || shownKeys.has(answers.provider)),
        body: keyBody,
        isDone: () => !lacksKey(answers.provider) || shownKeys.has(answers.provider),
        summary: () => KEY_STATES[providerOf(answers.provider).key],
        nextText: () => (lacksKey(answers.provider) ? "Later" : "Next"),
      },
      {
        id: "model",
        name: "Model",
        title: "Model and effort",
        lines: () => ["A worker uses this model when its task names no other.", effortLine()],
        applies: usesWorkers,
        body: modelBody,
        isDone: () => Boolean(answers.model),
        summary: () => [answers.model, answers.effort].filter(Boolean).join(" "),
      },
      {
        id: "review",
        name: "Code review",
        title: "Code review",
        lines: () => [
          "Another model reviews finished code before it is accepted.",
          "The steps are tried in order. The next one runs only when a step fails.",
          "Each step uses the plan or the key of its own program.",
        ],
        body: reviewBody,
        isDone: () => answers.review.kind !== undefined && isChainReady(reviewSteps()) && isOwnReady(answers.review),
        summary: () => chainText(reviewSteps()),
      },
      {
        id: "plan",
        name: "Plan review",
        title: "Plan review",
        lines: () => ["A reviewer checks a plan before you see it.", "It can find mistakes early, but each plan takes longer and uses more tokens."],
        body: planBody,
        isDone: () => answers.plan.kind !== undefined && (planSteps() === null || isChainReady(planSteps())) && isOwnReady(answers.plan),
        summary: () =>
          ({ disabled: "Off", native_subagent: "Native subagent", same: "The same steps as the code review" })[answers.plan.kind] ??
          chainText(planSteps()),
      },
      {
        id: "modes",
        name: "/boost and /teamwork",
        title: "/boost and /teamwork",
        lines: () => ["These two modes of Antigravity need a paid plan.", "Your answer tells /plan if it can offer them."],
        body: modesBody,
        isDone: () => answers.paidPlan !== undefined,
        summary: () => YES_NO[answers.paidPlan],
      },
      {
        id: "updates",
        name: "Update alerts",
        title: "Update alerts",
        lines: () => ["A notice at the start of a session when a new version of Ignis Swarm is out."],
        body: updatesBody,
        isDone: () => answers.updateAlerts !== undefined,
        summary: () => YES_NO[answers.updateAlerts],
      },
      {
        id: "summary",
        title: "Check your answers",
        lines: () => ["Save writes these answers to the settings of Ignis.", usesWorkers() && store.usesPlan(answers.provider) && extraUsageLine()],
        body: summaryBody,
        nextText: () => "Save",
      },
    ].map((step) => ({ applies: always, isDone: always, nextText: () => "Next", ...step }));

    function steps() {
      return STEPS.filter((step) => step === screen.step || step.applies());
    }

    function refresh() {
      if (!screen) return;
      const { step, count, lines, next, back, corner } = screen;
      const shown = steps();
      count.textContent = "Step " + (shown.indexOf(step) + 1) + " of " + shown.length;
      lines.replaceChildren(...step.lines().filter(Boolean).map(paragraph));
      next.textContent = step.nextText();
      next.disabled = isBusy || !step.isDone();
      back.disabled = isBusy;
      corner.disabled = isBusy;
    }

    function showError(lines) {
      screen.result.replaceChildren(...lines);
      screen.result.focus();
    }

    function errorLine(text) {
      return el("p", { className: "settings-error", text });
    }

    function setBusy(isOn) {
      isBusy = isOn;
      screen.question.inert = isOn;
      refresh();
    }

    async function busy(work, text) {
      const { result, body } = screen;
      body.inert = true;
      setBusy(true);
      result.replaceChildren(paragraph(text));
      try {
        await work();
        return null;
      } catch (err) {
        return errorText(err);
      } finally {
        body.inert = false;
        result.replaceChildren();
        setBusy(false);
      }
    }

    async function goNext() {
      if (isBusy) return;
      const { step } = screen;
      if (step.id === "summary") {
        await save();
        return;
      }
      if (step.id === "mcp" && chosenServers.size > 0) {
        const problem = await busy(register, "Registering…");
        if (problem) {
          showError([errorLine(problem)]);
          return;
        }
      }
      const shown = steps();
      const target = isEditing ? (shown.find(({ isDone }) => !isDone()) ?? shown.at(-1)) : shown[shown.indexOf(step) + 1];
      show(target.id);
    }

    function goBack() {
      const shown = steps();
      isEditing = false;
      show(shown[shown.indexOf(screen.step) - 1].id);
    }

    function show(id, problem) {
      const step = STEPS.find((entry) => entry.id === id);
      if (id === "summary") isEditing = false;
      const heading = el("h3", {
        text: typeof step.title === "function" ? step.title() : step.title,
        attrs: { id: "setup-heading", tabindex: "-1", "aria-describedby": "setup-count" },
      });
      const count = el("p", { className: "settings-hint", attrs: { id: "setup-count" } });
      const lines = el("div", { className: "setup-lines" });
      const question = el("div", { className: "setup-question" });
      const corner = button(saved.completed ? "Close" : "Skip setup", ask);
      const back = button("Back", goBack);
      const next = button("", goNext, { className: "btn btn-primary" });
      const result = live();
      back.hidden = id === "welcome";
      const { nodes, onShown = () => {}, onFound = () => {}, onCode = () => {} } = step.body();
      const body = el("section", { className: "settings-card settings-stack setup-step", attrs: { "aria-labelledby": "setup-heading" } }, [
        heading,
        lines,
        problem && errorLine(problem),
        ...nodes,
      ]);
      screen = { step, heading, count, lines, question, corner, back, next, result, body, onFound, onCode };
      root.replaceChildren(
        el("div", { className: "settings-page" }, [
          el("div", { className: "setup-top" }, [count, corner]),
          question,
          body,
          result,
          el("div", { className: "setup-nav" }, [back, next]),
        ]),
      );
      refresh();
      onShown();
      heading.focus();
    }

    function ask() {
      const { question, corner } = screen;
      const isAgain = saved.completed;
      const keep = button("Keep going", () => {
        question.replaceChildren();
        corner.hidden = false;
        corner.focus();
      });
      const stop = button(isAgain ? "Close without saving" : "Skip", isAgain ? leave : skip);
      const text = isAgain
        ? "Close the setup? Your new answers are not saved. Keys, MCP servers and an mcpls that you set up here stay."
        : "Skip the setup? You can start it later in Settings. Keys, MCP servers and an mcpls that you set up here stay.";
      corner.hidden = true;
      question.replaceChildren(el("div", { className: "settings-notice" }, [
          el("p", { text, attrs: { id: "setup-question-text" } }),
          el("div", { className: "settings-actions" }, [stop, keep]),
        ]));
      keep.setAttribute("aria-describedby", "setup-question-text");
      keep.focus();
    }

    async function skip() {
      if (isBusy) return;
      const problem = await busy(() => store.save({ completed: false, skipped: true }), "Saving…");
      if (problem) showError([errorLine(problem)]);
      else leave();
    }

    function patchOf() {
      const noLegacy = { headlessBackend: null, headlessModel: null };
      const chain = planSteps();
      return {
        completed: true,
        reviewRouting: { ...saved.reviewRouting, ...noLegacy, strategy: "chain", fallbackChain: reviewSteps() },
        planReview: { ...saved.planReview, ...noLegacy, strategy: chain ? "chain" : answers.plan.kind, fallbackChain: chain },
        executionModes: { paidPlan: answers.paidPlan },
        updateAlerts: { enabled: answers.updateAlerts },
        workers: answers.workers
          ? { enabled: true, provider: answers.provider, defaultModel: answers.model, defaultEffort: answers.effort }
          : { enabled: false },
      };
    }

    async function saveCode() {
      if (!code || !isCodePicked(code) || code.picked === code.saved) return null;
      try {
        await store.changeCode(code, "code_use", { server: code.picked });
        return null;
      } catch (err) {
        return errorText(err);
      }
    }

    async function save() {
      let answer;
      let codeFailure;
      const problem = await busy(async () => {
        answer = await store.save(patchOf());
        codeFailure = await saveCode();
      }, "Saving…");
      if (!problem) {
        showDone(answer.notices, codeFailure);
        return;
      }
      const named = FIELD_STEPS.find(([pattern]) => pattern.test(problem));
      const goTo = () => {
        isEditing = true;
        show(named[1], problem);
      };
      const fix = named && el("div", { className: "settings-actions" }, [button("Go to the step", goTo)]);
      showError([errorLine(problem), fix].filter(Boolean));
    }

    function showDone(notices, codeFailure) {
      const heading = el("h3", { text: "Setup saved", attrs: { tabindex: "-1" } });
      const needsKey = answers.workers && lacksKey(answers.provider);
      const open = needsKey && providerOf(answers.provider).label + " has no key yet. No worker can start until you add one in Settings.";
      screen = null;
      root.replaceChildren(
        el("div", { className: "settings-page" }, [
          el("section", { className: "settings-card settings-stack setup-step" }, [
            heading,
            codeFailure && errorLine("Your choice of code intelligence was not saved: " + codeFailure),
            codeFailure && paragraph("You can make this choice in Settings, under “Code intelligence”."),
            ...[open || "You can change every answer in Settings.", ...notices].map(paragraph),
          ]),
          el("div", { className: "setup-nav" }, [
            button("Go to Workers", () => {
              leave();
              panel.showView("workers");
            }),
            button("Go to Settings", leave, { className: "btn btn-primary" }),
          ]),
        ]),
      );
      heading.focus();
    }

    function leave() {
      screen = null;
      root.replaceChildren();
      viewTitle.textContent = "Settings";
      window.IgnisSettings.open();
    }

    viewTitle.textContent = "Setup";
    store.detected = null;
    look();
    lookCode();
    show("welcome");
  }

  window.IgnisSetup = { start };
})();
