import { Capacitor } from '@capacitor/core';

export type HarmonyHapticStyle = 'light' | 'medium' | 'selection' | 'success' | 'warning';

export interface HarmonyExportPdfOptions {
  filename: string;
  paperSize: string;
  contentHeightMm?: number;
}

export interface HarmonyExportPdfResult {
  ok: boolean;
  fileName?: string;
  filePath?: string;
  error?: string;
}

export interface HarmonyHttpRequestOptions {
  url: string;
  method: string;
  headers?: Record<string, string>;
  body?: string;
  isBase64Body?: boolean;
  responseType: 'text' | 'blob';
  connectTimeout?: number;
  readTimeout?: number;
}

export interface HarmonyHttpResponse {
  ok: boolean;
  status: number;
  headers: Record<string, string>;
  data: string;
  isBase64: boolean;
  error?: string;
}

interface NativeHarmonyKitProxy {
  getPlatformInfo?: () => string;
  setLocale?: (locale: string) => void;
  vibrate?: (style: string) => void;
  setSystemBarStyle?: (isDark: boolean) => void;
  exitApp?: () => void;
  exportPdf?: (optionsJson: string) => Promise<string>;
  writeCacheFileChunk?: (
    fileName: string,
    base64Data: string,
    append: boolean,
  ) => Promise<string>;
  writeCacheTextFile?: (fileName: string, textContent: string) => Promise<string>;
  shareCacheFile?: (fileName: string, mimeType: string, title: string) => Promise<string>;
  cleanupCacheFiles?: (prefix: string, maxAgeMs: number) => Promise<string>;
  httpRequest?: (optionsJson: string) => Promise<string>;
}

declare global {
  interface Window {
    NativeHarmonyKit?: NativeHarmonyKitProxy;
    __MISTAKE_BOOK_HARMONY_BACK__?: () => boolean;
  }
}

function getProxy(): NativeHarmonyKitProxy | null {
  if (typeof window === 'undefined') return null;
  return window.NativeHarmonyKit ?? null;
}

function parseBridgeJson<T>(raw: string, fallbackError: string): T {
  try {
    const parsed = JSON.parse(raw) as T;
    if (parsed === null || typeof parsed !== 'object') {
      throw new Error(fallbackError);
    }
    return parsed;
  } catch (err) {
    if (err instanceof Error && err.message === fallbackError) {
      throw err;
    }
    throw new Error(fallbackError);
  }
}

/**
 * 判断当前是否运行在原生鸿蒙（HarmonyOS NEXT ArkWeb）宿主容器中
 */
export function isNativeHarmonyPlatform(): boolean {
  return getProxy() !== null;
}

/**
 * 统一识别当前运行平台：ios / android / harmonyos / web
 */
export function getRuntimePlatform(): string {
  if (isNativeHarmonyPlatform()) {
    return 'harmonyos';
  }
  try {
    return Capacitor.isNativePlatform() ? Capacitor.getPlatform() : 'web';
  } catch {
    return 'web';
  }
}

export function harmonySetLocale(locale: string): void {
  try {
    getProxy()?.setLocale?.(locale);
  } catch {
    // 静默降级
  }
}

export function harmonyVibrate(style: HarmonyHapticStyle): void {
  try {
    getProxy()?.vibrate?.(style);
  } catch {
    // 静默降级
  }
}

export function harmonySetSystemBarStyle(isDark: boolean): void {
  try {
    getProxy()?.setSystemBarStyle?.(isDark);
  } catch {
    // 静默降级
  }
}

export function harmonyExitApp(): void {
  try {
    getProxy()?.exitApp?.();
  } catch {
    // 静默降级
  }
}

export function registerHarmonyBackHandler(handler: () => boolean | void): () => void {
  if (typeof window === 'undefined') {
    return () => undefined;
  }
  window.__MISTAKE_BOOK_HARMONY_BACK__ = () => {
    return handler() !== false;
  };
  return () => {
    if (window.__MISTAKE_BOOK_HARMONY_BACK__) {
      delete window.__MISTAKE_BOOK_HARMONY_BACK__;
    }
  };
}

export async function harmonyExportPdf(
  options: HarmonyExportPdfOptions,
): Promise<HarmonyExportPdfResult> {
  const proxy = getProxy();
  if (!proxy?.exportPdf) {
    throw new Error('当前鸿蒙容器未提供 PDF 导出桥接');
  }
  const raw = await proxy.exportPdf(JSON.stringify(options));
  const parsed = parseBridgeJson<HarmonyExportPdfResult>(raw, '鸿蒙原生 PDF 导出返回数据异常');
  if (!parsed.ok) {
    throw new Error(parsed.error || '鸿蒙原生 PDF 导出失败');
  }
  return parsed;
}

export async function harmonyWriteCacheFileChunk(
  fileName: string,
  base64Data: string,
  append: boolean,
): Promise<void> {
  const proxy = getProxy();
  if (!proxy?.writeCacheFileChunk) {
    throw new Error('当前鸿蒙容器未提供缓存写入桥接');
  }
  const raw = await proxy.writeCacheFileChunk(fileName, base64Data, append);
  const parsed = parseBridgeJson<{ ok: boolean; error?: string }>(
    raw,
    '写入鸿蒙缓存文件返回数据异常',
  );
  if (!parsed.ok) {
    throw new Error(parsed.error || '写入鸿蒙缓存文件失败');
  }
}

export async function harmonyWriteCacheTextFile(
  fileName: string,
  textContent: string,
): Promise<void> {
  const proxy = getProxy();
  if (!proxy?.writeCacheTextFile) {
    throw new Error('当前鸿蒙容器未提供文本缓存写入桥接');
  }
  const raw = await proxy.writeCacheTextFile(fileName, textContent);
  const parsed = parseBridgeJson<{ ok: boolean; error?: string }>(
    raw,
    '写入鸿蒙文本缓存返回数据异常',
  );
  if (!parsed.ok) {
    throw new Error(parsed.error || '写入鸿蒙文本缓存失败');
  }
}

export async function harmonyShareCacheFile(
  fileName: string,
  mimeType: string,
  title: string,
): Promise<void> {
  const proxy = getProxy();
  if (!proxy?.shareCacheFile) {
    throw new Error('当前鸿蒙容器未提供系统分享桥接');
  }
  const raw = await proxy.shareCacheFile(fileName, mimeType, title);
  const parsed = parseBridgeJson<{ ok: boolean; error?: string }>(
    raw,
    '拉起鸿蒙系统分享返回数据异常',
  );
  if (!parsed.ok) {
    throw new Error(parsed.error || '拉起鸿蒙系统分享失败');
  }
}

export async function harmonyCleanupCacheFiles(
  prefix: string,
  maxAgeMs: number,
): Promise<void> {
  const proxy = getProxy();
  if (!proxy?.cleanupCacheFiles) return;
  try {
    await proxy.cleanupCacheFiles(prefix, maxAgeMs);
  } catch {
    // 清理失败静默忽略
  }
}

export async function harmonyHttpRequest(
  options: HarmonyHttpRequestOptions,
): Promise<HarmonyHttpResponse> {
  const proxy = getProxy();
  if (!proxy?.httpRequest) {
    throw new Error('当前鸿蒙容器未提供原生网络桥接');
  }
  const raw = await proxy.httpRequest(JSON.stringify(options));
  const parsed = parseBridgeJson<HarmonyHttpResponse>(raw, '鸿蒙原生网络请求返回数据异常');
  if (!parsed.ok) {
    throw new Error(parsed.error || '鸿蒙原生网络请求失败');
  }
  return parsed;
}
