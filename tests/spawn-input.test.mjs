import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSyncWithInput } from "../scripts/lib/spawn-input.mjs";
import { invokeCli } from "../scripts/lib/headless-cli.mjs";
import { runNode } from "./helpers.mjs";

const READER = `
const fs = require("node:fs");
const file = fs.fstatSync(0).isFile();
if (file && process.platform !== "win32") require("node:assert").equal(fs.fstatSync(0).mode & 0o777, 0o600);
const text = fs.readFileSync(0);
process.stdout.write(JSON.stringify({ file, bytes: text.length, last: text.at(-1) ?? null }));
`;
const BIG = Buffer.concat([Buffer.alloc(300_000, 120), Buffer.from([0])]);

function read(input, platform, options = {}) {
  const res = spawnSyncWithInput(process.execPath, ["-e", READER], { input, encoding: "utf8", timeout: 15_000, ...options }, platform);
  assert.equal(res.status, 0, res.error?.message ?? res.stderr);
  return JSON.parse(res.stdout);
}

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ignis-spawn-input-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function withTemp(dir, fn) {
  const keys = ["TMPDIR", "TEMP", "TMP"];
  const before = keys.map((key) => process.env[key]);
  for (const key of keys) process.env[key] = dir;
  try {
    return fn();
  } finally {
    keys.forEach((key, index) => {
      if (before[index] === undefined) delete process.env[key];
      else process.env[key] = before[index];
    });
  }
}

test("on macOS the input of a synchronous child is a file, whole, and nothing of it stays on the disk", (t) => {
  const temp = tempDir(t);
  withTemp(temp, () => {
    assert.equal(os.tmpdir(), temp);
    assert.deepEqual(read(BIG, "darwin"), { file: true, bytes: BIG.length, last: 0 });
    assert.deepEqual(read("é", "darwin"), { file: true, bytes: 2, last: 0xa9 });
  });
  assert.deepEqual(fs.readdirSync(temp), []);
});

test("other systems, and a child without input, keep the pipe", () => {
  if (process.platform === "darwin") {
    assert.deepEqual(read("x", "linux"), { file: false, bytes: 1, last: 120 });
    assert.deepEqual(read("x", "win32"), { file: false, bytes: 1, last: 120 });
  } else {
    assert.deepEqual(read(BIG, "linux"), { file: false, bytes: BIG.length, last: 0 });
    assert.deepEqual(read(BIG, "win32"), { file: false, bytes: BIG.length, last: 0 });
  }
  assert.deepEqual(read("", "darwin"), { file: false, bytes: 0, last: null });
  assert.deepEqual(read(undefined, "darwin"), { file: false, bytes: 0, last: null });
});

test("an input that cannot be written is the error of the call, and the program does not start", (t) => {
  const temp = path.join(tempDir(t), "missing");
  const res = withTemp(temp, () => spawnSyncWithInput(process.execPath, ["-e", READER], { input: "x" }, "darwin"));
  assert.equal(res.error?.code, "ENOENT");
  assert.deepEqual({ ...res, error: null }, { error: null, status: null, signal: null, stdout: "", stderr: "" });
});

test("a full disk is the error of the call, and the folder is removed", (t) => {
  const temp = tempDir(t);
  t.mock.method(fs, "writeFileSync", () => {
    throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
  });
  const res = withTemp(temp, () => spawnSyncWithInput(process.execPath, ["-e", READER], { input: "x" }, "darwin"));
  assert.equal(res.error?.code, "ENOSPC");
  assert.deepEqual(fs.readdirSync(temp), []);
});

test("a folder that cannot be removed does not stop the call", (t) => {
  const temp = tempDir(t);
  t.mock.method(fs, "rmSync", () => {
    throw Object.assign(new Error("busy"), { code: "EBUSY" });
  });
  try {
    withTemp(temp, () => assert.deepEqual(read("x", "darwin"), { file: true, bytes: 1, last: 120 }));
  } finally {
    t.mock.restoreAll();
  }
});

test("the limit of the output holds for a child that reads a file", () => {
  const res = spawnSyncWithInput(process.execPath, ["-e", "process.stdin.pipe(process.stdout)"], { input: BIG, maxBuffer: 1000, timeout: 15_000 }, "darwin");
  assert.equal(res.error?.code, "ENOBUFS");
});

test("a child that is stopped by its time limit leaves nothing of its input", (t) => {
  const temp = tempDir(t);
  const res = withTemp(temp, () =>
    spawnSyncWithInput(process.execPath, ["-e", "setTimeout(() => {}, 20_000)"], { input: BIG, timeout: 300 }, "darwin")
  );
  assert.equal(res.error?.code, "ETIMEDOUT");
  assert.deepEqual(fs.readdirSync(temp), []);
});

test("a reviewer CLI and the scripts of the tests get their input the same way", (t) => {
  const script = path.join(tempDir(t), "reader.cjs");
  fs.writeFileSync(script, READER);
  const expected = { file: process.platform === "darwin", bytes: BIG.length, last: 0 };
  assert.deepEqual(JSON.parse(invokeCli(process.execPath, [script], { input: BIG, timeoutMs: 15_000 }).stdout), expected);
  assert.deepEqual(JSON.parse(runNode(script, [], { input: BIG }).stdout), expected);
});
