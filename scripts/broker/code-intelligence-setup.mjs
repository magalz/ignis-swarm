import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { redactSecrets } from "../../hooks/post-tool-use.mjs";
import { findMcpls, hideHome, mcplsConfigText, mcplsInstall, serverKindOf } from "../lib/code-intelligence.mjs";
import { boundedEcho, writePrivateFileAtomic } from "../lib/common.mjs";
import { postToDaemon } from "./bridge.mjs";
import { discoverMcpConfig, mergeServersConfig, readServersFile, removeServer, resolveRepoRoot, storeImportedServers } from "./config.mjs";
import { ensureDaemon } from "./lifecycle.mjs";
import { registerMcpServers } from "./onboarding-save.mjs";
import { defaultMcpSourcePath, loadOnboardingState, saveOnboardingState } from "./onboarding.mjs";

const BROKER_SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "ignis-broker.mjs");
const MCPLS = "mcpls";
const MCPLS_TOOLS = ["get_definition", "get_diagnostics", "get_references", "go_to_implementation", "workspace_symbol_search"];
const MAX_REASON_CHARS = 300;

function mcplsConfigPath(home) {
  return path.join(path.resolve(home), "mcpls.toml");
}

function registeredServers(home) {
  return readServersFile(home).data.servers;
}

function isManaged(home) {
  const args = registeredServers(home)[MCPLS]?.args;
  if (!Array.isArray(args)) return false;
  const file = args[args.indexOf("--config") + 1];
  return args.includes("--config") && typeof file === "string" && path.relative(file, mcplsConfigPath(home)) === "";
}

function findServers(home) {
  const servers = new Map();
  for (const { name, disabled } of discoverMcpConfig(defaultMcpSourcePath())) {
    servers.set(name, { isRegistered: false, isOff: disabled });
  }
  for (const [name, config] of Object.entries(registeredServers(home))) {
    servers.set(name, { isRegistered: true, isOff: config?.enabled === false });
  }
  return [...servers].map(([name, state]) => ({ name, kind: serverKindOf(name), ...state })).filter(({ kind }) => kind !== null);
}

function saveChoice(dataDir, server) {
  const { brokerManagedServers } = loadOnboardingState(dataDir);
  saveOnboardingState(dataDir, {
    codeIntelligence: { server },
    brokerManagedServers: [...new Set([...brokerManagedServers, server])],
  });
}

export function codeIntelligenceStatus({ home, dataDir }) {
  const { server } = loadOnboardingState(dataDir).codeIntelligence;
  return {
    server,
    kind: server === null ? null : serverKindOf(server),
    managed: isManaged(home),
    mcpls: { ...findMcpls(), install: mcplsInstall() },
    found: findServers(home).map(({ name, kind }) => ({ name, kind })),
  };
}

export function useServer({ home, dataDir, server }) {
  const servers = findServers(home);
  if (server === null) {
    saveOnboardingState(dataDir, { codeIntelligence: { server } });
    const kept = servers.filter(({ isRegistered }) => isRegistered).map(({ name }) => name);
    const stay = kept.length > 0 ? ` These servers stay registered in the broker: ${kept.join(", ")}.` : "";
    return { ...codeIntelligenceStatus({ home, dataDir }), message: `Agents use no code-intelligence server now.${stay}` };
  }

  const chosen = servers.find(({ name }) => name === server);
  if (!chosen) {
    const names = servers.map(({ name }) => name).join(", ") || "none";
    throw new Error(`No code-intelligence server named ${boundedEcho(server)} was found. Found: ${names}. Nothing was changed.`);
  }
  if (chosen.isOff) {
    const where = chosen.isRegistered ? "the broker" : "your MCP settings";
    throw new Error(`The server ${server} is turned off in ${where}. Turn it on first. Nothing was changed.`);
  }
  if (chosen.isRegistered) {
    saveOnboardingState(dataDir, { codeIntelligence: { server } });
  } else {
    registerMcpServers({
      home,
      sourcePath: defaultMcpSourcePath(),
      only: [server],
      perWorkspace: [server],
      cliFallback: chosen.kind === "memtrace" ? [[server, "memtrace"]] : [],
      check: () => saveOnboardingState(dataDir, {}),
    });
    saveChoice(dataDir, server);
  }
  return { ...codeIntelligenceStatus({ home, dataDir }), message: `Agents use ${server} for code intelligence now.` };
}

function writeMcplsConfig(file) {
  const text = Buffer.from(mcplsConfigText());
  const previous = fs.existsSync(file) ? fs.readFileSync(file) : null;
  if (previous?.equals(text)) return false;
  if (previous) writePrivateFileAtomic(`${file}.bak`, previous);
  writePrivateFileAtomic(file, text);
  return previous !== null;
}

function reasonOf(error) {
  const [, body] = /^HTTP \d+: (.*)$/s.exec(error.message) ?? [];
  let text = error.message;
  try {
    text = JSON.parse(body).error;
  } catch {}
  return hideHome(redactSecrets(String(text)), path.resolve(os.homedir())).replace(/\s+/g, " ").slice(0, MAX_REASON_CHARS).trim();
}

async function proveMcpls(home, dataDir) {
  const post = async (endpoint, body) => {
    const response = await postToDaemon({ ensure: () => ensureDaemon(home, dataDir, BROKER_SCRIPT), path: endpoint, body });
    return response.json();
  };
  const cwd = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "ignis-mcpls-")));
  try {
    if (resolveRepoRoot(cwd) !== cwd) fs.mkdirSync(path.join(cwd, ".git"));
    const { tools } = await post("/v1/list", { server: MCPLS, cwd });
    const names = tools.map(({ name }) => name).sort();
    if (names.join() !== MCPLS_TOOLS.join()) {
      throw new Error("mcpls did not offer exactly the five tools of the configuration. Update mcpls and try again.");
    }
  } finally {
    await post("/v1/restart", { server: MCPLS }).catch(() => {});
    await fs.promises.rm(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => {});
  }
}

export async function setUpMcpls({ home, dataDir }) {
  if (!isManaged(home) && findServers(home).some(({ name }) => name === MCPLS)) {
    throw new Error("You already have a server named mcpls, and it is not changed. To use it as it is: ignis-broker code-intelligence --use mcpls");
  }
  const program = findMcpls();
  if (!program.available) {
    const { command, note } = mcplsInstall();
    throw new Error(`mcpls was not found. Install it, then try again: ${command}\n${note}`);
  }

  saveOnboardingState(dataDir, {});
  const file = mcplsConfigPath(home);
  const wasCopied = writeMcplsConfig(file);
  const previous = registeredServers(home)[MCPLS];
  storeImportedServers(home, {
    [MCPLS]: { transport: "stdio", command: path.resolve(program.path), args: ["--config", file], perWorkspace: true, enabled: true },
  });
  try {
    await proveMcpls(home, dataDir);
  } catch (error) {
    if (previous) mergeServersConfig(home, { [MCPLS]: previous });
    else removeServer(home, MCPLS);
    throw new Error(`mcpls did not work, so your choice stays as it was. Reason: ${reasonOf(error)}`);
  }
  saveChoice(dataDir, MCPLS);
  const copied = wasCopied ? ` Your earlier file was copied to ${file}.bak.` : "";
  return { ...codeIntelligenceStatus({ home, dataDir }), message: `mcpls works, and agents use it for code intelligence now. Its configuration is ${file}.${copied}` };
}
