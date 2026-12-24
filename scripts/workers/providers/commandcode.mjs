function notReady() {
  throw new Error("Command Code is not ready");
}

export const provider = Object.freeze({
  id: "commandcode",
  label: "Command Code",
  keyName: "COMMANDCODE_API_KEY",
  baseUrl: "https://api.commandcode.ai",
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
