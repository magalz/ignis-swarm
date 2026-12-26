import fs from "node:fs";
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

function saveRecord() {
  fs.writeFileSync(recordFile, JSON.stringify(record));
}

function writeLine(line) {
  const text = typeof line === "string" ? line : JSON.stringify(line);
  process.stdout.write(`${text}\n`);
}

saveRecord();

if (cfg.exitAtStart) {
  if (cfg.exitAtStart.stderr) process.stderr.write(`${cfg.exitAtStart.stderr}\n`);
  process.exit(Number(cfg.exitAtStart.code) || 1);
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
    return;
  }

  if (msg.type === "user") {
    for (const entry of Array.isArray(cfg.lines) ? cfg.lines : []) writeLine(entry);
  }
});
