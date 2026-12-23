import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  BACKLOG_FILE,
  VALID_BACKLOG_SOURCES,
  VALID_BACKLOG_STATUSES,
  addBacklogItem,
  closeBacklogItem,
  countOpenBacklogItems,
  listBacklogItems,
  readBacklog,
  validateBacklog,
} from "../scripts/lib/backlog.mjs";
import { WORKSPACE_STATE_DIR } from "../scripts/lib/workspace-state.mjs";
import { initGitRepo, mkTemp, removeTree } from "./helpers.mjs";

const CREATED_AT = "2026-11-30T12:00:00.000Z";

function stateDirFor(dir) {
  return path.join(dir, WORKSPACE_STATE_DIR);
}

function backlogPathFor(dir) {
  return path.join(stateDirFor(dir), BACKLOG_FILE);
}

function sampleItem(overrides = {}) {
  return {
    id: "B-1",
    title: "Keep the deferred cache",
    notes: "",
    source: "review",
    status: "open",
    createdAt: CREATED_AT,
    updatedAt: CREATED_AT,
    closedAt: null,
    ref: null,
    ...overrides,
  };
}

function sampleBacklog(overrides = {}) {
  return {
    version: 1,
    nextId: 2,
    items: [sampleItem()],
    ...overrides,
  };
}

function withItem(overrides, nextId = 2) {
  return { version: 1, nextId, items: [sampleItem(overrides)] };
}

function thrownMessage(fn) {
  try {
    fn();
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
  assert.fail("expected the call to throw");
}

function itemIds(items) {
  return items.map((item) => item.id);
}

function trySymlink(target, linkPath, type) {
  try {
    fs.symlinkSync(target, linkPath, type);
    return true;
  } catch (err) {
    if (process.platform === "win32" && type === "dir") {
      try {
        fs.symlinkSync(target, linkPath, "junction");
        return true;
      } catch {
        return false;
      }
    }
    if (err?.code === "EPERM" || err?.code === "EACCES") return false;
    throw err;
  }
}

test("exports the backlog file name and the valid source and status sets", () => {
  assert.equal(BACKLOG_FILE, "backlog.json");
  assert.deepEqual([...VALID_BACKLOG_SOURCES], ["plan", "review", "swarm", "user"]);
  assert.deepEqual([...VALID_BACKLOG_STATUSES], ["open", "done", "dropped", "moved"]);
});

test("readBacklog returns the empty default without creating .ignis-swarm", (t) => {
  const dir = mkTemp("ignis-backlog-read-");
  t.after(() => removeTree(dir));

  const read = readBacklog(dir);
  assert.equal(read.root, path.resolve(dir));
  assert.equal(read.path, backlogPathFor(dir));
  assert.deepEqual(read.backlog, { version: 1, nextId: 1, items: [] });
  assert.equal(fs.existsSync(stateDirFor(dir)), false);
});

test("readBacklog resolves the repository root from a nested directory", (t) => {
  const base = mkTemp("ignis-backlog-root-");
  t.after(() => removeTree(base));

  const repo = path.join(base, "repo");
  initGitRepo(repo, { files: { "README.md": "hi\n" } });
  const nested = path.join(repo, "src", "deep");
  fs.mkdirSync(nested, { recursive: true });

  const added = addBacklogItem(nested, { title: "From nested", source: "plan" });
  assert.equal(added.id, "B-1");
  assert.equal(readBacklog(nested).root, path.resolve(repo));
  assert.equal(fs.existsSync(path.join(repo, WORKSPACE_STATE_DIR, BACKLOG_FILE)), true);
  assert.equal(fs.existsSync(path.join(nested, WORKSPACE_STATE_DIR)), false);
});

test("validateBacklog accepts the version 1 contract and refuses unknown or malformed fields", () => {
  const valid = validateBacklog(sampleBacklog());
  assert.equal(valid.version, 1);
  assert.equal(valid.nextId, 2);
  assert.deepEqual(valid.items, [sampleItem()]);

  assert.throws(() => validateBacklog(null), /backlog|object/i);
  assert.throws(() => validateBacklog([]), /backlog|object/i);
  assert.throws(() => validateBacklog(sampleBacklog({ version: 2 })), /version/i);
  assert.throws(() => validateBacklog(sampleBacklog({ extra: true })), /extra/);
  assert.throws(() => validateBacklog(withItem({ extra: true })), /extra/);
  assert.throws(() => validateBacklog(sampleBacklog({ items: {} })), /items/i);
  assert.throws(() => validateBacklog(sampleBacklog({ items: [null] })), /items|object/i);

  assert.throws(() => validateBacklog(withItem({ title: "" })), /title/i);
  assert.throws(() => validateBacklog(withItem({ title: "a".repeat(201) })), /title/i);
  assert.throws(() => validateBacklog(withItem({ title: "line\nbreak" })), /title/i);
  assert.throws(() => validateBacklog(withItem({ title: "nul\u0000byte" })), /title/i);
  assert.equal(validateBacklog(withItem({ title: "a".repeat(200) })).items[0].title.length, 200);

  assert.throws(() => validateBacklog(withItem({ notes: 5 })), /notes/i);
  assert.throws(() => validateBacklog(withItem({ notes: "a".repeat(4001) })), /notes/i);
  assert.throws(() => validateBacklog(withItem({ notes: "bell\u0007" })), /notes/i);
  assert.equal(validateBacklog(withItem({ notes: "line one\nline two\ttab" })).items[0].notes, "line one\nline two\ttab");

  assert.throws(() => validateBacklog(withItem({ source: "issue" })), /source/i);
  assert.throws(() => validateBacklog(withItem({ status: "closed" })), /status/i);
  for (const source of VALID_BACKLOG_SOURCES) {
    assert.equal(validateBacklog(withItem({ source })).items[0].source, source);
  }
});

test("validateBacklog enforces ids, nextId, closedAt, and ref", () => {
  for (const nextId of [0, -1, 1, 1.5, "2", null]) {
    assert.throws(() => validateBacklog(sampleBacklog({ nextId })), /nextId/i, `nextId ${String(nextId)}`);
  }
  const later = { version: 1, nextId: 4, items: [sampleItem({ id: "B-1" }), sampleItem({ id: "B-3" })] };
  assert.equal(validateBacklog(later).nextId, 4);
  assert.throws(() => validateBacklog({ ...later, nextId: 3 }), /nextId/i);

  for (const id of ["B-", "X-1", "B-abc", "b-1", ""]) {
    assert.throws(() => validateBacklog(withItem({ id })), /id/i, `id ${id}`);
  }
  assert.throws(
    () => validateBacklog({ version: 1, nextId: 3, items: [sampleItem({ id: "B-1" }), sampleItem({ id: "B-1" })] }),
    /duplicate|unique|id/i
  );

  assert.throws(() => validateBacklog(withItem({ closedAt: CREATED_AT })), /closedAt/i);
  assert.throws(() => validateBacklog(withItem({ status: "done", closedAt: null })), /closedAt/i);
  assert.throws(() => validateBacklog(withItem({ status: "done", closedAt: "yesterday" })), /closedAt/i);
  assert.equal(validateBacklog(withItem({ status: "done", closedAt: CREATED_AT })).items[0].closedAt, CREATED_AT);

  assert.throws(() => validateBacklog(withItem({ status: "moved", closedAt: CREATED_AT, ref: null })), /ref/i);
  assert.throws(() => validateBacklog(withItem({ status: "moved", closedAt: CREATED_AT, ref: "a".repeat(201) })), /ref/i);
  assert.throws(() => validateBacklog(withItem({ status: "moved", closedAt: CREATED_AT, ref: "line\nref" })), /ref/i);
  assert.equal(
    validateBacklog(withItem({ status: "moved", closedAt: CREATED_AT, ref: "AGYSWM-9" })).items[0].ref,
    "AGYSWM-9"
  );
  assert.equal(validateBacklog(withItem({ ref: null })).items[0].ref, null);
});

test("validateBacklog accepts timestamps only when they round-trip through ISO", () => {
  assert.throws(() => validateBacklog(withItem({ createdAt: "1" })), /createdAt/i);
  assert.throws(() => validateBacklog(withItem({ updatedAt: "Nov 30 2026" })), /updatedAt/i);
  assert.throws(
    () => validateBacklog(withItem({ status: "done", closedAt: "2026-02-30T12:00:00.000Z" })),
    /closedAt/i
  );
});

test("item field errors name the item path", () => {
  const twoItems = (second) => ({
    version: 1,
    nextId: 3,
    items: [sampleItem(), sampleItem({ id: "B-2", ...second })],
  });

  assert.match(thrownMessage(() => validateBacklog(twoItems({ title: "" }))), /items\[1\]\.title/);
  assert.match(thrownMessage(() => validateBacklog(twoItems({ closedAt: CREATED_AT }))), /items\[1\]\.closedAt/);
  assert.match(thrownMessage(() => validateBacklog(twoItems({ notes: "bell\u0001char" }))), /items\[1\]\.notes/);
});

test("nextId must be a safe integer and closeBacklogItem refuses a non-string id with an Error", (t) => {
  assert.throws(() => validateBacklog(sampleBacklog({ nextId: 2 ** 53 + 5 })), /nextId/i);

  const dir = mkTemp("ignis-backlog-close-id-");
  t.after(() => removeTree(dir));
  addBacklogItem(dir, { title: "Close me", source: "plan" });

  for (const badId of [42, 1n]) {
    assert.throws(
      () => closeBacklogItem(dir, badId, { reason: "done" }),
      (err) => err instanceof Error && !(err instanceof TypeError)
    );
  }
  assert.equal(countOpenBacklogItems(dir), 1);
});

test("two adds get B-1 and B-2 in order; closing B-1 done leaves B-2 open", (t) => {
  const dir = mkTemp("ignis-backlog-add-");
  t.after(() => removeTree(dir));

  const first = addBacklogItem(dir, { title: "Keep the deferred cache", notes: "kept for later", source: "review" });
  assert.equal(first.id, "B-1");
  assert.equal(first.title, "Keep the deferred cache");
  assert.equal(first.notes, "kept for later");
  assert.equal(first.source, "review");
  assert.equal(first.status, "open");
  assert.equal(first.closedAt, null);
  assert.equal(first.ref, null);
  assert.equal(first.createdAt, first.updatedAt);
  assert.equal(Number.isNaN(Date.parse(first.createdAt)), false);

  const second = addBacklogItem(dir, { title: "Follow up on retries", source: "swarm" });
  assert.equal(second.id, "B-2");
  assert.equal(second.notes, "");

  const open = listBacklogItems(dir);
  assert.deepEqual(itemIds(open), ["B-1", "B-2"]);
  assert.deepEqual(open, [first, second]);
  assert.equal(countOpenBacklogItems(dir), 2);

  const closed = closeBacklogItem(dir, "B-1", { reason: "done" });
  assert.equal(closed.id, "B-1");
  assert.equal(closed.status, "done");
  assert.equal(closed.closedAt === null, false);
  assert.equal(Number.isNaN(Date.parse(closed.closedAt)), false);
  assert.equal(closed.ref, null);

  assert.deepEqual(itemIds(listBacklogItems(dir)), ["B-2"]);
  assert.equal(countOpenBacklogItems(dir), 1);
});

test("ids are never reused: after B-1 is closed, a third add is B-3", (t) => {
  const dir = mkTemp("ignis-backlog-ids-");
  t.after(() => removeTree(dir));

  addBacklogItem(dir, { title: "One", source: "plan" });
  addBacklogItem(dir, { title: "Two", source: "plan" });
  closeBacklogItem(dir, "B-1", { reason: "done" });

  const third = addBacklogItem(dir, { title: "Three", source: "plan" });
  assert.equal(third.id, "B-3");
  assert.deepEqual(itemIds(listBacklogItems(dir, { status: "all" })), ["B-1", "B-2", "B-3"]);

  const stored = JSON.parse(fs.readFileSync(backlogPathFor(dir), "utf8"));
  assert.equal(stored.nextId, 4);
  assert.deepEqual(itemIds(stored.items), ["B-1", "B-2", "B-3"]);
});

test("a moved close needs a ref and keeps it", (t) => {
  const dir = mkTemp("ignis-backlog-moved-");
  t.after(() => removeTree(dir));
  const item = addBacklogItem(dir, { title: "Move to the tracker", source: "review" });

  assert.throws(() => closeBacklogItem(dir, item.id, { reason: "moved" }), /ref/i);
  assert.throws(() => closeBacklogItem(dir, item.id, { reason: "moved", ref: null }), /ref/i);
  assert.equal(countOpenBacklogItems(dir), 1);

  const closed = closeBacklogItem(dir, item.id, { reason: "moved", ref: "AGYSWM-42" });
  assert.equal(closed.status, "moved");
  assert.equal(closed.ref, "AGYSWM-42");
  assert.equal(closed.closedAt === null, false);

  const stored = JSON.parse(fs.readFileSync(backlogPathFor(dir), "utf8")).items[0];
  assert.equal(stored.status, "moved");
  assert.equal(stored.ref, "AGYSWM-42");
  assert.equal(stored.closedAt, closed.closedAt);
});

test("add refuses an empty title, a line break, or a title over 200 characters without writing", (t) => {
  const dir = mkTemp("ignis-backlog-title-");
  t.after(() => removeTree(dir));

  for (const title of ["", "line one\nline two", "a".repeat(201)]) {
    assert.throws(() => addBacklogItem(dir, { title, source: "plan" }), /title/i);
    assert.equal(fs.existsSync(stateDirFor(dir)), false);
    assert.equal(fs.existsSync(backlogPathFor(dir)), false);
    assert.deepEqual(readBacklog(dir).backlog, { version: 1, nextId: 1, items: [] });
  }

  assert.throws(() => addBacklogItem(dir, { title: "ok", source: "issue" }), /source/i);
  assert.throws(() => addBacklogItem(dir, { title: "ok", source: "plan", notes: "bell\u0001char" }), /notes/i);
  assert.equal(fs.existsSync(backlogPathFor(dir)), false);
});

test("a corrupt backlog makes add throw with the file path and leaves the bytes unchanged", (t) => {
  const dir = mkTemp("ignis-backlog-corrupt-");
  t.after(() => removeTree(dir));

  const file = backlogPathFor(dir);
  fs.mkdirSync(stateDirFor(dir), { recursive: true });
  const corrupt = '{"version":1,"nextId":1,"items":[DO_NOT_ECHO';
  fs.writeFileSync(file, corrupt);
  const before = fs.readFileSync(file);

  const message = thrownMessage(() => addBacklogItem(dir, { title: "Kept", source: "review" }));
  assert.ok(message.includes(file), `expected the error to name ${file}: ${message}`);
  assert.doesNotMatch(message, /DO_NOT_ECHO/);
  assert.deepEqual(fs.readFileSync(file), before);

  assert.throws(() => readBacklog(dir), (err) => err instanceof Error && err.message.includes(file));
  assert.throws(() => countOpenBacklogItems(dir), (err) => err instanceof Error && err.message.includes(file));
});

test("readBacklog reads a file with a BOM and addBacklogItem writes none", (t) => {
  const dir = mkTemp("ignis-backlog-bom-");
  t.after(() => removeTree(dir));
  fs.mkdirSync(stateDirFor(dir));
  const file = backlogPathFor(dir);
  fs.writeFileSync(file, `\uFEFF${JSON.stringify(sampleBacklog())}`);

  assert.deepEqual(readBacklog(dir).backlog, sampleBacklog());
  assert.equal(addBacklogItem(dir, { title: "Next", source: "plan" }).id, "B-2");
  assert.equal(fs.readFileSync(file, "utf8")[0], "{");
});

test("readBacklog names the file and refuses invalid content without rewriting it", (t) => {
  const dir = mkTemp("ignis-backlog-invalid-");
  t.after(() => removeTree(dir));

  const file = backlogPathFor(dir);
  fs.mkdirSync(stateDirFor(dir), { recursive: true });
  const invalid = JSON.stringify({ version: 1, nextId: 1, items: [], extra: true });
  fs.writeFileSync(file, invalid);

  const message = thrownMessage(() => readBacklog(dir));
  assert.ok(message.includes(file), `expected the error to name ${file}: ${message}`);
  assert.match(message, /extra/);
  assert.equal(fs.readFileSync(file, "utf8"), invalid);
  assert.throws(() => countOpenBacklogItems(dir), (err) => err instanceof Error && err.message.includes(file));
});

test("listBacklogItems filters by each status and by all, and refuses an unknown status", (t) => {
  const dir = mkTemp("ignis-backlog-list-");
  t.after(() => removeTree(dir));

  addBacklogItem(dir, { title: "Done item", source: "plan" });
  addBacklogItem(dir, { title: "Dropped item", source: "swarm" });
  addBacklogItem(dir, { title: "Moved item", source: "user" });
  addBacklogItem(dir, { title: "Open item", source: "review" });
  closeBacklogItem(dir, "B-1", { reason: "done" });
  closeBacklogItem(dir, "B-2", { reason: "dropped" });
  closeBacklogItem(dir, "B-3", { reason: "moved", ref: "AGYSWM-42" });

  assert.deepEqual(itemIds(listBacklogItems(dir, { status: "open" })), ["B-4"]);
  assert.deepEqual(itemIds(listBacklogItems(dir, { status: "done" })), ["B-1"]);
  assert.deepEqual(itemIds(listBacklogItems(dir, { status: "dropped" })), ["B-2"]);
  assert.deepEqual(itemIds(listBacklogItems(dir, { status: "moved" })), ["B-3"]);
  assert.deepEqual(itemIds(listBacklogItems(dir, { status: "all" })), ["B-1", "B-2", "B-3", "B-4"]);
  assert.throws(() => listBacklogItems(dir, { status: "closed" }), /status/i);
});

test("closeBacklogItem refuses an unknown id, a closed item, and an invalid reason", (t) => {
  const dir = mkTemp("ignis-backlog-close-");
  t.after(() => removeTree(dir));
  addBacklogItem(dir, { title: "Close me", source: "plan" });

  assert.throws(() => closeBacklogItem(dir, "B-9", { reason: "done" }), /B-9|unknown|not found/i);
  assert.throws(() => closeBacklogItem(dir, "B-1", { reason: "closed" }), /reason/i);

  const closed = closeBacklogItem(dir, "B-1", { reason: "dropped" });
  assert.equal(closed.status, "dropped");
  assert.throws(() => closeBacklogItem(dir, "B-1", { reason: "done" }), /open/i);
  assert.equal(countOpenBacklogItems(dir), 0);
});

test("closeBacklogItem restores .ignis-swarm/.gitignore and a refused close creates nothing", (t) => {
  const dir = mkTemp("ignis-backlog-close-state-");
  t.after(() => removeTree(dir));
  addBacklogItem(dir, { title: "Close me", source: "plan" });
  const gitignorePath = path.join(stateDirFor(dir), ".gitignore");
  fs.rmSync(gitignorePath);
  assert.equal(fs.existsSync(gitignorePath), false);

  closeBacklogItem(dir, "B-1", { reason: "done" });

  assert.equal(fs.existsSync(gitignorePath), true);
  assert.equal(fs.readFileSync(gitignorePath, "utf8"), "*\n");

  fs.rmSync(gitignorePath);
  assert.throws(() => closeBacklogItem(dir, "B-1", { reason: "done" }), /open/i);
  assert.equal(fs.existsSync(gitignorePath), false);

  const emptyDir = mkTemp("ignis-backlog-close-empty-");
  t.after(() => removeTree(emptyDir));
  assert.throws(() => closeBacklogItem(emptyDir, "B-1", { reason: "done" }), /unknown|not found/i);
  assert.equal(fs.existsSync(stateDirFor(emptyDir)), false);
});

test("readBacklog and addBacklogItem refuse a symlinked .ignis-swarm and write nothing outside", (t) => {
  const base = mkTemp("ignis-backlog-symlink-");
  t.after(() => removeTree(base));

  const outside = path.join(base, "outside");
  fs.mkdirSync(outside, { recursive: true });
  const outsideFile = path.join(outside, BACKLOG_FILE);
  const outsideText = `${JSON.stringify({ version: 1, nextId: 1, items: [] })}\n`;
  fs.writeFileSync(outsideFile, outsideText);

  const dir = path.join(base, "repo");
  fs.mkdirSync(dir, { recursive: true });
  if (!trySymlink(outside, path.join(dir, WORKSPACE_STATE_DIR), "dir")) {
    t.skip("the platform refused to create a directory symlink or junction");
    return;
  }

  assert.throws(() => readBacklog(dir), /symlink|contain/i);
  assert.throws(() => addBacklogItem(dir, { title: "Blocked", source: "plan" }), /symlink|contain/i);
  assert.equal(fs.readFileSync(outsideFile, "utf8"), outsideText);
  assert.deepEqual(fs.readdirSync(outside), [BACKLOG_FILE]);
});
