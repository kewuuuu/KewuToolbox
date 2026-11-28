const DAY_MS = 86400000;
export const REMINDER_CATCH_UP_MS = DAY_MS;
export const IMMEDIATE_ACTION_GRACE_MS = 10000;

function stamp(task, date) {
  return [date.getFullYear(), date.getMonth() + 1, date.getDate(), task.reminderHour ?? 0,
    task.reminderMinute ?? 0, task.reminderSecond ?? 0]
    .map((value, index) => String(value).padStart(index === 0 ? 4 : 2, '0')).join('');
}
function dayNumber(date) {
  const utc = new Date(0);
  utc.setUTCFullYear(date.getFullYear(), date.getMonth(), date.getDate());
  utc.setUTCHours(0, 0, 0, 0);
  return utc.getTime() / DAY_MS;
}
function parsePattern(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const values = value.split(',').map(part => Number(part.trim()));
  if (values.some(item => !Number.isSafeInteger(item))) return null;
  const infinite = values.at(-1) === -1;
  if (infinite) values.pop();
  if (!values.length || values.some(item => item < 0)) return null;
  const phases = [];
  let length = 0;
  for (let index = 0; index < values.length; index += 2) {
    const active = values[index];
    const skip = values[index + 1] ?? 0;
    phases.push({ start: length, active });
    length += active + skip;
  }
  return Number.isSafeInteger(length) && length > 0 ? { phases, length, infinite } : null;
}
function nextCustomDay(task, offset) {
  const pattern = parsePattern(task.customPattern);
  if (!pattern) return null;
  const cycle = pattern.infinite ? Math.floor(Math.max(0, offset) / pattern.length) : 0;
  for (let attempt = 0; attempt < (pattern.infinite ? 2 : 1); attempt += 1) {
    const base = (cycle + attempt) * pattern.length;
    for (const phase of pattern.phases) {
      const candidate = Math.max(offset, base + phase.start);
      if (phase.active > 0 && candidate < base + phase.start + phase.active) return candidate;
    }
  }
  return null;
}
function findAfter(task, afterMs) {
  const createdMs = Date.parse(task.createdAt);
  if (!Number.isFinite(createdMs) || !Number.isFinite(afterMs)) return null;
  const cursor = new Date(Math.max(afterMs + 1, createdMs));
  cursor.setHours(0, 0, 0, 0);
  const origin = new Date(createdMs);
  // Date/month jumps avoid scanning every day when the next occurrence is far away.
  // The cap also bounds malformed or mutually incompatible imported schedules.
  for (let attempts = 0; attempts < 150000 && Number.isFinite(cursor.getTime()) && cursor.getFullYear() <= 9999; attempts += 1) {
    const year = cursor.getFullYear();
    if (task.reminderYear && year !== task.reminderYear) {
      if (year > task.reminderYear) return null;
      cursor.setFullYear(task.reminderYear, 0, 1);
      continue;
    }
    if (task.reminderMonth && cursor.getMonth() + 1 !== task.reminderMonth) {
      const nextYear = year + (cursor.getMonth() + 1 > task.reminderMonth ? 1 : 0);
      cursor.setFullYear(nextYear, task.reminderMonth - 1, 1);
      continue;
    }
    if (task.reminderDay && cursor.getDate() !== task.reminderDay) {
      if (cursor.getDate() > task.reminderDay) cursor.setMonth(cursor.getMonth() + 1, 1);
      cursor.setDate(task.reminderDay);
      continue;
    }
    if (task.taskType === '重复') {
      if (task.repeatMode === '每周' && !(task.weeklyDays || []).includes(cursor.getDay() || 7)) {
        if (!(task.weeklyDays || []).some(day => day >= 1 && day <= 7)) return null;
        cursor.setDate(cursor.getDate() + 1);
        continue;
      }
      if (task.repeatMode === '每月' && !(task.monthlyDays || []).includes(cursor.getDate())) {
        if (!(task.monthlyDays || []).some(day => day >= 1 && day <= 31)) return null;
        cursor.setDate(cursor.getDate() + 1);
        continue;
      }
      if (task.repeatMode === '自定义') {
        const offset = dayNumber(cursor) - dayNumber(origin);
        const next = nextCustomDay(task, offset);
        if (next === null) return null;
        if (next > offset) {
          cursor.setDate(cursor.getDate() + next - offset);
          continue;
        }
      }
    }
    const scheduledAt = new Date(cursor);
    scheduledAt.setHours(task.reminderHour ?? 0, task.reminderMinute ?? 0, task.reminderSecond ?? 0, 0);
    const scheduledAtMs = scheduledAt.getTime();
    const occurrenceStamp = stamp(task, scheduledAt);
    if (scheduledAtMs > afterMs && scheduledAtMs >= createdMs && occurrenceStamp !== task.lastReminderStamp) {
      return { scheduledAtMs, stamp: occurrenceStamp };
    }
    cursor.setDate(cursor.getDate() + 1);
  }
  return null;
}

export function getNextReminderOccurrence(task, afterMs) {
  if (!task || task.isArchived || !task.reminderEnabled) return null;
  if (task.taskType !== '重复') {
    if (task.lastReminderStamp) return null;
    const first = findAfter(task, Date.parse(task.createdAt) - 1);
    return first && first.scheduledAtMs > afterMs ? first : null;
  }
  return findAfter(task, afterMs);
}

export function getDueReminderOccurrence(task, nowMs) {
  const catchUpMs = task?.scheduledAction === 'shutdown' ? IMMEDIATE_ACTION_GRACE_MS : REMINDER_CATCH_UP_MS;
  if (!Number.isFinite(nowMs)) return null;
  let next = getNextReminderOccurrence(task, nowMs - catchUpMs - 1);
  let due = null;
  // At most one occurrence per local day. This includes both edges of a 24h window.
  for (let count = 0; next && next.scheduledAtMs <= nowMs && count < 4; count += 1) {
    if (nowMs - next.scheduledAtMs < catchUpMs) due = next;
    next = getNextReminderOccurrence(task, next.scheduledAtMs);
  }
  return due ? { ...due, isCatchUp: nowMs - due.scheduledAtMs >= IMMEDIATE_ACTION_GRACE_MS } : null;
}
