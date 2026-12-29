import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { detectCli } from "../scripts/broker/adapters.mjs";
import { isPidAlive } from "../scripts/broker/lifecycle.mjs";
import { LANGUAGES, hideHome, mcplsConfigText, mcplsInstall, serverKindOf } from "../scripts/lib/code-intelligence.mjs";
import { detectProject } from "../scripts/lib/project-detect.mjs";
import { initGitRepo, isolatedEnv, killIfOwn, mk, pathKey, runNodeAsync, waitUntil } from "./helpers.mjs";

const WIN = process.platform === "win32";
const MODULE_URL = pathToFileURL(path.resolve(import.meta.dirname, "..", "scripts", "lib", "code-intelligence.mjs")).href;
const ALL_IDS = ["python", "typescript", "javascript", "go", "rust", "c", "cpp"];

// The error texts are what the doctor of mcpls 0.12.0 printed, with invented paths.
const NPM_LINK_ERROR =
  "LSP server 'pyright-langserver.cmd' exited during initialization with exit code 1; stderr: node:internal/modules/cjs/loader:1505 | throw err; | ^ | Error: Cannot find module '<home>/npm/global/node_modules/pyright/langserver.index.js' | at Module._resolveFilename (node:internal/modules/cjs/loader:1502:15) | at wrapResolveFilename (node:internal/modules/cjs/loader:1073:27) | code: 'MODULE_NOT_FOUND', | requireStack: [] | } | Node.js v26.1.0";
const RUSTUP_ERROR =
  "LSP server 'rust-analyzer' exited during initialization with exit code 1; the `rust-analyzer` found on PATH may be a rustup proxy without the component installed -- run `rustup component add rust-analyzer`; stderr: error: Unknown binary 'rust-analyzer.exe' in official toolchain 'stable-x86_64-pc-windows-msvc'.";
const OLD_TSC_ERROR = "LSP server 'node.exe' exited during initialization with exit code 1; stderr: Unknown compiler option --lsp";
const HANG_ERROR = "LSP server initialization failed: Initialize request failed: request timed out after 30s";
const MISSING_ERROR =
  "failed to spawn LSP server 'gopls': program not found; 'gopls' is not on the PATH mcpls runs with -- if it is installed, add its directory to the MCP client's PATH or set `command` to an absolute path";

const ready = (id) => ({ id, language: id, executable: `/tools/${id}`, initialize: { outcome: "succeeded", coverage: { languages: [] } } });
const failed = (id, error, executable = `/tools/${id}`) => ({ id, language: id, executable, initialize: { outcome: "failed", error } });
const report = (...servers) => JSON.stringify({ verdict: "unhealthy", servers });

/** A computer with nothing on PATH but its folder `bin` (and the system folder of Windows), and a project as the working folder. */
function computer(t) {
  const iso = isolatedEnv();
  t.after(iso.cleanup);
  const bin = path.join(iso.dirs.root, "bin");
  const project = path.join(iso.dirs.root, "project");
  fs.mkdirSync(bin);
  fs.mkdirSync(project);
  fs.writeFileSync(path.join(project, "go.mod"), "module example\n");
  const system = WIN ? [path.join(process.env.SystemRoot, "System32")] : [];
  iso.env[pathKey(iso.env)] = [bin, ...system].join(path.delimiter);
  return { env: iso.env, home: iso.dirs.home, brokerHome: iso.dirs.brokerHome, root: iso.dirs.root, bin, project };
}

function plantScript(dir, name, source) {
  const script = path.join(dir, `${name}.mjs`);
  fs.writeFileSync(script, source);
  if (WIN) fs.writeFileSync(path.join(dir, `${name}.cmd`), `@"${process.execPath}" "%~dp0${name}.mjs" %*\r\n`);
  else fs.writeFileSync(path.join(dir, name), `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
}

/** A stand-in of mcpls that prints `stdout`, or hangs with a child of its own. The result is a function that gives what it saw. */
function plantMcpls(pc, { stdout = "", exitCode = 1, hang = false }) {
  const seenFile = path.join(pc.root, "seen.json");
  plantScript(
    pc.bin,
    "mcpls",
    `import { spawn } from "node:child_process";
import fs from "node:fs";
const args = process.argv.slice(2);
const pids = [process.pid];
if (${hang}) pids.push(spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)", ${JSON.stringify(pc.root)}], { stdio: "inherit", windowsHide: true }).pid);
const seen = { args, pids, cwd: process.cwd(), files: fs.readdirSync("."), config: fs.readFileSync(args[1], "utf8") };
fs.writeFileSync(${JSON.stringify(seenFile)}, JSON.stringify(seen));
if (${hang}) setTimeout(() => {}, 60000);
else {
  process.stderr.write("a line of the log\\n");
  process.stdout.write(${JSON.stringify(stdout)});
  process.exitCode = ${exitCode};
}
`
  );
  return () => JSON.parse(fs.readFileSync(seenFile, "utf8"));
}

/** The value of `expression`, which uses the module as `ci`, in a process of its own on the computer `pc`. */
async function evaluate(pc, expression, setup = "") {
  const driver = path.join(pc.root, "driver.mjs");
  fs.writeFileSync(driver, `import * as ci from ${JSON.stringify(MODULE_URL)};\n${setup}\nconsole.log(JSON.stringify(await (${expression})));\n`);
  const res = await runNodeAsync(driver, [], { env: pc.env, cwd: pc.project });
  assert.equal(res.status, 0, res.stderr);
  return JSON.parse(res.stdout);
}

const installOf = (id) => LANGUAGES.find((language) => language.id === id)?.install;

function parseConfig(text) {
  const [head, ...blocks] = text.split("[[lsp_servers]]\n");
  const servers = blocks.map((block) =>
    Object.fromEntries([...block.matchAll(/^(\w+) = (.*)$/gm)].map(([, key, value]) => [key, JSON.parse(value)]))
  );
  return { head, servers };
}

test("the list has the seven languages in order, and on Windows only the npm programs end in .cmd", () => {
  assert.deepEqual(LANGUAGES.map(({ id }) => id), ALL_IDS);
  assert.ok(Object.isFrozen(LANGUAGES));
  const cmd = WIN ? ".cmd" : "";
  assert.deepEqual(
    LANGUAGES.map(({ program, args }) => [program, ...args].join(" ")),
    [`pyright-langserver${cmd} --stdio`, `tsc${cmd} --lsp --stdio`, `tsc${cmd} --lsp --stdio`, "gopls serve", "rust-analyzer", "clangd", "clangd"]
  );
  const clangd = { win32: "winget install LLVM.LLVM", darwin: "brew install llvm" }[process.platform] ?? "sudo apt install clangd";
  assert.deepEqual(
    LANGUAGES.map(({ install }) => install.command),
    [
      "npm install -g pyright",
      "npm install -g typescript",
      "npm install -g typescript",
      "go install golang.org/x/tools/gopls@latest",
      "rustup component add rust-analyzer",
      clangd,
      clangd,
    ]
  );
  assert.match(installOf("typescript").note, /TypeScript 7 or newer/);
  assert.match(installOf("go").note, /PATH/);
  assert.equal(installOf("c").note !== null, ["win32", "darwin"].includes(process.platform));
});

test("the project detection gives each pattern the language of its entry", (t) => {
  const files = Object.fromEntries(LANGUAGES.flatMap(({ id, patterns }) => patterns.map((pattern) => [pattern.replace("**/*", id), "\n"])));
  const repo = initGitRepo(path.join(mk(t), "repo"), { files });
  const { languages } = detectProject(repo, { timeoutMs: 30_000 });
  const detected = Object.fromEntries(languages.map(({ name, files: count }) => [name, count]));
  assert.deepEqual(detected, { Python: 1, TypeScript: 2, JavaScript: 4, Go: 1, Rust: 1, C: 2, "C++": 4 });
  assert.deepEqual(detected, Object.fromEntries(LANGUAGES.map(({ detectName, patterns }) => [detectName, patterns.length])));
});

test("the configuration has the five tools, relative locations and every language on demand", () => {
  const { head, servers } = parseConfig(mcplsConfigText());
  assert.match(head, /^\[mcp\]\n/);
  assert.match(head, /^location_format = "relative"$/m);
  assert.match(
    head,
    /^tools = \{ enabled = \["get_definition", "get_references", "go_to_implementation", "get_diagnostics", "workspace_symbol_search"\] \}$/m
  );
  assert.equal(servers.length, 7);
  assert.deepEqual(
    servers,
    LANGUAGES.map(({ id, program, args, patterns }) => ({
      language_id: id,
      command: program,
      args,
      file_patterns: patterns,
      start: "on_demand",
      idle_stop_seconds: 600,
    }))
  );
});

test("with a list of ids only those languages are in the configuration, and an unknown id is an error", () => {
  assert.deepEqual(
    parseConfig(mcplsConfigText(["cpp", "go"])).servers.map(({ language_id: id }) => id),
    ["go", "cpp"]
  );
  assert.throws(() => mcplsConfigText(["go", "cobol"]), /unknown language: "cobol"/);
});

test("mcpls is found on PATH first, then in the folder of its installer, else it is not available", async (t) => {
  const pc = computer(t);
  assert.deepEqual(await evaluate(pc, "ci.findMcpls()"), { available: false, path: null });

  const installed = path.join(pc.home, ".local", "bin", WIN ? "mcpls.exe" : "mcpls");
  fs.mkdirSync(path.dirname(installed), { recursive: true });
  fs.writeFileSync(installed, "", { mode: 0o755 });
  assert.deepEqual(await evaluate(pc, "ci.findMcpls()"), { available: true, path: installed });

  plantMcpls(pc, {});
  assert.deepEqual(await evaluate(pc, "ci.findMcpls()"), { available: true, path: path.join(pc.bin, WIN ? "mcpls.cmd" : "mcpls") });
});

test("a file mcpls without the right to run it does not count", { skip: WIN && "Windows has no such right" }, async (t) => {
  const pc = computer(t);
  fs.writeFileSync(path.join(pc.bin, "mcpls"), "", { mode: 0o644 });
  assert.deepEqual(await evaluate(pc, "ci.findMcpls()"), { available: false, path: null });
});

test("the install command of mcpls is the one of this system", () => {
  const { command, note } = mcplsInstall();
  assert.equal(typeof note, "string");
  if (!WIN) return assert.equal(command, "curl -fsSL https://raw.githubusercontent.com/bug-ops/mcpls/main/scripts/install.sh | sh");
  assert.ok(command.includes("https://github.com/bug-ops/mcpls/releases/latest/download/"), command);
  assert.equal(command.includes("\n"), false);
});

const POWERSHELLS = WIN
  ? [path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), detectCli("pwsh").path].filter(Boolean)
  : [];
const certutil = (hash) => `SHA256 hash of mcpls.zip:\r\n${hash}\r\nCertUtil: -hashfile command completed successfully.\r\n`;

for (const [name, { checksum, arch = "AMD64", asset = "mcpls-x86_64-pc-windows-msvc.zip", installed = false }] of Object.entries({
  "installs mcpls with a checksum file of certutil": { checksum: certutil, installed: true },
  "installs mcpls for ARM64": { checksum: certutil, arch: "ARM64", asset: "mcpls-aarch64-pc-windows-msvc.zip", installed: true },
  "refuses the checksum of another file": { checksum: () => certutil("0".repeat(64)) },
  "refuses an empty list as the checksum": { checksum: () => "[]" },
  "stops without a checksum file": { checksum: () => null },
})) {
  test(`the Windows command ${name}`, { skip: !WIN && "a PowerShell command" }, async (t) => {
    const { env, root } = computer(t);
    const system = path.join(process.env.SystemRoot, "System32");
    fs.copyFileSync(path.join(system, "whoami.exe"), path.join(root, "mcpls.exe"));
    execFileSync(path.join(system, "tar.exe"), ["-a", "-cf", "mcpls.zip", "mcpls.exe"], { cwd: root });
    const zip = fs.readFileSync(path.join(root, "mcpls.zip"));
    const body = checksum(createHash("sha256").update(zip).digest("hex"));
    const release = `/bug-ops/mcpls/releases/latest/download/${asset}`;
    const server = http.createServer((req, res) => {
      const answer = { [release]: zip, [`${release}.sha256`]: body }[req.url] ?? null;
      const type = req.url.endsWith(".zip") ? "application/octet-stream" : body === "[]" ? "application/json" : "text/plain";
      res.writeHead(answer === null ? 404 : 200, { "content-type": type }).end(answer ?? "");
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => server.close());
    const command = mcplsInstall().command.replace("https://github.com", `http://127.0.0.1:${server.address().port}`).replace("--version", "");
    delete env.PSModulePath;
    await Promise.all(
      POWERSHELLS.map(async (shell, index) => {
        const home = path.join(root, `home-${index}`);
        const temp = path.join(home, "temp");
        fs.mkdirSync(temp, { recursive: true });
        const own = { ...env, USERPROFILE: home, HOMEDRIVE: home.slice(0, 2), HOMEPATH: home.slice(2), TEMP: temp, TMP: temp };
        const script = `$env:PROCESSOR_ARCHITECTURE = '${arch}'; $env:PROCESSOR_ARCHITEW6432 = ''; ${command}`;
        const child = spawn(shell, ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", script], { env: own, windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
        let stderr = "";
        child.stderr.on("data", (text) => (stderr += text));
        const [code] = await once(child, "close");
        assert.equal(fs.existsSync(path.join(home, ".local", "bin", "mcpls.exe")), installed, `${shell}: ${stderr}`);
        assert.equal(code === 0, installed, `${shell}: ${stderr}`);
        if (installed) assert.deepEqual(fs.readdirSync(temp).filter((file) => file.endsWith(".zip")), []);
      }),
    );
  });
}

test("the check tells ready, missing and broken languages apart, with a reason and the install command", async (t) => {
  const pc = computer(t);
  plantMcpls(pc, {
    stdout: report(ready("python"), failed("typescript", OLD_TSC_ERROR), failed("go", MISSING_ERROR, null), failed("cpp", HANG_ERROR)),
  });
  assert.deepEqual(await evaluate(pc, 'ci.checkLanguages(["python", "typescript", "go", "c", "cpp"])'), [
    { id: "python", label: "Python", status: "ready", path: null, reason: null, install: null },
    { id: "typescript", label: "TypeScript", status: "broken", path: "/tools/typescript", reason: "Unknown compiler option --lsp", install: installOf("typescript") },
    { id: "go", label: "Go", status: "missing", path: null, reason: "gopls is not on PATH.", install: installOf("go") },
    { id: "c", label: "C", status: "unknown", path: null, reason: "mcpls said nothing about this language.", install: installOf("c") },
    { id: "cpp", label: "C++", status: "broken", path: "/tools/cpp", reason: HANG_ERROR, install: installOf("cpp") },
  ]);
});

test("a broken language keeps the full path of its program, also under the home folder, while the reason hides the home folder", async (t) => {
  const pc = computer(t);
  const gopls = path.join(pc.home, "tools", "gopls");
  plantMcpls(pc, { stdout: report(failed("go", `the program cannot run from ${pc.home}${path.sep}tools`, gopls)) });
  const [row] = await evaluate(pc, 'ci.checkLanguages(["go"])');
  assert.equal(row.path, gopls);
  assert.equal(row.reason, `the program cannot run from ~${path.sep}tools`);
});

test("the path of a broken language hides secrets and turns line breaks and control characters into spaces", async (t) => {
  const pc = computer(t);
  const key = "stand-in-value-9012";
  pc.env.DEEPSEEK_API_KEY = key;
  plantMcpls(pc, { stdout: report(failed("go", HANG_ERROR, `/opt/${key}/gopls\r\n\u001b[31mred\u001b[0m\u0000\t\u007fend`)) });
  const [row] = await evaluate(pc, 'ci.checkLanguages(["go"])');
  assert.equal(row.path, "/opt/***/gopls red end");
});

for (const [name, server] of [
  ["an empty string", failed("go", HANG_ERROR, "")],
  ["no value", { id: "go", language: "go", initialize: { outcome: "failed", error: HANG_ERROR } }],
]) {
  test(`a broken language has no path when its executable is ${name}`, async (t) => {
    const pc = computer(t);
    plantMcpls(pc, { stdout: report(server) });
    const [row] = await evaluate(pc, 'ci.checkLanguages(["go"])');
    assert.equal(row.status, "broken");
    assert.equal(row.path, null);
  });
}

test("the check runs the doctor in an empty folder outside the project, with only the asked languages, and removes the folder", async (t) => {
  const pc = computer(t);
  const seen = plantMcpls(pc, { stdout: report(ready("go")), exitCode: 0 });
  const [row] = await evaluate(pc, 'ci.checkLanguages(["go"])');
  assert.equal(row?.status, "ready");
  const { args, cwd, files, config } = seen();
  assert.deepEqual([args[0], ...args.slice(2)], ["--config", "doctor"]);
  assert.deepEqual(files, []);
  assert.ok(!cwd.includes(path.basename(pc.root)), cwd);
  assert.equal(config, mcplsConfigText(["go"]));
  assert.equal(fs.existsSync(cwd), false);
  assert.equal(fs.existsSync(args[1]), false);
});

test("a reason is one useful line of at most 200 characters, without the home folder and without secrets", async (t) => {
  const pc = computer(t);
  const key = "stand-in-value-1234";
  pc.env.DEEPSEEK_API_KEY = key;
  const home = WIN ? pc.home.toUpperCase() : pc.home;
  const long = `LSP server initialization failed:\n  ${key} password=hunter2hunter2 in ${home}${path.sep}x and ${"long ".repeat(100)}`;
  plantMcpls(pc, {
    stdout: report(failed("python", NPM_LINK_ERROR.replace("<home>", pc.home)), failed("rust", RUSTUP_ERROR), failed("go", long)),
  });
  const rows = await evaluate(pc, 'ci.checkLanguages(["python", "go", "rust"])');
  assert.deepEqual(rows.map(({ status }) => status), ["broken", "broken", "broken"]);
  const [python, go, rust] = rows.map(({ reason }) => reason);
  assert.match(python, /^Error: Cannot find module '~\/npm\/global\/node_modules\/pyright\/langserver\.index\.js'/);
  assert.match(rust, /run `rustup component add rust-analyzer`/);
  assert.match(go, /^LSP server initialization failed: \*\*\* password=\[REDACTED\] in ~[\\/]x and long /);
  for (const reason of [python, go, rust]) {
    assert.ok(reason.length <= 200, `${reason.length} characters`);
    assert.doesNotMatch(reason, /[\r\n]/);
  }
});

test("a reason hides the value of a variable with a secret name, also when the text does not name it", async (t) => {
  const pc = computer(t);
  pc.env.NPM_TOKEN = "stand-in-value-5678";
  plantMcpls(pc, { stdout: report(failed("go", "the registry refused stand-in-value-5678 today")) });
  const [row] = await evaluate(pc, 'ci.checkLanguages(["go"])');
  assert.equal(row.reason, "the registry refused *** today");
});

test("a reason hides a value that is only in the .env of the broker", async (t) => {
  const pc = computer(t);
  fs.writeFileSync(path.join(pc.brokerHome, ".env"), 'SOME_NAME="made-up words of the broker"\n');
  plantMcpls(pc, { stdout: report(failed("go", "it said made-up words of the broker today")) });
  const [row] = await evaluate(pc, 'ci.checkLanguages(["go"])');
  assert.equal(row.reason, "it said *** today");
});

const POSIX_HOME = "/home/alice";
const UNC_HOME = String.raw`\\server\share\alice`;
const DRIVE_HOME = String.raw`C:\Users\alice`;
const HOME_CASES = [
  [POSIX_HOME, "open '/home/alice/x'", "open '~/x'"],
  [POSIX_HOME, "file:///home/alice/x", "file://~/x"],
  [POSIX_HOME, "A=/home/alice:/home/alice/bin", "A=~:~/bin"],
  [POSIX_HOME, "clangd -I/home/alice/include", "clangd -I~/include"],
  [POSIX_HOME, "nothing in /home/alice.", "nothing in ~."],
  [POSIX_HOME, "/var/backups/home/alice/x", "/var/backups/home/alice/x"],
  [POSIX_HOME, "/srv/caf\u00e9/home/alice/x", "/srv/caf\u00e9/home/alice/x"],
  [POSIX_HOME, "/home/alice2 /home/alice.bak /home/alice-old", "/home/alice2 /home/alice.bak /home/alice-old"],
  [UNC_HOME, String.raw`open '\\server\share\alice\x'`, String.raw`open '~\x'`],
  [UNC_HOME, "file://server/share/alice/x", "file:~/x"],
  [UNC_HOME, String.raw`D:\server\share\alice\x`, String.raw`D:\server\share\alice\x`],
  [DRIVE_HOME, String.raw`'C:\Users\alice\x' 'C:\\Users\\alice\\x' file:///C:/Users/alice/x`, String.raw`'~\x' '~\\x' file:///~/x`],
  ["/", "/usr/bin", "/usr/bin"],
];

for (const [home, text, expected] of HOME_CASES) {
  test(`with the home folder ${home} the text ${text} becomes ${expected}`, () => {
    assert.equal(hideHome(text, home), expected);
  });
}

test("a long run of slashes does not slow down the search for the home folder", () => {
  const slashes = "/".repeat(60_000);
  const start = performance.now();
  for (const home of [POSIX_HOME, UNC_HOME]) assert.equal(hideHome(slashes, home), slashes);
  assert.ok(performance.now() - start < 1000);
});

const UNUSABLE = [
  ["there is no mcpls", null, "mcpls was not found."],
  ["mcpls prints no JSON", { stdout: "bad configuration" }, "mcpls gave no usable answer (exit code 1)."],
  ["mcpls prints nothing", {}, "mcpls gave no usable answer (exit code 1)."],
  ["mcpls prints JSON without servers", { stdout: '{"verdict":"healthy"}', exitCode: 0 }, "mcpls gave no usable answer (exit code 0)."],
];

for (const [name, mcpls, reason] of UNUSABLE) {
  test(`every language is unknown when ${name}`, async (t) => {
    const pc = computer(t);
    if (mcpls) plantMcpls(pc, mcpls);
    const rows = await evaluate(pc, "ci.checkLanguages()");
    assert.deepEqual(
      rows,
      ALL_IDS.map((id, index) => ({ id, label: LANGUAGES[index]?.label, status: "unknown", path: null, reason, install: installOf(id) }))
    );
  });
}

test("every language is unknown when mcpls cannot be started", async (t) => {
  const pc = computer(t);
  fs.writeFileSync(path.join(pc.bin, WIN ? "mcpls.exe" : "mcpls"), WIN ? "not a program" : "#!/nonexistent/program\n", { mode: 0o755 });
  const [row] = await evaluate(pc, 'ci.checkLanguages(["go"])');
  assert.equal(row?.status, "unknown");
  assert.match(row.reason, /^mcpls did not start: /);
});

test("the reason names the signal that ended mcpls", async (t) => {
  const pc = computer(t);
  plantMcpls(pc, {});
  const setup = `import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import { PassThrough } from "node:stream";
childProcess.spawn = () => {
  const child = Object.assign(new EventEmitter(), { stdout: new PassThrough() });
  setImmediate(() => child.emit("close", null, "SIGKILL"));
  return child;
};
syncBuiltinESMExports();`;
  const [row] = await evaluate(pc, 'ci.checkLanguages(["go"])', setup);
  assert.deepEqual([row.status, row.reason], ["unknown", "mcpls gave no usable answer (signal SIGKILL)."]);
});

test("when the time is over every language is unknown, and no process and no folder is left", async (t) => {
  const pc = computer(t);
  const seen = plantMcpls(pc, { hang: true });
  t.after(() => {
    if (fs.existsSync(path.join(pc.root, "seen.json"))) seen().pids.forEach((pid) => killIfOwn(pid, pc.root));
  });
  const rows = await evaluate(pc, 'ci.checkLanguages(["go", "rust"], { timeoutMs: 5000 })');
  assert.deepEqual(
    rows.map(({ status, reason }) => [status, reason]),
    Array(2).fill(["unknown", "mcpls did not answer in 5 s."])
  );
  const { pids, args } = seen();
  assert.equal(pids.length, 2);
  await waitUntil("the processes of the check to end", () => !pids.some(isPidAlive), 5000);
  assert.equal(fs.existsSync(path.dirname(args[1])), false);
});

test("findPrograms looks for the programs on PATH and starts no process", async (t) => {
  const pc = computer(t);
  plantScript(pc.bin, "gopls", "");
  const setup = `import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
for (const name of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]) {
  childProcess[name] = () => {
    throw new Error(name + " was called");
  };
}
syncBuiltinESMExports();`;
  assert.deepEqual(await evaluate(pc, 'ci.findPrograms(["go", "rust"])', setup), [
    { id: "go", label: "Go", found: true, install: installOf("go") },
    { id: "rust", label: "Rust", found: false, install: installOf("rust") },
  ]);
});

test("the kind of a server comes from its name", () => {
  const kinds = { memtrace: "memtrace", Serena: "serena", mcpls: "mcpls", "my-lsp": "other", "mcp-language-server": "other", context7: null };
  assert.deepEqual(Object.fromEntries(Object.keys(kinds).map((name) => [name, serverKindOf(name)])), kinds);
});
