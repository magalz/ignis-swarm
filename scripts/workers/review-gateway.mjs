import crypto from "node:crypto";
import {
  WorkerError,
  buildWorkerChildEnv,
  openRequestCosts,
  redactSecretValues,
  validateWorkerProvider,
} from "./constants.mjs";
import { DeepSeekGateway } from "./deepseek-gateway.mjs";
import { findWorkerModel, listProviderModels, requireProviderKey } from "./provider-models.mjs";
import { PROVIDERS } from "./providers/index.mjs";

export async function openReviewGateway({
  step,
  home,
  env = process.env,
  listModels = listProviderModels,
  createGateway = (options) => new DeepSeekGateway(options),
  now = () => new Date(),
}) {
  const provider = validateWorkerProvider(step.provider, PROVIDERS);
  const apiKey = requireProviderKey(provider, home, env);
  const choice = { provider, model: step.model, effort: step.effort ?? undefined };

  let gateway;
  try {
    const { spec, effort } = await findWorkerModel(choice, listModels, { apiKey, env });
    const costs = openRequestCosts({ provider, spec, now });
    const totals = { inputTokens: 0, outputTokens: 0, cachedReadTokens: 0, totalTokens: 0 };
    const onUsage = ({ usage }) => {
      costs.add(usage);
      if (!usage) return;
      totals.inputTokens += usage.inputTokens;
      totals.outputTokens += usage.outputTokens;
      totals.cachedReadTokens += usage.cachedReadTokens;
      totals.totalTokens += usage.inputTokens + usage.cachedReadTokens + usage.cacheWriteTokens + usage.outputTokens;
    };

    gateway = createGateway({ upstreamBaseUrl: provider === "deepseek" ? env.DEEPSEEK_BASE_URL : undefined });
    const { url } = await gateway.start();
    const { token } = gateway.addRoute({ provider, spec, effort, apiKey, sessionId: crypto.randomUUID(), onUsage });
    return {
      env: buildWorkerChildEnv({ baseEnv: env, gatewayUrl: url, gatewayToken: token }),
      secrets: [token, apiKey],
      usage: () => ({ ...totals, ...costs.read() }),
      close: () => gateway.close(),
    };
  } catch (err) {
    await gateway?.close();
    if (err instanceof WorkerError) throw err;
    throw new WorkerError("config", `The gateway of the reviewer did not start: ${redactSecretValues(err.message, [apiKey])}`);
  }
}
