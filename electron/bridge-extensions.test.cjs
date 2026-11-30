const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');

function loadBrowser({ stored = {}, id = 'installation-a', focused = true, userAgent = 'Chrome/130',
  control = { version: 1, enabled: true, revision: 1 }, fetchHook, queryHook,
  tabs = [{ id: 1, url: 'https://example.com/a', title: 'Example' }] } = {}) {
  if (!stored.kewuBridgeToken) stored.kewuBridgeToken = 'a'.repeat(64);
  const event = { addListener() {} };
  const requests = [];
  const actions = [];
  const context = vm.createContext({
    navigator: { userAgent }, URL, AbortSignal, crypto: { randomUUID: () => id },
    setTimeout() {},
    fetch: async (url, options) => {
      const body = JSON.parse(options.body);
      requests.push({ url, ...body, headers: options.headers });
      actions.push(body.requestType || 'snapshot');
      const overridden = await fetchHook?.(body, url, options);
      if (overridden) return overridden;
      return { ok: true, json: async () => body.requestType === 'browser-control'
        ? { ok: true, requestType: 'browser-control', control }
        : { ok: true, matches: (body.candidates || []).map(item => ({ candidateKey: item.candidateKey, whitelist: [], blacklist: [] })) } };
    },
    chrome: {
      storage: { local: { get: async () => stored, set: async values => Object.assign(stored, values) } },
      runtime: { id: 'a'.repeat(32), getManifest: () => ({version:'1.1.1'}), onInstalled:event, onStartup:event, onMessage:event },
      alarms: { create() {}, onAlarm:event },
      windows: { getLastFocused: async () => { actions.push('query-focus'); return {focused}; }, onFocusChanged:event },
      tabs: { query: async () => { actions.push('query-tabs'); await queryHook?.(); return tabs; },
        onActivated:event, onRemoved:event, onCreated:event, onAttached:event, onDetached:event, onUpdated:event },
    },
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'browser-extension', 'service-worker.js'), 'utf8'), context);
  return { context, requests, actions, stored, run: code => vm.runInContext(code, context) };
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
  assert.equal(foreground.plugin.minAppVersion,'2.5.1');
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
  run("refreshBrowserControl = async () => ({ bridge: { endpoint: 'http://127.0.0.1:17321/plugin-bridge', headers: { Authorization: 'Bearer ' + 'a'.repeat(64) } } }); collectSnapshot = async () => ({}); fetch = fakeFetch;");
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

test('paused browser keeps only an authenticated identity heartbeat without reading tabs or focus', async () => {
  const browser = loadBrowser({ control: { version: 1, enabled: false, revision: 4 } });
  await browser.run('pushSnapshot()');
  assert.deepEqual(browser.actions, ['browser-control']);
  assert.equal(browser.requests.length, 1);
  const heartbeat = browser.requests[0];
  assert.equal(heartbeat.plugin.id, 'official-browser-bridge-chrome-installation-a');
  assert.equal(heartbeat.headers.Authorization, `Bearer ${'a'.repeat(64)}`);
  assert.equal(heartbeat.candidates, undefined);
  assert.equal(heartbeat.snapshot, undefined);
  assert.equal(browser.stored.kewuBridgeStatus.state, 'paused');
  assert.equal(browser.run('pausedUntil > Date.now()'), true);
});

test('old desktop control responses fail closed before any webpage information is read', async () => {
  const browser = loadBrowser({ fetchHook: async () => ({ ok: true, json: async () => ({ ok: true, matches: [] }) }) });
  await assert.rejects(browser.run('pushSnapshot()'), /browser_control_unsupported/);
  assert.deepEqual(browser.actions, ['browser-control']);
  assert.equal(browser.stored.kewuBridgeStatus.state, 'unsupported');
});

test('invalid pairing never reads browser tabs', async () => {
  const browser = loadBrowser({ fetchHook: async () => ({ ok: false, status: 401 }) });
  await assert.rejects(browser.run('pushSnapshot()'), /pairing_required/);
  assert.deepEqual(browser.actions, ['browser-control']);
  assert.equal(browser.stored.kewuBridgeStatus.state, 'pairing-required');
});

test('enabled collection obtains control first and attaches its revision to rules and snapshots', async () => {
  const browser = loadBrowser({ control: { version: 1, enabled: true, revision: 7 },
    tabs: [{ id: 1, url: 'https://user:password@example.com/a?secret=value#fragment', title: 'Example' }] });
  await browser.run('pushSnapshot()');
  assert.equal(browser.actions[0], 'browser-control');
  assert.equal(browser.requests.length, 3);
  assert.equal(browser.requests[1].requestType, 'match-rules');
  assert.equal(browser.requests[1].controlRevision, 7);
  assert.equal(browser.requests[2].controlRevision, 7);
  assert.equal(browser.requests[1].candidates[0].normalizedTitle, 'https://example.com/a');
  assert.equal(browser.requests[1].candidates[0].displayName, 'Example');
  assert.equal(JSON.stringify(browser.requests).includes('secret=value'), false);
  assert.equal(JSON.stringify(browser.requests).includes('user:password'), false);
});

test('a rejected or failed rule request cannot fall back to an unfiltered snapshot', async () => {
  const browser = loadBrowser({ fetchHook: async body => body.requestType === 'match-rules'
    ? { ok: false, status: 409 } : undefined });
  await assert.rejects(browser.run('pushSnapshot()'), /bridge_http_409/);
  assert.deepEqual(browser.requests.map(item => item.requestType), ['browser-control', 'match-rules']);
});

test('incomplete rule results cannot silently omit a tab blacklist check', async () => {
  const browser = loadBrowser({ fetchHook: async body => body.requestType === 'match-rules'
    ? { ok: true, json: async () => ({ ok: true, matches: [] }) } : undefined });
  await assert.rejects(browser.run('pushSnapshot()'), /incomplete_rule_response/);
  assert.deepEqual(browser.requests.map(item => item.requestType), ['browser-control', 'match-rules']);
});

test('duplicate URLs keep independent title rules and active-tab identity', async () => {
  const browser = loadBrowser({ tabs: [
    { id: 1, url: 'https://example.com/a', title: 'Blocked page' },
    { id: 2, url: 'https://example.com/a', title: 'Allowed page' },
  ], fetchHook: async body => body.requestType === 'match-rules' ? { ok: true, json: async () => ({ ok: true,
    matches: body.candidates.map(candidate => ({ candidateKey: candidate.candidateKey, whitelist: [],
      blacklist: candidate.displayName === 'Blocked page' ? [{ id: 'blocked-title' }] : [] })),
  }) } : undefined });
  await browser.run('pushSnapshot()');
  const snapshot = browser.requests[2].snapshot;
  assert.equal(snapshot.records.length, 1);
  assert.equal(snapshot.focusedClassificationKeys.length, 0);
  assert.notEqual(browser.requests[1].candidates[0].candidateKey, browser.requests[1].candidates[1].candidateKey);
});

test('changing pairing during collection never sends collected data to the former endpoint', async () => {
  const stored = {};
  const browser = loadBrowser({ stored, queryHook: async () => { stored.kewuBridgeToken = 'b'.repeat(64); } });
  await assert.rejects(browser.run('pushSnapshot()'), /pairing_changed/);
  assert.deepEqual(browser.requests.map(item => item.requestType), ['browser-control']);
});

test('popup control status checks never query tabs, even for enabled collection', async () => {
  const browser = loadBrowser();
  await browser.run('refreshBrowserControl()');
  assert.deepEqual(browser.actions, ['browser-control']);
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
