import { provider as anthropic } from "./anthropic.mjs";
import { provider as commandcode } from "./commandcode.mjs";
import { provider as deepseek } from "./deepseek.mjs";
import { provider as opencode } from "./opencode.mjs";
import { provider as openrouter } from "./openrouter.mjs";

export const MODEL_ID_RE = /^[~A-Za-z0-9][A-Za-z0-9._:/@+~-]{0,127}$/;
export const EFFORT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;

function refuseChange() {
  throw new TypeError("The provider registry cannot be changed");
}

function registryOf(entries) {
  return Object.freeze(
    Object.assign(new Map(entries.map((entry) => [entry.id, entry])), {
      set: refuseChange,
      delete: refuseChange,
      clear: refuseChange,
    }),
  );
}

function readyIdsOf(entries) {
  return Object.freeze(entries.filter((entry) => entry.ready).map((entry) => entry.id));
}

function entryOf(registry, id) {
  const entry = registry.get(id);
  if (!entry) {
    throw new Error(`Unknown provider: ${String(id)} (known providers: ${[...registry.keys()].join(", ")})`);
  }
  return entry;
}

const ENTRIES = [deepseek, openrouter, opencode, commandcode, anthropic];

export const PROVIDERS = registryOf(ENTRIES);
export const PROVIDER_IDS = Object.freeze(ENTRIES.map((entry) => entry.id));
export const READY_PROVIDER_IDS = readyIdsOf(ENTRIES);
export const PROVIDER_KEY_NAMES = Object.freeze(ENTRIES.map((entry) => entry.keyName));

export const CLAUDE_CODE = Object.freeze({
  id: "claude-code",
  label: "Claude Code (your plan)",
  ready: true,
  usesPlan: true,
});

const WORKER_ENTRIES = [...ENTRIES, CLAUDE_CODE];

export const WORKER_PROVIDERS = registryOf(WORKER_ENTRIES);
export const WORKER_PROVIDER_IDS = readyIdsOf(WORKER_ENTRIES);

export function providerOf(id) {
  return entryOf(PROVIDERS, id);
}

export function workerProviderOf(id) {
  return entryOf(WORKER_PROVIDERS, id);
}
