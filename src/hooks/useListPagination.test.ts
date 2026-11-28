import { act, renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { useListPagination } from './useListPagination';

describe('bounded list rendering', () => {
  it('keeps every item reachable while bounding each page', () => {
    const items = Array.from({ length: 123 }, (_, i) => i);
    const { result } = renderHook(() => useListPagination(items));
    expect(result.current.pageItems).toEqual(items.slice(0, 50));
    act(() => result.current.setPage(2));
    expect(result.current.pageItems).toEqual(items.slice(50, 100));
    act(() => result.current.setPage(3));
    expect(result.current.pageItems).toEqual(items.slice(100));
  });
  it('resets searches and clamps the page after the last item is deleted', () => {
    const { result, rerender } = renderHook(({ count, key }) => useListPagination(Array.from({ length: count }, (_, i) => i), key),
      { initialProps: { count: 101, key: 'all' } });
    act(() => result.current.setPage(3));
    rerender({ count: 100, key: 'all' });
    expect(result.current.page).toBe(2);
    rerender({ count: 101, key: 'all' });
    expect(result.current.page).toBe(2);
    rerender({ count: 101, key: 'filtered' });
    expect(result.current.page).toBe(1);
  });
});
