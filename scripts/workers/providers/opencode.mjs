function notReady() {
  throw new Error("OpenCode is not ready");
}

export const provider = Object.freeze({
  id: "opencode",
  label: "OpenCode",
  keyName: "OPENCODE_API_KEY",
  baseUrl: "https://opencode.ai",
  baseUrlEnv: null,
  ready: false,
  builtinModels: Object.freeze([]),
  listRequests: Object.freeze([]),
  readModels: notReady,
  chatPath: null,
  headers: notReady,
  adaptRequest: notReady,
  retryRequest: notReady,
  keepsReasoning: false,
  keyCheck: notReady,
  readKeyCheck: notReady,
  explainError: notReady,
  priceFactor: notReady,
});
