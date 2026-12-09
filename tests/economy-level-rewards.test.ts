import { test } from "node:test";
import assert from "node:assert/strict";
import { Collection, Events } from "discord.js";

test("economy rewards follow the member's highest level across systems and roll back failed payouts", async t => {
  Object.assign(process.env, {
    DATABASE_PATH: ":memory:", DISCORD_TOKEN: "test", DISCORD_CLIENT_ID: "test",
    DISCORD_CLIENT_SECRET: "test", SESSION_SECRET: "test"
  });
  const { db, setSystemModuleEnabled } = await import("../src/db.js");
  const { bot } = await import("../src/bot.js");
  t.after(() => db.close());

  const guildId = "guild";
  db.exec(`
    INSERT INTO leveling_systems (id,guild_id,name,min_xp,max_xp,cooldown_seconds,announce_destination)
    VALUES (1,'guild','Levels',400,400,0,'none');
    INSERT INTO economy_systems (id,guild_id,name,enabled,starting_balance,max_cash_balance)
    VALUES (1,'guild','Main',1,5,50),(2,'guild','Secondary',1,0,100);
    INSERT INTO economy_shop_items (id,guild_id,name,listed,stock,unlimited_stock)
    VALUES (1,'guild','Reward item',0,0,0);
    INSERT INTO economy_level_rewards (economy_system_id,level,item_id,amount)
    VALUES (2,1,NULL,30),(1,2,NULL,60),(2,2,1,3);
  `);
  const [onMessage] = bot.listeners(Events.MessageCreate);
  const message = (id: string) => {
    const guild = { id: guildId, name: "Test server", memberCount: 1, members: {}, channels: { cache: new Collection() } };
    return {
      guild, guildId, member: { guild, id, roles: { cache: new Collection() }, displayName: "Member" },
      author: { id, username: "Member" }, channel: { isThread: () => false }, channelId: "channel",
      content: "Hello", attachments: new Collection(), stickers: new Collection(), messageSnapshots: new Collection(),
      embeds: [], poll: null, flags: { has: () => false }
    };
  };
  const balances = db.prepare("SELECT cash FROM economy_balances WHERE system_id=? AND user_id=?");
  const inventory = db.prepare("SELECT quantity FROM economy_inventory WHERE guild_id=? AND user_id=?");
  const progress = db.prepare("SELECT level FROM system_progress WHERE system_id=1 AND user_id=?");

  setSystemModuleEnabled(guildId, "levels", false);
  await onMessage(message("member"));
  assert.equal(progress.get("member"), undefined);

  setSystemModuleEnabled(guildId, "levels", true);
  setSystemModuleEnabled(guildId, "economy", false);
  await onMessage(message("economy-disabled"));
  assert.equal(progress.get("economy-disabled")?.level, 2);
  assert.equal(balances.get(2, "economy-disabled"), undefined);
  assert.equal(inventory.get(guildId, "economy-disabled"), undefined);

  setSystemModuleEnabled(guildId, "economy", true);
  db.exec(`CREATE TEMP TRIGGER fail_reward BEFORE INSERT ON economy_inventory
    BEGIN SELECT RAISE(ABORT, 'Inventory write failed'); END;`);
  const log = t.mock.method(console, "error", () => {});
  await onMessage(message("member"));
  assert.equal(log.mock.callCount(), 1);
  assert.equal(progress.get("member"), undefined);
  assert.equal(balances.get(2, "member"), undefined);
  db.exec("DROP TRIGGER fail_reward");

  await onMessage(message("member"));
  assert.equal(progress.get("member")?.level, 2);
  assert.equal(balances.get(1, "member")?.cash, 50);
  assert.equal(balances.get(2, "member")?.cash, 30);
  assert.equal(inventory.get(guildId, "member")?.quantity, 3);
  await onMessage(message("member"));
  assert.equal(balances.get(2, "member")?.cash, 30);
  assert.equal(inventory.get(guildId, "member")?.quantity, 3);
  assert.equal(log.mock.callCount(), 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM xp_events WHERE user_id='member'").get()?.count, 2);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM economy_transactions WHERE user_id='member' AND action='level reward'").get()?.count, 2);

  db.exec(`
    UPDATE leveling_systems SET enabled=0 WHERE id=1;
    INSERT INTO leveling_systems (id,guild_id,name,min_xp,max_xp,cooldown_seconds,announce_destination)
    VALUES (2,'guild','Secondary levels',400,400,0,'none');
  `);
  await onMessage(message("member"));
  assert.equal(db.prepare("SELECT level FROM system_progress WHERE system_id=2 AND user_id='member'").get()?.level, 2);
  assert.equal(balances.get(2, "member")?.cash, 30);
  assert.equal(inventory.get(guildId, "member")?.quantity, 3);

  await onMessage(message("secondary-only"));
  assert.equal(progress.get("secondary-only"), undefined);
  assert.equal(balances.get(2, "secondary-only")?.cash, 30);
  assert.equal(inventory.get(guildId, "secondary-only")?.quantity, 3);
  assert.equal(log.mock.callCount(), 1);

  await t.test("scoped rewards follow the selected leveling system even after reaching the same level elsewhere", async () => {
    db.exec(`
      INSERT INTO system_roles (system_id,level,role_id) VALUES (1,2,'milestone-role'),(2,2,'milestone-role');
      INSERT INTO economy_level_rewards
        (economy_system_id,level,item_id,amount,source_leveling_system_id,source_role_id)
      VALUES (2,2,NULL,7,1,NULL),(2,2,1,2,1,'milestone-role');
    `);
    const userId = "linked-member";
    await onMessage(message(userId));
    assert.equal(progress.get(userId), undefined);
    assert.equal(balances.get(2, userId)?.cash, 30);
    assert.equal(inventory.get(guildId, userId)?.quantity, 3);

    db.exec("UPDATE leveling_systems SET enabled=(id=1) WHERE guild_id='guild'");
    await onMessage(message(userId));
    assert.equal(progress.get(userId)?.level, 2);
    assert.equal(balances.get(2, userId)?.cash, 37);
    assert.equal(inventory.get(guildId, userId)?.quantity, 5);
    await onMessage(message(userId));
    assert.equal(balances.get(2, userId)?.cash, 37);
    assert.equal(inventory.get(guildId, userId)?.quantity, 5);

    db.exec("DELETE FROM system_roles WHERE system_id=1 AND level=2");
    const otherMember = "member-after-role-removal";
    await onMessage(message(otherMember));
    assert.equal(progress.get(otherMember)?.level, 2);
    assert.equal(balances.get(2, otherMember)?.cash, 37);
    assert.equal(inventory.get(guildId, otherMember)?.quantity, 5);
    assert.equal(log.mock.callCount(), 1);
  });
});
