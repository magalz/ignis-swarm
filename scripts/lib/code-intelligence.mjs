import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import "./program-lookup.mjs";
import { redactSecrets } from "../../hooks/post-tool-use.mjs";
import { detectCli, endChildTree, resolvePlatformCommand } from "../broker/adapters.mjs";
import { collectBrokerSecrets, redactSecretValues } from "../workers/constants.mjs";
import { secretVariableValues } from "./cli-credentials.mjs";
import { boundedEcho, isPlainObject } from "./common.mjs";

const WINDOWS = process.platform === "win32";
const MCPLS_SHELL_INSTALL = "curl -fsSL https://raw.githubusercontent.com/bug-ops/mcpls/main/scripts/install.sh | sh";
const MCPLS_POWERSHELL_INSTALL = `& { ${[
  "$ErrorActionPreference = 'Stop'",
  `$f = "mcpls-$(if ("$env:PROCESSOR_ARCHITEW6432$env:PROCESSOR_ARCHITECTURE" -match 'ARM64') { 'aarch64' } else { 'x86_64' })-pc-windows-msvc.zip"`,
  '$u = "https://github.com/bug-ops/mcpls/releases/latest/download/$f"',
  '$z = "$env:TEMP\\$f"',
  "irm $u -OutFile $z",
  `if ("$(irm "$u.sha256")" -notmatch (Get-FileHash $z).Hash) { throw 'The checksum of mcpls does not match.' }`,
  'Expand-Archive $z "$HOME\\.local\\bin" -Force',
  "Remove-Item $z",
  '& "$HOME\\.local\\bin\\mcpls.exe" --version',
].join("; ")} }`;
export const MCPLS_TOOLS = ["get_definition", "get_references", "go_to_implementation", "get_diagnostics", "workspace_symbol_search"];
const IDLE_STOP_SECONDS = 600;
const DEFAULT_CHECK_TIMEOUT_MS = 45_000;
const MAX_REASON_CHARS = 200;
const REMOVE_RETRIES = 20;
const REMOVE_RETRY_MS = 100;

const EXIT_PREFIX = /^LSP server '[^']*' exited during initialization with [^;]*; /;
const STDERR_BEFORE_ERROR = /(^|; )stderr: (?:.*? \| (?=\w*Error(?: \[\w+\])?: ))?/;

const NOT_IN_NAME = String.raw`(?<![\p{L}\p{N}_.-])`;
const PATH_START = String.raw`(?:${NOT_IN_NAME}|(?<=${NOT_IN_NAME}-[A-Za-z]))`;
const PATH_END = String.raw`(?!\.*[\p{L}\p{N}_-])`;

const npmProgram = (name) => (WINDOWS ? `${name}.cmd` : name);

const TYPESCRIPT_SERVER = {
  program: npmProgram("tsc"),
  args: ["--lsp", "--stdio"],
  install: {
    command: "npm install -g typescript",
    note: "It needs TypeScript 7 or newer, and the command replaces the global TypeScript of this computer.",
  },
};

const LLVM_NOTE = "The folder bin of LLVM has to be on PATH.";
const CLANGD_INSTALLS = {
  win32: { command: "winget install LLVM.LLVM", note: LLVM_NOTE },
  darwin: { command: "brew install llvm", note: LLVM_NOTE },
};
const CLANGD_SERVER = {
  program: "clangd",
  args: [],
  install: CLANGD_INSTALLS[process.platform] ?? { command: "sudo apt install clangd", note: null },
};

function language(id, name, extensions, { program, args, install }) {
  return Object.freeze({
    id,
    label: name,
    detectName: name,
    program,
    args: Object.freeze(args),
    patterns: Object.freeze(extensions.map((extension) => `**/*.${extension}`)),
    install: Object.freeze(install),
  });
}

export const LANGUAGES = Object.freeze([
  language("python", "Python", ["py"], {
    program: npmProgram("pyright-langserver"),
    args: ["--stdio"],
    install: { command: "npm install -g pyright", note: null },
  }),
  language("typescript", "TypeScript", ["ts", "tsx"], TYPESCRIPT_SERVER),
  language("javascript", "JavaScript", ["js", "mjs", "cjs", "jsx"], TYPESCRIPT_SERVER),
  language("go", "Go", ["go"], {
    program: "gopls",
    args: ["serve"],
    install: { command: "go install golang.org/x/tools/gopls@latest", note: "The folder bin of Go has to be on PATH." },
  }),
  language("rust", "Rust", ["rs"], {
    program: "rust-analyzer",
    args: [],
    install: { command: "rustup component add rust-analyzer", note: null },
  }),
  language("c", "C", ["c", "h"], CLANGD_SERVER),
  language("cpp", "C++", ["cpp", "cc", "cxx", "hpp"], CLANGD_SERVER),
]);

const ALL_IDS = LANGUAGES.map(({ id }) => id);

function languagesOf(ids) {
  const unknown = ids.find((id) => !ALL_IDS.includes(id));
  if (unknown !== undefined) throw new Error(`unknown language: ${boundedEcho(unknown)}`);
  return LANGUAGES.filter(({ id }) => ids.includes(id));
}

export function mcplsConfigText(ids = ALL_IDS) {
  const list = (values) => `[${values.map((value) => JSON.stringify(value)).join(", ")}]`;
  const servers = languagesOf(ids).map(
    ({ id, program, args, patterns }) => `
[[lsp_servers]]
language_id = ${JSON.stringify(id)}
command = ${JSON.stringify(program)}
args = ${list(args)}
file_patterns = ${list(patterns)}
start = "on_demand"
idle_stop_seconds = ${IDLE_STOP_SECONDS}
`
  );
  return `[mcp]
location_format = "relative"
tools = { enabled = ${list(MCPLS_TOOLS)} }
${servers.join("")}`;
}

export function findMcpls() {
  const onPath = detectCli("mcpls");
  return onPath.available ? onPath : detectCli(path.join(os.homedir(), ".local", "bin", WINDOWS ? "mcpls.exe" : "mcpls"));
}

export function mcplsInstall() {
  return {
    command: WINDOWS ? MCPLS_POWERSHELL_INSTALL : MCPLS_SHELL_INSTALL,
    note: WINDOWS
      ? "Run it in PowerShell. It downloads mcpls from the releases of its project, compares the checksum and puts it in .local\\bin of your home folder."
      : "The command downloads the installer of the mcpls project and runs it.",
  };
}

export function serverKindOf(name) {
  const lower = String(name).toLowerCase();
  const known = ["memtrace", "serena", "mcpls"].find((kind) => lower.includes(kind));
  return known ?? (/lsp|language-server/.test(lower) ? "other" : null);
}

export function findPrograms(ids) {
  return languagesOf(ids).map(({ id, label, program, install }) => ({ id, label, found: detectCli(program).available, install }));
}

export function hideHome(text, home) {
  if (home === path.parse(home).root) return text;
  const [separators] = home.match(/^[\\/]*/);
  const start = separators.length > 1 ? String.raw`[\\/]{2}` : PATH_START + (separators && String.raw`[\\/]`);
  const folders = home
    .split(/[\\/]+/)
    .filter(Boolean)
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join(String.raw`[\\/]+`);
  return text.replace(new RegExp(start + folders + PATH_END, WINDOWS ? "giu" : "gu"), "~");
}

function stripSecrets(text, brokerFolder) {
  const secrets = [...collectBrokerSecrets(brokerFolder), ...secretVariableValues()];
  return redactSecrets(redactSecretValues(stripVTControlCharacters(text), secrets));
}

export function cleanText(text, brokerFolder) {
  return hideHome(stripSecrets(text, brokerFolder), path.resolve(os.homedir())).replace(/\s+/g, " ").trim();
}

function executablePath(value) {
  if (typeof value !== "string") return null;
  const text = stripSecrets(value).replace(/[\r\n]+/g, " ").trim();
  return text || null;
}

function reasonLine(text) {
  return cleanText(text).replace(EXIT_PREFIX, "").replace(STDERR_BEFORE_ERROR, "$1").slice(0, MAX_REASON_CHARS).trim();
}

function readServers(stdout) {
  try {
    const { servers } = JSON.parse(stdout);
    return Array.isArray(servers) ? servers.filter(isPlainObject) : null;
  } catch {
    return null;
  }
}

async function removeFolder(dir) {
  for (let retriesLeft = REMOVE_RETRIES; ; retriesLeft -= 1) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return;
    } catch {
      if (retriesLeft === 0) return;
    }
    await delay(REMOVE_RETRY_MS);
  }
}

async function runProgram(program, args, { cwd, timeoutMs }) {
  let child;
  let timer;
  try {
    const { command, args: commandArgs, options } = resolvePlatformCommand(program, args);
    child = spawn(command, commandArgs, {
      cwd,
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
      detached: !WINDOWS,
      ...options,
    });
    let stdout = "";
    child.stdout.setEncoding("utf8").on("data", (text) => {
      stdout += text;
    });
    return await new Promise((resolve, reject) => {
      child.on("error", reject);
      child.once("close", (exitCode, signal) => resolve({ stdout, ending: signal ? `signal ${signal}` : `exit code ${exitCode}` }));
      timer = setTimeout(() => resolve({ timedOut: true }), timeoutMs);
    });
  } catch (error) {
    return { error };
  } finally {
    clearTimeout(timer);
    await endChildTree(child);
    child?.stdout?.destroy();
  }
}

async function runDoctor(ids, timeoutMs) {
  const mcpls = findMcpls();
  if (!mcpls.available) return { problem: "mcpls was not found." };
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ignis-languages-"));
  try {
    const cwd = path.join(root, "empty");
    const configFile = path.join(root, "mcpls.toml");
    fs.mkdirSync(cwd);
    fs.writeFileSync(configFile, mcplsConfigText(ids));
    const { stdout, ending, error, timedOut } = await runProgram(mcpls.path, ["--config", configFile, "doctor"], { cwd, timeoutMs });
    if (timedOut) return { problem: `mcpls did not answer in ${timeoutMs / 1000} s.` };
    if (error) return { problem: reasonLine(`mcpls did not start: ${error.message}`) };
    const servers = readServers(stdout);
    return servers ? { servers } : { problem: `mcpls gave no usable answer (${ending}).` };
  } finally {
    await removeFolder(root);
  }
}

function healthOf({ id, program }, { servers, problem }) {
  if (problem) return { status: "unknown", path: null, reason: problem };
  const server = servers.find((entry) => entry.id === id);
  const outcome = server?.initialize?.outcome;
  if (outcome === "succeeded") return { status: "ready", path: executablePath(server.executable), reason: null };
  if (outcome !== "failed") return { status: "unknown", path: null, reason: "mcpls said nothing about this language." };
  if (server.executable === null) return { status: "missing", path: null, reason: `${program} is not on PATH.` };
  return {
    status: "broken",
    path: executablePath(server.executable),
    reason: reasonLine(String(server.initialize.error ?? "")) || `${program} did not start.`,
  };
}

export async function checkLanguages(ids = ALL_IDS, { timeoutMs = DEFAULT_CHECK_TIMEOUT_MS } = {}) {
  const languages = languagesOf(ids);
  if (languages.length === 0) return [];
  const answer = await runDoctor(ids, timeoutMs);
  return languages.map((entry) => {
    const health = healthOf(entry, answer);
    return { id: entry.id, label: entry.label, ...health, install: health.status === "ready" ? null : entry.install };
  });
}
