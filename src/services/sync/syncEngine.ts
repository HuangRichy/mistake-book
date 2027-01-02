import {
  db,
  getBlob,
  nextUpdatedAt,
  saveBlob,
  updateSyncLastSyncAt,
  withBlobGcSuspended,
} from '../../db';
import type {
  FolderItem,
  MistakeQuestion,
  SyncConfig,
  SyncManifest,
  SyncManifestWithMeta,
  SyncProvider,
  SyncPushManifestOptions,
  SyncPushManifestResult,
} from '../../types/schema';
import { appLogger } from '../../utils/appLogger';
import { isValidBlobKey } from '../../utils/id';
import {
  computeManifestHash,
  isSyncConflictError,
  SyncConflictError,
} from './syncErrors';
import { withSyncOperationLock } from './syncMutex';
import { type ExtendedSyncProvider, WebDavSyncProvider } from './webdavAdapter';

export { SyncConflictError, isSyncConflictError, computeManifestHash };

const ASCII_DECODER = new TextDecoder('ascii', { fatal: false });

export function validateImageBlobBytes(bytes: Uint8Array): { valid: boolean; reason?: string } {
  if (!bytes || bytes.byteLength === 0) {
    return { valid: false, reason: 'empty' };
  }

  // Reject HTML / XML / SVG responses disguised as 200 OK blobs
  const headText = ASCII_DECODER.decode(bytes.subarray(0, Math.min(256, bytes.byteLength)))
    .trimStart()
    .toLowerCase();
  if (
    headText.startsWith('<!doctype') ||
    headText.startsWith('<html') ||
    headText.startsWith('<head') ||
    headText.startsWith('<script') ||
    headText.startsWith('<body')
  ) {
    return { valid: false, reason: 'html_response' };
  }
  if (headText.startsWith('<svg') || headText.startsWith('<?xml')) {
    return { valid: false, reason: 'svg_not_allowed' };
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes.byteLength >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return { valid: true };
  }
  // JPEG: FF D8 FF
  if (bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { valid: true };
  }
  // WebP: RIFF....WEBP
  if (
    bytes.byteLength >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return { valid: true };
  }
  // GIF: GIF87a / GIF89a
  if (
    bytes.byteLength >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38
  ) {
    return { valid: true };
  }
  // BMP: BM
  if (bytes.byteLength >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
    return { valid: true };
  }
  // ISO-BMFF (HEIC / HEIF / AVIF): ftyp at offset 4 with image brand
  if (
    bytes.byteLength >= 12 &&
    bytes[4] === 0x66 &&
    bytes[5] === 0x74 &&
    bytes[6] === 0x79 &&
    bytes[7] === 0x70
  ) {
    const brand = ASCII_DECODER.decode(bytes.subarray(8, 12)).toLowerCase();
    if (/^(heic|heix|hevc|hevx|heim|heis|hevm|hevs|mif1|msf1|avif|avis)/.test(brand)) {
      return { valid: true };
    }
  }

  return { valid: false, reason: 'invalid_image_magic' };
}

export async function computeSha256Hex(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', copy.buffer);
  const out = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < out.length; i += 1) {
    hex += out[i].toString(16).padStart(2, '0');
  }
  return hex;
}

type SyncLogLevel = 'info' | 'success' | 'warn' | 'error';

export interface SyncLogEntry {
  time: number;
  level: SyncLogLevel;
  message: string;
}

export type SyncProgressCallback = (entry: SyncLogEntry) => void;

export interface QuestionMergeResult {
  merged: MistakeQuestion[];
  toUpdateLocal: MistakeQuestion[];
  addedFromRemote: number;
  updatedFromRemote: number;
  pushedToRemote: number;
  unchangedCount: number;
}

export interface FolderMergeResult {
  merged: FolderItem[];
  toUpdateLocal: FolderItem[];
  addedFromRemote: number;
  updatedFromRemote: number;
  pushedToRemote: number;
  unchangedCount: number;
}

export type SyncFinalStatus = 'success' | 'partial' | 'failed';

export interface SyncResult {
  status: SyncFinalStatus;
  syncedAt: number;
  totalQuestions: number;
  activeQuestions: number;
  addedFromRemote: number;
  updatedFromRemote: number;
  pushedToRemote: number;
  downloadedBlobs: number;
  uploadedBlobs: number;
  skippedBlobs: number;
  missingRemoteBlobs: string[];
  failedUploadBlobs: string[];
  failedDownloadBlobs: string[];
}

export interface LocalSyncStore {
  getQuestions(): Promise<MistakeQuestion[]>;
  getFolders(): Promise<FolderItem[]>;
  listBlobKeys(): Promise<string[]>;
  getBlob(key: string): Promise<Blob | undefined>;
  saveBlob(key: string, blob: Blob): Promise<void>;
  applyUpdates(
    questionCandidates: MistakeQuestion[],
    folderCandidates: FolderItem[],
  ): Promise<{ appliedQuestions: number; appliedFolders: number }>;
  withGcSuspended?<T>(fn: () => Promise<T>): Promise<T>;
}

export interface SyncExecutionOptions {
  maxConflictRetries?: number;
  maxBlobRetries?: number;
  retryBaseDelayMs?: number;
}

const DEFAULT_MAX_CONFLICT_RETRIES = 3;
const DEFAULT_MAX_BLOB_RETRIES = 2;
const DEFAULT_RETRY_BASE_DELAY_MS = 150;

// 模块级单飞锁：防止多处触发或切页重入并发同步导致数据竞争
let activeSyncPromise: Promise<SyncResult> | null = null;

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function retryAsync<T>(
  fn: () => Promise<T>,
  maxRetries: number,
  baseDelayMs: number,
): Promise<T> {
  let attempt = 0;
  while (true) {
    try {
      return await fn();
    } catch (err) {
      if (attempt >= maxRetries) {
        throw err;
      }
      const delay = baseDelayMs * 2 ** attempt;
      attempt += 1;
      await sleep(delay);
    }
  }
}

async function pullManifestWithMetaCompat(
  provider: SyncProvider,
): Promise<SyncManifestWithMeta | null> {
  if (provider.pullManifestWithMeta) {
    return provider.pullManifestWithMeta();
  }
  const manifest = await provider.pullManifest();
  if (!manifest) return null;
  const raw = JSON.stringify(manifest);
  return {
    manifest,
    etag: computeManifestHash(raw),
    revision:
      typeof manifest.revision === 'number' && Number.isFinite(manifest.revision)
        ? Math.max(0, Math.floor(manifest.revision))
        : 0,
  };
}

/**
 * 收集题目列表中所有未软删除题目引用的全部合法图片 blobKey（去重）
 */
export function collectReferencedBlobKeys(
  questions: MistakeQuestion[],
): Set<string> {
  const keys = new Set<string>();
  for (const q of questions) {
    if (q.deleted) {
      continue;
    }
    const sourceKey = q.sourceBlobKey?.trim();
    if (sourceKey && isValidBlobKey(sourceKey)) {
      keys.add(sourceKey);
    }
    const cropKey = q.croppedQuestionBlobKey?.trim();
    if (cropKey && isValidBlobKey(cropKey)) {
      keys.add(cropKey);
    }
    if (Array.isArray(q.figures)) {
      for (const fig of q.figures) {
        const figKey = fig?.blobKey?.trim();
        if (figKey && isValidBlobKey(figKey)) {
          keys.add(figKey);
        }
      }
    }
  }
  return keys;
}

function normalizeFiguresForFingerprint(figures: MistakeQuestion['figures']) {
  const list = Array.isArray(figures) ? figures : [];
  return list
    .map((f) => ({
      bbox: Array.isArray(f.bbox) ? f.bbox : [0, 0, 0, 0],
      blobKey: f.blobKey ?? '',
      cleanMode: f.cleanMode ?? 'original',
      id: f.id ?? '',
      renderMode: f.renderMode ?? 'image',
      smiles: f.smiles ?? '',
    }))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

function normalizeTagsForFingerprint(tags: string[] | undefined): string[] {
  if (!Array.isArray(tags)) return [];
  return Array.from(new Set(tags)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * 计算题目的规范化内容指纹（按键名有序序列化，仅用 UTF-16 码元比较，跨语言环境 100% 确定）
 */
export function canonicalQuestionFingerprint(q: MistakeQuestion): string {
  return JSON.stringify({
    aiAnalysis: q.aiAnalysis ?? '',
    answerSpaceMm: Number(q.answerSpaceMm) || 0,
    createdAt: Number(q.createdAt) || 0,
    cropCleanMode: q.cropCleanMode ?? '',
    croppedQuestionBlobKey: q.croppedQuestionBlobKey ?? '',
    figures: normalizeFiguresForFingerprint(q.figures),
    folderId: q.folderId ?? '',
    markdownContent: q.markdownContent ?? '',
    questionBBox: Array.isArray(q.questionBBox) ? q.questionBBox : [0, 0, 0, 0],
    renderMode: q.renderMode ?? 'hybrid',
    sourceBlobKey: q.sourceBlobKey ?? '',
    subject: q.subject ?? '',
    tags: normalizeTagsForFingerprint(q.tags),
    userNote: q.userNote ?? '',
  });
}

/**
 * 计算文件夹的规范化内容指纹（跨语言环境 100% 确定）
 */
export function canonicalFolderFingerprint(f: FolderItem): string {
  return JSON.stringify({
    color: f.color ?? '',
    createdAt: Number(f.createdAt) || 0,
    name: f.name ?? '',
  });
}

function buildConflictCopy(
  originalId: string,
  loser: MistakeQuestion,
  loserFingerprint: string,
): MistakeQuestion {
  const shortHash = computeManifestHash(loserFingerprint).replace(/^fnv1a-/, '').slice(0, 8);
  const conflictId = `${originalId}__conflict_${shortHash}`;
  const conflictTag = '同步冲突副本';
  const nextTags = Array.isArray(loser.tags)
    ? loser.tags.includes(conflictTag)
      ? loser.tags
      : [...loser.tags, conflictTag]
    : [conflictTag];
  const existingNote = (loser.userNote ?? '').trim();
  const nextNote = existingNote
    ? existingNote
    : '与另一端同时修改，已自动保留为冲突副本';
  return {
    ...loser,
    id: conflictId,
    tags: nextTags,
    userNote: nextNote,
    deleted: false,
  };
}

/**
 * 按每道题的 updatedAt 执行 Last-Write-Wins（LWW）双向合并
 * - 完整保留 deleted: true 软删除标记以保证删除状态在多端正确传播
 * - 时间戳相同但内容不同时：以规范化指纹字典序确定性选出主版本（两端交换顺序结果完全一致），
 *   并将落败版本保留为确定性冲突副本，防止任何一端笔记静默丢失
 */
export function mergeQuestionLists(
  localQuestions: MistakeQuestion[],
  remoteQuestions: MistakeQuestion[],
): QuestionMergeResult {
  const localMap = new Map<string, MistakeQuestion>();
  for (const q of localQuestions) {
    localMap.set(q.id, q);
  }

  const remoteMap = new Map<string, MistakeQuestion>();
  for (const q of remoteQuestions) {
    remoteMap.set(q.id, q);
  }

  const allIds = new Set<string>([...localMap.keys(), ...remoteMap.keys()]);
  const merged: MistakeQuestion[] = [];
  const mergedIdSet = new Set<string>();
  const toUpdateLocal: MistakeQuestion[] = [];

  let addedFromRemote = 0;
  let updatedFromRemote = 0;
  let pushedToRemote = 0;
  let unchangedCount = 0;

  const pushMerged = (item: MistakeQuestion) => {
    if (mergedIdSet.has(item.id)) return;
    mergedIdSet.add(item.id);
    merged.push(item);
  };

  for (const id of allIds) {
    const local = localMap.get(id);
    const remote = remoteMap.get(id);

    if (local && !remote) {
      pushMerged(local);
      pushedToRemote += 1;
      continue;
    }

    if (!local && remote) {
      pushMerged(remote);
      toUpdateLocal.push(remote);
      addedFromRemote += 1;
      continue;
    }

    if (local && remote) {
      const localTs = Number(local.updatedAt) || 0;
      const remoteTs = Number(remote.updatedAt) || 0;

      if (remoteTs > localTs) {
        pushMerged(remote);
        toUpdateLocal.push(remote);
        updatedFromRemote += 1;
      } else if (localTs > remoteTs) {
        pushMerged(local);
        pushedToRemote += 1;
      } else {
        // 时间戳一致时若仅一方标记软删除，优先保留删除标记以避免已删条目回弹
        if (!local.deleted && remote.deleted) {
          pushMerged(remote);
          toUpdateLocal.push(remote);
          updatedFromRemote += 1;
        } else if (local.deleted && !remote.deleted) {
          pushMerged(local);
          pushedToRemote += 1;
        } else if (local.deleted && remote.deleted) {
          pushMerged(local);
          unchangedCount += 1;
        } else {
          const fpLocal = canonicalQuestionFingerprint(local);
          const fpRemote = canonicalQuestionFingerprint(remote);
          if (fpLocal === fpRemote) {
            pushMerged(local);
            unchangedCount += 1;
          } else {
            const remoteWins = fpRemote > fpLocal;
            const winner = remoteWins ? remote : local;
            const loser = remoteWins ? local : remote;
            const loserFp = remoteWins ? fpLocal : fpRemote;

            pushMerged(winner);
            if (remoteWins) {
              toUpdateLocal.push(winner);
              updatedFromRemote += 1;
            } else {
              pushedToRemote += 1;
            }

            const conflictCopy = buildConflictCopy(id, loser, loserFp);
            if (!localMap.has(conflictCopy.id) && !remoteMap.has(conflictCopy.id)) {
              pushMerged(conflictCopy);
              toUpdateLocal.push(conflictCopy);
              addedFromRemote += 1;
              pushedToRemote += 1;
            }
          }
        }
      }
    }
  }

  // 按更新时间及 ID 保持完全稳定的跨端顺序
  merged.sort((a, b) => {
    const diff = (b.updatedAt || 0) - (a.updatedAt || 0);
    if (diff !== 0) return diff;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });

  return {
    merged,
    toUpdateLocal,
    addedFromRemote,
    updatedFromRemote,
    pushedToRemote,
    unchangedCount,
  };
}

/**
 * 按文件夹 updatedAt 执行 Last-Write-Wins（LWW）双向合并，完整保留 deleted: true 软删除墓碑；
 * 时间戳相同且均为未删除但内容不同时，按规范化指纹确定性收敛
 */
export function mergeFolderLists(
  localFolders: FolderItem[],
  remoteFolders: FolderItem[],
): FolderMergeResult {
  const localMap = new Map<string, FolderItem>();
  for (const f of localFolders) {
    localMap.set(f.id, f);
  }

  const remoteMap = new Map<string, FolderItem>();
  for (const f of remoteFolders) {
    remoteMap.set(f.id, f);
  }

  const allIds = new Set<string>([...localMap.keys(), ...remoteMap.keys()]);
  const merged: FolderItem[] = [];
  const toUpdateLocal: FolderItem[] = [];

  let addedFromRemote = 0;
  let updatedFromRemote = 0;
  let pushedToRemote = 0;
  let unchangedCount = 0;

  for (const id of allIds) {
    const local = localMap.get(id);
    const remote = remoteMap.get(id);

    if (local && !remote) {
      merged.push(local);
      pushedToRemote += 1;
      continue;
    }

    if (!local && remote) {
      merged.push(remote);
      toUpdateLocal.push(remote);
      addedFromRemote += 1;
      continue;
    }

    if (local && remote) {
      const localTs = Number(local.updatedAt) || 0;
      const remoteTs = Number(remote.updatedAt) || 0;

      if (remoteTs > localTs) {
        merged.push(remote);
        toUpdateLocal.push(remote);
        updatedFromRemote += 1;
      } else if (localTs > remoteTs) {
        merged.push(local);
        pushedToRemote += 1;
      } else {
        if (!local.deleted && remote.deleted) {
          merged.push(remote);
          toUpdateLocal.push(remote);
          updatedFromRemote += 1;
        } else if (local.deleted && !remote.deleted) {
          merged.push(local);
          pushedToRemote += 1;
        } else if (local.deleted && remote.deleted) {
          merged.push(local);
          unchangedCount += 1;
        } else {
          const fpLocal = canonicalFolderFingerprint(local);
          const fpRemote = canonicalFolderFingerprint(remote);
          if (fpLocal === fpRemote) {
            merged.push(local);
            unchangedCount += 1;
          } else if (fpRemote > fpLocal) {
            merged.push(remote);
            toUpdateLocal.push(remote);
            updatedFromRemote += 1;
          } else {
            merged.push(local);
            pushedToRemote += 1;
          }
        }
      }
    }
  }

  merged.sort((a, b) => {
    const diff = (a.createdAt || 0) - (b.createdAt || 0);
    if (diff !== 0) return diff;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });

  return {
    merged,
    toUpdateLocal,
    addedFromRemote,
    updatedFromRemote,
    pushedToRemote,
    unchangedCount,
  };
}

/**
 * 在 Dexie 事务内逐条比对 updatedAt 与确定性内容指纹后落盘远端题目与文件夹，
 * 防止同步期间用户的本地编辑被旧快照覆盖，并确保同时间戳并发修改双端最终收敛
 */
async function applyLocalUpdatesInTransaction(
  questionCandidates: MistakeQuestion[],
  folderCandidates: FolderItem[] = [],
): Promise<{ appliedQuestions: number; appliedFolders: number }> {
  if (questionCandidates.length === 0 && folderCandidates.length === 0) {
    return { appliedQuestions: 0, appliedFolders: 0 };
  }

  let appliedQuestions = 0;
  let appliedFolders = 0;
  await db.transaction('rw', [db.questions, db.folders], async () => {
    for (const incoming of folderCandidates) {
      const current = await db.folders.get(incoming.id);
      if (!current) {
        await db.folders.put(incoming);
        appliedFolders += 1;
        continue;
      }

      const currentTs = Number(current.updatedAt) || 0;
      const incomingTs = Number(incoming.updatedAt) || 0;

      if (incomingTs > currentTs) {
        await db.folders.put({ ...incoming, updatedAt: incomingTs });
        appliedFolders += 1;
      } else if (incomingTs === currentTs) {
        if (!current.deleted && incoming.deleted) {
          await db.folders.put({ ...incoming, updatedAt: incomingTs });
          appliedFolders += 1;
        } else if (
          !current.deleted &&
          !incoming.deleted &&
          canonicalFolderFingerprint(incoming) > canonicalFolderFingerprint(current)
        ) {
          await db.folders.put({ ...incoming, updatedAt: incomingTs });
          appliedFolders += 1;
        }
      }
    }

    for (const incoming of questionCandidates) {
      const current = await db.questions.get(incoming.id);
      if (!current) {
        await db.questions.put(incoming);
        appliedQuestions += 1;
        continue;
      }

      const currentTs = Number(current.updatedAt) || 0;
      const incomingTs = Number(incoming.updatedAt) || 0;

      if (incomingTs > currentTs) {
        await db.questions.put({ ...incoming, updatedAt: incomingTs });
        appliedQuestions += 1;
      } else if (incomingTs === currentTs) {
        if (!current.deleted && incoming.deleted) {
          await db.questions.put({ ...incoming, updatedAt: incomingTs });
          appliedQuestions += 1;
        } else if (
          !current.deleted &&
          !incoming.deleted &&
          canonicalQuestionFingerprint(incoming) > canonicalQuestionFingerprint(current)
        ) {
          await db.questions.put({ ...incoming, updatedAt: incomingTs });
          appliedQuestions += 1;
        }
      }
    }
  });

  return { appliedQuestions, appliedFolders };
}

export function createDexieLocalSyncStore(): LocalSyncStore {
  return {
    getQuestions: () => db.questions.toArray(),
    getFolders: () => db.folders.toArray(),
    listBlobKeys: () => db.blobs.toCollection().primaryKeys(),
    getBlob: (key) => getBlob(key),
    saveBlob: (key, blob) => saveBlob(key, blob),
    applyUpdates: applyLocalUpdatesInTransaction,
    withGcSuspended: withBlobGcSuspended,
  };
}

class LazySupabaseSyncProvider implements ExtendedSyncProvider {
  readonly id = 'supabase';
  private providerPromise: Promise<ExtendedSyncProvider> | null = null;
  private readonly config: NonNullable<SyncConfig['supabase']>;

  constructor(config: NonNullable<SyncConfig['supabase']>) {
    this.config = config;
  }

  private getProvider(): Promise<ExtendedSyncProvider> {
    if (!this.providerPromise) {
      this.providerPromise = import('./supabaseAdapter').then(
        ({ SupabaseSyncProvider }) => new SupabaseSyncProvider(this.config),
      );
    }
    return this.providerPromise;
  }

  async testConnection(): Promise<{ ok: boolean; message: string }> {
    return (await this.getProvider()).testConnection();
  }

  async pullManifest(): Promise<SyncManifest | null> {
    return (await this.getProvider()).pullManifest();
  }

  async pullManifestWithMeta(): Promise<SyncManifestWithMeta | null> {
    const provider = await this.getProvider();
    if (provider.pullManifestWithMeta) {
      return provider.pullManifestWithMeta();
    }
    const manifest = await provider.pullManifest();
    if (!manifest) return null;
    return {
      manifest,
      etag: computeManifestHash(JSON.stringify(manifest)),
      revision:
        typeof manifest.revision === 'number' && Number.isFinite(manifest.revision)
          ? Math.max(0, Math.floor(manifest.revision))
          : 0,
    };
  }

  async pushManifest(
    manifest: SyncManifest,
    options?: SyncPushManifestOptions,
  ): Promise<SyncPushManifestResult | void> {
    return (await this.getProvider()).pushManifest(manifest, options);
  }

  async uploadBlob(key: string, blob: Blob): Promise<void> {
    return (await this.getProvider()).uploadBlob(key, blob);
  }

  async downloadBlob(key: string): Promise<Blob | null> {
    return (await this.getProvider()).downloadBlob(key);
  }

  async listRemoteBlobs(): Promise<Set<string> | null> {
    const provider = await this.getProvider();
    return provider.listRemoteBlobs ? provider.listRemoteBlobs() : null;
  }

  async hasBlob(key: string): Promise<boolean> {
    const provider = await this.getProvider();
    if (provider.hasBlob) return provider.hasBlob(key);
    const blob = await provider.downloadBlob(key);
    return blob !== null && blob.size > 0;
  }
}

/**
 * 根据同步配置实例化对应的 SyncProvider
 */
export function createSyncProvider(
  config: SyncConfig,
): ExtendedSyncProvider | null {
  if (config.activeProvider === 'webdav' && config.webdav) {
    return new WebDavSyncProvider(config.webdav);
  }
  if (config.activeProvider === 'supabase' && config.supabase) {
    return new LazySupabaseSyncProvider(config.supabase);
  }
  return null;
}

/**
 * 执行增量双向同步核心流程（可注入内存 LocalSyncStore 以支撑集成测试）
 * - 自动挂起 gcOrphanBlobs 防止并发误删
 * - 单张图片上传/下载最多重试 maxBlobRetries 次（指数退避）
 * - 远端 manifest 写入带 ETag / revision / hash 守卫，412 冲突时最多重试 maxConflictRetries 次
 * - 严格返回 status: 'success' | 'partial' | 'failed'，绝不漏传误报成功
 */
function sanitizeRemoteQuestions(raw: unknown): MistakeQuestion[] {
  if (!Array.isArray(raw)) return [];
  const clean: MistakeQuestion[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const q = item as Record<string, unknown>;
    if (typeof q.id !== 'string' || !q.id.trim()) continue;
    const now = Date.now();
    const createdAt = typeof q.createdAt === 'number' && Number.isFinite(q.createdAt) ? q.createdAt : now;
    const updatedAt = typeof q.updatedAt === 'number' && Number.isFinite(q.updatedAt) ? q.updatedAt : createdAt;
    const answerSpaceMm =
      typeof q.answerSpaceMm === 'number' && Number.isFinite(q.answerSpaceMm)
        ? Math.max(0, Math.min(300, Math.round(q.answerSpaceMm)))
        : 0;
    const figures = Array.isArray(q.figures)
      ? q.figures
          .filter((f): f is Record<string, unknown> => Boolean(f && typeof f === 'object' && !Array.isArray(f)))
          .filter(
            (f) =>
              typeof f.id === 'string' &&
              f.id.trim() !== '' &&
              f.id !== '__proto__' &&
              f.id !== 'constructor' &&
              f.id !== 'prototype' &&
              typeof f.blobKey === 'string' &&
              f.blobKey.trim() !== '' &&
              Array.isArray(f.bbox) &&
              f.bbox.length === 4 &&
              f.bbox.every((n) => typeof n === 'number' && Number.isFinite(n)),
          )
      : [];
    const tags = Array.isArray(q.tags)
      ? q.tags.filter((tag): tag is string => typeof tag === 'string')
      : [];
    clean.push({
      ...(q as unknown as MistakeQuestion),
      id: q.id.trim(),
      subject: typeof q.subject === 'string' && q.subject.trim() ? q.subject : '未分类',
      markdownContent: typeof q.markdownContent === 'string' ? q.markdownContent : '',
      tags,
      figures: figures as unknown as MistakeQuestion['figures'],
      answerSpaceMm,
      renderMode:
        q.renderMode === 'crop_only' || q.renderMode === 'hybrid'
          ? q.renderMode
          : 'hybrid',
      createdAt,
      updatedAt,
      deleted: Boolean(q.deleted),
    });
  }
  return clean;
}

function sanitizeRemoteFolders(raw: unknown): FolderItem[] {
  if (!Array.isArray(raw)) return [];
  const clean: FolderItem[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const f = item as Record<string, unknown>;
    if (typeof f.id !== 'string' || !f.id.trim()) continue;
    const now = Date.now();
    const createdAt = typeof f.createdAt === 'number' && Number.isFinite(f.createdAt) ? f.createdAt : now;
    const updatedAt = typeof f.updatedAt === 'number' && Number.isFinite(f.updatedAt) ? f.updatedAt : createdAt;
    clean.push({
      ...(f as unknown as FolderItem),
      id: f.id.trim(),
      name: typeof f.name === 'string' ? f.name : '',
      createdAt,
      updatedAt,
      deleted: Boolean(f.deleted),
    });
  }
  return clean;
}

export async function runIncrementalSyncWithStore(
  provider: SyncProvider,
  localStore: LocalSyncStore,
  onProgress?: SyncProgressCallback,
  options?: SyncExecutionOptions,
): Promise<SyncResult> {
  const execute = async (): Promise<SyncResult> => {
    const extendedProvider = provider as ExtendedSyncProvider;
    const maxConflictRetries = options?.maxConflictRetries ?? DEFAULT_MAX_CONFLICT_RETRIES;
    const maxBlobRetries = options?.maxBlobRetries ?? DEFAULT_MAX_BLOB_RETRIES;
    const baseDelayMs = options?.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS;
    const emit = (level: SyncLogLevel, message: string) => {
      onProgress?.({ time: Date.now(), level, message });
    };

    emit('info', `开始同步（提供方：${provider.id}），正在拉取远端清单...`);
    const initialRemoteMeta = await pullManifestWithMetaCompat(provider);
    const remoteManifest = initialRemoteMeta?.manifest ?? null;
    const remoteQuestions = sanitizeRemoteQuestions(remoteManifest?.questions);
    const remoteFolders = sanitizeRemoteFolders(remoteManifest?.folders);

    if (!remoteManifest) {
      emit('info', '远端尚无 manifest.json，将作为首次初始化同步。');
    } else {
      emit(
        'info',
        `已拉取远端清单，包含 ${remoteQuestions.length} 条题目记录、${remoteFolders.length} 个来源文件夹。`,
      );
    }

    // 读取本地全部题目与文件夹（含软删除标记）和本地 Blob 索引
    const localQuestions = await localStore.getQuestions();
    const localFolders = await localStore.getFolders();
    const localBlobKeySet = new Set<string>(await localStore.listBlobKeys());

    emit(
      'info',
      `本地共 ${localQuestions.length} 条题目记录、${localFolders.length} 个文件夹、${localBlobKeySet.size} 份本地图片资源，正在执行 LWW 合并...`,
    );

    const mergeResult = mergeQuestionLists(localQuestions, remoteQuestions);
    const folderMergeResult = mergeFolderLists(localFolders, remoteFolders);
    let totalAddedFromRemote = mergeResult.addedFromRemote;
    let totalUpdatedFromRemote = mergeResult.updatedFromRemote;

    emit(
      'info',
      `合并完成：题目新增拉取 ${mergeResult.addedFromRemote}、远端覆盖 ${mergeResult.updatedFromRemote}、待推送 ${mergeResult.pushedToRemote}；文件夹拉取 ${folderMergeResult.toUpdateLocal.length}、待推送 ${folderMergeResult.pushedToRemote}。`,
    );

    // 计算合并后所有有效（未软删除）题目引用的图片集合
    const referencedKeys = collectReferencedBlobKeys(mergeResult.merged);
    const referencedKeyList = Array.from(referencedKeys);

    // 1) 严格增量下载（单张重试最多 maxBlobRetries 次，校验图片魔数与可选 SHA-256，防止 Captive Portal HTML 假响应）
    const missingLocalKeys = referencedKeyList.filter(
      (key) => !localBlobKeySet.has(key),
    );
    let downloadedBlobs = 0;
    const missingRemoteBlobs = new Set<string>();
    const failedDownloadKeys = new Set<string>();
    const computedShaMap = new Map<string, string>();
    const remoteShaMap =
      remoteManifest?.blobSha256 && typeof remoteManifest.blobSha256 === 'object'
        ? remoteManifest.blobSha256
        : {};

    const REMOTE_SHA256_REGEX = /^[0-9a-f]{64}$/;
    const validateAndVerifyDownloadedBlob = async (
      key: string,
      blob: Blob,
      expectedShaMap: Record<string, string>,
    ): Promise<{ ok: true; sha256: string } | { ok: false; reason: string }> => {
      if (!blob || blob.size === 0) {
        return { ok: false, reason: 'empty' };
      }
      const bytes = new Uint8Array(await blob.arrayBuffer());
      const magicCheck = validateImageBlobBytes(bytes);
      if (!magicCheck.valid) {
        return { ok: false, reason: magicCheck.reason ?? 'invalid_image_magic' };
      }
      const sha256 = await computeSha256Hex(bytes);
      const rawExpected = Object.prototype.hasOwnProperty.call(expectedShaMap, key)
        ? expectedShaMap[key]
        : undefined;
      if (rawExpected !== undefined) {
        if (typeof rawExpected !== 'string') {
          return { ok: false, reason: 'invalid_remote_sha256' };
        }
        const expected = rawExpected.trim().toLowerCase();
        if (expected.length > 0 && !REMOTE_SHA256_REGEX.test(expected)) {
          return { ok: false, reason: 'invalid_remote_sha256' };
        }
        if (expected && sha256 !== expected) {
          return { ok: false, reason: 'sha256_mismatch' };
        }
      }
      return { ok: true, sha256 };
    };

    const canonicalListFingerprint = (questions: MistakeQuestion[]): string => {
      const entries = questions
        .map((q) => ({
          id: q.id,
          updatedAt: Number(q.updatedAt) || 0,
          deleted: Boolean(q.deleted),
          fp: canonicalQuestionFingerprint(q),
        }))
        .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      return computeManifestHash(JSON.stringify(entries));
    };

    if (missingLocalKeys.length > 0) {
      emit(
        'info',
        `检测到本地缺失 ${missingLocalKeys.length} 张图片，开始增量下载...`,
      );
      for (let i = 0; i < missingLocalKeys.length; i += 1) {
        const key = missingLocalKeys[i];
        emit('info', `正在下载图片 (${i + 1}/${missingLocalKeys.length})：${key}`);
        try {
          const blob = await retryAsync(
            () => provider.downloadBlob(key),
            maxBlobRetries,
            baseDelayMs,
          );
          if (blob && blob.size > 0) {
            const check = await validateAndVerifyDownloadedBlob(key, blob, remoteShaMap);
            if (!check.ok) {
              failedDownloadKeys.add(key);
              emit('warn', `下载图片 ${key} 校验失败（${check.reason}），已拒绝落盘。`);
            } else {
              await localStore.saveBlob(key, blob);
              localBlobKeySet.add(key);
              computedShaMap.set(key, check.sha256);
              downloadedBlobs += 1;
            }
          } else {
            missingRemoteBlobs.add(key);
            emit('warn', `远端未找到图片 ${key}，已记录缺失。`);
          }
        } catch (err) {
          failedDownloadKeys.add(key);
          emit(
            'warn',
            `下载图片 ${key} 失败（已重试）：${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    } else {
      emit('info', '本地图片资源完整，无需下载。');
    }

    // 事务内比对 updatedAt 后落盘远端题目与文件夹
    if (mergeResult.toUpdateLocal.length > 0 || folderMergeResult.toUpdateLocal.length > 0) {
      const { appliedQuestions, appliedFolders } = await localStore.applyUpdates(
        mergeResult.toUpdateLocal,
        folderMergeResult.toUpdateLocal,
      );
      emit(
        'info',
        `已向本地数据库事务写入 ${appliedQuestions} 条题目与 ${appliedFolders} 个文件夹更新。`,
      );
    }

    // 2) 严格增量上传（单张重试最多 maxBlobRetries 次，失败键进入第二轮补传）
    emit('info', '正在比对远端已有图片列表以计算增量上传集合...');
    let remoteBlobSet: Set<string> | null = null;
    if (extendedProvider.listRemoteBlobs) {
      remoteBlobSet = await extendedProvider.listRemoteBlobs();
    }

    const keysToUpload: string[] = [];
    let skippedBlobs = 0;

    if (remoteBlobSet !== null) {
      for (const key of referencedKeyList) {
        if (!localBlobKeySet.has(key)) {
          continue;
        }
        if (remoteBlobSet.has(key)) {
          skippedBlobs += 1;
        } else {
          keysToUpload.push(key);
        }
      }
    } else {
      const remoteManifestKeys = collectReferencedBlobKeys(remoteQuestions);
      for (const key of referencedKeyList) {
        if (!localBlobKeySet.has(key)) {
          continue;
        }
        if (remoteManifestKeys.has(key)) {
          skippedBlobs += 1;
          continue;
        }
        if (extendedProvider.hasBlob) {
          const exists = await extendedProvider.hasBlob(key);
          if (exists) {
            skippedBlobs += 1;
            continue;
          }
        }
        keysToUpload.push(key);
      }
    }

    let uploadedBlobs = 0;
    const uploadedKeySet = new Set<string>();
    const failedUploadKeys = new Set<string>();

    if (keysToUpload.length > 0) {
      emit(
        'info',
        `检测到远端缺失 ${keysToUpload.length} 张图片（跳过已存在 ${skippedBlobs} 张），开始增量上传...`,
      );
      for (let i = 0; i < keysToUpload.length; i += 1) {
        const key = keysToUpload[i];
        const blob = await localStore.getBlob(key);
        if (!blob || blob.size === 0) {
          failedUploadKeys.add(key);
          emit('warn', `本地未能读取有效图片 ${key}，已记录待补传/失败。`);
          continue;
        }
        emit('info', `正在上传图片 (${i + 1}/${keysToUpload.length})：${key}`);
        try {
          const bytes = new Uint8Array(await blob.arrayBuffer());
          const magicCheck = validateImageBlobBytes(bytes);
          if (!magicCheck.valid) {
            failedUploadKeys.add(key);
            emit('warn', `本地图片 ${key} 格式校验失败（${magicCheck.reason ?? 'invalid_image_magic'}），已拒绝上传。`);
            continue;
          }
          const sha256 = await computeSha256Hex(bytes);
          await retryAsync(
            () => provider.uploadBlob(key, blob),
            maxBlobRetries,
            baseDelayMs,
          );
          computedShaMap.set(key, sha256);
          uploadedBlobs += 1;
          uploadedKeySet.add(key);
          remoteBlobSet?.add(key);
        } catch (err) {
          failedUploadKeys.add(key);
          emit(
            'warn',
            `上传图片 ${key} 失败（将在推送前尝试补传）：${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    } else {
      emit('info', `远端图片均为最新（跳过 ${skippedBlobs} 张），无需上传。`);
    }

    // 3) 二次拉取 -> 合并 -> 补传/补下 -> 带乐观并发守卫推送 manifest.json（412 冲突最多重试 maxConflictRetries 次）
    let finalSyncedAt = Date.now();
    let finalMergedQuestions: MistakeQuestion[] = mergeResult.merged;
    let finalPushedToRemote = 0;

    for (let conflictAttempt = 0; conflictAttempt <= maxConflictRetries; conflictAttempt += 1) {
      emit(
        'info',
        conflictAttempt === 0
          ? '正在复核远端最新清单以执行二次合并...'
          : `检测到并发冲突（412），正在执行第 ${conflictAttempt}/${maxConflictRetries} 次重试合并...`,
      );

      const latestRemoteMeta = await pullManifestWithMetaCompat(provider);
      const latestRemoteManifest = latestRemoteMeta?.manifest ?? null;
      const latestRemoteQuestions = sanitizeRemoteQuestions(latestRemoteManifest?.questions);
      const latestRemoteFolders = sanitizeRemoteFolders(latestRemoteManifest?.folders);
      const latestRemoteShaMap =
        latestRemoteManifest?.blobSha256 && typeof latestRemoteManifest.blobSha256 === 'object'
          ? latestRemoteManifest.blobSha256
          : {};
      const freshLocalQuestions = await localStore.getQuestions();
      const freshLocalFolders = await localStore.getFolders();
      const finalMerge = mergeQuestionLists(freshLocalQuestions, latestRemoteQuestions);
      const finalFolderMerge = mergeFolderLists(freshLocalFolders, latestRemoteFolders);
      finalMergedQuestions = finalMerge.merged;
      finalPushedToRemote = finalMerge.pushedToRemote;

      if (finalMerge.toUpdateLocal.length > 0 || finalFolderMerge.toUpdateLocal.length > 0) {
        const extraNeededKeys = Array.from(
          collectReferencedBlobKeys(finalMerge.toUpdateLocal),
        ).filter((key) => !localBlobKeySet.has(key));

        for (const key of extraNeededKeys) {
          emit('info', `补充下载二次合并新增图片：${key}`);
          try {
            const blob = await retryAsync(
              () => provider.downloadBlob(key),
              maxBlobRetries,
              baseDelayMs,
            );
            if (blob && blob.size > 0) {
              const check = await validateAndVerifyDownloadedBlob(key, blob, latestRemoteShaMap);
              if (!check.ok) {
                failedDownloadKeys.add(key);
                emit('warn', `补充下载图片 ${key} 校验失败（${check.reason}），已拒绝落盘。`);
              } else {
                await localStore.saveBlob(key, blob);
                localBlobKeySet.add(key);
                remoteBlobSet?.add(key);
                computedShaMap.set(key, check.sha256);
                missingRemoteBlobs.delete(key);
                failedDownloadKeys.delete(key);
                downloadedBlobs += 1;
              }
            } else {
              missingRemoteBlobs.add(key);
              emit('warn', `远端未找到图片 ${key}，已记录缺失。`);
            }
          } catch (err) {
            failedDownloadKeys.add(key);
            emit(
              'warn',
              `补充下载图片 ${key} 失败：${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }

        const { appliedQuestions, appliedFolders } = await localStore.applyUpdates(
          finalMerge.toUpdateLocal,
          finalFolderMerge.toUpdateLocal,
        );
        totalAddedFromRemote += finalMerge.addedFromRemote;
        totalUpdatedFromRemote += finalMerge.updatedFromRemote;
        emit(
          'info',
          `二次合并已向本地补充写入 ${appliedQuestions} 条题目与 ${appliedFolders} 个文件夹新变更。`,
        );
      }

      // 将首轮上传失败的图片键重新纳入待补传集合，确保不遗漏
      const finalReferencedKeys = Array.from(collectReferencedBlobKeys(finalMerge.merged));
      const latestRemoteManifestKeys = collectReferencedBlobKeys(latestRemoteQuestions);
      const extraKeysToUpload: string[] = [];

      for (const key of finalReferencedKeys) {
        if (uploadedKeySet.has(key)) {
          continue;
        }
        const wasFailedInRound1 = failedUploadKeys.has(key);
        if (!wasFailedInRound1) {
          if (!localBlobKeySet.has(key) || failedDownloadKeys.has(key) || missingRemoteBlobs.has(key)) {
            continue;
          }
          if (remoteBlobSet !== null) {
            if (remoteBlobSet.has(key)) continue;
          } else if (latestRemoteManifestKeys.has(key)) {
            continue;
          }
        }

        if (!referencedKeys.has(key) || wasFailedInRound1) {
          if (!wasFailedInRound1 && remoteBlobSet === null && extendedProvider.hasBlob) {
            const exists = await extendedProvider.hasBlob(key);
            if (exists) continue;
          }
          extraKeysToUpload.push(key);
        }
      }

      if (extraKeysToUpload.length > 0) {
        emit(
          'info',
          `检测到 ${extraKeysToUpload.length} 张待补传图片（含首轮失败重试与新增图片），推送清单前先补传...`,
        );
        for (let i = 0; i < extraKeysToUpload.length; i += 1) {
          const key = extraKeysToUpload[i];
          const blob = await localStore.getBlob(key);
          if (!blob || blob.size === 0) {
            failedUploadKeys.add(key);
            emit('warn', `本地未能读取待补传图片 ${key}，仍记录为失败。`);
            continue;
          }
          emit('info', `正在补传图片 (${i + 1}/${extraKeysToUpload.length})：${key}`);
          try {
            const bytes = new Uint8Array(await blob.arrayBuffer());
            const magicCheck = validateImageBlobBytes(bytes);
            if (!magicCheck.valid) {
              failedUploadKeys.add(key);
              emit('warn', `本地待补传图片 ${key} 格式校验失败（${magicCheck.reason ?? 'invalid_image_magic'}），已拒绝上传。`);
              continue;
            }
            const sha256 = await computeSha256Hex(bytes);
            await retryAsync(
              () => provider.uploadBlob(key, blob),
              maxBlobRetries,
              baseDelayMs,
            );
            computedShaMap.set(key, sha256);
            uploadedBlobs += 1;
            uploadedKeySet.add(key);
            failedUploadKeys.delete(key);
            remoteBlobSet?.add(key);
          } catch (err) {
            failedUploadKeys.add(key);
            emit(
              'warn',
              `补传图片 ${key} 失败：${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }
      }

      finalSyncedAt = nextUpdatedAt(latestRemoteManifest?.updatedAt);
      const shouldPushManifest =
        !latestRemoteManifest ||
        finalMerge.pushedToRemote > 0 ||
        finalFolderMerge.pushedToRemote > 0 ||
        (finalFolderMerge.merged.length > 0 && !Array.isArray(latestRemoteManifest.folders));

      if (!shouldPushManifest) {
        emit('info', '云端清单与本地完全一致，无需重复上传 manifest.json。');
        break;
      }

      // 若存在上传失败的图片，绝不向远端 manifest 推送引用这些失败图片的题目（回退为远端旧版本或剔除），避免产生悬空引用
      let safeQuestionsToPush = finalMerge.merged;
      let hasEffectiveManifestDelta = true;
      if (failedUploadKeys.size > 0) {
        const remoteById = new Map(latestRemoteQuestions.map((q) => [q.id, q]));
        const sanitized: MistakeQuestion[] = [];
        for (const q of finalMerge.merged) {
          if (q.deleted) {
            sanitized.push(q);
            continue;
          }
          const qBlobKeys = collectReferencedBlobKeys([q]);
          const refsFailedBlob = Array.from(qBlobKeys).some((k) => failedUploadKeys.has(k));
          if (refsFailedBlob) {
            const prevRemote = remoteById.get(q.id);
            if (prevRemote) {
              sanitized.push(prevRemote);
            }
            continue;
          }
          sanitized.push(q);
        }
        safeQuestionsToPush = sanitized;
        if (latestRemoteManifest) {
          const prevQHash = canonicalListFingerprint(latestRemoteQuestions);
          const nextQHash = canonicalListFingerprint(safeQuestionsToPush);
          const folderChanged =
            finalFolderMerge.pushedToRemote > 0 ||
            (finalFolderMerge.merged.length > 0 && !Array.isArray(latestRemoteManifest.folders));
          hasEffectiveManifestDelta = prevQHash !== nextQHash || folderChanged;
        } else {
          hasEffectiveManifestDelta =
            safeQuestionsToPush.length > 0 || finalFolderMerge.merged.length > 0;
        }
        if (!hasEffectiveManifestDelta) {
          emit(
            'warn',
            `存在 ${failedUploadKeys.size} 张图片上传失败，已跳过推送包含悬空引用的 manifest.json。`,
          );
          break;
        }
      }

      // 组装 blobSha256 映射（排除失败上传键，保留远端已有合法哈希与本次已核验哈希）
      const safeReferencedKeys = collectReferencedBlobKeys(safeQuestionsToPush);
      const nextBlobSha256 = Object.create(null) as Record<string, string>;
      for (const key of safeReferencedKeys) {
        if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
        if (failedUploadKeys.has(key)) continue;
        const remoteKnown = Object.prototype.hasOwnProperty.call(latestRemoteShaMap, key)
          ? latestRemoteShaMap[key]
          : undefined;
        const known = computedShaMap.get(key) ?? remoteKnown;
        if (typeof known === 'string' && REMOTE_SHA256_REGEX.test(known.trim().toLowerCase())) {
          nextBlobSha256[key] = known.trim().toLowerCase();
          continue;
        }
        if (localBlobKeySet.has(key)) {
          const localBlob = await localStore.getBlob(key);
          if (localBlob && localBlob.size > 0) {
            const bytes = new Uint8Array(await localBlob.arrayBuffer());
            const sha256 = await computeSha256Hex(bytes);
            computedShaMap.set(key, sha256);
            nextBlobSha256[key] = sha256;
          }
        }
      }

      const baseRevision =
        typeof latestRemoteManifest?.revision === 'number' &&
        Number.isFinite(latestRemoteManifest.revision)
          ? Math.max(0, Math.floor(latestRemoteManifest.revision))
          : 0;
      // 同步载荷严格仅含业务数据，绝不包含 API Key、WebDAV 密码或 Supabase 凭据
      const nextManifest: SyncManifest = {
        version: 1,
        updatedAt: finalSyncedAt,
        revision: baseRevision + 1,
        questions: safeQuestionsToPush,
        folders: finalFolderMerge.merged,
        ...(Object.keys(nextBlobSha256).length > 0 ? { blobSha256: nextBlobSha256 } : {}),
      };

      emit('info', `正在推送最新 manifest.json（revision=${nextManifest.revision}）至云端...`);
      try {
        await provider.pushManifest(nextManifest, {
          createOnly: !latestRemoteManifest,
          expectedEtag: latestRemoteMeta?.etag ?? null,
          expectedRevision: latestRemoteManifest ? baseRevision : null,
          expectedManifestHash: latestRemoteMeta?.etag ?? null,
        });
        break;
      } catch (err) {
        if (isSyncConflictError(err)) {
          if (conflictAttempt >= maxConflictRetries) {
            emit('error', `远端清单持续发生并发冲突，已重试 ${maxConflictRetries} 次仍失败。`);
            throw err;
          }
          const delay = baseDelayMs * 2 ** conflictAttempt;
          await sleep(delay);
          continue;
        }
        throw err;
      }
    }

    const finalMissingRemoteBlobs = Array.from(missingRemoteBlobs);
    const finalFailedUploadBlobs = Array.from(failedUploadKeys);
    const finalFailedDownloadBlobs = Array.from(failedDownloadKeys);
    const hasMissingOrFailed =
      finalFailedUploadBlobs.length > 0 ||
      finalFailedDownloadBlobs.length > 0 ||
      finalMissingRemoteBlobs.length > 0;
    const status: SyncFinalStatus = hasMissingOrFailed ? 'partial' : 'success';

    const activeQuestions = finalMergedQuestions.filter((q) => !q.deleted).length;
    if (status === 'partial') {
      emit(
        'warn',
        `部分同步完成（存在缺失/失败图片）：上传失败 ${finalFailedUploadBlobs.length} 张，下载失败 ${finalFailedDownloadBlobs.length} 张，远端缺失 ${finalMissingRemoteBlobs.length} 张。请稍后重新同步补传。`,
      );
    } else {
      emit(
        'success',
        `同步完成！当前有效题目 ${activeQuestions} 题（下载图片 ${downloadedBlobs} 张，上传图片 ${uploadedBlobs} 张）。`,
      );
    }

    return {
      status,
      syncedAt: finalSyncedAt,
      totalQuestions: finalMergedQuestions.length,
      activeQuestions,
      addedFromRemote: totalAddedFromRemote,
      updatedFromRemote: totalUpdatedFromRemote,
      pushedToRemote: finalPushedToRemote,
      downloadedBlobs,
      uploadedBlobs,
      skippedBlobs,
      missingRemoteBlobs: finalMissingRemoteBlobs,
      failedUploadBlobs: finalFailedUploadBlobs,
      failedDownloadBlobs: finalFailedDownloadBlobs,
    };
  };

  return withSyncOperationLock(() =>
    localStore.withGcSuspended ? localStore.withGcSuspended(execute) : execute(),
  );
}

/**
 * 执行增量双向同步引擎（带模块级单飞锁防止并发重入）
 */
async function runIncrementalSync(
  provider: SyncProvider,
  onProgress?: SyncProgressCallback,
): Promise<SyncResult> {
  if (activeSyncPromise) {
    throw new Error('同步正在进行中，请等待当前任务完成后再试');
  }

  const task = runIncrementalSyncWithStore(
    provider,
    createDexieLocalSyncStore(),
    onProgress,
  );
  activeSyncPromise = task;
  try {
    return await task;
  } finally {
    activeSyncPromise = null;
  }
}

/**
 * 基于当前 SyncConfig 执行完整同步，并在完整成功后自动更新 lastSyncAt
 */
export async function runSyncWithConfig(
  config: SyncConfig,
  onProgress?: SyncProgressCallback,
): Promise<SyncResult> {
  const provider = createSyncProvider(config);
  if (!provider) {
    throw new Error('当前为「仅本地」模式或同步配置不完整，请先完成云端同步配置');
  }

  const startedAt = performance.now();
  try {
    const result = await runIncrementalSync(provider, onProgress);
    if (result.status === 'success') {
      await updateSyncLastSyncAt(result.syncedAt);
    }
    const durationMs = Math.round(performance.now() - startedAt);
    appLogger.info(
      'sync',
      result.status === 'success'
        ? `云同步完成 (${(durationMs / 1000).toFixed(1)}s)`
        : `云同步部分完成 (${(durationMs / 1000).toFixed(1)}s)`,
      {
        status: result.status,
        provider: provider.id,
        durationMs,
        activeQuestions: result.activeQuestions,
        addedFromRemote: result.addedFromRemote,
        updatedFromRemote: result.updatedFromRemote,
        pushedToRemote: result.pushedToRemote,
        downloadedBlobs: result.downloadedBlobs,
        uploadedBlobs: result.uploadedBlobs,
        missingRemoteBlobs: result.missingRemoteBlobs.length,
        failedUploadBlobs: result.failedUploadBlobs.length,
        failedDownloadBlobs: result.failedDownloadBlobs.length,
      },
      { alwaysRecord: true },
    );
    return result;
  } catch (err) {
    const durationMs = Math.round(performance.now() - startedAt);
    appLogger.error('sync', '云同步失败', {
      provider: provider.id,
      durationMs,
      error: err instanceof Error ? err.message : String(err),
    });
    throw err;
  }
}
