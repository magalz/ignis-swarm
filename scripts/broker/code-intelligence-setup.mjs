import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { MCPLS_TOOLS, cleanText, findMcpls, mcplsConfigText, mcplsInstall, serverKindOf } from "../lib/code-intelligence.mjs";
import { boundedEcho, writePrivateFileAtomic } from "../lib/common.mjs";
import { detectCli } from "./adapters.mjs";
import { postToDaemon } from "./bridge.mjs";
import { discoverMcpConfig, mergeServersConfig, readServersFile, removeServer, resolveRepoRoot, storeImportedServers } from "./config.mjs";
import { ensureDaemon } from "./lifecycle.mjs";
import { registerMcpServers } from "./onboarding-save.mjs";
import { defaultMcpSourcePath, loadOnboardingState, onboardingPath, saveOnboardingState } from "./onboarding.mjs";

const BROKER_SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "ignis-broker.mjs");
const MCPLS = "mcpls";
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
  return args.includes("--config") && typeof file === "string" && path.isAbsolute(file) && path.relative(file, mcplsConfigPath(home)) === "";
}

function isSetUp(home) {
  if (!isManaged(home)) return false;
  const { command, enabled } = registeredServers(home)[MCPLS];
  return enabled !== false && typeof command === "string" && detectCli(command).available;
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
    mcpls: { ...findMcpls(), install: mcplsInstall(), isSetUp: isSetUp(home) },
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

function readBytes(file) {
  return fs.existsSync(file) ? fs.readFileSync(file) : null;
}

function putBytes(file, bytes) {
  if (bytes === null) fs.rmSync(file, { force: true });
  else if (!readBytes(file)?.equals(bytes)) writePrivateFileAtomic(file, bytes);
}

function requireSavable(dataDir) {
  const copy = fs.mkdtempSync(path.join(os.tmpdir(), "ignis-onboarding-"));
  try {
    const stored = readBytes(onboardingPath(dataDir));
    if (stored) fs.writeFileSync(onboardingPath(copy), stored);
    saveOnboardingState(copy, {});
  } finally {
    try {
      fs.rmSync(copy, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch {}
  }
}

function putRegistrationBack(home, { bytes, data }) {
  const previous = data.servers[MCPLS];
  if (previous) mergeServersConfig(home, { [MCPLS]: previous });
  else removeServer(home, MCPLS);
  const { dest, data: current } = readServersFile(home);
  if (isDeepStrictEqual(current, data)) putBytes(dest, bytes);
}

function reasonOf(error, home) {
  const [, body] = /^HTTP \d+: (.*)$/s.exec(error.message) ?? [];
  let text = error.message;
  try {
    text = JSON.parse(body).error ?? text;
  } catch {}
  return cleanText(String(text), home).slice(0, MAX_REASON_CHARS).trim();
}

async function proveMcpls(home, dataDir) {
  const daemon = await ensureDaemon(home, dataDir, BROKER_SCRIPT);
  const post = async (endpoint, body) => (await postToDaemon({ ensure: () => daemon, path: endpoint, body })).json();
  const cwd = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "ignis-mcpls-")));
  try {
    if (resolveRepoRoot(cwd) !== cwd) fs.mkdirSync(path.join(cwd, ".git"));
    const { tools } = await post("/v1/list", { server: MCPLS, cwd });
    const names = tools.map(({ name }) => name).sort();
    if (names.join() !== [...MCPLS_TOOLS].sort().join()) {
      throw new Error("mcpls did not offer exactly the five tools of the configuration. Update mcpls and try again.");
    }
  } finally {
    await post("/v1/restart", { server: MCPLS, cwd }).catch(() => {});
    await fs.promises.rm(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => {});
  }
}

export async function setUpMcpls({ home, dataDir }) {
  const own = isManaged(home) ? undefined : findServers(home).find(({ name }) => name.toLowerCase() === MCPLS);
  if (own) {
    throw new Error(`You already have a server named ${own.name}, and it is not changed. To use it as it is: ignis-broker code-intelligence --use ${own.name}`);
  }
  const program = findMcpls();
  if (!program.available) {
    const { command, note } = mcplsInstall();
    throw new Error(`mcpls was not found. Install it, then try again: ${command}\n${note}`);
  }

  requireSavable(dataDir);
  const file = mcplsConfigPath(home);
  const copy = `${file}.bak`;
  const text = Buffer.from(mcplsConfigText());
  const [fileBefore, copyBefore] = [file, copy].map(readBytes);
  const isReplaced = fileBefore !== null && !fileBefore.equals(text);
  const { dest, data } = readServersFile(home);
  const serversBefore = { bytes: readBytes(dest), data };
  try {
    putBytes(file, text);
    storeImportedServers(home, {
      [MCPLS]: { transport: "stdio", command: path.resolve(program.path), args: ["--config", file], perWorkspace: true, enabled: true },
    });
    await proveMcpls(home, dataDir);
    if (isReplaced) writePrivateFileAtomic(copy, fileBefore);
    saveChoice(dataDir, MCPLS);
  } catch (error) {
    putBytes(file, fileBefore);
    putBytes(copy, copyBefore);
    putRegistrationBack(home, serversBefore);
    throw new Error(`mcpls could not be set up, so your choice stays as it was. Reason: ${reasonOf(error, home)}`);
  }
  const copied = isReplaced ? ` Your earlier file was copied to ${copy}.` : "";
  return { ...codeIntelligenceStatus({ home, dataDir }), message: `mcpls works, and agents use it for code intelligence now. Its configuration is ${file}.${copied}` };
}
