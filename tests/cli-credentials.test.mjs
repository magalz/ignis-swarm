import assert from "node:assert/strict";
import test from "node:test";
import { keyVariableOf, withoutKeyVariables } from "../scripts/lib/cli-credentials.mjs";

const KEY = "made-up-key-0123456789";
const ALL = { ANTHROPIC_AUTH_TOKEN: KEY, ANTHROPIC_API_KEY: KEY, CODEX_API_KEY: KEY, OPENAI_API_KEY: KEY, PATH: "/bin" };

for (const [label, provider, env, expected] of [
  ["the token of claude comes before its key", "claude", ALL, "ANTHROPIC_AUTH_TOKEN"],
  ["the key of claude alone", "claude", { ANTHROPIC_API_KEY: KEY }, "ANTHROPIC_API_KEY"],
  ["a blank token does not hide the key", "claude", { ANTHROPIC_AUTH_TOKEN: " \t", ANTHROPIC_API_KEY: KEY }, "ANTHROPIC_API_KEY"],
  ["empty and blank variables do not count", "claude", { ANTHROPIC_AUTH_TOKEN: "", ANTHROPIC_API_KEY: "  " }, null],
  ["the key of codex", "codex", ALL, "CODEX_API_KEY"],
  ["codex exec does not use OPENAI_API_KEY", "codex", { OPENAI_API_KEY: KEY, ANTHROPIC_API_KEY: KEY }, null],
  ["claude does not use the key of codex", "claude", { CODEX_API_KEY: KEY }, null],
  ["agy has no such variable", "agy", ALL, null],
  ["a worker provider has no such variable", "anthropic", ALL, null],
  ["a name of Object.prototype is no provider", "constructor", ALL, null],
  ["no provider", undefined, ALL, null],
]) {
  test(`keyVariableOf: ${label}`, () => {
    assert.equal(keyVariableOf(provider, env), expected);
  });
}

test("withoutKeyVariables gives a copy without every variable of that provider only", () => {
  const before = { ...ALL };
  assert.deepEqual(withoutKeyVariables("claude", ALL), { CODEX_API_KEY: KEY, OPENAI_API_KEY: KEY, PATH: "/bin" });
  const { CODEX_API_KEY, ...withoutCodex } = ALL;
  assert.deepEqual(withoutKeyVariables("codex", ALL), withoutCodex);
  for (const provider of ["agy", "anthropic", "constructor"]) {
    const copy = withoutKeyVariables(provider, ALL);
    assert.deepEqual(copy, ALL);
    assert.notEqual(copy, ALL);
  }
  assert.deepEqual(ALL, before);
});

test("withoutKeyVariables removes the names in any case", () => {
  const env = { anthropic_api_key: KEY, Anthropic_Auth_Token: KEY, Codex_Api_Key: KEY, Path: "C:\\bin" };
  assert.deepEqual(withoutKeyVariables("claude", env), { Codex_Api_Key: KEY, Path: "C:\\bin" });
  assert.deepEqual(withoutKeyVariables("codex", env), { anthropic_api_key: KEY, Anthropic_Auth_Token: KEY, Path: "C:\\bin" });
});
