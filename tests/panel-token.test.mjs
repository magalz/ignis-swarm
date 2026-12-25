import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { mk } from "./helpers.mjs";
import { isPanelToken, panelToken } from "../scripts/workers/panel-token.mjs";

const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

function setup(t) {
  const dataDir = path.join(mk(t, "ignis-token-"), "data");
  return { dataDir, file: path.join(dataDir, "panel-token") };
}

test("the token is made once and kept in the data folder", (t) => {
  const { dataDir, file } = setup(t);
  const token = panelToken(dataDir);
  assert.match(token, TOKEN_RE);
  assert.equal(Buffer.from(token, "base64url").length, 32);
  assert.equal(fs.readFileSync(file, "utf8"), token);
  assert.equal(panelToken(dataDir), token);
  assert.deepEqual(fs.readdirSync(dataDir), ["panel-token"]);
  assert.notEqual(panelToken(setup(t).dataDir), token);
});

test("the file with the token is private", { skip: process.platform === "win32" }, (t) => {
  const { dataDir, file } = setup(t);
  panelToken(dataDir);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test("an empty or damaged token is made again", (t) => {
  const { dataDir, file } = setup(t);
  const token = panelToken(dataDir);
  for (const damaged of ["", "\n", token.slice(1), `${token}x`, `${token.slice(1)}!`, `${token}\n${token}`]) {
    fs.writeFileSync(file, damaged);
    assert.equal(isPanelToken(dataDir, damaged), false);
    const next = panelToken(dataDir);
    assert.match(next, TOKEN_RE);
    assert.notEqual(next, token);
    assert.equal(panelToken(dataDir), next);
  }
});

test("only the token itself is the panel token", (t) => {
  const { dataDir } = setup(t);
  const token = panelToken(dataDir);
  assert.equal(isPanelToken(dataDir, token), true);
  const other = (token[0] === "A" ? "B" : "A") + token.slice(1);
  for (const value of [undefined, null, 1, "", {}, [token], token.slice(1), `${token}x`, other, "\u00e9".repeat(43)]) {
    assert.equal(isPanelToken(dataDir, value), false, typeof value);
  }
});

test("without a stored token nothing is the panel token, and none is made", (t) => {
  const { dataDir, file } = setup(t);
  for (const value of [undefined, "", "A".repeat(43)]) assert.equal(isPanelToken(dataDir, value), false);
  assert.equal(fs.existsSync(file), false);
});
