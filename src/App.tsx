import {
  Component,
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ErrorInfo,
  type ReactNode,
  type UIEvent,
} from 'react';
import { App as CapacitorApp } from '@capacitor/app';
import { Capacitor } from '@capacitor/core';
import { BookOpen, Camera, PanelLeftClose, PanelLeftOpen, Settings } from 'lucide-react';
import { isNativeIOSPlatform, NativeIOSKit } from 'native-ios-kit';
import { TopScrollEdge } from './components/TopScrollEdge';
import { enqueueCaptureFiles, useHasCapturePages } from './features/capture/captureStore';
import { LibraryPage } from './features/library/LibraryPage';
import { useViewportMode } from './hooks/useViewportMode';
import { buildNativeLocaleConfig, useI18n } from './i18n';
import {
  cancelAndroidUpdate,
  isNativeAndroidUpdaterAvailable,
  requestUnknownSourcesAndInstall,
  retryAndroidUpdate,
  startAndroidInAppUpdate,
  useAndroidUpdateState,
} from './services/update/androidAutoUpdater';
import {
  dismissUpdateBanner,
  ignoreAvailableUpdate,
  startAutoUpdateWatcher,
  useAutoUpdateState,
} from './services/update/autoUpdateChecker';
import { dispatchBackPress } from './utils/androidBack';
import {
  harmonyConsumePendingSharedImages,
  harmonyConvertCacheFileSrc,
  harmonyHideTopBar,
  harmonySetActionBar,
  harmonySetActiveTab,
  harmonySetTabBarVisible,
  harmonyShowToast,
  hasHarmonyNativeShell,
  isNativeHarmonyPlatform,
  registerHarmonyBackHandler,
  subscribeHarmonyEvent,
} from './utils/harmonyBridge';
import { haptics } from './utils/haptics';
import {
  hasNativeShellChrome,
  notifyNativeTabSwitched,
  resetAllOverlays,
  setNativeOverlaysSuppressed,
  subscribeCaptureDeepLink,
  subscribeNativeOverlaysReset,
  syncNativeLocaleConfig,
} from './utils/nativeIOSKit';
import { useIsNativeTabBarSuppressed, useIsTabBarHidden } from './utils/nativeTabBar';
import { useIsAndroidM3, useIsHarmonyDesign } from './utils/platform';
import { usePlatformCapabilities } from './utils/platformCapabilities';
import { TabActiveProvider } from './utils/tabActive';
import { useGlassPreferences, useThemeMode } from './utils/theme';

const CapturePage = lazy(() =>
  import('./features/capture/CapturePage').then((m) => ({ default: m.CapturePage })),
);
const PrintPage = lazy(() =>
  import('./features/print/PrintPage').then((m) => ({ default: m.PrintPage })),
);
const SettingsPage = lazy(() =>
  import('./features/settings/SettingsPage').then((m) => ({ default: m.SettingsPage })),
);
const SelfSigningGlobalOverlays = lazy(() =>
  import('./components/SelfSigningGlobalOverlays').then((m) => ({
    default: m.SelfSigningGlobalOverlays,
  })),
);

type TabKey = 'capture' | 'library' | 'print' | 'settings';
type NavTabKey = Exclude<TabKey, 'print'>;

const NAV_TAB_KEYS: NavTabKey[] = ['capture', 'library', 'settings'];

interface TabErrorBoundaryProps {
  title: string;
  retryLabel: string;
  compact?: boolean;
  children: ReactNode;
}

interface TabErrorBoundaryState {
  hasError: boolean;
  errorMessage: string;
}

/**
 * 轻量级懒加载 Tab / 浮层错误边界：局部捕获 chunk 加载或渲染异常并提供原地重试，
 * 避免单个分包失败导致整个应用白屏。
 */
class TabErrorBoundary extends Component<TabErrorBoundaryProps, TabErrorBoundaryState> {
  state: TabErrorBoundaryState = { hasError: false, errorMessage: '' };

  static getDerivedStateFromError(error: Error): TabErrorBoundaryState {
    return {
      hasError: true,
      errorMessage: error instanceof Error ? error.message : '',
    };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('[TabErrorBoundary]', error, info.componentStack);
  }

  private handleRetry = (): void => {
    this.setState({ hasError: false, errorMessage: '' });
  };

  render(): ReactNode {
    if (!this.state.hasError) {
      return this.props.children;
    }
    if (this.props.compact) {
      return null;
    }
    return (
      <div className="flex min-h-[240px] flex-col items-center justify-center px-6 py-16 text-center">
        <div className="lg-card w-full max-w-sm space-y-3 p-5">
          <h2 className="text-[16px] font-semibold text-[var(--lg-text)]">{this.props.title}</h2>
          {this.state.errorMessage && (
            <p className="break-words text-[13px] leading-relaxed text-[var(--lg-text-secondary)]">
              {this.state.errorMessage}
            </p>
          )}
          <div className="pt-1">
            <button
              type="button"
              onClick={this.handleRetry}
              className="lg-primary-pill min-h-[40px] px-5 text-[14px] font-semibold"
            >
              {this.props.retryLabel}
            </button>
          </div>
        </div>
      </div>
    );
  }
}

function getTabLayerStyle(isActive: boolean): CSSProperties {
  return {
    position: 'absolute',
    inset: 0,
    zIndex: isActive ? 2 : 0,
    pointerEvents: isActive ? 'auto' : 'none',
    transform: 'translate3d(0, 0, 0)',
    backgroundColor: 'var(--lg-page-bg)',
    overflow: 'hidden',
  };
}

function syncInertAttr(el: HTMLDivElement | null, isInert: boolean): void {
  if (!el) return;
  (el as HTMLDivElement & { inert: boolean }).inert = isInert;
  if (isInert) {
    el.setAttribute('inert', '');
  } else {
    el.removeAttribute('inert');
  }
}

/**
 * Material Symbols 风格导航图标：未选中为线框，选中切换为实心填充（遵循 M3 Navigation Bar / Rail 规范）
 */
function M3NavIcon({ tab, active }: { tab: NavTabKey; active: boolean }) {
  if (tab === 'capture') {
    return active ? (
      <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
        <circle cx="12" cy="13" r="3.2" />
        <path d="M9 3 7.17 5H4a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-3.17L15 3H9zm3 15a5 5 0 1 1 0-10 5 5 0 0 1 0 10z" />
      </svg>
    ) : (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z" />
        <circle cx="12" cy="13" r="3.5" />
      </svg>
    );
  }
  if (tab === 'library') {
    return active ? (
      <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
        <path d="M4 6a2 2 0 0 1 2-2h5.2c1.2 0 2.3.5 2.8 1.3.5-.8 1.6-1.3 2.8-1.3H18a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-1.5c-1.4 0-2.6.5-3.5 1.3-.9-.8-2.1-1.3-3.5-1.3H6a2 2 0 0 1-2-2V6zm8 1.8V18c.9-.5 2-.8 3.2-.8H18V6h-1.2c-1.5 0-2.8.8-2.8 1.8z" />
      </svg>
    ) : (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M2 5.5A2.5 2.5 0 0 1 4.5 3H9a3 3 0 0 1 3 3v14a2.5 2.5 0 0 0-2.5-2.5H4.5A2.5 2.5 0 0 1 2 15V5.5z" />
        <path d="M22 5.5A2.5 2.5 0 0 0 19.5 3H15a3 3 0 0 0-3 3v14a2.5 2.5 0 0 1 2.5-2.5h5A2.5 2.5 0 0 0 22 15V5.5z" />
      </svg>
    );
  }
  return active ? (
    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M19.14 12.94c.04-.31.06-.63.06-.94s-.02-.63-.06-.94l2.03-1.58a.5.5 0 0 0 .12-.64l-1.92-3.32a.5.5 0 0 0-.61-.22l-2.39.96a7.1 7.1 0 0 0-1.62-.94l-.36-2.54a.5.5 0 0 0-.49-.42h-3.84a.5.5 0 0 0-.49.42l-.36 2.54c-.58.23-1.12.54-1.62.94l-2.39-.96a.5.5 0 0 0-.61.22L2.71 8.84a.5.5 0 0 0 .12.64l2.03 1.58c-.04.31-.06.63-.06.94s.02.63.06.94l-2.03 1.58a.5.5 0 0 0-.12.64l1.92 3.32a.5.5 0 0 0 .61.22l2.39-.96c.5.4 1.04.71 1.62.94l.36 2.54a.5.5 0 0 0 .49.42h3.84a.5.5 0 0 0 .49-.42l.36-2.54c.58-.23 1.12-.54 1.62-.94l2.39.96a.5.5 0 0 0 .61-.22l1.92-3.32a.5.5 0 0 0-.12-.64l-2.03-1.58zM12 15.5a3.5 3.5 0 1 1 0-7 3.5 3.5 0 0 1 0 7z" />
    </svg>
  ) : (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.01a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h.01a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.01a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
    </svg>
  );
}

export function App() {
  // 初始化并同步浅色/深色/跟随系统主题，以及液态玻璃质感与系统透明度无障碍状态
  useThemeMode();
  const { glassStyle } = useGlassPreferences();
  const { locale, t } = useI18n();
  const isAndroidM3 = useIsAndroidM3();
  const isHarmonyDesign = useIsHarmonyDesign();

  const navTabs = useMemo<
    Array<{
      key: NavTabKey;
      label: string;
      pageTitle: string;
      icon: typeof Camera;
    }>
  >(
    () => [
      {
        key: 'capture',
        label: t('app.tab.capture'),
        pageTitle: t('app.tab.capture'),
        icon: Camera,
      },
      {
        key: 'library',
        label: t('app.tab.library'),
        pageTitle: t('app.tab.library'),
        icon: BookOpen,
      },
      {
        key: 'settings',
        label: t('app.tab.settings'),
        pageTitle: t('app.tab.settings'),
        icon: Settings,
      },
    ],
    [t],
  );

  const [activeTab, setActiveTab] = useState<TabKey>('capture');
  // 按需懒加载主 Tab，首次访问后永久 Keep-Alive 常驻后台
  const [visitedTabs, setVisitedTabs] = useState<Record<NavTabKey, boolean>>({
    capture: true,
    library: false,
    settings: false,
  });
  const [selectedPrintIds, setSelectedPrintIds] = useState<string[]>([]);
  const [printFolderId, setPrintFolderId] = useState<string | null>(null);
  const [isScrolled, setIsScrolled] = useState(false);
  const topScrollEdgeRef = useRef<HTMLDivElement | null>(null);
  const libraryTopEdgeRef = useRef<HTMLDivElement | null>(null);
  const [exitToastVisible, setExitToastVisible] = useState(false);
  const hasCapturePages = useHasCapturePages();
  const autoUpdateState = useAutoUpdateState();
  const androidUpdateState = useAndroidUpdateState();
  const androidUpdaterAvailable = useMemo(() => isNativeAndroidUpdaterAvailable(), []);
  const [nativeOverlayResetSeq, setNativeOverlayResetSeq] = useState(0);
  const [isSettingsSubpageOpen, setIsSettingsSubpageOpen] = useState(false);
  const isOverlayOpen = useIsNativeTabBarSuppressed();
  const isTabBarHidden = useIsTabBarHidden();
  const caps = usePlatformCapabilities();
  const isNativeIOS = isNativeIOSPlatform();
  const isNativeHarmonyShell = hasHarmonyNativeShell();
  const hasNativeChrome = hasNativeShellChrome();

  useEffect(() => {
    if (activeTab === 'print') return;
    setVisitedTabs((prev) => (prev[activeTab] ? prev : { ...prev, [activeTab]: true }));
  }, [activeTab]);

  useEffect(() => {
    if (!visitedTabs.settings && isSettingsSubpageOpen) {
      setIsSettingsSubpageOpen(false);
    }
  }, [visitedTabs.settings, isSettingsSubpageOpen]);

  useEffect(() => {
    return startAutoUpdateWatcher();
  }, []);

  // iOS 原生端：首帧无条件复位所有原生浮层与锁计数，根治后台挂起后 WKWebView 重载导致的串页残留；监听原生崩溃复位以重新下发底栏可见态
  useLayoutEffect(() => {
    if (!isNativeIOS) return;
    resetAllOverlays();
    const unsub = subscribeNativeOverlaysReset(() => {
      lastSyncedNativeTabRef.current = null;
      setNativeOverlayResetSeq((n) => n + 1);
    });
    return unsub;
  }, [isNativeIOS]);

  // iOS 原生端：挂载自动本地快照调度器，并检测 Documents/AutoBackup/pending-restore.zip
  useEffect(() => {
    if (!isNativeIOS) return;
    let disposeScheduler: (() => void) | null = null;
    let cancelled = false;
    void import('./services/sync/autoLocalBackup')
      .then(({ initAutoLocalBackupScheduler, checkAndPromptPendingRestore }) => {
        if (cancelled) return;
        disposeScheduler = initAutoLocalBackupScheduler();
        void checkAndPromptPendingRestore({
          confirmRestore: async (info) => {
            const sizeMb = info.sizeBytes ? (info.sizeBytes / (1024 * 1024)).toFixed(1) : '?';
            const message = `${t('dataBackup.importDesc')} (${sizeMb} MB)`;
            const res = await NativeIOSKit.presentAlert({
              title: t('dataBackup.importBtn'),
              message,
              actions: [
                { id: 'cancel', title: t('common.cancel'), style: 'cancel' },
                { id: 'restore', title: t('common.confirm'), style: 'default' },
              ],
            });
            return res.actionId === 'restore';
          },
        }).catch(() => undefined);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
      disposeScheduler?.();
    };
  }, [isNativeIOS, t]);

  // 记录真实 env(safe-area-inset-*) 至 localStorage，作为 Web / PWA 冷启动首帧兜底
  useEffect(() => {
    if (typeof document === 'undefined' || typeof window === 'undefined') return;
    const clearFallbackInsets = () => {
      document.documentElement.style.removeProperty('--ios-safe-top-fallback');
      document.documentElement.style.removeProperty('--ios-safe-bottom-fallback');
    };
    const measureAndPersist = () => {
      try {
        const probe = document.createElement('div');
        probe.style.cssText =
          'position:fixed;top:0;left:0;width:0;height:0;visibility:hidden;pointer-events:none;padding-top:env(safe-area-inset-top,0px);padding-bottom:env(safe-area-inset-bottom,0px);';
        document.body.appendChild(probe);
        const cs = window.getComputedStyle(probe);
        const topVal = Math.round(parseFloat(cs.paddingTop) || 0);
        const bottomVal = Math.round(parseFloat(cs.paddingBottom) || 0);
        probe.remove();
        const orient = window.innerWidth > window.innerHeight ? 'L' : 'P';
        if (topVal > 0 || bottomVal > 0) {
          clearFallbackInsets();
          window.localStorage.setItem(
            'mistake_book_safe_insets',
            JSON.stringify({
              t: Math.min(120, Math.max(0, topVal)),
              b: Math.min(120, Math.max(0, bottomVal)),
              w: window.screen?.width ?? 0,
              h: window.screen?.height ?? 0,
              o: orient,
            }),
          );
        } else if (!isNativeIOS) {
          clearFallbackInsets();
        }
      } catch {
        // 忽略存储受限
      }
    };
    const handleOrientationChange = () => {
      if (!isNativeIOS) {
        clearFallbackInsets();
      }
      measureAndPersist();
    };
    const timer = window.setTimeout(measureAndPersist, 250);
    window.addEventListener('resize', measureAndPersist);
    window.addEventListener('orientationchange', handleOrientationChange);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('resize', measureAndPersist);
      window.removeEventListener('orientationchange', handleOrientationChange);
    };
  }, [isNativeIOS]);

  const viewport = useViewportMode();
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const isWideShell = viewport.mode !== 'portrait-phone';
  const showCollapsibleSidebar =
    isWideShell && viewport.navLayout === 'collapsible-sidebar' && !sidebarCollapsed;
  const isPrintPreview = activeTab === 'print';
  // iOS / HarmonyOS 原生端拍题工作台与错题本已接入原生顶栏，不再叠加网页悬浮标题胶囊；移动端二级子页或底栏隐藏态同样隐藏
  const hideMainChromeEdges = isTabBarHidden || isSettingsSubpageOpen;
  const showFloatingTitle =
    isScrolled &&
    !isTabBarHidden &&
    !isSettingsSubpageOpen &&
    !(activeTab === 'capture' && hasCapturePages) &&
    !(hasNativeChrome && activeTab === 'library');
  const foundNavIndex = navTabs.findIndex((item) => item.key === activeTab);
  const activeTabIndex = foundNavIndex >= 0 ? foundNavIndex : 1;
  const currentTabMeta = navTabs[activeTabIndex];
  const shouldHideNativeTabBar =
    isPrintPreview || isTabBarHidden || isSettingsSubpageOpen || isWideShell;
  const hasCapturePagesRef = useRef(hasCapturePages);
  hasCapturePagesRef.current = hasCapturePages;
  const isPrintPreviewRef = useRef(isPrintPreview);
  isPrintPreviewRef.current = isPrintPreview;
  const isTabBarHiddenRef = useRef(isTabBarHidden);
  isTabBarHiddenRef.current = isTabBarHidden;
  const isSettingsSubpageOpenRef = useRef(isSettingsSubpageOpen);
  isSettingsSubpageOpenRef.current = isSettingsSubpageOpen;

  // 启动与语言切换时同步原生壳（iOS TabBar / TopBar 缓存 / Alert 按钮 / 灵动岛文案 / 到期提醒，及鸿蒙原生导航壳）
  useLayoutEffect(() => {
    syncNativeLocaleConfig(
      buildNativeLocaleConfig(locale, { hasCapturePages: hasCapturePagesRef.current }),
    );
  }, [locale]);

  // 同步全局模态遮罩抑制态，确保任一网页全屏抽屉/弹窗打开时自动收起原生顶栏与悬浮操作栏
  useLayoutEffect(() => {
    if (!hasNativeChrome) return;
    setNativeOverlaysSuppressed(isOverlayOpen);
  }, [hasNativeChrome, isOverlayOpen]);

  const tabScrollRefs = useRef<Record<NavTabKey, HTMLDivElement | null>>({
    capture: null,
    library: null,
    settings: null,
  });
  const tabScrollTopsRef = useRef<Record<NavTabKey, number>>({
    capture: 0,
    library: 0,
    settings: 0,
  });

  const syncTopScrollVisual = useCallback(
    (y: number, hideEdge = false, targetTab?: TabKey) => {
      const resolvedTab = targetTab ?? activeTabRef.current;
      const opacity = hideEdge ? 0 : Math.min(1, Math.max(0, y / 28));
      const hideGlobalForIosLibrary = isNativeIOS && resolvedTab === 'library';
      if (topScrollEdgeRef.current) {
        topScrollEdgeRef.current.style.opacity = hideGlobalForIosLibrary ? '0' : String(opacity);
      }
      if (resolvedTab === 'library' && libraryTopEdgeRef.current) {
        libraryTopEdgeRef.current.style.opacity = String(opacity);
      }
      const nextScrolled = !hideEdge && y > 54;
      setIsScrolled((prev) => (prev === nextScrolled ? prev : nextScrolled));
    },
    [isNativeIOS],
  );

  const handleTabScroll = useCallback(
    (tab: NavTabKey, e: UIEvent<HTMLDivElement>) => {
      const y = e.currentTarget.scrollTop;
      tabScrollTopsRef.current[tab] = y;
      if (tab === 'library' && libraryTopEdgeRef.current) {
        const libOpacity = Math.min(1, Math.max(0, y / 28));
        libraryTopEdgeRef.current.style.opacity = String(libOpacity);
      }
      if (activeTabRef.current === tab && !isPrintPreviewRef.current) {
        syncTopScrollVisual(y, isTabBarHiddenRef.current || isSettingsSubpageOpenRef.current, tab);
      }
    },
    [syncTopScrollVisual],
  );

  const handleSettingsScrollRef = useCallback((el: HTMLDivElement | null) => {
    tabScrollRefs.current.settings = el;
  }, []);

  const handleSettingsOverviewScroll = useCallback(
    (e: UIEvent<HTMLDivElement>) => {
      handleTabScroll('settings', e);
    },
    [handleTabScroll],
  );

  // 非打印页使用各 Tab 独立滚动容器；切 Tab 同步读取对应 scrollTop 驱动顶部渐隐遮罩与动态收敛标题
  useLayoutEffect(() => {
    if (isPrintPreview) {
      window.scrollTo({ top: 0, behavior: 'auto' });
      syncTopScrollVisual(0, true);
      return;
    }

    const y = tabScrollRefs.current[activeTab]?.scrollTop ?? tabScrollTopsRef.current[activeTab] ?? 0;
    tabScrollTopsRef.current[activeTab] = y;
    syncTopScrollVisual(y, isTabBarHidden || isSettingsSubpageOpen, activeTab);
  }, [isPrintPreview, activeTab, isTabBarHidden, isSettingsSubpageOpen, syncTopScrollVisual]);

  // 切换 Tab 时各容器天然保持自身滚动位置，同步更新顶栏状态；再次点击当前 Tab 平滑滚回顶部
  const switchTab = useCallback(
    (nextTab: TabKey, options?: { skipHaptics?: boolean }) => {
      if (nextTab === activeTab) {
        if (!isPrintPreview) {
          const scroller = tabScrollRefs.current[activeTab as NavTabKey];
          if (scroller && scroller.scrollTop > 10) {
            if (!options?.skipHaptics) {
              void haptics.impactLight();
            }
            tabScrollTopsRef.current[activeTab as NavTabKey] = 0;
            scroller.scrollTo({ top: 0, behavior: 'smooth' });
          }
        }
        return;
      }
      if (activeTab !== 'print') {
        const curScroller = tabScrollRefs.current[activeTab];
        if (curScroller) {
          tabScrollTopsRef.current[activeTab] = curScroller.scrollTop;
        }
      }
      if (!options?.skipHaptics) {
        void haptics.selection();
      }
      if (nextTab !== 'print') {
        setVisitedTabs((prev) => (prev[nextTab] ? prev : { ...prev, [nextTab]: true }));
        const nextY =
          tabScrollRefs.current[nextTab]?.scrollTop ?? tabScrollTopsRef.current[nextTab] ?? 0;
        syncTopScrollVisual(
          nextY,
          isTabBarHiddenRef.current || isSettingsSubpageOpenRef.current,
          nextTab,
        );
      } else {
        syncTopScrollVisual(0, true, nextTab);
      }
      const nextNavIdx = NAV_TAB_KEYS.indexOf(nextTab as NavTabKey);
      if (nextNavIdx >= 0) {
        notifyNativeTabSwitched(nextNavIdx);
      }
      setActiveTab(nextTab);
    },
    [activeTab, isPrintPreview, syncTopScrollVisual],
  );

  const switchTabRef = useRef(switchTab);
  switchTabRef.current = switchTab;
  const activeTabRef = useRef(activeTab);
  activeTabRef.current = activeTab;
  const activeTabIndexRef = useRef(activeTabIndex);
  activeTabIndexRef.current = activeTabIndex;
  const shouldHideNativeTabBarRef = useRef(shouldHideNativeTabBar);
  shouldHideNativeTabBarRef.current = shouldHideNativeTabBar;
  const glassStyleRef = useRef(glassStyle);
  glassStyleRef.current = glassStyle;
  // 记录已同步至原生底栏的最近 Tab 索引，防止 JS ↔ Swift 重复往返调用
  const lastSyncedNativeTabRef = useRef<number | null>(null);
  const lastBackPressAtRef = useRef<number>(0);
  const exitToastTimerRef = useRef<number | null>(null);

  // Android / HarmonyOS 原生端：硬件/手势返回键逐层拦截（弹窗/抽屉 -> print 回 library -> 非首页回 capture -> 首页 2 秒双击退出）
  useEffect(() => {
    const isHarmony = isNativeHarmonyPlatform();
    const isAndroid = Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android';
    if (!isHarmony && !isAndroid) {
      return;
    }

    const handleNativeBack = (): boolean => {
      if (dispatchBackPress()) {
        return true;
      }

      const currentTab = activeTabRef.current;
      if (currentTab === 'print') {
        void haptics.impactLight();
        setActiveTab('library');
        return true;
      }

      if (currentTab === 'library' || currentTab === 'settings') {
        switchTabRef.current('capture');
        return true;
      }

      const now = Date.now();
      if (now - lastBackPressAtRef.current <= 2000) {
        lastBackPressAtRef.current = 0;
        setExitToastVisible(false);
        if (isHarmony) {
          return false;
        }
        void CapacitorApp.exitApp();
        return false;
      }

      lastBackPressAtRef.current = now;
      void haptics.impactLight();
      if (isHarmony && harmonyShowToast(t('app.exitToast'), 2000)) {
        return true;
      }
      setExitToastVisible(true);
      if (exitToastTimerRef.current !== null) {
        window.clearTimeout(exitToastTimerRef.current);
      }
      exitToastTimerRef.current = window.setTimeout(() => {
        setExitToastVisible(false);
        exitToastTimerRef.current = null;
      }, 2000);
      return true;
    };

    if (isHarmony) {
      const unregisterHarmonyBack = registerHarmonyBackHandler(handleNativeBack);
      return () => {
        if (exitToastTimerRef.current !== null) {
          window.clearTimeout(exitToastTimerRef.current);
          exitToastTimerRef.current = null;
        }
        unregisterHarmonyBack();
      };
    }

    let disposed = false;
    let removeListener: (() => Promise<void>) | null = null;

    void CapacitorApp.addListener('backButton', handleNativeBack)
      .then((handle) => {
        if (disposed) {
          void handle.remove();
        } else {
          removeListener = () => handle.remove();
        }
      })
      .catch(() => undefined);

    return () => {
      disposed = true;
      if (exitToastTimerRef.current !== null) {
        window.clearTimeout(exitToastTimerRef.current);
        exitToastTimerRef.current = null;
      }
      if (removeListener) {
        void removeListener().catch(() => undefined);
      }
    };
  }, [t]);

  // iOS / HarmonyOS 原生端：监听原生底栏点击事件驱动页面切换（跳过 JS 侧震动，避免与原生侧双重震动）
  useEffect(() => {
    if (!hasNativeChrome) return;

    if (isNativeHarmonyShell) {
      const unsub = subscribeHarmonyEvent('tabSelected', ({ index }) => {
        if (typeof index !== 'number') return;
        const targetKey = NAV_TAB_KEYS[index];
        if (targetKey) {
          lastSyncedNativeTabRef.current = index;
          notifyNativeTabSwitched(index);
          switchTabRef.current(targetKey, { skipHaptics: true });
        }
      });
      return () => {
        lastSyncedNativeTabRef.current = null;
        unsub();
        harmonySetTabBarVisible(false);
      };
    }

    if (!isNativeIOS) return;

    let disposed = false;
    let removeListener: (() => Promise<void>) | null = null;

    void NativeIOSKit.addListener('tabSelected', ({ index }) => {
      if (typeof index !== 'number') return;
      const targetKey = NAV_TAB_KEYS[index];
      if (targetKey) {
        lastSyncedNativeTabRef.current = index;
        notifyNativeTabSwitched(index);
        switchTabRef.current(targetKey, { skipHaptics: true });
      }
    })
      .then((handle) => {
        if (disposed) {
          void handle.remove();
        } else {
          removeListener = () => handle.remove();
        }
      })
      .catch(() => undefined);

    return () => {
      disposed = true;
      lastSyncedNativeTabRef.current = null;
      if (removeListener) {
        void removeListener().catch(() => undefined);
      }
      void NativeIOSKit.hideTabBar().catch(() => undefined);
    };
  }, [hasNativeChrome, isNativeIOS, isNativeHarmonyShell]);

  // iOS / HarmonyOS 原生端：在显隐状态变化、切回主 Tab 根页或原生重载复位后显式对账底栏显隐，确保主 Tab 根页底栏 100% 可见
  useLayoutEffect(() => {
    if (!hasNativeChrome) return;

    if (isNativeHarmonyShell) {
      if (shouldHideNativeTabBar) {
        lastSyncedNativeTabRef.current = null;
        harmonySetTabBarVisible(false);
      } else {
        const idx = activeTabIndexRef.current;
        lastSyncedNativeTabRef.current = idx;
        harmonySetActiveTab(idx);
        harmonySetTabBarVisible(true);
      }
      return;
    }

    if (!isNativeIOS) return;

    if (shouldHideNativeTabBar || isSettingsSubpageOpen) {
      lastSyncedNativeTabRef.current = null;
      void NativeIOSKit.hideTabBar().catch(() => undefined);
    } else if (activeTab === 'capture' || activeTab === 'library' || activeTab === 'settings') {
      const idx = activeTabIndex;
      lastSyncedNativeTabRef.current = idx;
      void NativeIOSKit.showTabBar({
        activeIndex: idx,
        glassStyle: glassStyleRef.current,
      }).catch(() => undefined);
    }
  }, [
    hasNativeChrome,
    isNativeIOS,
    isNativeHarmonyShell,
    shouldHideNativeTabBar,
    isSettingsSubpageOpen,
    activeTab,
    activeTabIndex,
    nativeOverlayResetSeq,
  ]);

  useLayoutEffect(() => {
    if (!hasNativeChrome || shouldHideNativeTabBar || isSettingsSubpageOpen) return;
    if (lastSyncedNativeTabRef.current === activeTabIndex) return;
    lastSyncedNativeTabRef.current = activeTabIndex;
    if (isNativeHarmonyShell) {
      harmonySetActiveTab(activeTabIndex);
      return;
    }
    if (isNativeIOS) {
      void NativeIOSKit.setActiveTab({ index: activeTabIndex }).catch(() => undefined);
    }
  }, [
    hasNativeChrome,
    isNativeIOS,
    isNativeHarmonyShell,
    shouldHideNativeTabBar,
    isSettingsSubpageOpen,
    activeTabIndex,
  ]);

  useEffect(() => {
    if (!hasNativeChrome) return;

    let tabBarHiddenForPrint = false;

    const handleBeforePrint = () => {
      tabBarHiddenForPrint = true;
      if (isNativeHarmonyShell) {
        harmonyHideTopBar({ animated: false });
        harmonySetActionBar({ visible: false });
        harmonySetTabBarVisible(false);
        return;
      }
      if (isNativeIOS) {
        void NativeIOSKit.hideTopBar({ animated: false }).catch(() => undefined);
        void NativeIOSKit.hideFloatingActionBar({ animated: false }).catch(() => undefined);
        void NativeIOSKit.hideTabBar().catch(() => undefined);
      }
    };
    const restoreTabBarAfterPrint = () => {
      if (!tabBarHiddenForPrint) return;
      tabBarHiddenForPrint = false;
      if (!shouldHideNativeTabBarRef.current && !isSettingsSubpageOpenRef.current) {
        const idx = activeTabIndexRef.current;
        lastSyncedNativeTabRef.current = idx;
        if (isNativeHarmonyShell) {
          harmonySetActiveTab(idx);
          harmonySetTabBarVisible(true);
          return;
        }
        if (isNativeIOS) {
          void NativeIOSKit.showTabBar({
            activeIndex: idx,
            glassStyle: glassStyleRef.current,
          }).catch(() => undefined);
        }
      }
    };
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        restoreTabBarAfterPrint();
      }
    };

    window.addEventListener('beforeprint', handleBeforePrint);
    // 与原生顶栏保持一致的 afterprint + focus + visibilitychange 三重恢复兜底，防止 WebView 漏发 afterprint 锁死底栏
    window.addEventListener('afterprint', restoreTabBarAfterPrint);
    window.addEventListener('focus', restoreTabBarAfterPrint);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      window.removeEventListener('beforeprint', handleBeforePrint);
      window.removeEventListener('afterprint', restoreTabBarAfterPrint);
      window.removeEventListener('focus', restoreTabBarAfterPrint);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [hasNativeChrome, isNativeIOS, isNativeHarmonyShell]);

  // iOS 原生端：挂载应用启动与回到前台时的端内续签静默准备监听（单一 appStateChange 触发源，绝不自动强杀覆盖安装）
  useEffect(() => {
    if (!caps.supportsIosSelfSigning) return;

    const triggerAutoPrepare = () => {
      void import('./services/update/selfSigningService')
        .then(({ maybeRunAutoPrepareOnForeground }) => maybeRunAutoPrepareOnForeground())
        .catch(() => undefined);
    };

    triggerAutoPrepare();

    let disposed = false;
    let removeStateListener: (() => Promise<void>) | null = null;
    void CapacitorApp.addListener('appStateChange', ({ isActive }) => {
      if (isActive) {
        triggerAutoPrepare();
      }
    })
      .then((handle) => {
        if (disposed) {
          void handle.remove();
        } else {
          removeStateListener = () => handle.remove();
        }
      })
      .catch(() => undefined);

    return () => {
      disposed = true;
      if (removeStateListener) {
        void removeStateListener().catch(() => undefined);
      }
    };
  }, [caps.supportsIosSelfSigning]);

  // iOS 原生端：监听灵动岛 / 锁屏实时活动 / 降级通知点击触发的 mistakebook://capture 深链，冷/热启动直达拍题核对页
  useEffect(() => {
    if (!isNativeIOS) return;

    const handleCaptureUrl = (rawUrl?: string | null) => {
      if (!rawUrl) return;
      if (!/^mistakebook:\/\/capture(?:[/?#]|$)/i.test(rawUrl.trim())) {
        return;
      }
      switchTabRef.current('capture', { skipHaptics: true });
    };

    const unsubscribeNative = subscribeCaptureDeepLink((event) => {
      handleCaptureUrl(event?.url || 'mistakebook://capture');
    });

    let disposed = false;
    let removeUrlListener: (() => Promise<void>) | null = null;

    void CapacitorApp.getLaunchUrl()
      .then((launch) => {
        if (!disposed) {
          handleCaptureUrl(launch?.url);
        }
      })
      .catch(() => undefined);

    void CapacitorApp.addListener('appUrlOpen', ({ url }) => {
      handleCaptureUrl(url);
    })
      .then((handle) => {
        if (disposed) {
          void handle.remove();
        } else {
          removeUrlListener = () => handle.remove();
        }
      })
      .catch(() => undefined);

    return () => {
      disposed = true;
      unsubscribeNative();
      if (removeUrlListener) {
        void removeUrlListener().catch(() => undefined);
      }
    };
  }, [isNativeIOS]);

  // HarmonyOS NEXT 原生端：接收系统分享图片并直进拍题队列
  useEffect(() => {
    if (!isNativeHarmonyPlatform()) return;

    let cancelled = false;
    let draining = false;

    const drainSharedImages = async () => {
      if (draining || cancelled) return;
      draining = true;
      try {
        const res = harmonyConsumePendingSharedImages();
        if (!res.ok || res.images.length === 0) return;
        const files: File[] = [];
        for (const item of res.images) {
          if (!item?.filePath) continue;
          const src = harmonyConvertCacheFileSrc(item.filePath);
          if (!src) continue;
          try {
            const resp = await fetch(src);
            if (!resp.ok) continue;
            const blob = await resp.blob();
            if (blob.size <= 0) continue;
            files.push(
              new File([blob], item.fileName || 'shared-image.jpg', {
                type: item.mimeType || blob.type || 'image/jpeg',
              }),
            );
          } catch {
            // 忽略单张失效缓存图片
          }
        }
        if (!cancelled && files.length > 0) {
          switchTabRef.current('capture', { skipHaptics: true });
          enqueueCaptureFiles(files);
        }
      } finally {
        draining = false;
      }
    };

    void drainSharedImages();
    const unsubscribe = subscribeHarmonyEvent('sharedImagesReceived', () => {
      void drainSharedImages();
    });

    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, []);

  const handleOpenSettings = useCallback(() => {
    switchTab('settings');
  }, [switchTab]);

  const handleSaved = (ids: string[]) => {
    if (ids.length > 0) {
      setSelectedPrintIds((prev) => Array.from(new Set([...prev, ...ids])));
    }
    const curTab = activeTabRef.current;
    if (curTab !== 'print') {
      const curScroller = tabScrollRefs.current[curTab];
      if (curScroller) {
        tabScrollTopsRef.current[curTab] = curScroller.scrollTop;
      }
    }
    tabScrollTopsRef.current.library = 0;
    tabScrollRefs.current.library?.scrollTo({ top: 0, behavior: 'auto' });
    setVisitedTabs((prev) => (prev.library ? prev : { ...prev, library: true }));
    notifyNativeTabSwitched(1);
    setActiveTab('library');
  };

  const handleToggleSelect = useCallback((id: string) => {
    void haptics.selection();
    setSelectedPrintIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
    );
  }, []);

  const handleGoPrint = (ids: string[], folderId?: string | null) => {
    void haptics.impactMedium();
    const curTab = activeTabRef.current;
    if (curTab !== 'print') {
      const curScroller = tabScrollRefs.current[curTab];
      if (curScroller) {
        tabScrollTopsRef.current[curTab] = curScroller.scrollTop;
      }
    }
    setSelectedPrintIds(ids);
    setPrintFolderId(folderId ?? null);
    setActiveTab('print');
  };

  const handleBackFromPrint = () => {
    void haptics.impactLight();
    notifyNativeTabSwitched(1);
    setActiveTab('library');
  };

  const tabInnerPaddingClass = isWideShell
    ? 'min-h-full'
    : isAndroidM3
      ? 'm3-main-content min-h-full'
      : isHarmonyDesign
        ? 'hm-main-content min-h-full pb-[calc(6rem+var(--safe-bottom))]'
        : 'min-h-full pb-[calc(6.25rem+var(--safe-bottom))]';

  return (
    <div
      className={`app-shell lg-canvas flex w-full flex-col ${
        isPrintPreview
          ? 'min-h-[100dvh] max-w-none print-mode-shell'
          : isWideShell
            ? 'h-[100dvh] max-w-none overflow-hidden'
            : isAndroidM3
              ? 'm3-app-shell h-[100dvh] overflow-hidden'
              : isHarmonyDesign
                ? 'hm-app-shell h-[100dvh] overflow-hidden'
                : 'mx-auto h-[100dvh] max-w-md overflow-hidden'
      }`}
    >
      {/* 独立固定环境背景层（替代 background-attachment: fixed，消除 iOS 滚动重绘掉帧） */}
      {!isPrintPreview && <div aria-hidden="true" className="lg-ambient-bg no-print" />}

      {/* 非打印页：iOS / Web 保留 ScrollEdgeEffectStyle.soft 与悬浮标题胶囊；HarmonyOS 原生壳免叠软边缘；Android 使用标准 M3 Top App Bar */}
      {!isPrintPreview && !isAndroidM3 && (
        <>
          {!isHarmonyDesign && (
            <>
              <TopScrollEdge
                ref={topScrollEdgeRef}
                data-hidden={
                  hideMainChromeEdges || (isNativeIOS && activeTab === 'library')
                    ? 'true'
                    : undefined
                }
                style={{
                  opacity: 0,
                  visibility:
                    hideMainChromeEdges || (isNativeIOS && activeTab === 'library')
                      ? 'hidden'
                      : undefined,
                }}
                className={`${isNativeIOS ? 'ios-scroll-edge-top' : 'lg-fade-top'} no-print`}
              />
              {!hideMainChromeEdges && (
                <div
                  aria-hidden="true"
                  className={`${isNativeIOS ? 'ios-scroll-edge-bottom' : 'lg-fade-bottom'} no-print`}
                />
              )}
            </>
          )}

          {/* 顶部悬浮动态收敛导航栏：下滑过 54px 后中央浮现紧凑标题胶囊（拍题工作台、原生错题本顶栏与二级子页自动避让） */}
          <header
            className="no-print pointer-events-none fixed left-1/2 top-0 z-[26] flex w-full max-w-md -translate-x-1/2 items-center justify-center px-4"
            style={{ paddingTop: 'calc(var(--safe-top) + 10px)' }}
          >
            {/* 强化顶部安全区保护性模糊与渐变衬底，防止紧凑胶囊「设置」与卡片分组标题重叠 */}
            <div
              aria-hidden="true"
              className={`pointer-events-none absolute inset-x-0 top-0 -z-10 h-[calc(var(--safe-top)+62px)] transition-opacity duration-200 ${
                showFloatingTitle ? 'opacity-100' : 'opacity-0'
              }`}
              style={{
                background:
                  'linear-gradient(to bottom, rgba(var(--lg-scroll-edge-rgb), 0.96) 0%, rgba(var(--lg-scroll-edge-rgb), 0.88) 58%, rgba(var(--lg-scroll-edge-rgb), 0) 100%)',
                backdropFilter: showFloatingTitle ? 'blur(12px) saturate(160%)' : 'none',
                WebkitBackdropFilter: showFloatingTitle ? 'blur(12px) saturate(160%)' : 'none',
                maskImage: 'linear-gradient(to bottom, #000 0%, #000 68%, transparent 100%)',
                WebkitMaskImage: 'linear-gradient(to bottom, #000 0%, #000 68%, transparent 100%)',
              }}
            />
            <button
              type="button"
              onClick={() => {
                void haptics.impactLight();
                if (!isPrintPreview) {
                  tabScrollRefs.current[activeTab as NavTabKey]?.scrollTo({
                    top: 0,
                    behavior: 'smooth',
                  });
                }
              }}
              aria-hidden={!showFloatingTitle}
              tabIndex={showFloatingTitle ? 0 : -1}
              className={`lg-capsule min-h-[34px] px-4 py-1.5 transition-all duration-300 ${
                showFloatingTitle
                  ? 'pointer-events-auto translate-y-0 scale-100 opacity-100'
                  : 'pointer-events-none -translate-y-2 scale-90 opacity-0'
              }`}
              style={{
                transitionTimingFunction: 'var(--lg-spring)',
              }}
            >
              <span className="lg-nav-title block whitespace-nowrap">
                {currentTabMeta.pageTitle}
              </span>
            </button>
          </header>
        </>
      )}

      {/* Android M3 顶栏：空态拍题页与设置首页统一使用 M3 64dp Top App Bar（滚动时平滑切至 surfaceContainer；二级子页由 SubpageShell 接管） */}
      {!isPrintPreview &&
        !isTabBarHidden &&
        !isSettingsSubpageOpen &&
        isAndroidM3 &&
        activeTab !== 'library' &&
        !(activeTab === 'capture' && hasCapturePages) && (
          <header
            className="no-print m3-top-app-bar"
            data-scrolled={isScrolled ? 'true' : 'false'}
          >
            <div className="m3-top-app-bar-row">
              <h1 className="m3-top-app-bar-title">{currentTabMeta.pageTitle}</h1>
            </div>
          </header>
        )}

      {/* 主内容区域：非打印态使用独立合成层 + 各 Tab 独立滚动容器 Keep-Alive；打印态保持自然文档流 */}
      <main
        className={
          isPrintPreview
            ? isWideShell
              ? showCollapsibleSidebar
                ? 'min-w-0 flex-1 workbench-main-with-sidebar'
                : 'min-w-0 flex-1 workbench-main-with-rail'
              : 'min-w-0 flex-1'
            : isWideShell
              ? showCollapsibleSidebar
                ? 'relative min-h-0 min-w-0 flex-1 overflow-hidden workbench-main-with-sidebar'
                : 'relative min-h-0 min-w-0 flex-1 overflow-hidden workbench-main-with-rail'
              : 'relative min-h-0 min-w-0 flex-1 overflow-hidden'
        }
      >
        {/* 非打印态 3 主 Tab Keep-Alive 层容器：打印预览时整体离流 hidden no-print，确保 printAdapter 与 window.print 文档高度精确匹配 PrintPage */}
        <div className={isPrintPreview ? 'hidden no-print' : 'relative h-full w-full'}>
          {visitedTabs.capture && (
            <TabActiveProvider active={activeTab === 'capture'}>
              <div
                ref={(el) => syncInertAttr(el, activeTab !== 'capture')}
                style={getTabLayerStyle(activeTab === 'capture')}
                aria-hidden={activeTab === 'capture' ? undefined : true}
              >
                <div
                  ref={(el) => {
                    tabScrollRefs.current.capture = el;
                  }}
                  onScroll={(e) => handleTabScroll('capture', e)}
                  className="h-full w-full overflow-y-auto overflow-x-hidden overscroll-y-contain bg-[var(--lg-page-bg)]"
                >
                  <div className={tabInnerPaddingClass}>
                    {!isAndroidM3 && !hasCapturePages && (
                      <div
                        className="no-print px-5 pb-3 transition-[opacity,transform] duration-200"
                        style={{
                          paddingTop: 'calc(var(--safe-top) + 20px)',
                          opacity: activeTab === 'capture' && isScrolled ? 0.18 : 1,
                          transform:
                            activeTab === 'capture' && isScrolled
                              ? 'translateY(-4px) scale(0.985)'
                              : 'translateY(0) scale(1)',
                          transformOrigin: 'left center',
                        }}
                      >
                        <h1 className="lg-large-title">{t('app.tab.capture')}</h1>
                      </div>
                    )}
                    <TabErrorBoundary title={t('errorBoundary.title')} retryLabel={t('common.retry')}>
                      <Suspense fallback={null}>
                        <CapturePage
                          isScrolled={activeTab === 'capture' ? isScrolled : false}
                          viewport={viewport}
                          onSaved={handleSaved}
                          onOpenSettings={handleOpenSettings}
                        />
                      </Suspense>
                    </TabErrorBoundary>
                  </div>
                </div>
              </div>
            </TabActiveProvider>
          )}
          {visitedTabs.library && (
            <TabActiveProvider active={activeTab === 'library'}>
              <div
                ref={(el) => syncInertAttr(el, activeTab !== 'library')}
                style={getTabLayerStyle(activeTab === 'library')}
                aria-hidden={activeTab === 'library' ? undefined : true}
              >
                {isNativeIOS && !isHarmonyDesign && (
                  <TopScrollEdge
                    ref={libraryTopEdgeRef}
                    position="absolute"
                    zIndexClass="z-[25]"
                    style={{ opacity: 0 }}
                    className="no-print"
                  />
                )}
                <div
                  ref={(el) => {
                    tabScrollRefs.current.library = el;
                  }}
                  onScroll={(e) => handleTabScroll('library', e)}
                  className="h-full w-full overflow-y-auto overflow-x-hidden overscroll-y-contain bg-[var(--lg-page-bg)]"
                >
                  <div className={tabInnerPaddingClass}>
                    <LibraryPage
                      selectedIds={selectedPrintIds}
                      isScrolled={activeTab === 'library' ? isScrolled : false}
                      viewport={viewport}
                      onToggleSelect={handleToggleSelect}
                      onSetSelectedIds={setSelectedPrintIds}
                      onGoPrint={handleGoPrint}
                    />
                  </div>
                </div>
              </div>
            </TabActiveProvider>
          )}
          {visitedTabs.settings && (
            <TabActiveProvider active={activeTab === 'settings'}>
              <div
                ref={(el) => syncInertAttr(el, activeTab !== 'settings')}
                style={getTabLayerStyle(activeTab === 'settings')}
                aria-hidden={activeTab === 'settings' ? undefined : true}
              >
                <TabErrorBoundary title={t('errorBoundary.title')} retryLabel={t('common.retry')}>
                  <Suspense fallback={null}>
                    <SettingsPage
                      viewport={viewport}
                      showLargeTitle={!isAndroidM3}
                      isScrolled={activeTab === 'settings' ? isScrolled : false}
                      scrollContainerRef={handleSettingsScrollRef}
                      onOverviewScroll={handleSettingsOverviewScroll}
                      onSubpageOpenChange={setIsSettingsSubpageOpen}
                    />
                  </Suspense>
                </TabErrorBoundary>
              </div>
            </TabActiveProvider>
          )}
        </div>
        {activeTab === 'print' && (
          <TabErrorBoundary title={t('errorBoundary.title')} retryLabel={t('common.retry')}>
            <Suspense fallback={null}>
              <PrintPage
                questionIds={selectedPrintIds}
                initialFolderId={printFolderId}
                viewport={viewport}
                onBack={handleBackFromPrint}
              />
            </Suspense>
          </TabErrorBoundary>
        )}
      </main>

      {/* compact-wide / expanded-dual 统一左侧竖向 Side Rail 或可折叠 Sidebar（释放底部空间并避让不对称安全区；打印预览自动隐藏） */}
      {!isPrintPreview && isWideShell && (
        <nav
          aria-label={t('app.nav.ariaLabel')}
          className={`no-print workbench-side-rail ${
            showCollapsibleSidebar ? 'is-expanded-sidebar' : ''
          }`}
        >
          {viewport.navLayout === 'collapsible-sidebar' && (
            <button
              type="button"
              onClick={() => setSidebarCollapsed((v) => !v)}
              aria-label={showCollapsibleSidebar ? 'Collapse sidebar' : 'Expand sidebar'}
              className={`mb-2 flex h-9 items-center justify-center rounded-xl text-[var(--lg-text-secondary)] transition hover:bg-[var(--lg-surface-secondary)] ${
                showCollapsibleSidebar ? 'self-end px-2' : 'w-9'
              }`}
            >
              {showCollapsibleSidebar ? (
                <PanelLeftClose className="h-4 w-4" />
              ) : (
                <PanelLeftOpen className="h-4 w-4" />
              )}
            </button>
          )}
          {navTabs.map(({ key, label, icon: Icon }) => {
            const isActive = activeTab === key;
            const showDot = key === 'settings' && autoUpdateState.hasDot;
            return (
              <button
                key={key}
                type="button"
                onClick={() => switchTab(key)}
                aria-current={isActive ? 'page' : undefined}
                title={label}
                className={`relative flex items-center rounded-xl transition-all active:scale-95 ${
                  showCollapsibleSidebar
                    ? 'h-10 w-full gap-3 px-3 text-left text-[14px] font-medium'
                    : 'h-11 w-11 flex-col justify-center gap-0.5 text-[10px]'
                } ${
                  isActive
                    ? 'bg-[var(--lg-accent-soft)] text-[var(--lg-accent)]'
                    : 'text-[var(--lg-text-secondary)] hover:bg-[var(--lg-surface-secondary)]'
                }`}
              >
                <span className="relative inline-flex">
                  <Icon className="h-5 w-5 shrink-0" strokeWidth={isActive ? 2.2 : 1.8} />
                  {showDot && (
                    <span
                      aria-hidden="true"
                      className="absolute -right-0.5 -top-0.5 h-2 w-2 rounded-full bg-[var(--lg-red)] ring-2 ring-[var(--lg-surface)]"
                    />
                  )}
                </span>
                {showCollapsibleSidebar && <span className="truncate">{label}</span>}
              </button>
            );
          })}
        </nav>
      )}

      {/* Android Material 3 导航：仅 portrait-phone 使用底部 Navigation Bar */}
      {!isPrintPreview && !isTabBarHidden && !isWideShell && isAndroidM3 && (
        <>
          <nav
            aria-label={t('app.nav.ariaLabel')}
            className="no-print m3-nav-bar"
          >
            <div className="m3-nav-bar-inner">
              {navTabs.map(({ key, label }) => {
                const isActive = activeTab === key;
                const showDot = key === 'settings' && autoUpdateState.hasDot;
                return (
                  <button
                    key={key}
                    type="button"
                    onClick={() => switchTab(key)}
                    aria-current={isActive ? 'page' : undefined}
                    data-active={isActive ? 'true' : 'false'}
                    className="m3-nav-item"
                  >
                    <span className="m3-nav-pill relative" aria-hidden="true">
                      <M3NavIcon tab={key} active={isActive} />
                      {showDot && (
                        <span className="absolute right-1.5 top-1 h-2 w-2 rounded-full bg-[var(--lg-red)]" />
                      )}
                    </span>
                    <span className="m3-nav-label">{label}</span>
                  </button>
                );
              })}
            </div>
          </nav>

          <nav
            aria-label={t('app.nav.ariaLabel')}
            className="no-print m3-nav-rail"
          >
            {navTabs.map(({ key, label }) => {
              const isActive = activeTab === key;
              const showDot = key === 'settings' && autoUpdateState.hasDot;
              return (
                <button
                  key={key}
                  type="button"
                  onClick={() => switchTab(key)}
                  aria-current={isActive ? 'page' : undefined}
                  data-active={isActive ? 'true' : 'false'}
                  className="m3-nav-item"
                >
                  <span className="m3-nav-pill relative" aria-hidden="true">
                    <M3NavIcon tab={key} active={isActive} />
                    {showDot && (
                      <span className="absolute right-1.5 top-1 h-2 w-2 rounded-full bg-[var(--lg-red)]" />
                    )}
                  </span>
                  <span className="m3-nav-label">{label}</span>
                </button>
              );
            })}
          </nav>
        </>
      )}

      {/* HarmonyOS 浏览器预览底栏 */}
      {!isPrintPreview && !isTabBarHidden && !isWideShell && !hasNativeChrome && isHarmonyDesign && (
        <nav
          aria-label={t('app.nav.ariaLabel')}
          className="no-print hm-nav-bar"
        >
          <div className="hm-nav-bar-inner">
            {navTabs.map(({ key, label }) => {
              const isActive = activeTab === key;
              const showDot = key === 'settings' && autoUpdateState.hasDot;
              return (
                <button
                  key={key}
                  type="button"
                  onClick={() => switchTab(key)}
                  aria-current={isActive ? 'page' : undefined}
                  data-active={isActive ? 'true' : 'false'}
                  className="hm-nav-item"
                >
                  <span className="hm-nav-icon relative" aria-hidden="true">
                    <M3NavIcon tab={key} active={isActive} />
                    {showDot && (
                      <span className="absolute -right-0.5 -top-0.5 h-2 w-2 rounded-full bg-[var(--lg-red)]" />
                    )}
                  </span>
                  <span className="hm-nav-label">{label}</span>
                </button>
              );
            })}
          </div>
        </nav>
      )}

      {/* 悬浮液态玻璃胶囊底栏：仅 portrait-phone 使用 */}
      {!isPrintPreview && !isTabBarHidden && !isWideShell && !hasNativeChrome && !isAndroidM3 && !isHarmonyDesign && (
        <nav
          aria-label={t('app.nav.ariaLabel')}
          className="no-print fixed left-1/2 z-30 w-[calc(100%-24px)] max-w-[424px] -translate-x-1/2"
          style={{ bottom: 'calc(12px + var(--safe-bottom))' }}
        >
          <div className="app-tab-bar lg-capsule relative p-[5px]">
            {/* 液态滑动玻璃透镜滑块（3-Tab 等分宽度与偏移） */}
            <span
              aria-hidden="true"
              className="lg-tab-lens"
              style={{
                width: 'calc((100% - 10px) / 3)',
                transform: `translateX(${activeTabIndex * 100}%)`,
              }}
            />

            <div className="relative z-10 grid h-[52px] grid-cols-3">
              {navTabs.map(({ key, label, icon: Icon }) => {
                const isActive = activeTab === key;
                const showDot = key === 'settings' && autoUpdateState.hasDot;
                return (
                  <button
                    key={key}
                    type="button"
                    onClick={() => switchTab(key)}
                    aria-current={isActive ? 'page' : undefined}
                    className={`relative flex flex-col items-center justify-center gap-0.5 rounded-full transition-transform duration-200 active:scale-[0.92] ${
                      isActive
                        ? 'text-[var(--lg-lens-text)]'
                        : 'text-[var(--lg-text-secondary)]'
                    }`}
                    style={{ transitionTimingFunction: 'var(--lg-spring)' }}
                  >
                    <span className="relative inline-flex">
                      <Icon
                        className="h-[22px] w-[22px] transition-transform duration-200"
                        strokeWidth={isActive ? 2.2 : 1.8}
                      />
                      {showDot && (
                        <span
                          aria-hidden="true"
                          className="absolute -right-1 -top-0.5 h-2 w-2 rounded-full bg-[var(--lg-red)]"
                        />
                      )}
                    </span>
                    <span className="text-[11px] font-medium leading-none tracking-[0.01em]">
                      {label}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        </nav>
      )}

      {/* 静默更新通知条：仅在发现有效新版且未被忽略时于顶部安全区内轻量展示 */}
      {!isPrintPreview && autoUpdateState.availableRelease && !autoUpdateState.bannerDismissed && (
        <div
          role="status"
          aria-live="polite"
          className="no-print fixed left-1/2 z-40 w-[calc(100%-24px)] max-w-md -translate-x-1/2"
          style={{ top: 'calc(var(--safe-top) + 10px)' }}
        >
          <div className="lg-card flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 shadow-lg">
            <div className="flex min-w-0 items-center gap-1.5 text-[13px] font-medium text-[var(--lg-text)]">
              <span className="truncate">
                {t('autoUpdate.banner.newVersion', {
                  version: autoUpdateState.availableRelease.tag,
                })}
              </span>
              {autoUpdateState.availableRelease.isPrerelease && (
                <span className="shrink-0 rounded-full bg-[var(--lg-orange-soft)] px-2 py-0.5 text-[10px] font-semibold text-[var(--lg-orange)]">
                  {t('autoUpdate.banner.snapshotBadge')}
                </span>
              )}
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              {androidUpdaterAvailable ? (
                androidUpdateState.phase === 'downloading' ||
                androidUpdateState.phase === 'verifying' ? (
                  <>
                    <span className="text-[12px] font-medium text-[var(--lg-text-secondary)]">
                      {androidUpdateState.phase === 'verifying'
                        ? t('androidUpdate.verifying')
                        : `${androidUpdateState.percent}%`}
                    </span>
                    <button
                      type="button"
                      onClick={() => void cancelAndroidUpdate()}
                      className="lg-pill-btn min-h-[30px] px-2.5 text-[12px] font-medium text-[var(--lg-text-secondary)]"
                    >
                      {t('androidUpdate.cancel')}
                    </button>
                  </>
                ) : androidUpdateState.phase === 'permission_required' ? (
                  <button
                    type="button"
                    onClick={() => void requestUnknownSourcesAndInstall()}
                    className="lg-primary-pill min-h-[30px] px-3 text-[12px] font-semibold"
                  >
                    {t('androidUpdate.authorizeAndInstall')}
                  </button>
                ) : androidUpdateState.phase === 'error' ||
                  androidUpdateState.phase === 'cancelled' ? (
                  <>
                    <button
                      type="button"
                      onClick={() => void retryAndroidUpdate()}
                      className="lg-primary-pill min-h-[30px] px-3 text-[12px] font-semibold"
                    >
                      {t('androidUpdate.retry')}
                    </button>
                    <button
                      type="button"
                      onClick={() => dismissUpdateBanner()}
                      className="lg-pill-btn min-h-[30px] px-2.5 text-[12px] font-medium text-[var(--lg-text-secondary)]"
                    >
                      {t('common.cancel')}
                    </button>
                  </>
                ) : (
                  <>
                    <button
                      type="button"
                      onClick={() => {
                        const rel = autoUpdateState.availableRelease;
                        if (rel) {
                          void startAndroidInAppUpdate(rel);
                        }
                      }}
                      className="lg-primary-pill min-h-[30px] px-3 text-[12px] font-semibold"
                    >
                      {t('androidUpdate.updateNow')}
                    </button>
                    <button
                      type="button"
                      onClick={() => void ignoreAvailableUpdate()}
                      className="lg-pill-btn min-h-[30px] px-2.5 text-[12px] font-medium text-[var(--lg-text-secondary)]"
                    >
                      {t('autoUpdate.banner.ignoreVersion')}
                    </button>
                  </>
                )
              ) : (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      dismissUpdateBanner();
                      switchTab('settings');
                      window.setTimeout(() => {
                        window.dispatchEvent(new CustomEvent('mistake-book:open-update-target'));
                      }, 40);
                    }}
                    className="lg-primary-pill min-h-[30px] px-3 text-[12px] font-semibold"
                  >
                    {t('autoUpdate.banner.goUpdate')}
                  </button>
                  <button
                    type="button"
                    onClick={() => void ignoreAvailableUpdate()}
                    className="lg-pill-btn min-h-[30px] px-2.5 text-[12px] font-medium text-[var(--lg-text-secondary)]"
                  >
                    {t('autoUpdate.banner.ignoreVersion')}
                  </button>
                </>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Android / HarmonyOS 首页再按一次退出轻量提示 */}
      {exitToastVisible && (
        <div
          role="status"
          aria-live="polite"
          className="no-print pointer-events-none fixed left-1/2 z-50 -translate-x-1/2"
          style={{
            bottom: isAndroidM3
              ? 'calc(92px + var(--safe-bottom))'
              : 'calc(84px + var(--safe-bottom))',
          }}
        >
          {isAndroidM3 ? (
            <div className="m3-snackbar whitespace-nowrap">{t('app.exitToast')}</div>
          ) : (
            <div className="lg-capsule px-4 py-2.5 text-[14px] font-medium text-[var(--lg-text)]">
              {t('app.exitToast')}
            </div>
          )}
        </div>
      )}

      {/* iOS 自签名全局 2FA 弹窗与 DeepLink 配对确认浮层 */}
      {caps.supportsIosSelfSigning && (
        <TabErrorBoundary title={t('errorBoundary.title')} retryLabel={t('common.retry')} compact>
          <Suspense fallback={null}>
            <SelfSigningGlobalOverlays />
          </Suspense>
        </TabErrorBoundary>
      )}
    </div>
  );
}
