import assert from "node:assert/strict";
import test from "node:test";
import { noVerdictReason, parseVerdict } from "../scripts/run-blind-review.mjs";

const NO_VERDICT_EMPTY = "headless reviewer returned no verdict (empty output)";
const NO_VERDICT_PREFIX = "headless reviewer returned no verdict (no clean final Status line): ";

function table(name, rows) {
  for (const [text, expected] of rows) {
    test(`${name}: ${JSON.stringify(text)}`, () => {
      assert.equal(parseVerdict(text), expected);
    });
  }
}

table("the house-style Status line is accepted in every markdown decoration", [
  ["Status: PASS\n", "PASS"],
  ["**Status:** PASS\n", "PASS"],
  ["**Status**: PASS\n", "PASS"],
  ["**Status: PASS**\n", "PASS"],
  ["**Status:** `PASS`\n", "PASS"],
  ["- **Status:** `ISSUES`\n", "ISSUES"],
  ["_Status: Issues_\n", "ISSUES"],
  ["`Status: PASS`\n", "PASS"],
  ["> Status: PASS\n", "PASS"],
  [">Status: ISSUES\n", "ISSUES"],
  ["- Status: ISSUES\n", "ISSUES"],
  ["> **Status:** PASS\n", "PASS"],
  ["Findings follow.\r\n\r\n**Status:** PASS\r\n", "PASS"],
  ["**Status:** ISSUES", "ISSUES"],
]);

table("the verdict is case-insensitive and normalised to upper case", [
  ["Found a race condition in app.js.\n\n**Status: issues**\n", "ISSUES"],
  ["  `Status: pass`\n", "PASS"],
  ["*Status : Issues*", "ISSUES"],
  ["STATUS: PASS", "PASS"],
]);

table("PASS must be a whole word", [
  ["Status: PASSED\n", null],
  ["**Status:** PASSED\n", null],
  ["Status: ISSUESFOUND\n", null],
]);

table("a verdict never crosses a newline", [
  ["Status:\nPASS\n", null],
  ["Status:\n\nISSUES\n", null],
  ["**Status:**\n  PASS\n", null],
  ["Status\n: PASS\n", null],
]);

table("output with no Status line has no verdict", [
  ["", null],
  ["  \n\t\n", null],
  ["app.js line 1 looks fine to me.\n", null],
  ["Overall Status: PASS\n", null],
  ["Status: unknown\n", null],
  ["The reviewer wrote Status: ISSUES in the middle of a sentence.\n", null],
]);

table("a documentation template line naming both verdicts is not a verdict", [
  ["Status: PASS | ISSUES\n", null],
  ["**Status:** PASS | ISSUES\n", null],
  ["Status: PASS / ISSUES\n", null],
  ["- Status: ISSUES / PASS\n", null],
  ["End with Status: PASS | ISSUES\nStatus: ISSUES\n", "ISSUES"],
  ["Status: PASS\nTemplate: Status: PASS | ISSUES\n", null],
]);

table("the last Status line wins", [
  ["**Status:** PASS\n\nWait, a bug.\n\n> _Status: Issues_\n", "ISSUES"],
  ["- Status: ISSUES\nRetracted.\n**Status: PASS**\n", "PASS"],
  ["Status: PASS\nOn reflection, one bug.\nStatus: ISSUES\n", "ISSUES"],
  ["Status: ISSUES\nRetracted.\nStatus: PASS\n", "PASS"],
]);

table("a status line with any other text after the token is not a verdict", [
  ["- Status: PASS is wrongly returned when auth fails (auth.mjs:42)\n", null],
  ["Status: pass or issues\n", null],
  ["Status: PASS_OR_FAIL\n", null],
  ["Status: PASS (with notes)\n", null],
  ["Status: ISSUES\nRetracted.\nStatus: PASS (with notes)\n", "ISSUES"],
]);

table("an annotated ISSUES line is still a rejection", [
  ["Status: ISSUES is wrongly returned when auth passes\n", "ISSUES"],
  ["Status: ISSUES (1 HIGH)\n", "ISSUES"],
  ["Status: ISSUES.\n", "ISSUES"],
  ["Status: ISSUES - tests pass, but one race condition\n", "ISSUES"],
  ["Status: ISSUES (auth bypass)\n", "ISSUES"],
  ["Status: ISSUES_FOUND\n", "ISSUES"],
  ["Status: ISSUES\u2028one race condition\n", "ISSUES"],
  ["Status: ISSUES / PASS_RATE dropped\n", "ISSUES"],
  ["Status: ISSUES or PASSED\n", "ISSUES"],
  ["Status: ISSUES2\n", null],
  ["Status: ISSUES\u00e9\n", null],
  ["Status: ISSUES (1 HIGH)\nRetracted.\nStatus: PASS\n", "PASS"],
  ["Status: PASS\nOn reflection, one bug.\nStatus: ISSUES (1 HIGH)\n", "ISSUES"],
]);

table("a quoted template that starts with ISSUES is not a verdict", [
  ["Status: ISSUES or PASS\n", null],
  ["**Status:** ISSUES | PASS\n", null],
  ["Status: ISSUES, PASS\n", null],
  ["Status: `ISSUES` | _PASS_\n", null],
]);

table("PASS counts only as the last non-empty line", [
  ["Status: PASS\n\nVerdict: ISSUES\n", null],
  ["Status: PASS\nOne more thought about app.js.\n", null],
  ["Looks good.\n\n**Status:** PASS\n\n  \n\n", "PASS"],
]);

table("a closing code fence after the PASS line is ignored", [
  ["Looks good.\n\n```\n**Status:** PASS\n```\n", "PASS"],
  ["Looks good.\r\n\r\n~~~text\r\nStatus: PASS\r\n\r\n~~~\r\n\r\n", "PASS"],
  ["> ```\n> Status: PASS\n> ```\n", "PASS"],
  ["```\nStatus: PASS\n```\nOne more thought.\n", null],
]);

table("a code fence that opens after the PASS line is truncated output, not an approval", [
  ["Status: PASS\n```\n", null],
  ["```js\nrun();\n```\nStatus: PASS\n```\n", null],
  ["Status: PASS\n```js\n", null],
  ["1. ```js\n   x\n   ```\nStatus: PASS\n```", null],
  ["1) ```js\n   x\n   ```\nStatus: PASS\n```", null],
  ["- ```js\n  x\n  ```\nStatus: PASS\n```", null],
  ["```x```\nStatus: PASS\n```", null],
]);

table("a clean ISSUES line counts wherever it stands", [
  ["Status: ISSUES\n\n- HIGH app.js:3 race condition.\n", "ISSUES"],
]);

for (const text of ["", "  \n\t\n"]) {
  test(`an empty or whitespace-only output gives the empty-output reason: ${JSON.stringify(text)}`, () => {
    assert.equal(noVerdictReason(text), NO_VERDICT_EMPTY);
  });
}

const DETAIL_CASES = [
  ["app.js line 1 looks fine to me.\n", "app.js line 1 looks fine to me."],
  ["Overall Status: PASS\n", "Overall Status: PASS"],
  ["Status: unknown\n", "Status: unknown"],
  ["Status: PASSED\n", "Status: PASSED"],
  ["**Status:** PASSED\n", "**Status:** PASSED"],
  ["Status: ISSUESFOUND\n", "Status: ISSUESFOUND"],
  ["The reviewer rambled.\r\n\r\n\tIt never\n   gave a verdict.\n", "The reviewer rambled. It never gave a verdict."],
];

for (const [text, detail] of DETAIL_CASES) {
  test(`the reason carries the output as the detail, one line, trimmed: ${JSON.stringify(text)}`, () => {
    assert.equal(noVerdictReason(text), `${NO_VERDICT_PREFIX}${detail}`);
  });
}

const LONG_OUTPUT = `${"a".repeat(150)}\n${"b".repeat(300)}\n`;

test("the reason carries the last 200 characters of the output", () => {
  assert.equal(noVerdictReason(LONG_OUTPUT), `${NO_VERDICT_PREFIX}${"b".repeat(200)}`);
});

test("the reason for a long output shows the final line that was refused", () => {
  const output = `${"a".repeat(300)}\nStatus: PASS (with notes)\n`;
  assert.equal(
    noVerdictReason(output),
    `${NO_VERDICT_PREFIX}${"a".repeat(174)} Status: PASS (with notes)`
  );
});

test("the reason for a long output stays on a single line", () => {
  assert.doesNotMatch(noVerdictReason(LONG_OUTPUT), /[\r\n]/);
});

table("a rejection written as a heading or a numbered item is still a rejection", [
  ["## Status: ISSUES\n", "ISSUES"],
  ["# Status: ISSUES\n", "ISSUES"],
  ["###### Status: ISSUES\n", "ISSUES"],
  ["## **Status:** ISSUES\n", "ISSUES"],
  ["### **Status: ISSUES** (1 HIGH)\n", "ISSUES"],
  ["## Status: ISSUES ##\n", "ISSUES"],
  ["1. Status: ISSUES\n", "ISSUES"],
  ["1) Status: ISSUES\n", "ISSUES"],
  ["12. **Status:** ISSUES - one race condition\n", "ISSUES"],
  ["> ## Status: ISSUES\n", "ISSUES"],
  ["## 3. Status: ISSUES\n", "ISSUES"],
  ["## Status: ISSUES\n\n- HIGH app.js:3 race condition.\n", "ISSUES"],
  ["## Status: ISSUES\nRetracted.\nStatus: PASS\n", "PASS"],
  ["Status: ISSUES\nRetracted.\n## Status: PASS\n", "ISSUES"],
]);

table("an approval written as a heading or a numbered item is not a verdict", [
  ["## Status: PASS\n", null],
  ["###### **Status:** PASS\n", null],
  ["1. Status: PASS\n", null],
  ["1) **Status: PASS**\n", null],
  ["> ## Status: PASS\n", null],
]);

table("a heading or numbered template line is not a verdict", [
  ["## Status: ISSUES | PASS\n", null],
  ["## Status: PASS | ISSUES\n", null],
  ["1. **Status:** ISSUES or PASS\n", null],
]);

table("seven hashes or a number without a delimiter are not a heading or a list item", [
  ["####### Status: ISSUES\n", null],
  ["1 Status: ISSUES\n", null],
]);

for (const [label, prefix] of [
  ["hashes", "#".repeat(50_000)],
  ["digits", "1".repeat(50_000)],
  ["spaces", " ".repeat(50_000)],
  ["spaces after a hash", `#${" ".repeat(50_000)}`],
  ["heading markers", "# ".repeat(50_000)],
  ["numbered markers", "1. ".repeat(50_000)],
]) {
  test(`50,000 ${label} before the token are read in under 50 ms`, () => {
    for (const text of [`${prefix}Status: ISSUES`, `${prefix}Status ISSUES`]) {
      const started = performance.now();
      parseVerdict(text);
      assert.ok(performance.now() - started < 50);
    }
  });
}
