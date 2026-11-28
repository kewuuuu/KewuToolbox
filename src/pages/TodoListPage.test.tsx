import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createInitialState } from '@/data/initialState';
import TodoListPage from './TodoListPage';

const mocks = vi.hoisted(() => ({ context: vi.fn(), add: vi.fn(), ui: vi.fn() }));
vi.mock('@/store/AppContext', () => ({ useAppUserState: mocks.context }));
vi.mock('@/hooks/useCollection', () => ({ useCollectionPage: () => ({ pageItems: [], total: 0, page: 1,
  pageCount: 1, setPage: vi.fn(), loading: false, error: '' }) }));
vi.mock('@/components/layout/DashboardLayout', () => ({ DashboardLayout: ({ children }) => <div>{children}</div> }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

describe('todo creation with delayed IPC', () => {
  beforeEach(() => {
    const state = createInitialState();
    state.uiState.todos = { ...state.uiState.todos, showForm: true, title: '测试任务' };
    mocks.context.mockReturnValue({ state, addTodo: mocks.add, completeTodo: vi.fn(), updateUiState: mocks.ui });
  });
  afterEach(() => { cleanup(); vi.resetAllMocks(); });

  it('locks the form against double creation and gives each successful task a new UUID', async () => {
    const first = deferred<void>();
    mocks.add.mockReturnValueOnce(first.promise).mockResolvedValue(undefined);
    render(<MemoryRouter><TodoListPage /></MemoryRouter>);
    const create = screen.getByRole('button', { name: '创建' });
    fireEvent.click(create);
    fireEvent.click(create);
    expect(mocks.add).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: '创建中...' })).toBeDisabled();
    expect(screen.getByPlaceholderText('待办标题')).toBeDisabled();
    await act(async () => first.resolve());
    await act(async () => fireEvent.click(screen.getByRole('button', { name: '创建' })));
    const ids = mocks.add.mock.calls.map(([task]) => task.id);
    expect(ids[0]).toMatch(/^todo-[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i);
    expect(ids[1]).not.toBe(ids[0]);
  });

  it('preserves the draft and its task id after failure so retry cannot create another pending record', async () => {
    const first = deferred<void>();
    mocks.add.mockReturnValueOnce(first.promise).mockResolvedValue(undefined);
    render(<MemoryRouter><TodoListPage /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: '创建' }));
    await act(async () => first.reject(new Error('disk full')));
    expect(mocks.ui).not.toHaveBeenCalled();
    expect(screen.getByPlaceholderText('待办标题')).toHaveValue('测试任务');
    await act(async () => fireEvent.click(screen.getByRole('button', { name: '创建' })));
    expect(mocks.add.mock.calls[1][0].id).toBe(mocks.add.mock.calls[0][0].id);
  });
});
