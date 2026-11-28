import type { CountdownTask, StopwatchRecord, TodoArchiveRecord, TodoTask } from './index';

export interface CollectionMap {
  todos: TodoTask;
  archives: TodoArchiveRecord;
  stopwatchRecords: StopwatchRecord;
  countdownTasks: CountdownTask;
}
export type CollectionName = keyof CollectionMap;
export interface CollectionQuery {
  expectedDataDirectoryPath?: string;
  page?: number;
  pageSize?: number;
  search?: string;
  taskType?: string;
  isArchived?: boolean;
  taskId?: string;
  sort?: string;
  direction?: 'asc' | 'desc';
}
export interface CollectionPage<T> {
  ok: boolean;
  items: T[];
  total: number;
  page: number;
  pageSize: number;
  pageCount: number;
}
export interface ArchiveGroup {
  taskId: string;
  title: string;
  count: number;
  lastCompleted: string;
  isActive: boolean;
  isLegacyOnly?: boolean;
}
export interface ScheduledWork {
  ok: boolean;
  reminders: Array<{ taskId: string; title: string; stamp: string; isCatchUp: boolean }>;
  shutdowns: Array<{ taskId: string; title: string; stamp: string }>;
  countdowns: CountdownTask[];
}
