import { evaluateCommand } from "./command-rules.mjs";
import { readStdin } from "./lib.mjs";

const REVIEWER_NAME_RE =
  /(?:^@?|[/:])(?:blind-edge-hunter|blind-reviewer|acceptance-auditor|acceptance-reviewer)(?:[-_][a-z0-9_-]+)?$/i;
const ALL_WORKERS_RE = /^@?all$/i;
const GATE_FAILED = {
  decision: "deny",
  reason:
    "Blocked by ignis-swarm: the Phase 4 reviewer gate failed, so a call that may start or switch a reviewer is refused.",
};

function noOpinion() {
  return { decision: "allow" };
}

function normalizeToolName(name) {
  return typeof name === "string" ? name.toLowerCase().replace(/[_\s-]/g, "") : "";
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isReadablePayload(value) {
  return isPlainObject(value) && Object.keys(value).length > 0;
}

function unwrapJsonLiteral(value) {
  if (typeof value !== "string") return value;
  const text = value.trim();
  if (text.length < 2 || !text.startsWith('"') || !text.endsWith('"')) return value;
  try {
    const parsed = JSON.parse(text);
    return typeof parsed === "string" ? parsed : value;
  } catch {
    return value;
  }
}

function normalizeArgs(payload) {
  const args = payload.toolCall?.args;
  if (!isPlainObject(args)) return;
  payload.toolCall.args = Object.fromEntries(Object.entries(args).map(([key, value]) => [key, unwrapJsonLiteral(value)]));
}

function readableText(value) {
  return typeof value === "string" ? value.trim() : "";
}

function mayStartReviewer(names) {
  const readable = names.map(readableText).filter(Boolean);
  return readable.length === 0 || readable.some((name) => REVIEWER_NAME_RE.test(name));
}

function subagentMayBeReviewer(args) {
  return mayStartReviewer([args?.TypeName, args?.typeName]);
}

function swarmMayTouchReviewer(args) {
  const action = readableText(args?.action).toLowerCase();
  if (action && action !== "add" && action !== "model") return false;
  if (action !== "add" && ALL_WORKERS_RE.test(readableText(args?.name))) return true;
  return mayStartReviewer([args?.name]);
}

async function evaluate(payload) {
  const tool = normalizeToolName(payload.toolCall?.name);
  if (tool === "invokesubagent") {
    try {
      const gate = await import("./subagent-gate.mjs");
      return await gate.evaluateSubagent(payload);
    } catch (err) {
      process.stderr.write(`ignis-swarm pre-tool-use: subagent gate failed: ${err?.message ?? err}\n`);
      return subagentMayBeReviewer(payload.toolCall.args) ? GATE_FAILED : null;
    }
  }
  if (tool === "swarm") {
    try {
      const gate = await import("./subagent-gate.mjs");
      return await gate.evaluateSwarm(payload);
    } catch (err) {
      process.stderr.write(`ignis-swarm pre-tool-use: swarm gate failed: ${err?.message ?? err}\n`);
      return swarmMayTouchReviewer(payload.toolCall.args) ? GATE_FAILED : null;
    }
  }
  if (tool === "runcommand") {
    return evaluateCommand(String(payload.toolCall?.args?.CommandLine || ""));
  }
  return null;
}

async function main() {
  const payload = readStdin();
  if (!isReadablePayload(payload)) {
    process.stderr.write("ignis-swarm pre-tool-use: unreadable hook payload\n");
    process.stdout.write(JSON.stringify(noOpinion()));
    return;
  }
  normalizeArgs(payload);
  const result = await evaluate(payload);
  process.stdout.write(JSON.stringify(result ?? noOpinion()));
}

main().catch((err) => {
  process.stderr.write(`ignis-swarm pre-tool-use: ${err?.message ?? err}\n`);
  process.stdout.write(JSON.stringify(noOpinion()));
});
