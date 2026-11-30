#!/usr/bin/env node
import { isMainModule } from "./lib/common.mjs";

export function main(argv = process.argv.slice(2)) {
  throw new Error("not implemented");
}

if (isMainModule(import.meta.url)) {
  try {
    process.exitCode = main();
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  }
}
