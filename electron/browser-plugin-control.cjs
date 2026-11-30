const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const BROWSER_CONTROL_VERSION = 1;
const CONTROL_FILE = 'browser-plugin-control.json';
const HEARTBEAT_PERSIST_INTERVAL_MS = 30 * 1000;
const BROWSERS = new Set(['chrome', 'edge', 'brave', 'opera', 'vivaldi', 'firefox']);

function isBrowserPlugin(value) {
  if (value && typeof value === 'object' && value.source === 'browser-extension') return true;
  const plugin = value?.plugin || value;
  const id = typeof plugin === 'string' ? plugin : plugin?.id || plugin?.pluginId;
  return typeof id === 'string' && /^(?:official-browser-bridge(?:-|$)|browser-)/.test(id);
}

function text(value, limit) {
  return typeof value === 'string' ? value.trim().slice(0, limit) : '';
}

function normalizePlugin(plugin) {
  const pluginId = typeof (plugin?.id || plugin?.pluginId) === 'string' ? (plugin.id || plugin.pluginId).trim() : '';
  if (!pluginId || pluginId.length > 200 || !isBrowserPlugin(pluginId) || !/^[a-zA-Z0-9_-]+$/.test(pluginId)) {
    throw new Error('invalid_browser_plugin');
  }
  const fromId = /^(?:official-browser-bridge|browser)-([a-z]+)(?:-|$)/.exec(pluginId)?.[1];
  const browserId = BROWSERS.has(plugin?.browserId) ? plugin.browserId : BROWSERS.has(fromId) ? fromId : 'unknown';
  const extensionId = text(plugin?.extensionId, 128);
  return {
    pluginId,
    displayName: text(plugin?.name || plugin?.displayName, 200) || 'Kewu 浏览器桥接插件',
    pluginVersion: text(plugin?.version || plugin?.pluginVersion, 80) || 'unknown',
    browserId,
    ...(extensionId && /^[a-zA-Z0-9@._-]+$/.test(extensionId) ? { extensionId } : {}),
  };
}

function readRecords(fileSystem, file) {
  let source;
  try {
    source = fileSystem.readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return new Map();
    throw error;
  }
  const parsed = JSON.parse(source);
  if (parsed?.version !== BROWSER_CONTROL_VERSION || !Array.isArray(parsed.instances)) {
    throw new Error('invalid_browser_plugin_control_file');
  }
  const records = new Map();
  for (const item of parsed.instances) {
    const plugin = normalizePlugin(item);
    if (plugin.pluginId !== item.pluginId || records.has(item.pluginId) ||
        typeof item.enabled !== 'boolean' || !Number.isSafeInteger(item.revision) || item.revision < 1 ||
        typeof item.lastSeenAt !== 'string' || !Number.isFinite(Date.parse(item.lastSeenAt))) {
      throw new Error('invalid_browser_plugin_control_record');
    }
    records.set(plugin.pluginId, {
      ...plugin,
      lastSeenAt: item.lastSeenAt,
      enabled: item.enabled,
      revision: item.revision,
    });
  }
  return records;
}

function createBrowserPluginControl(directory, options = {}) {
  const fileSystem = options.fs || fs;
  const now = options.now || Date.now;
  const resolvedDirectory = path.resolve(directory);
  const file = path.join(resolvedDirectory, CONTROL_FILE);
  // An unreadable/corrupt file must not silently reset a previously paused instance.
  let records = readRecords(fileSystem, file);

  function persist(next) {
    fileSystem.mkdirSync(resolvedDirectory, { recursive: true });
    const temporary = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
    let descriptor;
    try {
      descriptor = fileSystem.openSync(temporary, 'wx', 0o600);
      fileSystem.writeFileSync(descriptor, JSON.stringify({ version: BROWSER_CONTROL_VERSION, instances: [...next.values()] }));
      fileSystem.fsyncSync(descriptor);
      fileSystem.closeSync(descriptor);
      descriptor = undefined;
      fileSystem.renameSync(temporary, file);
      records = next;
    } finally {
      if (descriptor !== undefined) {
        try { fileSystem.closeSync(descriptor); } catch { /* Preserve the original write failure. */ }
      }
      try { fileSystem.rmSync(temporary, { force: true }); } catch { /* Do not mask a failed atomic write. */ }
    }
  }

  return {
    list() {
      return [...records.values()].map(record => ({ ...record }));
    },

    heartbeat(plugin) {
      const metadata = normalizePlugin(plugin);
      const previous = records.get(metadata.pluginId);
      const seenAt = new Date(now()).toISOString();
      const nextRecord = {
        ...metadata,
        lastSeenAt: seenAt,
        enabled: previous?.enabled ?? true,
        revision: previous?.revision ?? 1,
      };
      // Tab events can arrive every 200 ms. Persist liveness at most once per
      // heartbeat period; state changes and new/changed identities save at once.
      if (previous && Object.keys(metadata).every(key => metadata[key] === previous[key]) &&
          metadata.extensionId === previous.extensionId &&
          Date.parse(seenAt) >= Date.parse(previous.lastSeenAt) &&
          Date.parse(seenAt) - Date.parse(previous.lastSeenAt) < HEARTBEAT_PERSIST_INTERVAL_MS) {
        return { ...previous };
      }
      const next = new Map(records);
      next.set(metadata.pluginId, nextRecord);
      persist(next);
      return { ...nextRecord };
    },

    setEnabled(pluginId, enabled) {
      if (typeof enabled !== 'boolean') throw new Error('invalid_browser_plugin_enabled');
      const previous = records.get(pluginId);
      if (!previous) throw new Error('browser_plugin_not_found');
      if (previous.enabled === enabled) return { ...previous };
      if (previous.revision === Number.MAX_SAFE_INTEGER) throw new Error('browser_plugin_revision_exhausted');
      const nextRecord = { ...previous, enabled, revision: previous.revision + 1 };
      const next = new Map(records);
      next.set(pluginId, nextRecord);
      persist(next);
      return { ...nextRecord };
    },

    validateSnapshot(pluginId, revision) {
      const record = records.get(pluginId);
      if (!record) return { ok: false, status: 409, error: 'browser_control_required' };
      if (!record.enabled) return { ok: false, status: 403, error: 'browser_collection_paused' };
      if (!Number.isSafeInteger(revision) || revision < 1) {
        return { ok: false, status: 409, error: 'browser_control_revision_required' };
      }
      if (revision !== record.revision) return { ok: false, status: 409, error: 'browser_control_revision_stale' };
      return { ok: true };
    },
  };
}

module.exports = { createBrowserPluginControl, isBrowserPlugin, BROWSER_CONTROL_VERSION, CONTROL_FILE };
