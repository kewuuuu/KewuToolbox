// Keep Electron's version-specific clipboard APIs out of the capture lifecycle.
// Every operation is asynchronous, including the legacy compatibility path.
function createClipboardAdapter({ clipboard, nativeImage, ClipboardItem, BlobType = globalThis.Blob }) {
  const modern = typeof clipboard?.read === 'function' && typeof clipboard?.availableFormats !== 'function';

  async function asBuffer(value) {
    if (Buffer.isBuffer(value)) return value;
    if (typeof value === 'string') return Buffer.from(value, 'utf8');
    if (value && typeof value.arrayBuffer === 'function') return Buffer.from(await value.arrayBuffer());
    return Buffer.from(JSON.stringify(value ?? ''), 'utf8');
  }

  async function readModern() {
    const items = await clipboard.read();
    const entries = (Array.isArray(items) ? items : []).flatMap(item =>
      Array.from(item.types || [], name => ({ name, item })));
    const formats = [...new Set(entries.map(entry => entry.name))].sort();
    const payloads = new Map();
    const payload = entry => {
      if (!payloads.has(entry)) payloads.set(entry, Promise.resolve().then(() => entry.item.getType(entry.name)));
      return payloads.get(entry);
    };
    for (const entry of entries.filter(entry => /^image\//i.test(entry.name))) {
      try {
        const image = nativeImage.createFromBuffer(await asBuffer(await payload(entry)));
        if (image && !image.isEmpty()) return { formats, image, text: '', rawDetails: [] };
      } catch { /* An unsupported image representation may have a usable text alternative. */ }
    }
    for (const entry of entries.filter(entry => /^text\/plain(?:;|$)/i.test(entry.name))) {
      try {
        const value = await payload(entry);
        const text = typeof value === 'string' ? value : (await asBuffer(value)).toString('utf8');
        if (text) return { formats, image: null, text, rawDetails: [] };
      } catch { /* Keep other readable formats when an OS format cannot be decoded. */ }
    }
    const rawDetails = [];
    for (const name of formats) {
      const entry = entries.find(candidate => candidate.name === name);
      try { rawDetails.push({ name, buffer: await asBuffer(await payload(entry)) }); }
      catch { rawDetails.push({ name }); }
    }
    return { formats, image: null, text: '', rawDetails };
  }

  async function readLegacy() {
    const formats = typeof clipboard.availableFormats === 'function' ? await clipboard.availableFormats() : [];
    const image = typeof clipboard.readImage === 'function' ? await clipboard.readImage() : null;
    if (image && !image.isEmpty()) return { formats, image, text: '', rawDetails: [] };
    const text = typeof clipboard.readText === 'function' ? await clipboard.readText() : '';
    if (typeof text === 'string' && text) return { formats, image: null, text, rawDetails: [] };
    const rawDetails = [];
    for (const name of formats) {
      try { rawDetails.push({ name, buffer: await clipboard.readBuffer(name) }); }
      catch { rawDetails.push({ name }); }
    }
    return { formats, image: null, text: '', rawDetails };
  }

  return {
    read: modern ? readModern : readLegacy,
    async writeText(text) { await clipboard.writeText(text); },
    async writeImage(image) {
      if (modern) {
        if (typeof ClipboardItem !== 'function' || typeof BlobType !== 'function') {
          throw new Error('The asynchronous clipboard image API is unavailable.');
        }
        await clipboard.write([new ClipboardItem({ 'image/png': new BlobType([image.toPNG()], { type: 'image/png' }) })]);
      } else {
        await clipboard.writeImage(image);
      }
    },
  };
}

module.exports = { createClipboardAdapter };
