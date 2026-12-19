/**
 * 同步乐观并发冲突错误（例如 HTTP 412 Precondition Failed 或远端 revision/hash 已变化）
 */
export class SyncConflictError extends Error {
  readonly status = 412;
  readonly code = 'SYNC_CONFLICT';

  constructor(message = '云端清单已在其他设备更新（412 并发冲突）') {
    super(message);
    this.name = 'SyncConflictError';
  }
}

export function isSyncConflictError(err: unknown): err is SyncConflictError {
  if (err instanceof SyncConflictError) return true;
  if (err && typeof err === 'object') {
    const rec = err as { status?: unknown; code?: unknown; name?: unknown };
    if (rec.status === 412 || rec.code === 'SYNC_CONFLICT' || rec.name === 'SyncConflictError') {
      return true;
    }
  }
  return false;
}

/**
 * 计算同步清单内容的稳定 FNV-1a 哈希（用于无原生 ETag 远端如 Supabase 的版本守卫）
 */
export function computeManifestHash(rawJson: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < rawJson.length; i += 1) {
    hash ^= rawJson.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `fnv1a-${(hash >>> 0).toString(16).padStart(8, '0')}`;
}
