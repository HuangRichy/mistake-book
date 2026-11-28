import Dexie, { type Table } from 'dexie';
import type {
  AdvancedCaptureConfig,
  AnalysisModelConfig,
  BlobRecord,
  FolderItem,
  MistakeQuestion,
  SyncConfig,
  VlmConfig,
} from '../types/schema';
import { generateLocalId } from '../utils/id';

// 元数据配置表记录结构
interface MetaRecord {
  key: string;
  value: unknown;
  updatedAt: number;
}

const META_KEY_VLM_CONFIG = 'vlm_config';
const META_KEY_ANALYSIS_MODEL_CONFIG = 'analysis_model_config';
const META_KEY_SYNC_CONFIG = 'sync_config';
const META_KEY_ADVANCED_CAPTURE_CONFIG = 'advanced_capture_config';
const ADVANCED_CONFIG_MIRROR_KEY = 'mistake_book_advanced_capture_config_v1';

const DEFAULT_VLM_CONFIG: VlmConfig = {
  provider: 'openai',
  baseUrl: 'https://api.openai.com/v1',
  apiKey: '',
  model: 'gpt-4o',
};

const DEFAULT_ANALYSIS_MODEL_CONFIG: AnalysisModelConfig = {
  mode: 'reuse_vlm',
  provider: 'openai',
  baseUrl: '',
  apiKey: '',
  model: '',
  includeImages: true,
};

const DEFAULT_SYNC_CONFIG: SyncConfig = {
  activeProvider: 'none',
};

export const DEFAULT_ADVANCED_CAPTURE_CONFIG: AdvancedCaptureConfig = {
  vlmThinkingMode: 'off',
  capturePipelineMode: 'two_stage',
  vlmImageQuality: 'balanced',
  enableVerboseLog: true,
};

export const FOLDER_COLOR_PRESETS = [
  '#2563EB', // 蓝色
  '#10B981', // 翠绿
  '#F59E0B', // 琥珀
  '#EF4444', // 珊瑚红
  '#8B5CF6', // 紫罗兰
  '#EC4899', // 玫红
  '#06B6D4', // 青色
] as const;

// 基于 Dexie 的本地错题本数据库
class MistakeBookDB extends Dexie {
  questions!: Table<MistakeQuestion, string>;
  folders!: Table<FolderItem, string>;
  blobs!: Table<BlobRecord, string>;
  meta!: Table<MetaRecord, string>;

  constructor() {
    super('MistakeBookDB');
    this.version(1).stores({
      questions: 'id, subject, updatedAt, createdAt',
      blobs: 'key',
      meta: 'key',
    });
    this.version(2).stores({
      questions: 'id, subject, folderId, updatedAt, createdAt, deleted',
      folders: 'id, updatedAt, createdAt',
      blobs: 'key',
      meta: 'key',
    });
  }
}

export const db = new MistakeBookDB();

// 静默申请持久化存储，降低浏览器/WebView 磁盘紧张时清空 IndexedDB 的风险
if (typeof navigator !== 'undefined' && navigator.storage?.persist) {
  void navigator.storage.persist().catch(() => undefined);
}

/**
 * 生成单调递增的更新时间戳，防止同一毫秒内或时钟回拨导致 LWW 合并被覆盖
 */
export function nextUpdatedAt(prev?: number): number {
  const prevTs = Number(prev) || 0;
  return Math.max(Date.now(), prevTs + 1);
}

/**
 * 校验未软删除文件夹中是否存在同名文件夹
 */
async function assertUniqueFolderName(name: string, excludeId?: string): Promise<void> {
  const target = name.trim();
  const allFolders = await db.folders.toArray();
  const duplicate = allFolders.find(
    (f) => f.deleted !== true && f.id !== excludeId && f.name.trim() === target,
  );
  if (duplicate) {
    throw new Error(`已存在同名文件夹「${target}」`);
  }
}

/**
 * 创建新的来源文件夹（校验未删除同名冲突）
 */
export async function createFolder(
  name: string,
  color: string = FOLDER_COLOR_PRESETS[0],
): Promise<FolderItem> {
  const trimmed = name.trim();
  if (!trimmed) {
    throw new Error('文件夹名称不能为空');
  }
  return db.transaction('rw', db.folders, async () => {
    await assertUniqueFolderName(trimmed);
    const now = Date.now();
    const folder: FolderItem = {
      id: generateLocalId('fld'),
      name: trimmed,
      color,
      createdAt: now,
      updatedAt: now,
    };
    await db.folders.put(folder);
    return folder;
  });
}

/**
 * 重命名或修改来源文件夹颜色（校验未删除同名冲突）
 */
export async function updateFolder(
  id: string,
  patch: { name?: string; color?: string },
): Promise<void> {
  const trimmedId = id.trim();
  if (!trimmedId) return;
  await db.transaction('rw', db.folders, async () => {
    const existing = await db.folders.get(trimmedId);
    if (!existing || existing.deleted) return;
    const nextName = patch.name !== undefined ? patch.name.trim() : existing.name;
    if (!nextName) {
      throw new Error('文件夹名称不能为空');
    }
    if (nextName !== existing.name.trim()) {
      await assertUniqueFolderName(nextName, trimmedId);
    }
    await db.folders.update(trimmedId, {
      name: nextName,
      color: patch.color !== undefined ? patch.color : existing.color,
      updatedAt: nextUpdatedAt(existing.updatedAt),
    });
  });
}

/**
 * 软删除来源文件夹：在单个 Dexie 事务内将其标记删除，并把原属该文件夹的有效题目 folderId 置空（跳过已删墓碑题，绝不误删题目）
 */
export async function softDeleteFolder(id: string): Promise<number> {
  const trimmedId = id.trim();
  if (!trimmedId) return 0;

  let affectedQuestions = 0;
  await db.transaction('rw', [db.folders, db.questions], async () => {
    const existing = await db.folders.get(trimmedId);
    if (existing) {
      await db.folders.update(trimmedId, {
        deleted: true,
        updatedAt: nextUpdatedAt(existing.updatedAt),
      });
    }

    const linkedQuestions = await db.questions.where('folderId').equals(trimmedId).toArray();
    for (const q of linkedQuestions) {
      if (q.deleted) continue;
      await db.questions.update(q.id, {
        folderId: undefined,
        updatedAt: nextUpdatedAt(q.updatedAt),
      });
      affectedQuestions += 1;
    }
  });
  return affectedQuestions;
}

/**
 * 批量将选中的有效题目移动至指定来源文件夹（folderId 为空即归入「未分类」），返回实际移动题数
 */
export async function moveQuestionsToFolder(
  questionIds: string[],
  folderId: string | undefined,
): Promise<number> {
  if (questionIds.length === 0) return 0;
  const normalizedFolderId = folderId?.trim() || undefined;
  let movedCount = 0;

  await db.transaction('rw', db.questions, async () => {
    for (const id of questionIds) {
      const q = await db.questions.get(id);
      if (!q || q.deleted) continue;
      const currentFolderId = q.folderId?.trim() || undefined;
      if (currentFolderId === normalizedFolderId) continue;
      await db.questions.update(id, {
        folderId: normalizedFolderId,
        updatedAt: nextUpdatedAt(q.updatedAt),
      });
      movedCount += 1;
    }
  });
  return movedCount;
}

/**
 * 在单个 Dexie 读写事务内新建来源文件夹并将选中题目原子移入
 */
export async function createFolderAndMoveQuestions(
  name: string,
  color: string,
  questionIds: string[],
): Promise<{ folder: FolderItem; movedCount: number }> {
  const trimmed = name.trim();
  if (!trimmed) {
    throw new Error('文件夹名称不能为空');
  }

  let createdFolder!: FolderItem;
  let movedCount = 0;

  await db.transaction('rw', [db.folders, db.questions], async () => {
    await assertUniqueFolderName(trimmed);
    const now = Date.now();
    createdFolder = {
      id: generateLocalId('fld'),
      name: trimmed,
      color,
      createdAt: now,
      updatedAt: now,
    };
    await db.folders.put(createdFolder);

    for (const id of questionIds) {
      const q = await db.questions.get(id);
      if (!q || q.deleted) continue;
      await db.questions.update(id, {
        folderId: createdFolder.id,
        updatedAt: nextUpdatedAt(q.updatedAt),
      });
      movedCount += 1;
    }
  });

  return { folder: createdFolder, movedCount };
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
 * 在单个 Dexie 读写事务中清理不再被任何有效（未软删除）题目引用的孤儿图片，防止与拍题并发落库误删新图
 */
export async function gcOrphanBlobs(): Promise<OrphanBlobGcResult> {
  let deletedCount = 0;
  let freedBytes = 0;

  await db.transaction('rw', [db.questions, db.blobs], async () => {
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
    await db.blobs.each((record) => {
      if (!referenced.has(record.key)) {
        orphanKeys.push(record.key);
        freedBytes +=
          typeof record.size === 'number' ? record.size : (record.blob?.size ?? 0);
      }
    });

    if (orphanKeys.length > 0) {
      await db.blobs.bulkDelete(orphanKeys);
      deletedCount = orphanKeys.length;
    }
  });

  return {
    deletedCount,
    freedBytes,
  };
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

// 解析当前生效的 AI 错题详解模型配置（合并复用模式与独立模式后的统一结构）
export interface EffectiveAnalysisConfig extends VlmConfig {
  mode: AnalysisModelConfig['mode'];
  includeImages: boolean;
}

/**
 * 读取 AI 错题详解模型配置（若未设置则返回默认配置）
 */
export async function getAnalysisModelConfig(): Promise<AnalysisModelConfig> {
  const record = await db.meta.get(META_KEY_ANALYSIS_MODEL_CONFIG);
  if (!record || !record.value || typeof record.value !== 'object') {
    return { ...DEFAULT_ANALYSIS_MODEL_CONFIG };
  }
  const raw = record.value as Partial<AnalysisModelConfig>;
  return {
    mode: raw.mode === 'custom' ? 'custom' : 'reuse_vlm',
    provider: raw.provider === 'gemini' ? 'gemini' : 'openai',
    baseUrl: typeof raw.baseUrl === 'string' ? raw.baseUrl : '',
    apiKey: typeof raw.apiKey === 'string' ? raw.apiKey : '',
    model: typeof raw.model === 'string' ? raw.model : '',
    includeImages:
      typeof raw.includeImages === 'boolean'
        ? raw.includeImages
        : DEFAULT_ANALYSIS_MODEL_CONFIG.includeImages,
  };
}

/**
 * 保存 AI 错题详解模型配置
 */
export async function saveAnalysisModelConfig(cfg: AnalysisModelConfig): Promise<void> {
  await db.meta.put({
    key: META_KEY_ANALYSIS_MODEL_CONFIG,
    value: cfg,
    updatedAt: Date.now(),
  });
}

/**
 * 解析当前生效的 AI 错题详解调用配置：
 * - mode === 'reuse_vlm' 时自动复用当前 VLM 视觉模型配置
 * - mode === 'custom' 时返回独立配置的大语言模型
 */
export async function resolveEffectiveAnalysisConfig(): Promise<EffectiveAnalysisConfig> {
  const analysisCfg = await getAnalysisModelConfig();
  if (analysisCfg.mode === 'reuse_vlm') {
    const vlmCfg = await getVlmConfig();
    return {
      provider: vlmCfg.provider,
      baseUrl: vlmCfg.baseUrl,
      apiKey: vlmCfg.apiKey,
      model: vlmCfg.model,
      mode: 'reuse_vlm',
      includeImages: analysisCfg.includeImages,
    };
  }
  return {
    provider: analysisCfg.provider,
    baseUrl: analysisCfg.baseUrl,
    apiKey: analysisCfg.apiKey,
    model: analysisCfg.model,
    mode: 'custom',
    includeImages: analysisCfg.includeImages,
  };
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

function mirrorAdvancedCaptureConfig(cfg: AdvancedCaptureConfig): void {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(ADVANCED_CONFIG_MIRROR_KEY, JSON.stringify(cfg));
    }
  } catch {
    // 忽略隐私模式或存储受限
  }
}

/**
 * 读取高级拍题识图与诊断日志配置（若未设置则返回默认配置）
 */
export async function getAdvancedCaptureConfig(): Promise<AdvancedCaptureConfig> {
  const record = await db.meta.get(META_KEY_ADVANCED_CAPTURE_CONFIG);
  if (!record || !record.value || typeof record.value !== 'object') {
    mirrorAdvancedCaptureConfig(DEFAULT_ADVANCED_CAPTURE_CONFIG);
    return { ...DEFAULT_ADVANCED_CAPTURE_CONFIG };
  }
  const raw = record.value as Partial<AdvancedCaptureConfig>;
  const resolved: AdvancedCaptureConfig = {
    vlmThinkingMode:
      raw.vlmThinkingMode === 'default' || raw.vlmThinkingMode === 'on'
        ? raw.vlmThinkingMode
        : 'off',
    capturePipelineMode:
      raw.capturePipelineMode === 'single_pass' ? 'single_pass' : 'two_stage',
    vlmImageQuality:
      raw.vlmImageQuality === 'fast' || raw.vlmImageQuality === 'hd'
        ? raw.vlmImageQuality
        : 'balanced',
    enableVerboseLog:
      typeof raw.enableVerboseLog === 'boolean'
        ? raw.enableVerboseLog
        : DEFAULT_ADVANCED_CAPTURE_CONFIG.enableVerboseLog,
  };
  mirrorAdvancedCaptureConfig(resolved);
  return resolved;
}

/**
 * 保存高级拍题识图与诊断日志配置
 */
export async function saveAdvancedCaptureConfig(cfg: AdvancedCaptureConfig): Promise<void> {
  await db.meta.put({
    key: META_KEY_ADVANCED_CAPTURE_CONFIG,
    value: cfg,
    updatedAt: Date.now(),
  });
  mirrorAdvancedCaptureConfig(cfg);
}
