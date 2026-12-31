import { Capacitor, registerPlugin } from '@capacitor/core';
import {
  harmonyRecognizeTextLayout,
  isNativeHarmonyPlatform,
} from '../../utils/harmonyBridge';
import { isNativeIOSPlatform, recognizeNativeIOSTextLayout } from '../../utils/nativeIOSKit';
import { getPlatformCapabilities } from '../../utils/platformCapabilities';
import type { BBox } from '../../types/schema';
import type {
  NativeOcrEngine,
  NativeOcrLine,
  NativeOcrResult,
  NativeOcrToken,
} from './nativeOcrUtils';

export type { NativeOcrEngine, NativeOcrLine, NativeOcrResult, NativeOcrToken };

interface NativeAndroidOcrPlugin {
  recognizeTextLayout(options: {
    dataUrl?: string;
    base64?: string;
    filePath?: string;
  }): Promise<NativeOcrResult>;
}

const NativeAndroidOcr = registerPlugin<NativeAndroidOcrPlugin>('NativeAndroidOcr');

const EMPTY_RESULT: NativeOcrResult = {
  supported: false,
  engine: 'none',
  elapsedMs: 0,
  lines: [],
};

function isNativeAndroidPlatform(): boolean {
  try {
    return Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android';
  } catch {
    return false;
  }
}

function clampCoord(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1000, Math.round(value)));
}

function sanitizeBBox(raw: unknown): BBox | null {
  if (!Array.isArray(raw) || raw.length < 4) return null;
  let y0 = clampCoord(Number(raw[0]));
  let x0 = clampCoord(Number(raw[1]));
  let y1 = clampCoord(Number(raw[2]));
  let x1 = clampCoord(Number(raw[3]));
  if (y0 > y1) [y0, y1] = [y1, y0];
  if (x0 > x1) [x0, x1] = [x1, x0];
  if (y1 <= y0 || x1 <= x0) return null;
  return [y0, x0, y1, x1];
}

function sanitizeResult(raw: NativeOcrResult | null | undefined): NativeOcrResult {
  if (!raw || !raw.supported || !Array.isArray(raw.lines)) {
    return EMPTY_RESULT;
  }
  const lines: NativeOcrLine[] = [];
  for (const item of raw.lines) {
    if (!item || typeof item.text !== 'string') continue;
    const text = item.text.trim();
    if (!text) continue;
    const bbox = sanitizeBBox(item.bbox);
    if (!bbox) continue;

    let tokens: NativeOcrToken[] | undefined;
    if (Array.isArray(item.tokens) && item.tokens.length > 0) {
      const validTokens: NativeOcrToken[] = [];
      for (const tok of item.tokens) {
        if (!tok || typeof tok.text !== 'string') continue;
        const tokText = tok.text.trim();
        if (!tokText) continue;
        const tokBBox = sanitizeBBox(tok.bbox);
        if (!tokBBox) continue;
        validTokens.push({ text: tokText, bbox: tokBBox });
      }
      if (validTokens.length > 0) tokens = validTokens;
    }

    lines.push({
      text,
      bbox,
      ...(typeof item.confidence === 'number' && Number.isFinite(item.confidence)
        ? { confidence: item.confidence }
        : {}),
      ...(tokens ? { tokens } : {}),
    });
  }

  return {
    supported: true,
    engine: raw.engine || 'none',
    elapsedMs:
      typeof raw.elapsedMs === 'number' && Number.isFinite(raw.elapsedMs)
        ? Math.max(0, Math.round(raw.elapsedMs))
        : 0,
    lines,
  };
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        resolve(reader.result);
      } else {
        reject(new Error('Failed to read image blob as data URL'));
      }
    };
    reader.onerror = () => reject(reader.error ?? new Error('FileReader error'));
    reader.readAsDataURL(blob);
  });
}

/**
 * 统一跨端原生高分 OCR 坐标骨架入口：
 * - iOS：Apple Vision `VNRecognizeTextRequest`（精确等级 + 禁用语言纠错 + 子串 token 框）
 * - Android：离线内置 ML Kit 中文文字识别（无 GMS 依赖）
 * - HarmonyOS NEXT：CoreVisionKit `textRecognition.recognizeText`（<=3072px 降采样）
 * - Web：依据 platformCapabilities 直接短路返回 EMPTY_RESULT
 */
export async function recognizeTextLayoutOnDevice(
  imageBlob: Blob,
  options?: { timeoutMs?: number; signal?: AbortSignal },
): Promise<NativeOcrResult> {
  if (!getPlatformCapabilities().supportsNativeOcr) {
    return EMPTY_RESULT;
  }

  const isIOS = isNativeIOSPlatform();
  const isHarmony = !isIOS && isNativeHarmonyPlatform();
  const isAndroid = !isIOS && !isHarmony && isNativeAndroidPlatform();

  if (!isIOS && !isAndroid && !isHarmony) {
    return EMPTY_RESULT;
  }

  if (options?.signal?.aborted) {
    return EMPTY_RESULT;
  }

  const timeoutMs =
    typeof options?.timeoutMs === 'number' && Number.isFinite(options.timeoutMs)
      ? Math.max(100, options.timeoutMs)
      : 2500;

  let timer: ReturnType<typeof setTimeout> | null = null;
  let onAbort: (() => void) | null = null;

  try {
    const dataUrl = await blobToDataUrl(imageBlob);
    if (options?.signal?.aborted) {
      return EMPTY_RESULT;
    }

    const workPromise = isIOS
      ? recognizeNativeIOSTextLayout({ dataUrl })
      : isHarmony
        ? harmonyRecognizeTextLayout({ dataUrl })
        : NativeAndroidOcr.recognizeTextLayout({ dataUrl });

    const raceList: Array<Promise<NativeOcrResult>> = [
      workPromise.then((res) => sanitizeResult(res)).catch(() => EMPTY_RESULT),
      new Promise<NativeOcrResult>((resolve) => {
        timer = setTimeout(() => resolve(EMPTY_RESULT), timeoutMs);
      }),
    ];

    if (options?.signal) {
      raceList.push(
        new Promise<NativeOcrResult>((resolve) => {
          onAbort = () => resolve(EMPTY_RESULT);
          options.signal!.addEventListener('abort', onAbort, { once: true });
        }),
      );
    }

    return await Promise.race(raceList);
  } catch {
    return EMPTY_RESULT;
  } finally {
    if (timer !== null) clearTimeout(timer);
    if (options?.signal && onAbort) {
      options.signal.removeEventListener('abort', onAbort);
    }
  }
}
