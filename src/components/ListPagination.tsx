import { Button } from '@/components/ui/button';

interface ListPaginationProps {
  page: number;
  pageCount: number;
  total: number;
  setPage: (page: number) => void;
}

export function ListPagination({ page, pageCount, total, setPage }: ListPaginationProps) {
  if (pageCount <= 1) return null;
  return <nav aria-label="列表分页" className="flex items-center justify-between gap-3 py-3">
    <span className="text-xs text-muted-foreground">共 {total} 项 · 第 {page} / {pageCount} 页</span>
    <div className="flex items-center gap-2">
      <Button size="sm" variant="outline" disabled={page <= 1} onClick={() => setPage(page - 1)}>上一页</Button>
      <Button size="sm" variant="outline" disabled={page >= pageCount} onClick={() => setPage(page + 1)}>下一页</Button>
    </div>
  </nav>;
}
