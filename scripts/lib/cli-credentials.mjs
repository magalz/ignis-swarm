import { redactSecrets } from "../../hooks/post-tool-use.mjs";

const WORKING_DIR_VARIABLES = new Set(["PWD", "OLDPWD"]);
const PLAIN_VALUE = /^(?:true|false|null|none|[+-]?\d+)$/i;
const KEY_VARIABLES = new Map([
  ["claude", ["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY"]],
  ["codex", ["CODEX_API_KEY"]],
]);

function hasSecretName(name) {
  const assignment = `${name}=x`;
  return !WORKING_DIR_VARIABLES.has(name.toUpperCase()) && redactSecrets(assignment) !== assignment;
}

export function secretVariableValues(env = process.env) {
  return Object.entries(env)
    .filter(([name]) => hasSecretName(name))
    .map(([, value]) => value.trim())
    .filter((value) => value && !PLAIN_VALUE.test(value));
}

export function keyVariableOf(provider, env = process.env) {
  return KEY_VARIABLES.get(provider)?.find((name) => env[name]?.trim()) ?? null;
}

export function withoutKeyVariables(provider, env = process.env) {
  const names = KEY_VARIABLES.get(provider) ?? [];
  return Object.fromEntries(Object.entries(env).filter(([name]) => !names.includes(name.toUpperCase())));
}

export function keyVariableField(step) {
  return step?.keyVariable ? { keyVariable: step.keyVariable } : {};
}

export function withKeyVariable(step, planOnly) {
  return planOnly ? step : { ...step, ...keyVariableField({ keyVariable: keyVariableOf(step.provider) }) };
}

export function keyNotices(attempts = []) {
  const lines = attempts
    .filter(({ keyVariable }) => keyVariable)
    .map(
      ({ provider, keyVariable }) =>
        `${provider}: ${keyVariable} is set, so this review may be billed to that key instead of your plan. To use the plan only, turn on "Use my plan only" in the settings of the Ignis panel.\n`,
    );
  return [...new Set(lines)].join("");
}
