import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { isPidAlive } from "../scripts/broker/lifecycle.mjs";
import { initGitRepo, isolatedEnv, killIfOwn, mk, runGit, runNode, waitUntil } from "./helpers.mjs";

const WIN = process.platform === "win32";
const ONLY_WINDOWS = { skip: !WIN && "only Windows looks a program up in the working folder" };
const ROOT = path.resolve(import.meta.dirname, "..");
const LOOKUP_VARIABLE = "NODEFAULTCURRENTDIRECTORYINEXEPATH";
const SKIP = [".", "skip"].join("");

const moduleUrl = (...parts) => JSON.stringify(pathToFileURL(path.join(ROOT, ...parts)).href);

/** Claude Code sets the variable for its children: without this a test passes without the code it tests. */
function childEnv(t) {
  const iso = isolatedEnv();
  t.after(iso.cleanup);
  return Object.fromEntries(Object.entries(iso.env).filter(([key]) => key.toUpperCase() !== LOOKUP_VARIABLE));
}

/** `name` in `dir`, doing something else than the real program of that name: on Windows a copy of whoami.exe. */
function plant(dir, name) {
  fs.mkdirSync(dir, { recursive: true });
  if (!WIN) {
    fs.writeFileSync(path.join(dir, name), "#!/bin/sh\necho planted\n", { mode: 0o755 });
    return;
  }
  fs.copyFileSync(path.join(process.env.SystemRoot, "System32", "whoami.exe"), path.join(dir, `${name}.exe`));
}

/** Run `source` as a module in its own process, with `cwd` as working folder, and return what it printed. */
function runSource(t, source, { cwd, env }) {
  const file = path.join(mk(t), "driver.mjs");
  fs.writeFileSync(file, source);
  const res = runNode(file, [], { cwd, env, timeoutMs: 30_000 });
  assert.equal(res.status, 0, res.stderr);
  return res.stdout.trim();
}

const pathKey = (env) => Object.keys(env).find((key) => key.toUpperCase() === "PATH");

function repoWithPlantedGit(t, dir = ".") {
  const env = childEnv(t);
  const repo = initGitRepo(path.join(mk(t), "repo"), { env, files: { "a.test.js": "\n" } });
  const head = runGit(repo, ["rev-parse", "HEAD"], { env });
  plant(path.join(repo, dir), "git");
  return { env, repo, head };
}

function runStopGate({ env, repo }) {
  fs.appendFileSync(path.join(repo, "a.test.js"), `test${SKIP}("later", () => {});\n`);
  return runNode(path.join(ROOT, "hooks", "stop-gate.mjs"), [], {
    input: JSON.stringify({ cwd: repo, terminationReason: "NO_TOOL_CALL" }),
    cwd: repo,
    env,
    timeoutMs: 60_000,
  });
}

function assertStopGateReadsRepo(planted) {
  const res = runStopGate(planted);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /a\.test\.js: detected skipped test/);
}

function assertWorkspaceReadsRepo({ env, repo, head }) {
  const res = runNode(path.join(ROOT, "scripts", "ignis-workspace.mjs"), ["init", "--json"], { cwd: repo, env, timeoutMs: 30_000 });
  assert.equal(res.status, 0, res.stderr);
  const { baseSha, branch } = JSON.parse(res.stdout);
  assert.deepEqual({ baseSha, branch }, { baseSha: head, branch: "main" });
}

test("the stop gate runs the git of PATH when the repository holds a git.exe", ONLY_WINDOWS, (t) => {
  assertStopGateReadsRepo(repoWithPlantedGit(t));
});

test("ignis-workspace runs the git of PATH when the repository holds a git.exe", ONLY_WINDOWS, (t) => {
  assertWorkspaceReadsRepo(repoWithPlantedGit(t));
});

const RELATIVE_ENTRIES = [".", "bin", WIN ? "%IGNIS_NOT_SET%\\bin" : ""];

for (const entry of RELATIVE_ENTRIES) {
  const plantedFirst = (t) => {
    const planted = repoWithPlantedGit(t, entry);
    const key = pathKey(planted.env);
    planted.env[key] = `${entry}${path.delimiter}${planted.env[key]}`;
    return planted;
  };

  test(`the stop gate runs the real git when PATH starts with the entry "${entry}"`, (t) => {
    assertStopGateReadsRepo(plantedFirst(t));
  });

  test(`ignis-workspace runs the real git when PATH starts with the entry "${entry}"`, (t) => {
    assertWorkspaceReadsRepo(plantedFirst(t));
  });
}

test("with only relative entries in PATH the stop gate ends as it does without git", (t) => {
  const [relative, missing] = [RELATIVE_ENTRIES.join(path.delimiter), mk(t)].map((searchPath) => {
    const planted = repoWithPlantedGit(t);
    planted.env[pathKey(planted.env)] = searchPath;
    const { status, stdout, stderr } = runStopGate(planted);
    return { status, stdout: stdout.replaceAll(JSON.stringify(planted.repo).slice(1, -1), "<repo>"), stderr };
  });
  assert.equal(missing.status, 0, missing.stderr);
  assert.deepEqual(relative, missing);
});

test("with only relative entries in PATH a program is not found", (t) => {
  const cwd = mk(t);
  plant(cwd, "git");
  const env = childEnv(t);
  env[pathKey(env)] = RELATIVE_ENTRIES.join(path.delimiter);
  const output = runSource(
    t,
    `import { spawnSync } from "node:child_process";
    import ${moduleUrl("scripts", "lib", "program-lookup.mjs")};
    console.log(spawnSync("git", ["--version"], { windowsHide: true }).error?.code);`,
    { cwd, env }
  );
  assert.equal(output, "ENOENT");
});

test("a relative program with a folder starts, and so does one of the PATH that a server sets itself", (t) => {
  const cwd = mk(t);
  plant(cwd, "ignis-planted");
  const env = childEnv(t);
  const output = runSource(
    t,
    `import { spawnSync } from "node:child_process";
    import { resolvePlatformCommand } from ${moduleUrl("scripts", "broker", "adapters.mjs")};
    const start = (name, env) => {
      const { command, args, options } = resolvePlatformCommand(name, [], env);
      return spawnSync(command, args, { env, windowsHide: true, ...options }).status;
    };
    const own = { ...process.env, ${JSON.stringify(pathKey(env))}: "." };
    console.log(JSON.stringify([
      ...${JSON.stringify(WIN ? ["./ignis-planted", ".\\ignis-planted"] : ["./ignis-planted"])}.map((name) => start(name, process.env)),
      start("ignis-planted", own),
    ]));`,
    { cwd, env }
  );
  assert.deepEqual(JSON.parse(output), WIN ? [0, 0, 0] : [0, 0]);
});

test("a quoted PATH entry with semicolons is one folder", ONLY_WINDOWS, (t) => {
  const cwd = mk(t);
  plant(path.join(cwd, "bin"), "ignis-planted");
  const env = childEnv(t);
  const real = path.join(mk(t), "a;bin;b");
  plant(real, "ignis-real");
  env[pathKey(env)] = `"${real}"`;
  const output = runSource(
    t,
    `import { resolveWindowsExecutable } from ${moduleUrl("scripts", "broker", "adapters.mjs")};
    console.log(JSON.stringify(["ignis-planted", "ignis-real"].map((name) => resolveWindowsExecutable(name))));`,
    { cwd, env }
  );
  assert.deepEqual(JSON.parse(output), ["ignis-planted", path.join(real, "ignis-real.exe")]);
});

/** PATH after the import of program-lookup.mjs, for each value of PATH before it. */
function pathsAfterImport(t, values) {
  const output = runSource(
    t,
    `const after = [];
    for (const [index, value] of ${JSON.stringify(values)}.entries()) {
      process.env.PATH = value;
      await import(${moduleUrl("scripts", "lib", "program-lookup.mjs")} + "?" + index);
      after.push(process.env.PATH);
    }
    console.log(JSON.stringify(after));`,
    { cwd: mk(t), env: childEnv(t) }
  );
  return JSON.parse(output);
}

test("a PATH without a relative entry stays as it is", (t) => {
  const values = WIN
    ? [
        "C:\\a;D:\\b",
        '"C:\\a b";C:\\c\\;C:\\a;C:\\a',
        '"C:\\a;b";C:\\c',
        "C:\\a;;C:\\b;",
        "\\\\server\\share\\bin;C:/a/",
        "",
      ]
    : ["/a:/b", "/a b/:/c/:/a:/a", '/a"b;c:/d'];
  assert.deepEqual(pathsAfterImport(t, values), values);
});

test("only the folders of PATH that do not depend on the current drive or folder are kept", (t) => {
  const cases = WIN
    ? [
        ["\\tools;C:\\a", "C:\\a"],
        ["/tools;C:\\a", "C:\\a"],
        ["C:tools;C:\\a", "C:\\a"],
        ["C:;C:\\a", "C:\\a"],
        ['C:\\a;".";"bin"', "C:\\a"],
        ['"";C:\\a', "C:\\a"],
        ['bin;"C:\\a;b"', '"C:\\a;b"'],
        ['C:\\a";.;"C:\\b', 'C:\\a"'],
        [".;%IGNIS_NOT_SET%\\bin", ""],
        [" \\\\server\\share;C:\\a", "C:\\a"],
        ["'C:\\b';C:\\a", "C:\\a"],
      ]
    : [
        ["/a:", "/a"],
        [":/a", "/a"],
        ["/a::/b", "/a:/b"],
        ["~/bin:$HOME/bin:/a", "/a"],
        [".:bin", "/nonexistent"],
        ["", "/nonexistent"],
      ];
  assert.deepEqual(pathsAfterImport(t, cases.map(([before]) => before)), cases.map(([, after]) => after));
});

test("killProcessTree stops the tree when the working folder holds a taskkill.exe", ONLY_WINDOWS, async (t) => {
  let pids = [];
  t.after(async () => {
    const killed = pids.filter((pid) => killIfOwn(pid, cwd));
    await waitUntil("the processes of the test to end", () => !killed.some(isPidAlive), 5000);
  });
  const cwd = mk(t);
  plant(cwd, "taskkill");
  const parent = `const { pid } = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)", process.argv[1]], { stdio: "ignore", detached: true, windowsHide: true });
    console.log(pid);
    setTimeout(() => {}, 60000);`;
  pids = JSON.parse(
    runSource(
      t,
      `import { spawn } from "node:child_process";
      import os from "node:os";
      import { killProcessTree } from ${moduleUrl("scripts", "broker", "adapters.mjs")};
      const child = spawn(process.execPath, ["-e", ${JSON.stringify(parent)}, ${JSON.stringify(cwd)}], { cwd: os.tmpdir(), stdio: ["ignore", "pipe", "ignore"], detached: true, windowsHide: true });
      const grandchild = await new Promise((resolve) => child.stdout.once("data", (data) => resolve(Number(data))));
      await killProcessTree(child.pid);
      console.log(JSON.stringify([child.pid, grandchild]));
      process.exit(0);`,
      { cwd, env: childEnv(t) }
    )
  );
  assert.equal(pids.filter(Number.isInteger).length, 2);
  await waitUntil("both processes of the tree to end", () => !pids.some(isPidAlive), 5000);
});

test("a program that only the working folder has does not start", ONLY_WINDOWS, (t) => {
  const cwd = mk(t);
  plant(cwd, "ignis-planted");
  const outcome = runSource(
    t,
    `import { spawn } from "node:child_process";
    import { resolvePlatformCommand } from ${moduleUrl("scripts", "broker", "adapters.mjs")};
    const { command, args, options } = resolvePlatformCommand("ignis-planted");
    const child = spawn(command, args, { stdio: "ignore", windowsHide: true, ...options });
    child.on("error", ({ code }) => console.log(code));
    child.on("spawn", () => console.log("started"));`,
    { cwd, env: childEnv(t) }
  );
  assert.equal(outcome, "ENOENT");
});

/** A .cmd shim in the form that npm writes: resolvePlatformCommand starts its script with node directly. */
function plantNodeShim(dir) {
  fs.writeFileSync(path.join(dir, "ignis-planted.cmd"), '@node "%~dp0planted.js" %*\r\n');
  fs.writeFileSync(path.join(dir, "planted.js"), 'console.log("planted");\n');
}

test("a node shim that only the working folder has does not start by its full name", ONLY_WINDOWS, (t) => {
  const cwd = mk(t);
  plantNodeShim(cwd);
  const output = runSource(
    t,
    `import { spawnSync } from "node:child_process";
    import { resolvePlatformCommand } from ${moduleUrl("scripts", "broker", "adapters.mjs")};
    const outputs = ["ignis-planted.cmd", "./ignis-planted.cmd"].map((name) => {
      const { command, args, options } = resolvePlatformCommand(name);
      return spawnSync(command, args, { encoding: "utf8", windowsHide: true, ...options }).stdout.trim();
    });
    console.log(JSON.stringify(outputs));`,
    { cwd, env: childEnv(t) }
  );
  assert.deepEqual(JSON.parse(output), ["", "planted"]);
});

test("detectCli reports a program of the working folder only when the name has a folder", ONLY_WINDOWS, (t) => {
  const cwd = mk(t);
  plantNodeShim(cwd);
  const output = runSource(
    t,
    `import { detectCli } from ${moduleUrl("scripts", "broker", "onboarding.mjs")};
    console.log(JSON.stringify(["ignis-planted.cmd", "./ignis-planted.cmd"].map(detectCli)));`,
    { cwd, env: childEnv(t) }
  );
  assert.deepEqual(JSON.parse(output), [
    { available: false, path: null },
    { available: true, path: "./ignis-planted.cmd" },
  ]);
});

test("a .cmd program with the env of a worker starts the programs of PATH, not of the working folder", ONLY_WINDOWS, (t) => {
  const cwd = mk(t);
  const bin = mk(t);
  fs.writeFileSync(path.join(bin, "tool.cmd"), "@call inner\r\n");
  fs.writeFileSync(path.join(bin, "inner.cmd"), "@echo the real one\r\n");
  plant(cwd, "inner");
  const env = childEnv(t);
  const key = pathKey(env);
  env[key] = `${bin}${path.delimiter}${env[key]}`;
  const output = runSource(
    t,
    `import { spawnSync } from "node:child_process";
    import { resolvePlatformCommand } from ${moduleUrl("scripts", "broker", "adapters.mjs")};
    import { buildWorkerChildEnv } from ${moduleUrl("scripts", "workers", "constants.mjs")};
    const env = buildWorkerChildEnv();
    const { command, args, options } = resolvePlatformCommand("tool", [], env);
    console.log(spawnSync(command, args, { env, encoding: "utf8", windowsHide: true, ...options }).stdout);`,
    { cwd, env }
  );
  assert.equal(output, "the real one");
});

test("every hook and script that starts programs imports program-lookup.mjs", () => {
  const starters = ["hooks", "scripts"]
    .flatMap((dir) => fs.readdirSync(path.join(ROOT, dir), { recursive: true }).map((name) => path.join(dir, name)))
    .filter((file) => file.endsWith(".mjs"))
    .map((file) => ({ file: file.replaceAll("\\", "/"), source: fs.readFileSync(path.join(ROOT, file), "utf8") }))
    .filter(({ source }) => /["'](?:node:)?child_process["']/.test(source));
  assert.notEqual(starters.length, 0);
  const missing = starters.filter(({ source }) => !/^import (?:\{[^}]*\} from )?"\.[./\w-]*\/program-lookup\.mjs";\r?$/m.test(source));
  assert.equal(missing.length, 0, `no import of program-lookup.mjs in: ${missing.map(({ file }) => file).join(", ")}`);
});

test("importing the module leaves the environment as it was outside Windows", { skip: WIN }, (t) => {
  const output = runSource(
    t,
    `const before = JSON.stringify(process.env);
    await import(${moduleUrl("scripts", "lib", "program-lookup.mjs")});
    console.log(JSON.stringify(process.env) === before);`,
    { cwd: mk(t), env: childEnv(t) }
  );
  assert.equal(output, "true");
});
