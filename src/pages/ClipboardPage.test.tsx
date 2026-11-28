import type { ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { toast } from 'sonner';
import ClipboardPage from './ClipboardPage';

vi.mock('@/components/layout/DashboardLayout', () => ({ DashboardLayout: ({ children }: { children: ReactNode }) => <div>{children}</div> }));
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn() } }));
let changed: (payload: { current?: ClipboardSnapshot; history?: ClipboardSnapshot[] }) => void;
const snapshot = (id: string): ClipboardSnapshot => ({ id, kind: 'text', text: id, capturedAt: '2026-11-28T10:00:00Z' });
beforeEach(() => { vi.useFakeTimers(); vi.clearAllMocks(); });
afterEach(() => { cleanup(); delete window.desktopApi; vi.useRealTimers(); });

it('uses clipboard events instead of fetching the whole history every 1.2 seconds', async () => {
  const getHistory = vi.fn().mockResolvedValue([snapshot('initial')]);
  const getCurrent = vi.fn().mockResolvedValue(snapshot('initial'));
  window.desktopApi = { isElectron: true, getClipboardCurrent: getCurrent, getClipboardHistory: getHistory,
    onClipboardChanged: (callback: typeof changed) => { changed = callback; return vi.fn(); },
  } as unknown as NonNullable<Window['desktopApi']>;
  await act(async () => { render(<ClipboardPage />); });
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'edited draft' } });
  await act(async () => { await vi.advanceTimersByTimeAsync(6000); });
  expect(getHistory).toHaveBeenCalledTimes(1);
  expect(getCurrent).toHaveBeenCalledTimes(1);
  expect(screen.getByRole('textbox')).toHaveValue('edited draft');
  act(() => changed({ current: snapshot('new clipboard') }));
  expect(screen.getByRole('textbox')).toHaveValue('new clipboard');
});

it('does not let a delayed initial read overwrite a newer clipboard event', async () => {
  let resolve!: (snapshot: ClipboardSnapshot) => void;
  const pending = new Promise<ClipboardSnapshot>(done => { resolve = done; });
  window.desktopApi = { isElectron: true, getClipboardCurrent: () => pending, getClipboardHistory: async () => [],
    onClipboardChanged: (callback: typeof changed) => { changed = callback; return vi.fn(); },
  } as unknown as NonNullable<Window['desktopApi']>;
  render(<ClipboardPage />);
  act(() => changed({ current: snapshot('fresh') }));
  await act(async () => { resolve(snapshot('stale')); });
  expect(screen.getByRole('textbox')).toHaveValue('fresh');
});

it('reports rejected history restore requests instead of leaving an unhandled rejection', async () => {
  window.desktopApi = { isElectron: true, getClipboardCurrent: async () => snapshot('item'),
    getClipboardHistory: async () => [snapshot('item')], onClipboardChanged: () => vi.fn(),
    writeClipboardItem: vi.fn(), restoreClipboardHistoryItem: vi.fn().mockRejectedValue(new Error('missing image')),
  } as unknown as NonNullable<Window['desktopApi']>;
  await act(async () => { render(<ClipboardPage />); });
  fireEvent.mouseDown(screen.getByRole('tab', { name: /^剪贴板$/ }), { button: 0, ctrlKey: false });
  // Radix tabs select on mouse down.
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: /文本 item/ })); });
  expect(toast.error).toHaveBeenCalledWith('复制历史项失败', { description: 'missing image' });
});
