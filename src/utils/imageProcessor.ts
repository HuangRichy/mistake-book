import type { BBox, CleanMode } from '../types/schema';
import type { DualPageCropWindows } from './dualPageSplit';
import {
  computeInkAwareExpandedCropRect,
  eraseResidualInkInExclusionBoxes,
  type PixelRect,
} from './inkAwareCrop';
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

interface LocalBackgroundGrid {
  gw: number;
  gh: number;
  bgLuma: Float32Array;
  bgR: Float32Array;
  bgG: Float32Array;
  bgB: Float32Array;
}

function boxBlurGrid(
  src: Float32Array,
  gw: number,
  gh: number,
  radius: number,
): Float32Array<ArrayBuffer> {
  const tmp = new Float32Array(gw * gh);
  const dst = new Float32Array(gw * gh);

  for (let y = 0; y < gh; y += 1) {
    const row = y * gw;
    for (let x = 0; x < gw; x += 1) {
      const x0 = Math.max(0, x - radius);
      const x1 = Math.min(gw - 1, x + radius);
      let sum = 0;
      for (let kx = x0; kx <= x1; kx += 1) {
        sum += src[row + kx];
      }
      tmp[row + x] = sum / (x1 - x0 + 1);
    }
  }

  for (let y = 0; y < gh; y += 1) {
    const y0 = Math.max(0, y - radius);
    const y1 = Math.min(gh - 1, y + radius);
    const inv = 1 / (y1 - y0 + 1);
    for (let x = 0; x < gw; x += 1) {
      let sum = 0;
      for (let ky = y0; ky <= y1; ky += 1) {
        sum += tmp[ky * gw + x];
      }
      dst[y * gw + x] = sum * inv;
    }
  }

  return dst;
}

/**
 * 局部光照背景估计（Local Background Estimation）：
 * 1. 将裁剪图按 1/4–1/8 降采样至粗网格，在每个局部块内排除彩色笔迹后取高分位（85 分位）估算真实纸面底色 B(x,y)；
 * 2. 两遍可分离平滑滤波消除块状边界，供后续双线性插值回原图尺寸执行背景归一化除平。
 */
function estimateLocalPaperBackground(imageData: RgbaBufferLike): LocalBackgroundGrid {
  const { width, height, data } = imageData;
  const minDim = Math.min(width, height);
  const maxDim = Math.max(width, height);
  // 常规插图约 1/6–1/8 降采样；超小结构式（如 90×60）使用 1/4 保持细腻背景估计
  let ds = minDim >= 240 ? 8 : minDim >= 120 ? 6 : 4;
  if (Math.ceil(maxDim / ds) > 160) {
    ds = Math.ceil(maxDim / 160);
  }
  const gw = Math.max(4, Math.ceil(width / ds));
  const gh = Math.max(4, Math.ceil(height / ds));
  const cellCount = gw * gh;

  let bgLuma = new Float32Array(cellCount);
  let bgR = new Float32Array(cellCount);
  let bgG = new Float32Array(cellCount);
  let bgB = new Float32Array(cellCount);

  const hist = new Uint32Array(256);
  const blockHalf = Math.max(ds, Math.round(ds * 1.35));

  for (let gy = 0; gy < gh; gy += 1) {
    const cy = Math.min(height - 1, Math.round(((gy + 0.5) / gh) * height));
    const y0 = Math.max(0, cy - blockHalf);
    const y1 = Math.min(height - 1, cy + blockHalf);

    for (let gx = 0; gx < gw; gx += 1) {
      const cx = Math.min(width - 1, Math.round(((gx + 0.5) / gw) * width));
      const x0 = Math.max(0, cx - blockHalf);
      const x1 = Math.min(width - 1, cx + blockHalf);

      hist.fill(0);
      let neutralCount = 0;
      const sampleStep = (x1 - x0 + 1) * (y1 - y0 + 1) > 400 ? 2 : 1;

      for (let y = y0; y <= y1; y += sampleStep) {
        const rowOff = y * width;
        for (let x = x0; x <= x1; x += sampleStep) {
          const p = (rowOff + x) * 4;
          const r = data[p];
          const g = data[p + 1];
          const b = data[p + 2];
          const maxC = r >= g ? (r >= b ? r : b) : g >= b ? g : b;
          const minC = r <= g ? (r <= b ? r : b) : g <= b ? g : b;
          const delta = maxC - minC;
          const sat = maxC === 0 ? 0 : delta / maxC;
          // 排除明显彩笔像素，避免大片红/蓝涂画拉偏纸底色估计
          if (delta >= 38 && sat >= 0.28) continue;
          const luma = (77 * r + 150 * g + 29 * b) >> 8;
          hist[luma] += 1;
          neutralCount += 1;
        }
      }

      let p85 = 240;
      if (neutralCount >= 4) {
        const target = Math.max(1, Math.floor(neutralCount * 0.85));
        let cum = 0;
        for (let i = 0; i < 256; i += 1) {
          cum += hist[i];
          if (cum >= target) {
            p85 = i;
            break;
          }
        }
      } else {
        // 极端回退：统计所有像素 85 分位
        hist.fill(0);
        let allCnt = 0;
        for (let y = y0; y <= y1; y += sampleStep) {
          const rowOff = y * width;
          for (let x = x0; x <= x1; x += sampleStep) {
            const p = (rowOff + x) * 4;
            const luma = (77 * data[p] + 150 * data[p + 1] + 29 * data[p + 2]) >> 8;
            hist[luma] += 1;
            allCnt += 1;
          }
        }
        const target = Math.max(1, Math.floor(allCnt * 0.85));
        let cum = 0;
        for (let i = 0; i < 256; i += 1) {
          cum += hist[i];
          if (cum >= target) {
            p85 = i;
            break;
          }
        }
      }

      // 在 >= p85 - 10 的局部纸面高光像素上计算纸底 RGB 均值（用于色温白平衡补偿）
      const floorLuma = Math.max(40, p85 - 10);
      let sR = 0;
      let sG = 0;
      let sB = 0;
      let sCnt = 0;
      for (let y = y0; y <= y1; y += sampleStep) {
        const rowOff = y * width;
        for (let x = x0; x <= x1; x += sampleStep) {
          const p = (rowOff + x) * 4;
          const r = data[p];
          const g = data[p + 1];
          const b = data[p + 2];
          const luma = (77 * r + 150 * g + 29 * b) >> 8;
          if (luma < floorLuma) continue;
          const maxC = r >= g ? (r >= b ? r : b) : g >= b ? g : b;
          const minC = r <= g ? (r <= b ? r : b) : g <= b ? g : b;
          if (maxC - minC > 38) continue;
          sR += r;
          sG += g;
          sB += b;
          sCnt += 1;
        }
      }

      const idx = gy * gw + gx;
      bgLuma[idx] = Math.max(40, p85);
      if (sCnt >= 2) {
        bgR[idx] = Math.max(40, sR / sCnt);
        bgG[idx] = Math.max(40, sG / sCnt);
        bgB[idx] = Math.max(40, sB / sCnt);
      } else {
        bgR[idx] = bgLuma[idx];
        bgG[idx] = bgLuma[idx];
        bgB[idx] = bgLuma[idx];
      }
    }
  }

  // 两遍可分离平滑滤波，保证阴影渐变区域平滑过渡无块状噪斑
  const blurRadius = Math.max(1, Math.min(3, Math.round(Math.min(gw, gh) * 0.14)));
  for (let pass = 0; pass < 2; pass += 1) {
    bgLuma = boxBlurGrid(bgLuma, gw, gh, blurRadius);
    bgR = boxBlurGrid(bgR, gw, gh, blurRadius);
    bgG = boxBlurGrid(bgG, gw, gh, blurRadius);
    bgB = boxBlurGrid(bgB, gw, gh, blurRadius);
  }

  return { gw, gh, bgLuma, bgR, bgG, bgB };
}

function isColoredHandwritingPixel(
  r: number,
  g: number,
  b: number,
  bgR: number,
  bgG: number,
  bgB: number,
): boolean {
  // 先按局部纸底色做白平衡归一化，避免冷光阴影下的深灰细黑线误判为蓝笔、暖光灰线误判为红笔
  const nr = Math.min(255, (r * 245) / Math.max(40, bgR));
  const ng = Math.min(255, (g * 245) / Math.max(40, bgG));
  const nb = Math.min(255, (b * 245) / Math.max(40, bgB));
  const [h, s, v] = rgbToHsv(nr, ng, nb);

  const rawRedExcess = r - (g >= b ? g : b);
  const normRedExcess = nr - (ng >= nb ? ng : nb);
  const normBlueExcess = nb - (nr >= ng ? nr : ng);

  // 红/粉/橙红/偏棕红手写笔迹（满足 R - max(G,B) > 18 且色相/亮度命中，或强红通道优势）
  const isRedOrangePink =
    ((rawRedExcess > 18 || normRedExcess > 18) &&
      (h <= 38 || h >= 318) &&
      s >= 0.14 &&
      v >= 0.16) ||
    (normRedExcess >= 28 && s >= 0.16 && v >= 0.14);

  // 蓝/青色手写笔迹（严格基于色温补偿后的蓝通道优势，防止冷光黑线误伤）
  const isBlueCyan =
    (normBlueExcess > 18 && h >= 172 && h <= 268 && s >= 0.16 && v >= 0.16) ||
    (normBlueExcess >= 28 && s >= 0.16 && v >= 0.14);

  // 洋红/紫色手写笔迹
  const isMagentaPurple =
    h > 268 && h < 318 && s >= 0.18 && v >= 0.18 && nr - ng >= 18 && nb - ng >= 14;

  return isRedOrangePink || isBlueCyan || isMagentaPurple;
}

/**
 * 将背景归一化展平后的灰度缓冲（0..255，纸底已对齐 ~255）映射为柔和无噪斑的纯白底高对比图像：
 * - >= whitePoint 平滑压至纯白 255；
 * - <= blackFloor 压至深黑印刷墨迹；
 * - < knee（默认 205）适度加深对比度保留 1–2px 细黑化学键线与抗锯齿边缘；
 * - [knee, whitePoint] 平滑过渡，彻底消除硬二值化产生的噪斑与灰底。
 */
function applySmoothToneCurve(
  flattened: Uint8Array,
  outRgba: Uint8ClampedArray,
  whitePoint: number,
  knee: number,
  blackFloor: number,
  darkGamma: number,
): number {
  const total = flattened.length;
  const inkSpan = Math.max(16, knee - blackFloor);
  const rolloffSpan = Math.max(8, whitePoint - knee);
  const kneeOut = 166;
  let darkCount = 0;

  for (let i = 0; i < total; i += 1) {
    const v = flattened[i];
    let out: number;
    if (v >= whitePoint) {
      out = 255;
    } else if (v <= blackFloor) {
      out = Math.max(0, Math.round((v / Math.max(1, blackFloor)) * 20));
    } else if (v <= knee) {
      const t = (v - blackFloor) / inkSpan;
      out = Math.round(20 + Math.pow(t, darkGamma) * (kneeOut - 20));
    } else {
      const u = (v - knee) / rolloffSpan;
      const smooth = u * u * (3 - 2 * u);
      out = Math.round(kneeOut + smooth * (255 - kneeOut));
    }

    if (out <= 205) {
      darkCount += 1;
    }
    const p = i * 4;
    outRgba[p] = out;
    outRgba[p + 1] = out;
    outRgba[p + 2] = out;
    outRgba[p + 3] = 255;
  }

  return darkCount;
}

/**
 * 局部光照背景归一化白底净化管线（Local Background Division，纯像素函数，支持 Node 单元测试）：
 * 1. 降采样估算每个像素处的真实纸张底色 B(x,y) 并双线性放大回原尺寸；
 * 2. 仅在去红蓝笔迹（remove_red_blue）模式下将红/粉/橙/蓝/紫等彩色手写像素置纯白 (255,255,255)，bw_enhance 完整保留彩色配图与辅助线；
 * 3. 对非彩笔像素执行背景归一化除平 v' = clamp(v / max(B, 40) * 255)，将灰暗不均纸底拉平至 ~255 纯白同时完整保留细黑键线相对暗度；
 * 4. 施加温和连续软阈值/S 曲线；仅在极端异常（原图有清晰暗笔画但输出几乎无暗像素）时放宽白点压制参数在已展平图上重试，绝不回退到未去底的深灰原图。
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

  const bg = estimateLocalPaperBackground(imageData);
  const { gw, gh, bgLuma, bgR, bgG, bgB } = bg;
  const flattened = new Uint8Array(total);
  let origNeutralDarkCount = 0;

  // 逐像素双线性插值局部纸底 B(x,y)；仅在 remove_red_blue 模式下剥离彩笔，再执行背景归一化除平
  const scaleX = width > 1 ? (gw - 1) / (width - 1) : 0;
  const scaleY = height > 1 ? (gh - 1) / (height - 1) : 0;

  for (let y = 0; y < height; y += 1) {
    const gyF = y * scaleY;
    const gy0 = Math.floor(gyF);
    const gy1 = Math.min(gh - 1, gy0 + 1);
    const ty = gyF - gy0;
    const itY = 1 - ty;
    const row0 = gy0 * gw;
    const row1 = gy1 * gw;
    const imgRow = y * width;

    for (let x = 0; x < width; x += 1) {
      const gxF = x * scaleX;
      const gx0 = Math.floor(gxF);
      const gx1 = Math.min(gw - 1, gx0 + 1);
      const tx = gxF - gx0;
      const itX = 1 - tx;

      const w00 = itX * itY;
      const w10 = tx * itY;
      const w01 = itX * ty;
      const w11 = tx * ty;

      const idx00 = row0 + gx0;
      const idx10 = row0 + gx1;
      const idx01 = row1 + gx0;
      const idx11 = row1 + gx1;

      const localB =
        bgLuma[idx00] * w00 + bgLuma[idx10] * w10 + bgLuma[idx01] * w01 + bgLuma[idx11] * w11;
      const localR = bgR[idx00] * w00 + bgR[idx10] * w10 + bgR[idx01] * w01 + bgR[idx11] * w11;
      const localG = bgG[idx00] * w00 + bgG[idx10] * w10 + bgG[idx01] * w01 + bgG[idx11] * w11;
      const localBl = bgB[idx00] * w00 + bgB[idx10] * w10 + bgB[idx01] * w01 + bgB[idx11] * w11;

      const idx = imgRow + x;
      const p = idx * 4;
      const r = data[p];
      const g = data[p + 1];
      const b = data[p + 2];

      if (
        cleanMode === 'remove_red_blue' &&
        isColoredHandwritingPixel(r, g, b, localR, localG, localBl)
      ) {
        flattened[idx] = 255;
        continue;
      }

      const v = (77 * r + 150 * g + 29 * b) >> 8;
      const safeB = localB > 40 ? localB : 40;
      const normV = Math.min(255, Math.max(0, Math.round((v / safeB) * 255)));
      flattened[idx] = normV;

      // 相对局部纸底有明确暗度落差（比局部背景暗 >= 14%）视为有效原图印刷笔画
      if (normV <= 220) {
        origNeutralDarkCount += 1;
      }
    }
  }

  // 主曲线：whitePoint = 232 / 230 平滑压纯白，knee = 205 柔和加深细黑笔画
  const primaryWhitePoint = cleanMode === 'bw_enhance' ? 230 : 232;
  const primaryBlackFloor = cleanMode === 'bw_enhance' ? 72 : 64;
  const primaryGamma = cleanMode === 'bw_enhance' ? 1.25 : 1.15;

  const afterPrimaryDarkCount = applySmoothToneCurve(
    flattened,
    data,
    primaryWhitePoint,
    205,
    primaryBlackFloor,
    primaryGamma,
  );

  const hasMeaningfulOrigInk =
    origNeutralDarkCount >= Math.max(6, Math.round(total * 0.001));
  const severeInkLoss =
    hasMeaningfulOrigInk &&
    afterPrimaryDarkCount < Math.max(4, Math.round(origNeutralDarkCount * 0.35));

  if (!severeInkLoss) {
    return {
      fallbackTriggered: false,
      origNeutralDarkCount,
      afterPrimaryDarkCount,
      finalDarkCount: afterPrimaryDarkCount,
    };
  }

  // 极端低对比度重试：仅放宽已展平白底图的白点压制参数，绝不退回未去底的灰暗原图
  const finalDarkCount = applySmoothToneCurve(flattened, data, 244, 224, 52, 1.35);
  return {
    fallbackTriggered: true,
    origNeutralDarkCount,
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
  /** 可选外部硬禁区框（0–1000 归一化 BBox 数组，来自端侧 ONNX 版面检测），防止聚类跨行吸收并在洗白后抹白外部残留墨迹 */
  exclusionBBoxes?: readonly BBox[];
  /** 可选端侧 ONNX figure 框（0–1000 归一化 BBox 数组，供宽幅路线图优先对齐） */
  onnxFigureBBoxes?: readonly BBox[];
  /** 可选底部硬停归一化 Y 坐标（0–1000，例如宽幅路线图下方首行 `(1)` 小问顶缘留白） */
  bottomHardStopNormY?: number;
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

    const origSx = Math.min(decoded.width - 1, Math.round((xmin / 1000) * decoded.width));
    const origSy = Math.min(decoded.height - 1, Math.round((ymin / 1000) * decoded.height));
    const origEx = Math.min(
      decoded.width,
      Math.max(origSx + 1, Math.round((xmax / 1000) * decoded.width)),
    );
    const origEy = Math.min(
      decoded.height,
      Math.max(origSy + 1, Math.round((ymax / 1000) * decoded.height)),
    );

    let sx = origSx;
    let sy = origSy;
    let ex = origEx;
    let ey = origEy;

    // 预解析外部硬禁区为原图像素矩形
    const sourceExclusionRects: PixelRect[] = [];
    if (Array.isArray(options?.exclusionBBoxes) && options.exclusionBBoxes.length > 0) {
      for (const eb of options.exclusionBBoxes) {
        if (!Array.isArray(eb) || eb.length < 4) continue;
        const ey0 = Math.min(clampCoord(eb[0]), clampCoord(eb[2]));
        const ey1 = Math.max(clampCoord(eb[0]), clampCoord(eb[2]));
        const ex0 = Math.min(clampCoord(eb[1]), clampCoord(eb[3]));
        const ex1 = Math.max(clampCoord(eb[1]), clampCoord(eb[3]));
        const px0 = Math.round((ex0 / 1000) * decoded.width);
        const py0 = Math.round((ey0 / 1000) * decoded.height);
        const px1 = Math.round((ex1 / 1000) * decoded.width);
        const py1 = Math.round((ey1 / 1000) * decoded.height);
        if (px1 > px0 + 1 && py1 > py0 + 1) {
          sourceExclusionRects.push({
            x: px0,
            y: py0,
            width: px1 - px0,
            height: py1 - py0,
          });
        }
      }
    }

    const bottomHardStopPx =
      typeof options?.bottomHardStopNormY === 'number' &&
      Number.isFinite(options.bottomHardStopNormY)
        ? Math.round((clampCoord(options.bottomHardStopNormY) / 1000) * decoded.height)
        : undefined;

    if (options?.inkAwarePadding) {
      // Seeded CC Grouping 宽松局部 ROI 探测窗口：四面至少外扩 max(36px, 原图对应边 * 0.04)
      const maxExpandRatio = 0.04;
      const maxExtX = Math.max(36, Math.round(decoded.width * maxExpandRatio));
      const maxExtY = Math.max(36, Math.round(decoded.height * maxExpandRatio));

      let boundL = 0;
      let boundT = 0;
      let boundR = decoded.width;
      let boundB = decoded.height;
      if (options.clampBoundsBBox) {
        // 与阶段二 OCR 裁剪留白对齐（至少 1.8%，且对贴近题框边缘的小结构式保留 36px 探测裕度）
        const qPadX = Math.max(36, Math.round(decoded.width * 0.022));
        const qPadY = Math.max(32, Math.round(decoded.height * 0.018));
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
        const haloExclusionBoxes: PixelRect[] | undefined =
          sourceExclusionRects.length > 0
            ? sourceExclusionRects.map((r) => ({
                x: (r.x - haloLeft) * scaleX,
                y: (r.y - haloTop) * scaleY,
                width: r.width * scaleX,
                height: r.height * scaleY,
              }))
            : undefined;
        const haloOnnxFigureBoxes: PixelRect[] | undefined =
          Array.isArray(options.onnxFigureBBoxes) && options.onnxFigureBBoxes.length > 0
            ? options.onnxFigureBBoxes
                .filter((fb) => Array.isArray(fb) && fb.length >= 4)
                .map((fb) => {
                  const fy0 = Math.min(clampCoord(fb[0]), clampCoord(fb[2]));
                  const fy1 = Math.max(clampCoord(fb[0]), clampCoord(fb[2]));
                  const fx0 = Math.min(clampCoord(fb[1]), clampCoord(fb[3]));
                  const fx1 = Math.max(clampCoord(fb[1]), clampCoord(fb[3]));
                  const px0 = Math.round((fx0 / 1000) * decoded.width);
                  const py0 = Math.round((fy0 / 1000) * decoded.height);
                  const px1 = Math.round((fx1 / 1000) * decoded.width);
                  const py1 = Math.round((fy1 / 1000) * decoded.height);
                  return {
                    x: (px0 - haloLeft) * scaleX,
                    y: (py0 - haloTop) * scaleY,
                    width: Math.max(0, (px1 - px0) * scaleX),
                    height: Math.max(0, (py1 - py0) * scaleY),
                  };
                })
                .filter((r) => r.width > 1 && r.height > 1)
            : undefined;
        const questionWidthPx = options.clampBoundsBBox
          ? Math.max(
              0,
              Math.abs(
                clampCoord(options.clampBoundsBBox[3]) - clampCoord(options.clampBoundsBBox[1]),
              ) / 1000,
            ) *
            decoded.width *
            scaleX
          : undefined;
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
            breathingPx: 5,
            idleWhiteMarginPx: 3,
            ...(haloExclusionBoxes ? { exclusionBoxes: haloExclusionBoxes } : {}),
            ...(haloOnnxFigureBoxes && haloOnnxFigureBoxes.length > 0
              ? { onnxFigureBoxes: haloOnnxFigureBoxes }
              : {}),
            ...(questionWidthPx && questionWidthPx > 0 ? { questionWidthPx } : {}),
            ...(bottomHardStopPx !== undefined
              ? { bottomHardStopY: (bottomHardStopPx - haloTop) * scaleY }
              : {}),
          },
        );
        const mappedLeft = Math.max(boundL, Math.floor(haloLeft + refined.x / scaleX));
        const mappedTop = Math.max(boundT, Math.floor(haloTop + refined.y / scaleY));
        const mappedRight = Math.min(
          boundR,
          Math.max(mappedLeft + 1, Math.ceil(haloLeft + (refined.x + refined.width) / scaleX)),
        );
        let mappedBottom = Math.min(
          boundB,
          Math.max(mappedTop + 1, Math.ceil(haloTop + (refined.y + refined.height) / scaleY)),
        );
        if (bottomHardStopPx !== undefined && bottomHardStopPx > origSy + 8) {
          mappedBottom = Math.max(mappedTop + 1, Math.min(mappedBottom, bottomHardStopPx));
        }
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

    // 裁剪洗白后，仅抹白落入外部硬禁区（含底部 `(1)` 小问硬停带）且不与主体骨架相连的残留墨迹
    const postExclusions: PixelRect[] = [...sourceExclusionRects];
    if (bottomHardStopPx !== undefined) {
      const stripLeft = Math.min(sx, origSx);
      const stripRight = Math.max(ex, origEx);
      if (stripRight > stripLeft + 1) {
        postExclusions.push({
          x: stripLeft,
          y: bottomHardStopPx,
          width: stripRight - stripLeft,
          height: Math.max(6, Math.round(decoded.height * 0.04)),
        });
      }
    }

    let cropExclusions: PixelRect[] | undefined;
    let figureCoreRect: PixelRect | undefined;
    if (postExclusions.length > 0) {
      const outScaleX = dstW / sw;
      const outScaleY = dstH / sh;
      cropExclusions = postExclusions.map((r) => ({
        x: (r.x - sx) * outScaleX,
        y: (r.y - sy) * outScaleY,
        width: r.width * outScaleX,
        height: r.height * outScaleY,
      }));
      figureCoreRect = {
        x: (origSx - sx) * outScaleX,
        y: (origSy - sy) * outScaleY,
        width: Math.max(1, (origEx - origSx) * outScaleX),
        height: Math.max(1, (origEy - origSy) * outScaleY),
      };
    }

    const processedImageData = await runCleanAndEraseOffMainThread(
      imageData,
      cleanMode,
      cropExclusions,
      figureCoreRect,
    );
    ctx.putImageData(processedImageData, 0, 0);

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

interface WorkerPendingTask {
  resolve: (value: ArrayBuffer) => void;
  reject: (err: Error) => void;
}

let sharedImageWorker: Worker | null = null;
let imageWorkerDisabled = false;
let imageWorkerSeq = 0;
const imageWorkerPending = new Map<number, WorkerPendingTask>();

const IMAGE_WORKER_TIMEOUT_MS = 15_000;

function canUseImageWorker(): boolean {
  return (
    !imageWorkerDisabled &&
    typeof window !== 'undefined' &&
    typeof Worker !== 'undefined'
  );
}

function teardownImageWorker(reason: string): void {
  const activeWorker = sharedImageWorker;
  sharedImageWorker = null;
  for (const [, pending] of imageWorkerPending) {
    pending.reject(new Error(reason));
  }
  imageWorkerPending.clear();
  if (activeWorker) {
    try {
      activeWorker.terminate();
    } catch {
      // ignore
    }
  }
}

function getOrCreateImageWorker(): Worker | null {
  if (!canUseImageWorker()) return null;
  if (sharedImageWorker) return sharedImageWorker;
  try {
    const worker = new Worker(new URL('../workers/imageWorker.ts', import.meta.url), {
      type: 'module',
    });
    worker.onmessage = (ev: MessageEvent<{ id: number; ok: boolean; buffer?: ArrayBuffer; error?: string }>) => {
      const msg = ev.data;
      if (!msg || typeof msg.id !== 'number') return;
      const pending = imageWorkerPending.get(msg.id);
      if (!pending) return;
      imageWorkerPending.delete(msg.id);
      if (msg.ok && msg.buffer) {
        pending.resolve(msg.buffer);
      } else {
        pending.reject(new Error(msg.error || 'imageWorker_failed'));
      }
    };
    worker.onerror = () => {
      imageWorkerDisabled = true;
      teardownImageWorker('imageWorker_error');
    };
    sharedImageWorker = worker;
    return worker;
  } catch {
    imageWorkerDisabled = true;
    return null;
  }
}

async function runCleanAndEraseOffMainThread(
  imageData: ImageData,
  cleanMode: Exclude<CleanMode, 'original'>,
  cropExclusions?: PixelRect[],
  figureCoreRect?: PixelRect,
): Promise<ImageData> {
  const worker = getOrCreateImageWorker();
  if (worker) {
    const copy = new Uint8ClampedArray(imageData.data.length);
    copy.set(imageData.data);
    const id = (imageWorkerSeq += 1);
    let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
    try {
      const outBuffer = await new Promise<ArrayBuffer>((resolve, reject) => {
        timeoutHandle = setTimeout(() => {
          timeoutHandle = null;
          imageWorkerPending.delete(id);
          teardownImageWorker('imageWorker_timeout');
          reject(new Error('imageWorker_timeout'));
        }, IMAGE_WORKER_TIMEOUT_MS);
        imageWorkerPending.set(id, {
          resolve: (value) => {
            if (timeoutHandle !== null) {
              clearTimeout(timeoutHandle);
              timeoutHandle = null;
            }
            resolve(value);
          },
          reject: (err) => {
            if (timeoutHandle !== null) {
              clearTimeout(timeoutHandle);
              timeoutHandle = null;
            }
            reject(err);
          },
        });
        worker.postMessage(
          {
            id,
            type: 'clean_and_erase',
            width: imageData.width,
            height: imageData.height,
            buffer: copy.buffer,
            cleanMode,
            cropExclusions,
            figureCoreRect,
          },
          [copy.buffer],
        );
      });
      return new ImageData(new Uint8ClampedArray(outBuffer), imageData.width, imageData.height);
    } catch {
      if (timeoutHandle !== null) {
        clearTimeout(timeoutHandle);
      }
      imageWorkerPending.delete(id);
      // Worker 失败或超时时自动回退至主线程同步执行，绝不阻断裁剪流程
    }
  }

  cleanImageBufferWithGuard(imageData, cleanMode);
  if (cropExclusions && cropExclusions.length > 0 && figureCoreRect) {
    eraseResidualInkInExclusionBoxes(imageData, cropExclusions, figureCoreRect);
  }
  return imageData;
}
