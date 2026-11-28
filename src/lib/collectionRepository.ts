type Mutation = Parameters<NonNullable<Window['desktopApi']>['mutateCollection']>[0];
const pending = new Map<string, Promise<unknown>>();
const dirty = new Map<string, Mutation>();
const superseded = new Map<string, string[]>();
const knownCreates = new Set<string>();
let generation = 0;
function mutationKey(operation: Mutation) {
  return JSON.stringify([operation.expectedDataDirectoryPath || '',
    operation.operation === 'deleteArchiveGroup' ? 'todos' : operation.collection, operation.id || operation.item?.id || '']);
}

export async function mutateCollection(payload: Mutation) {
  const retry = Boolean(payload.requestId);
  payload = { ...payload, requestId: payload.requestId || crypto.randomUUID() };
  const key = mutationKey(payload);
  if (!retry && payload.operation === 'upsert') {
    if (knownCreates.has(key) && payload.item) {
      payload = { ...payload, operation: 'patch', id: payload.item.id,
        changes: Object.fromEntries(Object.entries(payload.item).filter(([field]) => !['id', 'createdAt'].includes(field))) };
    } else {
      knownCreates.add(key);
      if (knownCreates.size > 1024) knownCreates.delete(knownCreates.values().next().value!);
    }
  }
  const unsaved = [...dirty.values()].reverse().find(item => mutationKey(item) === key);
  if (!retry && payload.operation === 'patch' && unsaved?.operation === 'patch') {
    payload = { ...payload, changes: { ...unsaved.changes, ...payload.changes } };
    superseded.set(payload.requestId!, [unsaved.requestId!, ...(superseded.get(unsaved.requestId!) || [])]);
  }
  const previous = pending.get(key) || Promise.resolve();
  const currentGeneration = generation;
  dirty.set(payload.requestId!, payload);
  const transmit = async (operation: Mutation) => {
    if (generation !== currentGeneration) return { ok: true, canceled: true };
    const result = await window.desktopApi!.mutateCollection(operation);
    if (!result?.ok) throw new Error(result?.error === 'database_changed' ? '数据目录已切换，请重新打开记录' : '保存失败，请重试');
    dirty.delete(operation.requestId!);
    for (const requestId of superseded.get(operation.requestId!) || []) { dirty.delete(requestId); superseded.delete(requestId); }
    superseded.delete(operation.requestId!);
    return result;
  };
  const next = previous.catch(() => undefined).then(async () => {
    const prefix: Mutation[] = [];
    for (const operation of dirty.values()) {
      if (operation.requestId === payload.requestId) break;
      const operationKey = mutationKey(operation);
      if (operationKey === key) prefix.push(operation);
    }
    // A later patch may supersede a failed patch, but completion/deletion are order barriers.
    if (payload.operation !== 'patch' || prefix.some(operation => operation.operation !== 'patch')) {
      for (const operation of prefix) if (dirty.has(operation.requestId!)) await transmit(operation);
    }
    return transmit(payload);
  });
  pending.set(key, next);
  try { return await next; }
  finally { if (pending.get(key) === next) pending.delete(key); }
}

export function hasPendingCollectionWrites() { return dirty.size > 0; }
export function getPendingCollectionWrites() { return [...dirty.values()]; }
export async function flushCollectionWrites() {
  await Promise.allSettled([...pending.values()]);
  while (dirty.size) {
    for (const operation of [...dirty.values()]) {
      if (dirty.has(operation.requestId!)) await mutateCollection(operation);
    }
  }
}
export function discardCollectionWrites() {
  generation += 1;
  dirty.clear();
  superseded.clear();
}
