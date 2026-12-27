import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_AGY_CLAUDE_MODEL,
  DEFAULT_AGY_GEMINI_MODEL,
  DEFAULT_CLAUDE_CLI_MODEL,
  DEFAULT_PHASE0_EFFORT,
  DEFAULT_PHASE4_EFFORT,
  DEFAULT_WORKER_MODELS,
  MAX_FALLBACK_CHAIN_LENGTH,
  MODEL_SLUG_RE,
  VALID_CHAIN_PROVIDERS,
  VALID_REVIEW_EFFORTS,
  executionBackendOf,
  extractSwarmHandoffSegment,
  formatChainSummary,
  isDisallowedReviewModel,
  isProviderStep,
  normalizeChainStep,
  parseAgyModelsOutput,
  resolveEffectiveChain,
  reviewChainNotices,
  reviewModelNotice,
  validateChainStep,
  validateFallbackChain,
} from "../scripts/lib/review-chain.mjs";
import { EFFORT_RE, MODEL_ID_RE, READY_PROVIDER_IDS } from "../scripts/workers/providers/index.mjs";

const CARBON_NOTICE =
  "Gemini Carbon reviews about as well as Neon and costs much more: Neon (high) matches Carbon (high) at less than half the cost per task (Artificial Analysis, 2026-11-18). Prefer gemini-4-neon-high unless you want Carbon.";

test("exports expected frozen constants", () => {
  assert.deepEqual([...VALID_CHAIN_PROVIDERS], ["claude", "codex", "agy"]);
  assert.deepEqual([...VALID_REVIEW_EFFORTS], ["low", "medium", "high", "xhigh", "max"]);
  assert.equal(MAX_FALLBACK_CHAIN_LENGTH, 5);
  assert.equal(DEFAULT_CLAUDE_CLI_MODEL, "opus");
  assert.equal(DEFAULT_AGY_CLAUDE_MODEL, "claude-opus-5-5-medium");
  assert.equal(DEFAULT_AGY_GEMINI_MODEL, "gemini-4-neon-high");
  assert.equal(DEFAULT_PHASE4_EFFORT, "medium");
  assert.equal(DEFAULT_PHASE0_EFFORT, "medium");
  assert.equal(MODEL_SLUG_RE.test("claude-opus-5-5-medium"), true);
  assert.equal(MODEL_SLUG_RE.test("--flag"), false);
});

test("DEFAULT_WORKER_MODELS names one model per worker role and is frozen", () => {
  assert.deepEqual(DEFAULT_WORKER_MODELS, {
    coding: "gemini-helium-medium",
    mechanical: "gemini-helium-low",
    verifier: "gemini-4-neon-medium",
    fallback: "gemini-4-neon-medium",
  });
  assert.equal(Object.isFrozen(DEFAULT_WORKER_MODELS), true);
});

test("isDisallowedReviewModel blocks refused tiers, bare pro and flash aliases, and Gemini names without neon or carbon", () => {
  const disallowed = [
    "pro",
    "PRO",
    "  pro  ",
    "antigravity:pro",
    "google/pro",
    "gemini-4-hydrogen-high",
    "google/gemini-4-hydrogen-high",
    "Gemini 4 Hydrogen (High)",
    "gemini_pro_orchestrator",
    "gemini-pro-orchestrator",
    "Gemini Pro Orchestrator",
    "gemini-pro-orchestrator-neon",
    "gemini-4-neon-hydrogen",
    "helium",
    "hydrogen-v2",
    "agy/pro",
    "google:pro",
    "pro-high",
    "Pro (High)",
    "google/pro-high",
    "pro/",
    "agy/pro-high:",
    "flash",
    "flash-low",
    "agy:flash-medium",
    "gemini-pro",
    "gemini3pro",
    "geminipro",
    "gemini-3-pro-high",
    "google/gemini-3-pro",
    "Gemini 3 Pro (High)",
    "Gemini 4 Helium (High)",
    "gemini-5-zinc-high",
  ];
  for (const model of disallowed) {
    assert.equal(isDisallowedReviewModel(model), true, `expected disallowed: ${model}`);
  }

  const allowed = [
    "opus",
    "sonnet",
    "claude-opus-5-5-medium",
    "gemini-4-neon-high",
    "gpt-5.4",
    "production-model",
    "gpt-5-pro",
    "openai/gpt-5-pro",
    "deepseek-v4-pro",
    "gemini-5-neon-high",
    "gemini-neon-high",
    "Gemini 4 Neon (High)",
    "gemini-4-carbon-high",
    "Gemini 4 Carbon (High)",
    "",
    "   ",
    null,
    undefined,
    42,
  ];
  for (const model of allowed) {
    assert.equal(isDisallowedReviewModel(model), false, `expected allowed: ${String(model)}`);
  }
});

for (const model of [
  "gemini-helium-high",
  "gemini-helium-medium",
  "gemini-4-hydrogen-high",
  "gemini-pro",
  "gemini-3-pro-high",
  "gemini-3-pro-orchestrator",
  "gemini-pro-orchestrator-neon",
  "pro",
  "pro-high",
  "flash",
  "gemini-3.8-flash-medium",
  "gemini-5-zinc-high",
]) {
  test(`validateFallbackChain refuses ${model} and the reason names it`, () => {
    const error = validateFallbackChain([
      { provider: "agy", model: DEFAULT_AGY_GEMINI_MODEL },
      { provider: "agy", model },
    ]);
    assert.equal(error, `fallbackChain[1].model "${model}" is disallowed for review`);
  });
}

for (const step of [
  { provider: "agy", model: "gemini-4-neon-high" },
  { provider: "agy", model: "gemini-5-neon-high" },
  { provider: "agy", model: "claude-opus-5-5-medium" },
  { provider: "codex", model: "gpt-5-pro" },
  { provider: "claude", model: "opus" },
]) {
  test(`validateFallbackChain accepts ${step.provider}/${step.model} without notices`, () => {
    assert.equal(validateFallbackChain([step]), null);
    assert.deepEqual(reviewChainNotices([step]), []);
  });
}

test("a chain with two Carbon steps is accepted and returns the cost notice once", () => {
  const chain = [
    { provider: "agy", model: "gemini-4-carbon-high" },
    { provider: "agy", model: DEFAULT_AGY_GEMINI_MODEL },
    { provider: "agy", model: "gemini-4-carbon-low" },
  ];
  assert.equal(validateFallbackChain(chain), null);
  assert.deepEqual(reviewChainNotices(chain), [CARBON_NOTICE]);
});

test("reviewModelNotice returns the cost notice only for Gemini Carbon", () => {
  for (const model of ["gemini-4-carbon-high", "google/gemini-5-carbon-low", "Gemini 4 Carbon (High)"]) {
    assert.equal(reviewModelNotice(model), CARBON_NOTICE, model);
  }
  for (const model of ["gemini-4-neon-high", "gemini-4-carbon-hydrogen", "opus", "carbonara-1", "", null, undefined, 42]) {
    assert.equal(reviewModelNotice(model), null, String(model));
  }
});

test("reviewChainNotices returns an empty list for anything that is not a chain", () => {
  for (const value of [null, undefined, "gemini-4-carbon-high", 42, {}, [], [null, 42, "gemini-4-carbon-high"]]) {
    assert.deepEqual(reviewChainNotices(value), []);
  }
});

test("validateFallbackChain accepts valid 1-, 2-, and 3-step chains and normalizeChainStep preserves order", () => {
  const one = [{ provider: "claude", model: "opus", effort: "high" }];
  const two = [
    { provider: "codex", model: null },
    { provider: "agy", model: DEFAULT_AGY_GEMINI_MODEL },
  ];
  const three = [
    { provider: "claude" },
    { provider: "agy", model: DEFAULT_AGY_CLAUDE_MODEL },
    { provider: "agy", model: DEFAULT_AGY_GEMINI_MODEL },
  ];

  assert.equal(validateFallbackChain(one), null);
  assert.equal(validateFallbackChain(two), null);
  assert.equal(validateFallbackChain(three), null);

  const normalized = three.map((step) => normalizeChainStep(step, { defaultEffort: "medium" }));
  assert.deepEqual(normalized, [
    { provider: "claude", model: null, effort: "medium" },
    { provider: "agy", model: DEFAULT_AGY_CLAUDE_MODEL, effort: null },
    { provider: "agy", model: DEFAULT_AGY_GEMINI_MODEL, effort: null },
  ]);
  assert.deepEqual(normalizeChainStep({ provider: "codex" }), {
    provider: "codex",
    model: null,
    effort: null,
  });
});

test("a codex step takes the efforts of a claude step, and none unless it is given", () => {
  for (const effort of ["low", "medium", "high", "xhigh", "max"]) {
    const step = { provider: "codex", model: "gpt-5.4", effort };
    assert.equal(validateFallbackChain([step]), null, effort);
    assert.deepEqual(normalizeChainStep(step, { defaultEffort: "medium" }), step);
  }
  assert.equal(normalizeChainStep({ provider: "codex", effort: null }, { defaultEffort: "high" }).effort, null);
  assert.match(validateChainStep({ provider: "codex", effort: "turbo" }), /effort must be one of low, medium, high, xhigh, max/);
  const legacy = resolveEffectiveChain({ strategy: "headless_always", headlessBackend: "codex", effort: "high" }, { phase: "phase4" });
  assert.equal(legacy.steps[0].effort, null, "an old configuration keeps the effort of Codex");
});

test("validateFallbackChain rejects disallowed models, flag injection, missing agy model, and invalid shapes", () => {
  const badSteps = [
    null,
    [],
    "claude",
    { provider: "claude", unknown: 1 },
    { provider: "unknown" },
    { provider: "agy", model: null },
    { provider: "agy", model: "" },
    { provider: "agy", model: DEFAULT_AGY_GEMINI_MODEL, effort: "high" },
    { provider: "agy", model: "pro" },
    { provider: "agy", model: "antigravity:pro" },
    { provider: "agy", model: "google/pro" },
    { provider: "agy", model: "gemini-4-hydrogen-high" },
    { provider: "agy", model: "google/gemini-4-hydrogen-high" },
    { provider: "agy", model: "Gemini 4 Hydrogen (High)" },
    { provider: "agy", model: "gemini_pro_orchestrator" },
    { provider: "agy", model: "--flag" },
    { provider: "claude", model: "--flag" },
    { provider: "claude", model: "pro" },
    { provider: "claude", effort: "turbo" },
    { provider: "codex", model: "--flag" },
    { provider: "codex", model: "gemini-4-hydrogen-high" },
    { provider: "codex", effort: "turbo" },
    { provider: "codex", effort: "ultra" },
    { provider: "codex", effort: 3 },
  ];

  for (const step of badSteps) {
    assert.equal(typeof validateChainStep(step), "string", `expected error for ${JSON.stringify(step)}`);
    assert.equal(typeof validateFallbackChain([step]), "string", `expected chain error for ${JSON.stringify(step)}`);
  }

  assert.equal(typeof validateFallbackChain([]), "string");
  assert.equal(typeof validateFallbackChain(null), "string");
  const tooLong = Array.from({ length: MAX_FALLBACK_CHAIN_LENGTH + 1 }, () => ({
    provider: "agy",
    model: DEFAULT_AGY_GEMINI_MODEL,
  }));
  assert.equal(typeof validateFallbackChain(tooLong), "string");
});

test("resolveEffectiveChain enforces phase0 precedence so disabled and native_subagent beat stale fallbackChain", () => {
  const staleChain = [{ provider: "claude", model: "opus", effort: "high" }];

  assert.deepEqual(
    resolveEffectiveChain({ strategy: "disabled", fallbackChain: staleChain }, { phase: "phase0" }),
    { mode: "disabled", steps: [], isLegacy: false }
  );
  assert.deepEqual(
    resolveEffectiveChain({ strategy: "native_subagent", fallbackChain: staleChain }, { phase: "phase0" }),
    { mode: "native_inherit", steps: [], isLegacy: false }
  );
  assert.deepEqual(
    resolveEffectiveChain({ strategy: "chain", fallbackChain: staleChain }, { phase: "phase0" }),
    { mode: "chain", steps: [{ provider: "claude", model: "opus", effort: "high" }], isLegacy: false }
  );
  assert.deepEqual(
    resolveEffectiveChain({ strategy: "chain", fallbackChain: [] }, { phase: "phase0" }),
    { mode: "unconfigured", steps: [], isLegacy: false }
  );
  assert.deepEqual(
    resolveEffectiveChain({ strategy: "chain" }, { phase: "phase0" }),
    { mode: "unconfigured", steps: [], isLegacy: false }
  );
  assert.deepEqual(resolveEffectiveChain(null, { phase: "phase0" }), {
    mode: "unconfigured",
    steps: [],
    isLegacy: false,
  });
});

test("resolveEffectiveChain translates legacy v1.5 strategies without pro or hydrogen", () => {
  assert.deepEqual(
    resolveEffectiveChain({ strategy: "antigravity_gemini_only" }, { phase: "phase4" }),
    {
      mode: "chain",
      steps: [{ provider: "agy", model: DEFAULT_AGY_GEMINI_MODEL, effort: null }],
      isLegacy: true,
    }
  );

  assert.deepEqual(
    resolveEffectiveChain(
      { strategy: "antigravity_first", headlessBackend: "claude", headlessModel: "opus", effort: "high" },
      { phase: "phase4" }
    ),
    {
      mode: "chain",
      steps: [
        { provider: "agy", model: DEFAULT_AGY_GEMINI_MODEL, effort: null },
        { provider: "claude", model: "opus", effort: "high" },
      ],
      isLegacy: true,
    }
  );

  assert.deepEqual(
    resolveEffectiveChain({ strategy: "antigravity_first" }, { phase: "phase4" }),
    {
      mode: "chain",
      steps: [{ provider: "agy", model: DEFAULT_AGY_GEMINI_MODEL, effort: null }],
      isLegacy: true,
    }
  );

  assert.deepEqual(
    resolveEffectiveChain(
      { strategy: "headless_always", headlessBackend: "codex", headlessModel: null },
      { phase: "phase4" }
    ),
    {
      mode: "chain",
      steps: [
        { provider: "codex", model: null, effort: null },
        { provider: "agy", model: DEFAULT_AGY_GEMINI_MODEL, effort: null },
      ],
      isLegacy: true,
    }
  );

  assert.deepEqual(
    resolveEffectiveChain(
      { strategy: "headless_always", headlessBackend: "claude", effort: "low" },
      { phase: "phase0" }
    ),
    {
      mode: "chain",
      steps: [
        { provider: "claude", model: null, effort: "low" },
        { provider: "agy", model: DEFAULT_AGY_GEMINI_MODEL, effort: null },
      ],
      isLegacy: true,
    }
  );

  assert.deepEqual(
    resolveEffectiveChain({ strategy: "headless_always" }, { phase: "phase4" }),
    { mode: "unconfigured", steps: [], isLegacy: true }
  );

  assert.deepEqual(
    resolveEffectiveChain(
      { strategy: "headless_always", headlessBackend: "claude", headlessModel: "gemini-4-hydrogen-high" },
      { phase: "phase4" }
    ),
    { mode: "unconfigured", steps: [], isLegacy: true }
  );

  const customChain = [{ provider: "agy", model: DEFAULT_AGY_CLAUDE_MODEL }];
  assert.deepEqual(
    resolveEffectiveChain({ strategy: "antigravity_first", fallbackChain: customChain }, { phase: "phase4" }),
    {
      mode: "chain",
      steps: [{ provider: "agy", model: DEFAULT_AGY_CLAUDE_MODEL, effort: null }],
      isLegacy: true,
    }
  );
});

test("extractSwarmHandoffSegment collects contiguous agy steps and returns nextResumeIndex", () => {
  const m1 = { provider: "agy", model: DEFAULT_AGY_CLAUDE_MODEL, effort: null };
  const c1 = { provider: "claude", model: "opus", effort: "medium" };
  const m2 = { provider: "agy", model: DEFAULT_AGY_GEMINI_MODEL, effort: null };

  assert.deepEqual(extractSwarmHandoffSegment([m1, c1, m2], 0), {
    swarmSteps: [m1],
    nextResumeIndex: 1,
  });
  assert.deepEqual(extractSwarmHandoffSegment([m1, m2, c1], 0), {
    swarmSteps: [m1, m2],
    nextResumeIndex: 2,
  });
  assert.deepEqual(extractSwarmHandoffSegment([c1, m1, m2], 1), {
    swarmSteps: [m1, m2],
    nextResumeIndex: null,
  });
  assert.deepEqual(extractSwarmHandoffSegment([c1, m1], 0), {
    swarmSteps: [],
    nextResumeIndex: 0,
  });
});

test("formatChainSummary renders human-readable chain descriptions", () => {
  assert.equal(
    formatChainSummary([
      { provider: "claude", model: "opus", effort: "medium" },
      { provider: "agy", model: DEFAULT_AGY_CLAUDE_MODEL, effort: null },
      { provider: "agy", model: DEFAULT_AGY_GEMINI_MODEL, effort: null },
    ]),
    "claude/opus(medium) -> agy/claude-opus-5-5-medium -> agy/gemini-4-neon-high"
  );
  assert.equal(
    formatChainSummary([
      { provider: "claude", model: null, effort: "medium" },
      { provider: "codex", model: null, effort: null },
      { provider: "codex", model: "gpt-5.4", effort: "high" },
    ]),
    "claude(medium) -> codex -> codex/gpt-5.4(high)"
  );
  assert.equal(formatChainSummary([]), "");
});

test("parseAgyModelsOutput parses tab-delimited slugs, filters disallowed models, and buckets results", () => {
  const stdout = [
    "claude-opus-5-5-medium\tClaude Opus 5.5 (Medium)",
    "claude-sonnet-4-6\tClaude Sonnet 4.6",
    "gemini-4-neon-high\tGemini 4 Neon (High)",
    "gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)",
    "gemini_pro_orchestrator\tGemini Pro Orchestrator",
    "pro\tPro",
    "gemini-neon-high\tGemini Neon (High)",
    "gemini-4-carbon-high\tGemini 4 Carbon (High)",
    "gemini-helium-high\tGemini Helium (High)",
    "gemini-3.8-flash-medium\tGemini 3.8 Flash (Medium)",
    "deepseek-r1\tDeepSeek R1",
    "",
    "--invalid-slug\tBad Flag",
  ].join("\n");

  assert.deepEqual(parseAgyModelsOutput(stdout), {
    claudeModels: ["claude-opus-5-5-medium", "claude-sonnet-4-6"],
    geminiNeonModels: ["gemini-4-neon-high", "gemini-neon-high"],
    geminiCarbonModels: ["gemini-4-carbon-high"],
    geminiHeliumModels: ["gemini-helium-high"],
    otherModels: ["deepseek-r1"],
    allModels: [
      "claude-opus-5-5-medium",
      "claude-sonnet-4-6",
      "gemini-4-neon-high",
      "gemini-neon-high",
      "gemini-4-carbon-high",
      "deepseek-r1",
    ],
  });
  assert.deepEqual(parseAgyModelsOutput(""), {
    claudeModels: [],
    geminiNeonModels: [],
    geminiCarbonModels: [],
    geminiHeliumModels: [],
    otherModels: [],
    allModels: [],
  });
});

test("parseAgyModelsOutput lists Helium models only in geminiHeliumModels, once each, in the order of the list", () => {
  const stdout = [
    "gemini-helium-medium\tGemini Helium (Medium)",
    "gemini-4-neon-medium\tGemini Neon (Medium)",
    "gemini-helium-low\tGemini Helium (Low)",
    "gemini-helium-medium\tGemini Helium (Medium)",
    "gemini-4-hydrogen-low\tGemini Hydrogen (Low)",
    "gemini-pro-orchestrator-neon\tOrchestrator (Neon)",
    "gemini-pro-orchestrator-helium\tOrchestrator (Helium)",
    "gemini-helium-high\tOrchestrator (Helium)",
    "gemini-helium-xhigh",
  ].join("\r\n");

  assert.deepEqual(parseAgyModelsOutput(stdout), {
    claudeModels: [],
    geminiNeonModels: ["gemini-4-neon-medium"],
    geminiCarbonModels: [],
    geminiHeliumModels: ["gemini-helium-medium", "gemini-helium-low", "gemini-helium-xhigh"],
    otherModels: [],
    allModels: ["gemini-4-neon-medium"],
  });
});

const FLASH_STEP = { provider: "commandcode", model: "deepseek/deepseek-v4.1-flash", effort: "max" };

for (const [label, step, error] of [
  ["a model with an effort", FLASH_STEP, null],
  ["a model without an effort", { provider: "deepseek", model: "deepseek-flash" }, null],
  ["a model with the effort null", { provider: "openrouter", model: "~maker/model:free", effort: null }, null],
  ["a model id of 128 characters", { provider: "opencode", model: "m".repeat(128) }, null],
  ["an effort level that only the provider knows", { ...FLASH_STEP, effort: "ultra" }, null],
  ["no model", { provider: "deepseek" }, "step.model must be a non-empty model slug"],
  ["the model null", { ...FLASH_STEP, model: null }, "step.model must be a non-empty model slug"],
  ["a model that looks like a flag", { ...FLASH_STEP, model: "--flag" }, `step.model must match ${MODEL_ID_RE}`],
  ["a model id of 129 characters", { ...FLASH_STEP, model: "m".repeat(129) }, `step.model must match ${MODEL_ID_RE}`],
  [
    "a refused Gemini model",
    { ...FLASH_STEP, model: "google/gemini-helium" },
    'step.model "google/gemini-helium" is disallowed for review',
  ],
  ["an effort with a space", { ...FLASH_STEP, effort: "very high" }, `step.effort must match ${EFFORT_RE}`],
  ["an effort that is no text", { ...FLASH_STEP, effort: 3 }, `step.effort must match ${EFFORT_RE}`],
  ["another property", { ...FLASH_STEP, key: "x" }, "step.key is not a supported chain step property"],
  [
    "an unknown provider",
    { ...FLASH_STEP, provider: "nobody" },
    `step.provider must be one of claude, codex, agy, ${READY_PROVIDER_IDS.join(", ")}`,
  ],
  [
    "Claude Code, which only runs workers",
    { ...FLASH_STEP, provider: "claude-code" },
    "step.provider must be one of claude, codex, agy, deepseek, openrouter, opencode, commandcode, anthropic",
  ],
  [
    "agy and an id that only a provider step may have",
    { provider: "agy", model: "~maker/model" },
    `step.model must match ${MODEL_SLUG_RE}`,
  ],
]) {
  test(`a chain step with ${label} is ${error ? "refused" : "valid"}`, () => {
    assert.equal(validateChainStep(step), error);
  });
}

test("isProviderStep and executionBackendOf tell the steps that agy runs on a model of a provider", () => {
  for (const provider of READY_PROVIDER_IDS) {
    assert.equal(isProviderStep({ provider, model: "m" }), true, provider);
    assert.equal(executionBackendOf({ provider, model: "m" }), "agy", provider);
  }
  for (const provider of VALID_CHAIN_PROVIDERS) {
    assert.equal(isProviderStep({ provider }), false, provider);
    assert.equal(executionBackendOf({ provider }), provider);
  }
  for (const value of [null, undefined, {}, { provider: "nobody" }]) {
    assert.equal(isProviderStep(value), false);
  }
});

test("a chain with provider steps keeps their provider, model and effort, without the default effort of the phase", () => {
  const fallbackChain = [FLASH_STEP, { provider: "deepseek", model: "deepseek-flash" }, { provider: "claude" }];
  for (const phase of ["phase0", "phase4"]) {
    const { mode, steps } = resolveEffectiveChain({ strategy: "chain", fallbackChain }, { phase });
    assert.equal(mode, "chain");
    assert.deepEqual(steps, [
      FLASH_STEP,
      { provider: "deepseek", model: "deepseek-flash", effort: null },
      { provider: "claude", model: null, effort: "medium" },
    ]);
    assert.equal(validateFallbackChain(steps), null);
  }
});

test("formatChainSummary names the provider, the model and the effort of a provider step", () => {
  assert.equal(
    formatChainSummary([FLASH_STEP, { provider: "deepseek", model: "deepseek-flash", effort: null }]),
    "commandcode/deepseek/deepseek-v4.1-flash(max) -> deepseek/deepseek-flash"
  );
});

test("extractSwarmHandoffSegment stops at a provider step", () => {
  const agy = { provider: "agy", model: DEFAULT_AGY_GEMINI_MODEL, effort: null };
  assert.deepEqual(extractSwarmHandoffSegment([agy, FLASH_STEP, agy], 0), { swarmSteps: [agy], nextResumeIndex: 1 });
  assert.deepEqual(extractSwarmHandoffSegment([FLASH_STEP, agy], 0), { swarmSteps: [], nextResumeIndex: 0 });
});
