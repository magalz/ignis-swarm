import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import childProcess, { spawn, spawnSync } from "node:child_process";
import { McpStdioAdapter, killProcessTree, resolvePlatformCommand } from "../scripts/broker/adapters.mjs";
import { isPidAlive } from "../scripts/broker/lifecycle.mjs";
import { killIfOwn, mkTemp as makeTemp, removeTree, waitUntil } from "./helpers.mjs";

const tempDirs = [];
function mkTemp(prefix) {
  const dir = makeTemp(prefix);
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) removeTree(dir);
});

const brokerHome = mkTemp("ignis-proto-home-");
process.env.IGNIS_BROKER_HOME = brokerHome;
process.env.IGNIS_BROKER_DATA = brokerHome;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function writeServer(dir, name, mode) {
  const script = path.join(dir, `${name}.mjs`);
  const record = path.join(dir, `${name}.record`);
  fs.writeFileSync(
    script,
    `
import fs from "node:fs";
import readline from "node:readline";
const mode = ${JSON.stringify(mode)};
const record = ${JSON.stringify(record)};
const send = (o) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...o }) + "\\n");
let callId = null;
if (mode === "stays") {
  const { spawn } = await import("node:child_process");
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)", record], { stdio: "ignore", windowsHide: true, detached: process.platform === "win32" });
  fs.writeFileSync(record, String(child.pid));
}
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} } } });
    if (mode === "exit-after-init") setTimeout(() => process.exit(0), 50);
  } else if (msg.method === "tools/call") {
    callId = msg.id;
    if (mode === "hang") return;
    if (mode === "raw") send({ id: callId, result: { content: [{ type: "text", text: line }] } });
    else if (mode === "separators") send({ id: callId, result: { content: [{ type: "text", text: "a\\u2028b\\u2029c" }] } });
    else if (mode === "ping") send({ id: callId, method: "ping" });
    else if (mode === "sampling") send({ id: 900, method: "sampling/createMessage", params: {} });
    else if (mode === "notify") send({ method: "notifications/message", params: {} });
    else if (mode === "badmethod") {
      send({ id: callId, method: 42, result: { content: [{ type: "text", text: "fake" }] } });
      send({ id: callId, method: null, result: { content: [{ type: "text", text: "fake" }] } });
      send({ id: callId, result: { content: [{ type: "text", text: "real" }] } });
    }
  } else if (msg.id === callId && callId !== null && !msg.method) {
    fs.writeFileSync(record, JSON.stringify(msg));
    send({ id: callId, result: { content: [{ type: "text", text: "real" }] } });
  } else if (msg.id === 900) {
    fs.writeFileSync(record, JSON.stringify(msg));
    send({ id: callId, result: { content: [{ type: "text", text: "real" }] } });
  }
  if (msg.method === "tools/call" && mode === "notify") {
    send({ id: callId, result: { content: [{ type: "text", text: "real" }] } });
  }
});
`
  );
  return { script, record };
}

async function startAdapter(script, env) {
  return McpStdioAdapter.start({
    command: process.execPath,
    args: [script],
    env,
    startupTimeoutMs: 10_000,
    requestTimeoutMs: 3000,
  });
}

test("a server ping with the call's id is answered and does not settle the call", async () => {
  const dir = mkTemp("ignis-proto-");
  const { script, record } = writeServer(dir, "ping", "ping");
  const adapter = await startAdapter(script);
  try {
    const res = await adapter.callTool("t", {});
    assert.equal(res.content[0]?.text, "real");
    const answer = JSON.parse(fs.readFileSync(record, "utf8"));
    assert.equal(answer.id, 1 + 1);
    assert.deepEqual(answer.result, {});
    assert.equal(answer.jsonrpc, "2.0");
  } finally {
    await adapter.shutdown();
  }
});

test("an unknown server request gets -32601 and the real result still arrives", async () => {
  const dir = mkTemp("ignis-proto-");
  const { script, record } = writeServer(dir, "sampling", "sampling");
  const adapter = await startAdapter(script);
  try {
    const res = await adapter.callTool("t", {});
    assert.equal(res.content[0]?.text, "real");
    const answer = JSON.parse(fs.readFileSync(record, "utf8"));
    assert.equal(answer.id, 900);
    assert.equal(answer.error.code, -32601);
    assert.equal(answer.error.message, "Method not found");
  } finally {
    await adapter.shutdown();
  }
});

test("a server notification is ignored", async () => {
  const dir = mkTemp("ignis-proto-");
  const { script } = writeServer(dir, "notify", "notify");
  const adapter = await startAdapter(script);
  try {
    const res = await adapter.callTool("t", {});
    assert.equal(res.content[0]?.text, "real");
  } finally {
    await adapter.shutdown();
  }
});

test("a message with a non-string method and the call's id never settles the call", async () => {
  const dir = mkTemp("ignis-proto-");
  const { script } = writeServer(dir, "badmethod", "badmethod");
  const adapter = await startAdapter(script);
  try {
    const res = await adapter.callTool("t", {});
    assert.equal(res.content[0]?.text, "real");
  } finally {
    await adapter.shutdown();
  }
});

test("an answer with unescaped U+2028 and U+2029 resolves the call with the whole text", async () => {
  const dir = mkTemp("ignis-proto-");
  const { script } = writeServer(dir, "separators", "separators");
  const adapter = await startAdapter(script);
  try {
    const res = await adapter.callTool("t", {});
    assert.equal(res.content[0]?.text, "a\u2028b\u2029c");
  } finally {
    await adapter.shutdown();
  }
});

test("a call with U+2028 and U+2029 reaches a server that reads with readline, escaped", async () => {
  const { script } = writeServer(mkTemp("ignis-proto-"), "raw", "raw");
  const adapter = await startAdapter(script);
  try {
    const res = await adapter.callTool("t", { text: "a\u2028b\u2029c" });
    assert.match(res.content[0].text, /a\\u2028b\\u2029c/);
  } finally {
    await adapter.shutdown();
  }
});

test("a child that exits after initialize yields a transport error and no uncaught exception", async () => {
  const dir = mkTemp("ignis-proto-");
  const { script } = writeServer(dir, "exit", "exit-after-init");
  const uncaught = [];
  const spy = (err) => uncaught.push(err);
  process.on("uncaughtException", spy);
  const adapter = await startAdapter(script);
  try {
    await sleep(400);
    await assert.rejects(adapter.callTool("t", {}), (err) => err.kind === "transport");
    await sleep(200);
    assert.deepEqual(uncaught, []);
  } finally {
    process.removeListener("uncaughtException", spy);
    await adapter.shutdown();
  }
});

test("a stdin error rejects pending calls as transport and is not uncaught", async () => {
  const dir = mkTemp("ignis-proto-");
  const { script } = writeServer(dir, "hang", "hang");
  const uncaught = [];
  const spy = (err) => uncaught.push(err);
  process.on("uncaughtException", spy);
  const adapter = await startAdapter(script);
  try {
    const call = adapter.callTool("t", {});
    const rejected = assert.rejects(call, (err) => err.kind === "transport");
    await sleep(100);
    adapter.proc.stdin.destroy(Object.assign(new Error("EPIPE"), { code: "EPIPE" }));
    await rejected;
    await sleep(100);
    assert.deepEqual(uncaught, []);
  } finally {
    process.removeListener("uncaughtException", spy);
    await adapter.shutdown();
  }
});

const ONLY_WINDOWS = { skip: process.platform !== "win32" };

/** A .cmd in `dir` that runs `script` with node and is no shim: its script gets a word of its own before the arguments. */
function writeBatch(dir, name, script) {
  const file = path.join(dir, `${name}.cmd`);
  fs.writeFileSync(file, `@echo off\r\n"${process.execPath}" "${script}" batch %*\r\n`);
  return file;
}

for (const [what, folder, sent] of [
  ["a name between percent signs", "ignis-proto-", ["%IGNIS_PCT%", "a %IGNIS_PCT% b", "%IGNIS_PCT:~0,3%", "%cd%", "^%IGNIS_PCT^%", "x & echo %IGNIS_PCT%"]],
  ["percent signs that name nothing, or a name only together with the next argument", "ignis-proto-", ["100%", "%", "%%", "%%IGNIS_PCT%%", "a%20b%20c", "!IGNIS_PCT!", "%IGNIS", "PCT%"]],
  ["a trailing backslash", "ignis-proto-", ["C:\\my dir\\", "next", "C:\\dir\\", "C:\\my dir\\\\", "\\\\server\\my share\\a b", "\\", "", "%IGNIS_PCT%\\"]],
  ["an argument with an equals sign when its own folder has one too", "ignis-a=b-", ["k=v", "k = v", "--data-dir=C:/x"]],
  ["an argument when its own folder has a name between percent signs", "ignis %IGNIS_PCT% ", ["next"]],
]) {
  test(`a .cmd that is no shim receives unchanged ${what}`, ONLY_WINDOWS, () => {
    const script = path.join(mkTemp("ignis-proto-"), "print.mjs");
    fs.writeFileSync(script, "process.stdout.write(JSON.stringify(process.argv.slice(3)));");
    const env = { ...process.env, IGNIS_PCT: "expanded", "IGNIS PCT": "expanded", 'IGNIS" "PCT': "expanded" };
    const { command, args, options } = resolvePlatformCommand(writeBatch(mkTemp(folder), "print", script), sent, env);
    const res = spawnSync(command, args, { ...options, env, encoding: "utf8", timeout: 20_000, windowsHide: true });
    assert.deepEqual(res.stdout && JSON.parse(res.stdout), sent, res.stderr);
  });
}

/** A server that answers its one tool with the spellings and the values of PATH that it received. */
function writePathServer(dir) {
  const script = path.join(dir, "path-server.mjs");
  fs.writeFileSync(
    script,
    `
import readline from "node:readline";
const send = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
const found = Object.entries(process.env).filter(([key]) => key.toUpperCase() === "PATH");
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") send(msg.id, { protocolVersion: "2025-06-18", capabilities: { tools: {} } });
  else if (msg.method === "tools/call") send(msg.id, { content: [{ type: "text", text: JSON.stringify(found) }] });
});
`
  );
  return script;
}

for (const spelling of ["PATH", "Path", "path"]) {
  test(`the ${spelling} of a server replaces the PATH of the broker, for the server and for the search of its program`, ONLY_WINDOWS, async () => {
    const dir = mkTemp("ignis-proto-");
    const script = writePathServer(dir);
    writeBatch(dir, "ignis-path-server", script);
    for (const command of [process.execPath, "ignis-path-server"]) {
      const adapter = await McpStdioAdapter.start({
        command,
        args: command === process.execPath ? [script] : [],
        env: { [spelling]: dir },
        startupTimeoutMs: 10_000,
        requestTimeoutMs: 3000,
      });
      try {
        const res = await adapter.callTool("t", {});
        assert.deepEqual(JSON.parse(res.content[0].text), [[spelling, dir]]);
      } finally {
        await adapter.shutdown();
      }
    }
  });
}

test("killProcessTree is non-blocking and kills a child that ignores SIGTERM", async () => {
  const child = spawn(
    process.execPath,
    ["-e", "process.on('SIGTERM',()=>{});console.log('ready');setInterval(()=>{},1000)"],
    { stdio: ["ignore", "pipe", "ignore"], detached: process.platform !== "win32", windowsHide: true }
  );
  let exited = false;
  child.on("exit", () => {
    exited = true;
  });
  try {
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("child never became ready")), 10_000);
      child.stdout.once("data", () => {
        clearTimeout(t);
        resolve();
      });
    });
    let ticks = 0;
    const iv = setInterval(() => {
      ticks++;
    }, 20);
    const pending = killProcessTree(child.pid);
    assert.ok(pending && typeof pending.then === "function", "returns a promise");
    const ticksAtSettle = await pending.then(() => ticks);
    assert.ok(ticksAtSettle > 0, "event loop ticked while the kill was in progress");
    const deadline = Date.now() + 5000;
    while (!exited && Date.now() < deadline) await sleep(25);
    clearInterval(iv);
    assert.ok(exited, "child is dead");
  } finally {
    try {
      child.kill("SIGKILL");
    } catch {}
  }
});

test("shutdown starts no taskkill for a server that ends when its stdin closes, and resolves at its exit, not at the end of the grace", { skip: process.platform !== "win32", timeout: 60_000 }, async (t) => {
  const { script } = writeServer(mkTemp("ignis-proto-"), "ends", "none");
  const adapter = await startAdapter(script);
  const { proc } = adapter;
  const { mock } = t.mock.method(childProcess, "spawn");
  syncBuiltinESMExports();
  t.after(() => {
    mock.restore();
    syncBuiltinESMExports();
  });
  // The grace never passes, so only the exit can end the wait, however slow the machine is.
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await adapter.shutdown();
  assert.equal(proc.exitCode, 0);
  assert.deepEqual(mock.calls.map((call) => call.arguments[0]), []);
});

test("shutdown ends a server that ignores the closed stdin, and its child", async (t) => {
  const dir = mkTemp("ignis-proto-");
  const { script, record } = writeServer(dir, "stays", "stays");
  const adapter = await startAdapter(script);
  const { pid } = adapter.proc;
  const left = Number(fs.readFileSync(record, "utf8"));
  t.after(() => {
    killIfOwn(left, dir);
    killIfOwn(pid, dir);
  });
  assert.deepEqual([pid, left].map(isPidAlive), [true, true]);
  await adapter.shutdown();
  await waitUntil("the server and its child to end", () => ![pid, left].some(isPidAlive), 5000);
});
