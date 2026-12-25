import fs from "node:fs";
import path from "node:path";

export function buildPanelHtml({ htmlPath, token }) {
  const fileBeside = (name) => path.join(path.dirname(htmlPath), name);
  const wrapped = (tag, name) => `<${tag}>\n${fs.readFileSync(fileBeside(name), "utf8")}\n</${tag}>`;
  const scripts = () =>
    ["settings.js", "setup.js"]
      .filter((name) => name === "settings.js" || fs.existsSync(fileBeside(name)))
      .map((name) => wrapped("script", name))
      .join("\n");
  return fs
    .readFileSync(htmlPath, "utf8")
    .replace('content="__IGNIS_PANEL_TOKEN__"', () => `content="${token}"`)
    .replace("<!-- ignis:styles -->", () => wrapped("style", "settings.css"))
    .replace("<!-- ignis:scripts -->", scripts);
}
