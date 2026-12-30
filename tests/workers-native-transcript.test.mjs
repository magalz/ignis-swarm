import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { BoardAggregator } from "../scripts/workers/board-aggregator.mjs";
import { MAX_DIFF_PREVIEW_BYTES, MAX_EVENTS_PER_WORKER, MAX_SNAPSHOT_BYTES } from "../scripts/workers/constants.mjs";
import { readNativeSwarmSnapshot } from "../scripts/workers/native-swarm.mjs";
import { mk } from "./helpers.mjs";

const SECRET = "sk-invented-0123456789abcdef";
const NOTE = "From the file edits of this worker. Changes made through the terminal are not included.";
const MB = 1024 * 1024;

const at = (second) => new Date(Date.UTC(2026, 11, 30, 12, 0, second)).toISOString();
const encodeArgs = (args) => Object.fromEntries(Object.entries(args).map(([key, value]) => [key, JSON.stringify(value)]));
const planner = (step, { calls = [], second = step, ...fields } = {}) => ({
  step_index: step,
  source: "MODEL",
  type: "PLANNER_RESPONSE",
  status: "DONE",
  created_at: at(second),
  ...fields,
  ...(calls.length > 0 ? { tool_calls: calls.map(([name, args]) => ({ name, args: encodeArgs(args) })) } : {}),
});
const generic = (step, content, { second = step, ...fields } = {}) => ({
  step_index: step,
  source: "MODEL",
  type: "GENERIC",
  status: "DONE",
  created_at: at(second),
  content: `Created At: ${at(second)}\nCompleted At: ${at(second)}\n${content}`,
  ...fields,
});
const TASKS = "conv-w1/task-";
const inBackground = (step, task) =>
  generic(step, `Tool is running as a background task with task id: ${TASKS}${task}\nYou will be told when it ends.`, { status: "RUNNING" });
const messageOf = (sender, content) =>
  `[Message] timestamp=2026-12-30T12:00:30Z sender=${sender} priority=MESSAGE_PRIORITY_HIGH content=${content}`;
const endOf = (task, text) => messageOf(`${TASKS}${task}`, `Task id "${TASKS}${task}" finished with result:\n${text}`);
const hostMessage = (step, ...messages) => ({
  step_index: step,
  source: "SYSTEM",
  type: "SYSTEM_MESSAGE",
  status: "DONE",
  created_at: at(step),
  content: [
    "The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.",
    "",
    "<SYSTEM_MESSAGE>",
    ...messages,
    "</SYSTEM_MESSAGE>",
  ].join("\n"),
});
const jsonl = (lines) => lines.map((line) => (typeof line === "string" ? line : JSON.stringify(line)) + "\n").join("");

function openSwarm(t, { posts = [], member = {} } = {}) {
  const root = mk(t, "ignis-native-transcript-");
  const brainDir = path.join(root, "brain");
  const swarmDir = path.join(brainDir, "swarm-a", ".system_generated", "swarm");
  const logs = path.join(brainDir, "conv-w1", ".system_generated", "logs");
  fs.mkdirSync(swarmDir, { recursive: true });
  fs.mkdirSync(logs, { recursive: true });
  const members = { w1: { phase: "RUNNING", wake_mode: "working", workspace_mode: "inherit", conversation_id: "conv-w1", ...member } };
  fs.writeFileSync(path.join(swarmDir, "members.json"), JSON.stringify({ title: "Demo", members }));
  fs.writeFileSync(path.join(swarmDir, "board.jsonl"), jsonl(posts));
  const full = path.join(logs, "transcript_full.jsonl");
  return {
    root,
    brainDir,
    full,
    short: path.join(logs, "transcript.jsonl"),
    write: (lines) => fs.writeFileSync(full, jsonl(lines)),
    append: (lines) => fs.appendFileSync(full, jsonl(lines)),
    read: (options = {}) => readNativeSwarmSnapshot({ brainDir, selectedId: "native:w1", secrets: [SECRET], ...options }).selected,
  };
}

const brief = (event) => {
  if (event.seq !== undefined) return `post ${event.seq}`;
  if (event.type === "tool_call") return `call ${event.data.title}`;
  if (event.type === "tool_update") return `result ${event.data.status}`;
  return `${event.type} ${event.data.text}`;
};
const feedOf = (selected) => selected.events.map(brief);
const callsOf = (selected) => selected.events.filter((event) => event.type === "tool_call");
const resultOf = (selected, call) =>
  selected.events.find((event) => event.type === "tool_update" && event.data.toolCallId === call.data.toolCallId);

describe("the feed of a native worker", () => {
  it("shows text, a call that runs and, after an append, its result, in order of time with the board posts", (t) => {
    const swarm = openSwarm(t, {
      posts: [
        { seq: 1, agent: "coordinator", text: "@w1 please fix the parser", time: "2026-12-30 12:00:00Z" },
        { seq: 2, agent: "w1", text: "The parser is fixed", time: "2026-12-30 12:00:20Z" },
      ],
    });
    swarm.write([
      { step_index: 0, type: "SYSTEM_MESSAGE", status: "DONE", created_at: at(0), content: "host text" },
      planner(1, { thinking: "Look first", content: "I read the parser", calls: [["view_file", { Path: "D:\\repo\\a.js", WaitMsBeforeAsync: 5000 }]] }),
    ]);
    const before = swarm.read();
    assert.deepEqual(feedOf(before), ["post 1", "thought Look first", "message I read the parser", "call view_file", "post 2"]);
    const [call] = callsOf(before);
    assert.equal(call.data.status, "in_progress");
    assert.deepEqual(call.data.locations, [{ path: "D:\\repo\\a.js" }]);
    assert.deepEqual(call.data.rawInput, { Path: "D:\\repo\\a.js", WaitMsBeforeAsync: "5000" });
    assert.equal(call.ts, at(1));

    swarm.append([
      generic(2, "line one\nline two"),
      planner(3, { input_tokens: 10, output_tokens: 2 }),
      planner(4, { calls: [["update_focus", { Focus: "x" }], ["post_message", { Text: "The parser is fixed" }], ["update_steps", { Steps: [] }]] }),
      generic(5, "ok"),
      generic(6, "posted"),
      generic(7, "ok"),
    ]);
    const after = swarm.read();
    assert.deepEqual(feedOf(after), [
      "post 1", "thought Look first", "message I read the parser", "call view_file", "result completed", "post 2",
    ]);
    assert.equal(resultOf(after, call).data.content, "line one\nline two");
    const ids = (selected) => selected.events.map((event) => event.id ?? event.seq);
    assert.deepEqual(ids(after).filter((id) => ids(before).includes(id)), ids(before), "the ids are stable");
    assert.equal(new Set(ids(after)).size, after.events.length);
    assert.ok(after.events.every((event) => event.seq === undefined || event.id === undefined));
  });

  it("shows what the user typed, named as the user", (t) => {
    const swarm = openSwarm(t);
    swarm.write([{ step_index: 0, source: "USER", type: "USER_INPUT", status: "DONE", created_at: at(0), content: "Stop after the tests" }]);
    const [event] = swarm.read().events;
    assert.deepEqual([event.type, event.agent, event.data], ["message", "user", { text: "Stop after the tests" }]);
  });

  it("puts each result of parallel calls at its own call, with its status", (t) => {
    const swarm = openSwarm(t);
    swarm.write([
      planner(4, {
        calls: [
          ["run_command", { CommandLine: "npm test" }],
          ["view_file", { Path: "/repo/none.js" }],
          ["run_command", { CommandLine: "npm start" }],
          ["view_file", { Path: "/repo/late.js" }],
        ],
      }),
      generic(7, "task 1 is in the background", { status: "RUNNING" }),
      generic(6, "", { status: "ERROR", error: "no such file" }),
      generic(5, "12 passed"),
      generic(8, "", { status: "CANCELED" }),
    ]);
    const selected = swarm.read();
    const shown = callsOf(selected).map((call) => {
      const { status, content } = resultOf(selected, call).data;
      return [call.data.title, status, content];
    });
    assert.deepEqual(shown, [
      ["run_command npm test", "completed", "12 passed"],
      ["view_file", "failed", "no such file"],
      ["run_command npm start", "background", "task 1 is in the background"],
      ["view_file", "cancelled", ""],
    ]);
  });

  it("ends a background call at the time of the message that tells its end", (t) => {
    const swarm = openSwarm(t);
    const calls = ["npm test", "npm start", "npm run lint"].map((CommandLine) => ["run_command", { CommandLine }]);
    swarm.write([planner(1, { calls }), inBackground(2, 3), inBackground(3, 34), inBackground(4, 5)]);
    const statusesOf = (selected) =>
      callsOf(selected).map((call) =>
        selected.events.filter((event) => event.type === "tool_update" && event.data.toolCallId === call.data.toolCallId).map((event) => event.data.status),
      );
    assert.deepEqual(statusesOf(swarm.read()), [["background"], ["background"], ["background"]]);

    swarm.append([
      hostMessage(
        20,
        endOf(34, `Command exited with code 1.\n\nCommand output:\nfailed near ${SECRET}`),
        endOf(3, "The tool's output was truncated.\nHere is a preview:\n12 passed"),
        messageOf("conv-coordinator", "a post of the board"),
      ),
      hostMessage(21, messageOf("conv-coordinator", "another post")),
    ]);
    const selected = swarm.read();
    assert.deepEqual(statusesOf(selected), [["background", "completed"], ["background", "completed"], ["background"]]);
    const ends = selected.events.filter((event) => event.data.status === "completed");
    assert.deepEqual(ends.map((event) => [event.ts, event.data.content]), [
      [at(20), "The tool's output was truncated.\nHere is a preview:\n12 passed"],
      [at(20), "Command exited with code 1.\n\nCommand output:\nfailed near ***"],
    ]);
    assert.equal(new Set(selected.events.map((event) => event.id)).size, selected.events.length);
    assert.doesNotMatch(JSON.stringify(selected.events), /post/);
  });

  it("shows a call without a result as cancelled when the worker is stopped", (t) => {
    const swarm = openSwarm(t, { member: { phase: "KILLED" } });
    swarm.write([planner(1, { calls: [["view_file", { Path: "/repo/a.js" }], ["view_file", { Path: "/repo/b.js" }]] }), generic(2, "text")]);
    const selected = swarm.read();
    const [done, open] = callsOf(selected);
    assert.equal(resultOf(selected, done).data.status, "completed");
    assert.deepEqual([open.data.status, resultOf(selected, open)], ["cancelled", undefined]);
  });

  it("shows no result whose call is older than the newest events", (t) => {
    const swarm = openSwarm(t);
    const texts = Array.from({ length: MAX_EVENTS_PER_WORKER }, (_, i) => planner(i + 10, { content: `text ${i}`, second: 5 }));
    swarm.write([planner(1, { calls: [["view_file", { Path: "/repo/slow.js" }]] }), ...texts, generic(2, "late", { second: 59 })]);
    const { events } = swarm.read();
    assert.equal(events.at(-1).data.text, `text ${MAX_EVENTS_PER_WORKER - 1}`);
    assert.ok(events.every((event) => event.type === "message"));
  });

  it("keeps the newest events", (t) => {
    const swarm = openSwarm(t);
    swarm.write(Array.from({ length: MAX_EVENTS_PER_WORKER + 30 }, (_, i) => planner(i, { content: `text ${i}` })));
    const { events } = swarm.read();
    assert.equal(events.length, MAX_EVENTS_PER_WORKER);
    assert.equal(events.at(-1).data.text, `text ${MAX_EVENTS_PER_WORKER + 29}`);
  });
});

describe("the transcript file of a native worker", () => {
  it("takes the last line of a step after the conversation was rewound, and no result from before it", (t) => {
    const swarm = openSwarm(t);
    swarm.write([
      planner(1, { calls: [["view_file", { Path: "/repo/old.js" }], ["view_file", { Path: "/repo/two.js" }]] }),
      generic(2, "old one"),
      generic(3, "old two"),
      planner(1, { second: 10, calls: [["view_file", { Path: "/repo/new.js" }]] }),
    ]);
    const running = swarm.read();
    assert.deepEqual(callsOf(running).map((call) => call.data.locations[0].path), ["/repo/new.js"]);
    assert.equal(resultOf(running, callsOf(running)[0]), undefined);

    swarm.append([generic(2, "new one", { second: 11 })]);
    const done = swarm.read();
    assert.equal(resultOf(done, callsOf(done)[0]).data.content, "new one");
  });

  it("gives a result to the nearest call before it", (t) => {
    const swarm = openSwarm(t);
    swarm.write([
      planner(1, { calls: [["view_file", { Path: "/repo/a.js" }], ["view_file", { Path: "/repo/b.js" }]] }),
      planner(2, { calls: [["view_file", { Path: "/repo/c.js" }]] }),
      generic(3, "text of c"),
    ]);
    const selected = swarm.read();
    const contents = callsOf(selected).map((call) => resultOf(selected, call)?.data.content);
    assert.deepEqual(contents, [undefined, undefined, "text of c"]);
  });

  it("waits for the rest of a half-written line and skips a line that is not JSON", (t) => {
    const swarm = openSwarm(t);
    const last = jsonl([planner(3, { content: "thïrd" })]);
    const cut = Buffer.from(last).indexOf(0xc3) + 1;
    fs.writeFileSync(swarm.full, Buffer.concat([Buffer.from(jsonl([planner(1, { content: "first" }), "{no json", "7", planner(2, { content: "second" })])), Buffer.from(last).subarray(0, cut)]));
    assert.deepEqual(feedOf(swarm.read()), ["message first", "message second"]);
    fs.appendFileSync(swarm.full, Buffer.from(last).subarray(cut));
    assert.deepEqual(feedOf(swarm.read()), ["message first", "message second", "message thïrd"]);
  });

  it("starts again when the file shrank or was replaced", (t) => {
    const swarm = openSwarm(t);
    swarm.write([planner(1, { content: "first" }), planner(2, { content: "second" })]);
    assert.equal(swarm.read().events.length, 2);
    swarm.write([planner(1, { content: "short" })]);
    assert.deepEqual(feedOf(swarm.read()), ["message short"]);
    swarm.write([planner(5, { content: "another file, and a longer one" }), planner(6, { content: "end" })]);
    assert.deepEqual(feedOf(swarm.read()), ["message another file, and a longer one", "message end"]);
  });

  it("reads the short transcript when the full one is missing, and only the board when both are", (t) => {
    const swarm = openSwarm(t, { posts: [{ seq: 1, agent: "w1", text: "hello", time: "2026-12-30 12:00:00" }] });
    const bare = swarm.read();
    assert.deepEqual([feedOf(bare), bare.diff], [["post 1"], null]);
    fs.writeFileSync(swarm.short, jsonl([planner(1, { content: "from the short file" })]));
    assert.ok(feedOf(swarm.read()).includes("message from the short file"));
    swarm.write([planner(1, { content: "from the full file" })]);
    const both = feedOf(swarm.read());
    assert.ok(both.includes("message from the full file") && !both.includes("message from the short file"));
  });

  it("does not follow a link out of the brain folder", (t) => {
    const swarm = openSwarm(t);
    const outside = path.join(swarm.root, "outside");
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, "transcript_full.jsonl"), jsonl([planner(1, { content: "foreign" })]));
    fs.rmdirSync(path.dirname(swarm.full));
    fs.symlinkSync(outside, path.dirname(swarm.full), process.platform === "win32" ? "junction" : "dir");
    assert.deepEqual(swarm.read().events, []);
  });

  it("reads only what was appended", (t) => {
    const swarm = openSwarm(t);
    swarm.write(Array.from({ length: 400 }, (_, i) => planner(i, { content: `${i} ${"x".repeat(1000)}` })));
    swarm.read();
    let bytes = 0;
    const readSync = fs.readSync;
    t.mock.method(fs, "readSync", (...args) => {
      const count = readSync(...args);
      bytes += count;
      return count;
    });
    swarm.append([planner(400, { content: "appended" })]);
    assert.equal(swarm.read().events.at(-1).data.text, "appended");
    assert.ok(bytes > 0 && bytes < 2048, `${bytes} bytes were read`);
  });

  it("reads the last 16 MB of a larger file and marks the diff as incomplete", (t) => {
    const swarm = openSwarm(t);
    const edit = (step, file) => [planner(step, { calls: [["edit_file", { Path: file, Target: "a", Replacement: "b" }]] }), generic(step + 1, "Made 1 replacement")];
    swarm.write([...edit(1, "/repo/lost.js"), generic(3, "x".repeat(17 * MB)), ...edit(4, "/repo/kept.js")]);
    const { diff } = swarm.read();
    assert.deepEqual(diff.files, [{ path: "/repo/kept.js", status: "M" }]);
    assert.equal(diff.truncated, true);
  });

  it("reads the last 16 MB again when a file grows past that, and not at every poll", (t) => {
    const swarm = openSwarm(t);
    const edit = (step, file) => [planner(step, { calls: [["edit_file", { Path: file, Target: "a", Replacement: "b" }]] }), generic(step + 1, "Made 1 replacement")];
    swarm.write([...edit(1, "/repo/first.js"), generic(3, "x".repeat(15 * MB))]);
    assert.equal(swarm.read().diff.truncated, false);
    swarm.append([generic(4, "x".repeat(2 * MB)), ...edit(5, "/repo/second.js")]);
    const { diff } = swarm.read();
    assert.deepEqual([diff.files, diff.truncated], [[{ path: "/repo/second.js", status: "M" }], true]);

    let bytes = 0;
    const readSync = fs.readSync;
    t.mock.method(fs, "readSync", (...args) => {
      const count = readSync(...args);
      bytes += count;
      return count;
    });
    swarm.append(edit(7, "/repo/third.js"));
    assert.equal(swarm.read().diff.files.length, 2);
    assert.ok(bytes < 4096, `${bytes} bytes were read`);
  });

  it("builds the events again only after a new line or a new state of the worker", (t) => {
    const swarm = openSwarm(t);
    swarm.write([planner(1, { calls: [["view_file", { Path: "/repo/a.js" }], ["edit_file", { Path: "/repo/b.js", Target: "a", Replacement: "b" }]] }), generic(3, "Made 1 replacement")]);
    const first = swarm.read();
    first.diff.patch = "";
    const second = swarm.read();
    assert.equal(second.events[0], first.events[0], "the same object, not a copy");
    assert.match(second.diff.patch, /\+b/, "a cut of one snapshot is not in the next");

    const members = path.join(swarm.brainDir, "swarm-a", ".system_generated", "swarm", "members.json");
    fs.writeFileSync(members, fs.readFileSync(members, "utf8").replace("RUNNING", "KILLED"));
    assert.equal(swarm.read().events[0].data.status, "cancelled");
    assert.equal(swarm.read({ secrets: ["/repo/a"] }).events[0].data.locations[0].path, "***.js");
    swarm.append([generic(2, "text of a")]);
    assert.ok(swarm.read().events.some((event) => event.data.content === "text of a"));
  });

  it("calls no file new when the start of the transcript was not read", (t) => {
    const swarm = openSwarm(t);
    const calls = [["write_file", { Path: "/repo/late.js", Content: "x", Overwrite: true }]];
    swarm.write([generic(1, "x".repeat(17 * MB)), planner(2, { calls }), generic(3, "Created file.")]);
    assert.deepEqual(swarm.read().diff.files, [{ path: "/repo/late.js", status: "M" }]);
  });
});

describe("the diff of a native worker in the folder of the project", () => {
  it("calls a written file new only when no earlier call names it", (t) => {
    const swarm = openSwarm(t);
    const write = (name, more = {}) => ["write_file", { Path: `D:\\repo\\${name}`, Content: "x", Overwrite: true, ...more }];
    swarm.write([
      planner(1, { calls: [["view_file", { Path: "d:/repo/read.js" }], write("new.js"), write("added.js", { Append: true })] }),
      generic(2, "old text"),
      generic(3, "Created file."),
      generic(4, "Created file."),
      planner(5, { calls: [write("read.js"), write("new.js")] }),
      generic(6, "Created file."),
      generic(7, "Created file."),
    ]);
    const statuses = swarm.read().diff.files.map((file) => [path.win32.basename(file.path), file.status]);
    assert.deepEqual(statuses, [["new.js", "A"], ["added.js", "M"], ["read.js", "M"]]);
  });

  it("shows the files and the lines of the successful edits", (t) => {
    const swarm = openSwarm(t);
    const artifact = path.join(swarm.brainDir, "conv-w1", "plan.md");
    swarm.write([
      planner(1, {
        calls: [
          ["edit_file", { Path: "/repo/a.js", Target: "old a\n", Replacement: "new a\nmore a\n" }],
          ["edit_file", { Path: "/repo/b.js", Edits: [{ Target: "b1", Replacement: "B1" }, { Target: "b2", Replacement: "" }] }],
          ["write_file", { Path: "/repo/new.js", Content: "fresh\n" }],
          ["write_file", { Path: "/repo/over.js", Content: "whole", Overwrite: true }],
          ["edit_file", { Path: "/repo/failed.js", Target: "x", Replacement: "never" }],
          ["write_file", { Path: "/repo/meta.md", Content: "of the host", ArtifactMetadata: { Kind: "plan" } }],
          ["write_file", { Path: artifact, Content: "in the brain" }],
          ["edit_file", { Path: "/repo/running.js", Target: "x", Replacement: "not yet" }],
        ],
      }),
      generic(2, "Made 1 replacement in /repo/a.js starting at line 3 (+2/-1 lines)."),
      generic(3, "Applied 2 edits (2 replacements) in /repo/b.js (+1/-2 lines)."),
      generic(4, "Created file."),
      generic(5, "Created file."),
      generic(6, "", { status: "ERROR", error: "Target not found" }),
      generic(7, "Created file."),
      generic(8, "Created file."),
      planner(10, { calls: [["write_file", { Path: "/repo/a.js", Content: "tail", Append: true }], ["edit_file", { Path: "/repo/new.js", Target: "fresh", Replacement: "ripe" }]] }),
      generic(11, "Created file."),
      generic(12, "Made 1 replacement"),
    ]);
    const { diff } = swarm.read();
    assert.deepEqual(diff.files, [
      { path: "/repo/a.js", status: "M" },
      { path: "/repo/b.js", status: "M" },
      { path: "/repo/new.js", status: "A" },
      { path: "/repo/over.js", status: "A" },
    ]);
    assert.equal(diff.note, NOTE);
    assert.equal(diff.truncated, false);
    assert.equal(diff.bytes, Buffer.byteLength(diff.patch));
    const changed = diff.patch.split("\n").filter((line) => /^[+-](?![+-])/.test(line));
    assert.deepEqual(changed, [
      "-old a", "+new a", "+more a", "-b1", "+B1", "-b2", "+fresh", "+whole", "+tail", "-fresh", "+ripe",
    ]);
    assert.doesNotMatch(diff.patch, /@@ -\d|line 3/);
  });

  it("has an edit that ended in the background, once its end tells of success", (t) => {
    const swarm = openSwarm(t);
    const calls = ["good", "bad"].map((name) => ["edit_file", { Path: `/repo/${name}.js`, Target: "a", Replacement: name }]);
    swarm.write([planner(1, { calls }), inBackground(2, 1), inBackground(3, 2)]);
    assert.deepEqual(swarm.read().diff.files, []);
    swarm.append([hostMessage(9, endOf(1, "Made 1 replacement in /repo/good.js starting at line 3 (+1/-1 lines)."), endOf(2, "Target not found"))]);
    const { diff } = swarm.read();
    assert.deepEqual(diff.files, [{ path: "/repo/good.js", status: "M" }]);
    assert.match(diff.patch, /\+good/);
  });

  it("is empty, with the note, while no file was edited", (t) => {
    const swarm = openSwarm(t);
    swarm.write([planner(1, { content: "reading" })]);
    assert.deepEqual(swarm.read().diff, { files: [], stat: "", patch: "", truncated: false, bytes: 0, note: NOTE });
  });

  it("cuts a long patch and says so", (t) => {
    const swarm = openSwarm(t);
    const calls = ["one", "two"].map((name) => ["write_file", { Path: `/repo/${name}.txt`, Content: `${name}\n`.repeat(30_000) }]);
    swarm.write([planner(1, { calls }), generic(2, "Created file."), generic(3, "Created file.")]);
    const { diff } = swarm.read();
    assert.equal(diff.files.length, 2);
    assert.equal(diff.truncated, true);
    assert.ok(Buffer.byteLength(diff.patch) <= MAX_DIFF_PREVIEW_BYTES);
    assert.ok(diff.bytes > MAX_DIFF_PREVIEW_BYTES);
  });

  it("is marked as incomplete when the host cut an edit in the short transcript", (t) => {
    const swarm = openSwarm(t);
    const cut = planner(1, { truncated_fields: ["tool_calls"], calls: [["write_file", { Path: "/repo/a.js" }]] });
    cut.tool_calls[0].args.Content = `"const key = '${SECRET.slice(0, 20)}`;
    fs.writeFileSync(swarm.short, jsonl([cut, generic(2, "Created file.")]));
    const selected = swarm.read();
    assert.deepEqual(selected.diff.files, [{ path: "/repo/a.js", status: "A" }]);
    assert.equal(selected.diff.truncated, true);
    assert.equal(JSON.stringify(selected).includes(SECRET.slice(0, 12)), false);
  });
});

describe("the diff of a native worker in a worktree of its own", () => {
  function git(cwd, ...args) {
    const identity = ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "core.autocrlf=false"];
    const res = spawnSync("git", [...identity, ...args], { cwd, encoding: "utf8", windowsHide: true });
    assert.equal(res.status, 0, res.stderr);
  }

  function openWorktree(t) {
    const root = mk(t, "ignis-native-share-");
    const repo = path.join(root, "repo");
    const worktree = path.join(root, "worktree");
    fs.mkdirSync(repo);
    git(repo, "init");
    for (const name of ["one.txt", "two.txt"]) fs.writeFileSync(path.join(repo, name), "old\n");
    git(repo, "add", ".");
    git(repo, "commit", "-m", "initial");
    git(repo, "worktree", "add", "--detach", worktree, "HEAD");
    return { repo, worktree };
  }

  const statuses = (diff) => Object.fromEntries(diff.files.map((file) => [file.path, file.status]));

  it("has the commits of the worker, its uncommitted changes and its new files", (t) => {
    const { repo, worktree } = openWorktree(t);
    fs.writeFileSync(path.join(worktree, "one.txt"), "committed\n");
    git(worktree, "commit", "-am", "work");
    fs.writeFileSync(path.join(worktree, "two.txt"), "uncommitted\n");
    fs.writeFileSync(path.join(worktree, "three.txt"), "new\n");
    fs.writeFileSync(path.join(repo, "main.txt"), "of the main checkout\n");
    git(repo, "add", ".");
    git(repo, "commit", "-m", "main moves on");
    const { diff } = openSwarm(t, { member: { workspace_mode: "share", workspace: worktree } }).read();
    assert.deepEqual(statuses(diff), { "one.txt": "M", "three.txt": "A", "two.txt": "M" });
    assert.match(diff.patch, /\+committed[^]*\+new[^]*\+uncommitted/);
    assert.equal(diff.note, undefined);
  });

  it("has no part of a secret that lies across the cut of the patch", (t) => {
    const { worktree } = openWorktree(t);
    fs.writeFileSync(path.join(worktree, "one.txt"), `${SECRET.repeat(4800)}\n${"y".repeat(200_000)}\n`);
    const { diff } = openSwarm(t, { member: { workspace_mode: "share", workspace: worktree } }).read();
    assert.equal(diff.truncated, true);
    assert.ok(Buffer.byteLength(diff.patch) <= MAX_DIFF_PREVIEW_BYTES);
    assert.equal(diff.patch.includes(SECRET.slice(0, 2)), false);
    assert.match(diff.patch, /\*\*\*\ny|\+y/);
  });

  it("reads the patch again when the secrets changed", (t) => {
    const { worktree } = openWorktree(t);
    fs.writeFileSync(path.join(worktree, "one.txt"), `${SECRET.repeat(6000)}\n`);
    const swarm = openSwarm(t, { member: { workspace_mode: "share", workspace: worktree } });
    assert.ok(swarm.read({ secrets: [] }).diff.patch.includes(SECRET));
    assert.equal(swarm.read().diff.patch.includes(SECRET.slice(0, 2)), false);
  });

  it("starts at HEAD when the two share no commit", (t) => {
    const { repo, worktree } = openWorktree(t);
    git(repo, "checkout", "--orphan", "fresh");
    git(repo, "commit", "-m", "no parent");
    git(repo, "commit", "--amend", "-m", "another commit");
    fs.writeFileSync(path.join(worktree, "two.txt"), "uncommitted\n");
    const { diff } = openSwarm(t, { member: { workspace_mode: "branch", workspace: worktree } }).read();
    assert.deepEqual(statuses(diff), { "two.txt": "M" });
  });
});

describe("the snapshot with the transcript of a native worker", () => {
  async function snapshotOf(t, swarm) {
    const home = mk(t, "ignis-native-home-");
    fs.writeFileSync(path.join(home, ".env"), `DEEPSEEK_API_KEY=${SECRET}\n`);
    const board = new BoardAggregator({ home, dataDir: path.join(home, "data"), brainDir: swarm.brainDir, env: {} });
    return board.snapshot({ selectedId: "native:w1" });
  }

  it("never has a secret, also not a half of it at a cut", async (t) => {
    const swarm = openSwarm(t);
    const straddling = [1024, 2048, 4096].map((limit) => "x".repeat(limit - 10) + SECRET + "y".repeat(5000));
    const calls = [
      ["run_command", { CommandLine: `curl -H ${SECRET}`, Nested: { deep: [SECRET] }, [SECRET]: "key" }],
      ["edit_file", { Path: `/repo/${SECRET}.js`, Target: SECRET, Replacement: `now ${SECRET}` }],
      ["write_file", { Path: "/repo/big.txt", Content: "x".repeat(MAX_DIFF_PREVIEW_BYTES - 80) + SECRET + SECRET + SECRET + SECRET }],
      ...straddling.map((text) => ["run_command", { CommandLine: text }]),
      [`tool-${SECRET}`, {}],
    ];
    swarm.write([
      planner(1, { thinking: `think ${SECRET}`, content: straddling[2], calls }),
      generic(2, `printed ${SECRET}`),
      generic(3, "Made 1 replacement"),
      generic(4, "Created file."),
      ...straddling.map((text, i) => generic(5 + i, text)),
      generic(8, "", { status: "ERROR", error: `refused ${SECRET}` }),
    ]);
    const snapshot = await snapshotOf(t, swarm);
    assert.equal(callsOf(snapshot.selected).length, calls.length);
    assert.equal(snapshot.selected.diff.files.length, 2);
    const text = JSON.stringify(snapshot);
    assert.equal(text.includes(SECRET.slice(0, 6)), false);
    assert.ok(text.includes("***"));
  });

  it("keeps the events of the worker when the posts of the board are very long", async (t) => {
    const posts = Array.from({ length: 100 }, (_, i) => ({ seq: i + 1, agent: "w2", text: "p".repeat(8000), time: "2026-12-30 12:00:00Z" }));
    const swarm = openSwarm(t, { posts });
    swarm.write(Array.from({ length: 40 }, (_, i) => planner(i, { content: `text ${i}` })));
    const snapshot = await snapshotOf(t, swarm);
    assert.ok(Buffer.byteLength(JSON.stringify(snapshot)) <= MAX_SNAPSHOT_BYTES);
    assert.equal(snapshot.selected.events.length, 40);
    assert.equal(snapshot.swarm.boardMessages.at(-1).seq, 100);
  });

  it("has no start of a secret that the host cut in the short transcript", (t) => {
    for (const length of [1, 4, 7, 12]) {
      const swarm = openSwarm(t);
      const part = SECRET.slice(0, length);
      const cut = planner(1, { truncated_fields: ["content"], content: `text: ${part}`, thinking: `think: ${part}`, calls: [["run_command", { Path: "/repo/as" }], ["edit_file", {}]] });
      cut.tool_calls[0].args.CommandLine = `"curl: ${part}`;
      cut.tool_calls[1].args.Edits = `[{"Target":"a","Replacement":"${part}`;
      fs.writeFileSync(swarm.short, jsonl([cut, generic(2, `printed: ${part}`, { truncated_fields: ["content"] })]));
      const { events } = swarm.read();
      const [run, edit] = events.filter((event) => event.type === "tool_call");
      const texts = events.filter((event) => event.data.text).map((event) => event.data.text);
      assert.deepEqual(texts, ["think: ***", "text: ***"]);
      assert.deepEqual(run.data.rawInput, { Path: "/repo/as", CommandLine: "curl: ***" });
      assert.deepEqual(edit.data.rawInput, { Edits: "[cut by the host]" });
      assert.equal(events.find((event) => event.type === "tool_update").data.content, "printed: ***");
    }
  });

  it("finds a secret in every JSON escape of a cut argument", (t) => {
    const secret = "k&y/<\u00e9>\"0123456789";
    const escaped = "k\\u0026y\\/\\u003c\\u00e9>\\\"0123456789";
    const shown = [
      [`"a ${escaped} b`, "a *** b"],
      [`"a ${escaped.slice(0, 5)}`, "a ***"],
      [`"a ${escaped.slice(0, -4)}`, "a ***"],
      [`"a C:\\\\u00`, "a C:\\u00"],
      [`"a \\`, "a "],
      [`{"deep":"${escaped}`, "[cut by the host]"],
    ].map(([raw, expected]) => {
      const swarm = openSwarm(t);
      const cut = planner(1, { truncated_fields: ["tool_calls"], calls: [["run_command", {}]] });
      cut.tool_calls[0].args.CommandLine = raw;
      fs.writeFileSync(swarm.short, jsonl([cut]));
      return [swarm.read({ secrets: [secret] }).events[0].data.rawInput.CommandLine, expected];
    });
    for (const [actual, expected] of shown) assert.equal(actual, expected);
  });

  it("stays below its limit with a very large transcript and has the newest events", async (t) => {
    const swarm = openSwarm(t);
    const lines = [];
    for (let step = 0; step < 1200; step += 3) {
      const text = `${step} ${"\"é\\\n".repeat(2000)}`;
      lines.push(planner(step, { thinking: text, content: text, calls: [["write_file", { Path: `/repo/${step}.txt`, Content: text }], ["run_command", { CommandLine: text }]] }));
      lines.push(generic(step + 1, "Created file."), generic(step + 2, text));
    }
    lines.push(planner(1200, { content: "the newest words" }));
    swarm.write(lines);
    const snapshot = await snapshotOf(t, swarm);
    assert.ok(Buffer.byteLength(JSON.stringify(snapshot)) <= MAX_SNAPSHOT_BYTES);
    assert.ok(snapshot.selected.events.length > 20, `${snapshot.selected.events.length} events`);
    assert.equal(snapshot.selected.events.at(-1).data.text, "the newest words");
    assert.ok(snapshot.selected.diff.patch.length > 0);
  });
});
