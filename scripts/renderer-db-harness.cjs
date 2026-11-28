// Isolated Electron renderer integration fixture. No monitoring, system commands, or user files.
const { app, BrowserWindow, ipcMain } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { createSqliteStateStore } = require('../electron/sqlite-state-store.cjs');
const { createCollectionScheduler } = require('../electron/collection-scheduler.cjs');
const entryIndex = process.argv.findIndex(argument => path.resolve(argument) === __filename);
const [root, seedPath, url] = process.argv.slice(entryIndex + 1);
const seed = JSON.parse(fs.readFileSync(seedPath, 'utf8'));
app.setPath('userData', path.join(root, 'runtime'));
app.disableHardwareAcceleration();
let store;
app.whenReady().then(() => {
  store = createSqliteStateStore(path.join(root, 'data'), Object.keys(seed));
  const archives = Array.from({ length: 100001 }, (_, index) => ({ id: `archive-${index}`, taskId: `task-${String(index).padStart(6, '0')}`,
    title: `bulk archive ${String(index).padStart(6, '0')}`, completedAt: '2026-11-28T00:00:00Z',
    insightSnapshot: '', taskSnapshotJson: '{}', occurrenceIndex: 1 }));
  store.writeState({ ...seed, archives }, { replaceCollections: true });
  let state = { ...seed, dataDirectoryPath: path.join(root, 'data'), todos: [], archives: [], stopwatchRecords: [], countdownTasks: [] };
  const win = new BrowserWindow({ show: false, width: 1440, height: 1000,
    webPreferences: { preload: path.resolve(__dirname, '../electron/preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: false, backgroundThrottling: false } });
  const changed = collections => win.webContents.send('collections:changed', { collections });
  ipcMain.handle('app:get-state', () => state);
  ipcMain.handle('app:query-collection', (_event, query) => ({ ok: true, ...store.queryCollection(query.collection, query) }));
  ipcMain.handle('app:query-archive-groups', (_event, query) => ({ ok: true, ...store.queryArchiveGroups(query) }));
  ipcMain.handle('app:get-collection-item', (_event, { collection, id }) => ({ ok: true, item: store.getCollectionItem(collection, id) }));
  const mutation = request => {
    if (request.expectedDataDirectoryPath && request.expectedDataDirectoryPath !== state.dataDirectoryPath) return { ok: false, error: 'database_changed' };
    const { collection, operation, item, id, text } = request;
    if (operation === 'upsert') store.upsertCollectionItem(collection, item);
    else if (operation === 'patch') store.patchCollectionItem(collection, id, request.changes);
    else if (operation === 'delete') store.deleteCollectionItem(collection, id);
    else if (operation === 'complete') store.completeTodo(id);
    else if (operation === 'deleteArchiveGroup') store.deleteArchiveGroup(id);
    else if (operation === 'updateArchiveInsight') store.updateArchiveInsight(id, text);
    changed(operation === 'complete' || operation === 'deleteArchiveGroup' ? ['todos', 'archives'] : [collection]);
    return { ok: true, item: id ? store.getCollectionItem(collection, id) : item };
  };
  ipcMain.handle('app:mutate-collection', (_event, request) => {
    const result = mutation(request);
    return new Promise(resolve => setTimeout(() => resolve(result), 200));
  });
  ipcMain.on('app:flush-collection-mutations', (event, operations) => {
    try { for (const operation of operations) mutation(operation); event.returnValue = { ok: true }; }
    catch { event.returnValue = { ok: false }; }
  });
  const save = partial => { state = { ...state, ...partial }; store.writeState(state); return { ok: true }; };
  ipcMain.handle('app:save-user-state', (_event, partial) => save(partial));
  ipcMain.on('app:flush-user-state', (event, partial) => { event.returnValue = save(partial); });
  const scheduler = createCollectionScheduler({ getStore: () => store, getPreferences: () => state.preferences });
  ipcMain.handle('app:get-scheduled-work', () => { const work = scheduler.getScheduledWork(); if (work.changedCollections.length) changed(work.changedCollections); return work; });
  ipcMain.handle('app:notify', () => ({ ok: true }));
  ipcMain.handle('app:hide-to-tray', () => ({ ok: true }));
  ipcMain.handle('app:get-app-version', () => require('../package.json').version);
  const initialUrl = new URL(url);
  initialUrl.hash = '/archives';
  win.loadURL(initialUrl.href);
});
app.on('window-all-closed', () => app.quit());
app.on('will-quit', () => store?.close());
