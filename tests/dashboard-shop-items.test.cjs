const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { test } = require("node:test");
const { runInNewContext } = require("node:vm");

const dashboard = readFileSync("public/dashboard.js", "utf8");
const renderer = dashboard.slice(dashboard.indexOf("function renderShopItems("), dashboard.indexOf("function shopBuilderLimit("));

function itemSection(listing) {
  const search = { value: "" };
  const category = { value: "" };
  const create = {};
  const items = {};
  const empty = { classList: { toggle(_className, hidden) { empty.hidden = hidden; } } };
  const selectors = {
    'input[type="search"]': search, "select": category, "[data-create-shop-item]": create,
    ".empty": empty, ".shop-items": items
  };
  return {
    dataset: { shopItemSection: listing },
    querySelector: selector => selectors[selector],
    search, category, create, items, empty
  };
}

test("the shop filters listed and unlisted items separately under one item limit", () => {
  const store = itemSection("listed");
  const nonShop = itemSection("unlisted");
  const shop = { name: "Buyable star", category: "Cosmetics", listed: 1 };
  const reward = { name: "Milestone trophy", description: "Earn at level 10", category: "Rewards", listed: 0 };
  const render = runInNewContext(`${renderer}\nrenderShopItems`, {
    state: { data: { shopItems: [shop, reward], premium: { shopItemLimit: 2 } } },
    document: { querySelectorAll: () => [store, nonShop] },
    escapeHtml: value => value,
    shopItemCardMarkup: item => item.name
  });

  render();
  assert.equal(store.items.innerHTML, shop.name);
  assert.equal(nonShop.items.innerHTML, reward.name);
  assert.match(store.category.innerHTML, /Cosmetics/);
  assert.doesNotMatch(store.category.innerHTML, /Rewards/);
  assert.match(nonShop.category.innerHTML, /Rewards/);
  assert.doesNotMatch(nonShop.category.innerHTML, /Cosmetics/);
  assert.equal(store.create.disabled, true);
  assert.equal(nonShop.create.disabled, true);

  nonShop.search.value = "level 10";
  store.search.value = "missing";
  render();
  assert.equal(nonShop.items.innerHTML, reward.name);
  assert.equal(nonShop.empty.hidden, true);
  assert.equal(store.empty.hidden, false);

  store.search.value = "";
  reward.listed = 1;
  nonShop.category.value = "Rewards";
  render();
  assert.equal(nonShop.items.innerHTML, "");
  assert.equal(nonShop.category.value, "");
  assert.equal(nonShop.empty.hidden, false);
  assert.match(store.items.innerHTML, /Milestone trophy/);
});
