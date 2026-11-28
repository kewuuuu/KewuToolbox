const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { Writable } = require('node:stream');
const test = require('node:test');

function loadMain() {
  const powerMonitor = new EventEmitter();
  const handlers = new Map();
  const eventHandlers = new Map();
  const appEvents = new Map();
  const timers = [];
  const app = { isPackaged: false, whenReady: () => ({ then() {} }),
    on: (key, callback) => appEvents.set(key, callback), getPath: () => 'test-data' };
  const electron = { app, powerMonitor, net: {}, ipcMain: {
    handle: (key, callback) => handlers.set(key, callback),
    on: (key, callback) => eventHandlers.set(key, callback),
  } };
  let context;
  context = vm.createContext({
    require: name => name === 'electron' ? electron : name === './sqlite-state-store.cjs'
      ? { SQLITE_FILE_NAME: 'app-state.sqlite', createSqliteStateStore(...args) { if (context?.createStoreHook) return context.createStoreHook(...args); throw new Error('unavailable test store'); }, initializeSqliteEngine() {} }
      : name === './directory-instance-lock.cjs' ? {createDirectoryLockManager:() => ({acquire:(...args) => context?.testLocks?.acquire(...args) || {release(){}},releaseAll(){}})}
      : name === './plugin-pairing.cjs' ? {...require(name),savePreferredPort(){}}
      : name === './report-worker-client.cjs' ? {createReportWorkerClient:directory => ({directory, close(){},
        query:async (method,payload,state) => {
          const model = require('./report-model.cjs').createReportModel(state,context.testStore);
          if (method === 'collection') return {ok:true,...context.testStore.queryCollection(payload.collection,payload)};
          if (method === 'focusTotals') return {ok:true,totals:context.testStore.readFocusTotalsInRange(payload.startMs,payload.endMs)};
          return model[method](payload);
        }})}
      : name === 'node:fs' || name === 'node:child_process' ? { ...require(name) }
      : require(name),
    __dirname, console, process: { ...process, env:{...process.env}, platform: 'win32' }, Buffer, URL, AbortController,
    setTimeout: callback => { timers.push(callback); return timers.length; },
    clearTimeout() {}, setInterval: () => 1, clearInterval() {},
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'main.cjs'), 'utf8'), context);
  const originalPersistState=vm.runInContext('persistState',context);
  Object.assign(context, require('./report-model.cjs').helpers);
  const run = code => vm.runInContext(code, context);
  run('scheduleSave = () => {}; emitState = () => {}; persistState = () => true; addDiagnosticLog = () => {};');
  return { context, run, handlers, eventHandlers, appEvents, powerMonitor, timers, electron, originalPersistState };
}

test('slow monitoring collection cannot overlap, and a reset invalidates pending results', async () => {
  const { context, run } = loadMain();
  let release;
  let calls = 0;
  context.activeWinStub = Object.assign(() => {
    calls += 1;
    return new Promise(resolve => { release = resolve; });
  }, { getOpenWindows: async () => [] });
  run('getActiveWinApi = async () => activeWinStub');
  const first = run('monitorTick()');
  await Promise.resolve();
  await run('monitorTick()');
  assert.equal(calls, 1);
  run('resetRuntimeTrackingState()');
  release({ id: 1, title: 'old directory window', owner: { name: 'example.exe' } });
  await first;
  assert.equal(run('appState.profiles.length'), 0);
  assert.equal(run('monitorTickInFlight'), false);
});

test('suspend excludes sleep time and prevents stale focused input attribution', () => {
  const { run, powerMonitor } = loadMain();
  run(`registerPowerEvents(); monitorCursor.lastTickAtMs = Date.now() - 3600000;
    monitorCursor.activeSessionId = 'before-sleep';
    pendingWindowRuntime.set('a', { totalVisibleSeconds: 100 });
    appState.currentFocusedWindow = { classificationKey: 'a' };`);
  powerMonitor.emit('suspend');
  assert.equal(run('isMonitoringSuspended'), true);
  assert.equal(run('appState.currentFocusedWindow'), null);
  assert.equal(run('pendingWindowRuntime.size'), 0);
  powerMonitor.emit('resume');
  assert.equal(run('isMonitoringSuspended'), false);
  assert.ok(Math.abs(Date.now() - run('monitorCursor.lastTickAtMs')) < 500);
  assert.equal(run('monitorCursor.activeSessionId'), null);
});

test('editing a category with a stale renderer snapshot preserves newly collected records', () => {
  const { run } = loadMain();
  run(`appState.profiles = [{classificationKey:'old', category:'其他'}, {classificationKey:'new', category:'其他'}];
    appState.windowStats = [{classificationKey:'new', category:'其他', totalVisibleSeconds:90}];
    appState.sessions = [{id:'session', classificationKey:'new'}];
    mergeUserStateFromRenderer({profiles:[{classificationKey:'old', category:'学习'}]});`);
  assert.equal(run('appState.profiles.length'), 2);
  assert.equal(run('appState.profiles[0].category'), '学习');
  assert.equal(run('appState.windowStats[0].totalVisibleSeconds'), 90);
  assert.equal(run('appState.sessions.length'), 1);
});

test('native clipboard immediate failure activates polling fallback', () => {
  const { run } = loadMain();
  run(`captureClipboardNow = () => {};
    startNativeClipboardListener = () => {
      if (!isStoppingClipboardMonitoring) startClipboardPollingFallback('test-immediate-exit');
      return true;
    };
    startClipboardMonitoring();`);
  assert.equal(run('isStoppingClipboardMonitoring'), false);
  assert.equal(run('clipboardTimer'), 1);
});

test('clearing clipboard emits an empty snapshot and allows copying the same text again', () => {
  const { context, run } = loadMain();
  const saved = [];
  const emitted = [];
  context.saveClipboardSnapshot = item => saved.push(item);
  context.emitClipboard = item => emitted.push(item);
  run(`getSqliteStateStore = () => ({saveClipboardSnapshot}); getStatePath = () => '';
    emitClipboardChanged = emitClipboard;
    pushClipboardHistory({kind:'text', text:'same'});
    pushClipboardHistory({kind:'other', formats:[], details:[]});
    pushClipboardHistory({kind:'text', text:'same'});`);
  assert.equal(saved.length, 2);
  assert.equal(emitted.length, 3);
  assert.equal(emitted[1].kind, 'other');
});

test('user state IPC reports persistence failure', () => {
  const { run, handlers } = loadMain();
  run('registerIpc(); persistState = () => false;');
  assert.equal(handlers.get('app:save-user-state')(null, { todos: [] }).ok, false);
});

test('final user state flush synchronously persists edits and reports failures', () => {
  const { run, eventHandlers } = loadMain();
  run('registerIpc();');
  const handler = eventHandlers.get('app:flush-user-state');
  const success = {};
  handler(success, {displayMode:'last input before closing'});
  assert.equal(success.returnValue.ok, true);
  assert.equal(run('appState.displayMode'), 'last input before closing');
  run('persistState = () => false;');
  const failure = {};
  handler(failure, {displayMode:'failed write'});
  assert.equal(failure.returnValue.ok, false);
  run('persistState = () => { throw new Error("disk unavailable"); };');
  const exception = {};
  handler(exception, {});
  assert.equal(exception.returnValue.ok, false);
});

test('a cancelled quit leaves monitoring running and final cleanup waits until will-quit', () => {
  const { context, run, appEvents, eventHandlers } = loadMain();
  const calls = [];
  context.recordStop = name => calls.push(name);
  run(`registerIpc(); monitorTimer = 10;
    finalizeAllOpenProcessTimelines = () => recordStop('finalize');
    stopInputActivityMonitoring = () => recordStop('input');
    stopBrowserBridgeServer = () => recordStop('bridge');
    stopClipboardMonitoring = () => recordStop('clipboard');
    persistState = () => { recordStop('persist'); return false; };`);
  appEvents.get('before-quit')();
  assert.equal(run('forceQuitRequested'), true);
  assert.equal(run('monitorTimer'), 10);
  assert.equal(calls.length, 0);
  eventHandlers.get('app:flush-user-state')({}, {displayMode:'last edit'});
  assert.equal(run('forceQuitRequested'), false);
  assert.equal(run('monitorTimer'), 10);
  assert.deepEqual(calls, ['persist']);
  calls.length = 0;
  appEvents.get('before-quit')();
  appEvents.get('will-quit')();
  assert.equal(run('monitorTimer'), null);
  assert.deepEqual(calls, ['finalize', 'input', 'bridge', 'clipboard', 'persist']);
});

test('a final save failure restores a hidden window so the failure remains visible', () => {
  const { context, run, eventHandlers } = loadMain();
  let shown = 0;
  context.showFailedSave = () => { shown += 1; };
  run(`registerIpc(); forceQuitRequested = true; persistState = () => false;
    mainWindow = {isDestroyed: () => false}; showMainWindowFromTray = showFailedSave;`);
  const event = {};
  let reply;
  Object.defineProperty(event, 'returnValue', {set: value => { reply = value; }});
  eventHandlers.get('app:flush-user-state')(event, {});
  assert.equal(reply.ok, false);
  assert.equal(run('forceQuitRequested'), false);
  assert.equal(shown, 1);
});

test('analytics reads the entire selected date range and only needs focus sessions', async () => {
  const { context, run } = loadMain();
  const queried = [];
  context.testStore = {
    readFocusDailyCache: (start, end) => {
      queried.push([start, end]);
      return [{dateKey:'2025-01-01', classificationKey:'a', category:'学习', seconds:120}];
    },
    iterateFocusSessionsInRange: function* () {},
    readInputDailySummary: () => [],
  };
  run('getSqliteStateStore = () => testStore; getStatePath = () => "";');
  const result = await run('getAnalyticsSummaryForRenderer({startDate:"2025-01-01",endDate:"2025-12-31"})');
  assert.equal(queried[0][0], '2025-01-01');
  assert.equal(result.focus.metrics.objectCount, 1);
});

test('failed opening another database leaves the current handle available', () => {
  const { context, run } = loadMain();
  let closed = false;
  context.testStore = { dataDirPath: path.resolve('existing'), close: () => { closed = true; } };
  run('sqliteStateStore = testStore;');
  assert.throws(() => run('getSqliteStateStore("different")'));
  assert.equal(closed, false);
  assert.equal(run('sqliteStateStore === testStore'), true);
});

test('focus-only activity requests avoid unrelated history queries and truncation', async () => {
  const { context, run } = loadMain();
  context.testStore = { readFocusSessionsInRange: () => [{id:'all-focus'}] };
  run('getSqliteStateStore = () => testStore; getStatePath = () => "";');
  const result = await run('getActivityDataForRenderer({startMs:1,endMs:100,limit:1,include:["sessions"]})');
  assert.equal(result.sessions[0].id, 'all-focus');
  assert.equal(result.processTimeline.length, 0);
  assert.equal(result.inputActivityTimeline.length, 0);
});

test('failed database deletion preserves renderer-visible records', () => {
  const { context, run } = loadMain();
  context.testStore = { deleteActivityByClassificationKeys: () => { throw new Error('disk failure'); } };
  run('getSqliteStateStore = () => testStore; getStatePath = () => ""; appState.profiles = [{classificationKey:"a"}];');
  assert.equal(run('deleteMonitoringRecordsByKeys(["a"]).ok'), false);
  assert.equal(run('appState.profiles.length'), 1);
});

test('whitelist maintenance atomically replaces source IDs and restores memory if writing fails', () => {
  const { context, run } = loadMain();
  const source = {classificationKey:'source', displayName:'Example', normalizedTitle:'Example', objectType:'AppWindow', processName:'example.exe', category:'学习'};
  const session = {...source, id:'session', startAt:'2026-11-28T00:00:00.000Z', endAt:'2026-11-28T00:01:00.000Z', durationSeconds:60};
  let saved;
  context.testStore = {
    readStateWithOptions: () => ({sessions:[session], processTimeline:[], inputActivityTimeline:[]}),
    writeState: (state, options) => { saved = {state, options}; },
  };
  context.profile = source;
  run(`getSqliteStateStore = () => testStore; getStatePath = () => '';
    appState.profiles = [profile];
    appState.preferences.processWhitelist = [{id:'rule',name:'Merged',processPattern:'example.exe'}];`);
  assert.equal(run('mergeRecordsByCurrentWhitelist().ok'), true);
  assert.equal(saved.options.replaceActivityTables, true);
  assert.equal(saved.state.sessions.length, 1);
  assert.equal(saved.state.sessions[0].id, 'session::rule');
  const { context: failedContext, run: failedRun } = loadMain();
  failedContext.profile = source;
  failedContext.testStore = {
    readStateWithOptions: () => ({sessions:[session]}),
    writeState: () => { throw new Error('disk full'); },
  };
  failedRun(`getSqliteStateStore = () => testStore; getStatePath = () => '';
    appState.profiles = [profile];
    appState.preferences.processWhitelist = [{id:'rule',name:'Merged',processPattern:'example.exe'}];`);
  assert.equal(failedRun('mergeRecordsByCurrentWhitelist().ok'), false);
  assert.equal(failedRun('appState.profiles[0].classificationKey'), 'source');
  assert.equal(failedRun('appState.sessions[0].id'), 'session');
});

test('hourly aggregation handles partial hours and keeps merged identifiers bounded', () => {
  const { context, run } = loadMain();
  const startMs = new Date('2026-11-28T00:00:00Z').getTime();
  context.testRange = {startMs, endMs:startMs + 3 * 3600000};
  context.testSegments = [{id:'one', classificationKey:'a', category:'学习', displayName:'A',
    startMs:startMs + 1800000, endMs:startMs + 5400000, durationSeconds:3600}];
  const result = run('buildHourlyAnalytics(testSegments,testRange,"category",10)');
  assert.deepEqual(Array.from(result.data, row => row.totalMinutes), [30, 30, 0]);
  context.manySegments = Array.from({length:1000}, (_, index) => ({id:`part-${index}`, classificationKey:'a',
    startMs:index * 1000, endMs:(index + 1) * 1000, durationSeconds:1}));
  assert.equal(run('mergeAdjacentMonitoringSegments(manySegments)[0].id'), 'part-0');
  assert.equal(run('mergeAdjacentMonitoringSegments(manySegments)[0].durationSeconds'), 1000);
});

test('updater waits for successful child spawn before quitting', async () => {
  const { context, run, timers } = loadMain();
  const child = new EventEmitter();
  child.unref = () => {};
  context.testChild = child;
  run(`app.isPackaged = true;
    resolveCurrentExecutablePath = () => 'C:/toolbox/toolbox.exe';
    downloadUpdateFile = async () => {};
    getFileSha256Hex = async () => 'a'.repeat(64);
    fs.readFileSync = () => 'a'.repeat(64);
    fs.rmSync = () => {};
    ensurePortableUpdater = () => ({ok:true, cmdPath:'updater.cmd'});
    childProcess.spawn = () => testChild;`);
  // The mocked fs/childProcess are isolated from Node's actual module instances.
  const pending = run('performPortableUpdate({assetUrl:GITHUB_REPO_URL + "/releases/download/v3/KewuToolbox-3-portable.exe",sha256Url:GITHUB_REPO_URL + "/releases/download/v3/KewuToolbox-3-portable.exe.sha256"})');
  for (let index = 0; index < 20 && child.listenerCount('error') === 0; index += 1) await Promise.resolve();
  assert.equal(child.listenerCount('error'), 1);
  child.emit('error', new Error('spawn failed'));
  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(result.error, 'launch_updater_failed');
  assert.equal(timers.length, 0);
});

for (const failure of ['false', 'exception']) {
  test(`updater never launches or schedules quit when saving returns ${failure}`, async () => {
    const { context, run, timers } = loadMain();
    let spawned = 0;
    context.recordSpawn = () => { spawned += 1; };
    run(`app.isPackaged = true;
      resolveCurrentExecutablePath = () => 'C:/toolbox/toolbox.exe';
      downloadUpdateFile = async () => {};
      getFileSha256Hex = async () => 'a'.repeat(64);
      fs.readFileSync = () => 'a'.repeat(64); fs.rmSync = () => {};
      ensurePortableUpdater = () => ({ok:true, cmdPath:'updater.cmd'});
      childProcess.spawn = recordSpawn;`);
    run(failure === 'false'
      ? 'persistState = () => false;'
      : 'persistState = () => { throw new Error("disk unavailable"); };');
    const result = await run('performPortableUpdate({assetUrl:GITHUB_REPO_URL + "/releases/download/v3/KewuToolbox-3-portable.exe",sha256Url:GITHUB_REPO_URL + "/releases/download/v3/KewuToolbox-3-portable.exe.sha256"})');
    assert.equal(result.ok, false);
    assert.equal(result.error, 'write_failed');
    assert.equal(spawned, 0);
    assert.equal(timers.length, 0);
  });
}

test('updater script cancels after waiting for the main process and never forcibly terminates it', () => {
  const { run } = loadMain();
  const script = run('getUpdaterScriptContent()');
  assert.match(script, /Wait-Process -Id \$ProcessId -Timeout 120/);
  assert.match(script, /throw "Main process is still running; update cancelled to preserve unsaved data/);
  assert.doesNotMatch(script, /Stop-Process|taskkill|TerminateProcess/i);
  assert.match(script, /if \(-not \$mainProcessStillRunning -and \(Test-Path -LiteralPath \$TargetPath\)\)/);
});

function mockDownload({ pendingHeaders = false, chunks = [], diskError = false } = {}) {
  const loaded = loadMain();
  const { context, run, electron } = loaded;
  const scheduled = [];
  const removed = [];
  const written = [];
  let signal;
  let reads = 0;
  let cancelled = 0;
  let released = 0;
  context.setTimeout = (callback, delay) => {
    const timer = {callback, delay, cancelled:false};
    scheduled.push(timer);
    return timer;
  };
  context.clearTimeout = timer => { if (timer) timer.cancelled = true; };
  const reader = {
    read: async () => {
      reads += 1;
      if (chunks.length) {
        const value = chunks.shift();
        return value === null ? {done:true} : {done:false, value:Buffer.from(value)};
      }
      return new Promise(() => {});
    },
    cancel: async () => { cancelled += 1; },
    releaseLock: () => { released += 1; },
  };
  const output = new Writable({ write: (chunk, _encoding, callback) => {
    written.push(Buffer.from(chunk));
    callback(diskError ? new Error('disk full') : null);
  } });
  electron.net.fetch = async (_url, options) => {
    signal = options.signal;
    return pendingHeaders ? new Promise(() => {}) : {
      ok:true, headers:{get:() => null}, body:{getReader:() => reader},
    };
  };
  context.testOutput = output;
  context.removePartial = name => removed.push(name);
  run('ensureDir = () => {}; fs.createWriteStream = () => testOutput; fs.rmSync = removePartial;');
  return { ...loaded, scheduled, removed, written, output,
    get signal() { return signal; }, get reads() { return reads; },
    get cancelled() { return cancelled; }, get released() { return released; } };
}

test('update download times out before headers even if fetch does not reject after abort', async () => {
  const mock = mockDownload({pendingHeaders:true});
  const pending = mock.run('downloadUpdateFile("https://test.invalid/file", "virtual.download", {})');
  const rejected = assert.rejects(pending, /idle timeout/);
  mock.scheduled.find(timer => timer.delay === 30000).callback();
  await rejected;
  assert.equal(mock.signal.aborted, true);
  assert.ok(mock.scheduled.every(timer => timer.cancelled));
});

for (const timeout of [{delay:30000, text:/idle timeout/}, {delay:1800000, text:/total timeout/}]) {
  test(`update download cancels a stalled body after ${timeout.delay}ms and removes partial output`, async () => {
    const mock = mockDownload({chunks:['partial']});
    const pending = mock.run('downloadUpdateFile("https://test.invalid/file", "virtual.download", {})');
    const rejected = assert.rejects(pending, timeout.text);
    for (let index = 0; index < 30 && mock.reads < 2; index += 1) await Promise.resolve();
    assert.equal(mock.reads, 2);
    mock.scheduled.find(timer => timer.delay === timeout.delay && !timer.cancelled).callback();
    await rejected;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(mock.signal.aborted, true);
    assert.equal(mock.cancelled, 1);
    assert.equal(mock.released, 1);
    assert.equal(mock.output.destroyed, true);
    assert.deepEqual(mock.removed, ['virtual.download']);
    assert.ok(mock.scheduled.every(timer => timer.cancelled));
  });
}

test('update download refreshes the idle timer as chunks arrive and clears timers on success', async () => {
  const mock = mockDownload({chunks:['first','second',null]});
  await mock.run('downloadUpdateFile("https://test.invalid/file", "virtual.download", {})');
  assert.equal(Buffer.concat(mock.written).toString(), 'firstsecond');
  assert.equal(mock.signal.aborted, false);
  assert.equal(mock.cancelled, 0);
  assert.equal(mock.released, 1);
  assert.equal(mock.removed.length, 0);
  assert.ok(mock.scheduled.filter(timer => timer.delay === 30000).length >= 4);
  assert.ok(mock.scheduled.every(timer => timer.cancelled));
});

test('update download aborts the reader and cleans partial output on disk write failure', async () => {
  const mock = mockDownload({chunks:['partial'], diskError:true});
  await assert.rejects(mock.run('downloadUpdateFile("https://test.invalid/file", "virtual.download", {})'), /disk full/);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(mock.signal.aborted, true);
  assert.equal(mock.cancelled, 1);
  assert.deepEqual(mock.removed, ['virtual.download']);
  assert.ok(mock.scheduled.every(timer => timer.cancelled));
});

for (const failure of ['exit', 'spawn error']) {
  test(`shutdown ${failure} does not consume the reminder stamp`, async () => {
    const { context, run } = loadMain();
    const child = new EventEmitter();
    context.testChild = child;
    run('childProcess.spawn = () => testChild; appState.todos = [{id:"task",lastReminderStamp:"prior"}];');
    const pending = run('requestSystemShutdown({taskId:"task",stamp:"new"})');
    let resolved = false;
    void pending.then(() => { resolved = true; });
    child.emit('spawn');
    await Promise.resolve();
    assert.equal(resolved, false);
    if (failure === 'exit') child.emit('exit', 5, null);
    else child.emit('error', new Error('spawn failed'));
    const result = await pending;
    assert.equal(result.ok, false);
    assert.equal(run('appState.todos[0].lastReminderStamp'), 'prior');
  });
}

test('shutdown consumes its reminder stamp only after exit code zero', async () => {
  const { context, run } = loadMain();
  const child = new EventEmitter();
  let persisted = 0;
  let savedTodo = {id:'task',lastReminderStamp:'prior'};
  context.testStore = {getCollectionItem:() => savedTodo, upsertCollectionItem:(_collection,item) => {savedTodo=item; persisted += 1;}};
  context.testChild = child;
  context.persisted = () => { persisted += 1; return true; };
  run('childProcess.spawn = () => testChild; getStatePath = () => "test"; getSqliteStateStore = () => testStore;');
  const pending = run('requestSystemShutdown({taskId:"task",stamp:"new"})');
  child.emit('spawn');
  assert.equal(savedTodo.lastReminderStamp, 'prior');
  child.emit('exit', 0, null);
  assert.equal((await pending).ok, true);
  assert.equal(savedTodo.lastReminderStamp, 'new');
  assert.equal(persisted, 1);
});

test('collection snapshots stay empty and stale-directory mutations are rejected before writing', () => {
  const {context,run} = loadMain();
  let writes=0;
  context.testStore = {getCollectionItem:() => null,upsertCollectionItem:() => {writes+=1;}};
  run(`getStatePath = () => 'current-database'; getSqliteStateStore = () => testStore;
    appState.todos = [{id:'legacy'}]; appState.archives = [{id:'legacy-archive'}];
    mergeUserStateFromRenderer({todos:[{id:'should-not-replace'}]});`);
  assert.equal(run('getRendererStateSnapshot().todos.length'),0);
  assert.equal(run('getRendererStateSnapshot().archives.length'),0);
  assert.equal(run('appState.todos[0].id'),'legacy');
  assert.throws(() => run('mutateCollectionForRenderer({collection:"todos",operation:"upsert",item:{id:"x"},expectedDataDirectoryPath:"old-database"})'),error => error.code==='database_changed');
  assert.equal(writes,0);
});

test('locked-screen collection remains paused through suspend/resume and records one separate away interval', async () => {
  const {context,run,powerMonitor} = loadMain();
  let clock=Date.parse('2026-11-28T00:00:00Z');
  context.Date=class extends Date { constructor(value) {super(value===undefined?clock:value);} static now(){return clock;} };
  run('registerPowerEvents(); appState.currentFocusedWindow={classificationKey:"A"}; pendingWindowRuntime.set("A",{});');
  powerMonitor.emit('lock-screen');
  clock+=1800000;
  powerMonitor.emit('suspend'); powerMonitor.emit('resume');
  assert.equal(run('isScreenLocked'),true);
  assert.equal(run('appState.currentFocusedWindow'),null);
  run('getActiveWinApi = () => { throw new Error("locked collection must stay stopped"); };');
  await run('monitorTick()');
  clock+=1800000;
  powerMonitor.emit('unlock-screen');
  assert.equal(run('isScreenLocked'),false);
  const away=run('appState.powerEvents.find(event => event.eventType === "锁屏离开")');
  assert.equal(away.durationSeconds,3600);
  assert.equal(Date.parse(away.endAt),clock);
  assert.equal(run('monitorCursor.lastTickAtMs'),clock);
});

test('a known short foreign focus changes continuity even before reaching the recording threshold', async () => {
  const {context,run} = loadMain();
  let clock=Date.parse('2026-11-28T00:00:00Z');
  context.Date=class extends Date {constructor(value){super(value===undefined?clock:value);}static now(){return clock;}};
  const a={id:1,title:'A',owner:{name:'example.exe'}};
  const b={id:2,title:'B',owner:{name:'other.exe'}};
  let focused=a;
  context.activeWinStub=Object.assign(async()=>focused,{getOpenWindows:async()=>[a,b]});
  run('getActiveWinApi = async()=>activeWinStub; appState.preferences.recordWindowThresholdSeconds=3; monitorCursor.lastTickAtMs=Date.now();');
  const tick=async()=>{clock+=1000;await run('monitorTick()');};
  await tick();await tick();await tick();await tick();
  focused=b;await tick();
  focused=a;await tick();await tick();await tick();
  const records=run('appState.sessions.filter(record=>record.processName==="example.exe")');
  assert.equal(records.length,2);
  assert.notEqual(records[0].continuityId,records[1].continuityId);
  assert.equal(run('appState.sessions.some(record=>record.processName==="other.exe")'),false);
  assert.equal(records.reduce((sum,row)=>sum+row.durationSeconds,0),7);
});

test('NSIS updates launch the verified setup from the temporary directory without a portable replacement script', async () => {
  const {context,run,timers}=loadMain();
  const child=new EventEmitter();child.unref=()=>{};
  let spawned;
  let updaterScripts=0;
  context.testChild=child;
  context.captureSpawn=(file,args,options)=>{spawned={file,args,options};return child;};
  context.recordUpdater=()=>{updaterScripts+=1;return {ok:true};};
  run(`app.isPackaged=true; delete process.env.PORTABLE_EXECUTABLE_FILE;
    resolveCurrentExecutablePath=()=> 'C:/installed/KewuToolbox.exe';
    fs.existsSync=file=>file.endsWith('Uninstall KewuToolbox.exe');
    fs.renameSync=()=>{};fs.rmSync=()=>{};fs.readFileSync=()=> 'a'.repeat(64);
    downloadUpdateFile=async()=>{};getFileSha256Hex=async()=> 'a'.repeat(64);
    childProcess.spawn=captureSpawn;ensurePortableUpdater=recordUpdater;`);
  const pending=run('performPortableUpdate({assetUrl:GITHUB_REPO_URL+"/releases/download/v3/KewuToolbox-3-setup.exe",sha256Url:GITHUB_REPO_URL+"/releases/download/v3/KewuToolbox-3-setup.exe.sha256",assetName:"KewuToolbox-3-setup.exe"})');
  for(let index=0;index<30&&!spawned;index+=1)await Promise.resolve();
  child.emit('spawn');
  const result=await pending;
  assert.equal(result.ok,true);assert.equal(result.distribution,'installed');
  assert.match(spawned.file,/KewuToolbox-updates.*KewuToolbox-3-setup\.exe$/);
  assert.equal(updaterScripts,0);assert.equal(timers.length,1);
});

test('paired local bridge rejects webpages and missing tokens and allows only granted capabilities', async () => {
  const {context,run}=loadMain();
  context.pairingToken='a'.repeat(64);
  context.pairingPermissions=['rules:read'];
  run('getPluginPairing=()=>({token:pairingToken,permissions:pairingPermissions,preferredPort:0});getStatePath=()=>"test";startBrowserBridgeServer();');
  const server=run('browserBridgeServer');
  if(!server.listening)await new Promise(resolve=>server.once('listening',resolve));
  const port=server.address().port;
  const post=headers=>new Promise((resolve,reject)=>{
    const request=require('node:http').request({host:'127.0.0.1',port,path:'/plugin-bridge',method:'POST',headers:{'Content-Type':'application/json',...headers}},response=>{
      let raw='';response.on('data',chunk=>{raw+=chunk;});response.on('end',()=>resolve({status:response.statusCode,headers:response.headers,body:JSON.parse(raw)}));
    });request.on('error',reject);request.end(JSON.stringify({requestType:'match-rules',candidates:[]}));
  });
  try {
    assert.equal((await post({})).status,401);
    assert.equal((await post({Authorization:`Bearer ${context.pairingToken}`,Origin:'https://website.invalid'})).status,403);
    const allowed=await post({Authorization:`Bearer ${context.pairingToken}`,Origin:'chrome-extension://test-plugin'});
    assert.equal(allowed.status,200);assert.equal(allowed.headers['access-control-allow-origin'],'chrome-extension://test-plugin');
    context.pairingPermissions=['snapshot:write'];
    assert.equal((await post({Authorization:`Bearer ${context.pairingToken}`})).status,403);
  } finally {await new Promise(resolve=>server.close(resolve));run('browserBridgeServer=null;');}
});

test('directory switches acquire the destination lease before releasing the source and keep the source on rejection', () => {
  const {context,run}=loadMain();
  const source=path.resolve('source-directory');
  const destination=path.resolve('destination-directory');
  const blocked=path.resolve('blocked-directory');
  const events=[];
  context.sourceStore={dataDirPath:source,close:()=>events.push('close-source')};
  context.sourceLease={release:()=>events.push('release-source')};
  context.targetStore={dataDirPath:destination,close:()=>events.push('close-target'),readState:()=>({profiles:[],preferences:{}}),writeState:()=>true};
  context.createStoreHook=()=>context.targetStore;
  context.testLocks={acquire:directory=>{
    if(directory===blocked)throw Object.assign(new Error('busy'),{code:'DATA_DIRECTORY_LOCKED'});
    events.push('acquire-target');return {release:()=>events.push('release-target')};
  }};
  context.initialDirectory=source;
  context.destinationDirectory=destination;
  context.blockedDirectory=blocked;
  run(`sqliteStateStore=sourceStore;activeDirectoryLease=sourceLease;resolvedDataDirPath=initialDirectory;
    getStatePath=()=>resolvedDataDirPath;ensureWritableDataDir=()=>true;
    persistStorageConfig=()=>{};syncStorageMetaToState=()=>{};applySystemAutoLaunchEnabled=()=>false;`);
  assert.equal(run('setDataFilePath(destinationDirectory,true).ok'),true);
  assert.deepEqual(events,['acquire-target','close-source','release-source']);
  assert.equal(run('getStatePath()'),destination);
  events.length=0;
  const failed=run('setDataFilePath(blockedDirectory,true)');
  assert.equal(failed.ok,false);assert.equal(failed.error,'DATA_DIRECTORY_LOCKED');
  assert.equal(run('getStatePath()'),destination);assert.equal(events.length,0);
});

test('synchronous collection flush shares successful request deduplication with normal mutations', () => {
  const {context,run,handlers,eventHandlers}=loadMain();
  let completions=0;
  let rejectPatch=true;
  context.testStore={completeTodo:()=>({archive:{id:`archive-${++completions}`}}),patchCollectionItem:()=>{if(rejectPatch)throw new Error('disk failure');return {id:'task'};}};
  run('getStatePath=()=>"database";getSqliteStateStore=()=>testStore;registerIpc();forceQuitRequested=true;');
  const complete={collection:'todos',operation:'complete',id:'task',requestId:'stable-completion-id',expectedDataDirectoryPath:'database'};
  handlers.get('app:mutate-collection')(null,complete);
  const first={};
  eventHandlers.get('app:flush-collection-mutations')(first,[complete,{collection:'todos',operation:'patch',id:'task',changes:{title:'edited'},requestId:'patch-id'}]);
  assert.equal(first.returnValue.ok,false);assert.equal(completions,1);assert.equal(run('forceQuitRequested'),false);
  rejectPatch=false;
  const retry={};
  eventHandlers.get('app:flush-collection-mutations')(retry,[complete,{collection:'todos',operation:'patch',id:'task',changes:{title:'edited'},requestId:'patch-id'}]);
  assert.equal(retry.returnValue.ok,true);assert.equal(completions,1);
});

test('late user preference snapshots from another data directory cannot overwrite the active state', () => {
  const {run,handlers,eventHandlers}=loadMain();
  run('getStatePath=()=>"new-directory";registerIpc();appState.displayMode="new database value";');
  assert.throws(()=>handlers.get('app:save-user-state')(null,{displayMode:'old database value'},{expectedDataDirectoryPath:'old-directory'}),error=>error.code==='database_changed');
  const event={};
  eventHandlers.get('app:flush-user-state')(event,{displayMode:'old database value'},{expectedDataDirectoryPath:'old-directory'});
  assert.equal(event.returnValue.ok,false);
  assert.equal(run('appState.displayMode'),'new database value');
});

test('a failed custom-directory save does not switch to another database without its collections', () => {
  const {context,run,originalPersistState}=loadMain();
  const attempts=[];
  context.recordWrite=directory=>{attempts.push(directory);return false;};
  run('preferredDataDirPath="custom-database";getStatePath=()=>preferredDataDirPath;syncStorageMetaToState=()=>{};writeStateSections=recordWrite;');
  assert.equal(originalPersistState(),false);
  assert.deepEqual(attempts,['custom-database']);
  assert.equal(run('getStatePath()'),'custom-database');
});

test('clearing data broadcasts all paged collections after the transaction succeeds', () => {
  const {context,run}=loadMain();
  const notices=[];
  context.testStore={writeState:()=>true};
  context.captureNotice=(channel,payload)=>notices.push({channel,payload});
  run('getStatePath=()=>"database";getSqliteStateStore=()=>testStore;applySystemAutoLaunchEnabled=()=>false;syncStorageMetaToState=()=>{};mainWindow={isDestroyed:()=>false,webContents:{send:captureNotice}};clearAllData();');
  const changed=notices.find(event=>event.channel==='collections:changed');
  assert.deepEqual(Array.from(changed.payload.collections).sort(),['archives','countdownTasks','stopwatchRecords','todos']);
});

test('unknown focus gaps preserve continuity but are excluded from newly recorded effective focus time', async () => {
  const {context,run}=loadMain();
  let clock=Date.parse('2026-11-28T00:00:00Z');
  context.Date=class extends Date {constructor(value){super(value===undefined?clock:value);}static now(){return clock;}};
  const a={id:1,title:'A',owner:{name:'example.exe'}};
  let focused=a;
  context.activeWinStub=Object.assign(async()=>focused,{getOpenWindows:async()=>[a]});
  run('getActiveWinApi=async()=>activeWinStub;appState.preferences.recordWindowThresholdSeconds=3;monitorCursor.lastTickAtMs=Date.now();');
  const tick=async()=>{clock+=1000;await run('monitorTick()');};
  await tick();await tick();await tick();await tick();
  focused=null;await tick();await tick();
  focused=a;await tick();await tick();await tick();
  const records=run('appState.sessions');
  assert.equal(records.length,2);assert.equal(records[0].continuityId,records[1].continuityId);
  assert.equal(records.reduce((total,row)=>total+row.durationSeconds,0),7);
  assert.equal(run('appState.windowStats[0].focusSeconds'),7);
});

test('updater commands keep Unicode and shell metacharacters literal across PowerShell and the diagnostic batch', {skip:process.platform !== 'win32'}, () => {
  const {context,run}=loadMain();
  const {spawnSync}=require('node:child_process');
  const os=require('node:os');
  const temporaryRoot=fs.mkdtempSync(path.join(os.tmpdir(), "kewu updater 中文 % & ' $ ` "));
  const fixturePath=path.join(temporaryRoot,"fixture 中文 % & ' $ `.ps1");
  const capturedPath=path.join(temporaryRoot,'captured.json');
  const options={
    ps1Path:fixturePath,
    processId:12345,
    targetPath:path.join(temporaryRoot,"程序 %TEMP% & ' $HOME ` [原版].exe"),
    downloadedPath:path.join(temporaryRoot,"下载 %PATH% & ' $(whoami) ` [新版].download"),
    expectedSha256:'a1'.repeat(32),
  };
  try {
    // This fixture only records arguments. It never launches, replaces, or deletes an application.
    fs.writeFileSync(fixturePath,`param([int]$ProcessId, [string]$TargetPath, [string]$DownloadedPath, [string]$ExpectedSha256)
$captured = @{ processId = $ProcessId; targetPath = $TargetPath; downloadedPath = $DownloadedPath; expectedSha256 = $ExpectedSha256 }
[System.IO.File]::WriteAllText((Join-Path $PSScriptRoot 'captured.json'), ($captured | ConvertTo-Json -Compress), (New-Object System.Text.UTF8Encoding($false)))
`,'utf8');
    context.updaterOptions=options;
    const args=Array.from(run('getUpdaterPowerShellArguments(updaterOptions)'));
    const batch=run('getUpdaterCommandContent(updaterOptions)');
    assert.equal(/[^\x00-\x7f]/.test(batch),false);
    assert.match(batch,/setlocal DisableDelayedExpansion/);
    const encodedIndex=args.indexOf('-EncodedCommand');
    assert.ok(encodedIndex>=0);
    assert.ok(batch.includes(`-EncodedCommand ${args[encodedIndex+1]}`));
    const expected={processId:options.processId,targetPath:options.targetPath,downloadedPath:options.downloadedPath,expectedSha256:options.expectedSha256};
    const runFixture=(file,argumentsList,input)=>{
      const result=spawnSync(file,argumentsList,{input,encoding:'utf8',windowsHide:true,timeout:15000});
      assert.ifError(result.error);
      assert.equal(result.status,0,`${result.stdout}\n${result.stderr}`);
      assert.deepEqual(JSON.parse(fs.readFileSync(capturedPath,'utf8')),expected);
      fs.unlinkSync(capturedPath);
    };
    runFixture('powershell.exe',args);
    runFixture('cmd.exe',['/d','/v:off','/q'],batch);
  } finally {
    // Delete only the exact directory returned by mkdtemp, after checking its parent.
    assert.equal(path.dirname(path.resolve(temporaryRoot)),path.resolve(os.tmpdir()));
    fs.rmSync(temporaryRoot,{recursive:true,force:true});
  }
});

test('portable update launches PowerShell directly with encoded arguments and a literal working directory', async () => {
  const {context,run,timers}=loadMain();
  const child=new EventEmitter();
  let unreferenced=false;
  child.unref=()=>{unreferenced=true;};
  let spawned;
  const targetPath=path.join('C:/portable 中文 & %TEMP%',"Kewu ' $ `.exe");
  const ps1Path=path.join(path.dirname(targetPath),"updater 中文 & %TEMP% ' $ `.ps1");
  context.targetFixturePath=targetPath;
  context.updaterFixturePath=ps1Path;
  context.captureUpdaterSpawn=(file,args,options)=>{spawned={file,args:Array.from(args),options};return child;};
  run(`app.isPackaged=true;resolveCurrentExecutablePath=()=>targetFixturePath;getUpdateDistribution=()=> 'portable';
    fs.rmSync=()=>{};fs.readFileSync=()=> 'a'.repeat(64);
    downloadUpdateFile=async()=>{};getFileSha256Hex=async()=> 'a'.repeat(64);
    ensurePortableUpdater=()=>({ok:true,ps1Path:updaterFixturePath});childProcess.spawn=captureUpdaterSpawn;`);
  const pending=run('performPortableUpdate({assetUrl:GITHUB_REPO_URL+"/releases/download/v3/KewuToolbox-3-portable.exe",sha256Url:GITHUB_REPO_URL+"/releases/download/v3/KewuToolbox-3-portable.exe.sha256",assetName:"KewuToolbox-3-portable.exe"})');
  for(let index=0;index<30&&!spawned;index+=1)await Promise.resolve();
  assert.ok(spawned,'verified portable download should start the updater');
  assert.equal(spawned.file,'powershell.exe');
  assert.equal(spawned.options.cwd,path.dirname(targetPath));
  assert.equal(spawned.options.shell,undefined);
  assert.equal(spawned.options.detached,true);
  assert.equal(spawned.options.windowsHide,true);
  const encodedIndex=spawned.args.indexOf('-EncodedCommand');
  assert.ok(encodedIndex>=0);
  assert.equal(spawned.args.includes('-File'),false);
  const command=Buffer.from(spawned.args[encodedIndex+1],'base64').toString('utf16le');
  const literal=value=>`'${value.replace(/'/g,"''")}'`;
  assert.ok(command.startsWith(`& ${literal(ps1Path)} `));
  assert.ok(command.includes(`-TargetPath ${literal(targetPath)} `));
  child.emit('spawn');
  assert.equal((await pending).ok,true);
  assert.equal(unreferenced,true);
  assert.equal(timers.length,1);
});
