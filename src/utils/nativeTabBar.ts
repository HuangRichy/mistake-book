import { useEffect, useSyncExternalStore } from 'react';
import {
  isNativeIOSPlatform,
  NativeIOSKit,
  type ResetAllOverlaysOptions,
} from 'native-ios-kit';
import { useIsTabActive } from './tabActive';

export type { ResetAllOverlaysOptions };

/**
 * 原生与网页底部 Tab 栏的引用计数协调器：
 * - modalOverlayLockCount：全屏模态抽屉/画板/弹窗（同时隐藏底栏与原生顶栏）；
 * - subpageTabBarLockCount：设置等二级/三级子页（仅隐藏底栏，保留子页自身原生「<」顶栏）。
 */
let modalOverlayLockCount = 0;
let subpageTabBarLockCount = 0;
const listeners = new Set<() => void>();
const overlayCacheResetters = new Set<() => void>();

function emit(): void {
  listeners.forEach((listener) => listener());
}

/**
 * 注册 JS 侧浮层去重缓存清理回调（由 nativeIOSKit.ts 注册，避免模块循环依赖）
 */
export function registerOverlayCacheResetter(resetter: () => void): () => void {
  overlayCacheResetters.add(resetter);
  return () => {
    overlayCacheResetters.delete(resetter);
  };
}

/**
 * 立即归零所有底栏/模态隐藏引用计数并通知订阅者
 */
export function resetTabBarLocks(): void {
  modalOverlayLockCount = 0;
  subpageTabBarLockCount = 0;
  emit();
}

/**
 * 无条件重置 JS 锁计数、通知订阅者、清理 JS 浮层去重缓存并调用原生 NativeIOSKit.resetAllOverlays()
 * 当 options.preserveTabBar 为 true（常规主 Tab 切换）时，仅清理顶栏/悬浮栏/弹窗与顶栏缓存并保持底栏可见。
 */
export function resetAllOverlays(options?: ResetAllOverlaysOptions): Promise<void> {
  const hadLocks = modalOverlayLockCount > 0 || subpageTabBarLockCount > 0;
  modalOverlayLockCount = 0;
  subpageTabBarLockCount = 0;
  if (hadLocks) {
    emit();
  }
  overlayCacheResetters.forEach((resetter) => {
    try {
      resetter();
    } catch {
      // ignore individual resetter errors so native cleanup always proceeds
    }
  });
  if (isNativeIOSPlatform()) {
    const payload =
      options && typeof options.preserveTabBar === 'boolean'
        ? { preserveTabBar: options.preserveTabBar }
        : undefined;
    return NativeIOSKit.resetAllOverlays(payload).catch(() => undefined);
  }
  return Promise.resolve();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getModalSuppressedSnapshot(): boolean {
  return modalOverlayLockCount > 0;
}

function getTabBarHiddenSnapshot(): boolean {
  return modalOverlayLockCount > 0 || subpageTabBarLockCount > 0;
}

function getServerSnapshot(): boolean {
  return false;
}

export function useIsNativeTabBarSuppressed(): boolean {
  return useSyncExternalStore(subscribe, getModalSuppressedSnapshot, getServerSnapshot);
}

export function useIsTabBarHidden(): boolean {
  return useSyncExternalStore(subscribe, getTabBarHiddenSnapshot, getServerSnapshot);
}

export function useHideNativeTabBar(active = true): void {
  const isTabActive = useIsTabActive();
  const effectiveActive = active && isTabActive;
  useEffect(() => {
    if (!effectiveActive) return;
    modalOverlayLockCount += 1;
    if (modalOverlayLockCount === 1) {
      emit();
    }
    return () => {
      const prev = modalOverlayLockCount;
      modalOverlayLockCount = Math.max(0, prev - 1);
      if (prev > 0 && modalOverlayLockCount === 0) {
        emit();
      }
    };
  }, [effectiveActive]);
}

export function useHideTabBarForSubpage(active = true): void {
  const isTabActive = useIsTabActive();
  const effectiveActive = active && isTabActive;
  useEffect(() => {
    if (!effectiveActive) return;
    subpageTabBarLockCount += 1;
    if (subpageTabBarLockCount === 1) {
      emit();
    }
    return () => {
      const prev = subpageTabBarLockCount;
      subpageTabBarLockCount = Math.max(0, prev - 1);
      if (prev > 0 && subpageTabBarLockCount === 0) {
        emit();
      }
    };
  }, [effectiveActive]);
}
