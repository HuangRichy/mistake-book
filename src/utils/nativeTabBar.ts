import { useEffect, useSyncExternalStore } from 'react';
import { useIsTabActive } from './tabActive';

/**
 * 原生与网页底部 Tab 栏的引用计数协调器：
 * - modalOverlayLockCount：全屏模态抽屉/画板/弹窗（同时隐藏底栏与原生顶栏）；
 * - subpageTabBarLockCount：设置等二级/三级子页（仅隐藏底栏，保留子页自身原生「<」顶栏）。
 */
let modalOverlayLockCount = 0;
let subpageTabBarLockCount = 0;
const listeners = new Set<() => void>();

function emit(): void {
  listeners.forEach((listener) => listener());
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
      modalOverlayLockCount = Math.max(0, modalOverlayLockCount - 1);
      if (modalOverlayLockCount === 0) {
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
      subpageTabBarLockCount = Math.max(0, subpageTabBarLockCount - 1);
      if (subpageTabBarLockCount === 0) {
        emit();
      }
    };
  }, [effectiveActive]);
}
