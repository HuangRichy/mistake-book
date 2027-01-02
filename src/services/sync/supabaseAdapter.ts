import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { t } from '../../i18n';
import type {
  SyncConfig,
  SyncManifest,
  SyncManifestWithMeta,
  SyncPushManifestOptions,
  SyncPushManifestResult,
} from '../../types/schema';
import { isValidBlobKey } from '../../utils/id';
import { computeManifestHash, SyncConflictError } from './syncErrors';
import { isAllowedSyncUrl, type ExtendedSyncProvider } from './webdavAdapter';

export type SupabaseSyncConfig = NonNullable<SyncConfig['supabase']>;

const MANIFEST_OBJECT_PATH = 'manifest.json';
const BLOBS_PREFIX = 'blobs';
const MAX_LIST_REMOTE_BLOB_PAGES = 200;

/**
 * 校验 Supabase / MemFire 项目 URL 是否为安全的 https 或本地/局域网 http 地址
 */
function isValidHttpUrl(rawUrl: string): boolean {
  return isAllowedSyncUrl(rawUrl);
}

/**
 * 校验并返回合法的 Blob Key，禁止路径穿越与斜杠
 */
function assertValidBlobKey(key: string): string {
  if (!isValidBlobKey(key)) {
    throw new Error(t('syncAdapter.common.invalidBlobKey', { key }));
  }
  return key;
}

/**
 * 判断 Supabase Storage 返回的错误是否属于“目标对象不存在 / 404”
 */
function isNotFoundError(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false;
  }
  const errObj = error as {
    statusCode?: string | number;
    status?: number;
    message?: string;
    name?: string;
  };
  const status = Number(errObj.statusCode ?? errObj.status);
  if (status === 404 || status === 400) {
    const msg = (errObj.message ?? '').toLowerCase();
    if (status === 404 || msg.includes('not found') || msg.includes('does not exist')) {
      return true;
    }
  }
  const msg = (errObj.message ?? '').toLowerCase();
  return (
    msg.includes('object not found') ||
    msg.includes('not_found') ||
    msg.includes('the resource was not found')
  );
}

/**
 * 提取可读的错误信息
 */
function formatSupabaseError(error: unknown, fallback: string): string {
  if (error && typeof error === 'object' && 'message' in error) {
    const msg = String((error as { message: unknown }).message ?? '').trim();
    if (msg) {
      return msg;
    }
  }
  return fallback;
}

/**
 * 基于 Supabase Storage 的云同步提供方（同时兼容海外 Supabase 与国内 MemFire Cloud）
 * 零建表门槛：所有数据统一存取在指定 Storage Bucket 的 manifest.json 与 blobs/<key> 中
 */
export class SupabaseSyncProvider implements ExtendedSyncProvider {
  readonly id = 'supabase';

  private client: SupabaseClient | null = null;
  private readonly bucket: string;
  private readonly url: string;
  private readonly anonKey: string;

  constructor(config: SupabaseSyncConfig) {
    this.url = config.url.trim().replace(/\/+$/, '');
    this.anonKey = config.anonKey.trim();
    this.bucket = config.bucket.trim();
  }

  /**
   * 延迟初始化 Supabase 客户端，构造前先校验 URL 与关键配置，避免无效地址在构造期直接抛错
   */
  private getClient(): SupabaseClient {
    if (this.client) {
      return this.client;
    }
    if (!isValidHttpUrl(this.url)) {
      throw new Error(t('syncAdapter.supabase.invalidUrl'));
    }
    if (!this.anonKey) {
      throw new Error(t('syncAdapter.supabase.missingAnonKey'));
    }
    if (!this.bucket) {
      throw new Error(t('syncAdapter.supabase.missingBucket'));
    }

    const fetchWithTimeout: typeof fetch = async (input, init) => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 60_000);
      const upstream = init?.signal;
      const onUpstreamAbort = () => controller.abort();
      if (upstream) {
        if (upstream.aborted) {
          controller.abort();
        } else {
          upstream.addEventListener('abort', onUpstreamAbort, { once: true });
        }
      }
      try {
        return await fetch(input, { ...init, signal: controller.signal });
      } finally {
        clearTimeout(timer);
        if (upstream) {
          upstream.removeEventListener('abort', onUpstreamAbort);
        }
      }
    };

    this.client = createClient(this.url, this.anonKey, {
      global: {
        fetch: fetchWithTimeout,
      },
      auth: {
        persistSession: false,
        autoRefreshToken: false,
        detectSessionInUrl: false,
      },
    });
    return this.client;
  }

  async testConnection(): Promise<{ ok: boolean; message: string }> {
    if (!this.url) {
      return { ok: false, message: t('syncAdapter.supabase.testMissingUrl') };
    }
    if (!isValidHttpUrl(this.url)) {
      return { ok: false, message: t('syncAdapter.supabase.testInvalidUrl') };
    }
    if (!this.anonKey) {
      return { ok: false, message: t('syncAdapter.supabase.testMissingAnonKey') };
    }
    if (!this.bucket) {
      return { ok: false, message: t('syncAdapter.supabase.testMissingBucket') };
    }

    try {
      const client = this.getClient();
      const { error } = await client.storage.from(this.bucket).list('', {
        limit: 1,
      });

      if (error) {
        return {
          ok: false,
          message: t('syncAdapter.supabase.bucketAccessFailed', {
            bucket: this.bucket,
            detail: formatSupabaseError(error, t('syncAdapter.supabase.bucketAccessHint')),
          }),
        };
      }

      return {
        ok: true,
        message: t('syncAdapter.supabase.testSuccess', { bucket: this.bucket }),
      };
    } catch (err) {
      return {
        ok: false,
        message:
          err instanceof Error
            ? t('syncAdapter.supabase.connectFailed', { error: err.message })
            : t('syncAdapter.supabase.connectFailedGeneric'),
      };
    }
  }

  async pullManifestWithMeta(): Promise<SyncManifestWithMeta | null> {
    const client = this.getClient();
    const { data, error } = await client.storage
      .from(this.bucket)
      .download(MANIFEST_OBJECT_PATH);

    if (error) {
      if (isNotFoundError(error)) {
        return null;
      }
      throw new Error(
        t('syncAdapter.supabase.pullManifestFailed', {
          detail: formatSupabaseError(error, t('syncAdapter.common.unknownError')),
        }),
      );
    }

    if (!data) {
      return null;
    }

    const text = (await data.text()).trim();
    if (!text) {
      return null;
    }

    let parsed: Partial<SyncManifest>;
    try {
      parsed = JSON.parse(text) as Partial<SyncManifest>;
    } catch {
      throw new Error(t('syncAdapter.common.invalidManifestFormat'));
    }
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.questions)) {
      throw new Error(t('syncAdapter.common.invalidManifestFormat'));
    }

    const revision =
      typeof parsed.revision === 'number' && Number.isFinite(parsed.revision)
        ? Math.max(0, Math.floor(parsed.revision))
        : 0;
    const etag = computeManifestHash(text);

    return {
      manifest: {
        version: 1,
        updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : Date.now(),
        revision,
        questions: parsed.questions,
        ...(Array.isArray(parsed.folders) ? { folders: parsed.folders } : {}),
        ...(parsed.blobSha256 && typeof parsed.blobSha256 === 'object' && !Array.isArray(parsed.blobSha256)
          ? { blobSha256: parsed.blobSha256 as Record<string, string> }
          : {}),
      },
      etag,
      revision,
    };
  }

  async pullManifest(): Promise<SyncManifest | null> {
    const meta = await this.pullManifestWithMeta();
    return meta ? meta.manifest : null;
  }

  async pushManifest(
    manifest: SyncManifest,
    options?: SyncPushManifestOptions,
  ): Promise<SyncPushManifestResult> {
    // 写入前核对远端 revision / 内容哈希，防止并发静默覆盖
    if (
      options?.createOnly ||
      options?.expectedEtag != null ||
      options?.expectedRevision != null ||
      options?.expectedManifestHash != null
    ) {
      const latestRemote = await this.pullManifestWithMeta();
      if (options.createOnly && latestRemote) {
        throw new SyncConflictError('Supabase 远端清单已被其他设备创建（并发冲突）');
      }
      if (latestRemote) {
        if (options.expectedRevision != null) {
          const remoteRev = latestRemote.revision ?? 0;
          if (remoteRev !== options.expectedRevision) {
            throw new SyncConflictError(
              `Supabase 清单修订号冲突（期望 ${options.expectedRevision}，远端 ${remoteRev}）`,
            );
          }
        }
        if (
          options.expectedEtag &&
          latestRemote.etag &&
          latestRemote.etag !== options.expectedEtag
        ) {
          throw new SyncConflictError('Supabase 清单内容哈希已变化（并发冲突）');
        }
        if (
          options.expectedManifestHash &&
          latestRemote.etag &&
          latestRemote.etag !== options.expectedManifestHash
        ) {
          throw new SyncConflictError('Supabase 清单内容哈希已变化（并发冲突）');
        }
      }
    }

    const client = this.getClient();
    const rawJson = JSON.stringify(manifest);
    const payload = new Blob([rawJson], {
      type: 'application/json; charset=utf-8',
    });

    const { error } = await client.storage
      .from(this.bucket)
      .upload(MANIFEST_OBJECT_PATH, payload, {
        upsert: true,
        contentType: 'application/json; charset=utf-8',
        cacheControl: '0',
      });

    if (error) {
      throw new Error(
        t('syncAdapter.supabase.pushManifestFailed', {
          detail: formatSupabaseError(error, t('syncAdapter.supabase.pushManifestHint')),
        }),
      );
    }

    return { etag: computeManifestHash(rawJson) };
  }

  async uploadBlob(key: string, blob: Blob): Promise<void> {
    const safeKey = assertValidBlobKey(key);
    const client = this.getClient();
    const objectPath = `${BLOBS_PREFIX}/${safeKey}`;
    const { error } = await client.storage
      .from(this.bucket)
      .upload(objectPath, blob, {
        upsert: true,
        contentType: blob.type || 'application/octet-stream',
        cacheControl: '31536000',
      });

    if (error) {
      throw new Error(
        t('syncAdapter.supabase.uploadBlobFailed', {
          key: safeKey,
          detail: formatSupabaseError(error, t('syncAdapter.common.unknownError')),
        }),
      );
    }
  }

  async downloadBlob(key: string): Promise<Blob | null> {
    const safeKey = assertValidBlobKey(key);
    const client = this.getClient();
    const objectPath = `${BLOBS_PREFIX}/${safeKey}`;
    const { data, error } = await client.storage
      .from(this.bucket)
      .download(objectPath);

    if (error) {
      if (isNotFoundError(error)) {
        return null;
      }
      throw new Error(
        t('syncAdapter.supabase.downloadBlobFailed', {
          key: safeKey,
          detail: formatSupabaseError(error, t('syncAdapter.common.unknownError')),
        }),
      );
    }

    if (!data) {
      return null;
    }
    if (data.size === 0) {
      throw new Error(t('syncAdapter.common.emptyBlobDownload', { key: safeKey }));
    }
    return data;
  }

  /**
   * 分页列举 Bucket 下 blobs/ 目录内已存在的全部对象名称，支撑严格增量上传。
   * 最多分页 200 页，遇到非 404 错误立即抛错避免静默全量重传或误判。
   */
  async listRemoteBlobs(): Promise<Set<string> | null> {
    const client = this.getClient();
    const existing = new Set<string>();
    const pageSize = 1000;
    let offset = 0;

    for (let page = 0; page < MAX_LIST_REMOTE_BLOB_PAGES; page += 1) {
      const { data, error } = await client.storage
        .from(this.bucket)
        .list(BLOBS_PREFIX, {
          limit: pageSize,
          offset,
        });

      if (error) {
        if (isNotFoundError(error)) {
          return existing;
        }
        throw new Error(
          t('syncAdapter.supabase.bucketAccessFailed', {
            bucket: this.bucket,
            detail: formatSupabaseError(error, t('syncAdapter.common.unknownError')),
          }),
        );
      }

      if (!data || data.length === 0) {
        break;
      }

      for (const item of data) {
        if (
          item.name &&
          item.name !== '.emptyFolderPlaceholder' &&
          isValidBlobKey(item.name)
        ) {
          existing.add(item.name);
        }
      }

      if (data.length < pageSize) {
        break;
      }
      offset += pageSize;
    }

    return existing;
  }
}
