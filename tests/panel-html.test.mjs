import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { buildPanelHtml } from "../scripts/workers/panel-html.mjs";
import { mk } from "./helpers.mjs";
import { PANEL_PATH } from "./helpers/mock-dom.mjs";

const SHELL =
  '<head><meta name="ignis-panel-token" content="__IGNIS_PANEL_TOKEN__">\n<!-- ignis:styles --></head><body>\n<!-- ignis:scripts -->\n</body>';

function panelFolder(t, files) {
  const dir = mk(t, "ignis-panel-html-");
  for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), content);
  return path.join(dir, "panel.html");
}

test("the styles, the scripts and the token are put at their marks, the setup after the settings", (t) => {
  const htmlPath = panelFolder(t, { "panel.html": SHELL, "settings.css": ".a{}", "settings.js": "one();", "setup.js": "two();" });
  assert.equal(
    buildPanelHtml({ htmlPath, token: "tok_-1" }),
    '<head><meta name="ignis-panel-token" content="tok_-1">\n<style>\n.a{}\n</style></head><body>\n<script>\none();\n</script>\n<script>\ntwo();\n</script>\n</body>',
  );
});

test("a file with $& and the name of the token mark is put in as it is", (t) => {
  const script = 'text.replace(/a/, "$&$1$$"); "__IGNIS_PANEL_TOKEN__";';
  const htmlPath = panelFolder(t, { "panel.html": SHELL, "settings.css": '.a::after{content:"$&"}', "settings.js": script });
  const html = buildPanelHtml({ htmlPath, token: "$&" });
  assert.ok(html.includes(script), html);
  assert.ok(html.includes('content:"$&"'), html);
  assert.ok(html.includes('name="ignis-panel-token" content="$&"'), html);
});

test("a panel without setup.js has only the script of the settings", (t) => {
  const htmlPath = panelFolder(t, { "panel.html": SHELL, "settings.css": "", "settings.js": "one();" });
  assert.equal(buildPanelHtml({ htmlPath, token: "t" }).match(/<script>/g)?.length, 1);
});

test("an html without marks comes back unchanged, without the files beside it", (t) => {
  const html = "<html><body>custom $& page</body></html>\n";
  assert.equal(buildPanelHtml({ htmlPath: panelFolder(t, { "panel.html": html }), token: "t" }), html);
});

test("the real panel is one page without marks, outside addresses or HTML writers", () => {
  const html = buildPanelHtml({ htmlPath: PANEL_PATH, token: "tok" });
  assert.ok(html.includes('<meta name="ignis-panel-token" content="tok">'));
  assert.ok(html.includes("window.IgnisSettings"));
  assert.doesNotMatch(html, /ignis:styles|ignis:scripts|__IGNIS_PANEL_TOKEN__/);
  assert.doesNotMatch(html, /https?:\/\/|innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\s*\(|new\s+Function/);
});

test("the page has no details area beside the list of workers", () => {
  const html = buildPanelHtml({ htmlPath: PANEL_PATH, token: "tok" });
  assert.doesNotMatch(html, /detail-panel|"pane-board"|"tab-board"|Swarm Board|boardMessages/);
});
