import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { SyncConfig, SyncManifest } from '../../types/schema';
import type { ExtendedSyncProvider } from './webdavAdapter';

export type SupabaseSyncConfig = NonNullable<SyncConfig['supabase']>;

const MANIFEST_OBJECT_PATH = 'manifest.json';
const BLOBS_PREFIX = 'blobs';

/**
 * 规范化 Blob 存储对象路径，避免多余前导斜杠
 */
function normalizeBlobKey(key: string): string {
  return key.replace(/^\/+/, '');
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

  private readonly client: SupabaseClient;
  private readonly bucket: string;
  private readonly url: string;
  private readonly anonKey: string;

  constructor(config: SupabaseSyncConfig) {
    this.url = config.url.trim().replace(/\/+$/, '');
    this.anonKey = config.anonKey.trim();
    this.bucket = config.bucket.trim();

    this.client = createClient(this.url, this.anonKey, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
        detectSessionInUrl: false,
      },
    });
  }

  async testConnection(): Promise<{ ok: boolean; message: string }> {
    if (!this.url) {
      return { ok: false, message: '请填写 Supabase / MemFire Cloud 项目 URL' };
    }
    if (!this.anonKey) {
      return { ok: false, message: '请填写 Anon Key' };
    }
    if (!this.bucket) {
      return { ok: false, message: '请填写 Storage Bucket 名称' };
    }

    try {
      const { error } = await this.client.storage.from(this.bucket).list('', {
        limit: 1,
      });

      if (error) {
        return {
          ok: false,
          message: `访问 Bucket「${this.bucket}」失败：${formatSupabaseError(error, '请检查 URL、Anon Key 及 Bucket 读写策略')}`,
        };
      }

      return {
        ok: true,
        message: `连接成功，Bucket「${this.bucket}」可正常访问`,
      };
    } catch (err) {
      return {
        ok: false,
        message:
          err instanceof Error
            ? `连接失败：${err.message}`
            : '连接 Supabase Storage 失败',
      };
    }
  }

  async pullManifest(): Promise<SyncManifest | null> {
    const { data, error } = await this.client.storage
      .from(this.bucket)
      .download(MANIFEST_OBJECT_PATH);

    if (error) {
      if (isNotFoundError(error)) {
        return null;
      }
      throw new Error(
        `拉取清单 manifest.json 失败：${formatSupabaseError(error, '未知错误')}`,
      );
    }

    if (!data) {
      return null;
    }

    const text = (await data.text()).trim();
    if (!text) {
      return null;
    }

    const parsed = JSON.parse(text) as Partial<SyncManifest>;
    if (!parsed || !Array.isArray(parsed.questions)) {
      throw new Error('远端 manifest.json 格式无效');
    }

    return {
      version: 1,
      updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : Date.now(),
      questions: parsed.questions,
    };
  }

  async pushManifest(manifest: SyncManifest): Promise<void> {
    const payload = new Blob([JSON.stringify(manifest)], {
      type: 'application/json; charset=utf-8',
    });

    const { error } = await this.client.storage
      .from(this.bucket)
      .upload(MANIFEST_OBJECT_PATH, payload, {
        upsert: true,
        contentType: 'application/json; charset=utf-8',
        cacheControl: '0',
      });

    if (error) {
      throw new Error(
        `上传清单 manifest.json 失败：${formatSupabaseError(error, '请确认 Bucket 具备写入/覆盖权限')}`,
      );
    }
  }

  async uploadBlob(key: string, blob: Blob): Promise<void> {
    const objectPath = `${BLOBS_PREFIX}/${normalizeBlobKey(key)}`;
    const { error } = await this.client.storage
      .from(this.bucket)
      .upload(objectPath, blob, {
        upsert: true,
        contentType: blob.type || 'application/octet-stream',
        cacheControl: '31536000',
      });

    if (error) {
      throw new Error(
        `上传图片 ${key} 失败：${formatSupabaseError(error, '未知错误')}`,
      );
    }
  }

  async downloadBlob(key: string): Promise<Blob | null> {
    const objectPath = `${BLOBS_PREFIX}/${normalizeBlobKey(key)}`;
    const { data, error } = await this.client.storage
      .from(this.bucket)
      .download(objectPath);

    if (error) {
      if (isNotFoundError(error)) {
        return null;
      }
      throw new Error(
        `下载图片 ${key} 失败：${formatSupabaseError(error, '未知错误')}`,
      );
    }

    return data ?? null;
  }

  /**
   * 分页列举 Bucket 下 blobs/ 目录内已存在的全部对象名称，支撑严格增量上传
   */
  async listRemoteBlobs(): Promise<Set<string> | null> {
    try {
      const existing = new Set<string>();
      const pageSize = 1000;
      let offset = 0;

      while (true) {
        const { data, error } = await this.client.storage
          .from(this.bucket)
          .list(BLOBS_PREFIX, {
            limit: pageSize,
            offset,
          });

        if (error) {
          if (isNotFoundError(error)) {
            return existing;
          }
          return null;
        }

        if (!data || data.length === 0) {
          break;
        }

        for (const item of data) {
          if (item.name && item.name !== '.emptyFolderPlaceholder') {
            existing.add(item.name);
          }
        }

        if (data.length < pageSize) {
          break;
        }
        offset += pageSize;
      }

      return existing;
    } catch {
      return null;
    }
  }
}
