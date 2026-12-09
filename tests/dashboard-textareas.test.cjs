const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { test } = require("node:test");

test("dashboard textareas are scrollable without manual resize handles", () => {
  const css = readFileSync("public/dashboard.css", "utf8");
  const textareaRule = css.match(/^textarea\s*\{([^}]+)\}/m)?.[1] ?? "";

  assert.match(textareaRule, /\bresize:\s*none\s*;/);
  assert.match(textareaRule, /\boverflow:\s*auto\s*;/);
  assert.match(textareaRule, /\bscrollbar-width:\s*none\s*;/);
  for (const [, selector, declarations] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (/\btextarea\b|#shop-item-description\b/.test(selector)) {
      assert.doesNotMatch(declarations, /\bresize:\s*(?:both|vertical|horizontal|block|inline)\b/, selector.trim());
    }
  }
});
