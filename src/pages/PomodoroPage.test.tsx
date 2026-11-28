import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createInitialState } from '@/data/initialState';
import PomodoroPage from './PomodoroPage';

const mocks = vi.hoisted(() => ({ useAppState: vi.fn(), updateRuntimeState: vi.fn() }));
vi.mock('@/store/AppContext', () => ({ useAppState: mocks.useAppState }));
vi.mock('@/components/layout/DashboardLayout', () => ({ DashboardLayout: ({ children }) => <div>{children}</div> }));

function setup(isRunning: boolean, index: number) {
  const state = createInitialState();
  state.queue = ['first', 'second'].map((id, orderIndex) => ({ id, itemType: 'Subject', title: id,
    durationMinutes: 25, windowGroup: [], orderIndex }));
  state.runtimeState.pomodoro = { ...state.runtimeState.pomodoro, isRunning,
    hasStartedCurrentStage: true, currentQueueIdx: index, currentCycle: 3 };
  mocks.useAppState.mockReturnValue({ state, updateRuntimeState: mocks.updateRuntimeState,
    updateSettings: vi.fn(), removeFromQueue: vi.fn(), addToQueue: vi.fn(), setQueue: vi.fn() });
  render(<MemoryRouter><PomodoroPage /></MemoryRouter>);
}

describe('skip a focus plan', () => {
  afterEach(() => { cleanup(); vi.clearAllMocks(); });
  it('preserves a paused timer and starts the next plan at its first cycle', () => {
    setup(false, 0);
    fireEvent.click(screen.getByRole('button', { name: '下一个队列' }));
    expect(mocks.updateRuntimeState).toHaveBeenCalledWith({ pomodoro: expect.objectContaining({
      currentQueueIdx: 1, currentCycle: 1, isRunning: false, timerEndsAtMs: undefined,
    }) });
  });
  it('wraps a running queue without increasing the cycle beyond the configured count', () => {
    setup(true, 1);
    fireEvent.click(screen.getByRole('button', { name: '下一个队列' }));
    expect(mocks.updateRuntimeState).toHaveBeenCalledWith({ pomodoro: expect.objectContaining({
      currentQueueIdx: 0, currentCycle: 1, isRunning: true, timerEndsAtMs: expect.any(Number),
    }) });
  });
});
