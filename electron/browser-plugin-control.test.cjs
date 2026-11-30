const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createBrowserPluginControl, isBrowserPlugin, CONTROL_FILE } = require('./browser-plugin-control.cjs');

const chromePlugin = { id: 'official-browser-bridge-chrome-installation-a', name: '浏览器 A', version: '1.1.1', extensionId: 'a'.repeat(32) };
const edgePlugin = { id: 'official-browser-bridge-edge-installation-b', name: '浏览器 B', version: '1.1.1' };

function temporaryDirectory(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kewu-browser-control-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test('pauses survive restart, offline time, and subsequent metadata heartbeats', t => {
  const directory = temporaryDirectory(t);
  let timestamp = Date.parse('2026-11-30T00:00:00Z');
  const control = createBrowserPluginControl(directory, { now: () => timestamp });
  const first = control.heartbeat(chromePlugin);
  assert.equal(first.enabled, true);
  assert.equal(first.revision, 1);
  assert.equal(first.browserId, 'chrome');
  assert.equal(first.extensionId, chromePlugin.extensionId);
  control.setEnabled(first.pluginId, false);
  timestamp += 1000 * 60 * 60 * 24 * 365;
  const restarted = createBrowserPluginControl(directory, { now: () => timestamp });
  assert.equal(restarted.list().length, 1);
  assert.equal(restarted.list()[0].enabled, false);
  const heartbeat = restarted.heartbeat({ ...chromePlugin, version: '1.1.2' });
  assert.equal(heartbeat.enabled, false);
  assert.equal(heartbeat.revision, 2);
  assert.equal(heartbeat.pluginVersion, '1.1.2');
  assert.equal(heartbeat.lastSeenAt, new Date(timestamp).toISOString());
  assert.deepEqual(createBrowserPluginControl(directory).list(), restarted.list());
});

test('pause and resume reject old in-flight revisions, with no effect on another browser', t => {
  const control = createBrowserPluginControl(temporaryDirectory(t));
  const chrome = control.heartbeat(chromePlugin);
  const edge = control.heartbeat(edgePlugin);
  assert.deepEqual(control.validateSnapshot(chrome.pluginId, 1), { ok: true });
  assert.equal(control.validateSnapshot(chrome.pluginId, undefined).error, 'browser_control_revision_required');
  assert.equal(control.validateSnapshot('unknown', 1).error, 'browser_control_required');
  control.setEnabled(chrome.pluginId, false);
  assert.equal(control.validateSnapshot(chrome.pluginId, chrome.revision).error, 'browser_collection_paused');
  assert.deepEqual(control.validateSnapshot(edge.pluginId, edge.revision), { ok: true });
  const resumed = control.setEnabled(chrome.pluginId, true);
  assert.equal(resumed.revision, 3);
  assert.equal(control.validateSnapshot(chrome.pluginId, chrome.revision).error, 'browser_control_revision_stale');
  assert.deepEqual(control.validateSnapshot(chrome.pluginId, resumed.revision), { ok: true });
  assert.equal(control.setEnabled(chrome.pluginId, true).revision, 3);
});

test('atomic disk failures neither report a saved toggle nor mutate memory or the previous file', t => {
  const directory = temporaryDirectory(t);
  const failingFs = { ...fs };
  const control = createBrowserPluginControl(directory, { fs: failingFs });
  control.heartbeat(chromePlugin);
  const before = fs.readFileSync(path.join(directory, CONTROL_FILE), 'utf8');
  failingFs.renameSync = () => { throw new Error('injected disk rename failure'); };
  assert.throws(() => control.setEnabled(chromePlugin.id, false), /injected disk rename failure/);
  assert.equal(control.list()[0].enabled, true);
  assert.equal(control.list()[0].revision, 1);
  assert.equal(fs.readFileSync(path.join(directory, CONTROL_FILE), 'utf8'), before);
  assert.deepEqual(fs.readdirSync(directory), [CONTROL_FILE]);
  assert.throws(() => control.heartbeat(edgePlugin), /injected disk rename failure/);
  assert.equal(control.list().length, 1);
});

test('unreadable or corrupt persisted state cannot reset paused browsers to enabled defaults', t => {
  const directory = temporaryDirectory(t);
  fs.writeFileSync(path.join(directory, CONTROL_FILE), '{not valid json');
  assert.throws(() => createBrowserPluginControl(directory));
  fs.writeFileSync(path.join(directory, CONTROL_FILE), JSON.stringify({ version: 2, instances: [] }));
  assert.throws(() => createBrowserPluginControl(directory), /invalid_browser_plugin_control_file/);
  assert.throws(() => createBrowserPluginControl(directory, {
    fs: { ...fs, readFileSync() { throw Object.assign(new Error('access denied'), { code: 'EACCES' }); } },
  }), /access denied/);
});

test('control instances stay scoped to their own data directories', t => {
  const first = createBrowserPluginControl(path.join(temporaryDirectory(t), 'first'));
  const second = createBrowserPluginControl(path.join(temporaryDirectory(t), 'second'));
  first.heartbeat(chromePlugin);
  first.setEnabled(chromePlugin.id, false);
  assert.equal(second.list().length, 0);
  second.heartbeat(chromePlugin);
  assert.equal(second.list()[0].enabled, true);
  assert.equal(first.list()[0].enabled, false);
  const exposed = first.list();
  exposed[0].enabled = true;
  assert.equal(first.list()[0].enabled, false);
});

test('high-frequency tab events do not rewrite liveness on every request', t => {
  let timestamp = Date.parse('2026-11-30T00:00:00Z');
  let writes = 0;
  const fileSystem = { ...fs, renameSync(...args) { writes += 1; return fs.renameSync(...args); } };
  const control = createBrowserPluginControl(temporaryDirectory(t), { fs: fileSystem, now: () => timestamp });
  control.heartbeat(chromePlugin);
  timestamp += 500;
  control.heartbeat(chromePlugin);
  assert.equal(writes, 1);
  timestamp += 30000;
  control.heartbeat(chromePlugin);
  assert.equal(writes, 2);
});

test('browser detection covers old and new IDs while leaving VS Code outside browser control', () => {
  for (const value of ['official-browser-bridge', chromePlugin.id, { id: edgePlugin.id },
    { pluginId: chromePlugin.id }, { plugin: chromePlugin }, { source: 'browser-extension' }, 'browser-chrome-profile-a']) {
    assert.equal(isBrowserPlugin(value), true);
  }
  for (const value of [null, undefined, {}, 'official-vscode-bridge', { source: 'vscode-plugin', plugin: { id: 'vscode-a' } }]) {
    assert.equal(isBrowserPlugin(value), false);
  }
});
