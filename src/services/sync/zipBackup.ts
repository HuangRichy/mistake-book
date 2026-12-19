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
} from './syncEngine';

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

export interface ImportBackupResult {
  totalInBackup: number;
  addedQuestions: number;
  updatedQuestions: number;
  skippedQuestions: number;
  importedBlobs: number;
  skippedBlobs: number;
  missingReferencedBlobs: string[];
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

/**
 * 导入前严格校验题目必填字段与所有引用的 blobKey，防止畸形数据写库或残留孤儿图片
 */
function validateBackupQuestion(raw: unknown, index: number): MistakeQuestion {
  if (!raw || typeof raw !== 'object') {
    throw new Error(`备份包第 ${index + 1} 条题目数据不是有效对象`);
  }
  const q = raw as Record<string, unknown>;

  if (typeof q.id !== 'string' || !q.id.trim()) {
    throw new Error(`备份包第 ${index + 1} 条题目缺少合法的 id`);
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
  if (!Array.isArray(q.figures) || !q.figures.every(isValidFigureItem)) {
    throw new Error(`备份包题目 ${q.id} 的 figures 列表存在无效字段或非法图片键名`);
  }
  if (typeof q.subject !== 'string') {
    throw new Error(`备份包题目 ${q.id} 缺少 subject 字段`);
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
  if (q.aiAnalysis !== undefined && q.aiAnalysis !== null && typeof q.aiAnalysis !== 'string') {
    throw new Error(`备份包题目 ${q.id} 的 aiAnalysis 字段无效`);
  }
  if (!Array.isArray(q.tags) || !q.tags.every((t) => typeof t === 'string')) {
    throw new Error(`备份包题目 ${q.id} 的 tags 字段格式无效`);
  }
  if (typeof q.answerSpaceMm !== 'number' || !Number.isFinite(q.answerSpaceMm)) {
    throw new Error(`备份包题目 ${q.id} 的 answerSpaceMm 无效`);
  }
  if (typeof q.createdAt !== 'number' || !Number.isFinite(q.createdAt)) {
    throw new Error(`备份包题目 ${q.id} 的 createdAt 时间戳无效`);
  }
  if (typeof q.updatedAt !== 'number' || !Number.isFinite(q.updatedAt)) {
    throw new Error(`备份包题目 ${q.id} 的 updatedAt 时间戳无效`);
  }

  const normalized: MistakeQuestion = {
    ...(raw as MistakeQuestion),
    id: q.id.trim(),
  };

  if (typeof q.folderId === 'string' && q.folderId.trim()) {
    normalized.folderId = q.folderId.trim();
  } else {
    delete normalized.folderId;
  }

  if (typeof q.userNote === 'string' && q.userNote.trim()) {
    normalized.userNote = q.userNote;
  } else {
    delete normalized.userNote;
  }

  if (typeof q.aiAnalysis === 'string' && q.aiAnalysis.trim()) {
    normalized.aiAnalysis = q.aiAnalysis;
  } else {
    delete normalized.aiAnalysis;
  }

  if (q.deleted === true) {
    normalized.deleted = true;
  } else {
    delete normalized.deleted;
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

/**
 * 导出离线/iCloud 兜底备份包（.zip）
 * - 原生端（iOS / Android）：写入 Directory.Cache 后调起原生 Share 面板「存储到“文件”」
 * - Web 端：回退为标准浏览器文件下载
 */
export async function exportBackupZip(
  onProgress?: (message: string) => void,
): Promise<ExportBackupResult> {
  return withBlobGcSuspended(async () => {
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
      const harmonyChunkBytes = isNativeHarmonyPlatform()
        ? HARMONY_ZIP_CHUNK_BYTES
        : NATIVE_ZIP_CHUNK_BYTES;
      for (let offset = 0; offset < zipBytes.byteLength; offset += harmonyChunkBytes) {
        const chunk = zipBytes.subarray(
          offset,
          Math.min(offset + harmonyChunkBytes, zipBytes.byteLength),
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
  });
}

/**
 * 从备份包（.zip）按每题与文件夹 updatedAt 执行 Last-Write-Wins 增量合并导入
 * 先完成全部必填字段、文件夹结构与 blobKey 安全校验，再通过同一个 Dexie 事务原子落盘
 */
export async function importBackupZip(
  file: File,
  onProgress?: (message: string) => void,
): Promise<ImportBackupResult> {
  return withBlobGcSuspended(async () => {
    onProgress?.(`正在解压备份包 ${file.name}...`);
    let zip: JSZip;
    try {
      zip = await JSZip.loadAsync(file);
    } catch {
      throw new Error('无法解析该文件，请确认选择的是有效的 .zip 错题备份包');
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

    const manifestText = await manifestEntry.async('string');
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

    const [localQuestions, localFolders, localBlobPrimaryKeys] = await Promise.all([
      db.questions.toArray(),
      db.folders.toArray(),
      db.blobs.toCollection().primaryKeys(),
    ]);
    const localBlobKeys = new Set<string>(localBlobPrimaryKeys);

    onProgress?.('校验通过，正在按更新时间执行增量合并...');

    const mergeResult = mergeQuestionLists(localQuestions, backupQuestions);
    const folderMergeResult = mergeFolderLists(localFolders, backupFolders);
    const { merged, toUpdateLocal, addedFromRemote, updatedFromRemote } =
      mergeResult;

    // 预先解压合并后未删除题目引用、且本地缺失的有效图片（未校验通过前绝不写库）
    const neededKeys = Array.from(collectReferencedBlobKeys(merged));
    const pendingBlobs: Array<{ key: string; blob: Blob }> = [];
    let skippedBlobs = 0;

    for (const key of neededKeys) {
      if (!isValidBlobKey(key)) {
        continue;
      }
      if (localBlobKeys.has(key)) {
        skippedBlobs += 1;
        continue;
      }

      const blobEntry =
        zip.file(`${basePrefix}blobs/${key}`) ?? zip.file(`blobs/${key}`);
      if (!blobEntry) {
        continue;
      }

      const arrayBuffer = await blobEntry.async('arraybuffer');
      if (arrayBuffer.byteLength === 0) {
        continue;
      }
      const bytes = new Uint8Array(arrayBuffer);
      const mimeType = detectBlobMimeType(key, bytes);
      const blob = new Blob([arrayBuffer], { type: mimeType });
      pendingBlobs.push({ key, blob });
    }

    // 在单个 Dexie 事务中原子写入图片、文件夹与题目，任一步失败自动回滚，杜绝孤儿图
    await db.transaction('rw', [db.questions, db.folders, db.blobs], async () => {
      for (const item of pendingBlobs) {
        await saveBlob(item.key, item.blob);
      }
      if (folderMergeResult.toUpdateLocal.length > 0) {
        await db.folders.bulkPut(folderMergeResult.toUpdateLocal);
      }
      if (toUpdateLocal.length > 0) {
        await db.questions.bulkPut(toUpdateLocal);
      }
    });

    // 还原后校验全部有效题目的图片引用完整性
    const postBlobKeys = new Set<string>(await db.blobs.toCollection().primaryKeys());
    const missingReferencedBlobs = neededKeys.filter(
      (key) => isValidBlobKey(key) && !postBlobKeys.has(key),
    );

    const importedBlobs = pendingBlobs.length;
    const skippedQuestions = Math.max(
      0,
      backupQuestions.length - addedFromRemote - updatedFromRemote,
    );

    onProgress?.(
      missingReferencedBlobs.length > 0
        ? `恢复完成（注意：缺失 ${missingReferencedBlobs.length} 张引用图片）：新增 ${addedFromRemote} 题、更新 ${updatedFromRemote} 题、导入 ${importedBlobs} 张图片。`
        : `恢复完成：新增 ${addedFromRemote} 题、更新 ${updatedFromRemote} 题、同步 ${folderMergeResult.toUpdateLocal.length} 个文件夹、导入 ${importedBlobs} 张缺失图片。`,
    );
    appLogger.info(
      'sync',
      'ZIP 备份导入完成',
      {
        totalInBackup: backupQuestions.length,
        addedQuestions: addedFromRemote,
        updatedQuestions: updatedFromRemote,
        importedBlobs,
        skippedBlobs,
        missingReferencedBlobs: missingReferencedBlobs.length,
      },
      { alwaysRecord: true },
    );

    return {
      totalInBackup: backupQuestions.length,
      addedQuestions: addedFromRemote,
      updatedQuestions: updatedFromRemote,
      skippedQuestions,
      importedBlobs,
      skippedBlobs,
      missingReferencedBlobs,
    };
  });
}
