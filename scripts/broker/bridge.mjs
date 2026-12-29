import { jsonLine, readLines } from "../lib/json-lines.mjs";
import { ensureDaemon } from "./lifecycle.mjs";

export const WAIT_LIMIT_MS = 55 * 60_000;
export const WAIT_REQUEST_TIMEOUT_MS = 60_000;
const WAIT_LIMIT_NOTE = "These workers are still at work. Call worker_wait again with the ids in working.";
const NO_ANSWER_TEXT = "The broker gave no answer in time. Look at worker_status, then call worker_wait again.";

export const BROKER_ENDED_TEXT =
  "The broker was restarted or has ended, and its workers ended with it. Look at worker_status, or start them again with worker_spawn.";

function injectDefaultCwd(msg, defaultCwd) {
  if (!defaultCwd || msg?.method !== "tools/call") return;
  if (!msg.params || typeof msg.params !== "object") msg.params = {};
  if (!msg.params.arguments || typeof msg.params.arguments !== "object") {
    msg.params.arguments = {};
  }
  if (!msg.params.arguments.cwd) {
    msg.params.arguments.cwd = defaultCwd;
  }
}

function neverReached(err) {
  return (err?.cause?.code ?? err?.code) === "ECONNREFUSED";
}

export async function postToDaemon({ ensure, path, body, timeoutMs = 300_000, signal }) {
  let lastError;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const info = await ensure();
    const timeout = AbortSignal.timeout(timeoutMs);
    let resp;
    try {
      resp = await fetch(`http://127.0.0.1:${info.port}${path}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${info.token}`,
          Connection: "close",
        },
        body: JSON.stringify(body),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    } catch (err) {
      if (!neverReached(err)) throw err;
      lastError = err;
      continue;
    }
    if (resp.ok) return resp;
    const text = await resp.text().catch(() => "");
    lastError = new Error(`HTTP ${resp.status}: ${text}`);
    if (resp.status !== 401) throw lastError;
  }
  throw lastError;
}

async function forward(home, dataDir, entryScript, msg) {
  const resp = await postToDaemon({
    ensure: () => ensureDaemon(home, dataDir, entryScript),
    path: "/mcp",
    body: msg,
  });
  if (resp.status === 202) return null;
  return await resp.json();
}

function toolResult(msg, text, isError) {
  return { jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text }], isError } };
}

function stillAtWork(out) {
  if (!out.result || out.result.isError) return null;
  const answer = JSON.parse(out.result.content[0].text);
  return answer.finished.length === 0 ? answer : null;
}

async function forwardWait({ home, dataDir, entryScript, msg, signal, limitMs, requestTimeoutMs }) {
  const deadline = Date.now() + limitMs;
  let info = null;
  let sawAtWork = false;
  const ensure = async () => {
    if (!sawAtWork) info = await ensureDaemon(home, dataDir, entryScript);
    return info;
  };
  try {
    for (;;) {
      const resp = await postToDaemon({ ensure, path: "/mcp", body: msg, timeoutMs: requestTimeoutMs, signal });
      const out = await resp.json();
      const answer = stillAtWork(out);
      if (!answer) return out;
      if (Date.now() >= deadline) {
        return toolResult(msg, JSON.stringify({ ...answer, note: WAIT_LIMIT_NOTE }, null, 2), false);
      }
      sawAtWork = true;
    }
  } catch (err) {
    if (signal.aborted) return null;
    if (err.name === "TimeoutError") return toolResult(msg, NO_ANSWER_TEXT, true);
    if (sawAtWork || (err.cause && !neverReached(err))) return toolResult(msg, BROKER_ENDED_TEXT, true);
    throw err;
  }
}

async function handle(msg, isNotification, ask) {
  try {
    const out = await ask();
    if (!isNotification && out !== null) {
      process.stdout.write(jsonLine(out));
    }
  } catch (err) {
    if (!isNotification) {
      process.stdout.write(
        jsonLine({
          jsonrpc: "2.0",
          id: msg.id ?? null,
          error: { code: -32000, message: err.message || String(err) },
        })
      );
    }
  }
}

export async function runMcpBridge(
  home,
  dataDir,
  entryScript,
  defaultCwd,
  { waitLimitMs = WAIT_LIMIT_MS, waitRequestTimeoutMs = WAIT_REQUEST_TIMEOUT_MS } = {}
) {
  const inFlight = new Set();
  const waits = new Set();

  const askWait = async (msg) => {
    const wait = { id: msg.id, control: new AbortController() };
    waits.add(wait);
    try {
      return await forwardWait({
        home,
        dataDir,
        entryScript,
        msg,
        signal: wait.control.signal,
        limitMs: waitLimitMs,
        requestTimeoutMs: waitRequestTimeoutMs,
      });
    } finally {
      waits.delete(wait);
    }
  };

  const receive = (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;

    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }

    if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
      return;
    }

    const isNotification =
      msg.id === undefined ||
      msg.id === null ||
      (typeof msg.method === "string" && msg.method.startsWith("notifications/"));

    if (msg.method === "notifications/cancelled") {
      const cancelled = [...waits].filter(({ id }) => id === msg.params?.requestId);
      for (const { control } of cancelled) control.abort();
      if (cancelled.length > 0) return;
    }

    injectDefaultCwd(msg, defaultCwd);

    const isWait = !isNotification && msg.method === "tools/call" && msg.params?.name === "worker_wait";
    const ask = () => (isWait ? askWait(msg) : forward(home, dataDir, entryScript, msg));
    const task = handle(msg, isNotification, ask).finally(() =>
      inFlight.delete(task)
    );
    inFlight.add(task);
  };

  await new Promise((resolve, reject) => {
    process.stdin.on("error", reject);
    readLines(process.stdin, receive, resolve);
  });
  for (const { control } of waits) control.abort();
  await Promise.allSettled([...inFlight]);
}
