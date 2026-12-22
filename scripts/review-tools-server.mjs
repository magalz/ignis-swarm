#!/usr/bin/env node
import readline from "node:readline";

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const { id } = JSON.parse(line);
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result: { tools: [], content: [] } })}\n`);
});
