import { useEffect, useId, useLayoutEffect, useRef } from 'react';
import {
  isNativeIOSPlatform,
  NativeIOSKit,
  type AppleAccountResult,
  type AppleSignInOptions,
  type BackgroundKeepAliveOptions,
  type BackgroundKeepAliveResult,
  type CaptureDeepLinkEvent,
  type CaptureLiveActivityMode,
  type CaptureLiveActivityStatus,
  type CheckPendingRestoreResult,
  type ConsumePendingRestoreResult,
  type DeleteCachedThirdPartyIpaOptions,
  type DiscardStagedIpaOptions,
  type EndCaptureLiveActivityOptions,
  type EndCaptureLiveActivityResult,
  type HideFloatingActionBarOptions,
  type HideTopBarOptions,
  type ImportPairingFileOptions,
  type ImportPairingFileResult,
  type InstallLocalIpaOptions,
  type InstallLocalIpaResult,
  type InstallPreparedPackageOptions,
  type LocalIpaInspectionInfo,
  type LoopbackCheckOptions,
  type LoopbackCheckResult,
  type NativeAlertAction,
  type NativeExpiryReminderLocaleStrings,
  type NativeFloatingBarAction,
  type NativeLiveActivityLocaleStrings,
  type NativeLocaleConfigOptions,
  type NativeTopBarItem,
  type NativeTopBarMenuOption,
  type NativeOcrLineResult,
  type NativeOcrTokenResult,
  type NativeVerticalBarEdge,
  type OverlaysResetEvent,
  type PickLocalIpaResult,
  type PreparedPackageInfo,
  type PrepareRenewalOrUpdateOptions,
  type PresentAlertOptions,
  type ReadAutoBackupMetaResult,
  type ReadPendingRestoreResult,
  type RecognizeTextLayoutOptions,
  type RecognizeTextLayoutResult,
  type RenewCachedThirdPartyAppOptions,
  type ResetAllOverlaysOptions,
  type ScheduleExpiryReminderOptions,
  type ScheduleExpiryReminderResult,
  type SecureSecretKeyOptions,
  type SecureSecretResult,
  type SelfPreparedLocalOutcome,
  type SelfSigningPairingImportedEvent,
  type SelfSigningProgressEvent,
  type SelfSigningTrustedNumber,
  type SelfSigningTwoFactorEvent,
  type SetSecureSecretOptions,
  type SetTopBarOptions,
  type ShowFloatingActionBarOptions,
  type SigningStatusResult,
  type StartCaptureLiveActivityOptions,
  type StartCaptureLiveActivityResult,
  type Submit2FAOptions,
  type ThirdPartyInstalledOutcome,
  type UpdateCaptureLiveActivityOptions,
  type VerticalBarEdgeEvent,
  type WriteAutoBackupOptions,
  type WriteAutoBackupResult,
} from 'native-ios-kit';
import {
  harmonyHideTopBar,
  harmonyPresentActionSheet,
  harmonyPresentAlert,
  harmonyPublishLocalNotification,
  harmonyRequestNotificationPermission,
  harmonySetActionBar,
  harmonySetLocale,
  harmonySetLocaleConfig,
  harmonySetTopBar,
  hasHarmonyNativeShell,
  isNativeHarmonyPlatform,
  subscribeHarmonyEvent,
} from './harmonyBridge';
import {
  registerOverlayCacheResetter,
  resetAllOverlays,
  useIsNativeTabBarSuppressed,
} from './nativeTabBar';
import { useIsTabActive } from './tabActive';

export { isNativeIOSPlatform, resetAllOverlays };

/**
 * 判断当前是否运行在具备原生导航壳（顶栏 / 底栏 / 悬浮操作栏 / 原生弹窗）的宿主中（iOS 或 HarmonyOS NEXT）
 */
export function hasNativeShellChrome(): boolean {
  return isNativeIOSPlatform() || hasHarmonyNativeShell();
}

export type {
  AppleAccountResult,
  AppleSignInOptions,
  BackgroundKeepAliveOptions,
  BackgroundKeepAliveResult,
  CaptureDeepLinkEvent,
  CaptureLiveActivityMode,
  CaptureLiveActivityStatus,
  CheckPendingRestoreResult,
  ConsumePendingRestoreResult,
  DeleteCachedThirdPartyIpaOptions,
  DiscardStagedIpaOptions,
  EndCaptureLiveActivityOptions,
  EndCaptureLiveActivityResult,
  HideFloatingActionBarOptions,
  HideTopBarOptions,
  ImportPairingFileOptions,
  ImportPairingFileResult,
  InstallLocalIpaOptions,
  InstallLocalIpaResult,
  InstallPreparedPackageOptions,
  LocalIpaInspectionInfo,
  LoopbackCheckOptions,
  LoopbackCheckResult,
  NativeAlertAction,
  NativeExpiryReminderLocaleStrings,
  NativeFloatingBarAction,
  NativeLiveActivityLocaleStrings,
  NativeLocaleConfigOptions,
  NativeTopBarItem,
  NativeTopBarMenuOption,
  NativeOcrLineResult,
  NativeOcrTokenResult,
  NativeVerticalBarEdge,
  OverlaysResetEvent,
  PickLocalIpaResult,
  PreparedPackageInfo,
  PrepareRenewalOrUpdateOptions,
  PresentAlertOptions,
  ReadAutoBackupMetaResult,
  ReadPendingRestoreResult,
  RecognizeTextLayoutOptions,
  RecognizeTextLayoutResult,
  RenewCachedThirdPartyAppOptions,
  ResetAllOverlaysOptions,
  ScheduleExpiryReminderOptions,
  ScheduleExpiryReminderResult,
  SecureSecretKeyOptions,
  SecureSecretResult,
  SelfPreparedLocalOutcome,
  SelfSigningPairingImportedEvent,
  SelfSigningProgressEvent,
  SelfSigningTrustedNumber,
  SelfSigningTwoFactorEvent,
  SetSecureSecretOptions,
  SetTopBarOptions,
  ShowFloatingActionBarOptions,
  SigningStatusResult,
  StartCaptureLiveActivityOptions,
  StartCaptureLiveActivityResult,
  Submit2FAOptions,
  ThirdPartyInstalledOutcome,
  UpdateCaptureLiveActivityOptions,
  VerticalBarEdgeEvent,
  WriteAutoBackupOptions,
  WriteAutoBackupResult,
};

const useIsomorphicLayoutEffect =
  typeof window !== 'undefined' ? useLayoutEffect : useEffect;

export interface NativeTopBarHookConfig extends SetTopBarOptions {
  /**
   * 优先级：数值越大越优先（默认 10，二级子页用 20，打印预览用 25，三级子页用 30）
   */
  priority?: number;
  /**
   * 为 true 时允许在底栏被 useHideNativeTabBar 隐藏期间继续展示该顶栏（用于三级子页本身隐藏底栏的场景）
   */
  allowWhileTabBarHidden?: boolean;
  onItemPress?: (itemId: string) => void;
  onMenuSelect?: (itemId: string, optionId: string) => void;
}

export interface NativeFloatingBarHookConfig extends ShowFloatingActionBarOptions {
  priority?: number;
  onPress?: () => void;
  onActionPress?: (actionId: string) => void;
  onMenuSelect?: (optionId: string) => void;
}

interface TopBarStackEntry {
  id: string;
  priority: number;
  order: number;
  allowWhileTabBarHidden: boolean;
  options: SetTopBarOptions;
  signature: string;
  onItemPress?: (itemId: string) => void;
  onMenuSelect?: (itemId: string, optionId: string) => void;
}

interface FloatingBarStackEntry {
  id: string;
  priority: number;
  order: number;
  options: ShowFloatingActionBarOptions;
  signature: string;
  onPress?: () => void;
  onActionPress?: (actionId: string) => void;
  onMenuSelect?: (optionId: string) => void;
}

let topBarSeq = 0;
const topBarStack = new Map<string, TopBarStackEntry>();
let activeTopBarEntry: TopBarStackEntry | null = null;
let lastPushedTopBarSig: string | null = null;
let topBarListenersBound = false;
let windowPrintListenersBound = false;
let isPrintingSuppressed = false;
let isPdfExportSuppressed = false;
let tabSwitchInstantUntil = 0;

let floatingBarSeq = 0;
const floatingBarStack = new Map<string, FloatingBarStackEntry>();
let activeFloatingBarEntry: FloatingBarStackEntry | null = null;
let lastPushedFloatingBarSig: string | null = null;
let floatingBarListenersBound = false;
let globalOverlaySuppressed = false;

let topBarFlushScheduled = false;
let topBarForcePending = false;
let tabSwitchSyncPending = false;
let topBarRafOuter: number | null = null;
let topBarRafInner: number | null = null;
const pendingClearTabIndices = new Set<number>();
let floatingBarFlushScheduled = false;
let floatingBarForcePending = false;
let floatingBarTabSwitchPending = false;
let floatingBarRafOuter: number | null = null;
let floatingBarRafInner: number | null = null;
let isAlertPresenting = false;

function cancelPendingTopBarRaf(): void {
  if (typeof window === 'undefined' || typeof window.cancelAnimationFrame !== 'function') {
    topBarRafOuter = null;
    topBarRafInner = null;
    return;
  }
  if (topBarRafOuter !== null) {
    window.cancelAnimationFrame(topBarRafOuter);
    topBarRafOuter = null;
  }
  if (topBarRafInner !== null) {
    window.cancelAnimationFrame(topBarRafInner);
    topBarRafInner = null;
  }
}

function cancelPendingFloatingBarRaf(): void {
  if (typeof window === 'undefined' || typeof window.cancelAnimationFrame !== 'function') {
    floatingBarRafOuter = null;
    floatingBarRafInner = null;
    return;
  }
  if (floatingBarRafOuter !== null) {
    window.cancelAnimationFrame(floatingBarRafOuter);
    floatingBarRafOuter = null;
  }
  if (floatingBarRafInner !== null) {
    window.cancelAnimationFrame(floatingBarRafInner);
    floatingBarRafInner = null;
  }
}

function isInTabSwitchWindow(): boolean {
  return Date.now() < tabSwitchInstantUntil;
}

registerOverlayCacheResetter(() => {
  cancelPendingTopBarRaf();
  cancelPendingFloatingBarRaf();
  topBarFlushScheduled = false;
  topBarForcePending = false;
  tabSwitchSyncPending = false;
  floatingBarFlushScheduled = false;
  floatingBarForcePending = false;
  floatingBarTabSwitchPending = false;
  pendingClearTabIndices.clear();
  lastPushedTopBarSig = null;
  lastPushedFloatingBarSig = null;
  activeTopBarEntry = null;
  activeFloatingBarEntry = null;
  globalOverlaySuppressed = false;
  isPrintingSuppressed = false;
  isPdfExportSuppressed = false;
  isAlertPresenting = false;
  tabSwitchInstantUntil = 0;
});

/**
 * 切主 Tab 时调用：
 * - 使已下发签名失效并取消上一轮未绘制完成的 rAF 调度，避免快速连切时旧配置回写；
 * - 短窗口内强制无动画替换/隐藏顶栏与悬浮栏，并等待双 rAF（目标 Tab DOM 提交并完成首帧绘制合成）后再下发唯一最终态。
 */
export function notifyNativeTabSwitched(_nextTabIndex?: number): void {
  if (!hasNativeShellChrome()) return;
  tabSwitchInstantUntil = Date.now() + 500;
  tabSwitchSyncPending = true;
  floatingBarTabSwitchPending = true;
  lastPushedTopBarSig = null;
  lastPushedFloatingBarSig = null;
  cancelPendingTopBarRaf();
  cancelPendingFloatingBarRaf();
  topBarFlushScheduled = false;
  floatingBarFlushScheduled = false;
}

/**
 * 主动清空指定主 Tab 的原生顶栏缓存（例如拍题队列清空回到大标题空态时调用）
 */
export function clearNativeTabTopBarCache(tabIndex: number): void {
  if (!hasNativeShellChrome()) return;
  lastPushedTopBarSig = null;
  const clearPayload: SetTopBarOptions = {
    tabIndex,
    leftItems: [],
    rightItems: [],
    animated: false,
    cacheOnly: true,
  };
  if (isNativeIOSPlatform()) {
    void NativeIOSKit.setTopBar(clearPayload).catch(() => undefined);
  } else if (hasHarmonyNativeShell()) {
    harmonySetTopBar(clearPayload);
  }
}

/**
 * 同步当前语言配置至原生壳（iOS TabBar / TopBar 缓存 / Alert 默认按钮 / 灵动岛模板 / 到期提醒，及鸿蒙原生导航壳）
 */
export function syncNativeLocaleConfig(options: NativeLocaleConfigOptions): void {
  if (isNativeHarmonyPlatform()) {
    lastPushedTopBarSig = null;
    lastPushedFloatingBarSig = null;
    if (hasHarmonyNativeShell()) {
      harmonySetLocaleConfig(options);
    } else {
      harmonySetLocale(options.locale);
    }
  }
  if (!isNativeIOSPlatform()) return;
  // 语言切换后强制让当前顶栏重新下发一次以刷新文案
  lastPushedTopBarSig = null;
  lastPushedFloatingBarSig = null;
  void NativeIOSKit.setLocaleConfig(options).catch(() => undefined);
}

function pickTopEntry<T extends { priority: number; order: number }>(
  map: Map<string, T>,
  predicate?: (entry: T) => boolean,
): T | null {
  let winner: T | null = null;
  for (const entry of map.values()) {
    if (predicate && !predicate(entry)) continue;
    if (
      !winner ||
      entry.priority > winner.priority ||
      (entry.priority === winner.priority && entry.order > winner.order)
    ) {
      winner = entry;
    }
  }
  return winner;
}

function bindWindowPrintListeners(): void {
  if (windowPrintListenersBound || typeof window === 'undefined' || !hasNativeShellChrome()) {
    return;
  }
  windowPrintListenersBound = true;

  const restoreAfterPrint = () => {
    if (!isPrintingSuppressed) return;
    isPrintingSuppressed = false;
    flushTopBarNow(true);
    flushFloatingBarNow(true);
  };

  window.addEventListener('beforeprint', () => {
    isPrintingSuppressed = true;
    flushTopBarNow(true);
    flushFloatingBarNow(true);
  });
  // 单一 afterprint 监听 + focus/visibilitychange 兜底，防止 WebView 漏发 afterprint 锁死顶栏
  window.addEventListener('afterprint', restoreAfterPrint);
  window.addEventListener('focus', restoreAfterPrint);
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        restoreAfterPrint();
      }
    });
  }
}

function bindGlobalTopBarListeners(): void {
  if (!hasNativeShellChrome()) return;
  bindWindowPrintListeners();
  if (topBarListenersBound) return;
  topBarListenersBound = true;

  if (isNativeIOSPlatform()) {
    void Promise.all([
      NativeIOSKit.addListener('topBarItemPressed', ({ itemId }) => {
        if (typeof itemId !== 'string') return;
        activeTopBarEntry?.onItemPress?.(itemId);
      }),
      NativeIOSKit.addListener('topBarMenuSelected', ({ itemId, optionId }) => {
        if (typeof itemId !== 'string' || typeof optionId !== 'string') return;
        activeTopBarEntry?.onMenuSelect?.(itemId, optionId);
      }),
    ]).catch(() => {
      topBarListenersBound = false;
    });
    return;
  }

  if (hasHarmonyNativeShell()) {
    subscribeHarmonyEvent('topBarItemPressed', ({ itemId }) => {
      if (typeof itemId !== 'string') return;
      activeTopBarEntry?.onItemPress?.(itemId);
    });
    subscribeHarmonyEvent('topBarMenuSelected', ({ itemId, optionId }) => {
      if (typeof itemId !== 'string' || typeof optionId !== 'string') return;
      activeTopBarEntry?.onMenuSelect?.(itemId, optionId);
    });
  }
}

function bindGlobalFloatingBarListeners(): void {
  if (!hasNativeShellChrome()) return;
  bindWindowPrintListeners();
  if (floatingBarListenersBound) return;
  floatingBarListenersBound = true;

  if (isNativeIOSPlatform()) {
    void Promise.all([
      NativeIOSKit.addListener('floatingActionBarPressed', () => {
        activeFloatingBarEntry?.onPress?.();
      }),
      NativeIOSKit.addListener('floatingActionBarActionPressed', ({ actionId }) => {
        if (typeof actionId !== 'string') return;
        activeFloatingBarEntry?.onActionPress?.(actionId);
      }),
      NativeIOSKit.addListener('floatingActionBarMenuSelected', ({ optionId }) => {
        if (typeof optionId !== 'string') return;
        activeFloatingBarEntry?.onMenuSelect?.(optionId);
      }),
    ]).catch(() => {
      floatingBarListenersBound = false;
    });
    return;
  }

  if (hasHarmonyNativeShell()) {
    subscribeHarmonyEvent('floatingActionBarPressed', () => {
      activeFloatingBarEntry?.onPress?.();
    });
    subscribeHarmonyEvent('floatingActionBarActionPressed', ({ actionId }) => {
      if (typeof actionId !== 'string') return;
      activeFloatingBarEntry?.onActionPress?.(actionId);
    });
    subscribeHarmonyEvent('floatingActionBarMenuSelected', ({ optionId }) => {
      if (typeof optionId !== 'string') return;
      activeFloatingBarEntry?.onMenuSelect?.(optionId);
    });
  }
}

function flushTopBarNow(force = false): void {
  if (!hasNativeShellChrome()) return;
  const clearIndices = Array.from(pendingClearTabIndices);
  pendingClearTabIndices.clear();
  const instant = isInTabSwitchWindow();
  const suppressedByPrint = isPrintingSuppressed || isPdfExportSuppressed;
  const winner = suppressedByPrint
    ? null
    : pickTopEntry(
        topBarStack,
        (entry) => !globalOverlaySuppressed || entry.allowWhileTabBarHidden,
      );
  activeTopBarEntry = winner;

  const clearTabCacheOnly = (tabIdx: number) => {
    const emptyPayload: SetTopBarOptions = {
      tabIndex: tabIdx,
      leftItems: [],
      rightItems: [],
      animated: false,
      cacheOnly: true,
    };
    if (isNativeIOSPlatform()) {
      void NativeIOSKit.setTopBar(emptyPayload).catch(() => undefined);
    } else if (hasHarmonyNativeShell()) {
      harmonySetTopBar(emptyPayload);
    }
  };

  if (!winner) {
    if (force || lastPushedTopBarSig !== null || clearIndices.length > 0) {
      lastPushedTopBarSig = null;
      if (isNativeIOSPlatform()) {
        const hideOpts: HideTopBarOptions = {};
        if (clearIndices.length > 0) hideOpts.clearTabIndex = clearIndices[0];
        if (instant) hideOpts.animated = false;
        void NativeIOSKit.hideTopBar(hideOpts).catch(() => undefined);
        for (let i = 1; i < clearIndices.length; i += 1) {
          clearTabCacheOnly(clearIndices[i]!);
        }
      } else if (hasHarmonyNativeShell()) {
        for (const clearIdx of clearIndices) {
          clearTabCacheOnly(clearIdx);
        }
        harmonyHideTopBar({
          ...(instant ? { animated: false } : {}),
          force: true,
        });
      }
    }
    return;
  }

  for (const clearIdx of clearIndices) {
    if (clearIdx !== winner.options.tabIndex) {
      clearTabCacheOnly(clearIdx);
    }
  }

  if (!force && lastPushedTopBarSig === winner.signature) {
    return;
  }
  lastPushedTopBarSig = winner.signature;
  const payload: SetTopBarOptions = instant
    ? { ...winner.options, animated: false }
    : winner.options;
  if (isNativeIOSPlatform()) {
    void NativeIOSKit.setTopBar(payload).catch(() => undefined);
  } else if (hasHarmonyNativeShell()) {
    harmonySetTopBar(payload);
  }
}

function flushFloatingBarNow(force = false): void {
  if (!hasNativeShellChrome()) return;
  const instant = isInTabSwitchWindow();
  const suppressedByPrint = isPrintingSuppressed || isPdfExportSuppressed;
  const winner =
    globalOverlaySuppressed || suppressedByPrint ? null : pickTopEntry(floatingBarStack);
  activeFloatingBarEntry = winner;

  if (!winner) {
    if (force || lastPushedFloatingBarSig !== null) {
      lastPushedFloatingBarSig = null;
      if (isNativeIOSPlatform()) {
        void NativeIOSKit.hideFloatingActionBar(instant ? { animated: false } : undefined).catch(
          () => undefined,
        );
      } else if (hasHarmonyNativeShell()) {
        harmonySetActionBar({ visible: false });
      }
    }
    return;
  }

  if (!force && lastPushedFloatingBarSig === winner.signature) {
    return;
  }
  lastPushedFloatingBarSig = winner.signature;
  if (isNativeIOSPlatform()) {
    void NativeIOSKit.showFloatingActionBar(winner.options).catch(() => undefined);
  } else if (hasHarmonyNativeShell()) {
    harmonySetActionBar({ visible: true, ...winner.options });
  }
}

/**
 * 通过 queueMicrotask 合批同一 React commit 内的显隐变更（如页面卸载 + 新页面挂载），
 * 在浏览器绘制前即向原生桥下发最终态，彻底消除 hideTopBar / setTopBar 乱序闪退。
 */
function scheduleTopBarSync(force = false): void {
  if (!hasNativeShellChrome()) return;
  if (force) topBarForcePending = true;
  if (topBarFlushScheduled) return;
  topBarFlushScheduled = true;

  const canUseRaf =
    tabSwitchSyncPending &&
    typeof window !== 'undefined' &&
    typeof window.requestAnimationFrame === 'function' &&
    typeof document !== 'undefined' &&
    document.visibilityState === 'visible';

  if (canUseRaf) {
    cancelPendingTopBarRaf();
    topBarRafOuter = window.requestAnimationFrame(() => {
      topBarRafOuter = null;
      topBarRafInner = window.requestAnimationFrame(() => {
        topBarRafInner = null;
        const shouldForce = topBarForcePending;
        tabSwitchSyncPending = false;
        topBarFlushScheduled = false;
        topBarForcePending = false;
        flushTopBarNow(shouldForce);
      });
    });
    return;
  }

  queueMicrotask(() => {
    const shouldForce = topBarForcePending;
    tabSwitchSyncPending = false;
    topBarFlushScheduled = false;
    topBarForcePending = false;
    flushTopBarNow(shouldForce);
  });
}

function scheduleFloatingBarSync(force = false): void {
  if (!hasNativeShellChrome()) return;
  if (force) floatingBarForcePending = true;
  if (floatingBarFlushScheduled) return;
  floatingBarFlushScheduled = true;

  const canUseRaf =
    floatingBarTabSwitchPending &&
    typeof window !== 'undefined' &&
    typeof window.requestAnimationFrame === 'function' &&
    typeof document !== 'undefined' &&
    document.visibilityState === 'visible';

  if (canUseRaf) {
    cancelPendingFloatingBarRaf();
    floatingBarRafOuter = window.requestAnimationFrame(() => {
      floatingBarRafOuter = null;
      floatingBarRafInner = window.requestAnimationFrame(() => {
        floatingBarRafInner = null;
        const shouldForce = floatingBarForcePending;
        floatingBarTabSwitchPending = false;
        floatingBarFlushScheduled = false;
        floatingBarForcePending = false;
        flushFloatingBarNow(shouldForce);
      });
    });
    return;
  }

  queueMicrotask(() => {
    const shouldForce = floatingBarForcePending;
    floatingBarTabSwitchPending = false;
    floatingBarFlushScheduled = false;
    floatingBarForcePending = false;
    flushFloatingBarNow(shouldForce);
  });
}

/**
 * 供根组件或 Hook 同步全局模态遮罩抑制状态，任一网页抽屉/弹窗打开时自动收起原生顶栏与悬浮操作栏
 */
export function setNativeOverlaysSuppressed(suppressed: boolean): void {
  if (globalOverlaySuppressed === suppressed) return;
  globalOverlaySuppressed = suppressed;
  scheduleTopBarSync();
  scheduleFloatingBarSync();
}

/**
 * 供 PDF 导出分享面板显式抑制与恢复原生顶栏/悬浮栏（避免系统分享面板期间顶栏穿透叠加）
 */
export function setNativePdfExportSuppressed(suppressed: boolean): void {
  if (!hasNativeShellChrome() || isPdfExportSuppressed === suppressed) return;
  isPdfExportSuppressed = suppressed;
  flushTopBarNow(true);
  flushFloatingBarNow(true);
}

/**
 * 防竞态、支持多层级栈优先级与首帧同步（useLayoutEffect）的原生顶栏 Hook（iOS 液态玻璃 / HarmonyOS 原生 ArkUI）：
 * - 切 Tab、卸载组件或任意全屏网页抽屉/弹窗打开时自动隐藏；
 * - 主 Tab 传入 `tabIndex` 可自动写入原生侧缓存，切 Tab 时同帧零延迟直切展示；
 * - 三级子页（priority 30）卸载后自动平滑恢复二级子页（priority 20）。
 */
export function useNativeTopBar(config: NativeTopBarHookConfig | null): void {
  const hasNativeChrome = hasNativeShellChrome();
  const isOverlaySuppressed = useIsNativeTabBarSuppressed();
  const isTabActive = useIsTabActive();
  const instanceId = useId();

  const onItemPressRef = useRef(config?.onItemPress);
  onItemPressRef.current = config?.onItemPress;
  const onMenuSelectRef = useRef(config?.onMenuSelect);
  onMenuSelectRef.current = config?.onMenuSelect;
  const prevTabIndexRef = useRef<number | undefined>(undefined);
  const lastCachedSigRef = useRef<string | null>(null);

  const optionsPayload: SetTopBarOptions | null = config
    ? {
        leftItems: config.leftItems,
        centerTitle: config.centerTitle,
        centerBadge: config.centerBadge,
        rightItems: config.rightItems,
        tabIndex: config.tabIndex,
        animated: config.animated,
      }
    : null;
  const priority = config?.priority ?? 10;
  const allowWhileTabBarHidden = Boolean(config?.allowWhileTabBarHidden);
  const serialized = optionsPayload ? JSON.stringify(optionsPayload) : null;

  useIsomorphicLayoutEffect(() => {
    if (!hasNativeChrome) return;
    bindGlobalTopBarListeners();
    setNativeOverlaysSuppressed(isOverlaySuppressed);
  }, [hasNativeChrome, isOverlaySuppressed]);

  useIsomorphicLayoutEffect(() => {
    if (!hasNativeChrome) return;
    bindGlobalTopBarListeners();

    if (!isTabActive) {
      // 后台保活主 Tab 仅移出活跃顶栏栈，不再向原生侧投机写入 cacheOnly 缓存，
      // 彻底杜绝切 Tab 瞬间旧缓存抢跑叠字与二次跳变。
      topBarStack.delete(instanceId);
      prevTabIndexRef.current = undefined;
      lastCachedSigRef.current = null;
      scheduleTopBarSync();
      return;
    }

    if (!serialized) {
      topBarStack.delete(instanceId);
      lastCachedSigRef.current = null;
      // 仅当同一挂载实例在前台显式从有顶栏转为 null 时（如拍题清空回空态），同步清掉该 Tab 缓存
      if (prevTabIndexRef.current !== undefined) {
        pendingClearTabIndices.add(prevTabIndexRef.current);
        prevTabIndexRef.current = undefined;
      }
      scheduleTopBarSync();
      return;
    }

    const parsedOptions = JSON.parse(serialized) as SetTopBarOptions;
    prevTabIndexRef.current =
      typeof parsedOptions.tabIndex === 'number' ? parsedOptions.tabIndex : undefined;
    if (typeof parsedOptions.tabIndex === 'number') {
      lastCachedSigRef.current = serialized;
    }
    const existing = topBarStack.get(instanceId);
    topBarStack.set(instanceId, {
      id: instanceId,
      priority,
      order: existing ? existing.order : ++topBarSeq,
      allowWhileTabBarHidden,
      options: parsedOptions,
      signature: serialized,
      onItemPress: (itemId) => onItemPressRef.current?.(itemId),
      onMenuSelect: (itemId, optionId) => onMenuSelectRef.current?.(itemId, optionId),
    });
    scheduleTopBarSync();
  }, [hasNativeChrome, isTabActive, instanceId, priority, allowWhileTabBarHidden, serialized]);

  useIsomorphicLayoutEffect(() => {
    if (!hasNativeChrome) return;
    return () => {
      // 卸载组件时保留原生侧 Tab 顶栏缓存，绝不传 clearTabIndex
      prevTabIndexRef.current = undefined;
      lastCachedSigRef.current = null;
      topBarStack.delete(instanceId);
      scheduleTopBarSync();
    };
  }, [hasNativeChrome, instanceId]);
}

/**
 * 防竞态、支持多模式（save 保存栏 / actions 批量操作栏）与首帧同步（useLayoutEffect）的原生底部悬浮操作栏 Hook
 */
export function useNativeFloatingActionBar(
  config: NativeFloatingBarHookConfig | null,
): void {
  const hasNativeChrome = hasNativeShellChrome();
  const isOverlaySuppressed = useIsNativeTabBarSuppressed();
  const isTabActive = useIsTabActive();
  const instanceId = useId();

  const onPressRef = useRef(config?.onPress);
  onPressRef.current = config?.onPress;
  const onActionPressRef = useRef(config?.onActionPress);
  onActionPressRef.current = config?.onActionPress;
  const onMenuSelectRef = useRef(config?.onMenuSelect);
  onMenuSelectRef.current = config?.onMenuSelect;

  const optionsPayload: ShowFloatingActionBarOptions | null = config
    ? {
        mode: config.mode ?? 'save',
        title: config.title,
        subtitle: config.subtitle,
        subtitleMenu: config.subtitleMenu,
        buttonTitle: config.buttonTitle,
        disabled: config.disabled,
        loading: config.loading,
        actions: config.actions,
      }
    : null;
  const priority = config?.priority ?? 10;
  const serialized = optionsPayload ? JSON.stringify(optionsPayload) : null;

  useIsomorphicLayoutEffect(() => {
    if (!hasNativeChrome) return;
    bindGlobalTopBarListeners();
    bindGlobalFloatingBarListeners();
    setNativeOverlaysSuppressed(isOverlaySuppressed);
  }, [hasNativeChrome, isOverlaySuppressed]);

  useIsomorphicLayoutEffect(() => {
    if (!hasNativeChrome) return;
    bindGlobalTopBarListeners();
    bindGlobalFloatingBarListeners();

    if (!isTabActive || !serialized) {
      floatingBarStack.delete(instanceId);
      scheduleFloatingBarSync();
      return;
    }

    const parsedOptions = JSON.parse(serialized) as ShowFloatingActionBarOptions;
    const existing = floatingBarStack.get(instanceId);
    floatingBarStack.set(instanceId, {
      id: instanceId,
      priority,
      order: existing ? existing.order : ++floatingBarSeq,
      options: parsedOptions,
      signature: serialized,
      onPress: () => onPressRef.current?.(),
      onActionPress: (actionId) => onActionPressRef.current?.(actionId),
      onMenuSelect: (optionId) => onMenuSelectRef.current?.(optionId),
    });
    scheduleFloatingBarSync();
  }, [hasNativeChrome, isTabActive, instanceId, priority, serialized]);

  useIsomorphicLayoutEffect(() => {
    if (!hasNativeChrome) return;
    return () => {
      floatingBarStack.delete(instanceId);
      scheduleFloatingBarSync();
    };
  }, [hasNativeChrome, instanceId]);
}

/**
 * 原生弹窗薄封装（iOS UIAlertController / HarmonyOS promptAction.showDialog，带重入互斥锁）；非原生端返回 null
 */
export async function presentNativeAlert(
  options: PresentAlertOptions,
): Promise<string | null> {
  if (!hasNativeShellChrome() || isAlertPresenting) return null;
  isAlertPresenting = true;
  try {
    if (isNativeIOSPlatform()) {
      const res = await NativeIOSKit.presentAlert(options);
      return res?.actionId ?? null;
    }
    return await harmonyPresentAlert(options);
  } catch {
    return null;
  } finally {
    isAlertPresenting = false;
  }
}

/**
 * 原生操作表薄封装（iOS UIAlertController(.actionSheet) / HarmonyOS promptAction.showActionMenu）；非原生端返回 null
 */
export async function presentNativeActionSheet(
  options: PresentAlertOptions,
): Promise<string | null> {
  if (!hasNativeShellChrome() || isAlertPresenting) return null;
  isAlertPresenting = true;
  try {
    if (isNativeIOSPlatform()) {
      const res = await NativeIOSKit.presentActionSheet(options);
      return res?.actionId ?? null;
    }
    return await harmonyPresentActionSheet(options);
  } catch {
    return null;
  } finally {
    isAlertPresenting = false;
  }
}

// MARK: - iOS 端内自签名续期与更新原生桥接薄封装

export async function getNativeSigningStatus(): Promise<SigningStatusResult> {
  return NativeIOSKit.getSigningStatus();
}

export async function checkNativeLoopbackAndPairing(
  options?: LoopbackCheckOptions,
): Promise<LoopbackCheckResult> {
  return NativeIOSKit.checkLoopbackAndPairing(options);
}

export async function signInNativeAppleAccount(
  options: AppleSignInOptions,
): Promise<AppleAccountResult> {
  return NativeIOSKit.appleSignIn(options);
}

export async function submitNative2FA(
  options: Submit2FAOptions,
): Promise<{ submitted: boolean }> {
  return NativeIOSKit.submit2FA(options);
}

export async function signOutNativeAppleAccount(): Promise<{ signedOut: boolean }> {
  return NativeIOSKit.appleSignOut();
}

export async function prepareNativeRenewalOrUpdate(
  options?: PrepareRenewalOrUpdateOptions,
): Promise<PreparedPackageInfo> {
  return NativeIOSKit.prepareRenewalOrUpdate(options);
}

export async function installNativePreparedPackage(
  options?: InstallPreparedPackageOptions,
): Promise<PreparedPackageInfo> {
  return NativeIOSKit.installPreparedPackage(options);
}

export async function clearNativePreparedPackage(): Promise<{ cleared: boolean }> {
  return NativeIOSKit.clearPreparedPackage();
}

export async function importNativePairingFile(
  options?: ImportPairingFileOptions,
): Promise<ImportPairingFileResult> {
  return NativeIOSKit.importPairingFile(options);
}

export async function scheduleNativeExpiryReminder(
  options?: ScheduleExpiryReminderOptions,
): Promise<ScheduleExpiryReminderResult> {
  return NativeIOSKit.scheduleExpiryReminder(options);
}

export async function pickNativeLocalIpa(): Promise<PickLocalIpaResult> {
  return NativeIOSKit.pickLocalIpa();
}

export async function discardNativeStagedIpa(
  options: DiscardStagedIpaOptions,
): Promise<{ discarded: boolean }> {
  return NativeIOSKit.discardStagedIpa(options);
}

export async function installNativeLocalIpa(
  options: InstallLocalIpaOptions,
): Promise<InstallLocalIpaResult> {
  return NativeIOSKit.installLocalIpa(options);
}

export async function renewNativeCachedThirdPartyApp(
  options: RenewCachedThirdPartyAppOptions,
): Promise<ThirdPartyInstalledOutcome> {
  return NativeIOSKit.renewCachedThirdPartyApp(options);
}

export async function deleteNativeCachedThirdPartyIpa(
  options: DeleteCachedThirdPartyIpaOptions,
): Promise<{ deleted: boolean }> {
  return NativeIOSKit.deleteCachedThirdPartyIpa(options);
}

export function subscribeSelfSigningProgress(
  listener: (event: SelfSigningProgressEvent) => void,
): () => void {
  if (!isNativeIOSPlatform()) return () => undefined;
  let disposed = false;
  let removeHandle: (() => Promise<void>) | null = null;
  void NativeIOSKit.addListener('selfSigningProgress', listener)
    .then((handle) => {
      if (disposed) {
        void handle.remove();
      } else {
        removeHandle = () => handle.remove();
      }
    })
    .catch(() => undefined);
  return () => {
    disposed = true;
    void removeHandle?.();
  };
}

export function subscribeSelfSigningTwoFactor(
  listener: (event: SelfSigningTwoFactorEvent) => void,
): () => void {
  if (!isNativeIOSPlatform()) return () => undefined;
  let disposed = false;
  let removeHandle: (() => Promise<void>) | null = null;
  void NativeIOSKit.addListener('selfSigningTwoFactorRequired', listener)
    .then((handle) => {
      if (disposed) {
        void handle.remove();
      } else {
        removeHandle = () => handle.remove();
      }
    })
    .catch(() => undefined);
  return () => {
    disposed = true;
    void removeHandle?.();
  };
}

export function subscribeSelfSigningPairingImported(
  listener: (event: SelfSigningPairingImportedEvent) => void,
): () => void {
  if (!isNativeIOSPlatform()) return () => undefined;
  let disposed = false;
  let removeHandle: (() => Promise<void>) | null = null;
  void NativeIOSKit.addListener('selfSigningPairingImported', listener)
    .then((handle) => {
      if (disposed) {
        void handle.remove();
      } else {
        removeHandle = () => handle.remove();
      }
    })
    .catch(() => undefined);
  return () => {
    disposed = true;
    void removeHandle?.();
  };
}

// MARK: - iOS 批量拍题静默后台保活与灵动岛 / 锁屏实时活动（ActivityKit）

export async function startNativeBackgroundKeepAlive(
  options?: BackgroundKeepAliveOptions,
): Promise<BackgroundKeepAliveResult> {
  if (!isNativeIOSPlatform()) {
    return { active: false, maxDurationSec: options?.maxDurationSec ?? 600 };
  }
  try {
    return await NativeIOSKit.startBackgroundKeepAlive(options);
  } catch {
    return { active: false, maxDurationSec: options?.maxDurationSec ?? 600 };
  }
}

export async function stopNativeBackgroundKeepAlive(): Promise<{ active: boolean }> {
  if (!isNativeIOSPlatform()) {
    return { active: false };
  }
  try {
    return await NativeIOSKit.stopBackgroundKeepAlive();
  } catch {
    return { active: false };
  }
}

export async function startNativeCaptureLiveActivity(
  options?: StartCaptureLiveActivityOptions,
): Promise<StartCaptureLiveActivityResult> {
  if (isNativeHarmonyPlatform()) {
    if ((options?.totalPages ?? 1) > 1) {
      void harmonyRequestNotificationPermission();
    }
    return { started: true, mode: 'none' };
  }
  if (!isNativeIOSPlatform()) {
    return { started: false, mode: 'none' };
  }
  try {
    return await NativeIOSKit.startCaptureLiveActivity(options);
  } catch {
    return { started: false, mode: 'none' };
  }
}

export async function updateNativeCaptureLiveActivity(
  options: UpdateCaptureLiveActivityOptions,
): Promise<{ updated: boolean }> {
  if (!isNativeIOSPlatform()) {
    return { updated: false };
  }
  try {
    return await NativeIOSKit.updateCaptureLiveActivity(options);
  } catch {
    return { updated: false };
  }
}

export async function endNativeCaptureLiveActivity(
  options?: EndCaptureLiveActivityOptions,
): Promise<EndCaptureLiveActivityResult> {
  if (isNativeHarmonyPlatform()) {
    const title = options?.alertTitle?.trim();
    const text = options?.alertBody?.trim();
    if (title || text) {
      const res = await harmonyPublishLocalNotification({
        title: title || text || '',
        text: text || title || '',
        onlyWhenBackground: true,
      });
      return { ended: true, mode: 'none', alertTriggered: res.delivered };
    }
    return { ended: true, mode: 'none', alertTriggered: false };
  }
  if (!isNativeIOSPlatform()) {
    return { ended: true, mode: 'none', alertTriggered: false };
  }
  try {
    return await NativeIOSKit.endCaptureLiveActivity(options);
  } catch {
    return { ended: true, mode: 'none', alertTriggered: false };
  }
}

export function subscribeCaptureDeepLink(
  listener: (event: CaptureDeepLinkEvent) => void,
): () => void {
  if (!isNativeIOSPlatform()) return () => undefined;
  let disposed = false;
  let removeHandle: (() => Promise<void>) | null = null;
  void NativeIOSKit.addListener('captureDeepLinkOpened', listener)
    .then((handle) => {
      if (disposed) {
        void handle.remove();
      } else {
        removeHandle = () => handle.remove();
      }
    })
    .catch(() => undefined);
  return () => {
    disposed = true;
    void removeHandle?.();
  };
}

// MARK: - iOS Apple Vision 高分 OCR 坐标骨架

export async function recognizeNativeIOSTextLayout(
  options: RecognizeTextLayoutOptions,
): Promise<RecognizeTextLayoutResult> {
  if (!isNativeIOSPlatform()) {
    return { supported: false, engine: 'none', elapsedMs: 0, lines: [] };
  }
  try {
    return await NativeIOSKit.recognizeTextLayout(options);
  } catch {
    return { supported: false, engine: 'none', elapsedMs: 0, lines: [] };
  }
}

// MARK: - iOS Keychain 安全密钥保险箱

export async function setNativeSecureSecret(
  key: string,
  value: string,
): Promise<SecureSecretResult> {
  if (!isNativeIOSPlatform()) {
    return { supported: false, ok: false, osStatus: -4, error: 'keychain_unavailable_on_web' };
  }
  try {
    return await NativeIOSKit.setSecureSecret({ key, value });
  } catch (err) {
    return {
      supported: false,
      ok: false,
      osStatus: -1,
      error: err instanceof Error ? err.message : 'keychain_error',
    };
  }
}

export async function getNativeSecureSecret(key: string): Promise<SecureSecretResult> {
  if (!isNativeIOSPlatform()) {
    return { supported: false, ok: false, osStatus: -4, error: 'keychain_unavailable_on_web' };
  }
  try {
    return await NativeIOSKit.getSecureSecret({ key });
  } catch (err) {
    return {
      supported: false,
      ok: false,
      osStatus: -1,
      error: err instanceof Error ? err.message : 'keychain_error',
    };
  }
}

export async function deleteNativeSecureSecret(key: string): Promise<SecureSecretResult> {
  if (!isNativeIOSPlatform()) {
    return { supported: false, ok: false, osStatus: -4, error: 'keychain_unavailable_on_web' };
  }
  try {
    return await NativeIOSKit.deleteSecureSecret({ key });
  } catch (err) {
    return {
      supported: false,
      ok: false,
      osStatus: -1,
      error: err instanceof Error ? err.message : 'keychain_error',
    };
  }
}

// MARK: - iPhone Duo 硬件侧边竖向 Dock 边缘状态

export async function getNativeVerticalBarEdge(): Promise<VerticalBarEdgeEvent> {
  if (!isNativeIOSPlatform()) {
    return { verticalBarEdge: 'none', insetPt: 0 };
  }
  try {
    return await NativeIOSKit.getVerticalBarEdge();
  } catch {
    return { verticalBarEdge: 'none', insetPt: 0 };
  }
}

export function subscribeVerticalBarEdgeChanged(
  listener: (event: VerticalBarEdgeEvent) => void,
): () => void {
  if (!isNativeIOSPlatform()) return () => undefined;
  let disposed = false;
  let removeHandle: (() => Promise<void>) | null = null;
  void NativeIOSKit.addListener('verticalBarEdgeChanged', listener)
    .then((handle) => {
      if (disposed) {
        void handle.remove();
      } else {
        removeHandle = () => handle.remove();
      }
    })
    .catch(() => undefined);
  return () => {
    disposed = true;
    void removeHandle?.();
  };
}

export function subscribeNativeOverlaysReset(
  listener: (event: OverlaysResetEvent) => void,
): () => void {
  if (!isNativeIOSPlatform()) return () => undefined;
  let disposed = false;
  let removeHandle: (() => Promise<void>) | null = null;
  void NativeIOSKit.addListener('overlaysReset', listener)
    .then((handle) => {
      if (disposed) {
        void handle.remove();
      } else {
        removeHandle = () => handle.remove();
      }
    })
    .catch(() => undefined);
  return () => {
    disposed = true;
    void removeHandle?.();
  };
}

// MARK: - iOS Files 共享目录原子自动备份 I/O（Documents/AutoBackup/）

export async function writeNativeAutoBackup(
  options: WriteAutoBackupOptions,
): Promise<WriteAutoBackupResult> {
  if (!isNativeIOSPlatform()) {
    return { ok: false, error: 'auto_backup_unavailable_on_web' };
  }
  try {
    return await NativeIOSKit.writeAutoBackup(options);
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'write_auto_backup_failed',
    };
  }
}

export async function readNativeAutoBackupMeta(): Promise<ReadAutoBackupMetaResult> {
  if (!isNativeIOSPlatform()) {
    return { exists: false, meta: null };
  }
  try {
    return await NativeIOSKit.readAutoBackupMeta();
  } catch {
    return { exists: false, meta: null };
  }
}

export async function checkNativePendingRestore(): Promise<CheckPendingRestoreResult> {
  if (!isNativeIOSPlatform()) {
    return { exists: false };
  }
  try {
    return await NativeIOSKit.checkPendingRestore();
  } catch {
    return { exists: false };
  }
}

export async function readNativePendingRestore(): Promise<ReadPendingRestoreResult> {
  if (!isNativeIOSPlatform()) {
    return { ok: false, exists: false, error: 'auto_backup_unavailable_on_web' };
  }
  try {
    return await NativeIOSKit.readPendingRestore();
  } catch (err) {
    return {
      ok: false,
      exists: false,
      error: err instanceof Error ? err.message : 'read_pending_restore_failed',
    };
  }
}

export async function consumeNativePendingRestore(): Promise<ConsumePendingRestoreResult> {
  if (!isNativeIOSPlatform()) {
    return { ok: false, removed: false, error: 'auto_backup_unavailable_on_web' };
  }
  try {
    return await NativeIOSKit.consumePendingRestore();
  } catch (err) {
    return {
      ok: false,
      removed: false,
      error: err instanceof Error ? err.message : 'consume_pending_restore_failed',
    };
  }
}


