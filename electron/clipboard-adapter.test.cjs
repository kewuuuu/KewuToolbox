const assert = require('node:assert/strict');
const test = require('node:test');
const { createClipboardAdapter } = require('./clipboard-adapter.cjs');

function item(values) {
  return { types: Object.keys(values), async getType(type) {
    if (values[type] instanceof Error) throw values[type];
    return new Blob([values[type]], { type });
  } };
}

test('Electron 45 reads text from asynchronous ClipboardItems without removed APIs', async () => {
  const adapter = createClipboardAdapter({ clipboard: { read: async () => [item({ 'text/plain': '中文 text', 'text/html': '<b>text</b>' })] } });
  const snapshot = await adapter.read();
  assert.equal(snapshot.text, '中文 text');
  assert.deepEqual(snapshot.formats, ['text/html', 'text/plain']);
  assert.equal(snapshot.image, null);
});

test('Electron 45 images decode PNG blobs and retain image priority over accompanying text', async () => {
  const image = { isEmpty: () => false };
  let decoded;
  const adapter = createClipboardAdapter({
    clipboard: { read: async () => [item({ 'text/plain': 'fallback', 'image/png': 'png bytes' })] },
    nativeImage: { createFromBuffer(buffer) { decoded = buffer; return image; } },
  });
  const snapshot = await adapter.read();
  assert.equal(snapshot.image, image);
  assert.equal(decoded.toString(), 'png bytes');
  assert.equal(snapshot.text, '');
});

test('unreadable image alternatives retain text and custom formats retain raw bytes', async () => {
  const adapter = createClipboardAdapter({ clipboard: { read: async () => [item({ 'image/png': new Error('unsupported'), 'text/plain': 'usable' })] } });
  assert.equal((await adapter.read()).text, 'usable');
  const custom = createClipboardAdapter({ clipboard: { read: async () => [item({ 'custom/format': 'first' }), item({ 'custom/other': new Error('unsupported') })] } });
  const snapshot = await custom.read();
  assert.equal(snapshot.rawDetails[0].buffer.toString(), 'first');
  assert.deepEqual(snapshot.rawDetails[1], { name: 'custom/other' });
});

test('Electron 45 image writes build a PNG ClipboardItem and await commit', async () => {
  let written;
  let commit;
  class ClipboardItem { constructor(values) { this.values = values; } }
  const adapter = createClipboardAdapter({ ClipboardItem, clipboard: {
    read: async () => [],
    write(values) { written = values; return new Promise(resolve => { commit = resolve; }); },
  } });
  let settled = false;
  const pending = adapter.writeImage({ toPNG: () => Buffer.from('png bytes') }).then(() => { settled = true; });
  assert.equal(settled, false);
  assert.ok(written[0] instanceof ClipboardItem);
  const blob = written[0].values['image/png'];
  assert.equal(blob.type, 'image/png');
  assert.equal(await blob.text(), 'png bytes');
  commit(); await pending;
  assert.equal(settled, true);
});

test('clipboard read and text/image write rejections propagate to lifecycle error handling', async () => {
  const failure = new Error('OS clipboard unavailable');
  const adapter = createClipboardAdapter({ ClipboardItem: class {}, clipboard: {
    read: async () => { throw failure; }, writeText: async () => { throw failure; }, write: async () => { throw failure; },
  } });
  await assert.rejects(adapter.read(), failure);
  await assert.rejects(adapter.writeText('value'), failure);
  await assert.rejects(adapter.writeImage({ toPNG: () => Buffer.from('png') }), failure);
});

test('legacy compatibility remains asynchronous and is isolated from Electron 45', async () => {
  const writes = [];
  const adapter = createClipboardAdapter({ clipboard: {
    availableFormats: () => ['text/plain'], readImage: () => ({ isEmpty: () => true }),
    readText: async () => 'legacy text', writeText: async text => writes.push(text),
    writeImage: async image => writes.push(image),
  } });
  assert.equal((await adapter.read()).text, 'legacy text');
  await adapter.writeText('written'); await adapter.writeImage('image');
  assert.deepEqual(writes, ['written', 'image']);
});
