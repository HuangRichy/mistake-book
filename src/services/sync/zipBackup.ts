import { Capacitor } from '@capacitor/core';
import { Directory, Filesystem } from '@capacitor/filesystem';
import { Share } from '@capacitor/share';
import JSZip from 'jszip';
import { db, getBlob, saveBlob, withBlobGcSuspended } from '../../db';
import type {
  CleanMode,
  FigureItem,
  FolderItem,
  MistakeQuestion,
  SyncManifest,
} from '../../types/schema';
import { appLogger, cleanupExpiredCacheFiles } from '../../utils/appLogger';
import {
  harmonyShareCacheFile,
  harmonyWriteCacheFileChunk,
  isNativeHarmonyPlatform,
} from '../../utils/harmonyBridge';
import { isValidBlobKey } from '../../utils/id';
import { isPlausibleSingleMoleculeSmiles } from '../../utils/smilesRenderer';
import {
  collectReferencedBlobKeys,
  mergeFolderLists,
  mergeQuestionLists,
  validateImageBlobBytes,
} from './syncEngine';
import { withSyncOperationLock } from './syncMutex';

export const MAX_ZIP_ENTRIES = 5000;
export const MAX_ZIP_ARCHIVE_BYTES = 256 * 1024 * 1024;
export const MAX_MANIFEST_BYTES = 20 * 1024 * 1024;
export const MAX_SINGLE_BLOB_BYTES = 25 * 1024 * 1024;
export const MAX_TOTAL_UNCOMPRESSED_BYTES = 512 * 1024 * 1024;

export class ZipMissingBlobsAbortError extends Error {
  readonly missingKeys: string[];
  constructor(missingKeys: string[]) {
    super(`恢复事务检测到 ${missingKeys.length} 张图片缺失，已原子回滚`);
    this.name = 'ZipMissingBlobsAbortError';
    this.missingKeys = missingKeys;
  }
}

function getZipInputByteLength(zipInput: File | Blob | ArrayBuffer | Uint8Array): number {
  if (typeof Blob !== 'undefined' && zipInput instanceof Blob) {
    return zipInput.size;
  }
  if (ArrayBuffer.isView(zipInput)) {
    return zipInput.byteLength;
  }
  if (zipInput instanceof ArrayBuffer) {
    return zipInput.byteLength;
  }
  return 0;
}

async function hasValidZipMagicHeader(
  zipInput: File | Blob | ArrayBuffer | Uint8Array,
): Promise<boolean> {
  let header: Uint8Array;
  if (typeof Blob !== 'undefined' && zipInput instanceof Blob) {
    if (zipInput.size < 4) return false;
    const buf = await zipInput.slice(0, 4).arrayBuffer();
    header = new Uint8Array(buf);
  } else if (ArrayBuffer.isView(zipInput)) {
    if (zipInput.byteLength < 4) return false;
    header = new Uint8Array(zipInput.buffer, zipInput.byteOffset, 4);
  } else if (zipInput instanceof ArrayBuffer) {
    if (zipInput.byteLength < 4) return false;
    header = new Uint8Array(zipInput, 0, 4);
  } else {
    return false;
  }

  if (header.byteLength < 4) return false;
  if (header[0] !== 0x50 || header[1] !== 0x4b) return false;
  return header[2] === 0x03 && header[3] === 0x04;
}

function formatZipLimitLabel(bytes: number): string {
  if (bytes >= 1024 * 1024 && bytes % (1024 * 1024) === 0) {
    return `${bytes / (1024 * 1024)} MB`;
  }
  return `${bytes} B`;
}

function getZipEntryUncompressedSizeHint(entry: JSZip.JSZipObject): number | null {
  const raw = entry as unknown as { _data?: { uncompressedSize?: unknown } };
  const hint = raw?._data?.uncompressedSize;
  return typeof hint === 'number' && Number.isFinite(hint) && hint >= 0 ? hint : null;
}

/**
 * 通过 JSZip internalStream 流式解压单个条目，实时统计单文件与累计解压字节数；
 * 一旦超出阈值立即 pause() 并拒绝，防止伪造 header 的压缩炸弹一次性耗尽内存。
 */
export async function readZipEntryBounded(
  entry: JSZip.JSZipObject,
  maxSingleBytes: number,
  totalTracker: { bytes: number },
  maxTotalBytes: number,
  label: string,
): Promise<Uint8Array> {
  return new Promise<Uint8Array>((resolve, reject) => {
    const streamEntry = entry as unknown as {
      internalStream(type: 'uint8array'): JSZip.JSZipStreamHelper<Uint8Array>;
    };
    const stream = streamEntry.internalStream('uint8array');
    const chunks: Uint8Array[] = [];
    let entryBytes = 0;
    let settled = false;

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      chunks.length = 0;
      try {
        stream.pause();
      } catch {
        // 忽略已结束或已中止流的暂停异常
      }
      reject(err);
    };

    stream
      .on('data', (chunk: Uint8Array) => {
        if (settled) return;
        const size = chunk.byteLength;
        entryBytes += size;
        totalTracker.bytes += size;
        if (entryBytes > maxSingleBytes) {
          const limitLabel = formatZipLimitLabel(maxSingleBytes);
          fail(
            new Error(
              label === 'manifest.json'
                ? `备份包 manifest.json 超过大小上限（${limitLabel}），已拒绝导入`
                : `备份包图片 ${label} 解压体积超过单文件上限（${limitLabel}），已拒绝导入`,
            ),
          );
          return;
        }
        if (totalTracker.bytes > maxTotalBytes) {
          fail(
            new Error(
              `备份包累计解压体积超过安全上限（${formatZipLimitLabel(maxTotalBytes)}），已拒绝导入`,
            ),
          );
          return;
        }
        chunks.push(chunk);
      })
      .on('error', (err: Error) => {
        fail(err instanceof Error ? err : new Error(String(err)));
      })
      .on('end', () => {
        if (settled) return;
        settled = true;
        if (chunks.length === 0) {
          resolve(new Uint8Array(0));
          return;
        }
        if (chunks.length === 1) {
          resolve(chunks[0]);
          return;
        }
        const merged = new Uint8Array(entryBytes);
        let offset = 0;
        for (const chunk of chunks) {
          merged.set(chunk, offset);
          offset += chunk.byteLength;
        }
        chunks.length = 0;
        resolve(merged);
      })
      .resume();
  });
}

const BACKUP_CACHE_PREFIX = 'mistake-book-backup-';

/**
 * 清理原生缓存目录中超过 24 小时的旧 ZIP 备份临时文件
 */
export function cleanupExpiredBackupCacheFiles(): Promise<void> {
  return cleanupExpiredCacheFiles(BACKUP_CACHE_PREFIX);
}

export interface ExportBackupResult {
  fileName: string;
  sizeBytes: number;
  totalQuestions: number;
  activeQuestions: number;
  blobCount: number;
  missingLocalBlobs: string[];
}

export interface ZipBackupMissingBlobIssue {
  questionId: string;
  questionIndex: number;
  missingKeys: string[];
  zeroByteKeys: string[];
}

export interface ZipBackupPreflightReport {
  totalInBackup: number;
  affectedQuestions: ZipBackupMissingBlobIssue[];
  missingBlobKeys: string[];
  zeroByteBlobKeys: string[];
  totalMissingBlobCount: number;
  hasMissingBlobs: boolean;
}

export interface ImportBackupOptions {
  allowPartialMissingBlobs?: boolean;
  onProgress?: (message: string) => void;
}

export interface ImportBackupResult {
  status: 'completed' | 'needs_confirmation';
  preflight?: ZipBackupPreflightReport;
  totalInBackup: number;
  addedQuestions: number;
  updatedQuestions: number;
  skippedQuestions: number;
  importedBlobs: number;
  skippedBlobs: number;
  missingReferencedBlobs: string[];
}

export interface ZipBackupLocalStore {
  getQuestions(): Promise<MistakeQuestion[]>;
  getFolders(): Promise<FolderItem[]>;
  getBlob(key: string): Promise<Blob | undefined>;
  runRestoreTransaction<T>(
    fn: (tx: {
      getQuestions(): Promise<MistakeQuestion[]>;
      getFolders(): Promise<FolderItem[]>;
      getBlob(key: string): Promise<Blob | undefined>;
      saveBlob(key: string, blob: Blob): Promise<void>;
      putFolders(folders: FolderItem[]): Promise<void>;
      putQuestions(questions: MistakeQuestion[]): Promise<void>;
    }) => Promise<T>,
  ): Promise<T>;
  withGcSuspended?<T>(fn: () => Promise<T>): Promise<T>;
}

const VALID_CLEAN_MODES = new Set<CleanMode>(['original', 'remove_red_blue', 'bw_enhance']);
const MAX_SMILES_LENGTH = 512;

/**
 * 校验 BBox 是否为合法的 4 元有限数字数组
 */
function isValidBBox(value: unknown): value is [number, number, number, number] {
  return (
    Array.isArray(value) &&
    value.length === 4 &&
    value.every((n) => typeof n === 'number' && Number.isFinite(n))
  );
}

/**
 * 校验单条插图记录的必填字段、SMILES 单分子合法性与 blobKey 安全性
 */
function isValidFigureItem(raw: unknown): raw is FigureItem {
  if (!raw || typeof raw !== 'object') return false;
  const fig = raw as Record<string, unknown>;
  if (typeof fig.id !== 'string' || !fig.id.trim()) return false;
  if (!isValidBBox(fig.bbox)) return false;
  if (typeof fig.cleanMode !== 'string' || !VALID_CLEAN_MODES.has(fig.cleanMode as CleanMode)) {
    return false;
  }
  if (!isValidBlobKey(fig.blobKey)) return false;
  if (fig.smiles !== undefined) {
    if (
      typeof fig.smiles !== 'string' ||
      fig.smiles.length > MAX_SMILES_LENGTH ||
      !isPlausibleSingleMoleculeSmiles(fig.smiles)
    ) {
      return false;
    }
  }
  if (
    fig.renderMode !== undefined &&
    fig.renderMode !== 'image' &&
    fig.renderMode !== 'vector'
  ) {
    return false;
  }
  return true;
}

/**
 * 导入前严格校验来源文件夹记录结构
 */
function validateBackupFolder(raw: unknown, index: number): FolderItem {
  if (!raw || typeof raw !== 'object') {
    throw new Error(`备份包第 ${index + 1} 条文件夹数据不是有效对象`);
  }
  const f = raw as Record<string, unknown>;
  if (typeof f.id !== 'string' || !f.id.trim()) {
    throw new Error(`备份包第 ${index + 1} 条文件夹缺少合法的 id`);
  }
  if (typeof f.name !== 'string' || !f.name.trim()) {
    throw new Error(`备份包文件夹 ${f.id} 缺少有效的名称`);
  }
  if (f.color !== undefined && f.color !== null && typeof f.color !== 'string') {
    throw new Error(`备份包文件夹 ${f.id} 的 color 字段无效`);
  }
  if (typeof f.createdAt !== 'number' || !Number.isFinite(f.createdAt)) {
    throw new Error(`备份包文件夹 ${f.id} 的 createdAt 时间戳无效`);
  }
  if (typeof f.updatedAt !== 'number' || !Number.isFinite(f.updatedAt)) {
    throw new Error(`备份包文件夹 ${f.id} 的 updatedAt 时间戳无效`);
  }
  if (f.deleted !== undefined && typeof f.deleted !== 'boolean') {
    throw new Error(`备份包文件夹 ${f.id} 的 deleted 字段无效`);
  }

  return {
    id: f.id.trim(),
    name: f.name.trim(),
    ...(typeof f.color === 'string' && f.color.trim() ? { color: f.color.trim() } : {}),
    createdAt: f.createdAt,
    updatedAt: f.updatedAt,
    ...(f.deleted ? { deleted: true } : {}),
  };
}

const MAX_QUESTION_ID_LENGTH = 128;
const MAX_SUBJECT_LENGTH = 64;
const MAX_TAGS_COUNT = 50;
const MAX_TAG_LENGTH = 64;
const MAX_MARKDOWN_CONTENT_LENGTH = 200_000;
const MAX_USER_NOTE_LENGTH = 50_000;
const MAX_AI_ANALYSIS_LENGTH = 100_000;

/**
 * 导入前严格校验题目必填字段与所有引用的 blobKey，防止畸形数据写库或残留孤儿图片
 */
export function validateBackupQuestion(raw: unknown, index: number): MistakeQuestion {
  if (!raw || typeof raw !== 'object') {
    throw new Error(`备份包第 ${index + 1} 条题目数据不是有效对象`);
  }
  const q = raw as Record<string, unknown>;

  if (typeof q.id !== 'string' || !q.id.trim()) {
    throw new Error(`备份包第 ${index + 1} 条题目缺少合法的 id`);
  }
  if (q.id.trim().length > MAX_QUESTION_ID_LENGTH) {
    throw new Error(`备份包第 ${index + 1} 条题目 id 超过长度上限（${MAX_QUESTION_ID_LENGTH}）`);
  }
  if (typeof q.sourceBlobKey !== 'string') {
    throw new Error(`备份包题目 ${q.id} 缺少 sourceBlobKey 字段`);
  }
  if (q.sourceBlobKey.trim() && !isValidBlobKey(q.sourceBlobKey.trim())) {
    throw new Error(`备份包题目 ${q.id} 包含非法原图键名：${q.sourceBlobKey}`);
  }
  if (q.renderMode !== 'hybrid' && q.renderMode !== 'crop_only') {
    throw new Error(`备份包题目 ${q.id} 的 renderMode 无效`);
  }
  if (!isValidBBox(q.questionBBox)) {
    throw new Error(`备份包题目 ${q.id} 的 questionBBox 格式无效`);
  }
  if (
    q.croppedQuestionBlobKey !== undefined &&
    q.croppedQuestionBlobKey !== null &&
    (typeof q.croppedQuestionBlobKey !== 'string' ||
      (q.croppedQuestionBlobKey.trim() !== '' &&
        !isValidBlobKey(q.croppedQuestionBlobKey.trim())))
  ) {
    throw new Error(`备份包题目 ${q.id} 包含非法裁剪图键名`);
  }
  if (
    q.cropCleanMode !== undefined &&
    (typeof q.cropCleanMode !== 'string' ||
      !VALID_CLEAN_MODES.has(q.cropCleanMode as CleanMode))
  ) {
    throw new Error(`备份包题目 ${q.id} 的 cropCleanMode 无效`);
  }
  if (typeof q.markdownContent !== 'string') {
    throw new Error(`备份包题目 ${q.id} 缺少 markdownContent 文本字段`);
  }
  if (q.markdownContent.length > MAX_MARKDOWN_CONTENT_LENGTH) {
    throw new Error(`备份包题目 ${q.id} 的 markdownContent 超过长度上限（${MAX_MARKDOWN_CONTENT_LENGTH}）`);
  }
  if (!Array.isArray(q.figures) || !q.figures.every(isValidFigureItem)) {
    throw new Error(`备份包题目 ${q.id} 的 figures 列表存在无效字段或非法图片键名`);
  }
  if (typeof q.subject !== 'string') {
    throw new Error(`备份包题目 ${q.id} 缺少 subject 字段`);
  }
  if (q.subject.length > MAX_SUBJECT_LENGTH) {
    throw new Error(`备份包题目 ${q.id} 的 subject 超过长度上限（${MAX_SUBJECT_LENGTH}）`);
  }
  if (q.folderId !== undefined && q.folderId !== null && typeof q.folderId !== 'string') {
    throw new Error(`备份包题目 ${q.id} 的 folderId 字段无效`);
  }
  if (q.deleted !== undefined && typeof q.deleted !== 'boolean') {
    throw new Error(`备份包题目 ${q.id} 的 deleted 字段无效`);
  }
  if (q.userNote !== undefined && q.userNote !== null && typeof q.userNote !== 'string') {
    throw new Error(`备份包题目 ${q.id} 的 userNote 字段无效`);
  }
  if (typeof q.userNote === 'string' && q.userNote.length > MAX_USER_NOTE_LENGTH) {
    throw new Error(`备份包题目 ${q.id} 的 userNote 超过长度上限（${MAX_USER_NOTE_LENGTH}）`);
  }
  if (q.aiAnalysis !== undefined && q.aiAnalysis !== null && typeof q.aiAnalysis !== 'string') {
    throw new Error(`备份包题目 ${q.id} 的 aiAnalysis 字段无效`);
  }
  if (typeof q.aiAnalysis === 'string' && q.aiAnalysis.length > MAX_AI_ANALYSIS_LENGTH) {
    throw new Error(`备份包题目 ${q.id} 的 aiAnalysis 超过长度上限（${MAX_AI_ANALYSIS_LENGTH}）`);
  }
  if (!Array.isArray(q.tags) || !q.tags.every((t) => typeof t === 'string')) {
    throw new Error(`备份包题目 ${q.id} 的 tags 字段格式无效`);
  }
  if (q.tags.length > MAX_TAGS_COUNT) {
    throw new Error(`备份包题目 ${q.id} 的 tags 数量超过上限（${MAX_TAGS_COUNT}）`);
  }
  if (q.tags.some((tag) => tag.length > MAX_TAG_LENGTH)) {
    throw new Error(`备份包题目 ${q.id} 存在超过长度上限（${MAX_TAG_LENGTH}）的标签`);
  }
  if (typeof q.answerSpaceMm !== 'number' || !Number.isFinite(q.answerSpaceMm)) {
    throw new Error(`备份包题目 ${q.id} 的 answerSpaceMm 无效`);
  }
  const clampedAnswerSpaceMm = Math.max(0, Math.min(300, Math.round(q.answerSpaceMm)));
  if (typeof q.createdAt !== 'number' || !Number.isFinite(q.createdAt)) {
    throw new Error(`备份包题目 ${q.id} 的 createdAt 时间戳无效`);
  }
  if (typeof q.updatedAt !== 'number' || !Number.isFinite(q.updatedAt)) {
    throw new Error(`备份包题目 ${q.id} 的 updatedAt 时间戳无效`);
  }

  const whitelistedFigures: FigureItem[] = q.figures.map((rawFig) => {
    const f = rawFig as unknown as Record<string, unknown>;
    const fig: FigureItem = {
      id: (f.id as string).trim(),
      bbox: [...(f.bbox as [number, number, number, number])],
      cleanMode: f.cleanMode as CleanMode,
      blobKey: (f.blobKey as string).trim(),
    };
    if (typeof f.smiles === 'string' && f.smiles.trim()) {
      fig.smiles = f.smiles.trim();
    }
    if (f.renderMode === 'image' || f.renderMode === 'vector') {
      fig.renderMode = f.renderMode;
    }
    return fig;
  });

  const normalized: MistakeQuestion = {
    id: q.id.trim(),
    sourceBlobKey: (q.sourceBlobKey as string).trim(),
    renderMode: q.renderMode as MistakeQuestion['renderMode'],
    questionBBox: [...(q.questionBBox as [number, number, number, number])],
    markdownContent: q.markdownContent,
    figures: whitelistedFigures,
    subject: q.subject,
    tags: [...(q.tags as string[])],
    answerSpaceMm: clampedAnswerSpaceMm,
    createdAt: q.createdAt,
    updatedAt: q.updatedAt,
  };

  if (typeof q.croppedQuestionBlobKey === 'string' && q.croppedQuestionBlobKey.trim()) {
    normalized.croppedQuestionBlobKey = q.croppedQuestionBlobKey.trim();
  }
  if (typeof q.cropCleanMode === 'string') {
    normalized.cropCleanMode = q.cropCleanMode as CleanMode;
  }

  if (typeof q.folderId === 'string' && q.folderId.trim()) {
    normalized.folderId = q.folderId.trim();
  }

  if (typeof q.userNote === 'string' && q.userNote.trim()) {
    normalized.userNote = q.userNote;
  }

  if (typeof q.aiAnalysis === 'string' && q.aiAnalysis.trim()) {
    normalized.aiAnalysis = q.aiAnalysis;
  }

  if (q.deleted === true) {
    normalized.deleted = true;
  }

  return normalized;
}

// 原生端分片写入 Base64 的单块原始字节数：均严格取 3 的整数倍避免中间分片产生 `=` 填充符（Capacitor 取 3MB，鸿蒙 ArkWeb IPC 取 576KB 避免主线程卡顿与 OOM）
const NATIVE_ZIP_CHUNK_BYTES = 3 * 1024 * 1024;
const HARMONY_ZIP_CHUNK_BYTES = 576 * 1024;

/**
 * 将 Uint8Array 安全分块编码为纯 Base64（避免超长 apply 参数栈溢出）
 */
function uint8ArrayToBase64(bytes: Uint8Array): string {
  const subChunkSize = 8192;
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += subChunkSize) {
    const slice = bytes.subarray(i, Math.min(i + subChunkSize, bytes.length));
    let binary = '';
    for (let j = 0; j < slice.length; j += 1) {
      binary += String.fromCharCode(slice[j]);
    }
    parts.push(binary);
  }
  return btoa(parts.join(''));
}

/**
 * 生成带时间戳的备份文件名
 */
function buildBackupFileName(now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const y = now.getFullYear();
  const m = pad(now.getMonth() + 1);
  const d = pad(now.getDate());
  const hh = pad(now.getHours());
  const mm = pad(now.getMinutes());
  const ss = pad(now.getSeconds());
  return `mistake-book-backup-${y}${m}${d}-${hh}${mm}${ss}.zip`;
}

/**
 * 结合文件魔数与扩展名推断二进制图片的 MIME 类型
 */
function detectBlobMimeType(key: string, bytes: Uint8Array): string {
  if (bytes.length >= 4) {
    // PNG: 89 50 4E 47
    if (
      bytes[0] === 0x89 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x4e &&
      bytes[3] === 0x47
    ) {
      return 'image/png';
    }
    // JPEG: FF D8 FF
    if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
      return 'image/jpeg';
    }
    // WebP: RIFF....WEBP
    if (
      bytes.length >= 12 &&
      bytes[0] === 0x52 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x46 &&
      bytes[3] === 0x46 &&
      bytes[8] === 0x57 &&
      bytes[9] === 0x45 &&
      bytes[10] === 0x42 &&
      bytes[11] === 0x50
    ) {
      return 'image/webp';
    }
    // GIF: 47 49 46 38
    if (
      bytes[0] === 0x47 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x46 &&
      bytes[3] === 0x38
    ) {
      return 'image/gif';
    }
  }

  const lower = key.toLowerCase();
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.gif')) return 'image/gif';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  return 'application/octet-stream';
}

/**
 * Web 端回退下载方案：通过隐藏 <a download> 触发浏览器保存
 */
function triggerWebBlobDownload(blob: Blob, fileName: string): void {
  const objectUrl = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = objectUrl;
  anchor.download = fileName;
  anchor.rel = 'noopener';
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);

  // 延迟释放对象 URL，防止浏览器尚未完成下载流读取
  window.setTimeout(() => {
    URL.revokeObjectURL(objectUrl);
  }, 60_000);
}

export interface BuiltBackupZipArchive {
  zipBytes: Uint8Array;
  sizeBytes: number;
  fileName: string;
  totalQuestions: number;
  activeQuestions: number;
  blobCount: number;
  missingLocalBlobs: string[];
}

/**
 * 构建不含任何密钥/凭据的错题备份 ZIP 字节包（受互斥锁与 GC 挂起保护，供手动导出与 iOS 自动备份复用）
 */
export async function buildBackupZipArchive(
  onProgress?: (message: string) => void,
): Promise<BuiltBackupZipArchive> {
  return withSyncOperationLock(() =>
    withBlobGcSuspended(async () => {
      onProgress?.('正在读取本地错题与文件夹数据...');
      const [questions, folders] = await Promise.all([
        db.questions.toArray(),
        db.folders.toArray(),
      ]);
      // 明确仅导出题目、文件夹与对应图片，绝不导出 API Key / WebDAV 密码 / Supabase 密钥
      const manifest: SyncManifest = {
        version: 1,
        updatedAt: Date.now(),
        questions,
        folders,
      };

      const zip = new JSZip();
      zip.file('manifest.json', JSON.stringify(manifest, null, 2), {
        compression: 'DEFLATE',
      });

      const referencedKeys = Array.from(collectReferencedBlobKeys(questions));
      const blobsFolder = zip.folder('blobs');
      const missingLocalBlobs: string[] = [];
      let blobCount = 0;

      onProgress?.(`正在打包 ${referencedKeys.length} 份图片资源...`);
      for (let i = 0; i < referencedKeys.length; i += 1) {
        const key = referencedKeys[i];
        if (!isValidBlobKey(key)) {
          continue;
        }
        const blob = await getBlob(key);
        if (!blob) {
          missingLocalBlobs.push(key);
          continue;
        }
        // 图片本身已压缩，STORE 模式可大幅加速打包并降低移动端内存峰值
        blobsFolder?.file(key, blob, { compression: 'STORE' });
        blobCount += 1;
      }

      const zipBytes = await zip.generateAsync({ type: 'uint8array' });
      const activeQuestions = questions.filter((q) => !q.deleted).length;
      return {
        zipBytes,
        sizeBytes: zipBytes.byteLength,
        fileName: buildBackupFileName(),
        totalQuestions: questions.length,
        activeQuestions,
        blobCount,
        missingLocalBlobs,
      };
    }),
  );
}

/**
 * 导出离线/iCloud 兜底备份包（.zip）
 * - 原生端（iOS / Android）：写入 Directory.Cache 后调起原生 Share 面板「存储到“文件”」
 * - Web 端：回退为标准浏览器文件下载
 */
export async function exportBackupZip(
  onProgress?: (message: string) => void,
): Promise<ExportBackupResult> {
  return withSyncOperationLock(() =>
    withBlobGcSuspended(async () => {
      onProgress?.('正在读取本地错题与文件夹数据...');
      const [questions, folders] = await Promise.all([
        db.questions.toArray(),
        db.folders.toArray(),
      ]);
      // 明确仅导出题目、文件夹与对应图片，绝不导出 API Key / WebDAV 密码 / Supabase 密钥
      const manifest: SyncManifest = {
        version: 1,
        updatedAt: Date.now(),
        questions,
        folders,
      };

      const zip = new JSZip();
      zip.file('manifest.json', JSON.stringify(manifest, null, 2), {
        compression: 'DEFLATE',
      });

      const referencedKeys = Array.from(collectReferencedBlobKeys(questions));
      const blobsFolder = zip.folder('blobs');
      const missingLocalBlobs: string[] = [];
      let blobCount = 0;

      onProgress?.(`正在打包 ${referencedKeys.length} 份图片资源...`);
      for (let i = 0; i < referencedKeys.length; i += 1) {
        const key = referencedKeys[i];
        if (!isValidBlobKey(key)) {
          continue;
        }
        const blob = await getBlob(key);
        if (!blob) {
          missingLocalBlobs.push(key);
          continue;
        }
        // 图片本身已压缩，STORE 模式可大幅加速打包并降低移动端内存峰值
        blobsFolder?.file(key, blob, { compression: 'STORE' });
        blobCount += 1;
      }

      const fileName = buildBackupFileName();
      let sizeBytes = 0;

      if (isNativeHarmonyPlatform()) {
        await cleanupExpiredBackupCacheFiles();
        onProgress?.('正在生成 ZIP 并写入鸿蒙临时缓存...');
        const zipBytes = await zip.generateAsync({ type: 'uint8array' });
        sizeBytes = zipBytes.byteLength;

        if (zipBytes.byteLength === 0) {
          await harmonyWriteCacheFileChunk(fileName, '', false);
        } else {
          for (let offset = 0; offset < zipBytes.byteLength; offset += HARMONY_ZIP_CHUNK_BYTES) {
            const chunk = zipBytes.subarray(
              offset,
              Math.min(offset + HARMONY_ZIP_CHUNK_BYTES, zipBytes.byteLength),
            );
            const base64Chunk = uint8ArrayToBase64(chunk);
            await harmonyWriteCacheFileChunk(fileName, base64Chunk, offset > 0);
          }
        }

        onProgress?.('正在调起鸿蒙系统分享面板...');
        await harmonyShareCacheFile(fileName, 'application/zip', fileName);
      } else if (Capacitor.isNativePlatform()) {
        await cleanupExpiredBackupCacheFiles();
        onProgress?.('正在生成 ZIP 并写入临时缓存...');
        const zipBytes = await zip.generateAsync({ type: 'uint8array' });
        sizeBytes = zipBytes.byteLength;

        try {
          let fileUri = '';
          if (zipBytes.byteLength === 0) {
            const written = await Filesystem.writeFile({
              path: fileName,
              data: '',
              directory: Directory.Cache,
            });
            fileUri = written.uri;
          } else {
            for (let offset = 0; offset < zipBytes.byteLength; offset += NATIVE_ZIP_CHUNK_BYTES) {
              const chunk = zipBytes.subarray(
                offset,
                Math.min(offset + NATIVE_ZIP_CHUNK_BYTES, zipBytes.byteLength),
              );
              const base64Chunk = uint8ArrayToBase64(chunk);
              if (offset === 0) {
                const written = await Filesystem.writeFile({
                  path: fileName,
                  data: base64Chunk,
                  directory: Directory.Cache,
                });
                fileUri = written.uri;
              } else {
                await Filesystem.appendFile({
                  path: fileName,
                  data: base64Chunk,
                  directory: Directory.Cache,
                });
              }
            }
          }

          onProgress?.('正在调起系统分享面板...');
          await Share.share({
            title: fileName,
            files: [fileUri],
            dialogTitle: '存储错题本备份包',
          });
        } finally {
          // iOS 分享结束后立即删除缓存；Android 由下次导出/应用启动清理超 24 小时旧缓存，避免目标 App 慢读时读空
          if (Capacitor.getPlatform() !== 'android') {
            await Filesystem.deleteFile({
              path: fileName,
              directory: Directory.Cache,
            }).catch(() => undefined);
          }
        }
      } else {
        onProgress?.('正在生成 ZIP 压缩包...');
        const zipBlob = await zip.generateAsync({
          type: 'blob',
          mimeType: 'application/zip',
        });
        sizeBytes = zipBlob.size;
        triggerWebBlobDownload(zipBlob, fileName);
      }

      const activeQuestions = questions.filter((q) => !q.deleted).length;
      onProgress?.(`导出完成：${fileName}`);
      appLogger.info(
        'sync',
        `ZIP 备份导出完成 (${fileName})`,
        {
          activeQuestions,
          totalQuestions: questions.length,
          blobCount,
          sizeKb: Math.round(sizeBytes / 1024),
          missingLocalBlobs: missingLocalBlobs.length,
        },
        { alwaysRecord: true },
      );

      return {
        fileName,
        sizeBytes,
        totalQuestions: questions.length,
        activeQuestions,
        blobCount,
        missingLocalBlobs,
      };
    }),
  );
}

export function createDexieZipBackupStore(): ZipBackupLocalStore {
  return {
    getQuestions: () => db.questions.toArray(),
    getFolders: () => db.folders.toArray(),
    getBlob: (key) => getBlob(key),
    runRestoreTransaction: (fn) =>
      db.transaction('rw', [db.questions, db.folders, db.blobs], async () =>
        fn({
          getQuestions: () => db.questions.toArray(),
          getFolders: () => db.folders.toArray(),
          getBlob: (key) => getBlob(key),
          saveBlob: (key, blob) => saveBlob(key, blob),
          putFolders: async (folders) => {
            if (folders.length > 0) {
              await db.folders.bulkPut(folders);
            }
          },
          putQuestions: async (questions) => {
            if (questions.length > 0) {
              await db.questions.bulkPut(questions);
            }
          },
        }),
      ),
    withGcSuspended: withBlobGcSuspended,
  };
}

/**
 * 收集单道未软删除题目引用的全部合法 blobKey（去重）
 */
function collectQuestionBlobKeys(question: MistakeQuestion): string[] {
  if (question.deleted) return [];
  const keys = new Set<string>();
  const sourceKey = question.sourceBlobKey?.trim();
  if (sourceKey && isValidBlobKey(sourceKey)) {
    keys.add(sourceKey);
  }
  const cropKey = question.croppedQuestionBlobKey?.trim();
  if (cropKey && isValidBlobKey(cropKey)) {
    keys.add(cropKey);
  }
  if (Array.isArray(question.figures)) {
    for (const fig of question.figures) {
      const figKey = fig?.blobKey?.trim();
      if (figKey && isValidBlobKey(figKey)) {
        keys.add(figKey);
      }
    }
  }
  return Array.from(keys);
}

/**
 * 可注入存储实现的 ZIP 备份导入核心流程（支撑纯内存 Node 回归测试）
 * 1. 先全量校验 manifest.json 与候选新增/更新题目引用的全部图片（排除本地已存在的有效 blob）；
 * 2. 若 ZIP 中存在缺失或 0 字节图片且未明确允许部分恢复，立即阻断写入并返回结构化 preflight 报告；
 * 3. 在写入事务内部重新读取本地题目与文件夹并重算合并决策，防止解压期间本地新修改被旧快照覆盖。
 */
export async function importBackupZipWithStore(
  zipInput: File | Blob | ArrayBuffer | Uint8Array,
  store: ZipBackupLocalStore,
  options?: ImportBackupOptions,
): Promise<ImportBackupResult> {
  const onProgress = options?.onProgress;
  const allowPartialMissingBlobs = Boolean(options?.allowPartialMissingBlobs);
  const inputName =
    typeof File !== 'undefined' && zipInput instanceof File ? zipInput.name : 'backup.zip';

  const execute = async (): Promise<ImportBackupResult> => {
    const rawArchiveBytes = getZipInputByteLength(zipInput);
    if (rawArchiveBytes > MAX_ZIP_ARCHIVE_BYTES) {
      throw new Error('备份包压缩文件超过大小上限（256 MB），已拒绝导入');
    }

    onProgress?.(`正在解压备份包 ${inputName}...`);
    const isZipMagicValid = await hasValidZipMagicHeader(zipInput);
    if (!isZipMagicValid) {
      throw new Error('文件头不是有效的 ZIP 压缩包格式，请确认选择的是正确的 .zip 错题备份包');
    }

    let zip: JSZip;
    try {
      zip = await JSZip.loadAsync(zipInput);
    } catch {
      throw new Error('无法解析该文件，请确认选择的是有效的 .zip 错题备份包');
    }

    const zipEntries = Object.keys(zip.files);
    if (zipEntries.length > MAX_ZIP_ENTRIES) {
      throw new Error(`备份包包含文件过多（${zipEntries.length} > ${MAX_ZIP_ENTRIES}），已拒绝导入以防压缩炸弹攻击`);
    }

    // 查找 manifest.json（兼容位于根目录或单层父目录下的情况）
    let manifestEntry = zip.file('manifest.json');
    let basePrefix = '';

    if (!manifestEntry) {
      const candidates = zip.file(/(^|\/)manifest\.json$/);
      if (candidates.length > 0) {
        manifestEntry = candidates[0];
        const idx = manifestEntry.name.lastIndexOf('manifest.json');
        basePrefix = manifestEntry.name.slice(0, idx);
      }
    }

    if (!manifestEntry) {
      throw new Error('备份包中缺少 manifest.json，无法恢复');
    }

    const manifestSizeHint = getZipEntryUncompressedSizeHint(manifestEntry);
    if (manifestSizeHint !== null && manifestSizeHint > MAX_MANIFEST_BYTES) {
      throw new Error('备份包 manifest.json 超过大小上限（20 MB），已拒绝导入');
    }
    const totalTracker = { bytes: 0 };
    const manifestBytes = await readZipEntryBounded(
      manifestEntry,
      MAX_MANIFEST_BYTES,
      totalTracker,
      MAX_TOTAL_UNCOMPRESSED_BYTES,
      'manifest.json',
    );
    const manifestText = new TextDecoder('utf-8').decode(manifestBytes);
    let parsed: Partial<SyncManifest>;
    try {
      parsed = JSON.parse(manifestText) as Partial<SyncManifest>;
    } catch {
      throw new Error('备份包中的 manifest.json 不是合法的 JSON 格式');
    }

    if (!parsed || !Array.isArray(parsed.questions)) {
      throw new Error('备份包 manifest.json 缺少有效的题目列表');
    }
    if (parsed.folders !== undefined && !Array.isArray(parsed.folders)) {
      throw new Error('备份包 manifest.json 中的 folders 字段格式无效');
    }

    // 在写库前全量校验每道题与每个文件夹的必填字段及 blobKey 安全性
    onProgress?.(`正在校验 ${parsed.questions.length} 条题目数据...`);
    const backupQuestions: MistakeQuestion[] = parsed.questions.map((item, idx) =>
      validateBackupQuestion(item, idx),
    );
    const backupFolders: FolderItem[] = Array.isArray(parsed.folders)
      ? parsed.folders.map((item, idx) => validateBackupFolder(item, idx))
      : [];

    const backupIndexMap = new Map<string, number>();
    backupQuestions.forEach((q, idx) => {
      if (!backupIndexMap.has(q.id)) {
        backupIndexMap.set(q.id, idx + 1);
      }
    });

    const localQuestionsSnapshot = await store.getQuestions();
    onProgress?.('正在核验备份包引用的全部图片完整性...');

    const previewMerge = mergeQuestionLists(localQuestionsSnapshot, backupQuestions);
    const candidateActiveQuestions = previewMerge.toUpdateLocal.filter((q) => !q.deleted);

    const candidateNeededKeys = Array.from(collectReferencedBlobKeys(candidateActiveQuestions));
    const localValidBlobKeys = new Set<string>();
    const missingBlobKeySet = new Set<string>();
    const zeroByteBlobKeySet = new Set<string>();
    const readyBlobMap = new Map<string, Blob>();
    let preflightSkippedBlobs = 0;

    for (const key of candidateNeededKeys) {
      if (!isValidBlobKey(key)) continue;
      const existing = await store.getBlob(key);
      if (existing && existing.size > 0) {
        localValidBlobKeys.add(key);
        preflightSkippedBlobs += 1;
        continue;
      }

      const blobEntry =
        zip.file(`${basePrefix}blobs/${key}`) ?? zip.file(`blobs/${key}`);
      if (!blobEntry) {
        missingBlobKeySet.add(key);
        continue;
      }

      const blobSizeHint = getZipEntryUncompressedSizeHint(blobEntry);
      if (blobSizeHint !== null && blobSizeHint > MAX_SINGLE_BLOB_BYTES) {
        throw new Error(`备份包图片 ${key} 解压体积超过单文件上限（25 MB），已拒绝导入`);
      }
      if (blobSizeHint !== null && totalTracker.bytes + blobSizeHint > MAX_TOTAL_UNCOMPRESSED_BYTES) {
        throw new Error('备份包累计解压体积超过安全上限（512 MB），已拒绝导入');
      }

      const bytes = await readZipEntryBounded(
        blobEntry,
        MAX_SINGLE_BLOB_BYTES,
        totalTracker,
        MAX_TOTAL_UNCOMPRESSED_BYTES,
        key,
      );
      if (bytes.byteLength === 0) {
        zeroByteBlobKeySet.add(key);
        continue;
      }
      const magicCheck = validateImageBlobBytes(bytes);
      if (!magicCheck.valid) {
        zeroByteBlobKeySet.add(key);
        continue;
      }

      const mimeType = detectBlobMimeType(key, bytes);
      const arrayBuffer =
        bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
          ? (bytes.buffer as ArrayBuffer)
          : bytes.slice().buffer;
      readyBlobMap.set(key, new Blob([arrayBuffer], { type: mimeType }));
    }

    const affectedQuestions: ZipBackupMissingBlobIssue[] = [];
    for (const q of candidateActiveQuestions) {
      const qKeys = collectQuestionBlobKeys(q);
      const missingKeys = qKeys.filter((k) => missingBlobKeySet.has(k));
      const zeroByteKeys = qKeys.filter((k) => zeroByteBlobKeySet.has(k));
      if (missingKeys.length > 0 || zeroByteKeys.length > 0) {
        affectedQuestions.push({
          questionId: q.id,
          questionIndex:
            backupIndexMap.get(q.id) ??
            backupIndexMap.get(q.id.split('__conflict_')[0]) ??
            0,
          missingKeys,
          zeroByteKeys,
        });
      }
    }

    const missingBlobKeys = Array.from(missingBlobKeySet).sort();
    const zeroByteBlobKeys = Array.from(zeroByteBlobKeySet).sort();
    const allBadKeys = Array.from(new Set([...missingBlobKeys, ...zeroByteBlobKeys])).sort();
    const preflight: ZipBackupPreflightReport = {
      totalInBackup: backupQuestions.length,
      affectedQuestions,
      missingBlobKeys,
      zeroByteBlobKeys,
      totalMissingBlobCount: allBadKeys.length,
      hasMissingBlobs: affectedQuestions.length > 0,
    };

    if (preflight.hasMissingBlobs && !allowPartialMissingBlobs) {
      onProgress?.(
        `检测到 ${affectedQuestions.length} 道题目缺少或损坏了 ${allBadKeys.length} 张图片，已暂停等待确认。`,
      );
      return {
        status: 'needs_confirmation',
        preflight,
        totalInBackup: backupQuestions.length,
        addedQuestions: 0,
        updatedQuestions: 0,
        skippedQuestions: backupQuestions.length,
        importedBlobs: 0,
        skippedBlobs: preflightSkippedBlobs,
        missingReferencedBlobs: allBadKeys,
      };
    }

    onProgress?.('正在安全事务中重新核对本地版本并合并写入...');

    // 在单个写入事务内重读最新本地记录并重新执行合并决策，杜绝解压期间并发编辑被旧快照覆盖
    let txOutcome: {
      addedQuestions: number;
      updatedQuestions: number;
      syncedFolders: number;
      importedBlobs: number;
      skippedBlobs: number;
      missingReferencedBlobs: string[];
    };
    try {
      txOutcome = await store.runRestoreTransaction(async (tx) => {
        const [latestLocalQuestions, latestLocalFolders] = await Promise.all([
          tx.getQuestions(),
          tx.getFolders(),
        ]);

        const txQuestionMerge = mergeQuestionLists(latestLocalQuestions, backupQuestions);
        const txFolderMerge = mergeFolderLists(latestLocalFolders, backupFolders);
        const txActiveNeededKeys = Array.from(
          collectReferencedBlobKeys(txQuestionMerge.toUpdateLocal.filter((q) => !q.deleted)),
        );

        let importedBlobs = 0;
        let skippedBlobs = 0;
        const missingInTx: string[] = [];

        for (const key of txActiveNeededKeys) {
          if (!isValidBlobKey(key)) continue;
          const curBlob = await tx.getBlob(key);
          if (curBlob && curBlob.size > 0) {
            skippedBlobs += 1;
            continue;
          }
          const ready = readyBlobMap.get(key);
          if (ready && ready.size > 0) {
            await tx.saveBlob(key, ready);
            importedBlobs += 1;
          } else {
            missingInTx.push(key);
          }
        }

        // 若未授权忽略缺图且事务内发现图片缺失，立即抛错中止整个事务实现原子回滚
        if (missingInTx.length > 0 && !allowPartialMissingBlobs) {
          throw new ZipMissingBlobsAbortError(missingInTx);
        }

        if (txFolderMerge.toUpdateLocal.length > 0) {
          await tx.putFolders(txFolderMerge.toUpdateLocal);
        }
        if (txQuestionMerge.toUpdateLocal.length > 0) {
          await tx.putQuestions(txQuestionMerge.toUpdateLocal);
        }

        const addedIds = new Set(latestLocalQuestions.map((q) => q.id));
        let actualAdded = 0;
        let actualUpdated = 0;
        for (const item of txQuestionMerge.toUpdateLocal) {
          if (addedIds.has(item.id)) {
            actualUpdated += 1;
          } else {
            actualAdded += 1;
          }
        }

        return {
          addedQuestions: actualAdded,
          updatedQuestions: actualUpdated,
          syncedFolders: txFolderMerge.toUpdateLocal.length,
          importedBlobs,
          skippedBlobs,
          missingReferencedBlobs: missingInTx,
        };
      });
    } catch (err) {
      if (err instanceof ZipMissingBlobsAbortError) {
        const mergedBadKeys = Array.from(new Set([...allBadKeys, ...err.missingKeys])).sort();
        const txPreflight: ZipBackupPreflightReport = {
          ...preflight,
          missingBlobKeys: Array.from(new Set([...preflight.missingBlobKeys, ...err.missingKeys])).sort(),
          totalMissingBlobCount: mergedBadKeys.length,
          hasMissingBlobs: true,
        };
        return {
          status: 'needs_confirmation',
          preflight: txPreflight,
          totalInBackup: backupQuestions.length,
          addedQuestions: 0,
          updatedQuestions: 0,
          skippedQuestions: backupQuestions.length,
          importedBlobs: 0,
          skippedBlobs: preflightSkippedBlobs,
          missingReferencedBlobs: mergedBadKeys,
        };
      }
      throw err;
    }

    const skippedQuestions = Math.max(
      0,
      backupQuestions.length - txOutcome.addedQuestions - txOutcome.updatedQuestions,
    );

    onProgress?.(
      txOutcome.missingReferencedBlobs.length > 0
        ? `部分恢复完成（忽略缺失/损坏 ${txOutcome.missingReferencedBlobs.length} 张图片）：新增 ${txOutcome.addedQuestions} 题、更新 ${txOutcome.updatedQuestions} 题、导入 ${txOutcome.importedBlobs} 张图片。`
        : `恢复完成：新增 ${txOutcome.addedQuestions} 题、更新 ${txOutcome.updatedQuestions} 题、同步 ${txOutcome.syncedFolders} 个文件夹、导入 ${txOutcome.importedBlobs} 张缺失图片。`,
    );
    appLogger.info(
      'sync',
      'ZIP 备份导入完成',
      {
        totalInBackup: backupQuestions.length,
        addedQuestions: txOutcome.addedQuestions,
        updatedQuestions: txOutcome.updatedQuestions,
        importedBlobs: txOutcome.importedBlobs,
        skippedBlobs: txOutcome.skippedBlobs,
        missingReferencedBlobs: txOutcome.missingReferencedBlobs.length,
        partialConfirmed: allowPartialMissingBlobs,
      },
      { alwaysRecord: true },
    );

    return {
      status: 'completed',
      ...(preflight.hasMissingBlobs ? { preflight } : {}),
      totalInBackup: backupQuestions.length,
      addedQuestions: txOutcome.addedQuestions,
      updatedQuestions: txOutcome.updatedQuestions,
      skippedQuestions,
      importedBlobs: txOutcome.importedBlobs,
      skippedBlobs: txOutcome.skippedBlobs,
      missingReferencedBlobs: txOutcome.missingReferencedBlobs,
    };
  };

  return withSyncOperationLock(() =>
    store.withGcSuspended ? store.withGcSuspended(execute) : execute(),
  );
}

/**
 * 从备份包（.zip）按每题与文件夹 updatedAt 执行 Last-Write-Wins 增量合并导入
 * 先完成全部必填字段、文件夹结构、缺失/零字节图片核验，再在同一个 Dexie 事务内重读本地版本并原子落盘
 */
export async function importBackupZip(
  file: File,
  onProgressOrOptions?: ((message: string) => void) | ImportBackupOptions,
): Promise<ImportBackupResult> {
  const options: ImportBackupOptions =
    typeof onProgressOrOptions === 'function'
      ? { onProgress: onProgressOrOptions }
      : onProgressOrOptions ?? {};
  return importBackupZipWithStore(file, createDexieZipBackupStore(), options);
}
