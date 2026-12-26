import path from "node:path";
import { BrokerError, McpHttpAdapter, McpStdioAdapter, NOT_REPEATED, redactSecrets, tryCliFallback } from "./adapters.mjs";
import { BROKER_VERSION, resolveConfig, resolveRepoRoot } from "./config.mjs";
import { cleanupExpiredSpills, truncateContentBlocks } from "./spill.mjs";

const MAX_FALLBACK_EVENTS = 32;
const MAX_SWEEP_ERRORS = 10;
const MAX_CALL_ENTRIES = 200;
const MAX_CALL_NAME_CHARS = 100;

function poolKeyString(candidate, cwd) {
  let scope = "global";
  if (candidate.config.perWorkspace) {
    if (candidate.config.cwd) {
      scope = resolveRepoRoot(candidate.config.cwd);
    } else if (cwd) {
      scope = resolveRepoRoot(cwd);
    } else {
      scope = "default";
    }
  }
  return {
    key: `${candidate.name}::${candidate.source}::${scope}`,
    server: candidate.name,
    source: candidate.source,
    scope,
  };
}

function sanitizeError(err, configs) {
  const bErr = err instanceof BrokerError ? err : new BrokerError("transport", err.message);
  let message = bErr.message;
  for (const cfg of configs) message = redactSecrets(message, cfg);
  if (message === bErr.message) return bErr;
  return new BrokerError(bErr.kind, message);
}

function compactSummary(desc) {
  const single = String(desc || "").replace(/\s+/g, " ").trim();
  const first = (single.split(". ")[0] || single).trim();
  return first.length <= 140 ? first : `${first.slice(0, 137)}...`;
}

function routeMeta({ server, source, idx, primarySource, localError, cwd, retried, truncated, spillPath }) {
  const fallbackFrom =
    idx > 0 ? primarySource : localError && source === "global" ? "local" : null;
  return {
    server,
    source,
    ...(fallbackFrom ? { fallbackFrom } : {}),
    ...(localError ? { localError } : {}),
    ...(cwd ? { cwd } : {}),
    retried,
    truncated,
    ...(spillPath ? { spillPath } : {}),
  };
}

function fallbackEvent(server, from, to, reason, cwd) {
  return {
    ts: String(Math.floor(Date.now() / 1000)),
    server,
    from,
    to,
    reason,
    ...(cwd ? { cwd } : {}),
  };
}

function summarizeServers(candidates, poolSnap) {
  const servers = [];
  for (const [name, chain] of candidates.entries()) {
    const primary = chain[0];
    const activeWorkspaces = poolSnap.filter((p) => p.server === name && p.alive).length;
    servers.push({
      name,
      primarySource: primary.source,
      hasGlobalFallback: chain.length > 1,
      perWorkspace: primary.config.perWorkspace,
      transport: primary.config.transport,
      state: activeWorkspaces > 0 ? "connected" : "idle",
      activeWorkspaces,
    });
  }
  return servers;
}

function countedName(name) {
  if (typeof name !== "string") return "";
  return name.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "").slice(0, MAX_CALL_NAME_CHARS);
}

export class Supervisor {
  constructor(brokerHome, dataDir, port = 0) {
    this.brokerHome = brokerHome;
    this.dataDir = dataDir;
    this.port = port;
    this.startedAt = Date.now();
    this.pool = new Map();
    this.pendingConnects = new Map();
    this.retiredEntries = new Set();
    this.stopping = false;
    this.recentFallbacks = [];
    this.callCounts = new Map();
    this.sweepErrors = [];
  }

  async _connectCandidate(candidate, defaults, cwd, pending) {
    const cfg = candidate.config;
    const startupTimeoutMs = cfg.startupTimeoutMs ?? defaults.startupTimeoutMs;
    const requestTimeoutMs = cfg.requestTimeoutMs ?? defaults.requestTimeoutMs;

    if (cfg.transport === "stdio") {
      if (!cfg.command) {
        throw new BrokerError("config", `stdio server \`${candidate.name}\` missing command`);
      }
      const effectiveCwd = cfg.cwd
        ? cfg.cwd
        : cfg.perWorkspace && cwd
          ? resolveRepoRoot(cwd)
          : undefined;
      pending.adapter = new McpStdioAdapter({
        command: cfg.command,
        args: cfg.args,
        env: cfg.env,
        cwd: effectiveCwd,
        startupTimeoutMs,
        requestTimeoutMs,
        redact: cfg,
      });
      await pending.adapter.connect(pending.cancel.signal);
      return pending.adapter;
    }

    if (cfg.transport === "http") {
      if (!cfg.url) {
        throw new BrokerError("config", `http server \`${candidate.name}\` missing url`);
      }
      return McpHttpAdapter.connect({
        url: cfg.url,
        headers: cfg.headers,
        startupTimeoutMs,
        requestTimeoutMs,
        redact: cfg,
        signal: pending.cancel.signal,
      });
    }

    throw new BrokerError("config", `unsupported transport \`${cfg.transport}\``);
  }

  async _evictLruWorkspaceIfNeeded(maxInstances, keyInfo) {
    if (!maxInstances || maxInstances <= 0) return;
    const siblings = [...this.pool.entries()].filter(
      ([, e]) => e.perWorkspace && e.server === keyInfo.server && e.source === keyInfo.source
    );
    const idle = siblings.filter(([, e]) => e.inFlight === 0).sort((a, b) => a[1].lastUsed - b[1].lastUsed);
    let excess = siblings.length - maxInstances + 1;
    while (excess > 0 && idle.length > 0) {
      const [, entry] = idle.shift();
      await this._evictEntry(entry);
      excess -= 1;
    }
  }

  async _tracked(entry, fn) {
    try {
      return await fn(entry.adapter);
    } finally {
      await this._release(entry);
    }
  }

  async _release(entry) {
    entry.inFlight -= 1;
    entry.lastUsed = Date.now();
    if (!entry.retired || entry.inFlight > 0) return;
    try {
      await this._drain(entry);
    } catch (err) {
      this._recordSweepError(err, [entry.redact], entry);
    }
  }

  _retire(entry) {
    if (this.pool.get(entry.key) === entry) this.pool.delete(entry.key);
    entry.retired = true;
    this.retiredEntries.add(entry);
  }

  _drain(entry, force = false, options) {
    if (entry.closed) return Promise.resolve();
    if (entry.draining) return entry.draining;
    if (entry.inFlight > 0 && !force) return Promise.resolve();
    entry.draining = (async () => {
      try {
        await entry.adapter.shutdown(options);
        entry.closed = true;
        this.retiredEntries.delete(entry);
      } finally {
        entry.draining = null;
      }
    })();
    return entry.draining;
  }

  _recordSweepError(err, configs, entry) {
    const message = sanitizeError(err, configs).message;
    this.sweepErrors.push({
      ts: String(Math.floor(Date.now() / 1000)),
      ...(entry ? { server: entry.server, scope: entry.scope } : {}),
      message,
    });
    if (this.sweepErrors.length > MAX_SWEEP_ERRORS) this.sweepErrors.shift();
  }

  async _getOrConnect(keyInfo, candidate, defaults, cwd) {
    const configDigest = JSON.stringify(candidate.config);
    const existing = this.pool.get(keyInfo.key);
    if (existing) {
      existing.inFlight += 1;
      let usable;
      try {
        usable = existing.configDigest === configDigest && (await existing.adapter.isAlive());
      } catch (err) {
        await this._release(existing);
        throw err;
      }
      if (usable) {
        existing.lastUsed = Date.now();
        return existing;
      }
      this._retire(existing);
      await this._release(existing);
      const replacement = this.pool.get(keyInfo.key);
      if (replacement && replacement !== existing) {
        return this._getOrConnect(keyInfo, candidate, defaults, cwd);
      }
    }

    if (this.stopping) throw new BrokerError("stopping", "the broker is stopping");
    let pending = this.pendingConnects.get(keyInfo.key);
    if (pending) pending.leases += 1;
    else pending = this._startConnect(keyInfo, candidate, defaults, cwd, configDigest);
    const entry = await pending.promise;
    return entry ?? this._getOrConnect(keyInfo, candidate, defaults, cwd);
  }

  _startConnect(keyInfo, candidate, defaults, cwd, configDigest) {
    const cancel = new AbortController();
    const pending = { ...keyInfo, redact: candidate.config, adapter: null, leases: 1, cancel };
    const cancellation = new Promise((resolve) => {
      cancel.signal.addEventListener("abort", () => resolve(null));
    });
    pending.connecting = (async () => {
      try {
        if (candidate.config.perWorkspace) {
          await this._evictLruWorkspaceIfNeeded(defaults.maxWorkspaceInstances, keyInfo);
          if (cancel.signal.aborted) return null;
        }

        const adapter = await this._connectCandidate(candidate, defaults, cwd, pending);
        if (cancel.signal.aborted) return null;
        const entry = {
          ...keyInfo,
          adapter,
          lastUsed: Date.now(),
          inFlight: pending.leases,
          redact: candidate.config,
          cachedTools: null,
          perWorkspace: candidate.config.perWorkspace,
          configDigest,
        };
        this.pool.set(keyInfo.key, entry);
        return entry;
      } finally {
        if (this.pendingConnects.get(keyInfo.key) === pending) this.pendingConnects.delete(keyInfo.key);
      }
    })();
    pending.promise = Promise.race([pending.connecting, cancellation]);
    this.pendingConnects.set(keyInfo.key, pending);
    return pending;
  }

  _cancelConnect(pending) {
    this.pendingConnects.delete(pending.key);
    pending.cancel.abort(new BrokerError("transport", "the connect was cancelled"));
    const { key, server, source, scope, redact, adapter, connecting } = pending;
    const shutdown = async (options) => {
      if (!adapter) return;
      await Promise.all([adapter.shutdown(options), connecting.catch(() => {})]);
    };
    return { key, server, source, scope, redact, inFlight: 0, adapter: { shutdown } };
  }

  async _evictEntry(entry) {
    if (this.pool.get(entry.key) !== entry) return false;
    this._retire(entry);
    await this._drain(entry);
    return true;
  }

  _recordFallback(ev) {
    this.recentFallbacks.push(ev);
    if (this.recentFallbacks.length > MAX_FALLBACK_EVENTS) {
      this.recentFallbacks.shift();
    }
  }

  _countCall(serverName, toolName) {
    const server = countedName(serverName);
    const tool = countedName(toolName);
    if (!server || !tool) return;
    const key = JSON.stringify([server, tool]);
    const entry = this.callCounts.get(key);
    if (entry) entry.count += 1;
    else if (this.callCounts.size < MAX_CALL_ENTRIES) this.callCounts.set(key, { server, tool, count: 1 });
  }

  async _fetchToolsWithFailover(chain, defaults, cwd, initialLocalError) {
    let localError = initialLocalError;
    let lastError = null;
    const primarySource = chain[0].source;
    const serverName = chain[0].name;

    for (let idx = 0; idx < chain.length; idx += 1) {
      const candidate = chain[idx];
      const keyInfo = poolKeyString(candidate, cwd);
      const existing = this.pool.get(keyInfo.key);
      const configDigest = JSON.stringify(candidate.config);

      if (existing?.cachedTools && existing.configDigest === configDigest && (await existing.adapter.isAlive())) {
        existing.lastUsed = Date.now();
        return {
          tools: existing.cachedTools,
          meta: routeMeta({
            server: serverName,
            source: candidate.source,
            idx,
            primarySource,
            localError,
            cwd,
            retried: false,
            truncated: false,
          }),
        };
      }

      let retried = false;
      try {
        let entry = await this._getOrConnect(keyInfo, candidate, defaults, cwd);
        let tools;
        try {
          tools = await this._tracked(entry, (adapter) => adapter.listTools());
        } catch (err) {
          if (err instanceof BrokerError && err.isRetryable() && defaults.retryOnTransportError) {
            if (err.kind !== "timeout") await this._evictEntry(entry);
            retried = true;
            entry = await this._getOrConnect(keyInfo, candidate, defaults, cwd);
            tools = await this._tracked(entry, (adapter) => adapter.listTools());
          } else {
            throw err;
          }
        }
        entry.cachedTools = tools;
        return {
          tools,
          meta: routeMeta({
            server: serverName,
            source: candidate.source,
            idx,
            primarySource,
            localError,
            cwd,
            retried,
            truncated: false,
          }),
        };
      } catch (err) {
        const bErr = sanitizeError(err, [candidate.config]);
        if (candidate.source === "local") localError = bErr.message;
        if (idx + 1 < chain.length && bErr.isFailoverEligible()) {
          this._recordFallback(
            fallbackEvent(serverName, candidate.source, chain[idx + 1].source, bErr.message, cwd)
          );
          lastError = bErr;
          continue;
        }
        throw bErr;
      }
    }

    throw lastError || new BrokerError("server_not_found", `server not found: ${serverName}`);
  }

  async _poolSnapshot() {
    const now = Date.now();
    const out = [];
    for (const entry of this.pool.values()) {
      const alive = await entry.adapter.isAlive();
      out.push({
        server: entry.server,
        source: entry.source,
        scope: entry.scope,
        alive,
        idleSecs: Math.floor((now - entry.lastUsed) / 1000),
        cachedTools: entry.cachedTools ? entry.cachedTools.length : 0,
      });
    }
    return out;
  }

  async list(req = {}) {
    const resolved = resolveConfig(this.brokerHome, req.cwd, this.dataDir);
    if (!req.server) {
      const poolSnap = await this._poolSnapshot();
      return {
        servers: summarizeServers(resolved.candidates, poolSnap),
        ...(resolved.localConfigError ? { localConfigError: resolved.localConfigError } : {}),
      };
    }

    const chain = resolved.candidates.get(req.server);
    if (!chain) {
      throw new BrokerError("server_not_found", `server not found: ${req.server}`);
    }

    const { tools, meta } = await this._fetchToolsWithFailover(
      chain,
      resolved.defaults,
      req.cwd,
      resolved.localConfigError
    );
    const filter = req.filter ? String(req.filter).toLowerCase() : null;
    const filtered = tools
      .filter(
        (t) =>
          !filter ||
          t.name.toLowerCase().includes(filter) ||
          t.description.toLowerCase().includes(filter)
      )
      .map((t) => ({ name: t.name, summary: compactSummary(t.description) }));

    return { tools: filtered, meta };
  }

  async describe(req) {
    const resolved = resolveConfig(this.brokerHome, req.cwd, this.dataDir);
    const chain = resolved.candidates.get(req.server);
    if (!chain) {
      throw new BrokerError("server_not_found", `server not found: ${req.server}`);
    }

    const { tools, meta } = await this._fetchToolsWithFailover(
      chain,
      resolved.defaults,
      req.cwd,
      resolved.localConfigError
    );
    const schema = tools.find((t) => t.name === req.tool);
    if (!schema) {
      throw new BrokerError("tool_not_found", `tool not found: ${req.server}/${req.tool}`);
    }
    return { schema, meta };
  }

  async call(req) {
    const resolved = resolveConfig(this.brokerHome, req.cwd, this.dataDir);
    const chain = resolved.candidates.get(req.server);
    if (!chain) {
      throw new BrokerError("server_not_found", `server not found: ${req.server}`);
    }

    this._countCall(req.server, req.tool);

    const spillDir = path.join(this.dataDir, "spill");
    const maxBytes = req.maxBytes ?? resolved.defaults.maxOutputBytes;
    const maxLines = resolved.defaults.maxOutputLines;
    let localError = resolved.localConfigError;
    let lastError = null;
    const primarySource = chain[0].source;
    const cliFallback = chain.find((c) => c.config.cliFallback)?.config.cliFallback || null;

    for (let idx = 0; idx < chain.length; idx += 1) {
      const candidate = chain[idx];
      const keyInfo = poolKeyString(candidate, req.cwd);
      let retried = false;
      let mayHaveRun = false;

      try {
        let entry = await this._getOrConnect(keyInfo, candidate, resolved.defaults, req.cwd);
        const callTool = async () => {
          mayHaveRun = true;
          try {
            return await this._tracked(entry, (adapter) => adapter.callTool(req.tool, req.arguments || {}));
          } catch (err) {
            mayHaveRun = !err.neverRan;
            throw err;
          }
        };
        let res;
        try {
          res = await callTool();
        } catch (err) {
          const reconnect = err.kind === "transport" && resolved.defaults.retryOnTransportError;
          if (reconnect) await this._evictEntry(entry);
          if (!reconnect || mayHaveRun) throw err;
          retried = true;
          entry = await this._getOrConnect(keyInfo, candidate, resolved.defaults, req.cwd);
          res = await callTool();
        }

        const trunc = truncateContentBlocks(
          res.content,
          maxBytes,
          maxLines,
          spillDir,
          Boolean(req.full)
        );

        return {
          content: trunc.content,
          isError: res.isError,
          meta: routeMeta({
            server: req.server,
            source: candidate.source,
            idx,
            primarySource,
            localError,
            cwd: req.cwd,
            retried,
            truncated: trunc.truncated,
            spillPath: trunc.spillPath,
          }),
        };
      } catch (err) {
        const bErr = sanitizeError(err, [candidate.config]);
        if (mayHaveRun && bErr.isFailoverEligible()) {
          throw new BrokerError(bErr.kind, `${bErr.message}${NOT_REPEATED}`);
        }
        if (this.stopping) throw bErr;
        if (candidate.source === "local") localError = bErr.message;
        if (idx + 1 < chain.length && bErr.isFailoverEligible()) {
          this._recordFallback(
            fallbackEvent(req.server, candidate.source, chain[idx + 1].source, bErr.message, req.cwd)
          );
          lastError = bErr;
          continue;
        }
        if (bErr.isFailoverEligible()) {
          lastError = bErr;
          break;
        }
        throw bErr;
      }
    }

    if (lastError && lastError.isFailoverEligible() && cliFallback) {
      const timeoutMs = chain[0].config.requestTimeoutMs ?? resolved.defaults.requestTimeoutMs;
      const effectiveCwd = req.cwd ? resolveRepoRoot(req.cwd) : undefined;
      let cliRes;
      try {
        cliRes = await tryCliFallback(
          cliFallback,
          req.tool,
          req.arguments || {},
          effectiveCwd,
          timeoutMs
        );
      } catch (err) {
        throw sanitizeError(err, chain.map((c) => c.config));
      }
      if (cliRes) {
        this._recordFallback(
          fallbackEvent(req.server, chain[chain.length - 1].source, "cli_fallback", lastError.message, req.cwd)
        );
        const trunc = truncateContentBlocks(
          cliRes.content,
          maxBytes,
          maxLines,
          spillDir,
          Boolean(req.full)
        );
        return {
          content: trunc.content,
          isError: cliRes.isError,
          meta: {
            server: req.server,
            source: "cli_fallback",
            fallbackFrom: primarySource,
            ...(localError ? { localError } : {}),
            mcpError: lastError.message,
            ...(req.cwd ? { cwd: req.cwd } : {}),
            retried: true,
            truncated: trunc.truncated,
            ...(trunc.spillPath ? { spillPath: trunc.spillPath } : {}),
          },
        };
      }
    }

    throw lastError || new BrokerError("server_not_found", `server not found: ${req.server}`);
  }

  async status(req = {}) {
    const resolved = resolveConfig(this.brokerHome, req.cwd, this.dataDir);
    const poolSnap = await this._poolSnapshot();

    return {
      pid: process.pid,
      version: BROKER_VERSION,
      uptimeSecs: Math.floor((Date.now() - this.startedAt) / 1000),
      port: this.port,
      ...(resolved.localPath ? { localConfigPath: resolved.localPath } : {}),
      ...(resolved.localConfigError ? { localConfigError: resolved.localConfigError } : {}),
      servers: summarizeServers(resolved.candidates, poolSnap),
      pool: poolSnap,
      calls: [...this.callCounts.values()].map((entry) => ({ ...entry })).sort((a, b) => b.count - a.count),
      recentFallbacks: [...this.recentFallbacks],
      sweepErrors: [...this.sweepErrors],
    };
  }

  async restart(req = {}) {
    const targetScope = req.cwd ? resolveRepoRoot(req.cwd) : null;
    const matches = (item) =>
      (!req.server || item.server === req.server) && (!targetScope || item.scope === targetScope);
    const toRemove = [
      ...[...this.pool.values()].filter(matches),
      ...[...this.pendingConnects.values()].filter(matches).map((pending) => this._cancelConnect(pending)),
    ];
    for (const entry of toRemove) this._retire(entry);
    const results = await Promise.allSettled(toRemove.map((entry) => this._drain(entry, true)));
    const failed = results.find((result) => result.status === "rejected");
    if (failed) throw failed.reason;
    return { evicted: toRemove.length };
  }

  async maintenanceSweep() {
    let resolved;
    try {
      resolved = resolveConfig(this.brokerHome, null, this.dataDir);
    } catch (err) {
      this._recordSweepError(err, []);
      return;
    }
    const maxIdleMs = resolved.defaults.idleTimeoutSecs * 1000;
    const now = Date.now();
    for (const entry of [...this.retiredEntries]) {
      try {
        await this._drain(entry);
      } catch (err) {
        this._recordSweepError(err, [entry.redact], entry);
      }
    }
    for (const entry of [...this.pool.values()]) {
      try {
        if (
          entry.perWorkspace &&
          entry.inFlight === 0 &&
          maxIdleMs > 0 &&
          now - entry.lastUsed >= maxIdleMs
        ) {
          await this._evictEntry(entry);
        }
      } catch (err) {
        this._recordSweepError(err, [entry.redact], entry);
      }
    }
    try {
      cleanupExpiredSpills(path.join(this.dataDir, "spill"), resolved.defaults.spillTtlHours);
    } catch (err) {
      this._recordSweepError(err, []);
    }
  }

  async shutdown(options) {
    this.stopping = true;
    const connects = [...this.pendingConnects.values()].map((pending) => this._cancelConnect(pending));
    const entries = [...this.pool.values(), ...this.retiredEntries, ...connects];
    for (const entry of entries) this._retire(entry);
    await Promise.all(
      entries.map(async (entry) => {
        try {
          await this._drain(entry, true, options);
        } catch (err) {
          this._recordSweepError(err, [entry.redact], entry);
        }
      })
    );
  }
}
