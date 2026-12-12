import { useSyncExternalStore } from 'react';
import { Capacitor } from '@capacitor/core';
import { isNativeHarmonyPlatform } from './harmonyBridge';

export type DesignPlatform = 'ios' | 'android' | 'harmony' | 'web';

const PLATFORM_OVERRIDE_STORAGE_KEY = 'mistake_book_platform_override';

const VALID_PLATFORMS = new Set<DesignPlatform>(['ios', 'android', 'harmony', 'web']);

function isDesignPlatform(value: string | null | undefined): value is DesignPlatform {
  return typeof value === 'string' && VALID_PLATFORMS.has(value as DesignPlatform);
}

/**
 * 解析当前真实的原生宿主运行平台（不受开发/调试覆写影响，供原生桥接与硬件能力判断使用）。
 * 检测优先级：鸿蒙原生桥接 → Capacitor iOS → Capacitor Android → Web
 */
export function detectNativePlatform(): DesignPlatform {
  if (isNativeHarmonyPlatform()) {
    return 'harmony';
  }
  try {
    if (Capacitor.isNativePlatform()) {
      const capPlatform = Capacitor.getPlatform();
      if (capPlatform === 'ios') return 'ios';
      if (capPlatform === 'android') return 'android';
    }
  } catch {
    // 忽略非 Capacitor 环境异常
  }
  return 'web';
}

/**
 * 读取开发/调试期平台覆写（URL 参数 `?platform=android|ios|harmony|web|auto` 优先于 localStorage）。
 */
function readPlatformOverride(): DesignPlatform | null {
  if (typeof window === 'undefined') return null;

  try {
    const params = new URLSearchParams(window.location.search);
    const queryParam = params.get('platform')?.trim().toLowerCase();
    if (queryParam === 'auto' || queryParam === 'reset') {
      try {
        window.localStorage.removeItem(PLATFORM_OVERRIDE_STORAGE_KEY);
      } catch {
        // 忽略存储受限
      }
      return null;
    }
    if (isDesignPlatform(queryParam)) {
      return queryParam;
    }
  } catch {
    // 忽略非法 URL
  }

  try {
    const stored = window.localStorage.getItem(PLATFORM_OVERRIDE_STORAGE_KEY)?.trim().toLowerCase();
    if (isDesignPlatform(stored)) {
      return stored;
    }
  } catch {
    // 忽略隐私模式或存储受限
  }

  return null;
}

/**
 * 解析当前生效的设计系统平台标识（支持开发/调试期通过 URL 参数或 localStorage 覆写预览）。
 */
export function resolveDesignPlatform(): DesignPlatform {
  return readPlatformOverride() ?? detectNativePlatform();
}

let currentPlatform: DesignPlatform = resolveDesignPlatform();
const platformListeners = new Set<() => void>();

/**
 * 将平台标识同步写入 `<html data-platform="...">`，确保 CSS 多平台视觉隔离层生效。
 */
export function syncPlatformAttribute(platform: DesignPlatform = resolveDesignPlatform()): DesignPlatform {
  currentPlatform = platform;
  if (typeof document !== 'undefined') {
    const root = document.documentElement;
    if (root.dataset.platform !== platform) {
      root.dataset.platform = platform;
    }
  }
  return platform;
}

/**
 * 初始化平台标记（在 React 挂载前及运行时调用，确保与 index.html 首屏脚本一致）。
 */
export function initPlatform(): DesignPlatform {
  return syncPlatformAttribute(resolveDesignPlatform());
}

/**
 * 开发/调试期动态覆写视觉平台（传入 null 清除覆写并恢复自动检测）。
 */
export function setPlatformOverride(next: DesignPlatform | null): DesignPlatform {
  if (typeof window !== 'undefined') {
    try {
      if (next && isDesignPlatform(next)) {
        window.localStorage.setItem(PLATFORM_OVERRIDE_STORAGE_KEY, next);
      } else {
        window.localStorage.removeItem(PLATFORM_OVERRIDE_STORAGE_KEY);
      }
    } catch {
      // 忽略存储受限
    }
  }
  const resolved = syncPlatformAttribute(resolveDesignPlatform());
  platformListeners.forEach((listener) => listener());
  return resolved;
}

export function getDesignPlatform(): DesignPlatform {
  return currentPlatform;
}

export function isAndroidDesignPlatform(): boolean {
  return currentPlatform === 'android';
}

export function isHarmonyDesignPlatform(): boolean {
  return currentPlatform === 'harmony';
}

export function subscribePlatform(listener: () => void): () => void {
  platformListeners.add(listener);
  return () => {
    platformListeners.delete(listener);
  };
}

function getPlatformSnapshot(): DesignPlatform {
  return currentPlatform;
}

function getServerPlatformSnapshot(): DesignPlatform {
  return 'web';
}

/**
 * 响应式读取当前生效的设计系统平台（支持调试期覆写实时刷新）。
 */
export function useDesignPlatform(): DesignPlatform {
  return useSyncExternalStore(
    subscribePlatform,
    getPlatformSnapshot,
    getServerPlatformSnapshot,
  );
}

/**
 * 判断当前是否启用 Android Material 3 设计系统。
 */
export function useIsAndroidM3(): boolean {
  return useDesignPlatform() === 'android';
}

/**
 * 判断当前是否启用 HarmonyOS Design 设计系统（含真机与 ?platform=harmony 预览）。
 */
export function useIsHarmonyDesign(): boolean {
  return useDesignPlatform() === 'harmony';
}

// 模块加载时立即同步 <html data-platform>
syncPlatformAttribute(currentPlatform);
