import { useEffect, useSyncExternalStore } from 'react';
import { useIsTabActive } from './tabActive';

/**
 * 原生 iOS 底部液态玻璃 Tab 栏的模态遮罩引用计数协调器：
 * 任意全屏抽屉/画板/弹窗打开时自动通知 App 隐藏原生底栏，全部关闭后恢复显示。
 */
let hiddenLockCount = 0;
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

function getSnapshot(): boolean {
  return hiddenLockCount > 0;
}

function getServerSnapshot(): boolean {
  return false;
}

export function useIsNativeTabBarSuppressed(): boolean {
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}

export function useHideNativeTabBar(active = true): void {
  const isTabActive = useIsTabActive();
  const effectiveActive = active && isTabActive;
  useEffect(() => {
    if (!effectiveActive) return;
    hiddenLockCount += 1;
    if (hiddenLockCount === 1) {
      emit();
    }
    return () => {
      hiddenLockCount = Math.max(0, hiddenLockCount - 1);
      if (hiddenLockCount === 0) {
        emit();
      }
    };
  }, [effectiveActive]);
}
