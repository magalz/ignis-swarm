import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { jsonLine, readLines } from "../lib/json-lines.mjs";
import { entryFolder, splitSearchPath } from "../lib/program-lookup.mjs";
import { BROKER_VERSION, safeUrl } from "./config.mjs";

const PROTOCOL_VERSION = "2025-06-18";
const STDERR_RING_LIMIT = 200;
const DEFAULT_WIN_EXTS = [".exe", ".com", ".cmd", ".bat"];

function isFile(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function mergeEnv(base, own) {
  if (process.platform !== "win32") return { ...base, ...own };
  const byName = new Map();
  for (const entry of [...Object.entries(base), ...Object.entries(own)]) byName.set(entry[0].toUpperCase(), entry);
  return Object.fromEntries(byName.values());
}

function windowsEnvValue(env, name) {
  return env?.[name] ?? Object.entries(env ?? {}).find(([key]) => key.toUpperCase() === name)?.[1];
}

function getWindowsPathExts(env) {
  const raw = windowsEnvValue(env, "PATHEXT") || "";
  const parsed = raw
    .split(";")
    .map((ext) => ext.trim().toLowerCase())
    .filter((ext) => ext.startsWith(".") && ext.length > 1);
  if (parsed.length === 0) return DEFAULT_WIN_EXTS;
  const seen = new Set(parsed);
  for (const fallback of DEFAULT_WIN_EXTS) {
    if (!seen.has(fallback)) parsed.push(fallback);
  }
  return parsed;
}

export function resolveWindowsExecutable(command, env = process.env) {
  if (!command || typeof command !== "string") return command;
  const exts = getWindowsPathExts(env);
  const hasSep = command.includes("\\") || command.includes("/");
  const hasExt = path.extname(command).length > 0;

  if (hasSep) {
    if (hasExt && isFile(command)) return command;
    for (const ext of exts) {
      const candidate = `${command}${ext}`;
      if (isFile(candidate)) return candidate;
    }
    if (isFile(command)) return command;
    return command;
  }

  const pathVar = windowsEnvValue(env, "PATH") || "";
  const dirs = splitSearchPath(pathVar).map(entryFolder).filter(Boolean);

  for (const dir of dirs) {
    if (hasExt) {
      const direct = path.join(dir, command);
      if (isFile(direct)) return direct;
    }
    for (const ext of exts) {
      const candidate = path.join(dir, `${command}${ext}`);
      if (isFile(candidate)) return candidate;
    }
  }

  return command;
}

function isProgram(filePath) {
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return isFile(filePath);
  } catch {
    return false;
  }
}

function findPosixProgram(cmd) {
  if (cmd.includes("/")) return isProgram(cmd) ? cmd : null;
  const dirs = splitSearchPath(process.env.PATH ?? "").filter((dir) => path.isAbsolute(dir));
  return dirs.map((dir) => path.join(dir, cmd)).find(isProgram) ?? null;
}

export function detectCli(cmd) {
  if (process.platform !== "win32") {
    const found = findPosixProgram(cmd);
    return { available: found !== null, path: found };
  }
  const resolved = resolveWindowsExecutable(cmd, process.env);
  const ext = path.extname(resolved).toLowerCase();
  if (getWindowsPathExts(process.env).includes(ext) && path.basename(resolved) !== resolved && isFile(resolved)) {
    return { available: true, path: resolved };
  }
  return { available: false, path: null };
}

const CMD_ARG_NEEDS_QUOTES = /[\s&|<>^()%!,;]/;
const CMD_PATH_NEEDS_QUOTES = /[\s&|<>^()%!,;=]/;

function quoteWindowsCmdArg(arg, needsQuotes = CMD_ARG_NEEDS_QUOTES) {
  const s = String(arg);
  if (s.length === 0) return '""';
  if (!needsQuotes.test(s)) return s;
  return `"${s.replace(/\\+$/, "$&$&").replaceAll("%", "%%cd:~,%")}"`;
}

export function unwrapNodeCmdShim(cmdPath) {
  if (!cmdPath || !isFile(cmdPath)) return null;
  let content;
  try {
    const stat = fs.statSync(cmdPath);
    if (stat.size > 65_536) return null;
    content = fs.readFileSync(cmdPath, "utf8");
  } catch {
    return null;
  }
  const cmdDir = path.dirname(cmdPath);
  const patterns = [
    /"%_prog%"\s+"(?:%dp0%|%~dp0)[\\/]?([^"\r\n]+\.(?:js|mjs|cjs))"\s+%\*/i,
    /(?:^|\r?\n)\s*@?(?:"[^"\r\n]*[\\/]node(?:\.exe)?"|node(?:\.exe)?)\s+(?:"([^"\r\n]+\.(?:js|mjs|cjs))"|([^\s"\r\n]+\.(?:js|mjs|cjs)))\s+%\*/i,
  ];
  for (const re of patterns) {
    const match = content.match(re);
    if (!match) continue;
    let target = (match[1] || match[2] || "").trim();
    if (!target) continue;
    target = target.replace(/^(?:%dp0%|%~dp0)[\\/]?/i, "");
    const resolved = path.isAbsolute(target) ? target : path.resolve(cmdDir, target);
    if (isFile(resolved)) return resolved;
  }
  return null;
}

export function resolvePlatformCommand(command, args = [], env = process.env) {
  const safeArgs = Array.isArray(args) ? args.map(String) : [];
  if (process.platform !== "win32") {
    return { command, args: safeArgs, options: {} };
  }

  const resolved = resolveWindowsExecutable(command, env);
  if (/\.(cmd|bat)$/i.test(resolved)) {
    const unwrapped = path.basename(resolved) === resolved ? null : unwrapNodeCmdShim(resolved);
    if (unwrapped) {
      return {
        command: process.execPath,
        args: [unwrapped, ...safeArgs],
        options: { shell: false },
      };
    }
    if (/[\r\n\0]/.test(resolved) || resolved.includes('"')) {
      throw new BrokerError("protocol", "unsafe character in Windows batch command");
    }
    for (const arg of safeArgs) {
      if (/[\r\n\0]/.test(arg)) {
        throw new BrokerError("protocol", "control characters are not allowed in Windows batch arguments");
      }
      if (arg.includes('"')) {
        throw new BrokerError("protocol", "double quotes are not allowed in Windows batch arguments");
      }
    }
    const comspec = windowsEnvValue(env, "COMSPEC") || "cmd.exe";
    const cmdLine = `"${[quoteWindowsCmdArg(resolved, CMD_PATH_NEEDS_QUOTES), ...safeArgs.map((arg) => quoteWindowsCmdArg(arg))].join(" ")}"`;
    return {
      command: comspec,
      args: ["/d", "/e:on", "/v:off", "/s", "/c", cmdLine],
      options: { shell: false, windowsVerbatimArguments: true },
    };
  }

  return {
    command: resolved,
    args: safeArgs,
    options: { shell: false },
  };
}

export class BrokerError extends Error {
  constructor(kind, message, neverRan = false) {
    super(message);
    this.kind = kind;
    this.neverRan = neverRan;
  }

  isRetryable() {
    return this.kind === "transport" || this.kind === "timeout";
  }

  isFailoverEligible() {
    return (
      this.kind === "config" ||
      this.kind === "transport" ||
      this.kind === "startup" ||
      this.kind === "timeout"
    );
  }
}

export const NOT_REPEATED = "; the server may have run the tool, so the call was not repeated";
const NOT_CONNECTED_CODES = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "UND_ERR_CONNECT_TIMEOUT"]);
const KILL_GRACE_MS = 1500;
const KILL_TIMEOUT_MS = 4000;
const STDIN_CLOSE_GRACE_MS = 1500;
const TASKKILL_NO_PROCESS = 128;

function signalTree(pid, signal) {
  try {
    process.kill(-pid, signal);
    return true;
  } catch {}
  try {
    process.kill(pid, signal);
    return true;
  } catch (err) {
    if (err?.code === "EPERM") return null;
    return false;
  }
}

export function killProcessTree(pid) {
  if (!pid) return Promise.resolve(true);
  if (process.platform === "win32") {
    return new Promise((resolve) => {
      try {
        const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
          stdio: "ignore",
          windowsHide: true,
          timeout: KILL_TIMEOUT_MS,
        });
        killer.on("error", () => resolve(false));
        killer.on("exit", (code) => resolve(code === 0 || code === TASKKILL_NO_PROCESS));
      } catch {
        resolve(false);
      }
    });
  }
  const signalled = signalTree(pid, "SIGTERM");
  if (!signalled) return Promise.resolve(signalled === false);
  return new Promise((resolve) => {
    const deadline = Date.now() + KILL_GRACE_MS;
    const poll = setInterval(() => {
      const running = signalTree(pid, 0);
      if (!running) {
        clearInterval(poll);
        resolve(running === false);
      } else if (Date.now() >= deadline) {
        clearInterval(poll);
        resolve(signalTree(pid, "SIGKILL") !== null);
      }
    }, 50);
  });
}

export async function endChildTree(child, { graceMs = 0 } = {}) {
  if (!child?.pid) return;
  if (process.platform === "win32") {
    const hasExited = () => child.exitCode !== null || child.signalCode !== null;
    if (!hasExited()) {
      await new Promise((resolve) => {
        const timer = setTimeout(() => setImmediate(resolve), graceMs);
        child.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    if (hasExited()) return;
  }
  await killProcessTree(child.pid);
}

const MIN_SECRET_LENGTH = 4;

export function secretCandidates(config) {
  const found = [];
  const add = (v) => {
    if (typeof v === "string" && v.length >= MIN_SECRET_LENGTH) found.push(v);
  };
  for (const v of config?.secretValues || []) add(v);
  for (const v of Object.values(config?.env || {})) add(v);
  for (const v of Object.values(config?.headers || {})) {
    add(v);
    const m = /^\s*\S+\s+(\S.*)$/.exec(String(v));
    if (m) add(m[1].trim());
  }
  if (typeof config?.url === "string") {
    try {
      const u = new URL(config.url);
      for (const [, v] of u.searchParams) add(v);
      const pairs = u.search.slice(1).split("&").filter((pair) => pair.includes("="));
      for (const v of [u.username, u.password, ...pairs.map((pair) => pair.slice(pair.indexOf("=") + 1))]) {
        add(v);
        try {
          add(decodeURIComponent(v));
        } catch {}
      }
    } catch {}
  }
  return [...new Set(found)].sort((a, b) => b.length - a.length);
}

export function redactSecrets(text, config) {
  let out = String(text ?? "");
  for (const secret of secretCandidates(config)) out = out.split(secret).join("***");
  return out;
}

class McpAdapterBase {
  _err(kind, message, neverRan) {
    return new BrokerError(kind, redactSecrets(message, this.redactConfig), neverRan);
  }

  async listTools() {
    const res = await this._request("tools/list", {}, this.requestTimeoutMs);
    const tools = Array.isArray(res?.tools) ? res.tools : [];
    return tools
      .filter((t) => t && typeof t.name === "string")
      .map((t) => ({
        name: t.name,
        description: typeof t.description === "string" ? t.description : "",
        inputSchema: t.inputSchema || { type: "object", properties: {} },
        ...(t.annotations ? { annotations: t.annotations } : {}),
      }));
  }

  async callTool(tool, args) {
    const res = await this._request(
      "tools/call",
      { name: tool, arguments: args && typeof args === "object" ? args : {} },
      this.requestTimeoutMs
    );
    return {
      content: Array.isArray(res?.content) ? res.content : [],
      isError: Boolean(res?.isError),
    };
  }
}

export class McpStdioAdapter extends McpAdapterBase {
  constructor({ command, args, env, cwd, startupTimeoutMs, requestTimeoutMs, redact }) {
    super();
    this.redactConfig = redact || null;
    this.command = command;
    this.args = args || [];
    this.env = env || {};
    this.cwd = cwd || undefined;
    this.startupTimeoutMs = startupTimeoutMs;
    this.requestTimeoutMs = requestTimeoutMs;
    this.proc = null;
    this.nextId = 1;
    this.pending = new Map();
    this.alive = false;
    this.stderrRing = [];
    this.exitInfo = null;
    this.eofTimer = null;
  }

  static async start(opts) {
    const adapter = new McpStdioAdapter(opts);
    await adapter.connect();
    return adapter;
  }

  async connect(signal) {
    signal?.addEventListener("abort", () => this._failAll(signal.reason));
    const mergedEnv = mergeEnv(process.env, this.env);
    const resolved = resolvePlatformCommand(this.command, this.args, mergedEnv);
    try {
      this.proc = spawn(resolved.command, resolved.args, {
        cwd: this.cwd,
        env: mergedEnv,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        detached: process.platform !== "win32",
        ...resolved.options,
      });
    } catch (err) {
      throw this._err("startup", `failed spawning \`${this.command}\`: ${err.message}`);
    }

    this.alive = true;
    let procClosed = false;
    let stdoutClosed = false;

    const armFallbackTimer = () => {
      if (procClosed || this.pending.size === 0 || this.eofTimer) return;
      this.eofTimer = setTimeout(() => {
        this.eofTimer = null;
        if (procClosed || this.pending.size === 0) return;
        const tail = this.stderrRing.slice(-5).join(" | ");
        if (stdoutClosed) {
          const parts = ["stdio child stdout closed (EOF)"];
          if (this.exitInfo) {
            parts.push(`code=${this.exitInfo.code}, signal=${this.exitInfo.signal}`);
          }
          if (tail) {
            parts.push(`stderr: ${tail}`);
          }
          this._failAll(this._err("transport", parts.join("; ")));
          return;
        }
        const exitCode = this.exitInfo?.code ?? null;
        const exitSignal = this.exitInfo?.signal ?? null;
        const msg = tail
          ? `stdio child exited (code=${exitCode}, signal=${exitSignal}); stderr: ${tail}`
          : `stdio child exited (code=${exitCode}, signal=${exitSignal})`;
        this._failAll(this._err("transport", msg));
      }, 250);
      this.eofTimer.unref?.();
    };

    this.proc.on("error", (err) => {
      this._failAll(this._err("startup", `spawn error for \`${this.command}\`: ${err.message}`));
    });

    this.proc.stdin?.on("error", (err) => {
      this._failAll(this._err("transport", `stdin error: ${err.message}`));
    });

    this.proc.on("exit", (code, signal) => {
      this.exitInfo = { code, signal };
      this.alive = false;
      armFallbackTimer();
    });

    this.proc.on("close", (code, signal) => {
      procClosed = true;
      if (this.eofTimer) {
        clearTimeout(this.eofTimer);
        this.eofTimer = null;
      }
      const exitCode = code ?? this.exitInfo?.code ?? null;
      const exitSignal = signal ?? this.exitInfo?.signal ?? null;
      const tail = this.stderrRing.slice(-5).join(" | ");
      const msg = tail
        ? `stdio child exited (code=${exitCode}, signal=${exitSignal}); stderr: ${tail}`
        : `stdio child exited (code=${exitCode}, signal=${exitSignal})`;
      this._failAll(this._err("transport", msg));
    });

    if (this.proc.stderr) {
      const errRl = readline.createInterface({ input: this.proc.stderr });
      errRl.on("line", (line) => {
        this.stderrRing.push(line);
        if (this.stderrRing.length > STDERR_RING_LIMIT) this.stderrRing.shift();
      });
    }

    if (this.proc.stdout) {
      const receive = (line) => {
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
            this._write(
              msg.method === "ping"
                ? { jsonrpc: "2.0", id: msg.id, result: {} }
                : { jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } }
            );
          }
          return;
        }
        if (typeof msg.id === "number" && this.pending.has(msg.id)) {
          const entry = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          clearTimeout(entry.timer);
          if (msg.error) {
            entry.reject(
              this._err("tool_execution", msg.error.message || "MCP JSON-RPC error")
            );
          } else {
            entry.resolve(msg.result ?? null);
          }
        }
      };
      readLines(this.proc.stdout, receive, () => {
        stdoutClosed = true;
        this.alive = false;
        armFallbackTimer();
      });
    }

    try {
      await this._request(
        "initialize",
        {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: "ignis-broker", version: BROKER_VERSION },
        },
        this.startupTimeoutMs
      );
      this._notify("notifications/initialized", {});
    } catch (err) {
      await this.shutdown();
      throw this._err("startup", `MCP initialize failed: ${err.message}`);
    }
  }

  _failAll(err) {
    this.alive = false;
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    this.pending.clear();
  }

  _write(message, callback) {
    const stdin = this.proc?.stdin;
    if (!stdin || !this.alive || stdin.destroyed || !stdin.writable) {
      callback?.(Object.assign(new Error("stdin is not writable"), { code: "EPIPE" }));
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

  _request(method, params, timeoutMs) {
    return new Promise((resolve, reject) => {
      if (!this.alive || !this.proc?.stdin) {
        reject(this._err("transport", "stdio child is not alive", true));
        return;
      }
      const id = this.nextId++;
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) {
          if (method !== "initialize") {
            this._notify("notifications/cancelled", { requestId: id, reason: "timeout" });
          }
          reject(this._err("timeout", `timeout after ${timeoutMs}ms`));
        }
      }, timeoutMs);

      this.pending.set(id, { resolve, reject, timer });
      this._write({ jsonrpc: "2.0", id, method, params }, (err) => {
        if (err && this.pending.delete(id)) {
          clearTimeout(timer);
          this.alive = false;
          reject(this._err("transport", `stdin write error: ${err.message}`, err.code === "EPIPE"));
        }
      });
    });
  }

  async isAlive() {
    return Boolean(this.alive && this.proc && this.proc.exitCode === null && !this.proc.killed);
  }

  async shutdown({ atOnce = false } = {}) {
    this.alive = false;
    if (this.eofTimer) {
      clearTimeout(this.eofTimer);
      this.eofTimer = null;
    }
    const proc = this.proc;
    const alreadyExited = !proc || proc.exitCode !== null || proc.signalCode !== null;
    const treeFirst = atOnce && process.platform === "win32";
    this.proc = null;
    if (treeFirst && !alreadyExited) await endChildTree(proc);
    try {
      proc?.stdin?.end();
    } catch {}
    if (!treeFirst && !alreadyExited) await endChildTree(proc, { graceMs: STDIN_CLOSE_GRACE_MS });
  }
}

function parseSseJsonRpc(body, expectedId) {
  let dataLines = [];

  const flushEvent = () => {
    if (dataLines.length === 0) return null;
    const payload = dataLines.join("\n").trim();
    dataLines = [];
    if (!payload || payload === "[DONE]") return null;
    try {
      const val = JSON.parse(payload);
      if (val && typeof val === "object" && !("method" in val)) {
        if (val.id === expectedId) return val;
        if (val.error && (val.id === null || val.id === undefined)) return val;
      }
    } catch {}
    return null;
  };

  for (const line of body.split(/\r?\n/)) {
    if (line.trim() === "") {
      const matched = flushEvent();
      if (matched) return matched;
      continue;
    }
    if (line.startsWith("data:")) {
      let chunk = line.slice(5);
      if (chunk.startsWith(" ")) chunk = chunk.slice(1);
      dataLines.push(chunk);
    }
  }

  return flushEvent();
}

export class McpHttpAdapter extends McpAdapterBase {
  constructor({ url, headers, startupTimeoutMs, requestTimeoutMs, redact }) {
    super();
    this.redactConfig = redact || { url, headers };
    this.url = url;
    this.headers = headers || {};
    this.startupTimeoutMs = startupTimeoutMs;
    this.requestTimeoutMs = requestTimeoutMs;
    this.sessionId = null;
    this.redirected = false;
    this.nextId = 1;
    this.alive = true;
  }

  static async connect({ signal, ...opts }) {
    const adapter = new McpHttpAdapter(opts);
    try {
      await adapter._request(
        "initialize",
        {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: "ignis-broker", version: BROKER_VERSION },
        },
        adapter.startupTimeoutMs,
        signal
      );
      await adapter._notify("notifications/initialized", {}, adapter.startupTimeoutMs, signal);
    } catch (err) {
      adapter.alive = false;
      throw adapter._err("startup", `HTTP MCP initialize failed: ${err.message}`);
    }
    return adapter;
  }

  async _notify(method, params, timeoutMs, cancel) {
    const timeout = AbortSignal.timeout(timeoutMs);
    const headers = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...this.headers,
      ...(this.sessionId ? { "Mcp-Session-Id": this.sessionId } : {}),
    };
    try {
      await fetch(this.url, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", method, params }),
        signal: cancel ? AbortSignal.any([timeout, cancel]) : timeout,
      });
    } catch {}
  }

  async _request(method, params, timeoutMs, cancel) {
    const id = this.nextId++;
    const timeout = AbortSignal.timeout(timeoutMs);
    const headers = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...this.headers,
      ...(this.sessionId ? { "Mcp-Session-Id": this.sessionId } : {}),
    };

    const redirect = method === "tools/call" && !this.redirected ? "manual" : "follow";

    const throwIfTimeout = () => {
      if (!timeout.aborted) return;
      if (method !== "initialize") {
        void this._notify("notifications/cancelled", { requestId: id, reason: "timeout" }, 5000);
      }
      throw this._err("timeout", `timeout after ${timeoutMs}ms`);
    };
    const badResponse = (problem) => {
      const message = `HTTP response from ${safeUrl(this.url)} was ${problem}`;
      return method === "tools/call"
        ? this._err("protocol", `${message}${NOT_REPEATED}`)
        : this._err("transport", message);
    };

    let resp;
    try {
      resp = await fetch(this.url, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
        redirect,
        signal: cancel ? AbortSignal.any([timeout, cancel]) : timeout,
      });
    } catch (err) {
      throwIfTimeout();
      this.alive = false;
      const neverRan = redirect === "manual" && NOT_CONNECTED_CODES.has(err.cause?.code);
      throw this._err("transport", `HTTP request failed: ${err.message}`, neverRan);
    }

    if (method === "initialize") this.redirected = resp.redirected;
    const sessionExpired = resp.status === 404 && !resp.redirected && Boolean(headers["Mcp-Session-Id"]);
    const sid = resp.headers.get("mcp-session-id");
    if (sid) this.sessionId = sid;

    if (resp.status === 404 || resp.status >= 500) {
      this.alive = false;
      const body = await resp.text().catch(() => "");
      throw this._err("transport", `HTTP ${resp.status} from ${safeUrl(this.url)}: ${body.slice(0, 240)}`, sessionExpired);
    }
    if (!resp.ok) {
      const body = await resp.text().catch(() => "");
      const suffix = method === "tools/call" && resp.status < 400 ? NOT_REPEATED : "";
      throw this._err("protocol", `HTTP ${resp.status} from ${safeUrl(this.url)}: ${body.slice(0, 240)}${suffix}`);
    }

    const ct = (resp.headers.get("content-type") || "").toLowerCase();
    let text;
    try {
      text = await resp.text();
    } catch (err) {
      throwIfTimeout();
      this.alive = false;
      throw badResponse("incomplete");
    }

    let msg;
    try {
      msg = ct.includes("text/event-stream") ? parseSseJsonRpc(text, id) : JSON.parse(text);
    } catch {
      throw badResponse("not a valid JSON-RPC answer");
    }
    if (!msg?.error && msg?.result === undefined) {
      throw badResponse("not a valid JSON-RPC answer");
    }

    if (msg.error) {
      throw this._err("tool_execution", msg.error.message || "MCP HTTP JSON-RPC error");
    }
    return msg.result;
  }

  async isAlive() {
    return this.alive;
  }

  async shutdown() {
    this.alive = false;
  }
}

const MEMTRACE_COMMANDS = [
  { sub: "find", tools: ["find_symbol", "find_code", "find"], keys: ["query", "symbol", "name", "pattern"] },
  { sub: "callers", tools: ["callers", "get_callers"], keys: ["symbol", "name", "target", "query"] },
  { sub: "callees", tools: ["callees", "get_callees"], keys: ["symbol", "name", "target", "query"] },
  { sub: "impact", tools: ["get_impact", "impact"], keys: ["target", "symbol", "name", "query"] },
];

function buildMemtraceArgs(tool, args) {
  const safeArgs = args && typeof args === "object" ? args : {};
  const entry = MEMTRACE_COMMANDS.find((c) => c.tools.includes(tool));
  if (!entry) return null;

  let value;
  for (const key of entry.keys) {
    if (safeArgs[key] != null) {
      value = safeArgs[key];
      break;
    }
  }
  if (typeof value !== "string" || !value.trim()) return null;
  if (value.trimStart().startsWith("-") || /[%!]|\\$/.test(value)) return null;

  const cliArgs = [entry.sub, value];
  if (typeof safeArgs.limit === "number" && Number.isFinite(safeArgs.limit)) {
    cliArgs.push("--limit", String(safeArgs.limit));
  }
  return cliArgs;
}

export async function tryCliFallback(kind, tool, args, cwd, timeoutMs = 30_000) {
  if (kind !== "memtrace") return null;

  const cliArgs = buildMemtraceArgs(tool, args);
  if (!cliArgs) return null;

  const cmd = (process.env.IGNIS_MEMTRACE_CMD || "").trim() || "memtrace";
  const resolved = resolvePlatformCommand(cmd, cliArgs, process.env);

  return new Promise((resolve, reject) => {
    let proc;
    try {
      proc = spawn(resolved.command, resolved.args, {
        cwd: cwd || undefined,
        env: process.env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        detached: process.platform !== "win32",
        ...resolved.options,
      });
    } catch (err) {
      reject(new BrokerError("transport", `CLI fallback spawn failed for \`${cmd}\`: ${err.message}`));
      return;
    }

    let stdout = "";
    let stderr = "";
    let settled = false;

    const finish = (fn, val) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      fn(val);
    };

    const timer =
      typeof timeoutMs === "number" && timeoutMs > 0
        ? setTimeout(() => {
            void endChildTree(proc);
            proc.stdout.destroy();
            proc.stderr.destroy();
            finish(reject, new BrokerError("timeout", `CLI fallback timeout after ${timeoutMs}ms`));
          }, timeoutMs)
        : null;

    if (proc.stdout) {
      proc.stdout.setEncoding("utf8");
      proc.stdout.on("data", (chunk) => {
        stdout += chunk;
      });
    }

    if (proc.stderr) {
      proc.stderr.setEncoding("utf8");
      proc.stderr.on("data", (chunk) => {
        stderr += chunk;
      });
    }

    proc.on("error", (err) => {
      finish(reject, new BrokerError("transport", `CLI fallback error for \`${cmd}\`: ${err.message}`));
    });

    proc.on("close", (code) => {
      if (code === 0) {
        finish(resolve, {
          content: [{ type: "text", text: stdout }],
          isError: false,
        });
      } else if (code === 1 && !stderr.trim()) {
        finish(resolve, {
          content: [{ type: "text", text: stdout || "No results found." }],
          isError: false,
        });
      } else {
        const detail = stderr.trim() ? `: ${stderr.trim()}` : "";
        finish(
          reject,
          new BrokerError("transport", `CLI fallback \`${cmd}\` exited with code ${code}${detail}`)
        );
      }
    });
  });
}
