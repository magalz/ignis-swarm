export function keyVariableOf() {
  return null;
}

export function withoutKeyVariables(provider, env = process.env) {
  return { ...env };
}
