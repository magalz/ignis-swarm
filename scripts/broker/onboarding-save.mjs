import { isProviderStep, reviewChainNotices } from "../lib/review-chain.mjs";
import { readClaudeStatus } from "../workers/claude-code-cli.mjs";
import { checkProviderSteps, chooseWorkerModel, findPlanModel } from "../workers/provider-models.mjs";
import { CLAUDE_CODE } from "../workers/providers/index.mjs";
import { importMcpConfig, storeImportedServers } from "./config.mjs";
import { previewWorkers, saveOnboardingInput } from "./onboarding.mjs";

const EXTRA_USAGE_NOTICE =
  "Claude Code workers may now go on past the limits of your plan. Your Claude account pays for that extra usage.";

function providerStepsOf(input) {
  return ["reviewRouting", "planReview"]
    .flatMap((section) =>
      (input[section]?.fallbackChain ?? []).map((step, i) => ({ where: `${section}.fallbackChain[${i}]`, step }))
    )
    .filter(({ step }) => isProviderStep(step));
}

function isNewPlanChoice({ current, next }) {
  return (
    next.provider === CLAUDE_CODE.id &&
    ["provider", "defaultModel", "defaultEffort"].some((field) => next[field] !== current[field])
  );
}

async function checkPlanChoice(preview, readClaude, signal) {
  const first = preview();
  if (!isNewPlanChoice(first)) return;
  const status = await readClaude({ signal });
  const latest = preview();
  if (first.current.allowExtraUsage && !latest.current.allowExtraUsage && latest.next.allowExtraUsage) {
    throw new Error("Extra usage was turned off while this was being saved. Check the settings and save again.");
  }
  if (isNewPlanChoice(latest)) findPlanModel(chooseWorkerModel({}, latest.next), status, latest.next);
}

export async function applyOnboardingInput({
  home,
  dataDir,
  input,
  env,
  listModels,
  save = saveOnboardingInput,
  readClaude = readClaudeStatus,
  signal = null,
}) {
  const unchecked = await checkProviderSteps(providerStepsOf(input), { home, env, listModels });
  const preview = () => previewWorkers(dataDir, input.workers);
  await checkPlanChoice(preview, readClaude, signal);
  if (signal?.aborted) throw new Error("The broker is stopping. Nothing was changed.");
  const { current } = preview();
  const state = save(dataDir, input);
  const notices = [
    ...reviewChainNotices([...(state.reviewRouting.fallbackChain ?? []), ...(state.planReview.fallbackChain ?? [])]),
    ...unchecked,
    ...(state.workers.allowExtraUsage && !current.allowExtraUsage ? [EXTRA_USAGE_NOTICE] : []),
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
