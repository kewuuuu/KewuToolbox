const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const path = require('node:path');
const readline = require('node:readline');
const test = require('node:test');
const { PATCH_VERSION } = require('./patch-get-windows.cjs');

test('rebuilt Windows binding includes borderless main windows, excludes auxiliary windows, and drops closed HWNDs', { skip: process.platform !== 'win32', timeout: 20000 }, async () => {
  const packageDirectory = path.join(__dirname, '..', 'node_modules', 'get-windows');
  const bindingPath = require('@mapbox/node-pre-gyp').find(path.join(packageDirectory, 'package.json'));
  const binding = require(bindingPath);
  assert.equal(binding.kewuWindowEnumerationPatch, PATCH_VERSION, 'Rebuild the patched Windows binding from source; a downloaded upstream binary is not sufficient.');
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, 'fixtures', 'window-enumeration.ps1')], {
    windowsHide: true,
    timeout: 15000,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, KEWU_WINDOW_FIXTURE_NONCE: `${process.pid}-${Date.now()}` },
  });
  const output = readline.createInterface({ input: child.stdout });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const exit = once(child, 'exit');
  const nextMessage = () => Promise.race([
    once(output, 'line').then(([line]) => JSON.parse(line)),
    exit.then(([code]) => { throw new Error(`Fixture exited early (${code}): ${stderr}`); }),
  ]);
  try {
    const ready = await nextMessage();
    assert.equal(ready.event, 'ready');
    assert.equal(Number.parseInt(ready.borderlessDetails.style, 16) & 0x80c00000, 0, 'Fixture must have neither CAPTION nor POPUP');
    assert.equal(Number.parseInt(ready.borderlessDetails.exStyle, 16) & 0x40000, 0, 'Titled fixture must exercise the non-APPWINDOW fallback');
    const windows = binding.getOpenWindows();
    const currentIds = new Set(windows.map(window => window.id));
    assert.equal(currentIds.has(ready.windows.borderless), true, JSON.stringify({ ready, observed: windows.filter(window => window.owner.processId === child.pid) }));
    assert.equal(currentIds.has(ready.windows.appWindow), true, JSON.stringify(ready.appWindowDetails));
    assert.equal(windows.find(window => window.id === ready.windows.borderless).title, ready.borderlessTitle);
    for (const kind of ['tool', 'owned', 'child', 'hidden', 'untitled', 'disabled']) {
      assert.equal(currentIds.has(ready.windows[kind]), false, `${kind} helper window should remain excluded`);
    }
    const closedMessage = nextMessage();
    child.stdin.end('close\n');
    assert.equal((await closedMessage).event, 'closed');
    const [code] = await exit;
    assert.equal(code, 0, stderr);
    const afterClose = new Set(binding.getOpenWindows().map(window => window.id));
    for (const id of Object.values(ready.windows)) assert.equal(afterClose.has(id), false, 'Closed fixture windows must not be cached as current');
  } finally {
    output.close();
    if (child.exitCode === null) {
      if (!child.stdin.writableEnded) child.stdin.end('close\n');
      await exit;
    }
  }
});
