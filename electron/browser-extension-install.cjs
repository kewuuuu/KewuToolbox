const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const childProcess = require('node:child_process');

function failure(code, message, cause) {
  return Object.assign(new Error(message, cause ? { cause } : undefined), { code });
}

function statIfPresent(fileSystem, target) {
  try { return fileSystem.lstatSync(target); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

function readTree(fileSystem, root) {
  const rootStat = fileSystem.lstatSync(root);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new Error('Extension root must be a regular directory.');
  const entries = [];
  function visit(relative) {
    const directory = path.join(root, relative);
    for (const name of fileSystem.readdirSync(directory).sort()) {
      const childRelative = path.join(relative, name);
      const child = path.join(root, childRelative);
      const stat = fileSystem.lstatSync(child);
      if (stat.isSymbolicLink()) throw new Error('Extension directories must not contain symbolic links.');
      if (stat.isDirectory()) {
        entries.push({ relative: childRelative, type: 'directory' });
        visit(childRelative);
      } else if (stat.isFile()) {
        const contents = fileSystem.readFileSync(child);
        entries.push({ relative: childRelative, type: 'file', contents, hash: crypto.createHash('sha256').update(contents).digest('hex') });
      } else {
        throw new Error('Extension directories must contain only regular files and directories.');
      }
    }
  }
  visit('');
  return entries;
}

function sameTree(left, right) {
  return left.length === right.length && left.every((item, index) =>
    item.relative === right[index].relative && item.type === right[index].type && item.hash === right[index].hash);
}

function manifestVersion(entries) {
  let manifest;
  try {
    const entry = entries.find(item => item.relative === 'manifest.json' && item.type === 'file');
    manifest = JSON.parse(entry?.contents.toString('utf8'));
  } catch (error) {
    throw failure('invalid_browser_extension', 'The bundled browser extension manifest is missing or invalid.', error);
  }
  // Chrome versions contain one to four 16-bit integer components, with no
  // leading zeros and at least one nonzero component. Never use arbitrary
  // manifest text as a destination directory segment.
  const version = manifest?.version;
  if (manifest?.manifest_version !== 3 || typeof version !== 'string' ||
      !/^(?:0|[1-9]\d{0,4})(?:\.(?:0|[1-9]\d{0,4})){0,3}$/.test(version) ||
      version.split('.').some(part => Number(part) > 65535) ||
      version.split('.').every(part => Number(part) === 0)) {
    throw failure('invalid_browser_extension', 'The bundled extension must have a valid Manifest V3 version.');
  }
  return version;
}

function prepareBrowserExtension({ sourceDirectory, dataDirectory, fs: fileSystem = fs } = {}) {
  if (typeof sourceDirectory !== 'string' || !sourceDirectory.trim() || typeof dataDirectory !== 'string' || !dataDirectory.trim()) {
    throw failure('invalid_browser_extension', 'A bundled source directory and stable data directory are required.');
  }
  const source = path.resolve(sourceDirectory);
  let sourceEntries;
  try { sourceEntries = readTree(fileSystem, source); }
  catch (error) {
    throw failure(error.code === 'ENOENT' ? 'source_missing' : 'invalid_browser_extension', 'The bundled browser extension cannot be read.', error);
  }
  const version = manifestVersion(sourceEntries);
  const data = path.resolve(dataDirectory);
  const dataWithinSource = path.relative(source, data);
  if (!dataWithinSource || (!dataWithinSource.startsWith(`..${path.sep}`) && dataWithinSource !== '..' && !path.isAbsolute(dataWithinSource))) {
    throw failure('invalid_browser_extension', 'The stable extension data directory must be outside the bundled source.');
  }
  const plugins = path.join(data, 'plugins');
  const destination = path.join(plugins, `browser-extension-${version}`);
  let stage;
  const verifyExisting = () => {
    if (!statIfPresent(fileSystem, destination)) return false;
    let existing;
    try { existing = readTree(fileSystem, destination); }
    catch (error) { throw failure('browser_extension_conflict', 'The existing extension directory contains unknown or unreadable content and was preserved.', error); }
    if (!sameTree(sourceEntries, existing)) {
      throw failure('browser_extension_conflict', 'The existing extension directory was changed or contains unknown files and was preserved.');
    }
    return true;
  };
  try {
    fileSystem.mkdirSync(data, { recursive: true });
    if (fileSystem.lstatSync(data).isSymbolicLink()) throw new Error('The stable data directory must not be a symbolic link.');
    fileSystem.mkdirSync(plugins, { recursive: true });
    const pluginsStat = fileSystem.lstatSync(plugins);
    if (!pluginsStat.isDirectory() || pluginsStat.isSymbolicLink()) throw new Error('The plugins path must be a regular directory.');
    if (verifyExisting()) return { path: destination, version };
    stage = fileSystem.mkdtempSync(path.join(plugins, `.browser-extension-${version}-stage-`));
    for (const item of sourceEntries) {
      const target = path.join(stage, item.relative);
      if (item.type === 'directory') fileSystem.mkdirSync(target);
      else fileSystem.writeFileSync(target, item.contents, { flag: 'wx' });
    }
    if (!sameTree(sourceEntries, readTree(fileSystem, stage))) throw new Error('The staged extension did not match the bundled files.');
    // Never merge into an existing directory. Windows rename also refuses a
    // destination that appears between this check and publication.
    if (verifyExisting()) return { path: destination, version };
    fileSystem.renameSync(stage, destination);
    stage = undefined;
    return { path: destination, version };
  } catch (error) {
    const result = error.code === 'browser_extension_conflict' ? error
      : failure('browser_extension_prepare_failed', 'The extension could not be prepared. The bundled source and any staging directory were preserved.', error);
    if (stage) result.stagePath = stage;
    throw result;
  }
}

function environmentValue(env, name) {
  const key = Object.keys(env).find(candidate => candidate.toLowerCase() === name.toLowerCase());
  return key ? env[key] : undefined;
}

function queryWindowsAppPaths(executableName) {
  // The executable name comes from a fixed edge/chrome map. Explicit UTF-8
  // output preserves non-ASCII installation paths on every Windows code page.
  const command = `$ErrorActionPreference='Stop'; [Console]::OutputEncoding=New-Object System.Text.UTF8Encoding($false); $values=New-Object System.Collections.Generic.List[string]; foreach($hive in @([Microsoft.Win32.RegistryHive]::CurrentUser,[Microsoft.Win32.RegistryHive]::LocalMachine)){foreach($view in @([Microsoft.Win32.RegistryView]::Registry64,[Microsoft.Win32.RegistryView]::Registry32)){$base=$null;$key=$null;try{$base=[Microsoft.Win32.RegistryKey]::OpenBaseKey($hive,$view);$key=$base.OpenSubKey('SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${executableName}');if($key){$value=$key.GetValue('');if($value -is [string] -and $value){$values.Add($value)}}}catch{}finally{if($key){$key.Dispose()};if($base){$base.Dispose()}}}}; ConvertTo-Json -InputObject @($values.ToArray()) -Compress`;
  const systemRoot = environmentValue(process.env, 'SystemRoot') || 'C:\\Windows';
  const powershell = path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const result = childProcess.execFileSync(powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')], {
    windowsHide: true, encoding: 'utf8', timeout: 5000, maxBuffer: 1024 * 1024,
  });
  const parsed = JSON.parse(result.replace(/^\uFEFF/, ''));
  return Array.isArray(parsed) ? parsed : [parsed];
}

async function openBrowserExtensionSettings(browserId, options = {}) {
  const browser = { edge: { executable: 'msedge.exe', vendor: 'Microsoft', product: 'Edge', url: 'edge://extensions' },
    chrome: { executable: 'chrome.exe', vendor: 'Google', product: 'Chrome', url: 'chrome://extensions' } }[browserId];
  if (!browser || !['edge', 'chrome'].includes(browserId)) throw failure('unsupported_browser', 'Only Edge and Chrome extension settings are supported.');
  if ((options.platform || process.platform) !== 'win32') throw failure('unsupported_platform', 'Browser executable discovery currently supports Windows.');
  const env = options.env || process.env;
  const existsSync = options.existsSync || fs.existsSync;
  let candidates = [];
  try { candidates = (options.queryAppPaths || queryWindowsAppPaths)(browser.executable); }
  catch { /* Registry access is optional; official installation paths remain available. */ }
  candidates = Array.isArray(candidates) ? [...candidates] : [];
  for (const key of ['LOCALAPPDATA', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432']) {
    const base = environmentValue(env, key);
    if (typeof base === 'string' && base) candidates.push(path.win32.join(base, browser.vendor, browser.product, 'Application', browser.executable));
  }
  const executable = candidates.map(value => {
    if (typeof value !== 'string' || /[\0\r\n]/.test(value)) return '';
    const expanded = value.replace(/%([^%]+)%/g, (match, key) => environmentValue(env, key) ?? match).trim();
    return expanded.startsWith('"') && expanded.endsWith('"') ? expanded.slice(1, -1) : expanded;
  }).find(value => value && !/[\0\r\n]/.test(value) && path.win32.isAbsolute(value) && path.win32.basename(value).toLowerCase() === browser.executable && existsSync(value));
  if (!executable) throw failure('browser_not_found', `Could not find an installed ${browserId} executable.`);
  try {
    await new Promise((resolve, reject) => {
      const child = (options.spawn || childProcess.spawn)(executable, [browser.url], { detached: true, stdio: 'ignore', windowsHide: false, shell: false });
      child.once('error', reject);
      child.once('spawn', () => { child.unref(); resolve(); });
    });
  } catch (error) { throw failure('browser_launch_failed', 'The browser extension settings page could not be opened.', error); }
  return { browserId, path: executable, url: browser.url };
}

module.exports = { prepareBrowserExtension, openBrowserExtensionSettings };
