import path from "node:path";

export function parseFlags(argv, { booleanFlags, valueFlags }) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h") {
      flags.help = true;
      continue;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq !== -1) {
        const key = arg.slice(2, eq);
        const val = arg.slice(eq + 1);
        if (!booleanFlags.has(key) && !valueFlags.has(key)) {
          throw new Error(`Unknown flag: --${key}`);
        }
        flags[key] = booleanFlags.has(key) ? val !== "false" && val !== "0" : val;
        continue;
      }
      const key = arg.slice(2);
      if (booleanFlags.has(key)) {
        flags[key] = true;
        continue;
      }
      if (!valueFlags.has(key)) {
        throw new Error(`Unknown flag: --${key}`);
      }
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        flags[key] = next;
        i += 1;
      } else {
        throw new Error(`Flag --${key} requires a value`);
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

export function assertAllowedFlags(commandFlags, command, flags) {
  const allowed = Object.hasOwn(commandFlags, command) ? commandFlags[command] : null;
  if (!allowed) return;
  for (const key of Object.keys(flags)) {
    if (!allowed.has(key)) {
      throw new Error(`Unknown flag: --${key}`);
    }
  }
}

export function output(asJson, value, lines) {
  if (asJson) {
    process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
  } else {
    process.stdout.write(`${lines.join("\n")}\n`);
  }
}

export function resolveCwd(flags) {
  return path.resolve(typeof flags.cwd === "string" ? flags.cwd : process.cwd());
}
