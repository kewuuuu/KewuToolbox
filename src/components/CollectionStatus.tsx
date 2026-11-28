import { Button } from '@/components/ui/button';

export function CollectionStatus({ loading, error, reload }: { loading: boolean; error: string; reload?: () => void }) {
  if (!loading && !error) return null;
  return <div role="status" className="flex items-center gap-3 py-2 text-sm text-muted-foreground">
    <span>{error || '正在加载...'}</span>
    {error && reload && <Button size="sm" variant="outline" onClick={reload}>重试</Button>}
  </div>;
}
