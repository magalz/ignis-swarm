import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { initGitRepo, isolatedEnv } from "./helpers.mjs";

const RUNS = Number(process.env.STDIN_RATE_RUNS ?? 250);
const READ_ALL = "require('fs').readFileSync(0)";
const READ_BOUNDED = "const b = Buffer.alloc(65537); let at = 0, n; while (at < b.length && (n = require('fs').readSync(0, b, at, b.length - at)) > 0) at += n;";

test("rate of hangs when a command reads standard input", { skip: process.platform !== "darwin" && !process.env.STDIN_RATE_RUNS, timeout: 175_000 }, (t) => {
  const iso = isolatedEnv();
  const { env } = iso;
  const repo = initGitRepo(path.join(iso.dirs.root, "repo"), { env, files: { "package.json": "{}\n" } });
  const save = [path.resolve("scripts/ignis-project.mjs"), "save", "--stdin", "--cwd", repo];
  const count = (label, args, size) => {
    const started = Date.now();
    const input = "x".repeat(size);
    const ends = {};
    for (let i = 0; i < RUNS; i += 1) {
      const res = spawnSync(process.execPath, args, { env, input, encoding: "utf8", timeout: 5_000, windowsHide: true });
      const end = `${res.error?.code ?? "ok"}/${res.status}`;
      ends[end] = (ends[end] ?? 0) + 1;
    }
    t.diagnostic(`${label}, ${size} bytes: ${JSON.stringify(ends)} in ${Date.now() - started} ms`);
    return Object.entries(ends).reduce((sum, [end, times]) => sum + (end.startsWith("ETIMEDOUT") ? times : 0), 0);
  };
  const hangs = count("save --stdin", save, 70_000);
  count("read to the end", ["-e", READ_ALL], 70_000);
  count("read to the end", ["-e", READ_ALL], 60_000);
  count("read limit + 1 bytes", ["-e", READ_BOUNDED], 70_000);
  assert.equal(hangs, 0);
});
