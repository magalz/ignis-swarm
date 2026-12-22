import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  DEFAULT_CHECK_TIMEOUT_MS,
  MAX_CHECKS,
  MAX_CHECK_TIMEOUT_MS,
  REVIEW_TOOLS_SERVER_ENTRY,
  REVIEW_TOOLS_SERVER_NAME,
  appendReviewToolsEvent,
  parseChecks,
  readReviewToolsConfig,
  readReviewToolsReport,
  reviewToolPermissions,
  writeReviewToolsFiles,
} from "../scripts/lib/review-tools.mjs";
import { mk } from "./helpers.mjs";

const UNIT = { name: "unit", command: ["node", "--test", "tests/a.test.mjs"] };
const text = (checks) => JSON.stringify({ checks });

test("parseChecks reads names, commands and time limits, and fills in the default limit", () => {
  assert.deepEqual(parseChecks(text([UNIT, { ...UNIT, name: "full.suite-2", timeoutMs: 5000 }])), [
    { ...UNIT, timeoutMs: DEFAULT_CHECK_TIMEOUT_MS },
    { ...UNIT, name: "full.suite-2", timeoutMs: 5000 },
  ]);
  assert.equal(parseChecks(`\uFEFF${text([UNIT])}`).length, 1);
});

for (const [label, input, pattern] of [
  ["invalid JSON", "{", /checks file/],
  ["a list at the top", "[]", /checks file/],
  ["no checks", text([]), /at least one/],
  ["checks that are not a list", '{"checks":{}}', /at least one/],
  ["an unknown key at the top", JSON.stringify({ checks: [UNIT], extra: 1 }), /unknown key "extra"/],
  ["an unknown key in a check", text([{ ...UNIT, shell: true }]), /unknown key "shell"/],
  ["a check that is not an object", text(["node --test"]), /must be an object/],
  ["a name that starts with a dash", text([{ ...UNIT, name: "-x" }]), /invalid name/],
  ["a name with a space", text([{ ...UNIT, name: "a b" }]), /invalid name/],
  ["a repeated name", text([UNIT, UNIT]), /"unit" is repeated/],
  ["a command written as one string", text([{ ...UNIT, command: "node --test" }]), /"unit".*command/],
  ["an empty command", text([{ ...UNIT, command: [] }]), /"unit".*command/],
  ["an empty program name", text([{ ...UNIT, command: ["", "x"] }]), /"unit".*command/],
  ["an argument that is not text", text([{ ...UNIT, command: ["node", 1] }]), /"unit".*command/],
  ["an argument with a NUL", text([{ ...UNIT, command: ["node", "a\0b"] }]), /"unit".*command/],
  ["a time limit of zero", text([{ ...UNIT, timeoutMs: 0 }]), /"unit".*timeoutMs/],
  ["a time limit as text", text([{ ...UNIT, timeoutMs: "5" }]), /"unit".*timeoutMs/],
  ["a time limit over the maximum", text([{ ...UNIT, timeoutMs: MAX_CHECK_TIMEOUT_MS + 1 }]), /"unit".*timeoutMs/],
  ["too many checks", text(Array.from({ length: MAX_CHECKS + 1 }, (_, i) => ({ ...UNIT, name: `c${i}` }))), /at most 20/],
]) {
  test(`parseChecks refuses ${label}`, () => {
    assert.throws(() => parseChecks(input), pattern);
  });
}

test("run_check is offered only when there are checks", () => {
  assert.deepEqual(reviewToolPermissions([]), ["mcp__ignis-review__git_log", "mcp__ignis-review__git_show"]);
  assert.deepEqual(reviewToolPermissions([UNIT]), [
    "mcp__ignis-review__git_log",
    "mcp__ignis-review__git_show",
    "mcp__ignis-review__run_check",
  ]);
});

test("the files of one review name only the review tools server and carry the root and the checks", (t) => {
  const dir = mk(t);
  const checks = parseChecks(text([UNIT]));
  const { mcpConfigPath, reportPath } = writeReviewToolsFiles(dir, { root: "/repo", checks });
  const { mcpServers } = JSON.parse(fs.readFileSync(mcpConfigPath, "utf8"));
  assert.deepEqual(Object.keys(mcpServers), [REVIEW_TOOLS_SERVER_NAME]);
  const { command, args } = mcpServers[REVIEW_TOOLS_SERVER_NAME];
  assert.equal(command, process.execPath);
  assert.equal(args[0], REVIEW_TOOLS_SERVER_ENTRY);
  assert.equal(args.length, 2);
  assert.deepEqual(readReviewToolsConfig(args[1]), { root: "/repo", checks, reportPath });
  assert.equal(path.dirname(reportPath), dir);
});

test("the server entry gives a tool call 150 s more than all checks together", (t) => {
  const timeoutOf = (checks) => {
    const { mcpConfigPath } = writeReviewToolsFiles(mk(t), { root: "/repo", checks });
    return JSON.parse(fs.readFileSync(mcpConfigPath, "utf8")).mcpServers[REVIEW_TOOLS_SERVER_NAME].timeout;
  };
  assert.equal(timeoutOf([]), 150_000);
  assert.equal(timeoutOf(parseChecks(text([UNIT, { ...UNIT, name: "lint", timeoutMs: 5000 }]))), 275_000);
});

test("the report says whether the server was ready and lists the checks in order", (t) => {
  const reportPath = path.join(mk(t), "report.jsonl");
  assert.deepEqual(readReviewToolsReport(reportPath), { ready: false, checks: [] });
  const first = { name: "unit", exitCode: 1, timedOut: false, durationMs: 12 };
  const second = { name: "unit", exitCode: null, timedOut: true, durationMs: 34 };
  appendReviewToolsEvent(reportPath, { event: "check", ...first });
  assert.deepEqual(readReviewToolsReport(reportPath), { ready: false, checks: [first] });
  appendReviewToolsEvent(reportPath, { event: "ready" });
  appendReviewToolsEvent(reportPath, { event: "check", ...second });
  assert.deepEqual(readReviewToolsReport(reportPath), { ready: true, checks: [first, second] });
});

test("a check that started and did not end is in the report without exit code and duration, in its place", (t) => {
  const reportPath = path.join(mk(t), "report.jsonl");
  const done = { name: "unit", exitCode: 0, timedOut: false, durationMs: 12 };
  const open = (name) => ({ name, exitCode: null, timedOut: false, durationMs: null });
  const read = (...events) => {
    for (const event of events) appendReviewToolsEvent(reportPath, event);
    return readReviewToolsReport(reportPath).checks;
  };
  assert.deepEqual(read({ event: "started", name: "unit" }), [open("unit")]);
  assert.deepEqual(read({ event: "check", ...done }), [done]);
  assert.deepEqual(read({ event: "started", name: "unit" }), [done, open("unit")]);
  assert.deepEqual(read({ event: "started", name: "lint" }, { event: "check", ...done, name: "lint" }), [
    done,
    open("unit"),
    { ...done, name: "lint" },
  ]);
});

test("a report line that was cut in the middle is left out", (t) => {
  const reportPath = path.join(mk(t), "report.jsonl");
  appendReviewToolsEvent(reportPath, { event: "ready" });
  fs.appendFileSync(reportPath, '{"event":"check","na');
  assert.deepEqual(readReviewToolsReport(reportPath), { ready: true, checks: [] });
});
