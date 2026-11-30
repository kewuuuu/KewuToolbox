const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { applyGetWindowsPatch, PATCH_VERSION, PATCHED_SOURCE_SHA256 } = require('./patch-get-windows.cjs');

const upstreamSource = fs.readFileSync(path.join(__dirname, 'patches', 'get-windows-10.0.0-upstream.cc'), 'utf8');
const patchedSource = fs.readFileSync(path.join(__dirname, 'patches', 'get-windows-10.0.0-main.cc'), 'utf8');

function createPackage(t, { name = 'get-windows', version = '10.0.0', source = upstreamSource } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kewu-get-windows-patch-'));
  t.after(() => {
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    fs.rmSync(directory, { recursive: true, force: true });
  });
  fs.mkdirSync(path.join(directory, 'Sources', 'windows'), { recursive: true });
  const sourcePath = path.join(directory, 'Sources', 'windows', 'main.cc');
  fs.writeFileSync(path.join(directory, 'package.json'), JSON.stringify({ name, version }));
  fs.writeFileSync(sourcePath, source);
  return { directory, sourcePath };
}

test('the exact 10.0.0 source is patched once and check mode verifies without rewriting it', t => {
  const { directory, sourcePath } = createPackage(t);
  const first = applyGetWindowsPatch({ packageDirectory: directory });
  assert.equal(first.changed, true);
  assert.equal(first.patchVersion, PATCH_VERSION);
  assert.equal(first.sourceSha256, PATCHED_SOURCE_SHA256);
  assert.equal(fs.readFileSync(sourcePath, 'utf8'), patchedSource.replace(/\r\n/g, '\n'));
  const oldTime = new Date('2020-01-01T00:00:00Z');
  fs.utimesSync(sourcePath, oldTime, oldTime);
  assert.equal(applyGetWindowsPatch({ packageDirectory: directory }).changed, false);
  assert.equal(applyGetWindowsPatch({ packageDirectory: directory, checkOnly: true }).changed, false);
  assert.equal(fs.statSync(sourcePath).mtimeMs, oldTime.getTime());
});

test('CRLF checkout normalization does not weaken the check for upstream content', t => {
  const { directory } = createPackage(t, { source: upstreamSource.replace(/\r\n/g, '\n').replace(/\n/g, '\r\n') });
  assert.equal(applyGetWindowsPatch({ packageDirectory: directory }).changed, true);
});

test('check mode rejects an unpatched binding source without editing it', t => {
  const { directory, sourcePath } = createPackage(t);
  assert.throws(() => applyGetWindowsPatch({ packageDirectory: directory, checkOnly: true }), { code: 'GET_WINDOWS_PATCH_NOT_APPLIED' });
  assert.equal(fs.readFileSync(sourcePath, 'utf8'), upstreamSource);
});

for (const metadata of [{ name: 'get-windows', version: '10.0.1' }, { name: 'other-package', version: '10.0.0' }]) {
  test(`unexpected package ${metadata.name}@${metadata.version} is rejected before editing`, t => {
    const { directory, sourcePath } = createPackage(t, metadata);
    assert.throws(() => applyGetWindowsPatch({ packageDirectory: directory }), { code: 'GET_WINDOWS_UNSUPPORTED_VERSION' });
    assert.equal(fs.readFileSync(sourcePath, 'utf8'), upstreamSource);
  });
}

for (const source of [upstreamSource + '\n// upstream changed\n', patchedSource + '\n// local edit\n']) {
  test('modified upstream or patched source fails closed and remains intact', t => {
    const { directory, sourcePath } = createPackage(t, { source });
    assert.throws(() => applyGetWindowsPatch({ packageDirectory: directory }), { code: 'GET_WINDOWS_SOURCE_MISMATCH' });
    assert.equal(fs.readFileSync(sourcePath, 'utf8'), source);
  });
}
