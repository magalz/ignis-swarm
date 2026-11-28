import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolvePlatformCommand } from "../broker/adapters.mjs";
import { detectCli } from "../broker/onboarding.mjs";

export const DEFAULT_TIMEOUT_MS = 180_000;
export const DEFAULT_SMOKE_TIMEOUT_MS = 45_000;
export const EMPTY_MCP_CONFIG = '{"mcpServers":{}}';
export const SMOKE_PROMPT = "Reply with the exact word: OK";
export const VALID_BACKENDS = new Set(["auto", "native", "claude", "codex"]);

const VERDICT_LINE =
  /^[ \t]*(?:>[ \t]*|[-*+][ \t]+)*[*_`]*[ \t]*Status[ \t]*[*_`]*[ \t]*:[ \t*_`]*(PASS|ISSUES)(?![A-Za-z0-9])(.*)$/i;
const VERDICT_TEMPLATE_TAIL = /^[\s*_`]*[|/]|\b(?:PASS|ISSUES)\b/;
const NO_VERDICT_DETAIL_CHARS = 200;

export function buildClaudeArgs(prompt, model, effort, mcpConfigPath) {
  return [
    "-p",
    prompt,
    "--model",
    model || "opus",
    "--effort",
    effort || "high",
    "--permission-mode",
    "dontAsk",
    "--tools",
    "",
    "--setting-sources",
    "",
    "--disable-slash-commands",
    "--strict-mcp-config",
    "--mcp-config",
    mcpConfigPath,
    "--no-session-persistence",
  ];
}

export function buildCodexArgs(model, { skipGitRepoCheck = false } = {}) {
  return [
    "exec",
    ...(model ? ["-m", model] : []),
    ...(skipGitRepoCheck ? ["--skip-git-repo-check"] : []),
    "--sandbox",
    "read-only",
    "-c",
    "approval_policy=never",
    "-",
  ];
}

export function resolveCommand(backend) {
  if (backend === "claude") {
    const override = (process.env.IGNIS_CLAUDE_CMD || "").trim();
    return override || "claude";
  }
  if (backend === "codex") {
    const override = (process.env.IGNIS_CODEX_CMD || "").trim();
    return override || "codex";
  }
  throw new Error(`unsupported backend: ${backend}`);
}

export function invokeCli(cmd, args, { cwd, input, timeoutMs } = {}) {
  const isNodeScript = /\.(mjs|cjs|js)$/i.test(cmd);
  if (isNodeScript) {
    return spawnSync(process.execPath, [cmd, ...args], {
      cwd,
      input,
      encoding: "utf8",
      timeout: timeoutMs,
      windowsHide: true,
    });
  }

  const hasPathSep = cmd.includes("/") || cmd.includes("\\");
  let resolvedCmd = cmd;
  if (!hasPathSep) {
    const detected = detectCli(cmd);
    if (!detected.available) {
      const err = new Error(`CLI binary not found: ${cmd}`);
      err.code = "ENOENT";
      return { error: err, status: null, stdout: "", stderr: "" };
    }
    resolvedCmd = detected.path || cmd;
  }

  let resolved;
  try {
    resolved = resolvePlatformCommand(resolvedCmd, args, process.env);
  } catch (err) {
    return { error: err, status: null, stdout: "", stderr: "" };
  }
  return spawnSync(resolved.command, resolved.args, {
    cwd,
    input,
    encoding: "utf8",
    timeout: timeoutMs,
    windowsHide: true,
    ...resolved.options,
  });
}

export function invokeBackend(backend, prompt, model, effort, invokeOptions) {
  const cmd = resolveCommand(backend);
  if (backend === "codex") {
    if (!invokeOptions?.isolateCwd) {
      return invokeCli(cmd, buildCodexArgs(model), invokeOptions);
    }
    let isolatedDir = null;
    try {
      isolatedDir = fs.mkdtempSync(path.join(os.tmpdir(), "ignis-codex-"));
      return invokeCli(cmd, buildCodexArgs(model, { skipGitRepoCheck: true }), {
        ...invokeOptions,
        cwd: isolatedDir,
      });
    } catch (err) {
      return { error: err, status: null, stdout: "", stderr: "" };
    } finally {
      if (isolatedDir) {
        try {
          fs.rmSync(isolatedDir, { recursive: true, force: true });
        } catch {}
      }
    }
  }
  let configDir = null;
  try {
    configDir = fs.mkdtempSync(path.join(os.tmpdir(), "ignis-mcp-"));
    const configPath = path.join(configDir, "mcp-config.json");
    fs.writeFileSync(configPath, EMPTY_MCP_CONFIG, "utf8");
    return invokeCli(cmd, buildClaudeArgs(prompt, model, effort, configPath), invokeOptions);
  } catch (err) {
    return { error: err, status: null, stdout: "", stderr: "" };
  } finally {
    if (configDir) {
      try {
        fs.rmSync(configDir, { recursive: true, force: true });
      } catch {}
    }
  }
}

export function parseVerdict(output) {
  let verdict = null;
  for (const line of output.split(/\r?\n/)) {
    const match = VERDICT_LINE.exec(line);
    if (match && !VERDICT_TEMPLATE_TAIL.test(match[2])) verdict = match[1].toUpperCase();
  }
  return verdict;
}

export function noVerdictReason(output) {
  const snippet = output.replace(/\s+/g, " ").trim().slice(0, NO_VERDICT_DETAIL_CHARS);
  const detail = snippet ? `no Status line): ${snippet}` : "empty output)";
  return `headless reviewer returned no verdict (${detail}`;
}

export function runSmokeTest({
  backend,
  model = null,
  effort = "high",
  cwd = process.cwd(),
  timeoutMs = DEFAULT_SMOKE_TIMEOUT_MS,
} = {}) {
  if (backend !== "claude" && backend !== "codex") {
    throw new Error("--smoke-test requires --backend claude|codex");
  }
  const effectiveModel = backend === "claude" ? model || "opus" : model || null;
  const input = backend === "codex" ? SMOKE_PROMPT : "";

  const res = invokeBackend(backend, SMOKE_PROMPT, effectiveModel, effort || "high", {
    cwd,
    input,
    timeoutMs: timeoutMs ?? DEFAULT_SMOKE_TIMEOUT_MS,
  });

  if (res.error) {
    return {
      ok: false,
      backend,
      model: effectiveModel,
      output: "",
      stderr: res.error.message,
    };
  }

  const output = (res.stdout || "").trim();
  const stderr = (res.stderr || "").trim();
  const ok = res.status === 0 && /\bOK\b/i.test(output);

  return {
    ok,
    backend,
    model: effectiveModel,
    output,
    stderr,
  };
}
