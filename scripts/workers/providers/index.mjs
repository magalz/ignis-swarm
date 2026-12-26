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

const ENTRIES = [deepseek, openrouter, opencode, commandcode, anthropic];

export const PROVIDERS = Object.freeze(
  Object.assign(new Map(ENTRIES.map((entry) => [entry.id, entry])), {
    set: refuseChange,
    delete: refuseChange,
    clear: refuseChange,
  }),
);
export const PROVIDER_IDS = Object.freeze(ENTRIES.map((entry) => entry.id));
export const READY_PROVIDER_IDS = Object.freeze(ENTRIES.filter((entry) => entry.ready).map((entry) => entry.id));
export const PROVIDER_KEY_NAMES = Object.freeze(ENTRIES.map((entry) => entry.keyName));

export function providerOf(id) {
  const entry = PROVIDERS.get(id);
  if (!entry) {
    throw new Error(`Unknown provider: ${String(id)} (known providers: ${PROVIDER_IDS.join(", ")})`);
  }
  return entry;
}

export const CLAUDE_CODE = Object.freeze({});
export const WORKER_PROVIDERS = PROVIDERS;
export const WORKER_PROVIDER_IDS = READY_PROVIDER_IDS;
export const workerProviderOf = providerOf;
