const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; }
}

function createDirectoryLockManager(options = {}) {
  const ownerPid = options.pid ?? process.pid;
  const alive = options.isProcessAlive ?? isProcessAlive;
  const held = new Map();
  const read = file => {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
  };
  const removeOwned = (file, token) => {
    if (read(file)?.token === token) fs.rmSync(file, { force: true });
  };
  const busy = directory => Object.assign(new Error(`数据目录已由另一实例使用：${directory}`), {code:'DATA_DIRECTORY_LOCKED'});
  return {
    acquire(directory) {
      const resolved = path.resolve(directory);
      const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
      if (held.has(key)) return held.get(key);
      fs.mkdirSync(resolved, {recursive:true});
      const file = path.join(resolved, '.kewu-instance.lock');
      const guard = `${file}.guard`;
      const token = crypto.randomUUID();
      const metadata = JSON.stringify({pid:ownerPid, token, createdAt:new Date().toISOString()});
      // Serialize acquisition and stale-owner cleanup, including directory switches.
      for (let attempt = 0; attempt < 3; attempt += 1) {
        let created = false;
        try {
          const fd = fs.openSync(guard, 'wx', 0o600);
          created = true;
          try { fs.writeFileSync(fd, metadata); } finally { fs.closeSync(fd); }
          break;
        } catch (error) {
          if (created) { fs.rmSync(guard, {force:true}); throw error; }
          if (error.code !== 'EEXIST') throw error;
          const owner = read(guard);
          if (!owner || alive(owner.pid)) throw busy(resolved);
          removeOwned(guard, owner.token);
          if (attempt === 2) throw busy(resolved);
        }
      }
      try {
        const current = read(file);
        if (fs.existsSync(file) && (!current || alive(current.pid))) throw busy(resolved);
        if (current) removeOwned(file, current.token);
        const fd = fs.openSync(file, 'wx', 0o600);
        try { fs.writeFileSync(fd, metadata); }
        catch (error) { fs.closeSync(fd); fs.rmSync(file,{force:true}); throw error; }
        fs.closeSync(fd);
        const lease = {directory:resolved, release() {
          removeOwned(file, token);
          held.delete(key);
        }};
        held.set(key, lease);
        return lease;
      } finally {
        removeOwned(guard, token);
      }
    },
    releaseAll() {
      for (const lease of [...held.values()]) lease.release();
    },
  };
}

module.exports = {createDirectoryLockManager};
