import path from "node:path";
import { checkInit, ClaudeCodeError, openClaudeCode } from "./claude-code-cli.mjs";
import { redactSecretValues, WorkerError } from "./constants.mjs";
import { PROVIDER_KEY_NAMES } from "./providers/index.mjs";

const TOOL_KINDS = {
  Read: "read",
  Glob: "search",
  Grep: "search",
  Edit: "edit",
  Write: "edit",
};
const SECRET_ENV_NAMES = new Set([...PROVIDER_KEY_NAMES, "ANTHROPIC_AUTH_TOKEN"]);
const LIMIT_RE = /\blimit\b|\bquota\b/i;
const MAX_CONTENT_DEPTH = 100;

function toCount(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function extractText(content, depth = 0) {
  if (typeof content === "string") return content;
  if (!content || typeof content !== "object" || depth >= MAX_CONTENT_DEPTH) return "";
  if (Array.isArray(content)) {
    return content.map((item) => extractText(item, depth + 1)).join("");
  }
  if (typeof content.text === "string") return content.text;
  if (content.content !== undefined) return extractText(content.content, depth + 1);
  return "";
}

function resultUsage(raw) {
  if (!raw || typeof raw !== "object") return null;
  const input = toCount(raw.input_tokens ?? raw.inputTokens);
  const cacheCreation = toCount(raw.cache_creation_input_tokens ?? raw.cacheCreationInputTokens);
  const cacheRead = toCount(raw.cache_read_input_tokens ?? raw.cacheReadInputTokens);
  const output = toCount(raw.output_tokens ?? raw.outputTokens);
  const inputTokens = input + cacheCreation + cacheRead;
  return {
    inputTokens,
    outputTokens: output,
    cachedReadTokens: cacheRead,
    totalTokens: inputTokens + output,
  };
}

function resultText(result) {
  if (typeof result?.result === "string" && result.result.trim()) return result.result;
  if (Array.isArray(result?.errors)) {
    const joined = result.errors.filter((entry) => typeof entry === "string").join(" ").trim();
    if (joined) return joined;
  }
  return "";
}

function isoFromSeconds(value) {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  const date = new Date(value * 1000);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function secretValues(env = process.env) {
  const values = [];
  for (const [name, value] of Object.entries(env || {})) {
    if (typeof value === "string" && value && SECRET_ENV_NAMES.has(name.toUpperCase())) values.push(value);
  }
  return values;
}

export class ClaudeCodeWorkerClient {
  constructor({
    workerId,
    cwd,
    model = null,
    effort = null,
    permissionMode = "accept-edits",
    claudeCmd = null,
    allowExtraUsage = false,
    startupTimeoutMs = 30_000,
    onEvent = () => {},
    onExit = () => {},
  } = {}) {
    this.workerId = typeof workerId === "string" && workerId.trim() ? workerId.trim() : "worker";
    this.cwd = path.resolve(cwd || process.cwd());
    this.model = model;
    this.effort = effort;
    this.permissionMode = permissionMode;
    this.claudeCmd = typeof claudeCmd === "string" && claudeCmd.trim() ? claudeCmd.trim() : null;
    this.allowExtraUsage = Boolean(allowExtraUsage);
    this.startupTimeoutMs =
      typeof startupTimeoutMs === "number" && Number.isFinite(startupTimeoutMs) && startupTimeoutMs > 0
        ? startupTimeoutMs
        : 30_000;
    this.onEvent = typeof onEvent === "function" ? onEvent : () => {};
    this.onExit = typeof onExit === "function" ? onExit : () => {};
    this.hello = null;
    this._client = null;
    this._started = false;
    this._closing = false;
    this._closed = null;
    this._seq = 0;
    this._turn = null;
    this._messageId = null;
    this._streamedText = new Set();
    this._unidentifiedText = false;
    this._lastResetsAt = null;
    this._secrets = secretValues(process.env);
  }

  _redact(text) {
    return redactSecretValues(String(text ?? ""), this._secrets);
  }

  _emit(type, data) {
    const event = {
      seq: ++this._seq,
      ts: new Date().toISOString(),
      type,
      data,
    };
    try {
      this.onEvent(event);
    } catch {}
  }

  _finishTurn(finish) {
    const turn = this._turn;
    if (!turn) return;
    this._turn = null;
    finish(turn);
  }

  _handleInit(message) {
    try {
      checkInit(message);
    } catch (err) {
      this._finishTurn((turn) => turn.reject(err));
      void this.close();
    }
  }

  _handleStream(event) {
    if (!event || typeof event !== "object") return;
    if (event.type === "message_start") {
      const id = event.message && typeof event.message.id === "string" ? event.message.id : null;
      this._messageId = id || null;
      return;
    }
    if (event.type !== "content_block_delta") return;
    const delta = event.delta;
    if (!delta || typeof delta !== "object") return;
    if (delta.type === "text_delta" && typeof delta.text === "string" && delta.text) {
      if (this._messageId) this._streamedText.add(this._messageId);
      else this._unidentifiedText = true;
      this._emit("message", { text: delta.text });
      return;
    }
    if (delta.type === "thinking_delta" && typeof delta.thinking === "string" && delta.thinking) {
      this._emit("thought", { text: delta.thinking });
    }
  }

  _handleToolUse(block) {
    const name = typeof block.name === "string" ? block.name : "";
    const rawInput = block.input && typeof block.input === "object" ? block.input : null;
    const candidate = rawInput ? (rawInput.file_path ?? rawInput.path ?? rawInput.notebook_path) : null;
    this._emit("tool_call", {
      toolCallId: typeof block.id === "string" ? block.id : null,
      title: name,
      kind: TOOL_KINDS[name] ?? null,
      status: "pending",
      locations: typeof candidate === "string" && candidate ? [{ path: candidate }] : [],
      rawInput,
    });
  }

  _handleAssistant(message) {
    if (!message || typeof message !== "object") return;
    const id = typeof message.id === "string" ? message.id : this._messageId;
    const streamed = Boolean((id && this._streamedText.has(id)) || this._unidentifiedText);
    const content = Array.isArray(message.content) ? message.content : [];
    for (const block of content) {
      if (!block || typeof block !== "object") continue;
      if (block.type === "text") {
        if (!streamed && typeof block.text === "string" && block.text) {
          this._emit("message", { text: block.text });
        }
        continue;
      }
      if (block.type === "tool_use") this._handleToolUse(block);
    }
    if (id) this._streamedText.delete(id);
    this._unidentifiedText = false;
  }

  _handleToolResults(message) {
    const content = message && Array.isArray(message.content) ? message.content : [];
    for (const block of content) {
      if (!block || typeof block !== "object" || block.type !== "tool_result") continue;
      this._emit("tool_update", {
        toolCallId: typeof block.tool_use_id === "string" ? block.tool_use_id : null,
        status: block.is_error ? "failed" : "completed",
        content: extractText(block.content),
      });
    }
  }

  _handleRateLimit(info) {
    const rate = info && typeof info === "object" ? info : {};
    const windows = [];
    const unified =
      rate.unifiedWindows && typeof rate.unifiedWindows === "object" ? rate.unifiedWindows : {};
    for (const [name, entry] of Object.entries(unified)) {
      if (!entry || typeof entry !== "object") continue;
      windows.push({
        name,
        used:
          typeof entry.utilization === "number" && Number.isFinite(entry.utilization)
            ? entry.utilization
            : 0,
        resetsAt: isoFromSeconds(entry.resetsAt),
      });
    }
    const extraUsage = Boolean(rate.isUsingOverage);
    this._lastResetsAt = isoFromSeconds(rate.resetsAt);
    this._emit("info", { event: "plan_quota", windows, extraUsage });
    if (extraUsage && !this.allowExtraUsage) {
      this._finishTurn((turn) => turn.reject(new ClaudeCodeError("credits")));
      this._client?.interrupt();
      void this.close();
      return;
    }
    if (rate.status === "rejected") {
      this._finishTurn((turn) =>
        turn.reject(new ClaudeCodeError("quota", null, this._lastResetsAt)),
      );
    }
  }

  _handleResult(result) {
    if (!this._turn) return;
    const usage = resultUsage(result.usage);
    if (usage) this._emit("usage", usage);
    if (result.is_error) {
      if (this._turn.interrupted) {
        this._finishTurn((turn) => turn.resolve({ stopReason: "cancelled", usage, text: "" }));
        return;
      }
      const text = this._redact(resultText(result));
      if (/not logged in/i.test(text)) {
        this._finishTurn((turn) => turn.reject(new ClaudeCodeError("signed_out")));
        return;
      }
      if (LIMIT_RE.test(text)) {
        this._finishTurn((turn) =>
          turn.reject(new ClaudeCodeError("quota", null, this._lastResetsAt)),
        );
        return;
      }
      this._finishTurn((turn) =>
        turn.reject(
          new ClaudeCodeError("failed", text || "Claude Code stopped with an error."),
        ),
      );
      return;
    }
    const text = typeof result.result === "string" ? result.result : "";
    this._finishTurn((turn) => turn.resolve({ stopReason: "end_turn", usage, text }));
  }

  _handleMessage(message) {
    if (!message || typeof message !== "object") return;
    switch (message.type) {
      case "system":
        if (message.subtype === "init") this._handleInit(message);
        return;
      case "stream_event":
        this._handleStream(message.event);
        return;
      case "assistant":
        this._handleAssistant(message.message);
        return;
      case "user":
        this._handleToolResults(message.message);
        return;
      case "rate_limit_event":
        this._handleRateLimit(message.rate_limit_info);
        return;
      case "result":
        this._handleResult(message);
        return;
      default:
        return;
    }
  }

  _handleExit(info) {
    const error =
      info && info.error instanceof Error
        ? info.error
        : new ClaudeCodeError("failed", "Claude Code ended during the turn.");
    this._finishTurn((turn) => turn.reject(error));
    try {
      this.onExit(info);
    } catch {}
  }

  async start() {
    if (this._started) throw new Error("Claude Code worker client has already been started");
    this._started = true;
    if (this.permissionMode !== "accept-edits") {
      throw new WorkerError(
        "config",
        'Claude Code workers only run with the permission mode "accept-edits".',
      );
    }
    const client = await openClaudeCode({
      cwd: this.cwd,
      model: this.model,
      effort: this.effort,
      claudeCmd: this.claudeCmd,
      startupTimeoutMs: this.startupTimeoutMs,
      onEvent: (message) => this._handleMessage(message),
      onExit: (info) => this._handleExit(info),
    });
    this._client = client;
    this.hello = client.hello;
    const offered = this.hello.models.find((entry) => entry.id === this.model);
    if (!offered) {
      await this.close();
      throw new ClaudeCodeError(
        "credits",
        "Claude Code does not offer this model. Choose another model.",
      );
    }
    if (offered.needsCredits && !this.allowExtraUsage) {
      await this.close();
      throw new ClaudeCodeError("credits");
    }
  }

  async prompt(text) {
    if (!this._client || this._closing) {
      throw new Error("Claude Code worker client is not started");
    }
    if (this._turn) throw new Error("Claude Code prompt already in flight");
    const promise = new Promise((resolve, reject) => {
      this._turn = { resolve, reject, interrupted: false };
    });
    try {
      this._client.send(String(text ?? ""));
    } catch (err) {
      this._turn = null;
      throw err;
    }
    return await promise;
  }

  async cancel() {
    const turn = this._turn;
    if (!turn || !this._client) return;
    turn.interrupted = true;
    this._client.interrupt();
  }

  close() {
    this._closing = true;
    this._closed ??= this._end();
    return this._closed;
  }

  async _end() {
    this._finishTurn((turn) =>
      turn.reject(new ClaudeCodeError("failed", "Claude Code was closed.")),
    );
    const client = this._client;
    this._client = null;
    try {
      await client?.close();
    } catch {}
  }
}
