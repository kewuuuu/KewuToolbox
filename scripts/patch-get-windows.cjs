const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const PATCH_VERSION = 'kewu-windows-enumeration-v1';
const UPSTREAM_SOURCE_SHA256 = 'e55553dc3d088bfb028a903133df5bb657600694459c71aee6a3c0e64d5c4205';
const PATCHED_SOURCE_SHA256 = '746b1868d0f40a8ff15bcc35c9aab9dec6c4e2a6278c2008a809517c00d7533c';
const PATCH_SOURCE_PATH = path.join(__dirname, 'patches', 'get-windows-10.0.0-main.cc');

function canonicalSource(source) {
  // npm and Git may use different line endings. All other bytes remain checked.
  return source.replace(/\r\n/g, '\n');
}

function sourceHash(source) {
  return crypto.createHash('sha256').update(canonicalSource(source), 'utf8').digest('hex');
}

function patchError(code, message) {
  return Object.assign(new Error(message), { code });
}

function applyGetWindowsPatch({ packageDirectory = path.join(__dirname, '..', 'node_modules', 'get-windows'), checkOnly = false } = {}) {
  const directory = path.resolve(packageDirectory);
  const metadata = JSON.parse(fs.readFileSync(path.join(directory, 'package.json'), 'utf8'));
  if (metadata.name !== 'get-windows' || metadata.version !== '10.0.0') {
    throw patchError('GET_WINDOWS_UNSUPPORTED_VERSION', `Refusing to patch ${metadata.name}@${metadata.version}; expected get-windows@10.0.0.`);
  }
  const sourcePath = path.join(directory, 'Sources', 'windows', 'main.cc');
  const currentHash = sourceHash(fs.readFileSync(sourcePath, 'utf8'));
  const result = { changed: false, version: metadata.version, sourcePath, sourceSha256: PATCHED_SOURCE_SHA256, patchVersion: PATCH_VERSION };
  if (currentHash === PATCHED_SOURCE_SHA256) return result;
  if (currentHash !== UPSTREAM_SOURCE_SHA256) {
    throw patchError('GET_WINDOWS_SOURCE_MISMATCH', `Refusing to patch unexpected get-windows@10.0.0 source (${currentHash}). Review upstream changes before updating this patch.`);
  }
  if (checkOnly) {
    throw patchError('GET_WINDOWS_PATCH_NOT_APPLIED', 'The get-windows Windows source has not been patched. Apply the patch and rebuild its native binding from source.');
  }
  const patchedSource = canonicalSource(fs.readFileSync(PATCH_SOURCE_PATH, 'utf8'));
  if (sourceHash(patchedSource) !== PATCHED_SOURCE_SHA256) {
    throw patchError('GET_WINDOWS_PATCH_CORRUPT', 'The checked-in get-windows patch source does not match its expected SHA256.');
  }
  fs.writeFileSync(sourcePath, patchedSource, 'utf8');
  return { ...result, changed: true };
}

module.exports = { applyGetWindowsPatch, PATCH_VERSION, UPSTREAM_SOURCE_SHA256, PATCHED_SOURCE_SHA256 };

if (require.main === module) {
  try {
    const argumentsList = process.argv.slice(2);
    const checkOnly = argumentsList.includes('--check');
    if (argumentsList.some(argument => argument !== '--check') || argumentsList.length > 1) {
      throw new Error('Usage: node scripts/patch-get-windows.cjs [--check]');
    }
    const result = applyGetWindowsPatch({ checkOnly });
    console.log(JSON.stringify(result));
  } catch (error) {
    console.error(`[patch-get-windows] ${error.code || 'ERROR'}: ${error.message}`);
    process.exitCode = 1;
  }
}
