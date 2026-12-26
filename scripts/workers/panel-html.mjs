import fs from "node:fs";
import path from "node:path";

const STYLES = ["settings.css", "swarm.css", "swarm-graph.css"];
const SCRIPTS = ["settings.js", "setup.js", "bees.js", "swarm.js", "swarm-graph.js"];

export function buildPanelHtml({ htmlPath, token }) {
  const fileBeside = (name) => path.join(path.dirname(htmlPath), name);
  const wrapped = (tag, name) => `<${tag}>\n${fs.readFileSync(fileBeside(name), "utf8")}\n</${tag}>`;
  const wrappedAll = (tag, [required, ...optional]) =>
    [required, ...optional.filter((name) => fs.existsSync(fileBeside(name)))].map((name) => wrapped(tag, name)).join("\n");
  return fs
    .readFileSync(htmlPath, "utf8")
    .replace('content="__IGNIS_PANEL_TOKEN__"', () => `content="${token}"`)
    .replace("<!-- ignis:styles -->", () => wrappedAll("style", STYLES))
    .replace("<!-- ignis:scripts -->", () => wrappedAll("script", SCRIPTS));
}
