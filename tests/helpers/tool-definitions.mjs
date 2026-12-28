const COMPOSITIONS = ["type", "enum", "const", "anyOf", "oneOf", "allOf", "$ref"];

const tokensOf = (text) => Math.ceil(text.length / 4);

function objectDepth(schema) {
  if (!schema || typeof schema !== "object") return 0;
  const below = [...Object.values(schema.properties ?? {}), schema.items].map(objectDepth);
  return (schema.type === "object" ? 1 : 0) + Math.max(0, ...below);
}

export function toolDefinitionProblems(tools) {
  const problems = [];
  const seen = new Set();
  for (const tool of tools) {
    const { name, description = "", inputSchema } = tool;
    const add = (problem) => problems.push(`${name}: ${problem}`);
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(name ?? "")) add("name");
    if (seen.has(name)) add("name used twice");
    seen.add(name);
    if (description.split(/\s+/).filter(Boolean).length < 8) add("description too short");
    if (tokensOf(description) > 300) add("description too long");
    const isForModels = tool._meta?.ui?.visibility?.includes("model") ?? true;
    if (isForModels && !/\bUse /.test(description)) add("description does not say when to use it");
    if (inputSchema?.type !== "object") {
      add("inputSchema is not an object");
      continue;
    }
    const properties = inputSchema.properties ?? {};
    for (const required of inputSchema.required ?? []) {
      if (!Object.hasOwn(properties, required)) add(`required argument ${required} is not defined`);
    }
    for (const [key, property] of Object.entries(properties)) {
      if (!property.description?.trim()) add(`argument ${key} has no description`);
      if (!COMPOSITIONS.some((word) => word in property)) add(`argument ${key} has no type`);
      if (property.enum?.length > 50) add(`argument ${key} has a long enum`);
    }
    if (objectDepth(inputSchema) > 3) add("schema too deep");
    if (tokensOf(JSON.stringify(tool)) > 1000) add("definition too large");
  }
  return problems;
}
