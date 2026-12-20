import { Capacitor } from '@capacitor/core';
import type {
  HideTopBarOptions,
  NativeLocaleConfigOptions,
  PresentAlertOptions,
  SetTopBarOptions,
  ShowFloatingActionBarOptions,
} from 'native-ios-kit';

export type HarmonyHapticStyle = 'light' | 'medium' | 'selection' | 'success' | 'warning';
export type HarmonyWidthBreakpoint = 'xs' | 'sm' | 'md' | 'lg';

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
  finalUrl?: string;
  error?: string;
}

export interface HarmonyActionBarOptions extends Partial<ShowFloatingActionBarOptions> {
  visible: boolean;
}

export interface HarmonyWindowBreakpointEvent {
  widthVp: number;
  heightVp: number;
  breakpoint: HarmonyWidthBreakpoint;
  isWide: boolean;
}

export interface HarmonyLocalNotificationOptions {
  title: string;
  text: string;
  id?: number;
  onlyWhenBackground?: boolean;
}

export interface HarmonyLocalNotificationResult {
  ok: boolean;
  delivered: boolean;
  reason?: string;
  error?: string;
}

export interface HarmonyEventMap {
  tabSelected: { index: number };
  topBarItemPressed: { itemId: string };
  topBarMenuSelected: { itemId: string; optionId: string };
  floatingActionBarPressed: Record<string, never>;
  floatingActionBarActionPressed: { actionId: string };
  floatingActionBarMenuSelected: { optionId: string };
  windowBreakpointChanged: HarmonyWindowBreakpointEvent;
}

interface NativeHarmonyKitProxy {
  getPlatformInfo?: () => string;
  setLocale?: (locale: string) => void;
  setLocaleConfig?: (configJson: string) => void;
  vibrate?: (style: string) => void;
  setSystemBarStyle?: (isDark: boolean) => void;
  exitApp?: () => void;
  setTopBar?: (optionsJson: string) => void;
  hideTopBar?: (optionsJson: string) => void;
  setActiveTab?: (index: number) => void;
  setTabBarVisible?: (visible: boolean) => void;
  setActionBar?: (optionsJson: string) => void;
  showToast?: (optionsJson: string) => void;
  presentAlert?: (optionsJson: string) => Promise<string>;
  presentActionSheet?: (optionsJson: string) => Promise<string>;
  requestNotificationPermission?: () => Promise<string>;
  publishLocalNotification?: (optionsJson: string) => Promise<string>;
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
  recognizeTextLayout?: (payload?: string) => string;
}

declare global {
  interface Window {
    NativeHarmonyKit?: NativeHarmonyKitProxy;
    __MISTAKE_BOOK_HARMONY_BACK__?: () => boolean;
    __MISTAKE_BOOK_HARMONY_EVENT__?: (eventName: string, payload?: unknown) => void;
  }
}

type AnyHarmonyListener = (payload: unknown) => void;

const harmonyEventListeners = new Map<string, Set<AnyHarmonyListener>>();
let harmonyEventGlobalBound = false;

function ensureHarmonyEventDispatcher(): void {
  if (harmonyEventGlobalBound || typeof window === 'undefined') {
    return;
  }
  harmonyEventGlobalBound = true;
  window.__MISTAKE_BOOK_HARMONY_EVENT__ = (eventName: string, payload?: unknown) => {
    const bucket = harmonyEventListeners.get(eventName);
    if (!bucket || bucket.size === 0) return;
    bucket.forEach((listener) => {
      try {
        listener(payload ?? {});
      } catch {
        // 隔离单个回调异常，避免阻断其余订阅者
      }
    });
  };
}

/**
 * 订阅鸿蒙原生导航壳回传事件（底栏切换、顶栏点击/菜单、悬浮栏动作、窗口断点变更）
 */
export function subscribeHarmonyEvent<K extends keyof HarmonyEventMap>(
  eventName: K,
  listener: (payload: HarmonyEventMap[K]) => void,
): () => void {
  if (typeof window === 'undefined') {
    return () => undefined;
  }
  ensureHarmonyEventDispatcher();
  let bucket = harmonyEventListeners.get(eventName);
  if (!bucket) {
    bucket = new Set<AnyHarmonyListener>();
    harmonyEventListeners.set(eventName, bucket);
  }
  const wrapped = listener as AnyHarmonyListener;
  bucket.add(wrapped);
  return () => {
    bucket?.delete(wrapped);
  };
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
 * 判断当前鸿蒙宿主是否具备原生 ArkUI 导航壳能力（顶栏 / 底栏 / 悬浮操作栏）
 */
export function hasHarmonyNativeShell(): boolean {
  const proxy = getProxy();
  return Boolean(
    proxy &&
      typeof proxy.setTopBar === 'function' &&
      typeof proxy.setTabBarVisible === 'function',
  );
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

export function harmonySetLocaleConfig(options: NativeLocaleConfigOptions): void {
  const proxy = getProxy();
  if (!proxy) return;
  try {
    if (typeof proxy.setLocaleConfig === 'function') {
      proxy.setLocaleConfig(
        JSON.stringify({
          locale: options.locale,
          tabTitles: options.tabTitles,
          defaultAlertOkTitle: options.defaultAlertOkTitle,
          defaultSaveButtonTitle: options.defaultSaveButtonTitle,
          tabTopBarCaches: options.tabTopBarCaches,
        }),
      );
      return;
    }
    proxy.setLocale?.(options.locale);
  } catch {
    // 静默降级
  }
}

export function harmonySetTopBar(options: SetTopBarOptions): void {
  try {
    getProxy()?.setTopBar?.(JSON.stringify(options));
  } catch {
    // 静默降级
  }
}

export function harmonyHideTopBar(
  options?: HideTopBarOptions & { force?: boolean },
): void {
  try {
    getProxy()?.hideTopBar?.(JSON.stringify(options ?? {}));
  } catch {
    // 静默降级
  }
}

export function harmonySetActiveTab(index: number): void {
  try {
    getProxy()?.setActiveTab?.(index);
  } catch {
    // 静默降级
  }
}

export function harmonySetTabBarVisible(visible: boolean): void {
  try {
    getProxy()?.setTabBarVisible?.(visible);
  } catch {
    // 静默降级
  }
}

export function harmonySetActionBar(options: HarmonyActionBarOptions): void {
  try {
    getProxy()?.setActionBar?.(JSON.stringify(options));
  } catch {
    // 静默降级
  }
}

export function harmonyShowToast(message: string, duration = 2000): boolean {
  const proxy = getProxy();
  if (!proxy?.showToast) return false;
  try {
    proxy.showToast(JSON.stringify({ message, duration }));
    return true;
  } catch {
    return false;
  }
}

export async function harmonyPresentAlert(
  options: PresentAlertOptions,
): Promise<string | null> {
  const proxy = getProxy();
  if (!proxy?.presentAlert) return null;
  try {
    const raw = await proxy.presentAlert(JSON.stringify(options));
    const parsed = parseBridgeJson<{ ok: boolean; actionId?: string | null }>(
      raw,
      'Invalid alert response',
    );
    return parsed.actionId ?? null;
  } catch {
    return null;
  }
}

export async function harmonyPresentActionSheet(
  options: PresentAlertOptions,
): Promise<string | null> {
  const proxy = getProxy();
  if (!proxy?.presentActionSheet) return null;
  try {
    const raw = await proxy.presentActionSheet(JSON.stringify(options));
    const parsed = parseBridgeJson<{ ok: boolean; actionId?: string | null }>(
      raw,
      'Invalid actionSheet response',
    );
    return parsed.actionId ?? null;
  } catch {
    return null;
  }
}

export async function harmonyRequestNotificationPermission(): Promise<boolean> {
  const proxy = getProxy();
  if (!proxy?.requestNotificationPermission) return false;
  try {
    const raw = await proxy.requestNotificationPermission();
    const parsed = parseBridgeJson<{ ok: boolean; granted?: boolean }>(
      raw,
      'Invalid notification permission response',
    );
    return Boolean(parsed.granted);
  } catch {
    return false;
  }
}

export async function harmonyPublishLocalNotification(
  options: HarmonyLocalNotificationOptions,
): Promise<HarmonyLocalNotificationResult> {
  const proxy = getProxy();
  if (!proxy?.publishLocalNotification) {
    return { ok: true, delivered: false, reason: 'unavailable' };
  }
  try {
    const raw = await proxy.publishLocalNotification(JSON.stringify(options));
    return parseBridgeJson<HarmonyLocalNotificationResult>(
      raw,
      'Invalid notification publish response',
    );
  } catch {
    return { ok: false, delivered: false, reason: 'bridge_error' };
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
    throw new Error('HarmonyOS PDF export bridge unavailable');
  }
  const raw = await proxy.exportPdf(JSON.stringify(options));
  const parsed = parseBridgeJson<HarmonyExportPdfResult>(
    raw,
    'Invalid HarmonyOS PDF export response',
  );
  if (!parsed.ok) {
    throw new Error(parsed.error || 'HarmonyOS PDF export failed');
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
    throw new Error('HarmonyOS cache write bridge unavailable');
  }
  const raw = await proxy.writeCacheFileChunk(fileName, base64Data, append);
  const parsed = parseBridgeJson<{ ok: boolean; error?: string }>(
    raw,
    'Invalid HarmonyOS cache write response',
  );
  if (!parsed.ok) {
    throw new Error(parsed.error || 'HarmonyOS cache write failed');
  }
}

export async function harmonyWriteCacheTextFile(
  fileName: string,
  textContent: string,
): Promise<void> {
  const proxy = getProxy();
  if (!proxy?.writeCacheTextFile) {
    throw new Error('HarmonyOS text cache write bridge unavailable');
  }
  const raw = await proxy.writeCacheTextFile(fileName, textContent);
  const parsed = parseBridgeJson<{ ok: boolean; error?: string }>(
    raw,
    'Invalid HarmonyOS text cache write response',
  );
  if (!parsed.ok) {
    throw new Error(parsed.error || 'HarmonyOS text cache write failed');
  }
}

export async function harmonyShareCacheFile(
  fileName: string,
  mimeType: string,
  title: string,
): Promise<void> {
  const proxy = getProxy();
  if (!proxy?.shareCacheFile) {
    throw new Error('HarmonyOS share bridge unavailable');
  }
  const raw = await proxy.shareCacheFile(fileName, mimeType, title);
  const parsed = parseBridgeJson<{ ok: boolean; error?: string }>(
    raw,
    'Invalid HarmonyOS share response',
  );
  if (!parsed.ok) {
    throw new Error(parsed.error || 'HarmonyOS share failed');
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
    throw new Error('HarmonyOS HTTP bridge unavailable');
  }
  const raw = await proxy.httpRequest(JSON.stringify(options));
  const parsed = parseBridgeJson<HarmonyHttpResponse>(
    raw,
    'Invalid HarmonyOS HTTP response',
  );
  if (!parsed.ok) {
    throw new Error(parsed.error || 'HarmonyOS HTTP request failed');
  }
  return parsed;
}

export async function harmonyRecognizeTextLayout(): Promise<{
  supported: boolean;
  engine: 'harmony-corevision' | 'none';
  elapsedMs: number;
  lines: Array<{
    text: string;
    bbox: [number, number, number, number];
    confidence?: number;
    tokens?: Array<{ text: string; bbox: [number, number, number, number] }>;
  }>;
}> {
  const bridge = getProxy();
  if (!bridge || typeof bridge.recognizeTextLayout !== 'function') {
    return { supported: false, engine: 'none', elapsedMs: 0, lines: [] };
  }
  try {
    const raw = bridge.recognizeTextLayout();
    const parsed = parseBridgeJson<{
      supported?: boolean;
      engine?: 'harmony-corevision' | 'none';
      elapsedMs?: number;
      lines?: Array<{
        text: string;
        bbox: [number, number, number, number];
        confidence?: number;
        tokens?: Array<{ text: string; bbox: [number, number, number, number] }>;
      }>;
    }>(raw, 'Invalid HarmonyOS OCR response');
    if (!parsed.supported || !Array.isArray(parsed.lines)) {
      return { supported: false, engine: 'none', elapsedMs: 0, lines: [] };
    }
    return {
      supported: true,
      engine: parsed.engine ?? 'harmony-corevision',
      elapsedMs: typeof parsed.elapsedMs === 'number' ? parsed.elapsedMs : 0,
      lines: parsed.lines,
    };
  } catch {
    return { supported: false, engine: 'none', elapsedMs: 0, lines: [] };
  }
}
