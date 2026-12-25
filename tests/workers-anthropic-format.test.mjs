import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  MessagesStream,
  readMessagesUsage,
  toChatAnswer,
  toMessagesRequest,
} from "../scripts/workers/anthropic-format.mjs";

const SPEC = { id: "claude-sonnet-5-6", maxOutputTokens: 64000, efforts: ["low", "medium", "high", "xhigh", "max"] };
const PLAIN_SPEC = { id: "claude-haiku-4-5", maxOutputTokens: 8000, efforts: null };
const MODEL = SPEC.id;
const MARK = { cache_control: { type: "ephemeral" } };
const THINKING = { type: "thinking", thinking: "", signature: "CAQSig+/=" };
const CALL_A = { type: "tool_use", id: "toolu_A", name: "get_code", input: { day: "Thursday" }, caller: { type: "direct" } };
const CALL_B = { type: "tool_use", id: "toolu_B", name: "get_code", input: { day: "monday" }, caller: { type: "direct" } };
const START_USAGE = {
  input_tokens: 8515,
  cache_creation_input_tokens: 30,
  cache_read_input_tokens: 700,
  output_tokens: 2,
  service_tier: "standard",
};
const USER = { role: "user", content: "Which day?" };

function store() {
  const entries = new Map();
  return { entries, get: (key) => entries.get(key), set: (key, value) => void entries.set(key, value) };
}

function ask(body, options = {}) {
  return toMessagesRequest(body, { spec: SPEC, effort: "high", isSideCall: false, reasoning: null, ...options });
}

function chatCall({ id, name, input }) {
  return { id, type: "function", function: { name, arguments: JSON.stringify(input) } };
}

function toolResult(id, content) {
  return { role: "tool", tool_call_id: id, content };
}

const line = (event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}       \n\n`;

function blockEvents(index, block) {
  const start = (content_block) => ({ type: "content_block_start", index, content_block });
  const delta = (type, field, value) => ({ type: "content_block_delta", index, delta: { type, [field]: value } });
  const stop = { type: "content_block_stop", index };
  if (block.type === "thinking") {
    return [
      start({ type: "thinking", thinking: "", signature: "" }),
      delta("thinking_delta", "thinking", block.thinking),
      delta("signature_delta", "signature", block.signature),
      stop,
    ];
  }
  if (block.type === "text") {
    return [
      start({ type: "text", text: "" }),
      delta("text_delta", "text", block.text.slice(0, 1)),
      delta("text_delta", "text", block.text.slice(1)),
      stop,
    ];
  }
  if (block.type === "tool_use") {
    const json = Object.keys(block.input).length > 0 ? JSON.stringify(block.input) : "";
    return [
      start({ ...block, input: {} }),
      delta("input_json_delta", "partial_json", ""),
      delta("input_json_delta", "partial_json", json.slice(0, 9)),
      delta("input_json_delta", "partial_json", json.slice(9)),
      stop,
    ];
  }
  return [start(block), stop];
}

function openingEvents(blocks) {
  return [
    { type: "message_start", message: { model: MODEL, id: "msg_1", role: "assistant", content: [], usage: START_USAGE } },
    { type: "ping" },
    ...blocks.flatMap((block, index) => blockEvents(index, block)),
  ];
}

function streamText(blocks, { stop = "end_turn", usage = { output_tokens: 124 } } = {}) {
  return [
    ...openingEvents(blocks),
    { type: "message_delta", delta: { stop_reason: stop, stop_sequence: null }, usage },
    { type: "message_stop" },
  ]
    .map(line)
    .join("");
}

function readStream(pieces, reasoning = null) {
  const stream = new MessagesStream({ model: MODEL, reasoning });
  const chunks = [...pieces.flatMap((piece) => stream.push(piece)), ...stream.end()];
  return { stream, chunks };
}

function join(chunks) {
  const message = { role: undefined, content: "", reasoning_content: "", tool_calls: [] };
  let finish = null;
  let usage;
  for (const chunk of chunks) {
    usage = chunk.usage ?? usage;
    for (const { delta, finish_reason } of chunk.choices ?? []) {
      finish = finish_reason ?? finish;
      message.role = delta.role ?? message.role;
      message.content += delta.content ?? "";
      message.reasoning_content += delta.reasoning_content ?? "";
      for (const { index, id, type, function: fn } of delta.tool_calls ?? []) {
        message.tool_calls[index] ??= { id, type, function: { name: fn.name, arguments: "" } };
        message.tool_calls[index].function.arguments += fn.arguments;
      }
    }
  }
  return { message, finish, usage };
}

function jsonAnswer(content, stop_reason = "end_turn", usage = { ...START_USAGE, output_tokens: 124 }) {
  return { model: MODEL, id: "msg_1", type: "message", role: "assistant", content, stop_reason, usage };
}

function countMarks(request) {
  return JSON.stringify(request).split('"cache_control"').length - 1;
}

describe("anthropic-format: the request", () => {
  it("translates system, tools, calls and parallel results, and passes no other field on", () => {
    const { request, carriesThinking } = ask({
      model: "agy-name",
      stream: true,
      stream_options: { include_usage: true },
      temperature: 0.2,
      top_p: 0.9,
      top_k: 3,
      reasoning_effort: "high",
      user: "someone",
      stop: "END",
      max_tokens: 900,
      tools: [
        { type: "function", function: { name: "get_code", description: "A word", parameters: { type: "object", properties: { day: {} } }, strict: true } },
        { type: "function", function: { name: "now" } },
      ],
      messages: [
        { role: "system", content: "Be brief." },
        { role: "system", content: [{ type: "text", text: "Be exact." }] },
        USER,
        { role: "assistant", content: "Two calls.", tool_calls: [chatCall(CALL_A), chatCall(CALL_B)] },
        toolResult("toolu_A", "pineapple"),
        toolResult("toolu_B", [{ type: "text", text: "mango" }]),
      ],
    });
    assert.deepEqual(request, {
      model: MODEL,
      max_tokens: 900,
      stream: true,
      system: [{ type: "text", text: "Be brief." }, { type: "text", text: "Be exact.", ...MARK }],
      messages: [
        { role: "user", content: [{ type: "text", text: "Which day?" }] },
        {
          role: "assistant",
          content: [
            { type: "text", text: "Two calls." },
            { type: "tool_use", id: "toolu_A", name: "get_code", input: { day: "Thursday" } },
            { type: "tool_use", id: "toolu_B", name: "get_code", input: { day: "monday" } },
          ],
        },
        {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "toolu_A", content: [{ type: "text", text: "pineapple" }] },
            { type: "tool_result", tool_use_id: "toolu_B", content: [{ type: "text", text: "mango" }], ...MARK },
          ],
        },
      ],
      tools: [
        { name: "get_code", description: "A word", input_schema: { type: "object", properties: { day: {} } } },
        { name: "now", input_schema: { type: "object" } },
      ],
      tool_choice: { type: "auto" },
      stop_sequences: ["END"],
      thinking: { type: "adaptive", display: "summarized" },
      output_config: { effort: "high" },
    });
    assert.equal(carriesThinking, false);
  });

  it("sends no empty text and keeps arguments that are not a JSON object as raw text", () => {
    const calls = ["[1]", "{\"day\":", "null"].map((args, index) => ({
      id: `toolu_${index}`,
      type: "function",
      function: { name: "get_code", arguments: args },
    }));
    const { request } = ask({
      messages: [
        { role: "system", content: "" },
        USER,
        { role: "assistant", content: null, tool_calls: calls },
        toolResult("toolu_0", ""),
        { role: "assistant", content: " " },
        USER,
      ],
    });
    assert.equal(request.system, undefined);
    assert.equal(request.messages.length, 4);
    assert.deepEqual(
      request.messages[1].content.map(({ type, input }) => [type, input]),
      [["tool_use", { arguments: "[1]" }], ["tool_use", { arguments: '{"day":' }], ["tool_use", { arguments: "null" }]],
    );
    assert.deepEqual(request.messages[2].content, [{ type: "tool_result", tool_use_id: "toolu_0" }]);
  });

  it("translates images and refuses a part it does not know", () => {
    const image = (url) => ({ type: "image_url", image_url: { url } });
    const { request } = ask({
      messages: [
        { role: "user", content: [image("data:image/png;base64,iVBOR"), image("https://example.com/a.png"), { type: "text", text: "Compare" }] },
      ],
    });
    assert.deepEqual(request.messages[0].content, [
      { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBOR" } },
      { type: "image", source: { type: "url", url: "https://example.com/a.png" } },
      { type: "text", text: "Compare", ...MARK },
    ]);
    assert.throws(() => ask({ messages: [{ role: "user", content: [{ type: "input_audio" }] }] }), /input_audio/);
  });

  for (const [name, options, expected] of [
    ["a chosen effort", {}, { thinking: { type: "adaptive", display: "summarized" }, output_config: { effort: "high" } }],
    ["no effort", { effort: null }, { thinking: { type: "adaptive", display: "summarized" } }],
    ["a side call", { isSideCall: true }, { output_config: { effort: "low" } }],
    ["a side call of a model without the level low", { spec: { ...SPEC, efforts: ["high", "max"] }, isSideCall: true }, { output_config: { effort: "high" } }],
    ["a model without levels", { spec: PLAIN_SPEC, effort: null }, {}],
    ["a side call of a model without levels", { spec: PLAIN_SPEC, effort: null, isSideCall: true }, {}],
  ]) {
    it(`sets thinking and effort for ${name}`, () => {
      const { request } = ask({ messages: [USER] }, options);
      const { thinking, output_config } = request;
      assert.deepEqual(JSON.parse(JSON.stringify({ thinking, output_config })), expected);
    });
  }

  for (const [name, limits, spec, expected] of [
    ["max_completion_tokens first", { max_completion_tokens: 500, max_tokens: 700 }, SPEC, 500],
    ["max_tokens next", { max_completion_tokens: null, max_tokens: 700 }, SPEC, 700],
    ["32000 without a limit", {}, SPEC, 32000],
    ["never above the model", { max_tokens: 90000 }, SPEC, 64000],
    ["the default never above the model", {}, PLAIN_SPEC, 8000],
    ["as asked when the model gives no limit", { max_tokens: 90000 }, { ...SPEC, maxOutputTokens: null }, 90000],
  ]) {
    it(`limits the tokens: ${name}`, () => {
      assert.equal(ask({ ...limits, messages: [USER] }, { spec }).request.max_tokens, expected);
    });
  }

  it("translates tool_choice, only with tools", () => {
    const tools = [{ type: "function", function: { name: "now", parameters: { type: "object" } } }];
    const choice = (body) => ask({ messages: [USER], ...body }).request.tool_choice;
    assert.deepEqual(choice({ tools, tool_choice: "none" }), { type: "none" });
    assert.deepEqual(choice({ tools, tool_choice: "required" }), { type: "auto" });
    assert.deepEqual(choice({ tools, tool_choice: { type: "function", function: { name: "now" } } }), { type: "auto" });
    assert.equal(choice({ tools: [], tool_choice: "none" }), undefined);
  });
});

describe("anthropic-format: the stream", () => {
  const blocks = [{ ...THINKING, thinking: "Tuesday + 100" }, { type: "text", text: "Zwei Wörter 🍍" }, CALL_A, CALL_B];
  const expected = {
    message: {
      role: "assistant",
      content: "Zwei Wörter 🍍",
      reasoning_content: "Tuesday + 100",
      tool_calls: [chatCall(CALL_A), chatCall(CALL_B)],
    },
    finish: "tool_calls",
    usage: {
      prompt_tokens: 9245,
      prompt_tokens_details: { cached_tokens: 700 },
      completion_tokens: 124,
      total_tokens: 9369,
    },
  };

  it("gives the same chat chunks wherever the text is cut", () => {
    const text = streamText(blocks, { stop: "tool_use" });
    const withoutTime = ({ chunks }) => chunks.map(({ created, ...chunk }) => chunk);
    const whole = withoutTime(readStream([text]));
    assert.deepEqual(join(whole), expected);
    assert.ok(whole.every(({ id, object, model }) => id === "msg_1" && object === "chat.completion.chunk" && model === MODEL));
    assert.ok(whole.at(-1).usage);
    for (let cut = 1; cut < text.length; cut += 1) {
      assert.deepEqual(withoutTime(readStream([text.slice(0, cut), text.slice(cut)])), whole, `cut at ${cut}`);
    }
    assert.deepEqual(withoutTime(readStream([text.replaceAll("\n", "\r\n")])), whole);
    assert.deepEqual(withoutTime(readStream([text.trimEnd()])), whole);
  });

  it("gives {} as the arguments of a call without input", () => {
    const { chunks } = readStream([streamText([{ ...CALL_A, input: {} }], { stop: "tool_use" })]);
    assert.equal(join(chunks).message.tool_calls[0].function.arguments, "{}");
  });

  it("gives the same message for an answer that is not streamed", () => {
    const streamed = store();
    const whole = store();
    readStream([streamText(blocks, { stop: "tool_use" })], streamed);
    const answer = toChatAnswer(jsonAnswer(blocks, "tool_use"), { reasoning: whole });
    assert.equal(answer.object, "chat.completion");
    assert.equal(answer.id, "msg_1");
    assert.equal(answer.model, MODEL);
    assert.deepEqual(answer.choices, [{ index: 0, message: expected.message, finish_reason: "tool_calls" }]);
    assert.deepEqual(answer.usage, expected.usage);
    assert.ok(whole.entries.size > 0);
    assert.deepEqual(whole.entries, streamed.entries);
  });

  it("keeps the usage apart, with the final numbers of message_delta", () => {
    const { stream } = readStream([
      streamText([{ type: "text", text: "ok" }], { usage: { input_tokens: 9000, cache_read_input_tokens: null, output_tokens: 8 } }),
    ]);
    assert.deepEqual(stream.usage, { inputTokens: 9000, cachedReadTokens: 700, cacheWriteTokens: 30, outputTokens: 8 });
    assert.deepEqual(readMessagesUsage({ input_tokens: 5, output_tokens: 2 }), {
      inputTokens: 5,
      cachedReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 2,
    });
    for (const missing of [undefined, null, {}, { input_tokens: 5 }]) assert.equal(readMessagesUsage(missing), null);
  });

  for (const [stop, finish] of [
    ["end_turn", "stop"],
    ["stop_sequence", "stop"],
    ["max_tokens", "length"],
    ["model_context_window_exceeded", "length"],
  ]) {
    it(`ends with ${finish} after ${stop}`, () => {
      const content = [{ type: "text", text: "Half" }];
      const { message, finish: streamed } = join(readStream([streamText(content, { stop })]).chunks);
      const answer = toChatAnswer(jsonAnswer(content, stop), { reasoning: null });
      assert.deepEqual([message.content, streamed], ["Half", finish]);
      assert.equal(answer.choices[0].finish_reason, finish);
    });
  }

  it("says that the model refused, and remembers nothing of it", () => {
    const reasoning = store();
    const { message, finish } = join(readStream([streamText([THINKING], { stop: "refusal" })], reasoning).chunks);
    const answer = toChatAnswer(jsonAnswer([THINKING], "refusal"), { reasoning });
    assert.deepEqual([message.content, finish], ["The model refused this request.", "stop"]);
    assert.equal(answer.choices[0].message.content, "The model refused this request.");
    assert.equal(answer.choices[0].finish_reason, "stop");
    assert.equal(reasoning.entries.size, 0);
  });

  it("gives an error event as an error chunk and stops there", () => {
    const reasoning = store();
    const text = openingEvents([THINKING, { type: "text", text: "Half" }]).map(line).join("");
    const error = line({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } });
    const { stream, chunks } = readStream([text, error, streamText([CALL_A])], reasoning);
    assert.deepEqual(chunks.at(-1), { error: { code: "overloaded_error", message: "Overloaded" } });
    assert.equal(chunks.filter((chunk) => chunk.error).length, 1);
    assert.equal(stream.failed, true);
    assert.equal(stream.usage, null);
    assert.equal(reasoning.entries.size, 0);
    assert.deepEqual(
      toChatAnswer({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } }, { reasoning }),
      { error: { code: "overloaded_error", message: "Overloaded" } },
    );
  });

  it("fails when the answer is cut or a line is not readable", () => {
    const text = openingEvents([{ type: "text", text: "Half" }]).map(line).join("");
    for (const pieces of [[], [text], [text, 'data: {"type":"mess'], [text, "data: {broken}\n"], [text, "data: 5\n", line({ type: "message_stop" })]]) {
      const reasoning = store();
      const { stream, chunks } = readStream(pieces, reasoning);
      assert.equal(chunks.at(-1).error.code, "incomplete_answer");
      assert.equal(stream.failed, true);
      assert.equal(stream.usage, null);
      assert.equal(reasoning.entries.size, 0);
    }
  });
});

describe("anthropic-format: the remembered blocks", () => {
  const blocks = [THINKING, { type: "text", text: "First. " }, { type: "redacted_thinking", data: "EmwK" }, { type: "text", text: "Second.\n" }, CALL_A, CALL_B];
  const results = [toolResult("toolu_A", "pineapple"), toolResult("toolu_B", "mango")];

  function remembered(content = blocks, stop = "tool_use") {
    const reasoning = store();
    readStream([streamText(content, { stop })], reasoning);
    return reasoning;
  }

  it("sends them back unchanged and in place, also when agy trims the text", () => {
    const assistant = { role: "assistant", content: "First. Second.", tool_calls: [chatCall(CALL_B), chatCall(CALL_A)] };
    const { request, carriesThinking } = ask({ messages: [USER, assistant, ...results] }, { reasoning: remembered() });
    assert.deepEqual(request.messages[1], { role: "assistant", content: blocks });
    assert.equal(carriesThinking, true);
  });

  it("finds an answer without calls by its text", () => {
    const content = [THINKING, { type: "text", text: "Done.\n" }];
    const { request } = ask(
      { messages: [USER, { role: "assistant", content: [{ type: "text", text: "Done." }] }, USER] },
      { reasoning: remembered(content, "end_turn") },
    );
    assert.deepEqual(request.messages[1].content, content);
  });

  it("builds the message from the chat text when the calls are not the same set", () => {
    const only = { role: "assistant", content: "First. Second.", tool_calls: [chatCall(CALL_A)] };
    const none = { role: "assistant", content: "First. Second." };
    const { request, carriesThinking } = ask(
      { messages: [USER, only, results[0], none, USER] },
      { reasoning: remembered() },
    );
    assert.deepEqual(request.messages[1].content.map(({ type }) => type), ["text", "tool_use"]);
    assert.deepEqual(request.messages[3].content, [{ type: "text", text: "First. Second." }]);
    assert.equal(carriesThinking, false);
  });

  it("does not mix an answer without calls with a later one of the same text", () => {
    const reasoning = remembered([THINKING, { type: "text", text: "Reading." }], "end_turn");
    readStream([streamText([{ type: "text", text: "Reading." }, CALL_A], { stop: "tool_use" })], reasoning);
    const { carriesThinking } = ask({ messages: [USER, { role: "assistant", content: "Reading." }, USER] }, { reasoning });
    assert.equal(carriesThinking, true);
  });

  it("remembers no block that the provider would refuse", () => {
    const unsigned = remembered([{ ...THINKING, signature: "" }, { type: "text", text: "Half" }], "max_tokens");
    assert.equal(unsigned.entries.size, 0);

    const cut = store();
    const events = openingEvents([THINKING, CALL_A]).filter(({ delta }) => !delta?.partial_json?.endsWith("}"));
    const ending = [{ type: "message_delta", delta: { stop_reason: "max_tokens" }, usage: { output_tokens: 9 } }, { type: "message_stop" }];
    readStream([[...events, ...ending].map(line).join("")], cut);
    assert.equal(cut.entries.size, 0);

    const blank = remembered([THINKING, { type: "text", text: "\n" }, CALL_A]);
    assert.deepEqual(JSON.parse(blank.get("toolu_A")), [THINKING, CALL_A]);
  });

  it("marks only the last system block and the last message over ten turns, never what is remembered", () => {
    const reasoning = store();
    const messages = [{ role: "system", content: "One" }, { role: "system", content: "Two" }, USER];
    const turns = [];
    for (let turn = 0; turn < 10; turn += 1) {
      const { request } = ask({ messages }, { reasoning });
      assert.equal(countMarks(request), 2);
      assert.deepEqual(request.system[1].cache_control, MARK.cache_control);
      assert.deepEqual(request.messages.at(-1).content.at(-1).cache_control, MARK.cache_control);
      const sent = request.messages.filter(({ role }) => role === "assistant").map(({ content }) => content);
      assert.deepEqual(sent, turns);

      const content = [{ ...THINKING, signature: `sig${turn}` }, { ...CALL_A, id: `toolu_${turn}` }];
      turns.push(content);
      const answer = toChatAnswer(jsonAnswer(content, "tool_use"), { reasoning });
      messages.push(answer.choices[0].message, toolResult(`toolu_${turn}`, "word"));
    }
    const before = new Map(reasoning.entries);
    const { request } = ask({ messages: messages.slice(0, -1) }, { reasoning });
    assert.deepEqual(request.messages.at(-1).content.at(-1), { ...turns.at(-1).at(-1), ...MARK });
    assert.deepEqual(reasoning.entries, before);
  });

  it("puts no mark on a thinking block", () => {
    const content = [{ type: "text", text: "Done." }, THINKING];
    const { request } = ask(
      { messages: [USER, { role: "assistant", content: "Done." }] },
      { reasoning: remembered(content, "end_turn") },
    );
    assert.deepEqual(request.messages[1].content, content);
  });
});

describe("anthropic-format: events out of the ordinary", () => {
  const START = openingEvents([])[0];
  const STOP = { type: "message_stop" };
  const ending = (stop_reason, usage = { output_tokens: 9 }) => [{ type: "message_delta", delta: { stop_reason }, usage }, STOP];
  const read = (events, reasoning) => readStream([events.map(line).join("")], reasoning);
  const serverCall = (index) => [
    { type: "content_block_start", index, content_block: { type: "server_tool_use", id: `srv_${index}`, name: "web_search", input: {} } },
    { type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: '{"query":"x"}' } },
    { type: "content_block_stop", index },
  ];

  it("ignores the input of a block that is not a call of agy, before and after a call", () => {
    const { stream, chunks } = read([START, ...serverCall(0), ...blockEvents(1, CALL_A), ...serverCall(2), ...ending("tool_use")]);
    assert.equal(stream.failed, false);
    assert.deepEqual(join(chunks).message.tool_calls, [chatCall(CALL_A)]);
  });

  it("does not remember an answer with a call that never stopped", () => {
    const reasoning = store();
    const events = [...openingEvents([THINKING]), ...blockEvents(1, CALL_A).slice(0, -1), ...blockEvents(2, CALL_B), ...ending("tool_use")];
    const { stream } = read(events, reasoning);
    assert.equal(stream.failed, false);
    assert.equal(reasoning.entries.size, 0);
  });

  for (const [name, event] of [
    ["message_start without message", { type: "message_start" }],
    ["a text delta for a block that never started", { type: "content_block_delta", index: 7, delta: { type: "text_delta", text: "x" } }],
    ["an input delta for a block that never started", { type: "content_block_delta", index: 7, delta: { type: "input_json_delta", partial_json: "{}" } }],
    ["a stop for a block that never started", { type: "content_block_stop", index: 7 }],
    ["content_block_start without content_block", { type: "content_block_start", index: 1 }],
    ["content_block_delta without delta", { type: "content_block_delta", index: 0 }],
    ["message_delta without delta", { type: "message_delta" }],
  ]) {
    it(`ends as an error after ${name}`, () => {
      const reasoning = store();
      const { stream, chunks } = read([...openingEvents([{ type: "text", text: "Half" }]), event, ...ending("end_turn")], reasoning);
      assert.equal(stream.failed, true);
      assert.equal(chunks.filter(({ error }) => error).length, 1);
      assert.equal(chunks.at(-1).error.code, "incomplete_answer");
      assert.equal(reasoning.entries.size, 0);
    });
  }

  it("reads blocks that start without their empty fields", () => {
    const reasoning = store();
    const bare = [{ ...THINKING, thinking: "Hm" }, { type: "text", text: "Done." }];
    const events = bare.flatMap((block, index) =>
      blockEvents(index, block).map((event) => (event.content_block ? { ...event, content_block: { type: block.type } } : event)),
    );
    const emptyText = [{ type: "content_block_start", index: 2, content_block: { type: "text" } }, { type: "content_block_stop", index: 2 }];
    const { stream, chunks } = read([START, ...events, ...emptyText, ...ending("end_turn")], reasoning);
    const { message } = join(chunks);
    assert.equal(stream.failed, false);
    assert.deepEqual([message.reasoning_content, message.content], ["Hm", "Done."]);
    assert.deepEqual([...reasoning.entries.values()].map((value) => JSON.parse(value)), [bare]);
  });

  it("keeps the usage of the first message_delta when a second one has only some fields", () => {
    const first = { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { input_tokens: 9000, output_tokens: 50 } };
    const second = { type: "message_delta", delta: {}, usage: { output_tokens: 60 } };
    const { stream } = read([...openingEvents([{ type: "text", text: "ok" }]), first, second, STOP]);
    assert.deepEqual(stream.usage, { inputTokens: 9000, cachedReadTokens: 700, cacheWriteTokens: 30, outputTokens: 60 });
  });

  it("gives the role first, then the deltas, the finish_reason and the usage", () => {
    const { chunks } = readStream([streamText([{ type: "text", text: "ok" }, CALL_A], { stop: "tool_use" })]);
    const finishes = chunks.map(({ choices }) => choices[0]?.finish_reason);
    assert.deepEqual(chunks[0].choices[0].delta, { role: "assistant" });
    assert.ok(finishes.slice(0, -2).every((reason) => reason === null));
    assert.equal(finishes.at(-2), "tool_calls");
    assert.deepEqual(chunks.at(-2).choices[0].delta, {});
    assert.deepEqual(chunks.at(-1).choices, []);
    assert.ok(chunks.slice(0, -1).every((chunk) => !("usage" in chunk)));
    assert.equal(chunks.at(-1).usage.completion_tokens, 124);
  });

  it("gives no usage when the provider reports none", () => {
    const { stream, chunks } = read([...openingEvents([{ type: "text", text: "ok" }]), ...ending("end_turn", undefined).map(({ usage, ...event }) => event)]);
    assert.equal(stream.usage, null);
    assert.equal(chunks.at(-1).choices[0].finish_reason, "stop");
    assert.ok(chunks.every((chunk) => !("usage" in chunk)));
    const { usage, ...json } = jsonAnswer([{ type: "text", text: "ok" }]);
    assert.equal("usage" in toChatAnswer(json, { reasoning: null }), false);
  });

  it("counts the answers it found and those it did not", () => {
    const counts = { hits: 0, misses: 0 };
    const reasoning = { ...store(), recordHit: () => void (counts.hits += 1), recordMiss: () => void (counts.misses += 1) };
    readStream([streamText([THINKING, CALL_A, CALL_B], { stop: "tool_use" })], reasoning);
    const known = { role: "assistant", content: null, tool_calls: [chatCall(CALL_A), chatCall(CALL_B)] };
    ask({ messages: [USER, known, USER, { role: "assistant", content: "Unknown" }, { role: "assistant", content: "Other" }] }, { reasoning });
    assert.deepEqual(counts, { hits: 1, misses: 2 });
  });

  it("puts the refusal on its own line after partial text", () => {
    const content = [{ type: "text", text: "Half" }];
    const { message } = join(readStream([streamText(content, { stop: "refusal" })]).chunks);
    const answer = toChatAnswer(jsonAnswer(content, "refusal"), { reasoning: null });
    assert.equal(message.content, "Half\n\nThe model refused this request.");
    assert.equal(answer.choices[0].message.content, message.content);
  });
});
