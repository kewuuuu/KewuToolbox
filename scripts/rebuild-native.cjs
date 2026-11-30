const path = require('node:path');
const { spawnSync } = require('node:child_process');

async function rebuildNativeDependencies() {
  const projectDir = path.resolve(__dirname, '..');
  const builder = require.resolve('electron-builder/cli.js');
  const result = spawnSync(process.execPath, [builder, 'install-app-deps'], {
    cwd: projectDir, env: process.env, stdio: 'inherit', windowsHide: true,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`Electron native dependency rebuild failed (${result.status}).`);
  if (process.platform !== 'win32') return;

  const { applyGetWindowsPatch } = require('./patch-get-windows.cjs');
  applyGetWindowsPatch({ packageDirectory: path.join(projectDir, 'node_modules', 'get-windows') });
  const { rebuild } = await import('@electron/rebuild');
  const electronVersion = require('electron/package.json').version;
  // A downloaded prebuild does not contain our window filtering fixes.
  await rebuild({
    buildPath: projectDir, electronVersion, onlyModules: ['get-windows'],
    force: true, buildFromSource: true, mode: 'sequential',
  });
  const { verifyNativeWindowPatch } = require('./verify-native-window-patch.cjs');
  const verified = verifyNativeWindowPatch(projectDir);
  console.log(`Built native window enumeration: ${verified.patchVersion}`);
}

if (require.main === module) {
  rebuildNativeDependencies().catch(error => { console.error(error.message); process.exitCode = 1; });
}
module.exports = { rebuildNativeDependencies };
