import fs from "node:fs";
import path from "node:path";
import { BrokerError } from "../broker/adapters.mjs";
import { gitToplevel } from "../lib/git-changes.mjs";
import {
  VALID_DIFF_MODES,
  VALID_ISOLATION_MODES,
  VALID_PERMISSION_MODES,
  VALID_UI_ACTIONS,
  VALID_WORKER_MODELS,
  WORKERS_UI_URI,
  validatePermissionAndIsolation,
  validateWorkerId,
  validateWorkerModel,
} from "./constants.mjs";

function badInput(message) {
  return new BrokerError("protocol", message);
}

function asObject(value) {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) {
    throw badInput("request arguments must be an object");
  }
  return value;
}

function runValidator(fn) {
  try {
    return fn();
  } catch (err) {
    if (err instanceof BrokerError) throw err;
    throw badInput(err instanceof Error ? err.message : String(err));
  }
}

function optionalBoolean(obj, key, defaultValue) {
  if (obj[key] === undefined) return defaultValue;
  if (typeof obj[key] !== "boolean") {
    throw badInput(`parameter "${key}" must be a boolean`);
  }
  return obj[key];
}

function requireNonEmptyString(obj, key) {
  const val = obj[key];
  if (typeof val !== "string" || !val.trim()) {
    throw badInput(`parameter "${key}" must be a non-empty string`);
  }
  return val;
}

export function validateSpawnInput(rawArgs) {
  const args = asObject(rawArgs);
  const id = runValidator(() => validateWorkerId(args.id));
  const task = requireNonEmptyString(args, "task");
  const model =
    args.model === undefined ? "deepseek-chat" : runValidator(() => validateWorkerModel(args.model));
  const isolation = args.isolation === undefined ? "worktree" : args.isolation;
  const permissionMode = args.permissionMode === undefined ? "accept-edits" : args.permissionMode;
  runValidator(() => validatePermissionAndIsolation(permissionMode, isolation));

  const sandbox = optionalBoolean(args, "sandbox", true);
  const wait = optionalBoolean(args, "wait", false);

  let targetCwd;
  if (args.cwd === undefined) {
    targetCwd = path.resolve(process.cwd());
  } else {
    const rawCwd = requireNonEmptyString(args, "cwd");
    targetCwd = path.resolve(rawCwd);
  }

  let stat;
  try {
    stat = fs.statSync(targetCwd);
  } catch {
    throw badInput(`cwd must be an existing directory: ${targetCwd}`);
  }
  if (!stat.isDirectory()) {
    throw badInput(`cwd must be an existing directory: ${targetCwd}`);
  }

  if (isolation === "worktree") {
    const top = gitToplevel(targetCwd);
    if (top.notGit || top.error || !top.root) {
      throw badInput(`cwd must resolve to a git repository for worktree isolation: ${targetCwd}`);
    }
  }

  return {
    id,
    task,
    model,
    cwd: targetCwd,
    isolation,
    permissionMode,
    sandbox,
    wait,
  };
}

export function validateSendInput(rawArgs) {
  const args = asObject(rawArgs);
  const id = runValidator(() => validateWorkerId(args.id));
  const message = requireNonEmptyString(args, "message");
  const wait = optionalBoolean(args, "wait", false);
  return { id, message, wait };
}

export function validateCancelInput(rawArgs) {
  const args = asObject(rawArgs);
  const id = runValidator(() => validateWorkerId(args.id));
  return { id };
}

export function validateStatusInput(rawArgs) {
  const args = asObject(rawArgs);
  const id =
    args.id === undefined || args.id === null ? null : runValidator(() => validateWorkerId(args.id));
  const includeDiff = optionalBoolean(args, "includeDiff", false);
  const includeEvents = optionalBoolean(args, "includeEvents", true);
  return { id, includeDiff, includeEvents };
}

export function validateDiffInput(rawArgs) {
  const args = asObject(rawArgs);
  const id = runValidator(() => validateWorkerId(args.id));
  const mode = args.mode === undefined ? "diff" : args.mode;
  if (typeof mode !== "string" || !VALID_DIFF_MODES.has(mode)) {
    throw badInput(`Invalid diff mode: ${String(mode)}`);
  }
  return { id, mode };
}

export function validateStopInput(rawArgs) {
  const args = asObject(rawArgs);
  const id = runValidator(() => validateWorkerId(args.id));
  const removeWorktree = optionalBoolean(args, "removeWorktree", false);
  return { id, removeWorktree };
}

export function validateUiSnapshotInput(rawArgs) {
  const args = asObject(rawArgs);
  const selectedId =
    args.selectedId === undefined || args.selectedId === null
      ? null
      : runValidator(() => validateWorkerId(args.selectedId));
  return { selectedId };
}

export function validateUiActionInput(rawArgs) {
  const args = asObject(rawArgs);
  const action = args.action;
  if (typeof action !== "string" || !VALID_UI_ACTIONS.has(action)) {
    throw badInput(`Invalid UI action: ${String(action)}`);
  }
  const id = runValidator(() => validateWorkerId(args.id));
  const removeWorktree = optionalBoolean(args, "removeWorktree", false);
  if (action === "send") {
    const message = requireNonEmptyString(args, "message");
    return { action, id, message, removeWorktree };
  }
  return { action, id, removeWorktree };
}

export function workerToolsCatalog() {
  return [
    {
      name: "worker_board",
      description:
        "Open the Ignis Workers dashboard and return the current worker telemetry, event stream, and diff snapshot.",
      inputSchema: {
        type: "object",
        properties: {
          selectedId: {
            type: "string",
            description: "Optional worker ID to select in the snapshot.",
          },
        },
      },
      _meta: {
        ui: { resourceUri: WORKERS_UI_URI },
        "com.google.antigravity/ui": {
          entrypoints: [
            { type: "aux_pane", title: "Ignis Workers" },
            { type: "global", title: "Ignis Workers" },
          ],
        },
      },
    },
    {
      name: "worker_spawn",
      description:
        "Spawn a new DeepSeek ACP worker in an isolated git worktree or shared directory and send its initial task.",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "string", description: "Unique worker identifier." },
          task: { type: "string", description: "Initial task prompt for the worker." },
          model: {
            type: "string",
            enum: [...VALID_WORKER_MODELS],
            description: "DeepSeek model ID.",
          },
          cwd: { type: "string", description: "Workspace or repository directory path." },
          isolation: {
            type: "string",
            enum: [...VALID_ISOLATION_MODES],
            description: "Workspace isolation mode.",
          },
          permissionMode: {
            type: "string",
            enum: [...VALID_PERMISSION_MODES],
            description: "ACP permission mode.",
          },
          sandbox: { type: "boolean", description: "Enable OS sandbox for ACP worker." },
          wait: { type: "boolean", description: "Wait for the initial turn to complete." },
        },
        required: ["id", "task"],
      },
      _meta: {
        ui: { resourceUri: WORKERS_UI_URI },
      },
    },
    {
      name: "worker_send",
      description: "Send a follow-up message to a waiting DeepSeek ACP worker.",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "string", description: "Worker identifier." },
          message: { type: "string", description: "Follow-up prompt message." },
          wait: { type: "boolean", description: "Wait for the turn to complete." },
        },
        required: ["id", "message"],
      },
    },
    {
      name: "worker_cancel",
      description: "Cancel the currently running turn on an active DeepSeek ACP worker.",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "string", description: "Worker identifier." },
        },
        required: ["id"],
      },
    },
    {
      name: "worker_status",
      description:
        "Inspect status, usage, optional event history, and optional worktree diff for one or all workers.",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "string", description: "Optional worker identifier." },
          includeDiff: { type: "boolean", description: "Include worktree diff preview." },
          includeEvents: { type: "boolean", description: "Include event stream for single worker." },
        },
      },
    },
    {
      name: "worker_apply_diff",
      description: "Preview, check, or apply a worktree-isolated worker's changes to the base repository.",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "string", description: "Worker identifier." },
          mode: {
            type: "string",
            enum: [...VALID_DIFF_MODES],
            description: "Diff operation mode (diff, check, or apply).",
          },
        },
        required: ["id"],
      },
    },
    {
      name: "worker_stop",
      description: "Stop a worker's ACP process and optionally remove its git worktree.",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "string", description: "Worker identifier." },
          removeWorktree: {
            type: "boolean",
            description: "Remove the worker git worktree after stopping.",
          },
        },
        required: ["id"],
      },
    },
    {
      name: "worker_ui_snapshot",
      description: "App-only snapshot fetch for the Ignis Workers MCP App UI.",
      inputSchema: {
        type: "object",
        properties: {
          selectedId: { type: "string", description: "Optional selected worker identifier." },
        },
      },
      _meta: {
        ui: { visibility: ["app"] },
      },
    },
    {
      name: "worker_ui_action",
      description: "App-only worker control action (cancel, stop, or send) for the Ignis Workers UI.",
      inputSchema: {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: [...VALID_UI_ACTIONS],
            description: "Action to execute (cancel, stop, or send).",
          },
          id: { type: "string", description: "Worker identifier." },
          message: { type: "string", description: "Message text when action is send." },
          removeWorktree: {
            type: "boolean",
            description: "Remove worktree when action is stop.",
          },
        },
        required: ["action", "id"],
      },
      _meta: {
        ui: { visibility: ["app"] },
      },
    },
  ];
}

export const WORKER_TOOL_NAMES = new Set(workerToolsCatalog().map((tool) => tool.name));

export async function handleWorkerToolCall(workerPool, toolName, args) {
  if (toolName === "worker_board") {
    const validated = validateUiSnapshotInput(args);
    const snap = await workerPool.snapshot(validated);
    return {
      content: [{ type: "text", text: JSON.stringify(snap, null, 2) }],
      structuredContent: snap,
      isError: false,
    };
  }

  if (toolName === "worker_spawn") {
    const validated = validateSpawnInput(args);
    const out = await workerPool.spawn(validated);
    const snap = await workerPool.snapshot({ selectedId: validated.id });
    return {
      content: [{ type: "text", text: JSON.stringify(out, null, 2) }],
      structuredContent: snap,
      isError: false,
    };
  }

  if (toolName === "worker_send") {
    const validated = validateSendInput(args);
    const out = await workerPool.send(validated);
    return {
      content: [{ type: "text", text: JSON.stringify(out, null, 2) }],
      isError: false,
    };
  }

  if (toolName === "worker_cancel") {
    const validated = validateCancelInput(args);
    const out = await workerPool.cancel(validated);
    return {
      content: [{ type: "text", text: JSON.stringify(out, null, 2) }],
      isError: false,
    };
  }

  if (toolName === "worker_status") {
    const validated = validateStatusInput(args);
    const out = await workerPool.status(validated);
    return {
      content: [{ type: "text", text: JSON.stringify(out, null, 2) }],
      isError: false,
    };
  }

  if (toolName === "worker_apply_diff") {
    const validated = validateDiffInput(args);
    const out = await workerPool.diff(validated);
    return {
      content: [{ type: "text", text: JSON.stringify(out, null, 2) }],
      isError: false,
    };
  }

  if (toolName === "worker_stop") {
    const validated = validateStopInput(args);
    const out = await workerPool.stop(validated);
    return {
      content: [{ type: "text", text: JSON.stringify(out, null, 2) }],
      isError: false,
    };
  }

  if (toolName === "worker_ui_snapshot") {
    const validated = validateUiSnapshotInput(args);
    const snap = await workerPool.snapshot(validated);
    return {
      content: [{ type: "text", text: JSON.stringify(snap, null, 2) }],
      structuredContent: snap,
      isError: false,
    };
  }

  if (toolName === "worker_ui_action") {
    const validated = validateUiActionInput(args);
    if (validated.action === "cancel") {
      await workerPool.cancel({ id: validated.id });
    } else if (validated.action === "stop") {
      await workerPool.stop({ id: validated.id, removeWorktree: validated.removeWorktree });
    } else if (validated.action === "send") {
      await workerPool.send({ id: validated.id, message: validated.message, wait: false });
    }
    const snap = await workerPool.snapshot({ selectedId: validated.id });
    return {
      content: [{ type: "text", text: JSON.stringify(snap, null, 2) }],
      structuredContent: snap,
      isError: false,
    };
  }

  throw badInput(`unknown worker tool: ${String(toolName)}`);
}
