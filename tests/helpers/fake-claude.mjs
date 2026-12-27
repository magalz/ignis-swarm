import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const DEFAULT_ACCOUNT = {
  email: "fake@example.invalid",
  organization: "Fake Organization",
  subscriptionType: "Fake Plan",
  apiProvider: "firstParty",
};

const DEFAULT_MODELS = [
  {
    value: "default",
    resolvedModel: "model-default",
    displayName: "Default (recommended)",
    description: "Primary model",
    supportsEffort: true,
    supportedEffortLevels: ["low", "medium", "high"],
  },
  {
    value: "fast",
    resolvedModel: "model-fast",
    displayName: "Fast",
    description: "Fast model",
    supportsEffort: true,
    supportedEffortLevels: ["low", "high"],
  },
  {
    value: "deep",
    resolvedModel: "model-deep",
    displayName: "Deep",
    description: "Deep model",
    supportsEffort: true,
    supportedEffortLevels: ["high", "max"],
  },
];

const CONFIG_NAME = ".fake-claude.json";
const RECORD_NAME = ".fake-claude-record.json";

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function configLocation() {
  const inCwd = path.join(process.cwd(), CONFIG_NAME);
  if (fs.existsSync(inCwd)) return inCwd;
  const besideScript = path.join(path.dirname(fileURLToPath(import.meta.url)), CONFIG_NAME);
  if (fs.existsSync(besideScript)) return besideScript;
  return null;
}

const configFile = configLocation();
const configDir = configFile ? path.dirname(configFile) : process.cwd();
const cfg = (configFile && readJson(configFile)) || {};
const recordFile = path.join(configDir, RECORD_NAME);

const record = {
  pid: process.pid,
  args: process.argv.slice(2),
  envNames: Object.keys(process.env).sort(),
  stdin: [],
};

/** Replaces the record as a whole; Windows refuses that for a moment while a test reads the old one. */
function saveRecord() {
  const temp = `${recordFile}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(record));
  for (let attempt = 0; ; attempt += 1) {
    try {
      fs.renameSync(temp, recordFile);
      return;
    } catch (err) {
      if (attempt >= 50 || !["EPERM", "EACCES", "EBUSY"].includes(err.code)) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
}

function writeLine(line) {
  const text = typeof line === "string" ? line : JSON.stringify(line);
  process.stdout.write(`${text}\n`);
}

function replay(lines) {
  for (const entry of Array.isArray(lines) ? lines : []) writeLine(entry);
}

function stopWith(exitSpec) {
  if (!exitSpec) return;
  if (exitSpec.stderr) fs.writeSync(2, `${exitSpec.stderr}\n`);
  if (exitSpec.childHoldsOutput) {
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)", configDir], {
      cwd: os.tmpdir(),
      detached: true,
      windowsHide: true,
      stdio: ["ignore", "inherit", "inherit"],
    });
    record.childPid = child.pid;
    saveRecord();
  }
  process.exit(Number(exitSpec.code) || 1);
}

function descriptorFor(index) {
  if (Array.isArray(cfg.turns) && cfg.turns.length > 0) {
    return cfg.turns[Math.min(index, cfg.turns.length - 1)] || {};
  }
  return { lines: Array.isArray(cfg.lines) ? cfg.lines : [] };
}

saveRecord();

if (cfg.exitAtStart) {
  stopWith(cfg.exitAtStart);
}

function handshakeResponse(requestId) {
  return {
    type: "control_response",
    response: {
      subtype: "success",
      request_id: requestId,
      response: {
        models: Array.isArray(cfg.models) ? cfg.models : DEFAULT_MODELS,
        account: Object.prototype.hasOwnProperty.call(cfg, "account") ? cfg.account : DEFAULT_ACCOUNT,
        claude_code_version: typeof cfg.version === "string" ? cfg.version : "2.1.358",
        current_permission_mode:
          typeof cfg.permissionMode === "string" ? cfg.permissionMode : "acceptEdits",
      },
    },
  };
}

if (cfg.ignoresClosedStdin) setTimeout(() => {}, 30_000);

let turnIndex = 0;
let waitingTurn = null;

const rl = readline.createInterface({ input: process.stdin });

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  record.stdin.push(trimmed);
  saveRecord();
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (!msg || typeof msg !== "object") return;

  if (msg.type === "control_request" && msg.request?.subtype === "initialize") {
    if (cfg.hangInitialize) return;
    writeLine(handshakeResponse(msg.request_id));
    return;
  }

  if (msg.type === "control_request" && msg.request?.subtype === "interrupt") {
    writeLine({
      type: "control_response",
      response: { subtype: "success", request_id: msg.request_id, response: { still_queued: [] } },
    });
    const waiting = waitingTurn;
    waitingTurn = null;
    if (waiting) {
      replay(waiting.afterInterrupt);
      stopWith(waiting.exitAfterInterrupt);
    }
    return;
  }

  if (msg.type === "user") {
    const descriptor = descriptorFor(turnIndex++);
    replay(descriptor.lines);
    waitingTurn = descriptor.waitForInterrupt ? descriptor : null;
    stopWith(descriptor.exit);
  }
});
