import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  DEEPSEEK_MODELS,
  DEFAULT_WORKER_MODEL,
  WORKER_ID_RE,
  VALID_WORKER_MODELS,
  VALID_PERMISSION_MODES,
  VALID_ISOLATION_MODES,
  VALID_DIFF_MODES,
  VALID_WORKER_STATES,
  VALID_UI_ACTIONS,
  VALID_WORKER_ERROR_KINDS,
  WorkerError,
  DEFAULT_MAX_WORKERS,
  MAX_WORKERS_LIMIT,
  MAX_EVENTS_PER_WORKER,
  MAX_DIFF_PREVIEW_BYTES,
  MAX_SNAPSHOT_BYTES,
  WORKERS_UI_URI,
  WORKERS_UI_MIME,
  VALID_WORKER_SOURCES,
  VALID_SOURCE_FILTERS,
  VALID_REVIEW_RUN_ROLES,
  VALID_REVIEW_RUN_STATES,
  SWARM_ID_RE,
  NATIVE_MEMBER_ID_RE,
  REVIEW_RUN_ID_RE,
  MAX_BOARD_MESSAGES,
  MAX_REVIEW_RUNS,
  MAX_REVIEW_EVENTS,
  MAX_REVIEW_OUTPUT_PREVIEW_CHARS,
  MAX_TRANSCRIPT_TAIL_BYTES,
  REVIEW_RUN_TTL_MS,
  validateWorkerId,
  validateModelId,
  validateWorkerProvider,
  validatePermissionAndIsolation,
  parseBoardItemId,
  PANEL_USER_ID,
  validateBoardItemId,
  validateSwarmId,
  validateReviewRunId,
  validateSourceFilter,
  normalizeHostPath,
  boundSnapshotPayload,
  truncateUtf8Buffer,
  truncateUtf8,
  estimateCostUsd,
  collectBrokerSecrets,
  resolveDeepSeekApiKey,
  resolveProviderKey,
  buildWorkerChildEnv,
  cutsSecret,
  endHeldText,
  heldSuffixLength,
  markSecrets,
  redactSecretValues,
  splitRedactedText,
} from "../scripts/workers/constants.mjs";
import { PEAK_PRICE_FACTOR, isPeakHour } from "../scripts/workers/providers/deepseek.mjs";
import { providerOf } from "../scripts/workers/providers/index.mjs";

describe("workers/constants frozen exports", () => {
  it("exports frozen DEEPSEEK_MODELS with expected specs", () => {
    assert.equal(Object.isFrozen(DEEPSEEK_MODELS), true);
    assert.equal(Object.isFrozen(DEEPSEEK_MODELS["deepseek-flash"]), true);
    assert.equal(Object.isFrozen(DEEPSEEK_MODELS["deepseek-v4-pro"]), true);
    assert.deepEqual(DEEPSEEK_MODELS["deepseek-flash"], {
      id: "deepseek-flash",
      name: "DeepSeek-V4.1-Flash",
      contextWindow: 1_000_000,
      maxOutputTokens: 384_000,
      efforts: ["low", "high", "max"],
      defaultEffort: "high",
      format: "chat",
      prices: { inputUsdPer1M: 0.15, cachedReadUsdPer1M: 0.003, outputUsdPer1M: 0.6 },
    });
    assert.deepEqual(DEEPSEEK_MODELS["deepseek-v4-pro"], {
      id: "deepseek-v4-pro",
      name: "DeepSeek-V4-Pro",
      contextWindow: 1_000_000,
      maxOutputTokens: 384_000,
      efforts: ["low", "high", "max"],
      defaultEffort: "high",
      format: "chat",
      prices: { inputUsdPer1M: 0.66, cachedReadUsdPer1M: 0.022, outputUsdPer1M: 1.98 },
    });
  });

  it("exports the default model and the peak price factor", () => {
    assert.equal(DEFAULT_WORKER_MODEL, "deepseek-flash");
    assert.equal(PEAK_PRICE_FACTOR, 2);
  });

  it("exports valid enum sets, limits, regex, and UI constants", () => {
    assert.deepEqual(WORKER_ID_RE, /^(?!user$)[a-z0-9][a-z0-9_-]{0,31}$/);
    assert.deepEqual([...VALID_WORKER_MODELS], ["deepseek-flash", "deepseek-v4-pro"]);
    assert.deepEqual([...VALID_PERMISSION_MODES], ["accept-edits", "sandbox", "full"]);
    assert.deepEqual([...VALID_ISOLATION_MODES], ["worktree", "shared"]);
    assert.deepEqual([...VALID_DIFF_MODES], ["diff", "check", "apply"]);
    assert.deepEqual([...VALID_WORKER_STATES], ["starting", "working", "waiting", "error", "stopped"]);
    assert.deepEqual([...VALID_UI_ACTIONS], ["cancel", "stop", "send"]);
    assert.deepEqual([...VALID_WORKER_ERROR_KINDS], ["validation", "config", "not_found", "conflict"]);
    assert.equal(DEFAULT_MAX_WORKERS, 4);
    assert.equal(MAX_WORKERS_LIMIT, 8);
    assert.equal(MAX_EVENTS_PER_WORKER, 250);
    assert.equal(MAX_DIFF_PREVIEW_BYTES, 128 * 1024);
    assert.equal(MAX_SNAPSHOT_BYTES, 512 * 1024);
    assert.equal(WORKERS_UI_URI, "ui://ignis-swarm/workers.html");
    assert.equal(WORKERS_UI_MIME, "text/html;profile=mcp-app");
  });

  it("exports unified-board enum sets, ID regexes, and limits", () => {
    assert.deepEqual([...VALID_WORKER_SOURCES], ["deepseek", "native", "reviewer"]);
    assert.deepEqual([...VALID_SOURCE_FILTERS], ["all", "deepseek", "native", "reviewer"]);
    assert.deepEqual([...VALID_REVIEW_RUN_ROLES], ["plan", "blind", "acceptance"]);
    assert.deepEqual([...VALID_REVIEW_RUN_STATES], ["running", "passed", "issues", "blocked", "handoff", "cancelled"]);
    assert.deepEqual(SWARM_ID_RE, /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/);
    assert.deepEqual(NATIVE_MEMBER_ID_RE, /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/);
    assert.deepEqual(REVIEW_RUN_ID_RE, /^[a-z0-9][a-z0-9_-]{0,63}$/);
    assert.equal(MAX_BOARD_MESSAGES, 100);
    assert.equal(MAX_REVIEW_RUNS, 20);
    assert.equal(MAX_REVIEW_EVENTS, 100);
    assert.equal(MAX_REVIEW_OUTPUT_PREVIEW_CHARS, 8000);
    assert.equal(MAX_TRANSCRIPT_TAIL_BYTES, 512 * 1024);
    assert.equal(REVIEW_RUN_TTL_MS, 24 * 60 * 60 * 1000);
  });
});

describe("validateWorkerId", () => {
  it("accepts valid worker IDs", () => {
    assert.equal(validateWorkerId("a"), "a");
    assert.equal(validateWorkerId("worker-01_test"), "worker-01_test");
    assert.equal(validateWorkerId("a".repeat(32)), "a".repeat(32));
    assert.equal(validateWorkerId("user-1"), "user-1");
  });

  it("keeps the name of the user of the panel for the user", () => {
    assert.throws(() => validateWorkerId(PANEL_USER_ID), { message: "Invalid worker ID: user" });
    assert.throws(() => parseBoardItemId(PANEL_USER_ID), { message: "Invalid board item ID: user" });
  });

  it("rejects path traversal, uppercase, >32 chars, empty, and non-strings", () => {
    for (const bad of ["../x", "Worker1", "a".repeat(33), "", "-leading", "_leading", "a b", null, 123]) {
      assert.throws(
        () => validateWorkerId(bad),
        (err) => {
          assert.ok(err instanceof WorkerError);
          assert.equal(err.kind, "validation");
          assert.equal(err.message, `Invalid worker ID: ${String(bad)}`);
          return true;
        },
      );
    }
  });
});

describe("validateModelId", () => {
  it("accepts the ids of every provider", () => {
    for (const id of ["deepseek-flash", "z-ai/glm-5:free", "~anthropic/claude-latest", "a@b+c_1.0", "a".repeat(128)]) {
      assert.equal(validateModelId(id), id);
    }
  });

  it("rejects ids of another shape and non-strings", () => {
    for (const bad of ["", "-flag", "/x", "a b", "a\n", 'a"b', "a$b", "a".repeat(129), null, undefined, 42]) {
      assert.throws(
        () => validateModelId(bad),
        (err) => err instanceof WorkerError && err.kind === "validation" && /Invalid worker model/.test(err.message),
        String(bad),
      );
    }
  });
});

describe("validateWorkerProvider", () => {
  it("accepts a ready provider and refuses one that is not ready or not known", () => {
    const providers = new Map([["now", { id: "now", label: "Now", ready: true }], ["soon", { id: "soon", label: "Soon", ready: false }]]);
    assert.equal(validateWorkerProvider("now", providers), "now");
    for (const [id, pattern] of [["soon", /Soon is not ready/], ["nobody", /nknown provider.*: now\)/]]) {
      assert.throws(
        () => validateWorkerProvider(id, providers),
        (err) => err instanceof WorkerError && err.kind === "validation" && pattern.test(err.message),
      );
    }
  });

  it("accepts Claude Code", () => {
    assert.doesNotThrow(() => validateWorkerProvider("claude-code"));
    assert.equal(validateWorkerProvider("claude-code"), "claude-code");
  });

  it("names Claude Code among the accepted providers when it refuses an unknown one", () => {
    assert.throws(() => validateWorkerProvider("nobody"), {
      name: "WorkerError",
      kind: "validation",
      message:
        "Unknown provider: nobody (accepted providers: deepseek, openrouter, opencode, commandcode, anthropic, claude-code)",
    });
  });
});

describe("validatePermissionAndIsolation", () => {
  it("accepts valid combinations", () => {
    assert.deepEqual(validatePermissionAndIsolation("accept-edits", "worktree"), {
      permissionMode: "accept-edits",
      isolation: "worktree",
    });
    assert.deepEqual(validatePermissionAndIsolation("accept-edits", "shared"), {
      permissionMode: "accept-edits",
      isolation: "shared",
    });
    assert.deepEqual(validatePermissionAndIsolation("sandbox", "shared"), {
      permissionMode: "sandbox",
      isolation: "shared",
    });
    assert.deepEqual(validatePermissionAndIsolation("full", "worktree"), {
      permissionMode: "full",
      isolation: "worktree",
    });
  });

  it("rejects full permission with shared isolation", () => {
    assert.throws(
      () => validatePermissionAndIsolation("full", "shared"),
      (err) => {
        assert.ok(err instanceof WorkerError);
        assert.equal(err.kind, "validation");
        assert.equal(err.message, 'Permission mode "full" cannot be combined with isolation "shared"');
        return true;
      },
    );
  });

  it("rejects invalid permission modes or isolation modes", () => {
    assert.throws(
      () => validatePermissionAndIsolation("invalid", "worktree"),
      (err) => {
        assert.ok(err instanceof WorkerError);
        assert.equal(err.kind, "validation");
        assert.equal(err.message, "Invalid permission mode: invalid");
        return true;
      },
    );
    assert.throws(
      () => validatePermissionAndIsolation("sandbox", "invalid"),
      (err) => {
        assert.ok(err instanceof WorkerError);
        assert.equal(err.kind, "validation");
        assert.equal(err.message, "Invalid isolation mode: invalid");
        return true;
      },
    );
  });
});

describe("WorkerError", () => {
  it("constructs with valid kinds and exposes name, kind, and message", () => {
    for (const kind of ["validation", "config", "not_found", "conflict"]) {
      const err = new WorkerError(kind, `msg-${kind}`);
      assert.ok(err instanceof Error);
      assert.ok(err instanceof WorkerError);
      assert.equal(err.name, "WorkerError");
      assert.equal(err.kind, kind);
      assert.equal(err.message, `msg-${kind}`);
    }
  });

  it("throws Error when constructed with an unknown or invalid kind", () => {
    for (const badKind of ["unknown", "internal", "", null, undefined, 123]) {
      assert.throws(() => new WorkerError(badKind, "boom"), Error);
    }
  });
});

describe("truncateUtf8Buffer and truncateUtf8", () => {
  it("never produces replacement characters across every byte offset of multi-byte UTF-8 text", () => {
    const sample = "aé中🚀z";
    const buf = Buffer.from(sample, "utf8");
    const expectedByOffset = [
      "",
      "a",
      "a",
      "aé",
      "aé",
      "aé",
      "aé中",
      "aé中",
      "aé中",
      "aé中",
      "aé中🚀",
      "aé中🚀z",
    ];
    assert.equal(buf.length, expectedByOffset.length - 1);

    for (let maxBytes = 0; maxBytes <= buf.length; maxBytes += 1) {
      const fromBuf = truncateUtf8Buffer(buf, maxBytes);
      const fromStr = truncateUtf8(sample, maxBytes);
      assert.equal(fromBuf, expectedByOffset[maxBytes]);
      assert.equal(fromStr, expectedByOffset[maxBytes]);
      assert.equal(fromBuf.includes("\uFFFD"), false);
      assert.equal(fromStr.includes("\uFFFD"), false);
      assert.ok(Buffer.byteLength(fromBuf, "utf8") <= maxBytes);
      assert.ok(Buffer.byteLength(fromStr, "utf8") <= maxBytes);
    }
  });

  it("keeps exact multi-byte character boundaries intact", () => {
    assert.equal(truncateUtf8("é", 1), "");
    assert.equal(truncateUtf8("é", 2), "é");
    assert.equal(truncateUtf8("中", 2), "");
    assert.equal(truncateUtf8("中", 3), "中");
    assert.equal(truncateUtf8("🚀", 3), "");
    assert.equal(truncateUtf8("🚀", 4), "🚀");
    assert.equal(truncateUtf8Buffer(Buffer.from("🚀", "utf8"), 3), "");
    assert.equal(truncateUtf8Buffer(Buffer.from("🚀", "utf8"), 4), "🚀");
  });

  it("handles Infinity, non-finite, zero/negative, fractional, and non-Buffer/non-string inputs", () => {
    const sample = "é中🚀";
    const buf = Buffer.from(sample, "utf8");

    assert.equal(truncateUtf8Buffer(buf, Infinity), sample);
    assert.equal(truncateUtf8(sample, Infinity), sample);
    assert.equal(truncateUtf8Buffer(buf, buf.length + 10), sample);
    assert.equal(truncateUtf8(sample, buf.length + 10), sample);
    assert.equal(truncateUtf8Buffer(buf, 2.9), "é");
    assert.equal(truncateUtf8(sample, 2.9), "é");

    for (const badLimit of [0, -1, -100, 0.9, NaN, -Infinity, undefined, null, "5"]) {
      assert.equal(truncateUtf8Buffer(buf, badLimit), "");
      assert.equal(truncateUtf8(sample, badLimit), "");
    }

    for (const nonBuf of [null, undefined, "abc", 123, {}, new Uint8Array([65])]) {
      assert.equal(truncateUtf8Buffer(nonBuf, Infinity), "");
      assert.equal(truncateUtf8Buffer(nonBuf, 10), "");
    }

    for (const nonStr of [null, undefined, 123, {}, Buffer.from("abc")]) {
      assert.equal(truncateUtf8(nonStr, Infinity), "");
      assert.equal(truncateUtf8(nonStr, 10), "");
    }
  });
});

const OFF_PEAK = new Date("2026-12-21T12:00:00Z");
const PEAK = new Date("2026-12-21T02:00:00Z");

describe("isPeakHour", () => {
  for (const [label, iso, expected] of [
    ["Monday 00:59", "2026-12-21T00:59:59.999Z", false],
    ["Monday 01:00", "2026-12-21T01:00:00Z", true],
    ["Monday 03:59", "2026-12-21T03:59:59.999Z", true],
    ["Monday 04:00", "2026-12-21T04:00:00Z", false],
    ["Monday 05:59", "2026-12-21T05:59:59.999Z", false],
    ["Monday 06:00", "2026-12-21T06:00:00Z", true],
    ["Monday 09:59", "2026-12-21T09:59:59.999Z", true],
    ["Monday 10:00", "2026-12-21T10:00:00Z", false],
    ["Friday 07:00", "2026-12-25T07:00:00Z", true],
    ["Saturday 02:00", "2026-12-26T02:00:00Z", false],
    ["Sunday 07:00", "2026-12-27T07:00:00Z", false],
  ]) {
    it(`is ${expected} on ${label} UTC`, () => {
      assert.equal(isPeakHour(new Date(iso)), expected);
    });
  }
});

describe("estimateCostUsd", () => {
  const FLASH = DEEPSEEK_MODELS["deepseek-flash"];

  for (const [model, offPeak, peak] of [
    ["deepseek-flash", 0.753, 1.506],
    ["deepseek-v4-pro", 2.662, 5.324],
  ]) {
    it(`prices 1M uncached, 1M cached and 1M output tokens of ${model} off-peak and at peak`, () => {
      const normalized = { inputTokens: 1_000_000, cachedReadTokens: 1_000_000, outputTokens: 1_000_000 };
      const snakeCase = {
        prompt_tokens: 2_000_000,
        prompt_cache_hit_tokens: 1_000_000,
        completion_tokens: 1_000_000,
      };
      for (const usage of [normalized, snakeCase]) {
        for (const [at, expected] of [[OFF_PEAK, offPeak], [PEAK, peak]]) {
          assert.equal(estimateCostUsd(DEEPSEEK_MODELS[model], usage, at, providerOf("deepseek").priceFactor?.(at)), expected);
        }
      }
    });
  }

  it("prices a turn as agy reports it, with the cached tokens apart from the input tokens", () => {
    const turn = { inputTokens: 32_336, cachedReadTokens: 292_224, outputTokens: 3_456, totalTokens: 328_016 };
    assert.equal(estimateCostUsd(FLASH, turn, OFF_PEAK), 0.007801);
  });

  it("gives 0 for missing or empty usage of a model with known prices", () => {
    assert.equal(estimateCostUsd(FLASH, {}, OFF_PEAK), 0);
    assert.equal(estimateCostUsd(FLASH, null, OFF_PEAK), 0);
    assert.equal(estimateCostUsd(FLASH, { inputTokens: 1, outputTokens: 1 }, OFF_PEAK), 0.000001);
  });

  it("gives null for a model without known prices, with and without usage", () => {
    for (const spec of [{ ...FLASH, prices: null }, null, undefined]) {
      for (const usage of [{ inputTokens: 1000 }, {}, null]) {
        assert.equal(estimateCostUsd(spec, usage, OFF_PEAK), null);
      }
    }
  });

  it("counts cached tokens at the input price when their own price is unknown", () => {
    const spec = { ...FLASH, prices: { inputUsdPer1M: 2, cachedReadUsdPer1M: null, outputUsdPer1M: 5 } };
    assert.equal(estimateCostUsd(spec, { inputTokens: 1_000_000, cachedReadTokens: 1_000_000 }, OFF_PEAK), 4);
  });

  for (const [label, cacheWriteUsdPer1M, expected] of [
    ["at their own price", 2.5, 5],
    ["at a price of 0", 0, 0],
    ["at the input price when their own is null", null, 4],
    ["at the input price when their own is missing", undefined, 4],
  ]) {
    it(`counts the tokens written to the cache ${label}, with the price factor`, () => {
      const spec = { ...FLASH, prices: { inputUsdPer1M: 2, cachedReadUsdPer1M: 0.2, cacheWriteUsdPer1M, outputUsdPer1M: 10 } };
      assert.equal(estimateCostUsd(spec, { cacheWriteTokens: 1_000_000 }, PEAK, 2), expected);
    });
  }
});

describe("keys of the providers", () => {
  const KEY_NAMES = ["DEEPSEEK_API_KEY", "OPENROUTER_API_KEY", "OPENCODE_API_KEY", "COMMANDCODE_API_KEY", "ANTHROPIC_API_KEY"];

  it("resolves each key from the environment first, then from .env, trimmed, or null", (t) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "ignis-const-"));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const ids = ["deepseek", "openrouter", "opencode", "commandcode", "anthropic"];
    for (const id of ids) assert.equal(resolveProviderKey(id, home, {}), null);
    fs.writeFileSync(path.join(home, ".env"), KEY_NAMES.map((name) => `${name}=" saved-${name} "\n`).join(""));
    for (const [n, id] of ids.entries()) {
      const name = KEY_NAMES[n];
      assert.equal(resolveProviderKey(id, home, { [name]: "  from-env  " }), "from-env");
      assert.equal(resolveProviderKey(id, home, { [name]: "  " }), `saved-${name}`);
    }
    assert.throws(() => resolveProviderKey("other", home, {}), /Unknown provider/);
  });

  for (const name of KEY_NAMES) {
    it(`masks ${name} when only the environment has it`, () => {
      assert.deepEqual(collectBrokerSecrets("", { [name]: "  only-in-env  " }), ["only-in-env"]);
    });
  }
});

describe("resolveDeepSeekApiKey", () => {
  it("prefers env.DEEPSEEK_API_KEY and trims whitespace", () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "ignis-const-"));
    try {
      fs.writeFileSync(path.join(tmpHome, ".env"), "DEEPSEEK_API_KEY=from-dotenv\n");
      assert.equal(
        resolveDeepSeekApiKey(tmpHome, { DEEPSEEK_API_KEY: "  sk-from-env  " }),
        "sk-from-env",
      );
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it("falls back to loadDotenv(home) when env var is absent or blank", () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "ignis-const-"));
    try {
      fs.writeFileSync(path.join(tmpHome, ".env"), 'DEEPSEEK_API_KEY="sk-from-dotenv"\n');
      assert.equal(resolveDeepSeekApiKey(tmpHome, { DEEPSEEK_API_KEY: "   " }), "sk-from-dotenv");
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it("returns null when missing in both env and home .env", () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "ignis-const-"));
    try {
      assert.equal(resolveDeepSeekApiKey(tmpHome, {}), null);
      assert.equal(resolveDeepSeekApiKey("", {}), null);
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });
});

describe("buildWorkerChildEnv", () => {
  it("preserves only allowlisted vars plus gateway vars and strips secrets", () => {
    const env = buildWorkerChildEnv({
      baseEnv: {
        PATH: "/usr/bin",
        HOME: "/home/dev",
        NODE_ENV: "production",
        DEEPSEEK_API_KEY: "sk-secret",
        GH_TOKEN: "ghp_secret",
        OPENAI_API_KEY: "sk-openai",
        ANTHROPIC_API_KEY: "sk-ant",
        IGNIS_BROKER_TOKEN: "brk-secret",
        IGNIS_BROKER_URL: "http://127.0.0.1:9999",
        IGNIS_SWARM_WORKER: "0",
        RANDOM_CUSTOM_VAR: "nope",
      },
      gatewayUrl: "http://127.0.0.1:41234/v1",
      gatewayToken: "gw-token-123",
    });

    assert.deepEqual(env, {
      PATH: "/usr/bin",
      HOME: "/home/dev",
      NODE_ENV: "production",
      AGY_LLM_GATEWAY_URL: "http://127.0.0.1:41234/v1",
      AGY_LLM_GATEWAY_API_KEY: "gw-token-123",
      AGY_LLM_GATEWAY_WIRE_PROTOCOL: "openai",
      IGNIS_SWARM_WORKER: "1",
    });
  });

  it("matches allowlisted vars case-insensitively, preserves original key casing, and strips lowercase secrets", () => {
    const env = buildWorkerChildEnv({
      baseEnv: {
        Temp: "C:\\Users\\dev\\AppData\\Local\\Temp",
        LocalAppData: "C:\\Users\\dev\\AppData\\Local",
        UserProfile: "C:\\Users\\dev",
        windir: "C:\\Windows",
        http_proxy: "http://proxy.local:8080",
        https_proxy: "https://proxy.local:8443",
        no_proxy: "localhost,127.0.0.1",
        deepseek_api_key: "sk-lowercase-secret",
        gh_token: "ghp_lowercase_secret",
        ignis_swarm_worker: "0",
      },
      gatewayUrl: "http://127.0.0.1:41234/v1",
      gatewayToken: "gw-token-456",
    });

    assert.deepEqual(env, {
      Temp: "C:\\Users\\dev\\AppData\\Local\\Temp",
      LocalAppData: "C:\\Users\\dev\\AppData\\Local",
      UserProfile: "C:\\Users\\dev",
      windir: "C:\\Windows",
      http_proxy: "http://proxy.local:8080",
      https_proxy: "https://proxy.local:8443",
      no_proxy: "localhost,127.0.0.1",
      AGY_LLM_GATEWAY_URL: "http://127.0.0.1:41234/v1",
      AGY_LLM_GATEWAY_API_KEY: "gw-token-456",
      AGY_LLM_GATEWAY_WIRE_PROTOCOL: "openai",
      IGNIS_SWARM_WORKER: "1",
    });
  });
});

describe("redactSecretValues", () => {
  it("masks secrets of length >= 4 and leaves shorter secrets untouched", () => {
    const text = "key=sk-secret-1234 token=abc other=abcd repeat=sk-secret-1234";
    const redacted = redactSecretValues(text, ["sk-secret-1234", "abc", "ab", "abcd", ""]);
    assert.equal(redacted, "key=*** token=abc other=*** repeat=***");
  });

  it("handles longer overlapping secrets before shorter ones and empty inputs", () => {
    const text = "val=secret123456";
    assert.equal(redactSecretValues(text, ["secret", "secret123456"]), "val=***");
    assert.equal(redactSecretValues("", ["secret1234"]), "");
    assert.equal(redactSecretValues("hello", null), "hello");
  });
});

describe("splitRedactedText", () => {
  const long = ["sk", "abcdef", "123456"].join("-");
  const short = long.slice(0, 9);
  for (const [label, text, secrets, shown, held] of [
    ["masks complete secrets and holds nothing", `a ${long} b`, [long], "a *** b", ""],
    ["holds the longest end that starts a secret", "say xxsk-", ["xxsk-99999", long], "say ", "xxsk-"],
    ["holds all of a secret but its last character", `a ${long.slice(0, -1)}`, [long], "a ", long.slice(0, -1)],
    ["holds the longest end of a secret that repeats its own start", "a abcabcab", ["abcabcabX"], "a ", "abcabcab"],
    ["does not hold a start that goes on differently", "a sk-abX", [long], "a sk-abX", ""],
    ["masks the longer of two secrets that start alike", `a ${long} b`, [short, long], "a *** b", ""],
    ["holds a start that has a shorter secret in it", "x abcdefgh", ["abcdefghijkl", "efgh"], "x ", "abcdefgh"],
    ["holds all of a complete secret whose end starts a secret", "a abcabc", ["abcabc"], "a ", "abcabc"],
    ["holds a bounded end of a long run of one secret", "-".repeat(9000), ["----"], "***", "------"],
    ["masks all of a chain of secrets that its cut goes through", "a 11AA22BB33", ["11AA22", "22BB33", "33CC44"], "a ***", "22BB33"],
    ["ignores secrets shorter than 4 characters", "a xy", ["xyz"], "a xy", ""],
    ["returns the text without secrets", "plain", null, "plain", ""],
  ]) {
    it(label, () => {
      assert.deepEqual(splitRedactedText(text, secrets), { shown, held });
    });
  }
});

describe("case-insensitive secrets", () => {
  const email = { value: "tester@example.invalid", ignoreCase: true };
  const mixedEmail = { value: "Tester@Example.Invalid", ignoreCase: true };

  it("masks every capitalization of a secret, whether the secret is lower or mixed case", () => {
    const text = "a tester@example.invalid b TESTER@EXAMPLE.INVALID c Tester@Example.Invalid";
    for (const secret of [email, mixedEmail]) {
      assert.equal(redactSecretValues(text, [secret]), "a *** b *** c ***");
    }
  });

  it("keeps a plain string secret case-sensitive", () => {
    assert.equal(redactSecretValues("TESTER@EXAMPLE.INVALID tester@example.invalid", ["tester@example.invalid"]), "TESTER@EXAMPLE.INVALID ***");
    assert.equal(redactSecretValues("abcd ABCD", [{ value: "abcd", ignoreCase: false }]), "*** ABCD");
    assert.deepEqual(splitRedactedText("Mail TESTER@EX", ["tester@example.invalid"]), { shown: "Mail TESTER@EX", held: "" });
    assert.equal(cutsSecret("ab TESTER@example.invalid cd", 5, ["tester@example.invalid"]), false);
    assert.equal(heldSuffixLength("Mail TESTER@EX", ["tester@example.invalid"]), 0);
  });

  it("holds a start in any capitalization, also when a chunk ends inside it", () => {
    assert.deepEqual(splitRedactedText("Mail TESTER@EX", [email]), { shown: "Mail ", held: "TESTER@EX" });
    assert.deepEqual(splitRedactedText("a Tester@Exam", [mixedEmail]), { shown: "a ", held: "Tester@Exam" });
    assert.equal(heldSuffixLength("Mail TESTER@EX", [mixedEmail]), 9);
    const first = splitRedactedText("see TESTER", [email]);
    assert.deepEqual(first, { shown: "see ", held: "TESTER" });
    assert.deepEqual(splitRedactedText(`${first.held}@example.invalid done`, [email]), { shown: "*** done", held: "" });
    assert.deepEqual(splitRedactedText("TESTER@example.INVALID more", [mixedEmail]), { shown: "*** more", held: "" });
  });

  it("tells when a position cuts a secret in any capitalization", () => {
    const text = "ab TESTER@example.invalid cd";
    assert.equal(cutsSecret(text, 5, [email]), true);
    assert.equal(cutsSecret(text, 0, [email]), false);
    assert.equal(cutsSecret(text, 5, [mixedEmail]), true);
  });

  it("masks a held end of 8 characters or more, and redacts a shorter one in any capitalization", () => {
    assert.equal(endHeldText("TESTER@E", [email]), "***");
    assert.equal(endHeldText("xAbCd", [{ value: "abcd", ignoreCase: true }]), "x***");
    assert.equal(endHeldText("ABCD", ["abcd"]), "ABCD");
  });

  it("compares a sigma in the same way in every place, whole and in pieces", () => {
    const lower = "\u03bd\u03c3\u03bf\u03c2@example.invalid";
    for (const value of [lower, lower.toUpperCase()]) {
      const secret = { value, ignoreCase: true };
      for (const text of [lower, lower.toUpperCase()]) {
        for (const start of ["", "\u0130 "]) {
          assert.equal(redactSecretValues(`${start}${text} ok`, [secret]), `${start}*** ok`);
          let shown = "";
          let held = "";
          for (const ch of `${start}${text} ok`) {
            const piece = splitRedactedText(held + ch, [secret]);
            shown += piece.shown;
            held = piece.held;
          }
          assert.equal(shown + endHeldText(held, [secret]), `${start}*** ok`);
        }
      }
    }
  });

  it("keeps the indices of the text when a character changes length in lower case", () => {
    const text = "\u0130 TESTER@EXAMPLE.INVALID";
    assert.equal(redactSecretValues(text, [email]), "\u0130 ***");
    assert.deepEqual(Array.from(markSecrets(text, [email])), [0, 0, ...Array(22).fill(1)]);
    assert.deepEqual(splitRedactedText(text, [email]), { shown: "\u0130 ***", held: "" });
    assert.equal(cutsSecret(text, 4, [email]), true);
  });
});

describe("parseBoardItemId and validateBoardItemId", () => {
  it("parses and validates plain deepseek, native, and reviewer board item IDs", () => {
    assert.deepEqual(parseBoardItemId("w1"), { source: "deepseek", rawId: "w1" });
    assert.deepEqual(parseBoardItemId("native:worker-w0-1"), {
      source: "native",
      rawId: "worker-w0-1",
    });
    assert.deepEqual(parseBoardItemId("native:Coordinator_01"), {
      source: "native",
      rawId: "Coordinator_01",
    });
    assert.deepEqual(parseBoardItemId("reviewer:blind-1733840000-a1b2"), {
      source: "reviewer",
      rawId: "blind-1733840000-a1b2",
    });

    assert.equal(validateBoardItemId("w1"), "w1");
    assert.equal(validateBoardItemId("  w1  "), "w1");
    assert.equal(validateBoardItemId("native:worker-w0-1"), "native:worker-w0-1");
    assert.equal(validateBoardItemId("  native:worker-w0-1  "), "native:worker-w0-1");
    assert.equal(
      validateBoardItemId("reviewer:blind-1733840000-a1b2"),
      "reviewer:blind-1733840000-a1b2",
    );
    assert.equal(validateBoardItemId("a".repeat(32)), "a".repeat(32));
    assert.equal(validateBoardItemId(`native:${"A".repeat(64)}`), `native:${"A".repeat(64)}`);
    assert.equal(validateBoardItemId(`reviewer:${"a".repeat(64)}`), `reviewer:${"a".repeat(64)}`);
  });

  it("rejects invalid, traversal, unknown-prefix, oversized, empty, and non-string IDs", () => {
    const invalidIds = [
      "native:../etc",
      "reviewer:Foo.Bar",
      "reviewer:a.",
      "other:foo",
      "deepseek:w1",
      "native:",
      "reviewer:",
      "native:a:b",
      "native:-lead",
      "reviewer:-lead",
      "Worker1",
      "../x",
      "a".repeat(33),
      `native:${"a".repeat(65)}`,
      `reviewer:${"a".repeat(65)}`,
      "",
      "   ",
      null,
      undefined,
      123,
      {},
    ];

    for (const bad of invalidIds) {
      assert.throws(
        () => parseBoardItemId(bad),
        (err) => err instanceof WorkerError && err.kind === "validation",
      );
      assert.throws(
        () => validateBoardItemId(bad),
        (err) => err instanceof WorkerError && err.kind === "validation",
      );
    }
  });
});

describe("validateSwarmId, validateReviewRunId, and validateSourceFilter", () => {
  it("validates and normalizes valid swarm IDs and rejects invalid ones", () => {
    assert.equal(validateSwarmId("swarm-1"), "swarm-1");
    assert.equal(validateSwarmId("  Swarm_ABC-01  "), "Swarm_ABC-01");
    assert.equal(validateSwarmId("A".repeat(64)), "A".repeat(64));

    for (const bad of ["../x", "-lead", "_lead", "a.b", "a b", "a".repeat(65), "", "   ", null, undefined, 42]) {
      assert.throws(
        () => validateSwarmId(bad),
        (err) => err instanceof WorkerError && err.kind === "validation",
      );
    }
  });

  it("validates and normalizes valid review run IDs and rejects invalid ones", () => {
    assert.equal(validateReviewRunId("blind-1733840000-a1b2"), "blind-1733840000-a1b2");
    assert.equal(validateReviewRunId("  plan_01  "), "plan_01");
    assert.equal(validateReviewRunId("a".repeat(64)), "a".repeat(64));

    for (const bad of [
      "Foo.Bar",
      "Blind-1",
      "a.",
      "../etc",
      "-lead",
      "_lead",
      "a b",
      "a".repeat(65),
      "",
      "   ",
      null,
      undefined,
      99,
    ]) {
      assert.throws(
        () => validateReviewRunId(bad),
        (err) => err instanceof WorkerError && err.kind === "validation",
      );
    }
  });

  it("normalizes empty/nullish source filters to 'all', accepts valid filters, and rejects invalid ones", () => {
    assert.equal(validateSourceFilter(undefined), "all");
    assert.equal(validateSourceFilter(null), "all");
    assert.equal(validateSourceFilter(""), "all");
    assert.equal(validateSourceFilter("   "), "all");
    assert.equal(validateSourceFilter("all"), "all");
    assert.equal(validateSourceFilter("deepseek"), "deepseek");
    assert.equal(validateSourceFilter("native"), "native");
    assert.equal(validateSourceFilter("reviewer"), "reviewer");
    assert.equal(validateSourceFilter("  native  "), "native");

    for (const bad of ["other", "DEEPSEEK", "worker", 123, false, {}]) {
      assert.throws(
        () => validateSourceFilter(bad),
        (err) => err instanceof WorkerError && err.kind === "validation",
      );
    }
  });
});

describe("normalizeHostPath", () => {
  it("strips only a single leading slash before a Windows drive letter on win32", () => {
    assert.equal(normalizeHostPath("/C:/Users/magal/worktree", "win32"), "C:/Users/magal/worktree");
    assert.equal(normalizeHostPath("/c:\\Users\\magal\\worktree", "win32"), "c:\\Users\\magal\\worktree");
    assert.equal(normalizeHostPath("//C:/Users/magal/worktree", "win32"), "//C:/Users/magal/worktree");
    assert.equal(normalizeHostPath("C:/Users/magal/worktree", "win32"), "C:/Users/magal/worktree");
    assert.equal(normalizeHostPath("/home/user/wt", "win32"), "/home/user/wt");
    assert.equal(normalizeHostPath("/C:", "win32"), "/C:");
  });

  it("leaves POSIX and non-win32 paths unchanged and handles non-strings", () => {
    assert.equal(normalizeHostPath("/home/user/wt", "linux"), "/home/user/wt");
    assert.equal(normalizeHostPath("/C:/Users/magal/worktree", "linux"), "/C:/Users/magal/worktree");
    assert.equal(normalizeHostPath("/Users/dev/repo", "darwin"), "/Users/dev/repo");
    assert.equal(normalizeHostPath("/C:/Users/magal/worktree", "darwin"), "/C:/Users/magal/worktree");
    assert.equal(normalizeHostPath(null, "win32"), "");
    assert.equal(normalizeHostPath(undefined, "linux"), "");
  });
});

describe("boundSnapshotPayload", () => {
  function byteLen(obj) {
    return Buffer.byteLength(JSON.stringify(obj), "utf8");
  }

  it("returns payloads already within maxBytes unmodified", () => {
    const payload = {
      selected: {
        events: [{ seq: 1, text: "a" }, { seq: 2, text: "b" }],
        review: { outputPreview: "review ok" },
        diff: { patch: "+line", stat: "1 file", files: [{ path: "a.mjs" }], truncated: false },
      },
      swarm: { boardMessages: [{ seq: 1, text: "msg" }] },
      workers: [{ id: "w1", lastResponsePreview: "ok", lastError: null }],
    };
    const result = boundSnapshotPayload(payload, 4096);
    assert.equal(result, payload);
    assert.equal(result.selected.events.length, 2);
    assert.equal(result.swarm.boardMessages.length, 1);
    assert.equal(result.selected.review.outputPreview, "review ok");
    assert.equal(result.selected.diff.truncated, false);
    assert.equal(result.workers[0].lastResponsePreview, "ok");
  });

  it("trims oversized payloads in strict priority order: events -> boardMessages -> review.outputPreview -> diff -> workers", () => {
    const events = Array.from({ length: 20 }, (_, i) => ({ seq: i + 1, data: "e".repeat(120) }));
    const boardMessages = Array.from({ length: 15 }, (_, i) => ({ seq: i + 1, text: "m".repeat(120) }));
    const reviewPreview = "r".repeat(600);
    const diffPatch = "p".repeat(600);
    const diffStat = "s".repeat(200);
    const diffFiles = Array.from({ length: 10 }, (_, i) => ({ path: `src/file-${i}.mjs`, status: "M" }));
    const respPreview = "w".repeat(600);
    const errText = "x".repeat(500);

    const makePayload = () => ({
      selected: {
        events: events.map((e) => ({ ...e })),
        review: { outputPreview: reviewPreview },
        diff: {
          patch: diffPatch,
          stat: diffStat,
          files: diffFiles.map((f) => ({ ...f })),
          truncated: false,
        },
      },
      swarm: { boardMessages: boardMessages.map((m) => ({ ...m })) },
      workers: [{ id: "w1", lastResponsePreview: respPreview, lastError: errText }],
    });

    const stage1 = makePayload();
    const stage1Budget = byteLen(stage1) - 1200;
    boundSnapshotPayload(stage1, stage1Budget);
    assert.ok(byteLen(stage1) <= stage1Budget);
    assert.ok(stage1.selected.events.length > 0 && stage1.selected.events.length < 20);
    assert.equal(stage1.selected.events[stage1.selected.events.length - 1].seq, 20);
    assert.equal(stage1.swarm.boardMessages.length, 15);
    assert.equal(stage1.selected.review.outputPreview, reviewPreview);
    assert.equal(stage1.selected.diff.patch, diffPatch);
    assert.equal(stage1.workers[0].lastResponsePreview, respPreview);

    const stage2 = makePayload();
    const withoutEvents = makePayload();
    withoutEvents.selected.events = [];
    const stage2Budget = byteLen(withoutEvents) - 900;
    boundSnapshotPayload(stage2, stage2Budget);
    assert.ok(byteLen(stage2) <= stage2Budget);
    assert.equal(stage2.selected.events.length, 0);
    assert.ok(stage2.swarm.boardMessages.length > 0 && stage2.swarm.boardMessages.length < 15);
    assert.equal(stage2.swarm.boardMessages[stage2.swarm.boardMessages.length - 1].seq, 15);
    assert.equal(stage2.selected.review.outputPreview, reviewPreview);
    assert.equal(stage2.selected.diff.patch, diffPatch);
    assert.equal(stage2.workers[0].lastResponsePreview, respPreview);

    const stage3 = makePayload();
    const withoutEventsOrBoard = makePayload();
    withoutEventsOrBoard.selected.events = [];
    withoutEventsOrBoard.swarm.boardMessages = [];
    const stage3Budget = byteLen(withoutEventsOrBoard) - 300;
    boundSnapshotPayload(stage3, stage3Budget);
    assert.ok(byteLen(stage3) <= stage3Budget);
    assert.equal(stage3.selected.events.length, 0);
    assert.equal(stage3.swarm.boardMessages.length, 0);
    assert.ok(stage3.selected.review.outputPreview.length < reviewPreview.length);
    assert.equal(stage3.selected.diff.patch, diffPatch);
    assert.equal(stage3.workers[0].lastResponsePreview, respPreview);

    const stage4 = makePayload();
    const withoutReview = makePayload();
    withoutReview.selected.events = [];
    withoutReview.swarm.boardMessages = [];
    withoutReview.selected.review.outputPreview = "";
    const stage4Budget = byteLen(withoutReview) - 700;
    boundSnapshotPayload(stage4, stage4Budget);
    assert.ok(byteLen(stage4) <= stage4Budget);
    assert.equal(stage4.selected.events.length, 0);
    assert.equal(stage4.swarm.boardMessages.length, 0);
    assert.equal(stage4.selected.review.outputPreview, "");
    assert.equal(stage4.selected.diff.truncated, true);
    assert.equal(stage4.selected.diff.patch, "");
    assert.equal(stage4.selected.diff.stat, "");
    assert.equal(stage4.workers[0].lastResponsePreview, respPreview);

    const stage5 = makePayload();
    const withoutDiff = makePayload();
    withoutDiff.selected.events = [];
    withoutDiff.swarm.boardMessages = [];
    withoutDiff.selected.review.outputPreview = "";
    withoutDiff.selected.diff.patch = "";
    withoutDiff.selected.diff.stat = "";
    withoutDiff.selected.diff.files = [];
    withoutDiff.selected.diff.truncated = true;
    const stage5Budget = byteLen(withoutDiff) - 700;
    boundSnapshotPayload(stage5, stage5Budget);
    assert.ok(byteLen(stage5) <= stage5Budget);
    assert.equal(stage5.selected.diff.files.length, 0);
    assert.equal(stage5.workers[0].lastResponsePreview, "");
    assert.ok(stage5.workers[0].lastError.length <= 256);
  });

  it("enforces default MAX_SNAPSHOT_BYTES and preserves valid UTF-8 on multi-byte strings", () => {
    const payload = {
      selected: {
        events: [],
        review: { outputPreview: "🚀".repeat(200_000) },
        diff: { patch: "中".repeat(50_000), stat: "", files: [], truncated: false },
      },
      swarm: { boardMessages: [] },
      workers: [{ id: "w1", lastResponsePreview: "", lastError: "é".repeat(500) }],
    };
    const bounded = boundSnapshotPayload(payload);
    assert.ok(byteLen(bounded) <= MAX_SNAPSHOT_BYTES);
    assert.equal(bounded.selected.review.outputPreview.includes("\uFFFD"), false);
    assert.equal(bounded.selected.diff.patch.includes("\uFFFD"), false);
  });

  it("handles JSON-escaped expansion in diff.patch and clears worker lastError when 256-byte cap still exceeds budget", () => {
    const escapedPatchPayload = {
      selected: {
        diff: { patch: "\n".repeat(400), stat: "keep-stat", files: [{ path: "a.mjs" }], truncated: false },
      },
      workers: [],
    };
    const patchBudget = byteLen(escapedPatchPayload) - 100;
    boundSnapshotPayload(escapedPatchPayload, patchBudget);
    assert.ok(byteLen(escapedPatchPayload) <= patchBudget);
    assert.equal(escapedPatchPayload.selected.diff.truncated, true);
    assert.equal(escapedPatchPayload.selected.diff.stat, "keep-stat");

    const tightWorkerPayload = {
      workers: [
        { id: "w1", lastResponsePreview: "resp", lastError: "e".repeat(400) },
        { id: "w2", lastResponsePreview: "resp", lastError: "f".repeat(400) },
      ],
    };
    const tightBudget = 320;
    boundSnapshotPayload(tightWorkerPayload, tightBudget);
    assert.ok(byteLen(tightWorkerPayload) <= tightBudget);
    assert.equal(tightWorkerPayload.workers[0].lastResponsePreview, "");
    assert.equal(tightWorkerPayload.workers[0].lastError, "");
  });
});
