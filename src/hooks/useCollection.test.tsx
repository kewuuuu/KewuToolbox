import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useCollectionItem, useCollectionPage } from './useCollection';
import { discardCollectionWrites, flushCollectionWrites, getPendingCollectionWrites, hasPendingCollectionWrites, mutateCollection } from '@/lib/collectionRepository';
import type { CollectionPage } from '@/types/collections';
import type { TodoTask } from '@/types';

let directory = 'A';
vi.mock('@/store/AppContext', () => ({ useAppSelector: selector => selector({ state: { dataDirectoryPath: directory } }) }));
vi.mock('sonner', () => ({ toast: { error: vi.fn() } }));
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; }
function todo(id: string): TodoTask {
  return { id, title: id, taskType: '一次性', reminderEnabled: false, scheduledAction: 'reminder',
    isArchived: false, currentInsight: '', createdAt: '2026-11-28T00:00:00Z', updatedAt: '2026-11-28T00:00:00Z' };
}
function page(id: string): CollectionPage<TodoTask> { return { ok: true, items: [todo(id)], total: 100000, page: 1, pageSize: 50, pageCount: 2000 }; }
beforeEach(() => { directory = 'A'; discardCollectionWrites(); });
afterEach(() => { cleanup(); delete window.desktopApi; discardCollectionWrites(); vi.clearAllMocks(); });

it('requests one SQL page and ignores a delayed result after changing filters or databases', async () => {
  const old = deferred<CollectionPage<TodoTask>>();
  const query = vi.fn().mockReturnValueOnce(old.promise).mockResolvedValue(page('new'));
  window.desktopApi = { isElectron: true, queryCollection: query, onCollectionChanged: () => vi.fn() } as unknown as Window['desktopApi'];
  const { result, rerender } = renderHook(({ search }) => useCollectionPage('todos', { search }), { initialProps: { search: '' } });
  expect(query).toHaveBeenCalledTimes(1);
  expect(query.mock.calls[0][0]).toMatchObject({ collection: 'todos', page: 1, expectedDataDirectoryPath: 'A' });
  rerender({ search: 'new' });
  await act(async () => undefined);
  expect(result.current.pageItems.map(item => item.id)).toEqual(['new']);
  await act(async () => old.resolve(page('old')));
  expect(result.current.pageItems.map(item => item.id)).toEqual(['new']);
  directory = 'B';
  rerender({ search: 'new' });
  await act(async () => undefined);
  expect(query).toHaveBeenLastCalledWith(expect.objectContaining({ expectedDataDirectoryPath: 'B', page: 1 }));
  expect(result.current.total).toBe(100000);
  expect(result.current.pageItems).toHaveLength(1);
});

it('loads details by id and saves edits serially without refreshing stale text over a draft', async () => {
  const first = deferred<{ ok: boolean }>();
  const mutate = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValue({ ok: true });
  let changed!: (event: { collections: string[] }) => void;
  const getItem = vi.fn().mockResolvedValue({ ok: true, item: todo('target') });
  window.desktopApi = { isElectron: true, getCollectionItem: getItem, mutateCollection: mutate,
    onCollectionChanged: callback => { changed = callback; return vi.fn(); },
  } as unknown as Window['desktopApi'];
  const { result } = renderHook(() => useCollectionItem('todos', 'target'));
  await act(async () => undefined);
  expect(getItem).toHaveBeenCalledWith({ collection: 'todos', id: 'target', expectedDataDirectoryPath: 'A' });
  let a!: Promise<void>; let b!: Promise<void>;
  act(() => { a = result.current.save({ ...todo('target'), currentInsight: 'a' }); });
  act(() => { b = result.current.save({ ...todo('target'), currentInsight: 'ab' }); });
  await act(async () => undefined);
  expect(mutate).toHaveBeenCalledTimes(1);
  act(() => changed({ collections: ['todos'] }));
  expect(result.current.item?.currentInsight).toBe('ab');
  await act(async () => { first.resolve({ ok: true }); await Promise.all([a, b]); });
  expect(mutate).toHaveBeenCalledTimes(2);
  expect(mutate.mock.calls[1][0]).toMatchObject({ operation: 'patch', id: 'target', changes: { currentInsight: 'ab' } });
  expect(result.current.item?.currentInsight).toBe('ab');
});

it('retains failed writes for the final flush and retries the latest value', async () => {
  const mutate = vi.fn().mockResolvedValueOnce({ ok: false }).mockResolvedValue({ ok: true });
  window.desktopApi = { isElectron: true, mutateCollection: mutate } as unknown as Window['desktopApi'];
  await expect(mutateCollection({ collection: 'todos', operation: 'upsert', item: todo('a'), expectedDataDirectoryPath: 'A' })).rejects.toThrow();
  expect(hasPendingCollectionWrites()).toBe(true);
  await flushCollectionWrites();
  expect(mutate).toHaveBeenCalledTimes(2);
  expect(hasPendingCollectionWrites()).toBe(false);
});

it('carries an unsaved field forward when the next patch edits another field', async () => {
  const mutate = vi.fn().mockResolvedValueOnce({ ok: false }).mockResolvedValue({ ok: true });
  window.desktopApi = { isElectron: true, mutateCollection: mutate } as unknown as Window['desktopApi'];
  await expect(mutateCollection({ collection: 'todos', operation: 'patch', id: 'a', changes: { title: 'new title' } })).rejects.toThrow();
  await mutateCollection({ collection: 'todos', operation: 'patch', id: 'a', changes: { currentInsight: 'new insight' } });
  expect(mutate.mock.calls[1][0].changes).toEqual({ title: 'new title', currentInsight: 'new insight' });
  expect(hasPendingCollectionWrites()).toBe(false);
});

it('preserves command order across a complete operation followed by a late metadata patch', async () => {
  const first = deferred<{ ok: boolean }>();
  const mutate = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValue({ ok: true });
  window.desktopApi = { isElectron: true, mutateCollection: mutate } as unknown as Window['desktopApi'];
  const a = mutateCollection({ collection: 'todos', operation: 'patch', id: 'a', changes: { title: 'new title' } });
  const b = mutateCollection({ collection: 'todos', operation: 'complete', id: 'a' });
  const c = mutateCollection({ collection: 'todos', operation: 'patch', id: 'a', changes: { currentInsight: 'late blur' } });
  expect(getPendingCollectionWrites().map(item => item.operation)).toEqual(['patch', 'complete', 'patch']);
  await Promise.resolve();
  first.resolve({ ok: true });
  await Promise.all([a, b, c]);
  expect(mutate.mock.calls.map(([item]) => item.operation)).toEqual(['patch', 'complete', 'patch']);
});

it('retries a failed completion before allowing a later insight patch to cross the boundary', async () => {
  let insight = '';
  const snapshots: string[] = [];
  let failCompletion = true;
  window.desktopApi = { isElectron: true, mutateCollection: vi.fn(async operation => {
    if (operation.operation === 'complete') {
      if (failCompletion) { failCompletion = false; return { ok: false }; }
      snapshots.push(insight); insight = '';
    } else if (operation.changes?.currentInsight) insight = String(operation.changes.currentInsight);
    return { ok: true };
  }) } as unknown as Window['desktopApi'];
  await mutateCollection({ collection: 'todos', operation: 'patch', id: 'a', changes: { currentInsight: 'before' } });
  await expect(mutateCollection({ collection: 'todos', operation: 'complete', id: 'a' })).rejects.toThrow();
  await mutateCollection({ collection: 'todos', operation: 'patch', id: 'a', changes: { currentInsight: 'after' } });
  await flushCollectionWrites();
  expect(snapshots).toEqual(['before']);
  expect(insight).toBe('after');
});

it('serializes archive group deletion after completion of the same task', async () => {
  const first = deferred<{ ok: boolean }>();
  const mutate = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValue({ ok: true });
  window.desktopApi = { isElectron: true, mutateCollection: mutate } as unknown as Window['desktopApi'];
  const patch = mutateCollection({ collection: 'todos', operation: 'patch', id: 'task', changes: { title: 'task' } });
  const complete = mutateCollection({ collection: 'todos', operation: 'complete', id: 'task' });
  const remove = mutateCollection({ collection: 'archives', operation: 'deleteArchiveGroup', id: 'task' });
  await vi.waitFor(() => expect(mutate).toHaveBeenCalledTimes(1));
  first.resolve({ ok: true });
  await Promise.all([patch, complete, remove]);
  expect(mutate.mock.calls.map(([operation]) => operation.operation)).toEqual(['patch', 'complete', 'deleteArchiveGroup']);
});

it('retries a failed creation with the same id and applies later edits without creating a duplicate', async () => {
  let first = true;
  const rows = new Map<string, TodoTask>();
  window.desktopApi = { isElectron: true, mutateCollection: vi.fn(async operation => {
    if (first) { first = false; return { ok: false }; }
    if (operation.operation === 'upsert') {
      if (rows.has(operation.item.id)) return { ok: false, error: 'already_exists' };
      rows.set(operation.item.id, operation.item);
    } else rows.set(operation.id, { ...rows.get(operation.id), ...operation.changes });
    return { ok: true };
  }) } as unknown as Window['desktopApi'];
  await expect(mutateCollection({ collection: 'todos', operation: 'upsert', item: todo('retry-create') })).rejects.toThrow();
  await mutateCollection({ collection: 'todos', operation: 'upsert', item: { ...todo('retry-create'), title: 'revised title' } });
  expect(rows.size).toBe(1);
  expect(rows.get('retry-create').title).toBe('revised title');
  expect(hasPendingCollectionWrites()).toBe(false);
});
