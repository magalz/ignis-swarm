import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { buildReviewUsage, nameStepReason, refuseProviderSteps, resolveProviderStep, verdictUsageField } from "../scripts/lib/provider-steps.mjs";

const FLASH = { provider: "deepseek", model: "deepseek-flash", effort: "max" };
const PRO = { provider: "deepseek", model: "deepseek-v4-pro", effort: "low" };
const AGY = { provider: "agy", model: "gemini-4-neon-high", effort: null };
const CODEX = { provider: "codex", model: null, effort: null };

describe("the usage of a review", () => {
  const TOKENS = { inputTokens: 600, outputTokens: 200, cachedReadTokens: 400, totalTokens: 1200 };
  const TWICE = { inputTokens: 1200, outputTokens: 400, cachedReadTokens: 800, totalTokens: 2400 };
  const NONE = { inputTokens: 0, outputTokens: 0, cachedReadTokens: 0, totalTokens: 0 };
  const spent = (estimatedCostUsd, costIncomplete = false) => ({
    step: FLASH,
    usage: { ...TOKENS, estimatedCostUsd, costIncomplete },
  });
  const refused = (estimatedCostUsd) => ({ step: PRO, usage: { ...NONE, estimatedCostUsd, costIncomplete: false } });
  const agy = { step: AGY, usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7, estimatedCostUsd: 9 } };
  const agyTokens = { inputTokens: 5, outputTokens: 2, cachedReadTokens: 0, totalTokens: 7 };
  const allTokens = { inputTokens: 605, outputTokens: 202, cachedReadTokens: 400, totalTokens: 1207 };

  for (const [label, steps, tokens, estimatedCostUsd, costIncomplete] of [
    ["no usage: zero tokens and no cost", [], NONE, null, false],
    ["an agy step has no cost", [agy], agyTokens, null, false],
    ["one provider step keeps its cost", [spent(0.001)], TOKENS, 0.001, false],
    ["two provider steps are added up", [spent(0.001), spent(0.002)], TWICE, 0.003, false],
    ["an incomplete step makes the sum incomplete", [spent(0.001, true), spent(0.002)], TWICE, 0.003, true],
    ["a step without prices makes the sum incomplete", [spent(null), spent(0.002)], TWICE, 0.002, true],
    ["only steps without prices: no cost", [spent(null)], TOKENS, null, true],
    ["an agy step after a provider step adds its tokens and no cost", [spent(0.001), agy], allTokens, 0.001, false],
    ["a refused step without prices changes nothing", [refused(null), spent(0.002)], TOKENS, 0.002, false],
    ["a refused step before an agy step gives no cost", [refused(0), agy], agyTokens, null, false],
    ["a refused step alone gives no cost", [refused(0)], NONE, null, false],
  ]) {
    it(label, () => assert.deepEqual(buildReviewUsage(steps), { ...tokens, estimatedCostUsd, costIncomplete }));
  }

  it("a call that was cut before its usage came keeps the mark", () => {
    const cut = { step: FLASH, usage: { ...NONE, estimatedCostUsd: 0, costIncomplete: true } };
    assert.deepEqual(buildReviewUsage([cut]), { ...NONE, estimatedCostUsd: 0, costIncomplete: true });
  });
});

describe("the usage in the result of a review", () => {
  const usage = { inputTokens: 600, outputTokens: 200, cachedReadTokens: 400, totalTokens: 1200, estimatedCostUsd: 0.001, costIncomplete: false };

  for (const [label, chainResult, expected] of [
    ["is there when a provider step gave the verdict", { completed: true, backend: "deepseek" }, { usage }],
    ["is not there when a subscription step gave it", { completed: true, backend: "agy" }, {}],
    ["is not there without a verdict", { completed: false }, {}],
  ]) {
    it(label, () => assert.deepEqual(verdictUsageField(chainResult, usage), expected));
  }
});

describe("the step of --backend <provider>", () => {
  const resolve = (options, steps) => resolveProviderStep({ backend: "deepseek", model: null, effort: null, ...options }, steps);

  it("is the only configured step of the provider, and --effort changes its effort", () => {
    assert.deepEqual(resolve({}, [CODEX, FLASH, AGY]), FLASH);
    assert.deepEqual(resolve({ effort: "low" }, [FLASH]), { ...FLASH, effort: "low" });
  });

  it("takes nothing from the chain when --model is given", () => {
    assert.deepEqual(resolve({ model: PRO.model }, [FLASH]), { ...PRO, effort: null });
  });

  it("needs --model without exactly one such step", () => {
    for (const steps of [[AGY], [FLASH, PRO]]) {
      assert.throws(() => resolve({}, steps), /--backend deepseek requires --model <id>/);
    }
  });
});

describe("the synchronous review", () => {
  const refuse = (steps, options) => () => refuseProviderSteps(steps, options);

  it("refuses a provider step that would have to run", () => {
    const message = /a deepseek step needs the asynchronous review/;
    assert.throws(refuse([FLASH, AGY]), message);
    assert.throws(refuse([AGY, FLASH]), message);
    assert.throws(refuse([CODEX, FLASH, AGY], { executionContext: "swarm" }), message);
  });

  it("allows a provider step that is passed already, or that comes after the hand-off of a swarm", () => {
    assert.doesNotThrow(refuse([FLASH, CODEX], { startIndex: 1 }));
    assert.doesNotThrow(refuse([AGY, FLASH], { executionContext: "swarm" }));
  });
});

describe("provider steps: the name in a reason", () => {
  for (const [label, step, reason, expected] of [
    ["is put before a reason without it", FLASH, "no balance", "deepseek/deepseek-flash(max): no balance"],
    ["is not repeated after an exit", FLASH, "deepseek exited with status 1: boom", "deepseek/deepseek-flash(max): exited with status 1: boom"],
    ["stays out of the reason of another step", AGY, "agy exited with status 1: boom", "agy exited with status 1: boom"],
  ]) {
    it(label, () => assert.equal(nameStepReason(step, reason), expected));
  }
});
