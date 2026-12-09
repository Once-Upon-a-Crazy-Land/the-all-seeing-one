const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { test } = require("node:test");

test("the shared save notification is above dashboard dialogs", () => {
  const html = readFileSync("public/dashboard.html", "utf8");
  const css = readFileSync("public/dashboard.css", "utf8");
  function layer(selector) {
    const rule = css.match(new RegExp(`^\\.${selector}\\s*\\{([^}]*)\\}`, "m"));
    const zIndex = rule?.[1].match(/z-index:\s*(\d+)/);
    assert.ok(zIndex, `Expected a stacking layer for .${selector}`);
    return Number(zIndex[1]);
  }

  assert.ok(layer("save-state") > layer("modal"), "The modal must not cover the notification");
  assert.match(html, /<\/main>\s*<div id="save-state"\s/);
});
