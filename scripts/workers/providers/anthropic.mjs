export const provider = Object.freeze({
  id: "anthropic",
  baseUrl: "https://api.anthropic.com",
  ready: true,
  listRequests: Object.freeze([]),
  readModels: () => [],
  headers: () => ({}),
  authHeaders: () => ({}),
  keyCheck: () => ({ method: "GET", path: "/", body: null }),
  readKeyCheck: () => null,
  explainError: () => null,
  priceFactor: () => null,
});
