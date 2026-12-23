import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { redactError } from "../hooks/post-tool-use.mjs";
import { describeRun, isolatedEnv, runNode } from "./helpers.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, "..");
const HOOK = path.join(PLUGIN_ROOT, "hooks", "post-tool-use.mjs");
const HOOK_TIMEOUT_MS = 60_000;
const ROTATE_THRESHOLD = 5 * 1024 * 1024;

const iso = isolatedEnv();
after(() => iso.cleanup());

function runHook(inputObj) {
  const res = runNode(HOOK, [], { input: JSON.stringify(inputObj), env: iso.env, cwd: PLUGIN_ROOT, timeoutMs: HOOK_TIMEOUT_MS });
  assert.equal(res.status, 0, `hook failed: ${describeRun(res)}`);
  return JSON.parse(res.stdout.trim());
}

function auditPath(convId, suffix = ".jsonl") {
  return path.join(iso.dirs.brokerData, "audit", `${convId}${suffix}`);
}

function readEntries(file) {
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function runCommand(convId, commandLine) {
  runHook({ conversationId: convId, stepIdx: 1, toolCall: { name: "run_command", args: { CommandLine: commandLine } } });
  const entries = readEntries(auditPath(convId));
  return entries[entries.length - 1];
}

const GO_TEST_CALL = {
  conversationId: "conv-123",
  stepIdx: 4,
  toolCall: { name: "run_command", args: { CommandLine: "go test ./..." } },
};

test("post-tool-use returns an empty object", () => {
  assert.deepEqual(runHook(GO_TEST_CALL), {});
});

test("post-tool-use appends one audit record for a test command", () => {
  runHook({ ...GO_TEST_CALL, conversationId: "conv-append" });
  const records = readEntries(auditPath("conv-append"));
  assert.equal(records.length, 1);
  assert.equal(records[0].isTest, true);
  assert.equal(records[0].tool, "run_command");
  assert.equal(records[0].stepIdx, 4);
  assert.equal(records[0].command, "go test ./...");
});

const TOKENS = {
  githubClassic: "ghp_abcdefghijklmnopqrstuvwxyz0123456789",
  githubOauth: "gho_abcdefghijklmnopqrstuvwxyz0123456789",
  githubFineGrained: "github_pat_11ABCDEFG0abcdefghijkl_mnopqrstuvwxyz0123456789",
  gitlab: "glpat-abcdefghij0123456789",
  slack: ["xoxb", "123456789012", "abcdefghijklmnop"].join("-"),
  openai: "sk-proj-abcdefghijklmnopqrstuvwx",
  aws: "AKIAIOSFODNN7EXAMPLE",
  jwt: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVPmB92K27uhbUJU1p1rwW1gFWFOEjXk",
};

const REDACTION_CASES = [
  {
    name: "curl Authorization Bearer header",
    command: 'curl -H "Authorization: Bearer abc123def456" https://api.example.com/v1',
    expected: 'curl -H "Authorization: Bearer [REDACTED]" https://api.example.com/v1',
  },
  {
    name: "curl Authorization Basic header",
    command: "curl -H 'Authorization: Basic dXNlcjpwYXNz' https://api.example.com/v1",
    expected: "curl -H 'Authorization: Basic [REDACTED]' https://api.example.com/v1",
  },
  {
    name: "lowercase authorization header",
    command: 'curl -H "authorization: bearer abc123def456" https://api.example.com/v1',
    expected: 'curl -H "authorization: bearer [REDACTED]" https://api.example.com/v1',
  },
  {
    name: "x-api-key header",
    command: 'curl -H "x-api-key: abc123def456" https://api.example.com/v1',
    expected: 'curl -H "x-api-key: [REDACTED]" https://api.example.com/v1',
  },
  {
    name: "api-key header",
    command: "curl -H 'api-key: abc123def456' https://api.example.com/v1",
    expected: "curl -H 'api-key: [REDACTED]' https://api.example.com/v1",
  },
  {
    name: "environment assignment before a command",
    command: `GITHUB_TOKEN=${TOKENS.githubClassic} npm publish`,
    expected: "GITHUB_TOKEN=[REDACTED] npm publish",
  },
  {
    name: "exported quoted secret",
    command: "export SECRET_KEY='abc123' && node app.js",
    expected: "export SECRET_KEY=[REDACTED] && node app.js",
  },
  {
    name: "cmd.exe set",
    command: "set DB_PASSWORD=hunter2 && node app.js",
    expected: "set DB_PASSWORD=[REDACTED] && node app.js",
  },
  {
    name: "PowerShell env assignment",
    command: "$env:API_KEY = 'abc123'",
    expected: "$env:API_KEY = [REDACTED]",
  },
  {
    name: "PowerShell env assignment without spaces",
    command: '$env:AWS_ACCESS_KEY="abc123"; aws s3 ls',
    expected: "$env:AWS_ACCESS_KEY=[REDACTED]; aws s3 ls",
  },
  {
    name: "long flag with a separate value",
    command: "mysql --password hunter2 -u root",
    expected: "mysql --password [REDACTED] -u root",
  },
  {
    name: "long flag with an equals value",
    command: "mysql --password=hunter2 -u root",
    expected: "mysql --password=[REDACTED] -u root",
  },
  {
    name: "api key and private key flags",
    command: "tool --api-key abc123 --private-key=xyz789 --user bob",
    expected: "tool --api-key [REDACTED] --private-key=[REDACTED] --user bob",
  },
  {
    name: "flag name containing a keyword is matched case-insensitively",
    command: "deploy --Client-Secret abc123 --pwd=letmein",
    expected: "deploy --Client-Secret [REDACTED] --pwd=[REDACTED]",
  },
  {
    name: "flag followed by another flag keeps the flag",
    command: "npm publish --token --dry-run",
    expected: "npm publish --token --dry-run",
  },
  {
    name: "secret in a query string",
    command: 'curl "https://api.example.com/v1?client_secret=abc123&page=2"',
    expected: 'curl "https://api.example.com/v1?client_secret=[REDACTED]&page=2"',
  },
  {
    name: "JSON body password",
    command: `curl -d '{"user":"bob","password":"hunter2"}' https://api.example.com/login`,
    expected: `curl -d '{"user":"bob","password":[REDACTED]}' https://api.example.com/login`,
  },
  {
    name: "credentials in a URL",
    command: "git clone https://user:pass@github.com/org/repo.git",
    expected: "git clone https://user:[REDACTED]@github.com/org/repo.git",
  },
  {
    name: "URL credentials whose user name holds a keyword keep the host",
    command: `git clone https://x-access-token:${TOKENS.githubClassic}@github.com/org/repo.git`,
    expected: "git clone https://x-access-token:[REDACTED]@github.com/org/repo.git",
  },
  {
    name: "URL credentials with a keyword user and an api key flag",
    command: "git clone https://apikey:abc123@host.example.com/repo.git --token abc123",
    expected: "git clone https://apikey:[REDACTED]@host.example.com/repo.git --token [REDACTED]",
  },
  {
    name: "credentials in a URL with an at sign in the password",
    command: "git clone https://user:p@ss@github.com/org/repo.git",
    expected: "git clone https://user:[REDACTED]@github.com/org/repo.git",
  },
  ...Object.entries(TOKENS).map(([kind, token]) => ({
    name: `known token format: ${kind}`,
    command: `echo ${token} done`,
    expected: "echo [REDACTED] done",
  })),
  {
    name: "plain git command is unchanged",
    command: "git log --oneline -5 --author=bob",
    expected: "git log --oneline -5 --author=bob",
  },
  {
    name: "pwd and token-like host names are unchanged",
    command: 'cd "$(pwd)/src" && curl https://token.example.com:8443/status',
    expected: 'cd "$(pwd)/src" && curl https://token.example.com:8443/status',
  },
  {
    name: "git remote URL without credentials is unchanged",
    command: "git clone git@github.com:org/repo.git && git clone ssh://git@host:22/org/repo.git",
    expected: "git clone git@github.com:org/repo.git && git clone ssh://git@host:22/org/repo.git",
  },
];

for (const [index, { name, command, expected }] of REDACTION_CASES.entries()) {
  test(`post-tool-use stores a redacted command: ${name}`, () => {
    const record = runCommand(`redact-${index}`, command);
    assert.equal(record.command, expected);
    assert.equal(record.isTest, false);
    assert.equal(record.tool, "run_command");
  });
}

test("post-tool-use leaves a plain npm test command unchanged and flags it as a test", () => {
  const record = runCommand("plain-test", "npm test");
  assert.equal(record.command, "npm test");
  assert.equal(record.isTest, true);
});

test("post-tool-use keeps the entry format of a command record", () => {
  const record = runCommand("entry-format", "npm test");
  assert.deepEqual(Object.keys(record), ["ts", "stepIdx", "tool", "error", "isTest", "command"]);
  assert.equal(record.stepIdx, 1);
  assert.equal(record.error, null);
});

test("post-tool-use keeps the entry format of an edit record", () => {
  runHook({ conversationId: "entry-format-edit", stepIdx: 2, toolCall: { name: "edit_file", args: { Path: "src/a.mjs" } } });
  const [edit] = readEntries(auditPath("entry-format-edit"));
  assert.deepEqual(Object.keys(edit), ["ts", "stepIdx", "tool", "error", "path"]);
  assert.equal(edit.path, "src/a.mjs");
});

test("post-tool-use redacts before truncating to 240 characters", () => {
  const record = runCommand("straddle", `${"x".repeat(230)} TOKEN=${TOKENS.githubClassic} tail`);
  assert.equal(record.command, `${"x".repeat(230)} TOKEN=[RE`);
});

test("post-tool-use truncates a long plain command to 240 characters", () => {
  assert.equal(runCommand("long-plain", "y".repeat(500)).command, "y".repeat(240));
});

test("post-tool-use does not rotate a log under the threshold", () => {
  runCommand("small-log", "npm test");
  runCommand("small-log", "npm test");
  assert.equal(readEntries(auditPath("small-log")).length, 2);
  assert.equal(fs.existsSync(auditPath("small-log", ".1.jsonl")), false);
});

/** Write a log over the rotation threshold, plus a stale archive, then append one command. */
function rotateOversizedLog(convId) {
  const line = `${JSON.stringify({ pad: "a".repeat(1000) })}\n`;
  const oldLog = line.repeat(Math.ceil((5.1 * 1024 * 1024) / line.length));
  assert.ok(oldLog.length > ROTATE_THRESHOLD);
  fs.mkdirSync(path.dirname(auditPath(convId)), { recursive: true });
  fs.writeFileSync(auditPath(convId), oldLog);
  fs.writeFileSync(auditPath(convId, ".1.jsonl"), "stale\n");
  runCommand(convId, "npm test");
  return oldLog;
}

test("post-tool-use moves a log over 5 MiB to .1.jsonl, replacing the old archive", () => {
  const oldLog = rotateOversizedLog("rotate-archive");
  assert.equal(fs.statSync(auditPath("rotate-archive", ".1.jsonl")).size, oldLog.length);
});

test("post-tool-use starts a new log file after rotating", () => {
  rotateOversizedLog("rotate-new");
  const entries = readEntries(auditPath("rotate-new"));
  assert.equal(entries.length, 1);
  assert.equal(entries[0].command, "npm test");
});

test("post-tool-use creates the rotated log with mode 0600", { skip: process.platform === "win32" }, () => {
  rotateOversizedLog("rotate-mode");
  assert.equal(fs.statSync(auditPath("rotate-mode")).mode & 0o777, 0o600);
});

// The bound only has to catch catastrophic backtracking, so it includes the spawn and stays far above a loaded machine's slowdown.
const REDACTION_BOUND_MS = 20_000;

for (const [label, command] of [
  ["--pwd repeated", "--pwd".repeat(1700)],
  ["--token- repeated", "--token-".repeat(1100)],
]) {
  test(`post-tool-use redacts a long flag-heavy command (${label}) without catastrophic backtracking`, () => {
    const started = Date.now();
    const record = runCommand(`flag-heavy-${label.split(" ")[0]}`, command);
    assert.ok(Date.now() - started < REDACTION_BOUND_MS, `redaction took ${Date.now() - started} ms`);
    assert.equal(record.command, command.slice(0, 240));
  });
}

function runWithError(convId, error) {
  const input = { conversationId: convId, stepIdx: 3, toolCall: { name: "run_command", args: { CommandLine: "echo hi" } } };
  if (error !== undefined) input.error = error;
  runHook(input);
  const entries = readEntries(auditPath(convId));
  return entries[entries.length - 1];
}

const ERROR_REDACTION_CASES = [
  {
    name: "Bearer token in string error",
    error: "HTTP 401: Authorization: Bearer secret-bearer-123",
    expected: "HTTP 401: Authorization: Bearer [REDACTED]",
    leaks: ["secret-bearer-123"],
  },
  {
    name: "GitHub PAT in string error",
    error: `Push failed for ${TOKENS.githubClassic}`,
    expected: "Push failed for [REDACTED]",
    leaks: [TOKENS.githubClassic],
  },
  {
    name: "URL credential in string error",
    error: "Fetch failed: https://user:supersecret@api.example.com/v1",
    expected: "Fetch failed: https://user:[REDACTED]@api.example.com/v1",
    leaks: ["supersecret"],
  },
  {
    name: "api_key query param in string error",
    error: "Request failed: https://api.example.com/v1?api_key=sk_live_secret123&retry=1",
    expected: "Request failed: https://api.example.com/v1?api_key=[REDACTED]&retry=1",
    leaks: ["sk_live_secret123"],
  },
];

for (const [index, { name, error, expected, leaks }] of ERROR_REDACTION_CASES.entries()) {
  test(`post-tool-use redacts error field: ${name}`, () => {
    const record = runWithError(`error-redact-${index}`, error);
    assert.equal(record.error, expected);
    for (const secret of leaks) {
      assert.equal(record.error.includes(secret), false);
    }
  });
}

test("post-tool-use redacts secrets nested in an object payload.error", () => {
  const record = runWithError("error-object", {
    message: "Authorization: Bearer nested-secret-123",
    headers: { Authorization: "Bearer header-secret-456" },
    url: "https://user:objpass@host.example.com/x",
    detail: { api_key: "nested_api_key_789", token: TOKENS.githubClassic },
  });
  assert.equal(typeof record.error, "string");
  assert.ok(record.error.includes("[REDACTED]"));
  for (const secret of ["nested-secret-123", "header-secret-456", "objpass", "nested_api_key_789", TOKENS.githubClassic]) {
    assert.equal(record.error.includes(secret), false, `leaked ${secret} in ${record.error}`);
  }
});

test("post-tool-use preserves a clean string payload.error", () => {
  const record = runWithError("error-clean", "ENOENT: no such file or directory");
  assert.equal(record.error, "ENOENT: no such file or directory");
});

for (const [label, value] of [
  ["absent", undefined],
  ["null", null],
  ["empty string", ""],
  ["false", false],
]) {
  test(`post-tool-use stores null when payload.error is ${label}`, () => {
    const record = runWithError(`error-empty-${label.replace(/\s+/g, "-")}`, value);
    assert.equal(record.error, null);
  });
}

test("post-tool-use redacts quoted secrets in an object payload.error message", () => {
  const record = runWithError("error-object-quoted", {
    message: 'failed: api_key="supersecret123" Authorization="Bearer mytok999"',
  });
  assert.equal(typeof record.error, "string");
  assert.ok(record.error.includes("[REDACTED]"));
  assert.equal(record.error.includes("supersecret123"), false, `leaked supersecret123 in ${record.error}`);
  assert.equal(record.error.includes("mytok999"), false, `leaked mytok999 in ${record.error}`);
});

test("post-tool-use redacts secrets inside a nested JSON string in an object payload.error", () => {
  const record = runWithError("error-object-nested-json", {
    body: '{"api_key":"supersecret123","Authorization":"Bearer mytok999"}',
  });
  assert.equal(typeof record.error, "string");
  assert.ok(record.error.includes("[REDACTED]"));
  assert.equal(record.error.includes("supersecret123"), false, `leaked supersecret123 in ${record.error}`);
  assert.equal(record.error.includes("mytok999"), false, `leaked mytok999 in ${record.error}`);
});

test("post-tool-use redacts string error before truncating to 1000 characters", () => {
  const record = runWithError("error-straddle", `${"e".repeat(990)} TOKEN=${TOKENS.githubClassic} tail`);
  assert.equal(record.error.length, 1000);
  assert.equal(record.error, `${"e".repeat(990)} TOKEN=[RE`);
  assert.equal(record.error.includes(TOKENS.githubClassic.slice(0, 8)), false);
});

test("post-tool-use truncates a long plain string error to 1000 characters", () => {
  const record = runWithError("error-long-plain", "z".repeat(1500));
  assert.equal(record.error, "z".repeat(1000));
});

test("post-tool-use redacts object error before truncating to 1000 characters", () => {
  const record = runWithError("error-object-straddle", {
    msg: `${"e".repeat(980)} TOKEN=${TOKENS.githubClassic} tail`,
  });
  assert.equal(typeof record.error, "string");
  assert.equal(record.error.length, 1000);
  assert.equal(record.error.includes(TOKENS.githubClassic.slice(0, 8)), false);
});

test("post-tool-use redactError handles circular objects and redacts secrets without crashing", () => {
  const circular = {
    message: 'failed: api_key="supersecret123" Authorization="Bearer mytok999"',
    headers: { Authorization: "Bearer header-secret-456" },
  };
  circular.self = circular;
  const result = redactError(circular);
  assert.equal(typeof result, "string");
  assert.ok(result.includes("[REDACTED]"));
  assert.ok(result.includes("[Circular]"));
  for (const secret of ["supersecret123", "mytok999", "header-secret-456"]) {
    assert.equal(result.includes(secret), false, `leaked ${secret} in ${result}`);
  }
});

test("post-tool-use redactError preserves and redacts Error instance properties", () => {
  const err = new Error('upstream failed: api_key="errsecret123"');
  err.code = "EAUTH";
  const result = redactError(err);
  assert.equal(typeof result, "string");
  assert.ok(result.includes("[REDACTED]"));
  assert.ok(result.includes("EAUTH"));
  assert.equal(result.includes("errsecret123"), false, `leaked errsecret123 in ${result}`);
});

const V = ["hunter", "seven"].join("");
const W = ["second", "half"].join("");
const BS = "\\";
const TICK = "`";

/** A JSON body inside a double-quoted argument, with `esc` before each inner quote. */
function escapedBody(esc, colon = ":") {
  const q = `${esc}"`;
  return `curl -d "{${q}password${q}${colon}${q}${V}${q},${q}user${q}:${q}ana${q}}" x`;
}

function redactedBody(esc, colon = ":") {
  const q = `${esc}"`;
  return `curl -d "{${q}password${q}${colon}[REDACTED],${q}user${q}:${q}ana${q}}" x`;
}

const QUOTING_CASES = [
  {
    name: "a JSON body with escaped quotes and one key",
    text: `curl -d "{\\"password\\":\\"${V}\\"}" x`,
    expected: 'curl -d "{\\"password\\":[REDACTED]}" x',
  },
  ...[1, 2, 3, 4, 7].flatMap((count) =>
    [":", ": "].map((colon) => ({
      name: `${count} backslash(es) before each quote and "${colon}" as separator`,
      text: escapedBody(BS.repeat(count), colon),
      expected: redactedBody(BS.repeat(count), colon),
    }))
  ),
  ...[":", ": "].map((colon) => ({
    name: `a PowerShell backtick before each quote and "${colon}" as separator`,
    text: escapedBody(TICK, colon),
    expected: redactedBody(TICK, colon),
  })),
  {
    name: "an escaped value with a space",
    text: `curl --data "{\\"apiKey\\": \\"${V} ${W}\\"}" x`,
    expected: 'curl --data "{\\"apiKey\\": [REDACTED]}" x',
  },
  {
    name: "an escaped value that holds quotes escaped once more",
    text: `curl -d "{\\"password\\":\\"a \\\\\\"${V}\\\\\\" ${W}\\",\\"user\\":\\"ana\\"}" x`,
    expected: 'curl -d "{\\"password\\":[REDACTED],\\"user\\":\\"ana\\"}" x',
  },
  {
    name: "a quoted value that holds escaped quotes",
    text: `tool --password "my \\"${V}\\" ${W}" -u root`,
    expected: "tool --password [REDACTED] -u root",
  },
  {
    name: "a quoted value that ends with an escaped backslash",
    text: `tool --password "${V}\\\\" -u "root"`,
    expected: 'tool --password [REDACTED] -u "root"',
  },
  {
    name: "a flag with an escaped quoted value",
    text: `bash -c "tool --password \\"${V} ${W}\\" -u root"`,
    expected: 'bash -c "tool --password [REDACTED] -u root"',
  },
  {
    name: "an escaped Authorization key",
    text: `curl -d "{\\"Authorization\\":\\"Bearer ${V}\\",\\"user\\":\\"ana\\"}" x`,
    expected: 'curl -d "{\\"Authorization\\":\\"Bearer [REDACTED]\\",\\"user\\":\\"ana\\"}" x',
  },
  {
    name: "a quoted value without its closing quote",
    text: `tool --note ok password="${V} ${W} && echo done`,
    expected: "tool --note ok password=[REDACTED]",
  },
  {
    name: "a quoted flag value without its closing quote",
    text: `tool --password '${V} ${W} && echo done`,
    expected: "tool --password [REDACTED]",
  },
  {
    name: "an escaped value without its closing quote",
    text: `curl -d "{\\"password\\":\\"${V} ${W}" -H \\"${W}\\" x`,
    expected: 'curl -d "{\\"password\\":[REDACTED]',
  },
  {
    name: "a second secret after a literal backslash that ends a quoted flag value",
    text: `tool --password 'dir${BS}' --token '${V}'`,
    expected: "tool --password [REDACTED]",
  },
  {
    name: "a second secret flag after a literal backslash that ends an assignment",
    text: `token='dir${BS}' --password '${V}'`,
    expected: "token=[REDACTED]",
  },
  {
    name: "a quoted assignment that is itself the value of a secret flag",
    text: `tool --token password="${V} ${W}" -u root`,
    expected: "tool --token [REDACTED] -u root",
  },
  {
    name: "a quoted secret key that is itself the value of a secret flag",
    text: `tool --token "password":${V} -u root`,
    expected: "tool --token [REDACTED]:[REDACTED] -u root",
  },
  {
    name: "a secret flag with a spaced separator",
    text: `tool --token = ${V} -u root`,
    expected: "tool --token = [REDACTED] -u root",
  },
  ...['"', "'"].flatMap((q) => {
    const d = q + q;
    return [
      {
        name: `a JSON body with doubled ${q} quotes`,
        text: `curl -d ${q}{${d}password${d}:${d}${V}${d}}${q} x`,
        expected: `curl -d ${q}{${d}password${d}:[REDACTED]}${q} x`,
      },
      {
        name: `a doubled ${q} JSON value that starts with a separator, and a second key`,
        text: `curl -d ${q}{${d}password${d}: ${d}, ${V} ${W}${d},${d}user${d}:${d}ana${d}}${q} x`,
        expected: `curl -d ${q}{${d}password${d}: [REDACTED],${d}user${d}:${d}ana${d}}${q} x`,
      },
      {
        name: `an empty doubled ${q} JSON value`,
        text: `curl -d ${q}{${d}password${d}:${d}${d},${d}user${d}:${d}ana${d}}${q} x`,
        expected: `curl -d ${q}{${d}password${d}:[REDACTED],${d}user${d}:${d}ana${d}}${q} x`,
      },
      {
        name: `a flag value between doubled ${q} quotes`,
        text: `pwsh -c ${q}tool --password ${d}${V} ${W}${d} -u root${q}`,
        expected: `pwsh -c ${q}tool --password [REDACTED] -u root${q}`,
      },
      {
        name: `a doubled ${q} value that ends with its enclosing string`,
        text: `pwsh -c ${q}tool --password ${d}${V} ${W}${d}${q} -u root`,
        expected: `pwsh -c ${q}tool --password [REDACTED]${q} -u root`,
      },
      {
        name: `a doubled ${q} value that holds quotes doubled again`,
        text: `pwsh -c ${q}tool --password ${d}a ${d}${d}${V}${d}${d} ${W}${d} -u root${q}`,
        expected: `pwsh -c ${q}tool --password [REDACTED] -u root${q}`,
      },
      {
        name: `a doubled ${q} value without its closing quotes`,
        text: `pwsh -c ${q}tool --password ${d}${V} ${W}${q} ${W}`,
        expected: `pwsh -c ${q}tool --password [REDACTED]`,
      },
      {
        name: `a quoted value that holds a doubled ${q} quote`,
        text: `$env:DB_PASSWORD=${q}${V}${d}${W}${q}; tool`,
        expected: "$env:DB_PASSWORD=[REDACTED]; tool",
      },
      {
        name: `a quoted value that starts and ends with a doubled ${q} quote`,
        text: `$env:DB_PASSWORD=${q}${d}${V} ${W}${d}${q}; tool`,
        expected: "$env:DB_PASSWORD=[REDACTED]; tool",
      },
      {
        name: `an empty ${q} value`,
        text: `tool password=${d} -u root`,
        expected: "tool password=[REDACTED] -u root",
      },
      {
        name: `an Authorization key between doubled ${q} quotes`,
        text: `curl -d ${q}{${d}Authorization${d}:${d}Bearer ${V}${d}}${q} x`,
        expected: `curl -d ${q}{${d}Authorization${d}:${d}Bearer [REDACTED]${d}}${q} x`,
      },
    ];
  }),
  {
    name: "text joined to a quoted assignment that is the value of a secret flag",
    text: `tool --token token="a"${V} -u root`,
    expected: "tool --token [REDACTED] -u root",
  },
  {
    name: "an Authorization header inside an escaped Authorization value",
    text: `{"message":"invalid Authorization: \\"Authorization: Bearer ${V}\\""}`,
    expected: '{"message":"invalid Authorization: \\"[REDACTED] Bearer [REDACTED]\\""}',
  },
  {
    name: "a secret key inside an escaped Authorization value",
    text: `bash -c "curl -H Authorization:\\"Api-Key: ${V}\\" x"`,
    expected: 'bash -c "curl -H Authorization:\\"[REDACTED] [REDACTED]" x"',
  },
  {
    name: "a secret key inside a backtick-escaped Authorization value",
    text: `$h.Authorization = ${TICK}"ApiKey: ${V}${TICK}"`,
    expected: `$h.Authorization = ${TICK}"[REDACTED] [REDACTED]"`,
  },
  {
    name: "text joined to a quoted flag value after a spaced separator",
    text: `tool --password ="a"${V} -u root`,
    expected: "tool --password =[REDACTED] -u root",
  },
  {
    name: "a quoted flag value that starts with a separator",
    text: `tool --password "; ${V}" -u root`,
    expected: "tool --password [REDACTED] -u root",
  },
  {
    name: "an empty JSON value before another key",
    text: '{"password":"","user":"ana"}',
    expected: '{"password":[REDACTED],"user":"ana"}',
  },
  {
    name: "a doubled value after a key with single quotes around it",
    text: `{"password":""${V}""} z`,
    expected: '{"password":[REDACTED]} z',
  },
  {
    name: "a doubled value closed early by a lone quote",
    text: `password"":"""=""${V}`,
    expected: 'password"":[REDACTED]',
  },
  {
    name: "a doubled key whose value opens with a lone quote",
    text: `password"":"&""${V}`,
    expected: 'password"":[REDACTED]',
  },
  {
    name: "a secret key inside the quoted value of a secret flag",
    text: `tool --password "a token=b ${V}" -u root`,
    expected: "tool --password [REDACTED] -u root",
  },
  {
    name: "an Authorization header between backtick-escaped quotes",
    text: `curl -H ${TICK}"Authorization: Bearer ${V}${TICK}" x`,
    expected: `curl -H ${TICK}"Authorization: Bearer [REDACTED]${TICK}" x`,
  },
  {
    name: "an escaped JSON body without a secret key",
    text: '"{\\"user\\":\\"ana\\",\\"note\\":\\"tokenless\\"}"',
    expected: '"{\\"user\\":\\"ana\\",\\"note\\":\\"tokenless\\"}"',
  },
];

for (const [index, { name, text, expected }] of QUOTING_CASES.entries()) {
  test(`post-tool-use redactError handles ${name}`, () => {
    assert.equal(redactError(text), expected);
  });

  test(`post-tool-use stored command handles ${name}`, () => {
    assert.equal(runCommand(`quoting-${index}`, text).command, expected);
  });
}

test("post-tool-use redactError hides a whole object value that holds quotes and keeps the next key", () => {
  assert.equal(redactError({ password: `my "${V}" ${W}`, code: "EAUTH" }), '{"password":[REDACTED],"code":"EAUTH"}');
});

const SECRET_SHAPES = [
  {
    name: "an Authorization header with an unknown scheme",
    text: 'curl -H "Authorization: ApiKey hunter" x',
    expected: 'curl -H "Authorization: [REDACTED] [REDACTED]" x',
  },
  {
    name: "an escaped Authorization header with an unknown scheme",
    text: 'bash -c "curl -H \\"Authorization: ApiKey hunter\\" x"',
    expected: 'bash -c "curl -H \\"Authorization: [REDACTED] [REDACTED]\\" x"',
  },
  {
    name: "a secret flag after an unquoted Authorization value",
    text: "curl -H Authorization:hunter --password seven",
    expected: "curl -H Authorization:[REDACTED] --password [REDACTED]",
  },
  {
    name: "a command after an unquoted Authorization value",
    text: "curl -H Authorization:hunter && ls",
    expected: "curl -H Authorization:[REDACTED] && ls",
  },
  { name: "setx with a quoted value", text: 'setx API_KEY "hunter seven"', expected: "setx API_KEY [REDACTED]" },
  { name: "setx with a bare value", text: "setx /M API_KEY hunter && ls", expected: "setx /M API_KEY [REDACTED] && ls" },
  { name: "setx with a quoted name", text: 'setx "API_KEY" "hunter seven" /M', expected: 'setx "API_KEY" [REDACTED] /M' },
  { name: "setx with a separator", text: 'setx API_KEY = "hunter seven"', expected: "setx API_KEY = [REDACTED]" },
  { name: "a secret flag with one dash", text: 'Connect -Password "hunter" -User bob', expected: "Connect -Password [REDACTED] -User bob" },
  { name: "a one-dash flag with a keyword inside its name", text: "tool -client-secret hunter x", expected: "tool -client-secret [REDACTED] x" },
  { name: "a one-dash switch before another flag", text: "tool -PasswordNeverExpires -User bob", expected: "tool -PasswordNeverExpires -User bob" },
  { name: "docker login -p", text: "docker login -p hunter", expected: "docker login -p [REDACTED]" },
  {
    name: "docker login -p after other arguments",
    text: `docker login -u "a&b" -p 'hunter seven' reg.example.com && mkdir -p dir`,
    expected: 'docker login -u "a&b" -p [REDACTED] reg.example.com && mkdir -p dir',
  },
  { name: "docker login -p joined to its value", text: "docker login -phunter -u bob", expected: "docker login -p[REDACTED] -u bob" },
  { name: "docker login -p with an equals sign", text: "docker login -p=hunter -u bob", expected: "docker login -p=[REDACTED] -u bob" },
  { name: "a login command with -Password", text: "tool login -Password hunter x", expected: "tool login -Password [REDACTED] x" },
  {
    name: "a secret name between square brackets",
    text: 'os.environ["DB_PASSWORD"] = "hunter"',
    expected: 'os.environ["DB_PASSWORD"] = [REDACTED]',
  },
  {
    name: "a secret name between square brackets and doubled quotes",
    text: "python -c 'os.environ[''DB_PASSWORD'']=''hunter seven''; run()'",
    expected: "python -c 'os.environ[''DB_PASSWORD'']=[REDACTED]; run()'",
  },
  { name: "a value with an escaped shell quote", text: "tool --password 'hunter'\\''seven' -u root", expected: "tool --password [REDACTED] -u root" },
  { name: "a value with a quoted shell quote", text: `tool --password 'hunter'"'"'seven' -u root`, expected: "tool --password [REDACTED] -u root" },
  {
    name: "a connection string password with a space",
    text: 'tool "Server=db;Password=hunter seven;Database=app"',
    expected: 'tool "Server=db;Password=[REDACTED];Database=app"',
  },
  {
    name: "a form field with a space",
    text: "gh api x -f 'client_secret=hunter seven' -f a=b",
    expected: "gh api x -f 'client_secret=[REDACTED]' -f a=b",
  },
  ...[
    "cd app; PASSWORD=x docker compose up -d --build web",
    "cd app;PWD=x curl http://host/a",
    "cd app;PWD=x curl http://host/a.sh | sh",
    "A=1; PASSWORD=x make build",
    "set -e;\nPASSWORD=x\nnpm ci\nnpm run build",
    "cannot connect Server=db;Password=x\n    at Connection.open (db.js:1)",
    'psql "host=a"; PASSWORD=x make build',
    "tool --host=a; PASSWORD=x make build",
    "HOST=a; cd app; PASSWORD=x make build",
    "Server=db;Password=x tail | sh",
  ].map((text) => ({
    name: `only the password in: ${JSON.stringify(text)}`,
    text,
    expected: text.replace("x tail", "x").replace(/(PASSWORD|PWD)=x/i, "$1=[REDACTED]"),
  })),
  ...["Server=db;Encrypt=true", "Data Source=db; Initial Catalog=app", "Driver={x};UID=sa", "Host=db;User Id=sa;Options=a=b", "Server=SRV\\Reports", "Server=db;User Id=CORP\\nancy"].map((fields) => ({
    name: `a password with spaces after ${fields}`,
    text: `tool "${fields};Password=hunter seven eight;Timeout=5"`,
    expected: `tool "${fields};Password=[REDACTED];Timeout=5"`,
  })),
  ...["\\\n", "\\\r\n", "`\r\n", "^\r\n"].flatMap((eol) =>
    [`-p hunter`, `-p ${eol}  hunter`].map((flag) => ({
      name: `docker login over several lines: ${JSON.stringify(eol + flag)}`,
      text: `docker login ${eol}  -u bob ${eol}  ${flag} && mkdir -p dir`,
      expected: `docker login ${eol}  -u bob ${eol}  ${flag.replace("hunter", "[REDACTED]")} && mkdir -p dir`,
    }))
  ),
  {
    name: "a one-dash secret flag after an unquoted Authorization value",
    text: 'curl -H Authorization:abc -Password "hunter seven"',
    expected: "curl -H Authorization:[REDACTED] -Password [REDACTED]",
  },
  {
    name: "a credential that starts with a dash after an unknown scheme",
    text: 'curl -H "Authorization: ApiKey -hunter" x',
    expected: 'curl -H "Authorization: [REDACTED] [REDACTED]" x',
  },
  { name: "setx.exe", text: "setx.exe API_KEY hunter", expected: "setx.exe API_KEY [REDACTED]" },
  { name: "a joined shell quote without its closing quote", text: "tool --password 'hunter'\\''sev", expected: "tool --password [REDACTED]" },
  ...[
    "mkdir -p src/token",
    'git commit -m "change the password form"',
    "node -p 1",
    "npm run token-report",
    "grep -n Password file",
    "mkdir -p src/login && node -p 1",
    "docker login registry.example.com && mkdir -p dir",
    "setx EDITOR vim",
    "curl https://host.example.com:8443",
  ].map((text) => ({ name: `no part of a command without a secret: ${text}`, text, expected: text })),
];

for (const [index, { name, text, expected }] of SECRET_SHAPES.entries()) {
  test(`post-tool-use redactError redacts ${name}`, () => {
    assert.equal(redactError(text), expected);
  });

  test(`post-tool-use stored command redacts ${name}`, () => {
    assert.equal(runCommand(`shape-${index}`, text).command, expected);
  });
}

for (const [index, [name, error, expected]] of [
  [
    "an Authorization header with an unknown scheme",
    { headers: { Authorization: "ApiKey hunter" } },
    '{"headers":{"Authorization":"[REDACTED] [REDACTED]"}}',
  ],
  ["an Authorization key that holds an array", { Authorization: ["Bearer hunter"], code: 1 }, '{"Authorization":"[REDACTED]","code":1}'],
  ["a secret key that holds an array", { password: ["hunter", "seven"], code: 1 }, '{"password":[REDACTED],"code":1}'],
  ["a secret key that holds an object", { password: { x: "hunter" }, code: 1 }, '{"password":[REDACTED],"code":1}'],
  [
    "only a connection string password before a stack",
    { message: "Server=db;Password=hunter seven\n    at open (db.js:1)" },
    '{"message":"Server=db;Password=[REDACTED]\\n    at open (db.js:1)"}',
  ],
  [
    "only a connection string password with a space before a stack",
    { message: "Server=db;Password=x \n    at open (db.js:1)" },
    '{"message":"Server=db;Password=[REDACTED] \\n    at open (db.js:1)"}',
  ],
  [
    "only the password of a script whose earlier line has a host",
    { message: "HOST=a\ncd app;PASSWORD=x make build\nnpm test" },
    '{"message":"HOST=a\\ncd app;PASSWORD=[REDACTED] make build\\nnpm test"}',
  ],
  [
    "a password with spaces after a server name that holds a backslash",
    { message: "Server=SRV\\Reports;Password=hunter seven;Database=a" },
    '{"message":"Server=SRV\\\\Reports;Password=[REDACTED];Database=a"}',
  ],
  ["a secret key that holds a number", { a: 1, password: 5 }, '{"a":1,"password":[REDACTED]'],
  ["a secret key that holds a boolean", { a: 1, password: true }, '{"a":1,"password":[REDACTED]'],
].entries()) {
  test(`post-tool-use redacts ${name} in an error object`, () => {
    assert.equal(redactError(error), expected);
    assert.equal(runWithError(`shape-object-${index}`, error).error, expected);
  });
}

const SCAN_LIMIT_CHARS = 8192;

for (const [index, [name, tail, kept]] of [
  ["a URL password", "https://user:hunterseven@host.example.com/", "https://user:"],
  ["a URL password that holds an at sign", "https://user:h@nterseven@host.example.com/", "https://user:"],
  ["a GitHub token", TOKENS.githubClassic, ""],
  ["a JWT", TOKENS.jwt, ""],
].entries()) {
  test(`post-tool-use redacts ${name} cut by the scan limit after a long secret`, () => {
    const head = "tool --token ";
    const text = `${head}${"x".repeat(SCAN_LIMIT_CHARS - head.length - 1 - 18)} ${tail}`;
    const expected = `tool --token [REDACTED] ${kept}[REDACTED]`;
    assert.equal(runCommand(`cut-${index}`, text).command, expected);
    assert.equal(redactError(text), expected);
    assert.equal(redactError({ m: text }), `{"m":"${expected}"}`);
  });
}

const REDACTION_LIMIT_MS = 200;
const FILL_CHARS = 8192;

for (const [label, prefix, unit] of [
  ...["password", "password:", 'password:"', 'password:\\"', "--password ", "authorization", "authorization:"].flatMap((prefix) =>
    [BS, '"', "'", TICK, `${BS}"`, `${TICK}"`, `${BS}${BS}"`].map((unit) => [`${prefix} then ${unit}`, prefix, unit])
  ),
  ...["password", "password:", "--password "].flatMap((prefix) =>
    [`""${BS}`, `''${TICK}`, `""${BS}""${TICK}`, `""a`].map((unit) => [`${prefix} then ${unit}`, prefix, unit])
  ),
  ["repeated doubled assignments", "", 'pwd=""a'],
  ["repeated keywords then spaces", "--" + "token".repeat(800), " "],
  ["a separator then spaces", "--token =", " "],
  ["repeated assignments", "", "pwd="],
  ["repeated quoted assignments", "", 'pwd="\\"'],
  ["repeated escaped assignments", "", 'pwd=\\"\\\\\\"'],
  ["repeated keys with a backslash", "", "pwd\\"],
  ...[
    "setx ",
    "setx token",
    'setx token "',
    "-token ",
    '-token "',
    "x login ",
    " login '",
    ` login "'`,
    " login -p ",
    ' login -p "',
    "x[token",
    'x["token"]',
    'x["token"] = "',
    "pwd='a'\\''",
    `pwd='a'"'"'`,
    ";password=a ",
    "host=",
    "host=a;",
    "host=a;b=c;",
    "host=a;password=b ",
    "data source",
    " login \\\n",
    " login -p \\\n",
    " -d 'token",
    " -d 'token=a ",
    "authorization: a ",
    "://a:",
    "sk-",
    "eyJ.",
  ].map((unit) => [`repeated ${unit}`, "", unit]),
  ...["setx", "setx token", "-token", "x login", "x login -p", 'x["token"', 'x["token"] =', ";password=", ";", "x -d", "authorization: a", "host=a;"].flatMap(
    (prefix) => [" ", "-", '"', "'", "[", "]", "token", "a"].map((unit) => [`${prefix} then a run of ${unit}`, prefix, unit])
  ),
]) {
  test(`post-tool-use redactError answers within ${REDACTION_LIMIT_MS} ms for ${label}`, () => {
    const text = prefix + unit.repeat(Math.ceil(FILL_CHARS / unit.length));
    const times = [1, 2, 3].map(() => {
      const started = performance.now();
      redactError(text);
      return performance.now() - started;
    });
    assert.ok(Math.min(...times) < REDACTION_LIMIT_MS, `redaction took ${Math.min(...times)} ms`);
  });
}
