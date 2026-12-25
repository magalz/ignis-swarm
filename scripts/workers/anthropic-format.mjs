import { reasoningKeys } from "./providers/deepseek.mjs";

const DEFAULT_MAX_TOKENS = 32_000;
const SIDE_CALL_EFFORT = "low";
const REFUSAL = "The model refused this request.";
const EMPTY_FIELDS = { text: { text: "" }, thinking: { thinking: "", signature: "" } };
const FINISH_REASONS = new Map([
  ["tool_use", "tool_calls"],
  ["max_tokens", "length"],
  ["model_context_window_exceeded", "length"],
]);

function parseJson(raw) {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function parseObject(raw) {
  const value = parseJson(raw);
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}

function isThinking({ type }) {
  return type === "thinking" || type === "redacted_thinking";
}

function isBlank({ type, text }) {
  return type === "text" && !text.trim();
}

function imageBlock(url) {
  const [prefix, mediaType] = url.match(/^data:([^;,]+)[^,]*;base64,/i) ?? [];
  const source = prefix
    ? { type: "base64", media_type: mediaType, data: url.slice(prefix.length) }
    : { type: "url", url };
  return { type: "image", source };
}

function toBlock(part) {
  if (typeof part?.text === "string") return { type: "text", text: part.text };
  if (typeof part?.image_url?.url === "string") return imageBlock(part.image_url.url);
  throw new Error(`A message has a part that cannot be sent to this model: ${String(part?.type)}`);
}

function toBlocks(content) {
  const parts = typeof content === "string" ? [{ text: content }] : (content ?? []);
  return parts.map(toBlock).filter((block) => !isBlank(block));
}

function toToolResult({ tool_call_id, content }) {
  const blocks = toBlocks(content);
  return { type: "tool_result", tool_use_id: tool_call_id, ...(blocks.length > 0 && { content: blocks }) };
}

function toToolUse({ id, function: { name, arguments: raw } }) {
  return { type: "tool_use", id, name, input: parseObject(raw) ?? { arguments: raw } };
}

function toTool({ function: { name, description, parameters } }) {
  return { name, ...(description && { description }), input_schema: { type: "object", ...parameters } };
}

function answerKeys(message) {
  return reasoningKeys(message.tool_calls?.length > 0 ? { tool_calls: message.tool_calls } : message);
}

function hasSameCalls(blocks, calls) {
  const wanted = new Set(calls.map(({ id }) => id));
  const known = blocks.filter(({ type }) => type === "tool_use");
  return known.length === wanted.size && known.every(({ id }) => wanted.has(id));
}

function recallBlocks(message, reasoning) {
  for (const key of answerKeys(message)) {
    const blocks = parseJson(reasoning.get(key));
    if (blocks && hasSameCalls(blocks, message.tool_calls ?? [])) {
      reasoning.recordHit?.();
      return blocks;
    }
  }
  reasoning.recordMiss?.();
  return null;
}

function rememberAnswer({ blocks, message, stopReason, reasoning }) {
  const isUnsigned = blocks.some(({ type, signature }) => type === "thinking" && !signature);
  if (!reasoning || isUnsigned || stopReason === "refusal") return;
  const value = JSON.stringify(blocks.filter((block) => !isBlank(block)));
  for (const key of answerKeys(message)) {
    reasoning.set(key, value);
  }
}

function toAssistantBlocks(message, reasoning) {
  const known = reasoning && recallBlocks(message, reasoning);
  return known ?? [...toBlocks(message.content), ...(message.tool_calls ?? []).map(toToolUse)];
}

function toMessages(chatMessages, reasoning) {
  const messages = [];
  let results = null;
  for (const message of chatMessages) {
    if (message.role === "tool") {
      if (!results) {
        results = [];
        messages.push({ role: "user", content: results });
      }
      results.push(toToolResult(message));
      continue;
    }
    results = null;
    const isAssistant = message.role === "assistant";
    const content = isAssistant ? toAssistantBlocks(message, reasoning) : toBlocks(message.content);
    if (content.length > 0) messages.push({ role: isAssistant ? "assistant" : "user", content });
  }
  return messages;
}

function markLast(blocks) {
  const last = blocks.at(-1);
  if (!last || isThinking(last)) return blocks;
  return [...blocks.slice(0, -1), { ...last, cache_control: { type: "ephemeral" } }];
}

function isSystem({ role }) {
  return role === "system" || role === "developer";
}

export function toMessagesRequest(body, { spec, effort, isSideCall, reasoning }) {
  const chatMessages = body.messages ?? [];
  const system = chatMessages.filter(isSystem).flatMap(({ content }) => toBlocks(content));
  const messages = toMessages(chatMessages.filter((message) => !isSystem(message)), reasoning);
  const carriesThinking = messages.some(({ content }) => content.some(isThinking));
  const last = messages.pop();
  if (last) messages.push({ ...last, content: markLast(last.content) });

  const asked = body.max_completion_tokens ?? body.max_tokens ?? DEFAULT_MAX_TOKENS;
  const request = { model: spec.id, max_tokens: Math.min(asked, spec.maxOutputTokens ?? asked), messages };
  if (body.stream) request.stream = true;
  if (system.length > 0) request.system = markLast(system);
  if (body.tools?.length > 0) {
    request.tools = body.tools.map(toTool);
    request.tool_choice = { type: body.tool_choice === "none" ? "none" : "auto" };
  }
  if (body.stop?.length > 0) request.stop_sequences = [body.stop].flat();
  if (spec.efforts) {
    const lowest = spec.efforts.includes(SIDE_CALL_EFFORT) ? SIDE_CALL_EFFORT : spec.efforts[0];
    const level = isSideCall ? lowest : effort;
    if (!isSideCall) request.thinking = { type: "adaptive", display: "summarized" };
    if (level) request.output_config = { effort: level };
  }
  return { request, carriesThinking };
}

export function readMessagesUsage(usage) {
  if (!Number.isFinite(usage?.input_tokens) || !Number.isFinite(usage.output_tokens)) return null;
  return {
    inputTokens: usage.input_tokens,
    cachedReadTokens: usage.cache_read_input_tokens ?? 0,
    cacheWriteTokens: usage.cache_creation_input_tokens ?? 0,
    outputTokens: usage.output_tokens,
  };
}

function toChatUsage({ inputTokens, cachedReadTokens, cacheWriteTokens, outputTokens }) {
  const promptTokens = inputTokens + cachedReadTokens + cacheWriteTokens;
  return {
    prompt_tokens: promptTokens,
    prompt_tokens_details: { cached_tokens: cachedReadTokens },
    completion_tokens: outputTokens,
    total_tokens: promptTokens + outputTokens,
  };
}

function joinText(blocks, field) {
  return blocks.filter(({ type }) => type === field).map((block) => block[field]).join("");
}

function refusalText(blocks, stopReason) {
  if (stopReason !== "refusal") return "";
  return joinText(blocks, "text") ? `\n\n${REFUSAL}` : REFUSAL;
}

function toChatMessage(blocks, stopReason) {
  const thinking = joinText(blocks, "thinking");
  const calls = blocks.filter(({ type }) => type === "tool_use");
  return {
    role: "assistant",
    content: joinText(blocks, "text") + refusalText(blocks, stopReason),
    ...(thinking && { reasoning_content: thinking }),
    ...(calls.length > 0 && {
      tool_calls: calls.map(({ id, name, input }) => ({
        id,
        type: "function",
        function: { name, arguments: JSON.stringify(input) },
      })),
    }),
  };
}

function finishReason(stopReason) {
  return FINISH_REASONS.get(stopReason) ?? "stop";
}

function now() {
  return Math.floor(Date.now() / 1000);
}

function toChatError(error) {
  return {
    error: {
      code: error?.type ?? "incomplete_answer",
      message: error?.message ?? "The provider did not give a complete answer.",
    },
  };
}

export function toChatAnswer(json, { reasoning }) {
  if (!Array.isArray(json?.content)) return toChatError(json?.error);
  const { id, model, content: blocks, stop_reason: stopReason } = json;
  const message = toChatMessage(blocks, stopReason);
  const usage = readMessagesUsage(json.usage);
  rememberAnswer({ blocks, message, stopReason, reasoning });
  return {
    id,
    object: "chat.completion",
    created: now(),
    model,
    choices: [{ index: 0, message, finish_reason: finishReason(stopReason) }],
    ...(usage && { usage: toChatUsage(usage) }),
  };
}

export class MessagesStream {
  usage = null;
  failed = false;
  #reasoning;
  #head;
  #pending = "";
  #reportedUsage = {};
  #stopReason = null;
  #blocks = [];
  #calls = new Map();
  #isDone = false;

  constructor({ model, reasoning }) {
    this.#reasoning = reasoning;
    this.#head = { id: null, object: "chat.completion.chunk", created: now(), model };
  }

  push(text) {
    const lines = (this.#pending + text).split("\n");
    this.#pending = lines.pop();
    return lines.flatMap((line) => this.#readLine(line));
  }

  end() {
    const chunks = this.#readLine(this.#pending);
    this.#pending = "";
    return this.#isDone ? chunks : [...chunks, ...this.#fail()];
  }

  #readLine(line) {
    if (this.#isDone || !line.startsWith("data:")) return [];
    try {
      return this.#readEvent(parseObject(line.slice(5)));
    } catch {
      return this.#fail();
    }
  }

  #readEvent(event) {
    switch (event.type) {
      case "message_start":
        this.#head.id = event.message.id;
        this.#reportedUsage = event.message.usage ?? {};
        return [this.#chunk({ role: "assistant" })];
      case "content_block_start":
        return this.#startBlock(event);
      case "content_block_delta":
        return this.#readDelta(event);
      case "content_block_stop":
        return this.#stopBlock(event);
      case "message_delta":
        this.#stopReason = event.delta.stop_reason ?? this.#stopReason;
        this.#readUsage(event.usage);
        return [];
      case "message_stop":
        return this.#finish();
      case "error":
        return this.#fail(event.error);
      default:
        return [];
    }
  }

  #startBlock({ index, content_block: block }) {
    this.#blocks[index] = { type: block.type, ...EMPTY_FIELDS[block.type], ...block };
    if (block.type === "text") return this.#textChunks("content", block.text);
    if (block.type !== "tool_use") return [];
    const call = { index: this.#calls.size, json: "", isWhole: false };
    this.#calls.set(index, call);
    const { id, name } = block;
    return [this.#chunk({ tool_calls: [{ index: call.index, id, type: "function", function: { name, arguments: "" } }] })];
  }

  #readDelta({ index, delta }) {
    const block = this.#blocks[index];
    if (!block) return this.#fail();
    const call = this.#calls.get(index);
    switch (delta.type) {
      case "text_delta":
        block.text += delta.text;
        return this.#textChunks("content", delta.text);
      case "thinking_delta":
        block.thinking += delta.thinking;
        return this.#textChunks("reasoning_content", delta.thinking);
      case "signature_delta":
        block.signature += delta.signature;
        return [];
      case "input_json_delta":
        if (!call) return [];
        call.json += delta.partial_json;
        return this.#argumentChunks(call, delta.partial_json);
      default:
        return [];
    }
  }

  #stopBlock({ index }) {
    const block = this.#blocks[index];
    if (!block) return this.#fail();
    const call = this.#calls.get(index);
    if (!call) return [];
    const input = call.json ? parseObject(call.json) : block.input;
    call.isWhole = input !== null;
    if (call.isWhole) block.input = input;
    return call.json ? [] : this.#argumentChunks(call, JSON.stringify(input));
  }

  #readUsage(usage) {
    const given = Object.entries(usage ?? {}).filter(([, value]) => value !== null);
    if (given.length === 0) return;
    this.#reportedUsage = { ...this.#reportedUsage, ...Object.fromEntries(given) };
    this.usage = readMessagesUsage(this.#reportedUsage);
  }

  #finish() {
    this.#isDone = true;
    const stopReason = this.#stopReason;
    const blocks = this.#blocks;
    if ([...this.#calls.values()].every(({ isWhole }) => isWhole)) {
      rememberAnswer({ blocks, message: toChatMessage(blocks, stopReason), stopReason, reasoning: this.#reasoning });
    }
    return [
      ...this.#textChunks("content", refusalText(blocks, stopReason)),
      this.#chunk({}, finishReason(stopReason)),
      ...(this.usage ? [{ ...this.#head, choices: [], usage: toChatUsage(this.usage) }] : []),
    ];
  }

  #fail(error) {
    this.#isDone = true;
    this.failed = true;
    return [toChatError(error)];
  }

  #textChunks(field, text) {
    return text ? [this.#chunk({ [field]: text })] : [];
  }

  #argumentChunks(call, text) {
    return text ? [this.#chunk({ tool_calls: [{ index: call.index, function: { arguments: text } }] })] : [];
  }

  #chunk(delta, finish_reason = null) {
    return { ...this.#head, choices: [{ index: 0, delta, finish_reason }] };
  }
}
