const path = require('node:path');
const fs = require('node:fs');
const { applyGetWindowsPatch } = require('./patch-get-windows.cjs');

function verifyNativeWindowPatch(projectDir = path.resolve(__dirname, '..')) {
  const packageDirectory = path.join(projectDir, 'node_modules', 'get-windows');
  const patch = applyGetWindowsPatch({ packageDirectory, checkOnly: true });
  const preGyp = require('@mapbox/node-pre-gyp');
  const addonPath = preGyp.find(path.join(packageDirectory, 'package.json'));
  if (!fs.existsSync(addonPath)) throw new Error('Window enumeration binding is missing; run npm run rebuild:native.');
  const addon = require(addonPath);
  if (addon.kewuWindowEnumerationPatch !== patch.patchVersion) {
    throw new Error('Window enumeration binding is unpatched; run npm run rebuild:native before packaging.');
  }
  return { ...patch, addonPath };
}

module.exports = context => {
  if (context.electronPlatformName !== 'win32') return;
  const verified = verifyNativeWindowPatch(context.packager.projectDir);
  console.log(`Verified native window enumeration: ${verified.patchVersion}`);
};
module.exports.verifyNativeWindowPatch = verifyNativeWindowPatch;

if (require.main === module && process.platform === 'win32') {
  const verified = verifyNativeWindowPatch();
  console.log(`Verified native window enumeration: ${verified.patchVersion}`);
}
