import fs from "node:fs";

export function buildPanelHtml({ htmlPath }) {
  return fs.readFileSync(htmlPath, "utf8");
}
