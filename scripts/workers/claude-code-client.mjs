import { ClaudeCodeError } from "./claude-code-cli.mjs";

export class ClaudeCodeWorkerClient {
  constructor(options = {}) {
    this.options = options;
  }

  async start() {
    throw new ClaudeCodeError("failed", "Not implemented.");
  }

  async prompt() {
    throw new ClaudeCodeError("failed", "Not implemented.");
  }

  async cancel() {}

  async close() {}
}
