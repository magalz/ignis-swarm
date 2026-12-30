import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { mk } from "../helpers.mjs";
import { listProviderModels } from "../../scripts/workers/provider-models.mjs";
import { providerOf } from "../../scripts/workers/providers/index.mjs";

export const KEY = "sk-invented-go-key-0123456789";
export const USAGE_PATH = "/inference/go/v1/usage";
export const GO_LIST = "/inference/go/v1/models";
export const PAID_LIST = "/inference/v1/models";
export const GO_CHAT = "/inference/go/openai/v1/chat/completions";
export const PAID_CHAT = "/inference/openai/v1/chat/completions";
export const PLAN = { id: "opencode-go", label: "OpenCode Go" };

export const listed = (id) => ({
  id,
  name: id,
  type: "chat",
  modalities: { output: ["text"] },
  capabilities: { tools: { supported: true } },
  cost: { text: { input: { price: 1 }, output: { price: 2 } } },
  api: { "chat-completions": {} },
});
export const listOf = (...ids) => ({ json: { object: "list", data: ids.map(listed) } });

export const ok = (resetsAt) => ({ status: "ok", percent: 30, resetsAt });
export const reached = (resetsAt) => ({ status: "rate-limited", percent: 100, resetsAt });
export const SOON = "2026-11-21T15:00:00.000Z";
export const MONDAY = "2026-11-23T00:00:00.000Z";
export const NEXT_MONTH = "2026-12-01T00:00:00.000Z";
export const usageOf = (patch) => ({ json: { usage: { rolling: ok(SOON), weekly: ok(MONDAY), monthly: ok(NEXT_MONTH), ...patch } } });
export const HAS_GO = usageOf();
export const NO_GO = { status: 403, json: { type: "error", error: { type: "EntitlementError", message: "OpenCode Go subscription required." } } };
export const NO_BALANCE = { error: { type: "invalid_request_error", message: "Your balance is empty. Add balance at https://opencode.ai/console/org_EXAMPLE" } };
export const CHAT_OK = { json: { choices: [{ index: 0, message: { role: "assistant", content: "ok" } }] } };

/** OpenCode on loopback, with an answer for each path; `current` can be changed while it runs. It ends with the test. */
export async function openCode(t, answers = {}) {
  const requests = [];
  const current = {
    [USAGE_PATH]: HAS_GO,
    [GO_LIST]: listOf("only-go", "in-both"),
    [PAID_LIST]: listOf("in-both", "only-paid"),
    [GO_CHAT]: CHAT_OK,
    [PAID_CHAT]: CHAT_OK,
    ...answers,
  };
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({ method: req.method, url: req.url, headers: req.headers });
    const answer = current[req.url] ?? { status: 404 };
    if (answer === "hang") return;
    if (answer === "drop") {
      req.socket.destroy();
      return;
    }
    res.writeHead(answer.status ?? 200, { "Content-Type": answer.type ?? "application/json" });
    res.end(answer.raw ?? JSON.stringify(answer.json ?? {}));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  const entry = { ...providerOf("opencode"), baseUrl: `http://127.0.0.1:${server.address().port}` };
  const entryOf = () => entry;
  return {
    current,
    entry,
    entryOf,
    requests,
    urls: () => requests.map(({ url }) => url),
    chats: () => requests.map(({ url }) => url).filter((url) => url.endsWith("/chat/completions")),
    list: (options = {}) => listProviderModels("opencode", { apiKey: KEY, env: {}, entryOf, ...options }),
  };
}

/** Sends what this process asks of opencode.ai to `server`. */
export function redirectFetch(t, server) {
  const native = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (url, init) => native(String(url).replace("https://opencode.ai", server.entry.baseUrl), init));
}

/** The environment that does the same in another process. */
export function redirectedEnv(t, server) {
  const file = path.join(mk(t, "ignis-opencode-preload-"), "redirect.mjs");
  fs.writeFileSync(
    file,
    `const native = globalThis.fetch;
globalThis.fetch = (url, init) => native(String(url).replace("https://opencode.ai", ${JSON.stringify(server.entry.baseUrl)}), init);
`,
  );
  return { NODE_OPTIONS: `--import=${pathToFileURL(file).href}`, OPENCODE_API_KEY: KEY };
}
