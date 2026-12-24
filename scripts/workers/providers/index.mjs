import { provider as commandcode } from "./commandcode.mjs";
import { provider as deepseek } from "./deepseek.mjs";
import { provider as opencode } from "./opencode.mjs";
import { provider as openrouter } from "./openrouter.mjs";

function refuseChange() {
  throw new TypeError("The provider registry cannot be changed");
}

const ENTRIES = [deepseek, openrouter, opencode, commandcode];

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
