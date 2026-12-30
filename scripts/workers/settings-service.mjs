import { execFile } from "node:child_process";
import "../lib/program-lookup.mjs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { codeIntelligenceStatus, setUpMcpls, useServer } from "../broker/code-intelligence-setup.mjs";
import { applyOnboardingInput, registerMcpServers } from "../broker/onboarding-save.mjs";
import {
  defaultMcpSourcePath,
  loadOnboardingState,
  loadOnboardingWithDiagnostics,
  onboardingPath,
  parseOnboardingInput,
  saveOnboardingState,
} from "../broker/onboarding.mjs";
import { endChildTree } from "../broker/adapters.mjs";
import { isPlainObject, pluginScript, workersCommand } from "../lib/common.mjs";
import { createKeyBoxes } from "../lib/key-box.mjs";
import { isDisallowedReviewModel, MAX_FALLBACK_CHAIN_LENGTH, VALID_REVIEW_EFFORTS } from "../lib/review-chain.mjs";
import { readClaudeStatus } from "./claude-code-cli.mjs";
import { MAX_WORKERS_LIMIT } from "./constants.mjs";
import { isPanelToken } from "./panel-token.mjs";
import { providerKeyStates, removeProviderKey, saveProviderKey } from "./provider-keys.mjs";
import { readProviderModels } from "./provider-models.mjs";
import { CLAUDE_CODE, READY_PROVIDER_IDS, WORKER_PROVIDER_IDS, workerProviderOf } from "./providers/index.mjs";

const BROKER_SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "ignis-broker.mjs");
const DETECT_TIMEOUT_MS = 60_000;
const DETECT_MAX_BYTES = 8 * 1024 * 1024;
const NOT_FROM_PANEL = "This change did not come from the panel. Close the panel and open it again.";
const ARGUMENTS = new Set([
  "action",
  "token",
  "cwd",
  "provider",
  "patch",
  "boxId",
  "panelKey",
  "iv",
  "data",
  "unchecked",
  "servers",
  "perWorkspace",
  "server",
]);
const PATCH_KEYS = new Set([
  "completed",
  "skipped",
  "reviewRouting",
  "compaction",
  "planReview",
  "executionModes",
  "updateAlerts",
  "externalCli",
  "workers",
]);
const PATCH_FIELDS = new Set([
  "enabled",
  "strategy",
  "fallbackChain",
  "headlessBackend",
  "headlessModel",
  "effort",
  "provider",
  "model",
  "transcriptThresholdKb",
  "paidPlan",
  "planOnly",
  "defaultModel",
  "defaultEffort",
  "maxWorkers",
  "sandbox",
  "allowExtraUsage",
]);
const FREE_TEXT_FIELDS = new Set(["model", "headlessModel", "defaultModel", "effort", "defaultEffort"]);

function pick(source, keys) {
  return Object.fromEntries(keys.map((key) => [key, source[key] ?? null]));
}

function settingsOf(state) {
  return pick(state, [...PATCH_KEYS, "brokerManagedServers", "codeIntelligence"]);
}

function requireProvider(id, accepted = READY_PROVIDER_IDS) {
  if (!accepted.includes(id)) {
    throw new Error(`The provider must be one of: ${accepted.join(", ")}.`);
  }
  return workerProviderOf(id);
}

function fieldsOf(value) {
  if (Array.isArray(value)) return value.flatMap(fieldsOf);
  if (!isPlainObject(value)) return [];
  return Object.entries(value).flatMap(([key, inner]) => [[key, inner], ...fieldsOf(inner)]);
}

function requirePatch(patch) {
  if (!isPlainObject(patch)) throw new Error("The patch must be an object. Nothing was changed.");
  const known = Object.keys(patch).every((key) => PATCH_KEYS.has(key));
  if (!known || !fieldsOf(Object.values(patch)).every(([key]) => PATCH_FIELDS.has(key))) {
    throw new Error("The patch has a field that Settings cannot change. Nothing was changed.");
  }
  return patch;
}

function withoutFreeText(message, patch) {
  return fieldsOf(patch)
    .filter(([key, value]) => FREE_TEXT_FIELDS.has(key) && typeof value === "string")
    .reduce((text, [, value]) => text.replaceAll(`"${value}"`, '"***"'), message.replace(/^invalid onboarding state: /, ""));
}

function requireNames(names, label) {
  if (!Array.isArray(names) || !names.every((name) => typeof name === "string")) {
    throw new Error(`${label} must be a list of server names. Nothing was changed.`);
  }
  return [...new Set(names)];
}

function modelOf(model, usesPlan) {
  return {
    ...pick(model, ["id", "label", "contextWindow", "maxOutputTokens", "efforts", "defaultEffort"]),
    needsCredits: model.needsCredits === true,
    review: !usesPlan && !isDisallowedReviewModel(model.id),
    prices: model.prices ? pick(model.prices, ["inputUsdPer1M", "cachedReadUsdPer1M", "outputUsdPer1M"]) : null,
    ...(model.plan && { plan: pick(model.plan, ["id", "label"]) }),
  };
}

function detectedOf({ clis, agy, claude, codex, discoveredMcps }) {
  return {
    clis: Object.fromEntries(["claude", "codex", "memtrace", "agy"].map((name) => [name, clis[name].available])),
    agy: pick(agy, [
      "available",
      "error",
      "reviewNotice",
      "workerNotice",
      "claudeModels",
      "geminiNeonModels",
      "geminiCarbonModels",
    ]),
    claude: pick(claude, ["models"]),
    codex: pick(codex, ["models", "configDefaultModel"]),
    mcps: discoveredMcps.map((server) =>
      pick(server, ["name", "transport", "alreadyManaged", "disabled", "suggestedPerWorkspace"]),
    ),
  };
}

export function createSettingsService({
  home,
  dataDir,
  env = process.env,
  mcpSourcePath = defaultMcpSourcePath(),
  readClaude = readClaudeStatus,
}) {
  const boxes = createKeyBoxes();
  const stop = new AbortController();
  const reads = new Set();
  let detection = null;
  let child = null;
  let isSettingUp = false;

  const requireRunning = () => {
    if (stop.signal.aborted) throw new Error("The broker is stopping. Nothing was changed.");
  };

  const trackedRead = async (options) => {
    requireRunning();
    const reading = readClaude(options);
    reads.add(reading);
    try {
      return await reading;
    } finally {
      reads.delete(reading);
    }
  };

  const providers = () =>
    providerKeyStates({ home, env }).map((state) => ({
      ...state,
      keyCommand: workersCommand(`key set ${state.id}`),
      ...(workerProviderOf(state.id).planCheck && { mayHavePlan: true }),
    }));

  const probe = () =>
    new Promise((resolve, reject) => {
      const options = {
        cwd: dataDir,
        env: { ...env, IGNIS_BROKER_HOME: home, IGNIS_BROKER_DATA: dataDir },
        timeout: DETECT_TIMEOUT_MS,
        maxBuffer: DETECT_MAX_BYTES,
        windowsHide: true,
      };
      const args = [BROKER_SCRIPT, "onboarding", "--probe", "--from", mcpSourcePath];
      child = execFile(process.execPath, args, options, (err, stdout) => {
        try {
          child = null;
          if (err) throw err;
          resolve(detectedOf(JSON.parse(stdout)));
        } catch {
          reject(new Error("The programs, models and MCP servers of this computer could not be looked up. Try again."));
        }
      });
    });

  const read = () => {
    const answer = {
      version: 1,
      settings: null,
      warnings: [],
      damaged: null,
      providers: providers(),
      planProviders: [pick(CLAUDE_CODE, ["id", "label"])],
      limits: {
        maxWorkers: MAX_WORKERS_LIMIT,
        chainSteps: MAX_FALLBACK_CHAIN_LENGTH,
        reviewEfforts: [...VALID_REVIEW_EFFORTS],
      },
    };
    try {
      const { state, warnings } = loadOnboardingWithDiagnostics(dataDir);
      answer.settings = settingsOf(state);
      answer.warnings = warnings.map(({ message }) => message);
    } catch (err) {
      answer.damaged = {
        path: onboardingPath(dataDir),
        message: err.message,
        resetCommand: `node "${pluginScript("ignis-broker.mjs")}" onboarding --reset`,
      };
    }
    return answer;
  };

  const detect = () => {
    requireRunning();
    detection ??= probe().finally(() => {
      detection = null;
    });
    return detection;
  };

  const models = async ({ provider }) => {
    requireRunning();
    const { id, usesPlan } = requireProvider(provider, WORKER_PROVIDER_IDS);
    const [list] = await readProviderModels({ home, env, provider: id, readClaude: trackedRead, signal: stop.signal });
    return {
      ...pick(list, ["id", "label", "source", "error", "incomplete"]),
      models: list.models.map((model) => modelOf(model, usesPlan)),
    };
  };

  const save = async ({ patch }) => {
    requireRunning();
    requirePatch(patch);
    try {
      const input = parseOnboardingInput(JSON.stringify(patch));
      const { state, notices } = await applyOnboardingInput({
        home,
        dataDir,
        input,
        env,
        save: saveOnboardingState,
        readClaude: trackedRead,
        signal: stop.signal,
        canAllowExtraUsage: true,
      });
      return { settings: settingsOf(state), notices };
    } catch (err) {
      throw new Error(withoutFreeText(err.message, patch));
    }
  };

  const keySave = async ({ provider, boxId, panelKey, iv, data, unchecked }) => {
    const entry = requireProvider(provider);
    const key = boxes.unseal({ label: entry.id, boxId, panelKey, iv, data }).trim();
    const result = await saveProviderKey({ entry, key, home, dataDir, env, unchecked: unchecked === true });
    return { ...result, providers: providers() };
  };

  const keyRemove = ({ provider }) => {
    const result = removeProviderKey({ entry: requireProvider(provider), home, env });
    return { ...result, providers: providers() };
  };

  const registerMcps = ({ servers, perWorkspace }) => {
    const names = requireNames(servers, "servers");
    const separate = requireNames(perWorkspace, "perWorkspace");
    if (names.length === 0) throw new Error("Choose at least one server. Nothing was changed.");
    if (!separate.every((name) => names.includes(name))) {
      throw new Error("perWorkspace has a name that is not in servers. Nothing was changed.");
    }
    const { brokerManagedServers } = loadOnboardingState(dataDir);
    registerMcpServers({
      home,
      sourcePath: mcpSourcePath,
      only: names,
      perWorkspace: separate,
      cliFallback: [["memtrace", "memtrace"]],
      check(found) {
        if (!names.every((name) => Object.hasOwn(found, name))) {
          throw new Error(`A chosen server is not in ${mcpSourcePath}. Nothing was changed.`);
        }
        saveOnboardingState(dataDir, {});
      },
    });
    const state = saveOnboardingState(dataDir, {
      brokerManagedServers: [...new Set([...brokerManagedServers, ...names])],
    });
    return { registered: names, settings: settingsOf(state) };
  };

  const withSettings = (answer) => ({ ...answer, settings: settingsOf(loadOnboardingState(dataDir)) });

  const refuseDuringSetUp = () => {
    if (isSettingUp) throw new Error("mcpls is already being set up. Wait until it finishes.");
  };

  const codeUse = ({ server }) => {
    refuseDuringSetUp();
    if (server !== null && typeof server !== "string") {
      throw new Error("The server must be a name or null. Nothing was changed.");
    }
    return withSettings(useServer({ home, dataDir, server }));
  };

  const codeSetUp = async () => {
    refuseDuringSetUp();
    isSettingUp = true;
    try {
      return withSettings(await setUpMcpls({ home, dataDir }));
    } finally {
      isSettingUp = false;
    }
  };

  const ACTIONS = {
    read: { run: read, said: "The settings were read." },
    detect: { run: detect, said: "This computer was looked up." },
    models: { run: models, said: "The models were read." },
    save: { run: save, said: "The settings were saved.", isChange: true },
    key_open: { run: ({ provider }) => boxes.open(requireProvider(provider).id), said: "A key can be sent.", isChange: true },
    key_save: { run: keySave, said: "The key was handled.", isChange: true },
    key_remove: { run: keyRemove, said: "The key was handled.", isChange: true },
    register_mcps: {
      run: registerMcps,
      said: "The servers were registered. The broker uses them from the next call; no restart is needed.",
      isChange: true,
    },
    code_status: { run: () => codeIntelligenceStatus({ home, dataDir }), said: "The code intelligence was read." },
    code_use: { run: codeUse, said: "The code intelligence was saved.", isChange: true },
    code_set_up: { run: codeSetUp, said: "mcpls was set up.", isChange: true },
  };

  const answer = async (args) => {
    if (!isPlainObject(args) || !Object.keys(args).every((key) => ARGUMENTS.has(key))) {
      throw new Error("The request has an argument that Settings does not know. Nothing was changed.");
    }
    if (typeof args.action !== "string" || !Object.hasOwn(ACTIONS, args.action)) {
      throw new Error(`The action must be one of: ${Object.keys(ACTIONS).join(", ")}.`);
    }
    const { run, said, isChange } = ACTIONS[args.action];
    if (isChange && !isPanelToken(dataDir, args.token)) throw new Error(NOT_FROM_PANEL);
    return { content: [{ type: "text", text: said }], structuredContent: await run(args), isError: false };
  };

  return {
    async handle(args) {
      try {
        return await answer(args);
      } catch (err) {
        return { content: [{ type: "text", text: err.message }], isError: true };
      }
    },
    async shutdown() {
      stop.abort();
      await Promise.allSettled([endChildTree(child), detection, ...reads]);
    },
  };
}
