// Formatting and aggregation run in the reporting worker, using its SQLite connection.
function createReportModel(appState, store) {
const DEFAULT_RENDERER_ACTIVITY_QUERY_LIMIT = 200000;
const DEFAULT_MONITORING_QUERY_LIMIT = 200000;
const DEFAULT_ANALYTICS_WINDOW_ITEM_LIMIT = 10;
const DEFAULT_RECORD_WINDOW_THRESHOLD_SECONDS = 60;
const DEFAULT_CATEGORY = '其他';
const ANALYTICS_CATEGORIES = ['学习', '娱乐', '社交', '休息', '其他'];
const ALL_HEATMAP_CATEGORIES = '全部性质';
const LEGACY_ALL_HEATMAP_CATEGORIES = '全部';
const getSqliteStateStore = () => store;
const getStatePath = () => store?.dataDirPath;
const persistState = () => true;
const addDiagnosticLog = () => {};
function normalizeRendererQueryLimit(value, fallback = DEFAULT_RENDERER_ACTIVITY_QUERY_LIMIT) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    return fallback;
  }
  return Math.max(1, Math.min(500000, Math.floor(parsed)));
}

function toFiniteTimeMs(value, fallback = 0) {
  const parsed = typeof value === 'string' ? new Date(value).getTime() : Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function toLocalDateKeyFromMs(value) {
  const time = toFiniteTimeMs(value, 0);
  if (time <= 0) {
    return '';
  }
  const date = new Date(time);
  return [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, '0'),
    String(date.getDate()).padStart(2, '0'),
  ].join('-');
}

function normalizeActivityRangePayload(payload = {}) {
  const nowMs = Date.now();
  const fallbackStartMs = nowMs - 24 * 60 * 60 * 1000;
  const startMs = toFiniteTimeMs(payload?.startMs, fallbackStartMs);
  const endMs = toFiniteTimeMs(payload?.endMs, nowMs);
  return {
    startMs: Math.min(startMs, endMs),
    endMs: Math.max(startMs, endMs),
    limit: normalizeRendererQueryLimit(payload?.limit),
  };
}

function mergeRowsById(storedRows, liveRows) {
  const map = new Map();
  for (const row of Array.isArray(storedRows) ? storedRows : []) {
    if (row?.id) {
      map.set(row.id, row);
    }
  }
  for (const row of Array.isArray(liveRows) ? liveRows : []) {
    if (row?.id) {
      map.set(row.id, row);
    }
  }
  return [...map.values()];
}

function recordOverlapsRange(record, startProp, endProp, range) {
  const startMs = toFiniteTimeMs(record?.[startProp], 0);
  const endMs = toFiniteTimeMs(record?.[endProp], startMs);
  return startMs < range.endMs && endMs > range.startMs;
}

function getActivityDataForRenderer(payload = {}) {
  const range = normalizeActivityRangePayload(payload);
  const included = new Set(Array.isArray(payload?.include)
    ? payload.include
    : ['sessions', 'processTimeline', 'inputActivityTimeline']);
  let stored = {
    sessions: [],
    processTimeline: [],
    inputActivityTimeline: [],
  };
  try {
    const store = getSqliteStateStore(getStatePath());
    if (included.size === 1 && included.has('sessions')) {
      stored.sessions = store.readFocusSessionsInRange(range.startMs, range.endMs);
    } else if (included.size > 0) {
      stored = store.readActivityRowsInRange(range.startMs, range.endMs, range.limit);
    }
  } catch (error) {
    addDiagnosticLog('error', 'SQLite activity range query failed', error instanceof Error ? error.message : String(error));
  }

  return {
    ok: true,
    range,
    sessions: included.has('sessions') ? mergeRowsById(
      stored.sessions,
      (appState.sessions || []).filter(item => recordOverlapsRange(item, 'startAt', 'endAt', range)),
    ) : [],
    processTimeline: included.has('processTimeline') ? mergeRowsById(
      stored.processTimeline,
      (appState.processTimeline || []).filter(item => recordOverlapsRange(item, 'startAt', 'endAt', range)),
    ) : [],
    inputActivityTimeline: included.has('inputActivityTimeline') ? mergeRowsById(
      stored.inputActivityTimeline,
      (appState.inputActivityTimeline || []).filter(item =>
        recordOverlapsRange(item, 'bucketStartAt', 'bucketEndAt', range),
      ),
    ) : [],
  };
}

function getActivityDateKeysForRenderer() {
  const dates = new Set();
  try {
    for (const key of getSqliteStateStore(getStatePath()).readActivityDateKeys()) {
      if (typeof key === 'string' && key) {
        dates.add(key);
      }
    }
  } catch (error) {
    addDiagnosticLog('error', 'SQLite activity date query failed', error instanceof Error ? error.message : String(error));
  }

  for (const session of appState.sessions || []) {
    const startKey = toLocalDateKeyFromMs(session.startAt);
    const endKey = toLocalDateKeyFromMs(session.endAt);
    if (startKey) dates.add(startKey);
    if (endKey) dates.add(endKey);
  }
  for (const record of appState.inputActivityTimeline || []) {
    const key = toLocalDateKeyFromMs(record.bucketStartAt);
    if (key) dates.add(key);
  }
  return [...dates].sort();
}

function normalizeDateKeyInput(value, fallbackDate = new Date()) {
  const raw = typeof value === 'string' ? value.trim() : '';
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
  if (match) {
    const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
    if (
      date.getFullYear() === Number(match[1]) &&
      date.getMonth() === Number(match[2]) - 1 &&
      date.getDate() === Number(match[3])
    ) {
      return raw;
    }
  }
  return toLocalDateKeyFromMs(fallbackDate.getTime());
}

function addDaysToDateKey(dateKey, days) {
  const startMs = startOfLocalDateKeyMs(dateKey);
  const date = new Date(startMs || Date.now());
  date.setDate(date.getDate() + days);
  return toLocalDateKeyFromMs(date.getTime());
}

function startOfLocalDateKeyMs(dateKey) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateKey || ''));
  if (!match) {
    return 0;
  }
  return new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3])).getTime();
}

function makeDateRangeMs(startDate, endDate) {
  const startMs = startOfLocalDateKeyMs(startDate);
  const end = new Date(startOfLocalDateKeyMs(endDate));
  end.setDate(end.getDate() + 1);
  return {
    startMs,
    endMs: end.getTime(),
  };
}

function eachDateKey(startDate, endDate) {
  const output = [];
  let cursor = startOfLocalDateKeyMs(startDate);
  const end = startOfLocalDateKeyMs(endDate);
  while (cursor > 0 && cursor <= end) {
    output.push(toLocalDateKeyFromMs(cursor));
    const next = new Date(cursor);
    next.setDate(next.getDate() + 1);
    cursor = next.getTime();
  }
  return output;
}

function resolveAnalyticsRow(row, profileMap) {
  const classificationKey = row.classificationKey;
  const profile = profileMap.get(classificationKey);
  return {
    classificationKey,
    displayName: profile?.displayName || row.displayName || classificationKey,
    objectType: profile?.objectType || row.objectType || 'AppWindow',
    processName: profile?.processName || row.processName || '',
    category: profile?.category || row.categoryAtThatTime || row.category || DEFAULT_CATEGORY,
  };
}

function aggregateFocusRows(rows, profileMap, mode, limit = DEFAULT_ANALYTICS_WINDOW_ITEM_LIMIT) {
  const totals = new Map();
  for (const row of rows) {
    const resolved = resolveAnalyticsRow(row, profileMap);
    const key = mode === 'category' ? resolved.category : resolved.displayName;
    totals.set(key, (totals.get(key) || 0) + Number(row.seconds || 0));
  }

  if (mode === 'category') {
    const known = ANALYTICS_CATEGORIES.map(category => ({
      name: category,
      seconds: Math.round(totals.get(category) || 0),
      minutes: Math.round((totals.get(category) || 0) / 60),
    }));
    const extra = [...totals.entries()]
      .filter(([name]) => !ANALYTICS_CATEGORIES.includes(name))
      .map(([name, seconds]) => ({
        name,
        seconds: Math.round(seconds),
        minutes: Math.round(seconds / 60),
      }));
    return [...known, ...extra].sort((a, b) => b.seconds - a.seconds || a.name.localeCompare(b.name, 'zh-CN-u-co-pinyin'));
  }

  return [...totals.entries()]
    .map(([name, seconds]) => ({
      name,
      seconds: Math.round(seconds),
      minutes: Math.round(seconds / 60),
    }))
    .sort((a, b) => b.seconds - a.seconds || a.name.localeCompare(b.name, 'zh-CN-u-co-pinyin'))
    .slice(0, Math.max(1, Math.floor(Number(limit) || DEFAULT_ANALYTICS_WINDOW_ITEM_LIMIT)));
}

function buildTrendFromFocusRows(rows, profileMap, mode, startDate, endDate, limit) {
  const dates = eachDateKey(startDate, endDate);
  const totalsByDate = new Map(dates.map(date => [date, 0]));
  const perDate = new Map(dates.map(date => [date, new Map()]));
  const seriesTotals = new Map();

  for (const row of rows) {
    if (!totalsByDate.has(row.dateKey)) {
      continue;
    }
    const resolved = resolveAnalyticsRow(row, profileMap);
    const key = mode === 'category' ? resolved.category : resolved.displayName;
    const seconds = Number(row.seconds || 0);
    totalsByDate.set(row.dateKey, (totalsByDate.get(row.dateKey) || 0) + seconds);
    const rowMap = perDate.get(row.dateKey);
    rowMap.set(key, (rowMap.get(key) || 0) + seconds);
    seriesTotals.set(key, (seriesTotals.get(key) || 0) + seconds);
  }

  const series =
    mode === 'category'
      ? ANALYTICS_CATEGORIES.map(category => ({
          key: category,
          name: category,
          totalSeconds: Math.round(seriesTotals.get(category) || 0),
        }))
      : [...seriesTotals.entries()]
          .map(([name, seconds]) => ({ key: name, name, totalSeconds: Math.round(seconds) }))
          .sort((a, b) => b.totalSeconds - a.totalSeconds || a.name.localeCompare(b.name, 'zh-CN-u-co-pinyin'))
          .slice(0, Math.max(1, Math.floor(Number(limit) || DEFAULT_ANALYTICS_WINDOW_ITEM_LIMIT)));
  const seriesKeyByName = new Map(series.map(item => [item.name, item.key]));

  const data = dates.map(date => {
    const output = {
      date: date.slice(5),
      totalMinutes: Math.round((totalsByDate.get(date) || 0) / 60),
    };
    for (const item of series) {
      output[item.key] = 0;
    }
    for (const [name, seconds] of perDate.get(date).entries()) {
      const key = seriesKeyByName.get(name);
      if (key) {
        output[key] = Math.round(seconds / 60);
      }
    }
    return output;
  });
  return { data, series };
}

function buildHeatmapFromFocusRows(rows, profileMap, heatmapCategory, endDate) {
  const startDate = addDaysToDateKey(endDate, -89);
  const dates = eachDateKey(startDate, endDate);
  const totals = new Map(dates.map(date => [date, 0]));
  for (const row of rows) {
    if (!totals.has(row.dateKey)) {
      continue;
    }
    const resolved = resolveAnalyticsRow(row, profileMap);
    if (
      heatmapCategory !== ALL_HEATMAP_CATEGORIES &&
      heatmapCategory !== LEGACY_ALL_HEATMAP_CATEGORIES &&
      resolved.category !== heatmapCategory
    ) {
      continue;
    }
    totals.set(row.dateKey, (totals.get(row.dateKey) || 0) + Number(row.seconds || 0));
  }
  return dates.map(date => {
    const seconds = Math.round(totals.get(date) || 0);
    return {
      date,
      seconds,
      minutes: Math.round(seconds / 60),
    };
  });
}

function buildFocusSegmentsForAnalytics(sessions, profileMap, range, mergeGapSeconds) {
  const segments = [];
  const coveredEnd = new Map();
  const sorted = (sessions || []).map(session => toMonitoringSegment(session,profileMap,'startAt','endAt'))
    .filter(Boolean).sort((a,b) => a.startMs - b.startMs || a.endMs - b.endMs || a.id.localeCompare(b.id));
  for (const segment of sorted) {
    const startMs = Math.max(segment.startMs,range.startMs,coveredEnd.get(segment.classificationKey) || -Infinity);
    const endMs = Math.min(segment.endMs,range.endMs);
    coveredEnd.set(segment.classificationKey,Math.max(coveredEnd.get(segment.classificationKey) || -Infinity,segment.endMs));
    if (endMs <= startMs) continue;
    const durationSeconds = segment.durationSeconds * (endMs - startMs) / (segment.endMs - segment.startMs);
    if (durationSeconds <= 0) continue;
    const part = {startMs,endMs,durationSeconds};
    const previous = segments[segments.length - 1];
    if (previous && previous.classificationKey === segment.classificationKey && (!previous.continuityId || !segment.continuityId || previous.continuityId === segment.continuityId) && startMs - previous.endMs <= mergeGapSeconds * 1000) {
      previous.endMs = Math.max(previous.endMs,endMs);
      previous.durationSeconds += durationSeconds;
      previous.parts.push(part);
    } else segments.push({...segment,startMs,endMs,durationSeconds,parts:[part]});
  }
  return segments;
}

function buildHourlyAnalytics(segments, range, mode, limit) {
  const startHour = new Date(range.startMs);
  startHour.setMinutes(0, 0, 0);
  const endHour = new Date(range.endMs);
  endHour.setMinutes(0, 0, 0);
  if (endHour.getTime() < range.endMs) {
    endHour.setHours(endHour.getHours() + 1);
  }
  const totals = aggregateFocusRows(
    segments.map(segment => ({
      ...segment,
      seconds: segment.durationSeconds,
    })),
    new Map(),
    mode,
    limit,
  );
  const series =
    mode === 'category'
      ? ANALYTICS_CATEGORIES.map(category => ({ key: category, name: category }))
      : totals.map((item, index) => ({ key: `series-${index}`, name: item.name }));
  const keyByName = new Map(series.map(item => [item.name, item.key]));
  const buckets = [];
  const hourLabelFormatter = new Intl.DateTimeFormat('zh-CN', {
    month: '2-digit', day: '2-digit', hour: '2-digit', hour12: false,
  });
  for (let cursor = startHour.getTime(); cursor < endHour.getTime(); cursor += 3600000) {
    const row = {
      hour: hourLabelFormatter.format(new Date(cursor)),
      timestamp: cursor,
      totalMinutes: 0,
    };
    for (const item of series) {
      row[item.key] = 0;
    }
    buckets.push(row);
  }
  for (const original of segments) {
    for (const part of original.parts || [original]) {
    const segment = {...original,...part};
    const firstBucketMs = startHour.getTime();
    const firstIndex = Math.max(0, Math.floor((segment.startMs - firstBucketMs) / 3600000));
    const lastIndex = Math.min(buckets.length - 1, Math.ceil((segment.endMs - firstBucketMs) / 3600000) - 1);
    for (let index = firstIndex; index <= lastIndex; index += 1) {
      const bucket = buckets[index];
      const bucketStart = Number(bucket.timestamp);
      const bucketEnd = bucketStart + 3600000;
      const overlapStart = Math.max(segment.startMs, bucketStart);
      const overlapEnd = Math.min(segment.endMs, bucketEnd);
      if (overlapEnd <= overlapStart) {
        continue;
      }
      const spanMs = Math.max(1, segment.endMs - segment.startMs);
      const minutes = (segment.durationSeconds * ((overlapEnd - overlapStart) / spanMs)) / 60;
      bucket.totalMinutes = Number(bucket.totalMinutes) + minutes;
      const name = mode === 'category' ? segment.category : segment.displayName;
      const key = keyByName.get(name);
      if (key) {
        bucket[key] = Number(bucket[key] || 0) + minutes;
      }
    }
  }
  }
  return {
    data: buckets.map(bucket => {
      const row = { ...bucket, totalMinutes: Math.round(Number(bucket.totalMinutes)) };
      for (const item of series) {
        row[item.key] = Math.round(Number(row[item.key] || 0));
      }
      return row;
    }),
    series,
  };
}

function buildStreamingFocusAnalytics(store, profileMap, range, mergeGapSeconds, windowLimit, timelineLimit, dailyRows) {
  const windowNames = aggregateFocusRows(dailyRows,profileMap,'window',windowLimit).map(row => row.name);
  const categorySeries = ANALYTICS_CATEGORIES.map(name => ({key:name,name}));
  const windowSeries = windowNames.map((name,index) => ({key:`series-${index}`,name}));
  const windowKeyByName = new Map(windowSeries.map(series => [series.name,series.key]));
  const gridDate = new Date(range.startMs);
  gridDate.setMinutes(0,0,0);
  const gridStart = gridDate.getTime();
  const hours = Math.max(1,Math.ceil((range.endMs - gridStart) / 3600000));
  const bucketHours = Math.max(1,Math.ceil(hours / 2048));
  const bucketMs = bucketHours * 3600000;
  const formatter = new Intl.DateTimeFormat('zh-CN',{month:'2-digit',day:'2-digit',hour:'2-digit',hour12:false});
  const makeRows = series => Array.from({length:Math.ceil((range.endMs-gridStart)/bucketMs)},(_,index) => {
    const timestamp = gridStart + index * bucketMs;
    return Object.assign({hour:formatter.format(new Date(timestamp)),timestamp,totalMinutes:0},Object.fromEntries(series.map(item => [item.key,0])));
  });
  const categories = makeRows(categorySeries);
  const windows = makeRows(windowSeries);
  const covered = new Map();
  const latestLimit = Math.max(1,Math.min(500,Number(timelineLimit) || 80));
  const latest = [];
  const continuousByKey = new Map();
  let prefixEnds = [];
  let longest = 0;
  const compareLatest = (a,b) => a.startMs-b.startMs || a.endMs-b.endMs;
  const retainLatest = item => {
    if (latest.length < latestLimit) {
      latest.push(item);
      for (let child=latest.length-1;child>0;) {
        const parent = (child-1)>>1;
        if (compareLatest(latest[child],latest[parent])>=0) break;
        [latest[parent],latest[child]] = [latest[child],latest[parent]]; child=parent;
      }
    } else if (compareLatest(item,latest[0])>0) {
      latest[0]=item;
      for (let parent=0;;) {
        let child=parent*2+1;
        if (child>=latest.length) break;
        if (child+1<latest.length && compareLatest(latest[child+1],latest[child])<0) child+=1;
        if (compareLatest(latest[parent],latest[child])<=0) break;
        [latest[parent],latest[child]]=[latest[child],latest[parent]]; parent=child;
      }
    }
  };
  const finish = continuous => {
    if (!continuous) return;
    longest = Math.max(longest,(continuous.endMs-continuous.startMs)/1000);
    retainLatest(continuous);
  };
  for (const session of store.iterateFocusSessionsInRange(range.startMs,range.endMs)) {
    const segment = toMonitoringSegment(session,profileMap,'startAt','endAt');
    if (!segment || segment.durationSeconds <= 0) continue;
    const startMs = Math.max(segment.startMs,range.startMs,covered.get(segment.classificationKey) ?? -Infinity);
    const endMs = Math.min(segment.endMs,range.endMs);
    covered.set(segment.classificationKey,Math.max(covered.get(segment.classificationKey) ?? -Infinity,segment.endMs));
    if (endMs <= startMs) continue;
    const density = segment.durationSeconds / Math.max(1,segment.endMs-segment.startMs);
    const seconds = density * (endMs-startMs);
    const continuous = continuousByKey.get(segment.classificationKey);
    const sameContinuity = !continuous?.continuityId || !segment.continuityId || continuous.continuityId === segment.continuityId;
    const foreignEnd = prefixEnds.find(entry => entry.key !== segment.classificationKey)?.endMs ?? -Infinity;
    const gapBlocked = continuous && startMs > continuous.endMs && foreignEnd > continuous.endMs;
    if (continuous && sameContinuity && !gapBlocked && startMs-continuous.endMs <= mergeGapSeconds*1000) {
      continuous.endMs = Math.max(continuous.endMs,endMs);
      continuous.durationSeconds += seconds;
    } else {
      finish(continuous);
      continuousByKey.set(segment.classificationKey,{...segment,startMs,endMs,durationSeconds:seconds});
    }
    const existingEnd = prefixEnds.find(entry => entry.key === segment.classificationKey)?.endMs ?? -Infinity;
    prefixEnds = [...prefixEnds.filter(entry => entry.key !== segment.classificationKey),{key:segment.classificationKey,endMs:Math.max(existingEnd,segment.endMs)}]
      .sort((a,b) => b.endMs-a.endMs).slice(0,2);
    const first = Math.max(0,Math.floor((startMs-gridStart)/bucketMs));
    const last = Math.min(categories.length-1,Math.ceil((endMs-gridStart)/bucketMs)-1);
    for (let index=first;index<=last;index+=1) {
      const overlap = Math.max(0,Math.min(endMs,gridStart+(index+1)*bucketMs)-Math.max(startMs,gridStart+index*bucketMs));
      const minutes = density*overlap/60;
      categories[index].totalMinutes += minutes;
      windows[index].totalMinutes += minutes;
      if (segment.category in categories[index]) categories[index][segment.category] += minutes;
      const key = windowKeyByName.get(segment.displayName);
      if (key) windows[index][key] += minutes;
    }
  }
  for (const continuous of continuousByKey.values()) finish(continuous);
  const roundRows = (rows,series) => rows.map(row => {
    const output = {...row,totalMinutes:Math.round(row.totalMinutes)};
    for (const item of series) output[item.key] = Math.round(row[item.key]);
    return output;
  });
  return {
    category:{data:roundRows(categories,categorySeries),series:categorySeries,bucketSeconds:bucketMs/1000},
    window:{data:roundRows(windows,windowSeries),series:windowSeries,bucketSeconds:bucketMs/1000},
    latest:latest.filter(Boolean),longest,
  };
}

function buildTimelineAnalytics(segments, powerEvents, range, limit) {
  const focusItems = segments.map(segment => ({
    id: segment.id,
    type: 'focus',
    label: segment.displayName,
    detail: `${segment.objectType} / ${formatSecondsForRenderer(segment.durationSeconds)}`,
    category: segment.category,
    startMs: segment.startMs,
    endMs: segment.endMs,
    durationSeconds: Math.round(segment.durationSeconds),
  }));
  const powerItems = (powerEvents || [])
    .map(event => ({
      event,
      occurredMs: toFiniteTimeMs(event.occurredAt, 0),
    }))
    .filter(({event,occurredMs}) => {
      const endMs = event.endAt ? toFiniteTimeMs(event.endAt,occurredMs) : occurredMs;
      return endMs > occurredMs ? occurredMs < range.endMs && endMs > range.startMs : occurredMs >= range.startMs && occurredMs < range.endMs;
    })
    .map(({ event, occurredMs }) => ({
      id: event.id,
      type: 'power',
      label: event.eventType,
      detail: event.detail,
      startMs: Math.max(occurredMs,range.startMs),
      endMs: Math.min(event.endAt ? toFiniteTimeMs(event.endAt,occurredMs) : occurredMs,range.endMs),
      durationSeconds: event.endAt
        ? Math.max(0,Math.min(toFiniteTimeMs(event.endAt,occurredMs),range.endMs)-Math.max(occurredMs,range.startMs))/1000
        : 0,
      markerColor: event.markerColor,
    }));
  return [...focusItems, ...powerItems]
    .sort((a, b) => b.startMs - a.startMs || b.endMs - a.endMs)
    .slice(0, Math.max(1, Math.floor(Number(limit) || 80)));
}

function formatSecondsForRenderer(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const rest = total % 60;
  if (hours > 0) {
    return `${hours}小时${minutes}分`;
  }
  if (minutes > 0) {
    return `${minutes}分${rest}秒`;
  }
  return `${rest}秒`;
}

function mergeKeyCountMaps(target, incoming) {
  const next = { ...target };
  for (const [key, value] of Object.entries(incoming || {})) {
    const parsed = Number(value);
    if (Number.isFinite(parsed) && parsed > 0) {
      next[key] = (next[key] || 0) + Math.floor(parsed);
    }
  }
  return next;
}

function getInputMetricValue(row, metric) {
  return Number(row?.[metric] || 0);
}

function buildInputAnalytics(inputRows, focusSecondsByKey, startDate, endDate, metric, limit) {
  const aggregateMap = new Map();
  const trendTotals = new Map(eachDateKey(startDate, endDate).map(date => [date, 0]));
  const totals = {
    keyPresses: 0,
    leftClicks: 0,
    rightClicks: 0,
    middleClicks: 0,
    sideBackClicks: 0,
    sideForwardClicks: 0,
    totalClicks: 0,
    scrollTicks: 0,
    mouseMovePixels: 0,
    keyCounts: {},
  };

  for (const row of inputRows) {
    const key = row.classificationKey;
    const existing = aggregateMap.get(key) || {
      classificationKey: key,
      displayName: row.displayName || key,
      objectType: row.objectType || 'AppWindow',
      processName: row.processName || '',
      keyPresses: 0,
      leftClicks: 0,
      rightClicks: 0,
      middleClicks: 0,
      sideBackClicks: 0,
      sideForwardClicks: 0,
      totalClicks: 0,
      scrollTicks: 0,
      mouseMovePixels: 0,
      keyCounts: {},
      focusSeconds: focusSecondsByKey.get(key) || 0,
      lastAt: '',
    };
    existing.keyPresses += Number(row.keyPresses || 0);
    existing.leftClicks += Number(row.leftClicks || 0);
    existing.rightClicks += Number(row.rightClicks || 0);
    existing.middleClicks += Number(row.middleClicks || 0);
    existing.sideBackClicks += Number(row.sideBackClicks || 0);
    existing.sideForwardClicks += Number(row.sideForwardClicks || 0);
    existing.totalClicks =
      existing.leftClicks +
      existing.rightClicks +
      existing.middleClicks +
      existing.sideBackClicks +
      existing.sideForwardClicks;
    existing.scrollTicks += Number(row.scrollTicks || 0);
    existing.mouseMovePixels += Number(row.mouseMovePixels || 0);
    existing.keyCounts = mergeKeyCountMaps(existing.keyCounts, row.keyCounts);
    if (!existing.lastAt || Number(row.lastAtMs || 0) > toFiniteTimeMs(existing.lastAt, 0)) {
      existing.lastAt = new Date(Number(row.lastAtMs || 0)).toISOString();
    }
    aggregateMap.set(key, existing);

    totals.keyPresses += Number(row.keyPresses || 0);
    totals.leftClicks += Number(row.leftClicks || 0);
    totals.rightClicks += Number(row.rightClicks || 0);
    totals.middleClicks += Number(row.middleClicks || 0);
    totals.sideBackClicks += Number(row.sideBackClicks || 0);
    totals.sideForwardClicks += Number(row.sideForwardClicks || 0);
    totals.scrollTicks += Number(row.scrollTicks || 0);
    totals.mouseMovePixels += Number(row.mouseMovePixels || 0);
    totals.keyCounts = mergeKeyCountMaps(totals.keyCounts, row.keyCounts);
    trendTotals.set(row.dateKey, (trendTotals.get(row.dateKey) || 0) + getInputMetricValue(row, metric));
  }
  totals.totalClicks =
    totals.leftClicks +
    totals.rightClicks +
    totals.middleClicks +
    totals.sideBackClicks +
    totals.sideForwardClicks;

  const rows = [...aggregateMap.values()]
    .sort((a, b) => getInputMetricValue(b, metric) - getInputMetricValue(a, metric) || a.displayName.localeCompare(b.displayName, 'zh-CN-u-co-pinyin'))
    .slice(0, Math.max(1, Math.floor(Number(limit) || DEFAULT_ANALYTICS_WINDOW_ITEM_LIMIT)));
  const trend = [...trendTotals.entries()].map(([date, value]) => ({
    date,
    label: date.slice(5),
    value: Math.round(value),
  }));

  return { rows, totals, trend };
}

function getAnalyticsSummaryForRenderer(payload = {}) {
  const today = toLocalDateKeyFromMs(Date.now());
  const startDate = normalizeDateKeyInput(payload?.startDate, new Date());
  const endDate = normalizeDateKeyInput(payload?.endDate, new Date(startOfLocalDateKeyMs(startDate) || Date.now()));
  const safeStartDate = startOfLocalDateKeyMs(startDate) <= startOfLocalDateKeyMs(endDate) ? startDate : endDate;
  const safeEndDate = startOfLocalDateKeyMs(startDate) <= startOfLocalDateKeyMs(endDate) ? endDate : startDate;
  const heatmapCategory = typeof payload?.heatmapCategory === 'string' ? payload.heatmapCategory : '学习';
  const inputMetric = typeof payload?.inputMetric === 'string' ? payload.inputMetric : 'keyPresses';
  const windowLimit = normalizeRendererQueryLimit(payload?.windowLimit, DEFAULT_ANALYTICS_WINDOW_ITEM_LIMIT);
  const range = makeDateRangeMs(safeStartDate, safeEndDate);
  const heatmapStartDate = addDaysToDateKey(safeEndDate || today, -89);
  const store = getSqliteStateStore(getStatePath());

  try {
    persistState();
  } catch {
    // A stale cache is still preferable to failing the analytics view.
  }

  const profileMap = getProfileMapForState();
  const focusRowsForCharts = store.readFocusDailyCache(
    safeStartDate < heatmapStartDate ? safeStartDate : heatmapStartDate,
    safeEndDate,
  );
  const selectedFocusRows = focusRowsForCharts.filter(row => row.dateKey >= safeStartDate && row.dateKey <= safeEndDate);
  const focusSecondsByKey = new Map();
  for (const row of selectedFocusRows) {
    focusSecondsByKey.set(row.classificationKey, (focusSecondsByKey.get(row.classificationKey) || 0) + Number(row.seconds || 0));
  }
  const streamed = buildStreamingFocusAnalytics(store,profileMap,range,
    appState.preferences?.recordWindowThresholdSeconds ?? DEFAULT_RECORD_WINDOW_THRESHOLD_SECONDS,
    Math.min(100,windowLimit),payload?.timelineLimit || 80,selectedFocusRows);
  const inputRows = store.readInputDailySummary(safeStartDate, safeEndDate);

  return {
    ok: true,
    range: {
      startDate: safeStartDate,
      endDate: safeEndDate,
      startMs: range.startMs,
      endMs: range.endMs,
    },
    focus: {
      distribution: {
        category: aggregateFocusRows(selectedFocusRows, profileMap, 'category', windowLimit),
        window: aggregateFocusRows(selectedFocusRows, profileMap, 'window', windowLimit),
      },
      trend: {
        category: buildTrendFromFocusRows(selectedFocusRows, profileMap, 'category', safeStartDate, safeEndDate, windowLimit),
        window: buildTrendFromFocusRows(selectedFocusRows, profileMap, 'window', safeStartDate, safeEndDate, windowLimit),
      },
      heatmap: buildHeatmapFromFocusRows(focusRowsForCharts, profileMap, heatmapCategory, safeEndDate),
      hourly: {
        category: streamed.category,
        window: streamed.window,
      },
      timelineItems: buildTimelineAnalytics(streamed.latest, appState.powerEvents, range, payload?.timelineLimit || 80),
      metrics: {
        objectCount: new Set(selectedFocusRows.map(row => row.classificationKey)).size,
        longestContinuousFocusSeconds: Math.round(
          streamed.longest,
        ),
      },
    },
    input: buildInputAnalytics(inputRows, focusSecondsByKey, safeStartDate, safeEndDate, inputMetric, windowLimit),
  };
}

function getProfileMapForState() {
  return new Map((appState.profiles || []).map(profile => [profile.classificationKey, profile]));
}

function resolveMonitoringProfile(profileMap, classificationKey, fallback = {}) {
  const profile = profileMap.get(classificationKey);
  return {
    id: profile?.id || fallback.profileId || `profile-${classificationKey}`,
    classificationKey,
    displayName: profile?.displayName || fallback.displayName || classificationKey,
    objectType: profile?.objectType || fallback.objectType || 'AppWindow',
    processName: profile?.processName || fallback.processName || '',
    category: profile?.category || fallback.categoryAtThatTime || fallback.category || DEFAULT_CATEGORY,
  };
}

function getActivityDurationSeconds(record, startProp, endProp) {
  const span = Math.max(0,(toFiniteTimeMs(record?.[endProp],0) - toFiniteTimeMs(record?.[startProp],0)) / 1000);
  const explicit = Number(record?.durationSeconds);
  return record?.durationSeconds !== undefined && record?.durationSeconds !== null && Number.isFinite(explicit) && explicit >= 0
    ? Math.min(span,explicit) : span;
}

function toMonitoringSegment(record, profileMap, startProp, endProp) {
  if (!record || typeof record.classificationKey !== 'string') {
    return null;
  }
  const startMs = toFiniteTimeMs(record[startProp], 0);
  const endMs = toFiniteTimeMs(record[endProp], startMs);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
    return null;
  }
  const resolved = resolveMonitoringProfile(profileMap, record.classificationKey, record);
  return {
    id: typeof record.id === 'string' ? record.id : `${record.classificationKey}-${startMs}`,
    classificationKey: record.classificationKey,
    displayName: resolved.displayName,
    objectType: resolved.objectType,
    processName: resolved.processName,
    category: resolved.category,
    startMs,
    endMs,
    durationSeconds: getActivityDurationSeconds(record, startProp, endProp),
    continuityId: record.continuityId,
  };
}

function mergeAdjacentMonitoringSegments(segments, maxGapSeconds = 0) {
  const maxGapMs = Math.max(0, Number(maxGapSeconds) || 0) * 1000;
  const merged = [];
  for (const segment of [...segments].sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs)) {
    const previous = merged[merged.length - 1];
    const gapMs = previous ? Math.max(0, segment.startMs - previous.endMs) : Number.POSITIVE_INFINITY;
    if (!previous || previous.classificationKey !== segment.classificationKey || gapMs > maxGapMs) {
      merged.push({ ...segment });
      continue;
    }
    previous.durationSeconds += segment.durationSeconds * Math.max(0, segment.endMs - Math.max(previous.endMs,segment.startMs)) / Math.max(1,segment.endMs - segment.startMs);
    previous.endMs = Math.max(previous.endMs, segment.endMs);
  }
  return merged;
}

function buildMonitoringRowsForRenderer(stateLike, scope, options = {}) {
  const profileMap = getProfileMapForState();
  const assignmentMap = new Map((appState.processTagAssignments || []).map(item => [item.classificationKey, item]));
  const mergeGapSeconds = Math.max(0, Number(options.mergeGapSeconds) || 0);
  const rows = new Map();

  const ensureRow = (classificationKey, segment) => {
    const resolved = resolveMonitoringProfile(profileMap, classificationKey, segment);
    const existing = rows.get(classificationKey);
    if (existing) {
      existing.displayName = resolved.displayName;
      existing.objectType = resolved.objectType;
      existing.processName = resolved.processName;
      existing.category = resolved.category;
      return existing;
    }
    const next = {
      classificationKey,
      profileId: resolved.id,
      displayName: resolved.displayName,
      objectType: resolved.objectType,
      processName: resolved.processName,
      totalVisible: 0,
      focusTime: 0,
      lastFocus: '',
      longestContinuousFocus: 0,
      category: resolved.category,
    };
    rows.set(classificationKey, next);
    return next;
  };

  const presenceSegments = mergeAdjacentMonitoringSegments(
    (stateLike.processTimeline || [])
      .map(record => toMonitoringSegment(record, profileMap, 'startAt', 'endAt'))
      .filter(Boolean),
    mergeGapSeconds,
  );
  for (const segment of presenceSegments) {
    const row = ensureRow(segment.classificationKey, segment);
    row.totalVisible += segment.durationSeconds;
  }

  const focusSegments = mergeAdjacentMonitoringSegments(
    (stateLike.sessions || [])
      .map(record => toMonitoringSegment(record, profileMap, 'startAt', 'endAt'))
      .filter(Boolean),
    mergeGapSeconds,
  );
  for (const segment of focusSegments) {
    const row = ensureRow(segment.classificationKey, segment);
    row.focusTime += segment.durationSeconds;
    row.longestContinuousFocus = Math.max(row.longestContinuousFocus, segment.durationSeconds);
    const lastFocusIso = new Date(segment.endMs).toISOString();
    row.lastFocus =
      !row.lastFocus || toFiniteTimeMs(row.lastFocus, 0) < segment.endMs ? lastFocusIso : row.lastFocus;
  }

  const runtimeMap = new Map((appState.currentProcessRuntimeStats || []).map(item => [item.classificationKey, item]));
  for (const classificationKey of appState.currentProcessKeys || []) {
    const runtime = runtimeMap.get(classificationKey);
    const profile = profileMap.get(classificationKey);
    if (!runtime && !profile) {
      continue;
    }
    const row = ensureRow(classificationKey, runtime || profile || {});
    row.totalVisible = Math.max(row.totalVisible, Number(runtime?.totalVisibleSeconds) || 0);
    row.focusTime = Math.max(row.focusTime, Number(runtime?.totalFocusSeconds) || 0);
    row.longestContinuousFocus = Math.max(
      row.longestContinuousFocus,
      Number(runtime?.longestContinuousFocusSeconds) || 0,
    );
    if (runtime?.lastFocusAt && toFiniteTimeMs(runtime.lastFocusAt, 0) > toFiniteTimeMs(row.lastFocus, 0)) {
      row.lastFocus = runtime.lastFocusAt;
    }
  }

  for (const stat of appState.windowStats || []) {
    if (rows.has(stat.classificationKey)) {
      continue;
    }
    const row = ensureRow(stat.classificationKey, stat);
    row.totalVisible = Number(stat.totalVisibleSeconds) || 0;
    row.focusTime = Number(stat.focusSeconds) || 0;
    row.lastFocus = typeof stat.lastFocusAt === 'string' ? stat.lastFocusAt : '';
    row.longestContinuousFocus = Number(stat.longestContinuousFocusSeconds) || 0;
  }

  for (const row of rows.values()) {
    row.totalVisible = Math.round(Math.max(row.totalVisible, row.focusTime));
    row.focusTime = Math.round(row.focusTime);
    row.longestContinuousFocus = Math.round(row.longestContinuousFocus);
    const assignment = assignmentMap.get(row.classificationKey);
    if (assignment) {
      row.tagId = assignment.tagId;
    }
  }

  const output = [...rows.values()];
  if (scope === 'current') {
    const currentKeys = new Set(appState.currentProcessKeys || []);
    return output.filter(row => currentKeys.has(row.classificationKey));
  }
  return output;
}

function buildMonitoringTagStatsForRenderer(rows) {
  const tagSet = new Set((appState.processTags || []).map(tag => tag.id));
  const stats = new Map();
  const ensure = (tagId) => {
    const existing = stats.get(tagId);
    if (existing) {
      return existing;
    }
    const next = {
      tagId,
      totalVisibleSeconds: 0,
      focusSeconds: 0,
      lastFocusAt: '',
      longestContinuousFocusSeconds: 0,
    };
    stats.set(tagId, next);
    return next;
  };
  for (const row of rows) {
    if (!row.tagId || !tagSet.has(row.tagId)) {
      continue;
    }
    const stat = ensure(row.tagId);
    stat.totalVisibleSeconds += row.totalVisible;
    stat.focusSeconds += row.focusTime;
    stat.longestContinuousFocusSeconds = Math.max(stat.longestContinuousFocusSeconds, row.longestContinuousFocus);
    if (row.lastFocus && toFiniteTimeMs(row.lastFocus, 0) > toFiniteTimeMs(stat.lastFocusAt, 0)) {
      stat.lastFocusAt = row.lastFocus;
    }
  }
  return [...stats.values()].map(stat => ({
    ...stat,
    totalVisibleSeconds: Math.round(Math.max(stat.totalVisibleSeconds, stat.focusSeconds)),
    focusSeconds: Math.round(stat.focusSeconds),
    longestContinuousFocusSeconds: Math.round(stat.longestContinuousFocusSeconds),
  }));
}

function normalizeMonitoringPage(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    return 1;
  }
  return Math.max(1, Math.floor(parsed));
}

function normalizeMonitoringPageSize(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    return 150;
  }
  return Math.max(20, Math.min(500, Math.floor(parsed)));
}

function normalizeMonitoringSort(payloadSort, fallback) {
  const validKeys = new Set([
    'displayName',
    'objectType',
    'processName',
    'category',
    'tag',
    'totalVisible',
    'focusTime',
    'lastFocus',
    'longestContinuousFocus',
  ]);
  const key = validKeys.has(payloadSort?.key) ? payloadSort.key : fallback.key;
  const direction = payloadSort?.direction === 'asc' || payloadSort?.direction === 'desc'
    ? payloadSort.direction
    : fallback.direction;
  return { key, direction };
}

function getMonitoringRowTagName(row, tagMap) {
  if (!row?.tagId) {
    return '';
  }
  return tagMap.get(row.tagId)?.name || '';
}

const monitoringSortCollator = new Intl.Collator('zh-CN-u-co-pinyin', { sensitivity: 'base' });

function compareMonitoringRowsForRenderer(a, b, sort, tagMap) {
  const compareString = (left, right) => monitoringSortCollator.compare(String(left || ''), String(right || ''));
  let result = 0;
  switch (sort.key) {
    case 'displayName':
      result = compareString(a.displayName, b.displayName);
      break;
    case 'objectType':
      result = compareString(a.objectType, b.objectType);
      break;
    case 'processName':
      result = compareString(a.processName, b.processName);
      break;
    case 'category':
      result = compareString(a.category, b.category);
      break;
    case 'tag':
      result = compareString(getMonitoringRowTagName(a, tagMap), getMonitoringRowTagName(b, tagMap));
      break;
    case 'totalVisible':
      result = Number(a.totalVisible || 0) - Number(b.totalVisible || 0);
      break;
    case 'focusTime':
      result = Number(a.focusTime || 0) - Number(b.focusTime || 0);
      break;
    case 'lastFocus':
      result = toFiniteTimeMs(a.lastFocus, 0) - toFiniteTimeMs(b.lastFocus, 0);
      break;
    case 'longestContinuousFocus':
      result = Number(a.longestContinuousFocus || 0) - Number(b.longestContinuousFocus || 0);
      break;
    default:
      result = 0;
  }
  if (result === 0) {
    result = compareString(a.displayName, b.displayName);
  }
  if (result === 0) {
    result = compareString(a.classificationKey, b.classificationKey);
  }
  return sort.direction === 'asc' ? result : -result;
}

function paginateMonitoringRows(rows, page, pageSize) {
  const safePage = normalizeMonitoringPage(page);
  const safePageSize = normalizeMonitoringPageSize(pageSize);
  const startIndex = (safePage - 1) * safePageSize;
  return rows.slice(startIndex, startIndex + safePageSize);
}

function buildMonitoringRowsFromAggregates(aggregateRows) {
  const profileMap = getProfileMapForState();
  const assignmentMap = new Map((appState.processTagAssignments || []).map(item => [item.classificationKey, item]));
  const rows = new Map();

  const ensureRow = (classificationKey, fallback = {}) => {
    const key = typeof classificationKey === 'string' ? classificationKey : '';
    if (!key) {
      return null;
    }
    const existing = rows.get(key);
    if (existing) {
      return existing;
    }
    const resolved = resolveMonitoringProfile(profileMap, key, fallback);
    const next = {
      classificationKey: key,
      profileId: resolved.id,
      displayName: resolved.displayName,
      objectType: resolved.objectType,
      processName: resolved.processName,
      totalVisible: 0,
      focusTime: 0,
      lastFocus: '',
      longestContinuousFocus: 0,
      category: resolved.category,
    };
    rows.set(key, next);
    return next;
  };

  for (const aggregate of Array.isArray(aggregateRows) ? aggregateRows : []) {
    const row = ensureRow(aggregate.classificationKey, aggregate);
    if (!row) {
      continue;
    }
    const resolved = resolveMonitoringProfile(profileMap, aggregate.classificationKey, aggregate);
    row.displayName = resolved.displayName;
    row.objectType = resolved.objectType;
    row.processName = resolved.processName;
    row.category = resolved.category;
    row.totalVisible = Math.max(row.totalVisible, Number(aggregate.totalVisible) || 0);
    row.focusTime = Math.max(row.focusTime, Number(aggregate.focusTime) || 0);
    row.longestContinuousFocus = Math.max(
      row.longestContinuousFocus,
      Number(aggregate.longestContinuousFocus) || 0,
    );
    const lastFocusMs = Number(aggregate.lastFocusMs) || 0;
    if (lastFocusMs > 0 && lastFocusMs > toFiniteTimeMs(row.lastFocus, 0)) {
      row.lastFocus = new Date(lastFocusMs).toISOString();
    }
  }

  const runtimeMap = new Map((appState.currentProcessRuntimeStats || []).map(item => [item.classificationKey, item]));
  for (const classificationKey of appState.currentProcessKeys || []) {
    const runtime = runtimeMap.get(classificationKey);
    const profile = profileMap.get(classificationKey);
    if (!runtime && !profile) {
      continue;
    }
    const row = ensureRow(classificationKey, runtime || profile || {});
    if (!row) {
      continue;
    }
    row.totalVisible = Math.max(row.totalVisible, Number(runtime?.totalVisibleSeconds) || 0);
    row.focusTime = Math.max(row.focusTime, Number(runtime?.totalFocusSeconds) || 0);
    row.longestContinuousFocus = Math.max(
      row.longestContinuousFocus,
      Number(runtime?.longestContinuousFocusSeconds) || 0,
    );
    if (runtime?.lastFocusAt && toFiniteTimeMs(runtime.lastFocusAt, 0) > toFiniteTimeMs(row.lastFocus, 0)) {
      row.lastFocus = runtime.lastFocusAt;
    }
  }

  for (const stat of appState.windowStats || []) {
    if (rows.has(stat.classificationKey)) {
      continue;
    }
    const row = ensureRow(stat.classificationKey, stat);
    if (!row) {
      continue;
    }
    row.totalVisible = Number(stat.totalVisibleSeconds) || 0;
    row.focusTime = Number(stat.focusSeconds) || 0;
    row.lastFocus = typeof stat.lastFocusAt === 'string' ? stat.lastFocusAt : '';
    row.longestContinuousFocus = Number(stat.longestContinuousFocusSeconds) || 0;
  }

  for (const row of rows.values()) {
    row.totalVisible = Math.round(Math.max(row.totalVisible, row.focusTime));
    row.focusTime = Math.round(row.focusTime);
    row.longestContinuousFocus = Math.round(row.longestContinuousFocus);
    const assignment = assignmentMap.get(row.classificationKey);
    if (assignment) {
      row.tagId = assignment.tagId;
    }
  }

  return [...rows.values()];
}

function getMonitoringSummaryForRenderer(payload = {}) {
  const page = normalizeMonitoringPage(payload?.page);
  const pageSize = normalizeMonitoringPageSize(payload?.pageSize);
  const requestedScope = payload?.scope === 'current' ? 'current' : 'history';
  const activeSort = normalizeMonitoringSort(payload?.sort, { key: 'lastFocus', direction: 'desc' });
  const tagMap = new Map((appState.processTags || []).map(tag => [tag.id, tag]));
  const mergeGapSeconds = appState.preferences?.recordWindowThresholdSeconds ?? DEFAULT_RECORD_WINDOW_THRESHOLD_SECONDS;
  const currentKeySet = new Set(appState.currentProcessKeys || []);
  let allRows = [];
  try {
    const aggregateRows = getSqliteStateStore(getStatePath()).readMonitoringAggregateRows(
      mergeGapSeconds,
      requestedScope === 'current' ? { classificationKeys: [...currentKeySet] } : {},
    );
    allRows = buildMonitoringRowsFromAggregates(aggregateRows);
  } catch (error) {
    throw error;
  }

  const scopedRows = requestedScope === 'current'
    ? allRows.filter(row => currentKeySet.has(row.classificationKey))
    : allRows;
  const sortedRows = scopedRows.sort((a, b) => compareMonitoringRowsForRenderer(a, b, activeSort, tagMap));
  const pagedRows = paginateMonitoringRows(sortedRows, page, pageSize);

  return {
    ok: true,
    historyRows: requestedScope === 'history' ? pagedRows : [],
    currentRows: requestedScope === 'current' ? pagedRows : [],
    historyTotal: requestedScope === 'history' ? sortedRows.length : 0,
    currentTotal: requestedScope === 'current' ? sortedRows.length : 0,
    page,
    pageSize,
    tagStats: requestedScope === 'history' ? buildMonitoringTagStatsForRenderer(sortedRows) : [],
  };
}

return {
  analytics:getAnalyticsSummaryForRenderer, monitoring:getMonitoringSummaryForRenderer,
  activity:getActivityDataForRenderer, dateKeys:getActivityDateKeysForRenderer,
  helpers:{mergeRowsById,formatSecondsForRenderer,buildHourlyAnalytics,mergeAdjacentMonitoringSegments},
};
}
module.exports = {createReportModel, helpers:createReportModel({},null).helpers};
