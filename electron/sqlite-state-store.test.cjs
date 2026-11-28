const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// The native module is built for Electron. Run the scenarios in that runtime,
// while keeping `node --test` usable without rebuilding the installed binary.
if (!process.versions.electron) {
  const { test } = require('node:test');
  const { spawnSync } = require('node:child_process');
  const resultDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kewu-sqlite-results-'));
  const resultPath = path.join(resultDir, 'results.json');
  try {
    const result = spawnSync(require('electron'), [__filename, resultPath], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      encoding: 'utf8',
      timeout: 30000,
    });
    assert.equal(result.status, 0, result.error?.message || result.stderr);
    const reports = JSON.parse(fs.readFileSync(resultPath, 'utf8'));
    for (const report of reports) {
      test(report.name, context => {
        assert.equal(report.error, undefined, report.error);
        if (report.durationMs > 100) context.diagnostic(`Native Electron scenario: ${report.durationMs} ms`);
      });
    }
  } finally {
    fs.rmSync(resultDir, { recursive: true, force: true });
  }
} else {
  const { createSqliteStateStore } = require('./sqlite-state-store.cjs');
  const reports = [];
  const run = (name, scenario) => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kewu-sqlite-test-'));
    let store;
    try {
      store = createSqliteStateStore(dataDir, ['preferences', 'sessions', 'processTimeline', 'inputActivityTimeline']);
      const startedAt = Date.now();
      scenario(store, dataDir);
      reports.push({ name, durationMs: Date.now() - startedAt });
    } catch (error) {
      reports.push({ name, error: error.stack || String(error) });
    } finally {
      store?.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  };
  const origin = Date.parse('2026-01-01T00:00:00Z');
  const session = (id, start = 0, end = 10, extra = {}) => ({
    id, classificationKey: 'app:test', displayName: 'Test', objectType: 'AppWindow', processName: 'test.exe',
    categoryAtThatTime: '学习', startAt: new Date(origin + start * 1000).toISOString(),
    endAt: new Date(origin + end * 1000).toISOString(), durationSeconds: end - start, ...extra,
  });

  run('collection migration moves legacy arrays atomically and is idempotent', store => {
    store.close();
    const Database = require('better-sqlite3');
    const legacy = new Database(store.dbPath);
    legacy.exec("DELETE FROM meta WHERE key='collections_schema_version'; UPDATE meta SET value='2' WHERE key='schema_version';");
    const todo = { id: 'legacy', title: 'Legacy task', taskType: '一次性', isArchived: true, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-02T00:00:00Z', currentInsight: 'retained' };
    legacy.prepare('INSERT OR REPLACE INTO state_sections VALUES (?,?,?)').run('todos', JSON.stringify([todo]), 'old');
    legacy.close();
    store.open();
    assert.equal(store.readMeta('schema_version'), '3');
    assert.deepEqual(store.readState().todos, []);
    assert.equal(store.getCollectionItem('todos', 'legacy').currentInsight, 'retained');
    assert.equal(store.queryArchiveGroups().items[0].taskId, 'legacy');
    assert.equal(store.queryCollection('archives').items[0].insightSnapshot, 'retained');
    assert.equal(store.db.all("SELECT 1 FROM state_sections WHERE section_key='todos'").length, 0);
    store.close(); store.open();
    assert.equal(store.queryCollection('archives').total, 1);
    assert.equal(store.readStateWithOptions({ includeCollections: true }).todos.length, 1);
  });

  run('a failed legacy collection migration rolls back and leaves the source section intact', store => {
    store.close();
    const Database = require('better-sqlite3');
    const legacy = new Database(store.dbPath);
    legacy.exec("DELETE FROM meta WHERE key='collections_schema_version'; UPDATE meta SET value='2' WHERE key='schema_version';");
    const write = legacy.prepare('INSERT OR REPLACE INTO state_sections VALUES (?,?,?)');
    write.run('todos', JSON.stringify([{ id: 'survivor', title: 'Keep me' }]), 'old');
    write.run('archives', '{"invalid":"array expected"}', 'old');
    legacy.close();
    assert.throws(() => store.open(), /Invalid legacy collection/);
    const after = new Database(store.dbPath);
    try {
      assert.equal(after.prepare("SELECT value FROM meta WHERE key='schema_version'").get().value, '2');
      assert.equal(after.prepare("SELECT COUNT(*) AS count FROM state_sections WHERE section_key IN ('todos','archives')").get().count, 2);
      assert.equal(after.prepare('SELECT COUNT(*) AS count FROM todo_items').get().count, 0);
    } finally { after.close(); }
  });

  run('one hundred thousand legacy archive entries migrate in bounded batches without whole-array decoding', store => {
    store.close();
    const Database = require('better-sqlite3');
    const legacy = new Database(store.dbPath);
    legacy.exec(`DELETE FROM meta WHERE key='collections_schema_version';
      UPDATE meta SET value='2' WHERE key='schema_version';
      WITH RECURSIVE ids(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM ids WHERE n<100000)
      INSERT INTO state_sections SELECT 'archives',json_group_array(json_object('id',printf('legacy-%06d',n),
        'taskId','task-'||(n%1000),'title','Legacy '||n,'completedAt','2026-01-01T00:00:00Z')),'old' FROM ids;`);
    legacy.close();
    store.open();
    assert.equal(store.queryCollection('archives', { page: 2000 }).items.length, 50);
    assert.equal(store.queryCollection('archives').total, 100000);
    assert.equal(store.readState().archives.length, 0);
    assert.equal(store.db.all("SELECT 1 FROM state_sections WHERE section_key='archives'").length, 0);
    assert.equal(store.db.all("SELECT 1 FROM sqlite_temp_master WHERE name='legacy_collection_rows'").length, 0);
    store.close(); store.open();
    assert.equal(store.queryCollection('archives').total, 100000);
  });

  run('normal state snapshots never load or overwrite persisted collections', store => {
    const todo = { id: 'keep', title: 'Keep', taskType: '一次性', createdAt: new Date(origin).toISOString() };
    store.upsertCollectionItem('todos', todo);
    store.writeState({ preferences: { theme: 'dark' }, todos: [] });
    assert.equal(store.queryCollection('todos').total, 1);
    assert.deepEqual(store.readState().todos, []);
    store.writeState({}, { replaceCollections: true });
    assert.equal(store.queryCollection('todos').total, 0);
  });

  run('collection pagination, search and archive grouping handle one hundred thousand records in SQL', store => {
    store.db.run(`WITH RECURSIVE ids(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM ids WHERE n<100000)
      INSERT INTO todo_archives (id,title,task_id,sort_at_ms,payload_json)
      SELECT printf('archive-%06d',n), CASE WHEN n=99999 THEN 'needle' ELSE 'item' END,
        'task-'||(n%1000), n, json_object('id',printf('archive-%06d',n),'taskId','task-'||(n%1000),
          'title',CASE WHEN n=99999 THEN 'needle' ELSE 'item' END,'completedAt',printf('%06d',n)) FROM ids`);
    const page = store.queryCollection('archives', { page: 2000, pageSize: 50 });
    assert.equal(page.total, 100000); assert.equal(page.items.length, 50);
    assert.equal(page.items[49].id, 'archive-000001');
    assert.equal(store.queryCollection('archives', { search: 'needle' }).total, 1);
    const groups = store.queryArchiveGroups({ page: 20, pageSize: 50 });
    assert.equal(groups.total, 1000); assert.equal(groups.items.length, 50);
    assert.equal(groups.items[0].count, 100);
    assert.deepEqual(store.readState().archives, []);
  });

  run('one hundred thousand todos, stopwatch records and countdowns stay outside normal snapshots', store => {
    for (const [section, table] of [['todos', 'todo_items'], ['stopwatchRecords', 'stopwatch_records'], ['countdownTasks', 'countdown_tasks']]) {
      store.db.run(`WITH RECURSIVE ids(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM ids WHERE n<100000)
        INSERT INTO ${table} (id,title,sort_at_ms,payload_json)
        SELECT printf('item-%06d',n),'Item '||n,n,json_object('id',printf('item-%06d',n),'title','Item '||n) FROM ids`);
      const page = store.queryCollection(section, { page: 2000, pageSize: 50 });
      assert.equal(page.total, 100000); assert.equal(page.items.length, 50);
      assert.equal(store.queryCollection(section, { search: 'Item 99999' }).items.length, 1);
      assert.equal(store.readState()[section].length, 0);
    }
    assert.equal(store.queryDueCountdowns(Date.now()).length, 0);
    assert.equal(store.queryScheduledTodos(Date.now()).length, 0);
  });

  run('one hundred thousand short focus gaps aggregate without correlated history scans', store => {
    store.db.run(`WITH RECURSIVE ids(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM ids WHERE n<100000)
      INSERT INTO focus_sessions SELECT printf('focus-%06d',n),'same','Same','AppWindow','app.exe','','',
        ${origin}+n*2000,${origin}+n*2000+1000,1,json_object('id',printf('focus-%06d',n)) FROM ids`);
    const [row] = store.readMonitoringAggregateRows(2);
    assert.equal(row.focusTime, 100000); assert.equal(row.longestContinuousFocus, 199999);
    assert.equal(store.readFocusTotalsInRange(origin, origin + 300000000)[0].seconds, 100000);
  });

  run('todo completion and archive deletion are transactional and retain snapshots', store => {
    store.upsertCollectionItem('todos', { id: 'once', title: 'One-off', taskType: '一次性', currentInsight: 'original', createdAt: new Date(origin).toISOString() });
    const { todo, archive } = store.completeTodo('once', new Date(origin + 1000).toISOString());
    assert.equal(todo.isArchived, true); assert.equal(archive.insightSnapshot, 'original');
    assert.equal(store.completeTodo('once').archive, null);
    assert.equal(store.queryArchiveGroups().total, 1);
    store.deleteArchiveGroup('once');
    assert.equal(store.getCollectionItem('todos', 'once'), null);
    assert.equal(store.queryCollection('archives').total, 0);
  });

  run('indexed reminder projection and batch consumption use the shared scheduler without double consumption', store => {
    const now = Date.now(); const due = new Date(now - 2000);
    store.upsertCollectionItem('todos', { id: 'scheduled', title: 'Reminder', taskType: '重复', repeatMode: '每天',
      reminderEnabled: true, scheduledAction: 'reminder', createdAt: new Date(now - 3600000).toISOString(),
      reminderHour: due.getHours(), reminderMinute: due.getMinutes(), reminderSecond: due.getSeconds() });
    const [candidate] = store.queryScheduledTodos(now);
    assert.equal(candidate.id, 'scheduled');
    assert.ok(candidate.nextReminderStamp);
    const updates = [{ id: candidate.id, stamp: candidate.nextReminderStamp, nextDueMs: now + 86400000, nextStamp: 'tomorrow' }];
    assert.equal(store.consumeScheduledTodos(updates, now).length, 1);
    assert.equal(store.consumeScheduledTodos(updates, now).length, 0);
    assert.equal(store.queryScheduledTodos(now).length, 0);
    assert.equal(store.getCollectionItem('todos', 'scheduled').lastReminderStamp, candidate.nextReminderStamp);
  });

  run('failed reminder batch consumption preserves unconsumed stamps and due projections', store => {
    const now = Date.now();
    store.upsertCollectionItem('todos', { id: 'rollback', title: 'Reminder', taskType: '一次性', reminderEnabled: false });
    store.setTodoNextDue('rollback', now - 1, 'pending');
    const runSql = store.db.run.bind(store.db);
    store.db.run = (sql, params) => { if (sql === 'COMMIT') throw new Error('commit failed'); return runSql(sql, params); };
    try {
      assert.throws(() => store.consumeScheduledTodos([{ id: 'rollback', stamp: 'pending', nextDueMs: null, nextStamp: '' }], now), /commit failed/);
    } finally { store.db.run = runSql; }
    assert.equal(store.getCollectionItem('todos', 'rollback').lastReminderStamp, undefined);
    assert.equal(store.db.all("SELECT next_due_stamp FROM todo_items WHERE id='rollback'")[0].next_due_stamp, 'pending');
  });

  run('metadata patches interleaved with reminder consumption cannot trigger a consumed reminder again', store => {
    const now = Date.now(); const due = new Date(now - 2000);
    store.upsertCollectionItem('todos', { id: 'interleaved', title: 'Before', taskType: '一次性',
      reminderEnabled: true, scheduledAction: 'reminder', createdAt: new Date(now - 3600000).toISOString(),
      reminderHour: due.getHours(), reminderMinute: due.getMinutes(), reminderSecond: due.getSeconds(), currentInsight: '' });
    const [candidate] = store.queryScheduledTodos(now);
    store.consumeScheduledTodos([{ id: candidate.id, stamp: candidate.nextReminderStamp, nextDueMs: null, nextStamp: '' }], now);
    const updated = store.patchCollectionItem('todos', 'interleaved', { title: 'After', currentInsight: 'retained', lastReminderStamp: undefined });
    assert.equal(updated.lastReminderStamp, candidate.nextReminderStamp);
    assert.equal(updated.currentInsight, 'retained');
    assert.equal(store.queryScheduledTodos(now).length, 0);
    store.patchCollectionItem('todos', 'interleaved', { reminderSecond: (due.getSeconds() + 30) % 60 });
    assert.equal(store.getCollectionItem('todos', 'interleaved').lastReminderStamp, undefined);
  });

  run('a stale metadata patch cannot resurrect a completed todo or countdown', store => {
    store.upsertCollectionItem('todos', { id: 'archived', title: 'Before', taskType: '一次性' });
    store.completeTodo('archived');
    const todo = store.patchCollectionItem('todos', 'archived', { title: 'After', isArchived: false, completedAt: undefined });
    assert.equal(todo.isArchived, true); assert.ok(todo.completedAt);
    const now = Date.now();
    store.upsertCollectionItem('countdownTasks', { id: 'done', title: 'Before', isRunning: true, remainingSeconds: 1,
      runStartedAt: new Date(now - 2000).toISOString(), runInitialRemainingSeconds: 1 });
    store.completeDueCountdowns(now);
    const countdown = store.patchCollectionItem('countdownTasks', 'done', { title: 'After', isRunning: true,
      completed: false, remainingSeconds: 100, runStartedAt: new Date(now).toISOString(), runInitialRemainingSeconds: 100 });
    assert.equal(countdown.title, 'After'); assert.equal(countdown.completed, true);
    assert.equal(countdown.isRunning, false); assert.equal(countdown.remainingSeconds, 0);
    assert.equal(store.completeDueCountdowns(now + 200000).length, 0);
  });

  run('collection patch failures roll back rather than acknowledging an uncommitted edit', store => {
    store.upsertCollectionItem('todos', { id: 'patch', title: 'Original' });
    const runSql = store.db.run.bind(store.db);
    store.db.run = (sql, params) => { if (sql === 'COMMIT') throw new Error('commit failed'); return runSql(sql, params); };
    try {
      assert.throws(() => store.patchCollectionItem('todos', 'patch', { title: 'Lost edit' }), /commit failed/);
    } finally { store.db.run = runSql; }
    assert.equal(store.getCollectionItem('todos', 'patch').title, 'Original');
  });

  run('archive insight mutations keep both snapshot representations consistent', store => {
    store.upsertCollectionItem('archives', { id: 'insight', taskId: 'task', insightSnapshot: 'old', taskSnapshotJson: JSON.stringify({ id: 'task', currentInsight: 'old' }) });
    store.updateArchiveInsight('insight', 'new');
    const record = store.getCollectionItem('archives', 'insight');
    assert.equal(record.insightSnapshot, 'new');
    assert.equal(JSON.parse(record.taskSnapshotJson).currentInsight, 'new');
  });

  run('collection search retains Unicode case-insensitive matching', store => {
    store.upsertCollectionItem('todos', { id: 'unicode', title: 'ΔΟΚΙΜΗ', reminderEnabled: false });
    assert.equal(store.queryCollection('todos', { search: 'δοκιμη' }).total, 1);
  });

  run('collection replacement is rolled back together with all other state', store => {
    store.upsertCollectionItem('todos', { id: 'old', title: 'Preserve' });
    const runSql = store.db.run.bind(store.db);
    store.db.run = (sql, params) => { if (sql === 'COMMIT') throw new Error('commit failed'); return runSql(sql, params); };
    try {
      assert.throws(() => store.writeState({ todos: [{ id: 'new' }] }, { replaceCollections: true }), /commit failed/);
    } finally { store.db.run = runSql; }
    assert.equal(store.getCollectionItem('todos', 'new'), null);
    assert.equal(store.getCollectionItem('todos', 'old').title, 'Preserve');
  });

  run('due countdown completion uses indexed deadlines and is consumed only once', store => {
    const now = Date.now();
    store.upsertCollectionItem('countdownTasks', { id: 'due', title: 'Due', isRunning: true, remainingSeconds: 100,
      runInitialRemainingSeconds: 1, runStartedAt: new Date(now - 2000).toISOString() });
    store.upsertCollectionItem('countdownTasks', { id: 'future', title: 'Future', isRunning: true, remainingSeconds: 100,
      runInitialRemainingSeconds: 100, runStartedAt: new Date(now).toISOString() });
    assert.equal(store.completeDueCountdowns(now).length, 1);
    assert.equal(store.getCollectionItem('countdownTasks', 'due').completed, true);
    assert.equal(store.completeDueCountdowns(now).length, 0);
    assert.equal(store.readRunningCountdownTasks().length, 1);
  });

  run('effective duration totals agree across monitoring, daily summaries and subject totals', store => {
    store.writeState({ sessions: [session('sparse', 0, 600, { durationSeconds: 300 }), session('tail', 540, 720, { durationSeconds: 90 })] });
    const [monitor] = store.readMonitoringAggregateRows(180);
    assert.equal(monitor.focusTime, 360); assert.equal(monitor.longestContinuousFocus, 720);
    assert.equal(store.readFocusTotalsInRange(origin, origin + 1000000)[0].seconds, 360);
    assert.equal(store.readFocusDailySummary('2025-12-31', '2026-01-02').reduce((sum, item) => sum + item.seconds, 0), 360);
  });

  run('input summaries aggregate counts and key maps in SQL before returning rows', store => {
    const bucketStartAt = new Date(origin).toISOString(); const bucketEndAt = new Date(origin + 1000).toISOString();
    store.writeState({ inputActivityTimeline: [
      { id: 'input-a', classificationKey: 'app', bucketStartAt, bucketEndAt, keyPresses: 3, leftClicks: 2, keyCounts: { 30: 2, 40: 1 } },
      { id: 'input-b', classificationKey: 'app', bucketStartAt, bucketEndAt, keyPresses: 5, leftClicks: 1, keyCounts: { 30: 1, 50: 4 } },
    ] });
    const rows = store.readInputDailySummary('2025-12-31', '2026-01-02');
    assert.equal(rows.length, 1); assert.equal(rows[0].keyPresses, 8); assert.equal(rows[0].leftClicks, 3);
    assert.deepEqual(rows[0].keyCounts, { 30: 3, 40: 1, 50: 4 });
  });

  run('ordinary input reports read source data without rebuilding or writing missing daily caches', store => {
    store.writeState({ inputActivityTimeline: [{ id: 'uncached', classificationKey: 'app',
      bucketStartAt: new Date(origin).toISOString(), bucketEndAt: new Date(origin + 1000).toISOString(),
      keyPresses: 7, leftClicks: 2, keyCounts: { 30: 7 } }] });
    store.db.run('DELETE FROM focus_daily_cache; DELETE FROM input_daily_cache;');
    store.db.run("DELETE FROM meta WHERE key='daily_cache_version'");
    store.ensureDailyCachesFresh = store.rebuildDailyCaches = () => { throw new Error('report attempted cache maintenance'); };
    const runSql = store.db.run;
    store.db.run = () => { throw new Error('report attempted a write transaction'); };
    try {
      const rows = store.readInputDailySummary('2025-12-31', '2026-01-02');
      assert.equal(rows.length, 1); assert.equal(rows[0].keyPresses, 7); assert.equal(rows[0].leftClicks, 2);
      assert.deepEqual(rows[0].keyCounts, { 30: 7 });
      assert.equal(store.db.all('SELECT COUNT(*) AS count FROM input_daily_cache')[0].count, 0);
      assert.equal(store.db.native.inTransaction, false);
    } finally { store.db.run = runSql; }
  });

  run('source input summaries retain existing nonnegative counter normalization', store => {
    store.writeState({ inputActivityTimeline: [{ id: 'legacy-counts', classificationKey: 'app',
      bucketStartAt: new Date(origin).toISOString(), bucketEndAt: new Date(origin + 1000).toISOString(),
      keyPresses: '7e1', leftClicks: 2.9, rightClicks: -2, mouseMovePixels: 1e30 }] });
    const [row] = store.readInputDailySummary('2025-12-31', '2026-01-02');
    assert.equal(row.keyPresses, 70); assert.equal(row.leftClicks, 2); assert.equal(row.rightClicks, 0);
    assert.equal(row.mouseMovePixels, 1e30);
  });

  run('monitoring cache publication rejects an older snapshot when another connection writes after computation', store => {
    store.writeState({ sessions: [session('original')] });
    assert.equal(store.readMonitoringAggregateRows()[0].focusTime, 10);
    const previousRevision = store.readMeta('monitoring_summary_cache_cached_revision');
    const other = createSqliteStateStore(store.dataDirPath, ['preferences', 'sessions', 'processTimeline', 'inputActivityTimeline']);
    const compute = store.computeMonitoringAggregateRows.bind(store);
    store.computeMonitoringAggregateRows = (...args) => {
      const rows = compute(...args);
      // WAL permits this commit while the reporting connection holds a read
      // snapshot. A BEGIN IMMEDIATE before calculation would block this write.
      other.writeState({ sessions: [session('concurrent', 20, 30)] });
      return rows;
    };
    try {
      const result = store.rebuildMonitoringSummaryCache(0);
      assert.equal(result.skipped, true);
      assert.equal(store.readMeta('monitoring_summary_cache_cached_revision'), previousRevision);
      assert.notEqual(store.readMeta('monitoring_summary_cache_source_revision'), previousRevision);
      assert.equal(store.readMonitoringSummaryCacheRowsIfHealthy(0), null);
      store.computeMonitoringAggregateRows = compute;
      assert.equal(store.readMonitoringAggregateRows()[0].focusTime, 20);
      assert.equal(store.getMonitoringSummaryCacheStatus(0).ok, true);
    } finally {
      store.computeMonitoringAggregateRows = compute;
      other.close();
    }
  });

  run('zero, missing and invalid duration inputs follow the same effective-duration rules', store => {
    const missing = session('missing', 20, 30); delete missing.durationSeconds;
    store.writeState({ sessions: [session('zero', 0, 10, { durationSeconds: 0 }), missing,
      session('negative', 40, 50, { durationSeconds: -2 })] });
    assert.equal(store.readMonitoringAggregateRows()[0].focusTime, 20);
    assert.equal(store.readFocusTotalsInRange(origin, origin + 100000)[0].seconds, 20);
    assert.equal(store.readFocusDailySummary('2025-12-31', '2026-01-02').reduce((total, row) => total + row.seconds, 0), 20);
  });

  run('a real focus on another object interrupts a short gap while unknown gaps keep their continuous span', store => {
    store.writeState({ sessions: [session('first', 0, 10), session('other', 11, 12, { classificationKey: 'other' }), session('last', 13, 20)] });
    let row = store.readMonitoringAggregateRows(10).find(item => item.classificationKey === 'app:test');
    assert.equal(row.focusTime, 17); assert.equal(row.longestContinuousFocus, 10);
    store.deleteActivityByClassificationKeys(['other']);
    row = store.readMonitoringAggregateRows(10).find(item => item.classificationKey === 'app:test');
    assert.equal(row.focusTime, 17); assert.equal(row.longestContinuousFocus, 20);
  });

  run('continuity markers preserve interruptions by identified objects below the recording threshold', store => {
    store.writeState({ sessions: [session('first', 0, 10, { continuityId: 'a-before-b' }),
      session('last', 13, 20, { continuityId: 'a-after-b' })] });
    const [row] = store.readMonitoringAggregateRows(10);
    assert.equal(row.focusTime, 17); assert.equal(row.longestContinuousFocus, 10);
  });

  run('the streaming focus iterator releases its statement when a consumer stops early', store => {
    store.writeState({ sessions: [session('first'), session('second', 20, 30)] });
    const iterator = store.iterateFocusSessionsInRange(origin, origin + 100000);
    assert.equal(iterator.next().value.id, 'first');
    iterator.return();
    store.writeState({ sessions: [session('third', 40, 50)] });
    assert.equal(store.readFocusTotalsInRange(origin, origin + 100000)[0].seconds, 30);
  });

  run('nested overlapping intervals are counted only once', store => {
    const sessions = [session('outer', 0, 10), session('inner-a', 2, 3), session('inner-b', 4, 5)];
    store.writeState({ sessions, processTimeline: sessions });
    const [row] = store.readMonitoringAggregateRows(0, { useCache: false });
    assert.equal(row.focusTime, 10);
    assert.equal(row.totalVisible, 10);
    assert.equal(row.longestContinuousFocus, 10);
  });

  run('summary cache invalidates when an existing interval changes without changing the maximum end', store => {
    store.writeState({ sessions: [session('same')] });
    assert.equal(store.readMonitoringAggregateRows()[0].focusTime, 10);
    store.writeState({ sessions: [session('same', 2, 10, { displayName: 'Renamed' })] });
    const [row] = store.readMonitoringAggregateRows();
    assert.equal(row.focusTime, 8);
    assert.equal(row.displayName, 'Renamed');
  });

  run('healthy summary polling does not rescan the complete source tables', store => {
    store.writeState({ sessions: [session('cached')] });
    store.readMonitoringAggregateRows();
    store.countRows = store.maxNumber = () => { throw new Error('unexpected full-table scan'); };
    assert.equal(store.readMonitoringAggregateRows()[0].focusTime, 10);
  });

  run('identical activity persistence does not rewrite activity or daily cache rows', store => {
    const sessions = [session('same')];
    store.writeFocusSessions(sessions);
    const before = store.db.all('SELECT total_changes() AS count')[0].count;
    store.writeFocusSessions(sessions);
    const after = store.db.all('SELECT total_changes() AS count')[0].count;
    assert.equal(after, before);
  });

  run('daily cache health detects replacement of a source with the same row count', store => {
    store.writeState({ sessions: [session('source')] });
    store.db.run("UPDATE focus_daily_cache SET source_id = 'orphan'");
    assert.equal(store.isDailyCacheFresh(), false);
    assert.equal(store.getStatus().cacheHealth.focus.ok, false);
    assert.equal(store.getStatus().cacheHealth.focus.missingSourceCount, 1);
    assert.equal(store.getStatus().cacheHealth.focus.staleSourceCount, 1);
    store.ensureDailyCachesFresh();
    assert.equal(store.db.all('SELECT source_id FROM focus_daily_cache')[0].source_id, 'source');
  });

  run('invalid input buckets do not create perpetually stale daily caches', store => {
    const at = new Date(origin).toISOString();
    store.writeState({ inputActivityTimeline: [{ id: 'zero', bucketStartAt: at, bucketEndAt: at, keyPresses: 5 }] });
    store.ensureDailyCachesFresh();
    assert.equal(store.db.all('SELECT COUNT(*) AS count FROM input_daily_cache')[0].count, 0);
    assert.equal(store.isDailyCacheFresh(), true);
    assert.equal(store.getStatus().cacheHealth.input.ok, true);
  });

  run('healthy daily cache reads reuse validation without complete table scans', store => {
    store.writeState({ sessions: [session('healthy')] });
    store.ensureDailyCachesFresh();
    store.isDailyCacheFresh = () => { throw new Error('unexpected full-table daily health scan'); };
    assert.equal(store.readFocusDailyCache('2026-01-01', '2026-01-02').length, 1);
    assert.equal(store.readInputDailyCache('2026-01-01', '2026-01-02').length, 0);
  });

  run('daily cache validation detects writes made by another SQLite connection', store => {
    store.writeState({ sessions: [session('external')] });
    store.ensureDailyCachesFresh();
    const Database = require('better-sqlite3');
    const external = new Database(store.dbPath);
    try {
      external.exec('DELETE FROM focus_daily_cache');
    } finally {
      external.close();
    }
    assert.equal(store.ensureDailyCachesFresh().rebuilt, true);
    assert.equal(store.db.all('SELECT source_id FROM focus_daily_cache')[0].source_id, 'external');
  });

  run('summary validation detects an existing source changed by another connection', store => {
    store.writeState({ sessions: [session('external')] });
    assert.equal(store.readMonitoringAggregateRows()[0].focusTime, 10);
    const Database = require('better-sqlite3');
    const external = new Database(store.dbPath);
    try {
      external.prepare('UPDATE focus_sessions SET start_at_ms = ?').run(origin + 2000);
    } finally {
      external.close();
    }
    assert.equal(store.readMonitoringAggregateRows()[0].focusTime, 8);
  });

  run('replacement persistence removes superseded source IDs and their caches atomically', store => {
    store.writeState({ sessions: [session('old')], processTimeline: [session('old-presence')] });
    store.readMonitoringAggregateRows();
    store.writeState({ sessions: [session('replacement', 2, 8)] }, { replaceActivityTables: true });
    assert.deepEqual(store.readFocusSessionsInRange(origin, origin + 20000).map(item => item.id), ['replacement']);
    assert.equal(store.countRows('process_timeline'), 0);
    assert.deepEqual(store.db.all('SELECT source_id FROM focus_daily_cache').map(row => row.source_id), ['replacement']);
    assert.equal(store.readMonitoringAggregateRows()[0].focusTime, 6);
  });

  run('replacement persistence rolls back sections, source history, clipboard history, and image retention on failure', store => {
    const snapshot = { id: 'retained', kind: 'image', capturedAt: new Date(origin).toISOString(), image: { dataUrl: 'data:image/png;base64,aGVsbG8=' } };
    store.writeState({ preferences: { marker: 'old' }, sessions: [session('old')] });
    store.saveClipboardSnapshot(snapshot, 'retained');
    const imagePath = store.getClipboardHistoryItem('retained', { hydrateImages: false }).image.filePath;
    const runSql = store.db.run.bind(store.db);
    store.db.run = (sql, params) => {
      if (sql === 'COMMIT') throw new Error('simulated replacement commit failure');
      return runSql(sql, params);
    };
    try {
      assert.throws(() => store.writeState({ preferences: { marker: 'new' }, sessions: [session('new')] }, {
        replaceActivityTables: true, clearClipboardHistory: true,
      }), /replacement commit failure/);
    } finally {
      store.db.run = runSql;
    }
    assert.equal(store.readState().preferences.marker, 'old');
    assert.deepEqual(store.readFocusSessionsInRange(origin, origin + 20000).map(item => item.id), ['old']);
    assert.ok(store.getClipboardHistoryItem('retained'));
    assert.ok(fs.existsSync(imagePath));
  });

  run('schema patches surface failures other than an already-existing column', store => {
    const runSql = store.db.run;
    store.db.run = () => { throw new Error('database or disk is full'); };
    try {
      assert.throws(() => store.tryRunSchemaPatch('ALTER TABLE clipboard_history ADD COLUMN missing TEXT'), /disk is full/);
    } finally {
      store.db.run = runSql;
    }
  });

  run('clipboard image filenames cannot escape the data directory', (store, dataDir) => {
    const saved = store.persistClipboardImageFile({ id: '../escaped', kind: 'image', image: { dataUrl: 'data:image/png;base64,aGVsbG8=' } });
    assert.equal(path.dirname(saved.image.filePath), store.getClipboardImageDir());
    assert.equal(fs.existsSync(path.join(dataDir, 'escaped.png')), false);
  });

  run('clipboard image references continue to work after moving the data directory', (store, dataDir) => {
    const image = { dataUrl: 'data:image/png;base64,aGVsbG8=', type: 'png' };
    store.saveClipboardSnapshot({ id: 'image', kind: 'image', capturedAt: new Date().toISOString(), image }, 'image');
    const [stored] = store.getClipboardHistory();
    const fileName = path.basename(stored.image.filePath);
    stored.image.filePath = path.join(dataDir, 'old-location', 'clipboard-images', fileName);
    const hydrated = store.hydrateClipboardImage(stored);
    assert.equal(hydrated.image.dataUrl, image.dataUrl);
  });

  run('clipboard retention does not delete committed images when a later transaction rolls back', store => {
    const image = { dataUrl: 'data:image/png;base64,aGVsbG8=', type: 'png' };
    store.saveClipboardSnapshot({ id: 'retained', kind: 'image', capturedAt: new Date(origin).toISOString(), image }, 'retained', 1);
    const oldPath = store.getClipboardHistoryItem('retained', { hydrateImages: false }).image.filePath;
    const runSql = store.db.run.bind(store.db);
    store.db.run = (sql, params) => {
      if (sql === 'COMMIT') throw new Error('simulated commit failure');
      return runSql(sql, params);
    };
    try {
      assert.throws(() => store.saveClipboardSnapshot({ id: 'new', kind: 'text', capturedAt: new Date(origin + 1).toISOString(), text: 'new' }, 'new', 1), /commit failure/);
    } finally {
      store.db.run = runSql;
    }
    assert.ok(store.getClipboardHistoryItem('retained'));
    assert.ok(fs.existsSync(oldPath));
  });

  run('analytics focus query preserves histories larger than the generic activity limit', store => {
    store.db.run(`
      WITH RECURSIVE ids(value) AS (SELECT 1 UNION ALL SELECT value + 1 FROM ids WHERE value < 120001)
      INSERT INTO focus_sessions
      SELECT 'history-' || value, 'app:test', 'Test', 'AppWindow', 'test.exe', '', '',
        ${origin}, ${origin + 1000}, 1, json_object('id', 'history-' || value)
      FROM ids
    `);
    assert.equal(store.readFocusSessionsInRange(origin, origin + 2000).length, 120001);
  });

  // Exercise a DST fall-back day in a separate process: a fixed 24h increment
  // gets stuck at 23:00 and must be bounded by the parent's timeout.
  run('local-day splitting progresses across DST fall-back and preserves duration', store => {
    const { spawnSync } = require('node:child_process');
    const workerPath = path.join(store.dataDirPath, 'dst-result.json');
    const code = `
      const fs = require('node:fs');
      const { createSqliteStateStore } = require(${JSON.stringify(path.join(__dirname, 'sqlite-state-store.cjs'))});
      const store = createSqliteStateStore(${JSON.stringify(store.dataDirPath)}, ['sessions']);
      const startAt = new Date(2026, 10, 1).toISOString();
      const endAt = new Date(2026, 10, 2).toISOString();
      const durationSeconds = (Date.parse(endAt) - Date.parse(startAt)) / 1000;
      store.writeState({ sessions: [{ id: 'dst', startAt, endAt, durationSeconds }] });
      const rows = store.readFocusDailyCache('2026-11-01', '2026-11-01');
      const firstBucket = new Date(2026,10,1,23,30).getTime();
      const nextBucket = new Date(2026,10,2,0,30).getTime();
      store.writeState({ inputActivityTimeline: [
        { id:'fall-back-day', classificationKey:'app', bucketStartAt:new Date(firstBucket).toISOString(), bucketEndAt:new Date(firstBucket+1000).toISOString(), keyPresses:3 },
        { id:'next-day', classificationKey:'app', bucketStartAt:new Date(nextBucket).toISOString(), bucketEndAt:new Date(nextBucket+1000).toISOString(), keyPresses:5 },
      ] });
      const inputRows = store.readInputDailySummary('2026-11-01','2026-11-01');
      fs.writeFileSync(${JSON.stringify(workerPath)}, JSON.stringify({ rows, durationSeconds, inputRows }));
      store.close();
    `;
    const result = spawnSync(process.execPath, ['-e', code], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', TZ: 'America/New_York' },
      timeout: 5000,
    });
    assert.equal(result.status, 0, result.error?.message || String(result.stderr));
    const { rows, durationSeconds, inputRows } = JSON.parse(fs.readFileSync(workerPath, 'utf8'));
    assert.equal(rows.length, 1);
    assert.equal(rows[0].seconds, durationSeconds);
    assert.equal(durationSeconds, 25 * 60 * 60);
    assert.equal(inputRows.length, 1);
    assert.equal(inputRows[0].dateKey, '2026-11-01');
    assert.equal(inputRows[0].keyPresses, 3);
  });

  fs.writeFileSync(process.argv[2], JSON.stringify(reports));
}
