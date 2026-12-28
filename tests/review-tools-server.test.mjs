import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { isPidAlive } from "../scripts/broker/lifecycle.mjs";
import { readReviewToolsReport, writeReviewToolsFiles } from "../scripts/lib/review-tools.mjs";
import { initGitRepo, isolatedEnv, killIfOwn, mk, mkTemp, pathKey, plant, removeTree, runGit, waitUntil } from "./helpers.mjs";
import { toolDefinitionProblems } from "./helpers/tool-definitions.mjs";

const WIN = process.platform === "win32";
const LIMIT = 50_000;
const NODE = process.execPath;

function commit(repo, env, files, message) {
  for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(repo, name), content);
  runGit(repo, ["add", "-A"], { env });
  runGit(repo, ["commit", "-m", message], { env });
  return runGit(repo, ["rev-parse", "HEAD"], { env });
}

/** An isolated repository with one commit, and the environment for git and the server. After-hooks run in order: servers stop before their folders go. */
function setup(t, { files = { "a.txt": "one\n" }, env: overrides } = {}) {
  const servers = [];
  t.after(() => Promise.all(servers.map((stop) => stop())));
  const iso = isolatedEnv(overrides);
  t.after(iso.cleanup);
  const repo = initGitRepo(path.join(mk(t), "repo"), { env: iso.env, files });
  return { ...iso, repo, servers };
}

/** Start the server the way the Claude CLI does: from the MCP config, with the repository as working folder. */
function start(t, { repo, env, servers, cwd = repo }, checks = []) {
  const { mcpConfigPath, reportPath } = writeReviewToolsFiles(mk(t), {
    root: repo,
    checks: checks.map((check) => ({ timeoutMs: 20_000, ...check })),
  });
  const { command, args } = Object.values(JSON.parse(fs.readFileSync(mcpConfigPath, "utf8")).mcpServers)[0];
  const child = spawn(command, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  const pending = new Map();
  const lines = [];
  let stderr = "";
  let nextId = 0;
  child.stderr.on("data", (data) => (stderr += data));
  child.stdin.on("error", () => {});
  readline.createInterface({ input: child.stdout }).on("line", (line) => {
    lines.push(line);
    const msg = JSON.parse(line);
    pending.get(msg.id)?.resolve(msg);
    pending.delete(msg.id);
  });
  const exited = new Promise((resolve) =>
    child.on("close", (code) => {
      for (const { reject } of pending.values()) reject(new Error(`server closed (exit ${code}): ${stderr}`));
      pending.clear();
      resolve(code);
    })
  );
  servers.push(() => {
    child.stdin.end();
    return exited;
  });
  const raw = (text) => child.stdin.write(`${text}\n`);
  const request = (method, params) =>
    new Promise((resolve, reject) => {
      const id = ++nextId;
      pending.set(id, { resolve, reject });
      raw(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    });
  const call = async (name, args) => {
    const { result } = await request("tools/call", { name, arguments: args });
    const parts = result.content.map(({ text }) => text);
    const text = parts.join("\n");
    assert.ok(text.length <= LIMIT, `answer has ${text.length} characters`);
    return { isError: result.isError === true, parts, text };
  };
  return { child, exited, lines, raw, request, call, reportPath, report: () => readReviewToolsReport(reportPath) };
}

function putFirstInPath(env, ...dirs) {
  env[pathKey(env)] = [...dirs, env[pathKey(env)]].join(path.delimiter);
}

const script = (name, source, extra = {}) => ({ name, command: [NODE, "--input-type=module", "-e", source], ...extra });

test("the server speaks newline-delimited JSON-RPC and answers no notification", async (t) => {
  const server = start(t, setup(t));
  server.raw("not json");
  server.raw(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }));
  const init = await server.request("initialize", {});
  assert.equal(init.result.protocolVersion, "2025-06-18");
  assert.deepEqual(init.result.capabilities, { tools: {} });
  assert.deepEqual((await server.request("ping")).result, {});
  assert.equal((await server.request("resources/list")).error.code, -32601);
  assert.equal(server.lines.length, 3);
});

test("a request with an id is answered whatever its method is", async (t) => {
  const server = start(t, setup(t));
  server.raw(JSON.stringify({ jsonrpc: "2.0", id: "n", method: "notifications/foo" }));
  await server.request("ping");
  assert.equal(JSON.parse(server.lines[0]).error?.code, -32601);
});

test("a request ends only at a newline or at the end of the input", async (t) => {
  const server = start(t, setup(t, { files: { "é.txt": "accent\n" } }));
  const show = (id, file) =>
    JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "git_show", arguments: { rev: "HEAD", path: file } } });
  const reply = (id) => server.lines.map((line) => JSON.parse(line)).find((msg) => msg.id === id)?.result.content[0].text;

  const split = Buffer.from(`${show("split", "é.txt")}\n`);
  const middle = split.indexOf(0xc3) + 1;
  server.child.stdin.write(split.subarray(0, middle));
  await new Promise((resolve) => setTimeout(resolve, 100));
  server.child.stdin.write(split.subarray(middle));
  await waitUntil("the answer to the split request", () => reply("split"), 5000);
  assert.equal(reply("split"), "accent\n");

  server.raw(show("separators", "a\u2028b\u2029c"));
  await waitUntil("the answer to the request with separators", () => reply("separators"), 5000);
  assert.match(reply("separators"), /does not exist/);

  server.child.stdin.end(JSON.stringify({ jsonrpc: "2.0", id: "last", method: "ping" }));
  assert.equal(await server.exited, 0);
  assert.equal(JSON.parse(server.lines.at(-1)).id, "last");
});

test("the report says ready only after the first tools/list, once", async (t) => {
  const server = start(t, setup(t));
  await server.request("initialize", {});
  assert.equal(server.report().ready, false);
  const { result } = await server.request("tools/list");
  assert.deepEqual(result.tools.map(({ name }) => name), ["git_log", "git_show"]);
  for (const tool of result.tools) {
    assert.equal(tool.inputSchema.additionalProperties, false);
    assert.equal(tool.annotations.readOnlyHint, true);
    assert.deepEqual(tool._meta, { "anthropic/maxResultSizeChars": LIMIT });
  }
  await waitUntil("the ready event", () => server.report().ready);
  await server.request("tools/list");
  await server.request("ping");
  assert.equal(fs.readFileSync(server.reportPath, "utf8"), '{"event":"ready"}\n');
});

test("git_log lists the commits, a range narrows them and so does a path", async (t) => {
  const ctx = setup(t);
  const first = runGit(ctx.repo, ["rev-parse", "HEAD"], ctx);
  const second = commit(ctx.repo, ctx.env, { "b[1].txt": "b\n", "b1.txt": "b\n" }, "add b");
  const { call } = start(t, ctx);
  const all = await call("git_log", {});
  assert.equal(all.isError, false);
  const lines = all.text.trim().split("\n");
  assert.equal(lines.length, 2);
  assert.match(lines[0], /^[0-9a-f]{40}\s+\d{4}-\d\d-\d\dT\S+\s+Ignis Test\s+add b$/);
  assert.ok(lines[0].startsWith(second));
  assert.match(lines[1], new RegExp(`^${first}.*initial commit$`));

  const range = await call("git_log", { rev: `${first}..main` });
  assert.match(range.text, new RegExp(`^${second}[^\n]*\n?$`));
  assert.match((await call("git_log", { path: "a.txt" })).text, new RegExp(`^${first}[^\n]*\n?$`));
  assert.match((await call("git_log", { maxCount: 1 })).text, new RegExp(`^${second}[^\n]*\n?$`));
  assert.doesNotMatch((await call("git_log", { path: "*.txt" })).text, /[0-9a-f]{40}/);
  assert.equal((await call("git_log", { rev: "main..main" })).isError, false);
});

test("git_show gives message and patch, the old content of a file, and the names of a folder", async (t) => {
  const ctx = setup(t, { files: { "a.txt": "one\n", "dir/x.txt": "x\n", "dir/sub/y.txt": "y\n", "bin.dat": Buffer.from([1, 0, 2]), "empty.txt": "" } });
  const first = runGit(ctx.repo, ["rev-parse", "HEAD"], ctx);
  commit(ctx.repo, ctx.env, { "a.txt": "two\n" }, "change a\n\nthe body");
  fs.writeFileSync(path.join(ctx.repo, "a.txt"), "working tree\n");
  const { call } = start(t, ctx);
  const shown = await call("git_show", { rev: "HEAD" });
  assert.match(shown.text, /change a\n\s*\n\s*the body[\s\S]*-one\n\+two/);
  assert.equal((await call("git_show", { rev: first, path: "a.txt" })).text, "one\n");
  assert.equal((await call("git_show", { rev: "HEAD", path: "./a.txt" })).text, "two\n");
  assert.equal((await call("git_show", { rev: "HEAD", path: "dir" })).text, "sub\nx.txt\n");
  assert.match((await call("git_show", { rev: "HEAD", path: "." })).text, /^a\.txt\nbin\.dat\ndir\n/);
  const binary = await call("git_show", { rev: "HEAD", path: "bin.dat" });
  assert.match(binary.text, /binary/);
  assert.ok(!binary.text.includes("\0"));
  assert.match((await call("git_show", { rev: "HEAD", path: "empty.txt" })).text, /empty/);
  const missing = await call("git_show", { rev: "HEAD", path: "none.txt" });
  assert.equal(missing.isError, true);
  assert.match(missing.text, /does not exist/);
});

test("git_show gives a merge commit as its diff against the first parent", async (t) => {
  const ctx = setup(t);
  runGit(ctx.repo, ["checkout", "-b", "side"], ctx);
  commit(ctx.repo, ctx.env, { "side.txt": "from side\n" }, "side work");
  runGit(ctx.repo, ["checkout", "main"], ctx);
  commit(ctx.repo, ctx.env, { "a.txt": "two\n" }, "main work");
  runGit(ctx.repo, ["merge", "--no-ff", "-m", "merge side", "side"], ctx);
  const server = start(t, ctx);
  const { text } = await server.call("git_show", { rev: "HEAD" });
  assert.match(text, /merge side[\s\S]*\+from side/);
  assert.doesNotMatch(text, /\+two/);
  const { result } = await server.request("tools/list");
  assert.match(result.tools.find(({ name }) => name === "git_show").description, /first parent/);
});

test("git_show says when lines are left out, and the way it names shows the lines of a marked text file", async (t) => {
  const ctx = setup(t, { files: { "old.txt": "one\n", ".gitattributes": "old.txt -diff\n" } });
  const before = commit(ctx.repo, ctx.env, { "old.txt": "two\n" }, "marked before");
  const files = { "old.txt": "three\n", "new.txt": "fresh\n", "bin.dat": Buffer.from([1, 0, 2]), ".gitattributes": "*.txt binary\n" };
  const here = commit(ctx.repo, ctx.env, files, "marked here");
  const { call } = start(t, ctx);
  for (const [hash, names] of [[before, ["old.txt"]], [here, ["old.txt", "new.txt", "bin.dat"]]]) {
    const { parts } = await call("git_show", { rev: hash });
    for (const name of names) assert.match(parts[0], new RegExp(`^Binary files .*b/${name} differ$`, "m"));
    assert.equal(parts.length, 2, parts[0]);
    assert.match(parts[1], /is binary or .*marks it as binary.*git_show with path.*first commit has none/);
    assert.ok(parts[1].includes(`rev ${hash} `) && parts[1].includes(`rev ${hash}^ `), parts[1]);
  }
  assert.equal((await call("git_show", { rev: here, path: "old.txt" })).text, "three\n");
  assert.equal((await call("git_show", { rev: `${here}^`, path: "old.txt" })).text, "two\n");
  assert.match((await call("git_show", { rev: here, path: "bin.dat" })).text, /The file is binary/);
  commit(ctx.repo, ctx.env, { "plain.md": "Binary files a and b differ\n" }, "nothing is left out");
  assert.equal((await call("git_show", { rev: "HEAD" })).parts.length, 1);
});

test("git_show tells of left out lines in the part of a long patch that has them", async (t) => {
  const long = Array.from({ length: 6000 }, (_, i) => `line ${i + 1}\n`).join("");
  const { call } = start(t, setup(t, { files: { "a.txt": long, "z.txt": "hidden\n", ".gitattributes": "z.txt -diff\n" } }));
  const first = await call("git_show", { rev: "HEAD" });
  assert.equal(first.parts.length, 2);
  assert.doesNotMatch(first.parts[1], /binary/);
  const last = await call("git_show", { rev: "HEAD", offset: Number(/offset (\d+)/.exec(first.parts[1])[1]) });
  assert.match(last.parts[0], /^Binary files .*z\.txt differ$/m);
  assert.match(last.parts.at(-1), /marks it as binary/);
});

test("git_show keeps the limit when a full part of a patch has left out lines", async (t) => {
  const long = Array.from({ length: 6000 }, (_, i) => `line ${i + 1}\n`).join("");
  const { call } = start(t, setup(t, { files: { "a.txt": "hidden\n", "z.txt": long, ".gitattributes": "a.txt -diff\n" } }));
  const { parts } = await call("git_show", { rev: "HEAD" });
  assert.equal(parts.length, 3);
  assert.match(parts[2], /marks it as binary/);
});

test("git_show gives a submodule change that the repository asks to ignore or to expand", async (t) => {
  const ctx = setup(t, { files: { ".gitmodules": '[submodule "sub"]\n\tpath = sub\n\turl = ./sub\n\tignore = all\n' } });
  const [before, after] = ["a".repeat(40), "b".repeat(40)];
  for (const hash of [before, after]) {
    runGit(ctx.repo, ["update-index", "--add", "--cacheinfo", `160000,${hash},sub`], ctx);
    runGit(ctx.repo, ["commit", "-m", "move sub"], ctx);
  }
  runGit(ctx.repo, ["config", "diff.submodule", "diff"], ctx);
  const { call } = start(t, ctx);
  const { text } = await call("git_show", { rev: "HEAD" });
  assert.ok(text.includes(`-Subproject commit ${before}\n+Subproject commit ${after}\n`), text);
});

test("a replaced commit is shown as it was made", async (t) => {
  const ctx = setup(t);
  const first = runGit(ctx.repo, ["rev-parse", "HEAD"], ctx);
  const second = commit(ctx.repo, ctx.env, { "a.txt": "two\n" }, "change a");
  runGit(ctx.repo, ["replace", second, first], ctx);
  const { call } = start(t, ctx);
  assert.match((await call("git_show", { rev: second })).text, /change a[\s\S]*\+two/);
  assert.match((await call("git_log", {})).text, /change a/);
});

test("unsafe or invalid input is refused and leaves no file", async (t) => {
  const ctx = setup(t);
  const before = fs.readdirSync(ctx.repo);
  const { call } = start(t, ctx);
  const refused = [
    ...["--output=x.txt", "-1", "", "nope", "HEAD\n", "^HEAD", 7].flatMap((rev) => [
      ["git_log", { rev }],
      ["git_show", { rev }],
    ]),
    ...["HEAD..", "..HEAD", "HEAD..--output=x.txt", "HEAD..nope"].map((rev) => ["git_log", { rev }]),
    ...["../x", "a/../../x", "a\\..\\x", "/x", "\\x", "C:\\x", "C:x", ":(top)x", "-x", "./C:/x", "./:(top)x", "./:x", "./-x", ".//./-x", "", "a\0b", "a\nb"].flatMap((p) => [
      ["git_log", { path: p }],
      ["git_show", { rev: "HEAD", path: p }],
    ]),
    ...[0, 101, 1.5, "5"].map((maxCount) => ["git_log", { maxCount }]),
    ...[0, -1, 9999, "1"].map((offset) => ["git_show", { rev: "HEAD", path: "a.txt", offset }]),
    ["git_log", { extra: 1 }],
    ["git_log", { constructor: 1 }],
    ["git_log", []],
    ["git_show", {}],
    ["nothing", {}],
  ];
  const answers = await Promise.all(refused.map(([name, args]) => call(name, args)));
  answers.forEach((answer, i) => {
    assert.equal(answer.isError, true, JSON.stringify(refused[i]));
    assert.match(answer.text, /^[^\n]+\.$/, JSON.stringify(refused[i]));
  });
  assert.deepEqual(fs.readdirSync(ctx.repo), before);
});

/** A program that leaves a marker file; git starts it through its shebang on every platform. */
function markerProgram(dir, name) {
  const file = path.join(dir, `${name}.sh`).replaceAll("\\", "/");
  const marker = path.join(dir, `${name}.marker`).replaceAll("\\", "/");
  fs.writeFileSync(file, `#!/bin/sh\necho started > '${marker}'\n`, { mode: 0o755 });
  return { file, marker };
}

test("git starts no program that the configuration names", async (t) => {
  const ctx = setup(t, { files: { "a.txt": "one\n", ".gitattributes": "*.txt diff=conv\n" } });
  const { repo, env } = ctx;
  const dir = mk(t);
  const external = markerProgram(dir, "external");
  const textconv = markerProgram(dir, "textconv");
  const gpg = markerProgram(dir, "gpg");
  const pager = markerProgram(dir, "pager");
  const monitor = markerProgram(dir, "monitor");
  commit(repo, env, { "a.txt": "two\n" }, "change a");
  const signed = runGit(repo, ["cat-file", "commit", "HEAD"], { env }).replace(
    /^(committer .*)$/m,
    "$1\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n AAAA\n -----END PGP SIGNATURE-----"
  );
  const object = spawnSync("git", ["hash-object", "-t", "commit", "-w", "--stdin"], { cwd: repo, env, input: `${signed}\n`, encoding: "utf8", windowsHide: true });
  runGit(repo, ["reset", "--soft", object.stdout.trim()], { env });
  for (const [key, value] of [
    ["diff.external", external.file],
    ["diff.conv.textconv", textconv.file],
    ["log.showSignature", "true"],
    ["gpg.program", gpg.file],
    ["format.pretty", "format:%G? %s"],
    ["core.pager", pager.file],
    ["core.fsmonitor", monitor.file],
  ]) runGit(repo, ["config", key, value], { env });

  spawnSync("git", ["show", "--ext-diff"], { cwd: repo, env, windowsHide: true });
  spawnSync("git", ["show"], { cwd: repo, env, windowsHide: true });
  spawnSync("git", ["status"], { cwd: repo, env, windowsHide: true });
  for (const { marker } of [external, textconv, gpg, monitor]) {
    assert.ok(fs.existsSync(marker), `the trap ${marker} works`);
    fs.rmSync(marker);
  }

  const { call } = start(t, ctx);
  assert.match((await call("git_log", {})).text, /change a/);
  assert.match((await call("git_log", { path: "a.txt" })).text, /change a/);
  assert.match((await call("git_show", { rev: "HEAD" })).text, /-one\n\+two/);
  assert.equal((await call("git_show", { rev: "HEAD", path: "a.txt" })).text, "two\n");
  assert.deepEqual(fs.readdirSync(dir).filter((name) => name.endsWith(".marker")), []);
});

test("an object that a partial clone lacks is refused and not fetched", async (t) => {
  const ctx = setup(t);
  const { repo, env } = ctx;
  const upload = markerProgram(mk(t), "upload");
  const oid = runGit(repo, ["rev-parse", "HEAD:a.txt"], { env });
  for (const [key, value] of [
    ["core.repositoryFormatVersion", "1"],
    ["extensions.partialClone", "origin"],
    ["remote.origin.url", repo],
    ["remote.origin.promisor", "true"],
    ["remote.origin.uploadpack", upload.file],
  ]) runGit(repo, ["config", key, value], { env });
  fs.rmSync(path.join(repo, ".git", "objects", oid.slice(0, 2), oid.slice(2)), { force: true });
  spawnSync("git", ["cat-file", "blob", oid], { cwd: repo, env, windowsHide: true });
  assert.ok(fs.existsSync(upload.marker), "the trap works");
  fs.rmSync(upload.marker);
  const { call } = start(t, ctx);
  assert.equal((await call("git_show", { rev: "HEAD", path: "a.txt" })).isError, true);
  assert.equal(fs.existsSync(upload.marker), false);
});

test("a long file is read in parts through the offset the answer names", async (t) => {
  const long = Array.from({ length: 4000 }, (_, i) => `line ${i + 1} ${"é".repeat(i % 60)}\n`).join("");
  const wide = `first\n${"w".repeat(LIMIT + 10)}\nlast`;
  const { call } = start(t, setup(t, { files: { "long.txt": long, "wide.txt": wide } }));
  let read = "";
  let offset = 1;
  while (offset) {
    const { parts } = await call("git_show", { rev: "HEAD", path: "long.txt", offset });
    read += parts[0];
    offset = Number(/offset (\d+)/.exec(parts[1] ?? "")?.[1] ?? 0);
  }
  assert.equal(read, long);

  const before = await call("git_show", { rev: "HEAD", path: "wide.txt" });
  assert.equal(before.parts[0], "first\n");
  assert.match(before.parts[1], /offset 2\b/);
  const cut = await call("git_show", { rev: "HEAD", path: "wide.txt", offset: 2 });
  assert.match(cut.parts[0], /^w+$/);
  assert.match(cut.parts[1], /Line 2 .*cut.*offset 3\b/);
  assert.equal((await call("git_show", { rev: "HEAD", path: "wide.txt", offset: 3 })).text, "last");
});

test("run_check is in the catalogue only when there are checks", async (t) => {
  const ctx = setup(t);
  const server = start(t, ctx, [script("unit", ""), script("lint", "")]);
  const { tools } = (await server.request("tools/list")).result;
  const tool = tools.find(({ name }) => name === "run_check");
  assert.ok(tool, "run_check is listed");
  assert.deepEqual(toolDefinitionProblems(tools), []);
  assert.match(tool.description, /unit.*lint/);
  assert.deepEqual(tool.inputSchema.properties.name.enum, ["unit", "lint"]);
  assert.equal(tool.inputSchema.additionalProperties, false);
  assert.equal(tool.annotations.readOnlyHint, false);
  assert.deepEqual(tool._meta, { "anthropic/maxResultSizeChars": LIMIT });
  const none = start(t, ctx);
  assert.equal((await none.call("run_check", { name: "unit" })).isError, true);
  assert.deepEqual(none.report().checks, []);
});

test("a check that fails is a normal answer with its code, output and event", async (t) => {
  const source = `import fs from "node:fs";
    fs.writeSync(1, "out " + process.cwd() + "\\n"); fs.writeSync(2, "err\\n");
    process.stdin.on("end", () => { fs.writeSync(1, "stdin closed\\n"); process.exit(3); }).resume();`;
  const ctx = setup(t);
  const server = start(t, ctx, [script("unit", source)]);
  const { isError, text } = await server.call("run_check", { name: "unit" });
  assert.equal(isError, false);
  assert.match(text, /^unit: exit code 3, \d+ ms\n/);
  assert.ok(text.includes(`out ${fs.realpathSync.native(ctx.repo)}\n`) || text.includes(`out ${ctx.repo}\n`), text);
  assert.match(text, /err\n/);
  assert.match(text, /stdin closed\n/);
  const [event, ...rest] = server.report().checks;
  assert.deepEqual(rest, []);
  assert.deepEqual({ ...event, durationMs: 0 }, { name: "unit", exitCode: 3, timedOut: false, durationMs: 0 });
  assert.ok(Number.isInteger(event.durationMs));
});

test("a check shows both streams in the order they arrived", async (t) => {
  const source = `import fs from "node:fs"; import { setTimeout as delay } from "node:timers/promises";
    fs.writeSync(1, "a\\n"); await delay(100); fs.writeSync(2, "b\\n"); await delay(100); fs.writeSync(1, "c\\n");`;
  const server = start(t, setup(t), [script("unit", source)]);
  assert.match((await server.call("run_check", { name: "unit" })).text, /ms\na\nb\nc\n$/);
});

test("a name outside the list runs nothing", async (t) => {
  const server = start(t, setup(t), [script("unit", "")]);
  for (const args of [{ name: "other" }, { name: "constructor" }, {}, { name: "unit", args: ["x"] }]) {
    assert.equal((await server.call("run_check", args)).isError, true);
  }
  assert.deepEqual(server.report().checks, []);
});

test("a program that does not exist is reported with no exit code", async (t) => {
  const server = start(t, setup(t), [{ name: "unit", command: ["ignis-no-such-program"] }]);
  const { isError, text } = await server.call("run_check", { name: "unit" });
  assert.equal(isError, true);
  assert.match(text, /^unit: could not start/);
  assert.equal(server.report().checks.length, 1);
  assert.equal(server.report().checks[0].exitCode, null);
  assert.equal(server.report().checks[0].timedOut, false);
});

test("a program given by a path is looked up from the root", async (t) => {
  const ctx = setup(t);
  const name = WIN ? "own.cmd" : "own.sh";
  fs.mkdirSync(path.join(ctx.repo, "bin"));
  fs.writeFileSync(path.join(ctx.repo, "bin", name), WIN ? "@echo own program\r\n" : "#!/bin/sh\necho own program\n", { mode: 0o755 });
  const server = start(t, { ...ctx, cwd: mk(t) }, [{ name: "unit", command: [`./bin/${name}`] }]);
  assert.match((await server.call("run_check", { name: "unit" })).text, /exit code 0[\s\S]*own program/);
});

const TREE = `import { spawn } from "node:child_process"; import fs from "node:fs";
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "inherit", windowsHide: true, detached: process.platform === "win32" });
  fs.writeFileSync("pids", process.pid + " " + child.pid + " ");
  setInterval(() => {}, 1000);`;

const readPids = (dir) => {
  try {
    const text = fs.readFileSync(path.join(dir, "pids"), "utf8");
    return text.endsWith(" ") ? text.trim().split(" ").map(Number) : [];
  } catch {
    return [];
  }
};

test("a check that never ends is stopped with its child at the time limit, by the taskkill of the system", async (t) => {
  const ctx = setup(t);
  if (WIN) plant(ctx.repo, "taskkill");
  const server = start(t, ctx, [script("unit", TREE, { timeoutMs: 1000 })]);
  const { isError, text } = await server.call("run_check", { name: "unit" });
  assert.equal(isError, false);
  assert.match(text, /^unit: timed out after 1000 ms, \d+ ms\n/);
  const pids = readPids(ctx.repo);
  assert.equal(pids.length, 2);
  await waitUntil("both processes to end", () => !pids.some(isPidAlive), 5000);
  const [event] = server.report().checks;
  assert.equal(event.timedOut, true);
  assert.equal(event.exitCode, null);
});

test("a process that a check leaves in the background ends with the check", { skip: WIN }, async (t) => {
  const ctx = setup(t);
  const command = ["sh", "-c", 'sleep 30 >/dev/null 2>&1 & printf "%s " "$!" > pids; echo done'];
  const server = start(t, ctx, [{ name: "unit", command }]);
  assert.match((await server.call("run_check", { name: "unit" })).text, /^unit: exit code 0, \d+ ms\ndone\n$/);
  const [pid] = readPids(ctx.repo);
  assert.ok(pid);
  await waitUntil("the background process to end", () => !isPidAlive(pid), 5000);
});

for (const [how, stop] of [
  ["stdin closes", (child) => child.stdin.end()],
  ["SIGTERM arrives", (child) => child.kill("SIGTERM")],
  ["SIGINT arrives", (child) => child.kill("SIGINT")],
]) {
  test(`when ${how} during a check, the check and the server end and the report names the check`, { skip: WIN && how !== "stdin closes" }, async (t) => {
    const ctx = setup(t);
    const server = start(t, ctx, [script("unit", TREE)]);
    const calls = [server.call("run_check", { name: "unit" }), server.call("run_check", { name: "unit" })];
    const answer = Promise.all(calls.map((call) => assert.rejects(call, /server closed/)));
    answer.catch(() => {});
    await waitUntil("the check to start", () => readPids(ctx.repo).length === 2, 5000);
    const pids = readPids(ctx.repo);
    stop(server.child);
    assert.equal(await server.exited, 0);
    await answer;
    await waitUntil("both processes to end", () => !pids.some(isPidAlive), 5000);
    assert.deepEqual(server.report().checks, [{ name: "unit", exitCode: null, timedOut: false, durationMs: null }]);
  });
}

const CANCEL = "notifications/cancelled";
const message = (method, params, id) => JSON.stringify({ jsonrpc: "2.0", id, method, params });
const toolCall = (id, name, args) => message("tools/call", { name, arguments: args }, id);
const cancel = (requestId) => message(CANCEL, { requestId, reason: "not needed" });
const answersTo = ({ lines }, id) => lines.map((line) => JSON.parse(line)).filter((msg) => msg.id === id);
const unfinished = (name) => ({ name, exitCode: null, timedOut: false, durationMs: null });
const WAIT_FOR_GO = `import fs from "node:fs"; fs.writeFileSync("waiting", "");
  setInterval(() => { if (fs.existsSync("go")) process.exit(0); }, 50);`;

test("a cancelled check ends with its child, gets no answer, is reported as not finished, and the next check runs", async (t) => {
  const ctx = setup(t);
  const server = start(t, ctx, [script("unit", TREE), script("quick", "")]);
  server.raw(toolCall("run", "run_check", { name: "unit" }));
  await waitUntil("the check to start", () => readPids(ctx.repo).length === 2, 5000);
  const pids = readPids(ctx.repo);
  server.raw(cancel("run"));
  await waitUntil("both processes to end", () => !pids.some(isPidAlive), 5000);
  assert.match((await server.call("run_check", { name: "quick" })).text, /^quick: exit code 0/);
  assert.deepEqual(answersTo(server, "run"), []);
  const [first, second, ...rest] = server.report().checks;
  assert.deepEqual(first, unfinished("unit"));
  assert.deepEqual({ name: second.name, exitCode: second.exitCode }, { name: "quick", exitCode: 0 });
  assert.deepEqual(rest, []);
});

test("a check that is cancelled while it waits never starts, and the check behind it runs", async (t) => {
  const ctx = setup(t);
  const started = `import fs from "node:fs"; fs.writeFileSync("started", "");`;
  const server = start(t, ctx, [script("first", WAIT_FOR_GO), script("second", started), script("third", "")]);
  const first = server.call("run_check", { name: "first" });
  server.raw(toolCall("queued", "run_check", { name: "second" }));
  const third = server.call("run_check", { name: "third" });
  await waitUntil("the first check to start", () => fs.existsSync(path.join(ctx.repo, "waiting")), 5000);
  server.raw(cancel("queued"));
  await server.request("ping");
  fs.writeFileSync(path.join(ctx.repo, "go"), "");
  assert.match((await first).text, /^first: exit code 0/);
  assert.match((await third).text, /^third: exit code 0/);
  assert.deepEqual(answersTo(server, "queued"), []);
  assert.equal(fs.existsSync(path.join(ctx.repo, "started")), false);
  assert.deepEqual(server.report().checks.map(({ name }) => name), ["first", "third"]);
});

test("a cancelled git call gets no answer and the server goes on", async (t) => {
  const server = start(t, setup(t));
  server.raw(`${toolCall("git", "git_show", { rev: "HEAD" })}\n${cancel("git")}`);
  for (let i = 0; i < 3; i += 1) assert.match((await server.call("git_show", { rev: "HEAD" })).text, /initial commit/);
  assert.deepEqual(answersTo(server, "git"), []);
});

test("a cancel that names no open request changes nothing, and initialize is never cancelled", async (t) => {
  const ctx = setup(t);
  const server = start(t, ctx, [script("unit", WAIT_FOR_GO)]);
  server.raw(`${message("initialize", {}, "init")}\n${cancel("init")}`);
  await server.request("ping");
  assert.equal(answersTo(server, "init").length, 1);
  server.raw(toolCall("1", "run_check", { name: "unit" }));
  await waitUntil("the check to start", () => fs.existsSync(path.join(ctx.repo, "waiting")), 5000);
  for (const id of [1, "init", "unknown", null, undefined, {}, ["1"]]) server.raw(cancel(id));
  for (const params of [undefined, null, "1", 1, ["1"]]) server.raw(message(CANCEL, params));
  server.raw(message(CANCEL, { requestId: "1" }, "with-id"));
  server.raw(message(CANCEL, { requestId: "1" }, null));
  await server.request("ping");
  assert.equal(answersTo(server, "with-id")[0].error.code, -32601);
  fs.writeFileSync(path.join(ctx.repo, "go"), "");
  await waitUntil("the answer", () => answersTo(server, "1").length === 1, 5000);
  assert.match(answersTo(server, "1")[0].result.content[0].text, /^unit: exit code 0/);
  assert.equal(server.report().checks[0].exitCode, 0);
});

test("when stdin closes right after a cancel, the check and the server end", async (t) => {
  const ctx = setup(t);
  const server = start(t, ctx, [script("unit", TREE)]);
  server.raw(toolCall("run", "run_check", { name: "unit" }));
  await waitUntil("the check to start", () => readPids(ctx.repo).length === 2, 5000);
  const pids = readPids(ctx.repo);
  server.child.stdin.end(cancel("run"));
  assert.equal(await server.exited, 0);
  await waitUntil("both processes to end", () => !pids.some(isPidAlive), 5000);
  assert.deepEqual(answersTo(server, "run"), []);
  assert.deepEqual(server.report().checks, [unfinished("unit")]);
});

test("a check behind a script ends with the server also when the report folder is gone", async (t) => {
  const ctx = setup(t);
  const wrapper = path.join(mk(t), WIN ? "long.cmd" : "long.sh");
  fs.writeFileSync(
    wrapper,
    WIN
      ? `@powershell -NoProfile -Command "[IO.File]::WriteAllText('pids', [string]$PID + ' '); [Threading.Thread]::Sleep(30000) # ${wrapper}"\r\n`
      : `#!/bin/sh\n"${NODE}" -e "setTimeout(() => {}, 30000)" "${wrapper}" &\nprintf "%s " "$!" > pids\nwait\n`,
    { mode: 0o755 }
  );
  const server = start(t, ctx, [{ name: "unit", command: [wrapper] }]);
  const answer = assert.rejects(server.call("run_check", { name: "unit" }), /server closed/);
  answer.catch(() => {});
  await waitUntil("the check to start", () => readPids(ctx.repo).length === 1, 15_000);
  const [pid] = readPids(ctx.repo);
  t.after(() => killIfOwn(pid, wrapper));
  fs.rmSync(path.dirname(server.reportPath), { recursive: true });
  server.child.stdin.end();
  const code = await server.exited;
  await answer;
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.deepEqual({ code, checkAlive: isPidAlive(pid) }, { code: 0, checkAlive: false });
});

test("a check sees no secret and no setting of the plugin or of Claude", async (t) => {
  const ctx = setup(t, {
    env: { ANTHROPIC_API_KEY: "ant-value", DEEPSEEK_API_KEY: "deep-value", IGNIS_X: "ignis-value", CLAUDECODE: "1", claude_x: "1", OTHER_TOKEN: "t" },
  });
  const server = start(t, ctx, [script("unit", "console.log(JSON.stringify(process.env))")]);
  const { text } = await server.call("run_check", { name: "unit" });
  assert.match(text, /\n\{.*\}\n$/);
  const env = JSON.parse(text.slice(text.indexOf("\n") + 1));
  const names = Object.keys(env).map((key) => key.toUpperCase());
  assert.deepEqual(names.filter((name) => /^(ANTHROPIC|DEEPSEEK|IGNIS|CLAUDE|OTHER|GIT)/.test(name)), []);
  assert.ok(names.includes("PATH"));
  if (WIN) for (const name of ["PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMDATA", "SYSTEMDRIVE"]) assert.ok(names.includes(name), name);
});

test("known secrets are masked in every answer, also when split between two writes", async (t) => {
  const secret = "sekret-value-0123456789";
  const ctx = setup(t, { files: { "a.txt": `key ${secret}\n` } });
  fs.writeFileSync(path.join(ctx.dirs.brokerHome, ".env"), `SOME_TOKEN=${secret}\n`, { mode: 0o600 });
  const source = `import fs from "node:fs"; const s = ${JSON.stringify(secret)};
    fs.writeSync(1, "a " + s.slice(0, 9)); setTimeout(() => { fs.writeSync(2, "mid\\n"); fs.writeSync(1, s.slice(9) + " b\\n"); }, 150);`;
  const server = start(t, ctx, [script("unit", source)]);
  const answers = [
    await server.call("run_check", { name: "unit" }),
    await server.call("git_show", { rev: "HEAD", path: "a.txt" }),
    await server.call("git_show", { rev: "HEAD" }),
    await server.call("git_show", { rev: secret }),
  ];
  for (const { text } of answers) {
    assert.ok(!text.includes("sekret") && !text.includes("0123456789"), text);
    assert.ok(text.includes("***"), text);
  }
});

test("a check with a large output keeps the end and says that the start was cut", async (t) => {
  const source = `for (let i = 0; i < 40000; i += 1) console.log("row " + i);`;
  const server = start(t, setup(t), [script("unit", source)]);
  const { text } = await server.call("run_check", { name: "unit" });
  assert.match(text, /^unit: exit code 0, \d+ ms\n.*start.*cut/);
  assert.ok(text.endsWith("row 39999\n"));
  assert.ok(!text.includes("row 0\n"));
  assert.ok(text.length > LIMIT - 1000);
});

test("two calls at once run one after the other", async (t) => {
  const source = `import fs from "node:fs"; fs.appendFileSync("order", "start ");
    setTimeout(() => fs.appendFileSync("order", "end "), 200);`;
  const ctx = setup(t);
  const server = start(t, ctx, [script("unit", source)]);
  await Promise.all([server.call("run_check", { name: "unit" }), server.call("run_check", { name: "unit" })]);
  assert.equal(server.report().checks.length, 2);
  assert.equal(fs.readFileSync(path.join(ctx.repo, "order"), "utf8"), "start end start end ");
});

for (const first of ["", "."]) {
  test(`a program in the repository root is not started${first && " even with a relative folder in PATH"}`, async (t) => {
    const ctx = setup(t);
    const bin = mk(t);
    const suffix = WIN ? ".cmd" : "";
    const put = (name, body) =>
      fs.writeFileSync(path.join(bin, name + suffix), WIN ? `@${body}\r\n` : `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    put("tool", WIN ? "call inner" : "exec inner");
    put("inner", "echo the real one");
    for (const name of ["git", "tool", "inner"]) plant(ctx.repo, name);
    putFirstInPath(ctx.env, ...(first ? [first] : []), bin);
    const server = start(t, ctx, [{ name: "unit", command: ["tool"] }]);
    assert.match((await server.call("git_log", {})).text, /initial commit/);
    assert.match((await server.call("run_check", { name: "unit" })).text, /exit code 0, \d+ ms\nthe real one\r?\n$/);
  });
}

test("git is not taken from a PATH folder inside the repository, and the checks keep that folder", async (t) => {
  const ctx = setup(t);
  const inside = path.join(ctx.repo, "node_modules", ".bin");
  fs.mkdirSync(inside, { recursive: true });
  plant(inside, "git");
  const link = path.join(mk(t), "link");
  fs.symlinkSync(inside, link, "junction");
  putFirstInPath(ctx.env, link, inside);
  const server = start(t, ctx, [script("unit", "console.log(process.env.PATH ?? process.env.Path)")]);
  assert.match((await server.call("git_log", {})).text, /initial commit/);
  const { text } = await server.call("run_check", { name: "unit" });
  assert.ok(text.includes(`\n${link}${path.delimiter}${inside}${path.delimiter}`), text);
});

test("git is taken from a quoted folder of PATH", { skip: process.platform !== "win32" && "quotes in PATH exist only on Windows" }, async (t) => {
  const ctx = setup(t);
  const key = pathKey(ctx.env);
  const folders = ctx.env[key].split(path.delimiter).filter(Boolean);
  ctx.env[key] = folders.map((dir) => `"${dir.replaceAll('"', "")}"`).join(path.delimiter);
  assert.match((await start(t, ctx).call("git_log", {})).text, /initial commit/);
});

test("a quoted folder of PATH with a semicolon is one folder for git", { skip: !WIN && "quotes in PATH exist only on Windows" }, async (t) => {
  const answers = [];
  for (const [name, quote] of [["tools", ""], ["my;tools", '"']]) {
    const ctx = setup(t);
    const dir = path.join(mk(t), name);
    plant(dir, "git");
    ctx.env[pathKey(ctx.env)] = quote + dir + quote;
    answers.push((await start(t, ctx).call("git_log", {})).text);
  }
  assert.doesNotMatch(answers[0], /PATH/);
  assert.equal(answers[1], answers[0]);
});

test("git is refused when PATH has no folder outside the repository", async (t) => {
  const ctx = setup(t);
  const inside = path.join(ctx.repo, "bin");
  fs.mkdirSync(inside);
  plant(inside, "git");
  ctx.env[pathKey(ctx.env)] = inside;
  const { call } = start(t, ctx);
  for (const [name, args] of [["git_log", {}], ["git_show", { rev: "HEAD" }]]) {
    const { isError, text } = await call(name, args);
    assert.equal(isError, true, text);
    assert.match(text, /^[^\n]*PATH has no folder outside the repository[^\n]*\.$/);
  }
});

test("a check program without a folder does not start when PATH has no absolute folder", async (t) => {
  const ctx = setup(t);
  ctx.env[pathKey(ctx.env)] = ["bin", "."].join(path.delimiter);
  const server = start(t, ctx, [{ name: "unit", command: ["git", "--version"] }]);
  const { isError, text } = await server.call("run_check", { name: "unit" });
  assert.equal(isError, true, text);
  assert.match(text, /^unit: could not start, [^\n]*PATH has no absolute folder[^\n]*\.$/);
  assert.deepEqual(server.report().checks.map(({ exitCode, timedOut }) => ({ exitCode, timedOut })), [{ exitCode: null, timedOut: false }]);
});

test("when stdin closes after a check has exited while its child holds the output, no taskkill starts on Windows", async (t) => {
  const ctx = setup(t);
  const dir = mkTemp();
  t.after(() => {
    killIfOwn(readPids(dir)[1], dir);
    removeTree(dir);
  });
  const log = path.join(dir, "programs.log");
  const preload = path.join(dir, "log-programs.mjs");
  fs.writeFileSync(
    preload,
    `import childProcess from "node:child_process"; import fs from "node:fs"; import { syncBuiltinESMExports } from "node:module";
    const { spawn } = childProcess;
    childProcess.spawn = (command, ...rest) => {
      fs.appendFileSync(${JSON.stringify(log)}, command + "\\n");
      return spawn(command, ...rest);
    };
    syncBuiltinESMExports();`
  );
  ctx.env.NODE_OPTIONS = `--import ${pathToFileURL(preload).href}`;
  const source = `import { spawn } from "node:child_process"; import fs from "node:fs"; import os from "node:os";
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)", ${JSON.stringify(dir)}], { cwd: os.tmpdir(), stdio: "inherit", windowsHide: true, detached: process.platform === "win32" });
    fs.writeFileSync(${JSON.stringify(path.join(dir, "pids"))}, process.pid + " " + child.pid + " ");
    process.exit(0);`;
  const server = start(t, ctx, [script("unit", source)]);
  const answer = assert.rejects(server.call("run_check", { name: "unit" }), /server closed/);
  answer.catch(() => {});
  await waitUntil("the check to write its pids", () => readPids(dir).length === 2, 15_000);
  const [check, left] = readPids(dir);
  await waitUntil("the check to exit", () => !isPidAlive(check), 15_000);
  await new Promise((resolve) => setTimeout(resolve, 200));
  server.child.stdin.end();
  assert.equal(await server.exited, 0);
  await answer;
  assert.deepEqual(fs.readFileSync(log, "utf8").trim().split("\n"), [NODE]);
  if (!WIN) await waitUntil("the child to end", () => !isPidAlive(left), 5000);
});
