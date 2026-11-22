import JSZip from 'jszip';
import { db, getBlob, saveBlob } from '../../db';
import type { SyncManifest } from '../../types/schema';
import { collectReferencedBlobKeys, mergeQuestionLists } from './syncEngine';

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
 * 触发浏览器 / WebView 文件下载（iPhone 上可直接保存到「文件」/ iCloud 云盘）
 */
function triggerBlobDownload(blob: Blob, fileName: string): void {
  const objectUrl = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = objectUrl;
  anchor.download = fileName;
  anchor.rel = 'noopener';
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);

  // 延迟释放对象 URL，防止 iOS Safari/WKWebView 尚未完成下载流读取
  window.setTimeout(() => {
    URL.revokeObjectURL(objectUrl);
  }, 60_000);
}

/**
 * 导出离线/iCloud 兜底备份包（.zip）
 * 打包 manifest.json 与所有被有效题目引用的 blobs/<key> 并触发下载
 */
export async function exportBackupZip(
  onProgress?: (message: string) => void,
): Promise<ExportBackupResult> {
  onProgress?.('正在读取本地错题数据...');
  const questions = await db.questions.toArray();
  const manifest: SyncManifest = {
    version: 1,
    updatedAt: Date.now(),
    questions,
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
    const blob = await getBlob(key);
    if (!blob) {
      missingLocalBlobs.push(key);
      continue;
    }
    // 图片本身已压缩，STORE 模式可大幅加速打包并降低移动端内存峰值
    blobsFolder?.file(key, blob, { compression: 'STORE' });
    blobCount += 1;
  }

  onProgress?.('正在生成 ZIP 压缩包...');
  const zipBlob = await zip.generateAsync({
    type: 'blob',
    mimeType: 'application/zip',
  });

  const fileName = buildBackupFileName();
  triggerBlobDownload(zipBlob, fileName);

  const activeQuestions = questions.filter((q) => !q.deleted).length;
  onProgress?.(`导出完成：${fileName}`);

  return {
    fileName,
    sizeBytes: zipBlob.size,
    totalQuestions: questions.length,
    activeQuestions,
    blobCount,
    missingLocalBlobs,
  };
}

/**
 * 从备份包（.zip）按每题 updatedAt 执行 Last-Write-Wins 增量合并导入
 */
export async function importBackupZip(
  file: File,
  onProgress?: (message: string) => void,
): Promise<ImportBackupResult> {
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

  const backupQuestions = parsed.questions;
  const localQuestions = await db.questions.toArray();
  const localBlobKeys = new Set<string>(
    await db.blobs.toCollection().primaryKeys(),
  );

  onProgress?.(
    `备份包共含 ${backupQuestions.length} 条记录，正在按更新时间执行增量合并...`,
  );

  const mergeResult = mergeQuestionLists(localQuestions, backupQuestions);
  const { merged, toUpdateLocal, addedFromRemote, updatedFromRemote } =
    mergeResult;

  // 仅导入合并后未删除题目引用、且本地缺失的图片资源
  const neededKeys = Array.from(collectReferencedBlobKeys(merged));
  let importedBlobs = 0;
  let skippedBlobs = 0;

  for (const key of neededKeys) {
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
    const bytes = new Uint8Array(arrayBuffer);
    const mimeType = detectBlobMimeType(key, bytes);
    const blob = new Blob([arrayBuffer], { type: mimeType });
    await saveBlob(key, blob);
    localBlobKeys.add(key);
    importedBlobs += 1;
  }

  if (toUpdateLocal.length > 0) {
    await db.questions.bulkPut(toUpdateLocal);
  }

  const skippedQuestions = Math.max(
    0,
    backupQuestions.length - addedFromRemote - updatedFromRemote,
  );

  onProgress?.(
    `恢复完成：新增 ${addedFromRemote} 题、更新 ${updatedFromRemote} 题、导入 ${importedBlobs} 张缺失图片。`,
  );

  return {
    totalInBackup: backupQuestions.length,
    addedQuestions: addedFromRemote,
    updatedQuestions: updatedFromRemote,
    skippedQuestions,
    importedBlobs,
    skippedBlobs,
  };
}
