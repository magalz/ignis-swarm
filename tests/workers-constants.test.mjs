import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  DEEPSEEK_MODELS,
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
  validateWorkerId,
  validateWorkerModel,
  validatePermissionAndIsolation,
  truncateUtf8Buffer,
  truncateUtf8,
  estimateCostUsd,
  resolveDeepSeekApiKey,
  buildWorkerChildEnv,
  redactSecretValues,
} from "../scripts/workers/constants.mjs";

describe("workers/constants frozen exports", () => {
  it("exports frozen DEEPSEEK_MODELS with expected specs", () => {
    assert.equal(Object.isFrozen(DEEPSEEK_MODELS), true);
    assert.equal(Object.isFrozen(DEEPSEEK_MODELS["deepseek-chat"]), true);
    assert.equal(Object.isFrozen(DEEPSEEK_MODELS["deepseek-reasoner"]), true);
    assert.deepEqual(DEEPSEEK_MODELS["deepseek-chat"], {
      id: "deepseek-chat",
      contextWindow: 131072,
      maxOutputTokens: 8192,
      reasoning: false,
      estInputUsdPer1M: 0.27,
      estCacheHitUsdPer1M: 0.07,
      estOutputUsdPer1M: 1.10,
    });
    assert.deepEqual(DEEPSEEK_MODELS["deepseek-reasoner"], {
      id: "deepseek-reasoner",
      contextWindow: 131072,
      maxOutputTokens: 65536,
      reasoning: true,
      estInputUsdPer1M: 0.55,
      estCacheHitUsdPer1M: 0.14,
      estOutputUsdPer1M: 2.19,
    });
  });

  it("exports valid enum sets, limits, regex, and UI constants", () => {
    assert.deepEqual(WORKER_ID_RE, /^[a-z0-9][a-z0-9_-]{0,31}$/);
    assert.deepEqual([...VALID_WORKER_MODELS], ["deepseek-chat", "deepseek-reasoner"]);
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
});

describe("validateWorkerId", () => {
  it("accepts valid worker IDs", () => {
    assert.equal(validateWorkerId("a"), "a");
    assert.equal(validateWorkerId("worker-01_test"), "worker-01_test");
    assert.equal(validateWorkerId("a".repeat(32)), "a".repeat(32));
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

describe("validateWorkerModel", () => {
  it("accepts known DeepSeek models", () => {
    assert.equal(validateWorkerModel("deepseek-chat"), "deepseek-chat");
    assert.equal(validateWorkerModel("deepseek-reasoner"), "deepseek-reasoner");
  });

  it("rejects unknown models and non-strings", () => {
    for (const bad of ["gpt-4o", "deepseek-v9", "", null, undefined, 42]) {
      assert.throws(
        () => validateWorkerModel(bad),
        (err) => {
          assert.ok(err instanceof WorkerError);
          assert.equal(err.kind, "validation");
          assert.equal(err.message, `Invalid worker model: ${String(bad)}`);
          return true;
        },
      );
    }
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

describe("estimateCostUsd", () => {
  it("computes cost for normalized usage fields rounded to 6 decimals", () => {
    const cost = estimateCostUsd("deepseek-chat", {
      inputTokens: 1_000_000,
      cachedReadTokens: 400_000,
      outputTokens: 500_000,
    });
    assert.equal(cost, 0.74);
  });

  it("computes cost for OpenAI/DeepSeek snake_case usage fields", () => {
    const cost = estimateCostUsd("deepseek-reasoner", {
      prompt_tokens: 1_000_000,
      prompt_cache_hit_tokens: 500_000,
      completion_tokens: 1_000_000,
    });
    assert.equal(cost, 2.535);
  });

  it("handles missing, zero, or unknown model cleanly", () => {
    assert.equal(estimateCostUsd("deepseek-chat", {}), 0);
    assert.equal(estimateCostUsd("deepseek-chat", null), 0);
    assert.equal(estimateCostUsd("unknown-model", { inputTokens: 1000 }), 0);
    assert.equal(estimateCostUsd("deepseek-chat", { inputTokens: 1, outputTokens: 1 }), 0.000001);
  });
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
