import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createInitialState } from '@/data/initialState';
import type { CountdownTask } from '@/types';
import ClockPage from './ClockPage';

const mocks = vi.hoisted(() => ({ userState: vi.fn(), selector: vi.fn(), page: vi.fn(), mutate: vi.fn(),
  runtime: vi.fn(), ui: vi.fn() }));
vi.mock('@/store/AppContext', () => ({ useAppUserState: mocks.userState, useAppSelector: mocks.selector }));
vi.mock('@/hooks/useCollection', () => ({ useCollectionPage: mocks.page, mutateCollection: mocks.mutate }));
vi.mock('@/components/layout/DashboardLayout', () => ({ DashboardLayout: ({ children }) => <div>{children}</div> }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}
let state = createInitialState();
let countdowns: CountdownTask[] = [];
function context() {
  return { state, updateRuntimeState: mocks.runtime, updateUiState: mocks.ui,
    setStopwatchRecords: vi.fn(), setCountdownTasks: vi.fn() };
}
function renderClock(tab = 'stopwatch') {
  return render(<MemoryRouter initialEntries={[`/clock?tab=${tab}`]}><ClockPage /></MemoryRouter>);
}

describe('clock writes with delayed IPC', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-28T10:00:00Z'));
    state = createInitialState();
    state.dataDirectoryPath = 'D:/test-database';
    countdowns = [];
    window.desktopApi = { isElectron: true } as Window['desktopApi'];
    mocks.userState.mockImplementation(context);
    mocks.selector.mockImplementation(selector => selector(context()));
    mocks.runtime.mockImplementation(patch => { state = { ...state, runtimeState: { ...state.runtimeState, ...patch } }; });
    mocks.page.mockImplementation(collection => {
      const items = collection === 'countdownTasks' ? countdowns : [];
      return { pageItems: items, page: 1, pageCount: 1, total: items.length, setPage: vi.fn(), loading: false, error: '' };
    });
  });
  afterEach(() => { cleanup(); delete window.desktopApi; vi.useRealTimers(); vi.resetAllMocks(); });

  it('applies the just-blurred duration while the older database snapshot is still on screen', async () => {
    const now = new Date().toISOString();
    countdowns = [{ id: 'cd', title: '计时', durationSeconds: 60, remainingSeconds: 60, isRunning: false,
      completed: false, createdAt: now, updatedAt: now }];
    const first = deferred<{ ok: boolean }>();
    mocks.mutate.mockReturnValueOnce(first.promise).mockResolvedValue({ ok: true });
    renderClock('countdown');
    const duration = screen.getByDisplayValue('60');
    fireEvent.focus(duration);
    fireEvent.change(duration, { target: { value: '120' } });
    fireEvent.blur(duration);
    fireEvent.click(screen.getByRole('button', { name: '应用修改' }));
    expect(mocks.mutate).toHaveBeenCalledTimes(2);
    expect(mocks.mutate.mock.calls[1][0].changes).toMatchObject({ durationSeconds: 120, remainingSeconds: 120 });
    expect(countdowns[0].durationSeconds).toBe(60);
    await act(async () => first.resolve({ ok: true }));
  });

  it('freezes the saved stopwatch session and blocks duplicate saves and edits until acknowledgement', async () => {
    state.runtimeState.stopwatch = { ...state.runtimeState.stopwatch, isRunning: true, elapsedMs: 500,
      runStartedAtMs: Date.now() - 1000, sessionStartedAt: new Date(Date.now() - 1500).toISOString(),
      laps: [{ id: 'lap', elapsedMs: 500, splitMs: 500, note: '保持', createdAt: new Date().toISOString() }] };
    const save = deferred<{ ok: boolean }>();
    mocks.mutate.mockReturnValue(save.promise);
    renderClock();
    const button = screen.getByRole('button', { name: '结束并保存' });
    fireEvent.click(button);
    fireEvent.click(button);
    expect(mocks.mutate).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: '保存中...' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '开始' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '断点' })).toBeDisabled();
    expect(screen.getByPlaceholderText('备注')).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: '重置' }));
    expect(state.runtimeState.stopwatch).toMatchObject({ isRunning: false, elapsedMs: 1500 });
    expect(mocks.runtime).toHaveBeenCalledTimes(1);
    await act(async () => save.resolve({ ok: true }));
    expect(state.runtimeState.stopwatch).toMatchObject({ isRunning: false, elapsedMs: 0, laps: [] });
  });

  it('reuses the record id after a failed write and preserves the paused session for retry', async () => {
    state.runtimeState.stopwatch = { ...state.runtimeState.stopwatch, elapsedMs: 1000, sessionStartedAt: new Date(Date.now() - 1000).toISOString() };
    const first = deferred<{ ok: boolean }>();
    mocks.mutate.mockReturnValueOnce(first.promise).mockResolvedValue({ ok: true });
    renderClock();
    fireEvent.click(screen.getByRole('button', { name: '结束并保存' }));
    await act(async () => first.reject(new Error('disk full')));
    expect(state.runtimeState.stopwatch.elapsedMs).toBe(1000);
    const retry = screen.getByRole('button', { name: '结束并保存' });
    expect(retry).toBeEnabled();
    await act(async () => fireEvent.click(retry));
    expect(mocks.mutate.mock.calls[1][0].item.id).toBe(mocks.mutate.mock.calls[0][0].item.id);
  });

  it('does not reset a new session after the saving page has unmounted', async () => {
    state.runtimeState.stopwatch = { ...state.runtimeState.stopwatch, elapsedMs: 1000, sessionStartedAt: new Date(Date.now() - 1000).toISOString() };
    const save = deferred<{ ok: boolean }>();
    mocks.mutate.mockReturnValue(save.promise);
    const view = renderClock();
    fireEvent.click(screen.getByRole('button', { name: '结束并保存' }));
    view.unmount();
    state.runtimeState.stopwatch = { ...state.runtimeState.stopwatch, isRunning: true, elapsedMs: 50, sessionStartedAt: 'new-session' };
    await act(async () => save.resolve({ ok: true }));
    expect(state.runtimeState.stopwatch).toMatchObject({ sessionStartedAt: 'new-session', isRunning: true, elapsedMs: 50 });
    expect(mocks.runtime).toHaveBeenCalledTimes(1);
  });
});
