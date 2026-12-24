import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { initGitRepo, isolatedEnv } from "./helpers.mjs";

const RUNS = Number(process.env.STDIN_RATE_RUNS ?? 500);
const OLD_S = Number(process.env.STDIN_RATE_OLD ?? 2);
const skip = process.platform !== "darwin" && !process.env.STDIN_RATE_RUNS;

const WATCHER = `
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const [marker, out, old] = process.argv.slice(1);
const seen = new Set();
const say = (text) => fs.appendFileSync(out, text + "\\n");
const seconds = (etime) => etime.split(/[-:]/).reduce((sum, part) => sum * 60 + Number(part), 0);
setInterval(() => {
  const rows = (spawnSync("ps", ["-A", "-ww", "-o", "pid=,ppid=,stat=,etime=,command="], { encoding: "utf8", timeout: 4000 }).stdout ?? "")
    .split("\\n").map((line) => line.trim().match(/^(\\d+)\\s+(\\d+)\\s+(\\S+)\\s+(\\S+)\\s+(.*)$/)).filter(Boolean);
  for (const [, pid, , , etime, command] of rows) {
    if (!command.includes(marker) || command.includes("setInterval") || seconds(etime) < Number(old) || seen.has(pid) || seen.size >= 3) continue;
    seen.add(pid);
    const tree = new Set([pid]);
    for (let more = true; more; ) { more = false; for (const row of rows) if (tree.has(row[2]) && !tree.has(row[1])) { tree.add(row[1]); more = true; } }
    say("== HANG " + new Date().toISOString());
    for (const row of rows) if (tree.has(row[1])) say(row.slice(1).join(" ").slice(0, 200));
    for (const one of tree) {
      const res = spawnSync("sample", [one, "1", "-mayDie", "-file", "/dev/stdout"], { encoding: "utf8", timeout: 8000 });
      say("-- sample " + one + " " + (res.error?.code ?? res.status) + "\\n" + (res.stdout ?? "").split("Binary Images")[0].split("\\n").slice(0, 90).join("\\n") + (res.stderr ?? "").slice(0, 300));
      const files = spawnSync("lsof", ["-a", "-p", one, "-d", "0-30"], { encoding: "utf8", timeout: 8000 });
      say("-- lsof " + one + "\\n" + (files.stdout ?? "").slice(0, 3000));
    }
  }
}, 300);
`;

function counted(t, label, runs, run) {
  const ends = {};
  const started = Date.now();
  let slowest = 0;
  for (let i = 0; i < runs; i += 1) {
    const from = Date.now();
    const res = run();
    slowest = Math.max(slowest, Date.now() - from);
    const end = `${res.error?.code ?? "ok"}/${res.status}`;
    ends[end] = (ends[end] ?? 0) + 1;
  }
  t.diagnostic(`RATE ${label}: ${JSON.stringify(ends)}, slowest ${slowest} ms, all ${Date.now() - started} ms`);
  return Object.entries(ends).reduce((sum, [end, times]) => sum + (end.startsWith("ETIMEDOUT") ? times : 0), 0);
}

test("where a hanging save --stdin waits", { skip, timeout: 178_000 }, (t) => {
  const iso = isolatedEnv();
  const { env } = iso;
  const repo = initGitRepo(path.join(iso.dirs.root, "repo"), { env, files: { "package.json": "{}\n" } });
  const out = path.join(iso.dirs.root, "hangs.txt");
  fs.writeFileSync(out, "");
  const watcher = spawn(process.execPath, ["-e", WATCHER, "ignis-project.mjs save", out, String(OLD_S)], { stdio: "ignore" });
  t.after(() => watcher.kill());
  const save = [path.resolve("scripts/ignis-project.mjs"), "save", "--stdin", "--cwd", repo];
  const run = (size) => () => spawnSync(process.execPath, save, { env, input: "x".repeat(size), encoding: "utf8", timeout: 14_000 });
  const hangs = counted(t, "save, 70000 bytes", RUNS, run(70_000)) + counted(t, "save, 10 bytes", RUNS / 2, run(10));
  for (const line of fs.readFileSync(out, "utf8").split("\n")) t.diagnostic(`HANG ${line}`);
  assert.equal(hangs, 0);
});

test("rate of hangs of single calls", { skip, timeout: 178_000 }, (t) => {
  const iso = isolatedEnv();
  const { env } = iso;
  const repo = initGitRepo(path.join(iso.dirs.root, "repo"), { env, files: { "package.json": "{}\n" } });
  const patch = `diff --git a/new.txt b/new.txt\nnew file mode 100644\nindex 0000000..ce01362\n--- /dev/null\n+++ b/new.txt\n@@ -0,0 +1 @@\n+hello\n`;
  const git = (args, input) => () => spawnSync("git", args, { cwd: repo, env, input, encoding: "utf8", timeout: 3_000 });
  const hangs = [
    counted(t, "true", RUNS * 2, () => spawnSync("true", [], { env, timeout: 3_000 })),
    counted(t, "git ls-files", RUNS * 2, git(["ls-files", "-z"])),
    counted(t, "git apply --check with input", RUNS * 2, git(["apply", "--check"], patch)),
    counted(t, "node, no input", RUNS, () => spawnSync(process.execPath, ["-e", "0"], { env, encoding: "utf8", timeout: 5_000 })),
    counted(t, "node that starts git", RUNS, () => spawnSync(process.execPath, ["-e", "require('child_process').spawnSync('git', ['--version'], { timeout: 2000 })"], { env, encoding: "utf8", timeout: 5_000 })),
  ];
  assert.deepEqual(hangs, [0, 0, 0, 0, 0]);
});
