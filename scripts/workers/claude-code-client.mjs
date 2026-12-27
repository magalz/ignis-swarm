import path from "node:path";
import { extractText } from "./acp-client.mjs";
import { checkInit, ClaudeCodeError, CLOSED_MESSAGE, openClaudeCode } from "./claude-code-cli.mjs";
import { endHeldText, WorkerError } from "./constants.mjs";

const UNREPORTED_LIMITS =
  "Claude Code did not report its limits for this turn. Start a new worker. If it happens again, check the Claude Code setup.";

const TOOL_KINDS = {
  Read: "read",
  Glob: "search",
  Grep: "search",
  Edit: "edit",
  Write: "edit",
};

function toCount(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function resultUsage(raw) {
  if (!raw || typeof raw !== "object") return null;
  const input = toCount(raw.input_tokens);
  const cacheCreation = toCount(raw.cache_creation_input_tokens);
  const cacheRead = toCount(raw.cache_read_input_tokens);
  const output = toCount(raw.output_tokens);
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

function isStillInForce({ resetsAt }) {
  return !resetsAt || Date.parse(resetsAt) > Date.now();
}

function usedUpError(resetsAt, allowExtraUsage) {
  const reset = resetsAt ? ` The limit resets at ${resetsAt}.` : "";
  const lastWay = allowExtraUsage ? "add credits to the Claude account" : "allow extra usage in settings";
  return new ClaudeCodeError(
    "credits",
    `The Claude plan does not cover this turn: its limit is reached, or the model needs usage credits.${reset} Wait, choose another model, or ${lastWay}.`,
    resetsAt,
  );
}

export class ClaudeCodeWorkerClient {
  constructor({
    workerId,
    cwd,
    model = null,
    effort = null,
    permissionMode = "accept-edits",
    claudeCmd = null,
    allowExtraUsage = () => false,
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
    this.allowExtraUsage = typeof allowExtraUsage === "function" ? allowExtraUsage : () => false;
    this.startupTimeoutMs =
      typeof startupTimeoutMs === "number" && Number.isFinite(startupTimeoutMs) && startupTimeoutMs > 0
        ? startupTimeoutMs
        : 30_000;
    this.onEvent = typeof onEvent === "function" ? onEvent : () => {};
    this.onExit = typeof onExit === "function" ? onExit : () => {};
    this.hello = null;
    this._client = null;
    this._opening = null;
    this._abort = new AbortController();
    this._started = false;
    this._closing = false;
    this._closed = null;
    this._seq = 0;
    this._turn = null;
    this._messageId = null;
    this._streamedId = null;
    this._held = { type: null, text: "" };
    this._rejected = null;
    this._overage = null;
    this._needsCredits = false;
    this._endError = null;
  }

  _emit(type, data) {
    const event = {
      seq: ++this._seq,
      ts: new Date().toISOString(),
      type,
      data: JSON.parse(
        JSON.stringify(data, (_, value) =>
          typeof value === "string" ? this._client.redact(value) : value,
        ),
      ),
    };
    try {
      this.onEvent(event);
    } catch {}
  }

  _finishTurn(finish) {
    const turn = this._turn;
    if (!turn) return;
    this._releaseText();
    this._turn = null;
    finish(turn);
  }

  _allowsExtraUsage() {
    return this.allowExtraUsage() === true;
  }

  _handleInit(message) {
    try {
      checkInit(message);
      if (this._turn) this._turn.checked = true;
    } catch (err) {
      this._endWith(err);
    }
  }

  _lacksInit({ type, error, is_error: isError }) {
    if (!this._turn || this._turn.checked) return false;
    if (type === "assistant") return typeof error !== "string";
    return type === "stream_event" || (type === "result" && !isError);
  }

  _endWith(error) {
    this._endError = error;
    const betweenTurns = !this._turn;
    this._finishTurn((turn) => turn.reject(error));
    const closed = this.close();
    if (betweenTurns) void closed.then(() => this._handleExit({ code: null, signal: null, error }));
  }

  _showText(type, text) {
    if (this._held.type !== type) this._releaseText();
    const { shown, held } = this._client.splitText(this._held.text + text);
    this._held = { type, text: held };
    if (shown) this._emit(type, { text: shown });
  }

  _releaseText() {
    const { type, text } = this._held;
    this._held = { type: null, text: "" };
    if (text) this._emit(type, { text: endHeldText(text) });
  }

  _handleStream(event) {
    if (!event || typeof event !== "object") return;
    if (event.type === "message_start") {
      this._messageId = event.message?.id ?? null;
      return;
    }
    if (event.type !== "content_block_delta") return;
    const delta = event.delta;
    if (!delta || typeof delta !== "object") return;
    if (delta.type === "text_delta" && typeof delta.text === "string" && delta.text) {
      this._streamedId = this._messageId;
      this._showText("message", delta.text);
      return;
    }
    if (delta.type === "thinking_delta" && typeof delta.thinking === "string" && delta.thinking) {
      this._showText("thought", delta.thinking);
    }
  }

  _handleToolUse(block) {
    const name = typeof block.name === "string" ? block.name : "";
    const rawInput = block.input && typeof block.input === "object" ? block.input : null;
    const candidate = rawInput ? (rawInput.file_path ?? rawInput.path) : null;
    this._emit("tool_call", {
      toolCallId: typeof block.id === "string" ? block.id : null,
      title: name,
      kind: TOOL_KINDS[name] ?? null,
      status: "pending",
      locations: typeof candidate === "string" && candidate ? [{ path: candidate }] : [],
      rawInput,
    });
  }

  _handleAssistant({ message, error }) {
    this._releaseText();
    if (this._turn && typeof error === "string") this._turn.error = error;
    if (this._turn && !this._turn.checked) return;
    if (!message || typeof message !== "object") return;
    const streamed = message.id === this._streamedId;
    this._streamedId = null;
    const content = Array.isArray(message.content) ? message.content : [];
    for (const block of content) {
      if (!block || typeof block !== "object") continue;
      if (block.type === "text" && !streamed && typeof block.text === "string" && block.text) {
        this._emit("message", { text: block.text });
      }
      if (block.type === "tool_use") this._handleToolUse(block);
    }
  }

  _handleToolResults(message) {
    if (this._turn && !this._turn.checked) return;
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
    const resetsAt = isoFromSeconds(rate.resetsAt);
    this._rejected =
      rate.status === "rejected"
        ? { needsCredits: rate.errorCode === "credits_required", resetsAt, turn: this._turn }
        : null;
    this._overage = extraUsage ? { resetsAt } : null;
    this._emit("info", { event: "plan_quota", windows, extraUsage });
    if (extraUsage && !this._allowsExtraUsage()) {
      this._client.interrupt();
      this._endWith(usedUpError(resetsAt, false));
    }
  }

  _currentRejection() {
    const rejected = this._rejected;
    if (!rejected || rejected.turn === this._turn) return rejected;
    return isStillInForce(rejected) ? rejected : null;
  }

  _unpaidTurnError() {
    const overage = this._overage && isStillInForce(this._overage) ? this._overage : null;
    if ((!overage && !this._needsCredits) || this._allowsExtraUsage()) return null;
    return usedUpError(overage?.resetsAt ?? null, false);
  }

  _turnError(text) {
    const { error } = this._turn;
    if (error === "authentication_failed") return new ClaudeCodeError("signed_out");
    const rejected = this._currentRejection();
    const resetsAt = rejected?.resetsAt ?? null;
    if (error === "billing_error" || (error === "rate_limit" && rejected?.needsCredits)) {
      return usedUpError(resetsAt, this._allowsExtraUsage());
    }
    if (error === "rate_limit") return new ClaudeCodeError("quota", null, resetsAt);
    return new ClaudeCodeError("failed", this._client.redact(text) || "Claude Code stopped with an error.");
  }

  _handleResult(result) {
    if (!this._turn) return;
    this._releaseText();
    const usage = resultUsage(result.usage);
    if (usage) this._emit("usage", usage);
    if (result.is_error) {
      if (this._turn.interrupted) {
        this._finishTurn((turn) => turn.resolve({ stopReason: "cancelled", usage, text: "" }));
        return;
      }
      const error = this._turnError(resultText(result));
      this._finishTurn((turn) => turn.reject(error));
      return;
    }
    const text = typeof result.result === "string" ? this._client.redact(result.result) : "";
    this._finishTurn((turn) => turn.resolve({ stopReason: "end_turn", usage, text }));
  }

  _handleMessage(message) {
    if (!this._client || this._closing) return;
    if (this._lacksInit(message)) {
      this._endWith(new ClaudeCodeError("limits", UNREPORTED_LIMITS));
      return;
    }
    switch (message.type) {
      case "system":
        if (message.subtype === "init") this._handleInit(message);
        return;
      case "stream_event":
        this._handleStream(message.event);
        return;
      case "assistant":
        this._handleAssistant(message);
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
    this._finishTurn((turn) => turn.reject(info.error));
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
    this._opening = openClaudeCode({
      cwd: this.cwd,
      model: this.model,
      effort: this.effort,
      claudeCmd: this.claudeCmd,
      startupTimeoutMs: this.startupTimeoutMs,
      onEvent: (message) => this._handleMessage(message),
      onExit: (info) => this._handleExit(info),
      signal: this._abort.signal,
    });
    const client = await this._opening;
    if (this._closing) throw new ClaudeCodeError("failed", CLOSED_MESSAGE);
    this._client = client;
    this.hello = client.hello;
    const offered = this.hello.models.find((entry) => entry.id === this.model);
    if (!offered) {
      await this.close();
      throw new ClaudeCodeError(
        "failed",
        "Claude Code does not offer this model. Choose another model.",
      );
    }
    this._needsCredits = offered.needsCredits;
    if (this._needsCredits && !this._allowsExtraUsage()) {
      await this.close();
      throw new ClaudeCodeError("credits");
    }
  }

  async prompt(text) {
    if (this._endError) throw this._endError;
    if (!this._client || this._closing) {
      throw new Error("Claude Code worker client is not started");
    }
    if (this._turn) throw new Error("Claude Code prompt already in flight");
    const promise = new Promise((resolve, reject) => {
      this._turn = { resolve, reject, interrupted: false, checked: false, error: null };
    });
    const unpaid = this._unpaidTurnError();
    if (unpaid) {
      this._endWith(unpaid);
      return await promise;
    }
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
    if (!turn) return;
    turn.interrupted = true;
    this._client.interrupt();
  }

  close() {
    this._closing = true;
    this._closed ??= this._end();
    return this._closed;
  }

  async _end() {
    this._finishTurn((turn) => turn.reject(new ClaudeCodeError("failed", CLOSED_MESSAGE)));
    this._abort.abort();
    try {
      const client = await this._opening;
      await client?.close();
    } catch {}
  }
}
