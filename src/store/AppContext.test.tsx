import { StrictMode } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from 'sonner';
import { createInitialState } from '@/data/initialState';
import type { AppState, FocusQueueItem } from '@/types';
import { AppProvider, useAppState, useAppUserState } from './AppContext';
import { discardCollectionWrites, getPendingCollectionWrites, hasPendingCollectionWrites, mutateCollection } from '@/lib/collectionRepository';

vi.mock('sonner', () => ({ toast: { error: vi.fn(), info: vi.fn(), success: vi.fn(), warning: vi.fn() } }));
vi.mock('@/lib/sound', () => ({
  playSoundById: vi.fn().mockResolvedValue(undefined),
  resolveSoundPlaybackForEvent: () => ({ soundFileId: '', eventVolumeMultiplier: 1 }),
}));

let app: ReturnType<typeof useAppState>;
let onState: (state: AppState, meta?: { replace?: boolean }) => void;
const saveUserState = vi.fn();
function Probe() { app = useAppState(); return <div>ready</div>; }
function queueItem(id: string, durationMinutes = 10): FocusQueueItem {
  return { id, title: id, itemType: 'Subject', durationMinutes, windowGroup: [], orderIndex: 0 };
}
async function boot(initial = createInitialState(), extra?: React.ReactNode) {
  window.desktopApi = {
    isElectron: true,
    getState: vi.fn().mockResolvedValue(initial),
    onState: vi.fn(callback => { onState = callback; return vi.fn(); }),
    saveUserState,
  } as unknown as NonNullable<Window['desktopApi']>;
  await act(async () => { render(<StrictMode><AppProvider><Probe />{extra}</AppProvider></StrictMode>); });
}
async function advance(ms: number) { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); }

beforeEach(() => {
  discardCollectionWrites();
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-11-28T10:00:00+08:00'));
  vi.clearAllMocks();
  localStorage.clear();
  saveUserState.mockReset().mockResolvedValue({ ok: true });
});
afterEach(() => { cleanup(); discardCollectionWrites(); delete window.desktopApi; vi.useRealTimers(); });

describe('AppProvider persistence and lifecycle', () => {
  it('flushes pending row commands synchronously and lets the original reload or close proceed', async () => {
    await boot();
    let resolve!: (result: { ok: boolean }) => void;
    const pending = new Promise<{ ok: boolean }>(done => { resolve = done; });
    const mutate = vi.fn().mockReturnValue(pending);
    window.desktopApi!.mutateCollection = mutate;
    const flush = vi.fn().mockReturnValue({ ok: true });
    window.desktopApi!.flushCollectionMutations = flush;
    const a = mutateCollection({ collection: 'todos', operation: 'patch', id: 'task', changes: { title: 'a' } });
    const b = mutateCollection({ collection: 'todos', operation: 'complete', id: 'task' });
    const c = mutateCollection({ collection: 'todos', operation: 'patch', id: 'task', changes: { currentInsight: 'after' } });
    await act(async () => undefined);
    const event = new Event('beforeunload', { cancelable: true });
    act(() => { window.dispatchEvent(event); });
    expect(event.defaultPrevented).toBe(false);
    expect(flush.mock.calls[0][0].map(operation => operation.operation)).toEqual(['patch', 'complete', 'patch']);
    expect(hasPendingCollectionWrites()).toBe(false);
    await act(async () => { resolve({ ok: true }); await Promise.all([a, b, c]); });
    expect(mutate).toHaveBeenCalledTimes(1);
  });

  it('refuses to clear data when row edits cannot be saved and keeps the failed edit available', async () => {
    await boot();
    window.desktopApi!.mutateCollection = vi.fn().mockResolvedValue({ ok: false });
    window.desktopApi!.clearAllData = vi.fn().mockRejectedValue(new Error('disk full'));
    await expect(mutateCollection({ collection: 'todos', operation: 'patch', id: 'task', changes: { title: 'draft' } })).rejects.toThrow();
    await expect(app.clearAllData()).rejects.toThrow();
    expect(window.desktopApi!.clearAllData).not.toHaveBeenCalled();
    expect(getPendingCollectionWrites()[0].changes).toEqual({ title: 'draft' });
  });

  it('flushes preference drafts before the normal debounce when changing databases', async () => {
    const initial = createInitialState(); initial.dataDirectoryPath = 'A';
    await boot(initial);
    act(() => app.setDisplayMode('last draft'));
    await act(async () => { await app.flushUserEdits(); });
    expect(saveUserState).toHaveBeenCalledWith(expect.objectContaining({ displayMode: 'last draft' }), { expectedDataDirectoryPath: 'A' });
    await advance(350);
    expect(saveUserState).toHaveBeenCalledTimes(1);
  });
  it('does not rerender collection screens on global pomodoro ticks or live collection metadata', async () => {
    let renders = 0;
    function UserScreen() { useAppUserState(); renders += 1; return null; }
    await boot(createInitialState(), <UserScreen />);
    act(() => app.setQueue([queueItem('a')]));
    act(() => app.updateRuntimeState({ pomodoro: { ...app.state.runtimeState.pomodoro,
      isRunning: true, hasStartedCurrentStage: true, secondsLeft: 100, timerEndsAtMs: Date.now() + 100000 } }));
    const before = renders;
    await advance(2000);
    expect(app.state.runtimeState.pomodoro.secondsLeft).toBeLessThan(100);
    expect(renders).toBe(before);
  });
  it('never saves the empty initial state while desktop hydration is pending', async () => {
    let resolve!: (state: AppState) => void;
    const remote = new Promise<AppState>(done => { resolve = done; });
    window.desktopApi = { isElectron: true, getState: () => remote, onState: () => vi.fn(), saveUserState } as unknown as NonNullable<Window['desktopApi']>;
    render(<AppProvider><Probe /></AppProvider>);
    await advance(2000);
    expect(saveUserState).not.toHaveBeenCalled();
    expect(screen.queryByText('ready')).toBeNull();
    const initial = createInitialState();
    initial.displayMode = 'existing data';
    await act(async () => { resolve(initial); });
    await advance(350);
    expect(app.state.displayMode).toBe('existing data');
    expect(saveUserState).not.toHaveBeenCalled();
  });

  it('persists user edits while the 250ms pomodoro timer keeps updating runtime', async () => {
    await boot();
    act(() => app.setQueue([queueItem('a')]));
    act(() => app.updateRuntimeState({ pomodoro: { ...app.state.runtimeState.pomodoro,
      isRunning: true, hasStartedCurrentStage: true, secondsLeft: 100, timerEndsAtMs: Date.now() + 100000 } }));
    act(() => app.setDisplayMode('edited while running'));
    await advance(1100);
    expect(saveUserState).toHaveBeenCalledTimes(1);
    expect(saveUserState.mock.calls[0][0].displayMode).toBe('edited while running');
    expect(app.state.runtimeState.pomodoro.secondsLeft).toBeLessThan(100);
  });

  it('retries failed saves and only acknowledges a successful result', async () => {
    await boot();
    saveUserState.mockResolvedValueOnce({ ok: false });
    act(() => app.setDisplayMode('unsaved edit'));
    await advance(350);
    expect(saveUserState).toHaveBeenCalledTimes(1);
    expect(toast.error).toHaveBeenCalledWith('保存失败，正在重试');
    await advance(2000);
    expect(saveUserState).toHaveBeenCalledTimes(2);
    await advance(2000);
    expect(saveUserState).toHaveBeenCalledTimes(2);
  });

  it('flushes pending edits before the renderer closes instead of losing the debounce window', async () => {
    await boot();
    const flush = vi.fn().mockReturnValue({ ok: true });
    window.desktopApi!.flushUserState = flush;
    act(() => app.setDisplayMode('last edit before exit'));
    act(() => { window.dispatchEvent(new Event('beforeunload', { cancelable: true })); });
    expect(flush).toHaveBeenCalledWith(expect.objectContaining({ displayMode: 'last edit before exit' }), expect.objectContaining({ expectedDataDirectoryPath: '' }));
    await advance(350);
    expect(saveUserState).not.toHaveBeenCalled();
  });

  it('keeps the window available when the final flush fails', async () => {
    await boot();
    window.desktopApi!.flushUserState = vi.fn().mockReturnValue({ ok: false });
    act(() => app.setDisplayMode('unsaved last edit'));
    const event = new Event('beforeunload', { cancelable: true });
    act(() => { window.dispatchEvent(event); });
    expect(event.defaultPrevented).toBe(true);
    expect(toast.error).toHaveBeenCalledWith('保存失败，请重试后退出');
  });

  it('does not re-save collection metadata or the save response echoed by the main process', async () => {
    const initial = createInitialState();
    initial.profiles = [{ id: 'p', classificationKey: 'p', category: '学习', displayName: 'App',
      processName: 'app.exe', normalizedTitle: 'App', objectType: 'AppWindow', isBuiltIn: false, updatedAt: 'before' }];
    await boot(initial);
    saveUserState.mockImplementation(async () => {
      onState({ ...initial, profiles: initial.profiles.map(profile => ({ ...profile, updatedAt: new Date().toISOString() })) });
      return { ok: true };
    });
    act(() => app.setDisplayMode('user edit'));
    await advance(1500);
    expect(saveUserState).toHaveBeenCalledTimes(1);
    act(() => onState({ ...initial, profiles: initial.profiles.map(profile => ({ ...profile, updatedAt: 'later' })) }));
    await advance(1500);
    expect(saveUserState).toHaveBeenCalledTimes(1);
  });

  it('does not notify completion from a different database after replacement', async () => {
    const initial = createInitialState();
    initial.queue = [queueItem('old work')];
    initial.runtimeState.pomodoro = { ...initial.runtimeState.pomodoro,
      isRunning: true, hasStartedCurrentStage: true, secondsLeft: 1, timerEndsAtMs: Date.now() - 1 };
    await boot(initial);
    act(() => onState(createInitialState(), { replace: true }));
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('waits for shutdown success before consuming the schedule and avoids overlapping attempts', async () => {
    const initial = createInitialState();
    const now = new Date();
    initial.todos = [{ id: 'shutdown', title: 'shutdown mock', taskType: '一次性',
      reminderEnabled: true, scheduledAction: 'shutdown', reminderHour: now.getHours(),
      reminderMinute: now.getMinutes(), reminderSecond: now.getSeconds(),
      currentInsight: '', isArchived: false, createdAt: now.toISOString(), updatedAt: now.toISOString() }];
    await boot(initial);
    let finish!: (result: { ok: boolean; error?: string }) => void;
    const pending = new Promise<{ ok: boolean; error?: string }>(resolve => { finish = resolve; });
    const shutdown = vi.fn().mockReturnValueOnce(pending).mockResolvedValue({ ok: true });
    window.desktopApi!.shutdownSystem = shutdown;
    await advance(3000);
    expect(shutdown).toHaveBeenCalledTimes(1);
    expect(app.state.todos[0].lastReminderStamp).toBeUndefined();
    await act(async () => { finish({ ok: false, error: 'denied' }); });
    expect(app.state.todos[0].lastReminderStamp).toBeUndefined();
    await advance(3000);
    expect(shutdown).toHaveBeenCalledTimes(2);
    expect(app.state.todos[0].lastReminderStamp).toBeTruthy();
  });

  it('replaces user state when changing databases instead of writing old preferences back', async () => {
    await boot();
    act(() => app.setDisplayMode('old database'));
    const other = createInitialState();
    other.displayMode = 'new database';
    other.preferences.uiTheme = 'light';
    other.dataDirectoryPath = 'new-directory';
    act(() => onState(other, { replace: true }));
    await advance(500);
    expect(app.state.displayMode).toBe('new database');
    expect(app.state.preferences.uiTheme).toBe('light');
    expect(saveUserState).not.toHaveBeenCalled();
  });

  it('keeps a failed bootstrap read-only and allows retry', async () => {
    const getState = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(createInitialState());
    window.desktopApi = { isElectron: true, getState, onState: () => vi.fn(), saveUserState } as unknown as NonNullable<Window['desktopApi']>;
    await act(async () => { render(<AppProvider><Probe /></AppProvider>); });
    expect(screen.getByText('读取数据失败，请重试。')).toBeInTheDocument();
    await advance(500);
    expect(saveUserState).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '重试' })); });
    expect(screen.getByText('ready')).toBeInTheDocument();
  });

  it('delivers completion notifications once after the timer state commits', async () => {
    const initial = createInitialState();
    initial.queue = [queueItem('work')];
    initial.runtimeState.pomodoro = { ...initial.runtimeState.pomodoro,
      isRunning: true, hasStartedCurrentStage: true, secondsLeft: 1, timerEndsAtMs: Date.now() + 100 };
    await boot(initial);
    await advance(1500);
    expect(toast.success).toHaveBeenCalledTimes(1);
    expect(app.state.runtimeState.pomodoro.isRunning).toBe(false);
  });
});

describe('queue editing', () => {
  it('preserves a paused stage when the queue is reordered', async () => {
    await boot();
    act(() => app.setQueue([queueItem('a'), queueItem('b')]));
    act(() => app.updateRuntimeState({ pomodoro: { ...app.state.runtimeState.pomodoro, hasStartedCurrentStage: true, secondsLeft: 123 } }));
    act(() => app.setQueue([queueItem('b'), queueItem('a')]));
    expect(app.state.runtimeState.pomodoro.currentQueueIdx).toBe(1);
    expect(app.state.runtimeState.pomodoro.secondsLeft).toBe(123);
  });

  it('tracks a running item by id when deleting an earlier item and resets when deleting the item itself', async () => {
    await boot();
    act(() => app.setQueue([queueItem('a'), queueItem('b'), queueItem('c', 20)]));
    const deadline = Date.now() + 123000;
    act(() => app.updateRuntimeState({ pomodoro: { ...app.state.runtimeState.pomodoro,
      currentQueueIdx: 1, isRunning: true, hasStartedCurrentStage: true, secondsLeft: 123, timerEndsAtMs: deadline } }));
    act(() => app.removeFromQueue('a'));
    expect(app.state.queue[app.state.runtimeState.pomodoro.currentQueueIdx].id).toBe('b');
    expect(app.state.runtimeState.pomodoro.timerEndsAtMs).toBe(deadline);
    act(() => app.removeFromQueue('b'));
    expect(app.state.runtimeState.pomodoro.isRunning).toBe(false);
    expect(app.state.runtimeState.pomodoro.secondsLeft).toBe(1200);
    expect(app.state.runtimeState.pomodoro.timerEndsAtMs).toBeUndefined();
  });
});
