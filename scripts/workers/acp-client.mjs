import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { isPlainObject } from "../lib/common.mjs";
import { jsonLine, readLines } from "../lib/json-lines.mjs";
import "../lib/program-lookup.mjs";
import {
  buildWorkerChildEnv,
  redactSecretValues,
  validateModelId,
  VALID_PERMISSION_MODES,
} from "./constants.mjs";
import { BROKER_VERSION } from "../broker/config.mjs";
import { endChildTree, resolvePlatformCommand } from "../broker/adapters.mjs";
import { detectCli } from "../broker/onboarding.mjs";

const ACP_PROTOCOL_VERSION = 1;
const STDERR_RING_LIMIT = 200;
export const EXIT_GRACE_MS = 2000;
const CLOSE_WAIT_MS = 1000;
const READ_KINDS = new Set(["read", "search"]);
const WRITE_KINDS = new Set(["edit", "write", "delete", "move"]);
const EXECUTE_KINDS = new Set(["execute", "bash", "shell", "terminal"]);
const NETWORK_KINDS = new Set(["fetch", "network", "web", "http"]);
const SETUP_UPDATES = new Set([
  "config_option_update",
  "current_mode_update",
  "available_commands_update",
  "session_info_update",
]);
const PATH_INPUT_KEYS = new Set([
  "path",
  "paths",
  "filepath",
  "targetpath",
  "destination",
  "dest",
  "oldpath",
  "newpath",
  "absolutepath",
  "targetfile",
  "directorypath",
  "searchpath",
  "searchdirectory",
  "directory",
  "uri",
]);

const MAX_CONTENT_DEPTH = 100;

export function extractText(content, depth = 0) {
  if (typeof content === "string") return content;
  if (!content || typeof content !== "object" || depth >= MAX_CONTENT_DEPTH) return "";
  if (Array.isArray(content)) {
    return content.map((item) => extractText(item, depth + 1)).join("");
  }
  if (typeof content.text === "string") return content.text;
  if (content.content !== undefined) return extractText(content.content, depth + 1);
  return "";
}

function toCount(value) {
  return typeof value === "object" ? 0 : Number(value) || 0;
}

function normalizeUsage(raw) {
  if (!raw || typeof raw !== "object") return null;
  const inputTokens = toCount(raw.inputTokens ?? raw.input_tokens);
  const outputTokens = toCount(raw.outputTokens ?? raw.output_tokens);
  const cachedReadTokens = toCount(raw.cachedReadTokens ?? raw.cached_read_tokens);
  const totalTokens = toCount(raw.totalTokens ?? raw.total_tokens ?? inputTokens + outputTokens);
  return {
    inputTokens,
    outputTokens,
    cachedReadTokens,
    totalTokens,
  };
}

function hasAvailableMode(modes, modeId) {
  const list = modes?.availableModes;
  if (!Array.isArray(list)) return false;
  return list.some(
    (entry) => entry === modeId || (entry && typeof entry === "object" && entry.id === modeId),
  );
}

function resolveCanonicalPath(targetPath) {
  let current = path.resolve(targetPath);
  const missing = [];
  while (!fs.existsSync(current)) {
    try {
      if (fs.lstatSync(current).isSymbolicLink()) return null;
    } catch {
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    missing.push(path.basename(current));
    current = parent;
  }
  try {
    const realBase = fs.existsSync(current) ? fs.realpathSync.native(current) : current;
    return missing.length > 0 ? path.join(realBase, ...missing.reverse()) : realBase;
  } catch {
    return null;
  }
}

function climbsInUrl(url) {
  return process.platform !== "win32" && /[:\\/](\.|%2e){2}([\\/?#]|$)/i.test(url);
}

function toFileSystemPath(targetPath) {
  if (targetPath.startsWith("~")) return null;
  if (/^file:/i.test(targetPath)) {
    if (climbsInUrl(targetPath)) return null;
    try {
      return fileURLToPath(targetPath);
    } catch {
      return null;
    }
  }
  if (/^[a-z][a-z0-9+.-]+:\/\//i.test(targetPath)) return null;
  if (process.platform === "win32" && /^[\\/][a-z]:[\\/]/i.test(targetPath)) return targetPath.slice(1);
  return targetPath;
}

function shareRoot(value) {
  const resolved = path.resolve(value);
  const longRoot = /^\\\\[?.]\\UNC(\\[^\\]*){0,2}/i.exec(resolved)?.[0];
  return (longRoot ?? path.parse(resolved).root).toLowerCase();
}

function isOnAnotherShare(ownPaths, resolvedTarget) {
  if (process.platform !== "win32" || !resolvedTarget.startsWith("\\\\")) return false;
  return !ownPaths.some((own) => shareRoot(own) === shareRoot(resolvedTarget));
}

function isSpelledDifferently(resolvedTarget) {
  return process.platform === "win32" && resolvedTarget.split(path.sep).some((part) => /[. ]$/.test(part));
}

function climbsFromLink(base, targetPath) {
  if (process.platform === "win32") return false;
  const parts = targetPath.split("/");
  return parts.some((part, i) => {
    if (part !== "..") return false;
    try {
      return fs.lstatSync(path.resolve(base, parts.slice(0, i).join("/"))).isSymbolicLink();
    } catch (err) {
      return err.code !== "ENOENT" && err.code !== "ENOTDIR";
    }
  });
}

function isPathInsideCwd(cwd, targetPath) {
  if (typeof cwd !== "string" || !cwd.trim()) return false;
  if (typeof targetPath !== "string" || !targetPath || targetPath !== targetPath.trim()) return false;
  if (/[\0-\x1f]/.test(targetPath)) return false;
  const fsPath = toFileSystemPath(targetPath);
  if (!fsPath) return false;
  const canonicalCwd = resolveCanonicalPath(cwd);
  if (!canonicalCwd) return false;
  const ownPaths = [canonicalCwd, cwd];
  const resolvedTargets = [...new Set(ownPaths.map((base) => path.resolve(base, fsPath)))];
  if (resolvedTargets.some((target) => isOnAnotherShare(ownPaths, target))) return false;
  if (isSpelledDifferently(resolvedTargets[0]) || climbsFromLink(canonicalCwd, fsPath)) return false;
  const cwdPrefix = canonicalCwd.endsWith(path.sep) ? canonicalCwd : canonicalCwd + path.sep;
  return resolvedTargets.every((target) => {
    const canonicalTarget = resolveCanonicalPath(target);
    return canonicalTarget !== null && (canonicalTarget === canonicalCwd || canonicalTarget.startsWith(cwdPrefix));
  });
}

function collectPermissionPaths(params) {
  const paths = [];
  const pushStrings = (val) => {
    for (const item of Array.isArray(val) ? val : [val]) {
      if (typeof item === "string" && item.trim()) paths.push(item);
    }
  };
  const scanInput = (obj) => {
    if (!obj || typeof obj !== "object") return;
    for (const [key, val] of Object.entries(obj)) {
      if (PATH_INPUT_KEYS.has(key.toLowerCase().replace(/[_-]/g, ""))) pushStrings(val);
    }
  };
  const scanLocations = (locs) => {
    if (!Array.isArray(locs)) return;
    for (const loc of locs) {
      if (typeof loc === "string") pushStrings(loc);
      else scanInput(loc);
    }
  };

  scanLocations(params?.toolCall?.locations);
  scanLocations(params?.toolCall?.content);
  scanLocations(params?.locations);
  scanInput(params?.toolCall?.rawInput);
  scanInput(params?.toolCall?.args);
  scanInput(params);
  return paths;
}

function asksToLeaveSandbox(params) {
  return [params?.toolCall?.rawInput, params?.toolCall?.args].some(
    (input) =>
      isPlainObject(input) &&
      Object.entries(input).some(
        ([key, value]) => key.toLowerCase().replace(/[_-]/g, "") === "bypasssandbox" && value !== false,
      ),
  );
}

function evaluatePermissionDecision({ permissionMode, sandbox, cwd, params }) {
  const requestedKind = params?.toolCall?.kind ?? params?.kind;
  const rawKind = typeof requestedKind === "string" ? requestedKind.trim().toLowerCase() : "";

  if (permissionMode === "full") {
    return { allow: true, kind: rawKind || "any", reason: "full permission mode" };
  }

  if (rawKind === "think") {
    return { allow: true, kind: rawKind, reason: "think permission allowed" };
  }

  if (READ_KINDS.has(rawKind)) {
    const targetPaths = collectPermissionPaths(params);
    if (rawKind === "read" && targetPaths.length === 0) {
      return { allow: false, kind: rawKind, reason: "read target path missing" };
    }
    const allInside = targetPaths.every((target) => isPathInsideCwd(cwd, target));
    return {
      allow: allInside,
      kind: rawKind,
      reason: allInside ? `workspace-scoped ${rawKind} allowed` : `out-of-workspace ${rawKind} denied`,
    };
  }

  if (WRITE_KINDS.has(rawKind)) {
    const targetPaths = collectPermissionPaths(params);
    if (targetPaths.length === 0) {
      return { allow: false, kind: rawKind, reason: "write target path missing" };
    }
    const allInside = targetPaths.every((target) => isPathInsideCwd(cwd, target));
    return {
      allow: allInside,
      kind: rawKind,
      reason: allInside ? "workspace-scoped write allowed" : "out-of-workspace write denied",
    };
  }

  if (EXECUTE_KINDS.has(rawKind)) {
    if (sandbox && asksToLeaveSandbox(params)) {
      return { allow: false, kind: rawKind, reason: "execute outside the sandbox denied" };
    }
    return {
      allow: Boolean(sandbox),
      kind: rawKind,
      reason: sandbox ? "sandboxed execute allowed" : "unsandboxed execute denied",
    };
  }

  if (NETWORK_KINDS.has(rawKind)) {
    return { allow: false, kind: rawKind, reason: "network/fetch denied" };
  }

  return { allow: false, kind: rawKind || "unknown", reason: "unsupported permission kind denied" };
}

function selectPermissionOption(options, allow) {
  const list = Array.isArray(options) ? options : [];
  const findId = (kind) =>
    list.find((opt) => opt?.kind === kind && typeof opt.optionId === "string")?.optionId ?? null;
  const approvalId = allow ? findId("allow_once") : null;
  const optionId = approvalId ?? findId("reject_once") ?? findId("reject_always");
  return {
    allowed: approvalId !== null,
    optionId,
    outcome: optionId === null ? { outcome: "cancelled" } : { outcome: "selected", optionId },
  };
}

function describeRefusedTurn({ kind, target, reason }) {
  const subject = target ? `${kind} "${target}"` : kind;
  return `The turn ended because a permission was refused: ${subject} (${reason}).`;
}

function buildCliArgs(permissionMode, sandbox) {
  if (permissionMode === "full") {
    return ["acp", "--dangerously-skip-permissions", "--disable-telemetry"];
  }
  return ["acp", ...(sandbox ? ["--sandbox"] : []), "--disable-telemetry"];
}

export function resolveSpawnTarget(rawCmd, cliArgs, env) {
  if (/\.(mjs|cjs|js)$/i.test(rawCmd)) {
    return {
      command: process.execPath,
      args: [rawCmd, ...cliArgs],
      options: { shell: false },
    };
  }

  const hasPathSep = rawCmd.includes("/") || rawCmd.includes("\\");
  let resolvedCmd = rawCmd;
  if (!hasPathSep) {
    const detected = detectCli(rawCmd);
    if (!detected.available) {
      const err = new Error(`CLI binary not found: ${rawCmd}`);
      err.code = "ENOENT";
      throw err;
    }
    resolvedCmd = detected.path || rawCmd;
  }

  return resolvePlatformCommand(resolvedCmd, cliArgs, env);
}

export async function waitForExit(proc) {
  if (!proc.pid || proc.exitCode !== null || proc.signalCode !== null) return;
  await new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      proc.off("exit", finish);
      resolve();
    };
    const timer = setTimeout(finish, CLOSE_WAIT_MS);
    proc.once("exit", finish);
  });
}

export class AcpWorkerClient {
  constructor({
    workerId,
    cwd,
    model,
    gatewayUrl,
    gatewayToken,
    permissionMode = "accept-edits",
    sandbox = true,
    agyCmd = null,
    startupTimeoutMs = 30_000,
    onEvent = () => {},
    onExit = () => {},
  } = {}) {
    validateModelId(model);
    if (typeof permissionMode !== "string" || !VALID_PERMISSION_MODES.has(permissionMode)) {
      throw new Error(`Invalid permission mode: ${String(permissionMode)}`);
    }

    this.workerId = typeof workerId === "string" && workerId.trim() ? workerId.trim() : "worker";
    this.cwd = path.resolve(cwd || process.cwd());
    this.model = model;
    this.gatewayUrl = gatewayUrl;
    this.gatewayToken = gatewayToken;
    this.permissionMode = permissionMode;
    this.sandbox = permissionMode === "sandbox" || Boolean(sandbox);
    this.agyCmd = typeof agyCmd === "string" && agyCmd.trim() ? agyCmd.trim() : null;
    this.startupTimeoutMs =
      typeof startupTimeoutMs === "number" && Number.isFinite(startupTimeoutMs) && startupTimeoutMs > 0
        ? startupTimeoutMs
        : 30_000;
    this.onEvent = typeof onEvent === "function" ? onEvent : () => {};
    this.onExit = typeof onExit === "function" ? onExit : () => {};

    this.sessionId = null;
    this.proc = null;
    this._stopStdout = null;
    this._errRl = null;
    this._nextId = 1;
    this._seq = 0;
    this._pending = new Map();
    this._stderrRing = [];
    this._alive = false;
    this._started = false;
    this._closing = false;
    this._closed = null;
    this._exitNotified = false;
    this._exitTimer = null;
    this._activePrompt = null;
    this._secrets = typeof gatewayToken === "string" && gatewayToken ? [gatewayToken] : [];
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

  _notifyExit(info) {
    if (this._exitNotified) return;
    this._exitNotified = true;
    try {
      this.onExit(info);
    } catch {}
  }

  _failAll(err) {
    this._alive = false;
    for (const [, entry] of this._pending) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(err);
    }
    this._pending.clear();
  }

  _write(message, callback) {
    const stdin = this.proc?.stdin;
    if (!stdin || !this._alive || stdin.destroyed || !stdin.writable) {
      callback?.(new Error("ACP worker stdin is not writable"));
      return;
    }
    try {
      stdin.write(jsonLine(message), callback);
    } catch (err) {
      callback?.(err);
    }
  }

  _notify(method, params) {
    this._write({ jsonrpc: "2.0", method, params });
  }

  _request(method, params, timeoutMs = null) {
    return new Promise((resolve, reject) => {
      if (!this._alive || !this.proc?.stdin) {
        reject(new Error("ACP worker process is not alive"));
        return;
      }
      const id = this._nextId++;
      const timer =
        typeof timeoutMs === "number" && timeoutMs > 0
          ? setTimeout(() => {
              if (this._pending.delete(id)) {
                reject(new Error(`ACP request "${method}" timed out after ${timeoutMs}ms`));
              }
            }, timeoutMs)
          : null;

      this._pending.set(id, { resolve, reject, timer });
      this._write({ jsonrpc: "2.0", id, method, params }, (err) => {
        if (err && this._pending.delete(id)) {
          if (timer) clearTimeout(timer);
          reject(new Error(this._redact(`ACP stdin write error: ${err.message}`)));
        }
      });
    });
  }

  _handleSessionUpdate(params) {
    const update = params?.update && typeof params.update === "object" ? params.update : params || {};
    const kind = update.sessionUpdate ?? update.type;
    if (SETUP_UPDATES.has(kind)) return;

    if (kind === "agent_thought_chunk") {
      this._emit("thought", { text: extractText(update.content ?? update) });
      return;
    }

    if (kind === "agent_message_chunk") {
      const text = extractText(update.content ?? update);
      if (this._activePrompt) {
        this._activePrompt.text += text;
      }
      this._emit("message", { text });
      return;
    }

    if (kind === "tool_call") {
      this._emit("tool_call", {
        toolCallId: update.toolCallId ?? null,
        title: update.title ?? "",
        kind: update.kind ?? null,
        status: update.status ?? "pending",
        locations: Array.isArray(update.locations) ? update.locations : [],
        rawInput: update.rawInput ?? null,
      });
      return;
    }

    if (kind === "tool_call_update") {
      this._emit("tool_update", {
        toolCallId: update.toolCallId ?? null,
        title: update.title ?? null,
        kind: update.kind ?? null,
        status: update.status ?? null,
        content: update.content ?? null,
        locations: update.locations ?? null,
        rawOutput: update.rawOutput ?? null,
      });
      return;
    }

    if (kind === "usage_update" || kind === "usage" || update.usage) {
      const usage = normalizeUsage(update._meta?.antigravity?.turnUsage) ?? normalizeUsage(update.usage);
      if (!usage) return;
      if (this._activePrompt) {
        this._activePrompt.usage = usage;
      }
      this._emit("usage", usage);
      return;
    }

    if (kind === "error") {
      this._emit("error", {
        message: this._redact(extractText(update.message) || extractText(update.content) || "ACP error"),
      });
      return;
    }

    this._emit("info", update);
  }

  _handleServerRequest(msg) {
    if (msg.method === "session/request_permission") {
      const decision = evaluatePermissionDecision({
        permissionMode: this.permissionMode,
        sandbox: this.sandbox,
        cwd: this.cwd,
        params: msg.params,
      });
      const selection = selectPermissionOption(msg.params?.options, decision.allow);
      const reason =
        decision.allow && !selection.allowed
          ? "no one-time approval option offered"
          : decision.reason;
      if (!selection.allowed && this._activePrompt) {
        const title = msg.params?.toolCall?.title;
        this._activePrompt.refusal = {
          kind: decision.kind,
          target: collectPermissionPaths(msg.params)[0] ?? (typeof title === "string" ? title.trim() : ""),
          reason,
        };
      }
      this._emit("info", {
        event: "permission",
        decision: selection.allowed ? "allow" : "deny",
        kind: decision.kind,
        reason,
        optionId: selection.optionId,
      });
      this._write({ jsonrpc: "2.0", id: msg.id, result: { outcome: selection.outcome } });
      return;
    }

    this._write({
      jsonrpc: "2.0",
      id: msg.id,
      error: { code: -32601, message: `Method not found: ${extractText(msg.method)}` },
    });
  }

  _handleStdoutLine(line) {
    if (this._exitNotified) return;
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object") return;

    if ("method" in msg) {
      if (msg.id !== undefined && msg.id !== null) {
        this._handleServerRequest(msg);
      } else if (msg.method === "session/update") {
        this._handleSessionUpdate(msg.params);
      }
      return;
    }

    if (this._pending.has(msg.id)) {
      const entry = this._pending.get(msg.id);
      this._pending.delete(msg.id);
      if (entry.timer) clearTimeout(entry.timer);
      if (msg.error) {
        entry.reject(new Error(this._redact(extractText(msg.error.message) || "ACP JSON-RPC error")));
      } else {
        entry.resolve(msg.result ?? null);
      }
    }
  }

  async start() {
    if (this._started) {
      throw new Error("ACP worker client has already been started");
    }
    this._started = true;
    this._closing = false;
    this._closed = null;
    this._exitNotified = false;

    const rawCmd = this.agyCmd || (process.env.IGNIS_AGY_CMD || "").trim() || "agy";
    const cliArgs = buildCliArgs(this.permissionMode, this.sandbox);
    const childEnv = buildWorkerChildEnv({
      baseEnv: process.env,
      gatewayUrl: this.gatewayUrl,
      gatewayToken: this.gatewayToken,
    });
    const spawnTarget = resolveSpawnTarget(rawCmd, cliArgs, process.env);

    this.proc = spawn(spawnTarget.command, spawnTarget.args, {
      cwd: this.cwd,
      env: childEnv,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      detached: process.platform !== "win32",
      ...spawnTarget.options,
    });
    this._alive = true;

    this.proc.on("error", (err) => {
      const safeErr = new Error(this._redact(`ACP spawn error: ${err.message}`));
      this._failAll(safeErr);
      this._notifyExit({ code: null, signal: null, error: safeErr });
    });

    this.proc.stdin?.on("error", (err) => {
      if (this._closing) return;
      const safeErr = new Error(this._redact(`ACP stdin error: ${err.message}`));
      this._failAll(safeErr);
    });

    if (this.proc.stderr) {
      this._errRl = readline.createInterface({ input: this.proc.stderr });
      this._errRl.on("line", (line) => {
        this._stderrRing.push(this._redact(line));
        if (this._stderrRing.length > STDERR_RING_LIMIT) {
          this._stderrRing.shift();
        }
      });
    }

    if (this.proc.stdout) {
      this._stopStdout = readLines(this.proc.stdout, (line) => this._handleStdoutLine(line));
    }

    const onEnded = (code, signal) => {
      clearTimeout(this._exitTimer);
      const tail = this._stderrRing.slice(-5).join(" | ");
      const baseMsg = `ACP worker exited (code=${code}, signal=${signal})`;
      const fullMsg = tail ? `${baseMsg}; stderr: ${tail}` : baseMsg;
      const exitErr = new Error(this._redact(fullMsg));
      this._failAll(exitErr);
      this._notifyExit({ code, signal, error: this._closing ? null : exitErr });
    };
    this.proc.on("exit", (code, signal) => {
      if (this._closing) return;
      this._exitTimer = setTimeout(onEnded, EXIT_GRACE_MS, code, signal);
      this._exitTimer.unref();
    });
    this.proc.on("close", onEnded);

    try {
      await this._request(
        "initialize",
        {
          protocolVersion: ACP_PROTOCOL_VERSION,
          clientCapabilities: {},
          clientInfo: { name: "ignis-swarm", version: BROKER_VERSION },
        },
        this.startupTimeoutMs,
      );

      const sessionRes = await this._request(
        "session/new",
        {
          cwd: this.cwd,
          mcpServers: [],
        },
        this.startupTimeoutMs,
      );

      if (!sessionRes || typeof sessionRes.sessionId !== "string" || !sessionRes.sessionId) {
        throw new Error("ACP session/new returned no sessionId");
      }
      this.sessionId = sessionRes.sessionId;

      await this._request(
        "session/set_model",
        {
          sessionId: this.sessionId,
          modelId: this.model,
        },
        this.startupTimeoutMs,
      );

      if (
        this.permissionMode === "accept-edits" &&
        hasAvailableMode(sessionRes.modes, "accept-edits")
      ) {
        try {
          await this._request(
            "session/set_mode",
            {
              sessionId: this.sessionId,
              modeId: "accept-edits",
            },
            this.startupTimeoutMs,
          );
        } catch (err) {
          if (!this._alive) throw err;
          this._emit("info", {
            event: "set_mode_rejected",
            modeId: "accept-edits",
            message: this._redact(err.message),
          });
        }
      }
    } catch (err) {
      await this.close();
      throw new Error(this._redact(err.message));
    }
  }

  async prompt(text) {
    if (!this._alive || !this.sessionId) {
      throw new Error("ACP worker client is not started");
    }
    if (this._activePrompt) {
      throw new Error("ACP prompt already in flight");
    }

    const state = { text: "", usage: null, refusal: null };
    this._activePrompt = state;
    try {
      const res = await this._request("session/prompt", {
        sessionId: this.sessionId,
        prompt: [{ type: "text", text: String(text ?? "") }],
      });
      const stopReason = typeof res?.stopReason === "string" ? res.stopReason : "end_turn";
      const usage = normalizeUsage(res?.usage) ?? state.usage ?? null;
      const finalText = state.text || extractText(res?.content ?? res?.text ?? "");
      if (state.refusal && stopReason !== "cancelled" && !finalText.trim()) {
        return { stopReason, usage, text: this._redact(describeRefusedTurn(state.refusal)) };
      }
      return { stopReason, usage, text: finalText };
    } finally {
      if (this._activePrompt === state) {
        this._activePrompt = null;
      }
    }
  }

  async cancel() {
    if (!this._alive || !this.sessionId) return;
    this._notify("session/cancel", { sessionId: this.sessionId });
  }

  close() {
    this._closed ??= this._endProcess();
    return this._closed;
  }

  async _endProcess() {
    this._closing = true;
    clearTimeout(this._exitTimer);
    this._failAll(new Error("ACP worker client closed"));

    const proc = this.proc;
    this.proc = null;

    this._stopStdout?.();
    try {
      this._errRl?.close();
    } catch {}
    this._stopStdout = null;
    this._errRl = null;

    const treeFirst = process.platform === "win32";
    const stillRuns = proc?.exitCode === null && !proc.killed;
    if (treeFirst && stillRuns) await endChildTree(proc);
    try {
      proc?.stdin?.end();
    } catch {}
    if (!treeFirst && stillRuns) await endChildTree(proc);
    if (stillRuns) await waitForExit(proc);
  }
}
