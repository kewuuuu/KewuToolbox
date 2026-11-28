const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

if (!process.versions.electron) {
  const { spawnSync } = require('node:child_process');
  const unpacked = path.resolve(process.argv[2] || 'output/package-audit-2.5.0/win-unpacked');
  const taskDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kewu-packaged-runtime-'));
  const resultFile = path.join(taskDir, 'result.json');
  try {
    const result = spawnSync(path.join(unpacked, 'KewuToolbox.exe'), [__filename, unpacked, taskDir, resultFile],
      { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8', timeout: 30000 });
    assert.equal(result.status, 0, result.error?.message || result.stderr);
    const report = JSON.parse(fs.readFileSync(resultFile, 'utf8'));
    assert.equal(report.ok, true, report.error);
    console.log(`PASS: packaged Electron ${report.electron}, SQLite, shared scheduler, native modules, ASAR reporting worker.`);
  } finally {
    if (path.dirname(path.resolve(taskDir)) !== path.resolve(os.tmpdir()) || !path.basename(taskDir).startsWith('kewu-packaged-runtime-')) throw new Error('Unexpected runtime test directory');
    fs.rmSync(taskDir, { recursive: true, force: true });
  }
} else {
  void (async () => {
    const [unpacked, taskDir, resultFile] = process.argv.slice(2);
    let store; let client;
    try {
      const asar = path.join(unpacked, 'resources', 'app.asar');
      const { createSqliteStateStore } = require(path.join(asar, 'electron', 'sqlite-state-store.cjs'));
      const { createReportWorkerClient } = require(path.join(asar, 'electron', 'report-worker-client.cjs'));
      const schedule = require(path.join(asar, 'shared', 'todo-schedule.mjs'));
      assert.equal(typeof schedule.getNextReminderOccurrence, 'function');
      assert.equal(typeof require(path.join(asar, 'node_modules', 'uiohook-napi')).uIOhook.start, 'function');
      assert.equal(typeof require(path.join(asar, 'node_modules', 'get-windows')).activeWindow, 'function');
      const directory = path.join(taskDir, 'database');
      store = createSqliteStateStore(directory, ['preferences', 'profiles']);
      store.upsertCollectionItem('todos', { id: 'packed', title: 'Packed worker row', taskType: '一次性', reminderEnabled: false });
      client = createReportWorkerClient(directory, ['preferences', 'profiles']);
      const result = await client.query('collection', { collection: 'todos', page: 1, pageSize: 50 }, {});
      assert.equal(result.items[0].id, 'packed');
      fs.writeFileSync(resultFile, JSON.stringify({ ok: true, electron: process.versions.electron }));
    } catch (error) {
      fs.writeFileSync(resultFile, JSON.stringify({ ok: false, error: error.stack || String(error) }));
    } finally {
      if (client) await client.close();
      store?.close();
    }
  })();
}
