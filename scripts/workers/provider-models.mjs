import crypto from "node:crypto";
import { workersCommand } from "../lib/common.mjs";
import { ClaudeCodeError, readClaudeStatus } from "./claude-code-cli.mjs";
import {
  DEEPSEEK_MODELS,
  EFFORT_RE,
  MODEL_ID_RE,
  VALID_WORKER_MODELS,
  WorkerError,
  resolveProviderKey,
  validateWorkerProvider,
} from "./constants.mjs";
import { normalizeUpstreamBaseUrl, readPlanUsage } from "./deepseek-gateway.mjs";
import { CLAUDE_CODE, READY_PROVIDER_IDS, WORKER_PROVIDER_IDS, providerOf, workerProviderOf } from "./providers/index.mjs";

const LIST_TIMEOUT_MS = 15_000;
const LIST_TTL_MS = 10 * 60_000;
const MAX_LIST_BYTES = 8 * 1024 * 1024;
const MAX_LINES_PER_PROVIDER = 200;

const CHOOSE_PRESET = "Choose the worker preset in Settings of the Ignis Workers panel or with /ignis-onboarding.";

const keptLists = new Map();

export function providerBaseUrl(entry, env) {
  if (!entry.baseUrlEnv) return entry.baseUrl;
  return normalizeUpstreamBaseUrl(env[entry.baseUrlEnv] || entry.baseUrl).replace(/\/v1$/, "");
}

async function readBody(resp) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of resp.body ?? []) {
    bytes += chunk.length;
    if (bytes > MAX_LIST_BYTES) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function requestList(url, headers, fetchImpl) {
  const failed = (problem) => ({ json: null, problem });
  let text;
  try {
    const resp = await fetchImpl(url, { headers, redirect: "error", signal: AbortSignal.timeout(LIST_TIMEOUT_MS) });
    if (resp.status !== 200) {
      await resp.body?.cancel();
      return failed(resp.status === 401 ? "the provider refused the key" : `HTTP ${resp.status}`);
    }
    text = await readBody(resp);
  } catch (err) {
    return failed(err?.name === "TimeoutError" ? "no answer within 15 seconds" : "the connection failed");
  }
  if (text === null) return failed("the answer is larger than 8 MB");
  try {
    const json = JSON.parse(text);
    return { json, problem: Array.isArray(json?.data) ? null : "the answer has no model list" };
  } catch {
    return failed("the answer is not valid JSON");
  }
}

function usableSpec(spec) {
  const efforts = (spec.efforts ?? []).filter((level) => EFFORT_RE.test(level));
  return Object.freeze({
    ...spec,
    efforts: efforts.length > 0 ? Object.freeze(efforts) : null,
    defaultEffort: efforts.includes(spec.defaultEffort) ? spec.defaultEffort : null,
  });
}

function readUsableModels(entry, lists) {
  try {
    return entry
      .readModels(lists)
      .filter((spec) => MODEL_ID_RE.test(spec.id))
      .map(usableSpec);
  } catch {
    return [];
  }
}

function listProblem(entry, problem) {
  return `The model list of ${entry.label} could not be read: ${problem}`;
}

async function hasPlan(entry, options) {
  if (!entry.planCheck) return false;
  const state = entry.planCheck.read(await readPlanUsage({ entry, ...options }));
  if (state === "unknown") throw new WorkerError("config", entry.planCheck.unknownMessage);
  if (state === "refused") throw new WorkerError("config", listProblem(entry, "the provider refused the key"));
  return state === "active";
}

export async function listProviderModels(
  providerId,
  { apiKey, env = process.env, fetchImpl = fetch, now = () => new Date(), entryOf = providerOf },
) {
  const entry = entryOf(providerId);
  const baseUrl = providerBaseUrl(entry, env);
  const keptAs = JSON.stringify([providerId, baseUrl, crypto.createHash("sha256").update(apiKey).digest("hex")]);
  const kept = keptLists.get(keptAs);
  if (kept && Number(now()) < kept.expiresAt) return kept.list;

  const sessionId = crypto.randomUUID();
  const withPlan = await hasPlan(entry, { baseUrl, apiKey, sessionId, fetchImpl });
  const listRequests = withPlan ? [...entry.listRequests, ...entry.planCheck.listRequests] : entry.listRequests;
  const headers = { ...entry.headers({ sessionId }), ...entry.authHeaders(apiKey) };
  const answers = await Promise.all(
    listRequests.map(async ({ name, path }) => ({ name, ...(await requestList(`${baseUrl}${path}`, headers, fetchImpl)) })),
  );
  const models = readUsableModels(entry, Object.fromEntries(answers.map(({ name, json }) => [name, json])));
  const planProblem = withPlan && !models.some(({ plan }) => plan) ? "the list of the plan has no usable model" : null;
  const problem = answers.find((answer) => answer.problem)?.problem ?? planProblem;

  if (models.length === 0) {
    const error = listProblem(entry, problem ?? "it has no usable model");
    if (entry.builtinModels.length === 0) throw new WorkerError("config", error);
    return { models: entry.builtinModels, source: "builtin", error };
  }
  const list = Object.freeze({
    models: Object.freeze(models),
    source: "live",
    error: null,
    ...(problem && { incomplete: problem }),
  });
  if (!problem) keptLists.set(keptAs, { list, expiresAt: Number(now()) + LIST_TTL_MS });
  return list;
}

function listHint(provider) {
  return `list the models with: ${workersCommand(`models --provider ${provider}`)}`;
}

export function chooseWorkerModel({ provider, model, effort }, saved) {
  const usesSaved = model === undefined && (provider === undefined || provider === saved.provider);
  const chosenModel = usesSaved ? saved.defaultModel : model;
  const isBuiltin = VALID_WORKER_MODELS.has(chosenModel);
  const chosenProvider =
    provider ?? (isBuiltin && !usesSaved ? "deepseek" : saved.provider) ?? (isBuiltin ? "deepseek" : null);
  if (chosenProvider === null) {
    throw new WorkerError(
      "validation",
      `The model "${chosenModel}" needs a provider, and none is saved. ${CHOOSE_PRESET} On the command line, --provider names one (${WORKER_PROVIDER_IDS.join(", ")})`,
    );
  }
  validateWorkerProvider(chosenProvider);
  if (!chosenModel) {
    throw new WorkerError(
      "validation",
      `No model is saved for ${workerProviderOf(chosenProvider).label}. ${CHOOSE_PRESET} On the command line, --model names one; ${listHint(chosenProvider)}`,
    );
  }
  return { provider: chosenProvider, model: chosenModel, effort: effort ?? (usesSaved ? saved.defaultEffort : undefined) };
}

function missingPart(label, problem) {
  return `A part of the model list of ${label} could not be read: ${problem}`;
}

async function findListedModel({ provider, model, effort }, listModels, options) {
  const { models, error, incomplete } = await listModels(provider, options);
  const spec = models.find(({ id }) => id === model);
  if (incomplete && spec && !spec.plan && providerOf(provider).planCheck) {
    const problem = missingPart(providerOf(provider).label, incomplete);
    throw new WorkerError("config", `${problem}. So whether the plan has the model "${model}" cannot be checked; try again later`);
  }
  if (incomplete && (!spec || (effort !== undefined && !spec.efforts))) {
    const unknown = spec ? `the effort "${effort}" of the model "${model}"` : `the model "${model}"`;
    const advice = spec ? "try again later, or leave the effort out" : "try again later";
    throw new WorkerError("config", `${missingPart(providerOf(provider).label, incomplete)}. So ${unknown} cannot be checked; ${advice}`);
  }
  if (spec) return spec;
  if (error) {
    const known = models.map(({ id }) => id).join(", ");
    throw new WorkerError("config", `The model "${model}" is not a built-in one (${known}), and no other can be used now. ${error}`);
  }
  throw new WorkerError("validation", `${providerOf(provider).label} has no model "${model}" for workers; ${listHint(provider)}`);
}

function requireOfferedEffort(model, efforts, effort) {
  if (!efforts?.length) {
    throw new WorkerError("validation", `The model "${model}" has no known effort levels, so no effort can be asked for; leave it out`);
  }
  if (!efforts.includes(effort)) {
    throw new WorkerError("validation", `The model "${model}" has no effort "${effort}" (accepted levels: ${efforts.join(", ")})`);
  }
}

export async function findWorkerModel(choice, listModels, options) {
  const { provider, model, effort } = choice;
  const isBuiltin = provider === "deepseek" && VALID_WORKER_MODELS.has(model);
  const spec = isBuiltin ? DEEPSEEK_MODELS[model] : await findListedModel(choice, listModels, options);
  if (effort === undefined) return { spec, effort: isBuiltin ? null : spec.defaultEffort };
  requireOfferedEffort(model, spec.efforts, effort);
  return { spec, effort };
}

export function findPlanModel({ model, effort = null }, { available, message, models }, settings) {
  if (!available) throw new WorkerError("config", message);
  const allowExtraUsage = settings.allowExtraUsage === true;
  const offered = models.find(({ id }) => id === model);
  if (!offered) {
    const valid = models.filter(({ id }) => MODEL_ID_RE.test(id));
    const usable = valid.filter(({ needsCredits }) => allowExtraUsage || !needsCredits).map(({ id }) => id);
    const none = valid.length > 0 ? "none is usable without extra usage" : "Claude Code offers no model that workers can use";
    const choices = usable.length > 0 ? `choose one of: ${usable.join(", ")}` : none;
    throw new WorkerError("validation", `${CLAUDE_CODE.label} has no model "${model}" for workers; ${choices}`);
  }
  if (effort !== null) requireOfferedEffort(model, offered.efforts, effort);
  if (offered.needsCredits && !allowExtraUsage) throw new ClaudeCodeError("credits");
  return { model, effort };
}

export function requireProviderKey(provider, home, env) {
  const apiKey = resolveProviderKey(provider, home, env);
  if (!apiKey) {
    throw new WorkerError(
      "config",
      `${providerOf(provider).keyName} not configured in environment or ~/.ignis-broker/.env; save it with: ${workersCommand(`key set ${provider}`)}`,
    );
  }
  return apiKey;
}

async function checkProviderStep({ where, step }, listModels, { home, env }) {
  const { provider, model } = step;
  const effort = step.effort ?? undefined;
  try {
    const apiKey = requireProviderKey(provider, home, env);
    const { spec } = await findWorkerModel({ provider, model, effort }, listModels, { apiKey, env });
    if (effort === undefined && spec.efforts) {
      const preset = spec.defaultEffort ? `; default: ${spec.defaultEffort}` : "";
      throw new WorkerError("validation", `The model "${model}" needs an effort (accepted levels: ${spec.efforts.join(", ")}${preset})`);
    }
    return null;
  } catch (err) {
    if (err.kind === "validation") throw new WorkerError("validation", `${where}: ${err.message}`);
    return `${where} was not checked: ${err.message}`;
  }
}

export async function checkProviderSteps(steps, { home, env = process.env, listModels = listProviderModels }) {
  const lists = new Map();
  const listOnce = async (provider, options) => {
    if (!lists.has(provider)) lists.set(provider, listModels(provider, options));
    const list = await lists.get(provider);
    if (list.incomplete) {
      throw new WorkerError("config", missingPart(providerOf(provider).label, list.incomplete));
    }
    return list;
  };
  const results = await Promise.allSettled(steps.map((step) => checkProviderStep(step, listOnce, { home, env })));
  const refused = results.find(({ status }) => status === "rejected");
  if (refused) throw refused.reason;
  return results.map(({ value }) => value).filter(Boolean);
}

function planReport({ available, message, models }) {
  const { id, label } = CLAUDE_CODE;
  if (!available) return { id, label, source: null, error: message, models: [] };
  const unknown = { contextWindow: null, maxOutputTokens: null, prices: null };
  const usable = models.filter((model) => MODEL_ID_RE.test(model.id)).map((model) => usableSpec({ ...model, ...unknown }));
  return { id, label, source: "live", error: null, models: usable };
}

function withoutRoute({ chatPath: _path, outsidePlan: _mark, ...spec }) {
  return spec;
}

export async function readProviderModels({
  home,
  env,
  provider,
  listModels = listProviderModels,
  readClaude = readClaudeStatus,
  signal = null,
}) {
  if (provider === CLAUDE_CODE.id) {
    const status = await readClaude({ signal });
    if (!status.available) throw new WorkerError("config", status.message);
    return [planReport(status)];
  }
  if (provider !== undefined) requireProviderKey(validateWorkerProvider(provider), home, env);
  const asked = (provider === undefined ? READY_PROVIDER_IDS : [provider])
    .map((id) => ({ id, apiKey: resolveProviderKey(id, home, env) }))
    .filter(({ apiKey }) => apiKey);
  const lists = asked.map(async ({ id, apiKey }) => {
    const { label } = providerOf(id);
    try {
      const { models, source, error, incomplete } = await listModels(id, { apiKey, env });
      return { id, label, source, error, ...(incomplete && { incomplete }), models: models.map(withoutRoute) };
    } catch (err) {
      return { id, label, source: null, error: err.message, models: [] };
    }
  });
  const [plan, ...reports] = await Promise.all([provider === undefined ? readClaude({ signal }) : null, ...lists]);
  if (plan && plan.reason !== "missing") reports.push(planReport(plan));
  if (reports.length === 0) {
    throw new WorkerError("config", `No provider has a key; save one with: ${workersCommand("key set <provider>")}`);
  }
  return reports;
}

function modelLine({ id, contextWindow, maxOutputTokens, efforts, defaultEffort, prices, needsCredits, plan }, usesPlan) {
  const levels = efforts ? `effort ${efforts.join(", ")}${defaultEffort ? ` (default ${defaultEffort})` : ""}` : "no known effort levels";
  if (usesPlan) return `  ${id}: ${levels}; included in your plan${needsCredits ? "; needs usage credits" : ""}`;
  const cached = prices && prices.cachedReadUsdPer1M !== null ? `, cached ${prices.cachedReadUsdPer1M}` : "";
  const known = prices
    ? `USD per 1M tokens: input ${prices.inputUsdPer1M}${cached}, output ${prices.outputUsdPer1M}`
    : "no estimate of the cost";
  const price = plan ? `on your ${plan.label} plan` : known;
  return `  ${id}: context ${contextWindow ?? "unknown"}, output ${maxOutputTokens ?? "unknown"}; ${levels}; ${price}`;
}

export function modelLines(providers) {
  return providers.flatMap(({ id, label, source, error, incomplete, models }) => {
    const title = `${label} (${id})`;
    if (source === null) return [`${title}: ${error}`];
    const room = MAX_LINES_PER_PROVIDER - 1;
    const shown = models.length > room ? models.slice(0, room - 1) : models;
    const left = models.length - shown.length;
    const note = error ?? (incomplete ? missingPart(label, incomplete) : null);
    return [
      `${title}: ${models.length} ${source === "builtin" ? "built-in " : ""}models${note ? `. ${note}` : ""}`,
      ...shown.map((model) => modelLine(model, id === CLAUDE_CODE.id)),
      ...(left > 0 ? [`  and ${left} more; --json shows all of them`] : []),
    ];
  });
}
