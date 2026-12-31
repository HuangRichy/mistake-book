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

export interface HarmonySecretResult {
  supported: boolean;
  ok: boolean;
  value?: string;
  found?: boolean;
  errorCode?: number;
  error?: string;
}

export interface HarmonyPickPhotosOptions {
  multiple?: boolean;
  maxCount?: number;
}

export interface HarmonyPickedPhotoItem {
  filePath: string;
  mimeType: string;
  fileName: string;
}

export interface HarmonyPickPhotosResult {
  cancelled: boolean;
  images: HarmonyPickedPhotoItem[];
  supported?: boolean;
  error?: string;
}

export interface HarmonyOcrRequest {
  dataUrl?: string;
  base64?: string;
  filePath?: string;
  maxLongEdge?: number;
}

export interface HarmonyFoldCreaseRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface HarmonyFoldCreaseInfo {
  isFoldable: boolean;
  foldStatus: string;
  displayId: number;
  creaseRects: HarmonyFoldCreaseRect[];
  foldCreaseRect: HarmonyFoldCreaseRect | null;
}

export interface HarmonySharedImageItem {
  filePath: string;
  mimeType: string;
  fileName: string;
  receivedAt: number;
}

export interface HarmonyPendingSharedResult {
  ok: boolean;
  images: HarmonySharedImageItem[];
}

export interface HarmonyBackgroundTaskResult {
  supported: boolean;
  ok: boolean;
  requestId?: number;
  actualDelayTime?: number;
  cancelled?: boolean;
  error?: string;
}

export interface HarmonyProgressNotificationOptions {
  title: string;
  text: string;
  progress: number;
  maxProgress?: number;
  id?: number;
  isCompleted?: boolean;
}

export interface HarmonyEventMap {
  tabSelected: { index: number };
  topBarItemPressed: { itemId: string };
  topBarMenuSelected: { itemId: string; optionId: string };
  floatingActionBarPressed: Record<string, never>;
  floatingActionBarActionPressed: { actionId: string };
  floatingActionBarMenuSelected: { optionId: string };
  windowBreakpointChanged: HarmonyWindowBreakpointEvent;
  foldCreaseChanged: HarmonyFoldCreaseInfo;
  sharedImagesReceived: { pending: boolean };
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
  updateProgressNotification?: (optionsJson: string) => Promise<string>;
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
  setSecureSecret?: (key: string, value: string) => Promise<string>;
  getSecureSecret?: (key: string) => Promise<string>;
  deleteSecureSecret?: (key: string) => Promise<string>;
  pickPhotos?: (optionsJson: string) => Promise<string>;
  getFoldCreaseInfo?: () => string;
  consumePendingSharedImages?: () => string;
  beginBackgroundTask?: (reason: string) => string;
  endBackgroundTask?: (requestId: number) => string;
  recognizeTextLayout?: (payloadJson?: string) => Promise<string> | string;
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

export async function harmonySetSecureSecret(
  key: string,
  value: string,
): Promise<HarmonySecretResult> {
  const proxy = getProxy();
  if (!proxy || typeof proxy.setSecureSecret !== 'function') {
    return { supported: false, ok: false, error: 'HarmonyOS AssetStore bridge unavailable' };
  }
  try {
    const raw = await proxy.setSecureSecret(key, value);
    return parseBridgeJson<HarmonySecretResult>(raw, 'Invalid HarmonyOS AssetStore response');
  } catch (err) {
    return {
      supported: false,
      ok: false,
      error: err instanceof Error ? err.message : 'HarmonyOS AssetStore set failed',
    };
  }
}

export async function harmonyGetSecureSecret(key: string): Promise<HarmonySecretResult> {
  const proxy = getProxy();
  if (!proxy || typeof proxy.getSecureSecret !== 'function') {
    return { supported: false, ok: false, error: 'HarmonyOS AssetStore bridge unavailable' };
  }
  try {
    const raw = await proxy.getSecureSecret(key);
    return parseBridgeJson<HarmonySecretResult>(raw, 'Invalid HarmonyOS AssetStore response');
  } catch (err) {
    return {
      supported: false,
      ok: false,
      error: err instanceof Error ? err.message : 'HarmonyOS AssetStore get failed',
    };
  }
}

export async function harmonyDeleteSecureSecret(key: string): Promise<HarmonySecretResult> {
  const proxy = getProxy();
  if (!proxy || typeof proxy.deleteSecureSecret !== 'function') {
    return { supported: false, ok: false, error: 'HarmonyOS AssetStore bridge unavailable' };
  }
  try {
    const raw = await proxy.deleteSecureSecret(key);
    return parseBridgeJson<HarmonySecretResult>(raw, 'Invalid HarmonyOS AssetStore response');
  } catch (err) {
    return {
      supported: false,
      ok: false,
      error: err instanceof Error ? err.message : 'HarmonyOS AssetStore delete failed',
    };
  }
}

export async function harmonyPickPhotos(
  options?: HarmonyPickPhotosOptions,
): Promise<HarmonyPickPhotosResult> {
  const proxy = getProxy();
  if (!proxy || typeof proxy.pickPhotos !== 'function') {
    return { cancelled: false, images: [], supported: false };
  }
  try {
    const raw = await proxy.pickPhotos(JSON.stringify(options ?? {}));
    const parsed = parseBridgeJson<HarmonyPickPhotosResult>(
      raw,
      'Invalid HarmonyOS PhotoViewPicker response',
    );
    return {
      supported: parsed.supported !== false,
      cancelled: Boolean(parsed.cancelled),
      images: Array.isArray(parsed.images) ? parsed.images : [],
      ...(parsed.error ? { error: parsed.error } : {}),
    };
  } catch (err) {
    return {
      supported: true,
      cancelled: false,
      images: [],
      error: err instanceof Error ? err.message : 'HarmonyOS PhotoViewPicker failed',
    };
  }
}

const HARMONY_VIRTUAL_ORIGIN = 'https://mistakebook.local';
const HARMONY_CACHE_ALLOWED_SUBDIRS = ['picked-photos', 'shared-incoming'];

/**
 * 将鸿蒙沙箱 cacheDir/picked-photos/<uuid>/<file> 或 shared-incoming/<uuid>/<file>
 * 转换为同源虚拟域名 URL，以便 ArkWeb 通过 fetch() 安全读取（不放宽 file:// 限制）
 */
export function harmonyConvertCacheFileSrc(filePath: string): string {
  const normalized = (filePath || '').replace(/\\/g, '/').replace(/\/+/g, '/');
  for (const subdir of HARMONY_CACHE_ALLOWED_SUBDIRS) {
    const marker = `/${subdir}/`;
    const idx = normalized.lastIndexOf(marker);
    if (idx >= 0) {
      const rel = normalized.slice(idx + 1);
      const parts = rel.split('/');
      if (parts.length === 3 && parts[1] && parts[2] && !rel.includes('..')) {
        const encoded = parts.map((seg) => encodeURIComponent(seg)).join('/');
        return `${HARMONY_VIRTUAL_ORIGIN}/__hm_cache__/${encoded}`;
      }
    }
  }
  return '';
}

export function harmonyGetFoldCreaseInfo(): HarmonyFoldCreaseInfo | null {
  const proxy = getProxy();
  if (!proxy || typeof proxy.getFoldCreaseInfo !== 'function') {
    return null;
  }
  try {
    const raw = proxy.getFoldCreaseInfo();
    return parseBridgeJson<HarmonyFoldCreaseInfo>(raw, 'Invalid HarmonyOS fold crease response');
  } catch {
    return null;
  }
}

export function harmonyConsumePendingSharedImages(): HarmonyPendingSharedResult {
  const proxy = getProxy();
  if (!proxy || typeof proxy.consumePendingSharedImages !== 'function') {
    return { ok: false, images: [] };
  }
  try {
    const raw = proxy.consumePendingSharedImages();
    const parsed = parseBridgeJson<HarmonyPendingSharedResult>(
      raw,
      'Invalid HarmonyOS pending shared images response',
    );
    return {
      ok: Boolean(parsed.ok),
      images: Array.isArray(parsed.images) ? parsed.images : [],
    };
  } catch {
    return { ok: false, images: [] };
  }
}

export function harmonyBeginBackgroundTask(reason: string): HarmonyBackgroundTaskResult {
  const proxy = getProxy();
  if (!proxy || typeof proxy.beginBackgroundTask !== 'function') {
    return { supported: false, ok: false, error: 'HarmonyOS background task bridge unavailable' };
  }
  try {
    const raw = proxy.beginBackgroundTask(reason);
    return parseBridgeJson<HarmonyBackgroundTaskResult>(
      raw,
      'Invalid HarmonyOS beginBackgroundTask response',
    );
  } catch (err) {
    return {
      supported: false,
      ok: false,
      error: err instanceof Error ? err.message : 'beginBackgroundTask failed',
    };
  }
}

export function harmonyEndBackgroundTask(requestId: number): HarmonyBackgroundTaskResult {
  const proxy = getProxy();
  if (!proxy || typeof proxy.endBackgroundTask !== 'function') {
    return { supported: false, ok: false, cancelled: false };
  }
  try {
    const raw = proxy.endBackgroundTask(requestId);
    return parseBridgeJson<HarmonyBackgroundTaskResult>(
      raw,
      'Invalid HarmonyOS endBackgroundTask response',
    );
  } catch {
    return { supported: true, ok: false, requestId, cancelled: false };
  }
}

export async function harmonyUpdateProgressNotification(
  options: HarmonyProgressNotificationOptions,
): Promise<HarmonyLocalNotificationResult> {
  const proxy = getProxy();
  if (!proxy || typeof proxy.updateProgressNotification !== 'function') {
    return { ok: true, delivered: false, reason: 'unavailable' };
  }
  try {
    const raw = await proxy.updateProgressNotification(JSON.stringify(options));
    return parseBridgeJson<HarmonyLocalNotificationResult>(
      raw,
      'Invalid HarmonyOS progress notification response',
    );
  } catch {
    return { ok: false, delivered: false, reason: 'bridge_error' };
  }
}

export async function harmonyRecognizeTextLayout(options?: HarmonyOcrRequest): Promise<{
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
    const payload = JSON.stringify(options ?? {});
    const raw = await Promise.resolve(bridge.recognizeTextLayout(payload));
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
