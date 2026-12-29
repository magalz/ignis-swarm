import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BrokerError, redactSecrets, secretCandidates } from "./adapters.mjs";
import { BROKER_VERSION, DEFAULT_CONFIG, resolveConfig } from "./config.mjs";
import {
  generateToken,
  removeDaemonInfoIfOwner,
  writeDaemonInfoAtomic,
} from "./lifecycle.mjs";
import { Supervisor } from "./supervisor.mjs";
import { BoardAggregator } from "../workers/board-aggregator.mjs";
import { WORKERS_UI_MIME, WORKERS_UI_URI, WorkerError, collectBrokerSecrets } from "../workers/constants.mjs";
import { DeepSeekGateway } from "../workers/deepseek-gateway.mjs";
import {
  WORKER_TOOL_NAMES,
  handleWorkerToolCall,
  validateCancelInput,
  validateDiffInput,
  validateSendInput,
  validateSpawnInput,
  validateStatusInput,
  validateStopInput,
  workerToolsCatalog,
} from "../workers/mcp-tools.mjs";
import { buildPanelHtml } from "../workers/panel-html.mjs";
import { panelToken } from "../workers/panel-token.mjs";
import { WorkerPool } from "../workers/pool.mjs";
import { createSettingsService } from "../workers/settings-service.mjs";

const PROTOCOL_VERSION = "2025-06-18";
const DEFAULT_WORKERS_APP_HTML = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "ui",
  "workers-panel.html",
);
const DAEMON_LOG_MAX_BYTES = 256 * 1024;
const CRASH_SHUTDOWN_MS = 5000;
const IDLE_CHECK_MIN_MS = 250;
const IDLE_CHECK_MAX_MS = 30_000;

function listOrEmpty(read) {
  try {
    return [...read()];
  } catch {
    return [];
  }
}

function knownServerConfigs({ home, dataDir, supervisor }) {
  const held = [...supervisor.pool.values(), ...supervisor.retiredEntries, ...supervisor.pendingConnects.values()];
  return [
    ...listOrEmpty(() => [...resolveConfig(home, null, dataDir).candidates.values()].flat().map(({ config }) => config)),
    ...held.map(({ redact }) => redact),
  ];
}

function redactKnownSecrets(text, { token, ...sources }) {
  return redactSecrets(text, {
    secretValues: [token, ...collectBrokerSecrets(sources.home), ...knownServerConfigs(sources).flatMap(secretCandidates)],
  });
}

function crashText(err, known) {
  try {
    return redactKnownSecrets(err instanceof Error ? err.stack || err.message : String(err), known);
  } catch {
    return "the text of the error could not be read or cleaned";
  }
}

function appendDaemonLog(err, known) {
  const { dataDir } = known;
  const file = path.join(dataDir, "daemon.log");
  const line = `${new Date().toISOString()} ${crashText(err, known)}\n`;
  if (process.platform !== "win32") {
    try {
      fs.chmodSync(file, 0o600);
    } catch {}
  }
  try {
    if (fs.statSync(file).size > DAEMON_LOG_MAX_BYTES) {
      const buf = fs.readFileSync(file);
      fs.writeFileSync(file, buf.subarray(buf.length >> 1), { mode: 0o600 });
    }
  } catch {}
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.appendFileSync(file, line, { mode: 0o600 });
  } catch {}
}

export function metaToolsCatalog() {
  return [
    {
      name: "broker_list",
      description:
        "List managed MCP servers or compact tool summaries for a server. Use it first, to find out which server has the tool you need: omit `server` to list servers; pass `server` to list its tools.",
      inputSchema: {
        type: "object",
        properties: {
          server: { type: "string", description: "Optional server name to list tools for." },
          filter: {
            type: "string",
            description: "Optional case-insensitive substring filter for tool names/descriptions.",
          },
          cwd: {
            type: "string",
            description: "Workspace directory path for local config resolution and per-workspace servers.",
          },
        },
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    {
      name: "broker_describe",
      description:
        "Return the full JSON parameter schema and description for a single backend tool on demand. Use it after broker_list and before the first broker_call of a tool.",
      inputSchema: {
        type: "object",
        properties: {
          server: { type: "string", description: "Managed server name." },
          tool: { type: "string", description: "Exact tool name on that server." },
          cwd: { type: "string", description: "Workspace directory path." },
        },
        required: ["server", "tool"],
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    {
      name: "broker_call",
      description:
        "Invoke a backend tool through the resilient supervisor (auto-reconnect, local->global failover, and spill-to-file truncation). Use it once broker_describe has given you the parameters. A call that the server may already have run is not repeated, and the error says so.",
      inputSchema: {
        type: "object",
        properties: {
          server: { type: "string", description: "Managed server name." },
          tool: { type: "string", description: "Exact tool name to invoke." },
          arguments: { type: "object", description: "JSON arguments object for the tool." },
          cwd: { type: "string", description: "Workspace directory path." },
          full: { type: "boolean", description: "Set true to bypass output truncation." },
        },
        required: ["server", "tool"],
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    {
      name: "broker_status",
      description:
        "Inspect daemon health, workspace pool entries, config warnings, and recent local->global fallback events. Use it when a server is missing or a broker_call fails.",
      inputSchema: {
        type: "object",
        properties: {
          cwd: { type: "string", description: "Workspace directory path." },
        },
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
  ];
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

const MAX_BODY_BYTES = 16 * 1024 * 1024;

function isAuthorized(authHeader, token) {
  if (typeof authHeader !== "string") return false;
  const expected = `Bearer ${token}`;
  const a = Buffer.from(authHeader, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function resolveWorkersUiHtmlPath() {
  const override = process.env.IGNIS_WORKERS_APP_HTML;
  if (typeof override === "string" && override.trim()) {
    return path.resolve(override.trim());
  }
  return DEFAULT_WORKERS_APP_HTML;
}

function mapErrorStatus(err) {
  if (!(err instanceof BrokerError) && !(err instanceof WorkerError)) return 502;
  const kind = err.kind;
  if (kind === "server_not_found" || kind === "tool_not_found" || kind === "not_found") return 404;
  if (kind === "config" || kind === "protocol" || kind === "validation") return 400;
  if (kind === "conflict") return 409;
  if (kind === "timeout") return 504;
  return 502;
}

async function readBodyJson(req) {
  const chunks = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    totalBytes += chunk.length;
    if (totalBytes > MAX_BODY_BYTES) {
      throw new BrokerError("protocol", `request body exceeds ${MAX_BODY_BYTES} bytes`);
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new BrokerError("protocol", `invalid JSON body: ${err.message}`);
  }
}

async function handleMcpRpc(supervisor, workerPool, boardAggregator, settingsService, dataDir, body, res) {
  const method = typeof body.method === "string" ? body.method : "";
  const hasId = body.id !== undefined && body.id !== null;
  if (!hasId || method.startsWith("notifications/")) {
    res.writeHead(202);
    res.end();
    return;
  }

  const rpcOk = (result) => sendJson(res, 200, { jsonrpc: "2.0", id: body.id, result });
  const rpcErr = (code, message) =>
    sendJson(res, 200, { jsonrpc: "2.0", id: body.id, error: { code, message } });

  if (method === "initialize") {
    rpcOk({
      protocolVersion: PROTOCOL_VERSION,
      capabilities: { tools: {}, resources: {} },
      serverInfo: { name: "ignis-broker", version: BROKER_VERSION },
      instructions:
        "Use broker_list -> broker_describe -> broker_call. Pass `cwd` for workspace-scoped servers. Inspect `_meta` for local->global fallback or spillPath.",
    });
    return;
  }

  if (method === "ping") {
    rpcOk({});
    return;
  }

  if (method === "tools/list") {
    rpcOk({ tools: [...metaToolsCatalog(), ...workerToolsCatalog()] });
    return;
  }

  if (method === "resources/list") {
    rpcOk({
      resources: [
        {
          uri: WORKERS_UI_URI,
          name: "Ignis Workers",
          description: "Live Ignis Workers telemetry, event stream, and worktree diff panel.",
          mimeType: WORKERS_UI_MIME,
          _meta: { ui: { prefersBorder: false } },
        },
      ],
    });
    return;
  }

  if (method === "resources/read") {
    const uri = body.params?.uri;
    if (uri !== WORKERS_UI_URI) {
      rpcErr(-32002, `resource not found: ${String(uri)}`);
      return;
    }
    try {
      const html = buildPanelHtml({ htmlPath: resolveWorkersUiHtmlPath(), token: panelToken(dataDir) });
      rpcOk({
        contents: [
          {
            uri: WORKERS_UI_URI,
            mimeType: WORKERS_UI_MIME,
            text: html,
            _meta: { ui: { prefersBorder: false } },
          },
        ],
      });
    } catch (err) {
      rpcErr(-32603, `failed to read workers UI resource: ${err.message || String(err)}`);
    }
    return;
  }

  if (method !== "tools/call") {
    rpcErr(-32601, `method not found: ${method}`);
    return;
  }

  const params = body.params || {};
  const toolName = params.name || "";
  const args = params.arguments || {};

  try {
    if (WORKER_TOOL_NAMES.has(toolName)) {
      const gone = new AbortController();
      res.once("close", () => gone.abort());
      const out = await handleWorkerToolCall(workerPool, toolName, args, {
        boardAggregator,
        settingsService,
        dataDir,
        signal: gone.signal,
        meta: params._meta,
      });
      rpcOk(out);
      return;
    }

    if (toolName === "broker_list") {
      const out = await supervisor.list({
        server: args.server,
        filter: args.filter,
        cwd: args.cwd,
      });
      rpcOk({
        content: [{ type: "text", text: JSON.stringify(out, null, 2) }],
        isError: false,
      });
      return;
    }

    if (toolName === "broker_describe") {
      if (!args.server || !args.tool) {
        rpcErr(-32602, "missing required parameters `server` and `tool`");
        return;
      }
      const out = await supervisor.describe({
        server: args.server,
        tool: args.tool,
        cwd: args.cwd,
      });
      rpcOk({
        content: [{ type: "text", text: JSON.stringify(out, null, 2) }],
        isError: false,
      });
      return;
    }

    if (toolName === "broker_call") {
      if (!args.server || !args.tool) {
        rpcErr(-32602, "missing required parameters `server` and `tool`");
        return;
      }
      const out = await supervisor.call({
        server: args.server,
        tool: args.tool,
        arguments: args.arguments || {},
        cwd: args.cwd,
        maxBytes: args.maxBytes,
        full: Boolean(args.full),
      });
      const content = [
        ...out.content,
        { type: "text", text: `_meta: ${JSON.stringify(out.meta)}` },
      ];
      rpcOk({ content, isError: out.isError });
      return;
    }

    if (toolName === "broker_status") {
      const out = await supervisor.status({ cwd: args.cwd });
      rpcOk({
        content: [{ type: "text", text: JSON.stringify(out, null, 2) }],
        isError: false,
      });
      return;
    }

    rpcErr(-32602, `unknown meta-tool: ${toolName}`);
  } catch (err) {
    rpcOk({
      content: [{ type: "text", text: err.message || String(err) }],
      isError: true,
    });
  }
}

export async function runDaemon(home, dataDir, port = 0, { waitSliceMs } = {}) {
  const token = generateToken();
  const supervisor = new Supervisor(home, dataDir, port);
  const workerPool = new WorkerPool({
    home,
    dataDir,
    waitSliceMs,
    gatewayFactory: (opts) =>
      new DeepSeekGateway({
        ...opts,
        upstreamBaseUrl: process.env.DEEPSEEK_BASE_URL,
      }),
  });
  const boardAggregator = new BoardAggregator({
    workerPool,
    home,
    dataDir,
  });
  const settingsService = createSettingsService({ home, dataDir });
  let shuttingDown = false;
  let inFlight = 0;
  let lastActivity = Date.now();

  const server = http.createServer(async (req, res) => {
    const auth = req.headers.authorization;
    if (!isAuthorized(auth, token)) {
      res.writeHead(401, { "Content-Type": "text/plain" });
      res.end("unauthorized");
      return;
    }

    const url = req.url || "/";
    inFlight += 1;
    lastActivity = Date.now();
    try {
      if (req.method === "GET" && url === "/health") {
        sendJson(res, 200, { ok: true, version: BROKER_VERSION, pid: process.pid });
        return;
      }
      if (req.method === "POST" && url === "/admin/shutdown") {
        sendJson(res, 200, { ok: true, shuttingDown: true });
        setTimeout(() => void shutdown(), 20);
        return;
      }
      if (req.method === "POST" && url === "/mcp") {
        const body = await readBodyJson(req);
        await handleMcpRpc(supervisor, workerPool, boardAggregator, settingsService, dataDir, body, res);
        return;
      }
      if (req.method === "POST" && url === "/v1/list") {
        sendJson(res, 200, await supervisor.list(await readBodyJson(req)));
        return;
      }
      if (req.method === "POST" && url === "/v1/describe") {
        sendJson(res, 200, await supervisor.describe(await readBodyJson(req)));
        return;
      }
      if (req.method === "POST" && url === "/v1/call") {
        sendJson(res, 200, await supervisor.call(await readBodyJson(req)));
        return;
      }
      if (req.method === "POST" && url === "/v1/status") {
        sendJson(res, 200, await supervisor.status(await readBodyJson(req)));
        return;
      }
      if (req.method === "POST" && url === "/v1/restart") {
        sendJson(res, 200, await supervisor.restart(await readBodyJson(req)));
        return;
      }
      if (req.method === "POST" && url === "/v1/workers/status") {
        const validated = validateStatusInput(await readBodyJson(req));
        sendJson(res, 200, await workerPool.status(validated));
        return;
      }
      if (req.method === "POST" && url === "/v1/workers/spawn") {
        const validated = validateSpawnInput(await readBodyJson(req));
        sendJson(res, 200, await workerPool.spawn(validated));
        return;
      }
      if (req.method === "POST" && url === "/v1/workers/send") {
        const validated = validateSendInput(await readBodyJson(req));
        sendJson(res, 200, await workerPool.send(validated));
        return;
      }
      if (req.method === "POST" && url === "/v1/workers/cancel") {
        const validated = validateCancelInput(await readBodyJson(req));
        sendJson(res, 200, await workerPool.cancel(validated));
        return;
      }
      if (req.method === "POST" && url === "/v1/workers/diff") {
        const validated = validateDiffInput(await readBodyJson(req));
        sendJson(res, 200, await workerPool.diff(validated));
        return;
      }
      if (req.method === "POST" && url === "/v1/workers/stop") {
        const validated = validateStopInput(await readBodyJson(req));
        sendJson(res, 200, await workerPool.stop(validated));
        return;
      }
      sendJson(res, 404, { error: "not found" });
    } catch (err) {
      sendJson(res, mapErrorStatus(err), { error: err.message || String(err) });
    } finally {
      inFlight -= 1;
      lastActivity = Date.now();
    }
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });

  const actualPort = server.address().port;
  supervisor.port = actualPort;

  writeDaemonInfoAtomic(dataDir, {
    pid: process.pid,
    port: actualPort,
    token,
    version: BROKER_VERSION,
    startedAt: String(Math.floor(Date.now() / 1000)),
  });

  const sweepTimer = setInterval(() => {
    void supervisor.maintenanceSweep();
  }, 60_000);
  sweepTimer.unref();

  function idleLimitMs() {
    let secs;
    try {
      secs = resolveConfig(home, null, dataDir).defaults.idleTimeoutSecs;
    } catch {}
    if (typeof secs !== "number" || !Number.isFinite(secs) || secs <= 0) secs = DEFAULT_CONFIG.idleTimeoutSecs;
    return secs * 1000;
  }

  let idleTimer = null;

  function scheduleIdleCheck() {
    const limit = idleLimitMs();
    const delay = Math.min(IDLE_CHECK_MAX_MS, Math.max(IDLE_CHECK_MIN_MS, limit / 4));
    const timer = setTimeout(() => {
      if (shuttingDown) return;
      if (workerPool.hasActiveWorkers()) {
        lastActivity = Date.now();
      } else if (inFlight === 0 && Date.now() - lastActivity >= limit) {
        void idleShutdown();
        return;
      }
      scheduleIdleCheck();
    }, delay);
    timer.unref();
    idleTimer = timer;
  }

  async function idleShutdown() {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(sweepTimer);
    removeDaemonInfoIfOwner(dataDir, process.pid);
    await new Promise((r) => server.close(r));
    await Promise.allSettled([workerPool.shutdown(), supervisor.shutdown()]);
    process.exit(0);
  }

  async function crash(err) {
    appendDaemonLog(err, { home, dataDir, supervisor, token });
    shuttingDown = true;
    clearInterval(sweepTimer);
    clearTimeout(idleTimer);
    try {
      await Promise.race([
        Promise.allSettled([workerPool.shutdown(), supervisor.shutdown({ atOnce: true }), settingsService.shutdown()]),
        new Promise((resolve) => setTimeout(resolve, CRASH_SHUTDOWN_MS)),
      ]);
    } catch {}
    removeDaemonInfoIfOwner(dataDir, process.pid);
    process.exit(1);
  }

  scheduleIdleCheck();
  process.on("uncaughtException", crash);
  process.on("unhandledRejection", crash);

  async function shutdown() {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(sweepTimer);
    if (typeof server.closeAllConnections === "function") {
      server.closeAllConnections();
    }
    await new Promise((r) => server.close(r));
    await Promise.allSettled([workerPool.shutdown(), supervisor.shutdown(), settingsService.shutdown()]);
    removeDaemonInfoIfOwner(dataDir, process.pid);
    process.exit(0);
  }

  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}
