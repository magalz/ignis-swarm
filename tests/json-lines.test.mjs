import test from "node:test";
import assert from "node:assert/strict";
import readline from "node:readline";
import { PassThrough } from "node:stream";
import { jsonLine, readLines } from "../scripts/lib/json-lines.mjs";

const settle = () => new Promise((resolve) => setImmediate(resolve));

function listen() {
  const stream = new PassThrough();
  const seen = [];
  const stop = readLines(stream, (line) => seen.push(line), () => seen.push({ end: true }));
  const write = async (chunk) => {
    stream.write(chunk);
    await settle();
  };
  return { stream, seen, stop, write };
}

test("a line ends at a newline only", async () => {
  const { seen, write } = listen();
  await write("a\u2028b\u2029c\u0085d\re\n");
  assert.deepEqual(seen, ["a\u2028b\u2029c\u0085d\re"]);
});

test("a character split between chunks stays whole", async () => {
  const { seen, write } = listen();
  const bytes = Buffer.from("x\u2028é\n");
  for (const byte of bytes) await write(Buffer.from([byte]));
  assert.deepEqual(seen, ["x\u2028é"]);
});

test("the carriage return before a newline stays in the line", async () => {
  const { seen, write } = listen();
  await write("one\r");
  await write("\ntwo\r\n");
  assert.deepEqual(seen, ["one\r", "two\r"]);
});

test("several lines in one chunk arrive in order and the open one waits for its newline", async () => {
  const { seen, write } = listen();
  await write("one\n\ntwo\nthr");
  assert.deepEqual(seen, ["one", "", "two"]);
  await write("ee\n");
  assert.deepEqual(seen, ["one", "", "two", "three"]);
});

test("a last line without a newline arrives before the end", async () => {
  const { stream, seen, write } = listen();
  await write("one\ntwo");
  stream.end();
  await settle();
  assert.deepEqual(seen, ["one", "two", { end: true }]);
});

test("an end without data gives no line and one end, also after the close", async () => {
  const { stream, seen } = listen();
  const events = [];
  for (const name of ["end", "close"]) stream.on(name, () => events.push(name));
  stream.end();
  await settle();
  assert.deepEqual(seen, [{ end: true }]);
  assert.deepEqual(events, ["end", "close"]);
});

test("a close without an end gives the last line and one end", async () => {
  const { stream, seen, write } = listen();
  await write("one\ntwo");
  stream.destroy();
  await settle();
  assert.deepEqual(seen, ["one", "two", { end: true }]);
});

test("onEnd is optional", async () => {
  const stream = new PassThrough();
  const seen = [];
  readLines(stream, (line) => seen.push(line));
  stream.end("one");
  await settle();
  assert.deepEqual(seen, ["one"]);
});

test("nothing arrives after stop, not even the rest of the same chunk or the end", async () => {
  const stream = new PassThrough();
  const seen = [];
  const stop = readLines(
    stream,
    (line) => {
      seen.push(line);
      stop();
    },
    () => seen.push({ end: true })
  );
  stream.write("one\ntwo\nthree");
  await settle();
  assert.deepEqual(seen, ["one"]);
  assert.equal(stream.isPaused(), true);
  stream.resume();
  stream.end("four\n");
  await settle();
  assert.equal(stream.closed, true);
  assert.deepEqual(seen, ["one"]);
});

test("a written message has no unescaped U+2028 or U+2029, and readline reads it whole", async () => {
  const message = { "k\u2028": "a\u2028b\u2029\u2029c", plain: "\\u2028 é\n" };
  const line = jsonLine(message);
  assert.equal(line, '{"k\\u2028":"a\\u2028b\\u2029\\u2029c","plain":"\\\\u2028 é\\n"}\n');
  const input = new PassThrough();
  input.end(line);
  const lines = [];
  for await (const read of readline.createInterface({ input })) lines.push(read);
  assert.deepEqual(lines.map((read) => JSON.parse(read)), [message]);
});
