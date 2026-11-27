import Dexie, { type Table } from 'dexie';
import type {
  BlobRecord,
  MistakeQuestion,
  SyncConfig,
  VlmConfig,
} from '../types/schema';

// 元数据配置表记录结构
export interface MetaRecord {
  key: string;
  value: unknown;
  updatedAt: number;
}

const META_KEY_VLM_CONFIG = 'vlm_config';
const META_KEY_SYNC_CONFIG = 'sync_config';

const DEFAULT_VLM_CONFIG: VlmConfig = {
  provider: 'openai',
  baseUrl: 'https://api.openai.com/v1',
  apiKey: '',
  model: 'gpt-4o',
};

const DEFAULT_SYNC_CONFIG: SyncConfig = {
  activeProvider: 'none',
};

// 基于 Dexie 的本地错题本数据库
export class MistakeBookDB extends Dexie {
  questions!: Table<MistakeQuestion, string>;
  blobs!: Table<BlobRecord, string>;
  meta!: Table<MetaRecord, string>;

  constructor() {
    super('MistakeBookDB');
    this.version(1).stores({
      questions: 'id, subject, updatedAt, createdAt',
      blobs: 'key',
      meta: 'key',
    });
  }
}

export const db = new MistakeBookDB();

/**
 * 生成单调递增的更新时间戳，防止同一毫秒内或时钟回拨导致 LWW 合并被覆盖
 */
export function nextUpdatedAt(prev?: number): number {
  const prevTs = Number(prev) || 0;
  return Math.max(Date.now(), prevTs + 1);
}

/**
 * 保存图片或其他二进制 Blob 到本地 blobs 表（同时记录体积避免后续统计读取二进制本体）
 */
export async function saveBlob(key: string, blob: Blob): Promise<void> {
  await db.blobs.put({
    key,
    blob,
    mimeType: blob.type || 'application/octet-stream',
    size: blob.size,
    updatedAt: Date.now(),
  });
}

/**
 * 根据 key 读取本地存储的 Blob
 */
export async function getBlob(key: string): Promise<Blob | undefined> {
  const record = await db.blobs.get(key);
  return record?.blob;
}

export interface StorageStats {
  activeCount: number;
  deletedCount: number;
  blobCount: number;
  totalBlobBytes: number;
}

/**
 * 按需通过游标统计本地题目数量与图片占用体积（避免全表 toArray 造成内存峰值）
 */
export async function getStorageStats(): Promise<StorageStats> {
  let activeCount = 0;
  let deletedCount = 0;
  await db.questions.each((q) => {
    if (q.deleted) {
      deletedCount += 1;
    } else {
      activeCount += 1;
    }
  });

  let blobCount = 0;
  let totalBlobBytes = 0;
  await db.blobs.each((record) => {
    blobCount += 1;
    totalBlobBytes +=
      typeof record.size === 'number' ? record.size : (record.blob?.size ?? 0);
  });

  return {
    activeCount,
    deletedCount,
    blobCount,
    totalBlobBytes,
  };
}

export interface OrphanBlobGcResult {
  deletedCount: number;
  freedBytes: number;
}

/**
 * 清理不再被任何有效（未软删除）题目引用的孤儿图片
 */
export async function gcOrphanBlobs(): Promise<OrphanBlobGcResult> {
  const referenced = new Set<string>();
  await db.questions.each((q) => {
    if (q.deleted) return;
    if (q.sourceBlobKey?.trim()) referenced.add(q.sourceBlobKey.trim());
    if (q.croppedQuestionBlobKey?.trim()) referenced.add(q.croppedQuestionBlobKey.trim());
    if (Array.isArray(q.figures)) {
      for (const fig of q.figures) {
        if (fig?.blobKey?.trim()) referenced.add(fig.blobKey.trim());
      }
    }
  });

  const orphanKeys: string[] = [];
  let freedBytes = 0;

  await db.blobs.each((record) => {
    if (!referenced.has(record.key)) {
      orphanKeys.push(record.key);
      freedBytes +=
        typeof record.size === 'number' ? record.size : (record.blob?.size ?? 0);
    }
  });

  if (orphanKeys.length > 0) {
    await db.blobs.bulkDelete(orphanKeys);
  }

  return {
    deletedCount: orphanKeys.length,
    freedBytes,
  };
}

/**
 * 根据 key 读取本地 Blob 并转换为 Data URL
 */
export async function getBlobDataUrl(key: string): Promise<string | null> {
  const blob = await getBlob(key);
  if (!blob) {
    return null;
  }

  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        resolve(reader.result);
      } else {
        reject(new Error('无法将 Blob 转换为 DataURL'));
      }
    };
    reader.onerror = () => {
      reject(reader.error ?? new Error('读取 Blob 失败'));
    };
    reader.readAsDataURL(blob);
  });
}

/**
 * 读取视觉大模型配置（若未设置则返回默认配置）
 */
export async function getVlmConfig(): Promise<VlmConfig> {
  const record = await db.meta.get(META_KEY_VLM_CONFIG);
  if (!record || !record.value || typeof record.value !== 'object') {
    return { ...DEFAULT_VLM_CONFIG };
  }
  return {
    ...DEFAULT_VLM_CONFIG,
    ...(record.value as Partial<VlmConfig>),
  };
}

/**
 * 保存视觉大模型配置
 */
export async function saveVlmConfig(cfg: VlmConfig): Promise<void> {
  await db.meta.put({
    key: META_KEY_VLM_CONFIG,
    value: cfg,
    updatedAt: Date.now(),
  });
}

/**
 * 读取云端同步配置（若未设置则返回默认配置）
 */
export async function getSyncConfig(): Promise<SyncConfig> {
  const record = await db.meta.get(META_KEY_SYNC_CONFIG);
  if (!record || !record.value || typeof record.value !== 'object') {
    return { ...DEFAULT_SYNC_CONFIG };
  }
  return {
    ...DEFAULT_SYNC_CONFIG,
    ...(record.value as Partial<SyncConfig>),
  };
}

/**
 * 保存云端同步配置
 */
export async function saveSyncConfig(cfg: SyncConfig): Promise<void> {
  await db.meta.put({
    key: META_KEY_SYNC_CONFIG,
    value: cfg,
    updatedAt: Date.now(),
  });
}
