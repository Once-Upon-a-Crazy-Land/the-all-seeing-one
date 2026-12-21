const {test} = require('node:test');
const assert = require('node:assert/strict');
const {DatabaseSync} = require('node:sqlite');
const ts = require('typescript');
const fs = require('node:fs');
const vm = require('node:vm');

test('routes isolate sources and log types and never fall back to a local channel', async () => {
  const db = new DatabaseSync(':memory:');
  const api = {};
  const code = ts.transpileModule(fs.readFileSync('src/log-routes.ts','utf8'), {
    compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}
  }).outputText;
  vm.runInNewContext(code,{exports:api,require:name=>name === './db.js' ? {db} : require(name)});
  const cache = new Map();
  const guild = {id:'a',client:{guilds:{cache}},channels:{cache:new Map([['staff','local']])}};
  db.exec("INSERT INTO log_routes VALUES ('a','moderation','b','staff')");
  const route = api.logRoute(guild,'moderation');
  assert.equal(api.logRoute(guild,'economy'),undefined);
  assert.equal(api.logRoute({id:'b'},'moderation'),undefined);
  assert.equal(api.externalChannel(guild,route),undefined);
  cache.set('b',{channels:{cache:new Map([['staff','remote']])}});
  assert.equal(api.externalChannel(guild,route),'remote');
  assert.throws(()=>db.exec("INSERT INTO log_routes VALUES ('a','economy','a','local')"));
  guild.members = {fetch:async ({user,force})=>({permissions:{has:()=>force && user==='manager'}})};
  assert.equal(await api.manages(guild,'manager'),true);
  assert.equal(await api.manages(guild,'visitor'),false);
  db.close();
});
