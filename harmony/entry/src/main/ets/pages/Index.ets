import { common } from '@kit.AbilityKit';
import { webview } from '@kit.ArkWeb';
import { BusinessError } from '@kit.BasicServicesKit';
import { camera, cameraPicker } from '@kit.CameraKit';
import { fileIo, picker } from '@kit.CoreFileKit';
import { photoAccessHelper } from '@kit.MediaLibraryKit';
import { hilog } from '@kit.PerformanceAnalysisKit';
import {
  inferImageMimeType,
  NativeHarmonyBridge,
  sliceUint8ArrayBuffer,
} from '../bridge/NativeHarmonyBridge';
import {
  APP_STORAGE_FOLD_CREASE_JSON,
  APP_STORAGE_PENDING_SHARED_JSON,
  APP_STORAGE_PENDING_SHARED_SEQ,
  getDefaultTabTitles,
  groupMenuOptions,
  HarmonyActionBarPayload,
  HarmonyFloatingBarAction,
  HarmonyHideTopBarPayload,
  HarmonyLocaleConfigPayload,
  HarmonySetTopBarPayload,
  HarmonyShellHost,
  HarmonyTopBarItem,
  HarmonyTopBarMenuOption,
  isTopBarPayloadEmpty,
  PICKED_PHOTOS_SUBDIR,
  resolveHarmonyIconResource,
  SHARED_INCOMING_SUBDIR,
  VIRTUAL_CACHE_PREFIX,
} from '../shell/HarmonyShellTypes';

const LOG_DOMAIN = 0x0000;
const LOG_TAG = 'MistakeBookWeb';

const VIRTUAL_ORIGIN = 'https://mistakebook.local';
const ENTRY_URL = `${VIRTUAL_ORIGIN}/index.html`;
const NATIVE_TAB_BAR_CONTENT_HEIGHT = 56;
const NATIVE_TOP_BAR_CONTENT_HEIGHT = 52;

interface UrlPermissionItem {
  scheme: string;
  host: string;
  port: string;
  path: string;
}

interface JavascriptProxyPermissionConfig {
  urlPermissionList: UrlPermissionItem[];
}

interface JsBridgePermissionPayload {
  javascriptProxyPermission: JavascriptProxyPermissionConfig;
}

interface TabSelectedPayload {
  index: number;
}

interface TopBarItemPressedPayload {
  itemId: string;
}

interface TopBarMenuSelectedPayload {
  itemId: string;
  optionId: string;
}

interface FloatingBarActionPressedPayload {
  actionId: string;
}

interface FloatingBarMenuSelectedPayload {
  optionId: string;
}

interface WindowBreakpointEventPayload {
  widthVp: number;
  heightVp: number;
  breakpoint: string;
  isWide: boolean;
}

class ShellHostAdapter implements HarmonyShellHost {
  private readonly onSetTopBarCb: (payload: HarmonySetTopBarPayload) => void;
  private readonly onHideTopBarCb: (payload: HarmonyHideTopBarPayload) => void;
  private readonly onSetActiveTabCb: (index: number) => void;
  private readonly onSetTabBarVisibleCb: (visible: boolean) => void;
  private readonly onSetActionBarCb: (payload: HarmonyActionBarPayload) => void;
  private readonly onLocaleConfigCb: (payload: HarmonyLocaleConfigPayload) => void;
  private readonly onThemeDarkCb: (isDark: boolean) => void;

  constructor(
    onSetTopBarCb: (payload: HarmonySetTopBarPayload) => void,
    onHideTopBarCb: (payload: HarmonyHideTopBarPayload) => void,
    onSetActiveTabCb: (index: number) => void,
    onSetTabBarVisibleCb: (visible: boolean) => void,
    onSetActionBarCb: (payload: HarmonyActionBarPayload) => void,
    onLocaleConfigCb: (payload: HarmonyLocaleConfigPayload) => void,
    onThemeDarkCb: (isDark: boolean) => void,
  ) {
    this.onSetTopBarCb = onSetTopBarCb;
    this.onHideTopBarCb = onHideTopBarCb;
    this.onSetActiveTabCb = onSetActiveTabCb;
    this.onSetTabBarVisibleCb = onSetTabBarVisibleCb;
    this.onSetActionBarCb = onSetActionBarCb;
    this.onLocaleConfigCb = onLocaleConfigCb;
    this.onThemeDarkCb = onThemeDarkCb;
  }

  onSetTopBar(payload: HarmonySetTopBarPayload): void {
    this.onSetTopBarCb(payload);
  }

  onHideTopBar(payload: HarmonyHideTopBarPayload): void {
    this.onHideTopBarCb(payload);
  }

  onSetActiveTab(index: number): void {
    this.onSetActiveTabCb(index);
  }

  onSetTabBarVisible(visible: boolean): void {
    this.onSetTabBarVisibleCb(visible);
  }

  onSetActionBar(payload: HarmonyActionBarPayload): void {
    this.onSetActionBarCb(payload);
  }

  onLocaleConfigChanged(payload: HarmonyLocaleConfigPayload): void {
    this.onLocaleConfigCb(payload);
  }

  onThemeDarkChanged(isDark: boolean): void {
    this.onThemeDarkCb(isDark);
  }
}

const JS_BRIDGE_PERMISSION_CONFIG: JsBridgePermissionPayload = {
  javascriptProxyPermission: {
    urlPermissionList: [
      {
        scheme: 'https',
        host: 'mistakebook.local',
        port: '',
        path: '',
      },
    ],
  },
};

const JS_BRIDGE_PERMISSION = JSON.stringify(JS_BRIDGE_PERMISSION_CONFIG);

const MIME_MAP: Record<string, string> = {
  '.html': 'text/html',
  '.js': 'application/javascript',
  '.mjs': 'application/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
};

function guessMimeType(path: string): string {
  const lower = path.toLowerCase();
  const dotIdx = lower.lastIndexOf('.');
  if (dotIdx < 0) {
    return 'application/octet-stream';
  }
  const ext = lower.slice(dotIdx);
  return MIME_MAP[ext] ?? 'application/octet-stream';
}

function isTextMimeType(mimeType: string): boolean {
  return (
    mimeType.startsWith('text/') ||
    mimeType === 'application/javascript' ||
    mimeType === 'application/json' ||
    mimeType === 'image/svg+xml'
  );
}

function isVirtualOriginUrl(url: string): boolean {
  return url === VIRTUAL_ORIGIN || url.startsWith(`${VIRTUAL_ORIGIN}/`);
}

function resolveRawfileSubPath(requestUrl: string): string | null {
  if (!isVirtualOriginUrl(requestUrl)) {
    return null;
  }
  let rawPath = requestUrl.slice(VIRTUAL_ORIGIN.length);
  const queryIdx = rawPath.indexOf('?');
  if (queryIdx >= 0) {
    rawPath = rawPath.slice(0, queryIdx);
  }
  const hashIdx = rawPath.indexOf('#');
  if (hashIdx >= 0) {
    rawPath = rawPath.slice(0, hashIdx);
  }
  let decoded = rawPath;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch (_e) {
    return null;
  }
  if (decoded.includes('..') || decoded.includes('\\')) {
    return null;
  }
  const trimmed = decoded.replace(/^\/+/, '');
  return trimmed.length > 0 ? trimmed : 'index.html';
}

function resolveVirtualCacheSubPath(requestUrl: string): string | null {
  if (!isVirtualOriginUrl(requestUrl)) {
    return null;
  }
  let rawPath = requestUrl.slice(VIRTUAL_ORIGIN.length);
  const queryIdx = rawPath.indexOf('?');
  if (queryIdx >= 0) {
    rawPath = rawPath.slice(0, queryIdx);
  }
  const hashIdx = rawPath.indexOf('#');
  if (hashIdx >= 0) {
    rawPath = rawPath.slice(0, hashIdx);
  }
  if (!rawPath.startsWith(VIRTUAL_CACHE_PREFIX)) {
    return null;
  }
  let decoded = rawPath.slice(VIRTUAL_CACHE_PREFIX.length);
  try {
    decoded = decodeURIComponent(decoded);
  } catch (_e) {
    return null;
  }
  if (!decoded || decoded.includes('..') || decoded.includes('\\') || decoded.includes('\u0000')) {
    return null;
  }
  const normalized = decoded.replace(/^\/+/, '').replace(/\/+/g, '/');
  if (
    !normalized.startsWith(`${PICKED_PHOTOS_SUBDIR}/`) &&
    !normalized.startsWith(`${SHARED_INCOMING_SUBDIR}/`)
  ) {
    return null;
  }
  const parts = normalized.split('/');
  if (parts.length !== 3 || !parts[1] || !parts[2] || parts[1] === '.' || parts[2] === '.') {
    return null;
  }
  return normalized;
}

@Entry
@Component
struct Index {
  private readonly controller: webview.WebviewController = new webview.WebviewController();
  private readonly bridge: NativeHarmonyBridge = new NativeHarmonyBridge(this.controller);

  @StorageProp('safeTopVp') @Watch('onViewportChanged') safeTopVp: number = 0;
  @StorageProp('safeBottomVp') @Watch('onViewportChanged') safeBottomVp: number = 0;
  @StorageProp('windowWidthVp') @Watch('onViewportChanged') windowWidthVp: number = 360;
  @StorageProp('windowHeightVp') @Watch('onViewportChanged') windowHeightVp: number = 780;
  @StorageProp('windowBreakpoint') @Watch('onViewportChanged') windowBreakpoint: string = 'sm';
  @StorageProp('isSystemDark') @Watch('onSystemDarkChanged') isSystemDark: boolean = false;
  @StorageProp('isKeyboardVisible') isKeyboardVisible: boolean = false;
  @StorageProp(APP_STORAGE_FOLD_CREASE_JSON) @Watch('onFoldCreaseChanged') foldCreaseInfoJson: string = '';
  @StorageProp(APP_STORAGE_PENDING_SHARED_SEQ) @Watch('onPendingSharedImagesChanged') pendingSharedSeq: number = 0;

  @State isDark: boolean = false;
  @State activeTabIndex: number = 0;
  @State tabBarVisible: boolean = true;
  @State tabTitles: string[] = ['拍题', '错题本', '设置'];
  @State currentTopBar: HarmonySetTopBarPayload | null = null;
  @State actionBar: HarmonyActionBarPayload | null = null;
  @State defaultSaveTitle: string = '存入错题本';

  private isPageReady: boolean = false;
  private hasExplicitTheme: boolean = false;
  private backPressInFlight: boolean = false;
  private backPressInFlightSince: number = 0;
  private readonly tabTopBarCache: Map<number, HarmonySetTopBarPayload | null> =
    new Map<number, HarmonySetTopBarPayload | null>();
  private readonly readyTabs: Set<number> = new Set<number>([0]);

  aboutToAppear(): void {
    this.isDark = this.isSystemDark;
    const hostAdapter = new ShellHostAdapter(
      (payload: HarmonySetTopBarPayload) => this.handleSetTopBar(payload),
      (payload: HarmonyHideTopBarPayload) => this.handleHideTopBar(payload),
      (index: number) => this.handleSetActiveTabFromWeb(index),
      (visible: boolean) => this.handleSetTabBarVisible(visible),
      (payload: HarmonyActionBarPayload) => this.handleSetActionBar(payload),
      (payload: HarmonyLocaleConfigPayload) => this.handleLocaleConfig(payload),
      (dark: boolean) => this.handleExplicitThemeChange(dark),
    );
    this.bridge.setShellHost(hostAdapter);
  }

  aboutToDisappear(): void {
    this.isPageReady = false;
    this.bridge.dispose();
    this.bridge.setShellHost(null);
    try {
      this.controller.deleteJavaScriptRegister('NativeHarmonyKit');
    } catch (_e) {
      // 忽略页面退出时的清理异常
    }
  }

  private safeRunJs(script: string): void {
    try {
      this.controller.runJavaScript(script).catch((_e: BusinessError) => undefined);
    } catch (_syncErr) {
      // 忽略 WebView 销毁阶段同步异常
    }
  }

  onSystemDarkChanged(): void {
    if (!this.hasExplicitTheme) {
      this.isDark = this.isSystemDark;
    }
  }

  onViewportChanged(): void {
    if (this.isPageReady) {
      this.injectViewportAndSafeArea();
    }
  }

  onFoldCreaseChanged(): void {
    if (this.isPageReady) {
      this.pushFoldCreaseToWeb();
    }
  }

  onPendingSharedImagesChanged(): void {
    if (this.isPageReady && this.pendingSharedSeq > 0) {
      this.pushPendingSharedImagesEvent();
    }
  }

  private pushFoldCreaseToWeb(): void {
    const json = this.bridge.getFoldCreaseInfo();
    this.bridge.emitWebEvent('foldCreaseChanged', json);
    const safeArg = JSON.stringify(json);
    const script =
      `(function(){try{var d=JSON.parse(${safeArg});` +
      `window.dispatchEvent(new CustomEvent('mistakebook:fold-crease',{detail:d}));` +
      `}catch(_e){}})();`;
    this.safeRunJs(script);
  }

  private pushPendingSharedImagesEvent(): void {
    const raw = AppStorage.get<string>(APP_STORAGE_PENDING_SHARED_JSON) ?? '[]';
    if (raw === '[]' || raw.trim().length === 0) {
      return;
    }
    const payload = `{"pending":true}`;
    this.bridge.emitWebEvent('sharedImagesReceived', payload);
    const script =
      `(function(){try{` +
      `window.dispatchEvent(new CustomEvent('mistakebook:shared-images',{detail:{pending:true}}));` +
      `}catch(_e){}})();`;
    this.safeRunJs(script);
  }

  private isWideScreen(): boolean {
    return this.windowBreakpoint === 'md' || this.windowBreakpoint === 'lg';
  }

  private getBrandColor(): string {
    return this.isDark ? '#5291FF' : '#0A59F7';
  }

  private getBrandFillColor(): string {
    return this.isDark ? '#1E64E0' : '#0A59F7';
  }

  private getDestructiveColor(): string {
    return this.isDark ? '#FF664C' : '#C82F18';
  }

  private getDestructiveFillColor(): string {
    return this.isDark ? '#D93821' : '#C82F18';
  }

  private getPrimaryTextColor(): string {
    return this.isDark ? '#FFFFFF' : '#182431';
  }

  private getSecondaryTextColor(): string {
    return this.isDark ? 'rgba(255, 255, 255, 0.66)' : 'rgba(24, 36, 49, 0.64)';
  }

  private getSurfaceTintColor(): string {
    return this.isDark ? 'rgba(28, 28, 30, 0.78)' : 'rgba(241, 243, 245, 0.84)';
  }

  private getFloatingTintColor(): string {
    return this.isDark ? 'rgba(34, 36, 40, 0.88)' : 'rgba(255, 255, 255, 0.92)';
  }

  private getChipFillColor(): string {
    return this.isDark ? 'rgba(255, 255, 255, 0.10)' : 'rgba(24, 36, 49, 0.06)';
  }

  private getDividerColor(): string {
    return this.isDark ? 'rgba(255, 255, 255, 0.10)' : 'rgba(24, 36, 49, 0.08)';
  }

  private getBlurOptions(): BackgroundBlurStyleOptions {
    const opts: BackgroundBlurStyleOptions = {
      colorMode: this.isDark ? ThemeColorMode.DARK : ThemeColorMode.LIGHT,
      adaptiveColor: AdaptiveColor.DEFAULT,
      scale: 1.0,
    };
    return opts;
  }

  private getFloatingShadow(): ShadowOptions {
    const opts: ShadowOptions = {
      radius: 24,
      color: this.isDark ? 'rgba(0, 0, 0, 0.45)' : 'rgba(15, 23, 42, 0.12)',
      offsetX: 0,
      offsetY: 6,
    };
    return opts;
  }

  private getTopBarBorder(): BorderOptions {
    const widths: EdgeWidths = { bottom: 0.5 };
    const opts: BorderOptions = {
      width: widths,
      color: this.getDividerColor(),
    };
    return opts;
  }

  private getBottomBarBorder(): BorderOptions {
    const widths: EdgeWidths = { top: 0.5 };
    const opts: BorderOptions = {
      width: widths,
      color: this.getDividerColor(),
    };
    return opts;
  }

  private getFloatingBorder(): BorderOptions {
    const opts: BorderOptions = {
      width: 0.5,
      color: this.getDividerColor(),
    };
    return opts;
  }

  // ==================== 原生壳状态协调（复刻 iOS 按 Tab 缓存与 readyTabs 防闪） ====================

  private handleExplicitThemeChange(dark: boolean): void {
    this.hasExplicitTheme = true;
    this.isDark = dark;
  }

  private handleLocaleConfig(payload: HarmonyLocaleConfigPayload): void {
    if (Array.isArray(payload.tabTitles) && payload.tabTitles.length === 3) {
      this.tabTitles = [
        typeof payload.tabTitles[0] === 'string' && payload.tabTitles[0].trim()
          ? payload.tabTitles[0].trim().slice(0, 32)
          : this.tabTitles[0],
        typeof payload.tabTitles[1] === 'string' && payload.tabTitles[1].trim()
          ? payload.tabTitles[1].trim().slice(0, 32)
          : this.tabTitles[1],
        typeof payload.tabTitles[2] === 'string' && payload.tabTitles[2].trim()
          ? payload.tabTitles[2].trim().slice(0, 32)
          : this.tabTitles[2],
      ];
    } else if (payload.locale) {
      this.tabTitles = getDefaultTabTitles(payload.locale);
    }

    if (
      typeof payload.defaultSaveButtonTitle === 'string' &&
      payload.defaultSaveButtonTitle.trim().length > 0
    ) {
      this.defaultSaveTitle = payload.defaultSaveButtonTitle.trim().slice(0, 40);
    }

    if (payload.tabTopBarCaches && typeof payload.tabTopBarCaches === 'object') {
      const cacheKeys = Object.keys(payload.tabTopBarCaches);
      for (const key of cacheKeys) {
        if (key !== '0' && key !== '1' && key !== '2') {
          continue;
        }
        const idx = Number.parseInt(key, 10);
        if (Number.isNaN(idx) || idx < 0 || idx > 2) {
          continue;
        }
        const raw = payload.tabTopBarCaches[key];
        if (raw === null || typeof raw !== 'object' || isTopBarPayloadEmpty(raw)) {
          this.tabTopBarCache.set(idx, null);
          this.readyTabs.add(idx);
          if (this.activeTabIndex === idx) {
            this.currentTopBar = null;
          }
        } else {
          this.tabTopBarCache.set(idx, raw);
          this.readyTabs.add(idx);
          if (this.activeTabIndex === idx) {
            this.currentTopBar = raw;
          }
        }
      }
    }
  }

  private handleSetTopBar(payload: HarmonySetTopBarPayload): void {
    const empty = isTopBarPayloadEmpty(payload);
    const normalized: HarmonySetTopBarPayload | null = empty ? null : payload;
    let targetTabIdx: number | null = null;

    if (payload.tabIndex !== undefined && Number.isFinite(payload.tabIndex)) {
      const idx = Math.floor(payload.tabIndex);
      if (idx >= 0 && idx <= 2) {
        targetTabIdx = idx;
        this.tabTopBarCache.set(idx, normalized);
        this.readyTabs.add(idx);
      }
    }

    if (payload.cacheOnly === true) {
      return;
    }

    // 携带有效 tabIndex 时仅更新当前激活 Tab，消除快速切页期间后台 Tab 覆写竞态
    if (targetTabIdx !== null && targetTabIdx !== this.activeTabIndex) {
      return;
    }

    this.currentTopBar = normalized;
  }

  private handleHideTopBar(payload: HarmonyHideTopBarPayload): void {
    let targetTabIdx: number | null = null;
    if (payload.clearTabIndex !== undefined && Number.isFinite(payload.clearTabIndex)) {
      const idx = Math.floor(payload.clearTabIndex);
      if (idx >= 0 && idx <= 2) {
        targetTabIdx = idx;
        this.tabTopBarCache.set(idx, null);
        this.readyTabs.add(idx);
      }
    }
    if (payload.force !== true && targetTabIdx !== null && targetTabIdx !== this.activeTabIndex) {
      return;
    }
    this.currentTopBar = null;
  }

  private handleSetActiveTabFromWeb(index: number): void {
    if (index === this.activeTabIndex) {
      return;
    }
    this.activeTabIndex = index;
    this.reconcileTopBarOnTabSwitch(index);
  }

  private handleSetTabBarVisible(visible: boolean): void {
    this.tabBarVisible = visible;
  }

  private handleSetActionBar(payload: HarmonyActionBarPayload): void {
    if (!payload.visible) {
      this.actionBar = null;
      return;
    }
    this.actionBar = payload;
  }

  private reconcileTopBarOnTabSwitch(targetIndex: number): void {
    // 切换主 Tab 时立即收起旧 Tab 的悬浮操作栏，避免残留重影
    this.actionBar = null;
    if (this.readyTabs.has(targetIndex)) {
      const cached = this.tabTopBarCache.get(targetIndex);
      this.currentTopBar = cached ?? null;
    } else {
      // 目标 Tab 尚未完成首帧渲染时先清零顶栏，防止上一 Tab 顶栏跨页闪烁
      this.currentTopBar = null;
    }
  }

  private onNativeTabTapped(index: number): void {
    const isSameTab = index === this.activeTabIndex;
    this.bridge.vibrate(isSameTab ? 'light' : 'selection');
    if (!isSameTab) {
      this.activeTabIndex = index;
      this.reconcileTopBarOnTabSwitch(index);
    }
    const eventPayload: TabSelectedPayload = { index };
    this.bridge.emitWebEvent('tabSelected', JSON.stringify(eventPayload));
  }

  private emitTopBarItemPressed(itemId: string): void {
    this.bridge.vibrate('light');
    const payload: TopBarItemPressedPayload = { itemId };
    this.bridge.emitWebEvent('topBarItemPressed', JSON.stringify(payload));
  }

  private emitTopBarMenuSelected(itemId: string, optionId: string): void {
    this.bridge.vibrate('selection');
    const payload: TopBarMenuSelectedPayload = { itemId, optionId };
    this.bridge.emitWebEvent('topBarMenuSelected', JSON.stringify(payload));
  }

  private emitFloatingBarPressed(): void {
    this.bridge.vibrate('medium');
    this.bridge.emitWebEvent('floatingActionBarPressed', '{}');
  }

  private emitFloatingBarActionPressed(actionId: string): void {
    this.bridge.vibrate('light');
    const payload: FloatingBarActionPressedPayload = { actionId };
    this.bridge.emitWebEvent('floatingActionBarActionPressed', JSON.stringify(payload));
  }

  private emitFloatingBarMenuSelected(optionId: string): void {
    this.bridge.vibrate('selection');
    const payload: FloatingBarMenuSelectedPayload = { optionId };
    this.bridge.emitWebEvent('floatingActionBarMenuSelected', JSON.stringify(payload));
  }

  onBackPress(): boolean {
    if (!this.isPageReady) {
      return false;
    }
    const now = Date.now();
    if (this.backPressInFlight && now - this.backPressInFlightSince < 1500) {
      return true;
    }
    let currentUrl = '';
    try {
      currentUrl = this.controller.getUrl() ?? '';
    } catch (_e) {
      return false;
    }
    if (!isVirtualOriginUrl(currentUrl)) {
      return false;
    }
    this.backPressInFlight = true;
    this.backPressInFlightSince = now;
    try {
      this.controller
        .runJavaScript(
          'typeof window.__MISTAKE_BOOK_HARMONY_BACK__ === "function" ? String(Boolean(window.__MISTAKE_BOOK_HARMONY_BACK__())) : "false"',
        )
        .then((res: string) => {
          this.backPressInFlight = false;
          this.backPressInFlightSince = 0;
          const normalized = (res ?? '').replace(/^"|"$/g, '').trim().toLowerCase();
          if (normalized !== 'true') {
            this.bridge.exitApp();
          }
        })
        .catch((err: BusinessError) => {
          this.backPressInFlight = false;
          this.backPressInFlightSince = 0;
          hilog.warn(LOG_DOMAIN, LOG_TAG, 'onBackPress JS eval failed: %{public}s', err.message ?? String(err));
          this.bridge.exitApp();
        });
    } catch (syncErr) {
      this.backPressInFlight = false;
      this.backPressInFlightSince = 0;
      const e = syncErr as BusinessError;
      hilog.warn(LOG_DOMAIN, LOG_TAG, 'onBackPress JS call threw: %{public}s', e.message ?? String(syncErr));
      this.bridge.exitApp();
    }
    return true;
  }

  private injectViewportAndSafeArea(): void {
    const bp = this.windowBreakpoint;
    const wide = this.isWideScreen();
    const js = `
      (function () {
        var root = document.documentElement;
        if (!root) return;
        root.style.setProperty('--harmony-safe-top', '${this.safeTopVp}px');
        root.style.setProperty('--harmony-safe-bottom', '${this.safeBottomVp}px');
        root.style.setProperty('--harmony-window-width', '${this.windowWidthVp}px');
        root.dataset.harmonyNativeShell = 'true';
        root.dataset.harmonyBreakpoint = ${JSON.stringify(bp)};
      })();
    `;
    this.safeRunJs(js);

    const bpEvent: WindowBreakpointEventPayload = {
      widthVp: this.windowWidthVp,
      heightVp: this.windowHeightVp,
      breakpoint: bp,
      isWide: wide,
    };
    this.bridge.emitWebEvent('windowBreakpointChanged', JSON.stringify(bpEvent));
  }

  private createSyntheticErrorResponse(statusCode: number, reason: string): WebResourceResponse {
    const response = new WebResourceResponse();
    response.setResponseData('');
    response.setResponseEncoding('utf-8');
    response.setResponseMimeType('text/plain');
    response.setResponseCode(statusCode);
    response.setReasonMessage(reason);
    response.setResponseHeader([
      { headerKey: 'X-Content-Type-Options', headerValue: 'nosniff' },
      { headerKey: 'Cache-Control', headerValue: 'no-store' },
    ]);
    response.setResponseIsReady(true);
    return response;
  }

  private handleVirtualCacheRequest(requestUrl: string): WebResourceResponse {
    const relPath = resolveVirtualCacheSubPath(requestUrl);
    if (!relPath) {
      return this.createSyntheticErrorResponse(403, 'Forbidden');
    }
    const ctx = AppStorage.get<common.UIAbilityContext>('abilityContext');
    if (!ctx) {
      return this.createSyntheticErrorResponse(404, 'Not Found');
    }
    const fullPath = `${ctx.cacheDir}/${relPath}`;
    let file: fileIo.File | null = null;
    try {
      const lstat = fileIo.lstatSync(fullPath);
      if (!lstat.isFile() || lstat.isSymbolicLink() || lstat.size <= 0 || lstat.size > 30 * 1024 * 1024) {
        return this.createSyntheticErrorResponse(403, 'Forbidden');
      }
      const buffer = new ArrayBuffer(lstat.size);
      file = fileIo.openSync(fullPath, fileIo.OpenMode.READ_ONLY);
      let totalRead = 0;
      const chunkBuf = new ArrayBuffer(Math.min(64 * 1024, lstat.size));
      const outView = new Uint8Array(buffer);
      while (totalRead < lstat.size) {
        const remaining = lstat.size - totalRead;
        const readLen = Math.min(chunkBuf.byteLength, remaining);
        const bytesRead = fileIo.readSync(file.fd, chunkBuf, { offset: totalRead, length: readLen });
        if (bytesRead <= 0) {
          break;
        }
        outView.set(new Uint8Array(chunkBuf, 0, bytesRead), totalRead);
        totalRead += bytesRead;
      }
      if (totalRead <= 0) {
        return this.createSyntheticErrorResponse(404, 'Not Found');
      }
      const slice = totalRead === buffer.byteLength ? buffer : buffer.slice(0, totalRead);
      const response = new WebResourceResponse();
      response.setResponseData(slice);
      response.setResponseMimeType(inferImageMimeType(relPath));
      response.setResponseCode(200);
      response.setReasonMessage('OK');
      response.setResponseHeader([
        { headerKey: 'X-Content-Type-Options', headerValue: 'nosniff' },
        { headerKey: 'Cache-Control', headerValue: 'no-store' },
      ]);
      response.setResponseIsReady(true);
      return response;
    } catch (_err) {
      return this.createSyntheticErrorResponse(404, 'Not Found');
    } finally {
      if (file !== null) {
        try {
          fileIo.closeSync(file);
        } catch (_closeErr) {
          // 忽略关闭异常
        }
      }
    }
  }

  private isVirtualCachePathname(requestUrl: string): boolean {
    if (!isVirtualOriginUrl(requestUrl)) {
      return false;
    }
    let rawPath = requestUrl.slice(VIRTUAL_ORIGIN.length);
    const queryIdx = rawPath.indexOf('?');
    if (queryIdx >= 0) {
      rawPath = rawPath.slice(0, queryIdx);
    }
    const hashIdx = rawPath.indexOf('#');
    if (hashIdx >= 0) {
      rawPath = rawPath.slice(0, hashIdx);
    }
    return rawPath.startsWith(VIRTUAL_CACHE_PREFIX);
  }

  private handleInterceptRequest(requestUrl: string): WebResourceResponse | null {
    if (this.isVirtualCachePathname(requestUrl)) {
      return this.handleVirtualCacheRequest(requestUrl);
    }
    const subPath = resolveRawfileSubPath(requestUrl);
    if (!subPath) {
      return null;
    }

    const ctx = AppStorage.get<common.UIAbilityContext>('abilityContext');
    if (!ctx) {
      return null;
    }

    const rawfilePath = `web/${subPath}`;
    try {
      const content: Uint8Array = ctx.resourceManager.getRawFileContentSync(rawfilePath);
      const mimeType = guessMimeType(subPath);
      const response = new WebResourceResponse();
      response.setResponseData(sliceUint8ArrayBuffer(content));
      if (isTextMimeType(mimeType)) {
        response.setResponseEncoding('utf-8');
      }
      response.setResponseMimeType(mimeType);
      response.setResponseCode(200);
      response.setReasonMessage('OK');
      response.setResponseIsReady(true);
      return response;
    } catch (_e) {
      if (!subPath.includes('.')) {
        try {
          const fallback: Uint8Array = ctx.resourceManager.getRawFileContentSync('web/index.html');
          const response = new WebResourceResponse();
          response.setResponseData(sliceUint8ArrayBuffer(fallback));
          response.setResponseEncoding('utf-8');
          response.setResponseMimeType('text/html');
          response.setResponseCode(200);
          response.setReasonMessage('OK');
          response.setResponseIsReady(true);
          return response;
        } catch (_fallbackErr) {
          return null;
        }
      }
      return null;
    }
  }

  private async handleFileSelector(
    result: FileSelectorResult,
    fileSelector: FileSelectorParam,
  ): Promise<void> {
    const ctx = AppStorage.get<common.UIAbilityContext>('abilityContext');
    const acceptTypes: string[] = fileSelector.getAcceptType() ?? [];
    const acceptJoined = acceptTypes.join(',').toLowerCase();
    const isCapture = fileSelector.isCapture();
    const isMulti = fileSelector.getMode() === FileSelectorMode.FileOpenMultipleMode;

    try {
      if (isCapture && ctx) {
        const pickerProfile: cameraPicker.PickerProfile = {
          cameraPosition: camera.CameraPosition.CAMERA_POSITION_BACK,
        };
        const pickerResult = await cameraPicker.pick(
          ctx,
          [cameraPicker.PickerMediaType.PHOTO],
          pickerProfile,
        );
        if (pickerResult.resultCode === 0 && pickerResult.resultUri) {
          result.handleFileList([pickerResult.resultUri]);
          return;
        }
        result.handleFileList([]);
        return;
      }

      if (
        acceptJoined.includes('image') ||
        acceptJoined.includes('.heic') ||
        acceptJoined.includes('.heif')
      ) {
        const photoOptions = new photoAccessHelper.PhotoSelectOptions();
        photoOptions.MIMEType = photoAccessHelper.PhotoViewMIMETypes.IMAGE_TYPE;
        photoOptions.maxSelectNumber = isMulti ? 12 : 1;
        const photoPicker = new photoAccessHelper.PhotoViewPicker();
        const photoResult = await photoPicker.select(photoOptions);
        result.handleFileList(photoResult.photoUris ?? []);
        return;
      }

      const docOptions = new picker.DocumentSelectOptions();
      docOptions.maxSelectNumber = isMulti ? 5 : 1;
      if (acceptJoined.includes('zip')) {
        docOptions.fileSuffixFilters = ['.zip'];
      }
      const docPicker = new picker.DocumentViewPicker();
      const uris = await docPicker.select(docOptions);
      result.handleFileList(uris ?? []);
    } catch (err) {
      const e = err as BusinessError;
      hilog.warn(
        LOG_DOMAIN,
        LOG_TAG,
        'handleFileSelector failed: %{public}s',
        e.message ?? String(err),
      );
      result.handleFileList([]);
    }
  }

  // ==================== ArkUI 原生菜单与顶栏/悬浮栏/底栏 Builders ====================

  @Builder
  buildTopBarMenu(itemId: string, options: HarmonyTopBarMenuOption[]) {
    Menu() {
      ForEach(
        groupMenuOptions(options),
        (group: HarmonyTopBarMenuOption[], groupIdx: number) => {
          MenuItemGroup() {
            ForEach(
              group,
              (opt: HarmonyTopBarMenuOption) => {
                MenuItem({ content: opt.title })
                  .selected(opt.checked === true)
                  .selectIcon(true)
                  .contentFontColor(
                    opt.destructive === true
                      ? this.getDestructiveColor()
                      : this.getPrimaryTextColor(),
                  )
                  .onClick(() => {
                    this.emitTopBarMenuSelected(itemId, opt.id);
                  })
              },
              (opt: HarmonyTopBarMenuOption) =>
                `${itemId}_${opt.id}_${opt.title}_${opt.icon ?? ''}_${opt.checked === true ? '1' : '0'}_${opt.destructive === true ? '1' : '0'}_${opt.dividerBefore === true ? '1' : '0'}`,
            )
          }
        },
        (group: HarmonyTopBarMenuOption[], groupIdx: number) =>
          `${itemId}_grp_${groupIdx}_${this.buildMenuSignature(group)}`,
      )
    }
  }

  @Builder
  buildFloatingSubtitleMenu(options: HarmonyTopBarMenuOption[]) {
    Menu() {
      ForEach(
        groupMenuOptions(options),
        (group: HarmonyTopBarMenuOption[], groupIdx: number) => {
          MenuItemGroup() {
            ForEach(
              group,
              (opt: HarmonyTopBarMenuOption) => {
                MenuItem({ content: opt.title })
                  .selected(opt.checked === true)
                  .selectIcon(true)
                  .contentFontColor(
                    opt.destructive === true
                      ? this.getDestructiveColor()
                      : this.getPrimaryTextColor(),
                  )
                  .onClick(() => {
                    this.emitFloatingBarMenuSelected(opt.id);
                  })
              },
              (opt: HarmonyTopBarMenuOption) =>
                `fab_${opt.id}_${opt.title}_${opt.icon ?? ''}_${opt.checked === true ? '1' : '0'}_${opt.destructive === true ? '1' : '0'}_${opt.dividerBefore === true ? '1' : '0'}`,
            )
          }
        },
        (group: HarmonyTopBarMenuOption[], groupIdx: number) =>
          `fab_grp_${groupIdx}_${this.buildMenuSignature(group)}`,
      )
    }
  }

  private resolveTopBarItemTint(item: HarmonyTopBarItem): string {
    if (item.role === 'primary') {
      return '#FFFFFF';
    }
    if (item.role === 'destructive') {
      return this.getDestructiveColor();
    }
    return this.getPrimaryTextColor();
  }

  private resolveTopBarItemBg(item: HarmonyTopBarItem): string {
    if (item.role === 'primary') {
      return this.getBrandFillColor();
    }
    return this.getChipFillColor();
  }

  @Builder
  buildTopBarItemContent(item: HarmonyTopBarItem) {
    Row({ space: 5 }) {
      if (item.loading === true) {
        LoadingProgress()
          .width(16)
          .height(16)
          .color(this.resolveTopBarItemTint(item))
      } else if (resolveHarmonyIconResource(item.icon) !== null) {
        Image(resolveHarmonyIconResource(item.icon) as Resource)
          .width(18)
          .height(18)
          .fillColor(this.resolveTopBarItemTint(item))
      }

      if (item.title && item.title.trim().length > 0) {
        Text(item.title)
          .fontSize(14)
          .fontWeight(FontWeight.Medium)
          .fontColor(this.resolveTopBarItemTint(item))
          .maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
          .constraintSize({ maxWidth: 148 })
      }

      if (item.menu && item.menu.length > 0) {
        Image($r('app.media.ic_hm_chevron_down'))
          .width(14)
          .height(14)
          .fillColor(this.getSecondaryTextColor())
      }
    }
    .height(38)
    .padding({
      left: item.title && item.title.trim().length > 0 ? 12 : 10,
      right: item.title && item.title.trim().length > 0 ? 12 : 10,
    })
    .backgroundColor(this.resolveTopBarItemBg(item))
    .borderRadius(19)
    .opacity(item.disabled === true ? 0.42 : 1.0)
    .justifyContent(FlexAlign.Center)
    .alignItems(VerticalAlign.Center)
  }

  @Builder
  buildTopBarItem(item: HarmonyTopBarItem) {
    if (item.menu && item.menu.length > 0) {
      Row() {
        this.buildTopBarItemContent(item)
      }
      .enabled(item.disabled !== true)
      .bindMenu(this.buildTopBarMenu(item.id, item.menu))
    } else {
      Row() {
        this.buildTopBarItemContent(item)
      }
      .enabled(item.disabled !== true)
      .onClick(() => {
        if (item.disabled === true) {
          return;
        }
        this.emitTopBarItemPressed(item.id);
      })
    }
  }

  private buildMenuSignature(options?: HarmonyTopBarMenuOption[]): string {
    if (!options || options.length === 0) {
      return '';
    }
    const parts: string[] = [];
    for (const opt of options) {
      parts.push(
        `${opt.id}:${opt.title}:${opt.checked === true ? '1' : '0'}:${opt.destructive === true ? '1' : '0'}:${opt.dividerBefore === true ? '1' : '0'}`,
      );
    }
    return parts.join('|');
  }

  private buildTopBarItemKey(prefix: string, item: HarmonyTopBarItem): string {
    const menuSig = this.buildMenuSignature(item.menu);
    return `${prefix}_${item.id}_${item.title ?? ''}_${item.icon ?? ''}_${item.role ?? 'd'}_${item.loading === true ? '1' : '0'}_${item.disabled === true ? '1' : '0'}_${menuSig}`;
  }

  @Builder
  buildNativeTopBar(bar: HarmonySetTopBarPayload) {
    Column() {
      Row() {
        // 左侧操作组
        Row({ space: 8 }) {
          if (bar.leftItems && bar.leftItems.length > 0) {
            ForEach(
              bar.leftItems,
              (item: HarmonyTopBarItem) => {
                this.buildTopBarItem(item)
              },
              (item: HarmonyTopBarItem) => this.buildTopBarItemKey('l', item),
            )
          }
        }
        .alignItems(VerticalAlign.Center)
        .layoutWeight(bar.centerTitle && bar.centerTitle.trim().length > 0 ? 0 : 1)

        // 居中标题与可选徽标
        if (bar.centerTitle && bar.centerTitle.trim().length > 0) {
          Row({ space: 6 }) {
            Text(bar.centerTitle)
              .fontSize(17)
              .fontWeight(FontWeight.Medium)
              .fontColor(this.getPrimaryTextColor())
              .maxLines(1)
              .textOverflow({ overflow: TextOverflow.Ellipsis })
            if (bar.centerBadge && bar.centerBadge.trim().length > 0) {
              Text(bar.centerBadge)
                .fontSize(11)
                .fontWeight(FontWeight.Medium)
                .fontColor(this.getBrandColor())
                .padding({ left: 7, right: 7, top: 2, bottom: 2 })
                .backgroundColor(this.isDark ? 'rgba(82, 145, 255, 0.18)' : 'rgba(10, 89, 247, 0.10)')
                .borderRadius(10)
            }
          }
          .layoutWeight(1)
          .justifyContent(FlexAlign.Center)
          .alignItems(VerticalAlign.Center)
          .padding({ left: 8, right: 8 })
        }

        // 右侧操作组
        Row({ space: 8 }) {
          if (bar.rightItems && bar.rightItems.length > 0) {
            ForEach(
              bar.rightItems,
              (item: HarmonyTopBarItem) => {
                this.buildTopBarItem(item)
              },
              (item: HarmonyTopBarItem) => this.buildTopBarItemKey('r', item),
            )
          }
        }
        .alignItems(VerticalAlign.Center)
        .justifyContent(FlexAlign.End)
      }
      .width('100%')
      .constraintSize({ maxWidth: this.isWideScreen() ? 760 : '100%' })
      .height(NATIVE_TOP_BAR_CONTENT_HEIGHT)
      .padding({ left: 16, right: 16 })
      .alignItems(VerticalAlign.Center)
    }
    .width('100%')
    .padding({ top: this.safeTopVp })
    .alignItems(HorizontalAlign.Center)
    .backgroundColor(this.getSurfaceTintColor())
    .backgroundBlurStyle(BlurStyle.COMPONENT_REGULAR, this.getBlurOptions())
    .border(this.getTopBarBorder())
  }

  private resolveFloatingActionTextColor(action: HarmonyFloatingBarAction): string {
    if (action.role === 'primary') {
      return '#FFFFFF';
    }
    if (action.role === 'destructive') {
      return '#FFFFFF';
    }
    return this.getPrimaryTextColor();
  }

  private resolveFloatingActionBg(action: HarmonyFloatingBarAction): string {
    if (action.role === 'primary') {
      return this.getBrandFillColor();
    }
    if (action.role === 'destructive') {
      return this.getDestructiveFillColor();
    }
    return this.getChipFillColor();
  }

  private getFloatingBarBottomOffset(): number {
    if (this.tabBarVisible) {
      return 12;
    }
    return Math.max(this.safeBottomVp, 8) + 12;
  }

  @Builder
  buildNativeFloatingActionBar(bar: HarmonyActionBarPayload) {
    Column() {
      if (bar.mode === 'actions' && bar.actions && bar.actions.length > 0) {
        // 多选批量操作悬浮条（移动 / 删除 / 打印）
        Row({ space: 8 }) {
          ForEach(
            bar.actions,
            (act: HarmonyFloatingBarAction) => {
              Row({ space: 5 }) {
                if (act.loading === true) {
                  LoadingProgress()
                    .width(15)
                    .height(15)
                    .color(this.resolveFloatingActionTextColor(act))
                } else if (resolveHarmonyIconResource(act.icon) !== null) {
                  Image(resolveHarmonyIconResource(act.icon) as Resource)
                    .width(16)
                    .height(16)
                    .fillColor(this.resolveFloatingActionTextColor(act))
                }
                Text(act.title)
                  .fontSize(14)
                  .fontWeight(FontWeight.Medium)
                  .fontColor(this.resolveFloatingActionTextColor(act))
                  .maxLines(1)
                  .textOverflow({ overflow: TextOverflow.Ellipsis })
              }
              .layoutWeight(1)
              .height(42)
              .padding({ left: 10, right: 10 })
              .justifyContent(FlexAlign.Center)
              .alignItems(VerticalAlign.Center)
              .backgroundColor(this.resolveFloatingActionBg(act))
              .borderRadius(21)
              .opacity(act.disabled === true ? 0.45 : 1.0)
              .enabled(act.disabled !== true)
              .onClick(() => {
                if (act.disabled === true) {
                  return;
                }
                this.emitFloatingBarActionPressed(act.id);
              })
            },
            (act: HarmonyFloatingBarAction) =>
              `act_${act.id}_${act.title}_${act.icon ?? ''}_${act.role ?? 'd'}_${act.loading === true ? '1' : '0'}_${act.disabled === true ? '1' : '0'}`,
          )
        }
        .width('100%')
        .constraintSize({ maxWidth: this.isWideScreen() ? 520 : '100%' })
        .padding({ left: 10, right: 10, top: 8, bottom: 8 })
        .backgroundColor(this.getFloatingTintColor())
        .backgroundBlurStyle(BlurStyle.COMPONENT_REGULAR, this.getBlurOptions())
        .borderRadius(28)
        .border(this.getFloatingBorder())
        .shadow(this.getFloatingShadow())
      } else {
        // 拍题入库悬浮保存栏（左侧摘要 + 文件夹原生下拉菜单，右侧胶囊主按钮）
        Row({ space: 12 }) {
          Column({ space: 2 }) {
            Text(bar.title ?? '')
              .fontSize(14)
              .fontWeight(FontWeight.Medium)
              .fontColor(this.getPrimaryTextColor())
              .maxLines(1)
              .textOverflow({ overflow: TextOverflow.Ellipsis })

            if (bar.subtitle && bar.subtitle.trim().length > 0) {
              if (bar.subtitleMenu && bar.subtitleMenu.length > 0) {
                Row({ space: 3 }) {
                  Text(bar.subtitle)
                    .fontSize(12)
                    .fontColor(this.getBrandColor())
                    .maxLines(1)
                    .textOverflow({ overflow: TextOverflow.Ellipsis })
                  Image($r('app.media.ic_hm_chevron_down'))
                    .width(12)
                    .height(12)
                    .fillColor(this.getBrandColor())
                }
                .padding({ top: 2, bottom: 2 })
                .bindMenu(this.buildFloatingSubtitleMenu(bar.subtitleMenu))
              } else {
                Text(bar.subtitle)
                  .fontSize(12)
                  .fontColor(this.getSecondaryTextColor())
                  .maxLines(1)
                  .textOverflow({ overflow: TextOverflow.Ellipsis })
              }
            }
          }
          .layoutWeight(1)
          .alignItems(HorizontalAlign.Start)

          Row({ space: 6 }) {
            if (bar.loading === true) {
              LoadingProgress()
                .width(16)
                .height(16)
                .color('#FFFFFF')
            }
            Text(bar.buttonTitle && bar.buttonTitle.trim().length > 0 ? bar.buttonTitle : this.defaultSaveTitle)
              .fontSize(14)
              .fontWeight(FontWeight.Medium)
              .fontColor('#FFFFFF')
              .maxLines(1)
          }
          .height(40)
          .padding({ left: 18, right: 18 })
          .justifyContent(FlexAlign.Center)
          .alignItems(VerticalAlign.Center)
          .backgroundColor(this.getBrandFillColor())
          .borderRadius(20)
          .opacity(bar.disabled === true ? 0.45 : 1.0)
          .enabled(bar.disabled !== true)
          .onClick(() => {
            if (bar.disabled === true) {
              return;
            }
            this.emitFloatingBarPressed();
          })
        }
        .width('100%')
        .constraintSize({ maxWidth: this.isWideScreen() ? 560 : '100%' })
        .padding({ left: 16, right: 10, top: 10, bottom: 10 })
        .backgroundColor(this.getFloatingTintColor())
        .backgroundBlurStyle(BlurStyle.COMPONENT_REGULAR, this.getBlurOptions())
        .borderRadius(26)
        .border(this.getFloatingBorder())
        .shadow(this.getFloatingShadow())
      }
    }
    .width('100%')
    .padding({ left: 16, right: 16 })
    .margin({ bottom: this.getFloatingBarBottomOffset() })
    .alignItems(HorizontalAlign.Center)
    .hitTestBehavior(HitTestMode.Transparent)
  }

  private resolveTabIcon(index: number, active: boolean): Resource {
    if (index === 0) {
      return active ? $r('app.media.ic_hm_camera_filled') : $r('app.media.ic_hm_camera');
    }
    if (index === 1) {
      return active ? $r('app.media.ic_hm_book_filled') : $r('app.media.ic_hm_book');
    }
    return active ? $r('app.media.ic_hm_settings_filled') : $r('app.media.ic_hm_settings');
  }

  @Builder
  buildNativeTabItem(index: number) {
    Column({ space: 3 }) {
      Image(this.resolveTabIcon(index, this.activeTabIndex === index))
        .width(23)
        .height(23)
        .fillColor(
          this.activeTabIndex === index
            ? this.getBrandColor()
            : this.getSecondaryTextColor(),
        )
      Text(this.tabTitles[index] ?? '')
        .fontSize(10)
        .fontWeight(this.activeTabIndex === index ? FontWeight.Medium : FontWeight.Regular)
        .fontColor(
          this.activeTabIndex === index
            ? this.getBrandColor()
            : this.getSecondaryTextColor(),
        )
        .maxLines(1)
    }
    .layoutWeight(1)
    .height(NATIVE_TAB_BAR_CONTENT_HEIGHT)
    .justifyContent(FlexAlign.Center)
    .alignItems(HorizontalAlign.Center)
    .onClick(() => {
      this.onNativeTabTapped(index);
    })
  }

  @Builder
  buildNativeBottomTabBar() {
    Column() {
      Row() {
        this.buildNativeTabItem(0)
        this.buildNativeTabItem(1)
        this.buildNativeTabItem(2)
      }
      .width('100%')
      .constraintSize({ maxWidth: this.isWideScreen() ? 480 : '100%' })
      .height(NATIVE_TAB_BAR_CONTENT_HEIGHT)
      .alignItems(VerticalAlign.Center)
    }
    .width('100%')
    .padding({ bottom: Math.max(this.safeBottomVp, 6) })
    .alignItems(HorizontalAlign.Center)
    .backgroundColor(this.getSurfaceTintColor())
    .backgroundBlurStyle(BlurStyle.COMPONENT_REGULAR, this.getBlurOptions())
    .border(this.getBottomBarBorder())
  }

  build() {
    Stack({ alignContent: Alignment.Top }) {
      // 底层全屏 ArkWeb 内容画布（由原生顶栏/底栏/悬浮栏叠加驱动）
      Web({ src: ENTRY_URL, controller: this.controller })
        .width('100%')
        .height('100%')
        .backgroundColor(this.isDark ? '#000000' : '#F1F3F5')
        .expandSafeArea(
          [SafeAreaType.SYSTEM, SafeAreaType.CUTOUT],
          [SafeAreaEdge.TOP, SafeAreaEdge.BOTTOM],
        )
        .javaScriptAccess(true)
        .domStorageAccess(true)
        .databaseAccess(true)
        .fileAccess(true)
        .imageAccess(true)
        .mixedMode(MixedMode.None)
        .geolocationAccess(false)
        .multiWindowAccess(false)
        .darkMode(WebDarkMode.Auto)
        .overviewModeAccess(true)
        .zoomAccess(false)
        .javaScriptProxy({
          object: this.bridge,
          name: 'NativeHarmonyKit',
          methodList: [
            'getPlatformInfo',
            'setLocale',
            'setLocaleConfig',
            'vibrate',
            'setSystemBarStyle',
            'exitApp',
            'setTopBar',
            'hideTopBar',
            'setActiveTab',
            'setTabBarVisible',
            'setActionBar',
            'showToast',
            'getFoldCreaseInfo',
            'consumePendingSharedImages',
            'beginBackgroundTask',
            'endBackgroundTask',
          ],
          asyncMethodList: [
            'exportPdf',
            'writeCacheFileChunk',
            'writeCacheTextFile',
            'shareCacheFile',
            'cleanupCacheFiles',
            'httpRequest',
            'presentAlert',
            'presentActionSheet',
            'requestNotificationPermission',
            'publishLocalNotification',
            'updateProgressNotification',
            'setSecureSecret',
            'getSecureSecret',
            'deleteSecureSecret',
            'pickPhotos',
            'recognizeTextLayout',
          ],
          controller: this.controller,
          permission: JS_BRIDGE_PERMISSION,
        })
        .onLoadIntercept((event) => {
          if (!event) {
            return false;
          }
          const url = event.data.getRequestUrl();
          if (!url) {
            return true;
          }
          if (isVirtualOriginUrl(url)) {
            return false;
          }
          const lower = url.toLowerCase();
          if (
            lower.startsWith('file://') ||
            lower.startsWith('javascript:') ||
            lower.startsWith('data:')
          ) {
            return true;
          }
          if (lower.startsWith('https://') || lower.startsWith('http://')) {
            const ctx = AppStorage.get<common.UIAbilityContext>('abilityContext');
            if (ctx && event.data.isMainFrame()) {
              ctx.openLink(url, { appLinkingOnly: false }).catch((err: BusinessError) => {
                hilog.warn(
                  LOG_DOMAIN,
                  LOG_TAG,
                  'openLink failed: %{public}s',
                  err.message ?? String(err),
                );
              });
            }
            return true;
          }
          return true;
        })
        .onInterceptRequest((event) => {
          if (!event) {
            return null;
          }
          return this.handleInterceptRequest(event.request.getRequestUrl());
        })
        .onShowFileSelector((event) => {
          if (!event) {
            return false;
          }
          void this.handleFileSelector(event.result, event.fileSelector);
          return true;
        })
        .onPageEnd(() => {
          this.isPageReady = true;
          this.injectViewportAndSafeArea();
          this.pushFoldCreaseToWeb();
          if (this.pendingSharedSeq > 0) {
            this.pushPendingSharedImagesEvent();
          }
        })

      // 顶部与底部原生壳叠加层（空白区域透传点击至 ArkWeb，自适应键盘缩放与折叠屏尺寸变化）
      Column() {
        Column() {
          if (this.currentTopBar !== null) {
            this.buildNativeTopBar(this.currentTopBar)
          }
        }
        .width('100%')
        .hitTestBehavior(HitTestMode.Transparent)

        Column() {
          if (this.actionBar !== null && this.actionBar.visible && !this.isKeyboardVisible) {
            this.buildNativeFloatingActionBar(this.actionBar)
          }
          if (this.tabBarVisible && !this.isKeyboardVisible) {
            this.buildNativeBottomTabBar()
          }
        }
        .width('100%')
        .hitTestBehavior(HitTestMode.Transparent)
      }
      .width('100%')
      .height('100%')
      .justifyContent(FlexAlign.SpaceBetween)
      .hitTestBehavior(HitTestMode.Transparent)
    }
    .width('100%')
    .height('100%')
    .backgroundColor(this.isDark ? '#000000' : '#F1F3F5')
    .expandSafeArea(
      [SafeAreaType.SYSTEM, SafeAreaType.CUTOUT],
      [SafeAreaEdge.TOP, SafeAreaEdge.BOTTOM],
    )
  }
}
