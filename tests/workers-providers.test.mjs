import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  CLAUDE_CODE,
  PROVIDERS,
  PROVIDER_IDS,
  PROVIDER_KEY_NAMES,
  READY_PROVIDER_IDS,
  WORKER_PROVIDERS,
  WORKER_PROVIDER_IDS,
  providerOf,
  workerProviderOf,
} from "../scripts/workers/providers/index.mjs";

const WORKERS_DIR = fileURLToPath(new URL("../scripts/workers/", import.meta.url));
const OFF_PEAK = new Date("2026-12-21T12:00:00Z");
const PEAK = new Date("2026-12-21T02:00:00Z");

const FLASH_ENTRY = {
  id: "deepseek-flash",
  object: "model",
  owned_by: "deepseek",
  name: "DeepSeek-V4.1-Flash",
  context_window: 1048576,
  max_output_tokens: 393216,
  input_modalities: ["text", "image"],
  effort: { supported_levels: ["low", "high", "max"], default_level: "high" },
};
const PRO_ENTRY = { ...FLASH_ENTRY, id: "deepseek-v4-pro", name: "DeepSeek-V4-Pro", input_modalities: ["text"] };
const listOf = (...data) => ({ models: { object: "list", data } });

function filesLoadedBy(file, seen = new Set()) {
  if (seen.has(file)) return seen;
  seen.add(file);
  for (const [, target] of fs.readFileSync(file, "utf8").matchAll(/\b(?:from|import)\s*\(?\s*["'](\.[^"']+)["']/g)) {
    filesLoadedBy(path.resolve(path.dirname(file), target), seen);
  }
  return seen;
}

describe("provider registry", () => {
  it("has the five providers with their labels, key names and addresses", () => {
    assert.deepEqual(
      [...PROVIDERS].map(([id, p]) => [id, p.id, p.label, p.keyName, p.baseUrl]),
      [
        ["deepseek", "deepseek", "DeepSeek", "DEEPSEEK_API_KEY", "https://api.deepseek.com"],
        ["openrouter", "openrouter", "OpenRouter", "OPENROUTER_API_KEY", "https://openrouter.ai"],
        ["opencode", "opencode", "OpenCode", "OPENCODE_API_KEY", "https://opencode.ai"],
        ["commandcode", "commandcode", "Command Code", "COMMANDCODE_API_KEY", "https://api.commandcode.ai"],
        ["anthropic", "anthropic", "Anthropic", "ANTHROPIC_API_KEY", "https://api.anthropic.com"],
      ],
    );
    assert.deepEqual([...PROVIDER_IDS], [...PROVIDERS.keys()]);
    assert.deepEqual([...PROVIDER_KEY_NAMES], [...PROVIDERS.values()].map((p) => p.keyName));
    assert.equal(new Set(PROVIDER_KEY_NAMES).size, 5);
  });

  it("uses https addresses without a path or credentials", () => {
    assert.equal(PROVIDERS.size, 5);
    for (const { baseUrl } of PROVIDERS.values()) {
      const url = new URL(baseUrl);
      assert.equal(url.protocol, "https:");
      assert.equal(url.origin, baseUrl);
    }
  });

  it("cannot be changed", () => {
    assert.equal(PROVIDERS.size, 5);
    assert.throws(() => PROVIDERS.set("other", {}), TypeError);
    assert.throws(() => PROVIDERS.delete("deepseek"), TypeError);
    assert.throws(() => PROVIDERS.clear(), TypeError);
    for (const entry of PROVIDERS.values()) assert.equal(Object.isFrozen(entry), true);
  });

  it("has every provider ready, and only DeepSeek with an address from the environment", () => {
    assert.deepEqual([...READY_PROVIDER_IDS], ["deepseek", "openrouter", "opencode", "commandcode", "anthropic"]);
    assert.deepEqual(
      [...PROVIDERS.values()].map((p) => [p.ready, p.baseUrlEnv]),
      [[true, "DEEPSEEK_BASE_URL"], [true, null], [true, null], [true, null], [true, null]],
    );
  });

  it("gives each provider its own authentication headers for a key", () => {
    for (const { id, authHeaders } of PROVIDERS.values()) {
      const expected = id === "anthropic" ? { "x-api-key": "sk-1" } : { Authorization: "Bearer sk-1" };
      assert.deepEqual(authHeaders?.("sk-1"), expected, id);
    }
  });

  it("gives an entry by its id and refuses an unknown id", () => {
    assert.equal(providerOf("deepseek").label, "DeepSeek");
    for (const bad of ["other", "", "constructor", undefined, null]) {
      assert.throws(() => providerOf(bad), /Unknown provider/);
    }
  });

  it("does not load constants.mjs", () => {
    const loaded = filesLoadedBy(path.join(WORKERS_DIR, "providers", "index.mjs"));
    assert.ok(loaded.has(path.join(WORKERS_DIR, "providers", "deepseek.mjs")));
    assert.equal(loaded.has(path.join(WORKERS_DIR, "constants.mjs")), false);
  });
});

describe("providers of workers", () => {
  const KEY_IDS = ["deepseek", "openrouter", "opencode", "commandcode", "anthropic"];
  const WORKER_IDS = [...KEY_IDS, "claude-code"];

  it("keeps Claude Code out of every list of the providers with a key", () => {
    assert.deepEqual([...PROVIDERS.keys()], KEY_IDS);
    assert.deepEqual([...PROVIDER_IDS], KEY_IDS);
    assert.deepEqual([...READY_PROVIDER_IDS], KEY_IDS);
    assert.equal(PROVIDER_KEY_NAMES.length, KEY_IDS.length);
    for (const name of PROVIDER_KEY_NAMES) assert.match(name, /^[A-Z]+_API_KEY$/);
    assert.throws(() => providerOf("claude-code"), {
      message: `Unknown provider: claude-code (known providers: ${KEY_IDS.join(", ")})`,
    });
  });

  it("has the providers with a key, then Claude Code", () => {
    assert.deepEqual(CLAUDE_CODE, { id: "claude-code", label: "Claude Code (your plan)", ready: true, usesPlan: true });
    assert.deepEqual([...WORKER_PROVIDER_IDS], WORKER_IDS);
    assert.deepEqual([...WORKER_PROVIDERS], [...PROVIDERS, ["claude-code", CLAUDE_CODE]]);
  });

  it("cannot be changed", () => {
    assert.equal(WORKER_PROVIDERS.size, WORKER_IDS.length);
    assert.throws(() => WORKER_PROVIDERS.set("other", {}), TypeError);
    assert.throws(() => WORKER_PROVIDERS.delete("claude-code"), TypeError);
    assert.throws(() => WORKER_PROVIDERS.clear(), TypeError);
    for (const value of [WORKER_PROVIDERS, WORKER_PROVIDER_IDS, CLAUDE_CODE]) assert.equal(Object.isFrozen(value), true);
  });

  it("gives the entry of each id, and only Claude Code uses the plan", () => {
    assert.deepEqual([...WORKER_PROVIDERS.values()].filter((entry) => entry.usesPlan).map((entry) => entry.id), ["claude-code"]);
    for (const id of KEY_IDS) {
      assert.equal(workerProviderOf(id), providerOf(id));
      assert.equal("usesPlan" in workerProviderOf(id), false, id);
    }
    assert.equal(workerProviderOf("claude-code"), CLAUDE_CODE);
  });

  it("refuses an unknown id with the list of the known ones", () => {
    for (const bad of ["other", "", "constructor", undefined, null]) {
      assert.throws(() => workerProviderOf(bad), {
        message: `Unknown provider: ${String(bad)} (known providers: ${WORKER_IDS.join(", ")})`,
      });
    }
  });
});

describe("DeepSeek model list", () => {
  const flashPrices = { inputUsdPer1M: 0.15, cachedReadUsdPer1M: 0.003, outputUsdPer1M: 0.6 };
  const readModels = (lists) => providerOf("deepseek").readModels?.(lists);

  it("is asked with one request", () => {
    assert.deepEqual(providerOf("deepseek").listRequests, [{ name: "models", path: "/models" }]);
  });

  it("gives the two models with their live limits, levels and known prices", () => {
    const specs = readModels(listOf(FLASH_ENTRY, PRO_ENTRY));
    const shared = { contextWindow: 1048576, maxOutputTokens: 393216, efforts: ["low", "high", "max"], defaultEffort: "high", format: "chat" };
    assert.deepEqual(specs, [
      { id: "deepseek-flash", name: "DeepSeek-V4.1-Flash", ...shared, prices: flashPrices },
      {
        id: "deepseek-v4-pro",
        name: "DeepSeek-V4-Pro",
        ...shared,
        prices: { inputUsdPer1M: 0.66, cachedReadUsdPer1M: 0.022, outputUsdPer1M: 1.98 },
      },
    ]);
    for (const spec of specs) assert.equal(Object.isFrozen(spec), true);
  });

  it("gives a new model without prices", () => {
    for (const id of ["deepseek-v5", "constructor"]) {
      const [spec] = readModels(listOf({ ...FLASH_ENTRY, id })) ?? [];
      assert.equal(spec?.id, id);
      assert.equal(spec.prices, null);
    }
  });

  it("gives null for limits, levels and a default that the entry does not state", () => {
    const bare = { name: "deepseek-v5", contextWindow: null, maxOutputTokens: null, efforts: null, defaultEffort: null, format: "chat", prices: null };
    assert.deepEqual(readModels(listOf({ id: "deepseek-v5" })), [{ id: "deepseek-v5", ...bare }]);
    const odd = { id: "deepseek-v5", context_window: -1, max_output_tokens: "many", effort: { supported_levels: [], default_level: "high" } };
    assert.deepEqual(readModels(listOf(odd)), [{ id: "deepseek-v5", ...bare }]);
    const [spec] = readModels(listOf({ ...FLASH_ENTRY, effort: { supported_levels: ["low"], default_level: "high" } }));
    assert.deepEqual([spec.efforts, spec.defaultEffort], [["low"], null]);
  });

  it("skips an odd entry", () => {
    const specs = readModels(listOf(null, "x", {}, { id: 7 }, { id: "" }, FLASH_ENTRY));
    assert.deepEqual(specs?.map((spec) => spec.id), ["deepseek-flash"]);
  });

  it("throws when the list is missing, has a wrong shape or holds no model", () => {
    for (const lists of [{}, { models: null }, { models: [] }, { models: { data: {} } }, listOf(), listOf({ id: 7 })]) {
      assert.throws(() => readModels(lists), /DeepSeek.*model list/, JSON.stringify(lists));
    }
  });
});

describe("DeepSeek requests", () => {
  const tools = [{ type: "function", function: { name: "read" } }];
  const unknownTurn = [{ role: "assistant", content: "from before" }];
  const spec = () => providerOf("deepseek").builtinModels?.[0] ?? null;

  it("sends the given effort, and none when it is null, without changing the body", () => {
    const { adaptRequest } = providerOf("deepseek");
    const body = Object.freeze({ model: "deepseek-flash", reasoning_effort: "high", max_completion_tokens: 999_999_999 });
    assert.deepEqual(adaptRequest?.(body, { spec: spec(), effort: "max", reasoning: null }), {
      model: "deepseek-flash",
      reasoning_effort: "max",
      max_tokens: 384_000,
    });
    assert.deepEqual(adaptRequest(body, { spec: spec(), effort: null, reasoning: null }), {
      model: "deepseek-flash",
      max_tokens: 384_000,
    });
  });

  it("restores the remembered reasoning and counts the hit and the miss", () => {
    const counts = { hits: 0, misses: 0 };
    const reasoning = {
      get: (key) => (key === "call_1" ? "because" : undefined),
      set() {},
      recordHit: () => (counts.hits += 1),
      recordMiss: () => (counts.misses += 1),
    };
    const known = { role: "assistant", content: null, tool_calls: [{ id: "call_1" }] };
    const out = providerOf("deepseek").adaptRequest?.({ messages: [known, ...unknownTurn] }, { spec: spec(), effort: null, reasoning });
    assert.deepEqual(out?.messages, [{ ...known, reasoning_content: "because" }, ...unknownTurn]);
    assert.deepEqual(counts, { hits: 1, misses: 1 });
    assert.equal(providerOf("deepseek").keepsReasoning, true);
  });

  it("tries again without thinking only after a 400 for a message whose reasoning is unknown", () => {
    const { retryRequest } = providerOf("deepseek");
    const body = { model: "deepseek-v5", tools, reasoning_effort: "high", messages: unknownTurn };
    assert.deepEqual(retryRequest?.(body, { status: 400 }), {
      model: "deepseek-v5",
      tools,
      thinking: { type: "disabled" },
      messages: unknownTurn,
    });
    assert.equal(retryRequest(body, { status: 422 }), null);
    assert.equal(retryRequest({ ...body, tools: [] }, { status: 400 }), null);
  });

  it("goes to the chat path without extra headers", () => {
    assert.equal(providerOf("deepseek").chatPath, "/v1/chat/completions");
    assert.deepEqual(providerOf("deepseek").headers?.({ sessionId: "s" }), {});
  });
});

describe("DeepSeek key check", () => {
  it("asks for the balance", () => {
    assert.deepEqual(providerOf("deepseek").keyCheck?.({ models: null }), { method: "GET", path: "/user/balance", body: null });
  });

  for (const [label, answer, expected] of [
    ["ok when the balance is available", { status: 200, json: { is_available: true } }, "ok"],
    ["no_balance when it is not", { status: 200, json: { is_available: false } }, "no_balance"],
    ["refused on a 401", { status: 401, json: { error: {} } }, "refused"],
    ["unavailable on a 500", { status: 500, json: null }, "unavailable"],
    ["unavailable when a 200 does not state it", { status: 200, json: null }, "unavailable"],
  ]) {
    it(`is ${label}`, () => {
      assert.equal(providerOf("deepseek").readKeyCheck?.(answer), expected);
    });
  }

  it("explains a refused key and an empty balance without the text of the provider", () => {
    const { explainError } = providerOf("deepseek");
    const json = { error: { message: "account acct-123" } };
    assert.match(explainError?.({ status: 401, json }) ?? "", /DEEPSEEK_API_KEY/);
    assert.match(explainError({ status: 402, json }), /balance/);
    for (const status of [401, 402]) assert.equal(explainError({ status, json }).includes("acct-123"), false);
    assert.equal(explainError({ status: 500, json }), null);
  });
});

describe("DeepSeek prices", () => {
  it("doubles the price in the peak hours only", () => {
    assert.equal(providerOf("deepseek").priceFactor?.(OFF_PEAK), 1);
    assert.equal(providerOf("deepseek").priceFactor(PEAK), 2);
  });
});
