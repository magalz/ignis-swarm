import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { endChildTree } from "../broker/adapters.mjs";
import "../lib/program-lookup.mjs";
import { isPlainObject } from "../lib/common.mjs";
import { jsonLine, readLines } from "../lib/json-lines.mjs";
import { compareSemver, parseStableSemver } from "../lib/update-check.mjs";
import { EXIT_GRACE_MS, resolveSpawnTarget, waitForExit } from "./acp-client.mjs";
import {
  buildWorkerChildEnv,
  collectBrokerSecrets,
  endHeldText,
  redactSecretValues,
  splitRedactedText,
  WorkerError,
} from "./constants.mjs";

export const MIN_CLAUDE_VERSION = "2.1.358";

const CLAUDE_TOOLS = ["Read", "Glob", "Grep", "Edit", "Write"];
const REASONS = new Set(["missing", "too_old", "signed_out", "not_plan", "credits", "quota", "limits", "failed"]);
const MESSAGES = {
  missing: "Claude Code was not found. Install Claude Code and run `claude` in a terminal to sign in.",
  too_old: `Claude Code is too old. Update it to version ${MIN_CLAUDE_VERSION} or newer.`,
  signed_out: "Claude Code is not signed in. Run `claude` in a terminal and sign in.",
  not_plan: "Claude Code is not signed in with a Claude plan. Sign in with a Claude plan, or use another worker.",
  credits: "This model needs usage credits. Choose another model, or allow extra usage in settings.",
  quota: "The Claude plan limit is reached. Try again after the limit resets.",
  limits: "Claude Code reported wider permissions than allowed. Stop it and check the Claude Code setup.",
  failed: "Claude Code could not be started.",
};

export const CLOSED_MESSAGE = "Claude Code was closed.";

function defaultMessage(reason, resetsAt) {
  return reason === "quota" && resetsAt
    ? `The Claude plan limit is reached. It resets at ${resetsAt}; try again after that.`
    : MESSAGES[reason];
}

export class ClaudeCodeError extends WorkerError {
  constructor(reason, message = null, resetsAt = null) {
    if (!REASONS.has(reason)) {
      throw new Error(`Invalid Claude Code error reason: ${String(reason)}`);
    }
    const text = typeof message === "string" && message.trim() ? message : defaultMessage(reason, resetsAt);
    super("config", text);
    this.name = "ClaudeCodeError";
    this.reason = reason;
    this.resetsAt = resetsAt;
  }
}

function childEnvironment(env = process.env) {
  const child = buildWorkerChildEnv({ baseEnv: env });
  for (const name of Object.keys(child)) {
    if (name.toUpperCase().startsWith("AGY_")) delete child[name];
  }
  const configDir = env.CLAUDE_CONFIG_DIR;
  if (typeof configDir === "string" && configDir.trim()) child.CLAUDE_CONFIG_DIR = configDir;
  return child;
}

function claudeArgs(mcpFile, model, effort) {
  const args = [
    "-p",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--verbose",
    "--include-partial-messages",
    "--restricted",
    "--setting-sources",
    "",
    "--strict-mcp-config",
    "--mcp-config",
    mcpFile,
    "--disable-slash-commands",
    "--tools",
    CLAUDE_TOOLS.join(","),
    "--permission-mode",
    "acceptEdits",
    "--permission-prompts",
    "none",
    "--no-session-persistence",
  ];
  if (model) args.push("--model", String(model));
  if (effort) args.push("--effort", String(effort));
  return args;
}

function removeDir(dir) {
  if (!dir) return;
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {}
}

function buildModels(raw) {
  const models = [];
  const seen = new Set();
  for (const entry of Array.isArray(raw) ? raw : []) {
    if (!entry || typeof entry !== "object" || entry.value === "default") continue;
    const id = entry.resolvedModel;
    if (typeof id !== "string" || !id || seen.has(id)) continue;
    seen.add(id);
    models.push({
      id,
      label:
        typeof entry.displayName === "string" && entry.displayName ? entry.displayName : id,
      efforts: Array.isArray(entry.supportedEffortLevels) ? [...entry.supportedEffortLevels] : [],
      needsCredits:
        typeof entry.description === "string" &&
        entry.description.toLowerCase().includes("usage credits"),
    });
  }
  return models;
}

class ClaudeCodeSession {
  constructor({ cwd, model, effort, claudeCmd, onEvent, onExit, startupTimeoutMs }) {
    this.cwd = path.resolve(cwd || process.cwd());
    this.model = model;
    this.effort = effort;
    this.claudeCmd =
      typeof claudeCmd === "string" && claudeCmd.trim()
        ? claudeCmd
        : (process.env.IGNIS_CLAUDE_CMD || "").trim() || "claude";
    this.onEvent = typeof onEvent === "function" ? onEvent : () => {};
    this.onExit = typeof onExit === "function" ? onExit : () => {};
    this.startupTimeoutMs =
      typeof startupTimeoutMs === "number" && Number.isFinite(startupTimeoutMs) && startupTimeoutMs > 0
        ? startupTimeoutMs
        : 30_000;
    this.hello = null;
    this.proc = null;
    this._mcpDir = null;
    this._alive = false;
    this._closing = false;
    this._closed = null;
    this._ended = false;
    this._lastStderr = "";
    this._exitTimer = null;
    this._stopStdout = null;
    this._errRl = null;
    this._nextId = 1;
    this._answer = null;
    this._answerId = null;
    this._timer = null;
    this._secrets = collectBrokerSecrets(undefined, process.env, process.env.ANTHROPIC_AUTH_TOKEN);
  }

  _redact(text) {
    return redactSecretValues(String(text ?? ""), this._secrets);
  }

  _splitText(text) {
    return splitRedactedText(text, this._secrets);
  }

  _emit(message) {
    try {
      this.onEvent(message);
    } catch {}
  }

  _failAnswer(err) {
    const answer = this._answer;
    if (!answer) return;
    this._answer = null;
    clearTimeout(this._timer);
    answer.reject(err);
  }

  _write(message) {
    const stdin = this.proc?.stdin;
    if (!stdin || !this._alive || stdin.destroyed || !stdin.writable) return false;
    try {
      stdin.write(jsonLine(message));
      return true;
    } catch {
      return false;
    }
  }

  _handleLine(line) {
    const trimmed = line.trim();
    if (!trimmed) return;
    let message;
    try {
      message = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (!message || typeof message !== "object") return;
    if (message.type === "control_response") {
      const answer = this._answer;
      if (answer && message.response && message.response.request_id === this._answerId) {
        this._answer = null;
        clearTimeout(this._timer);
        answer.resolve(message);
      }
      return;
    }
    this._emit(message);
  }

  _spawnError(err) {
    if (err.code === "ENOENT") return new ClaudeCodeError("missing");
    return new ClaudeCodeError("failed", this._redact(err.message));
  }

  _finish(code, signal, error) {
    if (this._ended) return;
    this._ended = true;
    const unasked = !this._closing && this.hello !== null;
    this._failAnswer(error);
    const report = () => {
      if (!unasked) return;
      try {
        this.onExit({ code, signal, error });
      } catch {}
    };
    this.close().then(report, report);
  }

  _finishLater(code, signal, error = null) {
    if (this._closing) return;
    clearTimeout(this._exitTimer);
    this._exitTimer = setTimeout(
      () => this._finish(code, signal, error ?? this._endError()),
      EXIT_GRACE_MS,
    );
    this._exitTimer.unref();
  }

  _endError() {
    return new ClaudeCodeError(
      "failed",
      this._redact(this._lastStderr) || "Claude Code stopped before it answered.",
    );
  }

  async _start() {
    if (!fs.statSync(this.cwd, { throwIfNoEntry: false })?.isDirectory()) {
      throw new ClaudeCodeError("failed", this._redact(`The folder of the worker does not exist: ${this.cwd}`));
    }
    this._mcpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ignis-claude-mcp-"));
    const mcpFile = path.join(this._mcpDir, "mcp.json");
    fs.writeFileSync(mcpFile, JSON.stringify({ mcpServers: {} }));
    const args = claudeArgs(mcpFile, this.model, this.effort);
    const env = childEnvironment(process.env);
    try {
      const target = resolveSpawnTarget(this.claudeCmd, args, process.env);
      this.proc = spawn(target.command, target.args, {
        cwd: this.cwd,
        env,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        detached: process.platform !== "win32",
        ...target.options,
      });
    } catch (err) {
      throw this._spawnError(err);
    }
    this._alive = true;
    this.proc.on("error", (err) => this._finish(null, null, this._spawnError(err)));
    this.proc.stdin?.on("error", () => {
      this._alive = false;
      if (this._exitTimer) return;
      this._finishLater(
        null,
        null,
        new ClaudeCodeError("failed", "Claude Code could not be written to. Restart the worker."),
      );
    });
    if (this.proc.stderr) {
      this._errRl = readline.createInterface({ input: this.proc.stderr });
      this._errRl.on("line", (line) => {
        this._lastStderr = line.trim() || this._lastStderr;
      });
    }
    if (this.proc.stdout) {
      this._stopStdout = readLines(this.proc.stdout, (line) => this._handleLine(line));
    }
    this.proc.on("exit", (code, signal) => this._finishLater(code, signal));
    this.proc.on("close", (code, signal) => this._finish(code, signal, this._endError()));

    const answer = new Promise((resolve, reject) => {
      this._answer = { resolve, reject };
    });
    this._answerId = String(this._nextId++);
    this._timer = setTimeout(() => {
      this._failAnswer(
        new ClaudeCodeError(
          "failed",
          "Claude Code did not answer in time. Check that it runs, then try again.",
        ),
      );
    }, this.startupTimeoutMs);
    if (
      !this._write({
        type: "control_request",
        request_id: this._answerId,
        request: { subtype: "initialize" },
      })
    ) {
      this._failAnswer(new ClaudeCodeError("failed", "Claude Code could not be started."));
    }
    const response = await answer;
    const result = response.response;
    if (!result || result.subtype !== "success") {
      const detail =
        result && typeof result === "object"
          ? typeof result.error === "string"
            ? result.error
            : typeof result.message === "string"
              ? result.message
              : ""
          : "";
      throw new ClaudeCodeError(
        "failed",
        detail ? this._redact(detail) : "Claude Code refused the handshake.",
      );
    }
    const info = result.response && typeof result.response === "object" ? result.response : {};
    const version = info.claude_code_version;
    if (!parseStableSemver(version) || compareSemver(version, MIN_CLAUDE_VERSION) < 0) {
      throw new ClaudeCodeError("too_old");
    }
    const account = info.account;
    if (!isPlainObject(account) || Object.keys(account).length === 0 || account.tokenSource === "none") {
      throw new ClaudeCodeError("signed_out");
    }
    if (typeof account.email === "string") {
      this._secrets.push({ value: account.email.trim(), ignoreCase: true });
    }
    this._secrets.push(account.organization);
    if (
      account.apiProvider !== "firstParty" ||
      typeof account.subscriptionType !== "string" ||
      !account.subscriptionType
    ) {
      throw new ClaudeCodeError("not_plan");
    }
    if (info.current_permission_mode !== "acceptEdits") throw new ClaudeCodeError("limits");
    this.hello = {
      version,
      plan: account.subscriptionType,
      models: buildModels(info.models),
    };
  }

  send(text) {
    if (!this._alive) throw new ClaudeCodeError("failed", "Claude Code is not running.");
    const written = this._write({
      type: "user",
      message: { role: "user", content: String(text ?? "") },
    });
    if (!written) throw new ClaudeCodeError("failed", "Claude Code is not running.");
  }

  interrupt() {
    if (!this._alive) return;
    const requestId = String(this._nextId++);
    this._write({ type: "control_request", request_id: requestId, request: { subtype: "interrupt" } });
  }

  close() {
    this._closed ??= this._endProcess();
    return this._closed;
  }

  async _endProcess() {
    this._closing = true;
    this._alive = false;
    clearTimeout(this._exitTimer);
    this._failAnswer(new ClaudeCodeError("failed", CLOSED_MESSAGE));
    const proc = this.proc;
    this.proc = null;
    this._stopStdout?.();
    try {
      this._errRl?.close();
    } catch {}
    this._stopStdout = null;
    this._errRl = null;
    if (proc) {
      const treeFirst = process.platform === "win32";
      const stillRuns = proc.exitCode === null && proc.signalCode === null && !proc.killed;
      if (treeFirst && stillRuns) await endChildTree(proc);
      try {
        proc.stdin?.end();
      } catch {}
      if (!treeFirst && stillRuns) await endChildTree(proc);
      if (stillRuns) await waitForExit(proc);
    }
    removeDir(this._mcpDir);
    this._mcpDir = null;
  }
}

export async function openClaudeCode({
  cwd,
  model = null,
  effort = null,
  claudeCmd = null,
  onEvent = () => {},
  onExit = () => {},
  startupTimeoutMs = 30_000,
  signal = null,
} = {}) {
  if (signal?.aborted) throw new ClaudeCodeError("failed", CLOSED_MESSAGE);
  const session = new ClaudeCodeSession({
    cwd,
    model,
    effort,
    claudeCmd,
    onEvent,
    onExit,
    startupTimeoutMs,
  });
  const stop = () => void session.close();
  signal?.addEventListener("abort", stop, { once: true });
  try {
    await session._start();
  } catch (err) {
    await session.close();
    throw err instanceof ClaudeCodeError ? err : new ClaudeCodeError("failed", session._redact(err.message));
  } finally {
    signal?.removeEventListener("abort", stop);
  }
  return {
    hello: session.hello,
    send: (text) => session.send(text),
    interrupt: () => session.interrupt(),
    close: () => session.close(),
    redact: (text) => session._redact(text),
    splitText: (text) => session._splitText(text),
    endHeld: (text) => endHeldText(text, session._secrets),
  };
}

export function checkInit(message) {
  const info = message && typeof message === "object" ? message : {};
  const tools = Array.isArray(info.tools) ? info.tools : [];
  const exactTools =
    tools.length === CLAUDE_TOOLS.length &&
    new Set(tools).size === CLAUDE_TOOLS.length &&
    tools.every((tool) => CLAUDE_TOOLS.includes(tool));
  const emptyServers =
    info.mcp_servers !== null &&
    typeof info.mcp_servers === "object" &&
    Object.keys(info.mcp_servers).length === 0;
  const emptyFolders =
    info.additional_directories === undefined ||
    (Array.isArray(info.additional_directories) && info.additional_directories.length === 0);
  if (
    !exactTools ||
    !emptyServers ||
    info.permissionMode !== "acceptEdits" ||
    info.apiKeySource !== "none" ||
    !emptyFolders
  ) {
    throw new ClaudeCodeError("limits");
  }
}

export async function readClaudeStatus({ claudeCmd = null, timeoutMs = 15_000, signal = null } = {}) {
  let cwd = null;
  let session = null;
  try {
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), "ignis-claude-status-"));
    session = await openClaudeCode({ cwd, claudeCmd, startupTimeoutMs: timeoutMs, signal });
    const { version, plan, models } = session.hello;
    return { available: true, reason: null, message: null, version, plan, models };
  } catch (err) {
    return {
      available: false,
      reason: err.reason ?? "failed",
      message: err.message,
      version: null,
      plan: null,
      models: [],
    };
  } finally {
    try {
      await session?.close();
    } catch {}
    removeDir(cwd);
  }
}
