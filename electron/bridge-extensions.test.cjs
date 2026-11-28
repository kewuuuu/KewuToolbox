const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');

function loadBrowser({ stored = {}, id = 'installation-a', focused = true, userAgent = 'Chrome/130' } = {}) {
  if (!stored.kewuBridgeToken) stored.kewuBridgeToken = 'a'.repeat(64);
  const event = { addListener() {} };
  const context = vm.createContext({
    navigator: { userAgent }, URL, AbortSignal, crypto: { randomUUID: () => id },
    setTimeout() {},
    fetch: async () => ({ ok: true, json: async () => ({ok:true, matches:[]}) }),
    chrome: {
      storage: { local: { get: async () => stored, set: async values => Object.assign(stored, values) } },
      runtime: { getManifest: () => ({version:'1.0.4'}), onInstalled:event, onStartup:event, onMessage:event },
      alarms: { create() {}, onAlarm:event },
      windows: { getLastFocused: async () => ({focused}), onFocusChanged:event },
      tabs: { query: async () => [{ url:'https://example.com/a', title:'Example' }],
        onActivated:event, onRemoved:event, onCreated:event, onAttached:event, onDetached:event, onUpdated:event },
    },
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'browser-extension', 'service-worker.js'), 'utf8'), context);
  return { context, run: code => vm.runInContext(code, context) };
}

test('browser profile installation IDs remain stable and do not collide across installations', async () => {
  const stored = {};
  const first = await loadBrowser({stored}).run('getPluginMeta()');
  const restarted = await loadBrowser({stored, id:'would-be-new-id'}).run('getPluginMeta()');
  const second = await loadBrowser({id:'installation-b'}).run('getPluginMeta()');
  assert.equal(first.id, restarted.id);
  assert.notEqual(first.id, second.id);
});

test('background browser reports open tabs without claiming focus', async () => {
  const background = await loadBrowser({focused:false}).run('collectSnapshot()');
  const foreground = await loadBrowser({focused:true}).run('collectSnapshot()');
  assert.equal(background.snapshot.records.length, 1);
  assert.equal(background.snapshot.focusedClassificationKeys.length, 0);
  assert.equal(foreground.snapshot.focusedClassificationKeys.length, 1);
  assert.equal(foreground.protocolVersion,'1.1');
  assert.equal(foreground.plugin.minAppVersion,'2.5.0');
});

test('browser snapshot pushes stay sequential and coalesce a pending update', async () => {
  const { context, run } = loadBrowser();
  const completions = [];
  let active = 0;
  let maxActive = 0;
  context.fakeFetch = async () => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    await new Promise(resolve => completions.push(resolve));
    active -= 1;
    return {ok:true};
  };
  run('collectSnapshot = async () => ({}); fetch = fakeFetch;');
  const first = run('pushSnapshot()');
  for (let index = 0; index < 20 && completions.length === 0; index += 1) await Promise.resolve();
  await run('pushSnapshot()');
  await run('pushSnapshot()');
  assert.equal(completions.length, 1);
  completions[0]();
  for (let index = 0; index < 20 && completions.length < 2; index += 1) await Promise.resolve();
  assert.equal(completions.length, 2);
  completions[1]();
  await first;
  assert.equal(maxActive, 1);
  assert.equal(run('pushRunning'), false);
});

function loadVsCode(platform, folders) {
  const context = vm.createContext({
    require: name => name === 'vscode' ? {workspace:{workspaceFolders:folders}, window:{state:{focused:false}}} : require(name),
    process: { platform, pid:123, execPath:platform === 'win32' ? 'C:/Code.exe' : '/usr/bin/code' },
    module: {exports:{}}, URL, Buffer, setInterval() {}, clearInterval() {},
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'vscode-extension', 'extension.js'), 'utf8'), context);
  return { context, run: code => vm.runInContext(code, context) };
}

test('VS Code preserves case-sensitive directory identity and remote workspace URIs', () => {
  const upper = loadVsCode('linux', [{uri:{scheme:'file', fsPath:'/projects/Foo'}}]).run('getWorkspaceIdentity()');
  const lower = loadVsCode('linux', [{uri:{scheme:'file', fsPath:'/projects/foo'}}]).run('getWorkspaceIdentity()');
  assert.notEqual(upper, lower);
  const remote = loadVsCode('linux', [{uri:{scheme:'vscode-remote', toString: () => 'vscode-remote://ssh-remote+server/project'}}]).run('getWorkspaceIdentity()');
  assert.match(remote, /ssh-remote\+server/);
});

test('disposing VS Code scheduler cancels a collected snapshot and queued retry', async () => {
  const { context, run } = loadVsCode('win32', []);
  let release;
  let posts = 0;
  context.collect = () => new Promise(resolve => { release = resolve; });
  context.post = async () => { posts += 1; };
  run('buildSnapshot = collect; postJson = post; globalThis.scheduler = createScheduler({});');
  const first = run('scheduler.run()');
  await run('scheduler.run()');
  run('scheduler.dispose()');
  release({});
  await first;
  await run('scheduler.run()');
  assert.equal(posts, 0);
});
