const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { DatabaseSync } = require('node:sqlite');
const ts = require('typescript');
const discord = require('discord.js');
test('honeypot validation accepts text and announcement channels and refreshes permissions', async () => {
  const web = fs.readFileSync('src/web.ts', 'utf8');
  const validation = web.slice(web.indexOf('    const honeypotChannelId ='), web.indexOf('    if (channelId) {', web.indexOf('    const honeypotChannelId =')));
  for (const [type, visible, expected, extra = {}] of [
    [discord.ChannelType.GuildText, true, null],
    [discord.ChannelType.GuildAnnouncement, true, null],
    [discord.ChannelType.GuildText, false, 'The bot needs View Channel permission in the honeypot channel'],
    [discord.ChannelType.GuildForum, true, 'Choose a text or announcement channel'],
    [discord.ChannelType.GuildText, true, null, { unchanged: true }],
    [discord.ChannelType.GuildText, true, 'Could not allow everyone to post. The bot needs Manage Roles permission in the honeypot channel.', { permissionsFail: true }],
    [discord.ChannelType.GuildText, true, 'The bot needs Send Messages permission to post the honeypot warning', { sendDenied: true }],
    [discord.ChannelType.GuildText, true, "Could not post the honeypot warning. Check the bot's channel permissions and try again.", { sendFails: true }],
  ]) {
    let error = null;
    const sent = [];
    const edits = [];
    const me = { permissions: { has: () => true } };
    const context = {
      req: { body: { honeypotChannelId: 'trap' } }, current: { honeypot_channel_id: extra.unchanged ? 'trap' : null }, channelId: 'log',
      ChannelType: discord.ChannelType, PermissionFlagsBits: discord.PermissionFlagsBits,
      ContainerBuilder: discord.ContainerBuilder, TextDisplayBuilder: discord.TextDisplayBuilder,
      MessageFlags: discord.MessageFlags,
      guild: {
        id: 'guild',
        channels: { fetch: async (id, options) => {
          assert.equal(id, 'trap'); assert.equal(options.force, true);
          return { type, permissionsFor: member => { assert.equal(member, me); return { has: permission => permission === discord.PermissionFlagsBits.SendMessages ? !extra.sendDenied : visible }; },
            permissionOverwrites: {
              cache: new Map([
                ['role', { id: 'role', deny: new discord.PermissionsBitField([discord.PermissionFlagsBits.ViewChannel, discord.PermissionFlagsBits.SendMessages]) }],
                ['member', { id: 'member', deny: new discord.PermissionsBitField([discord.PermissionFlagsBits.SendMessages]) }],
                ['other', { id: 'other', deny: new discord.PermissionsBitField([discord.PermissionFlagsBits.ManageMessages]) }],
              ]),
              edit: async (id, permissions) => { if (extra.permissionsFail) throw Error('Forbidden'); edits.push([id, { ...permissions }]); },
            },
            send: async payload => { if (extra.sendFails) throw Error('Forbidden'); sent.push(payload); } };
        } },
        members: { fetchMe: async options => { assert.equal(options.force, true); return me; } },
      },
      res: { status: code => { assert.equal(code, 400); return { json: body => { error = body.error; } }; } },
    };
    const script = ts.transpileModule(`(async () => { ${validation} })()`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
    await vm.runInNewContext(script, context);
    assert.equal(error, expected);
    assert.equal(sent.length, !expected && !extra.unchanged ? 1 : 0);
    if (visible && type !== discord.ChannelType.GuildForum && !extra.permissionsFail) {
      assert.deepEqual(edits, [
        ['guild', { ViewChannel: true, SendMessages: true }],
        ['role', { ViewChannel: null, SendMessages: null }],
        ['member', { SendMessages: null }],
      ]);
    } else assert.equal(edits.length, 0);
    if (sent.length) {
      assert.equal(sent[0].flags, discord.MessageFlags.IsComponentsV2);
      const container = sent[0].components[0].toJSON();
      assert.equal(container.components.length, 1);
      assert.equal(container.components[0].content, '## DO NOT SEND MESSAGES HERE\n\nWe use this channel to catch spam bots. Sending a message here triggers **a softban**.');
    }
  }
});
const source = ts.transpileModule(fs.readFileSync('src/moderation.ts', 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
function setup() {
  const db = new DatabaseSync(':memory:');
  const context = { exports: {}, require: name => name === './log-routes.js' ? { logRoute: () => undefined } : name === 'discord.js' ? discord : name === './log-webhooks.js' ? { sendLog: (_guild, channel, _kind, payload) => channel.send(payload) } : { db }, URL, setTimeout, clearTimeout, console: { error() {} } };
  vm.createContext(context); vm.runInContext(source, context);
  const events = [], responses = [];
  let actorAllowed = true, botAllowed = true, dmFails = false, targetError = null, higherRole = false;
  const user = { id: '222222222222222222', username: 'Member', send: async payload => { if (dmFails) throw Error('Closed DM'); events.push(['dm', payload]); } };
  const actor = { id: '111111111111111111', user: { username: 'Moderator' }, permissions: { has: () => actorAllowed }, roles: { highest: { comparePositionTo: () => higherRole ? -1 : 1 } } };
  const target = { roles: { highest: {} }, moderatable: true, kickable: true, bannable: true, timeout: async value => events.push(['timeout', value]), kick: async () => events.push(['kick']) };
  const me = { id: '333333333333333333', permissions: { has: () => botAllowed }, roles: { highest: { comparePositionTo: () => 1 } } };
  const guild = { id: '444444444444444444', name: 'Server', ownerId: '555555555555555555', members: { fetch: async id => { if (id === actor.id) return actor; if (targetError) throw targetError; return target; }, fetchMe: async () => me, ban: async (_id, options) => events.push(['ban', options]) }, bans: { remove: async () => events.push(['unban']) }, channels: { fetch: async () => ({ isSendable: () => true, send: async payload => events.push(['log', payload]) }) } };
  actor.guild = guild;
  function interaction(action, fields = {}, type = 'modal') {
    return { commandName: 'mod', customId: `moderation:${action}:${actor.id}`, guild, guildId: guild.id, user: { id: actor.id, tag: 'Moderator' }, memberPermissions: actor.permissions, deferred: false,
      isButton: () => type === 'button', isStringSelectMenu: () => type === 'select', isModalSubmit: () => type === 'modal',
      options: { getString: () => action }, fields: { getSelectedUsers: () => ({ first: () => user }), getTextInputValue: name => fields[name] ?? (name === 'reason' ? 'Rule violation' : '') },
      client: { users: { fetch: async id => id === user.id ? user : { username: 'Moderator' } } },
      deferReply: async function (options) { this.deferred = true; this.replyFlags = options?.flags; }, deferUpdate: async function () { this.deferred = true; events.push(['defer']); },
      reply: async payload => responses.push(payload), editReply: async payload => responses.push(payload), showModal: async modal => events.push(['modal', modal.toJSON()]),
      channelId: 'channel', channel: { permissionsFor: () => ({ has: () => true }), bulkDelete: async amount => { events.push(['purge', amount]); return { size: amount }; } }
    };
  }
  context.exports.moderationSettings(guild.id);
  db.prepare("UPDATE moderation_settings SET enabled = 1 WHERE guild_id = ?").run(guild.id);
  return { db, api: context.exports, events, responses, interaction, actor, user, guild, setActor: v => actorAllowed = v, setBot: v => botAllowed = v, failDM: () => dmFails = true, targetError: v => targetError = v, higherRole: () => higherRole = true };
}
const content = payload => payload.components ? payload.components.flatMap(c => c.toJSON().components.filter(v => v.type === 10).map(v => v.content)).join('\n') : payload.embeds.map(e => e.toJSON().description).join('\n');

function menuInteraction(h, name, message) {
  const interaction = h.interaction('', {}, 'command');
  interaction.id = discord.SnowflakeUtil.generate().toString();
  interaction.commandName = name;
  interaction.isMessageContextMenuCommand = () => !!message;
  interaction.targetMessage = message;
  interaction.targetUser = h.user;
  interaction.targetId = message?.id ?? h.user.id;
  return interaction;
}

test('message and member Apps commands show the selected text in private modlogs', async () => {
  const h = setup();
  const commands = h.api.moderationCommands.map(command => command.toJSON());
  const defaultPermissions = type => Object.fromEntries(Array.from(commands.filter(command => command.type === type),
    command => [command.name, BigInt(command.default_member_permissions)]));
  const { ModerateMembers, ManageMessages, KickMembers, BanMembers } = discord.PermissionFlagsBits;
  assert.deepEqual(defaultPermissions(discord.ApplicationCommandType.Message), {
    Warn: ModerateMembers, Timeout: ModerateMembers, Kick: KickMembers, Softban: BanMembers, Ban: BanMembers, Purge: ManageMessages
  });
  assert.deepEqual(defaultPermissions(discord.ApplicationCommandType.User), {
    Modlogs: ModerateMembers, Timeout: ModerateMembers, Warn: ModerateMembers, Kick: KickMembers,
    Softban: BanMembers, Ban: BanMembers, 'Clear Warning': ModerateMembers
  });
  const message = { id: '777777777777777777', author: h.user, content: 'Original text\nwith **formatting** and ```code```' };
  const channelId = '666666666666666666';
  let canReadHistory = true;
  let messageReads = 0;
  h.guild.channels.fetch = async id => {
    assert.equal(id, channelId);
    return {
      isTextBased: () => true, type: discord.ChannelType.GuildText,
      permissionsFor: viewer => { assert.equal(viewer, h.actor); return { has: () => canReadHistory }; },
      messages: { fetch: async () => { messageReads++; throw Error('Message deleted'); } }
    };
  };
  for (const [label, action] of [['Warn', 'warn'], ['Timeout', 'timeout'], ['Kick', 'kick'], ['Softban', 'softban'], ['Ban', 'ban']]) {
    const menu = menuInteraction(h, label, message);
    assert.equal(await h.api.handleModerationContextCommand(menu), true);
    const modal = h.events.at(-1)[1];
    assert.equal(modal.custom_id, `moderation:${action}:${h.actor.id}:${h.user.id}:${message.id}:${BigInt(menu.id).toString(36)}`);
    assert(!modal.components.some(component => ['action', 'member', 'message-links'].includes(component.component?.custom_id)));
  }
  assert.equal(await h.api.handleModerationContextCommand(menuInteraction(h, 'Mod', message)), false);

  const fixedTarget = () => { throw Error('Message target should be fixed'); };
  async function submitMessageAction(label, selectedMessage, fields) {
    await h.api.handleModerationContextCommand(menuInteraction(h, label, selectedMessage));
    const submit = h.interaction('', fields);
    submit.customId = h.events.at(-1)[1].custom_id;
    submit.channelId = channelId;
    submit.fields.getSelectedUsers = fixedTarget;
    const getTextInputValue = submit.fields.getTextInputValue;
    submit.fields.getTextInputValue = name => {
      assert.notEqual(name, 'message-links');
      return getTextInputValue(name);
    };
    await h.api.handleModerationCommand(submit);
    assert.equal(submit.replyFlags, discord.MessageFlags.Ephemeral);
  }
  await submitMessageAction('Warn', message, { reason: 'Linked warning' });
  const row = h.db.prepare('SELECT id,user_id,message_links,message_text FROM moderation_cases').get();
  assert.equal(row.user_id, h.user.id);
  assert.equal(row.message_text, message.content);
  const messageUrl = `https://discord.com/channels/${h.guild.id}/${channelId}/${message.id}`;
  assert.deepEqual(JSON.parse(row.message_links), [messageUrl]);
  const quotedMessage = `"${discord.escapeMarkdown(message.content)}"`;
  const warning = content(h.events.find(event => event[0] === 'dm')[1]);
  assert.equal(warning, `You were warned in Server for Linked warning\n\n${quotedMessage}`);

  const logs = menuInteraction(h, 'Modlogs');
  await h.api.handleModerationContextCommand(logs);
  assert.equal(logs.replyFlags, discord.MessageFlags.Ephemeral);
  const modlogs = content(h.responses.at(-1));
  assert.match(modlogs, /Linked warning/);
  assert(modlogs.includes(`**Message**\n${quotedMessage}`));
  assert(!modlogs.includes(messageUrl));
  assert.equal(messageReads, 0);
  assert(!('message_text' in h.api.moderationCases(h.guild.id)[0]));

  canReadHistory = false;
  await h.api.handleModerationContextCommand(menuInteraction(h, 'Modlogs'));
  assert(!content(h.responses.at(-1)).includes('Original text'));
  assert.equal(messageReads, 0);
  canReadHistory = true;

  await h.api.handleModerationContextCommand(menuInteraction(h, 'Clear Warning'));
  const clear = h.interaction('', { 'case-number': String(row.id) });
  clear.customId = h.events.at(-1)[1].custom_id;
  clear.fields.getSelectedUsers = fixedTarget;
  await h.api.handleModerationCommand(clear);
  assert.equal(h.db.prepare('SELECT cleared FROM moderation_cases WHERE id=?').get(row.id).cleared, 1);

  for (const [label, action] of [['Timeout', 'timeout'], ['Kick', 'kick'], ['Softban', 'softban'], ['Ban', 'ban']]) {
    const selectedMessage = { ...message, id: (BigInt(message.id) + BigInt(label.length)).toString() };
    await submitMessageAction(label, selectedMessage, { minutes: '10' });
    const record = h.db.prepare('SELECT user_id, message_links, message_text FROM moderation_cases WHERE action=?').get(action);
    assert.equal(record.user_id, h.user.id);
    assert.deepEqual(JSON.parse(record.message_links), [`https://discord.com/channels/${h.guild.id}/${channelId}/${selectedMessage.id}`]);
    assert.equal(record.message_text, selectedMessage.content);
    const dm = h.events.filter(([type]) => type === 'dm').at(-1)[1];
    assert.equal(dm.embeds[0].toJSON().color, 0xf45f77);
    assert(content(dm).endsWith(`\n\n${quotedMessage}`));
  }

  h.setActor(false);
  const kicker = menuInteraction(h, 'Kick', message);
  kicker.memberPermissions = new discord.PermissionsBitField(KickMembers);
  await h.api.handleModerationContextCommand(kicker);
  assert.equal(h.events.at(-1)[1].title, 'Kick member');
  await h.api.handleModerationContextCommand({ ...kicker, commandName: 'Ban' });
  assert.equal(h.responses.at(-1).flags, discord.MessageFlags.IsComponentsV2 | discord.MessageFlags.Ephemeral);
  await h.api.handleModerationContextCommand(menuInteraction(h, 'Softban'));
  assert.equal(h.responses.at(-1).flags, discord.MessageFlags.IsComponentsV2 | discord.MessageFlags.Ephemeral);
  h.db.close();
});

test('modlogs read older link-only cases and respect private thread membership', async () => {
  const h = setup();
  const channelId = '666666666666666666';
  const messageId = '777777777777777777';
  const url = `https://discord.com/channels/${h.guild.id}/${channelId}/${messageId}`;
  h.db.prepare('INSERT INTO moderation_cases (guild_id,user_id,moderator_id,action,reason,created_at,message_links) VALUES (?,?,?,?,?,?,?)')
    .run(h.guild.id, h.user.id, h.actor.id, 'warn', 'Old warning', new Date().toISOString(), JSON.stringify([url]));
  let joined = false;
  let sourceText = 'Text from the old case';
  let messageReads = 0;
  h.guild.channels.fetch = async id => {
    assert.equal(id, channelId);
    return {
      isTextBased: () => true, type: discord.ChannelType.PrivateThread,
      permissionsFor: () => new discord.PermissionsBitField([discord.PermissionFlagsBits.ViewChannel, discord.PermissionFlagsBits.ReadMessageHistory]),
      members: { fetch: async () => { if (!joined) throw Error('Not a thread member'); return h.actor; } },
      messages: { fetch: async ({ message }) => {
        messageReads++;
        assert.equal(message, messageId);
        if (sourceText === null) throw Error('Message deleted');
        return { content: sourceText, author: h.user };
      } }
    };
  };
  await h.api.handleModerationContextCommand(menuInteraction(h, 'Modlogs'));
  assert.equal(messageReads, 0);
  assert(!content(h.responses.at(-1)).includes(sourceText));
  joined = true;
  await h.api.handleModerationContextCommand(menuInteraction(h, 'Modlogs'));
  assert.equal(messageReads, 1);
  assert(content(h.responses.at(-1)).includes(`"${sourceText}"`));
  sourceText = null;
  await h.api.handleModerationContextCommand(menuInteraction(h, 'Modlogs'));
  assert.match(content(h.responses.at(-1)), /Message unavailable\./);
  assert(!content(h.responses.at(-1)).includes(url));

  const insert = h.db.prepare('INSERT INTO moderation_cases (guild_id,user_id,moderator_id,action,reason,created_at,message_links,message_text) VALUES (?,?,?,?,?,?,?,?)');
  for (let index = 0; index < 4; index++) {
    insert.run(h.guild.id, h.user.id, h.actor.id, 'warn', 'Long message', new Date().toISOString(), JSON.stringify([url]), 'Long message text '.repeat(200));
  }
  await h.api.handleModerationContextCommand(menuInteraction(h, 'Modlogs'));
  const longPage = h.responses.at(-1).components[0].toJSON().components.filter(component => component.type === discord.ComponentType.TextDisplay);
  assert(longPage.reduce((total, component) => total + component.content.length, 0) <= 4000);
  assert.equal(longPage.filter(component => component.content.endsWith('..."')).length, 4);
  h.db.close();
});

test('softban removes 24 hours of messages and records a ban if the unban fails', async () => {
  const h = setup();
  h.db.prepare('UPDATE moderation_settings SET log_channel_id=?').run('log');
  await h.api.handleModerationContextCommand(menuInteraction(h, 'Softban'));
  const submit = h.interaction('');
  submit.customId = h.events.at(-1)[1].custom_id;
  await h.api.handleModerationCommand(submit);
  assert.equal(h.events.find(event => event[0] === 'ban')[1].deleteMessageSeconds, 86400);
  assert(h.events.some(event => event[0] === 'unban'));
  assert.equal(h.db.prepare('SELECT action FROM moderation_cases WHERE id=1').get().action, 'softban');
  assert.match(content(h.events.find(event => event[0] === 'dm')[1]), /You can rejoin/);

  h.guild.bans.remove = async () => { throw Error('Discord rejected unban'); };
  await h.api.handleModerationCommand(h.interaction('softban'));
  assert.equal(h.db.prepare('SELECT action FROM moderation_cases WHERE id=2').get().action, 'ban');
  assert.match(content(h.responses.at(-1)), /still banned/);
  const log = h.events.filter(event => event[0] === 'log').at(-1)[1];
  assert.equal(log.embeds[0].toJSON().color, 0xf45f77);
  assert.match(content(log), /still banned/);
  assert.match(content(h.events.filter(event => event[0] === 'dm').at(-1)[1]), /^Banned from Server/);
  assert.doesNotMatch(content(h.events.filter(event => event[0] === 'dm').at(-1)[1]), /failed/);
  h.db.close();
});

test('moderation DMs quote pasted evidence only when it belongs to the recipient', async () => {
  const h = setup();
  const channelId = '666666666666666666';
  const messageId = '777777777777777777';
  const url = `https://discord.com/channels/${h.guild.id}/${channelId}/${messageId}`;
  let message = { author: h.user, content: 'i hate banana' };
  h.guild.channels.fetch = async () => ({
    isTextBased: () => true,
    permissionsFor: () => ({ has: () => true }),
    messages: { fetch: async () => message }
  });
  const softban = async () => {
    await h.api.handleModerationContextCommand(menuInteraction(h, 'Softban'));
    const submit = h.interaction('', { 'message-links': url });
    submit.customId = h.events.at(-1)[1].custom_id;
    await h.api.handleModerationCommand(submit);
    return content(h.events.filter(([type]) => type === 'dm').at(-1)[1]);
  };
  const description = 'Removed from Server.\nReason: Rule violation\nYou can rejoin the server.';
  assert.equal(await softban(), `${description}\n\n"i hate banana"`);
  message = { author: h.actor, content: 'Private moderator note' };
  assert.equal(await softban(), description);
  assert.equal(h.db.prepare('SELECT message_text FROM moderation_cases ORDER BY id DESC LIMIT 1').get().message_text, message.content);
  message = { author: h.user, content: '**🌴** '.repeat(550) };
  const longDm = await softban();
  assert(longDm.length <= 4096);
  assert(longDm.endsWith('..."'));
  message = null;
  assert.equal(await softban(), description);
  h.db.close();
});

test('moderation results offer follow-up actions for the target’s current status', async () => {
  const h = setup();
  const { UnknownMember, UnknownBan } = discord.RESTJSONErrorCodes;
  const { BanMembers, KickMembers, ModerateMembers } = discord.PermissionFlagsBits;
  const target = await h.guild.members.fetch(h.user.id);
  let timedOut = false;
  let banned = false;
  target.isCommunicationDisabled = () => timedOut;
  h.guild.bans.fetch = async options => {
    assert.deepEqual({ ...options }, { user: h.user.id, force: true });
    if (banned) return { user: h.user };
    throw Object.assign(Error('Unknown Ban'), { code: UnknownBan });
  };
  const actionRow = () => h.responses.at(-1).components[0].toJSON().components.find(c => c.type === discord.ComponentType.ActionRow);
  await h.api.handleModerationCommand(h.interaction('warn'));
  const buttons = actionRow().components;
  assert.deepEqual(buttons.map(button => button.label), ['View modlogs', 'Take more action']);
  assert(buttons.every(button => button.style === discord.ButtonStyle.Secondary));

  const openActions = async (permissions = [BanMembers, KickMembers, ModerateMembers]) => {
    const click = h.interaction('', {}, 'button');
    click.customId = buttons[1].custom_id;
    click.memberPermissions = new discord.PermissionsBitField(permissions);
    await h.api.handleModerationCommand(click);
    assert.equal(click.replyFlags, discord.MessageFlags.Ephemeral);
    return actionRow()?.components[0];
  };
  const submitAction = async (menu, action, cached) => {
    const select = h.interaction('', {}, 'select');
    select.customId = menu.custom_id;
    select.values = [action];
    select.client.users.cache = cached ? new Map([[h.user.id, h.user]]) : new Map();
    await h.api.handleModerationCommand(select);
    const modal = h.events.at(-1)[1];
    assert.equal(modal.custom_id, `moderation:${action}:${h.actor.id}:${h.user.id}`);
    assert.deepEqual(modal.components.filter(c => c.type === discord.ComponentType.Label).map(c => c.component.custom_id), ['reason']);
    const submit = h.interaction('');
    submit.customId = modal.custom_id;
    await h.api.handleModerationCommand(submit);
  };

  let menu = await openActions();
  assert.deepEqual(menu.options.map(option => option.value), ['ban', 'kick', 'timeout']);
  timedOut = true;
  menu = await openActions();
  assert.deepEqual(menu.options.map(option => option.value), ['ban', 'kick', 'untimeout']);
  assert.equal(menu.options[2].label, 'Untimeout');
  assert.deepEqual((await openActions([ModerateMembers])).options.map(option => option.value), ['untimeout']);
  await submitAction(menu, 'untimeout', true);
  assert(h.events.some(([type, duration]) => type === 'timeout' && duration === null));
  assert.equal(h.db.prepare("SELECT user_id FROM moderation_cases WHERE action='untimeout'").get().user_id, h.user.id);

  h.targetError(Object.assign(Error('Unknown Member'), { code: UnknownMember }));
  assert.deepEqual((await openActions()).options.map(option => option.value), ['ban']);
  banned = true;
  menu = await openActions();
  assert.deepEqual(menu.options.map(option => option.value), ['unban']);
  assert.equal(await openActions([ModerateMembers]), undefined);
  await submitAction(menu, 'unban', false);
  assert(h.events.some(([type]) => type === 'unban'));
  assert.equal(h.db.prepare("SELECT user_id FROM moderation_cases WHERE action='unban'").get().user_id, h.user.id);

  h.guild.bans.fetch = async () => { throw Error('Lookup unavailable'); };
  assert.equal(await openActions(), undefined);
  assert.match(content(h.responses.at(-1)), /Could not check this user's moderation status/);
  h.db.close();
});

test('Purge from here confirms and deletes only the bounded range in the channel', async () => {
  const h = setup();
  const now = Date.now();
  const idAt = offset => discord.SnowflakeUtil.generate({ timestamp: now + offset }).toString();
  const anchor = { id: idAt(-500), createdTimestamp: now - 500 };
  const menu = menuInteraction(h, 'Purge', anchor);
  menu.id = idAt(0);
  await h.api.handleModerationContextCommand(menu);
  const modal = h.events.at(-1)[1];
  assert.equal(modal.title, 'Purge from here');
  assert.equal(h.db.prepare('SELECT COUNT(*) n FROM moderation_cases').get().n, 0);

  const submit = h.interaction('');
  submit.customId = modal.custom_id;
  submit.channelId = '666666666666666666';
  const deleted = [];
  const newer = idAt(-10);
  let history = [idAt(1), newer, anchor.id, idAt(-501)];
  submit.channel.messages = {
    fetch: async ({ before, limit }) => new discord.Collection(history.filter(id => BigInt(id) < BigInt(before)).slice(0, limit)
      .map(id => [id, { id, delete: async () => deleted.push(id) }]))
  };
  submit.channel.bulkDelete = async ids => { deleted.push(...ids); return { size: ids.length }; };
  await h.api.handleModerationCommand(submit);
  assert.deepEqual(deleted, [newer, anchor.id]);
  assert.equal(submit.replyFlags, discord.MessageFlags.Ephemeral);
  assert.match(content(h.responses.at(-1)), /Deleted 2 messages/);

  history = Array.from({ length: 100 }, (_, index) => idAt(-index - 1)).concat(anchor.id);
  await h.api.handleModerationCommand(submit);
  assert.equal(deleted.length, 2);
  assert.match(content(h.responses.at(-1)), /exceeds 100/);

  history = [anchor.id];
  await h.api.handleModerationCommand(submit);
  assert.equal(deleted.at(-1), anchor.id);
  assert.match(content(h.responses.at(-1)), /Deleted 1 message\./);
  h.db.close();
});

test('warn -> escalation -> clear one -> separate histories; no errors leak into DMs', async () => {
  const h = setup();
  h.db.prepare('UPDATE moderation_settings SET log_channel_id=?,warning_rules=?').run('log', JSON.stringify([{ warnings: 2, action: 'kick' }, { warnings: 3, action: 'ban' }]));
  await h.api.handleModerationCommand(h.interaction('warn'));
  await h.api.handleModerationCommand(h.interaction('warn'));
  assert.equal(h.events.filter(e => e[0] === 'kick').length, 1);
  h.setBot(false);
  await h.api.handleModerationCommand(h.interaction('warn'));
  const lastDM = h.events.filter(e => e[0] === 'dm').at(-1)[1];
  assert(!content(lastDM).includes('failed'));
  assert(content(h.events.filter(e => e[0] === 'log').at(-1)[1]).includes('Bot lacks'));
  assert.equal(h.db.prepare("SELECT COUNT(*) n FROM moderation_cases WHERE action='warn' AND cleared=0").get().n, 3);
  await h.api.handleModerationCommand(h.interaction('clearwarnings', { 'case-number': '1' }));
  assert.equal(content(h.events.filter(e => e[0] === 'dm').at(-1)[1]), "Warning 'Rule violation' has been cleared from you");
  assert.equal(h.db.prepare("SELECT COUNT(*) n FROM moderation_cases WHERE action='warn' AND cleared=0").get().n, 2);
  await h.api.handleModerationCommand(h.interaction('warnings'));
  assert(content(h.responses.at(-1)).startsWith('**Modlogs'));
  assert(!content(h.responses.at(-1)).includes('Case 1 - Warn'));
  assert(content(h.responses.at(-1)).includes('Kick'));
  const cleared = h.interaction('warnings', {}, 'button'); cleared.customId = `mod-tools:cleared:${h.actor.id}:${h.user.id}`;
  await h.api.handleModerationCommand(cleared);
  assert(content(h.responses.at(-1)).includes('Case 1 - Warn (cleared)'));
  assert(!content(h.responses.at(-1)).includes('~~'));
  assert(h.responses.at(-1).components[0].toJSON().components.at(-1).components.every(b => b.style === 2));
  h.db.close();
});
test('all direct punishments, reversals, purge, form validation, and protected clear records', async () => {
  const h = setup();
  for (const action of ['timeout', 'untimeout', 'kick', 'ban', 'unban', 'purge']) await h.api.handleModerationCommand(h.interaction(action, { minutes: '10', amount: '5', 'user-id': h.user.id }));
  assert(h.events.some(e => e[0] === 'timeout' && e[1] === 600000));
  assert(h.events.some(e => e[0] === 'timeout' && e[1] === null));
  assert(h.events.some(e => e[0] === 'unban'));
  assert(h.events.some(e => e[0] === 'purge' && e[1] === 5));
  for (const action of ['unban', 'untimeout']) {
    const row = h.db.prepare('SELECT id FROM moderation_cases WHERE action=?').get(action);
    await h.api.handleModerationCommand(h.interaction('clearwarnings', { 'case-number': String(row.id) }));
    assert(content(h.responses.at(-1)).includes('cannot be cleared'));
  }
  const before = h.db.prepare('SELECT COUNT(*) n FROM moderation_cases').get().n;
  await h.api.handleModerationCommand(h.interaction('timeout', { minutes: '40321' }));
  await h.api.handleModerationCommand(h.interaction('purge', { amount: '101' }));
  assert.equal(h.db.prepare('SELECT COUNT(*) n FROM moderation_cases').get().n, before);
  for (const action of ['warn','warnings','clearwarnings','timeout','untimeout','kick','ban','unban','purge']) assert(h.api.moderationModal(action,h.actor.id).toJSON().components.length <= 5);
  assert.throws(() => h.api.validateWarningRules([{ warnings: 2, action: 'ban' }, { warnings: 2, action: 'kick' }]));
  h.db.close();
});
test('permission, role, lookup failure, closed DM, and interaction ownership protections', async () => {
  const h = setup(); h.setActor(false);
  await h.api.handleModerationCommand(h.interaction('warn')); assert.equal(h.events.length, 0);
  h.setActor(true); h.higherRole(); await h.api.handleModerationCommand(h.interaction('kick')); assert(!h.events.some(e => e[0] === 'kick'));
  const h2 = setup(); h2.targetError(Object.assign(Error('Forbidden'), { code: 50013 }));
  await h2.api.handleModerationCommand(h2.interaction('ban')); assert(!h2.events.some(e => e[0] === 'ban'));
  h2.targetError(null); h2.failDM(); await h2.api.handleModerationCommand(h2.interaction('warn'));
  assert.equal(h2.db.prepare("SELECT COUNT(*) n FROM moderation_cases WHERE action='warn'").get().n, 1);
  assert(content(h2.responses.at(-1)).includes('DM could not'));
  const click = h2.interaction('warn', {}, 'button'); click.customId = `mod-tools:logs:other:${h2.user.id}`;
  await h2.api.handleModerationCommand(click); assert(content(h2.responses.at(-1)).includes('own /mod'));
  h.db.close(); h2.db.close();
});

test('pagination acknowledgements, empty history, and modal opening without member lookup', async () => {
  const h = setup();
  h.targetError(Error('Slow member lookup'));
  await h.api.handleModerationCommand(h.interaction('timeout', {}, 'command'));
  assert(h.events.some(e => e[0] === 'modal'));
  h.targetError(null);
  const insert = h.db.prepare('INSERT INTO moderation_cases (guild_id,user_id,moderator_id,action,reason,created_at) VALUES (?,?,?,?,?,?)');
  for (let n = 0; n < 9; n++) insert.run(h.guild.id,h.user.id,h.actor.id,'warn','Reason '+n,'2026-10-07T12:00:00Z');
  const click = h.interaction('warnings', {}, 'button');
  click.customId = 'mod-tools:logs-page:'+h.actor.id+':'+h.user.id+':999';
  await h.api.handleModerationCommand(click);
  assert(h.events.some(e => e[0] === 'defer'));
  const last = h.responses.at(-1).components[0].toJSON();
  assert(content(h.responses.at(-1)).includes('Page 3/3'));
  assert.equal(last.components.at(-1).components[1].disabled,true);
  h.db.exec('DELETE FROM moderation_cases');
  await h.api.handleModerationCommand(h.interaction('warnings'));
  assert(!content(h.responses.at(-1)).includes('Page '));
  h.db.close();
});

test('configured admin and moderator roles grant only their intended actions', async () => {
  const h=setup();h.setActor(false);
  h.db.prepare('UPDATE moderation_settings SET admin_role_id=?,moderator_role_id=?').run('first-admin,admin-role','first-mod,mod-role');
  const moderator=h.interaction('warn',{},'command');moderator.member={roles:['mod-role']};
  await h.api.handleModerationCommand(moderator);assert(h.events.some(e=>e[0]==='modal'));
  const ban=h.interaction('ban',{},'command');ban.member={roles:['mod-role']};
  await h.api.handleModerationCommand(ban);assert(content(h.responses.at(-1)).includes('permission'));
  const admin=h.interaction('ban',{},'command');admin.member={roles:['admin-role']};
  const before=h.events.length;await h.api.handleModerationCommand(admin);assert.equal(h.events.length,before+1);assert.equal(h.events.at(-1)[0],'modal');
  h.db.close();
});

test('honeypot softbans once, skips exempt accounts, and records failed unban as ban', async () => {
  const h = setup();
  h.db.prepare('UPDATE moderation_settings SET honeypot_channel_id=?,log_channel_id=?').run('trap', 'log');
  const member = await h.guild.members.fetch(h.user.id);
  member.id = h.user.id;
  member.permissions = { has: () => false };
  member.roles.cache = new Map();
  const message = { delete: async () => h.events.push(['delete']), guild: h.guild, author: h.user, content: 'Honeypot post', channelId: 'trap', url: 'https://discord.com/channels/guild/trap/message', client: { user: { username: 'Bot' } } };
  assert.equal(await h.api.handleHoneypotMessage({ ...message, channelId: 'other' }), false);
  assert.equal(await h.api.handleHoneypotMessage({ ...message, author: { ...h.user, bot: true } }), false);
  assert.equal(await h.api.handleHoneypotMessage({ ...message, webhookId: 'webhook' }), false);
  assert.equal(h.events.filter(e => e[0] === 'dm').length, 0);
  h.db.prepare('UPDATE moderation_settings SET honeypot_exempt_role_ids=?').run('trusted,member');
  member.roles.cache.set('member', {});
  assert.equal(await h.api.handleHoneypotMessage(message), true);
  assert.deepEqual(h.events, [['delete']]);
  assert.equal(h.db.prepare('SELECT COUNT(*) n FROM moderation_cases').get().n, 0);
  h.events.length = 0;
  member.roles.cache.clear();
  await Promise.all([h.api.handleHoneypotMessage(message), h.api.handleHoneypotMessage(message)]);
  assert.deepEqual(h.events.filter(e => ['dm','ban','unban'].includes(e[0])).map(e => e[0]), ['dm','ban','unban']);
  const dm = h.events.find(e => e[0] === 'dm')[1];
  assert.equal(dm.embeds[0].toJSON().color, 0xf45f77);
  assert.equal(content(dm), 'You were banned from Server for posting in a honeypot channel.\n\n"Honeypot post"');
  assert.deepEqual(h.events.filter(e => ['ban','unban'].includes(e[0])).map(e => e[0]), ['ban','unban']);
  assert.equal(h.db.prepare('SELECT action FROM moderation_cases').get().action, 'softban');
  assert.equal(h.db.prepare('SELECT message_text FROM moderation_cases').get().message_text, message.content);
  h.guild.bans.remove = async () => { throw Error('Network failure'); };
  await h.api.handleHoneypotMessage(message);
  assert.equal(h.db.prepare('SELECT action FROM moderation_cases ORDER BY id DESC LIMIT 1').get().action, 'ban');
  assert(content(h.events.filter(e => e[0] === 'log').at(-1)[1]).includes('remains banned'));
  h.failDM();
  await h.api.handleHoneypotMessage(message);
  assert.equal(h.events.filter(e => e[0] === 'ban').length, 3);
  assert(content(h.events.filter(e => e[0] === 'log').at(-1)[1]).includes('Could not DM member.'));
  assert(content(h.events.filter(e => e[0] === 'log').at(-1)[1]).includes('remains banned'));
  member.permissions.has = () => true;
  const bansBefore = h.events.filter(e => e[0] === 'ban').length;
  assert.equal(await h.api.handleHoneypotMessage(message), true);
  assert.equal(h.events.at(-1)[0], 'delete');
  assert.equal(h.events.filter(e => e[0] === 'ban').length, bansBefore);
  await h.api.handleHoneypotMessage({ ...message, delete: async () => { throw Error('Forbidden'); } });
  assert.equal(h.events.filter(e => e[0] === 'ban').length, bansBefore);
  assert(content(h.events.filter(e => e[0] === 'log').at(-1)[1]).includes('Manage Messages'));
  h.db.close();
});

test('AutoMod records blocks and native timeouts and issues warnings only for opted-in blocks', async () => {
  const h = setup();
  const source = ts.transpileModule(fs.readFileSync('src/automod.ts', 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
  }).outputText;
  const context = {
    exports: {},
    require: name => {
      if (name === 'discord.js') return discord;
      if (name === './moderation.js') return h.api;
      if (name === './log-routes.js') return { logRoute: () => undefined };
      if (name === './log-webhooks.js') return { sendLog: (_guild, channel, _kind, payload) => channel.send(payload) };
      return { db: h.db };
    },
    console: { error() {} }
  };
  vm.runInNewContext(source, context);
  h.guild.client = { user: await h.guild.members.fetchMe(), users: { fetch: async () => h.user } };
  h.guild.members.fetch = async () => h.actor;
  h.db.prepare('UPDATE moderation_settings SET log_channel_id=? WHERE guild_id=?').run('logs', h.guild.id);
  const ruleId = '666666666666666666';
  const { BlockMessage, Timeout, SendAlertMessage } = discord.AutoModerationActionType;
  const fire = (type, metadata = {}) => context.exports.handleAutoModAction({
    guild: h.guild, user: h.user, userId: h.user.id, ruleId, channelId: '777777777777777777',
    action: { type, metadata }, autoModerationRule: { name: 'Invite links' }, content: 'Blocked message'
  });

  await fire(BlockMessage);
  assert.equal(h.api.moderationCases(h.guild.id).length, 0);
  h.db.prepare('INSERT INTO automod_rules VALUES (?,?,NULL)').run(h.guild.id, ruleId);
  await fire(BlockMessage);
  h.db.prepare('UPDATE automod_rules SET warning_actor_id=?').run(h.actor.id);
  await fire(SendAlertMessage);
  await fire(Timeout, { durationSeconds: 300 });
  await fire(BlockMessage);

  assert.deepEqual(Array.from(h.api.moderationCases(h.guild.id), row => row.action), ['warn', 'timeout', 'automod']);
  assert.equal(h.events.filter(([type]) => type === 'dm').length, 1);
  assert.equal(h.events.filter(([type]) => type === 'log').length, 3);
  assert.equal(content(h.events.find(([type]) => type === 'dm')[1]), 'You were warned in Server for triggering AutoMod rule "Invite links"\n\n"Blocked message"');
  for (const [, payload] of h.events.filter(([type]) => type === 'log')) {
    assert.equal(payload.embeds[0].toJSON().color, 0xf45f77);
  }
});

test('Discord audit timeouts and removals create one case each without duplicating Crazyland actions', async () => {
  const h = setup();
  const botUser = await h.guild.members.fetchMe();
  h.guild.client = { user: botUser, users: { fetch: async () => h.user } };
  h.db.prepare('UPDATE moderation_settings SET log_channel_id=? WHERE guild_id=?').run('logs', h.guild.id);
  const createdAt = new Date('2026-11-13T12:00:00Z');
  const expiry = '2026-11-13T12:05:00Z';
  const key = 'communication_disabled_until';
  const entry = {
    id: '1', action: discord.AuditLogEvent.MemberUpdate, targetId: h.user.id,
    executorId: h.actor.id, executor: h.actor.user, createdAt, createdTimestamp: +createdAt,
    reason: 'Flooding chat', changes: [{ key, new: expiry }]
  };
  await Promise.all([h.api.handleDiscordTimeout(entry, h.guild), h.api.handleDiscordTimeout(entry, h.guild)]);
  await h.api.handleDiscordTimeout({ ...entry, id: '2', reason: null, changes: [{ key, old: expiry }] }, h.guild);
  await h.api.handleDiscordTimeout({ ...entry, id: '3', executorId: botUser.id }, h.guild);
  await h.api.handleDiscordTimeout({ ...entry, id: '4', changes: [{ key: 'nick', new: 'Nickname' }] }, h.guild);
  await h.api.handleDiscordTimeout({ ...entry, id: '5', changes: [{ key, old: '2026-11-13T11:55:00Z' }] }, h.guild);
  await h.api.handleDiscordTimeout({ ...entry, id: '6', action: discord.AuditLogEvent.AutoModerationUserCommunicationDisabled }, h.guild);

  const cases = h.api.moderationCases(h.guild.id);
  assert.deepEqual(Array.from(cases, row => row.action), ['untimeout', 'timeout']);
  assert.equal(cases[1].reason, 'Flooding chat - 5 minutes');
  assert.equal(cases[1].moderator_id, h.actor.id);
  assert.equal(cases[1].user_id, h.user.id);
  assert.deepEqual(h.events.map(([type]) => type), ['log', 'log']);
  assert.match(content(h.events[0][1]), /Timeout: Member\nMod: Moderator\nLength: 5 minutes\nReason: Flooding chat/);
  assert.equal(h.events[0][1].embeds[0].toJSON().color, 0xf45f77);
});
