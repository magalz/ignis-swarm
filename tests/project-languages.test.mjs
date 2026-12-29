import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { HEADLESS_REVIEW_MARKER } from "../hooks/lib.mjs";
import { LANGUAGES } from "../scripts/lib/code-intelligence.mjs";
import { writeProjectState } from "../scripts/lib/project-state.mjs";
import { describeRun, initGitRepo, isolatedEnv, pathKey, runGit, runNode, withGitPreload, writeOnboardingState } from "./helpers.mjs";

const WIN = process.platform === "win32";
const PLUGIN_ROOT = path.resolve(import.meta.dirname, "..");
const CLI = path.join(PLUGIN_ROOT, "scripts", "ignis-project.mjs");
const HOOK = path.join(PLUGIN_ROOT, "hooks", "session-start.mjs");
const NOTICE = "[ignis-swarm][Code Intelligence]";
const HOOK_TRIES = 5;

const installOf = (id) => LANGUAGES.find((language) => language.id === id).install;
const sources = (extension, count) => Object.fromEntries(Array.from({ length: count }, (_, index) => [`src/f${index}.${extension}`, "\n"]));

function gitFolder() {
  const { stdout } = spawnSync(WIN ? "where.exe" : "which", ["git"], { encoding: "utf8" });
  return path.dirname(stdout.split(/\r?\n/)[0]);
}

function plantProgram(pc, name, source = "") {
  const script = path.join(pc.bin, `${name}.mjs`);
  fs.writeFileSync(script, source);
  if (WIN) fs.writeFileSync(path.join(pc.bin, `${name}.cmd`), `@"${process.execPath}" "%~dp0${name}.mjs" %*\r\n`);
  else fs.writeFileSync(path.join(pc.bin, name), `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
}

/** A computer with git and a stand-in of mcpls, which says for each asked language what `doctor` holds (else "missing"), and a project with `files` in git. */
function computer(t, { server = "mcpls", isOwn = false, entry = {}, files = {}, doctor = {}, setup = "done" } = {}) {
  const iso = isolatedEnv();
  t.after(iso.cleanup);
  const { root, brokerHome, brokerData } = iso.dirs;
  const pc = { root, brokerData, env: iso.env, bin: path.join(root, "bin"), project: path.join(root, "project"), started: path.join(root, "mcpls.started") };
  fs.mkdirSync(pc.bin);
  if (!WIN) fs.symlinkSync(path.join(gitFolder(), "git"), path.join(pc.bin, "git"));
  const system = WIN ? [gitFolder(), path.join(process.env.SystemRoot, "System32")] : [];
  pc.env[pathKey(pc.env)] = [pc.bin, ...system].join(path.delimiter);
  plantProgram(
    pc,
    "mcpls",
    `import fs from "node:fs";
const doctor = ${JSON.stringify(doctor)};
fs.writeFileSync(${JSON.stringify(pc.started)}, "");
const ids = [...fs.readFileSync(process.argv[3], "utf8").matchAll(/^language_id = "(\\w+)"$/gm)].map(([, id]) => id);
const servers = ids.map((id) => ({
  id,
  executable: doctor[id] ? "/tools/" + id : null,
  initialize: doctor[id] === "ready" ? { outcome: "succeeded" } : { outcome: "failed", error: doctor[id] ?? "not found" },
}));
process.stdout.write(JSON.stringify({ servers }));
`
  );
  writeOnboardingState(brokerData, { codeIntelligence: { server } });
  const config = isOwn ? path.join(root, "own.toml") : path.join(brokerHome, "mcpls.toml");
  const mcpls = { transport: "stdio", command: path.join(pc.bin, "mcpls"), args: ["--config", config], perWorkspace: true, enabled: true, ...entry };
  fs.writeFileSync(path.join(brokerHome, "servers.json"), JSON.stringify({ version: 1, servers: { mcpls } }));
  initGitRepo(pc.project, { env: pc.env, files });
  if (setup) writeProjectState(pc.project, { setup });

  const stateFile = path.join(pc.project, ".ignis-swarm", "project.json");
  pc.stateFile = stateFile;
  pc.stateText = () => (fs.existsSync(stateFile) ? fs.readFileSync(stateFile, "utf8") : null);
  pc.answers = () => JSON.parse(pc.stateText()).codeIntelligence;
  pc.run = (...args) => runNode(CLI, ["languages", "--cwd", pc.project, ...args], { env: pc.env, cwd: root, timeoutMs: 60_000 });
  pc.text = (...args) => {
    const res = pc.run(...args);
    assert.equal(res.status, 0, describeRun(res));
    return res.stdout;
  };
  pc.json = (...args) => JSON.parse(pc.text(...args, "--json"));
  pc.ids = (...args) => pc.json(...args).languages.map(({ id }) => id);
  pc.hook = (payload = {}) => {
    const input = JSON.stringify({ cwd: pc.project, lastUserInput: "hi", ...payload });
    const res = runNode(HOOK, [], { input, env: pc.env, cwd: root, timeoutMs: 60_000 });
    assert.equal(res.status, 0, describeRun(res));
    const text = JSON.parse(res.stdout).injectSteps?.[0].systemMessage.systemMessage ?? "";
    return text.split("\n").find((line) => line.startsWith(NOTICE)) ?? null;
  };
  // A computer under load can pass the time limit of the check, which is silent and changes nothing: then the next session shows it.
  pc.hookNotice = () => {
    for (let tries = HOOK_TRIES; tries > 0; tries -= 1) {
      const notice = pc.hook();
      if (notice) return notice;
      assert.equal(pc.answers(), undefined, "a silent session recorded an answer");
    }
    return null;
  };
  return pc;
}

const COUNTS = [
  ["3 files count and 2 do not in a big project", { ...sources("java", 10), ...sources("go", 3), ...sources("rs", 2) }, ["go"]],
  ["one file does not count with 10 source files", { ...sources("java", 9), ...sources("go", 1) }, []],
  ["one file counts with 9 source files", { ...sources("java", 8), ...sources("go", 1) }, ["go"]],
  ["files that are no source do not make a project big", { ...sources("md", 20), ...sources("go", 1) }, ["go"]],
];

for (const [name, files, expected] of COUNTS) {
  test(`languages: ${name}`, (t) => {
    assert.deepEqual(computer(t, { files }).ids(), expected);
  });
}

test("languages does not count a file that git does not track", (t) => {
  const pc = computer(t, { files: sources("go", 1) });
  for (const name of ["a.py", "b.py", "c.py"]) fs.writeFileSync(path.join(pc.project, name), "\n");
  assert.deepEqual(pc.ids(), ["go"]);
});

test("languages gives the status, the reason and the install command, and writes nothing", (t) => {
  const pc = computer(t, { files: { ...sources("go", 1), ...sources("py", 1), ...sources("rs", 1) }, doctor: { python: "ready", rust: "no component" }, setup: null });
  const [go, rust] = ["go", "rust"].map(installOf);
  assert.deepEqual(pc.json(), {
    enabled: true,
    never: false,
    languages: [
      { id: "python", label: "Python", status: "ready", path: "/tools/python", reason: null, install: null },
      { id: "go", label: "Go", status: "missing", path: null, reason: "gopls is not on PATH.", install: go },
      { id: "rust", label: "Rust", status: "broken", path: "/tools/rust", reason: "no component", install: rust },
    ],
  });
  const text = pc.text();
  assert.match(text, /^Python: ready$/m);
  assert.match(text, /^Go: missing\. gopls is not on PATH\.$/m);
  assert.match(text, /^  path: \/tools\/rust$/m);
  assert.equal(text.match(/^  path: /gm)?.length, 1, text);
  for (const part of [go.command, go.note, rust.command]) assert.ok(text.includes(part), text);
  assert.equal(fs.existsSync(path.join(pc.project, ".ignis-swarm")), false);
});

for (const [name, options, reason] of [
  ["there is no choice", { server: null }, /no code-intelligence server is chosen/],
  ["another server is chosen", { server: "serena" }, /serena/],
  ["mcpls is the user's own", { isOwn: true }, /your own/],
  ["the program of mcpls is gone", { entry: { command: path.join(PLUGIN_ROOT, "no-such-folder", "mcpls") } }, /ignis-broker code-intelligence --set-up-mcpls/],
  ["mcpls is turned off", { entry: { enabled: false } }, /ignis-broker code-intelligence --set-up-mcpls/],
]) {
  test(`languages is not enabled and starts nothing when ${name}`, (t) => {
    const pc = computer(t, { ...options, files: sources("go", 3) });
    assert.deepEqual(pc.json(), { enabled: false, never: false, languages: [] });
    const text = pc.text();
    assert.match(text, /^Nothing was checked: [^\n]+\n$/);
    assert.match(text, reason);
    assert.equal(pc.hook(), null);
    assert.equal(fs.existsSync(pc.started), false);
    assert.equal(pc.answers(), undefined);
  });
}

test("--stack takes ids and names in any case, and names what is not in the list", (t) => {
  const pc = computer(t, { files: sources("go", 3) });
  const stack = ["--stack", "TypeScript, c++,RUST,cobol,rust"];
  assert.deepEqual(pc.ids(...stack), ["typescript", "rust", "cpp"]);
  assert.match(pc.text(...stack), /^Not in the list, so not checked: "cobol"$/m);
  assert.deepEqual(pc.ids("--stack", "cobol"), []);
});

test("--answer shown and later add the languages, and the same answer twice leaves the same file", (t) => {
  const pc = computer(t, { files: sources("go", 3) });
  assert.deepEqual(pc.json("--answer", "later"), { never: false, answered: ["go"] });
  assert.deepEqual(pc.answers(), { never: false, answered: ["go"] });
  pc.text("--answer", "shown", "--stack", "Rust,go");
  assert.deepEqual(pc.answers(), { never: false, answered: ["go", "rust"] });
  const before = pc.stateText();
  pc.text("--answer", "shown", "--stack", "Rust,go");
  assert.equal(pc.stateText(), before);
  assert.equal(fs.existsSync(pc.started), false, "an answer checks nothing");
});

test("--answer never is kept, adds no language and leaves the same file the second time", (t) => {
  const pc = computer(t, { files: sources("go", 3) });
  pc.text("--answer", "never");
  assert.deepEqual(pc.answers(), { never: true, answered: [] });
  const before = pc.stateText();
  pc.text("--answer", "never");
  assert.equal(pc.stateText(), before);
  assert.equal(pc.json().never, true);
  assert.equal(pc.hook(), null);
});

test("an answer without a language writes nothing", (t) => {
  const pc = computer(t);
  const before = pc.stateText();
  pc.text("--answer", "shown");
  assert.equal(pc.stateText(), before);
});

test("a wrong answer is a usage error, and an answer needs a project setup", (t) => {
  const pc = computer(t, { files: sources("go", 3), setup: null });
  for (const [answer, message] of [["maybe", /usage: ignis-project languages/], ["shown", /project setup has not run here/]]) {
    const res = pc.run("--answer", answer);
    assert.equal(res.status, 1, describeRun(res));
    assert.match(res.stderr, message);
  }
  assert.equal(pc.stateText(), null);
});

test("a state file that git tracks is not read, not written and gives no notice", (t) => {
  const pc = computer(t, { files: sources("go", 3) });
  writeProjectState(pc.project, { codeIntelligence: { never: true, answered: [] } });
  runGit(pc.project, ["add", "-f", ".ignis-swarm/project.json"], { env: pc.env });
  assert.equal(pc.json().never, false);
  const res = pc.run("--answer", "shown");
  assert.equal(res.status, 1, describeRun(res));
  assert.match(res.stderr, /git tracks files under \.ignis-swarm\//);
  writeProjectState(pc.project, { codeIntelligence: { never: false, answered: [] } });
  const before = pc.stateText();
  assert.equal(pc.hook(), null);
  assert.equal(pc.stateText(), before);
});

test("session-start names a new language without a program once, and starts no language server", (t) => {
  const pc = computer(t, { files: { ...sources("go", 1), ...sources("rs", 1), ...sources("py", 1) } });
  plantProgram(pc, "pyright-langserver");
  const notice = pc.hookNotice();
  assert.ok(notice, "no notice");
  assert.match(notice, /found for Go and Rust: /);
  for (const id of ["go", "rust"]) assert.ok(notice.includes(installOf(id).command), notice);
  const commands = [pc.project, fs.realpathSync(pc.project)].map((dir) => `node "${CLI}" languages --stack go,rust --answer shown --cwd "${dir}"`);
  assert.ok(commands.some((command) => notice.includes(command)), notice);
  assert.deepEqual(pc.answers(), { never: false, answered: ["go", "rust"] });
  assert.equal(pc.hook(), null);

  for (const name of ["a.ts", "b.ts", "c.ts"]) fs.writeFileSync(path.join(pc.project, name), "\n");
  runGit(pc.project, ["add", "-A"], { env: pc.env });
  let later = null;
  for (let tries = HOOK_TRIES; tries > 0 && !later; tries -= 1) later = pc.hook();
  assert.match(later ?? "", /found for TypeScript: /);
  assert.deepEqual(pc.answers().answered, ["go", "rust", "typescript"]);
  assert.equal(fs.existsSync(pc.started), false);
});

for (const [name, options, prepare, payload] of [
  ["the program is found", {}, (pc) => fs.writeFileSync(path.join(pc.bin, WIN ? "gopls.exe" : "gopls"), "", { mode: 0o755 })],
  ["the language was answered", {}, (pc) => pc.text("--answer", "later")],
  ["the project setup was skipped", { setup: "skipped" }],
  ["the project has no setup", { setup: null }],
  ["the onboarding is not done", {}, (pc) => writeOnboardingState(pc.brokerData, { completed: false, codeIntelligence: { server: "mcpls" } })],
  ["the session is a subagent", {}, null, { isSubagent: true }],
  ["the session is a headless review", {}, null, { lastUserInput: `${HEADLESS_REVIEW_MARKER}\nreview` }],
]) {
  test(`session-start names no language when ${name}`, (t) => {
    const pc = computer(t, { files: sources("go", 3), ...options });
    prepare?.(pc);
    const before = pc.stateText();
    assert.equal(pc.hook(payload), null);
    assert.equal(pc.stateText(), before);
  });
}

for (const [name, answer] of [
  ["slow", "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, options.timeout); return timedOut();"],
  ["failing", 'return { status: 128, signal: null, stdout: "", stderr: "fatal" };'],
]) {
  test(`a ${name} git gives no notice and no error at session start`, (t) => {
    const pc = computer(t, { files: sources("go", 3) });
    const before = pc.stateText();
    const asked = path.join(pc.root, "git.asked");
    const onlyInCheck = `if (!process.argv.includes("language-notice")) return native(command, args, options);
  fs.writeFileSync(${JSON.stringify(asked)}, "");
  ${answer}`;
    pc.env = withGitPreload(pc, `${name}-git`, onlyInCheck).env;
    assert.equal(pc.hook(), null);
    assert.equal(fs.existsSync(asked), true, "the check never asked git");
    assert.equal(pc.stateText(), before);
  });
}

/** From now on each detection of the languages, which lists all files of git, first runs `action`. */
function beforeDetection(pc, action) {
  pc.env = withGitPreload(pc, "detection", `if (args[0] === "ls-files") { ${action} } return native(command, args, options);`).env;
}

for (const [name, change] of [
  ["never", { codeIntelligence: { never: true, answered: [] } }],
  ["an answer for the only language", { codeIntelligence: { never: false, answered: ["go"] } }],
  ["a skipped setup", { setup: "skipped" }],
]) {
  test(`session-start keeps ${name}, saved while git runs, and says nothing`, (t) => {
    const pc = computer(t, { files: sources("go", 3) });
    const saved = JSON.stringify({ ...JSON.parse(pc.stateText()), ...change });
    beforeDetection(pc, `fs.writeFileSync(${JSON.stringify(pc.stateFile)}, ${JSON.stringify(saved)});`);
    assert.equal(pc.hook(), null);
    assert.equal(pc.stateText(), saved);
  });
}

test("session-start names only the languages that were not answered while git ran", (t) => {
  const pc = computer(t, { files: { ...sources("go", 3), ...sources("rs", 3) } });
  const saved = JSON.stringify({ ...JSON.parse(pc.stateText()), codeIntelligence: { never: false, answered: ["go"] } });
  beforeDetection(pc, `fs.writeFileSync(${JSON.stringify(pc.stateFile)}, ${JSON.stringify(saved)});`);
  let notice = null;
  for (let tries = HOOK_TRIES; tries > 0 && !notice; tries -= 1) notice = pc.hook();
  assert.match(notice ?? "", /--stack rust /);
  assert.match(notice, /found for Rust: /);
  assert.deepEqual(pc.answers(), { never: false, answered: ["go", "rust"] });
});

test("languages lists the files of git only when it uses them", (t) => {
  const pc = computer(t, { files: sources("go", 3) });
  const listed = path.join(pc.root, "files.listed");
  beforeDetection(pc, `fs.writeFileSync(${JSON.stringify(listed)}, "");`);
  pc.text("--answer", "never");
  assert.equal(fs.existsSync(listed), false, "--answer never");
  writeOnboardingState(pc.brokerData, { codeIntelligence: { server: null } });
  pc.text();
  assert.equal(fs.existsSync(listed), false, "not enabled");
  pc.text("--answer", "shown");
  assert.equal(fs.existsSync(listed), true, "--answer shown");
});

for (const [name, isStarted, prepare, setup = "done"] of [
  ["starts the check of the languages when the setup is done", true],
  ["starts no check of the languages without a project setup", false, null, null],
  ["starts no check of the languages after a skipped setup", false, null, "skipped"],
  ["starts no check of the languages after never", false, (pc) => writeProjectState(pc.project, { codeIntelligence: { never: true, answered: [] } })],
  ["starts no check of the languages with an invalid project.json", false, (pc) => fs.writeFileSync(pc.stateFile, "{ broken")],
  ["starts no check of the languages when git tracks the state", false, (pc) => runGit(pc.project, ["add", "-f", ".ignis-swarm/project.json"], { env: pc.env })],
]) {
  test(`session-start ${name}`, (t) => {
    const pc = computer(t, { files: sources("go", 3), setup });
    prepare?.(pc);
    const started = path.join(pc.root, "check.started");
    const setupText = `if (process.argv.includes("language-notice")) fs.writeFileSync(${JSON.stringify(started)}, "");`;
    pc.env = withGitPreload(pc, "start", "return native(command, args, options);", setupText).env;
    pc.hook();
    assert.equal(fs.existsSync(started), isStarted);
  });
}

test("session-start names no language when the answer cannot be written", (t) => {
  const pc = computer(t, { files: sources("go", 3) });
  const tried = path.join(pc.root, "write.tried");
  const preload = path.join(pc.root, "no-write.mjs");
  fs.writeFileSync(
    preload,
    `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const native = fs.renameSync;
fs.renameSync = (from, to) => {
  if (!String(to).endsWith("project.json")) return native(from, to);
  fs.writeFileSync(${JSON.stringify(tried)}, "");
  throw Object.assign(new Error("read-only"), { code: "EROFS" });
};
syncBuiltinESMExports();
`
  );
  pc.env.NODE_OPTIONS = `--import ${pathToFileURL(preload).href}`;
  for (let tries = HOOK_TRIES; tries > 0 && !fs.existsSync(tried); tries -= 1) assert.equal(pc.hook(), null);
  assert.ok(fs.existsSync(tried), "the check never came to the write");
  assert.equal(pc.answers(), undefined);
});
