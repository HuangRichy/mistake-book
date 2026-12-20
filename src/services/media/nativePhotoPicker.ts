import { Capacitor, registerPlugin } from '@capacitor/core';
import {
  NativeIOSKit,
  type PickedPhotoItem,
  type PickPhotosOptions,
  type PickPhotosResult,
} from 'native-ios-kit';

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
}

export interface NativePhotoPickerAdapters {
  isNativePlatform(): boolean;
  getPlatform(): string;
  pickIOS(options: Required<NativePhotoPickerOptions>): Promise<PickPhotosResult>;
  pickAndroid(options: Required<NativePhotoPickerOptions>): Promise<PickPhotosResult>;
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

function defaultFileName(index: number, item: PickedPhotoItem): string {
  const trimmed = item.fileName?.trim();
  if (trimmed) return trimmed;
  const ext = item.mimeType?.includes('png')
    ? 'png'
    : item.mimeType?.includes('webp')
      ? 'webp'
      : item.mimeType?.includes('heic')
        ? 'heic'
        : 'jpg';
  return `photo_${String(index + 1).padStart(2, '0')}.${ext}`;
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
  if (platform !== 'ios' && platform !== 'android') {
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
        : await adapters.pickAndroid(normalizedOptions);
  } catch (err) {
    if (isUnavailableBridgeError(err)) {
      return { supported: false, cancelled: false, files: [] };
    }
    throw err;
  }

  if (rawResult.cancelled || !Array.isArray(rawResult.images) || rawResult.images.length === 0) {
    return { supported: true, cancelled: true, files: [] };
  }

  // 严格按原生返回顺序逐张读取（确保 P1 -> P2 -> P3 多页试卷顺序不变）
  const files: File[] = [];
  for (let i = 0; i < rawResult.images.length; i += 1) {
    const item = rawResult.images[i];
    if (!item?.filePath) continue;
    const fileSrc = adapters.convertFileSrc(item.filePath);
    const blob = await adapters.fetchBlob(fileSrc);
    if (!blob || blob.size === 0) continue;
    const mimeType = item.mimeType?.trim() || blob.type || 'image/jpeg';
    files.push(
      new File([blob], defaultFileName(i, item), {
        type: mimeType,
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
    try {
      return Capacitor.isNativePlatform();
    } catch {
      return false;
    }
  },
  getPlatform: () => {
    try {
      return Capacitor.getPlatform();
    } catch {
      return 'web';
    }
  },
  pickIOS: (opts) => NativeIOSKit.pickPhotos(opts),
  pickAndroid: (opts) => NativeAndroidPhotoPicker.pickPhotos(opts),
  convertFileSrc: (filePath) => Capacitor.convertFileSrc(filePath),
  fetchBlob: async (url) => {
    const res = await fetch(url);
    if (!res.ok) {
      throw new Error(`无法读取所选图片（HTTP ${res.status}）`);
    }
    return res.blob();
  },
};

/**
 * 调用 iOS 半屏 PHPickerViewController 或 Android 原生 Photo Picker 选图；
 * Web / 桌面端 / HarmonyOS 或不支持原生桥时返回 supported: false 以自动回退 <input type="file">
 */
export async function pickPhotosFromNativeGallery(
  options?: NativePhotoPickerOptions,
): Promise<NativePhotoPickerResult> {
  return pickPhotosWithAdapters(options, defaultAdapters);
}
