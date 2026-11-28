const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const Database = require('better-sqlite3');

const SQLITE_FILE_NAME = 'kewu-toolbox.sqlite';
const SCHEMA_VERSION = 3;
const TABLE_SECTION_KEYS = new Set(['sessions', 'processTimeline', 'inputActivityTimeline']);
const COLLECTION_TABLES = {
  todos: 'todo_items', archives: 'todo_archives',
  stopwatchRecords: 'stopwatch_records', countdownTasks: 'countdown_tasks',
};
const DEFAULT_CLIPBOARD_HISTORY_LIMIT = 300;
const DEFAULT_ACTIVITY_QUERY_LIMIT = 120000;
const DAILY_CACHE_VERSION = '3';
const MONITORING_CACHE_VERSION = '3';
let todoScheduleUtilities;

async function initializeSqliteEngine() {
  return true;
}

function ensureDir(dirPath) {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
  }
}

function safeJsonParse(value, fallback = null) {
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function toTimeMs(value) {
  const time = typeof value === 'string' ? new Date(value).getTime() : Number(value);
  return Number.isFinite(time) ? time : 0;
}

function toNumber(value, fallback = 0) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function toStringValue(value) {
  return typeof value === 'string' ? value : '';
}

function toJsonPayload(value) {
  return JSON.stringify(value ?? null);
}

function effectiveDuration(value, startMs, endMs) {
  const span = Math.max(0, (endMs - startMs) / 1000);
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.min(span, parsed) : span;
}

function normalizeLimit(value, fallback = DEFAULT_CLIPBOARD_HISTORY_LIMIT) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    return fallback;
  }
  return Math.max(1, Math.min(5000, Math.floor(parsed)));
}

function normalizeActivityLimit(value, fallback = DEFAULT_ACTIVITY_QUERY_LIMIT) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    return fallback;
  }
  return Math.max(1, Math.min(500000, Math.floor(parsed)));
}

function toLocalDateKey(value) {
  const time = toTimeMs(value);
  if (time <= 0) {
    return '';
  }
  const date = new Date(time);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function startOfLocalDateMs(dateKey) {
  const parsed = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateKey || ''));
  if (!parsed) {
    return 0;
  }
  return new Date(Number(parsed[1]), Number(parsed[2]) - 1, Number(parsed[3])).getTime();
}

function nextLocalDateMs(timeMs) {
  const date = new Date(timeMs);
  date.setDate(date.getDate() + 1);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

function splitDurationByLocalDay(startMs, endMs, totalSeconds) {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
    return [];
  }
  const totalMs = Math.max(1, endMs - startMs);
  const parsedSeconds = Number(totalSeconds);
  const normalizedTotalSeconds = Number.isFinite(parsedSeconds)
    ? Math.min(totalMs / 1000, Math.max(0, parsedSeconds)) : totalMs / 1000;
  const output = [];
  let cursorMs = startMs;
  while (cursorMs < endMs) {
    const dateKey = toLocalDateKey(cursorMs);
    const dayStartMs = startOfLocalDateMs(dateKey);
    const nextDayMs = nextLocalDateMs(dayStartMs);
    const sliceEndMs = Math.min(endMs, nextDayMs);
    output.push({
      dateKey,
      seconds: normalizedTotalSeconds * ((sliceEndMs - cursorMs) / totalMs),
    });
    cursorMs = sliceEndMs;
  }
  return output.filter(item => item.dateKey && item.seconds > 0);
}

function pickInteger(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.max(0, Math.floor(parsed)) : 0;
}

function normalizeBindParams(params) {
  if (params === undefined) {
    return [];
  }
  if (Array.isArray(params)) {
    return params;
  }
  return [params];
}

class NativeStatementAdapter {
  constructor(statement, onRun) {
    this.statement = statement;
    this.onRun = onRun;
    this.boundParams = [];
    this.iterator = null;
    this.current = null;
  }

  bind(params) {
    this.closeIterator();
    this.boundParams = normalizeBindParams(params);
    this.current = null;
  }

  closeIterator() {
    if (this.iterator && typeof this.iterator.return === 'function') {
      try {
        this.iterator.return();
      } catch {
        // Ignore iterator cleanup failures.
      }
    }
    this.iterator = null;
  }

  step() {
    if (!this.iterator) {
      this.iterator = this.statement.raw().iterate(...this.boundParams)[Symbol.iterator]();
    }
    const next = this.iterator.next();
    if (next.done) {
      this.current = null;
      this.closeIterator();
      return false;
    }
    this.current = next.value;
    return true;
  }

  get() {
    return this.current || [];
  }

  run(params) {
    const info = this.statement.run(...normalizeBindParams(params));
    this.onRun(Number(info?.changes || 0));
    return info;
  }

  free() {
    this.closeIterator();
    this.current = null;
  }
}

class NativeDatabaseAdapter {
  constructor(dbPath) {
    this.native = new Database(dbPath);
    this.lastChanges = 0;
    this.native.pragma('journal_mode = WAL');
    this.native.pragma('synchronous = NORMAL');
    this.native.pragma('busy_timeout = 5000');
    this.native.function('kewu_lower', { deterministic: true }, value => String(value ?? '').toLowerCase());
    // A growing prefix window keeps only the two distinct objects with the
    // latest ends. This answers "did another real focus intersect this gap?"
    // in linear time, without one correlated history scan per interval.
    this.native.aggregate('kewu_focus_prefix_ends', {
      start: () => ({ first: ['', Number.MIN_SAFE_INTEGER], second: ['', Number.MIN_SAFE_INTEGER] }),
      step: (state, key, end) => {
        if (state.first[0] === key) state.first[1] = Math.max(state.first[1], end);
        else if (end > state.first[1]) { state.second = state.first; state.first = [key, end]; }
        else if (state.second[0] === key || end > state.second[1]) {
          state.second = [key, Math.max(state.second[0] === key ? state.second[1] : Number.MIN_SAFE_INTEGER, end)];
        }
        return state;
      },
      // The only supported frame is UNBOUNDED PRECEDING; no row leaves it.
      inverse: state => state,
      result: state => JSON.stringify([state.first, state.second]),
    });
  }

  run(sql, params) {
    if (params !== undefined) {
      const info = this.native.prepare(sql).run(...normalizeBindParams(params));
      this.lastChanges = Number(info?.changes || 0);
      return info;
    }
    this.native.exec(sql);
    this.lastChanges = 0;
    return undefined;
  }

  exec(sql) {
    const statement = this.native.prepare(sql);
    const columns = statement.columns().map(column => column.name);
    const values = statement.raw().all();
    return values.length > 0 ? [{ columns, values }] : [];
  }

  all(sql, params) {
    return this.native.prepare(sql).all(...normalizeBindParams(params));
  }

  prepare(sql) {
    return new NativeStatementAdapter(this.native.prepare(sql), changes => {
      this.lastChanges = changes;
    });
  }

  getRowsModified() {
    return this.lastChanges;
  }

  getDataVersion() {
    return this.native.pragma('data_version', { simple: true });
  }

  checkpoint() {
    try {
      this.native.pragma('wal_checkpoint(PASSIVE)');
    } catch {
      // Checkpoint is a best-effort optimization.
    }
  }

  close() {
    this.checkpoint();
    this.native.close();
  }
}

class SqliteStateStore {
  constructor(dataDirPath, sectionKeys) {
    this.dataDirPath = dataDirPath;
    this.sectionKeys = sectionKeys;
    this.dbPath = path.join(dataDirPath, SQLITE_FILE_NAME);
    this.db = null;
    this.dailyCacheValidatedVersion = null;
    this.monitoringSummaryDataVersion = null;
    this.collectionWriteStatements = new Map();
  }

  open() {
    ensureDir(this.dataDirPath);
    this.db = new NativeDatabaseAdapter(this.dbPath);
    this.dailyCacheValidatedVersion = null;
    this.monitoringSummaryDataVersion = null;
    this.collectionWriteStatements.clear();
    try {
      this.applySchema();
      this.flush();
    } catch (error) {
      this.db.close();
      this.db = null;
      throw error;
    }
  }

  close() {
    if (!this.db) {
      return;
    }
    this.collectionWriteStatements.clear();
    this.flush();
    this.db.close();
    this.db = null;
  }

  hasDatabaseFile() {
    return fs.existsSync(this.dbPath);
  }

  applySchema() {
    this.db.run(`
      PRAGMA foreign_keys = OFF;

      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS state_sections (
        section_key TEXT PRIMARY KEY,
        payload_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS focus_sessions (
        id TEXT PRIMARY KEY,
        classification_key TEXT NOT NULL,
        display_name TEXT NOT NULL,
        object_type TEXT NOT NULL,
        process_name TEXT NOT NULL,
        domain TEXT,
        category_at_that_time TEXT,
        start_at_ms INTEGER NOT NULL,
        end_at_ms INTEGER NOT NULL,
        duration_seconds REAL NOT NULL,
        payload_json TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_focus_sessions_time
        ON focus_sessions(start_at_ms, end_at_ms);
      CREATE INDEX IF NOT EXISTS idx_focus_sessions_key_time
        ON focus_sessions(classification_key, start_at_ms, end_at_ms);

      CREATE TABLE IF NOT EXISTS process_timeline (
        id TEXT PRIMARY KEY,
        classification_key TEXT NOT NULL,
        display_name TEXT NOT NULL,
        object_type TEXT NOT NULL,
        process_name TEXT NOT NULL,
        domain TEXT,
        category_at_that_time TEXT,
        start_at_ms INTEGER NOT NULL,
        end_at_ms INTEGER NOT NULL,
        duration_seconds REAL NOT NULL,
        is_open INTEGER NOT NULL,
        payload_json TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_process_timeline_time
        ON process_timeline(start_at_ms, end_at_ms);
      CREATE INDEX IF NOT EXISTS idx_process_timeline_key_time
        ON process_timeline(classification_key, start_at_ms, end_at_ms);

      CREATE TABLE IF NOT EXISTS input_activity_timeline (
        id TEXT PRIMARY KEY,
        classification_key TEXT NOT NULL,
        display_name TEXT NOT NULL,
        object_type TEXT NOT NULL,
        process_name TEXT NOT NULL,
        domain TEXT,
        bucket_start_ms INTEGER NOT NULL,
        bucket_end_ms INTEGER NOT NULL,
        payload_json TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_input_activity_timeline_time
        ON input_activity_timeline(bucket_start_ms, bucket_end_ms);
      CREATE INDEX IF NOT EXISTS idx_input_activity_timeline_key_time
        ON input_activity_timeline(classification_key, bucket_start_ms, bucket_end_ms);

      CREATE TABLE IF NOT EXISTS focus_daily_cache (
        source_id TEXT NOT NULL,
        date_key TEXT NOT NULL,
        classification_key TEXT NOT NULL,
        display_name TEXT NOT NULL,
        object_type TEXT NOT NULL,
        process_name TEXT NOT NULL,
        category_at_that_time TEXT,
        seconds REAL NOT NULL,
        PRIMARY KEY (source_id, date_key)
      );

      CREATE INDEX IF NOT EXISTS idx_focus_daily_cache_date
        ON focus_daily_cache(date_key, classification_key);
      CREATE INDEX IF NOT EXISTS idx_focus_daily_cache_key_date
        ON focus_daily_cache(classification_key, date_key);

      CREATE TABLE IF NOT EXISTS input_daily_cache (
        source_id TEXT NOT NULL,
        date_key TEXT NOT NULL,
        classification_key TEXT NOT NULL,
        display_name TEXT NOT NULL,
        object_type TEXT NOT NULL,
        process_name TEXT NOT NULL,
        key_presses INTEGER NOT NULL DEFAULT 0,
        left_clicks INTEGER NOT NULL DEFAULT 0,
        right_clicks INTEGER NOT NULL DEFAULT 0,
        middle_clicks INTEGER NOT NULL DEFAULT 0,
        side_back_clicks INTEGER NOT NULL DEFAULT 0,
        side_forward_clicks INTEGER NOT NULL DEFAULT 0,
        scroll_ticks INTEGER NOT NULL DEFAULT 0,
        mouse_move_pixels INTEGER NOT NULL DEFAULT 0,
        key_counts_json TEXT NOT NULL,
        last_at_ms INTEGER NOT NULL,
        PRIMARY KEY (source_id, date_key)
      );

      CREATE INDEX IF NOT EXISTS idx_input_daily_cache_date
        ON input_daily_cache(date_key, classification_key);
      CREATE INDEX IF NOT EXISTS idx_input_daily_cache_key_date
        ON input_daily_cache(classification_key, date_key);

      CREATE TABLE IF NOT EXISTS monitoring_summary_cache (
        classification_key TEXT PRIMARY KEY,
        display_name TEXT NOT NULL,
        object_type TEXT NOT NULL,
        process_name TEXT NOT NULL,
        category_at_that_time TEXT,
        total_visible_seconds REAL NOT NULL DEFAULT 0,
        focus_seconds REAL NOT NULL DEFAULT 0,
        last_focus_ms INTEGER NOT NULL DEFAULT 0,
        longest_continuous_focus_seconds REAL NOT NULL DEFAULT 0,
        merge_gap_ms INTEGER NOT NULL DEFAULT 0,
        updated_at_ms INTEGER NOT NULL DEFAULT 0
      );

      CREATE INDEX IF NOT EXISTS idx_monitoring_summary_cache_sort
        ON monitoring_summary_cache(merge_gap_ms, focus_seconds DESC, last_focus_ms DESC);

      CREATE TABLE IF NOT EXISTS clipboard_history (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        signature TEXT NOT NULL UNIQUE,
        captured_at_ms INTEGER NOT NULL,
        last_seen_at_ms INTEGER NOT NULL,
        seen_count INTEGER NOT NULL DEFAULT 1,
        title TEXT,
        text TEXT,
        image_data_url TEXT,
        image_file_path TEXT,
        image_width INTEGER,
        image_height INTEGER,
        image_type TEXT,
        image_byte_length INTEGER,
        formats_json TEXT NOT NULL,
        details_json TEXT NOT NULL,
        payload_json TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_clipboard_history_captured_at
        ON clipboard_history(captured_at_ms DESC);
      CREATE INDEX IF NOT EXISTS idx_clipboard_history_kind_time
        ON clipboard_history(kind, captured_at_ms DESC);
    `);

    this.tryRunSchemaPatch('ALTER TABLE clipboard_history ADD COLUMN image_file_path TEXT');
    this.migrateCollections();
  }

  migrateCollections() {
    if (this.readMeta('collections_schema_version') === '1') return;
    this.db.run('BEGIN IMMEDIATE TRANSACTION');
    try {
      for (const [section, table] of Object.entries(COLLECTION_TABLES)) {
        this.db.run(`CREATE TABLE IF NOT EXISTS ${table} (
          id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT '',
          created_at_ms INTEGER NOT NULL DEFAULT 0, updated_at_ms INTEGER NOT NULL DEFAULT 0,
          sort_at_ms INTEGER NOT NULL DEFAULT 0, task_id TEXT NOT NULL DEFAULT '',
          task_type TEXT NOT NULL DEFAULT '', is_archived INTEGER NOT NULL DEFAULT 0,
          reminder_enabled INTEGER NOT NULL DEFAULT 0, next_due_ms INTEGER,
          next_due_stamp TEXT NOT NULL DEFAULT '', deadline_ms INTEGER,
          is_running INTEGER NOT NULL DEFAULT 0, completed INTEGER NOT NULL DEFAULT 0,
          payload_json TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_${table}_sort ON ${table}(sort_at_ms DESC, id);
        CREATE INDEX IF NOT EXISTS idx_${table}_task ON ${table}(task_id, sort_at_ms DESC);
        CREATE INDEX IF NOT EXISTS idx_${table}_active ON ${table}(is_archived, task_type, created_at_ms, id);
        CREATE INDEX IF NOT EXISTS idx_${table}_due ON ${table}(reminder_enabled, is_archived, next_due_ms);
        CREATE INDEX IF NOT EXISTS idx_${table}_deadline ON ${table}(is_running, completed, deadline_ms);`);
        const old = this.db.all(`SELECT CASE WHEN json_valid(payload_json) THEN json_type(payload_json)
          ELSE 'invalid' END AS payload_type FROM state_sections WHERE section_key = ?`, [section])[0];
        if (old) {
          if (old.payload_type !== 'array') throw new Error(`Invalid legacy collection: ${section}`);
          // Stage JSON inside SQLite once, then decode bounded batches. Native
          // SQLite forbids writes while a statement iterator is active.
          this.db.run('CREATE TEMP TABLE legacy_collection_rows (position INTEGER PRIMARY KEY, payload_json TEXT NOT NULL)');
          this.db.run(`INSERT INTO legacy_collection_rows SELECT CAST(item.key AS INTEGER),item.value
            FROM state_sections AS section,json_each(section.payload_json) AS item WHERE section.section_key=?`, [section]);
          let position = -1;
          while (true) {
            const rows = this.db.all('SELECT position,payload_json FROM legacy_collection_rows WHERE position>? ORDER BY position LIMIT 1000', [position]);
            if (!rows.length) break;
            for (const row of rows) {
              this.writeCollectionItem(section, safeJsonParse(row.payload_json, null));
              position = row.position;
            }
          }
          this.db.run('DROP TABLE legacy_collection_rows');
          this.db.run('DELETE FROM state_sections WHERE section_key = ?', [section]);
        }
      }
      for (const table of ['focus_sessions', 'process_timeline']) {
        this.db.run(`UPDATE ${table} SET duration_seconds = CASE
          WHEN json_type(payload_json,'$.durationSeconds') IS NULL OR duration_seconds < 0
            THEN MAX(0,(end_at_ms-start_at_ms)/1000.0)
          ELSE MIN(MAX(0,duration_seconds),MAX(0,(end_at_ms-start_at_ms)/1000.0)) END
          WHERE json_type(payload_json,'$.durationSeconds') IS NULL OR duration_seconds < 0
            OR duration_seconds > MAX(0,(end_at_ms-start_at_ms)/1000.0)`);
      }
      // Older releases could represent completed one-off tasks without archive rows.
      let lastLegacyTodoRow = 0;
      while (true) {
        const legacyTodos = this.db.all(`SELECT rowid,payload_json FROM todo_items AS todo NOT INDEXED
          WHERE rowid>? AND is_archived=1 AND NOT EXISTS (SELECT 1 FROM todo_archives AS archive WHERE archive.task_id=todo.id)
          ORDER BY rowid LIMIT 1000`, [lastLegacyTodoRow]);
        if (!legacyTodos.length) break;
        for (const row of legacyTodos) {
          const todo = safeJsonParse(row.payload_json, {});
          this.writeCollectionItem('archives', {
            id: `legacy-archive-${todo.id}`, taskId: todo.id, title: todo.title || '未命名任务',
            completedAt: todo.completedAt || todo.updatedAt || new Date().toISOString(),
            insightSnapshot: todo.currentInsight || '', taskSnapshotJson: JSON.stringify(todo), occurrenceIndex: 1,
          });
          lastLegacyTodoRow = row.rowid;
        }
      }
      this.upsertMeta('schema_version', String(SCHEMA_VERSION));
      this.upsertMeta('collections_schema_version', '1');
      this.db.run('COMMIT');
    } catch (error) {
      this.db.run('ROLLBACK');
      throw error;
    }
  }

  collectionTable(section) {
    const table = Object.hasOwn(COLLECTION_TABLES, section) ? COLLECTION_TABLES[section] : null;
    if (!table) throw new Error(`Unknown collection: ${section}`);
    return table;
  }

  writeCollectionItem(section, item) {
    const table = this.collectionTable(section);
    if (!item || typeof item.id !== 'string' || !item.id.trim()) throw new Error('Collection item requires an id');
    const createdMs = toTimeMs(item.createdAt);
    const sortMs = toTimeMs(section === 'stopwatchRecords' ? item.startedAt : section === 'archives' ? item.completedAt : item.createdAt);
    const running = Boolean(item.isRunning && !item.completed);
    const initialRemaining = Math.max(0, toNumber(item.runInitialRemainingSeconds, toNumber(item.remainingSeconds)));
    const deadline = running && toTimeMs(item.runStartedAt) > 0
      ? toTimeMs(item.runStartedAt) + initialRemaining * 1000 : null;
    let nextDue = null;
    let nextStamp = '';
    if (section === 'todos' && item.reminderEnabled && !item.isArchived) {
      todoScheduleUtilities ||= require('../shared/todo-schedule.mjs');
      const occurrence = todoScheduleUtilities.getNextReminderOccurrence(item, Date.now() - 24 * 60 * 60 * 1000);
      nextDue = occurrence?.scheduledAtMs ?? null;
      nextStamp = occurrence?.stamp || '';
    }
    let statement = this.collectionWriteStatements.get(section);
    if (!statement) {
      statement = this.db.prepare(`INSERT INTO ${table} (id,title,created_at_ms,updated_at_ms,sort_at_ms,task_id,
      task_type,is_archived,reminder_enabled,next_due_ms,next_due_stamp,deadline_ms,is_running,completed,payload_json)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET title=excluded.title, created_at_ms=excluded.created_at_ms,
        updated_at_ms=excluded.updated_at_ms, sort_at_ms=excluded.sort_at_ms, task_id=excluded.task_id,
        task_type=excluded.task_type, is_archived=excluded.is_archived, reminder_enabled=excluded.reminder_enabled,
        next_due_ms=excluded.next_due_ms,next_due_stamp=excluded.next_due_stamp,deadline_ms=excluded.deadline_ms,
        is_running=excluded.is_running,completed=excluded.completed,payload_json=excluded.payload_json
      WHERE ${table}.payload_json != excluded.payload_json`);
      this.collectionWriteStatements.set(section, statement);
    }
    statement.run([
      item.id, toStringValue(item.title || item.name), createdMs, toTimeMs(item.updatedAt), sortMs,
      toStringValue(item.taskId), toStringValue(item.taskType), item.isArchived ? 1 : 0,
      item.reminderEnabled ? 1 : 0, nextDue, nextStamp, deadline, running ? 1 : 0,
      item.completed ? 1 : 0, toJsonPayload(item),
    ]);
    return item;
  }

  upsertCollectionItem(section, item) {
    this.db.run('BEGIN IMMEDIATE TRANSACTION');
    try {
      this.writeCollectionItem(section, item);
      this.db.run('COMMIT');
      return item;
    } catch (error) { this.db.run('ROLLBACK'); throw error; }
  }

  patchCollectionItem(section, id, changes) {
    this.collectionTable(section);
    if (!changes || typeof changes !== 'object' || Array.isArray(changes)) throw new Error('Invalid collection patch');
    this.db.run('BEGIN IMMEDIATE TRANSACTION');
    try {
      const current = this.getCollectionItem(section, id);
      if (!current) throw new Error('collection_item_not_found');
      const next = { ...current, ...changes, id: current.id, updatedAt: new Date().toISOString() };
      if (current.createdAt !== undefined) next.createdAt = current.createdAt;
      if (section === 'todos') {
        const scheduleFields = ['taskType', 'repeatMode', 'weeklyDays', 'monthlyDays', 'customPattern',
          'reminderEnabled', 'scheduledAction', 'reminderYear', 'reminderMonth', 'reminderDay',
          'reminderHour', 'reminderMinute', 'reminderSecond'];
        const scheduleChanged = scheduleFields.some(key => JSON.stringify(current[key]) !== JSON.stringify(next[key]));
        next.lastReminderStamp = scheduleChanged ? undefined : current.lastReminderStamp;
        next.isArchived = current.isArchived;
        next.completedAt = current.completedAt;
      }
      if (section === 'countdownTasks') {
        next.completed = current.completed;
        next.completedAt = current.completedAt;
        if (current.completed) {
          next.isRunning = false;
          next.remainingSeconds = 0;
          next.runStartedAt = undefined;
          next.runInitialRemainingSeconds = undefined;
        }
      }
      if (section === 'archives') {
        next.taskId = current.taskId;
        next.completedAt = current.completedAt;
        next.occurrenceIndex = current.occurrenceIndex;
        if (Object.hasOwn(changes, 'insightSnapshot')) {
          const snapshot = safeJsonParse(current.taskSnapshotJson, null);
          next.taskSnapshotJson = snapshot && typeof snapshot === 'object' && !Array.isArray(snapshot)
            ? JSON.stringify({ ...snapshot, currentInsight: String(next.insightSnapshot) }) : current.taskSnapshotJson;
        }
      }
      this.writeCollectionItem(section, next);
      this.db.run('COMMIT'); return next;
    } catch (error) { this.db.run('ROLLBACK'); throw error; }
  }

  getCollectionItem(section, id) {
    const row = this.db.all(`SELECT payload_json FROM ${this.collectionTable(section)} WHERE id = ?`, [String(id)])[0];
    return row ? safeJsonParse(row.payload_json, null) : null;
  }

  deleteCollectionItem(section, id) {
    this.db.run(`DELETE FROM ${this.collectionTable(section)} WHERE id = ?`, [String(id)]);
    return this.db.getRowsModified();
  }

  queryCollection(section, options = {}) {
    const table = this.collectionTable(section);
    const pageSize = Math.max(1, Math.min(200, Math.floor(toNumber(options.pageSize, 50))));
    const clauses = []; const params = [];
    if (section === 'todos' && options.isArchived !== 'all') {
      clauses.push('is_archived = ?'); params.push(options.isArchived ? 1 : 0);
    }
    if (options.taskType && options.taskType !== 'all') { clauses.push('task_type = ?'); params.push(options.taskType); }
    if (options.taskId) { clauses.push('task_id = ?'); params.push(String(options.taskId)); }
    if (options.search) { clauses.push('instr(kewu_lower(title), kewu_lower(?)) > 0'); params.push(String(options.search)); }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const total = Number(this.db.all(`SELECT COUNT(*) AS count FROM ${table} ${where}`, params)[0].count);
    const pageCount = Math.max(1, Math.ceil(total / pageSize));
    const page = Math.max(1, Math.min(pageCount, Math.floor(toNumber(options.page, 1))));
    const sortColumns = { createdAt: 'created_at_ms', updatedAt: 'updated_at_ms', startedAt: 'sort_at_ms', completedAt: 'sort_at_ms', title: 'title', name: 'title' };
    const defaultSort = section === 'stopwatchRecords' || section === 'archives' ? 'sort_at_ms DESC' : 'rowid ASC';
    const sort = Object.hasOwn(sortColumns, options.sort) ? `${sortColumns[options.sort]} ${options.direction === 'asc' ? 'ASC' : 'DESC'}, id ASC` : defaultSort;
    const items = this.db.all(`SELECT payload_json FROM ${table} ${where} ORDER BY ${sort} LIMIT ? OFFSET ?`,
      [...params, pageSize, (page - 1) * pageSize]).map(row => safeJsonParse(row.payload_json, null)).filter(Boolean);
    return { items, total, page, pageSize, pageCount };
  }

  queryArchiveGroups(options = {}) {
    const search = String(options.search || '');
    const pageSize = Math.max(1, Math.min(200, Math.floor(toNumber(options.pageSize, 50))));
    const groups = `WITH ranked AS (SELECT *, ROW_NUMBER() OVER (PARTITION BY task_id ORDER BY sort_at_ms DESC,id DESC) AS rn,
      COUNT(*) OVER (PARTITION BY task_id) AS occurrence_count FROM todo_archives)
      SELECT ranked.task_id AS taskId, ranked.title AS title, occurrence_count AS count,
        ranked.sort_at_ms AS lastCompletedMs,
        json_extract(ranked.payload_json,'$.completedAt') AS lastCompleted,
        CASE WHEN todo.id IS NOT NULL AND todo.is_archived=0 THEN 1 ELSE 0 END AS isActive,
        CASE WHEN NOT EXISTS(SELECT 1 FROM todo_archives AS other WHERE other.task_id=ranked.task_id AND other.id NOT LIKE 'legacy-archive-%') THEN 1 ELSE 0 END AS isLegacyOnly
      FROM ranked LEFT JOIN todo_items AS todo ON todo.id=ranked.task_id
      WHERE rn=1 AND instr(kewu_lower(ranked.title),kewu_lower(?))>0`;
    const total = Number(this.db.all(`SELECT COUNT(*) AS count FROM (${groups})`, [search])[0].count);
    const pageCount = Math.max(1, Math.ceil(total / pageSize));
    const page = Math.max(1, Math.min(pageCount, Math.floor(toNumber(options.page, 1))));
    const items = this.db.all(`SELECT * FROM (${groups}) ORDER BY lastCompletedMs DESC, taskId ASC LIMIT ? OFFSET ?`,
      [search, pageSize, (page - 1) * pageSize]).map(row => {
      const { lastCompletedMs, ...item } = row;
      return { ...item, isActive: Boolean(row.isActive), isLegacyOnly: Boolean(row.isLegacyOnly) };
    });
    return { items, total, page, pageSize, pageCount };
  }

  completeTodo(id, nowIso = new Date().toISOString()) {
    this.db.run('BEGIN IMMEDIATE TRANSACTION');
    try {
      const todo = this.getCollectionItem('todos', id);
      if (!todo || todo.isArchived) { this.db.run('COMMIT'); return { todo, archive: null }; }
      const occurrenceIndex = Number(this.db.all('SELECT COALESCE(MAX(CAST(json_extract(payload_json,\'$.occurrenceIndex\') AS INTEGER)),0)+1 AS value FROM todo_archives WHERE task_id=?', [String(id)])[0].value);
      const archive = { id: `archive-${require('node:crypto').randomUUID()}`, taskId: todo.id, title: todo.title,
        completedAt: nowIso, insightSnapshot: todo.currentInsight || '', taskSnapshotJson: JSON.stringify(todo), occurrenceIndex };
      const next = { ...todo, updatedAt: nowIso,
        ...(todo.taskType === '一次性' ? { isArchived: true, completedAt: nowIso } : { currentInsight: '' }) };
      this.writeCollectionItem('todos', next); this.writeCollectionItem('archives', archive);
      this.db.run('COMMIT');
      return { todo: next, archive };
    } catch (error) { this.db.run('ROLLBACK'); throw error; }
  }

  updateArchiveInsight(id, insight) {
    const record = this.getCollectionItem('archives', id);
    if (!record) return null;
    const snapshot = safeJsonParse(record.taskSnapshotJson, null);
    return this.upsertCollectionItem('archives', { ...record, insightSnapshot: String(insight),
      taskSnapshotJson: snapshot && typeof snapshot === 'object' && !Array.isArray(snapshot)
        ? JSON.stringify({ ...snapshot, currentInsight: String(insight) }) : record.taskSnapshotJson });
  }

  deleteArchiveGroup(taskId) {
    this.db.run('BEGIN IMMEDIATE TRANSACTION');
    try {
      this.db.run('DELETE FROM todo_archives WHERE task_id=?', [String(taskId)]);
      const removed = this.db.getRowsModified();
      this.db.run('DELETE FROM todo_items WHERE id=? AND is_archived=1', [String(taskId)]);
      this.db.run('COMMIT'); return removed;
    } catch (error) { this.db.run('ROLLBACK'); throw error; }
  }

  readScheduledTodos() {
    return this.db.all('SELECT payload_json FROM todo_items WHERE reminder_enabled=1 AND is_archived=0')
      .map(row => safeJsonParse(row.payload_json, null)).filter(Boolean);
  }

  queryScheduledTodos(nowMs, limit = 200) {
    return this.db.all(`SELECT payload_json,next_due_ms,next_due_stamp FROM todo_items
      WHERE reminder_enabled=1 AND is_archived=0 AND next_due_ms <= ? ORDER BY next_due_ms,id LIMIT ?`,
    [toNumber(nowMs, Date.now()), Math.max(1, Math.min(1000, Math.floor(toNumber(limit, 200))))])
      .map(row => ({ ...safeJsonParse(row.payload_json, {}), nextReminderAtMs: row.next_due_ms, nextReminderStamp: row.next_due_stamp }));
  }

  setTodoNextDue(id, nextDueMs, stamp = '') {
    this.db.run('UPDATE todo_items SET next_due_ms=?,next_due_stamp=? WHERE id=?', [Number.isFinite(nextDueMs) ? nextDueMs : null, String(stamp), String(id)]);
  }

  consumeScheduledTodos(updates, nowMs = Date.now()) {
    this.db.run('BEGIN IMMEDIATE TRANSACTION');
    try {
      const consumed = [];
      for (const update of Array.isArray(updates) ? updates : []) {
        const todo = this.getCollectionItem('todos', update.id);
        if (!todo) continue;
        if (update.stamp && todo.lastReminderStamp !== update.stamp) {
          const next = { ...todo, lastReminderStamp: String(update.stamp), updatedAt: new Date(nowMs).toISOString() };
          this.writeCollectionItem('todos', next);
          consumed.push(next);
        }
        this.setTodoNextDue(update.id, update.nextDueMs, update.nextStamp);
      }
      this.db.run('COMMIT'); return consumed;
    } catch (error) { this.db.run('ROLLBACK'); throw error; }
  }

  readRunningCountdownTasks() {
    return this.db.all('SELECT payload_json FROM countdown_tasks WHERE is_running=1 AND completed=0')
      .map(row => safeJsonParse(row.payload_json, null)).filter(Boolean);
  }

  queryDueCountdowns(nowMs, limit = 200) {
    return this.db.all(`SELECT payload_json FROM countdown_tasks WHERE is_running=1 AND completed=0 AND deadline_ms<=?
      ORDER BY deadline_ms,id LIMIT ?`, [toNumber(nowMs, Date.now()), Math.max(1, Math.min(1000, Math.floor(toNumber(limit, 200))))])
      .map(row => safeJsonParse(row.payload_json, null)).filter(Boolean);
  }

  completeDueCountdowns(nowMs = Date.now(), behavior = 'keep', limit = 200) {
    this.db.run('BEGIN IMMEDIATE TRANSACTION');
    try {
      const items = this.queryDueCountdowns(nowMs, limit);
      const completedAt = new Date(nowMs).toISOString();
      for (const item of items) {
        if (behavior === 'delete') this.db.run('DELETE FROM countdown_tasks WHERE id=?', [item.id]);
        else this.writeCollectionItem('countdownTasks', { ...item, isRunning: false, completed: true, remainingSeconds: 0,
          runStartedAt: undefined, runInitialRemainingSeconds: undefined, completedAt, updatedAt: completedAt });
      }
      this.db.run('COMMIT'); return items;
    } catch (error) { this.db.run('ROLLBACK'); throw error; }
  }

  tryRunSchemaPatch(sql) {
    try {
      this.db.run(sql);
    } catch (error) {
      // SQLite does not support IF NOT EXISTS for ADD COLUMN on older runtimes.
      // Other errors (e.g. a full disk) must not mark a failed migration valid.
      if (!/duplicate column name/i.test(String(error?.message || error))) {
        throw error;
      }
    }
  }

  upsertMeta(key, value) {
    this.db.run(
      `INSERT INTO meta (key, value)
       VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      [key, value],
    );
  }

  readMeta(key, fallback = '') {
    const row = this.db.all('SELECT value FROM meta WHERE key = ? LIMIT 1', [key])[0];
    return typeof row?.value === 'string' ? row.value : fallback;
  }

  countRows(tableName) {
    const result = this.db.exec(`SELECT COUNT(*) AS count FROM ${tableName}`);
    return Number(result[0]?.values?.[0]?.[0] || 0);
  }

  countDistinctRows(tableName, columnName) {
    const result = this.db.exec(`SELECT COUNT(DISTINCT ${columnName}) AS count FROM ${tableName}`);
    return Number(result[0]?.values?.[0]?.[0] || 0);
  }

  maxNumber(tableName, columnName) {
    const result = this.db.exec(`SELECT COALESCE(MAX(${columnName}), 0) AS value FROM ${tableName}`);
    return Number(result[0]?.values?.[0]?.[0] || 0);
  }

  readState() {
    return this.readStateWithOptions({ includeActivityTables: false });
  }

  readStateWithOptions(options = {}) {
    const state = {};
    let hasState = false;

    const sectionRows = this.db.exec('SELECT section_key, payload_json FROM state_sections');
    if (sectionRows[0]) {
      const columns = sectionRows[0].columns;
      const keyIndex = columns.indexOf('section_key');
      const payloadIndex = columns.indexOf('payload_json');
      for (const row of sectionRows[0].values) {
        const sectionKey = row[keyIndex];
        if (typeof sectionKey === 'string' && !COLLECTION_TABLES[sectionKey]) {
          state[sectionKey] = safeJsonParse(row[payloadIndex], undefined);
          hasState = true;
        }
      }
    }

    for (const [section, table] of Object.entries(COLLECTION_TABLES)) {
      state[section] = options.includeCollections
        ? this.db.all(`SELECT payload_json FROM ${table} ORDER BY rowid ASC`).map(row => safeJsonParse(row.payload_json, null)).filter(Boolean)
        : [];
    }

    if (options.includeActivityTables) {
      state.sessions = this.readPayloadRows('focus_sessions', 'start_at_ms');
      state.processTimeline = this.readPayloadRows('process_timeline', 'start_at_ms');
      state.inputActivityTimeline = this.readPayloadRows('input_activity_timeline', 'bucket_start_ms');
    } else {
      state.sessions = [];
      state.processTimeline = [];
      state.inputActivityTimeline = [];
    }
    hasState =
      hasState ||
      state.sessions.length > 0 ||
      state.processTimeline.length > 0 ||
      state.inputActivityTimeline.length > 0 ||
      this.db.all('SELECT 1 FROM todo_items UNION ALL SELECT 1 FROM todo_archives UNION ALL SELECT 1 FROM stopwatch_records UNION ALL SELECT 1 FROM countdown_tasks LIMIT 1').length > 0;

    return hasState ? state : null;
  }

  readPayloadRows(tableName, orderColumn) {
    const result = this.db.exec(`SELECT payload_json FROM ${tableName} ORDER BY ${orderColumn} ASC`);
    if (!result[0]) {
      return [];
    }
    return result[0].values
      .map(row => safeJsonParse(row[0], null))
      .filter(Boolean);
  }

  readPayloadRowsInRange(tableName, startColumn, endColumn, orderColumn, startMs, endMs, limit = DEFAULT_ACTIVITY_QUERY_LIMIT) {
    const normalizedStartMs = toNumber(startMs, 0);
    const normalizedEndMs = toNumber(endMs, Date.now());
    const normalizedLimit = normalizeActivityLimit(limit, DEFAULT_ACTIVITY_QUERY_LIMIT);
    const stmt = this.db.prepare(`
      SELECT payload_json
      FROM ${tableName}
      WHERE ${startColumn} < ? AND ${endColumn} > ?
      ORDER BY ${orderColumn} ASC
      LIMIT ?
    `);
    const rows = [];
    try {
      stmt.bind([normalizedEndMs, normalizedStartMs, normalizedLimit]);
      while (stmt.step()) {
        const payload = safeJsonParse(stmt.get()[0], null);
        if (payload) {
          rows.push(payload);
        }
      }
    } finally {
      stmt.free();
    }
    return rows;
  }

  readActivityRowsInRange(startMs, endMs, limit = DEFAULT_ACTIVITY_QUERY_LIMIT) {
    return {
      sessions: this.readPayloadRowsInRange('focus_sessions', 'start_at_ms', 'end_at_ms', 'start_at_ms', startMs, endMs, limit),
      processTimeline: this.readPayloadRowsInRange('process_timeline', 'start_at_ms', 'end_at_ms', 'start_at_ms', startMs, endMs, limit),
      inputActivityTimeline: this.readPayloadRowsInRange(
        'input_activity_timeline',
        'bucket_start_ms',
        'bucket_end_ms',
        'bucket_start_ms',
        startMs,
        endMs,
        limit,
      ),
    };
  }

  *iterateFocusSessionsInRange(startMs, endMs) {
    // Analytics needs every focus interval in the selected range. A capped
    // generic activity query silently undercounts large histories and also
    // loads process/input rows which this calculation never uses.
    const stmt = this.db.prepare(`
      SELECT payload_json FROM focus_sessions
      WHERE start_at_ms < ? AND end_at_ms > ?
      ORDER BY start_at_ms ASC, end_at_ms ASC, id ASC
    `);
    try {
      stmt.bind([toNumber(endMs, Date.now()), toNumber(startMs, 0)]);
      while (stmt.step()) {
        const row = safeJsonParse(stmt.get()[0], null);
        if (row) yield row;
      }
    } finally {
      stmt.free();
    }
  }

  readFocusSessionsInRange(startMs, endMs) {
    return [...this.iterateFocusSessionsInRange(startMs, endMs)];
  }

  focusTailsSql() {
    return `WITH ordered AS (
      SELECT *, MAX(end_at_ms) OVER (PARTITION BY classification_key ORDER BY start_at_ms,end_at_ms,id
        ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS previous_end_ms
      FROM focus_sessions WHERE start_at_ms < ? AND end_at_ms > ?
        AND end_at_ms > start_at_ms AND duration_seconds > 0
    ), tails AS (
      SELECT *, MAX(start_at_ms,COALESCE(previous_end_ms,start_at_ms)) AS tail_start_ms,
        MIN(duration_seconds,(end_at_ms-start_at_ms)/1000.0) / (end_at_ms-start_at_ms) AS seconds_per_ms
      FROM ordered
    )`;
  }

  readFocusTotalsInRange(startMs, endMs) {
    const start = toNumber(startMs); const end = toNumber(endMs, Date.now());
    return this.db.all(`${this.focusTailsSql()}
      SELECT classification_key AS classificationKey,
        SUM(MAX(0,MIN(end_at_ms,?)-MAX(tail_start_ms,?))*seconds_per_ms) AS seconds
      FROM tails WHERE end_at_ms > tail_start_ms GROUP BY classification_key`, [end, start, end, start]);
  }

  readFocusDailySummary(startDate, endDate) {
    const startMs = startOfLocalDateMs(startDate);
    const endMs = nextLocalDateMs(startOfLocalDateMs(endDate));
    if (!startMs || endMs <= startMs) return [];
    const days = [];
    for (let cursor = startMs; cursor < endMs;) {
      const end = nextLocalDateMs(cursor);
      days.push({ date: toLocalDateKey(cursor), start: cursor, end });
      cursor = end;
    }
    return this.db.all(`${this.focusTailsSql()}, days AS (
        SELECT json_extract(value,'$.date') AS date_key,json_extract(value,'$.start') AS start_ms,
          json_extract(value,'$.end') AS end_ms FROM json_each(?)
      )
      SELECT days.date_key AS dateKey,classification_key AS classificationKey,
        display_name AS displayName,object_type AS objectType,process_name AS processName,
        category_at_that_time AS categoryAtThatTime,
        SUM((MIN(tails.end_at_ms,days.end_ms)-MAX(tail_start_ms,days.start_ms))*seconds_per_ms) AS seconds
      FROM tails JOIN days ON tail_start_ms < days.end_ms AND tails.end_at_ms > days.start_ms
      WHERE tails.end_at_ms > tail_start_ms
      GROUP BY days.date_key,classification_key,display_name,object_type,process_name,category_at_that_time
      ORDER BY days.date_key,seconds DESC`, [endMs, startMs, JSON.stringify(days)]);
  }

  readInputDailySummary(startDate, endDate) {
    const startMs = startOfLocalDateMs(startDate);
    const endMs = nextLocalDateMs(startOfLocalDateMs(endDate));
    if (!startMs || endMs <= startMs) return [];
    const days = [];
    for (let start = startMs; start < endMs;) {
      const end = nextLocalDateMs(start);
      days.push({ date: toLocalDateKey(start), start, end });
      start = end;
    }
    // Normal reporting is read-only. A missing maintenance cache must not
    // start a full-history write transaction in the reporting worker.
    const counter = property => {
      const value = `CAST(COALESCE(json_extract(source.payload_json,'$.${property}'),0) AS NUMERIC)`;
      // Above JS's exact-integer range every finite Number already has no
      // fractional part. Preserve those values instead of saturating INT64.
      return `MAX(0,CASE WHEN ${value} >= 9007199254740992 THEN ${value} ELSE CAST(${value} AS INTEGER) END)`;
    };
    return this.db.all(`WITH selected AS (
        SELECT json_extract(day.value,'$.date') AS date_key,
          source.classification_key,source.display_name,source.object_type,source.process_name,
          ${counter('keyPresses')} AS key_presses,${counter('leftClicks')} AS left_clicks,
          ${counter('rightClicks')} AS right_clicks,${counter('middleClicks')} AS middle_clicks,
          ${counter('sideBackClicks')} AS side_back_clicks,${counter('sideForwardClicks')} AS side_forward_clicks,
          ${counter('scrollTicks')} AS scroll_ticks,${counter('mouseMovePixels')} AS mouse_move_pixels,
          CASE WHEN json_type(source.payload_json,'$.keyCounts')='object'
            THEN json_extract(source.payload_json,'$.keyCounts') ELSE '{}' END AS key_counts_json,
          source.bucket_start_ms AS last_at_ms
        FROM json_each(?) AS day
        CROSS JOIN input_activity_timeline AS source INDEXED BY idx_input_activity_timeline_time
        WHERE source.bucket_start_ms >= json_extract(day.value,'$.start')
          AND source.bucket_start_ms < json_extract(day.value,'$.end')
          AND source.bucket_end_ms > source.bucket_start_ms
      ), keys AS (
        SELECT date_key,classification_key,key,SUM(CAST(value AS REAL)) AS count
        FROM selected,json_each(selected.key_counts_json) GROUP BY date_key,classification_key,key
      ), key_maps AS (
        SELECT date_key,classification_key,json_group_object(key,count) AS counts
        FROM keys GROUP BY date_key,classification_key
      )
      SELECT selected.date_key AS dateKey,selected.classification_key AS classificationKey,
        MAX(display_name) AS displayName,MAX(object_type) AS objectType,MAX(process_name) AS processName,
        SUM(key_presses) AS keyPresses,SUM(left_clicks) AS leftClicks,SUM(right_clicks) AS rightClicks,
        SUM(middle_clicks) AS middleClicks,SUM(side_back_clicks) AS sideBackClicks,
        SUM(side_forward_clicks) AS sideForwardClicks,SUM(scroll_ticks) AS scrollTicks,
        SUM(mouse_move_pixels) AS mouseMovePixels,MAX(last_at_ms) AS lastAtMs,
        COALESCE(MAX(key_maps.counts),'{}') AS keyCountsJson
      FROM selected LEFT JOIN key_maps ON key_maps.date_key=selected.date_key
        AND key_maps.classification_key=selected.classification_key
      GROUP BY selected.date_key,selected.classification_key ORDER BY selected.date_key,lastAtMs`,
    [JSON.stringify(days)]).map(row => ({ ...row, keyCounts: safeJsonParse(row.keyCountsJson, {}) }));
  }

  invalidateMonitoringSummaryCache() {
    // Counts and maximum end times do not identify changes to an existing row.
    this.upsertMeta('monitoring_summary_cache_source_revision',
      String(toNumber(this.readMeta('monitoring_summary_cache_source_revision', '0')) + 1));
  }

  readAllMonitoringRows(limit = DEFAULT_ACTIVITY_QUERY_LIMIT) {
    const normalizedLimit = normalizeActivityLimit(limit, DEFAULT_ACTIVITY_QUERY_LIMIT);
    return {
      sessions: this.readPayloadRowsLimited('focus_sessions', 'start_at_ms', normalizedLimit),
      processTimeline: this.readPayloadRowsLimited('process_timeline', 'start_at_ms', normalizedLimit),
    };
  }

  readMonitoringAggregateRows(mergeGapSeconds = 0, options = {}) {
    const mergeGapMs = Math.max(0, toNumber(mergeGapSeconds, 0)) * 1000;
    const filterKeys = Array.isArray(options.classificationKeys)
      ? [...new Set(options.classificationKeys.map(key => toStringValue(key).trim()).filter(Boolean))]
      : null;
    if (!filterKeys && options.useCache !== false) {
      const cachedRows = this.readMonitoringSummaryCacheRowsIfHealthy(mergeGapMs);
      if (cachedRows) {
        return cachedRows;
      }
      try {
        const rebuilt = this.rebuildMonitoringSummaryCache(mergeGapMs / 1000, { includeRows: true });
        if (rebuilt.skipped && rebuilt.rows) return rebuilt.rows;
        const rebuiltRows = this.readMonitoringSummaryCacheRowsIfHealthy(mergeGapMs);
        if (rebuiltRows) {
          return rebuiltRows;
        }
      } catch {
        // Fall back to direct aggregation below.
      }
    }

    return this.computeMonitoringAggregateRows(mergeGapMs, filterKeys);
  }

  readMonitoringSummaryCacheRowsIfHealthy(mergeGapMs) {
    // This is a polling path. Source revisions are updated by every write and
    // deletion, so validating the cache does not need COUNT/MAX scans of the
    // complete activity tables on every renderer refresh. The detailed scans
    // remain available through getMonitoringSummaryCacheStatus for diagnostics.
    const sourceRevision = this.readMeta('monitoring_summary_cache_source_revision', '0');
    const cachedRevision = this.readMeta('monitoring_summary_cache_cached_revision', '-1');
    const cachedMergeGapMs = toNumber(this.readMeta('monitoring_summary_cache_merge_gap_ms', '-1'), -1);
    const dataVersion = this.db.getDataVersion();
    if (this.monitoringSummaryDataVersion !== null && this.monitoringSummaryDataVersion !== dataVersion) {
      return null;
    }
    if (sourceRevision !== cachedRevision || cachedMergeGapMs !== mergeGapMs ||
      this.readMeta('monitoring_summary_cache_version') !== MONITORING_CACHE_VERSION) {
      return null;
    }
    this.monitoringSummaryDataVersion = dataVersion;
    return this.db.all(
      `
      SELECT
        classification_key AS classificationKey,
        display_name AS displayName,
        object_type AS objectType,
        process_name AS processName,
        category_at_that_time AS categoryAtThatTime,
        total_visible_seconds AS totalVisible,
        focus_seconds AS focusTime,
        last_focus_ms AS lastFocusMs,
        longest_continuous_focus_seconds AS longestContinuousFocus
      FROM monitoring_summary_cache
      WHERE merge_gap_ms = ?
      `,
      [mergeGapMs],
    );
  }

  getMonitoringSummaryCacheStatus(mergeGapMs = 0) {
    const normalizedMergeGapMs = Math.max(0, toNumber(mergeGapMs, 0));
    const sourceSessionCount = this.countRows('focus_sessions');
    const sourceProcessTimelineCount = this.countRows('process_timeline');
    const sourceSessionMaxEndMs = this.maxNumber('focus_sessions', 'end_at_ms');
    const sourceProcessTimelineMaxEndMs = this.maxNumber('process_timeline', 'end_at_ms');
    const cachedRowCount = this.countRows('monitoring_summary_cache');
    const cachedMergeGapMs = toNumber(this.readMeta('monitoring_summary_cache_merge_gap_ms', '-1'), -1);
    const cachedSessionCount = toNumber(this.readMeta('monitoring_summary_cache_session_count', '-1'), -1);
    const cachedProcessTimelineCount = toNumber(
      this.readMeta('monitoring_summary_cache_process_timeline_count', '-1'),
      -1,
    );
    const cachedSessionMaxEndMs = toNumber(this.readMeta('monitoring_summary_cache_session_max_end_ms', '-1'), -1);
    const cachedProcessTimelineMaxEndMs = toNumber(
      this.readMeta('monitoring_summary_cache_process_timeline_max_end_ms', '-1'),
      -1,
    );
    const sourceRevision = this.readMeta('monitoring_summary_cache_source_revision', '0');
    const cachedSourceRevision = this.readMeta('monitoring_summary_cache_cached_revision', '-1');
    const emptySource = sourceSessionCount === 0 && sourceProcessTimelineCount === 0;
    return {
      ok: emptySource
        ? cachedRowCount === 0
        : this.readMeta('monitoring_summary_cache_version') === MONITORING_CACHE_VERSION &&
          sourceRevision === cachedSourceRevision &&
          cachedRowCount > 0 &&
          cachedMergeGapMs === normalizedMergeGapMs &&
          cachedSessionCount === sourceSessionCount &&
          cachedProcessTimelineCount === sourceProcessTimelineCount &&
          cachedSessionMaxEndMs === sourceSessionMaxEndMs &&
          cachedProcessTimelineMaxEndMs === sourceProcessTimelineMaxEndMs,
      mergeGapMs: normalizedMergeGapMs,
      cachedMergeGapMs,
      sourceRevision,
      cachedSourceRevision,
      sourceSessionCount,
      cachedSessionCount,
      sourceSessionMaxEndMs,
      cachedSessionMaxEndMs,
      sourceProcessTimelineCount,
      cachedProcessTimelineCount,
      sourceProcessTimelineMaxEndMs,
      cachedProcessTimelineMaxEndMs,
      rowCount: cachedRowCount,
      missingSessionCount: Math.max(0, sourceSessionCount - Math.max(0, cachedSessionCount)),
      missingProcessTimelineCount: Math.max(0, sourceProcessTimelineCount - Math.max(0, cachedProcessTimelineCount)),
    };
  }

  computeMonitoringAggregateRows(mergeGapMs = 0, filterKeys = null) {
    const makeClassificationFilter = () => {
      if (!filterKeys) {
        return { sql: '', params: [] };
      }
      if (filterKeys.length === 0) {
        return { sql: ' AND 1 = 0', params: [] };
      }
      return {
        sql: ` AND classification_key IN (${filterKeys.map(() => '?').join(', ')})`,
        params: filterKeys,
      };
    };
    const rows = new Map();

    const ensureRow = (classificationKey) => {
      const key = toStringValue(classificationKey);
      if (!key) {
        return null;
      }
      const existing = rows.get(key);
      if (existing) {
        return existing;
      }
      const next = {
        classificationKey: key,
        displayName: key,
        objectType: 'AppWindow',
        processName: 'unknown',
        categoryAtThatTime: '',
        totalVisible: 0,
        focusTime: 0,
        lastFocusMs: 0,
        longestContinuousFocus: 0,
      };
      rows.set(key, next);
      return next;
    };

    const metadataFilter = makeClassificationFilter();
    const metadataRows = this.db.all(`
      WITH combined AS (
        SELECT classification_key, display_name, object_type, process_name, category_at_that_time, end_at_ms AS seen_ms
        FROM process_timeline
        WHERE classification_key != ''${metadataFilter.sql}
        UNION ALL
        SELECT classification_key, display_name, object_type, process_name, category_at_that_time, end_at_ms AS seen_ms
        FROM focus_sessions
        WHERE classification_key != ''${metadataFilter.sql}
      ),
      ranked AS (
        SELECT
          classification_key,
          display_name,
          object_type,
          process_name,
          category_at_that_time,
          ROW_NUMBER() OVER (
            PARTITION BY classification_key
            ORDER BY seen_ms DESC
          ) AS rn
        FROM combined
      )
      SELECT
        classification_key AS classificationKey,
        display_name AS displayName,
        object_type AS objectType,
        process_name AS processName,
        category_at_that_time AS categoryAtThatTime
      FROM ranked
      WHERE rn = 1
    `, [...metadataFilter.params, ...metadataFilter.params]);

    for (const item of metadataRows) {
      const row = ensureRow(item.classificationKey);
      if (!row) {
        continue;
      }
      row.displayName = toStringValue(item.displayName) || row.displayName;
      row.objectType = toStringValue(item.objectType) || row.objectType;
      row.processName = toStringValue(item.processName) || row.processName;
      row.categoryAtThatTime = toStringValue(item.categoryAtThatTime);
    }

    const presenceFilter = makeClassificationFilter();
    const presenceRows = this.db.all(
      `
      WITH ordered AS (
        SELECT
          id,
          classification_key,
          start_at_ms,
          end_at_ms,
          MIN(MAX(duration_seconds, 0), (end_at_ms - start_at_ms) / 1000.0) AS effective_seconds,
          MAX(end_at_ms) OVER (
            PARTITION BY classification_key
            ORDER BY start_at_ms ASC, end_at_ms ASC, id ASC
            ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
          ) AS previous_end_ms
        FROM process_timeline
        WHERE classification_key != '' AND end_at_ms > start_at_ms AND duration_seconds > 0${presenceFilter.sql}
      ),
      marked AS (
        SELECT
          *,
          effective_seconds * MAX(0, end_at_ms - MAX(start_at_ms, COALESCE(previous_end_ms, start_at_ms))) /
            (end_at_ms - start_at_ms) AS tail_seconds,
          CASE
            WHEN previous_end_ms IS NULL OR start_at_ms - previous_end_ms > ? THEN 1
            ELSE 0
          END AS group_start
        FROM ordered
      ),
      grouped AS (
        SELECT
          *,
          SUM(group_start) OVER (
            PARTITION BY classification_key
            ORDER BY start_at_ms ASC, end_at_ms ASC, id ASC
            ROWS UNBOUNDED PRECEDING
          ) AS group_id
        FROM marked
      ),
      segments AS (
        SELECT
          classification_key,
          MIN(start_at_ms) AS start_ms,
          MAX(end_at_ms) AS end_ms,
          SUM(tail_seconds) AS effective_seconds
        FROM grouped
        GROUP BY classification_key, group_id
      )
      SELECT
        classification_key AS classificationKey,
        SUM(effective_seconds) AS totalVisible,
        MAX(end_ms) AS lastPresenceMs
      FROM segments
      GROUP BY classification_key
      `,
      [...presenceFilter.params, mergeGapMs],
    );

    for (const item of presenceRows) {
      const row = ensureRow(item.classificationKey);
      if (!row) {
        continue;
      }
      row.totalVisible = Math.max(row.totalVisible, toNumber(item.totalVisible, 0));
    }

    const focusFilter = makeClassificationFilter();
    const focusRows = this.db.all(
      `
      WITH global_ordered AS (
        SELECT *, kewu_focus_prefix_ends(classification_key,end_at_ms) OVER (
          ORDER BY start_at_ms RANGE BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
        ) AS foreign_ends
        FROM focus_sessions WHERE classification_key != '' AND end_at_ms > start_at_ms AND duration_seconds > 0
      ), ordered AS (
        SELECT
          id,
          classification_key,
          start_at_ms,
          end_at_ms,
          MIN(MAX(duration_seconds, 0), (end_at_ms - start_at_ms) / 1000.0) AS effective_seconds,
          NULLIF(json_extract(payload_json,'$.continuityId'),'') AS continuity_id,
          LAG(NULLIF(json_extract(payload_json,'$.continuityId'),'')) OVER (
            PARTITION BY classification_key ORDER BY start_at_ms,end_at_ms,id
          ) AS previous_continuity_id,
          CASE WHEN json_extract(foreign_ends,'$[0][0]') = classification_key
            THEN json_extract(foreign_ends,'$[1][1]') ELSE json_extract(foreign_ends,'$[0][1]') END AS foreign_end_ms,
          MAX(end_at_ms) OVER (
            PARTITION BY classification_key
            ORDER BY start_at_ms ASC, end_at_ms ASC, id ASC
            ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
          ) AS previous_end_ms
        FROM global_ordered
        WHERE classification_key != '' AND end_at_ms > start_at_ms AND duration_seconds > 0${focusFilter.sql}
      ),
      marked AS (
        SELECT
          *,
          effective_seconds * MAX(0, end_at_ms - MAX(start_at_ms, COALESCE(previous_end_ms, start_at_ms))) /
            (end_at_ms - start_at_ms) AS tail_seconds,
          CASE
            WHEN previous_end_ms IS NULL OR start_at_ms - previous_end_ms > ? OR
              (continuity_id IS NOT NULL AND previous_continuity_id IS NOT NULL AND continuity_id != previous_continuity_id) OR
              (start_at_ms > previous_end_ms AND foreign_end_ms > previous_end_ms) THEN 1
            ELSE 0
          END AS group_start
        FROM ordered
      ),
      grouped AS (
        SELECT
          *,
          SUM(group_start) OVER (
            PARTITION BY classification_key
            ORDER BY start_at_ms ASC, end_at_ms ASC, id ASC
            ROWS UNBOUNDED PRECEDING
          ) AS group_id
        FROM marked
      ),
      segments AS (
        SELECT
          classification_key,
          MIN(start_at_ms) AS start_ms,
          MAX(end_at_ms) AS end_ms,
          SUM(tail_seconds) AS effective_seconds
        FROM grouped
        GROUP BY classification_key, group_id
      )
      SELECT
        classification_key AS classificationKey,
        SUM(effective_seconds) AS focusTime,
        MAX(end_ms) AS lastFocusMs,
        MAX(CASE WHEN end_ms > start_ms THEN (end_ms - start_ms) / 1000.0 ELSE 0 END) AS longestContinuousFocus
      FROM segments
      GROUP BY classification_key
      `,
      [...focusFilter.params, mergeGapMs],
    );

    for (const item of focusRows) {
      const row = ensureRow(item.classificationKey);
      if (!row) {
        continue;
      }
      row.focusTime = Math.max(row.focusTime, toNumber(item.focusTime, 0));
      row.lastFocusMs = Math.max(row.lastFocusMs, toNumber(item.lastFocusMs, 0));
      row.longestContinuousFocus = Math.max(
        row.longestContinuousFocus,
        toNumber(item.longestContinuousFocus, 0),
      );
    }

    return [...rows.values()];
  }

  readPayloadRowsLimited(tableName, orderColumn, limit = DEFAULT_ACTIVITY_QUERY_LIMIT) {
    const normalizedLimit = normalizeActivityLimit(limit, DEFAULT_ACTIVITY_QUERY_LIMIT);
    const stmt = this.db.prepare(`
      SELECT payload_json
      FROM (
        SELECT payload_json, ${orderColumn}
        FROM ${tableName}
        ORDER BY ${orderColumn} DESC
        LIMIT ?
      )
      ORDER BY ${orderColumn} ASC
    `);
    const rows = [];
    try {
      stmt.bind([normalizedLimit]);
      while (stmt.step()) {
        const payload = safeJsonParse(stmt.get()[0], null);
        if (payload) {
          rows.push(payload);
        }
      }
    } finally {
      stmt.free();
    }
    return rows;
  }

  readActivityDateKeys() {
    const dates = new Set();
    const collect = (query) => {
      const result = this.db.exec(query);
      if (!result[0]) {
        return;
      }
      for (const row of result[0].values) {
        const key = typeof row[0] === 'string' ? row[0] : toLocalDateKey(row[0]);
        if (key) {
          dates.add(key);
        }
      }
    };
    collect(`
      SELECT DISTINCT strftime('%Y-%m-%d', start_at_ms / 1000, 'unixepoch', 'localtime')
      FROM focus_sessions
      WHERE start_at_ms > 0
    `);
    collect(`
      SELECT DISTINCT strftime('%Y-%m-%d', end_at_ms / 1000, 'unixepoch', 'localtime')
      FROM focus_sessions
      WHERE end_at_ms > 0
    `);
    collect(`
      SELECT DISTINCT strftime('%Y-%m-%d', bucket_start_ms / 1000, 'unixepoch', 'localtime')
      FROM input_activity_timeline
      WHERE bucket_start_ms > 0
    `);
    return [...dates].sort();
  }

  countValidFocusSources() {
    const row = this.db.all(
      'SELECT COUNT(*) AS count FROM focus_sessions WHERE end_at_ms > start_at_ms AND duration_seconds > 0',
    )[0];
    return Number(row?.count || 0);
  }

  countValidInputSources() {
    const row = this.db.all(
      'SELECT COUNT(*) AS count FROM input_activity_timeline WHERE bucket_end_ms > bucket_start_ms',
    )[0];
    return Number(row?.count || 0);
  }

  isDailyCacheFresh() {
    if (this.readMeta('daily_cache_version') !== DAILY_CACHE_VERSION) {
      return false;
    }
    const focusSourceCount = this.countValidFocusSources();
    const inputSourceCount = this.countValidInputSources();
    const cachedFocusSourceCount = this.countDistinctRows('focus_daily_cache', 'source_id');
    const cachedInputSourceCount = this.countDistinctRows('input_daily_cache', 'source_id');
    const countsMatch = (
      cachedFocusSourceCount === focusSourceCount &&
      cachedInputSourceCount === inputSourceCount
    );
    if (!countsMatch) return false;
    // Equal counts can hide one missing source and one orphaned cache source.
    return !this.db.all(`
      SELECT 1 FROM focus_sessions AS source
      WHERE source.end_at_ms > source.start_at_ms AND source.duration_seconds > 0
        AND NOT EXISTS (SELECT 1 FROM focus_daily_cache AS cache WHERE cache.source_id = source.id)
      UNION ALL
      SELECT 1 FROM input_activity_timeline AS source
      WHERE source.bucket_end_ms > source.bucket_start_ms
        AND NOT EXISTS (SELECT 1 FROM input_daily_cache AS cache WHERE cache.source_id = source.id)
      LIMIT 1
    `).length;
  }

  ensureDailyCachesFresh() {
    const dataVersion = this.db.getDataVersion();
    // Our writes maintain sources and daily caches in the same transaction.
    // SQLite changes data_version when another connection commits; only then,
    // or at first use, do we need to repeat the complete consistency scan.
    if (this.dailyCacheValidatedVersion === dataVersion) {
      return { ok: true, rebuilt: false };
    }
    if (this.isDailyCacheFresh()) {
      this.dailyCacheValidatedVersion = dataVersion;
      return { ok: true, rebuilt: false };
    }
    return { ...this.rebuildDailyCaches(), rebuilt: true };
  }

  readFocusDailyRowsFromSource(startDate, endDate) {
    const startKey = String(startDate || '').slice(0, 10);
    const endKey = String(endDate || '').slice(0, 10);
    const startMs = startOfLocalDateMs(startKey);
    const endMs = nextLocalDateMs(startOfLocalDateMs(endKey));
    if (!startKey || !endKey || startMs <= 0 || endMs <= startMs) {
      return [];
    }

    const sourceRows = this.db.all(
      `
      SELECT
        classification_key AS classificationKey,
        display_name AS displayName,
        object_type AS objectType,
        process_name AS processName,
        category_at_that_time AS categoryAtThatTime,
        start_at_ms AS startAtMs,
        end_at_ms AS endAtMs,
        duration_seconds AS durationSeconds
      FROM focus_sessions
      WHERE start_at_ms < ? AND end_at_ms > ? AND end_at_ms > start_at_ms
      ORDER BY start_at_ms ASC
      `,
      [endMs, startMs],
    );

    const rows = new Map();
    for (const source of sourceRows) {
      for (const slice of splitDurationByLocalDay(
        Number(source.startAtMs),
        Number(source.endAtMs),
        Number(source.durationSeconds),
      )) {
        if (slice.dateKey < startKey || slice.dateKey > endKey) {
          continue;
        }
        const key = [
          slice.dateKey,
          source.classificationKey,
          source.displayName,
          source.objectType,
          source.processName,
          source.categoryAtThatTime,
        ].join('\u001f');
        const existing = rows.get(key) || {
          dateKey: slice.dateKey,
          classificationKey: toStringValue(source.classificationKey),
          displayName: toStringValue(source.displayName),
          objectType: toStringValue(source.objectType),
          processName: toStringValue(source.processName),
          categoryAtThatTime: toStringValue(source.categoryAtThatTime),
          seconds: 0,
        };
        existing.seconds += Number(slice.seconds || 0);
        rows.set(key, existing);
      }
    }

    return [...rows.values()]
      .map(row => ({ ...row, seconds: Math.round(row.seconds) }))
      .sort((a, b) => a.dateKey.localeCompare(b.dateKey) || b.seconds - a.seconds);
  }

  readInputDailyRowsFromSource(startDate, endDate) {
    const startKey = String(startDate || '').slice(0, 10);
    const endKey = String(endDate || '').slice(0, 10);
    const startMs = startOfLocalDateMs(startKey);
    const endMs = nextLocalDateMs(startOfLocalDateMs(endKey));
    if (!startKey || !endKey || startMs <= 0 || endMs <= startMs) {
      return [];
    }

    return this.db.all(
      `
      SELECT payload_json AS payloadJson, bucket_start_ms AS bucketStartMs
      FROM input_activity_timeline
      WHERE bucket_start_ms < ? AND bucket_end_ms > ? AND bucket_end_ms > bucket_start_ms
      ORDER BY bucket_start_ms ASC
      `,
      [endMs, startMs],
    )
      .map(row => {
        const record = safeJsonParse(row.payloadJson, null);
        if (!record) {
          return null;
        }
        const bucketStartMs = toTimeMs(record.bucketStartAt) || Number(row.bucketStartMs || 0);
        const dateKey = toLocalDateKey(bucketStartMs);
        if (!dateKey || dateKey < startKey || dateKey > endKey) {
          return null;
        }
        return {
          dateKey,
          classificationKey: toStringValue(record.classificationKey),
          displayName: toStringValue(record.displayName),
          objectType: toStringValue(record.objectType),
          processName: toStringValue(record.processName),
          keyPresses: pickInteger(record.keyPresses),
          leftClicks: pickInteger(record.leftClicks),
          rightClicks: pickInteger(record.rightClicks),
          middleClicks: pickInteger(record.middleClicks),
          sideBackClicks: pickInteger(record.sideBackClicks),
          sideForwardClicks: pickInteger(record.sideForwardClicks),
          scrollTicks: pickInteger(record.scrollTicks),
          mouseMovePixels: pickInteger(record.mouseMovePixels),
          keyCounts: record.keyCounts && typeof record.keyCounts === 'object' ? record.keyCounts : {},
          lastAtMs: bucketStartMs,
        };
      })
      .filter(Boolean);
  }

  readFocusDailyCache(startDate, endDate) {
    return this.readFocusDailySummary(startDate, endDate);
  }

  readPersistedFocusDailyCache(startDate, endDate) {
    const startKey = String(startDate || '').slice(0, 10);
    const endKey = String(endDate || '').slice(0, 10);
    if (!startKey || !endKey) {
      return [];
    }
    try {
      this.ensureDailyCachesFresh();
    } catch {
      return this.readFocusDailyRowsFromSource(startKey, endKey);
    }
    const rows = this.db.all(
      `
      SELECT
        date_key AS dateKey,
        classification_key AS classificationKey,
        display_name AS displayName,
        object_type AS objectType,
        process_name AS processName,
        category_at_that_time AS categoryAtThatTime,
        SUM(seconds) AS seconds
      FROM focus_daily_cache
      WHERE date_key >= ? AND date_key <= ?
      GROUP BY date_key, classification_key, display_name, object_type, process_name, category_at_that_time
      ORDER BY date_key ASC, seconds DESC
      `,
      [startKey, endKey],
    );
    return rows;
  }

  readInputDailyCache(startDate, endDate) {
    const startKey = String(startDate || '').slice(0, 10);
    const endKey = String(endDate || '').slice(0, 10);
    if (!startKey || !endKey) {
      return [];
    }
    try {
      this.ensureDailyCachesFresh();
    } catch {
      return this.readInputDailyRowsFromSource(startKey, endKey);
    }
    const rows = this.db.all(
      `
      SELECT
        date_key AS dateKey,
        classification_key AS classificationKey,
        display_name AS displayName,
        object_type AS objectType,
        process_name AS processName,
        key_presses AS keyPresses,
        left_clicks AS leftClicks,
        right_clicks AS rightClicks,
        middle_clicks AS middleClicks,
        side_back_clicks AS sideBackClicks,
        side_forward_clicks AS sideForwardClicks,
        scroll_ticks AS scrollTicks,
        mouse_move_pixels AS mouseMovePixels,
        key_counts_json AS keyCountsJson,
        last_at_ms AS lastAtMs
      FROM input_daily_cache
      WHERE date_key >= ? AND date_key <= ?
      ORDER BY date_key ASC, last_at_ms ASC
      `,
      [startKey, endKey],
    ).map(row => ({
      ...row,
      keyCounts: safeJsonParse(row.keyCountsJson, {}),
    }));
    return rows;
  }

  writeState(statePayload, options = {}) {
    const updatedAt = new Date().toISOString();
    this.db.run('BEGIN IMMEDIATE TRANSACTION');
    try {
      if (options.replaceCollections) {
        for (const [section, table] of Object.entries(COLLECTION_TABLES)) {
          this.db.run(`DELETE FROM ${table}`);
          for (const item of Array.isArray(statePayload[section]) ? statePayload[section] : []) {
            this.writeCollectionItem(section, item);
          }
        }
      }
      if (options.replaceActivityTables) {
        this.db.run(`
          DELETE FROM focus_sessions;
          DELETE FROM process_timeline;
          DELETE FROM input_activity_timeline;
          DELETE FROM focus_daily_cache;
          DELETE FROM input_daily_cache;
          DELETE FROM monitoring_summary_cache;
        `);
        this.invalidateMonitoringSummaryCache();
      }
      if (options.clearClipboardHistory) {
        this.db.run('DELETE FROM clipboard_history');
      }
      this.writeSectionRows(statePayload, updatedAt);
      this.writeFocusSessions(statePayload.sessions || []);
      this.writeProcessTimeline(statePayload.processTimeline || []);
      this.writeInputActivityTimeline(statePayload.inputActivityTimeline || []);
      this.upsertMeta('schema_version', String(SCHEMA_VERSION));
      this.upsertMeta('updated_at', updatedAt);
      if (options.replaceActivityTables) {
        this.upsertMeta('daily_cache_version', DAILY_CACHE_VERSION);
      }
      this.db.run('COMMIT');
      if (options.replaceActivityTables) {
        this.dailyCacheValidatedVersion = this.db.getDataVersion();
      }
      if (options.clearClipboardHistory) {
        try {
          this.cleanupClipboardImageFiles();
        } catch {
          // The committed data is cleared; orphan files can be retried later.
        }
      }
      this.flush();
      return true;
    } catch (error) {
      try {
        this.db.run('ROLLBACK');
      } catch {
        // Ignore rollback failures.
      }
      throw error;
    }
  }

  writeSectionRows(statePayload, updatedAt) {
    this.db.run('DELETE FROM state_sections');
    const insert = this.db.prepare(`
      INSERT INTO state_sections (section_key, payload_json, updated_at)
      VALUES (?, ?, ?)
    `);
    try {
      for (const sectionKey of this.sectionKeys) {
        if (TABLE_SECTION_KEYS.has(sectionKey) || COLLECTION_TABLES[sectionKey]) {
          continue;
        }
        insert.run([sectionKey, toJsonPayload(statePayload[sectionKey]), updatedAt]);
      }
    } finally {
      insert.free();
    }
  }

  writeFocusSessions(sessions) {
    const insert = this.db.prepare(`
      INSERT INTO focus_sessions (
        id,
        classification_key,
        display_name,
        object_type,
        process_name,
        domain,
        category_at_that_time,
        start_at_ms,
        end_at_ms,
        duration_seconds,
        payload_json
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        classification_key = excluded.classification_key,
        display_name = excluded.display_name,
        object_type = excluded.object_type,
        process_name = excluded.process_name,
        domain = excluded.domain,
        category_at_that_time = excluded.category_at_that_time,
        start_at_ms = excluded.start_at_ms,
        end_at_ms = excluded.end_at_ms,
        duration_seconds = excluded.duration_seconds,
        payload_json = excluded.payload_json
      WHERE focus_sessions.payload_json != excluded.payload_json
    `);
    let changed = false;
    try {
      for (const session of sessions) {
        insert.run([
          toStringValue(session.id),
          toStringValue(session.classificationKey),
          toStringValue(session.displayName),
          toStringValue(session.objectType),
          toStringValue(session.processName),
          toStringValue(session.domain),
          toStringValue(session.categoryAtThatTime),
          toTimeMs(session.startAt),
          toTimeMs(session.endAt),
          effectiveDuration(session.durationSeconds, toTimeMs(session.startAt), toTimeMs(session.endAt)),
          toJsonPayload(session),
        ]);
        if (this.db.getRowsModified() > 0) {
          changed = true;
          this.writeFocusDailyCache(session);
        }
      }
      if (changed) this.invalidateMonitoringSummaryCache();
    } finally {
      insert.free();
    }
  }

  writeProcessTimeline(records) {
    const insert = this.db.prepare(`
      INSERT INTO process_timeline (
        id,
        classification_key,
        display_name,
        object_type,
        process_name,
        domain,
        category_at_that_time,
        start_at_ms,
        end_at_ms,
        duration_seconds,
        is_open,
        payload_json
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        classification_key = excluded.classification_key,
        display_name = excluded.display_name,
        object_type = excluded.object_type,
        process_name = excluded.process_name,
        domain = excluded.domain,
        category_at_that_time = excluded.category_at_that_time,
        start_at_ms = excluded.start_at_ms,
        end_at_ms = excluded.end_at_ms,
        duration_seconds = excluded.duration_seconds,
        is_open = excluded.is_open,
        payload_json = excluded.payload_json
      WHERE process_timeline.payload_json != excluded.payload_json
    `);
    let changed = false;
    try {
      for (const record of records) {
        insert.run([
          toStringValue(record.id),
          toStringValue(record.classificationKey),
          toStringValue(record.displayName),
          toStringValue(record.objectType),
          toStringValue(record.processName),
          toStringValue(record.domain),
          toStringValue(record.categoryAtThatTime),
          toTimeMs(record.startAt),
          toTimeMs(record.endAt),
          effectiveDuration(record.durationSeconds, toTimeMs(record.startAt), toTimeMs(record.endAt)),
          record.isOpen ? 1 : 0,
          toJsonPayload(record),
        ]);
        changed = changed || this.db.getRowsModified() > 0;
      }
      if (changed) this.invalidateMonitoringSummaryCache();
    } finally {
      insert.free();
    }
  }

  writeFocusDailyCache(session) {
    const sourceId = toStringValue(session.id);
    if (!sourceId) {
      return;
    }
    this.db.run('DELETE FROM focus_daily_cache WHERE source_id = ?', [sourceId]);
    const startMs = toTimeMs(session.startAt);
    const endMs = toTimeMs(session.endAt);
    const slices = splitDurationByLocalDay(startMs, endMs, effectiveDuration(session.durationSeconds, startMs, endMs));
    if (slices.length === 0) {
      return;
    }
    const insert = this.db.prepare(`
      INSERT OR REPLACE INTO focus_daily_cache (
        source_id,
        date_key,
        classification_key,
        display_name,
        object_type,
        process_name,
        category_at_that_time,
        seconds
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    try {
      for (const slice of slices) {
        insert.run([
          sourceId,
          slice.dateKey,
          toStringValue(session.classificationKey),
          toStringValue(session.displayName),
          toStringValue(session.objectType),
          toStringValue(session.processName),
          toStringValue(session.categoryAtThatTime),
          slice.seconds,
        ]);
      }
    } finally {
      insert.free();
    }
  }

  writeInputDailyCache(record) {
    const sourceId = toStringValue(record.id);
    if (!sourceId) {
      return;
    }
    this.db.run('DELETE FROM input_daily_cache WHERE source_id = ?', [sourceId]);
    const bucketStartMs = toTimeMs(record.bucketStartAt);
    const dateKey = toLocalDateKey(bucketStartMs);
    if (!dateKey || toTimeMs(record.bucketEndAt) <= bucketStartMs) {
      return;
    }
    this.db.run(
      `
      INSERT OR REPLACE INTO input_daily_cache (
        source_id,
        date_key,
        classification_key,
        display_name,
        object_type,
        process_name,
        key_presses,
        left_clicks,
        right_clicks,
        middle_clicks,
        side_back_clicks,
        side_forward_clicks,
        scroll_ticks,
        mouse_move_pixels,
        key_counts_json,
        last_at_ms
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
      [
        sourceId,
        dateKey,
        toStringValue(record.classificationKey),
        toStringValue(record.displayName),
        toStringValue(record.objectType),
        toStringValue(record.processName),
        pickInteger(record.keyPresses),
        pickInteger(record.leftClicks),
        pickInteger(record.rightClicks),
        pickInteger(record.middleClicks),
        pickInteger(record.sideBackClicks),
        pickInteger(record.sideForwardClicks),
        pickInteger(record.scrollTicks),
        pickInteger(record.mouseMovePixels),
        toJsonPayload(record.keyCounts || {}),
        toTimeMs(record.bucketStartAt),
      ],
    );
  }

  writeInputActivityTimeline(records) {
    const insert = this.db.prepare(`
      INSERT INTO input_activity_timeline (
        id,
        classification_key,
        display_name,
        object_type,
        process_name,
        domain,
        bucket_start_ms,
        bucket_end_ms,
        payload_json
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        classification_key = excluded.classification_key,
        display_name = excluded.display_name,
        object_type = excluded.object_type,
        process_name = excluded.process_name,
        domain = excluded.domain,
        bucket_start_ms = excluded.bucket_start_ms,
        bucket_end_ms = excluded.bucket_end_ms,
        payload_json = excluded.payload_json
      WHERE input_activity_timeline.payload_json != excluded.payload_json
    `);
    try {
      for (const record of records) {
        insert.run([
          toStringValue(record.id),
          toStringValue(record.classificationKey),
          toStringValue(record.displayName),
          toStringValue(record.objectType),
          toStringValue(record.processName),
          toStringValue(record.domain),
          toTimeMs(record.bucketStartAt),
          toTimeMs(record.bucketEndAt),
          toJsonPayload(record),
        ]);
        if (this.db.getRowsModified() > 0) this.writeInputDailyCache(record);
      }
    } finally {
      insert.free();
    }
  }

  getClipboardImageDir() {
    return path.join(this.dataDirPath, 'clipboard-images');
  }

  persistClipboardImageFile(snapshot) {
    const image = snapshot?.image;
    if (!image?.dataUrl || typeof image.dataUrl !== 'string') {
      return snapshot;
    }
    const match = /^data:image\/([^;,]+);base64,(.+)$/i.exec(image.dataUrl);
    if (!match) {
      return snapshot;
    }
    const imageType = (image.type || match[1] || 'png').replace(/[^a-z0-9]+/gi, '').toLowerCase() || 'png';
    const imageDir = this.getClipboardImageDir();
    ensureDir(imageDir);
    const fileId = createHash('sha256').update(String(snapshot.id || image.dataUrl)).digest('hex');
    const fileName = `${fileId}.${imageType}`;
    const filePath = path.join(imageDir, fileName);
    fs.writeFileSync(filePath, Buffer.from(match[2], 'base64'));
    return {
      ...snapshot,
      image: {
        ...image,
        dataUrl: '',
        filePath,
      },
    };
  }

  hydrateClipboardImage(snapshot) {
    const image = snapshot?.image;
    if (!image || image.dataUrl || !image.filePath) {
      return snapshot;
    }
    try {
      // Older payloads store absolute paths. Resolve their filename against
      // the active data directory so moving a portable installation is safe.
      const filePath = path.join(this.getClipboardImageDir(), path.win32.basename(image.filePath));
      if (!fs.existsSync(filePath)) {
        return snapshot;
      }
      const type = image.type || path.extname(filePath).replace('.', '') || 'png';
      const dataUrl = `data:image/${type};base64,${fs.readFileSync(filePath).toString('base64')}`;
      return {
        ...snapshot,
        image: {
          ...image,
          filePath,
          dataUrl,
        },
      };
    } catch {
      return snapshot;
    }
  }

  withClipboardImagePreview(snapshot) {
    const image = snapshot?.image;
    if (!image || snapshot.kind !== 'image') {
      return snapshot;
    }
    return {
      ...snapshot,
      image: {
        ...image,
        dataUrl: image.thumbnailDataUrl || '',
      },
    };
  }

  cleanupClipboardImageFiles() {
    const imageDir = this.getClipboardImageDir();
    if (!fs.existsSync(imageDir)) {
      return;
    }
    const referenced = new Set(
      this.db
        .all('SELECT image_file_path AS filePath FROM clipboard_history WHERE image_file_path IS NOT NULL AND image_file_path != ?',[ '' ])
        .map(row => path.resolve(imageDir, path.win32.basename(String(row.filePath || ''))))
        .filter(Boolean),
    );
    for (const file of fs.readdirSync(imageDir)) {
      const filePath = path.resolve(path.join(imageDir, file));
      if (!referenced.has(filePath)) {
        try {
          fs.rmSync(filePath, { force: true });
        } catch {
          // Ignore cleanup failures.
        }
      }
    }
  }

  getClipboardHistory(limit = DEFAULT_CLIPBOARD_HISTORY_LIMIT, options = {}) {
    const normalizedLimit = normalizeLimit(limit);
    const hydrateImages = Boolean(options.hydrateImages);
    const stmt = this.db.prepare(`
      SELECT payload_json, seen_count, last_seen_at_ms
      FROM clipboard_history
      ORDER BY captured_at_ms DESC
      LIMIT ?
    `);
    const rows = [];
    try {
      stmt.bind([normalizedLimit]);
      while (stmt.step()) {
        const row = stmt.get();
        const snapshot = safeJsonParse(row[0], null);
        if (!snapshot) {
          continue;
        }
        const seenCount = toNumber(row[1], 1);
        const lastSeenAtMs = toTimeMs(row[2]);
        const nextSnapshot = {
          ...snapshot,
          seenCount,
          lastSeenAt: lastSeenAtMs > 0 ? new Date(lastSeenAtMs).toISOString() : snapshot.capturedAt,
        };
        rows.push(hydrateImages ? this.hydrateClipboardImage(nextSnapshot) : this.withClipboardImagePreview(nextSnapshot));
      }
    } finally {
      stmt.free();
    }
    return rows;
  }

  getClipboardHistoryItem(id, options = {}) {
    const itemId = toStringValue(id).trim();
    if (!itemId) {
      return null;
    }
    const hydrateImages = options.hydrateImages !== false;
    const stmt = this.db.prepare(`
      SELECT payload_json, seen_count, last_seen_at_ms
      FROM clipboard_history
      WHERE id = ?
      LIMIT 1
    `);
    try {
      stmt.bind([itemId]);
      if (!stmt.step()) {
        return null;
      }
      const row = stmt.get();
      const snapshot = safeJsonParse(row[0], null);
      if (!snapshot) {
        return null;
      }
      const seenCount = toNumber(row[1], 1);
      const lastSeenAtMs = toTimeMs(row[2]);
      const nextSnapshot = {
        ...snapshot,
        seenCount,
        lastSeenAt: lastSeenAtMs > 0 ? new Date(lastSeenAtMs).toISOString() : snapshot.capturedAt,
      };
      return hydrateImages ? this.hydrateClipboardImage(nextSnapshot) : this.withClipboardImagePreview(nextSnapshot);
    } finally {
      stmt.free();
    }
  }

  findClipboardHistoryBySignature(signature) {
    const stmt = this.db.prepare('SELECT id, seen_count FROM clipboard_history WHERE signature = ? LIMIT 1');
    try {
      stmt.bind([signature]);
      if (!stmt.step()) {
        return null;
      }
      const row = stmt.get();
      return {
        id: toStringValue(row[0]),
        seenCount: toNumber(row[1], 1),
      };
    } finally {
      stmt.free();
    }
  }

  saveClipboardSnapshot(snapshot, signature, limit = DEFAULT_CLIPBOARD_HISTORY_LIMIT) {
    if (!snapshot || !signature) {
      return false;
    }

    const normalizedLimit = normalizeLimit(limit);
    const capturedAtMs = toTimeMs(snapshot.capturedAt) || Date.now();
    const lastSeenAt = new Date(capturedAtMs).toISOString();
    const existing = this.findClipboardHistoryBySignature(signature);
    const seenCount = existing ? existing.seenCount + 1 : 1;
    const storedSnapshot = this.persistClipboardImageFile({
      ...snapshot,
      id: existing?.id || toStringValue(snapshot.id) || `clip-${capturedAtMs}`,
      signature,
      seenCount,
      lastSeenAt,
    });
    const image = storedSnapshot.image || {};

    this.db.run('BEGIN IMMEDIATE TRANSACTION');
    try {
      if (existing) {
        this.db.run(
          `
          UPDATE clipboard_history
          SET
            kind = ?,
            captured_at_ms = ?,
            last_seen_at_ms = ?,
            seen_count = ?,
            title = ?,
            text = ?,
            image_data_url = ?,
            image_file_path = ?,
            image_width = ?,
            image_height = ?,
            image_type = ?,
            image_byte_length = ?,
            formats_json = ?,
            details_json = ?,
            payload_json = ?
          WHERE signature = ?
          `,
          [
            toStringValue(storedSnapshot.kind),
            capturedAtMs,
            capturedAtMs,
            seenCount,
            toStringValue(storedSnapshot.title),
            toStringValue(storedSnapshot.text),
            toStringValue(image.dataUrl),
            toStringValue(image.filePath),
            toNumber(image.width),
            toNumber(image.height),
            toStringValue(image.type),
            toNumber(image.byteLength),
            toJsonPayload(storedSnapshot.formats || []),
            toJsonPayload(storedSnapshot.details || []),
            toJsonPayload(storedSnapshot),
            signature,
          ],
        );
      } else {
        this.db.run(
          `
          INSERT INTO clipboard_history (
            id,
            kind,
            signature,
            captured_at_ms,
            last_seen_at_ms,
            seen_count,
            title,
            text,
            image_data_url,
            image_file_path,
            image_width,
            image_height,
            image_type,
            image_byte_length,
            formats_json,
            details_json,
            payload_json
          )
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `,
          [
            storedSnapshot.id,
            toStringValue(storedSnapshot.kind),
            signature,
            capturedAtMs,
            capturedAtMs,
            seenCount,
            toStringValue(storedSnapshot.title),
            toStringValue(storedSnapshot.text),
            toStringValue(image.dataUrl),
            toStringValue(image.filePath),
            toNumber(image.width),
            toNumber(image.height),
            toStringValue(image.type),
            toNumber(image.byteLength),
            toJsonPayload(storedSnapshot.formats || []),
            toJsonPayload(storedSnapshot.details || []),
            toJsonPayload(storedSnapshot),
          ],
        );
      }

      const cleanup = this.db.prepare(`
        DELETE FROM clipboard_history
        WHERE id NOT IN (
          SELECT id FROM clipboard_history
          ORDER BY captured_at_ms DESC
          LIMIT ?
        )
      `);
      try {
        cleanup.run([normalizedLimit]);
      } finally {
        cleanup.free();
      }
      this.db.run('COMMIT');
      // Removing files before COMMIT can destroy images still referenced by
      // the database if the transaction is rolled back.
      try {
        this.cleanupClipboardImageFiles();
      } catch {
        // Orphaned files can be retried during the next successful save.
      }
      this.flush();
      return true;
    } catch (error) {
      try {
        this.db.run('ROLLBACK');
      } catch {
        // Ignore rollback failures.
      }
      throw error;
    }
  }

  clearClipboardHistory() {
    this.db.run('DELETE FROM clipboard_history');
    try {
      fs.rmSync(this.getClipboardImageDir(), { recursive: true, force: true });
    } catch {
      // Ignore file cleanup failures.
    }
    this.flush();
  }

  clearActivityTables() {
    this.db.run(`
      DELETE FROM focus_sessions;
      DELETE FROM process_timeline;
      DELETE FROM input_activity_timeline;
      DELETE FROM focus_daily_cache;
      DELETE FROM input_daily_cache;
      DELETE FROM monitoring_summary_cache;
    `);
    this.upsertMeta('monitoring_summary_cache_session_count', '0');
    this.upsertMeta('monitoring_summary_cache_process_timeline_count', '0');
    this.upsertMeta('monitoring_summary_cache_session_max_end_ms', '0');
    this.upsertMeta('monitoring_summary_cache_process_timeline_max_end_ms', '0');
    this.upsertMeta('monitoring_summary_cache_updated_at_ms', String(Date.now()));
    this.flush();
  }

  deleteActivityByClassificationKeys(classificationKeys) {
    const keys = Array.isArray(classificationKeys)
      ? classificationKeys.map(key => String(key || '').trim()).filter(Boolean)
      : [];
    if (keys.length === 0) {
      return 0;
    }

    const deleteFrom = (tableName) => {
      const stmt = this.db.prepare(`DELETE FROM ${tableName} WHERE classification_key = ?`);
      let changed = 0;
      try {
        for (const key of keys) {
          stmt.run([key]);
          changed += this.db.getRowsModified();
        }
      } finally {
        stmt.free();
      }
      return changed;
    };

    this.db.run('BEGIN IMMEDIATE TRANSACTION');
    try {
      const changed =
        deleteFrom('focus_sessions') +
        deleteFrom('process_timeline') +
        deleteFrom('input_activity_timeline') +
        deleteFrom('focus_daily_cache') +
        deleteFrom('input_daily_cache') +
        deleteFrom('monitoring_summary_cache');
      if (changed > 0) this.invalidateMonitoringSummaryCache();
      this.db.run('COMMIT');
      this.flush();
      return changed;
    } catch (error) {
      try {
        this.db.run('ROLLBACK');
      } catch {
        // Ignore rollback failures.
      }
      throw error;
    }
  }

  rebuildMonitoringSummaryCache(mergeGapSeconds = 0, options = {}) {
    const mergeGapMs = Math.max(0, toNumber(mergeGapSeconds, 0)) * 1000;
    const sourceDataVersion = this.db.getDataVersion();
    let rows, sourceRevision, sourceSessionCount, sourceProcessTimelineCount;
    let sourceSessionMaxEndMs, sourceProcessTimelineMaxEndMs;
    // A deferred read snapshot keeps all source queries consistent while WAL
    // permits the main process to persist newly collected activity.
    this.db.run('BEGIN');
    try {
      sourceRevision = this.readMeta('monitoring_summary_cache_source_revision', '0');
      rows = this.computeMonitoringAggregateRows(mergeGapMs, null);
      sourceSessionCount = this.countRows('focus_sessions');
      sourceProcessTimelineCount = this.countRows('process_timeline');
      sourceSessionMaxEndMs = this.maxNumber('focus_sessions', 'end_at_ms');
      sourceProcessTimelineMaxEndMs = this.maxNumber('process_timeline', 'end_at_ms');
      this.db.run('COMMIT');
    } catch (error) {
      this.db.run('ROLLBACK');
      throw error;
    }
    const updatedAtMs = Date.now();

    this.db.run('BEGIN IMMEDIATE TRANSACTION');
    try {
      if (this.readMeta('monitoring_summary_cache_source_revision', '0') !== sourceRevision ||
        this.db.getDataVersion() !== sourceDataVersion) {
        this.db.run('ROLLBACK');
        return { ok: true, skipped: true, reason: 'source_changed', rowCount: rows.length,
          ...(options.includeRows ? { rows } : {}) };
      }
      this.db.run('DELETE FROM monitoring_summary_cache');
      const insert = this.db.prepare(`
        INSERT OR REPLACE INTO monitoring_summary_cache (
          classification_key,
          display_name,
          object_type,
          process_name,
          category_at_that_time,
          total_visible_seconds,
          focus_seconds,
          last_focus_ms,
          longest_continuous_focus_seconds,
          merge_gap_ms,
          updated_at_ms
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      try {
        for (const row of rows) {
          insert.run([
            toStringValue(row.classificationKey),
            toStringValue(row.displayName) || toStringValue(row.classificationKey),
            toStringValue(row.objectType) || 'AppWindow',
            toStringValue(row.processName) || 'unknown',
            toStringValue(row.categoryAtThatTime),
            toNumber(row.totalVisible),
            toNumber(row.focusTime),
            toNumber(row.lastFocusMs),
            toNumber(row.longestContinuousFocus),
            mergeGapMs,
            updatedAtMs,
          ]);
        }
      } finally {
        insert.free();
      }
      this.upsertMeta('monitoring_summary_cache_merge_gap_ms', String(mergeGapMs));
      this.upsertMeta('monitoring_summary_cache_session_count', String(sourceSessionCount));
      this.upsertMeta('monitoring_summary_cache_process_timeline_count', String(sourceProcessTimelineCount));
      this.upsertMeta('monitoring_summary_cache_session_max_end_ms', String(sourceSessionMaxEndMs));
      this.upsertMeta(
        'monitoring_summary_cache_process_timeline_max_end_ms',
        String(sourceProcessTimelineMaxEndMs),
      );
      this.upsertMeta('monitoring_summary_cache_updated_at_ms', String(updatedAtMs));
      this.upsertMeta('monitoring_summary_cache_cached_revision', sourceRevision);
      this.upsertMeta('monitoring_summary_cache_version', MONITORING_CACHE_VERSION);
      this.db.run('COMMIT');
      this.monitoringSummaryDataVersion = this.db.getDataVersion();
      this.flush();
      return {
        ok: true,
        rowCount: rows.length,
        sourceSessionCount,
        sourceProcessTimelineCount,
        sourceSessionMaxEndMs,
        sourceProcessTimelineMaxEndMs,
        mergeGapMs,
        updatedAtMs,
      };
    } catch (error) {
      try {
        this.db.run('ROLLBACK');
      } catch {
        // Ignore rollback failures.
      }
      throw error;
    }
  }

  rebuildDailyCaches() {
    let focusSourceCount = 0;
    let inputSourceCount = 0;
    const chunkSize = 1000;

    this.db.run('BEGIN IMMEDIATE TRANSACTION');
    try {
      this.db.run('DELETE FROM focus_daily_cache');
      this.db.run('DELETE FROM input_daily_cache');

      let lastFocusRowId = 0;
      while (true) {
        const focusRows = this.db.all(
          `
          SELECT rowid AS rowId, payload_json AS payloadJson
          FROM focus_sessions
          WHERE rowid > ?
          ORDER BY rowid ASC
          LIMIT ?
          `,
          [lastFocusRowId, chunkSize],
        );
        if (focusRows.length === 0) {
          break;
        }
        for (const row of focusRows) {
          const session = safeJsonParse(row.payloadJson, null);
          if (session) {
            this.writeFocusDailyCache(session);
            focusSourceCount += 1;
          }
          lastFocusRowId = Math.max(lastFocusRowId, Number(row.rowId) || lastFocusRowId);
        }
      }

      let lastInputRowId = 0;
      while (true) {
        const inputRows = this.db.all(
          `
          SELECT rowid AS rowId, payload_json AS payloadJson
          FROM input_activity_timeline
          WHERE rowid > ?
          ORDER BY rowid ASC
          LIMIT ?
          `,
          [lastInputRowId, chunkSize],
        );
        if (inputRows.length === 0) {
          break;
        }
        for (const row of inputRows) {
          const record = safeJsonParse(row.payloadJson, null);
          if (record) {
            this.writeInputDailyCache(record);
            inputSourceCount += 1;
          }
          lastInputRowId = Math.max(lastInputRowId, Number(row.rowId) || lastInputRowId);
        }
      }

      this.upsertMeta('daily_cache_version', DAILY_CACHE_VERSION);
      this.db.run('COMMIT');
      this.dailyCacheValidatedVersion = this.db.getDataVersion();
      this.flush();
      return {
        ok: true,
        focusSourceCount,
        inputSourceCount,
        focusDailyCache: this.db.all('SELECT COUNT(*) AS count FROM focus_daily_cache')[0]?.count ?? 0,
        inputDailyCache: this.db.all('SELECT COUNT(*) AS count FROM input_daily_cache')[0]?.count ?? 0,
      };
    } catch (error) {
      try {
        this.db.run('ROLLBACK');
      } catch {
        // Ignore rollback failures.
      }
      throw error;
    }
  }

  getStatus(options = {}) {
    const countRows = tableName => {
      const result = this.db.exec(`SELECT COUNT(*) AS count FROM ${tableName}`);
      return Number(result[0]?.values?.[0]?.[0] || 0);
    };
    const countDistinct = (tableName, columnName) => {
      const result = this.db.exec(`SELECT COUNT(DISTINCT ${columnName}) AS count FROM ${tableName}`);
      return Number(result[0]?.values?.[0]?.[0] || 0);
    };
    let sizeBytes = 0;
    try {
      sizeBytes = fs.existsSync(this.dbPath) ? fs.statSync(this.dbPath).size : 0;
    } catch {
      sizeBytes = 0;
    }
    const sessionCount = countRows('focus_sessions');
    const processTimelineCount = countRows('process_timeline');
    const inputTimelineCount = countRows('input_activity_timeline');
    const focusDailyCacheCount = countRows('focus_daily_cache');
    const inputDailyCacheCount = countRows('input_daily_cache');
    const monitoringSummaryCacheCount = countRows('monitoring_summary_cache');
    const cachedFocusSourceCount = countDistinct('focus_daily_cache', 'source_id');
    const cachedInputSourceCount = countDistinct('input_daily_cache', 'source_id');
    const validSessionCount = this.countValidFocusSources();
    const validInputCount = this.countValidInputSources();
    const missingFocusSourceCount = Number(this.db.all(`
      SELECT COUNT(*) AS count FROM focus_sessions AS source
      WHERE source.end_at_ms > source.start_at_ms AND source.duration_seconds > 0
        AND NOT EXISTS (SELECT 1 FROM focus_daily_cache AS cache WHERE cache.source_id = source.id)
    `)[0]?.count || 0);
    const missingInputSourceCount = Number(this.db.all(`
      SELECT COUNT(*) AS count FROM input_activity_timeline AS source
      WHERE source.bucket_end_ms > source.bucket_start_ms
        AND NOT EXISTS (SELECT 1 FROM input_daily_cache AS cache WHERE cache.source_id = source.id)
    `)[0]?.count || 0);
    const staleFocusSourceCount = Math.max(0, cachedFocusSourceCount - (validSessionCount - missingFocusSourceCount));
    const staleInputSourceCount = Math.max(0, cachedInputSourceCount - (validInputCount - missingInputSourceCount));
    const monitoringMergeGapMs = Math.max(0, toNumber(options.monitoringMergeGapSeconds, 0)) * 1000;
    const monitoringSummaryCache = this.getMonitoringSummaryCacheStatus(monitoringMergeGapMs);

    return {
      ok: true,
      dbPath: this.dbPath,
      schemaVersion: SCHEMA_VERSION,
      sizeBytes,
      counts: {
        sections: countRows('state_sections'),
        sessions: sessionCount,
        processTimeline: processTimelineCount,
        inputActivityTimeline: inputTimelineCount,
        focusDailyCache: focusDailyCacheCount,
        inputDailyCache: inputDailyCacheCount,
        monitoringSummaryCache: monitoringSummaryCacheCount,
        clipboardHistory: countRows('clipboard_history'),
      },
      cacheHealth: {
        focus: {
          sourceCount: validSessionCount,
          cachedSourceCount: cachedFocusSourceCount,
          missingSourceCount: missingFocusSourceCount,
          staleSourceCount: staleFocusSourceCount,
          ok: missingFocusSourceCount === 0 && staleFocusSourceCount === 0,
        },
        input: {
          sourceCount: validInputCount,
          cachedSourceCount: cachedInputSourceCount,
          missingSourceCount: missingInputSourceCount,
          staleSourceCount: staleInputSourceCount,
          ok: missingInputSourceCount === 0 && staleInputSourceCount === 0,
        },
        monitoringSummary: monitoringSummaryCache,
      },
    };
  }

  flush() {
    ensureDir(this.dataDirPath);
    if (this.db && typeof this.db.checkpoint === 'function') {
      this.db.checkpoint();
    }
  }
}

module.exports = {
  SQLITE_FILE_NAME,
  initializeSqliteEngine,
  createSqliteStateStore(dataDirPath, sectionKeys) {
    const store = new SqliteStateStore(dataDirPath, sectionKeys);
    store.open();
    return store;
  },
};
