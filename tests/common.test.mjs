import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  CONTROL_CHARS_RE,
  boundedEcho,
  isIsoTimestamp,
  isMainModule,
  isPlainObject,
  lstatOrNull,
  renameWithRetry,
  stripBom,
  writePrivateFileAtomic,
} from "../scripts/lib/common.mjs";
import { mkTemp, removeTree, runNode } from "./helpers.mjs";

const COMMON_URL = pathToFileURL(path.resolve(import.meta.dirname, "..", "scripts", "lib", "common.mjs")).href;

test("isPlainObject accepts only non-null, non-array objects", () => {
  for (const value of [{}, { a: 1 }, Object.create(null)]) assert.equal(isPlainObject(value), true);
  for (const value of [null, undefined, [], "x", 1, true, () => {}]) assert.equal(isPlainObject(value), false, String(value));
});

test("isMainModule is true only in the script node was started with", (t) => {
  const dir = mkTemp("ignis-common-main-");
  t.after(() => removeTree(dir));
  const main = path.join(dir, "main.mjs");
  const imported = path.join(dir, "imported.mjs");
  fs.writeFileSync(imported, `import { isMainModule } from ${JSON.stringify(COMMON_URL)};\nexport const importedIsMain = isMainModule(import.meta.url);\n`);
  fs.writeFileSync(
    main,
    `import { isMainModule } from ${JSON.stringify(COMMON_URL)};\nimport { importedIsMain } from "./imported.mjs";\nconsole.log(JSON.stringify({ main: isMainModule(import.meta.url), imported: importedIsMain }));\n`
  );

  const res = runNode(main, [], { timeoutMs: 20_000 });

  assert.equal(res.status, 0, res.stderr);
  assert.deepEqual(JSON.parse(res.stdout), { main: true, imported: false });
});

test("writePrivateFileAtomic writes the text, creates the folder and leaves no temp file", (t) => {
  const dir = mkTemp("ignis-common-write-");
  t.after(() => removeTree(dir));
  const file = path.join(dir, "nested", "state.json");

  writePrivateFileAtomic(file, "first\n");
  writePrivateFileAtomic(file, "second\n");

  assert.equal(fs.readFileSync(file, "utf8"), "second\n");
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ["state.json"]);
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
  }
});

test("writePrivateFileAtomic keeps the old file and removes its temp file when the rename fails", (t) => {
  const dir = mkTemp("ignis-common-fail-");
  t.after(() => removeTree(dir));
  const target = path.join(dir, "target");
  fs.mkdirSync(path.join(target, "occupied"), { recursive: true });

  assert.throws(() => writePrivateFileAtomic(target, "text\n"));

  assert.equal(fs.statSync(target).isDirectory(), true, "the existing target is untouched");
  assert.deepEqual(fs.readdirSync(dir), ["target"], "no temp file is left behind");
});

test("renameWithRetry moves a file and rethrows a non-retryable error at once", (t) => {
  const dir = mkTemp("ignis-common-rename-");
  t.after(() => removeTree(dir));
  const from = path.join(dir, "from");
  const to = path.join(dir, "to");
  fs.writeFileSync(from, "x");

  renameWithRetry(from, to);

  assert.equal(fs.readFileSync(to, "utf8"), "x");
  assert.throws(() => renameWithRetry(path.join(dir, "missing"), to), { code: "ENOENT" });
});

test("CONTROL_CHARS_RE matches C0 controls, DEL and tab but not plain text", () => {
  for (const value of ["\x00", "\x1f", "\x7f", "\t"]) assert.equal(CONTROL_CHARS_RE.test(value), true, JSON.stringify(value));
  assert.equal(CONTROL_CHARS_RE.test("a b"), false);
});

test("isIsoTimestamp accepts only a round-tripping ISO timestamp", () => {
  assert.equal(isIsoTimestamp("2026-11-30T12:00:00.000Z"), true);
  for (const value of ["1", "Nov 30 2026", "2026-02-30T12:00:00.000Z", 123, null]) {
    assert.equal(isIsoTimestamp(value), false, String(value));
  }
});

test("boundedEcho quotes, truncates and escapes control characters", () => {
  assert.equal(boundedEcho("ab"), '"ab"');
  assert.equal(boundedEcho(5), '"5"');

  const long = "a".repeat(100);
  assert.equal(boundedEcho(long), JSON.stringify(`${long.slice(0, 64)}...`));

  assert.equal(boundedEcho("a\nb"), '"a\\nb"');

  const c1 = "\u009b";
  const separator = "\u2028";
  const escaped = boundedEcho(`${c1}${separator}`);
  assert.equal(escaped, '"\\u009b\\u2028"');
  assert.equal(escaped.includes(c1), false, "no raw C1 control is left");
  assert.equal(escaped.includes(separator), false, "no raw line separator is left");
});

test("lstatOrNull returns null for missing paths and rethrows other errors", (t) => {
  const dir = mkTemp("ignis-common-lstat-");
  t.after(() => removeTree(dir));

  assert.equal(lstatOrNull(path.join(dir, "missing")), null);

  const file = path.join(dir, "plain");
  fs.writeFileSync(file, "x");
  assert.equal(lstatOrNull(file).isFile(), true);

  const nested = path.join(file, "child");
  if (process.platform === "win32") {
    assert.equal(lstatOrNull(nested), null, "Windows reports ENOENT for a path under a regular file");
    assert.throws(() => lstatOrNull(nested, { missingCodes: [] }), { code: "ENOENT" });
  } else {
    assert.throws(() => lstatOrNull(nested), { code: "ENOTDIR" });
  }
  assert.equal(lstatOrNull(nested, { missingCodes: ["ENOENT", "ENOTDIR"] }), null);
});

test("stripBom removes a single leading UTF-8 BOM only", () => {
  assert.equal(stripBom("\ufeffhello"), "hello");
  assert.equal(stripBom("\ufeff\ufeffhello"), "\ufeffhello");
  assert.equal(stripBom("hello"), "hello");
  assert.equal(stripBom(""), "");
});
