import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { spawnSyncWithInput } from "../scripts/lib/spawn-input.mjs";
import { initGitRepo, isolatedEnv } from "./helpers.mjs";

const RUNS = Number(process.env.STDIN_RATE_RUNS ?? 850);
const skip = process.platform !== "darwin" && !process.env.STDIN_RATE_RUNS;

test("rate of hangs, pipe against file", { skip, timeout: 178_000 }, (t) => {
  const iso = isolatedEnv();
  const { env } = iso;
  const repo = initGitRepo(path.join(iso.dirs.root, "repo"), { env, files: { "package.json": "{}\n" } });
  const save = [path.resolve("scripts/ignis-project.mjs"), "save", "--stdin", "--cwd", repo];
  const calls = {
    save: [RUNS, process.execPath, save, { env, input: "x".repeat(70_000), encoding: "utf8", timeout: 2_000 }],
    "git hash-object": [RUNS / 10, "git", ["hash-object", "--stdin"], { cwd: repo, env, input: Buffer.alloc(200_000, 120), encoding: "utf8", timeout: 2_000 }],
  };
  const hangs = { pipe: 0, file: 0 };
  for (const [label, [runs, ...call]] of Object.entries(calls)) {
    const ends = { pipe: {}, file: {} };
    const slowest = { pipe: 0, file: 0 };
    for (let i = 0; i < runs; i += 1) {
      for (const [way, run] of Object.entries({ pipe: spawnSync, file: spawnSyncWithInput })) {
        const from = Date.now();
        const res = run(...call);
        slowest[way] = Math.max(slowest[way], Date.now() - from);
        const end = `${res.error?.code ?? "ok"}/${res.status}`;
        ends[way][end] = (ends[way][end] ?? 0) + 1;
        if (res.error) hangs[way] += 1;
      }
    }
    t.diagnostic(`RATE ${label}: ${JSON.stringify(ends)}, slowest ${JSON.stringify(slowest)}`);
  }
  assert.equal(hangs.file, 0);
});
