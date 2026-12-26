import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { BROKER_VERSION } from "../scripts/broker/config.mjs";
import { isPidAlive } from "../scripts/broker/lifecycle.mjs";
import { mcplsConfigText, mcplsInstall } from "../scripts/lib/code-intelligence.mjs";
import { BROKER_ENTRY, describeRun, isolatedEnv, pathKey, runNodeAsync, writeOnboardingState } from "./helpers.mjs";

const WIN = process.platform === "win32";
const SECRET = "hidden-value-of-the-user";
const SERENA = { command: "serena-program", args: ["--key", SECRET], env: { SERENA_KEY: SECRET } };
const OWN_MCPLS = { command: "own-mcpls", args: ["--config", "own.toml"] };
const DAEMON_TEST = { timeout: 120_000 };

/** A computer with only its folder `bin` on PATH (and the system folder of Windows), its own temp folder and `settings` as the MCP servers of the user. */
function computer(t, { settings, registered, saved } = {}) {
  const iso = isolatedEnv();
  t.after(iso.cleanup);
  const { root, home, brokerHome, brokerData } = iso.dirs;
  const bin = path.join(root, "bin");
  const temp = path.join(root, "temp");
  for (const dir of [bin, temp]) fs.mkdirSync(dir);
  const system = WIN ? [path.join(process.env.SystemRoot, "System32")] : [];
  iso.env[pathKey(iso.env)] = [bin, ...system].join(path.delimiter);
  for (const name of Object.keys(iso.env)) if (/^(TEMP|TMP|TMPDIR)$/i.test(name)) delete iso.env[name];
  for (const name of ["TEMP", "TMP", "TMPDIR"]) iso.env[name] = temp;

  const files = {
    settings: path.join(home, ".gemini", "config", "mcp_config.json"),
    servers: path.join(brokerHome, "servers.json"),
    toml: path.join(brokerHome, "mcpls.toml"),
    onboarding: path.join(brokerData, "onboarding.json"),
  };
  const writeJson = (file, value) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(value));
  };
  if (settings) writeJson(files.settings, { mcpServers: settings });
  if (registered) writeJson(files.servers, { version: 1, servers: registered });
  if (saved) writeOnboardingState(brokerData, saved);

  const broker = (...args) => runNodeAsync(BROKER_ENTRY, args, { env: iso.env, cwd: root });
  const run = (...args) => broker("code-intelligence", ...args);
  const readText = (file) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null);
  const pc = {
    root,
    bin,
    temp,
    home,
    brokerHome,
    brokerData,
    env: iso.env,
    files,
    broker,
    run,
    readText,
    servers: () => JSON.parse(readText(files.servers) ?? '{"servers":{}}').servers,
    choice: () => JSON.parse(readText(files.onboarding) ?? "{}").codeIntelligence,
    async json(...args) {
      const res = await run(...args, "--json");
      assert.equal(res.status, 0, describeRun(res));
      assert.doesNotMatch(res.stdout + res.stderr, new RegExp(SECRET));
      return JSON.parse(res.stdout);
    },
    async refused(...args) {
      const res = await run(...args);
      assert.equal(res.status, 1, describeRun(res));
      assert.match(res.stderr, /^error: /);
      assert.doesNotMatch(res.stderr, new RegExp(SECRET));
      return res.stderr;
    },
  };
  return pc;
}

/** A stand-in of mcpls that offers the tools of its configuration file, or `tools`, or ends with `fails` on stderr. It runs `atStart` first. The result gives what each start saw. */
function plantMcpls(pc, { tools = null, fails = null, atStart = "" } = {}) {
  const log = path.join(pc.root, "starts.jsonl");
  const script = path.join(pc.bin, "mcpls.mjs");
  fs.writeFileSync(
    script,
    `import fs from "node:fs";
import readline from "node:readline";
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, pid: process.pid, cwd: process.cwd(), files: fs.readdirSync(".") }) + "\\n");
${atStart}
const fails = ${JSON.stringify(fails)};
if (fails) {
  process.stderr.write(fails + "\\n");
  process.exit(3);
}
const enabled = JSON.parse(/enabled = (\\[[^\\]]*\\])/.exec(fs.readFileSync(args[1], "utf8"))[1]);
const names = ${JSON.stringify(tools)} ?? enabled;
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method } = JSON.parse(line);
  if (id === undefined) return;
  const result = method === "initialize" ? { protocolVersion: "2025-06-18", capabilities: { tools: {} } } : { tools: names.map((name) => ({ name, inputSchema: { type: "object" } })) };
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
});
`
  );
  const program = path.join(pc.bin, WIN ? "mcpls.cmd" : "mcpls");
  if (WIN) fs.writeFileSync(program, `@"${process.execPath}" "%~dp0mcpls.mjs" %*\r\n`);
  else fs.writeFileSync(program, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
  const starts = () => (pc.readText(log) ?? "").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  return { program, starts };
}

const filesOf = (pc) => Object.fromEntries(["servers", "toml", "onboarding"].map((name) => [name, pc.readText(pc.files[name])]));

function assertNothingLeft(pc, starts) {
  assert.deepEqual(fs.readdirSync(pc.temp), [], "a temp folder was left");
  assert.deepEqual(starts().filter(({ pid }) => isPidAlive(pid)), [], "a server was left running");
}

test("a fresh home has no choice, no server and nothing set up", async (t) => {
  const pc = computer(t);
  assert.deepEqual(await pc.json(), {
    server: null,
    kind: null,
    managed: false,
    mcpls: { available: false, path: null, install: mcplsInstall(), isSetUp: false },
    found: [],
  });
  const { stdout } = await pc.run();
  assert.match(stdout, /none/i);
  assert.ok(stdout.includes(mcplsInstall().command), stdout);
  assert.ok(stdout.includes(mcplsInstall().note), stdout);
  assert.equal(fs.existsSync(pc.files.onboarding), false, "looking changes nothing");
});

test("found has the code-intelligence servers of the user and of the broker, by name and kind only", async (t) => {
  const pc = computer(t, {
    settings: { serena: SERENA, notes: { command: "notes" }, memtrace: { command: "memtrace" } },
    registered: { memtrace: { transport: "stdio", command: "memtrace", env: { KEY: SECRET } }, "my-lsp": { transport: "stdio", command: "x" } },
  });
  const { found } = await pc.json();
  assert.deepEqual(found.toSorted((a, b) => a.name.localeCompare(b.name)), [
    { name: "memtrace", kind: "memtrace" },
    { name: "my-lsp", kind: "other" },
    { name: "serena", kind: "serena" },
  ]);
  const { stdout } = await pc.run();
  assert.match(stdout, /serena/);
  assert.doesNotMatch(stdout, new RegExp(`${SECRET}|serena-program|notes`));
});

test("--use registers a server of the user's settings per workspace and saves the choice", async (t) => {
  const pc = computer(t, { settings: { serena: SERENA, notes: { command: "notes" } }, saved: { brokerManagedServers: ["older"], memtrace: { enabled: true } } });
  const settingsBefore = pc.readText(pc.files.settings);
  const answer = await pc.json("--use", "serena");
  assert.deepEqual([answer.server, answer.kind, answer.managed], ["serena", "serena", false]);
  assert.match(answer.message, /serena/);

  assert.deepEqual(Object.keys(pc.servers()), ["serena"]);
  assert.deepEqual([pc.servers().serena.perWorkspace, pc.servers().serena.cliFallback], [true, undefined]);
  assert.deepEqual(pc.servers().serena.env, { SERENA_KEY: "${IGNIS_SERENA_SERENA_KEY}" });
  const state = JSON.parse(pc.readText(pc.files.onboarding));
  assert.deepEqual([state.codeIntelligence, state.memtrace, state.brokerManagedServers], [{ server: "serena" }, { enabled: false }, ["older", "serena"]]);
  assert.equal(pc.readText(pc.files.settings), settingsBefore);
});

test("--use memtrace registers it with its CLI as the fallback and turns Memtrace on", async (t) => {
  const pc = computer(t, { settings: { memtrace: { command: "memtrace", args: ["mcp"] } } });
  await pc.json("--use", "memtrace");
  assert.deepEqual([pc.servers().memtrace.perWorkspace, pc.servers().memtrace.cliFallback], [true, "memtrace"]);
  assert.equal(JSON.parse(pc.readText(pc.files.onboarding)).memtrace.enabled, true);
});

test("--use leaves a registered server as it is configured", async (t) => {
  const registered = { serena: { transport: "stdio", command: "registered-serena", args: ["a"], perWorkspace: false, enabled: true } };
  const pc = computer(t, { settings: { serena: SERENA }, registered });
  await pc.json("--use", "serena");
  assert.deepEqual(pc.servers(), registered);
  assert.deepEqual(pc.choice(), { server: "serena" });
});

for (const [label, server, setup, said] of [
  ["an unknown server", "nothing-here", { settings: { serena: SERENA } }, /nothing-here.*serena/s],
  ["a server that is no code intelligence", "notes", { settings: { notes: { command: "notes" } } }, /notes/],
  ["a server that is off in the user's settings", "serena", { settings: { serena: { ...SERENA, disabled: true } } }, /turned off/],
  ["a server that is off in the broker", "serena", { settings: { serena: SERENA }, registered: { serena: { command: "x", enabled: false } } }, /turned off/],
]) {
  test(`--use of ${label} is a plain error and changes nothing`, async (t) => {
    const pc = computer(t, { ...setup, saved: { memtrace: { enabled: true } } });
    const before = [pc.readText(pc.files.servers), pc.readText(pc.files.onboarding)];
    assert.match(await pc.refused("--use", server), said);
    assert.deepEqual([pc.readText(pc.files.servers), pc.readText(pc.files.onboarding)], before);
  });
}

test("a choice that cannot be saved registers nothing", async (t) => {
  const pc = computer(t, { settings: { serena: SERENA } });
  fs.writeFileSync(pc.files.onboarding, "{ broken");
  assert.match(await pc.refused("--use", "serena"), /onboarding/);
  assert.deepEqual(pc.servers(), {});
});

test("--none keeps the registered servers and says so", async (t) => {
  const registered = { serena: { transport: "stdio", command: "x", perWorkspace: true, enabled: true } };
  const pc = computer(t, { registered, saved: { codeIntelligence: { server: "serena" } } });
  const answer = await pc.json("--none");
  assert.equal(answer.server, null);
  assert.match(answer.message, /stay.*serena/);
  assert.deepEqual(pc.servers(), registered);
  assert.deepEqual(pc.choice(), { server: null });
});

test("the options exclude each other and --use needs a name", async (t) => {
  const pc = computer(t, { settings: { serena: SERENA } });
  for (const args of [["--none", "--use", "serena"], ["--set-up-mcpls", "--none"], ["--use"]]) {
    assert.match(await pc.refused(...args), /usage: ignis-broker code-intelligence/);
  }
  assert.deepEqual([pc.choice(), pc.servers()], [undefined, {}]);
});

test("--set-up-mcpls writes the file, registers the program, proves the tools in an empty folder and saves", DAEMON_TEST, async (t) => {
  const pc = computer(t, { saved: { memtrace: { enabled: true } } });
  const { program, starts } = plantMcpls(pc);
  const answer = await pc.json("--set-up-mcpls");
  assert.equal(answer.mcpls.isSetUp, true);
  assert.deepEqual([answer.server, answer.kind, answer.managed, answer.found], ["mcpls", "mcpls", true, [{ name: "mcpls", kind: "mcpls" }]]);

  assert.equal(pc.readText(pc.files.toml), mcplsConfigText());
  assert.equal(fs.existsSync(`${pc.files.toml}.bak`), false);
  const { command, args, perWorkspace } = pc.servers().mcpls;
  assert.equal(command.toLowerCase(), program.toLowerCase());
  assert.deepEqual([args, perWorkspace], [["--config", pc.files.toml], true]);
  const state = JSON.parse(pc.readText(pc.files.onboarding));
  assert.deepEqual([state.codeIntelligence, state.memtrace, state.brokerManagedServers], [{ server: "mcpls" }, { enabled: false }, ["mcpls"]]);

  assert.equal(starts().length, 1);
  assert.deepEqual(starts()[0].files, []);
  assert.equal(path.basename(path.dirname(starts()[0].cwd)), "temp");
  assertNothingLeft(pc, starts);
});

test("a file that differs is copied to .bak, and setting up again keeps the rest", DAEMON_TEST, async (t) => {
  const pc = computer(t);
  const { starts } = plantMcpls(pc);
  fs.writeFileSync(pc.files.toml, "# edited by hand\n");
  const first = await pc.json("--set-up-mcpls");
  assert.match(first.message, /mcpls\.toml\.bak/);
  assert.equal(pc.readText(`${pc.files.toml}.bak`), "# edited by hand\n");
  assert.equal(pc.readText(pc.files.toml), mcplsConfigText());

  const second = await pc.json("--set-up-mcpls");
  assert.doesNotMatch(second.message, /\.bak/);
  assert.equal(second.managed, true);
  assert.equal(pc.readText(`${pc.files.toml}.bak`), "# edited by hand\n", "the same text makes no new copy");
  assertNothingLeft(pc, starts);
});

for (const [label, fake, said] of [
  ["mcpls ends at once", { fails: "the configuration is not valid" }, /the configuration is not valid/],
  ["mcpls lacks a tool", { tools: ["get_definition"] }, /five tools/],
  ["mcpls offers more tools than the five", { tools: ["get_definition", "get_references", "go_to_implementation", "get_diagnostics", "workspace_symbol_search", "rename_symbol"] }, /five tools/],
]) {
  test(`a failed proof keeps the previous choice and says why: ${label}`, DAEMON_TEST, async (t) => {
    const registered = { serena: { transport: "stdio", command: "x", perWorkspace: true, enabled: true } };
    const pc = computer(t, { registered, saved: { codeIntelligence: { server: "serena" } } });
    const { starts } = plantMcpls(pc, fake);
    fs.writeFileSync(pc.files.toml, "# edited by hand\n");
    fs.writeFileSync(`${pc.files.toml}.bak`, "# older copy\n");
    const before = filesOf(pc);
    const text = await pc.refused("--set-up-mcpls");
    assert.equal(pc.readText(pc.files.toml), "# edited by hand\n");
    assert.equal(pc.readText(`${pc.files.toml}.bak`), "# older copy\n");
    assert.match(text, said);
    assert.match(text, /choice/);
    assert.doesNotMatch(text, /HTTP \d/);
    assert.deepEqual(pc.choice(), { server: "serena" });
    assert.deepEqual(filesOf(pc), before, "a server that does not work is not offered");
    assert.ok(starts().length >= 1);
    assertNothingLeft(pc, starts);
  });
}

for (const [label, stored] of [
  ["where there was no file", null],
  ["with an older onboarding.json", '{"version":1,"completed":true,"memtrace":{"enabled":true}}'],
]) {
  test(`a failed set-up leaves every file as it was, ${label}`, DAEMON_TEST, async (t) => {
    const pc = computer(t);
    if (stored) fs.writeFileSync(pc.files.onboarding, stored);
    const { starts } = plantMcpls(pc, { tools: [] });
    await pc.refused("--set-up-mcpls");
    assert.deepEqual(filesOf(pc), { servers: null, toml: null, onboarding: stored });
    assert.equal(starts().length, 1);
    assertNothingLeft(pc, starts);
  });
}

for (const [label, hasEarlier] of [["without", false], ["with", true]]) {
  test(`a failed set-up keeps the server that another process added meanwhile, ${label} an earlier set-up`, DAEMON_TEST, async (t) => {
    const pc = computer(t);
    const earlier = hasEarlier ? { mcpls: { transport: "stdio", command: "gone", args: ["--config", pc.files.toml], enabled: false } } : {};
    if (hasEarlier) fs.writeFileSync(pc.files.servers, JSON.stringify({ version: 1, servers: earlier }));
    const added = { transport: "stdio", command: "added", enabled: true };
    const file = JSON.stringify(pc.files.servers);
    const atStart = `const config = JSON.parse(fs.readFileSync(${file}, "utf8"));
config.servers.added = ${JSON.stringify(added)};
fs.writeFileSync(${file}, JSON.stringify(config));`;
    const { starts } = plantMcpls(pc, { tools: [], atStart });
    await pc.refused("--set-up-mcpls");
    assert.deepEqual(pc.servers(), { ...earlier, added });
    assertNothingLeft(pc, starts);
  });
}

test("a damaged stored review chain refuses the set-up before mcpls starts, and changes nothing", async (t) => {
  const pc = computer(t, { saved: { reviewRouting: { strategy: "chain", fallbackChain: [] } } });
  const { starts } = plantMcpls(pc);
  const before = filesOf(pc);
  assert.match(await pc.refused("--set-up-mcpls"), /not saved: .*reviewRouting/);
  assert.deepEqual([filesOf(pc), starts(), fs.readdirSync(pc.temp)], [before, [], []]);
});

for (const [label, changes] of [
  ["its program is gone", (pc) => ({ command: path.join(pc.root, "older", "mcpls.exe") })],
  ["it is turned off", () => ({ enabled: false })],
]) {
  test(`mcpls has to be set up again when ${label}, and that repairs it`, DAEMON_TEST, async (t) => {
    const pc = computer(t);
    const { starts } = plantMcpls(pc);
    await pc.json("--set-up-mcpls");
    const working = pc.servers().mcpls;
    assert.match((await pc.run()).stdout, /^mcpls set up by the plugin: yes$/m);

    fs.writeFileSync(pc.files.servers, JSON.stringify({ version: 1, servers: { mcpls: { ...working, ...changes(pc) } } }));
    const { managed, mcpls } = await pc.json();
    assert.deepEqual([managed, mcpls.available, mcpls.isSetUp], [true, true, false]);
    assert.match((await pc.run()).stdout, /^mcpls set up by the plugin: .*set it up again: ignis-broker code-intelligence --set-up-mcpls$/m);

    assert.equal((await pc.json("--set-up-mcpls")).mcpls.isSetUp, true);
    assert.deepEqual(pc.servers().mcpls, working);
    assertNothingLeft(pc, starts);
  });
}

test("a failed proof puts back the registration of an earlier set-up", DAEMON_TEST, async (t) => {
  const pc = computer(t);
  const { starts } = plantMcpls(pc);
  await pc.json("--set-up-mcpls");
  const servers = pc.servers();
  servers.mcpls.requestTimeoutMs = 5000;
  fs.writeFileSync(pc.files.servers, JSON.stringify({ version: 1, servers }));
  const before = filesOf(pc);
  plantMcpls(pc, { tools: [] });
  await pc.refused("--set-up-mcpls");
  assert.deepEqual(filesOf(pc), before);
  assert.deepEqual(pc.choice(), { server: "mcpls" });
  assertNothingLeft(pc, starts);
});

test("the proof stays in its own folder when the temp folder is inside a repository", DAEMON_TEST, async (t) => {
  const pc = computer(t);
  const { starts } = plantMcpls(pc);
  fs.mkdirSync(path.join(pc.root, ".git"));
  await pc.json("--set-up-mcpls");
  assert.equal(path.basename(path.dirname(starts()[0].cwd)), "temp");
  assertNothingLeft(pc, starts);
});

test("without mcpls --set-up-mcpls gives the install command and changes nothing", async (t) => {
  const pc = computer(t);
  assert.ok((await pc.refused("--set-up-mcpls")).includes(mcplsInstall().command));
  assert.deepEqual([pc.readText(pc.files.toml), pc.readText(pc.files.servers), pc.readText(pc.files.onboarding)], [null, null, null]);
});

for (const [label, setup] of [
  ["registered in the broker", { registered: { mcpls: { transport: "stdio", ...OWN_MCPLS, enabled: true } } }],
  ["only in the user's settings", { settings: { mcpls: OWN_MCPLS } }],
]) {
  test(`the user's own mcpls ${label} is never overwritten`, async (t) => {
    const pc = computer(t, setup);
    plantMcpls(pc);
    const before = pc.servers();
    assert.match(await pc.refused("--set-up-mcpls"), /--use mcpls/);
    assert.deepEqual([pc.servers(), pc.readText(pc.files.toml), pc.choice()], [before, null, undefined]);

    const answer = await pc.json("--use", "mcpls");
    assert.deepEqual([answer.server, answer.managed], ["mcpls", false]);
    assert.deepEqual(pc.servers().mcpls.args, OWN_MCPLS.args);
  });
}

test("a choice that cannot be saved after the proof puts everything back", DAEMON_TEST, async (t) => {
  const pc = computer(t);
  const { starts } = plantMcpls(pc, { atStart: `fs.writeFileSync(${JSON.stringify(pc.files.onboarding)}, "{ broken");` });
  assert.match(await pc.refused("--set-up-mcpls"), /choice stays.*onboarding/);
  assert.deepEqual([pc.readText(pc.files.toml), pc.readText(`${pc.files.toml}.bak`), pc.servers()], [null, null, {}]);
  assertNothingLeft(pc, starts);
});

for (const [label, setup] of [
  ["registered in the broker", { registered: { MCPLS: { transport: "stdio", ...OWN_MCPLS, enabled: true } } }],
  ["only in the user's settings", { settings: { MCPLS: OWN_MCPLS } }],
]) {
  test(`the user's own server in another letter case, ${label}, is found and named as it is written`, async (t) => {
    const pc = computer(t, setup);
    plantMcpls(pc);
    const before = pc.servers();
    assert.match(await pc.refused("--set-up-mcpls"), /named MCPLS.*--use MCPLS/);
    assert.deepEqual([pc.servers(), pc.readText(pc.files.toml)], [before, null]);
  });
}

test("a relative configuration path is the user's own, also when the command runs in the broker folder", async (t) => {
  const pc = computer(t, { registered: { mcpls: { transport: "stdio", command: "own-mcpls", args: ["--config", "mcpls.toml"], enabled: true } } });
  const res = await runNodeAsync(BROKER_ENTRY, ["code-intelligence", "--json"], { env: pc.env, cwd: pc.brokerHome });
  assert.equal(JSON.parse(res.stdout).managed, false, describeRun(res));
});

test("the reason of a failed proof has no secret, no control character and no home folder", DAEMON_TEST, async (t) => {
  const pc = computer(t);
  const words = "plain words of a secret";
  const exported = "another-exported-value";
  fs.writeFileSync(path.join(pc.brokerHome, ".env"), `SOME_NAME="${words}"\n`);
  pc.env.SOME_API_TOKEN = exported;
  plantMcpls(pc, { fails: `\u001b[31mbad\u001b[0m ${words} ${exported} in ${path.join(pc.home, "tools")}` });
  const text = await pc.refused("--set-up-mcpls");
  assert.match(text, /bad \S+ \S+ in ~[\\/]tools/);
  for (const hidden of [words, exported, pc.home, "\u001b"]) assert.equal(text.includes(hidden), false, JSON.stringify(text));
});

test("an answer of the broker without an error text is never given as undefined", async (t) => {
  const pc = computer(t);
  plantMcpls(pc);
  const server = http.createServer((req, res) => {
    const isHealth = req.url === "/health";
    res.writeHead(isHealth ? 200 : 502, { "Content-Type": "application/json" });
    res.end(JSON.stringify(isHealth ? { ok: true, version: BROKER_VERSION } : {}));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const info = { pid: process.pid, port: server.address().port, token: "t", version: BROKER_VERSION, dataDir: pc.brokerData };
  fs.writeFileSync(path.join(pc.brokerData, "daemon.json"), JSON.stringify(info));
  const text = await pc.refused("--set-up-mcpls");
  assert.doesNotMatch(text, /undefined/);
  assert.match(text, /502/);
});

test("a broker that does not start is started once, and everything is put back", DAEMON_TEST, async (t) => {
  const pc = computer(t);
  plantMcpls(pc);
  const log = path.join(pc.root, "daemons.log");
  const preload = path.join(pc.root, "no-daemon.mjs");
  fs.writeFileSync(
    preload,
    `import fs from "node:fs";
if (process.argv[2] === "daemon") {
  fs.appendFileSync(${JSON.stringify(log)}, "start\\n");
  process.exit(1);
}
`
  );
  pc.env.NODE_OPTIONS = `--import ${pathToFileURL(preload).href}`;
  assert.match(await pc.refused("--set-up-mcpls"), /daemon/);
  assert.equal(pc.readText(log), "start\n");
  assert.deepEqual([filesOf(pc), fs.readdirSync(pc.temp)], [{ servers: null, toml: null, onboarding: null }, []]);
});

test("setting up again leaves the running server of another workspace", DAEMON_TEST, async (t) => {
  const pc = computer(t);
  const { starts } = plantMcpls(pc);
  await pc.json("--set-up-mcpls");
  const workspace = path.join(pc.root, "workspace");
  fs.mkdirSync(path.join(workspace, ".git"), { recursive: true });
  const listed = await pc.broker("list", "mcpls", "--cwd", workspace);
  assert.equal(listed.status, 0, describeRun(listed));
  await pc.json("--set-up-mcpls");
  assert.deepEqual(starts().map(({ pid }) => isPidAlive(pid)), [false, true, false]);
  assert.deepEqual(fs.readdirSync(pc.temp), []);
});
