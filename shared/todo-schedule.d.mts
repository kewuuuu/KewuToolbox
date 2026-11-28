interface ScheduleTask {
  taskType: string;
  repeatMode?: string;
  weeklyDays?: number[];
  monthlyDays?: number[];
  customPattern?: string;
  reminderEnabled?: boolean;
  scheduledAction?: string;
  reminderYear?: number;
  reminderMonth?: number;
  reminderDay?: number;
  reminderHour?: number;
  reminderMinute?: number;
  reminderSecond?: number;
  createdAt: string;
  lastReminderStamp?: string;
  isArchived?: boolean;
}
export interface ReminderOccurrence { scheduledAtMs: number; stamp: string; }
export const REMINDER_CATCH_UP_MS: number;
export const IMMEDIATE_ACTION_GRACE_MS: number;
export function getNextReminderOccurrence(task: ScheduleTask, afterMs: number): ReminderOccurrence | null;
export function getDueReminderOccurrence(task: ScheduleTask, nowMs: number): (ReminderOccurrence & { isCatchUp: boolean }) | null;
