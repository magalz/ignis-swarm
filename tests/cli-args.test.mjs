import test from "node:test";
import assert from "node:assert/strict";
import { assertAllowedFlags, parseFlags } from "../scripts/lib/cli-args.mjs";

const BOOLEAN_FLAGS = new Set(["json", "help"]);
const VALUE_FLAGS = new Set(["cwd"]);
const COMMAND_FLAGS = {
  init: new Set(["cwd", "json", "help"]),
};

function parse(argv) {
  return parseFlags(argv, { booleanFlags: BOOLEAN_FLAGS, valueFlags: VALUE_FLAGS });
}

test("parseFlags accepts --key=value", () => {
  const { flags } = parse(["--cwd=some/dir"]);
  assert.deepEqual(flags, { cwd: "some/dir" });
});

test("parseFlags treats --flag=false as false for a boolean", () => {
  assert.equal(parse(["--json=false"]).flags.json, false);
  assert.equal(parse(["--json=0"]).flags.json, false);
  assert.equal(parse(["--json=true"]).flags.json, true);
  assert.equal(parse(["--json"]).flags.json, true);
});

test("parseFlags throws on an unknown flag", () => {
  assert.throws(() => parse(["--nope"]), /Unknown flag: --nope/);
  assert.throws(() => parse(["--nope=1"]), /Unknown flag: --nope/);
});

test("parseFlags throws when a value flag has no value", () => {
  assert.throws(() => parse(["--cwd"]), /Flag --cwd requires a value/);
  assert.throws(() => parse(["--cwd", "--json"]), /Flag --cwd requires a value/);
});

test("parseFlags sets help for -h", () => {
  assert.equal(parse(["-h"]).flags.help, true);
});

test("parseFlags keeps positional arguments in order", () => {
  const { positional, flags } = parse(["set-status", "in_progress", "--cwd", "dir", "extra"]);
  assert.deepEqual(positional, ["set-status", "in_progress", "extra"]);
  assert.deepEqual(flags, { cwd: "dir" });
});

test("assertAllowedFlags refuses a flag outside the command's set", () => {
  assert.throws(
    () => assertAllowedFlags(COMMAND_FLAGS, "init", { stdin: true }),
    /Unknown flag: --stdin/
  );
  assert.throws(
    () => assertAllowedFlags(COMMAND_FLAGS, "init", { cwd: "dir", manifest: "x" }),
    /Unknown flag: --manifest/
  );
  assert.doesNotThrow(() => assertAllowedFlags(COMMAND_FLAGS, "init", { cwd: "dir" }));
  assert.doesNotThrow(() => assertAllowedFlags(COMMAND_FLAGS, "unknown", { manifest: "x" }));
  assert.doesNotThrow(() => assertAllowedFlags(COMMAND_FLAGS, "toString", { cwd: "dir" }));
  assert.doesNotThrow(() => assertAllowedFlags(COMMAND_FLAGS, "constructor", { cwd: "dir" }));
});
