const { getDueReminderOccurrence, getNextReminderOccurrence } = require('../shared/todo-schedule.mjs');

// Only due indexed rows enter memory. Each batch is bounded independently of history size.
function createCollectionScheduler({ getStore, getPreferences, onError = () => {}, batchSize = 200 }) {
  function getScheduledWork(nowMs = Date.now()) {
    if (!Number.isFinite(nowMs)) throw new Error('Invalid scheduling time');
    const store = getStore();
    const reminders = [];
    const shutdowns = [];
    let countdowns = [];
    try {
      const candidates = store.queryScheduledTodos(nowMs, batchSize);
      const updates = [];
      const occurrences = new Map();
      for (const task of candidates) {
        const due = getDueReminderOccurrence(task, nowMs);
        if (due && task.scheduledAction === 'shutdown') {
          shutdowns.push({ taskId: task.id, title: task.title, stamp: due.stamp });
          continue;
        }
        const next = getNextReminderOccurrence(due ? { ...task, lastReminderStamp: due.stamp } : task, nowMs);
        updates.push({ id: task.id, stamp: due?.stamp, nextDueMs: next?.scheduledAtMs ?? null, nextStamp: next?.stamp ?? '' });
        if (due) occurrences.set(task.id, due);
      }
      if (updates.length) {
        const consumed = store.consumeScheduledTodos(updates, nowMs);
        for (const task of consumed) {
          const occurrence = occurrences.get(task.id);
          if (occurrence) reminders.push({ taskId: task.id, title: task.title, stamp: occurrence.stamp, isCatchUp: occurrence.isCatchUp });
        }
      }
    } catch (error) {
      // Failed atomic consumption leaves these reminders due for a later retry.
      onError(error);
    }
    try {
      countdowns = store.completeDueCountdowns(nowMs, getPreferences().countdownCompletedTaskBehavior, batchSize);
    } catch (error) {
      onError(error);
    }
    return { ok: true, reminders, shutdowns, countdowns,
      changedCollections: [...(reminders.length ? ['todos'] : []), ...(countdowns.length ? ['countdownTasks'] : [])] };
  }
  return { getScheduledWork };
}
module.exports = { createCollectionScheduler };
