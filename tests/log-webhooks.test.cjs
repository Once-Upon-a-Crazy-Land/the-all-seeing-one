const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');
const source = ts.transpileModule(fs.readFileSync('src/log-webhooks.ts','utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
const logAvatar = fs.readFileSync('public/assets/logcogs.png');
function harness(identity) {
  const db = { exec() {}, prepare() { return { get() { return identity; } }; } };
  const context = { exports: {}, require: name => name === 'node:fs' ? fs : name === 'discord.js' ? require('discord.js') : ({ db }), console: { error() {} } };
  vm.runInNewContext(source, context);
  return context.exports;
}
test('logs automatically share webhook creation and ignore legacy custom identities', async () => {
  for (const [kind, username] of [['moderation', 'Crazyland Moderation'], ['economy', 'Crazyland Economy']]) {
    const api = harness({ enabled: 0, name: 'Old custom name', avatar_url: 'https://example.com/avatar.png' });
    const created = [];
    const sent = [];
    const guild = { client: { user: { id: 'bot' } } };
    const channel = {
      id: 'channel',
      fetchWebhooks: async () => ({ find: () => undefined }),
      createWebhook: async options => {
        created.push(options);
        return { id: 'hook', send: async payload => sent.push(payload) };
      },
      send: async () => assert.fail('unexpected fallback')
    };
    await Promise.all([api.sendLog(guild, channel, kind, { embeds: [] }), api.sendLog(guild, channel, kind, { embeds: [] })]);
    assert.equal(created.length, 1);
    assert.deepEqual(created[0].avatar, logAvatar);
    assert.equal(sent.length, 2);
    assert.equal(sent[0].username, username);
    assert.equal(sent[0].avatarURL, undefined);
    assert.equal(sent[0].allowedMentions.parse.length, 0);
  }
});
test('existing owned webhooks are reused and updated to the shared log avatar', async () => {
  const api = harness(undefined);
  const guild = { client: { user: { id: 'bot' } } };
  for (const kind of ['moderation', 'economy']) {
    const edits = [];
    const hook = {
      id: `${kind}-hook`, owner: { id: 'bot' }, name: `Crazyland ${kind} logs`, token: 'private',
      edit: async options => edits.push(options),
      send: async payload => assert.equal(payload.avatarURL, undefined)
    };
    const channel = {
      id: 'channel',
      fetchWebhooks: async () => [hook],
      createWebhook: async () => assert.fail('should reuse'),
      send: async () => assert.fail('unexpected fallback')
    };
    await api.sendLog(guild, channel, kind, {});
    await api.sendLog(guild, channel, kind, {});
    assert.equal(edits.length, 1);
    assert.deepEqual(edits[0].avatar, logAvatar);
  }
});
test('webhook failures fall back to bot delivery', async () => {
  const api=harness({enabled:1,name:'Logs',avatar_url:''}),payload={embeds:[]};let received;
  const channel={id:'channel',fetchWebhooks:async()=>{throw Error('Missing permissions');},createWebhook:async()=>{},send:async value=>{received=value;}};
  await api.sendLog({},channel,'moderation',payload);assert.equal(received,payload);
});

test('webhook setup reports missing channel permissions before creating a webhook', async () => {
  const api=harness(undefined);let created=false;
  const guild={members:{fetchMe:async()=>({})}};
  const channel={fetchWebhooks:async()=>[],createWebhook:async()=>{created=true;},permissionsFor:()=>({has:()=>false})};
  await assert.rejects(api.ensureLogWebhook(guild,channel,'moderation'), /View Channel and Manage Webhooks/);
  assert.equal(created,false);
});
