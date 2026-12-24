import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { McpStdioAdapter, redactSecrets } from "../scripts/broker/adapters.mjs";
import { Supervisor } from "../scripts/broker/supervisor.mjs";
import { isPidAlive } from "../scripts/broker/lifecycle.mjs";
import { trustLocalConfig } from "../scripts/broker/trust.mjs";
import { describeRun, isolatedEnv, killIfOwn, mkTemp, writeMockStdioServer } from "./helpers.mjs";

const rand = () => String(Math.floor(Math.random() * 1e9)).padStart(9, "0");
const mkSecret = (label) => "sec" + "ret-" + label + "-" + rand();

function setup(t) {
  const home = mkTemp("ignis-red-home-");
  const repo = mkTemp("ignis-red-repo-");
  fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
  fs.mkdirSync(path.join(repo, ".agents"), { recursive: true });
  const saved = { h: process.env.IGNIS_BROKER_HOME, d: process.env.IGNIS_BROKER_DATA };
  process.env.IGNIS_BROKER_HOME = home;
  process.env.IGNIS_BROKER_DATA = home;
  const sup = new Supervisor(home, home, 0);
  const servers = [];
  t.after(async () => {
    await sup.shutdown();
    for (const s of servers) {
      s.closeAllConnections?.();
      s.close();
    }
    if (saved.h === undefined) delete process.env.IGNIS_BROKER_HOME;
    else process.env.IGNIS_BROKER_HOME = saved.h;
    if (saved.d === undefined) delete process.env.IGNIS_BROKER_DATA;
    else process.env.IGNIS_BROKER_DATA = saved.d;
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  });
  const fake500 = async (body = "boom") => {
    const srv = http.createServer((req, res) => {
      req.resume();
      res.statusCode = 500;
      res.end(body);
    });
    servers.push(srv);
    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    return srv.address().port;
  };
  const writeServers = (obj) =>
    fs.writeFileSync(path.join(home, "servers.json"), JSON.stringify({ version: 1, servers: obj }));
  const writeEnv = (obj) =>
    fs.writeFileSync(
      path.join(home, ".env"),
      Object.entries(obj).map(([k, v]) => `${k}=${v}`).join("\n") + "\n"
    );
  return { home, repo, sup, fake500, writeServers, writeEnv };
}

async function failingCall(sup, repo, server = "demo") {
  try {
    await sup.call({ server, tool: "echo", arguments: {}, cwd: repo });
  } catch (e) {
    return e;
  }
  return assert.fail("call should have failed");
}

async function everything(sup, repo, err) {
  const status = await sup.status({ cwd: repo });
  return JSON.stringify({ message: err.message, status, fallbacks: sup.recentFallbacks });
}

test("a secret in a global HTTP url query is not in the error or status, host and name stay", async (t) => {
  const { sup, repo, fake500, writeServers, writeEnv } = setup(t);
  const port = await fake500();
  const TOKEN = mkSecret("q");
  writeEnv({ TOKEN });
  writeServers({ demo: { transport: "http", url: `http://127.0.0.1:${port}/mcp?k=\${TOKEN}` } });
  const err = await failingCall(sup, repo);
  const all = await everything(sup, repo, err);
  assert.ok(!all.includes(TOKEN), all);
  assert.ok(err.message.includes("127.0.0.1"), err.message);
  assert.ok(err.message.includes(String(port)), err.message);
  const status = await sup.status({ cwd: repo });
  assert.ok(JSON.stringify({ s: status, f: sup.recentFallbacks }).includes('"demo"'));
  assert.ok(sup.recentFallbacks.every((f) => f.server === "demo"));
});

test("a secret echoed in the response body is not in the error", async (t) => {
  const { sup, repo, fake500, writeServers, writeEnv } = setup(t);
  const TOKEN = mkSecret("b");
  const port = await fake500(`denied for ${TOKEN}`);
  writeEnv({ TOKEN });
  writeServers({ demo: { transport: "http", url: `http://127.0.0.1:${port}/mcp?k=\${TOKEN}` } });
  const err = await failingCall(sup, repo);
  assert.ok(!(await everything(sup, repo, err)).includes(TOKEN));
});

test("an expanded Authorization bearer header is not in the error or status", async (t) => {
  const { sup, repo, fake500, writeServers, writeEnv } = setup(t);
  const TOKEN = mkSecret("h");
  const port = await fake500(`bad credentials: Bearer ${TOKEN}`);
  writeEnv({ TOKEN });
  writeServers({
    demo: {
      transport: "http",
      url: `http://127.0.0.1:${port}/mcp`,
      headers: { Authorization: "Bearer ${TOKEN}" },
    },
  });
  const err = await failingCall(sup, repo);
  const all = await everything(sup, repo, err);
  assert.ok(!all.includes(TOKEN), all);
  assert.ok(err.message.includes("127.0.0.1"), err.message);
});

test("a literal header secret in servers.json is not in the error or status", async (t) => {
  const { sup, repo, fake500, writeServers } = setup(t);
  const LIT = mkSecret("lit");
  const port = await fake500(`rejected ${LIT}`);
  writeServers({
    demo: {
      transport: "http",
      url: `http://127.0.0.1:${port}/mcp`,
      headers: { "X-Api-Key": LIT },
    },
  });
  const err = await failingCall(sup, repo);
  const all = await everything(sup, repo, err);
  assert.ok(!all.includes(LIT), all);
  assert.ok(err.message.includes("127.0.0.1"), err.message);
});

test("a local literal url secret is not in _meta.localError after failing over to global", async (t) => {
  const { home, sup, repo, fake500, writeServers } = setup(t);
  const LIT = mkSecret("loc");
  const port = await fake500();
  const mock = writeMockStdioServer(home, { label: "glob" });
  writeServers({ demo: { transport: "stdio", command: process.execPath, args: [mock] } });
  const localPath = path.join(repo, ".agents", "ignis-broker.json");
  fs.writeFileSync(
    localPath,
    JSON.stringify({
      version: 1,
      servers: { demo: { transport: "http", url: `http://u:${LIT}@127.0.0.1:${port}/mcp?k=${LIT}` } },
    })
  );
  trustLocalConfig(home, localPath);
  const res = await sup.call({ server: "demo", tool: "echo", arguments: {}, cwd: repo });
  const dump = JSON.stringify({ meta: res.meta, fb: sup.recentFallbacks, st: await sup.status({ cwd: repo }) });
  assert.ok(res.meta.localError, dump);
  assert.ok(!dump.includes(LIT), dump);
  assert.ok(dump.includes("127.0.0.1"), dump);
});

test("a user name, a password and a query value of a url are masked as written and decoded", () => {
  const raw = ["us%40er-1", "pa%3Ass-2", "va+lue%2F3"];
  const url = `http://${raw[0]}:${raw[1]}@127.0.0.1/mcp?k=${raw[2]}`;
  for (const value of [...raw, ...raw.map(decodeURIComponent), "va lue/3"]) {
    assert.equal(redactSecrets(`a=${value};`, { url }), "a=***;", value);
  }
});

test("a stdio server that prints its env token to stderr and exits leaks nothing", async (t) => {
  const { home, sup, repo, writeServers, writeEnv } = setup(t);
  const TOKEN = mkSecret("e");
  writeEnv({ TOKEN });
  const script = path.join(home, "leaky.mjs");
  fs.writeFileSync(
    script,
    `import { spawn } from "node:child_process";
spawn(process.execPath, ["-e", "setTimeout(() => {}, 2000)"], { stdio: ["ignore", "inherit", "ignore"], detached: true, windowsHide: true }).unref();
process.stderr.write("fatal: bad key " + process.env.MY_KEY + "\\n");
setTimeout(() => process.exit(1), 150);
`
  );
  writeServers({
    demo: {
      transport: "stdio",
      command: process.execPath,
      args: [script],
      env: { MY_KEY: "${TOKEN}" },
      startupTimeoutMs: 5000,
    },
  });
  const err = await failingCall(sup, repo);
  const all = await everything(sup, repo, err);
  assert.ok(!all.includes(TOKEN), all);
  assert.ok(err.message.includes("stdio child exited"), err.message);
  assert.ok(err.message.includes("fatal: bad key"), err.message);
});

test("a stdio server error that echoes its env token leaks nothing", async (t) => {
  const { home, sup, repo, writeServers, writeEnv } = setup(t);
  const TOKEN = mkSecret("j");
  writeEnv({ TOKEN });
  const script = path.join(home, "echo-err.mjs");
  fs.writeFileSync(
    script,
    `import readline from "node:readline";
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.id !== undefined) {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -1, message: "rejected key " + process.env.MY_KEY } }) + "\\n");
  }
});
`
  );
  writeServers({
    demo: {
      transport: "stdio",
      command: process.execPath,
      args: [script],
      env: { MY_KEY: "${TOKEN}" },
      startupTimeoutMs: 5000,
    },
  });
  const err = await failingCall(sup, repo);
  const all = await everything(sup, repo, err);
  assert.ok(!all.includes(TOKEN), all);
  assert.ok(err.message.includes("rejected key"), err.message);
});

test("a stdio server that prints its literal env token to stderr and exits leaks nothing", async (t) => {
  const { home, sup, repo, writeServers } = setup(t);
  const TOKEN = mkSecret("le");
  const script = path.join(home, "leaky-literal.mjs");
  fs.writeFileSync(
    script,
    `import { spawn } from "node:child_process";
spawn(process.execPath, ["-e", "setTimeout(() => {}, 2000)"], { stdio: ["ignore", "inherit", "ignore"], detached: true, windowsHide: true }).unref();
process.stderr.write("fatal: bad key " + process.env.MY_KEY + "\\n");
setTimeout(() => process.exit(1), 150);
`
  );
  writeServers({
    demo: {
      transport: "stdio",
      command: process.execPath,
      args: [script],
      env: { MY_KEY: TOKEN },
      startupTimeoutMs: 5000,
    },
  });
  const err = await failingCall(sup, repo);
  const all = await everything(sup, repo, err);
  assert.ok(!all.includes(TOKEN), all);
  assert.ok(err.message.includes("stdio child exited"), err.message);
  assert.ok(err.message.includes("fatal: bad key"), err.message);
});

test("a stdio server error that echoes its literal env token leaks nothing", async (t) => {
  const { home, sup, repo, writeServers } = setup(t);
  const TOKEN = mkSecret("lj");
  const script = path.join(home, "echo-err-literal.mjs");
  fs.writeFileSync(
    script,
    `import readline from "node:readline";
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.id !== undefined) {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -1, message: "rejected key " + process.env.MY_KEY } }) + "\\n");
  }
});
`
  );
  writeServers({
    demo: {
      transport: "stdio",
      command: process.execPath,
      args: [script],
      env: { MY_KEY: TOKEN },
      startupTimeoutMs: 5000,
    },
  });
  const err = await failingCall(sup, repo);
  const all = await everything(sup, repo, err);
  assert.ok(!all.includes(TOKEN), all);
  assert.ok(err.message.includes("rejected key"), err.message);
});

test("a literal stdio env value shorter than 4 characters is left as is", async (t) => {
  const { home, sup, repo, writeServers } = setup(t);
  const script = path.join(home, "leaky-short.mjs");
  fs.writeFileSync(
    script,
    `import { spawn } from "node:child_process";
spawn(process.execPath, ["-e", "setTimeout(() => {}, 2000)"], { stdio: ["ignore", "inherit", "ignore"], detached: true, windowsHide: true }).unref();
process.stderr.write("fatal: bad key " + process.env.MY_KEY + "\\n");
setTimeout(() => process.exit(1), 150);
`
  );
  writeServers({
    demo: {
      transport: "stdio",
      command: process.execPath,
      args: [script],
      env: { MY_KEY: "abc" },
      startupTimeoutMs: 5000,
    },
  });
  const err = await failingCall(sup, repo);
  assert.ok(!err.message.includes("***"), err.message);
  assert.ok(err.message.includes("fatal: bad key abc"), err.message);
});

test("the whole status payload contains none of the secrets", async (t) => {
  const { sup, repo, fake500, writeServers, writeEnv } = setup(t);
  const TOKEN = mkSecret("s1");
  const LIT = mkSecret("s2");
  const port = await fake500();
  writeEnv({ TOKEN });
  writeServers({
    a: { transport: "http", url: `http://127.0.0.1:${port}/mcp?k=\${TOKEN}`, headers: { "X-K": LIT } },
  });
  await failingCall(sup, repo, "a");
  const json = JSON.stringify(await sup.status({ cwd: repo }));
  assert.ok(!json.includes(TOKEN) && !json.includes(LIT), json);
  assert.ok(json.includes('"a"'));
});

test("a value shorter than 4 characters is left as is and the message is not mangled", async (t) => {
  const { sup, repo, fake500, writeServers, writeEnv } = setup(t);
  const port = await fake500("abc service unavailable");
  writeEnv({ TOKEN: "abc" });
  writeServers({
    demo: { transport: "http", url: `http://127.0.0.1:${port}/mcp?k=\${TOKEN}` },
  });
  const err = await failingCall(sup, repo);
  assert.ok(!err.message.includes("***"), err.message);
  assert.ok(err.message.includes("HTTP 500"), err.message);
  assert.ok(err.message.includes("abc service unavailable"), err.message);
});

test("McpStdioAdapter.start reports exit code and redacted stderr when child exits immediately before initialize", async (t) => {
  const { home } = setup(t);
  const TOKEN = mkSecret("imm");
  const script = path.join(home, "immediate-exit.mjs");
  fs.writeFileSync(
    script,
    `process.stderr.write("boot failed with " + process.env.API_TOKEN + "\\n");
process.exit(1);
`
  );
  await assert.rejects(
    () =>
      McpStdioAdapter.start({
        command: process.execPath,
        args: [script],
        env: { API_TOKEN: TOKEN },
        startupTimeoutMs: 5000,
        requestTimeoutMs: 5000,
        redact: { env: { API_TOKEN: TOKEN } },
      }),
    (err) => {
      assert.equal(err.kind, "startup");
      assert.ok(err.message.includes("code=1"), err.message);
      assert.ok(err.message.includes("boot failed with ***"), err.message);
      assert.equal(err.message.includes(TOKEN), false, err.message);
      return true;
    }
  );
});

test("McpStdioAdapter rejects with EOF and redacted stderr tail when stdout closes before proc close", async (t) => {
  const { home } = setup(t);
  const TOKEN = mkSecret("eof");
  const script = path.join(home, "eof-before-close.mjs");
  fs.writeFileSync(
    script,
    `import { spawn } from "node:child_process";
import readline from "node:readline";
const send = (o) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...o }) + "\\n");
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} } } });
  } else if (msg.method === "tools/call") {
    spawn(process.execPath, ["-e", "setTimeout(() => {}, 2000)"], {
      stdio: ["ignore", "ignore", "inherit"],
      detached: true,
      windowsHide: true,
    }).unref();
    process.stderr.write("eof detail " + process.env.API_TOKEN + "\\n");
    process.exit(1);
  }
});
`
  );
  const adapter = await McpStdioAdapter.start({
    command: process.execPath,
    args: [script],
    env: { API_TOKEN: TOKEN },
    startupTimeoutMs: 5000,
    requestTimeoutMs: 5000,
    redact: { env: { API_TOKEN: TOKEN } },
  });
  t.after(() => adapter.shutdown());
  await assert.rejects(
    () => adapter.callTool("echo", {}),
    (err) => {
      assert.equal(err.kind, "transport");
      assert.ok(err.message.includes("stdio child stdout closed (EOF)"), err.message);
      assert.ok(err.message.includes("eof detail ***"), err.message);
      assert.equal(err.message.includes(TOKEN), false, err.message);
      return true;
    }
  );
});

test("McpStdioAdapter marks adapter not alive promptly on idle stdout EOF", async (t) => {
  const { home } = setup(t);
  const script = path.join(home, "idle-stdout-eof.mjs");
  fs.writeFileSync(
    script,
    `import fs from "node:fs";
import readline from "node:readline";
const keepAlive = setInterval(() => {}, 1000);
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} } } }) + "\\n", () => {
      process.stdout.end();
      if (process.platform !== "win32") {
        try { fs.closeSync(1); } catch {}
      }
    });
  }
});
process.on("SIGTERM", () => {
  clearInterval(keepAlive);
  process.exit(0);
});
`
  );
  const adapter = await McpStdioAdapter.start({
    command: process.execPath,
    args: [script],
    startupTimeoutMs: 5000,
    requestTimeoutMs: 2000,
  });
  t.after(() => adapter.shutdown());
  if (process.platform === "win32") {
    adapter.proc.stdout.push(null);
  }

  const deadline = Date.now() + 800;
  let alive = await adapter.isAlive();
  while (alive && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 20));
    alive = await adapter.isAlive();
  }
  assert.equal(alive, false, "expected adapter.isAlive() to become false promptly after idle stdout EOF");
  await assert.rejects(
    () => adapter.callTool("echo", {}),
    (err) => {
      assert.equal(err.kind, "transport");
      assert.ok(err.message.includes("not alive"), err.message);
      return true;
    }
  );
});

test("McpStdioAdapter fails pending call promptly with exit code and redacted stderr when detached grandchild inherits stdout and stderr", async (t) => {
  const { home } = setup(t);
  const TOKEN = mkSecret("gc");
  const pidFile = path.join(home, "grandchild.pid");
  const script = path.join(home, "inherited-stdio-exit.mjs");
  fs.writeFileSync(
    script,
    `import fs from "node:fs";
import { spawn } from "node:child_process";
import readline from "node:readline";
const pidFile = process.argv[2];
const send = (o) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...o }) + "\\n");
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} } } });
  } else if (msg.method === "tools/call") {
    const gc = spawn(process.execPath, ["-e", "setTimeout(() => {}, 3000)", pidFile], {
      stdio: ["ignore", "inherit", "inherit"],
      detached: true,
      windowsHide: true,
    });
    fs.writeFileSync(pidFile, String(gc.pid));
    gc.unref();
    process.stderr.write("grandchild exit " + process.env.API_TOKEN + "\\n");
    process.exit(1);
  }
});
`
  );
  const adapter = await McpStdioAdapter.start({
    command: process.execPath,
    args: [script, pidFile],
    env: { API_TOKEN: TOKEN },
    startupTimeoutMs: 5000,
    requestTimeoutMs: 2000,
    redact: { env: { API_TOKEN: TOKEN } },
  });
  t.after(() => adapter.shutdown());

  const startedAt = Date.now();
  try {
    await assert.rejects(
      () => adapter.callTool("echo", {}),
      (err) => {
        const elapsedMs = Date.now() - startedAt;
        assert.ok(elapsedMs < 1000, `expected prompt failure (<1000ms), took ${elapsedMs}ms: ${err.message}`);
        assert.equal(err.kind, "transport");
        assert.ok(err.message.includes("code=1"), err.message);
        assert.ok(err.message.includes("grandchild exit ***"), err.message);
        assert.equal(err.message.includes(TOKEN), false, err.message);
        return true;
      }
    );
  } finally {
    if (fs.existsSync(pidFile)) killIfOwn(Number(fs.readFileSync(pidFile, "utf8")), pidFile);
  }
});

const SERVER_URL = new URL("../scripts/broker/server.mjs", import.meta.url).href;
const POSIX_ONLY = { skip: process.platform === "win32" && "POSIX modes only" };

function crashSetup(t) {
  const iso = isolatedEnv();
  t.after(iso.cleanup);
  const { brokerHome, brokerData } = iso.dirs;
  return {
    iso,
    logFile: path.join(brokerData, "daemon.log"),
    writeServers: (servers) => fs.writeFileSync(path.join(brokerHome, "servers.json"), JSON.stringify({ version: 1, servers })),
    writeEnv: (line) => fs.writeFileSync(path.join(brokerHome, ".env"), `${line}\n`),
  };
}

/** Write a trusted local config with `servers` in a new repository; returns the repository and the file. */
function trustedRepo({ iso }, servers) {
  const repo = path.join(iso.dirs.root, "repo");
  const file = path.join(repo, ".agents", "ignis-broker.json");
  fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, JSON.stringify({ version: 1, servers }));
  trustLocalConfig(iso.dirs.brokerData, file);
  return { repo, file };
}

/** Code for `before`: ask the daemon for the tools of a server, which connects it. */
const listTools = (body) => `{
  const res = await fetch("http://127.0.0.1:" + info.port + "/v1/list", {
    method: "POST",
    headers: { Authorization: "Bearer " + info.token },
    body: ${JSON.stringify(JSON.stringify(body))},
  });
  if (!res.ok) throw new Error("list failed: " + (await res.text()));
}
`;

/**
 * Run a daemon that ends with an uncaught error and return its log. `message`, `before` and `end` are code that can use
 * `info`, the content of daemon.json; `end` replaces the throw of an error with `message`.
 */
function crashDaemon({ iso, logFile }, message, { env = {}, before = "", end = `setTimeout(() => { throw new Error(${message}); }, 0);` } = {}) {
  const harness = path.join(iso.dirs.root, "crash.mjs");
  fs.writeFileSync(
    harness,
    `import fs from "node:fs";
import path from "node:path";
import { runDaemon } from ${JSON.stringify(SERVER_URL)};
const [home, dataDir] = process.argv.slice(2);
await runDaemon(home, dataDir, 0);
const info = JSON.parse(fs.readFileSync(path.join(dataDir, "daemon.json"), "utf8"));
${before}
${end}
`
  );
  // SIGKILL: a daemon that is blocked in a read never handles SIGTERM.
  const res = spawnSync(process.execPath, [harness, iso.dirs.brokerHome, iso.dirs.brokerData], {
    env: { ...iso.env, ...env },
    encoding: "utf8",
    timeout: 20_000,
    killSignal: "SIGKILL",
    windowsHide: true,
  });
  assert.equal(res.status, 1, describeRun(res));
  return fs.readFileSync(logFile, "utf8");
}

const crashText = (secrets) =>
  JSON.stringify(`crash-boom ${Object.entries(secrets).map(([label, value]) => `${label}=${value};`).join(" ")}`);

function assertMasked(log, secrets) {
  for (const [label, value] of Object.entries(secrets)) {
    assert.ok(!log.includes(value), `${label} is in the log: ${log}`);
    assert.ok(log.includes(`${label}=***;`), `${label} is not masked as a whole: ${log}`);
  }
}

test("the crash log masks every secret the daemon knows and keeps the rest of the error", (t) => {
  const run = crashSetup(t);
  const { writeEnv, writeServers } = run;
  const secrets = Object.fromEntries(
    ["dotenv", "literalEnv", "inherited", "header", "bearer", "urlUser", "urlQuery", "provider"].map(
      (label) => [label, mkSecret(label)]
    )
  );
  secrets.longer = `${secrets.literalEnv}-and-more`;
  secrets.urlPassword = `p@${mkSecret("pw")}`;
  writeEnv(`TOKEN=${secrets.dotenv}`);
  writeServers({
    stdio: { transport: "stdio", command: "none", env: { A: secrets.literalEnv, B: "${FROM_ENV}" } },
    http: {
      transport: "http",
      url: `http://${secrets.urlUser}:${encodeURIComponent(secrets.urlPassword)}@127.0.0.1:1/mcp?k=${secrets.urlQuery}`,
      headers: { "X-Key": secrets.header, Authorization: `Bearer ${secrets.bearer}`, "X-Long": secrets.longer },
    },
  });
  const log = crashDaemon(run, `${crashText(secrets)} + " token=" + info.token + ";"`, {
    env: { DEEPSEEK_API_KEY: secrets.provider, FROM_ENV: secrets.inherited },
  });
  assertMasked(log, secrets);
  assert.match(log, /token=\*\*\*;/);
  assert.match(log, /Error: crash-boom /);
  assert.match(log, /crash\.mjs:\d+/);
});

test("the crash log masks the other secrets when servers.json is broken, those of the connected global and local servers too", (t) => {
  const run = crashSetup(t);
  const secrets = { dotenv: mkSecret("dotenv"), connected: mkSecret("connected"), local: mkSecret("local"), localNumber: "918273645546" };
  const mock = { transport: "stdio", command: process.execPath, args: [writeMockStdioServer(run.iso.dirs.root)] };
  run.writeEnv(`TOKEN=${secrets.dotenv}`);
  run.writeServers({ demo: { ...mock, env: { A: secrets.connected } } });
  const { repo } = trustedRepo(run, { mine: { ...mock, env: { A: secrets.local, N: Number(secrets.localNumber) } } });
  const log = crashDaemon(run, crashText(secrets), {
    before: `${listTools({ server: "demo" })}${listTools({ server: "mine", cwd: repo })}fs.writeFileSync(path.join(home, "servers.json"), "{ broken");`,
  });
  assertMasked(log, secrets);
});

test("the crash log masks the secrets of a server that is still connecting", (t) => {
  const run = crashSetup(t);
  const secrets = { connecting: mkSecret("connecting") };
  const log = crashDaemon(run, crashText(secrets), {
    before: `
const { Supervisor } = await import(${JSON.stringify(new URL("../scripts/broker/supervisor.mjs", import.meta.url).href)});
Supervisor.prototype.list = async function () {
  this.pendingConnects.set("without", { promise: null });
  this.pendingConnects.set("with", { redact: { env: { A: ${JSON.stringify(secrets.connecting)} } } });
  return {};
};
${listTools({})}`,
  });
  assertMasked(log, secrets);
});

test("a trusted local config that never answers does not hold up the crash", POSIX_ONLY, (t) => {
  const run = crashSetup(t);
  const { file } = trustedRepo(run, {});
  fs.rmSync(file);
  assert.equal(spawnSync("mkfifo", [file], { windowsHide: true }).status, 0);
  assert.match(crashDaemon(run, '"crash-boom"'), /crash-boom/);
});

const UNREADABLE = /^\S+ the text of the error could not be read or cleaned\n$/;

for (const [name, value] of [
  ["without a text", "Object.create(null)"],
  ["whose text throws", '{ toString() { throw new Error("raw-text"); } }'],
]) {
  test(`an unhandled rejection of a value ${name} leaves one log line and ends the servers`, (t) => {
    const run = crashSetup(t);
    const logPidFile = path.join(run.iso.dirs.root, "server.pid");
    const script = writeMockStdioServer(run.iso.dirs.root, { logPidFile });
    run.writeServers({ demo: { transport: "stdio", command: process.execPath, args: [script] } });
    const log = crashDaemon(run, "", { before: listTools({ server: "demo" }), end: `Promise.reject(${value});` });
    assert.match(log, UNREADABLE);
    assert.equal(isPidAlive(Number(fs.readFileSync(logPidFile, "utf8"))), false, "the server survived the crash");
    assert.equal(fs.existsSync(path.join(run.iso.dirs.brokerData, "daemon.json")), false);
  });
}

test("an error whose text cannot be cleaned is logged without its text", (t) => {
  const log = crashDaemon(crashSetup(t), '"raw-text"', { before: 'Array.prototype.sort = () => { throw new Error("no sort"); };' });
  assert.match(log, UNREADABLE);
});

test("the crash log masks the secrets of the servers when .env cannot be read", (t) => {
  const run = crashSetup(t);
  const secrets = { literalEnv: mkSecret("literal") };
  fs.mkdirSync(path.join(run.iso.dirs.brokerHome, ".env"));
  run.writeServers({ demo: { transport: "stdio", command: "none", env: { A: secrets.literalEnv } } });
  assertMasked(crashDaemon(run, crashText(secrets)), secrets);
});

test("a new daemon.log is 0600", POSIX_ONLY, (t) => {
  const run = crashSetup(t);
  crashDaemon(run, '"crash-boom"');
  assert.equal(fs.statSync(run.logFile).mode & 0o777, 0o600);
});

for (const [name, size, kept] of [
  ["an existing daemon.log", 10, 10],
  ["a daemon.log that is cut in half", 300 * 1024, 150 * 1024],
]) {
  test(`${name} with a wider mode becomes 0600`, POSIX_ONLY, (t) => {
    const run = crashSetup(t);
    fs.writeFileSync(run.logFile, "x".repeat(size));
    fs.chmodSync(run.logFile, 0o644);
    const log = crashDaemon(run, '"crash-boom"');
    assert.match(log, /crash-boom/);
    assert.equal(/^x*/.exec(log)[0].length, kept);
    assert.equal(fs.statSync(run.logFile).mode & 0o777, 0o600);
  });
}

test("a daemon.log that disappears while it is cut in half is written again as 0600", POSIX_ONLY, (t) => {
  const run = crashSetup(t);
  fs.writeFileSync(run.logFile, "x".repeat(300 * 1024));
  crashDaemon(run, '"crash-boom"', {
    before: `
const read = fs.readFileSync;
fs.readFileSync = (file, ...rest) => {
  const content = read(file, ...rest);
  if (String(file).endsWith("daemon.log")) fs.rmSync(file);
  return content;
};`,
  });
  assert.ok(fs.statSync(run.logFile).size > 100 * 1024);
  assert.equal(fs.statSync(run.logFile).mode & 0o777, 0o600);
});

test("the crash is logged when the mode of daemon.log cannot be set", POSIX_ONLY, (t) => {
  const run = crashSetup(t);
  fs.writeFileSync(run.logFile, "old\n");
  const log = crashDaemon(run, '"crash-boom"', {
    before: 'fs.chmodSync = () => { throw Object.assign(new Error("EPERM"), { code: "EPERM" }); };',
  });
  assert.match(log, /^old\n.*crash-boom/);
});
