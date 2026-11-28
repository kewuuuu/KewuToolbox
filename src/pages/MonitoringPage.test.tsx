import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createInitialState } from '@/data/initialState';
import MonitoringPage from './MonitoringPage';

const mocks = vi.hoisted(() => ({ useAppState: vi.fn(), query: vi.fn() }));
vi.mock('@/store/AppContext', () => ({ useAppState: mocks.useAppState }));
vi.mock('@/components/layout/DashboardLayout', () => ({ DashboardLayout: ({ children }) => <div>{children}</div> }));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
function snapshot(total: number): MonitoringSummaryResult {
  return { ok: true, historyRows: [], currentRows: [], tagStats: [], historyTotal: total, currentTotal: 0 };
}

describe('monitoring query lifecycle', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-28T00:00:00.000Z'));
    const state = createInitialState();
    mocks.useAppState.mockReturnValue({ state, updateUiState: vi.fn() });
    window.desktopApi = { isElectron: true, getMonitoringSummary: mocks.query } as unknown as Window['desktopApi'];
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.resetAllMocks();
    delete window.desktopApi;
  });

  it('does not overlap slow three-second requests and recovers visibly from a failed query', async () => {
    const first = deferred<MonitoringSummaryResult>();
    mocks.query.mockReturnValueOnce(first.promise).mockResolvedValue(snapshot(0));
    render(<MonitoringPage />);
    await act(async () => vi.advanceTimersByTime(9000));
    expect(mocks.query).toHaveBeenCalledTimes(1);
    await act(async () => first.resolve({ ...snapshot(0), ok: false }));
    expect(screen.getByRole('status')).toHaveTextContent('读取记录失败');
    await act(async () => vi.advanceTimersByTime(3000));
    expect(mocks.query).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('requeries the last valid page when records disappear while viewing a later page', async () => {
    mocks.query.mockResolvedValueOnce(snapshot(301)).mockResolvedValueOnce(snapshot(301))
      .mockResolvedValueOnce(snapshot(301)).mockResolvedValueOnce(snapshot(1)).mockResolvedValue(snapshot(1));
    render(<MonitoringPage />);
    await act(async () => undefined);
    fireEvent.click(screen.getByRole('button', { name: '下一页' }));
    await act(async () => undefined);
    expect(mocks.query).toHaveBeenLastCalledWith(expect.objectContaining({ page: 2 }));
    fireEvent.click(screen.getByRole('button', { name: '下一页' }));
    await act(async () => undefined);
    expect(mocks.query).toHaveBeenLastCalledWith(expect.objectContaining({ page: 3 }));
    await act(async () => vi.advanceTimersByTime(3000));
    expect(mocks.query).toHaveBeenLastCalledWith(expect.objectContaining({ page: 1 }));
    expect(screen.getByRole('button', { name: '下一页' })).toBeDisabled();
    expect(screen.getByText('1 / 1')).toBeInTheDocument();
  });
});
