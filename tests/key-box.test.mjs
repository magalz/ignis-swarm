import assert from "node:assert/strict";
import test from "node:test";
import { inspect } from "node:util";
import { createKeyBoxes } from "../scripts/lib/key-box.mjs";

const { subtle } = globalThis.crypto;
const KEY = "sk-panel-key-0123456789";
const LABEL = "deepseek";
const FAILED = "The key could not be read. Type it again.";
const P256 = { name: "ECDH", namedCurve: "P-256" };

const utf8 = (text) => new TextEncoder().encode(text);
const base64 = (bytes) => Buffer.from(bytes).toString("base64");
const flipped = (text, at = 0) => {
  const bytes = Buffer.from(text, "base64");
  bytes[at] ^= 1;
  return base64(bytes);
};

/** Seals as the panel does: only crypto.subtle, with the steps of the contract. */
async function seal({ boxId, publicKey }, text = KEY, label = LABEL) {
  const brokerPoint = Buffer.from(publicKey, "base64");
  const pair = await subtle.generateKey(P256, false, ["deriveBits"]);
  const panelPoint = new Uint8Array(await subtle.exportKey("raw", pair.publicKey));
  const broker = await subtle.importKey("raw", brokerPoint, P256, false, []);
  const secret = await subtle.deriveBits({ name: "ECDH", public: broker }, pair.privateKey, 256);
  const key = await subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: Buffer.concat([brokerPoint, panelPoint]), info: utf8("ignis-panel-key/1") },
    await subtle.importKey("raw", secret, "HKDF", false, ["deriveKey"]),
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt"],
  );
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const additionalData = utf8(`${boxId}|${label}`);
  const data = await subtle.encrypt({ name: "AES-GCM", iv, additionalData, tagLength: 128 }, key, utf8(text));
  return { label, boxId, panelKey: base64(panelPoint), iv: base64(iv), data: base64(data) };
}

function assertFails(boxes, request, name) {
  assert.throws(
    () => boxes.unseal(request),
    (err) => {
      assert.equal(err.message, FAILED, name);
      assert.deepEqual(Object.keys(err), [], name);
      assert.equal(err.cause, undefined, name);
      return true;
    },
    name,
  );
}

test("a key that crypto.subtle sealed as the panel does is opened", async () => {
  const boxes = createKeyBoxes();
  for (const text of [KEY, "k", "x".repeat(512), "\u00e9".repeat(256)]) {
    const box = boxes.open(LABEL);
    assert.equal(boxes.unseal(await seal(box, text)), text);
  }
});

test("open gives a random id and a raw P-256 point, and nothing else", async () => {
  const boxes = createKeyBoxes();
  const box = boxes.open(LABEL);
  const other = boxes.open(LABEL);
  assert.deepEqual(Object.keys(box).sort(), ["boxId", "publicKey"]);
  assert.match(box.boxId, /^[0-9a-f]{32}$/);
  const point = Buffer.from(box.publicKey, "base64");
  assert.equal(point.length, 65);
  assert.equal(point[0], 4);
  assert.notEqual(box.boxId, other.boxId);
  assert.notEqual(box.publicKey, other.publicKey);
  assert.equal(boxes.unseal(await seal(box)), KEY);
  assert.deepEqual(Object.keys(box).sort(), ["boxId", "publicKey"]);
  assert.deepEqual(Object.keys(boxes).sort(), ["open", "unseal"]);
  assert.ok(!inspect([box, boxes], { depth: null, showHidden: true }).includes(KEY));
});

for (const [name, change] of [
  ["another label", () => ({ label: "anthropic" })],
  ["changed data", ({ data }) => ({ data: flipped(data) })],
  ["a changed tag", ({ data }) => ({ data: flipped(data, Buffer.from(data, "base64").length - 1) })],
  ["data without a full tag", () => ({ data: base64(Buffer.alloc(15)) })],
  ["a changed iv", ({ iv }) => ({ iv: flipped(iv) })],
  ["an iv of another length", () => ({ iv: base64(Buffer.alloc(16)) })],
  ["a panelKey that is not a point", () => ({ panelKey: base64(Buffer.alloc(65, 4)) })],
  ["a panelKey that is too short", () => ({ panelKey: base64(Buffer.alloc(10, 4)) })],
  ["a panelKey of another key", ({ boxId }, other) => ({ panelKey: other.publicKey, boxId })],
  ["text that is not base64", ({ data }) => ({ data: `${data}!` })],
  ["no data", () => ({ data: undefined })],
  ["values that are not text", () => ({ panelKey: { length: 65 }, iv: 12, data: [1, 2] })],
]) {
  test(`${name} fails with the one sentence, and the box is gone`, async () => {
    const boxes = createKeyBoxes();
    const good = await seal(boxes.open(LABEL));
    assertFails(boxes, { ...good, ...change(good, boxes.open(LABEL)) }, name);
    assertFails(boxes, good, "the box is still there");
  });
}

test("a key sealed for one label does not open for another box label", async () => {
  const boxes = createKeyBoxes();
  const sealed = await seal(boxes.open(LABEL), KEY, "anthropic");
  assertFails(boxes, { ...sealed, label: LABEL });
});

test("a compressed point is refused", async () => {
  const boxes = createKeyBoxes();
  const good = await seal(boxes.open(LABEL));
  const point = Buffer.from(good.panelKey, "base64");
  const compressed = Buffer.concat([Buffer.from([2 + (point[64] & 1)]), point.subarray(1, 33)]);
  assertFails(boxes, { ...good, panelKey: base64(compressed) });
});

test("a box is used once", async () => {
  const boxes = createKeyBoxes();
  const box = boxes.open(LABEL);
  const [first, second] = [await seal(box), await seal(box)];
  assert.equal(boxes.unseal(first), KEY);
  assertFails(boxes, first);
  assertFails(boxes, second);
});

test("an id that no box has fails with the same sentence", async () => {
  const boxes = createKeyBoxes();
  const good = await seal(boxes.open(LABEL));
  for (const boxId of ["0".repeat(32), "", undefined, null, 1]) assertFails(boxes, { ...good, boxId });
  assert.equal(boxes.unseal(good), KEY);
});

test("a box ends after its time", async () => {
  let time = 1000;
  const boxes = createKeyBoxes({ now: () => time });
  const [inTime, late] = [await seal(boxes.open(LABEL)), await seal(boxes.open(LABEL))];
  time += 299_999;
  assert.equal(boxes.unseal(inTime), KEY);
  time += 1;
  assertFails(boxes, late);
  time = 1000;
  assertFails(boxes, late);
});

test("a text over 512 bytes is refused, and the box is gone", async () => {
  const boxes = createKeyBoxes();
  for (const text of ["x".repeat(513), "\u00e9".repeat(257)]) {
    const box = boxes.open(LABEL);
    const good = await seal(box);
    assertFails(boxes, await seal(box, text));
    assertFails(boxes, good);
  }
});

test("the ninth box takes the place of the oldest", async () => {
  const boxes = createKeyBoxes();
  const sealed = [];
  for (let i = 0; i < 9; i += 1) sealed.push(await seal(boxes.open(LABEL)));
  assertFails(boxes, sealed[0]);
  for (const good of sealed.slice(1)) assert.equal(boxes.unseal(good), KEY);
});
