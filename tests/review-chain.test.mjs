import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_AGY_CLAUDE_MODEL,
  DEFAULT_AGY_GEMINI_MODEL,
  DEFAULT_CLAUDE_CLI_MODEL,
  DEFAULT_PHASE0_EFFORT,
  DEFAULT_PHASE4_EFFORT,
  DISALLOWED_REVIEW_MODEL_PATTERNS,
  MAX_FALLBACK_CHAIN_LENGTH,
  MODEL_SLUG_RE,
  VALID_CHAIN_PROVIDERS,
  VALID_REVIEW_EFFORTS,
  extractSwarmHandoffSegment,
  formatChainSummary,
  isDisallowedReviewModel,
  normalizeChainStep,
  parseAgyModelsOutput,
  resolveEffectiveChain,
  validateChainStep,
  validateFallbackChain,
} from "../scripts/lib/review-chain.mjs";

test("exports expected frozen constants", () => {
  assert.deepEqual([...VALID_CHAIN_PROVIDERS], ["claude", "codex", "agy"]);
  assert.deepEqual([...VALID_REVIEW_EFFORTS], ["low", "medium", "high", "xhigh", "max"]);
  assert.equal(MAX_FALLBACK_CHAIN_LENGTH, 5);
  assert.equal(DEFAULT_CLAUDE_CLI_MODEL, "opus");
  assert.equal(DEFAULT_AGY_CLAUDE_MODEL, "claude-opus-5-5-medium");
  assert.equal(DEFAULT_AGY_GEMINI_MODEL, "gemini-4-neon-high");
  assert.equal(DEFAULT_PHASE4_EFFORT, "medium");
  assert.equal(DEFAULT_PHASE0_EFFORT, "medium");
  assert.equal(Array.isArray(DISALLOWED_REVIEW_MODEL_PATTERNS), true);
  assert.equal(MODEL_SLUG_RE.test("claude-opus-5-5-medium"), true);
  assert.equal(MODEL_SLUG_RE.test("--flag"), false);
});

test("isDisallowedReviewModel blocks pro, hydrogen, and gemini pro orchestrator variants", () => {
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
    null,
    undefined,
    42,
  ];
  for (const model of allowed) {
    assert.equal(isDisallowedReviewModel(model), false, `expected allowed: ${String(model)}`);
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
    { provider: "codex", effort: "medium" },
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
      { provider: "codex", model: "gpt-5.4", effort: null },
    ]),
    "claude(medium) -> codex -> codex/gpt-5.4"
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
    "deepseek-r1\tDeepSeek R1",
    "",
    "--invalid-slug\tBad Flag",
  ].join("\n");

  assert.deepEqual(parseAgyModelsOutput(stdout), {
    claudeModels: ["claude-opus-5-5-medium", "claude-sonnet-4-6"],
    geminiNeonModels: ["gemini-4-neon-high"],
    otherModels: ["deepseek-r1"],
    allModels: ["claude-opus-5-5-medium", "claude-sonnet-4-6", "gemini-4-neon-high", "deepseek-r1"],
  });
});
