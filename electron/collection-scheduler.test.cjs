const assert = require('node:assert/strict');
const test = require('node:test');
const { createCollectionScheduler } = require('./collection-scheduler.cjs');

const now = new Date(2026, 10, 28, 12, 0, 0).getTime();
function task(id, overrides = {}) {
  return { id, title: id, taskType: '重复', repeatMode: '每日', reminderEnabled: true,
    scheduledAction: 'reminder', reminderHour: 11, reminderMinute: 0, reminderSecond: 0,
    createdAt: new Date(now - 86400000).toISOString(), ...overrides };
}
function setup(items) {
  const store = {
    queryScheduledTodos(_now, limit) { return items.filter(item => !item.consumed).slice(0, limit); },
    consumeScheduledTodos(updates) {
      return updates.filter(update => update.stamp).map(update => {
        const item = items.find(item => item.id === update.id);
        item.consumed = true;
        return { ...item, lastReminderStamp: update.stamp };
      });
    },
    completeDueCountdowns() { return []; },
  };
  const errors = [];
  const scheduler = createCollectionScheduler({ getStore: () => store, getPreferences: () => ({ countdownCompletedTaskBehavior: 'keep' }), onError: error => errors.push(error), batchSize: 2 });
  return { store, scheduler, errors };
}
test('reminders catch up once in bounded batches and return their actual scheduled stamp', () => {
  const { scheduler } = setup([task('a'), task('b'), task('c')]);
  const first = scheduler.getScheduledWork(now);
  assert.equal(first.reminders.length, 2);
  assert.equal(first.reminders[0].stamp, '20261128110000');
  assert.equal(first.reminders[0].isCatchUp, true);
  assert.deepEqual(scheduler.getScheduledWork(now).reminders.map(item => item.taskId), ['c']);
  assert.equal(scheduler.getScheduledWork(now).reminders.length, 0);
});
test('late shutdowns are never executed and immediate shutdowns are not consumed before success', () => {
  const { scheduler } = setup([task('late', { scheduledAction: 'shutdown' }),
    task('due', { scheduledAction: 'shutdown', reminderHour: 12 })]);
  const result = scheduler.getScheduledWork(now);
  assert.deepEqual(result.shutdowns.map(item => item.taskId), ['due']);
  assert.equal(result.reminders.length, 0);
  assert.deepEqual(scheduler.getScheduledWork(now).shutdowns.map(item => item.taskId), ['due']);
});
test('a failed reminder transaction does not prevent independent countdown completion', () => {
  const { scheduler, store, errors } = setup([task('a')]);
  store.consumeScheduledTodos = () => { throw new Error('disk full'); };
  store.completeDueCountdowns = () => [{ id: 'countdown', title: 'countdown' }];
  const result = scheduler.getScheduledWork(now);
  assert.equal(result.reminders.length, 0);
  assert.equal(result.countdowns.length, 1);
  assert.equal(errors.length, 1);
  assert.deepEqual(result.changedCollections, ['countdownTasks']);
});
