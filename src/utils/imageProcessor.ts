import type { BBox, CleanMode } from '../types/schema';
import type { DualPageCropWindows } from './dualPageSplit';
import { computeInkAwareExpandedCropRect } from './inkAwareCrop';
import {
  buildPagePrintedInkMask,
  QUESTION_BOX_REFINER_DEFAULTS,
  type PageInkMask,
} from './questionBoxRefiner';

interface DecodedImage {
  source: CanvasImageSource;
  width: number;
  height: number;
  cleanup: () => void;
}

const HEIF_MAGIC_SIGNATURES = [
  'ftypheic',
  'ftypheix',
  'ftypmif1',
  'ftyphevc',
  'ftypmsf1',
  'ftyphevx',
  'ftypheim',
  'ftypheis',
] as const;

const HEIF_COMPAT_BRANDS = ['heic', 'heix', 'mif1', 'hevc', 'msf1'] as const;

/**
 * 格式化文件体积，便于错误诊断提示
 */
function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '未知大小';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/**
 * 生成用于诊断的文件基本信息描述
 */
export function describeImageFile(file: File | Blob): string {
  const name = file instanceof File && file.name ? file.name : '未命名/剪贴板图片';
  const mime = file.type || '空(未知MIME)';
  const size = formatFileSize(file.size);
  return `文件「${name}」，类型 ${mime}，大小 ${size}`;
}

/**
 * 统一提取未知异常（兼容 Error、ErrorEvent、普通对象 { code, message } 及字符串）的可读摘要，绝不吞错
 */
function formatUnknownError(err: unknown): string {
  if (err === undefined || err === null) {
    return '空异常（null/undefined，可能为 Worker 运行时中断）';
  }
  if (err instanceof Error) {
    const msg = err.message?.trim();
    const base = msg
      ? err.name && err.name !== 'Error' && !msg.startsWith(err.name)
        ? `${err.name}: ${msg}`
        : msg
      : err.name || '未知 Error';
    const cause = (err as Error & { cause?: unknown }).cause;
    const extraRecord: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(err)) {
      if (k !== 'name' && k !== 'message' && k !== 'stack' && k !== 'cause') {
        extraRecord[k] = v;
      }
    }
    const parts = [base];
    if (Object.keys(extraRecord).length > 0) {
      try {
        parts.push(JSON.stringify(extraRecord));
      } catch {
        // 忽略不可序列化的附加字段
      }
    }
    if (cause !== undefined) {
      parts.push(`cause=${formatUnknownError(cause)}`);
    }
    return parts.join(' ');
  }
  if (typeof ErrorEvent !== 'undefined' && err instanceof ErrorEvent) {
    const loc = err.filename ? ` @ ${err.filename}:${err.lineno}` : '';
    return `ErrorEvent(${err.message || err.type}${loc})`;
  }
  if (typeof err === 'object') {
    try {
      const json = JSON.stringify(err);
      if (json && json !== '{}') {
        return json;
      }
    } catch {
      // 循环引用等情况回退到字段提取
    }
    const record = err as Record<string, unknown>;
    const code = record.code !== undefined ? `code=${String(record.code)}` : '';
    const message =
      typeof record.message === 'string' && record.message.trim()
        ? record.message.trim()
        : '';
    if (code || message) {
      return [code, message].filter(Boolean).join(', ');
    }
    return Object.prototype.toString.call(err);
  }
  if (typeof err === 'string') {
    return err.trim() || '空字符串异常';
  }
  return String(err);
}

/**
 * 读取文件头前 64 字节用于魔数检测与失败诊断（仅在原生解码失败后调用，不影响正常路径性能）
 */
async function readFileHeaderInfo(
  file: Blob,
): Promise<{ ascii: string; hexPrefix: string; readError?: string }> {
  try {
    const buffer = await file.slice(0, 64).arrayBuffer();
    const bytes = new Uint8Array(buffer);
    let ascii = '';
    for (let i = 0; i < bytes.length; i++) {
      const b = bytes[i];
      ascii += b >= 0x20 && b <= 0x7e ? String.fromCharCode(b) : ' ';
    }
    const hexPrefix = Array.from(bytes.slice(0, 12))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join(' ');
    return { ascii, hexPrefix };
  } catch (err) {
    return {
      ascii: '',
      hexPrefix: '',
      readError: formatUnknownError(err),
    };
  }
}

/**
 * 判断文件是否为 HEIC / HEIF（结合扩展名、MIME 与文件头魔数）
 */
function isHeicOrHeifFile(file: File | Blob, headerAscii: string): boolean {
  if (file instanceof File && /\.(heic|heif)$/i.test(file.name.trim())) {
    return true;
  }
  if (file.type && /heic|heif/i.test(file.type)) {
    return true;
  }
  if (!headerAscii) {
    return false;
  }

  const lowerAscii = headerAscii.toLowerCase();
  if (HEIF_MAGIC_SIGNATURES.some((sig) => lowerAscii.includes(sig))) {
    return true;
  }

  // 兼容 ISO BMFF 容器：offset 4..8 为 ftyp，后续兼容品牌段包含 HEIF 标识
  if (lowerAscii.slice(4, 8) === 'ftyp') {
    const brandSection = lowerAscii.slice(8);
    if (HEIF_COMPAT_BRANDS.some((brand) => brandSection.includes(brand))) {
      return true;
    }
  }

  return false;
}

/**
 * 动态按需加载 heic-to（基于新版 libheif WASM）并将 HEIC/HEIF 转为标准正向 JPEG Blob
 */
async function convertHeicToJpegBlob(file: Blob): Promise<Blob> {
  const { heicTo } = await import('heic-to');
  if (typeof heicTo !== 'function') {
    throw new Error('heic-to 模块加载异常，未找到 heicTo 导出函数');
  }

  // 兼容 Windows Chrome 下 .heic/.heif 文件 file.type 为空字符串的情况
  const heicBlob =
    file.type && file.type.trim().length > 0
      ? file
      : new Blob([file], { type: 'image/heic' });

  const converted = await heicTo({
    blob: heicBlob,
    type: 'image/jpeg',
    quality: 0.92,
  });

  if (!(converted instanceof Blob) || converted.size === 0) {
    throw new Error('heic-to 返回了无效或空的 JPEG Blob');
  }

  return converted;
}

function validateDecodedDimensions(width: number, height: number, label: string): void {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw new Error(`${label} 解码后尺寸无效 (${width}x${height})`);
  }
}

async function loadHtmlImage(src: string, channel: string): Promise<HTMLImageElement> {
  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image();
    el.decoding = 'async';
    el.onload = () => resolve(el);
    el.onerror = () =>
      reject(new Error(`<img>(${channel}) 加载失败，浏览器不支持该图像格式或文件已损坏`));
    el.src = src;
  });

  if (typeof img.decode === 'function') {
    try {
      await img.decode();
    } catch (err) {
      const w = img.naturalWidth || img.width;
      const h = img.naturalHeight || img.height;
      if (w <= 0 || h <= 0) {
        throw new Error(`<img>(${channel}) decode() 异常: ${formatUnknownError(err)}`);
      }
    }
  }

  const width = img.naturalWidth || img.width;
  const height = img.naturalHeight || img.height;
  validateDecodedDimensions(width, height, `<img>(${channel})`);
  return img;
}

async function decodeViaObjectUrl(blob: Blob): Promise<DecodedImage> {
  const objectUrl = URL.createObjectURL(blob);
  let released = false;
  const release = () => {
    if (!released) {
      released = true;
      URL.revokeObjectURL(objectUrl);
    }
  };

  try {
    const img = await loadHtmlImage(objectUrl, 'ObjectURL');
    return {
      source: img,
      width: img.naturalWidth || img.width,
      height: img.naturalHeight || img.height,
      cleanup: () => {
        // 仅在 Canvas 绘制完毕后的 cleanup 阶段才释放 ObjectURL，避免提前撤销导致绘制失败
        img.src = '';
        release();
      },
    };
  } catch (err) {
    release();
    throw err;
  }
}

async function decodeViaDataUrl(blob: Blob): Promise<DecodedImage> {
  const dataUrl = await blobToDataUrl(blob);
  const img = await loadHtmlImage(dataUrl, 'DataURL');
  return {
    source: img,
    width: img.naturalWidth || img.width,
    height: img.naturalHeight || img.height,
    cleanup: () => {
      img.src = '';
    },
  };
}

/**
 * 浏览器原生解码链路：
 * createImageBitmap(from-image) -> HTMLImageElement(ObjectURL) -> HTMLImageElement(DataURL) -> 无参 createImageBitmap
 * 将 <img> 降级提前至无参 createImageBitmap 之前，确保旧版 iOS WebView 保留 EXIF 旋转方向
 */
async function decodeNativeImage(
  blob: Blob,
  attemptErrors: string[],
): Promise<DecodedImage | null> {
  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(blob, {
        imageOrientation: 'from-image',
      });
      try {
        validateDecodedDimensions(bitmap.width, bitmap.height, 'createImageBitmap(from-image)');
      } catch (dimErr) {
        bitmap.close();
        throw dimErr;
      }
      return {
        source: bitmap,
        width: bitmap.width,
        height: bitmap.height,
        cleanup: () => bitmap.close(),
      };
    } catch (err) {
      attemptErrors.push(`createImageBitmap(from-image): ${formatUnknownError(err)}`);
    }
  }

  try {
    return await decodeViaObjectUrl(blob);
  } catch (err) {
    attemptErrors.push(`Image(ObjectURL): ${formatUnknownError(err)}`);
  }

  try {
    return await decodeViaDataUrl(blob);
  } catch (err) {
    attemptErrors.push(`Image(DataURL): ${formatUnknownError(err)}`);
  }

  // 兜底：无参 createImageBitmap（部分环境不支持 imageOrientation 且 <img> 失败时才使用）
  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(blob);
      try {
        validateDecodedDimensions(bitmap.width, bitmap.height, 'createImageBitmap');
      } catch (dimErr) {
        bitmap.close();
        throw dimErr;
      }
      return {
        source: bitmap,
        width: bitmap.width,
        height: bitmap.height,
        cleanup: () => bitmap.close(),
      };
    } catch (err) {
      attemptErrors.push(`createImageBitmap: ${formatUnknownError(err)}`);
    }
  }

  return null;
}

/**
 * 兼容桌面端与移动端 WebView 的图片解码函数：
 * 1. 原生优先（零额外加载，保障 iOS 原生 HEIC 性能）
 * 2. 仅当原生全部失败且检测到 HEIC/HEIF 时，动态按需 import('heic-to') 转为正向 JPEG Blob 后再进入原生解码与缩放归一化
 * 3. 若仍失败，完整保留所有路径及转码器真实报错并输出清晰诊断信息
 */
async function decodeImageWithOrientation(
  file: File | Blob,
  allowHeicFallback = true,
): Promise<DecodedImage> {
  const fileDesc = describeImageFile(file);

  if (file.size === 0) {
    throw new Error(
      `图片解码失败：文件内容为空（0 字节），可能是云盘占位文件未下载到本地或剪贴板数据为空。（${fileDesc}）`,
    );
  }

  const attemptErrors: string[] = [];
  const nativeDecoded = await decodeNativeImage(file, attemptErrors);
  if (nativeDecoded) {
    return nativeDecoded;
  }

  // 原生解码全部失败后，再读取前 64 字节魔数进行格式识别与诊断
  const header = await readFileHeaderInfo(file);
  if (header.readError) {
    attemptErrors.push(`读取文件头失败: ${header.readError}`);
  }

  const detectedHeic = allowHeicFallback && isHeicOrHeifFile(file, header.ascii);
  let heicFallbackError: string | null = null;

  if (detectedHeic) {
    try {
      // heic-to 内部由 libheif 自动应用 HEIF 旋转并输出无 EXIF 旋转标签的正向 JPEG，后续原生解码不会重复旋转
      const jpegBlob = await convertHeicToJpegBlob(file);
      const fallbackErrors: string[] = [];
      const fallbackDecoded = await decodeNativeImage(jpegBlob, fallbackErrors);
      if (fallbackDecoded) {
        return fallbackDecoded;
      }
      heicFallbackError = `heic-to 转 JPEG 成功（${formatFileSize(jpegBlob.size)}），但二次原生解码失败: ${fallbackErrors.join(' | ') || '未知原因'}`;
      attemptErrors.push(heicFallbackError);
    } catch (err) {
      heicFallbackError = `heic-to 转码异常: ${formatUnknownError(err)}`;
      attemptErrors.push(heicFallbackError);
    }
  }

  console.error('[imageProcessor] 图片解码失败', {
    file: fileDesc,
    detectedHeic,
    headerHex: header.hexPrefix,
    heicFallbackError,
    errors: attemptErrors,
  });

  const hint = detectedHeic
    ? '已检测到 HEIC/HEIF 格式并尝试使用 heic-to 本地转码，但仍未成功，请参考下方转码器真实异常。'
    : header.readError
      ? '无法读取该文件数据，可能是文件已被移动、权限受限或云盘占位文件未同步完成。'
      : '请确认该文件为有效的常见图片格式（JPG/PNG/WebP/HEIC）且未损坏。';

  const headerInfo = header.hexPrefix ? `；文件头: ${header.hexPrefix}` : '';
  const detailLines: string[] = [];
  if (heicFallbackError) {
    detailLines.push(`HEIC 转码器详情：${heicFallbackError}`);
  }
  // 完整输出原生解码异常记录，绝不截断
  const nativeOnlyErrors = heicFallbackError
    ? attemptErrors.filter((item) => item !== heicFallbackError)
    : attemptErrors;
  if (nativeOnlyErrors.length > 0) {
    detailLines.push(`原生解码异常：${nativeOnlyErrors.join(' | ')}`);
  }

  throw new Error(
    `图片解码失败（${fileDesc}${headerInfo}）。${hint}\n${detailLines.join('\n')}`,
  );
}

// 最大画布像素上限（约 1200 万像素，防止移动端 WebKit 显存爆仓并保证 Uint32Array 积分图零溢出）
const MAX_CANVAS_PIXELS = 12_000_000;

function fitWithinMaxCanvasPixels(
  width: number,
  height: number,
): { width: number; height: number } {
  const pixels = width * height;
  if (pixels <= MAX_CANVAS_PIXELS) {
    return { width, height };
  }
  const scale = Math.sqrt(MAX_CANVAS_PIXELS / pixels);
  return {
    width: Math.max(1, Math.floor(width * scale)),
    height: Math.max(1, Math.floor(height * scale)),
  };
}

// 同源 sourceBlob 解码结果轻量 LRU 缓存（最多保留 2 张，避免一页多题重复解码原图）
interface CachedDecodeEntry {
  promise: Promise<DecodedImage>;
  decoded: DecodedImage | null;
  inUse: number;
  evicted: boolean;
}

const MAX_DECODE_CACHE_SIZE = 2;
const sourceDecodeCache = new Map<Blob, CachedDecodeEntry>();

async function acquireDecodedSource(
  sourceBlob: Blob,
): Promise<{ decoded: DecodedImage; release: () => void }> {
  let entry = sourceDecodeCache.get(sourceBlob);
  if (entry) {
    // 刷新 LRU 顺序
    sourceDecodeCache.delete(sourceBlob);
    sourceDecodeCache.set(sourceBlob, entry);
  } else {
    // 超出缓存上限时淘汰最旧的一条（若仍在使用则标记 evicted，待最后一个调用方释放时清理）
    while (sourceDecodeCache.size >= MAX_DECODE_CACHE_SIZE) {
      const oldestKey = sourceDecodeCache.keys().next().value as Blob | undefined;
      if (!oldestKey) break;
      const oldest = sourceDecodeCache.get(oldestKey);
      sourceDecodeCache.delete(oldestKey);
      if (oldest) {
        oldest.evicted = true;
        if (oldest.inUse === 0 && oldest.decoded) {
          oldest.decoded.cleanup();
          oldest.decoded = null;
        }
      }
    }

    const newEntry: CachedDecodeEntry = {
      promise: decodeImageWithOrientation(sourceBlob, true),
      decoded: null,
      inUse: 0,
      evicted: false,
    };
    sourceDecodeCache.set(sourceBlob, newEntry);
    entry = newEntry;
  }

  entry.inUse += 1;
  try {
    const decoded = await entry.promise;
    entry.decoded = decoded;
    let released = false;
    const targetEntry = entry;
    return {
      decoded,
      release: () => {
        if (released) return;
        released = true;
        targetEntry.inUse = Math.max(0, targetEntry.inUse - 1);
        if (targetEntry.evicted && targetEntry.inUse === 0 && targetEntry.decoded) {
          targetEntry.decoded.cleanup();
          targetEntry.decoded = null;
        }
      },
    };
  } catch (err) {
    entry.inUse = Math.max(0, entry.inUse - 1);
    if (sourceDecodeCache.get(sourceBlob) === entry) {
      sourceDecodeCache.delete(sourceBlob);
    }
    throw err;
  }
}

/**
 * 主动淘汰指定 sourceBlob（或全部）的解码 LRU 缓存并释放底层 ImageBitmap/ObjectURL 显存；
 * 若条目仍在被并发裁剪任务占用，则仅标记 evicted，待最后一个调用方 release 后自动清理。
 */
export function evictDecodedSource(sourceBlob?: Blob): void {
  if (sourceBlob) {
    const entry = sourceDecodeCache.get(sourceBlob);
    if (!entry) return;
    sourceDecodeCache.delete(sourceBlob);
    entry.evicted = true;
    if (entry.inUse === 0 && entry.decoded) {
      entry.decoded.cleanup();
      entry.decoded = null;
    }
    return;
  }

  for (const [key, entry] of sourceDecodeCache.entries()) {
    sourceDecodeCache.delete(key);
    entry.evicted = true;
    if (entry.inUse === 0 && entry.decoded) {
      entry.decoded.cleanup();
      entry.decoded = null;
    }
  }
}

function dataUrlToBlob(dataUrl: string): Blob {
  const commaIdx = dataUrl.indexOf(',');
  if (commaIdx === -1) {
    throw new Error('Canvas 导出的 DataURL 格式无效');
  }
  const header = dataUrl.slice(0, commaIdx);
  const base64 = dataUrl.slice(commaIdx + 1);
  const mimeMatch = header.match(/:(.*?);/);
  const mimeType = mimeMatch ? mimeMatch[1] : 'image/jpeg';
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: mimeType });
}

export function canvasToBlob(
  canvas: HTMLCanvasElement,
  mimeType: string,
  quality?: number,
): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (blob && blob.size > 0) {
          resolve(blob);
          return;
        }
        // 部分浏览器在特定内存或尺寸条件下 toBlob 会返回 null，尝试经 toDataURL 回退导出
        try {
          const fallbackDataUrl = canvas.toDataURL(mimeType, quality);
          const fallbackBlob = dataUrlToBlob(fallbackDataUrl);
          if (fallbackBlob.size > 0) {
            resolve(fallbackBlob);
            return;
          }
          reject(
            new Error(
              `Canvas 导出 Blob 失败（目标尺寸 ${canvas.width}x${canvas.height}，类型 ${mimeType}）`,
            ),
          );
        } catch (err) {
          reject(
            new Error(
              `Canvas 导出 Blob 失败（目标尺寸 ${canvas.width}x${canvas.height}）：${formatUnknownError(err)}`,
            ),
          );
        }
      },
      mimeType,
      quality,
    );
  });
}

export function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        resolve(reader.result);
      } else {
        reject(new Error('FileReader 未返回字符串类型的 DataURL'));
      }
    };
    reader.onerror = () =>
      reject(
        new Error(
          `FileReader 读取失败: ${formatUnknownError(reader.error ?? '未知读取错误')}`,
        ),
      );
    reader.readAsDataURL(blob);
  });
}

/**
 * 归一化手机拍摄图片：修正 EXIF 旋转并按最大边与最大像素上限等比缩放，输出 JPEG (0.92)
 * 不再常驻生成 2–3MB 的 Base64 dataUrl，按需在发往 VLM 时瞬时转换
 */
export async function normalizeImageFile(
  file: File | Blob,
  maxEdge = 2048,
): Promise<{ blob: Blob; width: number; height: number }> {
  const decoded = await decodeImageWithOrientation(file, true);
  let canvas: HTMLCanvasElement | null = null;
  try {
    validateDecodedDimensions(decoded.width, decoded.height, '归一化图片');

    const longest = Math.max(decoded.width, decoded.height);
    const edgeScale = longest > maxEdge ? maxEdge / longest : 1;
    const rawTargetW = Math.max(1, Math.round(decoded.width * edgeScale));
    const rawTargetH = Math.max(1, Math.round(decoded.height * edgeScale));
    const { width: targetWidth, height: targetHeight } = fitWithinMaxCanvasPixels(
      rawTargetW,
      rawTargetH,
    );

    canvas = document.createElement('canvas');
    canvas.width = targetWidth;
    canvas.height = targetHeight;

    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error(
        `无法获取 Canvas 2D 上下文（${describeImageFile(file)}，目标尺寸 ${targetWidth}x${targetHeight}）`,
      );
    }

    // 填充白底，防止透明通道转 JPEG 后变黑
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, targetWidth, targetHeight);
    ctx.drawImage(decoded.source, 0, 0, targetWidth, targetHeight);

    const blob = await canvasToBlob(canvas, 'image/jpeg', 0.92);

    return {
      blob,
      width: targetWidth,
      height: targetHeight,
    };
  } finally {
    decoded.cleanup();
    if (canvas) {
      // 主动归零 Canvas 尺寸以释放显存，避免移动端连续处理大图时内存飙升
      canvas.width = 0;
      canvas.height = 0;
    }
  }
}

export const VLM_IMAGE_QUALITY_PRESETS: Record<
  'fast' | 'balanced' | 'hd',
  { maxEdge: number; quality: number; label: string }
> = {
  fast: { maxEdge: 1280, quality: 0.75, label: '极速 (1280)' },
  balanced: { maxEdge: 1440, quality: 0.80, label: '均衡 (1440)' },
  hd: { maxEdge: 1920, quality: 0.88, label: '高清 (1920)' },
};

export interface PreparedVlmImage {
  dataUrl: string;
  width: number;
  height: number;
  sizeKb: number;
}

export interface PrepareVlmImageOptions {
  /** 为阶段一全页定位图施加轻量 GPU 对比度/饱和度增强，提升细黑笔小圈与印刷体分离度 */
  enhanceMarks?: boolean;
}

/**
 * 为 VLM 请求生成瞬时压缩后的 JPEG DataURL，并返回实际送图宽高与体积（本地裁剪原图保持 2048 高清不变）
 */
export async function prepareVlmImageDataUrl(
  sourceBlob: Blob,
  qualityTier: 'fast' | 'balanced' | 'hd' = 'balanced',
  options?: PrepareVlmImageOptions,
): Promise<PreparedVlmImage> {
  const preset = VLM_IMAGE_QUALITY_PRESETS[qualityTier] ?? VLM_IMAGE_QUALITY_PRESETS.balanced;
  const { decoded, release } = await acquireDecodedSource(sourceBlob);
  let canvas: HTMLCanvasElement | null = null;
  try {
    validateDecodedDimensions(decoded.width, decoded.height, '压缩识图图片');

    const longest = Math.max(decoded.width, decoded.height);
    const scale = longest > preset.maxEdge ? preset.maxEdge / longest : 1;
    const rawW = Math.max(1, Math.round(decoded.width * scale));
    const rawH = Math.max(1, Math.round(decoded.height * scale));
    const { width: targetWidth, height: targetHeight } = fitWithinMaxCanvasPixels(rawW, rawH);

    canvas = document.createElement('canvas');
    canvas.width = targetWidth;
    canvas.height = targetHeight;

    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error(`无法获取 Canvas 2D 上下文（送图尺寸 ${targetWidth}x${targetHeight}）`);
    }

    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, targetWidth, targetHeight);

    const applyGpuEnhance = Boolean(options?.enhanceMarks) && 'filter' in ctx;
    if (applyGpuEnhance) {
      ctx.filter = 'brightness(0.96) contrast(1.12) saturate(1.15)';
    }
    try {
      ctx.drawImage(decoded.source, 0, 0, targetWidth, targetHeight);
    } finally {
      if (applyGpuEnhance) {
        ctx.filter = 'none';
      }
    }

    const compressedBlob = await canvasToBlob(canvas, 'image/jpeg', preset.quality);
    const dataUrl = await blobToDataUrl(compressedBlob);

    return {
      dataUrl,
      width: targetWidth,
      height: targetHeight,
      sizeKb: Math.max(1, Math.round(compressedBlob.size / 1024)),
    };
  } finally {
    release();
    if (canvas) {
      canvas.width = 0;
      canvas.height = 0;
    }
  }
}

/**
 * 一次性降采样提取整页共享印刷墨迹掩码（长边默认 1280px），读取 ImageData 后立即将 Canvas 归零释放 GPU 纹理。
 * 同时供双页中缝检测与题框四边印刷墨迹吸附复用，避免移动端 Jetsam OOM。
 */
export async function extractPagePrintedInkMask(
  sourceBlob: Blob,
  maxEdge: number = QUESTION_BOX_REFINER_DEFAULTS.maskMaxEdgePx,
): Promise<PageInkMask> {
  const { decoded, release } = await acquireDecodedSource(sourceBlob);
  let canvas: HTMLCanvasElement | null = null;
  let rgba: Uint8ClampedArray | null = null;
  let maskW = 1;
  let maskH = 1;
  const sourceWidth = decoded.width;
  const sourceHeight = decoded.height;
  try {
    validateDecodedDimensions(sourceWidth, sourceHeight, '提取整页墨迹掩码');
    const safeMaxEdge = Number.isFinite(maxEdge) && maxEdge >= 320 ? Math.min(1440, Math.round(maxEdge)) : 1280;
    const longest = Math.max(sourceWidth, sourceHeight);
    const scale = longest > safeMaxEdge ? safeMaxEdge / longest : 1;
    maskW = Math.max(1, Math.round(sourceWidth * scale));
    maskH = Math.max(1, Math.round(sourceHeight * scale));

    canvas = document.createElement('canvas');
    canvas.width = maskW;
    canvas.height = maskH;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) {
      throw new Error(`无法获取 Canvas 2D 上下文（掩码尺寸 ${maskW}x${maskH}）`);
    }
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, maskW, maskH);
    ctx.drawImage(decoded.source, 0, 0, maskW, maskH);
    rgba = ctx.getImageData(0, 0, maskW, maskH).data;
  } finally {
    // 严格在读取像素后立即归零 Canvas 释放 GPU 纹理，再进行纯 CPU 掩码构建
    if (canvas) {
      canvas.width = 0;
      canvas.height = 0;
      canvas = null;
    }
    release();
  }

  return buildPagePrintedInkMask(rgba, maskW, maskH, sourceWidth, sourceHeight);
}

/**
 * 按双页中缝裁剪窗口依次生成左/右半页送图（单次仅存活一个临时 Canvas，裁完立即释放 GPU 纹理）
 */
export async function prepareDualPageHalfVlmImages(
  sourceBlob: Blob,
  windows: DualPageCropWindows,
  qualityTier: 'fast' | 'balanced' | 'hd' = 'balanced',
  options?: PrepareVlmImageOptions,
): Promise<{ left: PreparedVlmImage; right: PreparedVlmImage }> {
  const preset = VLM_IMAGE_QUALITY_PRESETS[qualityTier] ?? VLM_IMAGE_QUALITY_PRESETS.balanced;
  const { decoded, release } = await acquireDecodedSource(sourceBlob);

  const renderHalf = async (
    startRatio: number,
    endRatio: number,
  ): Promise<PreparedVlmImage> => {
    let canvas: HTMLCanvasElement | null = null;
    try {
      const sx = Math.max(0, Math.min(decoded.width - 1, Math.floor(decoded.width * startRatio)));
      const ex = Math.max(sx + 1, Math.min(decoded.width, Math.ceil(decoded.width * endRatio)));
      const sw = Math.max(1, ex - sx);
      const sh = decoded.height;

      const longest = Math.max(sw, sh);
      const scale = longest > preset.maxEdge ? preset.maxEdge / longest : 1;
      const rawW = Math.max(1, Math.round(sw * scale));
      const rawH = Math.max(1, Math.round(sh * scale));
      const { width: targetWidth, height: targetHeight } = fitWithinMaxCanvasPixels(rawW, rawH);

      canvas = document.createElement('canvas');
      canvas.width = targetWidth;
      canvas.height = targetHeight;
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        throw new Error(`无法获取半页 Canvas 2D 上下文（${targetWidth}x${targetHeight}）`);
      }

      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, targetWidth, targetHeight);

      const applyGpuEnhance = Boolean(options?.enhanceMarks) && 'filter' in ctx;
      if (applyGpuEnhance) {
        ctx.filter = 'brightness(0.96) contrast(1.12) saturate(1.15)';
      }
      try {
        ctx.drawImage(decoded.source, sx, 0, sw, sh, 0, 0, targetWidth, targetHeight);
      } finally {
        if (applyGpuEnhance) {
          ctx.filter = 'none';
        }
      }

      const compressedBlob = await canvasToBlob(canvas, 'image/jpeg', preset.quality);
      const dataUrl = await blobToDataUrl(compressedBlob);
      return {
        dataUrl,
        width: targetWidth,
        height: targetHeight,
        sizeKb: Math.max(1, Math.round(compressedBlob.size / 1024)),
      };
    } finally {
      if (canvas) {
        canvas.width = 0;
        canvas.height = 0;
      }
    }
  };

  try {
    validateDecodedDimensions(decoded.width, decoded.height, '双页半页裁剪送图');
    const left = await renderHalf(windows.left.startRatio, windows.left.endRatio);
    const right = await renderHalf(windows.right.startRatio, windows.right.endRatio);
    return { left, right };
  } finally {
    release();
  }
}

/**
 * 计算 RGB 对应的 HSV 分量：h ∈ [0, 360), s ∈ [0, 1], v ∈ [0, 1]
 */
function rgbToHsv(r: number, g: number, b: number): [number, number, number] {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const delta = max - min;

  let h = 0;
  if (delta > 1e-6) {
    if (max === rn) {
      h = 60 * (((gn - bn) / delta) % 6);
    } else if (max === gn) {
      h = 60 * ((bn - rn) / delta + 2);
    } else {
      h = 60 * ((rn - gn) / delta + 4);
    }
    if (h < 0) {
      h += 360;
    }
  }

  const s = max === 0 ? 0 : delta / max;
  return [h, s, max];
}

export interface RgbaBufferLike {
  width: number;
  height: number;
  data: Uint8ClampedArray;
}

export interface CleanBufferGuardReport {
  fallbackTriggered: boolean;
  origNeutralDarkCount: number;
  afterPrimaryDarkCount: number;
  finalDarkCount: number;
}

interface CropPaperStats {
  bgR: number;
  bgG: number;
  bgB: number;
  bgLuma: number;
  p02Luma: number;
  origNeutralDarkCount: number;
  origNeutralDarkRatio: number;
}

function isVividChromaticStroke(
  r: number,
  g: number,
  b: number,
  bgR: number,
  bgG: number,
  bgB: number,
): boolean {
  // 按局部纸面底色做白平衡归一化，避免冷/暖色温阴影下的深灰印刷细线被误判为蓝/红笔
  const nr = Math.min(255, Math.round((r * 245) / Math.max(96, bgR)));
  const ng = Math.min(255, Math.round((g * 245) / Math.max(96, bgG)));
  const nb = Math.min(255, Math.round((b * 245) / Math.max(96, bgB)));
  const [h, s, v] = rgbToHsv(nr, ng, nb);
  const maxGB = ng >= nb ? ng : nb;
  const maxRG = nr >= ng ? nr : ng;

  const vividRed =
    ((h <= 25 || h >= 330) && s > 0.34 && v > 0.22 && nr - maxGB >= 32) ||
    (nr - maxGB >= 42 && s > 0.28);
  const vividBlue =
    (h >= 180 && h <= 260 && s > 0.32 && v > 0.2 && nb - maxRG >= 30) ||
    (nb - maxRG >= 40 && s > 0.26);
  const vividMagenta =
    h > 265 && h < 330 && s > 0.34 && v > 0.22 && nr - ng >= 30 && nb - ng >= 22;

  return vividRed || vividBlue || vividMagenta;
}

function analyzeCropPaperAndInk(imageData: RgbaBufferLike): CropPaperStats {
  const { width, height, data } = imageData;
  const total = Math.max(1, width * height);
  const hist = new Uint32Array(256);

  for (let i = 0; i < total; i += 1) {
    const p = i * 4;
    const luma = (77 * data[p] + 150 * data[p + 1] + 29 * data[p + 2]) >> 8;
    hist[luma] += 1;
  }

  const p02Target = Math.max(1, Math.floor(total * 0.02));
  const p85Target = Math.max(1, Math.floor(total * 0.85));
  let cum = 0;
  let p02Luma = 0;
  let bgLuma = 245;
  let foundP02 = false;
  for (let i = 0; i < 256; i += 1) {
    cum += hist[i];
    if (!foundP02 && cum >= p02Target) {
      p02Luma = i;
      foundP02 = true;
    }
    if (cum >= p85Target) {
      bgLuma = i;
      break;
    }
  }

  // 估算纸面高光主色（>= bgLuma - 12 且低饱和度像素的均值），用于色温补偿
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  let bgSamples = 0;
  const bgFloor = Math.max(120, bgLuma - 12);
  for (let i = 0; i < total; i += 1) {
    const p = i * 4;
    const r = data[p];
    const g = data[p + 1];
    const b = data[p + 2];
    const luma = (77 * r + 150 * g + 29 * b) >> 8;
    if (luma < bgFloor) continue;
    const maxC = r >= g ? (r >= b ? r : b) : g >= b ? g : b;
    const minC = r <= g ? (r <= b ? r : b) : g <= b ? g : b;
    if (maxC - minC > 36) continue;
    sumR += r;
    sumG += g;
    sumB += b;
    bgSamples += 1;
  }

  const bgR = bgSamples >= 8 ? Math.round(sumR / bgSamples) : Math.max(180, bgLuma);
  const bgG = bgSamples >= 8 ? Math.round(sumG / bgSamples) : Math.max(180, bgLuma);
  const bgB = bgSamples >= 8 ? Math.round(sumB / bgSamples) : Math.max(180, bgLuma);

  // 统计原图中清晰暗色非彩笔印刷像素数（兼容细线条小结构式墨迹占比 < 3% 的场景）
  const darkThresh = Math.min(212, Math.max(118, Math.round(bgLuma - Math.max(18, (bgLuma - p02Luma) * 0.25))));
  let origNeutralDarkCount = 0;
  for (let i = 0; i < total; i += 1) {
    const p = i * 4;
    const r = data[p];
    const g = data[p + 1];
    const b = data[p + 2];
    const luma = (77 * r + 150 * g + 29 * b) >> 8;
    if (luma > darkThresh) continue;
    if (isVividChromaticStroke(r, g, b, bgR, bgG, bgB)) continue;
    origNeutralDarkCount += 1;
  }

  return {
    bgR,
    bgG,
    bgB,
    bgLuma,
    p02Luma,
    origNeutralDarkCount,
    origNeutralDarkRatio: origNeutralDarkCount / total,
  };
}

function countDarkStrokePixels(imageData: RgbaBufferLike, lumaLimit = 205): number {
  const { width, height, data } = imageData;
  const total = width * height;
  let count = 0;
  for (let i = 0; i < total; i += 1) {
    const p = i * 4;
    const luma = (77 * data[p] + 150 * data[p + 1] + 29 * data[p + 2]) >> 8;
    if (luma <= lumaLimit) count += 1;
  }
  return count;
}

/**
 * 滤除红/蓝/紫批改笔迹，保留黑色印刷体并适度提亮纸面背景；
 * 引入局部纸面白平衡补偿与基于纸面主峰的保守提亮阈值，避免冷/暖色温阴影或抗锯齿细黑线被误洗成纯白。
 */
function applyRemoveRedBlue(imageData: RgbaBufferLike, stats: CropPaperStats): void {
  const { data } = imageData;
  const { bgR, bgG, bgB, bgLuma } = stats;
  const paperWhitenFloor = Math.max(212, bgLuma - 14);

  for (let i = 0; i < data.length; i += 4) {
    const r = data[i];
    const g = data[i + 1];
    const b = data[i + 2];

    // 纸面色温补偿后的相对 RGB，防止冷光阴影灰线触发 isBlue、暖光灰线触发 isRed
    const nr = Math.min(255, Math.round((r * 245) / Math.max(96, bgR)));
    const ng = Math.min(255, Math.round((g * 245) / Math.max(96, bgG)));
    const nb = Math.min(255, Math.round((b * 245) / Math.max(96, bgB)));
    const [h, s, v] = rgbToHsv(nr, ng, nb);
    const maxGB = ng >= nb ? ng : nb;
    const maxRG = nr >= ng ? nr : ng;

    const isRed =
      ((h <= 26 || h >= 328) && s > 0.25 && v > 0.2 && nr - maxGB >= 24) ||
      (nr - maxGB > 34 && s > 0.22);
    const isBlue =
      (h >= 175 && h <= 262 && s > 0.25 && v > 0.2 && nb - maxRG >= 24) ||
      (nb - maxRG > 32 && s > 0.2);
    const isMagenta =
      h > 265 && h < 328 && s > 0.26 && v > 0.22 && nr - ng >= 24 && nb - ng >= 18;

    if (isRed || isBlue || isMagenta) {
      data[i] = 255;
      data[i + 1] = 255;
      data[i + 2] = 255;
      data[i + 3] = 255;
      continue;
    }

    // 仅对接近纸面亮度的浅底色提亮，保护抗锯齿 1–2px 细黑化学键线不被误漂白
    const luma = (77 * r + 150 * g + 29 * b) >> 8;
    if (luma >= paperWhitenFloor && s < 0.14) {
      data[i] = 255;
      data[i + 1] = 255;
      data[i + 2] = 255;
    }
  }
}

/**
 * 利用 Uint32Array 积分图进行局部背景估计，去除拍照阴影并增强黑白文字对比度；
 * 针对小型细线条结构式（低墨迹占比）自动收紧窗口并放宽白截止阈值，避免 1–2px 细键线被洗白。
 */
function applyBwEnhance(imageData: RgbaBufferLike, isSmallFineLine = false): void {
  const { width, height, data } = imageData;
  const total = width * height;
  const gray = new Uint8Array(total);

  for (let idx = 0; idx < total; idx++) {
    const p = idx * 4;
    // 整数近似灰度（0..255），匹配 Uint32Array 积分图且大幅降低内存占用
    gray[idx] = (77 * data[p] + 150 * data[p + 1] + 29 * data[p + 2]) >> 8;
  }

  // 构建积分图（尺寸为 (width + 1) x (height + 1)，MAX_CANVAS_PIXELS * 255 < 2^32 无溢出）
  const stride = width + 1;
  const integral = new Uint32Array(stride * (height + 1));
  for (let y = 1; y <= height; y++) {
    let rowSum = 0;
    const srcOffset = (y - 1) * width;
    const dstOffset = y * stride;
    const prevOffset = (y - 1) * stride;
    for (let x = 1; x <= width; x++) {
      rowSum += gray[srcOffset + x - 1];
      integral[dstOffset + x] = integral[prevOffset + x] + rowSum;
    }
  }

  // 局部窗口半径随裁剪区域尺寸自适应（细线条小结构式适当收窄窗口减少背景稀释）
  const radius = isSmallFineLine
    ? Math.max(7, Math.min(16, Math.round(Math.min(width, height) * 0.12)))
    : Math.max(12, Math.round(Math.min(width, height) * 0.06));
  const whiteCutoff = isSmallFineLine ? 218 : 204;
  const blackFloor = isSmallFineLine ? 84 : 72;

  for (let y = 0; y < height; y++) {
    const y0 = Math.max(0, y - radius);
    const y1 = Math.min(height - 1, y + radius);
    for (let x = 0; x < width; x++) {
      const x0 = Math.max(0, x - radius);
      const x1 = Math.min(width - 1, x + radius);

      const area = (x1 - x0 + 1) * (y1 - y0 + 1);
      const sum =
        integral[(y1 + 1) * stride + (x1 + 1)] -
        integral[y0 * stride + (x1 + 1)] -
        integral[(y1 + 1) * stride + x0] +
        integral[y0 * stride + x0];

      const localMean = sum / area;
      const gVal = gray[y * width + x];

      // 比值归一化消除阴影，并做软阈值对比度拉伸保留清晰笔画边缘
      const normalized = (gVal / Math.max(localMean, 24)) * 238;
      // 细线条保护：若像素明显比局部背景暗 >= 16 级，禁止直接漂白为 255
      const effectiveNormalized =
        isSmallFineLine && localMean - gVal >= 16
          ? Math.min(normalized, whiteCutoff - 12)
          : normalized;

      let out: number;
      if (effectiveNormalized >= whiteCutoff) {
        out = 255;
      } else if (effectiveNormalized <= blackFloor) {
        out = Math.max(0, Math.round((effectiveNormalized / blackFloor) * 28));
      } else {
        const t = (effectiveNormalized - blackFloor) / (whiteCutoff - blackFloor);
        // S 曲线对比度增强
        const curved = t * t * (3 - 2 * t);
        out = Math.round(28 + curved * (255 - 28));
      }

      const p = (y * width + x) * 4;
      data[p] = out;
      data[p + 1] = out;
      data[p + 2] = out;
      data[p + 3] = 255;
    }
  }
}

/**
 * 温和保墨对比度回退增强（当主净化路径导致细线条小结构式墨迹丢失率异常高时触发）：
 * - 基于纸面主峰做白平衡去底色；
 * - 仅在 remove_red_blue 下温和剔除高饱和鲜艳红/蓝笔；
 * - 按 [p02, bgLuma - 10] 做温和伽马对比度拉伸，完整保留 1–2px 细黑键线与原子符号。
 */
function applyGentleInkPreserveEnhance(
  imageData: RgbaBufferLike,
  cleanMode: Exclude<CleanMode, 'original'>,
  stats: CropPaperStats,
): void {
  const { width, height, data } = imageData;
  const total = width * height;
  const { bgR, bgG, bgB, bgLuma, p02Luma } = stats;

  const whiteAnchor = Math.max(130, bgLuma - 10);
  const darkAnchor = Math.min(p02Luma, Math.max(0, whiteAnchor - 24));
  const span = Math.max(18, whiteAnchor - darkAnchor);

  for (let i = 0; i < total; i += 1) {
    const p = i * 4;
    const r = data[p];
    const g = data[p + 1];
    const b = data[p + 2];

    if (cleanMode === 'remove_red_blue' && isVividChromaticStroke(r, g, b, bgR, bgG, bgB)) {
      data[p] = 255;
      data[p + 1] = 255;
      data[p + 2] = 255;
      data[p + 3] = 255;
      continue;
    }

    const luma = (77 * r + 150 * g + 29 * b) >> 8;
    if (luma >= whiteAnchor) {
      data[p] = 255;
      data[p + 1] = 255;
      data[p + 2] = 255;
      data[p + 3] = 255;
      continue;
    }

    const t = Math.max(0, Math.min(1, (luma - darkAnchor) / span));
    // 温和加深细黑笔画（gamma > 1 拉暗中间灰抗锯齿像素，同时高光区自然过渡到白纸）
    const out = Math.round(Math.pow(t, 1.35) * 245);
    data[p] = out;
    data[p + 1] = out;
    data[p + 2] = out;
    data[p + 3] = 255;
  }
}

/**
 * 带「防洗白墨迹保底守卫」的统一插图/裁剪图净化入口（纯像素函数，支持 Node 单元测试）：
 * - 净化前统计原图有效非彩笔印刷像素数；
 * - 执行主净化（去红蓝或黑白增强）后核查剩余暗色笔画像素占比；
 * - 若原图包含清晰暗色笔画而主净化导致 > 62% 笔画丢失或近乎纯白，自动回退至温和保墨增强，
 *   根治环氧乙烷等细线条小结构式静默洗白问题。
 */
export function cleanImageBufferWithGuard(
  imageData: RgbaBufferLike,
  cleanMode: Exclude<CleanMode, 'original'>,
): CleanBufferGuardReport {
  const { width, height, data } = imageData;
  const total = width * height;
  if (total <= 0 || data.length < total * 4) {
    return {
      fallbackTriggered: false,
      origNeutralDarkCount: 0,
      afterPrimaryDarkCount: 0,
      finalDarkCount: 0,
    };
  }

  const stats = analyzeCropPaperAndInk(imageData);
  const isSmallFineLine = total <= 80_000 || stats.origNeutralDarkRatio < 0.06;
  const snapshot = new Uint8ClampedArray(data);

  if (cleanMode === 'remove_red_blue') {
    applyRemoveRedBlue(imageData, stats);
  } else {
    applyBwEnhance(imageData, isSmallFineLine);
  }

  const afterPrimaryDarkCount = countDarkStrokePixels(imageData, 205);
  const afterPrimaryVisibleCount = countDarkStrokePixels(imageData, 220);

  const hasMeaningfulOrigInk =
    stats.origNeutralDarkCount >= Math.max(6, Math.round(total * 0.0012));
  const severeInkLoss =
    hasMeaningfulOrigInk &&
    (afterPrimaryDarkCount < Math.max(4, Math.round(stats.origNeutralDarkCount * 0.38)) ||
      afterPrimaryVisibleCount < Math.max(6, Math.round(stats.origNeutralDarkCount * 0.5)));

  if (!severeInkLoss) {
    return {
      fallbackTriggered: false,
      origNeutralDarkCount: stats.origNeutralDarkCount,
      afterPrimaryDarkCount,
      finalDarkCount: afterPrimaryDarkCount,
    };
  }

  // 触发防洗白保底守卫：恢复原始像素并执行温和保墨对比度增强
  data.set(snapshot);
  applyGentleInkPreserveEnhance(imageData, cleanMode, stats);
  const finalDarkCount = countDarkStrokePixels(imageData, 205);

  return {
    fallbackTriggered: true,
    origNeutralDarkCount: stats.origNeutralDarkCount,
    afterPrimaryDarkCount,
    finalDarkCount,
  };
}

function clampCoord(val: number): number {
  if (!Number.isFinite(val)) return 0;
  return Math.min(1000, Math.max(0, val));
}

export interface CropAndCleanOptions {
  /** 启用连通域防切边自动扩边算法（专为 FIG 化学结构式/几何图设计，防止切掉 HO-、H2C—CH2 等边缘符号） */
  inkAwarePadding?: boolean;
  /** 可选边界约束框（0–1000 归一化 BBox，例如所属题框），防止扩边跨出当前题目 */
  clampBoundsBBox?: BBox;
}

const MAX_INK_AWARE_CROP_CONCURRENCY = 2;
let activeInkAwareCropCount = 0;
const inkAwareCropWaiters: Array<() => void> = [];

async function acquireInkAwareCropSlot(): Promise<() => void> {
  if (activeInkAwareCropCount < MAX_INK_AWARE_CROP_CONCURRENCY) {
    activeInkAwareCropCount += 1;
  } else {
    await new Promise<void>((resolve) => {
      inkAwareCropWaiters.push(resolve);
    });
    activeInkAwareCropCount += 1;
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeInkAwareCropCount = Math.max(0, activeInkAwareCropCount - 1);
    const next = inkAwareCropWaiters.shift();
    if (next) next();
  };
}

/**
 * 按 0-1000 归一化 BBox ([ymin, xmin, ymax, xmax]) 裁剪图像并执行像素净化
 * 同源 sourceBlob 复用单次解码缓存，避免一页多题重复解码原图
 */
export async function cropAndCleanBBox(
  sourceBlob: Blob,
  bbox: BBox,
  cleanMode: CleanMode,
  options?: CropAndCleanOptions,
): Promise<Blob> {
  const releaseInkSlot = options?.inkAwarePadding ? await acquireInkAwareCropSlot() : null;
  let releaseSource: (() => void) | null = null;
  let canvas: HTMLCanvasElement | null = null;
  let haloCanvas: HTMLCanvasElement | null = null;
  try {
    const acquired = await acquireDecodedSource(sourceBlob);
    const decoded = acquired.decoded;
    releaseSource = acquired.release;

    validateDecodedDimensions(decoded.width, decoded.height, '裁剪原图');

    const rawY0 = clampCoord(bbox[0]);
    const rawX0 = clampCoord(bbox[1]);
    const rawY1 = clampCoord(bbox[2]);
    const rawX1 = clampCoord(bbox[3]);
    const ymin = Math.min(rawY0, rawY1);
    const xmin = Math.min(rawX0, rawX1);
    const ymax = Math.max(ymin + 1, Math.max(rawY0, rawY1));
    const xmax = Math.max(xmin + 1, Math.max(rawX0, rawX1));

    let sx = Math.min(decoded.width - 1, Math.round((xmin / 1000) * decoded.width));
    let sy = Math.min(decoded.height - 1, Math.round((ymin / 1000) * decoded.height));
    let ex = Math.min(decoded.width, Math.max(sx + 1, Math.round((xmax / 1000) * decoded.width)));
    let ey = Math.min(decoded.height, Math.max(sy + 1, Math.round((ymax / 1000) * decoded.height)));

    if (options?.inkAwarePadding) {
      const maxExpandRatio = 0.038;
      const maxExtX = Math.max(10, Math.round(decoded.width * maxExpandRatio));
      const maxExtY = Math.max(10, Math.round(decoded.height * maxExpandRatio));

      let boundL = 0;
      let boundT = 0;
      let boundR = decoded.width;
      let boundB = decoded.height;
      if (options.clampBoundsBBox) {
        // 与阶段二 OCR 裁剪留白对齐（至少 1.8%），且约束框仅限制外扩、绝不向内裁切显式 fig.bbox
        const qPadX = Math.round(decoded.width * 0.018);
        const qPadY = Math.round(decoded.height * 0.014);
        const qY0 = Math.min(clampCoord(options.clampBoundsBBox[0]), clampCoord(options.clampBoundsBBox[2]));
        const qY1 = Math.max(clampCoord(options.clampBoundsBBox[0]), clampCoord(options.clampBoundsBBox[2]));
        const qX0 = Math.min(clampCoord(options.clampBoundsBBox[1]), clampCoord(options.clampBoundsBBox[3]));
        const qX1 = Math.max(clampCoord(options.clampBoundsBBox[1]), clampCoord(options.clampBoundsBBox[3]));
        const candL = Math.max(0, Math.round((qX0 / 1000) * decoded.width) - qPadX);
        const candT = Math.max(0, Math.round((qY0 / 1000) * decoded.height) - qPadY);
        const candR = Math.min(decoded.width, Math.round((qX1 / 1000) * decoded.width) + qPadX);
        const candB = Math.min(decoded.height, Math.round((qY1 / 1000) * decoded.height) + qPadY);
        const hasOverlap =
          candR > candL + 2 &&
          candB > candT + 2 &&
          Math.min(candR, ex) > Math.max(candL, sx) &&
          Math.min(candB, ey) > Math.max(candT, sy);
        if (hasOverlap) {
          boundL = Math.min(sx, candL);
          boundT = Math.min(sy, candT);
          boundR = Math.max(ex, candR);
          boundB = Math.max(ey, candB);
        }
      }

      const haloLeft = Math.max(boundL, sx - maxExtX);
      const haloTop = Math.max(boundT, sy - maxExtY);
      const haloRight = Math.min(boundR, ex + maxExtX);
      const haloBottom = Math.min(boundB, ey + maxExtY);
      const haloW = Math.max(1, haloRight - haloLeft);
      const haloH = Math.max(1, haloBottom - haloTop);

      // 对超过 2.5MP 的大图按等比降采样至 <= 1.5MP 掩码计算 CCA，避免静默丢失防切边外扩
      const MAX_HALO_PIXELS = 2_500_000;
      const DOWNSAMPLED_TARGET_PIXELS = 1_500_000;
      const haloPixels = haloW * haloH;
      const maskScale =
        haloPixels > MAX_HALO_PIXELS ? Math.sqrt(DOWNSAMPLED_TARGET_PIXELS / haloPixels) : 1;
      const maskW = Math.max(1, Math.round(haloW * maskScale));
      const maskH = Math.max(1, Math.round(haloH * maskScale));

      haloCanvas = document.createElement('canvas');
      haloCanvas.width = maskW;
      haloCanvas.height = maskH;
      const haloCtx = haloCanvas.getContext('2d', { willReadFrequently: true });
      let haloRgba: Uint8ClampedArray | null = null;
      if (haloCtx) {
        haloCtx.fillStyle = '#ffffff';
        haloCtx.fillRect(0, 0, maskW, maskH);
        haloCtx.drawImage(
          decoded.source,
          haloLeft,
          haloTop,
          haloW,
          haloH,
          0,
          0,
          maskW,
          maskH,
        );
        // 拷贝独立缓冲区后再释放光晕 Canvas 纹理，避免部分浏览器复用底层 backing store
        haloRgba = new Uint8ClampedArray(haloCtx.getImageData(0, 0, maskW, maskH).data);
      }
      haloCanvas.width = 0;
      haloCanvas.height = 0;
      haloCanvas = null;

      if (haloRgba) {
        const scaleX = maskW / haloW;
        const scaleY = maskH / haloH;
        const refined = computeInkAwareExpandedCropRect(
          haloRgba,
          maskW,
          maskH,
          {
            x: (sx - haloLeft) * scaleX,
            y: (sy - haloTop) * scaleY,
            width: Math.max(1, (ex - sx) * scaleX),
            height: Math.max(1, (ey - sy) * scaleY),
          },
          {
            width: Math.max(1, Math.round(decoded.width * scaleX)),
            height: Math.max(1, Math.round(decoded.height * scaleY)),
          },
          {
            maxExpandRatio,
            breathingPx: 2,
            idleWhiteMarginPx: 3,
          },
        );
        const mappedLeft = Math.max(boundL, Math.floor(haloLeft + refined.x / scaleX));
        const mappedTop = Math.max(boundT, Math.floor(haloTop + refined.y / scaleY));
        const mappedRight = Math.min(
          boundR,
          Math.max(mappedLeft + 1, Math.ceil(haloLeft + (refined.x + refined.width) / scaleX)),
        );
        const mappedBottom = Math.min(
          boundB,
          Math.max(mappedTop + 1, Math.ceil(haloTop + (refined.y + refined.height) / scaleY)),
        );
        sx = mappedLeft;
        sy = mappedTop;
        ex = mappedRight;
        ey = mappedBottom;
      }
    }

    const sw = Math.max(1, ex - sx);
    const sh = Math.max(1, ey - sy);
    const { width: dstW, height: dstH } = fitWithinMaxCanvasPixels(sw, sh);

    canvas = document.createElement('canvas');
    canvas.width = dstW;
    canvas.height = dstH;

    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) {
      throw new Error(`无法获取 Canvas 2D 上下文（裁剪尺寸 ${dstW}x${dstH}）`);
    }

    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, dstW, dstH);
    ctx.drawImage(decoded.source, sx, sy, sw, sh, 0, 0, dstW, dstH);

    if (cleanMode === 'original') {
      return await canvasToBlob(canvas, 'image/jpeg', 0.92);
    }

    const imageData = ctx.getImageData(0, 0, dstW, dstH);
    cleanImageBufferWithGuard(imageData, cleanMode);
    ctx.putImageData(imageData, 0, 0);

    // 净化后的图片使用 PNG 避免文字和线条边缘出现压缩噪点
    return await canvasToBlob(canvas, 'image/png');
  } finally {
    if (releaseSource) {
      releaseSource();
    }
    if (releaseInkSlot) {
      releaseInkSlot();
    }
    if (haloCanvas) {
      haloCanvas.width = 0;
      haloCanvas.height = 0;
    }
    if (canvas) {
      canvas.width = 0;
      canvas.height = 0;
    }
  }
}
