#!/usr/bin/env node
import path from "node:path";
import { fileURLToPath } from "node:url";
import { postToDaemon } from "./broker/bridge.mjs";
import { brokerDataDir, brokerHome } from "./broker/config.mjs";
import { ensureDaemon } from "./broker/lifecycle.mjs";
import { isMainModule } from "./lib/common.mjs";
import { nestedReposNote, printableName } from "./lib/git-changes.mjs";
import {
  DEEPSEEK_MODELS,
  VALID_DIFF_MODES,
  resolveDeepSeekApiKey,
  validateModelId,
  validatePermissionAndIsolation,
  validateWorkerEffort,
  validateWorkerId,
  validateWorkerProvider,
} from "./workers/constants.mjs";
import { DeepSeekGateway, normalizeUpstreamBaseUrl } from "./workers/deepseek-gateway.mjs";
import { runKeyCommand } from "./workers/provider-keys.mjs";
import { modelLines, readProviderModels } from "./workers/provider-models.mjs";

const BROKER_ENTRY_SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "ignis-broker.mjs");

const MAX_NAMED_SUBMODULES = 20;

const LIMIT_NAMES = new Map([
  ["five_hour", "5-hour limit"],
  ["seven_day", "weekly limit"],
]);

const BOOLEAN_FLAGS = new Set([
  "json",
  "check",
  "dry-run",
  "diff",
  "no-sandbox",
  "wait",
  "remove-worktree",
  "help",
]);

export function parseFlags(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq !== -1) {
        const key = arg.slice(2, eq);
        const val = arg.slice(eq + 1);
        flags[key] = BOOLEAN_FLAGS.has(key) ? val !== "false" && val !== "0" : val;
        continue;
      }
      const key = arg.slice(2);
      if (BOOLEAN_FLAGS.has(key)) {
        flags[key] = true;
        continue;
      }
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        flags[key] = next;
        i += 1;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

function requireStringFlag(flags, name) {
  const value = flags[name];
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`missing required flag: --${name}`);
  }
  return value;
}

function parsePort(raw) {
  if (raw === undefined) return 0;
  if (typeof raw !== "string" || !/^\d+$/.test(raw.trim())) {
    throw new Error(`Invalid port: ${String(raw)}`);
  }
  const port = Number(raw.trim());
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid port: ${String(raw)}`);
  }
  return port;
}

function listModels() {
  return Object.values(DEEPSEEK_MODELS).map((spec) => ({
    id: spec.id,
    contextWindow: spec.contextWindow,
    maxOutputTokens: spec.maxOutputTokens,
  }));
}

function printOutput(value, asJson, humanLines) {
  if (asJson) {
    console.log(JSON.stringify(value, null, 2));
    return;
  }
  for (const line of humanLines) {
    console.log(line);
  }
}

async function postWorkerDaemon(home, dataDir, endpoint, body) {
  const resp = await postToDaemon({
    ensure: () => ensureDaemon(home, dataDir, BROKER_ENTRY_SCRIPT),
    path: endpoint,
    body,
  });
  return resp.json();
}

function costText({ billing, planLabel, usage }) {
  if (billing === "plan") return planLabel ? ` (on your ${planLabel} plan)` : " (included in your plan)";
  if (typeof usage.estimatedCostUsd !== "number") return "";
  return ` (${usage.costIncomplete ? "at least " : "~"}$${usage.estimatedCostUsd.toFixed(4)})`;
}

function planQuotaParts({ windows, extraUsage }) {
  const limits = windows.map(({ name, used }) => {
    const shown = LIMIT_NAMES.get(name) ?? name.replace(/[\W_]+/g, " ").trim();
    return `${shown} ${Math.max(0, Math.round(used * 100))}%`;
  });
  return [...(limits.length > 0 ? [`plan="${limits.join(", ")}"`] : []), ...(extraUsage ? ["extra-usage=in-use"] : [])];
}

function formatWorkerLine(worker) {
  const parts = [
    `${worker.id}`,
    `state=${worker.state ?? "unknown"}`,
    `model=${worker.model ?? "unknown"}`,
  ];
  if (worker.isolation) parts.push(`isolation=${worker.isolation}`);
  if (worker.permissionMode) parts.push(`permission=${worker.permissionMode}`);
  if (typeof worker.turns === "number") parts.push(`turns=${worker.turns}`);
  if (typeof worker.filesChanged === "number") parts.push(`files=${worker.filesChanged}`);
  if (worker.usage && typeof worker.usage.totalTokens === "number") {
    parts.push(`tokens=${worker.usage.totalTokens}${costText(worker)}`);
  }
  if (worker.planQuota) parts.push(...planQuotaParts(worker.planQuota));
  if (worker.lastError) parts.push(`error=${worker.lastError}`);
  if (worker.worktreeError) parts.push(`(worktree not removed: ${worker.worktreeError})`);
  return parts.join(" ");
}

async function cmdGateway({ home, flags, asJson }) {
  const apiKey = resolveDeepSeekApiKey(home, process.env);
  if (!apiKey) {
    throw new Error("DEEPSEEK_API_KEY not configured in environment or ~/.ignis-broker/.env");
  }

  const port = parsePort(flags.port);
  const upstreamBaseUrl = normalizeUpstreamBaseUrl(
    flags.upstream !== undefined ? requireStringFlag(flags, "upstream") : process.env.DEEPSEEK_BASE_URL
  );
  const models = listModels();

  if (flags["dry-run"]) {
    const payload = {
      dryRun: true,
      host: "127.0.0.1",
      port,
      upstreamBaseUrl,
      deepseekKeySet: true,
      models,
    };
    const lines = [
      `DeepSeek gateway dry-run: host=127.0.0.1 port=${port} upstream=${upstreamBaseUrl}`,
      "deepseekKeySet: true",
      `models: ${models.map((m) => m.id).join(", ")}`,
    ];
    printOutput(payload, asJson, lines);
    return;
  }

  const gateway = new DeepSeekGateway({ apiKey, upstreamBaseUrl, port });
  const started = await gateway.start();

  const envExports = {
    AGY_LLM_GATEWAY_URL: started.url,
    AGY_LLM_GATEWAY_API_KEY: started.token,
    AGY_LLM_GATEWAY_WIRE_PROTOCOL: "openai",
  };

  if (asJson) {
    console.log(
      JSON.stringify({
        running: true,
        url: started.url,
        port: started.port,
        upstreamBaseUrl,
        deepseekKeySet: true,
        env: envExports,
        models: models.map((m) => m.id),
      })
    );
  } else {
    console.log(`DeepSeek gateway listening on ${started.url} (upstream: ${upstreamBaseUrl})`);
    console.log(`export AGY_LLM_GATEWAY_URL="${envExports.AGY_LLM_GATEWAY_URL}"`);
    console.log(`export AGY_LLM_GATEWAY_API_KEY="${envExports.AGY_LLM_GATEWAY_API_KEY}"`);
    console.log(`export AGY_LLM_GATEWAY_WIRE_PROTOCOL="${envExports.AGY_LLM_GATEWAY_WIRE_PROTOCOL}"`);
  }

  await new Promise((resolve) => {
    let closing = false;
    const shutdown = () => {
      if (closing) return;
      closing = true;
      process.off("SIGINT", shutdown);
      process.off("SIGTERM", shutdown);
      void gateway.close().finally(resolve);
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
  });
}

async function cmdStatus({ home, dataDir, flags, asJson }) {
  const body = {};
  if (flags.id !== undefined) {
    body.id = validateWorkerId(requireStringFlag(flags, "id"));
  }
  if (flags.diff) {
    body.includeDiff = true;
  }
  const res = await postWorkerDaemon(home, dataDir, "/v1/workers/status", body);
  const lines = [];
  if (Array.isArray(res.workers)) {
    if (res.workers.length === 0) {
      lines.push("No active workers.");
    } else {
      for (const worker of res.workers) {
        lines.push(formatWorkerLine(worker));
      }
    }
  } else if (res.worker) {
    lines.push(formatWorkerLine(res.worker));
  } else if (res.id) {
    lines.push(formatWorkerLine(res));
  } else {
    lines.push("No active workers.");
  }
  if (res.diff?.stat) lines.push(res.diff.stat);
  lines.push(...leftOutLines(res.diff ?? {}));
  if (res.diff?.patch) lines.push(res.diff.patch);
  printOutput(res, asJson, lines);
}

async function cmdSpawn({ home, dataDir, flags, cwd, asJson }) {
  const id = validateWorkerId(requireStringFlag(flags, "id"));
  const task = requireStringFlag(flags, "task");
  const provider =
    flags.provider !== undefined ? validateWorkerProvider(requireStringFlag(flags, "provider")) : undefined;
  const model = flags.model !== undefined ? validateModelId(requireStringFlag(flags, "model")) : undefined;
  const effort =
    flags.effort !== undefined ? validateWorkerEffort(requireStringFlag(flags, "effort")) : undefined;
  const isolation = flags.isolation !== undefined ? requireStringFlag(flags, "isolation") : "worktree";
  const permissionMode =
    flags["permission-mode"] !== undefined ? requireStringFlag(flags, "permission-mode") : "accept-edits";
  validatePermissionAndIsolation(permissionMode, isolation);
  const targetCwd = path.resolve(flags.cwd !== undefined ? requireStringFlag(flags, "cwd") : cwd);
  const sandbox = flags["no-sandbox"] !== undefined ? !flags["no-sandbox"] : undefined;
  const wait = Boolean(flags.wait);

  const res = await postWorkerDaemon(home, dataDir, "/v1/workers/spawn", {
    id,
    task,
    provider,
    model,
    effort,
    cwd: targetCwd,
    isolation,
    permissionMode,
    sandbox,
    wait,
  });
  printOutput(res, asJson, [`spawned ${formatWorkerLine(res.worker ?? res)}`]);
}

async function cmdSend({ home, dataDir, flags, asJson }) {
  const id = validateWorkerId(requireStringFlag(flags, "id"));
  const message = requireStringFlag(flags, "message");
  const wait = Boolean(flags.wait);

  const res = await postWorkerDaemon(home, dataDir, "/v1/workers/send", {
    id,
    message,
    wait,
  });
  printOutput(res, asJson, [`sent to ${id}: state=${res.state ?? "unknown"}`]);
}

async function cmdCancel({ home, dataDir, flags, asJson }) {
  const id = validateWorkerId(requireStringFlag(flags, "id"));
  const res = await postWorkerDaemon(home, dataDir, "/v1/workers/cancel", { id });
  printOutput(res, asJson, [`cancelled ${id}: state=${res.state ?? "unknown"}`]);
}

function leftOutLines({ submodulesNotApplied = [], nestedRepos = [] }) {
  const lines = [];
  if (submodulesNotApplied.length > 0) {
    const named = submodulesNotApplied.slice(0, MAX_NAMED_SUBMODULES).map(printableName);
    const more = submodulesNotApplied.length - named.length;
    lines.push(`Not applied, because an apply never changes a submodule: ${named.join(", ")}${more > 0 ? ` and ${more} more` : ""}.`);
  }
  if (nestedRepos.length > 0) lines.push(nestedReposNote(nestedRepos));
  return lines;
}

async function cmdDiff({ home, dataDir, flags, asJson }) {
  const id = validateWorkerId(requireStringFlag(flags, "id"));
  const mode = flags.mode !== undefined ? requireStringFlag(flags, "mode") : "diff";
  if (!VALID_DIFF_MODES.has(mode)) {
    throw new Error(`Invalid diff mode: ${mode}`);
  }
  const res = await postWorkerDaemon(home, dataDir, "/v1/workers/diff", { id, mode });
  if (res.ok === false) {
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.error(`diff ${id} (${mode}): conflicts`);
      if (res.error) console.error(res.error);
    }
    process.exitCode = 1;
    return;
  }
  const lines = [];
  if (res.stat) lines.push(res.stat);
  const patch = mode === "diff" ? res.patch : "";
  if (lines.length === 0 && !patch) {
    const status = mode === "apply" ? "applied" : mode === "check" ? "clean" : "ok";
    lines.push(`diff ${id} (${mode}): ${status}`);
  }
  lines.push(...leftOutLines(res));
  if (patch) lines.push(patch);
  printOutput(res, asJson, lines);
}

async function cmdStop({ home, dataDir, flags, asJson }) {
  const id = validateWorkerId(requireStringFlag(flags, "id"));
  const removeWorktree = Boolean(flags["remove-worktree"]);
  const res = await postWorkerDaemon(home, dataDir, "/v1/workers/stop", {
    id,
    removeWorktree,
  });
  const wt = res.worktreeRemoved
    ? " (worktree removed)"
    : res.worktreeError
      ? ` (worktree not removed: ${res.worktreeError})`
      : "";
  printOutput(res, asJson, [`stopped ${id}${wt}`]);
}

function cmdKey({ home, dataDir, positional, flags }) {
  return runKeyCommand({ home, dataDir, positional, flags, terminal: process, env: process.env });
}

async function cmdModels({ home, flags, asJson }) {
  const provider = flags.provider !== undefined ? requireStringFlag(flags, "provider") : undefined;
  const providers = await readProviderModels({ home, env: process.env, provider });
  const planIdOf = (model) => (model.plan ? { ...model, plan: model.plan.id } : model);
  const shown = providers.map((entry) => ({ ...entry, models: entry.models.map(planIdOf) }));
  printOutput({ providers: shown }, asJson, modelLines(providers));
  if (providers.every(({ models }) => models.length === 0)) process.exitCode = 1;
}

const COMMANDS = {
  gateway: cmdGateway,
  status: cmdStatus,
  spawn: cmdSpawn,
  send: cmdSend,
  cancel: cmdCancel,
  diff: cmdDiff,
  stop: cmdStop,
  key: cmdKey,
  models: cmdModels,
};

const USAGE_TEXT = [
  "ignis-workers — worker pool CLI and standalone DeepSeek gateway",
  "Commands:",
  "  gateway [--port 0] [--dry-run] [--json]",
  "  status  [--id <id>] [--diff] [--json]",
  "  spawn   --id <id> --task <text> [--provider <provider>] [--model <model>] [--effort <level>] [--cwd <dir>] [--isolation worktree|shared] [--permission-mode accept-edits|sandbox|full] [--no-sandbox] [--wait] [--json]",
  "          --provider claude-code runs Claude Code on your Claude plan: only accept-edits in a worktree, no sandbox and no terminal, so run the checks yourself",
  "  send    --id <id> --message <text> [--wait] [--json]",
  "  cancel  --id <id> [--json]   (fails when no turn is running)",
  "  diff    --id <id> [--mode diff|check|apply] [--json]",
  "  stop    --id <id> [--remove-worktree] [--json]",
  "  key     set <provider>   (asks for the key; only in a terminal of your own)",
  "  key     status [<provider>] [--check] [--json]",
  "  key     remove <provider>",
  "  models  [--provider <provider>] [--json]   (the models of every provider with a key, and of Claude Code)",
].join("\n");

export async function runCli(argv = process.argv.slice(2)) {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === "--help" || cmd === "-h") {
    console.log(USAGE_TEXT);
    return;
  }

  const { positional, flags } = parseFlags(rest);
  if (flags.help) {
    console.log(USAGE_TEXT);
    return;
  }

  const handler = Object.hasOwn(COMMANDS, cmd) ? COMMANDS[cmd] : undefined;
  if (!handler) {
    throw new Error(`unknown command: ${cmd}`);
  }

  const home = brokerHome();
  const dataDir = brokerDataDir(home);
  const cwd = typeof flags.cwd === "string" ? flags.cwd : process.cwd();
  const asJson = Boolean(flags.json);

  await handler({ home, dataDir, flags, positional, cwd, asJson });
}

if (isMainModule(import.meta.url)) {
  runCli(process.argv.slice(2)).catch((err) => {
    console.error(`error: ${err?.message || String(err)}`);
    process.exitCode = 1;
  });
}
