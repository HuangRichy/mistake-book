import { common } from '@kit.AbilityKit';
import { asset } from '@kit.AssetStoreKit';
import { webview } from '@kit.ArkWeb';
import { display, promptAction, window } from '@kit.ArkUI';
import { backgroundTaskManager } from '@kit.BackgroundTasksKit';
import { BusinessError, deviceInfo } from '@kit.BasicServicesKit';
import { fileIo, fileUri } from '@kit.CoreFileKit';
import { textRecognition } from '@kit.CoreVisionKit';
import { image } from '@kit.ImageKit';
import { photoAccessHelper } from '@kit.MediaLibraryKit';
import { rcp } from '@kit.RemoteCommunicationKit';
import { notificationManager } from '@kit.NotificationKit';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { vibrator } from '@kit.SensorServiceKit';
import { systemShare } from '@kit.ShareKit';
import { uniformTypeDescriptor as utd } from '@kit.ArkData';
import { util } from '@kit.ArkTS';
import {
  APP_STORAGE_FOLD_CREASE_JSON,
  APP_STORAGE_PENDING_SHARED_JSON,
  createEmptyFoldCreaseInfo,
  HarmonyActionBarPayload,
  HarmonyAlertAction,
  HarmonyAlertResult,
  HarmonyBackgroundTaskResponse,
  HarmonyFloatingBarAction,
  HarmonyFoldCreaseInfo,
  HarmonyFoldCreaseRect,
  HarmonyHideTopBarPayload,
  HarmonyLocaleConfigPayload,
  HarmonyNotificationPayload,
  HarmonyNotificationResult,
  HarmonyOcrLine,
  HarmonyOcrRequest,
  HarmonyOcrResponse,
  HarmonyOcrToken,
  HarmonyPendingSharedResponse,
  HarmonyPickedPhotoItem,
  HarmonyPickPhotosRequest,
  HarmonyPickPhotosResponse,
  HarmonyPresentAlertPayload,
  HarmonyProgressNotificationPayload,
  HarmonySecretResponse,
  HarmonySetTopBarPayload,
  HarmonySharedImageItem,
  HarmonyShellHost,
  HarmonyToastPayload,
  HarmonyTopBarItem,
  HarmonyTopBarMenuOption,
  PICKED_PHOTOS_SUBDIR,
  SHARED_INCOMING_SUBDIR,
} from '../shell/HarmonyShellTypes';

const LOG_DOMAIN = 0x0000;
const LOG_TAG = 'NativeHarmonyBridge';
const MAX_HTTP_RESPONSE_BYTES = 20 * 1024 * 1024;
const MAX_HTTP_REDIRECTS = 5;
const DEFAULT_CAPTURE_NOTIFICATION_ID = 20260330;

export const PENDING_SYSTEM_BAR_DARK_KEY = 'pendingSystemBarDark';

const SECRET_KEY_PATTERN = /^[a-zA-Z0-9._:-]{1,128}$/;
const MAX_SECRET_UTF8_BYTES = 1024;
const ASSET_ERR_NOT_FOUND = 24000002;
const ASSET_ERR_SERVICE_UNAVAILABLE = 24000001;
const ERR_CAPABILITY_NOT_SUPPORTED = 801;
const MAX_PICKED_IMAGES = 20;
const MAX_IMAGE_FILE_BYTES = 30 * 1024 * 1024;
const DEFAULT_OCR_MAX_LONG_EDGE = 3072;
const MIN_OCR_MAX_LONG_EDGE = 256;
const DEFAULT_PROGRESS_NOTIFICATION_ID = 20260402;
const MAX_BASE64_OCR_CHARS = 28 * 1024 * 1024;
const HEADER_NAME_RFC7230_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const STRICT_ASCII_HOSTNAME_PATTERN = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/;
const STALE_CACHE_SUBDIR_MAX_AGE_SEC = 30 * 60;
const activeGlobalSuspendRequests: Set<number> = new Set<number>();
let copyImageSeqCounter = 0;

export function cancelAllActiveSuspendDelays(): void {
  if (!canIUse('SystemCapability.ResourceSchedule.BackgroundTaskManager.TransientTask')) {
    activeGlobalSuspendRequests.clear();
    return;
  }
  const ids: number[] = Array.from(activeGlobalSuspendRequests.values());
  activeGlobalSuspendRequests.clear();
  for (const id of ids) {
    try {
      backgroundTaskManager.cancelSuspendDelay(id);
    } catch (_err) {
      // 忽略销毁时重复取消异常
    }
  }
}

function isValidSecretKey(key: string): boolean {
  return typeof key === 'string' && SECRET_KEY_PATTERN.test(key);
}

function isUnsupportedCapabilityCode(code: number): boolean {
  return code === ERR_CAPABILITY_NOT_SUPPORTED || code === ASSET_ERR_SERVICE_UNAVAILABLE;
}

function mapFoldStatusToString(status: display.FoldStatus): string {
  switch (status) {
    case display.FoldStatus.FOLD_STATUS_EXPANDED:
      return 'expanded';
    case display.FoldStatus.FOLD_STATUS_FOLDED:
      return 'folded';
    case display.FoldStatus.FOLD_STATUS_HALF_FOLDED:
      return 'half_folded';
    default:
      return 'unknown';
  }
}

export function readCurrentFoldCreaseInfo(): HarmonyFoldCreaseInfo {
  if (!canIUse('SystemCapability.WindowManager.WindowManager.Core')) {
    return createEmptyFoldCreaseInfo();
  }
  try {
    const foldable = display.isFoldable();
    if (!foldable) {
      return createEmptyFoldCreaseInfo();
    }
    let statusStr = 'unknown';
    try {
      const status = display.getFoldStatus();
      statusStr = mapFoldStatusToString(status);
    } catch (_statusErr) {
      statusStr = 'unknown';
    }
    const creaseRects: HarmonyFoldCreaseRect[] = [];
    let displayId = 0;
    try {
      const region: display.FoldCreaseRegion = display.getCurrentFoldCreaseRegion();
      displayId = region.displayId;
      const rects: display.Rect[] = region.creaseRects ?? [];
      for (const rect of rects) {
        if (!rect || rect.width <= 0 || rect.height <= 0) {
          continue;
        }
        const leftVp = Math.max(0, Math.round(px2vp(rect.left)));
        const topVp = Math.max(0, Math.round(px2vp(rect.top)));
        const widthVp = Math.max(0, Math.round(px2vp(rect.width)));
        const heightVp = Math.max(0, Math.round(px2vp(rect.height)));
        if (widthVp > 0 && heightVp > 0) {
          const converted: HarmonyFoldCreaseRect = {
            left: leftVp,
            top: topVp,
            width: widthVp,
            height: heightVp,
          };
          creaseRects.push(converted);
        }
      }
    } catch (_regionErr) {
      // 某些折叠态或模拟器不支持折痕查询，保留 foldable/status 信息
    }
    const info: HarmonyFoldCreaseInfo = {
      isFoldable: true,
      foldStatus: statusStr,
      displayId,
      creaseRects,
      foldCreaseRect: creaseRects.length > 0 ? creaseRects[0] : null,
    };
    return info;
  } catch (err) {
    const e = err as BusinessError;
    hilog.debug(
      LOG_DOMAIN,
      LOG_TAG,
      'readCurrentFoldCreaseInfo skipped: %{public}s',
      e.message ?? String(err),
    );
    return createEmptyFoldCreaseInfo();
  }
}

export function inferImageMimeType(nameOrUri: string, fallbackMime?: string): string {
  const cleanFallback = (fallbackMime ?? '').split(';')[0].trim().toLowerCase();
  if (cleanFallback.startsWith('image/')) {
    return cleanFallback;
  }
  const lower = nameOrUri.toLowerCase().split('?')[0].split('#')[0];
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.heic')) return 'image/heic';
  if (lower.endsWith('.heif')) return 'image/heif';
  if (lower.endsWith('.gif')) return 'image/gif';
  if (lower.endsWith('.bmp')) return 'image/bmp';
  return 'image/jpeg';
}

function extensionForImageMime(mimeType: string): string {
  switch (mimeType.toLowerCase()) {
    case 'image/png':
      return 'png';
    case 'image/webp':
      return 'webp';
    case 'image/heic':
      return 'heic';
    case 'image/heif':
      return 'heif';
    case 'image/gif':
      return 'gif';
    case 'image/bmp':
      return 'bmp';
    default:
      return 'jpg';
  }
}

function extractBaseNameFromUri(rawUri: string): string {
  const stripped = rawUri.split('?')[0].split('#')[0];
  const slashIdx = Math.max(stripped.lastIndexOf('/'), stripped.lastIndexOf('\\'));
  const tail = slashIdx >= 0 ? stripped.slice(slashIdx + 1) : stripped;
  try {
    return decodeURIComponent(tail);
  } catch (_e) {
    return tail;
  }
}

function ensureDirectoryExists(dirPath: string): void {
  try {
    if (fileIo.accessSync(dirPath)) {
      return;
    }
  } catch (_e) {
    // 目录不存在时继续创建
  }
  try {
    fileIo.mkdirSync(dirPath, true);
  } catch (err) {
    try {
      if (fileIo.accessSync(dirPath)) {
        return;
      }
    } catch (_recheckErr) {
      // 忽略二次检查失败并抛出原始错误
    }
    throw err as Error;
  }
}

function hasValidImageMagicBytes(bytes: Uint8Array, len: number): boolean {
  if (len >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return true; // JPEG
  }
  if (
    len >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return true; // PNG
  }
  if (
    len >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return true; // WebP
  }
  if (
    len >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return true; // GIF
  }
  if (len >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
    return true; // BMP
  }
  if (
    len >= 12 &&
    bytes[4] === 0x66 &&
    bytes[5] === 0x74 &&
    bytes[6] === 0x79 &&
    bytes[7] === 0x70
  ) {
    return true; // HEIC / HEIF / AVIF ISO BMFF ftyp
  }
  return false;
}

function removeDirectoryRecursiveSafe(dirPath: string): void {
  try {
    const entries: string[] = fileIo.listFileSync(dirPath);
    for (const entry of entries) {
      const childPath = `${dirPath}/${entry}`;
      try {
        const lstat = fileIo.lstatSync(childPath);
        if (lstat.isDirectory() && !lstat.isSymbolicLink()) {
          removeDirectoryRecursiveSafe(childPath);
        } else {
          fileIo.unlinkSync(childPath);
        }
      } catch (_entryErr) {
        // 忽略单个条目删除失败
      }
    }
    fileIo.rmdirSync(dirPath);
  } catch (_err) {
    // 忽略目录清理失败
  }
}

export function sweepStaleCacheSubdirs(
  ctx: common.UIAbilityContext,
  maxAgeSec: number = STALE_CACHE_SUBDIR_MAX_AGE_SEC,
): number {
  let removed = 0;
  const nowSec = Math.floor(Date.now() / 1000);
  const effectiveMaxAge = Math.max(60, Math.floor(maxAgeSec));
  const subdirs: string[] = [PICKED_PHOTOS_SUBDIR, SHARED_INCOMING_SUBDIR];
  for (const subdir of subdirs) {
    const rootPath = `${ctx.cacheDir}/${subdir}`;
    try {
      if (!fileIo.accessSync(rootPath)) {
        continue;
      }
      const names: string[] = fileIo.listFileSync(rootPath);
      for (const name of names) {
        if (!name || name === '.' || name === '..' || name.includes('/') || name.includes('\\')) {
          continue;
        }
        const childPath = `${rootPath}/${name}`;
        try {
          const lstat = fileIo.lstatSync(childPath);
          if (lstat.isSymbolicLink()) {
            fileIo.unlinkSync(childPath);
            removed += 1;
            continue;
          }
          if (nowSec - lstat.mtime >= effectiveMaxAge) {
            if (lstat.isDirectory()) {
              removeDirectoryRecursiveSafe(childPath);
            } else {
              fileIo.unlinkSync(childPath);
            }
            removed += 1;
          }
        } catch (_childErr) {
          // 忽略单个子目录清理失败
        }
      }
    } catch (_dirErr) {
      // 忽略不存在或无法读取的目录
    }
  }
  return removed;
}

function generateSafeBatchId(): string {
  try {
    const raw = util.generateRandomUUID(true);
    const cleaned = raw.replace(/[^a-zA-Z0-9-]/g, '');
    if (cleaned.length >= 8) {
      return cleaned;
    }
  } catch (_e) {
    // 降级时间戳 ID
  }
  return `batch-${Date.now()}-${Math.floor(Math.random() * 100000)}`;
}

function makeShortRandomHex(): string {
  return Math.floor(Math.random() * 0xffff)
    .toString(16)
    .padStart(4, '0');
}

export function copyImageUriToSandboxSubdir(
  ctx: common.UIAbilityContext,
  subdir: string,
  batchId: string,
  rawUri: string,
  index: number,
  explicitMime?: string,
): HarmonyPickedPhotoItem | null {
  if (!rawUri || rawUri.trim().length === 0) {
    return null;
  }
  const safeBatch = batchId.replace(/[^a-zA-Z0-9_-]/g, '');
  const safeSubdir = subdir.replace(/[^a-zA-Z0-9_-]/g, '');
  if (!safeBatch || !safeSubdir) {
    return null;
  }
  copyImageSeqCounter += 1;
  const rawName = extractBaseNameFromUri(rawUri);
  const mimeType = inferImageMimeType(rawName || rawUri, explicitMime);
  const fallbackName = `photo_${String(index + 1).padStart(2, '0')}.${extensionForImageMime(mimeType)}`;
  const sanitized = sanitizeFileName(rawName, fallbackName);
  const hasImageExt = /\.(jpe?g|png|webp|heic|heif|gif|bmp)$/i.test(sanitized);
  const baseFinalName = hasImageExt
    ? sanitized
    : `${sanitized}.${extensionForImageMime(mimeType)}`;
  const finalName = `${copyImageSeqCounter}_${makeShortRandomHex()}_${baseFinalName}`;

  const targetDir = `${ctx.cacheDir}/${safeSubdir}/${safeBatch}`;
  ensureDirectoryExists(targetDir);
  const destPath = `${targetDir}/${finalName}`;

  let srcFile: fileIo.File | null = null;
  let dstFile: fileIo.File | null = null;
  try {
    srcFile = fileIo.openSync(rawUri, fileIo.OpenMode.READ_ONLY);
    const stat = fileIo.statSync(srcFile.fd);
    if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_IMAGE_FILE_BYTES) {
      hilog.warn(
        LOG_DOMAIN,
        LOG_TAG,
        'Rejected image URI due to size bounds: %{public}d',
        stat.size,
      );
      return null;
    }
    const headerBuf = new ArrayBuffer(16);
    const headerLen = fileIo.readSync(srcFile.fd, headerBuf, { offset: 0, length: 16 });
    if (!hasValidImageMagicBytes(new Uint8Array(headerBuf), headerLen)) {
      hilog.warn(LOG_DOMAIN, LOG_TAG, 'Rejected shared/picked URI due to invalid image magic bytes');
      return null;
    }
    dstFile = fileIo.openSync(
      destPath,
      fileIo.OpenMode.CREATE | fileIo.OpenMode.READ_WRITE | fileIo.OpenMode.TRUNC,
    );
    const chunkSize = 64 * 1024;
    const chunkBuf = new ArrayBuffer(chunkSize);
    let offset = 0;
    while (offset < MAX_IMAGE_FILE_BYTES) {
      const nRead = fileIo.readSync(srcFile.fd, chunkBuf, { offset, length: chunkSize });
      if (nRead <= 0) {
        break;
      }
      if (offset + nRead > MAX_IMAGE_FILE_BYTES) {
        throw new Error('Image exceeded maximum allowed byte size');
      }
      const outSlice = nRead === chunkBuf.byteLength ? chunkBuf : chunkBuf.slice(0, nRead);
      fileIo.writeSync(dstFile.fd, outSlice);
      offset += nRead;
    }
    if (offset <= 0) {
      throw new Error('Empty image copy');
    }
    const item: HarmonyPickedPhotoItem = {
      filePath: destPath,
      mimeType,
      fileName: finalName,
    };
    return item;
  } catch (err) {
    const e = err as BusinessError;
    hilog.warn(
      LOG_DOMAIN,
      LOG_TAG,
      'copyImageUriToSandboxSubdir failed: %{public}s',
      e.message ?? String(err),
    );
    try {
      if (fileIo.accessSync(destPath)) {
        fileIo.unlinkSync(destPath);
      }
    } catch (_cleanupErr) {
      // 忽略清理失败
    }
    return null;
  } finally {
    if (dstFile !== null) {
      try {
        fileIo.closeSync(dstFile);
      } catch (_closeDstErr) {
        // 忽略关闭异常
      }
    }
    if (srcFile !== null) {
      try {
        fileIo.closeSync(srcFile);
      } catch (_closeErr) {
        // 忽略关闭异常
      }
    }
  }
}

function normalizePathSlashes(rawPath: string): string {
  return rawPath.replace(/\\/g, '/').replace(/\/+/g, '/');
}

function isPathInsideSandbox(ctx: common.UIAbilityContext, candidatePath: string): boolean {
  if (!candidatePath || candidatePath.includes('\u0000')) {
    return false;
  }
  const normalized = normalizePathSlashes(candidatePath);
  if (
    normalized.includes('/../') ||
    normalized.endsWith('/..') ||
    normalized === '..' ||
    normalized.includes('/./') ||
    normalized.endsWith('/.')
  ) {
    return false;
  }
  const allowedRoots: string[] = [
    normalizePathSlashes(ctx.cacheDir).replace(/\/$/, ''),
    normalizePathSlashes(ctx.filesDir).replace(/\/$/, ''),
  ];
  let matchedRoot = '';
  for (const root of allowedRoots) {
    if (root && normalized.startsWith(`${root}/`)) {
      matchedRoot = root;
      break;
    }
  }
  if (!matchedRoot) {
    return false;
  }
  const relPart = normalized.slice(matchedRoot.length + 1);
  if (!relPart) {
    return false;
  }
  const segments = relPart.split('/');
  let current = matchedRoot;
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    if (!seg || seg === '.' || seg === '..') {
      return false;
    }
    current = `${current}/${seg}`;
    try {
      const segStat = fileIo.lstatSync(current);
      if (segStat.isSymbolicLink()) {
        return false;
      }
      if (i < segments.length - 1) {
        if (!segStat.isDirectory()) {
          return false;
        }
      } else {
        if (!segStat.isFile()) {
          return false;
        }
      }
    } catch (_statErr) {
      return false;
    }
  }
  return true;
}

function stripDataUrlBase64(dataUrl: string): string {
  const commaIdx = dataUrl.indexOf(',');
  if (commaIdx >= 0) {
    return dataUrl.slice(commaIdx + 1).trim();
  }
  return dataUrl.trim();
}

function clampCoord1000(val: number): number {
  if (!Number.isFinite(val)) {
    return 0;
  }
  return Math.max(0, Math.min(1000, Math.round(val)));
}

function cornerPointsToNormalizedBBox(
  points: textRecognition.PixelPoint[] | undefined,
  imgWidth: number,
  imgHeight: number,
): number[] | null {
  if (!Array.isArray(points) || points.length === 0 || imgWidth <= 0 || imgHeight <= 0) {
    return null;
  }
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const pt of points) {
    if (!pt || !Number.isFinite(pt.x) || !Number.isFinite(pt.y)) {
      continue;
    }
    if (pt.x < minX) minX = pt.x;
    if (pt.y < minY) minY = pt.y;
    if (pt.x > maxX) maxX = pt.x;
    if (pt.y > maxY) maxY = pt.y;
  }
  if (!Number.isFinite(minX) || !Number.isFinite(minY) || !Number.isFinite(maxX) || !Number.isFinite(maxY)) {
    return null;
  }
  const y0 = clampCoord1000((minY / imgHeight) * 1000);
  const x0 = clampCoord1000((minX / imgWidth) * 1000);
  const y1 = clampCoord1000((maxY / imgHeight) * 1000);
  const x1 = clampCoord1000((maxX / imgWidth) * 1000);
  if (y1 <= y0 || x1 <= x0) {
    return null;
  }
  return [y0, x0, y1, x1];
}

function zeroOutBytes(bytes: Uint8Array): void {
  for (let i = 0; i < bytes.byteLength; i += 1) {
    bytes[i] = 0;
  }
}

interface ExportPdfRequest {
  filename?: string;
  paperSize?: string;
  contentHeightMm?: number;
}

interface ExportPdfResponse {
  ok: boolean;
  fileName?: string;
  filePath?: string;
  error?: string;
}

interface GenericBridgeResponse {
  ok: boolean;
  fileName?: string;
  deletedCount?: number;
  granted?: boolean;
  error?: string;
}

interface NativeHttpRequest {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  isBase64Body?: boolean;
  responseType?: 'text' | 'blob';
  connectTimeout?: number;
  readTimeout?: number;
}

interface NativeHttpResponse {
  ok: boolean;
  status: number;
  headers: Record<string, string>;
  data: string;
  isBase64: boolean;
  finalUrl?: string;
  error?: string;
}

interface PlatformInfoPayload {
  platform: string;
  apiVersion: number;
  osFullName: string;
  nativeShell: boolean;
}

interface PaperDimensionInches {
  width: number;
  height: number;
}

interface ParsedHttpUrl {
  scheme: 'http' | 'https';
  host: string;
  port: number;
  origin: string;
  normalizedUrl: string;
}

export function applySystemBarStyle(win: window.Window, isDark: boolean): void {
  const contentColor = isDark ? '#FFFFFF' : '#182431';
  const barProps: window.SystemBarProperties = {
    statusBarColor: '#00000000',
    navigationBarColor: '#00000000',
    statusBarContentColor: contentColor,
    navigationBarContentColor: contentColor,
  };
  win.setWindowSystemBarProperties(barProps).catch((err: BusinessError) => {
    hilog.warn(LOG_DOMAIN, LOG_TAG, 'setWindowSystemBarProperties failed: %{public}s', err.message);
  });
}

/**
 * 将错题本纸张规格（a4 / b5 / thermal80 / thermal58）换算为 ArkWeb createPdf 所需的英寸尺寸
 */
function resolvePaperInches(paperSize?: string, contentHeightMm?: number): PaperDimensionInches {
  const mmToIn = (mm: number): number => Number((mm / 25.4).toFixed(3));
  switch ((paperSize ?? 'a4').toLowerCase()) {
    case 'a5':
      return { width: mmToIn(148), height: mmToIn(210) };
    case 'b5':
      return { width: mmToIn(176), height: mmToIn(250) };
    case 'thermal80':
    case 'thermal_80mm':
    case '80mm': {
      const hMm = contentHeightMm && contentHeightMm > 60 ? Math.min(2000, contentHeightMm + 2) : 240;
      return { width: mmToIn(80), height: mmToIn(hMm) };
    }
    case 'thermal58':
    case 'thermal_58mm':
    case '58mm': {
      const hMm = contentHeightMm && contentHeightMm > 60 ? Math.min(2000, contentHeightMm + 2) : 240;
      return { width: mmToIn(58), height: mmToIn(hMm) };
    }
    case 'a4':
    default:
      return { width: mmToIn(210), height: mmToIn(297) };
  }
}

function utf8ByteLength(codePoint: number): number {
  if (codePoint <= 0x7f) return 1;
  if (codePoint <= 0x7ff) return 2;
  if (codePoint <= 0xffff) return 3;
  return 4;
}

function truncateUtf8Bytes(input: string, maxBytes: number): string {
  if (maxBytes <= 0 || !input) return '';
  let used = 0;
  let out = '';
  for (let i = 0; i < input.length; ) {
    const cp = input.codePointAt(i);
    if (cp === undefined) break;
    const charLen = cp > 0xffff ? 2 : 1;
    const byteLen = utf8ByteLength(cp);
    if (used + byteLen > maxBytes) break;
    out += input.slice(i, i + charLen);
    used += byteLen;
    i += charLen;
  }
  return out;
}

function sanitizeFileName(rawName: string, fallback: string): string {
  const MAX_UTF8_BYTES = 200;
  const cleaned = rawName
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .replace(/\.{2,}/g, '.')
    .trim();
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    return fallback;
  }
  const dotIdx = cleaned.lastIndexOf('.');
  if (dotIdx > 0 && dotIdx < cleaned.length - 1) {
    const ext = cleaned.slice(dotIdx);
    const extBytes = truncateUtf8Bytes(ext, 32);
    const maxStemBytes = Math.max(1, MAX_UTF8_BYTES - utf8ByteLengthTotal(extBytes));
    const stem = truncateUtf8Bytes(cleaned.slice(0, dotIdx), maxStemBytes).trim();
    const combined = stem ? `${stem}${extBytes}` : fallback;
    return combined === '.' || combined === '..' ? fallback : combined;
  }
  const truncated = truncateUtf8Bytes(cleaned, MAX_UTF8_BYTES).trim();
  return !truncated || truncated === '.' || truncated === '..' ? fallback : truncated;
}

function utf8ByteLengthTotal(input: string): number {
  let used = 0;
  for (let i = 0; i < input.length; ) {
    const cp = input.codePointAt(i);
    if (cp === undefined) break;
    used += utf8ByteLength(cp);
    i += cp > 0xffff ? 2 : 1;
  }
  return used;
}

export function sliceUint8ArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const out = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(out).set(bytes);
  return out;
}

function resolveHttpMethod(rawMethod?: string): rcp.HttpMethod {
  const upper = (rawMethod ?? 'GET').trim().toUpperCase();
  switch (upper) {
    case 'GET':
    case 'HEAD':
    case 'POST':
    case 'PUT':
    case 'DELETE':
    case 'OPTIONS':
      return upper as rcp.HttpMethod;
    case 'PROPFIND':
    case 'MKCOL':
      // WebDAV 扩展方法（受服务端与运行时能力支持约束）
      return upper as rcp.HttpMethod;
    default:
      throw new Error(`不允许的 HTTP 请求方法：${upper}`);
  }
}

const MAX_TOP_BAR_ITEMS = 6;
const MAX_MENU_OPTIONS = 24;
const MAX_ALERT_ACTIONS = 6;
const MAX_ACTION_BAR_ACTIONS = 6;
const MAX_TITLE_LEN = 200;
const MAX_MESSAGE_LEN = 2000;

function parseJsonObject<T>(raw: string): T | null {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    return null;
  }
  try {
    const parsed: Object | null = JSON.parse(raw) as Object | null;
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    return parsed as T;
  } catch (_e) {
    return null;
  }
}

function clampText(raw: string | undefined, maxLen: number): string {
  if (typeof raw !== 'string') {
    return '';
  }
  const trimmed = raw.trim();
  return trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed;
}

function clampTimeout(raw: number | undefined, fallback: number, minMs: number, maxMs: number): number {
  if (raw === undefined || !Number.isFinite(raw)) {
    return fallback;
  }
  const v = Math.floor(raw);
  if (v < minMs) {
    return minMs;
  }
  if (v > maxMs) {
    return maxMs;
  }
  return v;
}

function isSuspiciousNumericHost(host: string): boolean {
  // 拦截纯十进制整数主机（如 2130706433）、十六进制 IP（0x7f000001 / 0x7f.0.0.1）与八进制/省略段 IPv4（0177.0.0.1 / 127.1）
  if (/^\d+$/.test(host) || /^0x[0-9a-f]+$/i.test(host)) {
    return true;
  }
  const parts: string[] = host.split('.');
  if (parts.length >= 2 && parts.length <= 4) {
    let allNumericLike = true;
    let hasOctalOrHex = false;
    for (const part of parts) {
      if (/^0x[0-9a-f]+$/i.test(part)) {
        hasOctalOrHex = true;
      } else if (/^0\d+$/.test(part)) {
        hasOctalOrHex = true;
      } else if (!/^\d+$/.test(part)) {
        allNumericLike = false;
        break;
      }
    }
    if (allNumericLike && (hasOctalOrHex || parts.length < 4)) {
      return true;
    }
  }
  return false;
}

/**
 * 严格解析标准点分十进制 IPv4（4 段 0..255，拒绝前导零八进制、十六进制或省略段）
 */
function parseStrictIpv4Bytes(host: string): Uint8Array | null {
  const parts: string[] = host.split('.');
  if (parts.length !== 4) {
    return null;
  }
  const out = new Uint8Array(4);
  for (let i = 0; i < 4; i += 1) {
    const seg = parts[i];
    if (!/^(?:0|[1-9]\d{0,2})$/.test(seg)) {
      return null;
    }
    const val = Number.parseInt(seg, 10);
    if (Number.isNaN(val) || val < 0 || val > 255) {
      return null;
    }
    out[i] = val;
  }
  return out;
}

function isBlockedIpv4Bytes(bytes: Uint8Array): boolean {
  const o0 = bytes[0];
  const o1 = bytes[1];
  // 0.0.0.0/8（未指定/本机）、127.0.0.0/8（回环）、169.254.0.0/16（链路本地/云元数据）、224.0.0.0/4+（组播/保留）
  if (o0 === 0 || o0 === 127 || o0 >= 224) {
    return true;
  }
  if (o0 === 169 && o1 === 254) {
    return true;
  }
  return false;
}

function isRfc1918Ipv4Bytes(bytes: Uint8Array): boolean {
  const o0 = bytes[0];
  const o1 = bytes[1];
  if (o0 === 10) {
    return true;
  }
  if (o0 === 100 && o1 >= 64 && o1 <= 127) {
    return true; // 100.64.0.0/10 CGNAT / Tailscale
  }
  if (o0 === 172 && o1 >= 16 && o1 <= 31) {
    return true;
  }
  if (o0 === 192 && o1 === 168) {
    return true;
  }
  return false;
}

function parseIpv6GroupList(section: string): number[] | null {
  if (section.length === 0) {
    return [];
  }
  const parts: string[] = section.split(':');
  const groups: number[] = [];
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    if (part.includes('.')) {
      // 仅允许末尾段嵌入点分 IPv4（如 ::127.0.0.1 / ::ffff:127.0.0.1），且严格拒绝八进制/十六进制绕过
      if (i !== parts.length - 1) {
        return null;
      }
      if (isSuspiciousNumericHost(part)) {
        return null;
      }
      const v4 = parseStrictIpv4Bytes(part);
      if (v4 === null) {
        return null;
      }
      groups.push((v4[0] << 8) | v4[1]);
      groups.push((v4[2] << 8) | v4[3]);
    } else {
      if (!/^[0-9a-f]{1,4}$/.test(part)) {
        return null;
      }
      groups.push(Number.parseInt(part, 16));
    }
  }
  return groups;
}

/**
 * 将任意合法 IPv6 字面量（含 :: 零压缩与末尾嵌入 IPv4）规范展开为 16 字节数组
 */
function parseIpv6ToBytes(host: string): Uint8Array | null {
  if (!host || host.includes('%') || host.includes('\\')) {
    return null;
  }
  const lower = host.toLowerCase();
  const doubleColonParts: string[] = lower.split('::');
  if (doubleColonParts.length > 2) {
    return null;
  }

  let fullGroups: number[] = [];
  if (doubleColonParts.length === 2) {
    const leftGroups = parseIpv6GroupList(doubleColonParts[0]);
    const rightGroups = parseIpv6GroupList(doubleColonParts[1]);
    if (leftGroups === null || rightGroups === null) {
      return null;
    }
    const missing = 8 - (leftGroups.length + rightGroups.length);
    if (missing < 1) {
      return null;
    }
    for (const g of leftGroups) {
      fullGroups.push(g);
    }
    for (let z = 0; z < missing; z += 1) {
      fullGroups.push(0);
    }
    for (const g of rightGroups) {
      fullGroups.push(g);
    }
  } else {
    const parsed = parseIpv6GroupList(lower);
    if (parsed === null || parsed.length !== 8) {
      return null;
    }
    fullGroups = parsed;
  }

  if (fullGroups.length !== 8) {
    return null;
  }
  const bytes = new Uint8Array(16);
  for (let i = 0; i < 8; i += 1) {
    bytes[i * 2] = (fullGroups[i] >> 8) & 0xff;
    bytes[i * 2 + 1] = fullGroups[i] & 0xff;
  }
  return bytes;
}

function extractEmbeddedIpv4FromIpv6(bytes: Uint8Array): Uint8Array | null {
  let first8Zero = true;
  for (let i = 0; i < 8; i += 1) {
    if (bytes[i] !== 0) {
      first8Zero = false;
      break;
    }
  }
  // ::ffff:0:0/96 (IPv4-mapped)
  if (
    first8Zero &&
    bytes[8] === 0 &&
    bytes[9] === 0 &&
    bytes[10] === 0xff &&
    bytes[11] === 0xff
  ) {
    return bytes.slice(12, 16);
  }
  // ::ffff:0:0:0/96 (IPv4-translated)
  if (
    first8Zero &&
    bytes[8] === 0xff &&
    bytes[9] === 0xff &&
    bytes[10] === 0 &&
    bytes[11] === 0
  ) {
    return bytes.slice(12, 16);
  }
  // ::0:0/96 (IPv4-compatible, 排除 :: 与 ::1)
  if (
    first8Zero &&
    bytes[8] === 0 &&
    bytes[9] === 0 &&
    bytes[10] === 0 &&
    bytes[11] === 0
  ) {
    const isZero = bytes[12] === 0 && bytes[13] === 0 && bytes[14] === 0 && bytes[15] === 0;
    const isOne = bytes[12] === 0 && bytes[13] === 0 && bytes[14] === 0 && bytes[15] === 1;
    if (!isZero && !isOne) {
      return bytes.slice(12, 16);
    }
  }
  // 64:ff9b::/96 (NAT64 well-known prefix)
  if (
    bytes[0] === 0x00 &&
    bytes[1] === 0x64 &&
    bytes[2] === 0xff &&
    bytes[3] === 0x9b &&
    bytes[4] === 0 &&
    bytes[5] === 0 &&
    bytes[6] === 0 &&
    bytes[7] === 0 &&
    bytes[8] === 0 &&
    bytes[9] === 0 &&
    bytes[10] === 0 &&
    bytes[11] === 0
  ) {
    return bytes.slice(12, 16);
  }
  return null;
}

function isBlockedIpv6Bytes(bytes: Uint8Array): boolean {
  let allZeroFirst15 = true;
  for (let i = 0; i < 15; i += 1) {
    if (bytes[i] !== 0) {
      allZeroFirst15 = false;
      break;
    }
  }
  // :: (未指定) 或 ::1 (回环)
  if (allZeroFirst15 && (bytes[15] === 0 || bytes[15] === 1)) {
    return true;
  }
  // fe80::/10 (链路本地) 与 fec0::/10 (已废弃站点本地)
  if (bytes[0] === 0xfe && ((bytes[1] & 0xc0) === 0x80 || (bytes[1] & 0xc0) === 0xc0)) {
    return true;
  }
  // ff00::/8 (组播)
  if (bytes[0] === 0xff) {
    return true;
  }
  // 任意 IPv4 映射/兼容/翻译/NAT64 地址均复跑 IPv4 CIDR 拦截
  const embeddedV4 = extractEmbeddedIpv4FromIpv6(bytes);
  if (embeddedV4 !== null && isBlockedIpv4Bytes(embeddedV4)) {
    return true;
  }
  return false;
}

function parseAndValidateHttpUrl(rawUrl: string): ParsedHttpUrl {
  if (typeof rawUrl !== 'string' || /[\u0000-\u001f\u007f]/.test(rawUrl)) {
    throw new Error('请求地址包含非法 ASCII 控制字符');
  }
  const trimmed = rawUrl.trim();
  if (trimmed.includes('\\')) {
    throw new Error('请求地址包含非法反斜杠字符');
  }
  const match = /^(https?):\/\/([^/?#]+)([\s\S]*)$/i.exec(trimmed);
  if (!match) {
    throw new Error('仅允许 http:// 或 https:// 协议的请求地址');
  }
  const scheme = match[1].toLowerCase() as 'http' | 'https';
  const authority = match[2];
  const rest = match[3] ?? '';
  if (authority.includes('@')) {
    throw new Error('请求地址不得内嵌账号密码');
  }

  let host = '';
  let parsedPort: number | null = null;
  let isBracketedIpv6 = false;
  if (authority.startsWith('[')) {
    const endBracket = authority.indexOf(']');
    if (endBracket < 0) {
      throw new Error('无效的 IPv6 主机地址');
    }
    host = authority.slice(1, endBracket).toLowerCase();
    const afterBracket = authority.slice(endBracket + 1);
    if (afterBracket.length > 0) {
      if (!/^:\d+$/.test(afterBracket)) {
        throw new Error('请求地址端口号无效');
      }
      const portVal = Number.parseInt(afterBracket.slice(1), 10);
      if (!Number.isFinite(portVal) || portVal < 1 || portVal > 65535) {
        throw new Error('请求地址端口号超出合法范围');
      }
      parsedPort = portVal;
    }
    isBracketedIpv6 = true;
  } else {
    const colonIdx = authority.indexOf(':');
    if (colonIdx >= 0) {
      host = authority.slice(0, colonIdx).toLowerCase();
      const portStr = authority.slice(colonIdx + 1);
      if (!/^\d+$/.test(portStr)) {
        throw new Error('请求地址端口号无效');
      }
      const portVal = Number.parseInt(portStr, 10);
      if (!Number.isFinite(portVal) || portVal < 1 || portVal > 65535) {
        throw new Error('请求地址端口号超出合法范围');
      }
      parsedPort = portVal;
    } else {
      host = authority.toLowerCase();
    }
  }
  // 去除末尾 FQDN 点号（防 localhost. / 127.0.0.1. 绕过）
  host = host.replace(/\.+$/, '');
  if (!host || host.includes('\\')) {
    throw new Error('请求地址缺少有效主机名');
  }

  const defaultPort = scheme === 'https' ? 443 : 80;
  const effectivePort = parsedPort ?? defaultPort;
  const hostLiteral = isBracketedIpv6 ? `[${host}]` : host;
  const portSuffix = effectivePort === defaultPort ? '' : `:${effectivePort}`;
  const origin = `${scheme}://${hostLiteral}${portSuffix}`;
  const normalizedUrl = `${origin}${rest}`;

  if (isBracketedIpv6 || host.includes(':')) {
    const v6Bytes = parseIpv6ToBytes(host);
    if (v6Bytes === null || isBlockedIpv6Bytes(v6Bytes)) {
      throw new Error('已拦截访问非法或本机/链路本地 IPv6 地址的请求');
    }
    return { scheme, host, port: effectivePort, origin, normalizedUrl };
  }

  // 禁止回环域名、非标准进制 IPv4 绕过与回环/未指定/链路本地/云元数据 IPv4
  if (
    host.length > 253 ||
    host.includes('..') ||
    !STRICT_ASCII_HOSTNAME_PATTERN.test(host)
  ) {
    throw new Error('请求地址主机名格式无效');
  }
  if (host === 'localhost' || host.endsWith('.localhost') || isSuspiciousNumericHost(host)) {
    throw new Error('已拦截访问本机回环或非标准数字主机地址的请求');
  }
  const v4Bytes = parseStrictIpv4Bytes(host);
  if (v4Bytes !== null && isBlockedIpv4Bytes(v4Bytes)) {
    throw new Error('已拦截访问本机回环、链路本地或保留网段地址的请求');
  }

  return { scheme, host, port: effectivePort, origin, normalizedUrl };
}

function resolveRedirectUrl(base: ParsedHttpUrl, location: string): string {
  if (typeof location !== 'string' || /[\u0000-\u001f\u007f]/.test(location)) {
    throw new Error('重定向响应包含非法 ASCII 控制字符');
  }
  const loc = location.trim();
  if (!loc) {
    throw new Error('重定向响应缺少目标地址');
  }
  if (/^https?:\/\//i.test(loc)) {
    return loc;
  }
  if (loc.startsWith('//')) {
    return `${base.scheme}:${loc}`;
  }
  const tail = base.normalizedUrl.slice(base.origin.length);
  const hashIdx = tail.indexOf('#');
  const tailNoHash = hashIdx >= 0 ? tail.slice(0, hashIdx) : tail;
  const queryIdx = tailNoHash.indexOf('?');
  const basePath = queryIdx >= 0 ? tailNoHash.slice(0, queryIdx) : tailNoHash;
  if (loc.startsWith('/')) {
    return `${base.origin}${loc}`;
  }
  if (loc.startsWith('?')) {
    return `${base.origin}${basePath || '/'}${loc}`;
  }
  if (loc.startsWith('#')) {
    return `${base.origin}${tailNoHash || '/'}${loc}`;
  }
  const normalizedPath = basePath || '/';
  const lastSlash = normalizedPath.lastIndexOf('/');
  const dir = lastSlash >= 0 ? normalizedPath.slice(0, lastSlash + 1) : '/';
  return `${base.origin}${dir}${loc}`;
}

function sanitizeStringHeaders(rawHeaders?: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  if (!rawHeaders || typeof rawHeaders !== 'object' || Array.isArray(rawHeaders)) {
    return out;
  }
  const keys = Object.keys(rawHeaders);
  for (const key of keys) {
    const val = rawHeaders[key];
    if (
      typeof key !== 'string' ||
      typeof val !== 'string' ||
      !HEADER_NAME_RFC7230_PATTERN.test(key) ||
      /[\r\n\u0000]/.test(val)
    ) {
      continue;
    }
    out[key] = val;
  }
  return out;
}

function stripSensitiveRedirectHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  const keys = Object.keys(headers);
  for (const key of keys) {
    const lower = key.toLowerCase();
    if (lower === 'authorization' || lower === 'proxy-authorization' || lower === 'cookie') {
      continue;
    }
    out[key] = headers[key];
  }
  return out;
}

function stripBodyRedirectHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  const keys = Object.keys(headers);
  for (const key of keys) {
    const lower = key.toLowerCase();
    if (lower === 'content-length' || lower === 'content-type') {
      continue;
    }
    out[key] = headers[key];
  }
  return out;
}

function getHeaderCaseInsensitive(headers: Record<string, string>, targetKey: string): string | null {
  const targetLower = targetKey.toLowerCase();
  const keys = Object.keys(headers);
  for (const key of keys) {
    if (key.toLowerCase() === targetLower) {
      return headers[key];
    }
  }
  return null;
}

function toRcpRequestHeaders(headers: Record<string, string>): rcp.RequestHeaders {
  const out: Record<string, string | string[] | undefined> = {};
  const keys = Object.keys(headers);
  for (const key of keys) {
    out[key] = headers[key];
  }
  return out as rcp.RequestHeaders;
}

function isRfc1918OrPrivateHost(host: string): boolean {
  if (host === 'localhost' || host.endsWith('.localhost')) {
    return true;
  }
  const v4Bytes = parseStrictIpv4Bytes(host);
  if (v4Bytes !== null) {
    return isRfc1918Ipv4Bytes(v4Bytes) || isBlockedIpv4Bytes(v4Bytes);
  }
  if (host.includes(':')) {
    const v6Bytes = parseIpv6ToBytes(host);
    if (v6Bytes === null) {
      return false;
    }
    // fc00::/7 (IPv6 ULA 私有地址)
    if ((v6Bytes[0] & 0xfe) === 0xfc || isBlockedIpv6Bytes(v6Bytes)) {
      return true;
    }
    const embeddedV4 = extractEmbeddedIpv4FromIpv6(v6Bytes);
    if (embeddedV4 !== null) {
      return isRfc1918Ipv4Bytes(embeddedV4) || isBlockedIpv4Bytes(embeddedV4);
    }
  }
  return false;
}

function sanitizeMenuOptions(raw: HarmonyTopBarMenuOption[] | undefined): HarmonyTopBarMenuOption[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: HarmonyTopBarMenuOption[] = [];
  for (let i = 0; i < raw.length && out.length < MAX_MENU_OPTIONS; i += 1) {
    const opt = raw[i];
    if (!opt || typeof opt !== 'object') {
      continue;
    }
    const id = clampText(opt.id, 80);
    const title = clampText(opt.title, MAX_TITLE_LEN);
    if (!id || !title) {
      continue;
    }
    const clean: HarmonyTopBarMenuOption = {
      id,
      title,
      icon: opt.icon !== undefined ? clampText(opt.icon, 64) : undefined,
      checked: opt.checked === true,
      destructive: opt.destructive === true,
      dividerBefore: opt.dividerBefore === true,
    };
    out.push(clean);
  }
  return out;
}

function sanitizeTopBarItems(raw: HarmonyTopBarItem[] | undefined): HarmonyTopBarItem[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: HarmonyTopBarItem[] = [];
  for (let i = 0; i < raw.length && out.length < MAX_TOP_BAR_ITEMS; i += 1) {
    const item = raw[i];
    if (!item || typeof item !== 'object') {
      continue;
    }
    const id = clampText(item.id, 80);
    if (!id) {
      continue;
    }
    const clean: HarmonyTopBarItem = {
      id,
      title: item.title !== undefined ? clampText(item.title, MAX_TITLE_LEN) : undefined,
      icon: item.icon !== undefined ? clampText(item.icon, 64) : undefined,
      role: item.role,
      disabled: item.disabled === true,
      loading: item.loading === true,
      menu: Array.isArray(item.menu) ? sanitizeMenuOptions(item.menu) : undefined,
    };
    out.push(clean);
  }
  return out;
}

function sanitizeFloatingActions(raw: HarmonyFloatingBarAction[] | undefined): HarmonyFloatingBarAction[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: HarmonyFloatingBarAction[] = [];
  for (let i = 0; i < raw.length && out.length < MAX_ACTION_BAR_ACTIONS; i += 1) {
    const act = raw[i];
    if (!act || typeof act !== 'object') {
      continue;
    }
    const id = clampText(act.id, 80);
    const title = clampText(act.title, 80);
    if (!id || !title) {
      continue;
    }
    const clean: HarmonyFloatingBarAction = {
      id,
      title,
      icon: act.icon !== undefined ? clampText(act.icon, 64) : undefined,
      role: act.role,
      disabled: act.disabled === true,
      loading: act.loading === true,
    };
    out.push(clean);
  }
  return out;
}

function sanitizeAlertActions(raw: HarmonyAlertAction[] | undefined, maxCount: number): HarmonyAlertAction[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: HarmonyAlertAction[] = [];
  for (let i = 0; i < raw.length && out.length < maxCount; i += 1) {
    const act = raw[i];
    if (!act || typeof act !== 'object') {
      continue;
    }
    const id = clampText(act.id, 80);
    if (!id) {
      continue;
    }
    const clean: HarmonyAlertAction = {
      id,
      title: clampText(act.title, 80),
      style: act.style,
    };
    out.push(clean);
  }
  return out;
}

function hasAuthorizationHeader(headers: Record<string, string>): boolean {
  const keys = Object.keys(headers);
  for (const key of keys) {
    const lower = key.toLowerCase();
    if (lower === 'authorization' || lower === 'proxy-authorization') {
      return true;
    }
  }
  return false;
}

type PromptActionButtonTuple = [
  promptAction.Button,
  promptAction.Button?,
  promptAction.Button?,
  promptAction.Button?,
  promptAction.Button?,
  promptAction.Button?,
];

function buildPromptButtonsTuple(list: promptAction.Button[]): PromptActionButtonTuple {
  const capped = list.slice(0, 6);
  if (capped.length === 1) {
    return [capped[0]];
  }
  if (capped.length === 2) {
    return [capped[0], capped[1]];
  }
  if (capped.length === 3) {
    return [capped[0], capped[1], capped[2]];
  }
  if (capped.length === 4) {
    return [capped[0], capped[1], capped[2], capped[3]];
  }
  if (capped.length === 5) {
    return [capped[0], capped[1], capped[2], capped[3], capped[4]];
  }
  return [capped[0], capped[1], capped[2], capped[3], capped[4], capped[5]];
}

export class NativeHarmonyBridge {
  private readonly controller: webview.WebviewController;
  private readonly base64Helper: util.Base64Helper = new util.Base64Helper();
  private currentLocale: string = 'zh-CN';
  private defaultAlertOkTitle: string = '确定';
  private isDarkTheme: boolean = false;
  private hasExplicitTheme: boolean = false;
  private shellHost: HarmonyShellHost | null = null;
  private notificationPermissionPrompted: boolean = false;
  private readonly activeSuspendRequests: Set<number> = new Set<number>();
  private ocrQueueTail: Promise<void> = Promise.resolve();
  private readonly textEncoder: util.TextEncoder = new util.TextEncoder();
  private readonly textDecoder: util.TextDecoder = util.TextDecoder.create('utf-8', {
    fatal: false,
    ignoreBOM: true,
  });

  constructor(controller: webview.WebviewController) {
    this.controller = controller;
  }

  dispose(): void {
    const ids: number[] = Array.from(this.activeSuspendRequests.values());
    this.activeSuspendRequests.clear();
    if (!canIUse('SystemCapability.ResourceSchedule.BackgroundTaskManager.TransientTask')) {
      for (const id of ids) {
        activeGlobalSuspendRequests.delete(id);
      }
      return;
    }
    for (const id of ids) {
      activeGlobalSuspendRequests.delete(id);
      try {
        backgroundTaskManager.cancelSuspendDelay(id);
      } catch (_err) {
        // 忽略释放时重复取消异常
      }
    }
  }

  setShellHost(host: HarmonyShellHost | null): void {
    this.shellHost = host;
  }

  private getContext(): common.UIAbilityContext | null {
    const ctx = AppStorage.get<common.UIAbilityContext>('abilityContext');
    return ctx ?? null;
  }

  private getMainWindow(): window.Window | null {
    const win = AppStorage.get<window.Window>('mainWindow');
    return win ?? null;
  }

  private isDarkActive(): boolean {
    if (this.hasExplicitTheme) {
      return this.isDarkTheme;
    }
    return AppStorage.get<boolean>('isSystemDark') ?? false;
  }

  emitWebEvent(eventName: string, payloadJson: string): void {
    const safeName = JSON.stringify(eventName);
    const safePayloadArg = JSON.stringify(payloadJson);
    const script =
      `(function(){if(typeof window.__MISTAKE_BOOK_HARMONY_EVENT__==='function'){` +
      `try{window.__MISTAKE_BOOK_HARMONY_EVENT__(${safeName},JSON.parse(${safePayloadArg}));}catch(_e){}}})();`;
    try {
      this.controller.runJavaScript(script).catch((_e: BusinessError) => undefined);
    } catch (_syncErr) {
      // 忽略 WebView 销毁期间同步调用异常
    }
  }

  getPlatformInfo(): string {
    const payload: PlatformInfoPayload = {
      platform: 'harmonyos',
      apiVersion: deviceInfo.sdkApiVersion,
      osFullName: deviceInfo.osFullName,
      nativeShell: true,
    };
    return JSON.stringify(payload);
  }

  setLocale(locale: string): void {
    const trimmed = clampText(locale, 32);
    if (trimmed.length > 0) {
      this.currentLocale = trimmed;
      const cfg: HarmonyLocaleConfigPayload = {
        locale: trimmed,
      };
      this.shellHost?.onLocaleConfigChanged(cfg);
    }
  }

  setLocaleConfig(configJson: string): void {
    const parsed = parseJsonObject<HarmonyLocaleConfigPayload>(configJson);
    if (parsed === null) {
      return;
    }
    const clean: HarmonyLocaleConfigPayload = {
      locale: '',
    };
    const loc = clampText(parsed.locale, 32);
    if (loc.length > 0) {
      this.currentLocale = loc;
      clean.locale = loc;
    }
    const okTitle = clampText(parsed.defaultAlertOkTitle, 40);
    if (okTitle.length > 0) {
      this.defaultAlertOkTitle = okTitle;
      clean.defaultAlertOkTitle = okTitle;
    }
    const saveTitle = clampText(parsed.defaultSaveButtonTitle, 40);
    if (saveTitle.length > 0) {
      clean.defaultSaveButtonTitle = saveTitle;
    }
    if (Array.isArray(parsed.tabTitles) && parsed.tabTitles.length === 3) {
      clean.tabTitles = [
        clampText(parsed.tabTitles[0], 32),
        clampText(parsed.tabTitles[1], 32),
        clampText(parsed.tabTitles[2], 32),
      ];
    }
    if (parsed.tabTopBarCaches && typeof parsed.tabTopBarCaches === 'object' && !Array.isArray(parsed.tabTopBarCaches)) {
      const sanitizedCaches: Record<string, HarmonySetTopBarPayload | null> = {};
      const keys = Object.keys(parsed.tabTopBarCaches);
      for (const k of keys) {
        if (k !== '0' && k !== '1' && k !== '2') {
          continue;
        }
        const entry = parsed.tabTopBarCaches[k];
        if (entry === null || typeof entry !== 'object') {
          sanitizedCaches[k] = null;
          continue;
        }
        const cleanEntry: HarmonySetTopBarPayload = {};
        if (Array.isArray(entry.leftItems)) {
          cleanEntry.leftItems = sanitizeTopBarItems(entry.leftItems);
        }
        if (Array.isArray(entry.rightItems)) {
          cleanEntry.rightItems = sanitizeTopBarItems(entry.rightItems);
        }
        if (entry.centerTitle !== undefined) {
          cleanEntry.centerTitle = clampText(entry.centerTitle, MAX_TITLE_LEN);
        }
        if (entry.centerBadge !== undefined) {
          cleanEntry.centerBadge = clampText(entry.centerBadge, 64);
        }
        sanitizedCaches[k] = cleanEntry;
      }
      clean.tabTopBarCaches = sanitizedCaches;
    }
    this.shellHost?.onLocaleConfigChanged(clean);
  }

  // ==================== 原生导航壳（顶栏 / 底栏 / 悬浮操作栏） ====================

  setTopBar(optionsJson: string): void {
    const payload = parseJsonObject<HarmonySetTopBarPayload>(optionsJson);
    if (payload === null) {
      return;
    }
    const clean: HarmonySetTopBarPayload = {};
    if (payload.tabIndex !== undefined && Number.isFinite(payload.tabIndex)) {
      const idx = Math.floor(payload.tabIndex);
      if (idx >= 0 && idx <= 2) {
        clean.tabIndex = idx;
      }
    }
    clean.cacheOnly = payload.cacheOnly === true;
    if (typeof payload.animated === 'boolean') {
      clean.animated = payload.animated;
    }
    if (Array.isArray(payload.leftItems)) {
      clean.leftItems = sanitizeTopBarItems(payload.leftItems);
    }
    if (Array.isArray(payload.rightItems)) {
      clean.rightItems = sanitizeTopBarItems(payload.rightItems);
    }
    if (payload.centerTitle !== undefined) {
      clean.centerTitle = clampText(payload.centerTitle, MAX_TITLE_LEN);
    }
    if (payload.centerBadge !== undefined) {
      clean.centerBadge = clampText(payload.centerBadge, 64);
    }
    this.shellHost?.onSetTopBar(clean);
  }

  hideTopBar(optionsJson: string): void {
    const parsed = parseJsonObject<HarmonyHideTopBarPayload>(optionsJson);
    const payload: HarmonyHideTopBarPayload = parsed ?? {};
    this.shellHost?.onHideTopBar(payload);
  }

  setActiveTab(index: number): void {
    if (!Number.isFinite(index)) {
      return;
    }
    const clamped = Math.max(0, Math.min(2, Math.floor(index)));
    this.shellHost?.onSetActiveTab(clamped);
  }

  setTabBarVisible(visible: boolean): void {
    this.shellHost?.onSetTabBarVisible(Boolean(visible));
  }

  setActionBar(optionsJson: string): void {
    const payload = parseJsonObject<HarmonyActionBarPayload>(optionsJson);
    if (payload === null) {
      return;
    }
    const clean: HarmonyActionBarPayload = {
      visible: payload.visible === true,
    };
    if (payload.mode === 'save' || payload.mode === 'actions') {
      clean.mode = payload.mode;
    }
    if (typeof payload.disabled === 'boolean') {
      clean.disabled = payload.disabled;
    }
    if (typeof payload.loading === 'boolean') {
      clean.loading = payload.loading;
    }
    if (payload.title !== undefined) {
      clean.title = clampText(payload.title, MAX_TITLE_LEN);
    }
    if (payload.subtitle !== undefined) {
      clean.subtitle = clampText(payload.subtitle, MAX_TITLE_LEN);
    }
    if (payload.buttonTitle !== undefined) {
      clean.buttonTitle = clampText(payload.buttonTitle, 80);
    }
    if (Array.isArray(payload.actions)) {
      clean.actions = sanitizeFloatingActions(payload.actions);
    }
    if (Array.isArray(payload.subtitleMenu)) {
      clean.subtitleMenu = sanitizeMenuOptions(payload.subtitleMenu);
    }
    this.shellHost?.onSetActionBar(clean);
  }

  // ==================== 原生弹窗 / 操作菜单 / Toast ====================

  showToast(optionsJson: string): void {
    const payload = parseJsonObject<HarmonyToastPayload>(optionsJson);
    if (payload === null) {
      return;
    }
    const msg = clampText(payload.message, MAX_MESSAGE_LEN);
    if (!msg) {
      return;
    }
    const win = this.getMainWindow();
    if (!win) {
      return;
    }
    try {
      const uiContext = win.getUIContext();
      const durationMs = clampTimeout(payload.duration, 2000, 1000, 10000);
      const toastOptions: promptAction.ShowToastOptions = {
        message: msg,
        duration: durationMs,
      };
      uiContext.getPromptAction().showToast(toastOptions);
    } catch (err) {
      const e = err as BusinessError;
      hilog.warn(LOG_DOMAIN, LOG_TAG, 'showToast failed: %{public}s', e.message ?? String(err));
    }
  }

  private resolveActionColor(style?: string): string {
    const dark = this.isDarkActive();
    if (style === 'destructive') {
      return dark ? '#FF664C' : '#E84026';
    }
    if (style === 'cancel') {
      return dark ? '#A1A6AE' : '#666E78';
    }
    return dark ? '#5291FF' : '#0A59F7';
  }

  async presentAlert(optionsJson: string): Promise<string> {
    const payload = parseJsonObject<HarmonyPresentAlertPayload>(optionsJson);
    if (payload === null) {
      const fail: HarmonyAlertResult = { ok: false, actionId: null, error: 'Invalid alert JSON' };
      return JSON.stringify(fail);
    }

    const win = this.getMainWindow();
    if (!win) {
      const fail: HarmonyAlertResult = { ok: false, actionId: null, error: 'MainWindow unavailable' };
      return JSON.stringify(fail);
    }

    const sanitizedActions = sanitizeAlertActions(payload.actions, MAX_ALERT_ACTIONS);
    const rawActions: HarmonyAlertAction[] =
      sanitizedActions.length > 0
        ? sanitizedActions
        : [{ id: 'ok', title: this.defaultAlertOkTitle, style: 'default' }];

    // HarmonyOS showDialog 最佳展示为 1–3 个按钮；超过 3 项自动转交 ActionMenu 防止截断
    if (rawActions.length > 3) {
      return this.presentActionSheet(optionsJson);
    }

    const actions: HarmonyAlertAction[] = rawActions;
    const buttons: promptAction.Button[] = [];
    for (const act of actions) {
      const btn: promptAction.Button = {
        text: clampText(act.title, 80) || this.defaultAlertOkTitle,
        color: this.resolveActionColor(act.style),
      };
      buttons.push(btn);
    }

    let cancelId: string | null = null;
    for (const act of actions) {
      if (act.style === 'cancel') {
        cancelId = act.id;
        break;
      }
    }

    try {
      const uiContext = win.getUIContext();
      const dialogOpts: promptAction.ShowDialogOptions = {
        title: clampText(payload.title, MAX_TITLE_LEN),
        message: clampText(payload.message, MAX_MESSAGE_LEN),
        buttons,
      };
      const res = await uiContext.getPromptAction().showDialog(dialogOpts);
      const picked = actions[res.index];
      const okRes: HarmonyAlertResult = {
        ok: true,
        actionId: picked ? picked.id : cancelId,
      };
      return JSON.stringify(okRes);
    } catch (_e) {
      // 用户点击蒙层或返回手势取消弹窗时按取消项语义返回
      const dismissed: HarmonyAlertResult = {
        ok: true,
        actionId: cancelId,
      };
      return JSON.stringify(dismissed);
    }
  }

  async presentActionSheet(optionsJson: string): Promise<string> {
    const payload = parseJsonObject<HarmonyPresentAlertPayload>(optionsJson);
    if (payload === null) {
      const fail: HarmonyAlertResult = { ok: false, actionId: null, error: 'Invalid sheet JSON' };
      return JSON.stringify(fail);
    }

    const win = this.getMainWindow();
    if (!win) {
      const fail: HarmonyAlertResult = { ok: false, actionId: null, error: 'MainWindow unavailable' };
      return JSON.stringify(fail);
    }

    const rawActions: HarmonyAlertAction[] = sanitizeAlertActions(
      payload.actions,
      MAX_ALERT_ACTIONS + 2,
    );
    const menuActions: HarmonyAlertAction[] = [];
    let cancelId: string | null = null;

    for (const act of rawActions) {
      if (act.style === 'cancel') {
        cancelId = act.id;
        // HarmonyOS ActionMenu 自带底部取消按钮，仅在没有其他选项时保留
        continue;
      }
      if (menuActions.length < MAX_ALERT_ACTIONS) {
        menuActions.push(act);
      }
    }

    if (menuActions.length === 0) {
      const fallbackAct: HarmonyAlertAction = {
        id: cancelId ?? 'ok',
        title: this.defaultAlertOkTitle,
        style: 'default',
      };
      menuActions.push(fallbackAct);
    }

    const buttons: promptAction.Button[] = [];
    for (const act of menuActions) {
      const btn: promptAction.Button = {
        text: clampText(act.title, 80) || this.defaultAlertOkTitle,
        color: this.resolveActionColor(act.style),
      };
      buttons.push(btn);
    }

    const safeTitle = clampText(payload.title, MAX_TITLE_LEN);
    const safeMsg = clampText(payload.message, MAX_MESSAGE_LEN);
    const headerTitle = safeMsg.length > 0 ? `${safeTitle}\n${safeMsg}` : safeTitle;

    try {
      const uiContext = win.getUIContext();
      const menuOpts: promptAction.ActionMenuOptions = {
        title: headerTitle,
        buttons: buildPromptButtonsTuple(buttons),
      };
      const res = await uiContext.getPromptAction().showActionMenu(menuOpts);
      const picked = menuActions[res.index];
      const okRes: HarmonyAlertResult = {
        ok: true,
        actionId: picked ? picked.id : cancelId,
      };
      return JSON.stringify(okRes);
    } catch (_e) {
      const dismissed: HarmonyAlertResult = {
        ok: true,
        actionId: cancelId,
      };
      return JSON.stringify(dismissed);
    }
  }

  // ==================== 批量识图后台本地通知提醒 ====================

  async requestNotificationPermission(): Promise<string> {
    if (!canIUse('SystemCapability.Notification.Notification')) {
      const unsupported: GenericBridgeResponse = { ok: true, granted: false };
      return JSON.stringify(unsupported);
    }
    try {
      const alreadyEnabled = await notificationManager.isNotificationEnabled();
      if (alreadyEnabled) {
        const granted: GenericBridgeResponse = { ok: true, granted: true };
        return JSON.stringify(granted);
      }
      if (this.notificationPermissionPrompted) {
        const skipped: GenericBridgeResponse = { ok: true, granted: false };
        return JSON.stringify(skipped);
      }
      this.notificationPermissionPrompted = true;
      const ctx = this.getContext();
      if (!ctx) {
        const noCtx: GenericBridgeResponse = { ok: true, granted: false };
        return JSON.stringify(noCtx);
      }
      await notificationManager.requestEnableNotification(ctx);
      const enabledAfter = await notificationManager.isNotificationEnabled();
      const res: GenericBridgeResponse = { ok: true, granted: enabledAfter };
      return JSON.stringify(res);
    } catch (_e) {
      const denied: GenericBridgeResponse = { ok: true, granted: false };
      return JSON.stringify(denied);
    }
  }

  async publishLocalNotification(optionsJson: string): Promise<string> {
    if (!canIUse('SystemCapability.Notification.Notification')) {
      const unsupported: HarmonyNotificationResult = {
        ok: true,
        delivered: false,
        reason: 'unsupported',
      };
      return JSON.stringify(unsupported);
    }

    const payload = parseJsonObject<HarmonyNotificationPayload>(optionsJson);
    if (payload === null) {
      const bad: HarmonyNotificationResult = {
        ok: false,
        delivered: false,
        error: 'Invalid notification JSON',
      };
      return JSON.stringify(bad);
    }

    const title = clampText(payload.title, MAX_TITLE_LEN);
    const text = clampText(payload.text, MAX_MESSAGE_LEN);
    if (!title && !text) {
      const empty: HarmonyNotificationResult = {
        ok: true,
        delivered: false,
        reason: 'empty',
      };
      return JSON.stringify(empty);
    }

    const onlyBg = payload.onlyWhenBackground !== false;
    const isForeground = AppStorage.get<boolean>('isAppForeground') ?? true;
    if (onlyBg && isForeground) {
      const fgSkip: HarmonyNotificationResult = {
        ok: true,
        delivered: false,
        reason: 'foreground',
      };
      return JSON.stringify(fgSkip);
    }

    try {
      const enabled = await notificationManager.isNotificationEnabled();
      if (!enabled) {
        const noPerm: HarmonyNotificationResult = {
          ok: true,
          delivered: false,
          reason: 'permission_denied',
        };
        return JSON.stringify(noPerm);
      }

      const normalContent: notificationManager.NotificationBasicContent = {
        title: title || text,
        text: text || title,
      };
      const content: notificationManager.NotificationContent = {
        notificationContentType: notificationManager.ContentType.NOTIFICATION_CONTENT_BASIC_TEXT,
        normal: normalContent,
      };
      const notifId =
        payload.id && Number.isFinite(payload.id)
          ? Math.floor(payload.id)
          : DEFAULT_CAPTURE_NOTIFICATION_ID;
      const request: notificationManager.NotificationRequest = {
        id: notifId,
        notificationSlotType: notificationManager.SlotType.SOCIAL_COMMUNICATION,
        content,
      };
      await notificationManager.publish(request);

      const okRes: HarmonyNotificationResult = {
        ok: true,
        delivered: true,
      };
      return JSON.stringify(okRes);
    } catch (err) {
      const e = err as BusinessError;
      hilog.warn(
        LOG_DOMAIN,
        LOG_TAG,
        'publishLocalNotification failed: %{public}s',
        e.message ?? String(err),
      );
      const fail: HarmonyNotificationResult = {
        ok: true,
        delivered: false,
        reason: 'publish_failed',
        error: e.message ?? String(err),
      };
      return JSON.stringify(fail);
    }
  }

  private getDefaultPdfName(): string {
    if (this.currentLocale.toLowerCase().startsWith('en')) {
      return 'MistakeBook-Worksheet';
    }
    if (this.currentLocale === 'zh-HK' || this.currentLocale === 'zh-TW') {
      return '錯題鞏固練習卷';
    }
    return '错题巩固练习卷';
  }

  vibrate(style: string): void {
    if (!canIUse('SystemCapability.Sensors.MiscDevice')) {
      return;
    }
    let effectId = 'haptic.effect.soft';
    let intensity = 55;
    switch (style) {
      case 'medium':
        effectId = 'haptic.effect.sharp';
        intensity = 72;
        break;
      case 'selection':
        effectId = 'haptic.effect.soft';
        intensity = 42;
        break;
      case 'success':
        effectId = 'haptic.effect.sharp';
        intensity = 80;
        break;
      case 'warning':
        effectId = 'haptic.effect.hard';
        intensity = 90;
        break;
      case 'light':
      default:
        effectId = 'haptic.effect.soft';
        intensity = 50;
        break;
    }

    try {
      const effect: vibrator.VibratePreset = {
        type: 'preset',
        effectId,
        count: 1,
        intensity,
      };
      const attr: vibrator.VibrateAttribute = {
        usage: 'touch',
      };
      vibrator.startVibration(effect, attr, (err: BusinessError) => {
        if (err) {
          hilog.debug(LOG_DOMAIN, LOG_TAG, 'startVibration skipped: %{public}s', err.message);
        }
      });
    } catch (_e) {
      // 无马达设备或系统限制时静默降级
    }
  }

  setSystemBarStyle(isDark: boolean): void {
    this.isDarkTheme = Boolean(isDark);
    this.hasExplicitTheme = true;
    this.shellHost?.onThemeDarkChanged(this.isDarkTheme);
    const win = this.getMainWindow();
    if (!win) {
      AppStorage.setOrCreate(PENDING_SYSTEM_BAR_DARK_KEY, this.isDarkTheme);
      return;
    }
    AppStorage.delete(PENDING_SYSTEM_BAR_DARK_KEY);
    applySystemBarStyle(win, this.isDarkTheme);
  }

  exitApp(): void {
    const ctx = this.getContext();
    if (!ctx) {
      return;
    }
    ctx.terminateSelf().catch((err: BusinessError) => {
      hilog.warn(LOG_DOMAIN, LOG_TAG, 'terminateSelf failed: %{public}s', err.message);
    });
  }

  async exportPdf(optionsJson: string): Promise<string> {
    const ctx = this.getContext();
    if (!ctx) {
      const fail: ExportPdfResponse = { ok: false, error: 'UIAbilityContext 未就绪' };
      return JSON.stringify(fail);
    }

    const parsedReq = parseJsonObject<ExportPdfRequest>(optionsJson);
    const req: ExportPdfRequest = parsedReq ?? {};

    const fallbackName = this.getDefaultPdfName();
    const baseName = sanitizeFileName(req.filename ?? fallbackName, fallbackName);
    const fileName = baseName.toLowerCase().endsWith('.pdf') ? baseName : `${baseName}.pdf`;
    const dims = resolvePaperInches(req.paperSize, req.contentHeightMm);

    const pdfConfig: webview.PdfConfiguration = {
      width: dims.width,
      height: dims.height,
      marginTop: 0,
      marginBottom: 0,
      marginRight: 0,
      marginLeft: 0,
      shouldPrintBackground: true,
    };

    try {
      const pdfData: webview.PdfData = await this.controller.createPdf(pdfConfig);
      const pdfBytes: Uint8Array = pdfData.pdfArrayBuffer();
      const filePath = `${ctx.cacheDir}/${fileName}`;

      const file = fileIo.openSync(
        filePath,
        fileIo.OpenMode.READ_WRITE | fileIo.OpenMode.CREATE | fileIo.OpenMode.TRUNC,
      );
      try {
        fileIo.writeSync(file.fd, sliceUint8ArrayBuffer(pdfBytes));
      } finally {
        fileIo.closeSync(file);
      }

      await this.presentShareSheet(ctx, filePath, 'application/pdf', fileName);

      const okRes: ExportPdfResponse = {
        ok: true,
        fileName,
      };
      return JSON.stringify(okRes);
    } catch (err) {
      const e = err as BusinessError;
      const fail: ExportPdfResponse = {
        ok: false,
        error: e.message ?? String(err),
      };
      return JSON.stringify(fail);
    }
  }

  async writeCacheFileChunk(fileName: string, base64Data: string, append: boolean): Promise<string> {
    const ctx = this.getContext();
    if (!ctx) {
      const fail: GenericBridgeResponse = { ok: false, error: 'UIAbilityContext 未就绪' };
      return JSON.stringify(fail);
    }

    try {
      const safeName = sanitizeFileName(fileName, 'backup.zip');
      const filePath = `${ctx.cacheDir}/${safeName}`;
      const mode = append
        ? fileIo.OpenMode.READ_WRITE | fileIo.OpenMode.CREATE | fileIo.OpenMode.APPEND
        : fileIo.OpenMode.READ_WRITE | fileIo.OpenMode.CREATE | fileIo.OpenMode.TRUNC;

      const file = fileIo.openSync(filePath, mode);
      try {
        if (base64Data.length > 0) {
          const bytes: Uint8Array = this.base64Helper.decodeSync(base64Data);
          fileIo.writeSync(file.fd, sliceUint8ArrayBuffer(bytes));
        }
      } finally {
        fileIo.closeSync(file);
      }

      const res: GenericBridgeResponse = { ok: true, fileName: safeName };
      return JSON.stringify(res);
    } catch (err) {
      const e = err as BusinessError;
      const fail: GenericBridgeResponse = { ok: false, error: e.message ?? String(err) };
      return JSON.stringify(fail);
    }
  }

  async writeCacheTextFile(fileName: string, textContent: string): Promise<string> {
    const ctx = this.getContext();
    if (!ctx) {
      const fail: GenericBridgeResponse = { ok: false, error: 'UIAbilityContext 未就绪' };
      return JSON.stringify(fail);
    }

    try {
      const safeName = sanitizeFileName(fileName, 'mistake-book-log.txt');
      const filePath = `${ctx.cacheDir}/${safeName}`;
      const file = fileIo.openSync(
        filePath,
        fileIo.OpenMode.READ_WRITE | fileIo.OpenMode.CREATE | fileIo.OpenMode.TRUNC,
      );
      try {
        fileIo.writeSync(file.fd, textContent);
      } finally {
        fileIo.closeSync(file);
      }

      const res: GenericBridgeResponse = { ok: true, fileName: safeName };
      return JSON.stringify(res);
    } catch (err) {
      const e = err as BusinessError;
      const fail: GenericBridgeResponse = { ok: false, error: e.message ?? String(err) };
      return JSON.stringify(fail);
    }
  }

  async shareCacheFile(fileName: string, mimeType: string, title: string): Promise<string> {
    const ctx = this.getContext();
    if (!ctx) {
      const fail: GenericBridgeResponse = { ok: false, error: 'UIAbilityContext 未就绪' };
      return JSON.stringify(fail);
    }

    try {
      const safeName = sanitizeFileName(fileName, 'export.bin');
      const filePath = `${ctx.cacheDir}/${safeName}`;
      if (!fileIo.accessSync(filePath)) {
        const missing: GenericBridgeResponse = { ok: false, error: '待分享的缓存文件不存在' };
        return JSON.stringify(missing);
      }
      await this.presentShareSheet(ctx, filePath, mimeType, title || safeName);
      const res: GenericBridgeResponse = { ok: true, fileName: safeName };
      return JSON.stringify(res);
    } catch (err) {
      const e = err as BusinessError;
      const fail: GenericBridgeResponse = { ok: false, error: e.message ?? String(err) };
      return JSON.stringify(fail);
    }
  }

  async cleanupCacheFiles(prefix: string, maxAgeMs: number): Promise<string> {
    const ctx = this.getContext();
    if (!ctx) {
      const fail: GenericBridgeResponse = { ok: false, error: 'UIAbilityContext 未就绪' };
      return JSON.stringify(fail);
    }

    if (
      !prefix ||
      prefix.length < 4 ||
      prefix.includes('/') ||
      prefix.includes('\\') ||
      prefix.includes('..')
    ) {
      const invalidPrefix: GenericBridgeResponse = { ok: false, error: '非法的缓存清理前缀' };
      return JSON.stringify(invalidPrefix);
    }
    if (!Number.isFinite(maxAgeMs)) {
      const invalidAge: GenericBridgeResponse = { ok: false, error: '非法的缓存清理时长' };
      return JSON.stringify(invalidAge);
    }

    let deletedCount = 0;
    try {
      const files: string[] = fileIo.listFileSync(ctx.cacheDir);
      const nowSec = Math.floor(Date.now() / 1000);
      const maxAgeSec = Math.max(60, Math.floor(maxAgeMs / 1000));
      for (const name of files) {
        if (!name.startsWith(prefix)) {
          continue;
        }
        const fullPath = `${ctx.cacheDir}/${name}`;
        try {
          const stat = fileIo.statSync(fullPath);
          if (stat.isFile() && nowSec - stat.mtime >= maxAgeSec) {
            fileIo.unlinkSync(fullPath);
            deletedCount += 1;
          }
        } catch (_e) {
          // 忽略单个文件清理失败
        }
      }
      const res: GenericBridgeResponse = {
        ok: true,
        deletedCount: deletedCount + sweepStaleCacheSubdirs(ctx, maxAgeSec),
      };
      return JSON.stringify(res);
    } catch (err) {
      const e = err as BusinessError;
      const fail: GenericBridgeResponse = { ok: false, error: e.message ?? String(err) };
      return JSON.stringify(fail);
    }
  }

  async httpRequest(optionsJson: string): Promise<string> {
    const req = parseJsonObject<NativeHttpRequest>(optionsJson);
    if (req === null) {
      const bad: NativeHttpResponse = {
        ok: false,
        status: 0,
        headers: {},
        data: '',
        isBase64: false,
        error: '无效的 HTTP 请求 JSON',
      };
      return JSON.stringify(bad);
    }

    let session: rcp.Session | null = null;
    try {
      session = rcp.createSession();
      let currentUrl = req.url;
      let currentMethod: rcp.HttpMethod = resolveHttpMethod(req.method);
      let currentHeaders = sanitizeStringHeaders(req.headers);

      const wantBinary = req.responseType === 'blob';
      let currentBody: string | ArrayBuffer | undefined = undefined;
      if (req.body !== undefined) {
        if (req.isBase64Body) {
          currentBody = sliceUint8ArrayBuffer(this.base64Helper.decodeSync(req.body));
        } else {
          currentBody = req.body;
        }
      }

      const connectTimeoutMs = clampTimeout(req.connectTimeout, 20000, 1000, 60000);
      const readTimeoutMs = clampTimeout(req.readTimeout, 60000, 1000, 180000);
      let initialIsPrivate = false;

      for (let hop = 0; hop <= MAX_HTTP_REDIRECTS; hop += 1) {
        const parsedUrl = parseAndValidateHttpUrl(currentUrl);
        if (hop === 0) {
          initialIsPrivate = isRfc1918OrPrivateHost(parsedUrl.host);
        } else if (!initialIsPrivate && isRfc1918OrPrivateHost(parsedUrl.host)) {
          throw new Error('已拦截公网请求重定向至内网或保留地址');
        }
        if (
          parsedUrl.scheme === 'http' &&
          hasAuthorizationHeader(currentHeaders) &&
          !isRfc1918OrPrivateHost(parsedUrl.host)
        ) {
          throw new Error('禁止通过明文 http:// 向公网主机发送 Authorization 凭据');
        }

        let responseAbortedForSize = false;
        let receivedBytes = 0;
        let activeReq: rcp.Request | null = null;
        const activeSession = session;
        const eventsHandler: rcp.HttpEventsHandler = {
          onHeaderReceive: (headers: rcp.ResponseHeaders): void => {
            if (!headers || typeof headers !== 'object') {
              return;
            }
            let lenText: string | undefined = undefined;
            const keys = Object.keys(headers);
            for (const key of keys) {
              if (key.toLowerCase() === 'content-length') {
                const rawLen = (headers as Record<string, string | string[] | undefined>)[key];
                lenText = Array.isArray(rawLen) ? rawLen[0] : rawLen;
                break;
              }
            }
            if (typeof lenText === 'string') {
              const parsedLen = Number.parseInt(lenText.trim(), 10);
              if (Number.isFinite(parsedLen) && parsedLen > MAX_HTTP_RESPONSE_BYTES) {
                responseAbortedForSize = true;
                if (activeSession !== null && activeReq !== null) {
                  try {
                    activeSession.cancel(activeReq);
                  } catch (_cancelErr) {
                    // 忽略取消异常
                  }
                }
              }
            }
          },
          onDataReceive: (incomingData: ArrayBuffer): number => {
            const chunkLen = incomingData ? incomingData.byteLength : 0;
            receivedBytes += chunkLen;
            if (receivedBytes > MAX_HTTP_RESPONSE_BYTES) {
              responseAbortedForSize = true;
              if (activeSession !== null && activeReq !== null) {
                try {
                  activeSession.cancel(activeReq);
                } catch (_cancelErr) {
                  // 忽略取消异常
                }
              }
              return 0;
            }
            return chunkLen;
          },
        };
        const tracingCfg: rcp.TracingConfiguration = {
          httpEventsHandler: eventsHandler,
        };
        const transferCfg: rcp.TransferConfiguration = {
          autoRedirect: false,
          timeout: {
            connectMs: connectTimeoutMs,
            transferMs: readTimeoutMs,
          },
        };
        const reqCfg: rcp.Configuration = {
          transfer: transferCfg,
          tracing: tracingCfg,
        };
        const rcpReq = new rcp.Request(
          parsedUrl.normalizedUrl,
          currentMethod,
          toRcpRequestHeaders(currentHeaders),
          currentBody,
          undefined,
          undefined,
          reqCfg,
        );
        activeReq = rcpReq;

        const resp = await session.fetch(rcpReq);
        if (responseAbortedForSize) {
          throw new Error('HTTP 响应体积超过 20 MB 安全上限');
        }
        const headerMap: Record<string, string> = {};
        if (resp.headers && typeof resp.headers === 'object') {
          const respHeaders = resp.headers as Record<string, string | string[] | undefined>;
          const headerKeys = Object.keys(respHeaders);
          for (const key of headerKeys) {
            const val = respHeaders[key];
            if (Array.isArray(val)) {
              headerMap[key] = val.join(', ');
            } else if (val !== undefined) {
              headerMap[key] = String(val);
            }
          }
        }

        const statusCode = resp.statusCode;
        const isRedirect =
          statusCode === 301 ||
          statusCode === 302 ||
          statusCode === 303 ||
          statusCode === 307 ||
          statusCode === 308;
        const locationHeader = isRedirect
          ? getHeaderCaseInsensitive(headerMap, 'location')
          : null;

        if (isRedirect && locationHeader !== null && locationHeader.trim().length > 0) {
          if (hop >= MAX_HTTP_REDIRECTS) {
            throw new Error('HTTP 重定向次数超过上限');
          }
          const nextRawUrl = resolveRedirectUrl(parsedUrl, locationHeader);
          const nextParsed = parseAndValidateHttpUrl(nextRawUrl);
          if (!initialIsPrivate && isRfc1918OrPrivateHost(nextParsed.host)) {
            throw new Error('已拦截公网请求重定向至内网或保留地址');
          }
          if (
            nextParsed.origin !== parsedUrl.origin ||
            (parsedUrl.scheme === 'https' && nextParsed.scheme === 'http')
          ) {
            currentHeaders = stripSensitiveRedirectHeaders(currentHeaders);
          }
          if (
            (statusCode === 303 && currentMethod !== 'HEAD') ||
            ((statusCode === 301 || statusCode === 302) && currentMethod === 'POST')
          ) {
            currentMethod = 'GET';
            currentBody = undefined;
            currentHeaders = stripBodyRedirectHeaders(currentHeaders);
          }
          currentUrl = nextParsed.normalizedUrl;
          continue;
        }

        if (resp.body && resp.body.byteLength > MAX_HTTP_RESPONSE_BYTES) {
          throw new Error('HTTP 响应体积超过 20 MB 安全上限');
        }

        let dataStr = '';
        if (wantBinary) {
          if (resp.body && resp.body.byteLength > 0) {
            dataStr = this.base64Helper.encodeToStringSync(new Uint8Array(resp.body));
          }
        } else {
          const textVal = resp.toString();
          dataStr = textVal !== null ? textVal : '';
          if (dataStr.length > MAX_HTTP_RESPONSE_BYTES) {
            throw new Error('HTTP 响应体积超过 20 MB 安全上限');
          }
        }

        const okRes: NativeHttpResponse = {
          ok: true,
          status: statusCode,
          headers: headerMap,
          data: dataStr,
          isBase64: wantBinary,
          finalUrl: parsedUrl.normalizedUrl,
        };
        return JSON.stringify(okRes);
      }

      throw new Error('HTTP 重定向次数超过上限');
    } catch (err) {
      const e = err as BusinessError;
      const fail: NativeHttpResponse = {
        ok: false,
        status: 0,
        headers: {},
        data: '',
        isBase64: false,
        error: e.message ?? String(err),
      };
      return JSON.stringify(fail);
    } finally {
      if (session !== null) {
        try {
          session.close();
        } catch (_e) {
          // 忽略会话关闭异常
        }
      }
    }
  }

  private async presentShareSheet(
    ctx: common.UIAbilityContext,
    filePath: string,
    mimeType: string,
    title: string,
  ): Promise<void> {
    const utdType =
      utd.getUniformDataTypeByMIMEType(mimeType) || utd.UniformDataType.FILE;
    const uri = fileUri.getUriFromPath(filePath);
    const sharedRecord: systemShare.SharedRecord = {
      utd: utdType,
      uri,
      title,
    };
    const shareData = new systemShare.SharedData(sharedRecord);
    const shareController = new systemShare.ShareController(shareData);
    const shareOptions: systemShare.ShareControllerOptions = {
      selectionMode: systemShare.SelectionMode.SINGLE,
      previewMode: systemShare.SharePreviewMode.DETAIL,
    };
    await shareController.show(ctx, shareOptions);
  }

  // ==================== 原生安全密钥库（@kit.AssetStoreKit） ====================

  async setSecureSecret(key: string, value: string): Promise<string> {
    if (!isValidSecretKey(key)) {
      const badKey: HarmonySecretResponse = {
        supported: true,
        ok: false,
        error: 'Invalid secret key format',
      };
      return JSON.stringify(badKey);
    }
    if (typeof value !== 'string') {
      const badVal: HarmonySecretResponse = {
        supported: true,
        ok: false,
        error: 'Invalid secret value',
      };
      return JSON.stringify(badVal);
    }
    if (!canIUse('SystemCapability.Security.Asset')) {
      const unsupported: HarmonySecretResponse = {
        supported: false,
        ok: false,
        error: 'AssetStoreKit unavailable on this device',
      };
      return JSON.stringify(unsupported);
    }

    const aliasBytes: Uint8Array = this.textEncoder.encodeInto(key);
    const secretBytes: Uint8Array = this.textEncoder.encodeInto(value);
    try {
      if (secretBytes.byteLength === 0 || secretBytes.byteLength > MAX_SECRET_UTF8_BYTES) {
        const badLen: HarmonySecretResponse = {
          supported: true,
          ok: false,
          error: 'Secret value byte length out of range (1..1024)',
        };
        return JSON.stringify(badLen);
      }

      const attr: asset.AssetMap = new Map<asset.Tag, asset.Value>();
      attr.set(asset.Tag.ALIAS, aliasBytes);
      attr.set(asset.Tag.SECRET, secretBytes);
      attr.set(asset.Tag.ACCESSIBILITY, asset.Accessibility.DEVICE_FIRST_UNLOCKED);
      attr.set(asset.Tag.CONFLICT_RESOLUTION, asset.ConflictResolution.OVERWRITE);
      await asset.add(attr);

      const okRes: HarmonySecretResponse = {
        supported: true,
        ok: true,
      };
      return JSON.stringify(okRes);
    } catch (err) {
      const e = err as BusinessError;
      const code = typeof e.code === 'number' ? e.code : -1;
      const supported = !isUnsupportedCapabilityCode(code);
      hilog.warn(LOG_DOMAIN, LOG_TAG, 'setSecureSecret failed: code=%{public}d', code);
      const fail: HarmonySecretResponse = {
        supported,
        ok: false,
        errorCode: code,
        error: supported ? 'Failed to store secret in AssetStore' : 'AssetStore unsupported',
      };
      return JSON.stringify(fail);
    } finally {
      zeroOutBytes(secretBytes);
    }
  }

  async getSecureSecret(key: string): Promise<string> {
    if (!isValidSecretKey(key)) {
      const badKey: HarmonySecretResponse = {
        supported: true,
        ok: false,
        error: 'Invalid secret key format',
      };
      return JSON.stringify(badKey);
    }
    if (!canIUse('SystemCapability.Security.Asset')) {
      const unsupported: HarmonySecretResponse = {
        supported: false,
        ok: false,
        error: 'AssetStoreKit unavailable on this device',
      };
      return JSON.stringify(unsupported);
    }

    const aliasBytes: Uint8Array = this.textEncoder.encodeInto(key);
    let rawSecretBytes: Uint8Array | null = null;
    let copiedSecret: Uint8Array | null = null;
    try {
      const query: asset.AssetMap = new Map<asset.Tag, asset.Value>();
      query.set(asset.Tag.ALIAS, aliasBytes);
      query.set(asset.Tag.RETURN_TYPE, asset.ReturnType.ALL);
      const rows: Array<asset.AssetMap> = await asset.query(query);
      if (!rows || rows.length === 0) {
        const missing: HarmonySecretResponse = {
          supported: true,
          ok: true,
          found: false,
        };
        return JSON.stringify(missing);
      }
      const rawVal: asset.Value | undefined = rows[0].get(asset.Tag.SECRET);
      if (!(rawVal instanceof Uint8Array)) {
        const empty: HarmonySecretResponse = {
          supported: true,
          ok: true,
          found: false,
        };
        return JSON.stringify(empty);
      }
      rawSecretBytes = rawVal;
      copiedSecret = new Uint8Array(rawVal.byteLength);
      copiedSecret.set(rawVal);
      const decoded = this.textDecoder.decodeToString(copiedSecret);
      const okRes: HarmonySecretResponse = {
        supported: true,
        ok: true,
        found: true,
        value: decoded,
      };
      return JSON.stringify(okRes);
    } catch (err) {
      const e = err as BusinessError;
      const code = typeof e.code === 'number' ? e.code : -1;
      if (code === ASSET_ERR_NOT_FOUND) {
        const missing: HarmonySecretResponse = {
          supported: true,
          ok: true,
          found: false,
        };
        return JSON.stringify(missing);
      }
      const supported = !isUnsupportedCapabilityCode(code);
      hilog.warn(LOG_DOMAIN, LOG_TAG, 'getSecureSecret failed: code=%{public}d', code);
      const fail: HarmonySecretResponse = {
        supported,
        ok: false,
        errorCode: code,
        error: supported ? 'Failed to read secret from AssetStore' : 'AssetStore unsupported',
      };
      return JSON.stringify(fail);
    } finally {
      if (rawSecretBytes !== null) {
        zeroOutBytes(rawSecretBytes);
      }
      if (copiedSecret !== null) {
        zeroOutBytes(copiedSecret);
      }
    }
  }

  async deleteSecureSecret(key: string): Promise<string> {
    if (!isValidSecretKey(key)) {
      const badKey: HarmonySecretResponse = {
        supported: true,
        ok: false,
        error: 'Invalid secret key format',
      };
      return JSON.stringify(badKey);
    }
    if (!canIUse('SystemCapability.Security.Asset')) {
      const unsupported: HarmonySecretResponse = {
        supported: false,
        ok: false,
        error: 'AssetStoreKit unavailable on this device',
      };
      return JSON.stringify(unsupported);
    }

    const aliasBytes: Uint8Array = this.textEncoder.encodeInto(key);
    try {
      const query: asset.AssetMap = new Map<asset.Tag, asset.Value>();
      query.set(asset.Tag.ALIAS, aliasBytes);
      await asset.remove(query);
      const okRes: HarmonySecretResponse = {
        supported: true,
        ok: true,
      };
      return JSON.stringify(okRes);
    } catch (err) {
      const e = err as BusinessError;
      const code = typeof e.code === 'number' ? e.code : -1;
      if (code === ASSET_ERR_NOT_FOUND) {
        const okMissing: HarmonySecretResponse = {
          supported: true,
          ok: true,
        };
        return JSON.stringify(okMissing);
      }
      const supported = !isUnsupportedCapabilityCode(code);
      hilog.warn(LOG_DOMAIN, LOG_TAG, 'deleteSecureSecret failed: code=%{public}d', code);
      const fail: HarmonySecretResponse = {
        supported,
        ok: false,
        errorCode: code,
        error: supported ? 'Failed to remove secret from AssetStore' : 'AssetStore unsupported',
      };
      return JSON.stringify(fail);
    }
  }

  // ==================== 原生相册选择器（@kit.MediaLibraryKit） ====================

  async pickPhotos(optionsJson: string): Promise<string> {
    const ctx = this.getContext();
    if (!ctx) {
      const fail: HarmonyPickPhotosResponse = {
        cancelled: false,
        images: [],
        supported: true,
        error: 'UIAbilityContext 未就绪',
      };
      return JSON.stringify(fail);
    }

    const parsed = parseJsonObject<HarmonyPickPhotosRequest>(optionsJson);
    const multiple = parsed?.multiple !== false;
    const requestedMax =
      parsed?.maxCount !== undefined && Number.isFinite(parsed.maxCount)
        ? Math.floor(parsed.maxCount)
        : MAX_PICKED_IMAGES;
    const maxCount = multiple ? Math.max(1, Math.min(requestedMax, MAX_PICKED_IMAGES)) : 1;

    try {
      const photoOptions = new photoAccessHelper.PhotoSelectOptions();
      photoOptions.MIMEType = photoAccessHelper.PhotoViewMIMETypes.IMAGE_TYPE;
      photoOptions.maxSelectNumber = maxCount;
      const photoPicker = new photoAccessHelper.PhotoViewPicker();
      const result = await photoPicker.select(photoOptions);
      const uris: string[] = result.photoUris ?? [];
      if (uris.length === 0) {
        const cancelled: HarmonyPickPhotosResponse = {
          cancelled: true,
          images: [],
          supported: true,
        };
        return JSON.stringify(cancelled);
      }

      const batchId = generateSafeBatchId();
      const images: HarmonyPickedPhotoItem[] = [];
      const limit = Math.min(uris.length, maxCount);
      for (let i = 0; i < limit; i += 1) {
        const copied = copyImageUriToSandboxSubdir(
          ctx,
          PICKED_PHOTOS_SUBDIR,
          batchId,
          uris[i],
          i,
        );
        if (copied !== null) {
          images.push(copied);
        }
      }

      const response: HarmonyPickPhotosResponse = {
        cancelled: images.length === 0,
        images,
        supported: true,
      };
      return JSON.stringify(response);
    } catch (err) {
      const e = err as BusinessError;
      const code = typeof e.code === 'number' ? e.code : -1;
      const supported = !isUnsupportedCapabilityCode(code);
      hilog.warn(LOG_DOMAIN, LOG_TAG, 'pickPhotos failed: %{public}s', e.message ?? String(err));
      const fail: HarmonyPickPhotosResponse = {
        cancelled: false,
        images: [],
        supported,
        error: e.message ?? String(err),
      };
      return JSON.stringify(fail);
    }
  }

  // ==================== 折叠屏折痕检测（@kit.ArkUI display） ====================

  getFoldCreaseInfo(): string {
    const cached = AppStorage.get<string>(APP_STORAGE_FOLD_CREASE_JSON);
    if (cached && cached.trim().length > 0) {
      return cached;
    }
    const info = readCurrentFoldCreaseInfo();
    const json = JSON.stringify(info);
    AppStorage.setOrCreate(APP_STORAGE_FOLD_CREASE_JSON, json);
    return json;
  }

  // ==================== 外部分享图片队列消费 ====================

  consumePendingSharedImages(): string {
    const raw = AppStorage.get<string>(APP_STORAGE_PENDING_SHARED_JSON) ?? '[]';
    AppStorage.setOrCreate(APP_STORAGE_PENDING_SHARED_JSON, '[]');
    let parsed: HarmonySharedImageItem[] = [];
    try {
      const candidate: Object | null = JSON.parse(raw) as Object | null;
      if (Array.isArray(candidate)) {
        const rawArr = candidate as HarmonySharedImageItem[];
        for (const item of rawArr) {
          if (item && typeof item.filePath === 'string' && item.filePath.length > 0) {
            parsed.push(item);
          }
        }
      }
    } catch (_e) {
      parsed = [];
    }
    const res: HarmonyPendingSharedResponse = {
      ok: true,
      images: parsed,
    };
    return JSON.stringify(res);
  }

  // ==================== 后台短时保活与进度通知（@kit.BackgroundTasksKit） ====================

  beginBackgroundTask(reason: string): string {
    if (!canIUse('SystemCapability.ResourceSchedule.BackgroundTaskManager.TransientTask')) {
      const unsupported: HarmonyBackgroundTaskResponse = {
        supported: false,
        ok: false,
        error: 'TransientTask unavailable on this device',
      };
      return JSON.stringify(unsupported);
    }
    const safeReason = clampText(reason, 128) || 'mistakebook-background-task';
    try {
      let capturedId = -1;
      const delayInfo: backgroundTaskManager.DelaySuspendInfo =
        backgroundTaskManager.requestSuspendDelay(safeReason, () => {
          if (capturedId >= 0) {
            this.activeSuspendRequests.delete(capturedId);
            activeGlobalSuspendRequests.delete(capturedId);
            try {
              backgroundTaskManager.cancelSuspendDelay(capturedId);
            } catch (_cancelErr) {
              // 忽略超时回调中的重复取消异常
            }
          }
        });
      capturedId = delayInfo.requestId;
      this.activeSuspendRequests.add(capturedId);
      activeGlobalSuspendRequests.add(capturedId);
      const okRes: HarmonyBackgroundTaskResponse = {
        supported: true,
        ok: true,
        requestId: delayInfo.requestId,
        actualDelayTime: delayInfo.actualDelayTime,
      };
      return JSON.stringify(okRes);
    } catch (err) {
      const e = err as BusinessError;
      const code = typeof e.code === 'number' ? e.code : -1;
      const supported = !isUnsupportedCapabilityCode(code);
      hilog.warn(
        LOG_DOMAIN,
        LOG_TAG,
        'beginBackgroundTask failed: %{public}s',
        e.message ?? String(err),
      );
      const fail: HarmonyBackgroundTaskResponse = {
        supported,
        ok: false,
        error: e.message ?? String(err),
      };
      return JSON.stringify(fail);
    }
  }

  endBackgroundTask(requestId: number): string {
    if (!Number.isFinite(requestId) || requestId < 0) {
      const bad: HarmonyBackgroundTaskResponse = {
        supported: true,
        ok: false,
        cancelled: false,
        error: 'Invalid requestId',
      };
      return JSON.stringify(bad);
    }
    const id = Math.floor(requestId);
    this.activeSuspendRequests.delete(id);
    activeGlobalSuspendRequests.delete(id);
    if (!canIUse('SystemCapability.ResourceSchedule.BackgroundTaskManager.TransientTask')) {
      const unsupported: HarmonyBackgroundTaskResponse = {
        supported: false,
        ok: false,
        cancelled: false,
      };
      return JSON.stringify(unsupported);
    }
    try {
      backgroundTaskManager.cancelSuspendDelay(id);
      const okRes: HarmonyBackgroundTaskResponse = {
        supported: true,
        ok: true,
        requestId: id,
        cancelled: true,
      };
      return JSON.stringify(okRes);
    } catch (err) {
      const e = err as BusinessError;
      hilog.debug(
        LOG_DOMAIN,
        LOG_TAG,
        'endBackgroundTask skipped: %{public}s',
        e.message ?? String(err),
      );
      const fail: HarmonyBackgroundTaskResponse = {
        supported: true,
        ok: false,
        requestId: id,
        cancelled: false,
        error: e.message ?? String(err),
      };
      return JSON.stringify(fail);
    }
  }

  async updateProgressNotification(optionsJson: string): Promise<string> {
    if (!canIUse('SystemCapability.Notification.Notification')) {
      const unsupported: HarmonyNotificationResult = {
        ok: true,
        delivered: false,
        reason: 'unsupported',
      };
      return JSON.stringify(unsupported);
    }
    const payload = parseJsonObject<HarmonyProgressNotificationPayload>(optionsJson);
    if (payload === null) {
      const bad: HarmonyNotificationResult = {
        ok: false,
        delivered: false,
        error: 'Invalid progress notification JSON',
      };
      return JSON.stringify(bad);
    }

    const title = clampText(payload.title, MAX_TITLE_LEN) || 'Mistake Book';
    const text = clampText(payload.text, MAX_MESSAGE_LEN);
    const maxProgress =
      payload.maxProgress !== undefined && Number.isFinite(payload.maxProgress) && payload.maxProgress > 0
        ? Math.floor(payload.maxProgress)
        : 100;
    const rawProgress = Number.isFinite(payload.progress) ? Math.floor(payload.progress) : 0;
    const progressValue = Math.max(0, Math.min(maxProgress, rawProgress));
    const pct = Math.round((progressValue / maxProgress) * 100);
    const notifId =
      payload.id !== undefined && Number.isFinite(payload.id)
        ? Math.floor(payload.id)
        : DEFAULT_PROGRESS_NOTIFICATION_ID;

    try {
      const enabled = await notificationManager.isNotificationEnabled();
      if (!enabled) {
        const noPerm: HarmonyNotificationResult = {
          ok: true,
          delivered: false,
          reason: 'permission_denied',
        };
        return JSON.stringify(noPerm);
      }

      const normalContent: notificationManager.NotificationBasicContent = {
        title,
        text: text ? `${text} (${pct}%)` : `${pct}%`,
      };
      const content: notificationManager.NotificationContent = {
        notificationContentType: notificationManager.ContentType.NOTIFICATION_CONTENT_BASIC_TEXT,
        normal: normalContent,
      };
      const request: notificationManager.NotificationRequest = {
        id: notifId,
        notificationSlotType: notificationManager.SlotType.SERVICE_INFORMATION,
        content,
      };

      if (payload.isCompleted !== true) {
        try {
          const supportsTemplate = await notificationManager.isSupportTemplate('downloadTemplate');
          if (supportsTemplate) {
            const tplData: Record<string, Object> = {
              'title': title,
              'fileName': text || title,
              'progressValue': progressValue,
              'progressMaxValue': maxProgress,
            };
            const tpl: notificationManager.NotificationTemplate = {
              name: 'downloadTemplate',
              data: tplData,
            };
            request.template = tpl;
          }
        } catch (_tplErr) {
          // 模板不可用时回退纯文本进度通知
        }
      }

      await notificationManager.publish(request);
      const okRes: HarmonyNotificationResult = {
        ok: true,
        delivered: true,
      };
      return JSON.stringify(okRes);
    } catch (err) {
      const e = err as BusinessError;
      hilog.warn(
        LOG_DOMAIN,
        LOG_TAG,
        'updateProgressNotification failed: %{public}s',
        e.message ?? String(err),
      );
      const fail: HarmonyNotificationResult = {
        ok: true,
        delivered: false,
        reason: 'publish_failed',
        error: e.message ?? String(err),
      };
      return JSON.stringify(fail);
    }
  }

  // ==================== CoreVisionKit 高分 OCR（@kit.CoreVisionKit + @kit.ImageKit） ====================

  async recognizeTextLayout(payloadJson?: string): Promise<string> {
    let result = '';
    const run = async (): Promise<void> => {
      result = await this.recognizeTextLayoutInternal(payloadJson);
    };
    const next = this.ocrQueueTail.then(run, run);
    this.ocrQueueTail = next.then(
      () => undefined,
      () => undefined,
    );
    await next;
    return result;
  }

  private async recognizeTextLayoutInternal(payloadJson?: string): Promise<string> {
    const startMs = Date.now();
    const emptyRes: HarmonyOcrResponse = {
      supported: false,
      engine: 'none',
      elapsedMs: 0,
      lines: [],
    };
    if (!canIUse('SystemCapability.AI.OCR.TextRecognition')) {
      return JSON.stringify(emptyRes);
    }
    if (!payloadJson || payloadJson.trim().length === 0) {
      return JSON.stringify(emptyRes);
    }
    const req = parseJsonObject<HarmonyOcrRequest>(payloadJson);
    if (req === null) {
      return JSON.stringify(emptyRes);
    }

    const ctx = this.getContext();
    const maxLongEdge =
      req.maxLongEdge !== undefined && Number.isFinite(req.maxLongEdge)
        ? Math.max(MIN_OCR_MAX_LONG_EDGE, Math.min(DEFAULT_OCR_MAX_LONG_EDGE, Math.floor(req.maxLongEdge)))
        : DEFAULT_OCR_MAX_LONG_EDGE;

    let imageSource: image.ImageSource | null = null;
    let pixelMap: image.PixelMap | null = null;
    try {
      if (typeof req.filePath === 'string' && req.filePath.trim().length > 0) {
        if (!ctx) {
          return JSON.stringify(emptyRes);
        }
        const safePath = normalizePathSlashes(req.filePath.trim());
        if (!isPathInsideSandbox(ctx, safePath)) {
          const rejected: HarmonyOcrResponse = {
            supported: true,
            engine: 'harmony-corevision',
            elapsedMs: Date.now() - startMs,
            lines: [],
            error: 'Image path outside app sandbox',
          };
          return JSON.stringify(rejected);
        }
        const fileStat = fileIo.lstatSync(safePath);
        if (!fileStat.isFile() || fileStat.isSymbolicLink() || fileStat.size <= 0 || fileStat.size > MAX_IMAGE_FILE_BYTES) {
          return JSON.stringify(emptyRes);
        }
        imageSource = image.createImageSource(safePath);
      } else {
        const rawB64 =
          typeof req.dataUrl === 'string' && req.dataUrl.trim().length > 0
            ? stripDataUrlBase64(req.dataUrl)
            : typeof req.base64 === 'string' && req.base64.trim().length > 0
              ? req.base64.trim()
              : '';
        if (!rawB64 || rawB64.length > MAX_BASE64_OCR_CHARS) {
          return JSON.stringify(emptyRes);
        }
        const decodedBytes: Uint8Array = this.base64Helper.decodeSync(rawB64);
        if (decodedBytes.byteLength === 0) {
          return JSON.stringify(emptyRes);
        }
        imageSource = image.createImageSource(sliceUint8ArrayBuffer(decodedBytes));
      }

      if (imageSource === null) {
        return JSON.stringify(emptyRes);
      }

      const info: image.ImageInfo = await imageSource.getImageInfo();
      const srcW = info.size.width;
      const srcH = info.size.height;
      if (srcW <= 0 || srcH <= 0) {
        return JSON.stringify(emptyRes);
      }

      const longEdge = Math.max(srcW, srcH);
      const scale = longEdge > maxLongEdge ? maxLongEdge / longEdge : 1.0;
      const targetW = Math.max(1, Math.round(srcW * scale));
      const targetH = Math.max(1, Math.round(srcH * scale));
      const desiredSize: image.Size = {
        width: targetW,
        height: targetH,
      };
      const decodeOptions: image.DecodingOptions = {
        editable: false,
        desiredPixelFormat: image.PixelMapFormat.RGBA_8888,
        desiredSize,
      };
      pixelMap = await imageSource.createPixelMap(decodeOptions);
      const actualInfo: image.ImageInfo = await pixelMap.getImageInfo();
      const imgW = actualInfo.size.width > 0 ? actualInfo.size.width : targetW;
      const imgH = actualInfo.size.height > 0 ? actualInfo.size.height : targetH;

      const visionInfo: textRecognition.VisionInfo = {
        pixelMap,
      };
      const ocrResult: textRecognition.TextRecognitionResult =
        await textRecognition.recognizeText(visionInfo);

      const lines: HarmonyOcrLine[] = [];
      const blocks = ocrResult.blocks ?? [];
      for (const block of blocks) {
        if (!block || !Array.isArray(block.lines)) {
          continue;
        }
        for (const line of block.lines) {
          if (!line || typeof line.value !== 'string') {
            continue;
          }
          const lineText = line.value.trim();
          if (!lineText) {
            continue;
          }
          const lineBBox = cornerPointsToNormalizedBBox(line.cornerPoints, imgW, imgH);
          if (lineBBox === null) {
            continue;
          }
          const tokens: HarmonyOcrToken[] = [];
          if (Array.isArray(line.words)) {
            for (const word of line.words) {
              if (!word || typeof word.value !== 'string') {
                continue;
              }
              const wordText = word.value.trim();
              if (!wordText) {
                continue;
              }
              const wordBBox = cornerPointsToNormalizedBBox(word.cornerPoints, imgW, imgH);
              if (wordBBox !== null) {
                const tok: HarmonyOcrToken = {
                  text: wordText,
                  bbox: wordBBox,
                };
                tokens.push(tok);
              }
            }
          }
          const outLine: HarmonyOcrLine = {
            text: lineText,
            bbox: lineBBox,
            tokens: tokens.length > 0 ? tokens : undefined,
          };
          lines.push(outLine);
        }
      }

      const okRes: HarmonyOcrResponse = {
        supported: true,
        engine: 'harmony-corevision',
        elapsedMs: Math.max(0, Date.now() - startMs),
        lines,
      };
      return JSON.stringify(okRes);
    } catch (err) {
      const e = err as BusinessError;
      hilog.warn(
        LOG_DOMAIN,
        LOG_TAG,
        'recognizeTextLayout unavailable or failed: %{public}s',
        e.message ?? String(err),
      );
      return JSON.stringify(emptyRes);
    } finally {
      if (pixelMap !== null) {
        try {
          await pixelMap.release();
        } catch (_pmErr) {
          // 忽略释放异常
        }
      }
      if (imageSource !== null) {
        try {
          await imageSource.release();
        } catch (_srcErr) {
          // 忽略释放异常
        }
      }
    }
  }
}
