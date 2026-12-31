import { Capacitor, registerPlugin } from '@capacitor/core';
import {
  NativeIOSKit,
  type PickPhotosOptions,
  type PickPhotosResult,
} from 'native-ios-kit';
import {
  harmonyConvertCacheFileSrc,
  harmonyPickPhotos,
  isNativeHarmonyPlatform,
} from '../../utils/harmonyBridge';

interface NativeAndroidPhotoPickerPlugin {
  pickPhotos(options?: PickPhotosOptions): Promise<PickPhotosResult>;
}

const NativeAndroidPhotoPicker = registerPlugin<NativeAndroidPhotoPickerPlugin>(
  'NativeAndroidOcr',
);

export interface NativePhotoPickerOptions {
  multiple?: boolean;
  maxCount?: number;
}

export interface NativePhotoPickerResult {
  supported: boolean;
  cancelled: boolean;
  files: File[];
  error?: string;
}

export interface NativePhotoPickerAdapters {
  isNativePlatform(): boolean;
  getPlatform(): string;
  pickIOS(options: Required<NativePhotoPickerOptions>): Promise<PickPhotosResult>;
  pickAndroid(options: Required<NativePhotoPickerOptions>): Promise<PickPhotosResult>;
  pickHarmony?(options: Required<NativePhotoPickerOptions>): Promise<PickPhotosResult>;
  convertFileSrc(filePath: string): string;
  fetchBlob(url: string): Promise<Blob>;
}

function isUnavailableBridgeError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const rec = err as { code?: unknown; message?: unknown };
  const code = typeof rec.code === 'string' ? rec.code.toUpperCase() : '';
  const msg = typeof rec.message === 'string' ? rec.message.toLowerCase() : '';
  return (
    code === 'UNIMPLEMENTED' ||
    code === 'UNAVAILABLE' ||
    msg.includes('not implemented') ||
    msg.includes('unavailable') ||
    msg.includes('unimplemented')
  );
}

export function sanitizePickedFileName(rawName: string | undefined, index: number, mimeType: string): string {
  const cleaned = (rawName ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[\\/]+/g, '_')
    .replace(/\.\.+/g, '.')
    .replace(/^\.+/, '')
    .trim();
  if (cleaned && cleaned.length <= 128) {
    return cleaned;
  }
  const lower = mimeType.toLowerCase();
  const ext = lower.includes('png')
    ? 'png'
    : lower.includes('webp')
      ? 'webp'
      : lower.includes('heic')
        ? 'heic'
        : lower.includes('gif')
          ? 'gif'
          : 'jpg';
  return `photo_${String(index + 1).padStart(2, '0')}.${ext}`;
}

export function isValidPickedImageMime(mimeType: string | undefined | null): boolean {
  if (!mimeType) return false;
  const normalized = mimeType.split(';')[0].trim().toLowerCase();
  return normalized.startsWith('image/');
}

/**
 * 可注入平台适配器的统一原生相册选图核心逻辑（便于纯 Node 单测验证保序、取消静默与回退）
 */
export async function pickPhotosWithAdapters(
  options: NativePhotoPickerOptions | undefined,
  adapters: NativePhotoPickerAdapters,
): Promise<NativePhotoPickerResult> {
  if (!adapters.isNativePlatform()) {
    return { supported: false, cancelled: false, files: [] };
  }

  const platform = adapters.getPlatform();
  if (platform !== 'ios' && platform !== 'android' && platform !== 'harmonyos') {
    return { supported: false, cancelled: false, files: [] };
  }
  if (platform === 'harmonyos' && typeof adapters.pickHarmony !== 'function') {
    return { supported: false, cancelled: false, files: [] };
  }

  const multiple = options?.multiple ?? true;
  const requestedMax =
    typeof options?.maxCount === 'number' && Number.isFinite(options.maxCount)
      ? Math.round(options.maxCount)
      : 20;
  const maxCount = multiple ? Math.max(1, Math.min(requestedMax, 20)) : 1;
  const normalizedOptions: Required<NativePhotoPickerOptions> = { multiple, maxCount };

  let rawResult: PickPhotosResult;
  try {
    rawResult =
      platform === 'ios'
        ? await adapters.pickIOS(normalizedOptions)
        : platform === 'android'
          ? await adapters.pickAndroid(normalizedOptions)
          : await adapters.pickHarmony!(normalizedOptions);
  } catch (err) {
    if (isUnavailableBridgeError(err)) {
      return { supported: false, cancelled: false, files: [] };
    }
    return {
      supported: true,
      cancelled: false,
      files: [],
      error: err instanceof Error ? err.message : String(err),
    };
  }

  if (rawResult.cancelled || !Array.isArray(rawResult.images) || rawResult.images.length === 0) {
    return { supported: true, cancelled: true, files: [] };
  }

  // 严格按原生返回顺序逐张读取（确保 P1 -> P2 -> P3 多页试卷顺序不变）
  const files: File[] = [];
  for (let i = 0; i < rawResult.images.length; i += 1) {
    const item = rawResult.images[i];
    if (!item?.filePath) continue;
    const rawItemMime = item.mimeType?.split(';')[0].trim().toLowerCase() ?? '';
    if (rawItemMime && !isValidPickedImageMime(rawItemMime)) {
      continue;
    }
    const fileSrc = adapters.convertFileSrc(item.filePath);
    const blob = await adapters.fetchBlob(fileSrc);
    if (!blob || blob.size === 0) continue;
    const blobMime = blob.type?.split(';')[0].trim().toLowerCase() ?? '';
    const effectiveMime = isValidPickedImageMime(rawItemMime)
      ? rawItemMime
      : isValidPickedImageMime(blobMime)
        ? blobMime
        : 'image/jpeg';
    files.push(
      new File([blob], sanitizePickedFileName(item.fileName, i, effectiveMime), {
        type: effectiveMime,
      }),
    );
  }

  if (files.length === 0) {
    return { supported: true, cancelled: true, files: [] };
  }

  return { supported: true, cancelled: false, files };
}

const defaultAdapters: NativePhotoPickerAdapters = {
  isNativePlatform: () => {
    if (isNativeHarmonyPlatform()) {
      return true;
    }
    try {
      return Capacitor.isNativePlatform();
    } catch {
      return false;
    }
  },
  getPlatform: () => {
    if (isNativeHarmonyPlatform()) {
      return 'harmonyos';
    }
    try {
      return Capacitor.getPlatform();
    } catch {
      return 'web';
    }
  },
  pickIOS: (opts) => NativeIOSKit.pickPhotos(opts),
  pickAndroid: (opts) => NativeAndroidPhotoPicker.pickPhotos(opts),
  pickHarmony: async (opts) => {
    const res = await harmonyPickPhotos(opts);
    if (res.supported === false) {
      const err = new Error('HarmonyOS PhotoViewPicker unavailable') as Error & { code?: string };
      err.code = 'UNAVAILABLE';
      throw err;
    }
    if (res.error && !res.cancelled && res.images.length === 0) {
      throw new Error(res.error);
    }
    return { cancelled: res.cancelled, images: res.images };
  },
  convertFileSrc: (filePath) => {
    if (isNativeHarmonyPlatform()) {
      return harmonyConvertCacheFileSrc(filePath);
    }
    return Capacitor.convertFileSrc(filePath);
  },
  fetchBlob: async (url) => {
    const res = await fetch(url);
    if (!res.ok) {
      throw new Error(`无法读取所选图片（HTTP ${res.status}）`);
    }
    return res.blob();
  },
};

/**
 * 调用 iOS 半屏 PHPickerViewController、Android 原生 Photo Picker 或 HarmonyOS PhotoViewPicker 选图；
 * Web / 桌面端或不支持原生桥时返回 supported: false 以自动回退 <input type="file">
 */
export async function pickPhotosFromNativeGallery(
  options?: NativePhotoPickerOptions,
): Promise<NativePhotoPickerResult> {
  return pickPhotosWithAdapters(options, defaultAdapters);
}
