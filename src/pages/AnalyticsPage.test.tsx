import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createInitialState } from '@/data/initialState';
import AnalyticsPage from './AnalyticsPage';

const mocks = vi.hoisted(() => ({ useAppState: vi.fn(), query: vi.fn(), updateUiState: vi.fn() }));
vi.mock('@/store/AppContext', () => ({ useAppState: mocks.useAppState }));
vi.mock('@/components/layout/DashboardLayout', () => ({ DashboardLayout: ({ children }) => <div>{children}</div> }));
vi.mock('recharts', () => Object.fromEntries([
  'Bar', 'BarChart', 'CartesianGrid', 'Cell', 'Legend', 'Line', 'LineChart', 'Pie', 'PieChart',
  'ResponsiveContainer', 'Tooltip', 'XAxis', 'YAxis',
].map(name => [name, () => null])));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function summary(name: string): AnalyticsSummaryResult {
  const series = { data: [], series: [] };
  const distribution = [{ name, seconds: 60, minutes: 1 }];
  return {
    ok: true,
    range: { startDate: '2026-11-28', endDate: '2026-11-28', startMs: 0, endMs: 1 },
    focus: { distribution: { category: distribution, window: distribution }, trend: { category: series, window: series },
      hourly: { category: series, window: series }, heatmap: [], timelineItems: [],
      metrics: { objectCount: 1, longestContinuousFocusSeconds: 60 } },
    input: { rows: [], totals: {}, trend: [] },
  };
}

describe('analytics query lifecycle', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-28T00:00:00.000Z'));
    window.desktopApi = { isElectron: true, getAnalyticsSummary: mocks.query } as unknown as Window['desktopApi'];
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.clearAllMocks();
    delete window.desktopApi;
  });

  it('serializes five-second refreshes and invalidates old results after date or database changes', async () => {
    const first = deferred<AnalyticsSummaryResult>();
    const poll = deferred<AnalyticsSummaryResult>();
    const filtered = deferred<AnalyticsSummaryResult>();
    const switched = deferred<AnalyticsSummaryResult>();
    mocks.query.mockReturnValueOnce(first.promise).mockReturnValueOnce(poll.promise)
      .mockReturnValueOnce(filtered.promise).mockReturnValueOnce(switched.promise);
    let state = createInitialState();
    state.uiState.analytics.rangeStartDate = '2026-11-28';
    state.uiState.analytics.rangeEndDate = '2026-11-28';
    mocks.useAppState.mockImplementation(() => ({ state, updateUiState: mocks.updateUiState }));
    const { rerender } = render(<AnalyticsPage />);

    await act(async () => vi.advanceTimersByTime(15_000));
    expect(mocks.query).toHaveBeenCalledTimes(1);
    await act(async () => first.resolve(summary('original-result')));
    expect(screen.getAllByText('original-result').length).toBeGreaterThan(0);
    await act(async () => vi.advanceTimersByTime(5000));
    expect(mocks.query).toHaveBeenCalledTimes(2);

    state = { ...state, uiState: { ...state.uiState, analytics: { ...state.uiState.analytics, rangeStartDate: '2026-11-27' } } };
    rerender(<AnalyticsPage />);
    expect(mocks.query).toHaveBeenLastCalledWith(expect.objectContaining({ startDate: '2026-11-27' }));
    expect(screen.queryByText('original-result')).not.toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('正在加载统计');
    await act(async () => poll.resolve(summary('late-obsolete-result')));
    expect(screen.queryByText('late-obsolete-result')).not.toBeInTheDocument();
    await act(async () => filtered.resolve(summary('filtered-result')));
    expect(screen.getAllByText('filtered-result').length).toBeGreaterThan(0);

    state = { ...state, dataDirectoryPath: 'D:/different-database' };
    rerender(<AnalyticsPage />);
    expect(mocks.query).toHaveBeenCalledTimes(4);
    expect(screen.queryByText('filtered-result')).not.toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('正在加载统计');
    await act(async () => switched.resolve(summary('new-database-result')));
    expect(screen.getAllByText('new-database-result').length).toBeGreaterThan(0);
  });
});
