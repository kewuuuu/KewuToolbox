import { useCallback, useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import type { ArchiveGroup, CollectionMap, CollectionName, CollectionPage, CollectionQuery } from '@/types/collections';
import { useAppSelector } from '@/store/AppContext';
import { mutateCollection } from '@/lib/collectionRepository';
export { mutateCollection } from '@/lib/collectionRepository';

function useRemotePage<T>(key: string, query: CollectionQuery, load: (query: CollectionQuery) => Promise<CollectionPage<T>>, collections: CollectionName[], enabled: boolean) {
  const directory = useAppSelector(value => value.state.dataDirectoryPath);
  const [page, setPage] = useState(1);
  const [snapshot, setSnapshot] = useState<CollectionPage<T> | null>(null);
  const [loading, setLoading] = useState(enabled);
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const queryKey = JSON.stringify({ ...query, page: undefined });
  const activeKey = `${directory}:${key}:${queryKey}`;
  const previousKey = useRef(activeKey);
  const activePage = previousKey.current === activeKey ? page : 1;
  const loadRef = useRef(load);
  loadRef.current = load;
  useEffect(() => {
    previousKey.current = activeKey;
    setPage(1);
    setSnapshot(null);
  }, [activeKey]);
  useEffect(() => {
    if (!enabled) return;
    let disposed = false;
    setLoading(true);
    setError('');
    void loadRef.current({ ...JSON.parse(queryKey), page: activePage, expectedDataDirectoryPath: directory }).then(result => {
      if (disposed) return;
      if (!result?.ok) throw new Error('读取失败，请重试');
      setSnapshot(result);
      if (result.page !== activePage) setPage(result.page);
    }).catch(reason => {
      if (!disposed) setError(reason instanceof Error ? reason.message : '读取失败，请重试');
    }).finally(() => { if (!disposed) setLoading(false); });
    return () => { disposed = true; };
  }, [activeKey, activePage, directory, enabled, queryKey, revision]);
  const collectionSignature = collections.join(',');
  useEffect(() => {
    if (!enabled) return;
    return window.desktopApi?.onCollectionChanged?.(event => {
      if (event.collections.some(name => collectionSignature.split(',').includes(name))) setRevision(value => value + 1);
    });
  }, [collectionSignature, enabled]);
  return {
    page: snapshot?.page ?? activePage, pageCount: snapshot?.pageCount ?? 1, total: snapshot?.total ?? 0,
    pageItems: snapshot?.items ?? [], setPage, loading, error, reload: () => setRevision(value => value + 1),
  };
}

export function useCollectionPage<K extends CollectionName>(collection: K, query: CollectionQuery = {}, enabled = true) {
  return useRemotePage<CollectionMap[K]>(collection, query,
    payload => window.desktopApi!.queryCollection({ collection, ...payload }), [collection], enabled && Boolean(window.desktopApi?.isElectron));
}
export function useArchiveGroups(query: CollectionQuery = {}, enabled = true) {
  return useRemotePage<ArchiveGroup>('archive-groups', query,
    payload => window.desktopApi!.queryArchiveGroups(payload), ['archives', 'todos'], enabled && Boolean(window.desktopApi?.isElectron));
}

export function useCollectionItem<K extends CollectionName>(collection: K, id: string | undefined, fallback?: CollectionMap[K]) {
  const directory = useAppSelector(value => value.state.dataDirectoryPath);
  const remote = Boolean(window.desktopApi?.isElectron);
  const [item, setItem] = useState<CollectionMap[K] | null>(fallback ?? null);
  const [loading, setLoading] = useState(remote);
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const editRevision = useRef(0);
  const pending = useRef(new Map<string, number>());
  const itemKey = `${directory}:${collection}:${id}`;
  const activeItemKey = useRef(itemKey);
  activeItemKey.current = itemKey;
  const itemRef = useRef(item);
  itemRef.current = item;
  useEffect(() => {
    if (!remote) { setItem(fallback ?? null); return; }
    setItem(null);
  }, [collection, directory, id, remote, fallback]);
  useEffect(() => {
    if (!remote || !id || (pending.current.get(itemKey) ?? 0) > 0) return;
    let disposed = false;
    const edit = editRevision.current;
    setLoading(true);
    void window.desktopApi!.getCollectionItem({ collection, id, expectedDataDirectoryPath: directory }).then(result => {
      if (disposed || edit !== editRevision.current) return;
      if (!result?.ok) throw new Error('读取失败');
      setItem(result.item);
      setError('');
    }).catch(reason => { if (!disposed) setError(String(reason instanceof Error ? reason.message : reason)); })
      .finally(() => { if (!disposed) setLoading(false); });
    return () => { disposed = true; };
  }, [collection, directory, id, itemKey, remote, revision]);
  useEffect(() => {
    if (!remote) return;
    return window.desktopApi?.onCollectionChanged?.(event => {
      if (event.collections.includes(collection) && !(pending.current.get(activeItemKey.current) ?? 0)) setRevision(value => value + 1);
    });
  }, [collection, remote]);
  const save = useCallback(async (next: CollectionMap[K]) => {
    const current = itemRef.current;
    const changes = Object.fromEntries(Object.entries(next).filter(([key, value]) =>
      key !== 'id' && JSON.stringify(current?.[key]) !== JSON.stringify(value)));
    itemRef.current = next;
    const edit = ++editRevision.current;
    const key = `${directory}:${collection}:${next.id}`;
    setItem(next);
    pending.current.set(key, (pending.current.get(key) ?? 0) + 1);
    let reloadAfterFlush = false;
    try {
      const result = await mutateCollection({ collection, operation: 'patch', id: next.id, changes, expectedDataDirectoryPath: directory });
      reloadAfterFlush = 'canceled' in result;
      if (key === activeItemKey.current && edit === editRevision.current) {
        if ('item' in result && result.item) { itemRef.current = result.item as CollectionMap[K]; setItem(result.item as CollectionMap[K]); }
        setError('');
      }
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : '保存失败';
      if (key === activeItemKey.current) setError(message);
      toast.error(message);
      throw reason;
    } finally {
      const remaining = (pending.current.get(key) ?? 1) - 1;
      if (remaining > 0) pending.current.set(key, remaining);
      else pending.current.delete(key);
      if (!remaining && reloadAfterFlush && key === activeItemKey.current) setRevision(value => value + 1);
    }
  }, [collection, directory]);
  return { item: remote ? item : fallback ?? null, loading, error, save, setItem, remote };
}
