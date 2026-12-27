import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { mk, writeOnboardingState } from "./helpers.mjs";
import { providerKeyStates, removeProviderKey, runKeyCommand, saveProviderKey } from "../scripts/workers/provider-keys.mjs";
import { PROVIDER_IDS, READY_PROVIDER_IDS, providerOf } from "../scripts/workers/providers/index.mjs";

const KEY = "sk-new-key-0123456789";
const OLD = "sk-old-key-9876543210";
const SAVED = `DEEPSEEK_API_KEY="${KEY}"\n`;
const OK = { status: 200, json: { is_available: true } };
const REFUSED = { status: 401, json: { error: { message: `bad key ${KEY}` } } };
const NO_BALANCE = { status: 200, json: { is_available: false } };
const DOWN = { status: 503, json: {} };

async function standIn(t, answer = OK) {
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push({ method: req.method, url: req.url, authorization: req.headers.authorization });
    if (answer === "hang") return;
    res.writeHead(answer.status, { "Content-Type": "application/json", ...answer.headers });
    res.end(JSON.stringify(answer.json ?? {}));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  return { requests, url: `http://127.0.0.1:${server.address().port}` };
}

/** A terminal that types one reply (a chunk, or an array of chunks) each time raw mode is turned on. */
function fakeTerminal(replies = [], { stdinTty = true, stdoutTty = true } = {}) {
  const pending = [...replies];
  const rawModes = [];
  let text = "";
  const stdin = Object.assign(new PassThrough(), {
    isTTY: stdinTty,
    isRaw: false,
    setRawMode(on) {
      rawModes.push(on);
      stdin.isRaw = on;
      if (on) [pending.shift() ?? "\x03"].flat().forEach((chunk, i) => setTimeout(() => stdin.write(chunk), 5 * i));
      return stdin;
    },
  });
  const stdout = {
    isTTY: stdoutTty,
    write(chunk) {
      text += chunk;
      return true;
    },
  };
  const events = ["data", "end", "close", "error"];
  const listeners = () => events.map((event) => stdin.listenerCount(event));
  const before = listeners();
  return { stdin, stdout, rawModes, text: () => text, leftBehind: () => listeners().some((count, i) => count > before[i]) };
}

async function setup(t, { answer, dotenv, env = {}, workers = true } = {}) {
  const home = mk(t, "ignis-keys-");
  const provider = await standIn(t, answer);
  const envPath = path.join(home, ".env");
  if (dotenv !== undefined) fs.writeFileSync(envPath, dotenv);
  writeOnboardingState(home, { workers: { enabled: workers } });
  const run = async (positional, { replies, flags = {}, tty, entryOf, damage } = {}) => {
    const terminal = fakeTerminal(replies, tty);
    damage?.(terminal);
    let error = null;
    let limit;
    const tooLong = new Promise((resolve, reject) => {
      limit = setTimeout(() => reject(new Error("the command did not end")), 5000);
    });
    const command = runKeyCommand({
      home,
      dataDir: home,
      positional,
      flags,
      terminal,
      env: { DEEPSEEK_BASE_URL: provider.url, ...env },
      entryOf,
    });
    try {
      await Promise.race([command, tooLong]);
    } catch (err) {
      error = err;
    } finally {
      clearTimeout(limit);
    }
    const shown = `${terminal.text()}\n${error?.stack ?? ""}`;
    for (const secret of [KEY, OLD]) assert.ok(!shown.includes(secret), "a key was shown");
    assert.equal(terminal.stdin.isRaw, false, "the terminal stays in raw mode");
    assert.equal(terminal.leftBehind(), false, "a listener stays");
    return { text: terminal.text(), error: error?.message ?? null, terminal };
  };
  const file = () => (fs.existsSync(envPath) ? fs.readFileSync(envPath, "utf8") : null);
  return { home, provider, envPath, run, file };
}

const fakeEntry = (patch) => () => ({ ...providerOf("deepseek"), ...patch });

test("key set refuses without a terminal of the user, and asks for nothing", async (t) => {
  const { run, file, provider } = await setup(t);
  for (const tty of [{ stdinTty: false }, { stdoutTty: false }]) {
    const res = await run(["set", "deepseek"], { tty, replies: [`${KEY}\r`] });
    assert.match(res.error ?? "", /terminal of your own/);
    assert.match(res.error, /never paste a key in a chat/i);
    assert.deepEqual(res.terminal.rawModes, []);
  }
  assert.equal(file(), null);
  assert.deepEqual(provider.requests, []);
});

test("key set checks the key with the provider, saves it and never shows it", async (t) => {
  const { run, file, provider } = await setup(t);
  const res = await run(["set", "deepseek"], { replies: [`${KEY}\r`] });
  assert.equal(res.error, null);
  assert.equal(file(), SAVED);
  const authorization = `Bearer ${KEY}`;
  assert.deepEqual(provider.requests, [
    { method: "GET", url: "/models", authorization },
    { method: "GET", url: "/user/balance", authorization },
  ]);
  assert.deepEqual(res.terminal.rawModes, [true, false]);
  assert.match(res.text, /saved/i);
  assert.doesNotMatch(res.text, /warning|ignis-onboarding/i);
});

test("a key is checked with the authentication headers of its provider", async (t) => {
  const { run, provider } = await setup(t);
  const authHeaders = (key) => ({ Authorization: `Token ${key}` });
  await run(["set", "deepseek"], { replies: [`${KEY}\r`], entryOf: fakeEntry({ authHeaders }) });
  assert.deepEqual(provider.requests.map((r) => r.authorization), [`Token ${KEY}`, `Token ${KEY}`]);
});

test("a base address that ends in /v1 is checked at the same place", async (t) => {
  const provider = await standIn(t);
  const { run } = await setup(t, { env: { DEEPSEEK_BASE_URL: `${provider.url}/v1/` } });
  assert.equal((await run(["set", "deepseek"], { replies: [`${KEY}\r`] })).error, null);
  assert.deepEqual(provider.requests.map((r) => r.url), ["/models", "/user/balance"]);
});

test("the check of a key gets the models that this key can list, or null without a list", async (t) => {
  for (const [answer, expected] of [[{ status: 200, json: { data: [{ id: "deepseek-new" }] } }, ["deepseek-new"]], [DOWN, null]]) {
    const { run } = await setup(t, { answer });
    const seen = [];
    const keyCheck = ({ models }) => {
      seen.push(models?.map((spec) => spec.id) ?? null);
      return providerOf("deepseek").keyCheck({ models });
    };
    await run(["set", "deepseek"], { replies: [`${KEY}\r`, "n\r"], entryOf: fakeEntry({ keyCheck }) });
    assert.deepEqual(seen, [expected]);
  }
});

test("a base address that is not safe is refused before the key is asked for", async (t) => {
  const { run } = await setup(t, { env: { DEEPSEEK_BASE_URL: "http://example.com" } });
  const res = await run(["set", "deepseek"], { replies: [`${KEY}\r`] });
  assert.match(res.error ?? "", /loopback/);
  assert.deepEqual(res.terminal.rawModes, []);
});

for (const [name, reply] of [
  ["Ctrl+C", `${KEY}\x03`],
  ["Ctrl+D", `${KEY}\x04`],
  ["Enter without a key", "\r"],
]) {
  test(`${name} leaves without a change and restores the terminal`, async (t) => {
    const before = `DEEPSEEK_API_KEY="${OLD}"\n`;
    const { run, file, provider } = await setup(t, { dotenv: before });
    const res = await run(["set", "deepseek"], { replies: [reply] });
    assert.match(res.error ?? "", /nothing was changed/i);
    assert.deepEqual(res.terminal.rawModes, [true, false]);
    assert.equal(file(), before);
    assert.deepEqual(provider.requests, []);
  });
}

test("a terminal that closes leaves without a change", async (t) => {
  const { home, file } = await setup(t);
  const terminal = fakeTerminal([[]]);
  const running = runKeyCommand({ home, dataDir: home, positional: ["set", "deepseek"], flags: {}, terminal, env: {} });
  terminal.stdin.end();
  await assert.rejects(async () => running, /nothing was changed/i);
  assert.equal(file(), null);
});

const cannot = () => {
  throw new Error("EIO");
};

for (const [name, damage] of [
  ["raw mode cannot be turned on", ({ stdin }) => (stdin.setRawMode = (on) => on && cannot())],
  ["the question cannot be written", ({ stdout }) => (stdout.write = cannot)],
  ["the input cannot be started", ({ stdin }) => (stdin.resume = cannot)],
  ["the input is closed already", ({ stdin }) => stdin.destroy()],
]) {
  test(`key set ends without a change when ${name}`, async (t) => {
    const { run, file, provider } = await setup(t);
    const res = await run(["set", "deepseek"], { replies: [[]], damage });
    assert.match(res.error ?? "", /nothing was changed/i);
    assert.equal(file(), null);
    assert.deepEqual(provider.requests, []);
  });
}

for (const [name, damage] of [
  ["raw mode cannot be turned off cleanly", ({ stdin }) => {
    const { setRawMode } = stdin;
    stdin.setRawMode = (on) => {
      setRawMode(on);
      if (!on) cannot();
    };
  }],
  ["the input cannot be paused", ({ stdin }) => (stdin.pause = cannot)],
  ["the line break after the key cannot be written", ({ stdout }) => {
    const { write } = stdout;
    stdout.write = (chunk) => (chunk === "\n" ? cannot() : write(chunk));
  }],
]) {
  test(`Ctrl+C still ends key set when ${name}`, async (t) => {
    const { run, file } = await setup(t);
    const res = await run(["set", "deepseek"], { replies: [`${KEY}\x03`], damage });
    assert.match(res.error ?? "", /nothing was changed/i);
    assert.equal(file(), null);
  });
}

test("an error event while raw mode is turned on leaves the input paused and asks for nothing", async (t) => {
  const { run } = await setup(t);
  const damage = ({ stdin }) => (stdin.setRawMode = (on) => on && stdin.emit("error", new Error("EIO")));
  const res = await run(["set", "deepseek"], { damage });
  assert.match(res.error ?? "", /nothing was changed/i);
  assert.equal(res.terminal.stdin.isPaused(), true);
  assert.equal(res.text, "\n");
});

for (const events of [["close"], ["error", "end", "close"]]) {
  test(`a terminal that is gone (${events.join(", ")}) ends key set once`, async (t) => {
    const { run, file } = await setup(t);
    const damage = ({ stdin }) =>
      setTimeout(() => {
        for (const event of events) {
          if (event !== "error" || stdin.listenerCount("error") > 0) stdin.emit(event, new Error("EIO"));
        }
      }, 30);
    const res = await run(["set", "deepseek"], { replies: [[KEY]], damage });
    assert.match(res.error ?? "", /nothing was changed/i);
    assert.deepEqual(res.terminal.rawModes, [true, false]);
    assert.equal(res.text.split("\n").length, 2);
    assert.equal(file(), null);
  });
}

for (const [name, reply] of [
  ["around the key", [`\x1b[200~${KEY}\x1b[201~`, "\r"]],
  ["with the line break inside", `\x1b[200~${KEY}\r\n\x1b[201~`],
  ["split over chunks", ["\x1b", "[20", `0~${KEY.slice(0, 4)}`, `${KEY.slice(4)}\r\x1b[2`, "01~"]],
]) {
  test(`the marks of a bracketed paste ${name} are taken out`, async (t) => {
    const { run, file } = await setup(t);
    const res = await run(["set", "deepseek"], { replies: [reply] });
    assert.equal(res.error, null);
    assert.equal(file(), SAVED);
  });
}

test("the answer to the question is shown as it is typed, and a key typed there is not", async (t) => {
  const { run } = await setup(t, { answer: DOWN });
  for (const [reply, shown] of [
    [["y", "e", "s", "\r"], "yes"],
    [["N", "\r"], "N"],
    [["n", "\x7f", "y", "\r"], "n\b \by"],
    [[KEY, "\r"], ""],
    [["yes-secret-0123456789", "\r"], ""],
    [["No9-secret-0123456789", "\r"], ""],
    [["y", "k", "\r"], "y\b \b"],
  ]) {
    const { text } = await run(["set", "deepseek"], { replies: [`${KEY}\r`, reply] });
    assert.ok(text.includes(`[y/N] ${shown}\n`), JSON.stringify(text));
  }
});

for (const [name, reply] of [
  ["Backspace", `x\x7f${KEY}zz\x7f\b\r`],
  ["a paste with line breaks around the key", `\r\n  ${KEY}\r\n`],
  ["a paste in pieces", [KEY.slice(0, 5), KEY.slice(5), "\r", "\n"]],
]) {
  test(`${name} works while the key is typed`, async (t) => {
    const { run, file } = await setup(t);
    const res = await run(["set", "deepseek"], { replies: [reply] });
    assert.equal(res.error, null);
    assert.equal(file(), SAVED);
  });
}

for (const [name, reply] of [
  ["a line break in the middle", `${KEY}\r\nmore\r`],
  ["a line break in the middle, in pieces", [`${KEY}\r`, "more\r"]],
  ["a control character", `${KEY}\x1b[A\r`],
  ["a double quote", `"${KEY}"\r`],
  ["a single quote", `'${KEY}'\r`],
  ["a curly quote", `\u201c${KEY}\u201d\r`],
  ["a space", `${KEY} more\r`],
]) {
  test(`a key with ${name} is refused before the check`, async (t) => {
    const { run, file, provider } = await setup(t);
    const res = await run(["set", "deepseek"], { replies: [reply] });
    assert.match(res.error ?? "", /not saved/i);
    assert.equal(file(), null);
    assert.deepEqual(provider.requests, []);
  });
}

test("an extra argument or a flag is refused without repeating it", async (t) => {
  const { run, file, provider } = await setup(t);
  for (const [args, flags] of [
    [["set", "deepseek", KEY], {}],
    [["set", "deepseek"], { key: KEY }],
    [["set", "deepseek"], { [KEY]: true }],
    [["set", KEY], {}],
    [["set"], {}],
    [[KEY], {}],
    [[], {}],
    [["remove", "deepseek", KEY], {}],
    [["remove"], {}],
    [["status", "deepseek", KEY], {}],
    [["status"], { key: KEY }],
  ]) {
    const res = await run(args, { flags, replies: [`${KEY}\r`] });
    assert.ok(res.error, "accepted");
    assert.deepEqual(res.terminal.rawModes, []);
  }
  assert.equal(file(), null);
  assert.deepEqual(provider.requests, []);
});

test("a refused key is not saved and the old one stays", async (t) => {
  const before = `DEEPSEEK_API_KEY="${OLD}"\n`;
  const { run, file } = await setup(t, { answer: REFUSED, dotenv: before });
  const res = await run(["set", "deepseek"], { replies: [`${KEY}\r`] });
  assert.match(res.error ?? "", /refused.*not saved/i);
  assert.equal(file(), before);
});

test("a key of an account without balance is saved with a warning", async (t) => {
  const { run, file } = await setup(t, { answer: NO_BALANCE });
  const res = await run(["set", "deepseek"], { replies: [`${KEY}\r`] });
  assert.equal(res.error, null);
  assert.match(res.text, /warning.*no balance/i);
  assert.equal(file(), SAVED);
});

test("a key of an account without a plan is saved with a warning", async (t) => {
  const { run, file } = await setup(t);
  const entryOf = fakeEntry({ readKeyCheck: () => "no_plan" });
  const res = await run(["set", "deepseek"], { replies: [`${KEY}\r`], entryOf });
  assert.equal(res.error, null);
  assert.match(res.text, /warning.*no plan/i);
  assert.equal(file(), SAVED);
});

test("a key that could not be checked is saved only after a yes", async (t) => {
  const { run, file } = await setup(t, { answer: DOWN });
  for (const reply of ["\r", "n\r", `${KEY}\r`, "\x03"]) {
    const res = await run(["set", "deepseek"], { replies: [`${KEY}\r`, reply] });
    assert.match(res.text, /save without checking\?/i);
    assert.match(res.error ?? "", /not saved|nothing was changed/i);
    assert.equal(file(), null);
  }
  const res = await run(["set", "deepseek"], { replies: [`${KEY}\r`, "yes\r"] });
  assert.equal(res.error, null);
  assert.equal(file(), SAVED);
});

test("no network counts as not checked", async (t) => {
  const { run, file } = await setup(t, { env: { DEEPSEEK_BASE_URL: "http://127.0.0.1:1" } });
  const res = await run(["set", "deepseek"], { replies: [`${KEY}\r`, "n\r"] });
  assert.match(res.text, /save without checking\?/i);
  assert.equal(file(), null);
});

test("the check never follows a redirect", async (t) => {
  const other = await standIn(t);
  const answer = { status: 302, headers: { Location: `${other.url}/user/balance` } };
  const { run, file } = await setup(t, { answer });
  const res = await run(["set", "deepseek"], { replies: [`${KEY}\r`, "n\r"] });
  assert.match(res.text, /save without checking\?/i);
  assert.deepEqual(other.requests, []);
  assert.equal(file(), null);
});

test("the check ends after 15 seconds without an answer", async (t) => {
  const { run } = await setup(t, { answer: "hang" });
  const limits = [];
  t.mock.method(AbortSignal, "timeout", (ms) => {
    limits.push(ms);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);
    return controller.signal;
  });
  const res = await run(["set", "deepseek"], { replies: [`${KEY}\r`, "n\r"] });
  assert.match(res.text, /save without checking\?/i);
  assert.deepEqual(limits, [15_000, 15_000]);
});

for (const [name, eol] of [["LF", "\n"], ["CRLF", "\r\n"]]) {
  test(`set and remove change only the line of that key in a ${name} file`, async (t) => {
    const lines = (...own) => ["# keys", ` OTHER_KEY = '${OLD}' `, ...own, "", "LAST=1"].join(eol) + eol;
    const { run, file } = await setup(t, { dotenv: lines(`DEEPSEEK_API_KEY=${OLD}`) });
    assert.equal((await run(["set", "deepseek"], { replies: [`${KEY}\r`] })).error, null);
    assert.equal(file(), lines(`DEEPSEEK_API_KEY="${KEY}"`));
    assert.match((await run(["remove", "deepseek"])).text, /removed/i);
    assert.equal(file(), lines());
    assert.match((await run(["remove", "deepseek"])).text, /no DeepSeek key/i);
    assert.equal(file(), lines());
  });
}

test("the file with the key is private", { skip: process.platform === "win32" }, async (t) => {
  const { run, envPath } = await setup(t, { dotenv: `A=1\nDEEPSEEK_API_KEY=${OLD}\n` });
  const mode = () => fs.statSync(envPath).mode & 0o777;
  fs.chmodSync(envPath, 0o644);
  await run(["set", "deepseek"], { replies: [`${KEY}\r`] });
  assert.equal(mode(), 0o600);
  fs.chmodSync(envPath, 0o644);
  await run(["remove", "deepseek"]);
  assert.equal(mode(), 0o600);
});

test("set and remove warn when the environment has the same name", async (t) => {
  const { run, file } = await setup(t, { env: { DEEPSEEK_API_KEY: OLD } });
  const set = await run(["set", "deepseek"], { replies: [`${KEY}\r`] });
  assert.match(set.text, /warning.*DEEPSEEK_API_KEY.*environment.*wins/i);
  assert.equal(file(), SAVED);
  for (const said of [/removed/i, /no DeepSeek key/i]) {
    const { text } = await run(["remove", "deepseek"]);
    assert.match(text, said);
    assert.match(text, /warning.*DEEPSEEK_API_KEY.*environment/i);
  }
});

test("after a save it says how to turn the workers on when they are off", async (t) => {
  const { run } = await setup(t, { workers: false });
  const res = await run(["set", "deepseek"], { replies: [`${KEY}\r`] });
  assert.match(res.text, /workers are off.*\/ignis-onboarding/i);
});

test("unreadable worker settings do not hide that the key was saved", async (t) => {
  const { home, run, file } = await setup(t);
  fs.writeFileSync(path.join(home, "onboarding.json"), "{");
  const res = await run(["set", "deepseek"], { replies: [`${KEY}\r`] });
  assert.equal(res.error, null);
  assert.match(res.text, /saved[^]*worker settings could not be read/i);
  assert.equal(file(), SAVED);
});

test("status says where each key is, as text and as JSON, and checks only when asked", async (t) => {
  const dotenv = `DEEPSEEK_API_KEY="${OLD}"\n`;
  for (const [options, status] of [
    [{}, "not set"],
    [{ dotenv }, "set (file)"],
    [{ dotenv, env: { DEEPSEEK_API_KEY: KEY } }, "set (environment)"],
  ]) {
    const { run, provider } = await setup(t, options);
    const { text } = await run(["status"]);
    assert.ok(text.includes(`DeepSeek (deepseek): ${status}\n`), text);
    const { providers } = JSON.parse((await run(["status"], { flags: { json: true } })).text);
    assert.deepEqual(providers.map((p) => p.id), READY_PROVIDER_IDS);
    assert.deepEqual(providers.find((p) => p.id === "deepseek"), {
      id: "deepseek",
      label: "DeepSeek",
      keyName: "DEEPSEEK_API_KEY",
      status,
    });
    assert.deepEqual(provider.requests, []);
  }
});

test("status --check says the result of the check of the key in use", async (t) => {
  const readStatus = async (run) =>
    JSON.parse((await run(["status", "deepseek"], { flags: { check: true, json: true } })).text).providers[0].check;
  for (const [answer, check, said] of [
    [OK, "ok", /works/],
    [REFUSED, "refused", /refused/],
    [NO_BALANCE, "no_balance", /no balance/],
    [DOWN, "unavailable", /could not be checked/],
  ]) {
    const { run, provider } = await setup(t, {
      answer,
      dotenv: `DEEPSEEK_API_KEY=${OLD}\n`,
      env: { DEEPSEEK_API_KEY: KEY },
    });
    assert.match((await run(["status", "deepseek"], { flags: { check: true } })).text, said);
    assert.equal(await readStatus(run), check);
    assert.deepEqual([...new Set(provider.requests.map((r) => r.authorization))], [`Bearer ${KEY}`]);
  }
  const { run, provider } = await setup(t);
  assert.equal(await readStatus(run), null);
  assert.deepEqual(provider.requests, []);
});

test("a provider that is not ready is refused with its name, an unknown one with the list of ids", async (t) => {
  const { run } = await setup(t);
  for (const cmd of ["set", "status", "remove"]) {
    const early = await run([cmd, "deepseek"], { entryOf: fakeEntry({ label: "Soon", ready: false }) });
    assert.match(early.error ?? "", /Soon is not ready/);
    const unknown = await run([cmd, "nobody"]);
    assert.ok(unknown.error?.includes(PROVIDER_IDS.join(", ")), unknown.error);
    assert.ok(!unknown.error.includes("nobody"));
  }
});

test("Claude Code has no key: set, status and remove say how to sign in, and touch no key file", async (t) => {
  const before = `DEEPSEEK_API_KEY="${OLD}"\n`;
  for (const dotenv of [before, undefined]) {
    const { run, file, provider } = await setup(t, { dotenv });
    for (const cmd of ["set", "status", "remove"]) {
      const { error, text, terminal } = await run([cmd, "claude-code"], { replies: [`${KEY}\r`] });
      assert.match(error ?? "", /^Claude Code needs no key\. .*`claude` in a terminal/);
      assert.equal(text, "");
      assert.deepEqual(terminal.rawModes, []);
    }
    assert.equal(file(), dotenv ?? null);
    assert.deepEqual(provider.requests, []);
  }
});

async function panelSetup(t, options = {}) {
  const { home, provider, file } = await setup(t, options);
  const env = { DEEPSEEK_BASE_URL: provider.url, ...options.env };
  const entry = providerOf("deepseek");
  const save = async (patch = {}) => {
    const result = await saveProviderKey({ entry, key: KEY, home, dataDir: home, env, ...patch });
    for (const secret of [KEY, OLD]) assert.ok(!JSON.stringify(result).includes(secret), "a key is in the answer");
    return result;
  };
  return { home, provider, file, env, entry, save };
}

test("saveProviderKey checks the key, saves it and says so", async (t) => {
  const { save, file, provider } = await panelSetup(t);
  assert.deepEqual(await save(), { saved: true, check: "ok", message: "The DeepSeek key was saved.", warnings: [] });
  assert.equal(file(), SAVED);
  assert.deepEqual(provider.requests.map((r) => r.url), ["/models", "/user/balance"]);
});

test("saveProviderKey writes nothing when the provider refuses the key or cannot check it", async (t) => {
  const before = `DEEPSEEK_API_KEY="${OLD}"\n`;
  for (const [answer, check, said] of [
    [REFUSED, "refused", /DeepSeek refused the key; it was not saved/],
    [DOWN, "unavailable", /DeepSeek: the key could not be checked/],
  ]) {
    const { save, file } = await panelSetup(t, { answer, dotenv: before });
    const { message, ...rest } = await save();
    assert.deepEqual(rest, { saved: false, check, warnings: [] });
    assert.match(message, said);
    assert.equal(file(), before);
  }
});

test("saveProviderKey saves without a check when the user asked for that", async (t) => {
  const { save, file, provider } = await panelSetup(t, { answer: DOWN });
  assert.deepEqual(await save({ unchecked: true }), {
    saved: true,
    check: "skipped",
    message: "The DeepSeek key was saved.",
    warnings: [],
  });
  assert.equal(file(), SAVED);
  assert.deepEqual(provider.requests, []);
});

test("saveProviderKey saves a key without balance or plan and warns", async (t) => {
  for (const [check, said] of [["no_balance", /no balance/], ["no_plan", /no plan/]]) {
    const { save, file, entry } = await panelSetup(t);
    const result = await save({ entry: { ...entry, readKeyCheck: () => check } });
    assert.equal(result.saved, true);
    assert.equal(result.check, check);
    assert.equal(result.warnings.length, 1);
    assert.match(result.warnings[0], said);
    assert.equal(file(), SAVED);
  }
});

test("saveProviderKey refuses a key that no provider has, without repeating it", async (t) => {
  const { save, file, provider } = await panelSetup(t);
  for (const unchecked of [false, true]) {
    for (const [key, said] of [
      [`${KEY} more`, /a space, a quote/],
      [`"${KEY}"`, /a space, a quote/],
      [`${KEY}\nOTHER=1`, /a space, a quote/],
      [`${KEY}\n`, /a space, a quote/],
      ["", /no key was given/],
      [undefined, /no key was given/],
      [[KEY], /no key was given/],
    ]) {
      await assert.rejects(save({ key, unchecked }), (err) => {
        assert.match(err.message, said);
        assert.ok(!err.stack.includes(KEY), "the key was repeated");
        return true;
      });
    }
  }
  assert.equal(file(), null);
  assert.deepEqual(provider.requests, []);
});

test("saveProviderKey refuses a base address that is not safe", async (t) => {
  const { save, file } = await panelSetup(t, { env: { DEEPSEEK_BASE_URL: "http://example.com" } });
  await assert.rejects(save(), /loopback/);
  assert.equal(file(), null);
});

test("saveProviderKey and removeProviderKey warn when the environment has the same name", async (t) => {
  const { save, file, home, env, entry } = await panelSetup(t, { env: { DEEPSEEK_API_KEY: OLD } });
  const { warnings } = await save();
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /DEEPSEEK_API_KEY.*environment.*wins/);
  assert.equal(file(), SAVED);
  const removed = removeProviderKey({ entry, home, env });
  assert.equal(removed.removed, true);
  assert.equal(removed.warnings.length, 1);
  assert.match(removed.warnings[0], /DEEPSEEK_API_KEY.*still set in the environment/);
});

test("saveProviderKey says where to turn the workers on in the panel", async (t) => {
  const { save } = await panelSetup(t, { workers: false });
  assert.deepEqual((await save()).warnings, ["The workers are off. They start when you turn them on and save."]);
});

test("saveProviderKey says that it saved the key when the worker settings are damaged", async (t) => {
  const { save, home, file } = await panelSetup(t);
  fs.writeFileSync(path.join(home, "onboarding.json"), "{");
  const { saved, warnings } = await save();
  assert.equal(saved, true);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /worker settings could not be read/);
  assert.equal(file(), SAVED);
});

test("removeProviderKey removes only the line of that key and says when there was none", async (t) => {
  const { home, env, entry, file } = await panelSetup(t, { dotenv: `A=1\n${SAVED}` });
  assert.deepEqual(removeProviderKey({ entry, home, env }), {
    removed: true,
    message: "The saved DeepSeek key was removed.",
    warnings: [],
  });
  assert.equal(file(), "A=1\n");
  assert.deepEqual(removeProviderKey({ entry, home, env }), {
    removed: false,
    message: "There was no DeepSeek key saved.",
    warnings: [],
  });
});

test("providerKeyStates says where each key is, never the key", async (t) => {
  const dotenv = `DEEPSEEK_API_KEY="${OLD}"\n`;
  for (const [options, key] of [
    [{}, "none"],
    [{ dotenv }, "file"],
    [{ dotenv, env: { DEEPSEEK_API_KEY: KEY } }, "environment"],
  ]) {
    const { home, env, entry } = await panelSetup(t, options);
    const state = { id: "deepseek", label: "DeepSeek", keyName: "DEEPSEEK_API_KEY", key };
    assert.deepEqual(providerKeyStates({ entries: [entry], home, env }), [state]);
    const all = providerKeyStates({ home, env });
    assert.deepEqual(all.map((p) => p.id), READY_PROVIDER_IDS);
    assert.deepEqual(all.find((p) => p.id === "deepseek"), state);
  }
});
