const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { prepareBrowserExtension, openBrowserExtensionSettings } = require('./browser-extension-install.cjs');

function extensionFixture(t, version = '1.2.3') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kewu-extension-'));
  t.after(() => {
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
    fs.rmSync(root, { recursive: true, force: true });
  });
  const sourceDirectory = path.join(root, 'portable temp 中文 % &', 'resources', 'plugins', 'browser-extension');
  const dataDirectory = path.join(root, 'stable data 中文 % &');
  fs.mkdirSync(path.join(sourceDirectory, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(sourceDirectory, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'Fixture', version }));
  fs.writeFileSync(path.join(sourceDirectory, 'service-worker.js'), 'console.log("fixture 中文");');
  fs.writeFileSync(path.join(sourceDirectory, 'assets', 'icon.bin'), Buffer.from([0, 1, 255, 128]));
  return { root, sourceDirectory, dataDirectory };
}

test('preparation copies every file to a stable version directory and exact reuse never rewrites it', t => {
  const options = extensionFixture(t);
  const first = prepareBrowserExtension(options);
  assert.equal(first.version, '1.2.3');
  assert.equal(first.path, path.join(options.dataDirectory, 'plugins', 'browser-extension-1.2.3'));
  assert.equal(path.isAbsolute(first.path), true);
  for (const relative of ['manifest.json', 'service-worker.js', path.join('assets', 'icon.bin')]) {
    assert.deepEqual(fs.readFileSync(path.join(first.path, relative)), fs.readFileSync(path.join(options.sourceDirectory, relative)));
  }
  const oldTime = new Date('2020-01-01T00:00:00Z');
  const installedWorker = path.join(first.path, 'service-worker.js');
  fs.utimesSync(installedWorker, oldTime, oldTime);
  const reused = prepareBrowserExtension({ ...options, fs: { ...fs, writeFileSync() { throw new Error('must not rewrite'); }, renameSync() { throw new Error('must not rename'); } } });
  assert.deepEqual(reused, first);
  assert.equal(fs.statSync(installedWorker).mtimeMs, oldTime.getTime());
  assert.deepEqual(fs.readdirSync(path.dirname(first.path)), ['browser-extension-1.2.3']);
});

for (const mutation of ['changed file', 'unknown file', 'unknown empty directory', 'removed file']) {
  test(`existing same-version ${mutation} is preserved and rejected`, t => {
    const options = extensionFixture(t);
    const installed = prepareBrowserExtension(options).path;
    if (mutation === 'changed file') fs.writeFileSync(path.join(installed, 'service-worker.js'), 'user changes');
    if (mutation === 'unknown file') fs.writeFileSync(path.join(installed, 'user-notes.txt'), 'user file');
    if (mutation === 'unknown empty directory') fs.mkdirSync(path.join(installed, 'personal'));
    if (mutation === 'removed file') fs.unlinkSync(path.join(installed, 'service-worker.js'));
    assert.throws(() => prepareBrowserExtension(options), { code: 'browser_extension_conflict' });
    assert.equal(fs.readFileSync(path.join(options.sourceDirectory, 'service-worker.js'), 'utf8'), 'console.log("fixture 中文");');
    if (mutation === 'changed file') assert.equal(fs.readFileSync(path.join(installed, 'service-worker.js'), 'utf8'), 'user changes');
    if (mutation === 'unknown file') assert.equal(fs.readFileSync(path.join(installed, 'user-notes.txt'), 'utf8'), 'user file');
    if (mutation === 'unknown empty directory') assert.equal(fs.statSync(path.join(installed, 'personal')).isDirectory(), true);
    if (mutation === 'removed file') assert.equal(fs.existsSync(path.join(installed, 'service-worker.js')), false);
  });
}

test('a new extension version publishes independently and preserves the previous version', t => {
  const options = extensionFixture(t);
  const prior = prepareBrowserExtension(options);
  fs.writeFileSync(path.join(prior.path, 'service-worker.js'), 'keep this loaded version');
  fs.writeFileSync(path.join(options.sourceDirectory, 'manifest.json'), JSON.stringify({ manifest_version: 3, version: '1.2.4' }));
  const next = prepareBrowserExtension(options);
  assert.equal(next.path, path.join(options.dataDirectory, 'plugins', 'browser-extension-1.2.4'));
  assert.equal(fs.readFileSync(path.join(prior.path, 'service-worker.js'), 'utf8'), 'keep this loaded version');
});

for (const version of ['../escape', '1.02', '1.2.3.4.5', '65536', '0.0', '1-beta']) {
  test(`unsafe or invalid manifest version ${version} is rejected before creating data files`, t => {
    const options = extensionFixture(t, version);
    assert.throws(() => prepareBrowserExtension(options), { code: 'invalid_browser_extension' });
    assert.equal(fs.existsSync(options.dataDirectory), false);
  });
}

test('missing source and unsupported manifest format fail before preparing a destination', t => {
  const options = extensionFixture(t);
  assert.throws(() => prepareBrowserExtension({ ...options, sourceDirectory: path.join(options.root, 'missing') }), { code: 'source_missing' });
  fs.writeFileSync(path.join(options.sourceDirectory, 'manifest.json'), JSON.stringify({ manifest_version: 2, version: '1.2.3' }));
  assert.throws(() => prepareBrowserExtension(options), { code: 'invalid_browser_extension' });
  assert.equal(fs.existsSync(options.dataDirectory), false);
});

test('preparation cannot create its stable copy inside the bundled source', t => {
  const options = extensionFixture(t);
  assert.throws(() => prepareBrowserExtension({ ...options, dataDirectory: path.join(options.sourceDirectory, 'nested-data') }), { code: 'invalid_browser_extension' });
  assert.equal(fs.existsSync(path.join(options.sourceDirectory, 'nested-data')), false);
});

for (const operation of ['copy', 'rename']) {
  test(`${operation} failure preserves bundled source and the recoverable staging directory`, t => {
    const options = extensionFixture(t);
    const simulated = Object.assign(new Error('simulated full disk'), { code: 'ENOSPC' });
    const fileSystem = { ...fs };
    if (operation === 'copy') fileSystem.writeFileSync = () => { throw simulated; };
    else fileSystem.renameSync = () => { throw simulated; };
    let failed;
    assert.throws(() => prepareBrowserExtension({ ...options, fs: fileSystem }), error => { failed = error; return error.code === 'browser_extension_prepare_failed'; });
    assert.equal(failed.cause, simulated);
    assert.equal(path.dirname(failed.stagePath), path.join(options.dataDirectory, 'plugins'));
    assert.equal(fs.statSync(failed.stagePath).isDirectory(), true);
    assert.equal(fs.existsSync(path.join(options.sourceDirectory, 'service-worker.js')), true);
    assert.equal(fs.existsSync(path.join(options.dataDirectory, 'plugins', 'browser-extension-1.2.3')), false);
    if (operation === 'rename') assert.deepEqual(fs.readFileSync(path.join(failed.stagePath, 'service-worker.js')), fs.readFileSync(path.join(options.sourceDirectory, 'service-worker.js')));
    const retried = prepareBrowserExtension(options);
    assert.equal(fs.existsSync(path.join(retried.path, 'manifest.json')), true);
    assert.equal(fs.existsSync(failed.stagePath), true, 'Retries must preserve prior recovery material');
  });
}

test('a destination junction is rejected without reading or changing its external target', t => {
  const options = extensionFixture(t);
  const outside = path.join(options.root, 'personal-directory');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'keep.txt'), 'personal');
  const plugins = path.join(options.dataDirectory, 'plugins');
  fs.mkdirSync(plugins, { recursive: true });
  fs.symlinkSync(outside, path.join(plugins, 'browser-extension-1.2.3'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => prepareBrowserExtension(options), { code: 'browser_extension_conflict' });
  assert.equal(fs.readFileSync(path.join(outside, 'keep.txt'), 'utf8'), 'personal');
});

function browserOptions(overrides = {}) {
  return { platform: 'win32', env: {}, queryAppPaths: () => [], existsSync: () => false,
    spawn() { throw new Error('Unexpected real browser launch'); }, ...overrides };
}

for (const [browserId, filename, url] of [['edge', 'msedge.exe', 'edge://extensions'], ['chrome', 'chrome.exe', 'chrome://extensions']]) {
  test(`${browserId} settings launch uses one validated executable and a literal URL argument`, async () => {
    const child = new EventEmitter();
    let detached = false;
    child.unref = () => { detached = true; };
    const executable = `C:\\浏览器 % & ' $\\${filename}`;
    let invocation;
    let queried;
    const pending = openBrowserExtensionSettings(browserId, browserOptions({
      queryAppPaths: name => { queried = name; return [`"${executable}"`]; },
      existsSync: candidate => candidate === executable,
      spawn: (file, args, options) => { invocation = { file, args, options }; return child; },
    }));
    let resolved = false;
    void pending.then(() => { resolved = true; });
    await Promise.resolve();
    assert.equal(resolved, false);
    assert.equal(queried, filename);
    assert.deepEqual(invocation, { file: executable, args: [url], options: { detached: true, stdio: 'ignore', windowsHide: false, shell: false } });
    child.emit('spawn');
    assert.deepEqual(await pending, { browserId, path: executable, url });
    assert.equal(detached, true);
  });
}

test('registry lookup failure falls back to official per-user browser paths with case-insensitive environment variables', async () => {
  const child = new EventEmitter();
  child.unref = () => {};
  const executable = 'C:\\用户\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe';
  let launched;
  const pending = openBrowserExtensionSettings('chrome', browserOptions({
    env: { localappdata: 'C:\\用户\\AppData\\Local' },
    queryAppPaths: () => { throw new Error('registry unavailable'); },
    existsSync: candidate => candidate === executable,
    spawn: file => { launched = file; return child; },
  }));
  child.emit('spawn');
  assert.equal((await pending).path, executable);
  assert.equal(launched, executable);
});

test('default App Paths discovery uses an encoded UTF-8 registry reader and preserves its Unicode result', async () => {
  const child = new EventEmitter();
  child.unref = () => {};
  const executable = 'C:\\浏览器\\msedge.exe';
  let registryCommand;
  const module = { exports: {} };
  const sandbox = {
    module, process, Buffer,
    require: name => name === 'node:child_process' ? {
      execFileSync: (file, args, options) => {
        assert.equal(path.win32.basename(file), 'powershell.exe');
        assert.equal(options.encoding, 'utf8');
        assert.equal(options.windowsHide, true);
        registryCommand = Buffer.from(args[args.indexOf('-EncodedCommand') + 1], 'base64').toString('utf16le');
        return JSON.stringify([executable]);
      },
    } : require(name),
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'browser-extension-install.cjs'), 'utf8'), sandbox);
  const pending = module.exports.openBrowserExtensionSettings('edge', {
    platform: 'win32', env: {}, existsSync: candidate => candidate === executable, spawn: () => child,
  });
  child.emit('spawn');
  assert.equal((await pending).path, executable);
  assert.ok(registryCommand.includes("OpenSubKey('SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\msedge.exe')"));
  assert.ok(registryCommand.includes('System.Text.UTF8Encoding($false)'));
});

test('unrecognized browser ids and non-Windows platforms cannot reach executable discovery or launch', async () => {
  const options = browserOptions({ queryAppPaths: () => { throw new Error('must not discover'); } });
  for (const browserId of ['firefox', '__proto__', 'constructor', 'edge.exe', 'edge --flag', null]) {
    await assert.rejects(openBrowserExtensionSettings(browserId, options), { code: 'unsupported_browser' });
  }
  await assert.rejects(openBrowserExtensionSettings('edge', { ...options, platform: 'linux' }), { code: 'unsupported_platform' });
});

test('registry commands, relative paths, and a different executable name are rejected', async () => {
  await assert.rejects(openBrowserExtensionSettings('edge', browserOptions({
    queryAppPaths: () => ['msedge.exe', 'C:\\other.exe', '"C:\\msedge.exe" --unexpected', 'C:\\msedge.exe\n'],
    existsSync: () => true,
  })), { code: 'browser_not_found' });
});

test('a browser spawn error is reported without claiming the settings page opened', async () => {
  const child = new EventEmitter();
  child.unref = () => { throw new Error('failed processes must not be detached'); };
  const pending = openBrowserExtensionSettings('edge', browserOptions({
    queryAppPaths: () => ['C:\\Browser\\msedge.exe'], existsSync: () => true, spawn: () => child,
  }));
  child.emit('error', new Error('access denied'));
  await assert.rejects(pending, { code: 'browser_launch_failed' });
});
