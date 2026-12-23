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

/** `<name>.exe` in `dir`: a copy of whoami.exe, so it does something else than the real program of that name. */
function plant(dir, name) {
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

function repoWithPlantedGit(t) {
  const env = childEnv(t);
  const repo = initGitRepo(path.join(mk(t), "repo"), { env, files: { "a.test.js": "\n" } });
  const head = runGit(repo, ["rev-parse", "HEAD"], { env });
  plant(repo, "git");
  return { env, repo, head };
}

test("the stop gate runs the git of PATH when the repository holds a git.exe", ONLY_WINDOWS, (t) => {
  const { env, repo } = repoWithPlantedGit(t);
  fs.appendFileSync(path.join(repo, "a.test.js"), `test${SKIP}("later", () => {});\n`);
  const res = runNode(path.join(ROOT, "hooks", "stop-gate.mjs"), [], {
    input: JSON.stringify({ cwd: repo, terminationReason: "NO_TOOL_CALL" }),
    cwd: repo,
    env,
    timeoutMs: 60_000,
  });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /a\.test\.js: detected skipped test/);
});

test("ignis-workspace runs the git of PATH when the repository holds a git.exe", ONLY_WINDOWS, (t) => {
  const { env, repo, head } = repoWithPlantedGit(t);
  const res = runNode(path.join(ROOT, "scripts", "ignis-workspace.mjs"), ["init", "--json"], { cwd: repo, env, timeoutMs: 30_000 });
  assert.equal(res.status, 0, res.stderr);
  const { baseSha, branch } = JSON.parse(res.stdout);
  assert.deepEqual({ baseSha, branch }, { baseSha: head, branch: "main" });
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
  const pathKey = Object.keys(env).find((key) => key.toUpperCase() === "PATH");
  env[pathKey] = `${bin}${path.delimiter}${env[pathKey]}`;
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
  const missing = starters.filter(({ source }) => !/^import "\.[./\w-]*\/program-lookup\.mjs";\r?$/m.test(source));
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
