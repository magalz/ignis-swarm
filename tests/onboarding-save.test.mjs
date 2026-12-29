import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { applyOnboardingInput } from "../scripts/broker/onboarding-save.mjs";
import { loadOnboardingState, onboardingPath, parseOnboardingInput, saveOnboardingState } from "../scripts/broker/onboarding.mjs";
import { readClaudeStatus } from "../scripts/workers/claude-code-cli.mjs";
import { WorkerPool } from "../scripts/workers/pool.mjs";
import { isolatedEnv, mk, writeOnboardingState } from "./helpers.mjs";
import { FAKE_CLAUDE, withIsolatedEnv, writeConfig } from "./helpers/claude-setup.mjs";

const STATUS = {
  available: true,
  reason: null,
  message: null,
  version: "2.1.358",
  plan: "Example Plan",
  models: [
    { id: "model-fast", label: "Fast", efforts: ["low", "high"], needsCredits: false },
    { id: "model-plain", label: "Plain", efforts: [], needsCredits: false },
    { id: "model-paid", label: "Paid", efforts: ["high"], needsCredits: true },
  ],
};
const SIGNED_OUT = { available: false, reason: "signed_out", message: "Claude Code is not signed in.", version: null, plan: null, models: [] };
const EXTRA_USAGE_NOTICE =
  "Claude Code workers may now go on past the limits of your plan. Your Claude account pays for that extra usage.";
const CHOICE = { provider: "claude-code", defaultModel: "model-fast", defaultEffort: "low" };
const CHANGED_MEANWHILE = "The settings changed while this was being saved, so nothing was saved. Check them and save again.";
const ONLY_IN_PANEL = "Extra usage can be turned on only in Settings of the panel. Nothing was changed.";

/** The settings of a user in folders of their own, saved as the panel does; `reads` counts how often Claude Code was asked. */
function setup(t, { workers, status = STATUS, readClaude = async () => status } = {}) {
  const iso = isolatedEnv();
  t.after(() => iso.cleanup());
  const { brokerHome: home, brokerData: dataDir } = iso.dirs;
  writeOnboardingState(dataDir, workers ? { workers: { enabled: true, ...workers } } : {});
  let reads = 0;
  const save = (patch, more = {}) =>
    applyOnboardingInput({
      home,
      dataDir,
      env: {},
      input: parseOnboardingInput(JSON.stringify({ workers: patch })),
      readClaude: (options) => {
        reads += 1;
        return readClaude(options);
      },
      canAllowExtraUsage: true,
      ...more,
    });
  return {
    home,
    dataDir,
    save,
    reads: () => reads,
    onDisk: () => fs.readFileSync(onboardingPath(dataDir), "utf8"),
    workers: () => loadOnboardingState(dataDir).workers,
  };
}

async function assertRefused(h, patch, message, more) {
  const before = h.onDisk();
  await assert.rejects(async () => h.save(patch, more), { message });
  assert.equal(h.onDisk(), before);
}

describe("saving the choice of Claude Code", () => {
  it("keeps the provider, the model and the effort, after one read of its state", async (t) => {
    const h = setup(t);
    const { state, notices } = await h.save(CHOICE);
    assert.deepEqual(notices, []);
    assert.equal(h.reads(), 1);
    assert.deepEqual(h.workers(), state.workers);
    const { provider, defaultModel, defaultEffort, allowExtraUsage } = state.workers;
    assert.deepEqual({ provider, defaultModel, defaultEffort, allowExtraUsage }, { ...CHOICE, allowExtraUsage: false });
  });

  for (const [name, config, message] of [
    ["is missing", null, /^Claude Code was not found\./],
    ["is too old", { version: "2.0.0" }, /^Claude Code is too old\./],
    ["is signed out", { account: { tokenSource: "none", apiProvider: "firstParty" } }, /^Claude Code is not signed in\./],
    [
      "is signed in on a key",
      { account: { email: "key@example.invalid", organization: "Example", apiProvider: "firstParty" } },
      /^Claude Code is not signed in with a Claude plan\./,
    ],
  ]) {
    it(`is refused with the reason when the program ${name}, and the file stays as it is`, async (t) => {
      const bin = mk(t, "ignis-save-claude-");
      const claudeCmd = path.join(bin, config ? "claude.mjs" : "absent-claude");
      if (config) {
        fs.copyFileSync(FAKE_CLAUDE, claudeCmd);
        writeConfig(bin, config);
      }
      withIsolatedEnv(t);
      const h = setup(t, { readClaude: (options) => readClaudeStatus({ ...options, claudeCmd }) });
      await assertRefused(h, CHOICE, message);
    });
  }

  it("refuses a model or an effort that the plan does not have", async (t) => {
    const h = setup(t, { workers: CHOICE });
    await assertRefused(h, { defaultModel: "model-gone" }, /has no model "model-gone" for workers; choose one of: model-fast, model-plain$/);
    await assertRefused(h, { defaultEffort: "max" }, /"model-fast" has no effort "max" \(accepted levels: low, high\)/);
    await assertRefused(h, { defaultModel: "model-plain", defaultEffort: "low" }, /"model-plain" has no known effort levels/);
  });

  it("refuses a model id of another shape, also when Claude Code offers it", async (t) => {
    const id = "sonnet[1m]";
    const h = setup(t, { workers: CHOICE, status: { ...STATUS, models: [...STATUS.models, { ...STATUS.models[0], id }] } });
    await assertRefused(h, { defaultModel: id }, /defaultModel/);
    assert.equal(h.reads(), 0);
  });

  it("refuses a model that needs credits until extra usage is allowed, in the same patch or before", async (t) => {
    const h = setup(t, { workers: CHOICE });
    await assertRefused(h, { defaultModel: "model-paid" }, /^This model needs usage credits/);
    await h.save({ defaultModel: "model-paid", allowExtraUsage: true });
    assert.equal(h.workers().defaultModel, "model-paid");

    await h.save(CHOICE);
    await h.save({ defaultModel: "model-paid" });
    assert.equal(h.workers().defaultModel, "model-paid");
    await assertRefused(h, { defaultEffort: "high", allowExtraUsage: false }, /^This model needs usage credits/);
  });

  it("checks a cleared effort as a change of the choice", async (t) => {
    const h = setup(t, { workers: CHOICE });
    await h.save({ defaultEffort: null });
    assert.equal(h.reads(), 1);
    assert.equal(h.workers().defaultEffort, undefined);
    await h.save({ defaultEffort: null });
    assert.equal(h.reads(), 1);
  });

  it("checks against the settings as they are after the read, not as they were before", async (t) => {
    const h = setup(t, {
      workers: { ...CHOICE, allowExtraUsage: true },
      readClaude: async () => {
        saveOnboardingState(h.dataDir, { workers: { allowExtraUsage: false } });
        return STATUS;
      },
    });
    await assert.rejects(async () => h.save({ defaultModel: "model-paid" }), { message: /^This model needs usage credits/ });
    assert.deepEqual([h.workers().defaultModel, h.workers().allowExtraUsage], ["model-fast", false]);
  });

  it("does not turn extra usage on again when another writer turned it off during the read", async (t) => {
    let afterOther = null;
    const h = setup(t, {
      workers: { ...CHOICE, allowExtraUsage: true },
      readClaude: async () => {
        saveOnboardingState(h.dataDir, { workers: { allowExtraUsage: false } });
        afterOther = h.onDisk();
        return STATUS;
      },
    });
    await assert.rejects(async () => h.save({ defaultModel: "model-plain", defaultEffort: null, allowExtraUsage: true }), {
      message: CHANGED_MEANWHILE,
    });
    assert.equal(h.onDisk(), afterOther);
    assert.equal(h.workers().allowExtraUsage, false);
  });

  for (const [name, other] of [
    ["a save of the panel that keeps extra usage off", (h) => h.save({ allowExtraUsage: false })],
    ["a save of the command line that keeps extra usage off", (h) => h.save({ allowExtraUsage: false }, { canAllowExtraUsage: undefined })],
    ["a save of other settings", (h) => h.save({ maxWorkers: 2 })],
    ["a file that is gone", (h) => fs.rmSync(onboardingPath(h.dataDir))],
  ]) {
    it(`does not turn extra usage on after ${name} during the read`, async (t) => {
      const file = () => (fs.existsSync(onboardingPath(h.dataDir)) ? h.onDisk() : null);
      let afterOther;
      const h = setup(t, {
        workers: { provider: "deepseek", defaultModel: "deepseek-flash" },
        readClaude: async () => {
          await other(h);
          afterOther = file();
          return STATUS;
        },
      });
      await assert.rejects(async () => h.save({ ...CHOICE, allowExtraUsage: true }), { message: CHANGED_MEANWHILE });
      assert.equal(file(), afterOther);
      assert.equal(h.workers().allowExtraUsage, false);
    });
  }

  it("does not turn extra usage on when the first settings file appears during the read", async (t) => {
    const h = setup(t, {
      readClaude: async () => {
        saveOnboardingState(h.dataDir, { workers: { allowExtraUsage: false } });
        return STATUS;
      },
    });
    fs.rmSync(onboardingPath(h.dataDir));
    await assert.rejects(async () => h.save({ ...CHOICE, allowExtraUsage: true }), { message: CHANGED_MEANWHILE });
    assert.deepEqual([h.workers().provider, h.workers().allowExtraUsage], ["deepseek", false]);
  });

  it("turns extra usage on when nothing else was saved, with and without a settings file at the start", async (t) => {
    for (const hasFile of [true, false]) {
      const h = setup(t);
      if (!hasFile) fs.rmSync(onboardingPath(h.dataDir));
      const { notices } = await h.save({ ...CHOICE, allowExtraUsage: true });
      assert.deepEqual([h.reads(), h.workers().allowExtraUsage, notices], [1, true, [EXTRA_USAGE_NOTICE]]);
    }
  });

  it("saves a choice that does not turn extra usage on, whatever else was saved during the read", async (t) => {
    for (const patch of [{ defaultEffort: "high" }, { defaultEffort: "high", allowExtraUsage: false }]) {
      const h = setup(t, {
        workers: CHOICE,
        readClaude: async () => {
          saveOnboardingState(h.dataDir, { workers: { maxWorkers: 2 } });
          return STATUS;
        },
      });
      await h.save(patch);
      const { defaultEffort, maxWorkers, allowExtraUsage } = h.workers();
      assert.deepEqual([defaultEffort, maxWorkers, allowExtraUsage], ["high", 2, false]);
    }
  });

  it("checks a change of the provider alone, with the same model and effort", async (t) => {
    const saved = { provider: "anthropic", defaultModel: "claude-opus-5-6", defaultEffort: "high" };
    const h = setup(t, { workers: saved, status: SIGNED_OUT });
    await assertRefused(h, { ...saved, provider: "claude-code" }, SIGNED_OUT.message);
    assert.equal(h.reads(), 1);
  });

  it("does not check the plan when another writer leaves Claude Code during the read", async (t) => {
    const h = setup(t, {
      workers: CHOICE,
      readClaude: async () => {
        saveOnboardingState(h.dataDir, { workers: { provider: "openrouter", defaultModel: "maker/any" } });
        return SIGNED_OUT;
      },
    });
    await h.save({ defaultEffort: "high" });
    const { provider, defaultModel, defaultEffort } = h.workers();
    assert.deepEqual([provider, defaultModel, defaultEffort], ["openrouter", "maker/any", "high"]);
  });

  it("writes nothing when its signal aborts during the read", async (t) => {
    const abort = new AbortController();
    const signals = [];
    const h = setup(t, {
      workers: CHOICE,
      readClaude: async ({ signal }) => {
        signals.push(signal);
        abort.abort();
        return STATUS;
      },
    });
    await assertRefused(h, { defaultEffort: "high" }, /stopping/, { signal: abort.signal });
    assert.deepEqual(signals, [abort.signal]);
  });
});

describe("saving with a review step whose model list is read, while another writer turns extra usage off", () => {
  const step = { provider: "openrouter", model: "maker/any", effort: "high" };

  function setupWithList(t, allowExtraUsage) {
    const h = setup(t, { workers: { ...CHOICE, allowExtraUsage } });
    let afterOther = null;
    const listModels = async () => {
      saveOnboardingState(h.dataDir, { workers: { allowExtraUsage: false } });
      afterOther = h.onDisk();
      return { models: [{ id: "maker/any", efforts: ["high"], defaultEffort: "high" }], source: "live", error: null };
    };
    const save = (workers, more = {}) => {
      const input = parseOnboardingInput(JSON.stringify({ workers, planReview: { strategy: "chain", fallbackChain: [step] } }));
      return h.save({}, { input, env: { OPENROUTER_API_KEY: "invented-secret-value" }, listModels, ...more });
    };
    return { ...h, save, afterOther: () => afterOther };
  }

  for (const [name, patch, reads] of [
    ["without a start of Claude Code", { allowExtraUsage: true }, 0],
    ["with a new choice of Claude Code", { defaultModel: "model-plain", defaultEffort: null, allowExtraUsage: true }, 1],
  ]) {
    it(`does not turn it on again, ${name}`, async (t) => {
      const h = setupWithList(t, true);
      await assert.rejects(async () => h.save(patch), { message: CHANGED_MEANWHILE });
      assert.notEqual(h.afterOther(), null);
      assert.equal(h.onDisk(), h.afterOther());
      assert.equal(h.workers().allowExtraUsage, false);
      assert.equal(h.reads(), reads);
    });
  }

  it("does not turn on an option that the other writer keeps off, and saves other settings", async (t) => {
    const turnsOn = setupWithList(t, false);
    await assert.rejects(async () => turnsOn.save({ allowExtraUsage: true }), { message: CHANGED_MEANWHILE });
    assert.equal(turnsOn.onDisk(), turnsOn.afterOther());

    const other = setupWithList(t, true);
    await other.save({ maxWorkers: 2 });
    assert.deepEqual([other.workers().maxWorkers, other.workers().allowExtraUsage], [2, false]);
  });

  it("refuses a save outside the panel whose saved option is off at the write", async (t) => {
    const h = setupWithList(t, true);
    await assert.rejects(async () => h.save({ allowExtraUsage: true }, { canAllowExtraUsage: undefined }), { message: ONLY_IN_PANEL });
    assert.equal(h.onDisk(), h.afterOther());
  });
});

describe("saving extra usage outside the panel", () => {
  const outside = { canAllowExtraUsage: undefined };

  it("never turns it on, alone or with a new choice", async (t) => {
    for (const workers of [CHOICE, { provider: "deepseek", defaultModel: "deepseek-flash" }]) {
      const h = setup(t, { workers });
      await assertRefused(h, { allowExtraUsage: true }, ONLY_IN_PANEL, outside);
      await assertRefused(h, { ...CHOICE, defaultEffort: "high", allowExtraUsage: true }, ONLY_IN_PANEL, outside);
    }
  });

  it("keeps a saved option that is on, and always turns it off", async (t) => {
    const h = setup(t, { workers: { ...CHOICE, allowExtraUsage: true } });
    assert.deepEqual((await h.save({ allowExtraUsage: true, maxWorkers: 2 }, outside)).notices, []);
    assert.deepEqual([h.workers().maxWorkers, h.workers().allowExtraUsage], [2, true]);
    for (let i = 0; i < 2; i += 1) {
      await h.save({ allowExtraUsage: false }, outside);
      assert.equal(h.workers().allowExtraUsage, false);
    }
  });
});

describe("saving other worker settings", () => {
  for (const [name, workers] of [
    ["with a model of the plan", { ...CHOICE, allowExtraUsage: true }],
    ["with a model that needs credits", { ...CHOICE, defaultModel: "model-paid", defaultEffort: "high", allowExtraUsage: true }],
  ]) {
    it(`never asks a signed-out Claude Code, ${name}`, async (t) => {
      const h = setup(t, { workers, status: SIGNED_OUT });
      const { provider, defaultModel, defaultEffort } = workers;
      for (const patch of [
        { maxWorkers: 2 },
        { enabled: false },
        { sandbox: false },
        { allowExtraUsage: false },
        { provider, defaultModel, defaultEffort, maxWorkers: 3 },
      ]) {
        await h.save(patch);
      }
      assert.equal(h.reads(), 0);
      assert.deepEqual(h.workers(), {
        enabled: false,
        provider,
        defaultModel,
        defaultEffort,
        maxWorkers: 3,
        sandbox: false,
        allowExtraUsage: false,
      });
    });
  }

  it("never asks Claude Code for another provider, also when the choice leaves Claude Code", async (t) => {
    const h = setup(t, { workers: CHOICE, status: SIGNED_OUT });
    await h.save({ provider: "openrouter", defaultModel: "maker/any" });
    await h.save({ defaultModel: "maker/other", defaultEffort: "high" });
    await h.save({ allowExtraUsage: true });
    assert.equal(h.reads(), 0);
    assert.equal(h.workers().provider, "openrouter");
  });

  it("says once that extra usage was turned on, for every provider", async (t) => {
    for (const workers of [CHOICE, { provider: "deepseek", defaultModel: "deepseek-flash" }]) {
      const h = setup(t, { workers });
      assert.deepEqual((await h.save({ allowExtraUsage: true })).notices, [EXTRA_USAGE_NOTICE]);
      assert.deepEqual((await h.save({ allowExtraUsage: true })).notices, []);
      assert.deepEqual((await h.save({ allowExtraUsage: false })).notices, []);
      assert.deepEqual((await h.save({ allowExtraUsage: true })).notices, [EXTRA_USAGE_NOTICE]);
    }
  });
});

describe("the saved choice in the pool", () => {
  for (const [name, option, expected] of [
    ["with extra usage saved", { allowExtraUsage: true }, true],
    ["without the option", {}, false],
  ]) {
    it(`reaches the client, ${name}`, async (t) => {
      const h = setup(t);
      await h.save({ enabled: true, ...CHOICE, ...option });
      const clients = [];
      const pool = new WorkerPool({
        home: h.home,
        dataDir: h.dataDir,
        env: {},
        readClaude: async () => STATUS,
        claudeFactory: (options) => {
          clients.push(options);
          return { start: async () => {}, prompt: () => new Promise(() => {}), close: async () => {} };
        },
        worktreeOps: { createWorktree: () => ({ worktreePath: h.home, repoRoot: h.home, baseSha: "abc1234" }) },
      });
      t.after(() => pool.shutdown());
      await pool.spawn({ id: "w1", task: "Change one to two.", cwd: h.home });
      const { model, effort, allowExtraUsage } = clients[0];
      assert.deepEqual([model, effort, allowExtraUsage()], ["model-fast", "low", expected]);
      saveOnboardingState(h.dataDir, { workers: { allowExtraUsage: !expected } });
      assert.equal(allowExtraUsage(), !expected);
    });
  }
});
