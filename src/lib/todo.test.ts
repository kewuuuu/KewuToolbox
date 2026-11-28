import { describe, expect, it } from 'vitest';
import { getDueReminderOccurrence, getNextReminderOccurrence, isTodoScheduledForDate, normalizeTodoTask, shouldTriggerReminder, validateTodoTask } from './todo';
import type { TodoTask } from '@/types';

function createTodo(overrides: Partial<TodoTask> = {}): TodoTask {
  return {
    id: 'todo-test',
    title: '测试待办',
    taskType: '一次性',
    reminderEnabled: true,
    scheduledAction: 'reminder',
    reminderHour: 9,
    reminderMinute: 30,
    reminderSecond: 0,
    currentInsight: '',
    isArchived: false,
    createdAt: '2026-07-09T00:00:00.000Z',
    updatedAt: '2026-07-09T00:00:00.000Z',
    ...overrides,
  };
}

describe('todo scheduled action', () => {
  it('旧数据缺少动作类型时默认按定时提醒处理', () => {
    const legacy = {
      ...createTodo(),
      scheduledAction: undefined,
    } as unknown as TodoTask;

    expect(normalizeTodoTask(legacy).scheduledAction).toBe('reminder');
  });

  it('保留定时关机动作', () => {
    expect(normalizeTodoTask(createTodo({ scheduledAction: 'shutdown' })).scheduledAction).toBe('shutdown');
  });

  it('定时关机与提醒使用相同的到点规则', () => {
    const task = createTodo({ scheduledAction: 'shutdown' });

    expect(shouldTriggerReminder(task, new Date(2026, 6, 9, 9, 30, 0))).toBe(true);
    expect(shouldTriggerReminder(task, new Date(2026, 6, 9, 9, 30, 5))).toBe(true);
    expect(shouldTriggerReminder(task, new Date(2026, 6, 9, 9, 30, 10))).toBe(false);
  });

  it('rejects invalid explicit schedule fields before normalization can broaden them', () => {
    expect(validateTodoTask(createTodo({ reminderMonth: 13 }))).toBeTruthy();
    expect(validateTodoTask(createTodo({ reminderYear: 0 }))).toBeTruthy();
    expect(validateTodoTask(createTodo({ reminderHour: 24 }))).toBeTruthy();
    expect(validateTodoTask(createTodo({ reminderSecond: 1.5 }))).toBeTruthy();
    expect(validateTodoTask(createTodo({ reminderMonth: 2, reminderDay: 30 }))).toBeTruthy();
    expect(validateTodoTask(createTodo({ reminderMonth: 2, reminderDay: 29 }))).toBeNull();
  });

  it('uses calendar days for custom recurrence and rejects invalid origins', () => {
    const task = createTodo({ taskType: '重复', repeatMode: '自定义', customPattern: '1,1,-1',
      createdAt: new Date(2026, 2, 7, 12).toISOString() });
    expect(isTodoScheduledForDate(task, new Date(2026, 2, 7, 23))).toBe(true);
    expect(isTodoScheduledForDate(task, new Date(2026, 2, 8, 23))).toBe(false);
    expect(isTodoScheduledForDate(task, new Date(2026, 2, 9, 0))).toBe(true);
    expect(isTodoScheduledForDate({ ...task, createdAt: 'invalid' }, new Date())).toBe(false);
  });

  it('rejects custom patterns that overflow exact calendar day arithmetic', () => {
    const task = createTodo({ taskType: '重复', repeatMode: '自定义', customPattern: '1e100,1,-1' });
    expect(validateTodoTask(task)).toBeTruthy();
    expect(validateTodoTask({ ...task, customPattern: '9007199254740991,1,-1' })).toBeTruthy();
  });

  it('anchors a one-off reminder and consumes it permanently after the first notification', () => {
    const task = normalizeTodoTask(createTodo({ createdAt: new Date(2026, 10, 28, 10).toISOString(), reminderHour: 9 }));
    expect(task).toMatchObject({ reminderYear: 2026, reminderMonth: 11, reminderDay: 29 });
    const due = getDueReminderOccurrence(task, new Date(2026, 10, 29, 9, 35).getTime())!;
    expect(due.isCatchUp).toBe(true);
    expect(getDueReminderOccurrence({ ...task, lastReminderStamp: due.stamp }, new Date(2026, 10, 30, 9).getTime())).toBeNull();
    expect(getNextReminderOccurrence({ ...task, lastReminderStamp: due.stamp }, 0)).toBeNull();
  });

  it('catches up only the latest repeat reminder within 24 hours and never catches up shutdown', () => {
    const repeat = createTodo({ taskType: '重复', repeatMode: '每日', reminderHour: 9, reminderMinute: 0 });
    const now = new Date(2026, 10, 28, 10).getTime();
    const due = getDueReminderOccurrence(repeat, now)!;
    expect(due.scheduledAtMs).toBe(new Date(2026, 10, 28, 9).getTime());
    expect(due.isCatchUp).toBe(true);
    expect(getDueReminderOccurrence({ ...repeat, lastReminderStamp: due.stamp }, now)).toBeNull();
    expect(getDueReminderOccurrence({ ...repeat, scheduledAction: 'shutdown' }, now)).toBeNull();
    expect(getDueReminderOccurrence({ ...repeat, scheduledAction: 'shutdown' }, new Date(2026, 10, 28, 9, 0, 5).getTime())).not.toBeNull();
  });

  it('indexes distant and custom occurrences without scanning every skipped day', () => {
    const repeat = createTodo({ taskType: '重复', repeatMode: '自定义', customPattern: '1,100000,-1' });
    const first = getNextReminderOccurrence(repeat, Date.parse(repeat.createdAt) - 1)!;
    expect(getNextReminderOccurrence(repeat, first.scheduledAtMs)!.scheduledAtMs).toBeGreaterThan(first.scheduledAtMs + 99999 * 86400000);
    const yearly = createTodo({ taskType: '重复', repeatMode: '每日', reminderYear: 2035, reminderMonth: 2, reminderDay: 28 });
    expect(new Date(getNextReminderOccurrence(yearly, Date.parse(repeat.createdAt))!.scheduledAtMs).getFullYear()).toBe(2035);
  });
});
