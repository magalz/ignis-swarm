function notReady() {
  throw new Error("OpenRouter is not ready");
}

export const provider = Object.freeze({
  id: "openrouter",
  label: "OpenRouter",
  keyName: "OPENROUTER_API_KEY",
  baseUrl: "https://openrouter.ai",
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
