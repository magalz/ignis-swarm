import { spawnSync } from "node:child_process";
import "./program-lookup.mjs";

export function spawnSyncWithInput(command, args, options) {
  return spawnSync(command, args, options);
}
