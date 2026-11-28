import { useEffect, useState } from 'react';

export function useListPagination<T>(items: T[], resetKey: unknown = undefined, pageSize = 50) {
  const [cursor, setCursor] = useState({ page: 1, key: resetKey });
  const pageCount = Math.max(1, Math.ceil(items.length / pageSize));
  const page = cursor.key === resetKey ? Math.min(cursor.page, pageCount) : 1;
  useEffect(() => {
    setCursor(previous => previous.key === resetKey && previous.page <= pageCount
      ? previous : { page: previous.key === resetKey ? pageCount : 1, key: resetKey });
  }, [pageCount, resetKey]);
  return {
    page,
    pageCount,
    pageItems: items.slice((page - 1) * pageSize, page * pageSize),
    total: items.length,
    setPage: (next: number) => setCursor({ page: Math.max(1, Math.min(pageCount, next)), key: resetKey }),
  };
}
