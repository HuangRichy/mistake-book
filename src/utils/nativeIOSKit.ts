import { useEffect, useId, useRef } from 'react';
import {
  isNativeIOSPlatform,
  NativeIOSKit,
  type NativeAlertAction,
  type NativeFloatingBarAction,
  type NativeTopBarItem,
  type NativeTopBarMenuOption,
  type PresentAlertOptions,
  type SetTopBarOptions,
  type ShowFloatingActionBarOptions,
} from 'native-ios-kit';
import { useIsNativeTabBarSuppressed } from './nativeTabBar';

export type {
  NativeAlertAction,
  NativeFloatingBarAction,
  NativeTopBarItem,
  NativeTopBarMenuOption,
  PresentAlertOptions,
  SetTopBarOptions,
  ShowFloatingActionBarOptions,
};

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
let isPrintingSuppressed = false;

let floatingBarSeq = 0;
const floatingBarStack = new Map<string, FloatingBarStackEntry>();
let activeFloatingBarEntry: FloatingBarStackEntry | null = null;
let lastPushedFloatingBarSig: string | null = null;
let floatingBarListenersBound = false;
let globalOverlaySuppressed = false;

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

function bindGlobalTopBarListeners(): void {
  if (topBarListenersBound || !isNativeIOSPlatform()) return;
  topBarListenersBound = true;

  void NativeIOSKit.addListener('topBarItemPressed', ({ itemId }) => {
    if (typeof itemId !== 'string') return;
    activeTopBarEntry?.onItemPress?.(itemId);
  }).catch(() => undefined);

  void NativeIOSKit.addListener('topBarMenuSelected', ({ itemId, optionId }) => {
    if (typeof itemId !== 'string' || typeof optionId !== 'string') return;
    activeTopBarEntry?.onMenuSelect?.(itemId, optionId);
  }).catch(() => undefined);

  if (typeof window !== 'undefined') {
    window.addEventListener('beforeprint', () => {
      isPrintingSuppressed = true;
      syncTopBarNow(true);
      syncFloatingBarNow(true);
    });
    window.addEventListener('afterprint', () => {
      isPrintingSuppressed = false;
      syncTopBarNow(true);
      syncFloatingBarNow(true);
    });
    window.addEventListener('mistake-book:afterprint-restore', () => {
      isPrintingSuppressed = false;
      syncTopBarNow(true);
      syncFloatingBarNow(true);
    });
  }
}

function bindGlobalFloatingBarListeners(): void {
  if (floatingBarListenersBound || !isNativeIOSPlatform()) return;
  floatingBarListenersBound = true;

  void NativeIOSKit.addListener('floatingActionBarPressed', () => {
    activeFloatingBarEntry?.onPress?.();
  }).catch(() => undefined);

  void NativeIOSKit.addListener('floatingActionBarActionPressed', ({ actionId }) => {
    if (typeof actionId !== 'string') return;
    activeFloatingBarEntry?.onActionPress?.(actionId);
  }).catch(() => undefined);

  void NativeIOSKit.addListener('floatingActionBarMenuSelected', ({ optionId }) => {
    if (typeof optionId !== 'string') return;
    activeFloatingBarEntry?.onMenuSelect?.(optionId);
  }).catch(() => undefined);
}

function syncTopBarNow(force = false): void {
  if (!isNativeIOSPlatform()) return;
  const winner = isPrintingSuppressed
    ? null
    : pickTopEntry(
        topBarStack,
        (entry) => !globalOverlaySuppressed || entry.allowWhileTabBarHidden,
      );
  activeTopBarEntry = winner;

  if (!winner) {
    if (force || lastPushedTopBarSig !== null) {
      lastPushedTopBarSig = null;
      void NativeIOSKit.hideTopBar().catch(() => undefined);
    }
    return;
  }

  if (!force && lastPushedTopBarSig === winner.signature) {
    return;
  }
  lastPushedTopBarSig = winner.signature;
  void NativeIOSKit.setTopBar(winner.options).catch(() => undefined);
}

function syncFloatingBarNow(force = false): void {
  if (!isNativeIOSPlatform()) return;
  const winner =
    globalOverlaySuppressed || isPrintingSuppressed ? null : pickTopEntry(floatingBarStack);
  activeFloatingBarEntry = winner;

  if (!winner) {
    if (force || lastPushedFloatingBarSig !== null) {
      lastPushedFloatingBarSig = null;
      void NativeIOSKit.hideFloatingActionBar().catch(() => undefined);
    }
    return;
  }

  if (!force && lastPushedFloatingBarSig === winner.signature) {
    return;
  }
  lastPushedFloatingBarSig = winner.signature;
  void NativeIOSKit.showFloatingActionBar(winner.options).catch(() => undefined);
}

/**
 * 供根组件或 Hook 同步全局模态遮罩抑制状态，任一网页抽屉/弹窗打开时自动收起原生顶栏与悬浮操作栏
 */
export function setNativeOverlaysSuppressed(suppressed: boolean): void {
  if (globalOverlaySuppressed === suppressed) return;
  globalOverlaySuppressed = suppressed;
  syncTopBarNow();
  syncFloatingBarNow();
}

/**
 * 防竞态、支持多层级栈优先级与自动清理的原生 iOS 液态玻璃顶栏 Hook：
 * - 切 Tab、卸载组件或任意全屏网页抽屉/弹窗打开时自动隐藏；
 * - 三级子页（priority 30）卸载后自动平滑恢复二级子页（priority 20）。
 */
export function useNativeTopBar(config: NativeTopBarHookConfig | null): void {
  const isNativeIOS = isNativeIOSPlatform();
  const isOverlaySuppressed = useIsNativeTabBarSuppressed();
  const instanceId = useId();

  const onItemPressRef = useRef(config?.onItemPress);
  onItemPressRef.current = config?.onItemPress;
  const onMenuSelectRef = useRef(config?.onMenuSelect);
  onMenuSelectRef.current = config?.onMenuSelect;

  const optionsPayload: SetTopBarOptions | null = config
    ? {
        leftItems: config.leftItems,
        centerTitle: config.centerTitle,
        centerBadge: config.centerBadge,
        rightItems: config.rightItems,
      }
    : null;
  const priority = config?.priority ?? 10;
  const allowWhileTabBarHidden = Boolean(config?.allowWhileTabBarHidden);
  const serialized = optionsPayload ? JSON.stringify(optionsPayload) : null;

  useEffect(() => {
    if (!isNativeIOS) return;
    bindGlobalTopBarListeners();
    setNativeOverlaysSuppressed(isOverlaySuppressed);
  }, [isNativeIOS, isOverlaySuppressed]);

  useEffect(() => {
    if (!isNativeIOS) return;
    bindGlobalTopBarListeners();

    if (!serialized) {
      topBarStack.delete(instanceId);
      syncTopBarNow();
      return;
    }

    const parsedOptions = JSON.parse(serialized) as SetTopBarOptions;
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
    syncTopBarNow();
  }, [isNativeIOS, instanceId, priority, allowWhileTabBarHidden, serialized]);

  useEffect(() => {
    if (!isNativeIOS) return;
    return () => {
      topBarStack.delete(instanceId);
      syncTopBarNow();
    };
  }, [isNativeIOS, instanceId]);
}

/**
 * 防竞态、支持多模式（save 保存栏 / actions 批量操作栏）与自动清理的原生 iOS 底部悬浮液态玻璃操作栏 Hook
 */
export function useNativeFloatingActionBar(
  config: NativeFloatingBarHookConfig | null,
): void {
  const isNativeIOS = isNativeIOSPlatform();
  const isOverlaySuppressed = useIsNativeTabBarSuppressed();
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

  useEffect(() => {
    if (!isNativeIOS) return;
    bindGlobalTopBarListeners();
    bindGlobalFloatingBarListeners();
    setNativeOverlaysSuppressed(isOverlaySuppressed);
  }, [isNativeIOS, isOverlaySuppressed]);

  useEffect(() => {
    if (!isNativeIOS) return;
    bindGlobalTopBarListeners();
    bindGlobalFloatingBarListeners();

    if (!serialized) {
      floatingBarStack.delete(instanceId);
      syncFloatingBarNow();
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
    syncFloatingBarNow();
  }, [isNativeIOS, instanceId, priority, serialized]);

  useEffect(() => {
    if (!isNativeIOS) return;
    return () => {
      floatingBarStack.delete(instanceId);
      syncFloatingBarNow();
    };
  }, [isNativeIOS, instanceId]);
}

/**
 * 原生 iOS UIAlertController(.alert) 薄封装；非 iOS 平台返回 null 交由网页弹窗处理
 */
export async function presentNativeAlert(
  options: PresentAlertOptions,
): Promise<string | null> {
  if (!isNativeIOSPlatform()) return null;
  try {
    const res = await NativeIOSKit.presentAlert(options);
    return res?.actionId ?? null;
  } catch {
    return null;
  }
}

/**
 * 原生 iOS UIAlertController(.actionSheet) 薄封装；非 iOS 平台返回 null 交由网页抽屉处理
 */
export async function presentNativeActionSheet(
  options: PresentAlertOptions,
): Promise<string | null> {
  if (!isNativeIOSPlatform()) return null;
  try {
    const res = await NativeIOSKit.presentActionSheet(options);
    return res?.actionId ?? null;
  } catch {
    return null;
  }
}
