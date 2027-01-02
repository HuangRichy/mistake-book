import Dexie, { type Table } from 'dexie';
import { t } from '../i18n';
import type {
  ActiveModelBindings,
  AdvancedCaptureConfig,
  AnalysisModelConfig,
  BlobRecord,
  FolderItem,
  InstalledThirdPartyAppRecord,
  MistakeQuestion,
  ModelProviderProfile,
  SavedModelItem,
  SelfSigningConfig,
  SyncConfig,
  UpdateChannel,
  VlmConfig,
} from '../types/schema';
import { getDefaultUpdateChannel } from '../services/update/versionCompare';
import { generateLocalId } from '../utils/id';

// 元数据配置表记录结构
interface MetaRecord {
  key: string;
  value: unknown;
  updatedAt: number;
}

const META_KEY_VLM_CONFIG = 'vlm_config';
const META_KEY_ANALYSIS_MODEL_CONFIG = 'analysis_model_config';
const META_KEY_MODEL_PROVIDERS = 'model_providers';
const META_KEY_ACTIVE_MODEL_BINDINGS = 'active_model_bindings';
const META_KEY_SYNC_CONFIG = 'sync_config';
const META_KEY_ADVANCED_CAPTURE_CONFIG = 'advanced_capture_config';
const META_KEY_SELF_SIGNING_CONFIG = 'self_signing_config';
const META_KEY_INSTALLED_THIRD_PARTY_APPS = 'installed_third_party_apps';
const META_KEY_UPDATE_CHANNEL = 'update_channel';
const ADVANCED_CONFIG_MIRROR_KEY = 'mistake_book_advanced_capture_config_v1';
const UPDATE_CHANNEL_MIRROR_KEY = 'mistake_book_update_channel_v1';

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
  dualPageSplitMode: 'auto',
  enableVerboseLog: true,
  enableOnnxLayout: false,
  onnxLayoutModelId: 'pp_doclayout_s',
  onnxLayoutDownloadSource: 'huggingface',
  onnxLayoutCustomUrl: '',
  showOnnxLayoutOverlay: false,
};

export const DEFAULT_SELF_SIGNING_CONFIG: SelfSigningConfig = {
  autoPrepareEnabled: true,
  expiryReminderEnabled: true,
  removeExtensionsOnSelfRenew: false,
  anisetteUrl: 'https://ani.iloader.app',
  githubMirror: '',
  loopbackIp: '10.7.0.1',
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
    throw new Error(t('db.folderDuplicateName', { name: target }));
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
    throw new Error(t('db.folderNameEmpty'));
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
      throw new Error(t('db.folderNameEmpty'));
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
    throw new Error(t('db.folderNameEmpty'));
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
 * 在单个 Dexie 读写事务内批量软删除选中的错题，严格递增 updatedAt 以保证云同步墓碑传播
 */
export async function softDeleteQuestions(ids: string[]): Promise<number> {
  const uniqueIds = Array.from(
    new Set(ids.map((id) => id.trim()).filter(Boolean)),
  );
  if (uniqueIds.length === 0) return 0;

  let deletedCount = 0;
  await db.transaction('rw', db.questions, async () => {
    for (const id of uniqueIds) {
      const q = await db.questions.get(id);
      if (!q || q.deleted) continue;
      await db.questions.update(id, {
        deleted: true,
        updatedAt: nextUpdatedAt(q.updatedAt),
      });
      deletedCount += 1;
    }
  });
  return deletedCount;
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
  skippedBecauseBusy?: boolean;
}

export interface OrphanBlobGcOptions {
  /** 软删除记录的本地保留保护期（默认 24 小时，避免误删待同步/待恢复题图） */
  gracePeriodMs?: number;
  /** 未引用新建 Blob 的独立创建保护宽限期（默认 10 分钟，不受 gracePeriodMs: 0 影响） */
  newBlobGracePeriodMs?: number;
  /** 最近一次成功同步时间戳（未同步的软删除题图强制保护） */
  lastSyncAt?: number;
}

const DEFAULT_GC_GRACE_PERIOD_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_NEW_BLOB_GRACE_MS = 10 * 60 * 1000;
let activeGcSuspendCount = 0;
let activeGcPromise: Promise<OrphanBlobGcResult> | null = null;

/**
 * 获取孤儿图片 GC 互斥守卫：在云同步、ZIP 备份导入/导出期间暂停 GC，杜绝并发误删
 */
export function acquireBlobGcGuard(): () => void {
  activeGcSuspendCount += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeGcSuspendCount = Math.max(0, activeGcSuspendCount - 1);
  };
}

export function isBlobGcSuspended(): boolean {
  return activeGcSuspendCount > 0;
}

export async function withBlobGcSuspended<T>(fn: () => Promise<T>): Promise<T> {
  const release = acquireBlobGcGuard();
  try {
    return await fn();
  } finally {
    release();
  }
}

/**
 * 收集需要受 GC 保护的图片键：全部有效题目 + 尚未同步或处于保护期内的软删除题目
 */
function addProtectedBlobKeysForQuestion(
  target: Set<string>,
  q: {
    deleted?: boolean;
    updatedAt?: number;
    sourceBlobKey?: string;
    croppedQuestionBlobKey?: string;
    figures?: Array<{ blobKey?: string }>;
  },
  now: number,
  gracePeriodMs: number,
  lastSyncAt: number,
  protectUnsyncedDeletions = true,
): void {
  if (q.deleted) {
    const updatedAt = typeof q.updatedAt === 'number' ? q.updatedAt : 0;
    const isUnsyncedDeletion =
      protectUnsyncedDeletions && (lastSyncAt > 0 ? updatedAt > lastSyncAt : true);
    const isInGracePeriod = now - updatedAt < gracePeriodMs;
    if (!isUnsyncedDeletion && !isInGracePeriod) {
      return;
    }
  }
  if (q.sourceBlobKey?.trim()) target.add(q.sourceBlobKey.trim());
  if (q.croppedQuestionBlobKey?.trim()) target.add(q.croppedQuestionBlobKey.trim());
  if (Array.isArray(q.figures)) {
    for (const fig of q.figures) {
      if (fig?.blobKey?.trim()) target.add(fig.blobKey.trim());
    }
  }
}

export function collectProtectedBlobKeysForGc(
  questions: Array<{
    deleted?: boolean;
    updatedAt?: number;
    sourceBlobKey?: string;
    croppedQuestionBlobKey?: string;
    figures?: Array<{ blobKey?: string }>;
  }>,
  options?: {
    now?: number;
    gracePeriodMs?: number;
    lastSyncAt?: number;
    protectUnsyncedDeletions?: boolean;
  },
): Set<string> {
  const now = options?.now ?? Date.now();
  const gracePeriodMs = options?.gracePeriodMs ?? DEFAULT_GC_GRACE_PERIOD_MS;
  const lastSyncAt = options?.lastSyncAt ?? 0;
  const protectUnsyncedDeletions = options?.protectUnsyncedDeletions ?? true;
  const protectedKeys = new Set<string>();

  for (const q of questions) {
    addProtectedBlobKeysForQuestion(
      protectedKeys,
      q,
      now,
      gracePeriodMs,
      lastSyncAt,
      protectUnsyncedDeletions,
    );
  }
  return protectedKeys;
}

/**
 * 解析新建 Blob 独立保护宽限期：确保传入 `{ gracePeriodMs: 0 }` 时绝不会连带禁用 10 分钟新建保护窗口
 */
export function resolveNewBlobGracePeriodMs(
  options?: Pick<OrphanBlobGcOptions, 'gracePeriodMs' | 'newBlobGracePeriodMs'>,
): number {
  if (
    typeof options?.newBlobGracePeriodMs === 'number' &&
    Number.isFinite(options.newBlobGracePeriodMs)
  ) {
    return Math.max(0, options.newBlobGracePeriodMs);
  }
  return DEFAULT_NEW_BLOB_GRACE_MS;
}

/**
 * 判断未引用的新建 Blob 是否仍在创建保护宽限期内
 */
export function isBlobWithinNewGracePeriod(
  updatedAt: number | undefined,
  nowMs: number,
  gracePeriodMs: number = DEFAULT_NEW_BLOB_GRACE_MS,
): boolean {
  if (gracePeriodMs <= 0) return false;
  if (typeof updatedAt !== 'number' || !Number.isFinite(updatedAt) || updatedAt <= 0) {
    return false;
  }
  return nowMs - updatedAt < gracePeriodMs;
}

/**
 * 在单个 Dexie 读写事务中清理不再受保护的孤儿图片（与云同步/备份互斥，防止并发误删）
 * - 使用游标 `.each()` 遍历 questions 与 blobs 以降低大数据量下的峰值内存占用
 */
export async function gcOrphanBlobs(
  options?: OrphanBlobGcOptions,
): Promise<OrphanBlobGcResult> {
  if (isBlobGcSuspended()) {
    return { deletedCount: 0, freedBytes: 0, skippedBecauseBusy: true };
  }
  if (activeGcPromise) {
    return activeGcPromise;
  }

  const runGc = async (): Promise<OrphanBlobGcResult> => {
    let deletedCount = 0;
    let freedBytes = 0;
    let skippedBecauseBusy = false;

    const syncCfg = await getSyncConfig().catch(() => DEFAULT_SYNC_CONFIG);
    const effectiveLastSyncAt =
      typeof options?.lastSyncAt === 'number'
        ? options.lastSyncAt
        : syncCfg.lastSyncAt ?? 0;
    const protectUnsyncedDeletions =
      typeof options?.lastSyncAt === 'number'
        ? true
        : syncCfg.activeProvider !== 'none';

    await db.transaction('rw', [db.questions, db.blobs], async () => {
      if (isBlobGcSuspended()) {
        skippedBecauseBusy = true;
        return;
      }
      const nowMs = Date.now();
      const effectiveGraceMs = options?.gracePeriodMs ?? DEFAULT_GC_GRACE_PERIOD_MS;
      const newBlobGraceMs = resolveNewBlobGracePeriodMs(options);

      const referenced = new Set<string>();
      await db.questions.each((q) => {
        addProtectedBlobKeysForQuestion(
          referenced,
          q,
          nowMs,
          effectiveGraceMs,
          effectiveLastSyncAt,
          protectUnsyncedDeletions,
        );
      });

      const orphanKeys: string[] = [];
      await db.blobs.each((record) => {
        if (!referenced.has(record.key)) {
          if (isBlobWithinNewGracePeriod(record.updatedAt, nowMs, newBlobGraceMs)) {
            return;
          }
          orphanKeys.push(record.key);
          freedBytes +=
            typeof record.size === 'number' ? record.size : (record.blob?.size ?? 0);
        }
      });

      if (orphanKeys.length > 0 && !isBlobGcSuspended()) {
        await db.blobs.bulkDelete(orphanKeys);
        deletedCount = orphanKeys.length;
      } else if (isBlobGcSuspended()) {
        freedBytes = 0;
        skippedBecauseBusy = true;
      }
    });

    return {
      deletedCount,
      freedBytes,
      ...(skippedBecauseBusy ? { skippedBecauseBusy: true } : {}),
    };
  };

  activeGcPromise = runGc();
  try {
    return await activeGcPromise;
  } finally {
    activeGcPromise = null;
  }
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

export const DEFAULT_ACTIVE_MODEL_BINDINGS: ActiveModelBindings = {
  captureRef: null,
  analysisMode: 'follow_capture',
  analysisRef: null,
  analysisIncludeImages: true,
};

export interface ModelRegistryData {
  providers: ModelProviderProfile[];
  bindings: ActiveModelBindings;
}

function normalizeUrlForCompare(url: string): string {
  return url.trim().replace(/\/+$/, '').toLowerCase();
}

function inferProviderDisplayName(
  protocol: 'openai' | 'gemini',
  baseUrl: string,
  model?: string,
): string {
  const lowerUrl = baseUrl.trim().toLowerCase();
  const lowerModel = (model ?? '').trim().toLowerCase();
  if (protocol === 'gemini' || lowerUrl.includes('generativelanguage.googleapis.com')) {
    return 'Google Gemini';
  }
  if (lowerUrl.includes('dashscope')) return t('aiModels.preset.aliyun');
  if (lowerUrl.includes('deepseek')) return 'DeepSeek';
  if (lowerUrl.includes('bigmodel.cn')) return t('aiModels.preset.zhipu');
  if (lowerUrl.includes('moonshot.cn')) return 'Kimi';
  if (lowerUrl.includes('minimaxi.com') || lowerUrl.includes('minimax.chat')) return 'MiniMax';
  if (lowerUrl.includes('openrouter.ai')) return 'OpenRouter';
  if (lowerUrl.includes('api.openai.com')) return 'OpenAI';
  if (lowerModel.startsWith('qwen')) return t('aiModels.preset.aliyun');
  if (lowerModel.startsWith('deepseek')) return 'DeepSeek';
  try {
    const parsed = new URL(baseUrl.trim());
    if (parsed.hostname) return parsed.hostname;
  } catch {
    // 忽略非标准 URL
  }
  return t('aiModels.preset.customOpenai');
}

function sanitizeProviders(raw: unknown): ModelProviderProfile[] {
  if (!Array.isArray(raw)) return [];
  const result: ModelProviderProfile[] = [];
  const seenProviderIds = new Set<string>();

  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Partial<ModelProviderProfile>;
    const id =
      typeof obj.id === 'string' && obj.id.trim()
        ? obj.id.trim()
        : generateLocalId('prv');
    if (seenProviderIds.has(id)) continue;
    seenProviderIds.add(id);

    const protocol: 'openai' | 'gemini' = obj.protocol === 'gemini' ? 'gemini' : 'openai';
    const baseUrl = typeof obj.baseUrl === 'string' ? obj.baseUrl.trim() : '';
    const apiKey = typeof obj.apiKey === 'string' ? obj.apiKey.trim() : '';

    const models: SavedModelItem[] = [];
    const seenModelIds = new Set<string>();
    if (Array.isArray(obj.models)) {
      for (const m of obj.models) {
        if (!m || typeof m !== 'object') continue;
        const mObj = m as Partial<SavedModelItem>;
        const modelId = typeof mObj.modelId === 'string' ? mObj.modelId.trim() : '';
        if (!modelId) continue;
        const itemId =
          typeof mObj.id === 'string' && mObj.id.trim()
            ? mObj.id.trim()
            : generateLocalId('mdl');
        if (seenModelIds.has(itemId)) continue;
        seenModelIds.add(itemId);
        models.push({
          id: itemId,
          modelId,
          label:
            typeof mObj.label === 'string' && mObj.label.trim()
              ? mObj.label.trim()
              : undefined,
          supportsVision:
            typeof mObj.supportsVision === 'boolean' ? mObj.supportsVision : true,
        });
      }
    }

    const name =
      typeof obj.name === 'string' && obj.name.trim()
        ? obj.name.trim()
        : inferProviderDisplayName(protocol, baseUrl, models[0]?.modelId);

    result.push({
      id,
      name,
      protocol,
      baseUrl,
      apiKey,
      models,
    });
  }
  return result;
}

function findModelRef(
  providers: ModelProviderProfile[],
  ref: { providerId: string; modelItemId: string } | null | undefined,
  requireVision = false,
): { provider: ModelProviderProfile; model: SavedModelItem } | null {
  if (!ref) return null;
  const provider = providers.find((p) => p.id === ref.providerId);
  if (!provider) return null;
  const model = provider.models.find(
    (m) => m.id === ref.modelItemId && (!requireVision || m.supportsVision),
  );
  if (!model) return null;
  return { provider, model };
}

function normalizeBindings(
  providers: ModelProviderProfile[],
  raw: Partial<ActiveModelBindings> | null | undefined,
): ActiveModelBindings {
  const analysisIncludeImages =
    typeof raw?.analysisIncludeImages === 'boolean'
      ? raw.analysisIncludeImages
      : DEFAULT_ACTIVE_MODEL_BINDINGS.analysisIncludeImages;

  let captureRef: ActiveModelBindings['captureRef'] = null;
  const matchedCapture = findModelRef(providers, raw?.captureRef, true);
  if (matchedCapture) {
    captureRef = {
      providerId: matchedCapture.provider.id,
      modelItemId: matchedCapture.model.id,
    };
  } else {
    // 若原绑定已失效，优先回退到首个配置了 API Key 且支持识图的模型，其次首个支持识图的模型
    const preferredProvider =
      providers.find((p) => p.apiKey.trim() && p.models.some((m) => m.supportsVision)) ??
      providers.find((p) => p.models.some((m) => m.supportsVision));
    const fallbackModel = preferredProvider?.models.find((m) => m.supportsVision);
    if (preferredProvider && fallbackModel) {
      captureRef = {
        providerId: preferredProvider.id,
        modelItemId: fallbackModel.id,
      };
    }
  }

  let analysisMode: ActiveModelBindings['analysisMode'] =
    raw?.analysisMode === 'custom' ? 'custom' : 'follow_capture';
  let analysisRef: ActiveModelBindings['analysisRef'] = null;
  if (analysisMode === 'custom') {
    const matchedAnalysis = findModelRef(providers, raw?.analysisRef, false);
    if (matchedAnalysis) {
      analysisRef = {
        providerId: matchedAnalysis.provider.id,
        modelItemId: matchedAnalysis.model.id,
      };
    } else {
      analysisMode = 'follow_capture';
      analysisRef = null;
    }
  }

  return {
    captureRef,
    analysisMode,
    analysisRef,
    analysisIncludeImages,
  };
}

/**
 * 将多供应商注册表解析为旧版 vlm_config 与 analysis_model_config 结构，确保拍题与详解调用链无缝兼容
 */
export function resolveRegistryToLegacyConfigs(
  providers: ModelProviderProfile[],
  bindings: ActiveModelBindings,
): { vlmConfig: VlmConfig; analysisConfig: AnalysisModelConfig } {
  const captureHit = findModelRef(providers, bindings.captureRef, true);
  const vlmConfig: VlmConfig = captureHit
    ? {
        provider: captureHit.provider.protocol,
        baseUrl: captureHit.provider.baseUrl,
        apiKey: captureHit.provider.apiKey,
        model: captureHit.model.modelId,
      }
    : { ...DEFAULT_VLM_CONFIG };

  const analysisHit =
    bindings.analysisMode === 'custom'
      ? findModelRef(providers, bindings.analysisRef, false)
      : null;

  const analysisConfig: AnalysisModelConfig = analysisHit
    ? {
        mode: 'custom',
        provider: analysisHit.provider.protocol,
        baseUrl: analysisHit.provider.baseUrl,
        apiKey: analysisHit.provider.apiKey,
        model: analysisHit.model.modelId,
        includeImages: bindings.analysisIncludeImages,
      }
    : {
        mode: 'reuse_vlm',
        provider: vlmConfig.provider,
        baseUrl: '',
        apiKey: '',
        model: '',
        includeImages: bindings.analysisIncludeImages,
      };

  return { vlmConfig, analysisConfig };
}

/**
 * 读取多供应商模型注册表：若首次升级且尚未建立供应商列表，则自动从旧版 vlm_config / analysis_model_config 一次性迁移
 */
export async function getModelRegistry(): Promise<ModelRegistryData> {
  const [providersRecord, bindingsRecord] = await Promise.all([
    db.meta.get(META_KEY_MODEL_PROVIDERS),
    db.meta.get(META_KEY_ACTIVE_MODEL_BINDINGS),
  ]);

  if (providersRecord && Array.isArray(providersRecord.value)) {
    const providers = sanitizeProviders(providersRecord.value);
    const bindings = normalizeBindings(
      providers,
      bindingsRecord && bindingsRecord.value && typeof bindingsRecord.value === 'object'
        ? (bindingsRecord.value as Partial<ActiveModelBindings>)
        : undefined,
    );
    return { providers, bindings };
  }

  // 一次性从旧版单配置自动迁移
  const [legacyVlm, legacyAnalysis] = await Promise.all([
    getVlmConfig(),
    getAnalysisModelConfig(),
  ]);

  const migratedProviders: ModelProviderProfile[] = [];
  let captureRef: ActiveModelBindings['captureRef'] = null;
  let analysisMode: ActiveModelBindings['analysisMode'] = 'follow_capture';
  let analysisRef: ActiveModelBindings['analysisRef'] = null;

  const hasConfiguredLegacyVlm = Boolean(
    legacyVlm.apiKey.trim() ||
      (legacyVlm.baseUrl.trim() &&
        normalizeUrlForCompare(legacyVlm.baseUrl) !==
          normalizeUrlForCompare(DEFAULT_VLM_CONFIG.baseUrl)) ||
      (legacyVlm.model.trim() && legacyVlm.model.trim() !== DEFAULT_VLM_CONFIG.model),
  );

  if (hasConfiguredLegacyVlm) {
    const vlmModelId =
      legacyVlm.model.trim() ||
      (legacyVlm.provider === 'gemini' ? 'gemini-helium' : DEFAULT_VLM_CONFIG.model);
    const vlmModelItem: SavedModelItem = {
      id: generateLocalId('mdl'),
      modelId: vlmModelId,
      supportsVision: true,
    };
    const vlmProvider: ModelProviderProfile = {
      id: generateLocalId('prv'),
      name: inferProviderDisplayName(legacyVlm.provider, legacyVlm.baseUrl, vlmModelId),
      protocol: legacyVlm.provider === 'gemini' ? 'gemini' : 'openai',
      baseUrl: legacyVlm.baseUrl.trim(),
      apiKey: legacyVlm.apiKey.trim(),
      models: [vlmModelItem],
    };
    migratedProviders.push(vlmProvider);
    captureRef = {
      providerId: vlmProvider.id,
      modelItemId: vlmModelItem.id,
    };
  }

  const hasConfiguredLegacyAnalysis =
    legacyAnalysis.mode === 'custom' &&
    Boolean(
      legacyAnalysis.baseUrl.trim() ||
        legacyAnalysis.apiKey.trim() ||
        legacyAnalysis.model.trim(),
    );

  if (hasConfiguredLegacyAnalysis) {
    const aProtocol: 'openai' | 'gemini' =
      legacyAnalysis.provider === 'gemini' ? 'gemini' : 'openai';
    const aBaseUrl = legacyAnalysis.baseUrl.trim();
    const aApiKey = legacyAnalysis.apiKey.trim();
    const aModelId = legacyAnalysis.model.trim() || 'deepseek-reasoner';
    const likelyTextOnly = /deepseek-(?:reasoner|chat|r1)|qwen3?-max(?!-vl)/i.test(aModelId);
    const supportsVision = legacyAnalysis.includeImages && !likelyTextOnly;

    const existingSameProvider = migratedProviders.find(
      (p) =>
        p.protocol === aProtocol &&
        normalizeUrlForCompare(p.baseUrl) === normalizeUrlForCompare(aBaseUrl) &&
        p.apiKey === aApiKey,
    );

    if (existingSameProvider) {
      let existingModel = existingSameProvider.models.find((m) => m.modelId === aModelId);
      if (!existingModel) {
        existingModel = {
          id: generateLocalId('mdl'),
          modelId: aModelId,
          supportsVision,
        };
        existingSameProvider.models.push(existingModel);
      }
      analysisMode = 'custom';
      analysisRef = {
        providerId: existingSameProvider.id,
        modelItemId: existingModel.id,
      };
    } else {
      const analysisModelItem: SavedModelItem = {
        id: generateLocalId('mdl'),
        modelId: aModelId,
        supportsVision,
      };
      const analysisProvider: ModelProviderProfile = {
        id: generateLocalId('prv'),
        name: inferProviderDisplayName(aProtocol, aBaseUrl, aModelId),
        protocol: aProtocol,
        baseUrl: aBaseUrl,
        apiKey: aApiKey,
        models: [analysisModelItem],
      };
      migratedProviders.push(analysisProvider);
      analysisMode = 'custom';
      analysisRef = {
        providerId: analysisProvider.id,
        modelItemId: analysisModelItem.id,
      };
    }
  }

  const migratedBindings = normalizeBindings(migratedProviders, {
    captureRef,
    analysisMode,
    analysisRef,
    analysisIncludeImages: legacyAnalysis.includeImages,
  });
  const { vlmConfig: migratedVlm, analysisConfig: migratedAnalysis } =
    resolveRegistryToLegacyConfigs(migratedProviders, migratedBindings);

  const now = Date.now();
  await db.transaction('rw', db.meta, async () => {
    await db.meta.put({
      key: META_KEY_MODEL_PROVIDERS,
      value: migratedProviders,
      updatedAt: now,
    });
    await db.meta.put({
      key: META_KEY_ACTIVE_MODEL_BINDINGS,
      value: migratedBindings,
      updatedAt: now,
    });
    await db.meta.put({
      key: META_KEY_VLM_CONFIG,
      value: migratedVlm,
      updatedAt: now,
    });
    await db.meta.put({
      key: META_KEY_ANALYSIS_MODEL_CONFIG,
      value: migratedAnalysis,
      updatedAt: now,
    });
  });

  return {
    providers: migratedProviders,
    bindings: migratedBindings,
  };
}

/**
 * 在单个 Dexie 事务内保存多供应商模型列表与激活绑定，并同步写回旧版 vlm_config 与 analysis_model_config
 */
export async function saveModelRegistryAndSyncLegacy(
  providers: ModelProviderProfile[],
  bindings: ActiveModelBindings,
): Promise<{
  providers: ModelProviderProfile[];
  bindings: ActiveModelBindings;
  vlmConfig: VlmConfig;
  analysisConfig: AnalysisModelConfig;
}> {
  const cleanProviders = sanitizeProviders(providers);
  const cleanBindings = normalizeBindings(cleanProviders, bindings);
  const { vlmConfig, analysisConfig } = resolveRegistryToLegacyConfigs(
    cleanProviders,
    cleanBindings,
  );
  const now = Date.now();

  await db.transaction('rw', db.meta, async () => {
    await db.meta.put({
      key: META_KEY_MODEL_PROVIDERS,
      value: cleanProviders,
      updatedAt: now,
    });
    await db.meta.put({
      key: META_KEY_ACTIVE_MODEL_BINDINGS,
      value: cleanBindings,
      updatedAt: now,
    });
    await db.meta.put({
      key: META_KEY_VLM_CONFIG,
      value: vlmConfig,
      updatedAt: now,
    });
    await db.meta.put({
      key: META_KEY_ANALYSIS_MODEL_CONFIG,
      value: analysisConfig,
      updatedAt: now,
    });
  });

  return {
    providers: cleanProviders,
    bindings: cleanBindings,
    vlmConfig,
    analysisConfig,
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

/**
 * 在单个 Dexie readwrite 事务内原子更新 lastSyncAt，避免并发覆盖同步配置其他字段
 */
export async function updateSyncLastSyncAt(syncedAt: number): Promise<void> {
  await db.transaction('rw', db.meta, async () => {
    const record = await db.meta.get(META_KEY_SYNC_CONFIG);
    const current: SyncConfig =
      record && record.value && typeof record.value === 'object'
        ? { ...DEFAULT_SYNC_CONFIG, ...(record.value as Partial<SyncConfig>) }
        : { ...DEFAULT_SYNC_CONFIG };
    await db.meta.put({
      key: META_KEY_SYNC_CONFIG,
      value: {
        ...current,
        lastSyncAt: syncedAt,
      },
      updatedAt: Date.now(),
    });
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
      raw.vlmThinkingMode === 'low' ||
      raw.vlmThinkingMode === 'default' ||
      raw.vlmThinkingMode === 'on'
        ? raw.vlmThinkingMode
        : 'off',
    capturePipelineMode:
      raw.capturePipelineMode === 'single_pass' ? 'single_pass' : 'two_stage',
    vlmImageQuality:
      raw.vlmImageQuality === 'fast' || raw.vlmImageQuality === 'hd'
        ? raw.vlmImageQuality
        : 'balanced',
    dualPageSplitMode: raw.dualPageSplitMode === 'off' ? 'off' : 'auto',
    enableVerboseLog:
      typeof raw.enableVerboseLog === 'boolean'
        ? raw.enableVerboseLog
        : DEFAULT_ADVANCED_CAPTURE_CONFIG.enableVerboseLog,
    enableOnnxLayout:
      typeof raw.enableOnnxLayout === 'boolean'
        ? raw.enableOnnxLayout
        : DEFAULT_ADVANCED_CAPTURE_CONFIG.enableOnnxLayout,
    onnxLayoutModelId:
      raw.onnxLayoutModelId === 'pp_doclayout_m' ||
      raw.onnxLayoutModelId === 'pp_doclayout_l_int8' ||
      raw.onnxLayoutModelId === 'pp_doclayout_plus_l'
        ? raw.onnxLayoutModelId
        : 'pp_doclayout_s',
    onnxLayoutDownloadSource:
      raw.onnxLayoutDownloadSource === 'hf_mirror' ||
      raw.onnxLayoutDownloadSource === 'custom'
        ? raw.onnxLayoutDownloadSource
        : 'huggingface',
    onnxLayoutCustomUrl:
      typeof raw.onnxLayoutCustomUrl === 'string'
        ? raw.onnxLayoutCustomUrl.trim()
        : '',
    showOnnxLayoutOverlay:
      typeof raw.showOnnxLayoutOverlay === 'boolean'
        ? raw.showOnnxLayoutOverlay
        : DEFAULT_ADVANCED_CAPTURE_CONFIG.showOnnxLayoutOverlay,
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

function mirrorUpdateChannel(channel: UpdateChannel): void {
  try {
    window.localStorage.setItem(UPDATE_CHANNEL_MIRROR_KEY, channel);
  } catch {
    // 忽略无痕模式或存储受限错误
  }
}

/**
 * 读取用户持久化保存的软件更新通道（`stable` | `snapshot`）。
 * 若用户从未手动设置过，则根据当前安装版本是否为预发布/快照版自动初始化。
 */
export async function getUpdateChannel(): Promise<UpdateChannel> {
  try {
    const record = await db.meta.get(META_KEY_UPDATE_CHANNEL);
    if (record?.value === 'stable' || record?.value === 'snapshot') {
      mirrorUpdateChannel(record.value);
      return record.value;
    }
  } catch {
    // fallback below
  }
  try {
    const mirrored = window.localStorage.getItem(UPDATE_CHANNEL_MIRROR_KEY);
    if (mirrored === 'stable' || mirrored === 'snapshot') {
      return mirrored;
    }
  } catch {
    // ignore
  }
  return getDefaultUpdateChannel();
}

/**
 * 保存用户手动选择的软件更新通道（同步写入 IndexedDB 与 localStorage 镜像）
 */
export async function saveUpdateChannel(channel: UpdateChannel): Promise<void> {
  const normalized: UpdateChannel = channel === 'snapshot' ? 'snapshot' : 'stable';
  await db.meta.put({
    key: META_KEY_UPDATE_CHANNEL,
    value: normalized,
    updatedAt: Date.now(),
  });
  mirrorUpdateChannel(normalized);
}

const META_KEY_AUTO_UPDATE_SETTINGS = 'auto_update_settings';
const AUTO_UPDATE_MIRROR_KEY = 'mistake_book_auto_update_settings_v1';

export interface AutoUpdateSettings {
  autoCheckOnLaunch: boolean;
  ignoredUpdateVersion: string | null;
  lastSuccessCheckAt: number | null;
}

const DEFAULT_AUTO_UPDATE_SETTINGS: AutoUpdateSettings = {
  autoCheckOnLaunch: true,
  ignoredUpdateVersion: null,
  lastSuccessCheckAt: null,
};

function sanitizeAutoUpdateSettings(raw: unknown): AutoUpdateSettings {
  if (!raw || typeof raw !== 'object') {
    return { ...DEFAULT_AUTO_UPDATE_SETTINGS };
  }
  const obj = raw as Partial<AutoUpdateSettings>;
  return {
    autoCheckOnLaunch:
      typeof obj.autoCheckOnLaunch === 'boolean'
        ? obj.autoCheckOnLaunch
        : DEFAULT_AUTO_UPDATE_SETTINGS.autoCheckOnLaunch,
    ignoredUpdateVersion:
      typeof obj.ignoredUpdateVersion === 'string' && obj.ignoredUpdateVersion.trim()
        ? obj.ignoredUpdateVersion.trim()
        : null,
    lastSuccessCheckAt:
      typeof obj.lastSuccessCheckAt === 'number' && Number.isFinite(obj.lastSuccessCheckAt)
        ? obj.lastSuccessCheckAt
        : null,
  };
}

function mirrorAutoUpdateSettings(settings: AutoUpdateSettings): void {
  try {
    window.localStorage.setItem(AUTO_UPDATE_MIRROR_KEY, JSON.stringify(settings));
  } catch {
    // ignore storage quota errors
  }
}

export async function getAutoUpdateSettings(): Promise<AutoUpdateSettings> {
  try {
    const record = await db.meta.get(META_KEY_AUTO_UPDATE_SETTINGS);
    if (record?.value && typeof record.value === 'object') {
      const sanitized = sanitizeAutoUpdateSettings(record.value);
      mirrorAutoUpdateSettings(sanitized);
      return sanitized;
    }
  } catch {
    // fallback to localStorage mirror
  }
  try {
    const raw = window.localStorage.getItem(AUTO_UPDATE_MIRROR_KEY);
    if (raw) {
      return sanitizeAutoUpdateSettings(JSON.parse(raw));
    }
  } catch {
    // ignore
  }
  return { ...DEFAULT_AUTO_UPDATE_SETTINGS };
}

export async function saveAutoUpdateSettings(
  patch: Partial<AutoUpdateSettings>,
): Promise<AutoUpdateSettings> {
  const current = await getAutoUpdateSettings();
  const next = sanitizeAutoUpdateSettings({
    ...current,
    ...patch,
  });
  await db.meta.put({
    key: META_KEY_AUTO_UPDATE_SETTINGS,
    value: next,
    updatedAt: Date.now(),
  });
  mirrorAutoUpdateSettings(next);
  return next;
}

/**
 * 读取 iOS 端内自签名续期与更新配置（若未设置则返回默认配置）
 */
export async function getSelfSigningConfig(): Promise<SelfSigningConfig> {
  const record = await db.meta.get(META_KEY_SELF_SIGNING_CONFIG);
  if (!record || !record.value || typeof record.value !== 'object') {
    return { ...DEFAULT_SELF_SIGNING_CONFIG };
  }
  const raw = record.value as Partial<SelfSigningConfig>;
  return {
    autoPrepareEnabled:
      typeof raw.autoPrepareEnabled === 'boolean'
        ? raw.autoPrepareEnabled
        : DEFAULT_SELF_SIGNING_CONFIG.autoPrepareEnabled,
    expiryReminderEnabled:
      typeof raw.expiryReminderEnabled === 'boolean'
        ? raw.expiryReminderEnabled
        : DEFAULT_SELF_SIGNING_CONFIG.expiryReminderEnabled,
    removeExtensionsOnSelfRenew:
      typeof raw.removeExtensionsOnSelfRenew === 'boolean'
        ? raw.removeExtensionsOnSelfRenew
        : DEFAULT_SELF_SIGNING_CONFIG.removeExtensionsOnSelfRenew,
    anisetteUrl:
      typeof raw.anisetteUrl === 'string' && raw.anisetteUrl.trim()
        ? raw.anisetteUrl.trim()
        : DEFAULT_SELF_SIGNING_CONFIG.anisetteUrl,
    githubMirror:
      typeof raw.githubMirror === 'string' ? raw.githubMirror.trim() : '',
    loopbackIp:
      typeof raw.loopbackIp === 'string' && raw.loopbackIp.trim()
        ? raw.loopbackIp.trim()
        : DEFAULT_SELF_SIGNING_CONFIG.loopbackIp,
  };
}

/**
 * 保存 iOS 端内自签名续期与更新配置
 */
export async function saveSelfSigningConfig(cfg: SelfSigningConfig): Promise<void> {
  await db.meta.put({
    key: META_KEY_SELF_SIGNING_CONFIG,
    value: {
      autoPrepareEnabled: Boolean(cfg.autoPrepareEnabled),
      expiryReminderEnabled: Boolean(cfg.expiryReminderEnabled),
      removeExtensionsOnSelfRenew: Boolean(cfg.removeExtensionsOnSelfRenew),
      anisetteUrl: cfg.anisetteUrl.trim() || DEFAULT_SELF_SIGNING_CONFIG.anisetteUrl,
      githubMirror: cfg.githubMirror.trim(),
      loopbackIp: cfg.loopbackIp.trim() || DEFAULT_SELF_SIGNING_CONFIG.loopbackIp,
    },
    updatedAt: Date.now(),
  });
}

function sanitizeThirdPartyApps(raw: unknown): InstalledThirdPartyAppRecord[] {
  if (!Array.isArray(raw)) return [];
  const result: InstalledThirdPartyAppRecord[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Partial<InstalledThirdPartyAppRecord>;
    const originalBundleId =
      typeof obj.originalBundleId === 'string' ? obj.originalBundleId.trim() : '';
    const signedBundleId =
      typeof obj.signedBundleId === 'string' ? obj.signedBundleId.trim() : '';
    if (!originalBundleId || !signedBundleId) continue;
    const id =
      typeof obj.id === 'string' && obj.id.trim()
        ? obj.id.trim()
        : generateLocalId('app');
    if (seen.has(id)) continue;
    seen.add(id);
    result.push({
      id,
      appName:
        typeof obj.appName === 'string' && obj.appName.trim()
          ? obj.appName.trim()
          : originalBundleId,
      originalBundleId,
      signedBundleId,
      version: typeof obj.version === 'string' ? obj.version.trim() : '0.0.0',
      buildNumber:
        typeof obj.buildNumber === 'string' && obj.buildNumber.trim()
          ? obj.buildNumber.trim()
          : undefined,
      installedAt: typeof obj.installedAt === 'number' ? obj.installedAt : 0,
      expiresAt: typeof obj.expiresAt === 'number' ? obj.expiresAt : null,
      removeExtensions: Boolean(obj.removeExtensions),
      cachedIpaPath:
        typeof obj.cachedIpaPath === 'string' && obj.cachedIpaPath.trim()
          ? obj.cachedIpaPath.trim()
          : undefined,
      cachedSizeBytes:
        typeof obj.cachedSizeBytes === 'number' && obj.cachedSizeBytes > 0
          ? obj.cachedSizeBytes
          : 0,
    });
  }
  result.sort((a, b) => b.installedAt - a.installedAt);
  return result;
}

/**
 * 读取已通过本地 IPA 安装的其他自签名应用列表
 */
export async function getInstalledThirdPartyApps(): Promise<InstalledThirdPartyAppRecord[]> {
  const record = await db.meta.get(META_KEY_INSTALLED_THIRD_PARTY_APPS);
  return sanitizeThirdPartyApps(record?.value);
}

async function saveInstalledThirdPartyApps(
  apps: InstalledThirdPartyAppRecord[],
): Promise<InstalledThirdPartyAppRecord[]> {
  const clean = sanitizeThirdPartyApps(apps);
  await db.meta.put({
    key: META_KEY_INSTALLED_THIRD_PARTY_APPS,
    value: clean,
    updatedAt: Date.now(),
  });
  return clean;
}

/**
 * 新增或更新一条已安装的第三方自签名应用记录（按 originalBundleId 去重）
 */
export async function upsertInstalledThirdPartyApp(
  entry: Omit<InstalledThirdPartyAppRecord, 'id'> & { id?: string },
): Promise<InstalledThirdPartyAppRecord[]> {
  const list = await getInstalledThirdPartyApps();
  const existing = list.find(
    (item) =>
      item.originalBundleId.toLowerCase() === entry.originalBundleId.trim().toLowerCase() ||
      item.signedBundleId.toLowerCase() === entry.signedBundleId.trim().toLowerCase(),
  );
  const nextItem: InstalledThirdPartyAppRecord = {
    ...entry,
    id: entry.id?.trim() || existing?.id || generateLocalId('app'),
  };
  const filtered = list.filter((item) => item.id !== nextItem.id);
  return saveInstalledThirdPartyApps([nextItem, ...filtered]);
}

/**
 * 仅清除某条第三方应用记录的本地 IPA 缓存字段（保留安装记录）
 */
export async function clearInstalledThirdPartyAppCacheRecord(
  id: string,
): Promise<InstalledThirdPartyAppRecord[]> {
  const list = await getInstalledThirdPartyApps();
  const updated = list.map((item) =>
    item.id === id
      ? { ...item, cachedIpaPath: undefined, cachedSizeBytes: 0 }
      : item,
  );
  return saveInstalledThirdPartyApps(updated);
}

/**
 * 从本地移除一条第三方自签名应用记录
 */
export async function removeInstalledThirdPartyAppRecord(
  id: string,
): Promise<InstalledThirdPartyAppRecord[]> {
  const list = await getInstalledThirdPartyApps();
  return saveInstalledThirdPartyApps(list.filter((item) => item.id !== id));
}

