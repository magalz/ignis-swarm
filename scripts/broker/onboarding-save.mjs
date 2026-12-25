import { isProviderStep, reviewChainNotices } from "../lib/review-chain.mjs";
import { checkProviderSteps } from "../workers/provider-models.mjs";
import { importMcpConfig, storeImportedServers } from "./config.mjs";
import { saveOnboardingInput } from "./onboarding.mjs";

function providerStepsOf(input) {
  return ["reviewRouting", "planReview"]
    .flatMap((section) =>
      (input[section]?.fallbackChain ?? []).map((step, i) => ({ where: `${section}.fallbackChain[${i}]`, step }))
    )
    .filter(({ step }) => isProviderStep(step));
}

export async function applyOnboardingInput({ home, dataDir, input, env, listModels, save = saveOnboardingInput }) {
  const unchecked = await checkProviderSteps(providerStepsOf(input), { home, env, listModels });
  const state = save(dataDir, input);
  const notices = [
    ...reviewChainNotices([...(state.reviewRouting.fallbackChain ?? []), ...(state.planReview.fallbackChain ?? [])]),
    ...unchecked,
  ];
  return { state, notices };
}

export function registerMcpServers({ home, sourcePath, only, perWorkspace, cliFallback, check }) {
  const { servers } = importMcpConfig(sourcePath, only);
  check?.(servers);
  return storeImportedServers(home, servers, {
    perWorkspaceSet: new Set(perWorkspace),
    cliFallbackMap: new Map(cliFallback),
  });
}
