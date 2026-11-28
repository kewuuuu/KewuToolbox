import { StrictMode, useState } from 'react';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createInitialState } from '@/data/initialState';
import type { CountdownTask } from '@/types';
import { calcCountdownRemaining, useCountdownTimer } from './useCountdownTimer';

const mocks = vi.hoisted(() => ({ notify: vi.fn(), sound: vi.fn(), toast: vi.fn() }));
vi.mock('sonner', () => ({ toast: { success: mocks.toast } }));
vi.mock('@/lib/sound', () => ({
  resolveSoundPlaybackForEvent: () => ({ soundFileId: 'sound', eventVolumeMultiplier: 1 }),
  playSoundById: mocks.sound,
}));

function countdown(overrides: Partial<CountdownTask> = {}): CountdownTask {
  const now = new Date().toISOString();
  return { id: 'cd', title: '测试', durationSeconds: 1, remainingSeconds: 1, isRunning: true,
    completed: false, runStartedAt: now, runInitialRemainingSeconds: 1,
    createdAt: now, updatedAt: now, ...overrides };
}

describe('global countdown timer', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-28T00:00:00.000Z'));
    mocks.notify.mockResolvedValue({ ok: true });
    mocks.sound.mockResolvedValue(undefined);
    window.desktopApi = { notify: mocks.notify } as unknown as Window['desktopApi'];
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.clearAllMocks();
    delete window.desktopApi;
  });

  it('finishes outside ClockPage and emits completion once under StrictMode', async () => {
    const initial = createInitialState();
    const { result } = renderHook(() => {
      const [tasks, setTasks] = useState([countdown()]);
      useCountdownTimer({ tasks, setTasks, completedBehavior: 'keep', settings: initial.pomodoroSettings, soundFiles: [] });
      return tasks;
    }, { wrapper: StrictMode });
    await act(async () => vi.advanceTimersByTime(3000));
    expect(result.current[0]).toMatchObject({ completed: true, remainingSeconds: 0, isRunning: false });
    expect(mocks.notify).toHaveBeenCalledTimes(1);
    expect(mocks.sound).toHaveBeenCalledTimes(1);
    expect(mocks.toast).toHaveBeenCalledTimes(1);
  });

  it('uses latest delete preference without restarting the interval and leaves paused tasks alone', async () => {
    const initial = createInitialState();
    const { result, rerender } = renderHook(({ remove }: { remove: boolean }) => {
      const [tasks, setTasks] = useState([countdown(), countdown({ id: 'paused', isRunning: false })]);
      useCountdownTimer({ tasks, setTasks, completedBehavior: remove ? 'delete' : 'keep', settings: initial.pomodoroSettings, soundFiles: [] });
      return tasks;
    }, { initialProps: { remove: false } });
    rerender({ remove: true });
    await act(async () => vi.advanceTimersByTime(2000));
    expect(result.current).toHaveLength(1);
    expect(result.current[0]).toMatchObject({ id: 'paused', remainingSeconds: 1, completed: false });
  });

  it('accounts for elapsed wall time when the interval is delayed', async () => {
    const initial = createInitialState();
    const { result } = renderHook(() => {
      const [tasks, setTasks] = useState([countdown({ durationSeconds: 60, remainingSeconds: 60, runInitialRemainingSeconds: 60 })]);
      useCountdownTimer({ tasks, setTasks, completedBehavior: 'keep', settings: initial.pomodoroSettings, soundFiles: [] });
      return tasks;
    });
    vi.setSystemTime(Date.now() + 61_000);
    await act(async () => vi.advanceTimersByTime(200));
    expect(result.current[0].completed).toBe(true);
    expect(mocks.notify).toHaveBeenCalledTimes(1);
  });

  it('does not increase remaining duration after a backward clock adjustment', () => {
    expect(calcCountdownRemaining(countdown(), Date.now() - 5000)).toBe(1);
  });
});
