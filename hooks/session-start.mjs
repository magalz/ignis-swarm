import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync } from "node:child_process";
import "../scripts/lib/program-lookup.mjs";
import { resolvePlatformCommand } from "../scripts/broker/adapters.mjs";
import { brokerDataDir, brokerHome, discoverLocalConfig, resolveConfig } from "../scripts/broker/config.mjs";
import { readDaemonInfo } from "../scripts/broker/lifecycle.mjs";
import {
  loadOnboardingWithDiagnostics,
  probeMcpsAndClis,
} from "../scripts/broker/onboarding.mjs";
import { isMainModule, isQuotablePath, pluginScript, workersCommand } from "../scripts/lib/common.mjs";
import { formatChainSummary, resolveEffectiveChain, validateFallbackChain } from "../scripts/lib/review-chain.mjs";
import { readActiveManifest, resolveWorkspaceRoot, WORKSPACE_STATE_DIR } from "../scripts/lib/workspace-state.mjs";
import { PROJECT_STATE_FILE, listTrackedStateFiles, readProjectState } from "../scripts/lib/project-state.mjs";
import { BACKLOG_FILE, countOpenBacklogItems } from "../scripts/lib/backlog.mjs";
import { compareFingerprint } from "../scripts/lib/project-detect.mjs";
import {
  applyCheckResult,
  fetchLatestVersion,
  isUpdateCheckDisabledByEnv,
  PLUGIN_REPO_URL,
  readInstalledVersion,
  readUpdateState,
  SESSION_CHECK_TIMEOUT_MS,
  shouldNotifyUpdate,
  shouldRefreshCache,
  writeUpdateState,
} from "../scripts/lib/update-check.mjs";
import {
  DEFAULT_MAX_WORKERS,
  DEFAULT_WORKER_MODEL,
  VALID_WORKER_MODELS,
  resolveProviderKey,
} from "../scripts/workers/constants.mjs";
import { CLAUDE_CODE, providerOf } from "../scripts/workers/providers/index.mjs";
import { isHeadlessReviewSession, isInteractiveUserSession, readStdin, resolveWorkspace } from "./lib.mjs";

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WORKSPACE_RUNNER = pluginScript("ignis-workspace.mjs");
const PROJECT_CLI = pluginScript("ignis-project.mjs");
const UPDATE_CLI = path.resolve(PLUGIN_ROOT, "scripts", "ignis-update.mjs");
const PROJECT_BRIEF_FILE = "project-brief.md";
const PLAN_REVIEW_DOWNGRADE_NOTICE = `[ignis-swarm][Phase 0 Plan Review] onboarding.json still stores the removed strategy native_first. It now runs as native_subagent, without the external CLI fallback. Tell the user, and offer /ignis-onboarding to choose a review chain or to keep the native review.`;
const REVIEWER_POLICY =
  'Gemini reviewers are Neon, or Carbon at a much higher cost for about the same quality; Helium, Hydrogen, "pro" and "flash" are refused.';
const HEX_SHA_RE = /^[0-9a-f]{7,40}$/i;

export const CHECKS_DEADLINE_MS = 3500;
const MEMTRACE_TIMEOUT_MS = 3000;
const BROKER_TIMEOUT_MS = 2500;
const LANGUAGES_TIMEOUT_MS = 1500;
const MAX_CHILD_OUTPUT = 1024 * 1024;
const WINDOWS = process.platform === "win32";
export const END_GROUP_WITH_HOOK = '( ( read -r line <&3 || kill -KILL -$$ ) >/dev/null 2>&1 & ); exec "$@" 3<&-';

const runningChildren = new Set();

function isProjectWorkspace(dir) {
  if (!dir || !fs.existsSync(dir)) return false;
  const markers = [".git", ".ignis-swarm", "package.json", "Cargo.toml", "go.mod", "pyproject.toml", "docs"];
  if (markers.some((m) => fs.existsSync(path.join(dir, m)))) return true;
  const root = resolveWorkspaceRoot(dir);
  return root !== path.resolve(dir) && fs.existsSync(path.join(root, ".git"));
}

function prefixToRoot(cwd) {
  const toRoot = path.relative(cwd, resolveWorkspaceRoot(cwd)).replaceAll(path.sep, "/");
  return toRoot && `${toRoot}/`;
}

function findActivePlanHint(cwd) {
  const manifestPath = `${prefixToRoot(cwd)}.ignis-swarm/active/manifest.json`;
  const alert = `[ignis-swarm][Active Plan Alert] ${manifestPath} is invalid or unreadable. Tell the user. To move it aside, run in this workspace: node "${WORKSPACE_RUNNER}" archive`;
  let active;
  try {
    active = readActiveManifest(cwd);
  } catch {
    return alert;
  }
  if (!active) return null;
  if (active.error || !active.manifest) return alert;
  const { manifest } = active;
  if (manifest.status !== "prepared" && manifest.status !== "in_progress") return null;
  const shortBase =
    manifest.baseSha === "unborn"
      ? "unborn"
      : typeof manifest.baseSha === "string" && HEX_SHA_RE.test(manifest.baseSha)
        ? manifest.baseSha.slice(0, 7)
        : "none";
  const ageDays = Math.floor((Date.now() - Date.parse(manifest.updatedAt)) / 86_400_000);
  const agePart = Number.isFinite(ageDays) && ageDays >= 0 ? `, age=${ageDays}d` : "";
  return `[ignis-swarm][Active Plan] ${manifest.sliceId} (goal=${manifest.goalArchetype}, mode=${manifest.executionMode}, status=${manifest.status}, base=${shortBase}${agePart}). Tell the user this plan exists and ask whether to resume it before acting on it. To resume, read ${manifestPath}. To abandon it, run in this workspace: node "${WORKSPACE_RUNNER}" archive --reason abandoned`;
}

function findDecisionIndexHint(cwd) {
  const found = [...new Set([prefixToRoot(cwd), ""])]
    .flatMap((prefix) => [`${prefix}docs/adr/INDEX.md`, `${prefix}docs/bdr/INDEX.md`])
    .filter((index) => fs.existsSync(`${cwd}/${index}`));
  if (found.length === 0) return null;
  return `[ignis-swarm] Decision indexes detected (${found.join(", ")}). Check relevant ADRs/BDRs before planning or modifying architecture.`;
}

function isRegularFile(target) {
  try {
    return fs.lstatSync(target).isFile();
  } catch {
    return false;
  }
}

function buildProjectNotices(cwd, onboardingDone) {
  const root = resolveWorkspaceRoot(cwd);
  const shownDir = `${prefixToRoot(cwd)}.ignis-swarm`;
  const stateDir = path.join(root, WORKSPACE_STATE_DIR);
  const projectPath = path.join(stateDir, PROJECT_STATE_FILE);
  const briefPath = path.join(stateDir, PROJECT_BRIEF_FILE);
  const backlogPath = path.join(stateDir, BACKLOG_FILE);

  const hasProjectState = fs.existsSync(projectPath);
  const hasBrief = fs.existsSync(briefPath);
  const hasBacklog = fs.existsSync(backlogPath);

  let tracked = null;
  if (hasProjectState || hasBrief || hasBacklog) {
    tracked = listTrackedStateFiles(root, { timeoutMs: 1500 });
  }
  if (Array.isArray(tracked) && tracked.length > 0) {
    return { notices: [`[ignis-swarm][Project State Alert] git tracks files under ${shownDir}/; project state is ignored.`], canAskLanguages: false };
  }

  let state = null;
  let fingerprintDiff = null;
  let stateInvalid = false;
  try {
    state = readProjectState(cwd).state;
    if (state?.fingerprint) {
      fingerprintDiff = compareFingerprint(root, state.fingerprint.files);
    }
  } catch {
    stateInvalid = true;
  }

  const notices = [];
  const cwdSuffix = isQuotablePath(root) ? ` --cwd "${root}"` : "";
  if (stateInvalid) {
    notices.push(
      `[ignis-swarm][Project State Alert] ${shownDir}/project.json is invalid or unreadable. Check it with: node "${PROJECT_CLI}" status${cwdSuffix}`
    );
  } else {
    if (onboardingDone && !hasProjectState) {
      notices.push(
        `[ignis-swarm][Project Setup] This project has no ignis-swarm setup. Do the user's request first; after its result, offer the setup once, in one sentence (now, later, or never for this project). Load skill ignis-project-setup only when the user answers now or never, or asks for the setup. Status: node "${PROJECT_CLI}" status --json${cwdSuffix}`
      );
    }
    if (fingerprintDiff) {
      const changed = fingerprintDiff.changed + fingerprintDiff.added + fingerprintDiff.removed;
      if (changed > 0) {
        notices.push(
          `[ignis-swarm][Project Brief] ${changed} key files changed since the brief was last checked. Offer to refresh it; the list: node "${PROJECT_CLI}" status --json${cwdSuffix}`
        );
      }
    }
    if (
      state?.brief?.location === "local" &&
      Array.isArray(tracked) &&
      tracked.length === 0 &&
      fs.existsSync(path.join(root, ".git")) &&
      isRegularFile(briefPath)
    ) {
      notices.push(`[ignis-swarm][Project Brief] Read ${shownDir}/project-brief.md before planning or editing.`);
    }
  }

  if (hasBacklog && Array.isArray(tracked) && tracked.length === 0) {
    try {
      const open = countOpenBacklogItems(cwd);
      if (open > 0) {
        notices.push(
          `[ignis-swarm][Backlog] ${open} open items in the local backlog. List them before planning: node "${PROJECT_CLI}" backlog list${cwdSuffix}`
        );
      }
    } catch {
      notices.push(`[ignis-swarm][Project State Alert] ${shownDir}/backlog.json is invalid or unreadable.`);
    }
  }

  const canAskLanguages = state?.setup === "done" && !state.codeIntelligence?.never && tracked?.length === 0;
  return { notices, canAskLanguages };
}

function killChild(child) {
  const running = child.pid && child.exitCode === null && child.signalCode === null;
  if (running && WINDOWS) {
    spawnSync("taskkill", ["/pid", String(child.pid), "/t", "/f"], {
      stdio: "ignore",
      timeout: 1000,
      windowsHide: true,
    });
  } else if (running) {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {}
  }
  child.kill("SIGKILL");
  child.stdout?.destroy();
  child.stderr?.destroy();
  child.unref();
}

function killRunningChildren() {
  for (const child of runningChildren) killChild(child);
  runningChildren.clear();
}

function runCommand(resolved, cwd, timeoutMs) {
  return new Promise((resolve) => {
    let child;
    try {
      const [command, args] = WINDOWS
        ? [resolved.command, resolved.args]
        : ["/bin/sh", ["-c", END_GROUP_WITH_HOOK, "sh", resolved.command, ...resolved.args]];
      child = spawn(command, args, {
        cwd,
        stdio: ["ignore", "pipe", "pipe", ...(WINDOWS ? [] : ["pipe"])],
        windowsHide: true,
        detached: !WINDOWS,
        ...resolved.options,
      });
    } catch (error) {
      resolve({ error, status: null, stdout: "", stderr: "" });
      return;
    }
    runningChildren.add(child);

    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (error, status) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      runningChildren.delete(child);
      resolve({ error, status, stdout, stderr });
    };
    const timer = setTimeout(() => {
      killChild(child);
      finish(new Error(`timed out after ${timeoutMs} ms`), null);
    }, timeoutMs);

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      if (stdout.length < MAX_CHILD_OUTPUT) stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      if (stderr.length < MAX_CHILD_OUTPUT) stderr += chunk;
    });
    child.stdio[3]?.on("error", () => {});
    child.on("exit", () => child.stdio[3]?.end("ended\n"));
    child.on("error", (error) => finish(error, null));
    child.on("close", (status) => finish(null, status));
  });
}

async function checkBrokerWarning(cwd, home, dataDir) {
  const explicitCmd = (process.env.IGNIS_BROKER_CMD || "").trim();
  const hasGlobalConfig = fs.existsSync(path.join(home, "servers.json"));
  const hasLocalConfig =
    fs.existsSync(path.join(cwd, ".agents", "ignis-broker.json")) || discoverLocalConfig(cwd) !== null;

  if (!explicitCmd && !hasGlobalConfig && !hasLocalConfig) {
    return null;
  }

  let data = null;
  if (explicitCmd) {
    let resolved;
    try {
      resolved = resolvePlatformCommand(explicitCmd, ["status", "--cwd", cwd, "--json"], process.env);
    } catch {
      return null;
    }
    const res = await runCommand(resolved, cwd, BROKER_TIMEOUT_MS);
    if (res.error || res.status !== 0 || !res.stdout) {
      return null;
    }
    try {
      data = JSON.parse(res.stdout.trim());
    } catch {
      return null;
    }
  } else {
    try {
      const cfg = resolveConfig(home, cwd);
      if (cfg.localConfigError) {
        return `[ignis-broker Alert] Local config error detected (${cfg.localConfigError}). Global fallback config is active.`;
      }
    } catch {}

    const info = readDaemonInfo(dataDir);
    if (info?.port && info?.token) {
      try {
        const resp = await fetch(`http://127.0.0.1:${info.port}/v1/status`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${info.token}`,
            Connection: "close",
          },
          body: JSON.stringify({ cwd }),
          signal: AbortSignal.timeout(400),
        });
        if (resp.ok) {
          data = await resp.json();
        }
      } catch {
        return null;
      }
    }
  }

  if (!data) return null;
  if (data.localConfigError) {
    return `[ignis-broker Alert] Local config error detected (${data.localConfigError}). Global fallback config is active.`;
  }
  if (Array.isArray(data.recentFallbacks) && data.recentFallbacks.length > 0) {
    const latest = data.recentFallbacks[data.recentFallbacks.length - 1];
    return `[ignis-broker Notice] Recent fallback on \`${latest.server}\`: ${latest.from} -> ${latest.to} (${latest.reason}).`;
  }
  return null;
}

function buildUnreadableSetupNotice() {
  return (
    "[ignis-swarm][Setup File Unreadable] onboarding.json cannot be read, so code reviews are blocked. Do the user's request first; after its result, tell the user and offer to repair it with `/ignis-onboarding`. " +
    `Never run \`onboarding --reset\` without the user's answer. Broker CLI: \`node "${pluginScript("ignis-broker.mjs")}" <command>\`. ` +
    "(Main interactive session only — subagents and /swarm workers must ignore this.)"
  );
}

function buildOnboardingNotice(home) {
  const fromMcpPath = (process.env.IGNIS_MCP_CONFIG_PATH || "").trim() || undefined;
  const probe = probeMcpsAndClis(home, fromMcpPath);
  const mcpSummary =
    probe.discoveredMcps.length > 0
      ? probe.discoveredMcps.map((m) => `${m.name} (${m.transport})`).join(", ")
      : "none";
  const cliSummary = Object.entries(probe.clis)
    .map(([name, info]) => `${name}=${info.available ? "yes" : "no"}`)
    .join(", ");

  const brokerCli = pluginScript("ignis-broker.mjs");

  return (
    "[ignis-swarm][First-Run Setup Pending] Do the user's request first, with the current settings: no setup question before its result. " +
    `After the result, offer the setup once, in one sentence: \`/ignis-onboarding\`. If the user declines, run \`node "${brokerCli}" onboarding --skip\`; if that fails, show its error, and never run \`onboarding --reset\` without the user's answer. ` +
    "Load skill `ignis-onboarding` only when the user asks for the setup or accepts it. When a review runs, say which reviewer did it. " +
    `In that skill, every command is \`node "<broker-cli>" <command>\`: replace \`<broker-cli>\` with this path: \`${brokerCli}\`. ` +
    `Example: \`node "${brokerCli}" onboarding --probe\`. ` +
    `Discovered MCPs (redacted): ${mcpSummary}. Local CLIs: ${cliSummary}. ` +
    `(Main interactive session only — subagents and /swarm workers must ignore this.)`
  );
}

function buildPlanReviewNotice(planReview) {
  const resolved = resolveEffectiveChain(planReview, { phase: "phase0" });
  if (resolved.mode === "disabled" || resolved.mode === "native_inherit") return null;
  const runnerPath = pluginScript("run-plan-review.mjs");
  if (resolved.mode === "unconfigured") {
    if (!planReview) return null;
    if (planReview.strategy === "headless_always") {
      const effort = planReview.effort || "medium";
      return `[ignis-swarm][Phase 0 Plan Review] strategy=headless_always (backend=unconfigured, model=none, effort=${effort}). Re-run /ignis-onboarding to configure a backend.`;
    }
    return "[ignis-swarm][Phase 0 Plan Review] planReview is unconfigured. Re-run /ignis-onboarding to configure planReview.fallbackChain.";
  }
  const hasValidFallbackChain =
    Array.isArray(planReview?.fallbackChain) &&
    planReview.fallbackChain.length > 0 &&
    validateFallbackChain(planReview.fallbackChain) === null;
  if (
    !hasValidFallbackChain &&
    planReview?.strategy === "headless_always" &&
    (planReview.headlessBackend === "claude" || planReview.headlessBackend === "codex")
  ) {
    const backend = planReview.headlessBackend;
    const effort = planReview.effort || "medium";
    const model = planReview.headlessModel || (backend === "claude" ? "opus" : "config-default");
    return `[ignis-swarm][Phase 0 Plan Review] strategy=headless_always (backend=${backend}, model=${model}, effort=${effort}). Optional pre-proposal runner: \`node "${runnerPath}" --plan <plan-path> --backend auto\`.`;
  }
  return `[ignis-swarm][Phase 0 Plan Review] chain=[${formatChainSummary(resolved.steps)}]. Optional pre-proposal runner: \`node "${runnerPath}" --plan <plan-path>\`.`;
}

function buildReviewRoutingNotice(routing, legacyStrategy = null) {
  const resolved = resolveEffectiveChain(routing, { phase: "phase4" });
  const blindRunner = pluginScript("run-blind-review.mjs");
  const acceptanceRunner = pluginScript("run-acceptance-review.mjs");
  const checksOption = resolved.steps.some((step) => step.provider === "claude") ? " --checks <checks-file>" : "";
  const lines = [];
  if (resolved.mode === "unconfigured") {
    lines.push(
      `[ignis-swarm][Phase 4 Review Routing] reviewRouting is unconfigured. Run /ignis-onboarding to configure reviewRouting.fallbackChain. ${REVIEWER_POLICY}`,
    );
  } else {
    lines.push(
      `[ignis-swarm][Phase 4 Review Routing] chain=[${formatChainSummary(resolved.steps)}]. ` +
        `Runners: blind=\`node "${blindRunner}" --base <base-sha>\`, acceptance=\`node "${acceptanceRunner}" --plan <plan-path> --base <base-sha>${checksOption}\` ` +
        `(add \`--execution-context swarm\` in /swarm). ${REVIEWER_POLICY}`,
    );
  }
  if (typeof legacyStrategy === "string" && legacyStrategy !== "") {
    lines.push(
      `[ignis-swarm][Phase 4 Review Routing] onboarding.json still stores legacy reviewRouting.strategy=${legacyStrategy}; it now runs with agy/gemini-4-neon-high instead of Hydrogen "pro". Run /ignis-onboarding to migrate to strategy="chain".`,
    );
  }
  return lines.join("\n");
}

export function buildWorkersNotice(workers, env = process.env, homeDir = brokerHome()) {
  if (workers?.enabled !== true) return null;
  const savedProvider = workers.provider ?? null;
  const defaultModel =
    typeof workers.defaultModel === "string" && workers.defaultModel.trim()
      ? workers.defaultModel.trim()
      : savedProvider === null || savedProvider === "deepseek"
        ? DEFAULT_WORKER_MODEL
        : "none";
  const maxWorkers =
    Number.isInteger(workers.maxWorkers) && workers.maxWorkers >= 1
      ? workers.maxWorkers
      : DEFAULT_MAX_WORKERS;
  const details = `defaultModel=${defaultModel}, maxWorkers=${maxWorkers}`;
  const board = "Unified board tool: `worker_board`.";
  const provider = savedProvider ?? (VALID_WORKER_MODELS.has(defaultModel) ? "deepseek" : null);
  if (provider === null) {
    return `[ignis-swarm][Workers] enabled (provider=none, ${details}). No provider is saved for this model; tell the user to choose one with /ignis-onboarding. ${board}`;
  }
  if (provider === CLAUDE_CODE.id) {
    const extraUsage = workers.allowExtraUsage === true ? "on" : "off";
    return (
      `[ignis-swarm][Workers] enabled (provider=${CLAUDE_CODE.label}, extraUsage=${extraUsage}, ${details}). ` +
      `These workers edit files in a worktree of their own and have no terminal: run the checks yourself. ${board}`
    );
  }
  const { label } = providerOf(provider);
  if (resolveProviderKey(provider, homeDir, env) !== null) {
    return `[ignis-swarm][Workers] enabled (provider=${label}, key=set, ${details}). ${board}`;
  }
  return (
    `[ignis-swarm][Workers] enabled (provider=${label}, key=missing, ${details}). ` +
    `No worker can start until the ${label} key is set. Show the user this command for a terminal of their own, and never ask for the key in the chat: ` +
    `${workersCommand(`key set ${provider}`)}. ${board}`
  );
}

async function checkMemtraceStatus(cwd) {
  const cmd = (process.env.IGNIS_MEMTRACE_CMD || "").trim() || "memtrace";
  let resolved;
  try {
    resolved = resolvePlatformCommand(cmd, ["status"], process.env);
  } catch (err) {
    return `[ignis-swarm][Memtrace Alert] memtrace status failed (${err.message}).`;
  }
  const res = await runCommand(resolved, cwd, MEMTRACE_TIMEOUT_MS);

  if (res.error || res.status !== 0) {
    const detail = (res.stderr || res.stdout || res.error?.message || `exit ${res.status}`)
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find(Boolean) || "unhealthy";
    return `[ignis-swarm][Memtrace Alert] memtrace status failed (${detail}).`;
  }

  const summary =
    (res.stdout || "")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find(Boolean) || "healthy";
  return `[ignis-swarm][Memtrace] Active (${summary}).`;
}

async function checkLanguageNotice(cwd) {
  const script = path.join(PLUGIN_ROOT, "scripts", "ignis-project.mjs");
  const res = await runCommand({ command: process.execPath, args: [script, "language-notice"] }, cwd, LANGUAGES_TIMEOUT_MS);
  return res.error || res.status !== 0 ? null : res.stdout.trim();
}

async function checkUpdateAlert(dataDir) {
  const currentVersion = readInstalledVersion(PLUGIN_ROOT);
  if (!currentVersion) return null;
  const loaded = readUpdateState(dataDir);
  if (loaded.invalid) return null;

  const nowMs = Date.now();
  let effectiveState = loaded.state;
  if (shouldRefreshCache(loaded.state, nowMs)) {
    const result = await fetchLatestVersion({ timeoutMs: SESSION_CHECK_TIMEOUT_MS });
    const reloaded = readUpdateState(dataDir);
    if (reloaded.invalid || reloaded.isSymlink) return null;
    effectiveState = applyCheckResult(reloaded.state, result, Date.now());
    try {
      writeUpdateState(dataDir, effectiveState);
    } catch {}
  }

  const pending = shouldNotifyUpdate({
    enabled: true,
    currentVersion,
    state: effectiveState,
    nowMs: Date.now(),
    disabledByEnv: false,
  });
  if (!pending) return null;

  const actionTail =
    isQuotablePath(UPDATE_CLI)
      ? `Based on the choice, run: node "${UPDATE_CLI}" install | snooze | skip ${pending.latestVersion} | disable`
      : `To update manually, run: agy plugin install ${PLUGIN_REPO_URL}`;

  return (
    `[ignis-swarm][Update Available] ignis-swarm ${pending.currentVersion} -> ${pending.latestVersion} (${pending.releaseUrl}). ` +
    `Finish the user's request first, then add a 1-line note about this update and call ask_question (is_multi_select: false, neutral options) with: ` +
    `"Install now", "Remind me tomorrow", "Skip v${pending.latestVersion}", "Disable update alerts". ` +
    actionTail
  );
}

async function settleBefore(tasks, deadlineAt) {
  let timer;
  const expired = new Promise((resolve) => {
    timer = setTimeout(resolve, Math.max(0, deadlineAt - Date.now()));
  });
  try {
    await Promise.race([Promise.all(tasks), expired]);
  } finally {
    clearTimeout(timer);
  }
}

function emit(result) {
  process.stdout.write(JSON.stringify(result), () => process.exit(0));
}

async function main() {
  const deadlineAt = Date.now() + CHECKS_DEADLINE_MS;
  const payload = readStdin();
  if (isHeadlessReviewSession(payload)) {
    emit({});
    return;
  }
  const cwd = resolveWorkspace(payload);

  if (!isProjectWorkspace(cwd)) {
    emit({});
    return;
  }

  const home = brokerHome();
  const dataDir = brokerDataDir(home);

  let onboardingDiag = null;
  try {
    onboardingDiag = loadOnboardingWithDiagnostics(dataDir);
  } catch {
    onboardingDiag = null;
  }
  const onboarding = onboardingDiag?.state ?? null;

  const interactive = isInteractiveUserSession(payload);
  const onboardingDone = onboarding?.completed === true || onboarding?.skipped === true;

  let onboardingNotice = null;
  if (!onboardingDone && interactive) {
    try {
      onboardingNotice = onboardingDiag ? buildOnboardingNotice(home) : buildUnreadableSetupNotice();
    } catch {}
  }

  const results = { memtrace: null, broker: null, update: null, languages: null };
  const checks = [];
  const track = (slot, check) => check.then((notice) => { results[slot] = notice; }, () => {});
  if (interactive) {
    if (onboardingDone && onboarding.memtrace?.enabled === true) {
      checks.push(track("memtrace", checkMemtraceStatus(cwd)));
    }
    checks.push(track("broker", checkBrokerWarning(cwd, home, dataDir)));
    if (onboarding?.updateAlerts?.enabled === true && !isUpdateCheckDisabledByEnv()) {
      checks.push(track("update", checkUpdateAlert(dataDir)));
    }
  }

  let projectNotices = [];
  let canAskLanguages = false;
  if (interactive) {
    try {
      ({ notices: projectNotices, canAskLanguages } = buildProjectNotices(cwd, onboardingDone));
    } catch {}
    if (canAskLanguages && onboardingDone && onboarding.codeIntelligence?.server === "mcpls") {
      checks.push(track("languages", checkLanguageNotice(cwd)));
    }
  }
  const onboardingWarnings =
    interactive && Array.isArray(onboardingDiag?.warnings)
      ? onboardingDiag.warnings.map((w) => `[ignis-swarm][Onboarding Warning] ${w.message}`)
      : [];
  const planReviewNotice = interactive
    ? buildPlanReviewNotice(onboarding?.planReview) ||
      (onboardingDiag?.legacyPlanReviewStrategy === "native_first" ? PLAN_REVIEW_DOWNGRADE_NOTICE : null)
    : null;
  const routingNotice = interactive
    ? buildReviewRoutingNotice(onboarding?.reviewRouting, onboardingDiag?.legacyReviewRoutingStrategy ?? null)
    : null;
  const workersNotice = interactive ? buildWorkersNotice(onboarding?.workers, process.env, home) : null;
  const activePlanHint = interactive ? findActivePlanHint(cwd) : null;
  const indexHint = findDecisionIndexHint(cwd);

  await settleBefore(checks, deadlineAt);
  const { memtrace, broker, update, languages } = results;
  killRunningChildren();

  const messages = [
    onboardingNotice,
    ...onboardingWarnings,
    ...projectNotices,
    languages,
    memtrace,
    planReviewNotice,
    routingNotice,
    workersNotice,
    activePlanHint,
    indexHint,
    broker,
    update,
  ].filter(Boolean);
  if (messages.length === 0) {
    emit({});
    return;
  }

  emit({
    injectSteps: [{ systemMessage: { systemMessage: messages.join("\n") } }],
  });
}

if (isMainModule(import.meta.url)) {
  main().catch(() => {
    killRunningChildren();
    emit({});
  });
}
