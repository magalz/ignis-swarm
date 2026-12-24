import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import "./program-lookup.mjs";

function openInput(input) {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "ignis-input-"));
  try {
    const file = path.join(scratch, "input");
    fs.writeFileSync(file, input, { mode: 0o600 });
    return fs.openSync(file, "r");
  } finally {
    try {
      fs.rmSync(scratch, { recursive: true, force: true });
    } catch {}
  }
}

export function spawnSyncWithInput(command, args, { input, ...options }, platform = process.platform) {
  if (platform !== "darwin" || !input?.length) return spawnSync(command, args, { ...options, input });
  let fd;
  try {
    fd = openInput(input);
  } catch (error) {
    return { error, status: null, signal: null, stdout: "", stderr: "" };
  }
  try {
    return spawnSync(command, args, { ...options, stdio: [fd, "pipe", "pipe"] });
  } finally {
    fs.closeSync(fd);
  }
}
