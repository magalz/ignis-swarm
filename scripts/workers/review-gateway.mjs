import crypto from "node:crypto";
import {
  WorkerError,
  addCostUsd,
  buildWorkerChildEnv,
  estimateCostUsd,
  redactSecretValues,
  validateWorkerProvider,
} from "./constants.mjs";
import { DeepSeekGateway } from "./deepseek-gateway.mjs";
import { findWorkerModel, listProviderModels, requireProviderKey } from "./provider-models.mjs";
import { providerOf } from "./providers/index.mjs";

export async function openReviewGateway({
  step,
  home,
  env = process.env,
  listModels = listProviderModels,
  createGateway = (options) => new DeepSeekGateway(options),
  now = () => new Date(),
}) {
  const provider = validateWorkerProvider(step.provider);
  const apiKey = requireProviderKey(provider, home, env);
  const choice = { provider, model: step.model, effort: step.effort ?? undefined };
  const { spec, effort } = await findWorkerModel(choice, listModels, { apiKey, env });

  const { priceFactor } = providerOf(provider);
  const totals = {
    inputTokens: 0,
    outputTokens: 0,
    cachedReadTokens: 0,
    totalTokens: 0,
    estimatedCostUsd: estimateCostUsd(spec, null),
    costIncomplete: false,
  };
  const onUsage = ({ usage }) => {
    if (!usage) {
      totals.costIncomplete = true;
      return;
    }
    const at = now();
    totals.inputTokens += usage.inputTokens;
    totals.outputTokens += usage.outputTokens;
    totals.cachedReadTokens += usage.cachedReadTokens;
    totals.totalTokens += usage.inputTokens + usage.cachedReadTokens + usage.cacheWriteTokens + usage.outputTokens;
    totals.estimatedCostUsd = addCostUsd(totals.estimatedCostUsd, estimateCostUsd(spec, usage, at, priceFactor(at)));
  };

  let gateway;
  try {
    gateway = createGateway({ upstreamBaseUrl: env.DEEPSEEK_BASE_URL });
    const { url } = await gateway.start();
    const { token } = gateway.addRoute({ provider, spec, effort, apiKey, sessionId: crypto.randomUUID(), onUsage });
    return {
      env: buildWorkerChildEnv({ baseEnv: env, gatewayUrl: url, gatewayToken: token }),
      secrets: [token, apiKey],
      usage: () => ({ ...totals }),
      close: () => gateway.close(),
    };
  } catch (err) {
    await gateway?.close();
    throw new WorkerError("config", `The gateway of the reviewer did not start: ${redactSecretValues(err.message, [apiKey])}`);
  }
}
