import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { IncomingMessage, ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { Duplex } from "node:stream";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import { Collection, Events, type AttachmentBuilder, type ContainerBuilder, type Guild, type Interaction } from "discord.js";

test("shop badges are collected, equipped from inventory, and displayed on the level card", async t => {
  const origin = "http://localhost:3000";
  Object.assign(process.env, {
    DATABASE_PATH: ":memory:", PORT: "0", DISCORD_TOKEN: "test", DISCORD_CLIENT_ID: "test",
    DISCORD_CLIENT_SECRET: "test", DISCORD_REDIRECT_URI: origin, SESSION_SECRET: "test"
  });
  const { db, ensureDefaultEconomySystem, ensureDefaultSystem, setSystemModuleEnabled } = await import("../src/db.js");
  const { bot } = await import("../src/bot.js");
  const { awardEconomyLevelRewards, equippedBadgeIcons } = await import("../src/economy.js");
  const { startWeb } = await import("../src/web.js");
  const guildId = "100000000000000001";
  const userId = "100000000000000002";
  const otherUserId = "100000000000000003";
  const guild = {
    id: guildId,
    emojis: { cache: new Collection() },
    members: { fetch: async () => null }
  } as unknown as Guild;
  const server = startWeb(guild);
  t.after(() => {
    server.close();
    db.close();
  });
  await once(server, "listening");
  const shopPath = `/api/guilds/${guildId}/economy/shop-items`;
  const systemId = ensureDefaultEconomySystem(guildId);
  const levelingId = ensureDefaultSystem(guildId);
  setSystemModuleEnabled(guildId, "levels", true);
  setSystemModuleEnabled(guildId, "economy", true);
  db.prepare("UPDATE economy_systems SET starting_balance=20 WHERE id=?").run(systemId);
  const badgeFields = {
    isBadge: true, unlimitedStock: true, listed: true, usable: true, sellable: true, inventoryItem: false,
    prices: [{ systemId, amount: 5 }]
  };
  async function writeItem(method: "POST" | "PUT", fields: Record<string, unknown>, id?: number) {
    // Exercise Express middleware and routing over an in-memory HTTP connection.
    const chunks: Buffer[] = [];
    const stream = new Duplex({
      read() {},
      write(chunk: Buffer, _encoding, callback) {
        chunks.push(chunk);
        callback();
      }
    });
    const socket = stream as unknown as Socket;
    const request = new IncomingMessage(socket);
    const body = Buffer.from(JSON.stringify(fields));
    request.method = method;
    request.url = id ? `${shopPath}/${id}` : shopPath;
    request.headers = {
      host: "localhost", origin, "content-type": "application/json", "content-length": String(body.length)
    };
    request.push(body);
    request.push(null);
    const response = new ServerResponse(request);
    response.assignSocket(socket);
    const finished = once(response, "finish");
    server.emit("request", request, response);
    await finished;
    stream.destroy();
    const raw = Buffer.concat(chunks).toString("utf8");
    return { status: response.statusCode, json: () => JSON.parse(raw.slice(raw.indexOf("\r\n\r\n") + 4)) as unknown };
  }
  async function createItem(name: string, emojiId: string, options = {}) {
    const response = await writeItem("POST", { ...badgeFields, name, emojiId, ...options });
    assert.equal(response.status, 201);
    return response.json() as { id: number; is_badge: number; inventory_item: number; usable: number; sellable: number };
  }

  await t.test("the only economy system must be enabled to list a new or existing item", async () => {
    const fields = { ...badgeFields, name: "One Currency Item", isBadge: false, inventoryItem: true };
    const rejectedCreate = await writeItem("POST", fields);
    assert.equal(rejectedCreate.status, 400);
    assert.match(JSON.stringify(rejectedCreate.json()), /Enable 'Main economy' in Economy system settings/);
    assert.deepEqual((rejectedCreate.json() as { action: object }).action, { type: "economy-system-settings", systemId });
    const rejectedDefaultPrice = await writeItem("POST", { ...fields, prices: undefined });
    assert.equal(rejectedDefaultPrice.status, 400);
    assert.deepEqual(rejectedDefaultPrice.json(), rejectedCreate.json());
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM economy_shop_items WHERE guild_id=?").get(guildId)?.count, 0);

    const unlisted = await writeItem("POST", { ...fields, listed: false });
    assert.equal(unlisted.status, 201);
    const { id } = unlisted.json() as { id: number };
    const rejectedListing = await writeItem("PUT", fields, id);
    assert.equal(rejectedListing.status, 400);
    assert.deepEqual(rejectedListing.json(), rejectedCreate.json());

    db.prepare("UPDATE economy_systems SET enabled=1 WHERE id=?").run(systemId);
    const listed = await writeItem("PUT", fields, id);
    assert.equal(listed.status, 200);
    assert.equal((listed.json() as { listed: number }).listed, 1);

    const retiredId = Number(db.prepare("INSERT INTO economy_systems(guild_id,name,deleted) VALUES (?,'Old currency',1)").run(guildId).lastInsertRowid);
    const retiredPrice = await writeItem("PUT", { ...fields, prices: [{ systemId: retiredId, amount: 5 }] }, id);
    assert.equal(retiredPrice.status, 400);
    assert.match(JSON.stringify(retiredPrice.json()), /Replace the deleted economy system 'Old currency' in Prices/);
  });

  const missingIcon = await writeItem("POST", { ...badgeFields, name: "Missing icon" });
  assert.equal(missingIcon.status, 400);
  const star = await createItem("Gold Star", "⭐");
  const trophy = await createItem("Milestone Trophy", "🏆", { listed: false });
  const heart = await createItem("Red Heart", "❤️", { expiresAt: "2000-01-01T00:00:00.000Z" });
  const number = await createItem("Number Badge", "1️⃣");
  const absent = await createItem("Unowned Badge", "🌙");
  const regular = await createItem("Regular Item", "🪙", { isBadge: false, inventoryItem: true });
  assert.equal(star.is_badge, 1);
  assert.equal(star.inventory_item, 1);
  assert.equal(star.usable, 0);
  assert.equal(star.sellable, 0);
  assert.equal(regular.usable, 1);
  const renamed = await writeItem("PUT", { ...badgeFields, name: "Gold STAR", emojiId: "⭐" }, star.id);
  assert.equal(renamed.status, 200, JSON.stringify(renamed.json()));
  assert.equal((renamed.json() as { name: string }).name, "Gold STAR");
  const changedType = await writeItem("PUT", { ...badgeFields, isBadge: false, name: "Gold STAR", emojiId: "⭐" }, star.id);
  assert.equal(changedType.status, 400);

  const [onInteraction] = bot.listeners(Events.InteractionCreate);
  const avatarUrl = createCanvas(8, 8).toDataURL();
  const user = {
    id: userId, username: "Badge Collector",
    fetch: async () => user, displayAvatarURL: () => avatarUrl, avatarDecorationURL: () => null, bannerURL: () => null
  };
  type Response = { components?: ContainerBuilder[]; files?: AttachmentBuilder[]; content?: string };
  async function interact(overrides: Record<string, unknown>) {
    let response: Response | undefined;
    const respond = async (result: Response) => { response = result; };
    await onInteraction({
      guild, guildId, user, commandName: "eco",
      isAutocomplete: () => false, isContextMenuCommand: () => false,
      isButton: () => false, isStringSelectMenu: () => false, isModalSubmit: () => false, isChatInputCommand: () => true,
      isUserContextMenuCommand: () => false, isRepliable: () => true,
      reply: respond, update: respond, editReply: respond, deferReply: async () => {},
      ...overrides
    } as unknown as Interaction);
    assert(response);
    return response;
  }
  const serialized = (response: Response) => JSON.stringify(response.components?.map(component => component.toJSON()));
  const submitItem = (action: string, id: number) => interact({
    isModalSubmit: () => true, customId: `economy:${action}:${userId}`,
    fields: { getStringSelectValues: () => [String(id)] }
  });
  const badgePickerId = `economy:badges:${userId}:0`;
  const selectBadge = (action: "equip" | "unequip", id: number) => interact({
    isStringSelectMenu: () => true, customId: badgePickerId, values: [`${action}:${id}`]
  });

  assert.match(serialized(await submitItem("buy", star.id)), /Purchase complete/);
  assert.match(serialized(await submitItem("buy", trophy.id)), /Item unavailable/);
  assert.match(serialized(await submitItem("buy", heart.id)), /Item unavailable/);
  db.prepare("INSERT INTO economy_level_rewards(economy_system_id,level,item_id,amount) VALUES (?,1,?,1)")
    .run(systemId, trophy.id);
  awardEconomyLevelRewards(guildId, levelingId, 0, 1, userId, user.username, 1);
  const addItem = db.prepare("INSERT INTO economy_inventory(guild_id,user_id,item_id,quantity) VALUES (?,?,?,1)");
  for (const id of [heart.id, number.id, regular.id]) addItem.run(guildId, userId, id);
  addItem.run(guildId, otherUserId, absent.id);
  assert.match(serialized(await submitItem("use", star.id)), /Item unavailable/);
  const inventory = await interact({ options: { getString: () => "inventory" } });
  assert.match(serialized(inventory), /Manage badges/);
  const picker = await interact({ isButton: () => true, customId: badgePickerId });
  assert.match(serialized(picker), /Gold STAR/);
  assert.match(serialized(picker), /Milestone Trophy/);
  assert.doesNotMatch(serialized(picker), /Regular Item|Unowned Badge/);
  const otherMember = await interact({
    user: { ...user, id: otherUserId }, isStringSelectMenu: () => true, customId: badgePickerId,
    values: [`equip:${absent.id}`]
  });
  assert.match(serialized(otherMember), /Open your own inventory/);
  assert.deepEqual(equippedBadgeIcons(guildId, otherUserId), []);

  for (const id of [absent.id, regular.id, star.id, trophy.id, heart.id, star.id]) await selectBadge("equip", id);
  assert.match(serialized(await selectBadge("equip", number.id)), /Unequip a badge to free a slot/);
  assert.deepEqual(equippedBadgeIcons(guildId, userId), ["⭐", "🏆", "❤️"]);
  assert.deepEqual(equippedBadgeIcons("another-server", userId), []);

  async function levelCard() {
    const { files } = await interact({ commandName: "level", options: { getString: () => null, getUser: () => null } });
    const attachment = files?.[0]?.attachment;
    assert(Buffer.isBuffer(attachment));
    const canvas = createCanvas(1008, 189);
    const ctx = canvas.getContext("2d");
    ctx.drawImage(await loadImage(attachment), 0, 0);
    return ctx;
  }
  await selectBadge("unequip", trophy.id);
  await selectBadge("equip", number.id);
  assert.deepEqual(equippedBadgeIcons(guildId, userId), ["⭐", "1️⃣", "❤️"]);
  const decorated = await levelCard();
  for (const id of [star.id, number.id, heart.id]) await selectBadge("unequip", id);
  const plain = await levelCard();
  for (const x of [866, 908, 950]) {
    assert.notDeepEqual(decorated.getImageData(x, 44, 34, 34).data, plain.getImageData(x, 44, 34, 34).data);
  }
  assert.deepEqual(decorated.getImageData(180, 125, 690, 45).data, plain.getImageData(180, 125, 690, 45).data);
  const inventoryRow = db.prepare("SELECT quantity FROM economy_inventory WHERE guild_id=? AND user_id=? AND item_id=?");
  for (const id of [star.id, trophy.id, number.id, heart.id]) assert.equal(inventoryRow.get(guildId, userId, id)?.quantity, 1);

  await t.test("shop purchases enforce the minimum level in the item's server", async () => {
    const fields = {
      ...badgeFields, name: "Level Shop Item", isBadge: false, inventoryItem: true, unlimitedStock: false, stock: 2
    };
    for (const level of [0, -1, 1.5, "10", null]) {
      const invalid = await writeItem("POST", { ...fields, requirements: [{ type: "level", level }] });
      assert.equal(invalid.status, 400);
      assert.deepEqual(invalid.json(), { error: "Enter a positive whole number for the minimum level" });
    }
    const requirements = [{ type: "level", level: 10, event: "buy" }];
    const created = await writeItem("POST", { ...fields, requirements });
    assert.equal(created.status, 201);
    const gated = created.json() as { id: number; requirements_json: string };
    assert.deepEqual(JSON.parse(gated.requirements_json), requirements);
    const invalidEdit = await writeItem("PUT", { ...fields, requirements: [{ ...requirements[0], event: "use" }] }, gated.id);
    assert.equal(invalidEdit.status, 400);

    const alternateLevel = Number(db.prepare("INSERT INTO leveling_systems(guild_id,name) VALUES (?,'Alternate levels')").run(guildId).lastInsertRowid);
    const foreignLevel = ensureDefaultSystem("another-server");
    const setLevel = db.prepare(`INSERT INTO system_progress(system_id,user_id,level) VALUES (?,?,?)
      ON CONFLICT(system_id,user_id) DO UPDATE SET level=excluded.level`);
    setLevel.run(foreignLevel, userId, 99);
    setLevel.run(levelingId, userId, 9);
    const cash = db.prepare("SELECT cash FROM economy_balances WHERE system_id=? AND user_id=?");
    const stock = db.prepare("SELECT stock FROM economy_shop_items WHERE id=?");
    assert.match(serialized(await submitItem("buy", gated.id)), /You need Level 10 or higher/);
    assert.equal(cash.get(systemId, userId)?.cash, 15);
    assert.equal(stock.get(gated.id)?.stock, 2);
    assert.equal(inventoryRow.get(guildId, userId, gated.id), undefined);

    setLevel.run(alternateLevel, userId, 10);
    assert.match(serialized(await submitItem("buy", gated.id)), /Purchase complete/);
    assert.equal(cash.get(systemId, userId)?.cash, 10);
    assert.equal(stock.get(gated.id)?.stock, 1);
    setLevel.run(alternateLevel, userId, 0);
    assert.match(serialized(await submitItem("use", gated.id)), /Item used/);

    const alternateEconomy = Number(db.prepare("INSERT INTO economy_systems(guild_id,name,enabled) VALUES (?,'Other currency',1)").run(guildId).lastInsertRowid);
    const edited = await writeItem("PUT", {
      ...fields, stock: 1, requirements, prices: [...fields.prices, { systemId: alternateEconomy, amount: 5 }]
    }, gated.id);
    assert.equal(edited.status, 200);
    setLevel.run(alternateLevel, userId, 11);
    assert.match(serialized(await submitItem("buy", gated.id)), /Choose how you want to pay/);
    setLevel.run(alternateLevel, userId, 9);
    const choosePrice = () => interact({
      isStringSelectMenu: () => true, customId: `economy:buy-price:${userId}:${gated.id}`, values: ["0"]
    });
    assert.match(serialized(await choosePrice()), /You need Level 10 or higher/);
    assert.equal(cash.get(systemId, userId)?.cash, 10);
    assert.equal(stock.get(gated.id)?.stock, 1);
    setLevel.run(alternateLevel, userId, 11);
    assert.match(serialized(await choosePrice()), /Purchase complete/);
    assert.equal(cash.get(systemId, userId)?.cash, 5);
    assert.equal(stock.get(gated.id)?.stock, 0);
  });
});

test("the shop editor saves badge changes automatically and Done waits for the latest edit", async () => {
  const dashboard = readFileSync(new URL("../public/dashboard.js", import.meta.url), "utf8");
  const helpers = dashboard.slice(dashboard.indexOf("async function saveShopItem("), dashboard.indexOf("const shopItemForm="));
  const payload = { name: "First Badge", isBadge: true, emojiId: "⭐", requirements: [] };
  const item = { id: 1, name: payload.name };
  const data = { shopItems: [item] };
  const button = { disabled: false };
  let closed = false;
  let timer: (() => Promise<boolean>) | undefined;
  const writes: string[] = [];
  let releaseFirstSave!: () => void;
  const firstSave = new Promise<void>(resolve => { releaseFirstSave = resolve; });
  const { scheduleShopItemSave, closeShopItemModal } = runInNewContext(
    `${helpers}\n({ scheduleShopItemSave, closeShopItemModal })`, {
      state: { data }, shopItemEditor: { id: item.id, guildId: "guild", data, saved: JSON.stringify(payload) },
      shopItemPayload: () => ({ ...payload }),
      setTimeout: (callback: () => Promise<boolean>) => { timer = callback; },
      clearTimeout: () => { timer = undefined; },
      request: async (_url: string, options: { body: string }) => {
        const draft = JSON.parse(options.body) as typeof payload;
        writes.push(draft.name);
        if (writes.length === 1) await firstSave;
        return { ...item, name: draft.name };
      },
      $: (selector: string) => selector === "#create-shop-item" ? button : { classList: { add: () => { closed = true; } } },
      renderShopItems() {}, renderEconomyIssues() {}, showSaveToast(message: string, error: boolean) {
        assert(!error, message);
      }
    }
  ) as { scheduleShopItemSave: () => void; closeShopItemModal: () => Promise<void> };

  payload.name = "Mixed CASE";
  scheduleShopItemSave();
  assert(timer);
  const automaticSave = timer();
  assert.deepEqual(writes, ["Mixed CASE"]);
  payload.name = "Final Badge";
  const done = closeShopItemModal();
  assert.equal(button.disabled, true);
  assert.equal(closed, false);
  releaseFirstSave();
  await Promise.all([automaticSave, done]);
  assert.deepEqual(writes, ["Mixed CASE", "Final Badge"]);
  assert.equal(data.shopItems[0].name, "Final Badge");
  assert.equal(closed, true);
});

test("the shop editor can close after a rejected autosave without retrying it", async () => {
  const dashboard = readFileSync(new URL("../public/dashboard.js", import.meta.url), "utf8");
  const helpers = dashboard.slice(dashboard.indexOf("async function saveShopItem("), dashboard.indexOf("const shopItemForm="));
  const payload = { listed: true };
  const item = { id: 1, listed: 0 };
  const data = { shopItems: [item] };
  const savedEditor = () => ({ id: item.id, guildId: "guild", data, saved: JSON.stringify({ listed: false }) });
  const editor = savedEditor();
  const button = { disabled: false };
  let closed = false;
  let toastVisible = false;
  let writes = 0;
  let pendingWrite = Promise.resolve();
  const context = {
    state: { data }, shopItemEditor: editor, toastTimer: 0,
    shopItemPayload: () => ({ ...payload }),
    clearTimeout() {},
    request: async () => {
      writes++;
      await pendingWrite;
      throw new Error("Enable Main economy before listing this item");
    },
    $(selector: string) {
      if (selector === "#create-shop-item") return button;
      if (selector === "#save-state") return { classList: { add: () => { toastVisible = false; } } };
      return { classList: { add: () => { closed = true; } } };
    },
    showSaveToast() {
      toastVisible = true;
      return ++context.toastTimer;
    }
  };
  const { saveShopItem, closeShopItemModal } = runInNewContext(
    `${helpers}\n({ saveShopItem, closeShopItemModal })`, context
  ) as { saveShopItem: (editor: object) => Promise<boolean>; closeShopItemModal: (dismissOnFailure?: boolean) => Promise<void> };

  assert.equal(await saveShopItem(editor), false);
  assert.equal(toastVisible, true);
  await closeShopItemModal();
  assert.equal(closed, false, "Done keeps the editor open for corrections");
  assert.equal(writes, 2, "Done can retry deliberately");

  await closeShopItemModal(true);
  assert.equal(closed, true);
  assert.equal(writes, 2, "Close should avoid retrying a rejected draft");
  assert.equal(toastVisible, false);
  assert.equal(data.shopItems[0].listed, 0);

  context.shopItemEditor = savedEditor();
  closed = false;
  let finishWrite!: () => void;
  pendingWrite = new Promise(resolve => { finishWrite = resolve; });
  const done = closeShopItemModal();
  await closeShopItemModal(true);
  assert.equal(closed, false, "Close waits for the save that is already running");
  finishWrite();
  await done;
  assert.equal(closed, true);
  assert.equal(writes, 3);
  assert.equal(toastVisible, false, "A rejected save should not reopen the notification after Close");
});

test("dashboard errors stay visible longer and can open the suggested settings", () => {
  const dashboard = readFileSync(new URL("../public/dashboard.js", import.meta.url), "utf8");
  const start = dashboard.indexOf("function showSaveToast(");
  const helper = dashboard.slice(start, dashboard.indexOf("$('#leveling').addEventListener", start));
  function element() {
    const classes = new Set(["hidden"]);
    return {
      textContent: "",
      onclick: null as (() => void) | null,
      classList: {
        add: (value: string) => classes.add(value),
        remove: (value: string) => classes.delete(value),
        contains: (value: string) => classes.has(value),
        toggle: (value: string, active: boolean) => active ? classes.add(value) : classes.delete(value)
      }
    };
  }
  const toast = element(), message = element(), button = element();
  const elements: Record<string, ReturnType<typeof element>> = {
    "#save-state": toast, "#save-state-message": message, "#save-state-action": button
  };
  const delays: number[] = [];
  const cancelled: number[] = [];
  let actionCalls = 0;
  const show = runInNewContext(`${helper}\nshowSaveToast`, {
    toastTimer: undefined,
    $: (selector: string) => elements[selector],
    setTimeout: (_callback: () => void, delay: number) => delays.push(delay),
    clearTimeout: (handle: number) => { if (handle) cancelled.push(handle); }
  }) as (message: string, error?: boolean, action?: { label: string; run: () => void }) => number;

  const errorTimer = show("Enable Main economy", true, { label: "Open system settings", run: () => { actionCalls++; } });
  assert.equal(delays.at(-1), 12000);
  assert.equal(message.textContent, "Enable Main economy");
  assert.equal(button.textContent, "Open system settings");
  assert.equal(button.classList.contains("hidden"), false);
  button.onclick?.();
  assert.equal(actionCalls, 1);
  assert.equal(toast.classList.contains("hidden"), true);
  assert.equal(cancelled.at(-1), errorTimer);

  show("Changes saved");
  assert.equal(delays.at(-1), 2200);
  assert.equal(button.classList.contains("hidden"), true);
  assert.equal(button.onclick, null);
});
