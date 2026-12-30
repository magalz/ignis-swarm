import crypto from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import { removeDotenvSecret, writeDotenvSecrets } from "../broker/config.mjs";
import { loadOnboardingState } from "../broker/onboarding.mjs";
import { workersCommand } from "../lib/common.mjs";
import { resolveProviderKey } from "./constants.mjs";
import { readPlanUsage } from "./deepseek-gateway.mjs";
import { listProviderModels, providerBaseUrl } from "./provider-models.mjs";
import { CLAUDE_CODE, PROVIDER_IDS, READY_PROVIDER_IDS, providerOf } from "./providers/index.mjs";

const KEY_CHECK_TIMEOUT_MS = 15_000;
const PASTE_SETTLE_MS = 50;
const PASTE_MARK_RE = /\x1b\[20[01]~$/;
const END_EVENTS = ["end", "close", "error"];
const YES_NO_RE = /^(?:yes|ye|y|no|n)(?=[\r\n]*$)/i;
const KEY_RE = /^[\x21\x23-\x26\x28-\x5f\x61-\x7e]+$/;
const USAGE = "usage: ignis-workers key set <provider> | key status [<provider>] [--check] [--json] | key remove <provider>";
const ALLOWED_FLAGS = { set: [], status: ["check", "json"], remove: [] };

const CHECK_OF_PLAN = { active: "ok", refused: "refused", unknown: "unavailable" };
const CHECK_TEXT = {
  ok: "the key works",
  refused: "the provider refused the key",
  no_balance: "the key is valid, but the account has no balance",
  no_plan: "the key is valid, but the account has no plan for this use",
  unavailable: "the key could not be checked (no network, or the provider does not answer)",
};

function parseKeyCommand(positional, flags, entryOf) {
  const [cmd, id, ...extra] = positional;
  if (!Object.hasOwn(ALLOWED_FLAGS, cmd ?? "")) throw new Error(USAGE);
  if (extra.length > 0 || Object.keys(flags).some((name) => !ALLOWED_FLAGS[cmd].includes(name))) {
    throw new Error(
      `unexpected argument, not repeated here; a key is never an argument, and one that was typed there can be in the history of the shell. ${USAGE}`,
    );
  }
  if (id === undefined) {
    if (cmd === "status") return { cmd, entries: READY_PROVIDER_IDS.map((ready) => entryOf(ready)) };
    throw new Error(`missing provider for key ${cmd} (known providers: ${PROVIDER_IDS.join(", ")})`);
  }
  if (id === CLAUDE_CODE.id) {
    throw new Error("Claude Code needs no key. It uses your Claude plan: run `claude` in a terminal and sign in.");
  }
  if (!PROVIDER_IDS.includes(id)) {
    throw new Error(`unknown provider for key ${cmd} (known providers: ${PROVIDER_IDS.join(", ")})`);
  }
  const entry = entryOf(id);
  if (!entry.ready) throw new Error(`${entry.label} is not ready to be used by workers yet`);
  return { cmd, entries: [entry] };
}

function attempt(action) {
  try {
    action();
    return true;
  } catch {
    return false;
  }
}

function readLine({ stdin, stdout }, prompt, visible = null) {
  return new Promise((resolve) => {
    const decoder = new StringDecoder("utf8");
    const wasRaw = Boolean(stdin.isRaw);
    let typed = "";
    let shown = "";
    let settle = null;
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      clearTimeout(settle);
      stdin.off("data", onData);
      for (const event of END_EVENTS) stdin.off(event, onEnd);
      attempt(() => stdin.pause());
      attempt(() => stdin.setRawMode(wasRaw));
      attempt(() => stdout.write("\n"));
      resolve(value);
    };
    const onEnd = () => finish(null);
    const show = () => {
      const next = visible?.exec(typed)?.[0] ?? "";
      const change = next.startsWith(shown) ? next.slice(shown.length) : "\b \b".repeat(shown.length) + next;
      shown = next;
      if (change) stdout.write(change);
    };
    const onData = (chunk) => {
      clearTimeout(settle);
      for (const char of decoder.write(chunk)) {
        if (char === "\x03" || char === "\x04") {
          finish(null);
          return;
        }
        if (char === "\x7f" || char === "\b") typed = [...typed].slice(0, -1).join("");
        else typed = (typed + char).replace(PASTE_MARK_RE, "");
      }
      if (!attempt(show)) finish(null);
      else if (/[\r\n]$/.test(typed)) settle = setTimeout(() => finish(typed.trim()), PASTE_SETTLE_MS);
    };
    const ready = attempt(() => {
      for (const event of END_EVENTS) stdin.on(event, onEnd);
      stdin.on("data", onData);
      stdin.setRawMode(true);
      if (done) return;
      stdout.write(prompt);
      stdin.resume();
    });
    if (!ready || stdin.destroyed) finish(null);
  });
}

async function listedModels(entry, key, env) {
  try {
    const { models, source } = await listProviderModels(entry.id, { apiKey: key, env, entryOf: () => entry });
    return source === "live" ? models : null;
  } catch {
    return null;
  }
}

async function checkProviderKey(entry, key, baseUrl, env) {
  const sessionId = crypto.randomUUID();
  if (entry.planCheck) {
    const state = entry.planCheck.read(await readPlanUsage({ entry, baseUrl, apiKey: key, sessionId }));
    if (state !== "none") return CHECK_OF_PLAN[state];
  }
  const request = entry.keyCheck({ models: await listedModels(entry, key, env) });
  if (!request) return "unavailable";
  const { method, path, body } = request;
  let status;
  let json;
  try {
    const resp = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        ...entry.headers({ sessionId }),
        ...(body ? { "Content-Type": "application/json" } : {}),
        ...entry.authHeaders(key),
      },
      body: body ? JSON.stringify(body) : undefined,
      redirect: "error",
      signal: AbortSignal.timeout(KEY_CHECK_TIMEOUT_MS),
    });
    status = resp.status;
    json = await resp.json().catch(() => null);
  } catch {
    return "unavailable";
  }
  return entry.readKeyCheck({ status, json });
}

function requireKey(key) {
  if (typeof key !== "string" || !key) throw new Error("no key was given; nothing was changed");
  if (!KEY_RE.test(key)) {
    throw new Error("the key has a space, a quote, a line break or another character that no key has; it was not saved");
  }
}

function workersNote(dataDir, turnOn) {
  try {
    return loadOnboardingState(dataDir).workers.enabled ? [] : [`The workers are off. ${turnOn}`];
  } catch (err) {
    return [`The worker settings could not be read: ${err.message}`];
  }
}

export function providerKeyStates({ entries = READY_PROVIDER_IDS.map((id) => providerOf(id)), home, env }) {
  return entries.map(({ id, label, keyName }) => {
    const source = resolveProviderKey(id, null, env) ? "environment" : "file";
    return { id, label, keyName, key: resolveProviderKey(id, home, env) ? source : "none" };
  });
}

async function checkAndSave({ entry, key, home, env, unchecked }) {
  requireKey(key);
  const baseUrl = providerBaseUrl(entry, env);
  const check = unchecked ? "skipped" : await checkProviderKey(entry, key, baseUrl, env);
  if (check === "refused") {
    const message = `${entry.label} refused the key; it was not saved and nothing was changed`;
    return { saved: false, check, message, warnings: [] };
  }
  if (check === "unavailable") {
    return { saved: false, check, message: `${entry.label}: ${CHECK_TEXT.unavailable}.`, warnings: [] };
  }

  writeDotenvSecrets(home, new Map([[entry.keyName, key]]));
  const warnings = [];
  if (check === "no_balance" || check === "no_plan") warnings.push(`Warning: ${CHECK_TEXT[check]}.`);
  if (resolveProviderKey(entry.id, null, env)) {
    warnings.push(`Warning: ${entry.keyName} is also set in the environment, and the environment wins over the saved key.`);
  }
  return { saved: true, check, message: `The ${entry.label} key was saved.`, warnings };
}

export async function saveProviderKey({ entry, key, home, dataDir, env, unchecked = false }) {
  const result = await checkAndSave({ entry, key, home, env, unchecked });
  if (result.saved) result.warnings.push(...workersNote(dataDir, "They start when you turn them on and save."));
  return result;
}

export function removeProviderKey({ entry, home, env }) {
  const removed = removeDotenvSecret(home, entry.keyName);
  return {
    removed,
    message: removed ? `The saved ${entry.label} key was removed.` : `There was no ${entry.label} key saved.`,
    warnings: resolveProviderKey(entry.id, null, env)
      ? [`Warning: ${entry.keyName} is still set in the environment, and the workers use it.`]
      : [],
  };
}

async function setKey({ entry, home, dataDir, terminal, env, say }) {
  if (!terminal.stdin.isTTY || !terminal.stdout.isTTY) {
    throw new Error(
      `key set asks for the key; never paste a key in a chat. Run it in a terminal of your own: ${workersCommand(`key set ${entry.id}`)}`,
    );
  }
  providerBaseUrl(entry, env);
  const key = await readLine(terminal, `${entry.label} key (it is not shown while you type; Ctrl+C leaves): `);
  requireKey(key);

  say(`Checking the key with ${entry.label}...`);
  let result = await checkAndSave({ entry, key, home, env, unchecked: false });
  if (result.check === "refused") throw new Error(result.message);
  if (result.check === "unavailable") {
    const answer = await readLine(terminal, `${result.message} Save without checking? [y/N] `, YES_NO_RE);
    if (!/^y(es)?$/i.test(answer ?? "")) throw new Error("the key was not saved; nothing was changed");
    result = await checkAndSave({ entry, key, home, env, unchecked: true });
  }

  const note = workersNote(dataDir, "To turn them on, run /ignis-onboarding in Antigravity.");
  for (const line of [result.message, ...result.warnings, ...note]) say(line);
}

async function showKeys({ entries, home, env, flags, say }) {
  const providers = await Promise.all(
    providerKeyStates({ entries, home, env }).map(async ({ key: source, ...provider }, i) => {
      const status = source === "none" ? "not set" : `set (${source})`;
      if (!flags.check) return { ...provider, status };
      const key = resolveProviderKey(provider.id, home, env);
      const check = key ? await checkProviderKey(entries[i], key, providerBaseUrl(entries[i], env), env) : null;
      return { ...provider, status, check };
    }),
  );
  if (flags.json) {
    say(JSON.stringify({ providers }, null, 2));
    return;
  }
  for (const { id, label, status, check } of providers) {
    say(`${label} (${id}): ${status}${check ? `; ${CHECK_TEXT[check]}` : ""}`);
  }
}

function removeKey({ entry, home, env, say }) {
  const { message, warnings } = removeProviderKey({ entry, home, env });
  for (const line of [message, ...warnings]) say(line);
}

export async function runKeyCommand({ home, dataDir, positional, flags, terminal, env, entryOf = providerOf }) {
  const { cmd, entries } = parseKeyCommand(positional, flags, entryOf);
  const say = (line) => terminal.stdout.write(`${line}\n`);
  if (cmd === "status") return showKeys({ entries, home, env, flags, say });
  const [entry] = entries;
  return cmd === "set" ? setKey({ entry, home, dataDir, terminal, env, say }) : removeKey({ entry, home, env, say });
}
