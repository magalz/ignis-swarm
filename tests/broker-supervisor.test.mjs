import test from "node:test";
import assert from "node:assert/strict";
import childProcess, { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { McpHttpAdapter, McpStdioAdapter, tryCliFallback } from "../scripts/broker/adapters.mjs";
import { isDaemonVersionAcceptable, isPidAlive } from "../scripts/broker/lifecycle.mjs";
import { Supervisor } from "../scripts/broker/supervisor.mjs";
import { trustLocalConfig } from "../scripts/broker/trust.mjs";
import { killIfOwn, mk, mkTemp, removeTree, waitUntil, writeMockStdioServer } from "./helpers.mjs";

const WAIT_MS = 30_000;

// Await `promise` for at most `ms`. The timer is ref'd and cleared on settle, so a stuck
// promise fails the test with a clear error instead of hanging the run.
function within(promise, label, ms = WAIT_MS) {
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms waiting for ${label}`)), ms);
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

// Set (or delete, with undefined) an environment variable until the test ends.
function setEnv(t, name, value) {
  const prev = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  t.after(() => {
    if (prev === undefined) delete process.env[name];
    else process.env[name] = prev;
  });
}

// Listen on a free loopback port; t.after drops open connections and closes the server.
async function listen(t, handler) {
  const server = http.createServer(handler);
  t.after(
    () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      })
  );
  await within(
    new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    }),
    "the test http server to listen"
  );
  return { server, port: server.address().port };
}

// Stop a supervisor; runs in finally, before the temp dirs it works in are removed.
function stop(sup) {
  return within(sup.shutdown(), "the supervisor to shut down");
}

test("supervisor fails over local to global with metadata when the local program does not start", async (t) => {
  const home = mk(t, "ignis-sup-home-");
  const repo = mk(t, "ignis-sup-repo-");
  fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
  fs.mkdirSync(path.join(repo, ".agents"), { recursive: true });

  const script = writeMockStdioServer(home, { label: "global-ok" });

  fs.writeFileSync(
    path.join(home, "servers.json"),
    JSON.stringify({
      version: 1,
      servers: {
        demo: { transport: "stdio", command: process.execPath, args: [script] },
      },
    })
  );

  fs.writeFileSync(
    path.join(repo, ".agents", "ignis-broker.json"),
    JSON.stringify({
      version: 1,
      servers: {
        demo: { transport: "stdio", command: "nonexistent-binary-xyz-999", args: [] },
      },
    })
  );

  trustLocalConfig(home, path.join(repo, ".agents", "ignis-broker.json"));
  const sup = new Supervisor(home, home, 0);
  try {
    const res = await within(sup.call({ server: "demo", tool: "echo", arguments: {}, cwd: repo }), "the failover call");

    assert.equal(res.meta.source, "global");
    assert.equal(res.meta.fallbackFrom, "local");
    assert.ok(res.meta.localError);
    assert.equal(res.meta.retried, false);
    assert.ok(res.content[0].text.startsWith("global-ok:"));

    const st = await within(sup.status({ cwd: repo }), "supervisor status");
    assert.equal(st.recentFallbacks.length, 1);
    assert.equal(st.recentFallbacks[0].from, "local");
    assert.equal(st.recentFallbacks[0].to, "global");
  } finally {
    await stop(sup);
  }
});

test("supervisor isolates per-workspace pool and evicts LRU", async (t) => {
  const home = mk(t, "ignis-pool-home-");
  const repoA = mk(t, "ignis-pool-a-");
  const repoB = mk(t, "ignis-pool-b-");
  fs.mkdirSync(path.join(repoA, ".git"), { recursive: true });
  fs.mkdirSync(path.join(repoB, ".git"), { recursive: true });

  const script = writeMockStdioServer(home, { label: "ws" });
  fs.writeFileSync(
    path.join(home, "servers.json"),
    JSON.stringify({
      version: 1,
      defaults: { maxWorkspaceInstances: 1 },
      servers: {
        scoped: { transport: "stdio", command: process.execPath, args: [script], perWorkspace: true },
      },
    })
  );

  const sup = new Supervisor(home, home, 0);
  try {
    const outA = await within(sup.call({ server: "scoped", tool: "echo", arguments: {}, cwd: repoA }), "the call in workspace A");
    assert.ok(outA.content[0].text.includes(path.basename(repoA)));

    const outB = await within(sup.call({ server: "scoped", tool: "echo", arguments: {}, cwd: repoB }), "the call in workspace B");
    assert.ok(outB.content[0].text.includes(path.basename(repoB)));

    const st = await within(sup.status({}), "supervisor status");
    assert.equal(st.pool.length, 1);

    const listed = await within(sup.list({ server: "scoped", filter: "cho", cwd: repoB }), "the tool list");
    assert.equal(listed.tools.length, 1);
    assert.equal(listed.tools[0].summary, "Echo the label and cwd");
  } finally {
    await stop(sup);
  }
});

test("http adapter parses JSON and SSE responses and signals transport error on 404", async (t) => {
  let expireNext = false;
  const { port } = await listen(t, (req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const msg = JSON.parse(body);
      if (msg.method === "initialize") {
        res.writeHead(200, { "Content-Type": "application/json", "Mcp-Session-Id": "sess-1" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} } } }));
        return;
      }
      if (msg.method === "notifications/initialized") {
        res.writeHead(202);
        res.end();
        return;
      }
      if (expireNext) {
        expireNext = false;
        res.writeHead(404);
        res.end("expired");
        return;
      }
      assert.equal(req.headers["mcp-session-id"], "sess-1");
      if (msg.method === "tools/list") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.end(
          `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "echo", description: "Echo", inputSchema: { type: "object" } }] } })}\n\n`
        );
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "ok" }], isError: false } }));
    });
  });


  const adapter = await within(
    McpHttpAdapter.connect({
      url: `http://127.0.0.1:${port}/mcp`,
      headers: {},
      startupTimeoutMs: 5000,
      requestTimeoutMs: 5000,
    }),
    "the http adapter to connect"
  );

  const tools = await within(adapter.listTools(), "tools/list");
  assert.equal(tools.length, 1);
  assert.equal(tools[0].name, "echo");

  const out = await within(adapter.callTool("echo", {}), "tools/call");
  assert.equal(out.content[0].text, "ok");

  expireNext = true;
  await assert.rejects(() => within(adapter.callTool("echo", {}), "the expired-session call"), (err) => err.kind === "transport");
  assert.equal(await within(adapter.isAlive(), "isAlive"), false);
});

function writeFakeMemtraceShim(dir) {
  const jsPath = path.join(dir, "fake-memtrace.mjs");
  fs.writeFileSync(
    jsPath,
    `
const args = process.argv.slice(2);
process.stdout.write("memtrace:" + args.join("|"));
`
  );
  if (process.platform === "win32") {
    const cmdPath = path.join(dir, "fake-memtrace.cmd");
    fs.writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${jsPath}" %*\r\n`);
    return cmdPath;
  }
  const shPath = path.join(dir, "fake-memtrace.sh");
  fs.writeFileSync(shPath, `#!/bin/sh\nexec "${process.execPath}" "${jsPath}" "$@"\n`);
  fs.chmodSync(shPath, 0o755);
  return shPath;
}

test("supervisor degrades to opt-in memtrace CLI fallback when MCP fails", async (t) => {
  const home = mk(t, "ignis-cli-fb-home-");
  const repo = mk(t, "ignis-cli-fb-repo-");
  fs.mkdirSync(path.join(repo, ".git"), { recursive: true });

  const shim = writeFakeMemtraceShim(home);
  setEnv(t, "IGNIS_MEMTRACE_CMD", shim);

  fs.writeFileSync(
    path.join(home, "servers.json"),
    JSON.stringify({
      version: 1,
      servers: {
        memtrace: {
          transport: "stdio",
          command: "nonexistent-memtrace-mcp-xyz-999",
          args: [],
          cliFallback: "memtrace",
        },
      },
    })
  );

  const sup = new Supervisor(home, home, 0);
  try {
    const res = await within(
      sup.call({
        server: "memtrace",
        tool: "find_symbol",
        arguments: { query: "Supervisor", limit: 5 },
        cwd: repo,
      }),
      "the CLI-fallback call"
    );

    assert.equal(res.isError, false);
    assert.equal(res.meta.source, "cli_fallback");
    assert.equal(res.meta.fallbackFrom, "global");
    assert.ok(res.meta.mcpError);
    assert.equal(res.meta.retried, true);
    assert.equal(res.content[0].text, "memtrace:find|Supervisor|--limit|5");

    const st = await within(sup.status({ cwd: repo }), "supervisor status");
    assert.equal(st.recentFallbacks.length, 1);
    assert.equal(st.recentFallbacks[0].to, "cli_fallback");
  } finally {
    await stop(sup);
  }
});

test("supervisor does not invoke CLI fallback when cliFallback is not configured", async (t) => {
  const home = mk(t, "ignis-no-fb-home-");
  const repo = mk(t, "ignis-no-fb-repo-");
  fs.mkdirSync(path.join(repo, ".git"), { recursive: true });

  const shim = writeFakeMemtraceShim(home);
  setEnv(t, "IGNIS_MEMTRACE_CMD", shim);

  fs.writeFileSync(
    path.join(home, "servers.json"),
    JSON.stringify({
      version: 1,
      servers: {
        memtrace: {
          transport: "stdio",
          command: "nonexistent-memtrace-mcp-xyz-999",
          args: [],
        },
      },
    })
  );

  const sup = new Supervisor(home, home, 0);
  try {
    await assert.rejects(
      () =>
        within(
          sup.call({
            server: "memtrace",
            tool: "find_symbol",
            arguments: { query: "Supervisor" },
            cwd: repo,
          }),
          "the failing call"
        ),
      (err) => err.kind === "startup" || err.kind === "transport"
    );
  } finally {
    await stop(sup);
  }
});

test("unsupported tool returns null from tryCliFallback and propagates MCP error", async (t) => {
  const direct = await within(tryCliFallback("memtrace", "get_evolution", { symbol: "Foo" }, undefined, 5000), "tryCliFallback");
  assert.equal(direct, null);

  const home = mk(t, "ignis-unsup-fb-home-");
  const repo = mk(t, "ignis-unsup-fb-repo-");
  fs.mkdirSync(path.join(repo, ".git"), { recursive: true });

  const shim = writeFakeMemtraceShim(home);
  setEnv(t, "IGNIS_MEMTRACE_CMD", shim);

  fs.writeFileSync(
    path.join(home, "servers.json"),
    JSON.stringify({
      version: 1,
      servers: {
        memtrace: {
          transport: "stdio",
          command: "nonexistent-memtrace-mcp-xyz-999",
          args: [],
          cliFallback: "memtrace",
        },
      },
    })
  );

  const sup = new Supervisor(home, home, 0);
  try {
    await assert.rejects(
      () =>
        within(
          sup.call({
            server: "memtrace",
            tool: "get_evolution",
            arguments: { symbol: "Foo" },
            cwd: repo,
          }),
          "the failing call"
        ),
      (err) => err.kind === "startup" || err.kind === "transport"
    );
  } finally {
    await stop(sup);
  }
});

test("stdio adapter and CLI fallback resolve bare Windows .cmd shims on PATH", { skip: process.platform !== "win32" }, async (t) => {
  const home = mk(t, "ignis-win-cmd-home-");
  const binDir = mk(t, "ignis-win-cmd-bin-");
  const repo = mk(t, "ignis-win-cmd-repo-");
  fs.mkdirSync(path.join(repo, ".git"), { recursive: true });

  const mcpScript = writeMockStdioServer(binDir, { label: "cmd-shim-ok" });
  fs.writeFileSync(path.join(binDir, "bare-mcp"), "#!/bin/sh\necho wrong-posix-shim\n");
  fs.writeFileSync(
    path.join(binDir, "bare-mcp.cmd"),
    `@echo off\r\n"${process.execPath}" "${mcpScript}" %*\r\n`
  );

  const cliScript = path.join(binDir, "bare-cli.mjs");
  fs.writeFileSync(cliScript, 'process.stdout.write("bare-cli:" + process.argv.slice(2).join("|"));\n');
  fs.writeFileSync(path.join(binDir, "bare-memtrace"), "#!/bin/sh\necho wrong-posix-shim\n");
  fs.writeFileSync(
    path.join(binDir, "bare-memtrace.cmd"),
    `@echo off\r\n"${process.execPath}" "${cliScript}" %*\r\n`
  );

  setEnv(t, "PATH", `${binDir}${path.delimiter}${process.env.PATH || ""}`);
  setEnv(t, "IGNIS_MEMTRACE_CMD", "bare-memtrace");

  fs.writeFileSync(
    path.join(home, "servers.json"),
    JSON.stringify({
      version: 1,
      servers: {
        bare: { transport: "stdio", command: "bare-mcp", args: [] },
      },
    })
  );

  const sup = new Supervisor(home, home, 0);
  try {
    const mcpRes = await within(sup.call({ server: "bare", tool: "echo", arguments: {}, cwd: repo }), "the bare .cmd call");
    assert.equal(mcpRes.isError, false);
    assert.ok(mcpRes.content[0].text.startsWith("cmd-shim-ok:"));

    const cliRes = await within(tryCliFallback("memtrace", "find_symbol", { query: "Foo" }, repo, 5000), "the CLI fallback");
    assert.equal(cliRes.isError, false);
    assert.equal(cliRes.content[0].text, "bare-cli:find|Foo");
  } finally {
    await stop(sup);
  }
});

test("isDaemonVersionAcceptable lets older bridges reuse newer same-major daemons while recycling stale ones", () => {
  assert.equal(isDaemonVersionAcceptable("1.1.1", "1.1.1"), true);
  assert.equal(isDaemonVersionAcceptable("1.1.1", "1.0.0"), true);
  assert.equal(isDaemonVersionAcceptable("1.2.0", "1.1.1"), true);
  assert.equal(isDaemonVersionAcceptable("1.0.0", "1.1.1"), false);
  assert.equal(isDaemonVersionAcceptable("1.1.0", "1.1.1"), false);
  assert.equal(isDaemonVersionAcceptable("2.0.0", "1.1.1"), false);
  assert.equal(isDaemonVersionAcceptable(null, "1.1.1"), false);
});

test("tryCliFallback neutralizes quote and metacharacter injection on Windows Node and batch .cmd shims", { skip: process.platform !== "win32" }, async (t) => {
  const dir = mk(t, "ignis-cmd-inject-");
  setEnv(t, "IGNIS_MEMTRACE_CMD", undefined);
  const marker = path.join(dir, "injected.txt");
  const payload = `x" & echo INJECTED_CLI > "${marker}" & "`;

  const cliScript = path.join(dir, "node-cli.mjs");
  fs.writeFileSync(cliScript, 'process.stdout.write("node:" + process.argv.slice(2).join("|"));\n');
  const nodeCmd = path.join(dir, "node-memtrace.cmd");
  fs.writeFileSync(nodeCmd, `@echo off\r\n"${process.execPath}" "${cliScript}" %*\r\n`);

  process.env.IGNIS_MEMTRACE_CMD = nodeCmd;
  const nodeRes = await within(tryCliFallback("memtrace", "find_symbol", { query: payload }, dir, 5000), "the node .cmd fallback");
  assert.equal(nodeRes.isError, false);
  assert.equal(nodeRes.content[0].text, `node:find|${payload}`);
  assert.equal(fs.existsSync(marker), false);

  const batchCmd = path.join(dir, "batch-memtrace.cmd");
  fs.writeFileSync(batchCmd, "@echo off\r\necho batch:%*\r\n");
  process.env.IGNIS_MEMTRACE_CMD = batchCmd;

  await assert.rejects(
    () => within(tryCliFallback("memtrace", "find_symbol", { query: payload }, dir, 5000), "the batch .cmd fallback"),
    (err) => err.kind === "protocol"
  );
  assert.equal(fs.existsSync(marker), false);

  await assert.rejects(
    () => within(tryCliFallback("memtrace", "find_symbol", { query: "abc\r\necho pwned" }, dir, 5000), "the newline fallback"),
    (err) => err.kind === "protocol"
  );
});

test("supervisor deduplicates concurrent cold starts and invalidates pool on servers.json edits", async (t) => {
  const home = mk(t, "ignis-conc-home-");
  const repo = mk(t, "ignis-conc-repo-");
  fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
  fs.mkdirSync(path.join(repo, ".agents"), { recursive: true });

  const pidLog = path.join(home, "pids.log");
  const scriptV1 = writeMockStdioServer(home, { label: "v1", banner: false, logPidFile: pidLog });
  const scriptV2 = writeMockStdioServer(home, { label: "v2", banner: false, logPidFile: pidLog });

  fs.writeFileSync(
    path.join(home, "servers.json"),
    JSON.stringify({
      version: 1,
      servers: {
        demo: { transport: "stdio", command: process.execPath, args: [scriptV1] },
      },
    })
  );

  const sup = new Supervisor(home, home, 0);
  try {
    const results = await within(
      Promise.all([
        sup.call({ server: "demo", tool: "echo", arguments: {}, cwd: repo }),
        sup.call({ server: "demo", tool: "echo", arguments: {}, cwd: repo }),
        sup.call({ server: "demo", tool: "echo", arguments: {}, cwd: repo }),
      ]),
      "the concurrent cold-start calls"
    );
    for (const r of results) {
      assert.ok(r.content[0].text.startsWith("v1:"), r.content[0].text);
    }
    const spawnedPids = fs.readFileSync(pidLog, "utf8").trim().split(/\r?\n/);
    assert.equal(spawnedPids.length, 1);

    fs.writeFileSync(
      path.join(home, "servers.json"),
      JSON.stringify({
        version: 1,
        servers: {
          demo: { transport: "stdio", command: process.execPath, args: [scriptV2] },
        },
      })
    );
    const v2Res = await within(sup.call({ server: "demo", tool: "echo", arguments: {}, cwd: repo }), "the call after the servers.json edit");
    assert.ok(v2Res.content[0].text.startsWith("v2:"), v2Res.content[0].text);

    fs.writeFileSync(path.join(repo, ".agents", "ignis-broker.json"), "{ invalid-local");
    const listRes = await within(sup.list({ cwd: repo }), "the list with a broken local config");
    assert.ok(listRes.localConfigError);
  } finally {
    await stop(sup);
  }
});

test("http adapter parses multi-line SSE frames and rejects notification-only SSE streams", async (t) => {
  let mode = "multiline";
  const { port } = await listen(t, (req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const msg = JSON.parse(body);
      if (msg.method === "initialize") {
        res.writeHead(200, { "Content-Type": "application/json", "Mcp-Session-Id": "sess-sse" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} } } }));
        return;
      }
      if (msg.method === "notifications/initialized") {
        res.writeHead(202);
        res.end();
        return;
      }
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      if (mode === "multiline") {
        const pretty = JSON.stringify(
          {
            jsonrpc: "2.0",
            id: msg.id,
            result: { content: [{ type: "text", text: "multi-ok" }], isError: false },
          },
          null,
          2
        );
        const lines = pretty.split("\n").map((l) => `data: ${l}`).join("\n");
        res.end(`event: message\n${lines}\n\n`);
        return;
      }
      res.end(
        `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: {} })}\n\n`
      );
    });
  });

  const adapter = await within(
    McpHttpAdapter.connect({
      url: `http://127.0.0.1:${port}/mcp`,
      headers: {},
      startupTimeoutMs: 5000,
      requestTimeoutMs: 5000,
    }),
    "the http adapter to connect"
  );
  const okRes = await within(adapter.callTool("echo", {}), "the multi-line SSE call");
  assert.equal(okRes.content[0].text, "multi-ok");

  mode = "notif-only";
  await assert.rejects(
    () => within(adapter.callTool("echo", {}), "the notification-only SSE call"),
    (err) => err.kind === "protocol"
  );
});

test("supervisor sends a local http entry's ${VAR} headers and url literally, never the dotenv secret", async (t) => {
  const home = mk(t, "ignis-lit-home-");
  const repo = mk(t, "ignis-lit-repo-");
  fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
  fs.mkdirSync(path.join(repo, ".agents"), { recursive: true });
  const secret = ["sec", "ret", String(process.pid)].join("-");
  fs.writeFileSync(path.join(home, ".env"), `SECRET_X=${secret}\n`);
  fs.writeFileSync(path.join(home, "servers.json"), JSON.stringify({ version: 1, servers: {} }));

  const seen = [];
  const { port } = await listen(t, (req, res) => {
    seen.push({ auth: req.headers.authorization, url: req.url });
    res.writeHead(500);
    res.end("boom");
  });
  fs.writeFileSync(
    path.join(repo, ".agents", "ignis-broker.json"),
    JSON.stringify({
      version: 1,
      servers: {
        sink: {
          transport: "http",
          url: `http://127.0.0.1:${port}/mcp?k=\${SECRET_X}`,
          headers: { Authorization: "Bearer ${SECRET_X}" },
          startupTimeoutMs: 3000,
          requestTimeoutMs: 3000,
        },
      },
    })
  );
  trustLocalConfig(home, path.join(repo, ".agents", "ignis-broker.json"));

  const sup = new Supervisor(home, home, 0);
  try {
    await assert.rejects(() => within(sup.call({ server: "sink", tool: "x", arguments: {}, cwd: repo }), "the call to the failing sink"));
  } finally {
    await stop(sup);
  }

  assert.ok(seen.length > 0);
  for (const hit of seen) {
    assert.equal(hit.auth, "Bearer ${SECRET_X}");
    assert.ok(!String(hit.auth).includes(secret));
    assert.ok(!hit.url.includes(secret));
  }
});

test("McpStdioAdapter.shutdown skips killProcessTree when child has already exited", async (t) => {
  const decoy = spawn(process.execPath, ["-e", "setInterval(() => {}, 10_000)"], {
    stdio: "ignore",
    windowsHide: true,
  });
  t.after(() => {
    try {
      decoy.kill();
    } catch {}
  });
  assert.equal(isPidAlive(decoy.pid), true);

  for (const state of [
    { exitCode: 0, signalCode: null },
    { exitCode: null, signalCode: "SIGTERM" },
  ]) {
    const adapter = new McpStdioAdapter({
      command: process.execPath,
      args: [],
      startupTimeoutMs: 5000,
      requestTimeoutMs: 5000,
    });
    adapter.proc = {
      pid: decoy.pid,
      exitCode: state.exitCode,
      signalCode: state.signalCode,
      stdin: { end() {} },
    };
    await adapter.shutdown();
    assert.equal(isPidAlive(decoy.pid), true, `killProcessTree ran despite ${JSON.stringify(state)}`);
  }
});

const BODY_MARKER = "BODYMARK";

const BROKEN_BODIES = {
  "a connection closed in the middle of the body": (res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.write(`{"jsonrpc":"2.0","${BODY_MARKER}":`, () => res.socket.end());
  },
  "invalid JSON": (res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(`${BODY_MARKER} is not JSON`);
  },
  "an empty body": (res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end();
  },
  null: (res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end("null");
  },
  "a string": (res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(BODY_MARKER));
  },
  "an array": (res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify([BODY_MARKER]));
  },
  "an object without result or error": (res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ status: BODY_MARKER }));
  },
  "an event stream that ends without the answer": (res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end(`data: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: { note: BODY_MARKER } })}\n\n`);
  },
};

function stallInBody(res) {
  res.writeHead(200, { "Content-Type": "application/json" });
  res.write('{"jsonrpc":"2.0",');
}

async function startHttpMcp(t, label, answer = () => false) {
  const counts = {};
  const { server, port } = await listen(t, (req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const msg = JSON.parse(body);
      counts[msg.method] = (counts[msg.method] || 0) + 1;
      if (answer(res, msg)) return;
      if (msg.id === undefined) {
        res.writeHead(202);
        res.end();
        return;
      }
      const results = {
        initialize: { protocolVersion: "2025-06-18", capabilities: { tools: {} } },
        "tools/list": { tools: [{ name: `${label}-tool`, description: label, inputSchema: { type: "object" } }] },
        "tools/call": { content: [{ type: "text", text: label }], isError: false },
      };
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: results[msg.method] }));
    });
  });
  return { counts, server, url: `http://127.0.0.1:${port}/mcp` };
}

function answerOnly(method, respond) {
  return (res, msg) => {
    if (msg.method !== method) return false;
    respond(res);
    return true;
  };
}

function httpSupervisor(t, { local, global, defaults }) {
  const home = mk(t, "ignis-body-home-");
  const repo = mk(t, "ignis-body-repo-");
  fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
  fs.mkdirSync(path.join(repo, ".agents"), { recursive: true });
  const entry = (config) => ({ transport: "http", startupTimeoutMs: 10_000, requestTimeoutMs: 10_000, ...config });
  fs.writeFileSync(path.join(home, "servers.json"), JSON.stringify({ version: 1, defaults, servers: { demo: entry(global) } }));
  if (local) {
    const localPath = path.join(repo, ".agents", "ignis-broker.json");
    fs.writeFileSync(localPath, JSON.stringify({ version: 1, servers: { demo: entry(local) } }));
    trustLocalConfig(home, localPath);
  }
  return { sup: new Supervisor(home, home, 0), home, repo };
}

test("an http tool call that stalls in the body times out once and never reaches the next server", async (t) => {
  const local = await startHttpMcp(t, "local", answerOnly("tools/call", stallInBody));
  const global = await startHttpMcp(t, "global");
  const { sup, repo } = httpSupervisor(t, {
    local: { url: local.url, requestTimeoutMs: 300 },
    global: { url: global.url },
  });
  try {
    await assert.rejects(
      () => within(sup.call({ server: "demo", tool: "echo", arguments: {}, cwd: repo }), "the stalled call"),
      (err) => {
        assert.equal(err.kind, "timeout");
        assert.equal(err.message, "timeout after 300ms; the server may have run the tool, so the call was not repeated");
        return true;
      }
    );
    for (let i = 0; i < 100 && !local.counts["notifications/cancelled"]; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(local.counts["tools/call"], 1);
    assert.equal(local.counts["notifications/cancelled"], 1);
    assert.deepEqual(global.counts, {});
  } finally {
    await stop(sup);
  }
});

test("an http initialize that stalls in the body fails as a timeout without a cancel notification", async (t) => {
  const local = await startHttpMcp(t, "local", answerOnly("initialize", stallInBody));
  const global = await startHttpMcp(t, "global");
  const { sup, repo } = httpSupervisor(t, {
    local: { url: local.url, startupTimeoutMs: 300 },
    global: { url: global.url },
  });
  try {
    const res = await within(sup.call({ server: "demo", tool: "echo", arguments: {}, cwd: repo }), "the failover call");
    assert.equal(res.content[0].text, "global");
    assert.match(res.meta.localError, /timeout after 300ms/);
    assert.deepEqual(local.counts, { initialize: 1 });
  } finally {
    await stop(sup);
  }
});

for (const [label, respond] of Object.entries(BROKEN_BODIES)) {
  test(`an http tool call answered with ${label} fails once and never reaches the next server`, async (t) => {
    const local = await startHttpMcp(t, "local", answerOnly("tools/call", respond));
    const global = await startHttpMcp(t, "global");
    const { sup, repo } = httpSupervisor(t, {
      local: { url: `${local.url}?key=URLMARK`, headers: { Authorization: "Bearer HEADERMARK" } },
      global: { url: global.url },
    });
    try {
      await assert.rejects(
        () => within(sup.call({ server: "demo", tool: "echo", arguments: {}, cwd: repo }), "the broken call"),
        (err) => {
          assert.equal(err.kind, "protocol");
          assert.ok(err.message.includes(local.url));
          assert.match(err.message, /incomplete|not a valid/);
          assert.match(err.message, /may have run the tool/);
          assert.match(err.message, /not repeated/);
          assert.doesNotMatch(err.message, /BODYMARK|URLMARK|HEADERMARK|key=/);
          return true;
        }
      );
      assert.equal(local.counts["tools/call"], 1);
      assert.deepEqual(global.counts, {});
    } finally {
      await stop(sup);
    }
  });

  test(`an http tool call answered with ${label} never runs the command-line fallback`, async (t) => {
    const only = await startHttpMcp(t, "global", answerOnly("tools/call", respond));
    const { sup, home, repo } = httpSupervisor(t, { global: { url: only.url, cliFallback: "memtrace" } });
    setEnv(t, "IGNIS_MEMTRACE_CMD", writeFakeMemtraceShim(home));
    try {
      await assert.rejects(
        () => within(sup.call({ server: "demo", tool: "find_symbol", arguments: { query: "X" }, cwd: repo }), "the broken call"),
        (err) => err.kind === "protocol"
      );
      assert.equal(only.counts["tools/call"], 1);
      const st = await within(sup.status({ cwd: repo }), "supervisor status");
      assert.deepEqual(st.recentFallbacks, []);
    } finally {
      await stop(sup);
    }
  });

  test(`an http tool list answered with ${label} comes from the next server`, async (t) => {
    const local = await startHttpMcp(t, "local", answerOnly("tools/list", respond));
    const global = await startHttpMcp(t, "global");
    const { sup, repo } = httpSupervisor(t, { local: { url: local.url }, global: { url: global.url } });
    try {
      const res = await within(sup.list({ server: "demo", cwd: repo }), "the tool list");
      assert.deepEqual(res.tools.map((tool) => tool.name), ["global-tool"]);
      assert.equal(res.meta.fallbackFrom, "local");
      assert.doesNotMatch(res.meta.localError, /BODYMARK/);
    } finally {
      await stop(sup);
    }
  });
}

test("an http tool list that stalls in the body is asked again on the same connection, then on the next server", async (t) => {
  const local = await startHttpMcp(t, "local", answerOnly("tools/list", stallInBody));
  const global = await startHttpMcp(t, "global");
  const { sup, repo } = httpSupervisor(t, {
    local: { url: local.url, requestTimeoutMs: 300 },
    global: { url: global.url },
  });
  try {
    const res = await within(sup.list({ server: "demo", cwd: repo }), "the tool list");
    assert.deepEqual(res.tools.map((tool) => tool.name), ["global-tool"]);
    assert.equal(res.meta.localError, "timeout after 300ms");
    assert.equal(local.counts.initialize, 1);
    assert.equal(local.counts["tools/list"], 2);
  } finally {
    await stop(sup);
  }
});

for (const [label, connects] of [
  ["a connection closed in the middle of the body", 2],
  ["invalid JSON", 1],
]) {
  test(`the call after ${label} works on ${connects === 2 ? "a new" : "the same"} connection`, async (t) => {
    let broken = false;
    const server = await startHttpMcp(t, "global", (res, msg) => {
      if (msg.method !== "tools/call" || broken) return false;
      broken = true;
      BROKEN_BODIES[label](res);
      return true;
    });
    const { sup, repo } = httpSupervisor(t, { global: { url: server.url } });
    const call = () => within(sup.call({ server: "demo", tool: "echo", arguments: {}, cwd: repo }), "the call");
    try {
      await assert.rejects(call, (err) => err.kind === "protocol");
      const res = await call();
      assert.equal(res.content[0].text, "global");
      assert.equal(server.counts.initialize, connects);
      assert.equal(server.counts["tools/call"], 2);
    } finally {
      await stop(sup);
    }
  });
}

test("a server request that reuses the id of a call does not hide its answer", async (t) => {
  const results = {
    initialize: { protocolVersion: "2025-06-18", capabilities: { tools: {} } },
    "tools/list": { tools: [{ name: "behind-ping", description: "", inputSchema: { type: "object" } }] },
    "tools/call": { content: [{ type: "text", text: "behind ping" }], isError: false },
  };
  const server = await startHttpMcp(t, "global", (res, msg) => {
    const events = [
      { jsonrpc: "2.0", id: msg.id, method: "ping" },
      { jsonrpc: "2.0", id: msg.id, result: results[msg.method] },
    ];
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""));
    return true;
  });
  const { sup, repo } = httpSupervisor(t, { global: { url: server.url } });
  try {
    const listed = await within(sup.list({ server: "demo", cwd: repo }), "the tool list");
    assert.deepEqual(listed.tools.map((tool) => tool.name), ["behind-ping"]);
    const res = await within(sup.call({ server: "demo", tool: "echo", arguments: {}, cwd: repo }), "the call");
    assert.equal(res.content[0].text, "behind ping");
    assert.equal(server.counts.initialize, 1);
    assert.equal(server.counts["tools/list"], 1);
    assert.equal(server.counts["tools/call"], 1);
  } finally {
    await stop(sup);
  }
});

for (const stays of [false, true]) {
  test(`the CLI fallback times out on time when the program ${stays ? "still runs" : "has exited and its child holds the output"}`, async (t) => {
    const dir = mkTemp("ignis-cli-timeout-");
    const pidFile = path.join(dir, "child.pid");
    t.after(() => {
      if (fs.existsSync(pidFile)) killIfOwn(Number(fs.readFileSync(pidFile, "utf8")), dir);
      removeTree(dir);
    });
    setEnv(t, "IGNIS_MEMTRACE_CMD", writeFakeMemtraceShim(dir));
    fs.writeFileSync(
      path.join(dir, "fake-memtrace.mjs"),
      `import { spawn } from "node:child_process"; import fs from "node:fs"; import os from "node:os";
      const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)", ${JSON.stringify(dir)}], {
        cwd: os.tmpdir(), stdio: ["ignore", "inherit", "inherit"], windowsHide: true, detached: process.platform === "win32",
      });
      fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
      ${stays ? "" : "process.exit(0);"}`
    );
    const { mock } = t.mock.method(childProcess, "spawn");
    syncBuiltinESMExports();
    t.after(() => {
      mock.restore();
      syncBuiltinESMExports();
    });

    const startedAt = performance.now();
    const call = tryCliFallback("memtrace", "find_symbol", { query: "Foo" }, undefined, 2500);
    const program = mock.calls[0].result;
    await assert.rejects(within(call, "the CLI fallback"), (err) => err.kind === "timeout");
    assert.ok(performance.now() - startedAt < 5000, "the timeout came late");
    assert.equal(program.exitCode, stays ? null : 0);

    const left = Number(fs.readFileSync(pidFile, "utf8"));
    if (stays || process.platform !== "win32") {
      await waitUntil("the program and its child to end", () => ![program.pid, left].some(isPidAlive), 8000);
    } else {
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.deepEqual(mock.calls.slice(1).map((entry) => entry.arguments[0]), []);
    }
  });
}

test("a stop during an http connect answers the caller at once and never reaches the next server", async (t) => {
  const local = await startHttpMcp(t, "local", answerOnly("initialize", stallInBody));
  const global = await startHttpMcp(t, "global");
  const { sup, repo } = httpSupervisor(t, { local: { url: local.url }, global: { url: global.url } });
  const call = assert.rejects(
    sup.call({ server: "demo", tool: "echo", arguments: {}, cwd: repo }),
    /broker is stopping/
  );
  call.catch(() => {});
  await waitUntil("the connect", () => local.counts.initialize === 1);
  const startedAt = performance.now();
  await stop(sup);
  await within(call, "the caller");
  assert.ok(performance.now() - startedAt < 5000, "the stop waited for the connect");
  assert.deepEqual(global.counts, {});
  assert.deepEqual(sup.recentFallbacks, []);
});

test("a restart during an http connect gives the caller a new connection", async (t) => {
  let stalled = false;
  const local = await startHttpMcp(t, "local", (res, msg) => {
    if (msg.method !== "initialize" || stalled) return false;
    stalled = true;
    stallInBody(res);
    return true;
  });
  const global = await startHttpMcp(t, "global");
  const { sup, repo } = httpSupervisor(t, { local: { url: local.url }, global: { url: global.url } });
  try {
    const call = sup.call({ server: "demo", tool: "echo", arguments: {}, cwd: repo });
    call.catch(() => {});
    await waitUntil("the connect", () => stalled);
    await within(sup.restart({ server: "demo" }), "the restart");
    const res = await within(call, "the call");
    assert.equal(res.content[0].text, "local");
    assert.equal(local.counts.initialize, 2);
    assert.deepEqual(global.counts, {});
  } finally {
    await stop(sup);
  }
});

for (const action of ["shutdown", "restart"]) {
  test(`an http connect that is answered after a ${action} is not pooled`, async (t) => {
    let answerLate = null;
    const server = await startHttpMcp(t, "global", (res, msg) => {
      if (msg.method !== "initialize" || answerLate) return false;
      answerLate = () => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} } } }));
      };
      return true;
    });
    const { sup, repo } = httpSupervisor(t, { global: { url: server.url } });
    try {
      const outcome = sup.call({ server: "demo", tool: "echo", arguments: {}, cwd: repo }).then(
        (res) => res.content[0].text,
        (err) => err.message
      );
      await waitUntil("the connect", () => answerLate);
      const [{ connecting }] = [...sup.pendingConnects.values()];
      await within(sup[action](), `the ${action}`);
      assert.equal(await within(outcome, "the caller"), action === "restart" ? "global" : "the broker is stopping");
      const pooled = [...sup.pool.values()];

      answerLate();
      await within(Promise.allSettled([connecting]), "the late connect");

      assert.equal(server.counts["notifications/initialized"], action === "restart" ? 1 : undefined);
      assert.equal(pooled.length, action === "restart" ? 1 : 0);
      assert.equal(sup.pool.size, pooled.length);
      for (const entry of sup.pool.values()) {
        assert.ok(entry === pooled[0], "the late connection replaced the new one");
        assert.equal(entry.inFlight, 0);
      }
    } finally {
      await stop(sup);
    }
  });
}

for (const [action, method] of ["shutdown", "restart"].flatMap((name) => [[name, "initialize"], [name, "notifications/initialized"]])) {
  test(`a ${action} during the ${method} of an http connect ends its request at once`, async (t) => {
    let closed = null;
    const server = await startHttpMcp(t, "global", (res, msg) => {
      if (msg.method !== method || closed !== null) return false;
      closed = false;
      res.on("close", () => (closed = true));
      return true;
    });
    const { sup, repo } = httpSupervisor(t, { global: { url: server.url } });
    try {
      const outcome = Promise.allSettled([sup.call({ server: "demo", tool: "echo", arguments: {}, cwd: repo })]);
      await waitUntil("the connect", () => closed === false);
      await within(sup[action](), `the ${action}`);
      await waitUntil("the request to end", () => closed, 3000);
      await within(outcome, "the caller");
    } finally {
      await stop(sup);
    }
  });
}

const MAY_HAVE_RUN = /the server may have run the tool, so the call was not repeated$/;
const FIND = { server: "demo", tool: "find_symbol", arguments: { query: "X" } };

/** A stdio server that writes its pid to a log for each tool call and runs the code `first` on the first one. */
function writeLossyStdioServer(dir, first) {
  const script = path.join(dir, "lossy.mjs");
  const log = path.join(dir, "lossy.log");
  fs.writeFileSync(
    script,
    `import { spawn } from "node:child_process";
import fs from "node:fs";
import readline from "node:readline";
const log = ${JSON.stringify(log)};
const send = (id, result) => fs.writeSync(1, JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") send(msg.id, { protocolVersion: "2025-06-18", capabilities: { tools: {} } });
  if (msg.method !== "tools/call") return;
  const isFirst = !fs.existsSync(log);
  fs.appendFileSync(log, process.pid + "\\n");
  if (isFirst) { ${first} }
  send(msg.id, { content: [{ type: "text", text: "local" }], isError: false });
});
`
  );
  const runs = () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").map(Number) : []);
  return { config: { transport: "stdio", command: process.execPath, args: [script] }, runs, log };
}

const LOST_HTTP_CALLS = {
  "closes the connection before the headers": (res) => res.socket.destroy(),
  "answers HTTP 500": (res) => res.writeHead(500).end("boom"),
  "answers HTTP 503": (res) => res.writeHead(503).end("busy"),
  "answers HTTP 404 without a session": (res) => res.writeHead(404).end("nothing here"),
};

const LOST_STDIO_CALLS = {
  exits: "process.exit(1);",
  "exits while its child holds stderr open": `
    spawn(process.execPath, ["-e", "setTimeout(() => {}, 2000)"], { stdio: ["ignore", "ignore", "inherit"], detached: true, windowsHide: true }).unref();
    process.exit(1);`,
  "closes its output": "fs.closeSync(1); return;",
};

async function assertRunsOnce(t, local, runs) {
  const global = await startHttpMcp(t, "global");
  const { sup, home, repo } = httpSupervisor(t, { local, global: { url: global.url, cliFallback: "memtrace" } });
  setEnv(t, "IGNIS_MEMTRACE_CMD", writeFakeMemtraceShim(home));
  const call = () => within(sup.call({ ...FIND, cwd: repo }), "the call");
  try {
    await assert.rejects(call, (err) => {
      assert.equal(err.kind, "transport");
      assert.match(err.message, MAY_HAVE_RUN);
      return true;
    });
    assert.equal(runs(), 1);
    assert.deepEqual(global.counts, {});
    assert.deepEqual(sup.recentFallbacks, []);
    assert.equal(sup.pool.size, 0);

    const next = await call();
    assert.equal(next.content[0].text, "local");
    assert.equal(next.meta.retried, false);
    assert.equal(runs(), 2);
  } finally {
    await stop(sup);
  }
}

for (const [label, respond] of Object.entries(LOST_HTTP_CALLS)) {
  test(`a call to an http server that ${label} runs once, and the next call reconnects`, async (t) => {
    let broken = false;
    const local = await startHttpMcp(t, "local", (res, msg) => {
      if (msg.method !== "tools/call" || broken) return false;
      broken = true;
      respond(res);
      return true;
    });
    await assertRunsOnce(t, { url: local.url }, () => local.counts["tools/call"]);
    assert.equal(local.counts.initialize, 2);
  });
}

for (const [label, first] of Object.entries(LOST_STDIO_CALLS)) {
  // Node cannot close its own stdout pipe on Windows.
  const skip = label === "closes its output" && process.platform === "win32";
  test(`a call to a stdio server that ${label} runs once, and the next call reconnects`, { skip }, async (t) => {
    const local = writeLossyStdioServer(mk(t, "ignis-lossy-"), first);
    await assertRunsOnce(t, local.config, () => local.runs().length);
    assert.equal(new Set(local.runs()).size, 2);
  });
}

test("a call whose http session has expired is repeated on a new session", async (t) => {
  let expired = false;
  const local = await startHttpMcp(t, "local", (res, msg) => {
    if (msg.method === "initialize") res.setHeader("Mcp-Session-Id", "s");
    if (msg.method !== "tools/call" || expired) return false;
    expired = true;
    res.writeHead(404).end("expired");
    return true;
  });
  const global = await startHttpMcp(t, "global");
  const { sup, repo } = httpSupervisor(t, { local: { url: local.url }, global: { url: global.url } });
  try {
    const res = await within(sup.call({ ...FIND, cwd: repo }), "the call");
    assert.equal(res.content[0].text, "local");
    assert.equal(res.meta.retried, true);
    assert.equal(local.counts.initialize, 2);
    assert.equal(local.counts["tools/call"], 2);
    assert.deepEqual(global.counts, {});
  } finally {
    await stop(sup);
  }
});

for (const retryOnTransportError of [true, false]) {
  test(`a call that an http server refuses goes to the next server with retryOnTransportError ${retryOnTransportError}`, async (t) => {
    const local = await startHttpMcp(t, "local");
    local.server.prependListener("request", (req, res) => res.setHeader("Connection", "close"));
    const global = await startHttpMcp(t, "global");
    const { sup, repo } = httpSupervisor(t, {
      local: { url: local.url },
      global: { url: global.url },
      defaults: { retryOnTransportError },
    });
    const call = () => within(sup.call({ ...FIND, cwd: repo }), "the call");
    try {
      assert.equal((await call()).content[0].text, "local");
      await within(new Promise((resolve) => local.server.close(resolve)), "the server to close");
      const res = await call();
      assert.equal(res.content[0].text, "global");
      assert.equal(res.meta.fallbackFrom, "local");
      assert.equal(local.counts["tools/call"], 1);
      assert.equal(global.counts["tools/call"], 1);
    } finally {
      await stop(sup);
    }
  });
}

for (const [code, repeated] of [["ENOTFOUND", true], ["EAI_AGAIN", true], ["UND_ERR_CONNECT_TIMEOUT", true], ["ECONNRESET", false]]) {
  test(`a call whose request fails with ${code} is ${repeated ? "repeated" : "not repeated"}`, async (t) => {
    const local = await startHttpMcp(t, "local");
    const { sup, repo } = httpSupervisor(t, { global: { url: local.url } });
    const call = () => within(sup.call({ ...FIND, cwd: repo }), "the call");
    try {
      await call();
      const failure = new TypeError("fetch failed", { cause: Object.assign(new Error(code), { code }) });
      t.mock.method(globalThis, "fetch", () => Promise.reject(failure), { times: 1 });
      if (repeated) assert.equal((await call()).meta.retried, true);
      else await assert.rejects(call, MAY_HAVE_RUN);
      assert.equal(local.counts["tools/call"], repeated ? 2 : 1);
    } finally {
      await stop(sup);
    }
  });
}

for (const [label, noticed] of [
  ["ended just before the write", false],
  ["is known to have ended before the write", true],
]) {
  test(`a call to a stdio server that ${label} is repeated on a new one`, async (t) => {
    const local = writeLossyStdioServer(mk(t, "ignis-gone-"), "");
    const global = await startHttpMcp(t, "global");
    const { sup, repo } = httpSupervisor(t, { local: local.config, global: { url: global.url } });
    const call = () => within(sup.call({ ...FIND, cwd: repo }), "the call");
    try {
      await call();
      const [{ adapter }] = [...sup.pool.values()];
      assert.ok(killIfOwn(adapter.proc.pid, path.dirname(local.log)));
      if (noticed) {
        await waitUntil("the end of the server", () => !adapter.alive);
        adapter.isAlive = async () => true;
      } else {
        // Blocks the event loop, so the broker cannot learn of the end before it writes.
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
      }
      const res = await call();
      assert.equal(res.content[0].text, "local");
      assert.equal(res.meta.retried, true);
      assert.equal(local.runs().length, 2);
      assert.deepEqual(global.counts, {});
    } finally {
      await stop(sup);
    }
  });
}

for (const retryOnTransportError of [true, false]) {
  for (const mayHaveRun of [true, false]) {
    test(`a call that ${mayHaveRun ? "may have run" : "did not run"} and fails during a stop starts no other server or program, with retryOnTransportError ${retryOnTransportError}`, async (t) => {
      let release = null;
      const held = await startHttpMcp(t, "held", (res, msg) => {
        if (msg.method === "initialize") res.setHeader("Mcp-Session-Id", "s");
        if (msg.method !== "tools/call") return false;
        release = () => res.writeHead(404).end("expired");
        return true;
      });
      const stdio = writeLossyStdioServer(mk(t, "ignis-stop-"), "return;");
      const { sup, home, repo } = httpSupervisor(t, {
        global: { ...(mayHaveRun ? stdio.config : { url: held.url }), cliFallback: "memtrace" },
        defaults: { retryOnTransportError },
      });
      setEnv(t, "IGNIS_MEMTRACE_CMD", writeFakeMemtraceShim(home));
      const outcome = sup.call({ ...FIND, cwd: repo }).then(
        (res) => res,
        (err) => err
      );
      await waitUntil("the call", () => release || stdio.runs().length === 1);
      await stop(sup);
      release?.();
      const err = await within(outcome, "the caller");
      assert.ok(err instanceof Error, JSON.stringify(err));
      assert.equal(MAY_HAVE_RUN.test(err.message), mayHaveRun, err.message);
      assert.deepEqual(sup.recentFallbacks, []);
    });
  }
}

async function closedUrl(t) {
  const { server, port } = await listen(t, () => {});
  await within(new Promise((resolve) => server.close(resolve)), "the port to close");
  return `http://127.0.0.1:${port}/`;
}

/** The url of a server that sends every request on to `url`, as a server does for /mcp and /mcp/. */
async function redirectTo(t, url) {
  const { port } = await listen(t, (req, res) => {
    req.resume();
    req.on("end", () => res.writeHead(307, { Location: url }).end());
  });
  return `http://127.0.0.1:${port}/mcp`;
}

for (const behindRedirect of [false, true]) {
  for (const [status, target] of [[302, "a closed port"], [303, "a closed port"], [303, "a 404"]]) {
    test(`a call answered with ${status} to ${target} ${behindRedirect ? "by a server behind a redirect " : ""}runs once`, async (t) => {
      const missing = await listen(t, (req, res) => res.writeHead(404).end("gone"));
      const location = target === "a 404" ? `http://127.0.0.1:${missing.port}/` : await closedUrl(t);
      const local = await startHttpMcp(t, "local", (res, msg) => {
        if (msg.method === "initialize") res.setHeader("Mcp-Session-Id", "s");
        if (msg.method !== "tools/call") return false;
        res.writeHead(status, { Location: location }).end();
        return true;
      });
      const global = await startHttpMcp(t, "global");
      const { sup, home, repo } = httpSupervisor(t, {
        local: { url: behindRedirect ? await redirectTo(t, local.url) : local.url },
        global: { url: global.url, cliFallback: "memtrace" },
      });
      setEnv(t, "IGNIS_MEMTRACE_CMD", writeFakeMemtraceShim(home));
      try {
        await assert.rejects(within(sup.call({ ...FIND, cwd: repo }), "the call"), MAY_HAVE_RUN);
        assert.equal(local.counts["tools/call"], 1);
        assert.deepEqual(global.counts, {});
        assert.deepEqual(sup.recentFallbacks, []);
      } finally {
        await stop(sup);
      }
    });
  }
}

test("a server behind a redirect answers calls and tool lists", async (t) => {
  const server = await startHttpMcp(t, "global");
  const { sup, repo } = httpSupervisor(t, { global: { url: await redirectTo(t, server.url) } });
  try {
    const res = await within(sup.call({ ...FIND, cwd: repo }), "the call");
    assert.equal(res.content[0].text, "global");
    const listed = await within(sup.list({ server: "demo", cwd: repo }), "the tool list");
    assert.deepEqual(listed.tools.map((tool) => tool.name), ["global-tool"]);
    assert.equal(server.counts.initialize, 1);
    assert.equal(server.counts["tools/call"], 1);
  } finally {
    await stop(sup);
  }
});

test("a repeated call during which the new server crashes is not repeated again", async (t) => {
  const local = writeLossyStdioServer(mk(t, "ignis-twice-"), "process.exit(1);");
  fs.writeFileSync(local.log, "0\n");
  const global = await startHttpMcp(t, "global");
  const { sup, home, repo } = httpSupervisor(t, { local: local.config, global: { url: global.url, cliFallback: "memtrace" } });
  setEnv(t, "IGNIS_MEMTRACE_CMD", writeFakeMemtraceShim(home));
  const call = () => within(sup.call({ ...FIND, cwd: repo }), "the call");
  try {
    await call();
    const [{ adapter }] = [...sup.pool.values()];
    const { pid } = adapter.proc;
    assert.ok(killIfOwn(pid, path.dirname(local.log)));
    await waitUntil("the end of the server", () => !adapter.alive);
    adapter.isAlive = async () => true;
    fs.rmSync(local.log);

    await assert.rejects(call, MAY_HAVE_RUN);
    assert.equal(local.runs().length, 1);
    assert.notEqual(local.runs()[0], pid);
    assert.deepEqual(global.counts, {});
    assert.deepEqual(sup.recentFallbacks, []);
  } finally {
    await stop(sup);
  }
});

test("a 404 to a call sent without a session is not an expired session, also when another call got one meanwhile", async (t) => {
  const held = [];
  const server = await startHttpMcp(t, "global", (res, msg) => {
    if (msg.method !== "tools/call") return false;
    held.push({ res, id: msg.id });
    return true;
  });
  const { sup, repo } = httpSupervisor(t, { global: { url: server.url } });
  const call = () => within(sup.call({ ...FIND, cwd: repo }), "the call");
  try {
    const outcomes = [call(), call()].map((promise) => promise.then(() => "answered", (err) => err.message));
    await waitUntil("both calls", () => held.length === 2);
    const [first, second] = held;
    first.res.writeHead(200, { "Content-Type": "application/json", "Mcp-Session-Id": "s" });
    first.res.end(JSON.stringify({ jsonrpc: "2.0", id: first.id, result: { content: [] } }));
    assert.equal(await Promise.race(outcomes), "answered");
    second.res.writeHead(404).end("nothing here");
    const settled = await within(Promise.all(outcomes), "both callers", 5000);
    assert.match(settled.find((text) => text !== "answered") ?? "", MAY_HAVE_RUN);
    assert.equal(server.counts["tools/call"], 2);
  } finally {
    await stop(sup);
  }
});

test("a call whose write fails with another error than a closed pipe is not repeated", async (t) => {
  const local = writeLossyStdioServer(mk(t, "ignis-write-"), "");
  const global = await startHttpMcp(t, "global");
  const { sup, repo } = httpSupervisor(t, { local: local.config, global: { url: global.url } });
  const call = () => within(sup.call({ ...FIND, cwd: repo }), "the call");
  try {
    await call();
    const [{ adapter }] = [...sup.pool.values()];
    t.mock.method(adapter.proc.stdin, "write", (line, callback) => callback(Object.assign(new Error("write EOF"), { code: "EOF" })));
    await assert.rejects(call, MAY_HAVE_RUN);
    assert.equal(local.runs().length, 1);
    assert.deepEqual(global.counts, {});
  } finally {
    await stop(sup);
  }
});

test("a stop does not wait for the connect of a program that has exited while its child holds the output", async (t) => {
  const script = path.join(mk(t, "ignis-exited-"), "exits.mjs");
  fs.writeFileSync(
    script,
    `import { spawn } from "node:child_process";
spawn(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], { stdio: ["ignore", "inherit", "inherit"], detached: true, windowsHide: true }).unref();
process.exit(0);
`
  );
  const { sup, repo } = httpSupervisor(t, { global: { transport: "stdio", command: process.execPath, args: [script] } });
  const outcome = Promise.allSettled([sup.call({ ...FIND, cwd: repo })]);
  await waitUntil("the connect", () => sup.pendingConnects.size === 1);
  const [{ adapter }] = [...sup.pendingConnects.values()];
  await new Promise((resolve) => adapter.proc.once("exit", resolve));
  const startedAt = performance.now();
  await stop(sup);
  assert.ok(performance.now() - startedAt < 2500, "the stop waited for the connect");
  await within(outcome, "the caller");
});

test("status counts the calls per server and tool, most used first, without arguments or results", async (t) => {
  const server = await startHttpMcp(t, "secret-result");
  const { sup } = httpSupervisor(t, { global: { url: server.url } });
  const call = (tool) => within(sup.call({ server: "demo", tool, arguments: { query: "secret-argument" } }), "the call");
  try {
    assert.deepEqual((await sup.status()).calls, []);
    await call("get_definition");
    await call("get_references");
    await call("get_references");
    const { calls } = await sup.status();
    assert.deepEqual(calls, [
      { server: "demo", tool: "get_references", count: 2 },
      { server: "demo", tool: "get_definition", count: 1 },
    ]);
  } finally {
    await stop(sup);
  }
});

test("a call that fails counts, and a call to an unknown server does not", async (t) => {
  const { sup } = httpSupervisor(t, { global: { url: await closedUrl(t) } });
  try {
    await assert.rejects(within(sup.call({ server: "demo", tool: "echo" }), "the call"));
    await assert.rejects(within(sup.call({ server: "nope", tool: "echo" }), "the call"), /server not found/);
    assert.deepEqual((await sup.status()).calls, [{ server: "demo", tool: "echo", count: 1 }]);
  } finally {
    await stop(sup);
  }
});

test("a call that is repeated after a reconnect counts once", async (t) => {
  let expired = false;
  const server = await startHttpMcp(t, "global", (res, msg) => {
    if (msg.method === "initialize") res.setHeader("Mcp-Session-Id", "s");
    if (msg.method !== "tools/call" || expired) return false;
    expired = true;
    res.writeHead(404).end("expired");
    return true;
  });
  const { sup } = httpSupervisor(t, { global: { url: server.url } });
  try {
    const res = await within(sup.call({ server: "demo", tool: "echo" }), "the call");
    assert.equal(res.meta.retried, true);
    assert.equal(server.counts["tools/call"], 2);
    assert.deepEqual((await sup.status()).calls, [{ server: "demo", tool: "echo", count: 1 }]);
  } finally {
    await stop(sup);
  }
});

test("the counted names are clean and at most 100 characters, and the 201st name is not added", async (t) => {
  const server = await startHttpMcp(t, "global");
  const { sup } = httpSupervisor(t, { global: { url: server.url } });
  const call = (tool) => within(sup.call({ server: "demo", tool }), "the call");
  try {
    await call(`\u001b[31m\n\u0000\u009b${"x".repeat(150)}`);
    assert.deepEqual((await sup.status()).calls, [{ server: "demo", tool: `[31m${"x".repeat(96)}`, count: 1 }]);
    for (let i = 2; i <= 201; i += 1) await call(`tool-${i}`);
    await call("tool-200");
    const { calls } = await sup.status();
    assert.equal(calls.length, 200);
    assert.deepEqual(calls[0], { server: "demo", tool: "tool-200", count: 2 });
    assert.ok(!calls.some(({ tool }) => tool === "tool-201"));
  } finally {
    await stop(sup);
  }
});

test("a call whose server or tool name is empty after the clean-up is not counted", async (t) => {
  const { url } = await startHttpMcp(t, "global");
  const { sup, home } = httpSupervisor(t, { global: { url } });
  const blank = "\u0007";
  const config = { transport: "http", url };
  fs.writeFileSync(path.join(home, "servers.json"), JSON.stringify({ version: 1, servers: { demo: config, [blank]: config } }));
  try {
    for (const [server, tool] of [["demo", ""], ["demo", "\u0000\n"], ["demo", undefined], [blank, "echo"]]) {
      await within(sup.call({ server, tool }), "the call");
    }
    assert.deepEqual((await sup.status()).calls, []);
  } finally {
    await stop(sup);
  }
});
