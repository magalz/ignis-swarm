import fs from "node:fs";
import path from "node:path";
import { BrokerError } from "../broker/adapters.mjs";
import { brokerDataDir } from "../broker/config.mjs";
import { gitToplevel } from "../lib/git-changes.mjs";
import {
  PANEL_USER_ID,
  VALID_DIFF_MODES,
  VALID_ISOLATION_MODES,
  VALID_PERMISSION_MODES,
  VALID_SOURCE_FILTERS,
  VALID_UI_ACTIONS,
  WORKERS_UI_URI,
  WorkerError,
  parseBoardItemId,
  validateBoardItemId,
  validateModelId,
  validatePermissionAndIsolation,
  validateSourceFilter,
  validateSwarmId,
  validateWorkerEffort,
  validateWorkerId,
  validateWorkerProvider,
} from "./constants.mjs";
import { WORKER_PROVIDER_IDS } from "./providers/index.mjs";
import { cancelReviewRun } from "./review-runs.mjs";

const MAX_WAIT_IDS = 20;
const CONVERSATION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const CONVERSATION_META_KEYS = ["antigravity.google/root_conversation_id", "antigravity.google/conversation_id"];
const PANEL_BESIDE = { type: "aux_pane", title: "Ignis Workers", tabKey: "resourceUri" };
const POSTS_DESCRIPTION =
  "Give the posts of all workers, in place of the selected detail and the board messages.";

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

function conversationOf(meta) {
  const ids = CONVERSATION_META_KEYS.map((key) => meta?.[key]);
  return ids.find((id) => typeof id === "string" && CONVERSATION_ID_RE.test(id)) ?? null;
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
  const optional = (value, validate) => (value === undefined ? undefined : runValidator(() => validate(value)));
  const provider = optional(args.provider, (value) => validateWorkerProvider(value));
  const model = optional(args.model, validateModelId);
  const effort = optional(args.effort, validateWorkerEffort);
  const isolation = args.isolation === undefined ? "worktree" : args.isolation;
  const permissionMode = args.permissionMode === undefined ? "accept-edits" : args.permissionMode;
  runValidator(() => validatePermissionAndIsolation(permissionMode, isolation));

  const sandbox = optionalBoolean(args, "sandbox", undefined);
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
    provider,
    model,
    effort,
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

export function validateWaitInput(rawArgs) {
  const { ids } = asObject(rawArgs);
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > MAX_WAIT_IDS) {
    throw badInput(`parameter "ids" must be a list of 1 to ${MAX_WAIT_IDS} worker ids`);
  }
  const valid = ids.map((id) => runValidator(() => validateWorkerId(id)));
  if (new Set(valid).size !== valid.length) {
    throw badInput('parameter "ids" names a worker more than once');
  }
  return { ids: valid };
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
      : runValidator(() => validateBoardItemId(args.selectedId));
  const swarmId =
    args.swarmId === undefined || args.swarmId === null
      ? null
      : runValidator(() => validateSwarmId(args.swarmId));
  const sourceFilter = runValidator(() => validateSourceFilter(args.sourceFilter));
  const cwd =
    args.cwd === undefined || args.cwd === null
      ? null
      : requireNonEmptyString(args, "cwd").trim();
  return { selectedId, swarmId, sourceFilter, cwd };
}

export function validateUiActionInput(rawArgs) {
  const args = asObject(rawArgs);
  const action = args.action;
  if (typeof action !== "string" || !VALID_UI_ACTIONS.has(action)) {
    throw badInput(`Invalid UI action: ${String(action)}`);
  }
  const parsed = runValidator(() => parseBoardItemId(args.id));
  const id = parsed.source === "deepseek" ? parsed.rawId : `${parsed.source}:${parsed.rawId}`;
  const removeWorktree = optionalBoolean(args, "removeWorktree", false);
  const swarmId =
    args.swarmId === undefined || args.swarmId === null
      ? null
      : runValidator(() => validateSwarmId(args.swarmId));
  const sourceFilter = runValidator(() => validateSourceFilter(args.sourceFilter));
  const cwd =
    args.cwd === undefined || args.cwd === null
      ? null
      : requireNonEmptyString(args, "cwd").trim();
  const posts = optionalBoolean(args, "posts", false);

  if (parsed.source === "native") {
    throw new WorkerError("validation", "Native swarm workers are read-only");
  }
  if (parsed.source === "reviewer" && action !== "cancel") {
    throw new WorkerError("validation", 'Reviewers only support "cancel" while running');
  }
  if (action === "send") {
    const message = requireNonEmptyString(args, "message");
    return {
      action,
      id,
      source: parsed.source,
      rawId: parsed.rawId,
      message,
      removeWorktree,
      swarmId,
      sourceFilter,
      cwd,
      posts,
    };
  }
  return {
    action,
    id,
    source: parsed.source,
    rawId: parsed.rawId,
    removeWorktree,
    swarmId,
    sourceFilter,
    cwd,
    posts,
  };
}

export function workerToolsCatalog() {
  return [
    {
      name: "worker_board",
      description:
        "Open the Ignis Workers dashboard and return the current worker telemetry, event stream, and diff snapshot. Use it when the user wants to see the workers; to read the state of one worker yourself, worker_status with includeEvents false is smaller.",
      inputSchema: {
        type: "object",
        properties: {
          selectedId: {
            type: "string",
            description:
              "Optional board item ID (worker ID, native:<member>, or reviewer:<runId>) to select in the snapshot.",
          },
          swarmId: {
            type: "string",
            description: "Optional native swarm ID to inspect.",
          },
          sourceFilter: {
            type: "string",
            enum: [...VALID_SOURCE_FILTERS],
            description: "Optional source filter (all, deepseek, native, or reviewer).",
          },
          cwd: {
            type: "string",
            description: "Optional workspace directory path used to prefer matching native swarms.",
          },
        },
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: { resourceUri: WORKERS_UI_URI },
        "com.google.antigravity/ui": {
          entrypoints: [
            PANEL_BESIDE,
            { type: "global", title: "Ignis Workers" },
          ],
        },
      },
    },
    {
      name: "worker_spawn",
      description:
        "Spawn a new ACP worker on a model of the chosen provider, in an isolated git worktree or shared directory, and send its initial task. Use it to hand over a self-contained task that can run beside your own work. The provider claude-code runs Claude Code on the Claude plan of the user: only with accept-edits in a worktree, and with no terminal, so run the checks yourself. After it, call worker_wait with the id: the result arrives by itself.",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "string", description: "Unique worker identifier." },
          task: { type: "string", description: "Initial task prompt for the worker." },
          provider: {
            type: "string",
            enum: [...WORKER_PROVIDER_IDS],
            description:
              "Provider of the model. Defaults to deepseek for deepseek-flash and deepseek-v4-pro, and to the provider saved in /ignis-onboarding for every other model. claude-code uses the Claude plan of the user and needs no key.",
          },
          model: {
            type: "string",
            description:
              "Model ID as the provider writes it; the command \"models\" of scripts/ignis-workers.mjs in the plugin lists them. Defaults to the model saved in /ignis-onboarding.",
          },
          effort: {
            type: "string",
            description:
              "Reasoning effort, one of the levels of the model. Without it, the saved effort goes with the saved model, and another model uses its own default.",
          },
          cwd: { type: "string", description: "Workspace or repository directory path." },
          isolation: {
            type: "string",
            enum: [...VALID_ISOLATION_MODES],
            description: "Workspace isolation mode. claude-code runs only in a worktree.",
          },
          permissionMode: {
            type: "string",
            enum: [...VALID_PERMISSION_MODES],
            description: "Permission mode. claude-code runs only with accept-edits.",
          },
          sandbox: {
            type: "boolean",
            description: "Enable OS sandbox for ACP worker. Defaults to the choice saved in /ignis-onboarding. Not for claude-code, which has no terminal.",
          },
          wait: { type: "boolean", description: "Wait for the initial turn to complete." },
        },
        required: ["id", "task"],
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
      _meta: {
        ui: { resourceUri: WORKERS_UI_URI },
        "com.google.antigravity/ui": { entrypoints: [PANEL_BESIDE] },
      },
    },
    {
      name: "worker_send",
      description:
        "Send a follow-up message to a waiting ACP worker. Use it to answer its question, or to ask for a correction with its context kept. After it, call worker_wait with the id: the result arrives by itself.",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "string", description: "Worker identifier." },
          message: { type: "string", description: "Follow-up prompt message." },
          wait: { type: "boolean", description: "Wait for the turn to complete." },
        },
        required: ["id", "message"],
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    {
      name: "worker_cancel",
      description:
        "Cancel the currently running turn on an active ACP worker. Use it when the turn goes the wrong way and the worker must stay open for a new message; worker_stop ends the worker. Fails when no turn is running.",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "string", description: "Worker identifier." },
        },
        required: ["id"],
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    {
      name: "worker_status",
      description:
        "Inspect status, usage, optional event history, and optional worktree diff for one or all workers. Use it for a look at one moment; includeDiff true also shows what a worker changed. To learn when a worker finishes, use worker_wait and do not call this again and again, unless your client cannot run a tool in the background.",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "string", description: "Optional worker identifier." },
          includeDiff: { type: "boolean", description: "Include worktree diff preview." },
          includeEvents: { type: "boolean", description: "Include event stream for single worker." },
        },
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    {
      name: "worker_wait",
      description:
        "Wait until at least one of the given workers is no longer at work, and return how each finished one ended (answered, cancelled, failed or stopped) with its last answer; stopReason max_tokens means that the answer was cut. Use it after worker_spawn or worker_send, then go on with other work or end your turn: it runs in the background and the result arrives by itself. Do not poll worker_status and set no timers. To go on waiting, call it again with the ids in working.",
      inputSchema: {
        type: "object",
        properties: {
          ids: {
            type: "array",
            items: { type: "string" },
            minItems: 1,
            maxItems: MAX_WAIT_IDS,
            description: "Identifiers of the workers to wait for, each one once.",
          },
        },
        required: ["ids"],
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    {
      name: "worker_apply_diff",
      description:
        "Preview, check, or apply a worktree-isolated worker's changes to the base repository. Use it when the worker has finished: read the diff, check that it applies, then apply it. submodulesNotApplied names the submodules whose change is not applied; nestedRepos names new folders that are git repositories of their own and are left out.",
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
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    {
      name: "worker_stop",
      description:
        "Stop a worker's ACP process and optionally remove its git worktree. Use it when you need nothing more from the worker; removing the worktree deletes changes that were not applied.",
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
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    {
      name: "worker_ui_snapshot",
      description: "App-only snapshot fetch for the Ignis Workers MCP App UI.",
      inputSchema: {
        type: "object",
        properties: {
          selectedId: {
            type: "string",
            description:
              "Optional selected board item identifier (worker ID, native:<member>, or reviewer:<runId>).",
          },
          swarmId: {
            type: "string",
            description: "Optional native swarm ID to inspect.",
          },
          sourceFilter: {
            type: "string",
            enum: [...VALID_SOURCE_FILTERS],
            description: "Optional source filter (all, deepseek, native, or reviewer).",
          },
          cwd: {
            type: "string",
            description: "Optional workspace directory path used to prefer matching native swarms.",
          },
          posts: { type: "boolean", description: POSTS_DESCRIPTION },
        },
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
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
          id: {
            type: "string",
            description: "Board item identifier (worker ID, native:<member>, or reviewer:<runId>).",
          },
          message: { type: "string", description: "Message text when action is send." },
          removeWorktree: {
            type: "boolean",
            description: "Remove worktree when action is stop.",
          },
          swarmId: {
            type: "string",
            description: "Optional native swarm ID preserved in the returned snapshot.",
          },
          sourceFilter: {
            type: "string",
            enum: [...VALID_SOURCE_FILTERS],
            description: "Optional source filter preserved in the returned snapshot.",
          },
          cwd: {
            type: "string",
            description: "Optional workspace directory path preserved in the returned snapshot.",
          },
          posts: { type: "boolean", description: POSTS_DESCRIPTION },
        },
        required: ["action", "id"],
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
      _meta: {
        ui: { visibility: ["app"] },
      },
    },
    {
      name: "worker_ui_settings",
      description:
        "App-only settings call of the Ignis Workers UI: reads and changes the settings, registers MCP servers, and saves or removes provider keys, which no answer shows. A change needs the token of the open panel.",
      inputSchema: {
        type: "object",
        properties: {
          action: { type: "string", description: "What to do, such as read, detect, models or save." },
          token: { type: "string", description: "Token of the open panel; every change needs it." },
          provider: { type: "string", description: "Provider ID, for models and the key actions." },
          patch: { type: "object", description: "Settings to change, for save." },
          boxId: { type: "string", description: "ID of the box that key_open gave, for key_save." },
          panelKey: { type: "string", description: "Public key of the panel, for key_save." },
          iv: { type: "string", description: "Initialization vector of the sealed key, for key_save." },
          data: { type: "string", description: "The sealed provider key, for key_save; never a key in plain text." },
          unchecked: { type: "boolean", description: "Save the key without a check at the provider." },
          servers: {
            type: "array",
            items: { type: "string" },
            description: "Names of the MCP servers to register, for register_mcps.",
          },
          perWorkspace: {
            type: "array",
            items: { type: "string" },
            description: "Those of servers that run once per workspace.",
          },
          server: {
            type: ["string", "null"],
            description: "Code intelligence server to use, or null for none, for code_use.",
          },
        },
        required: ["action"],
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
      _meta: {
        ui: { visibility: ["app"] },
      },
    },
  ];
}

export const WORKER_TOOL_NAMES = new Set(workerToolsCatalog().map((tool) => tool.name));

function askedBoard({ selectedId, sourceFilter, swarmId }, args) {
  const isFilterSent = args?.sourceFilter !== undefined && args?.sourceFilter !== null;
  return { id: selectedId, sourceFilter: isFilterSent ? sourceFilter : null, swarmId };
}

export async function handleWorkerToolCall(workerPool, toolName, args, context = {}) {
  const snapshotProvider = context?.boardAggregator ?? workerPool;
  const cancelReview = typeof context?.cancelReview === "function" ? context.cancelReview : cancelReviewRun;
  const conversation = conversationOf(context?.meta);
  const resolvedDataDir = context?.dataDir ?? context?.boardAggregator?.dataDir ?? brokerDataDir();

  if (toolName === "worker_board") {
    const validated = validateUiSnapshotInput(args);
    const snap = await snapshotProvider.snapshot({ ...validated, conversation });
    return {
      content: [{ type: "text", text: JSON.stringify(snap, null, 2) }],
      structuredContent: { ...snap, asked: askedBoard(validated, args) },
      isError: false,
    };
  }

  if (toolName === "worker_spawn") {
    const validated = validateSpawnInput(args);
    const out = await workerPool.spawn({ ...validated, conversation });
    const snap = await snapshotProvider.snapshot({ selectedId: validated.id, conversation });
    return {
      content: [{ type: "text", text: JSON.stringify(out, null, 2) }],
      structuredContent: { ...snap, asked: { id: validated.id, sourceFilter: null, swarmId: null } },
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

  if (toolName === "worker_wait") {
    const validated = validateWaitInput(args);
    const out = await workerPool.wait({ ...validated, signal: context?.signal });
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
    const validated = { ...validateUiSnapshotInput(args), posts: optionalBoolean(asObject(args), "posts", false) };
    const snap = await snapshotProvider.snapshot({ ...validated, conversation });
    return {
      content: [{ type: "text", text: JSON.stringify(snap, null, 2) }],
      structuredContent: snap,
      isError: false,
    };
  }

  if (toolName === "worker_ui_action") {
    const validated = validateUiActionInput(args);
    if (validated.source === "deepseek") {
      if (validated.action === "cancel") {
        await workerPool.cancel({ id: validated.rawId });
      } else if (validated.action === "stop") {
        await workerPool.stop({ id: validated.rawId, removeWorktree: validated.removeWorktree });
      } else if (validated.action === "send") {
        await workerPool.send({ id: validated.rawId, message: validated.message, wait: false, sender: PANEL_USER_ID });
      }
    } else if (validated.source === "reviewer") {
      cancelReview({ dataDir: resolvedDataDir, runId: validated.rawId });
    }
    const snap = await snapshotProvider.snapshot({
      selectedId: validated.id,
      swarmId: validated.swarmId,
      sourceFilter: validated.sourceFilter,
      cwd: validated.cwd,
      posts: validated.posts,
      conversation,
    });
    return {
      content: [{ type: "text", text: JSON.stringify(snap, null, 2) }],
      structuredContent: snap,
      isError: false,
    };
  }

  if (toolName === "worker_ui_settings") return context.settingsService.handle(args);

  throw badInput(`unknown worker tool: ${String(toolName)}`);
}
