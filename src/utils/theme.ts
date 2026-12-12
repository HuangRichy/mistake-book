import { useEffect, useSyncExternalStore } from 'react';
import { Capacitor, SystemBars, SystemBarsStyle } from '@capacitor/core';
import {
  isNativeIOSPlatform,
  NativeIOSKit,
  type NativeGlassStyle,
  type SystemGlassPreferences,
} from 'native-ios-kit';
import { harmonySetSystemBarStyle, isNativeHarmonyPlatform } from './harmonyBridge';
import {
  isAndroidDesignPlatform,
  isHarmonyDesignPlatform,
  subscribePlatform,
} from './platform';

export type ThemeMode = 'system' | 'light' | 'dark';
export type ResolvedTheme = 'light' | 'dark';
export type GlassStyle = NativeGlassStyle;

const STORAGE_KEY = 'mistake_book_theme_mode';
const GLASS_STYLE_STORAGE_KEY = 'mistake_book_glass_style';

interface ThemeSnapshot {
  mode: ThemeMode;
  resolvedTheme: ResolvedTheme;
}

/**
 * 读取本地持久化的外观模式
 */
function getStoredThemeMode(): ThemeMode {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (raw === 'light' || raw === 'dark' || raw === 'system') {
      return raw;
    }
  } catch {
    // 忽略隐私模式或存储受限
  }
  return 'system';
}

/**
 * 解析当前生效的浅色/深色主题
 */
function resolveTheme(mode: ThemeMode): ResolvedTheme {
  if (mode === 'dark') return 'dark';
  if (mode === 'light') return 'light';
  const prefersDark =
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-color-scheme: dark)').matches;
  return prefersDark ? 'dark' : 'light';
}

let lastAppliedNativeTheme: ResolvedTheme | null = null;

function syncAndroidSystemBars(resolved: ResolvedTheme, force = false): void {
  if (!(Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android')) {
    return;
  }
  if (!force && lastAppliedNativeTheme === resolved) {
    return;
  }
  lastAppliedNativeTheme = resolved;
  const style = resolved === 'dark' ? SystemBarsStyle.Dark : SystemBarsStyle.Light;
  // 同时同步状态栏与手势导航条图标明暗，确保 Android 11–16 Edge-to-Edge 深浅反色一致
  void SystemBars.setStyle({ style }).catch(() => undefined);
}

/**
 * 将主题状态无闪烁同步至根节点与状态栏 meta（原生状态栏桥接按值去重，避免重复跨桥调用）
 */
function applyThemeMode(mode: ThemeMode): ResolvedTheme {
  const resolved = resolveTheme(mode);
  if (typeof document !== 'undefined') {
    const root = document.documentElement;
    root.dataset.theme = resolved;
    root.dataset.themeMode = mode;
    root.classList.toggle('dark', resolved === 'dark');

    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) {
      if (isAndroidDesignPlatform()) {
        meta.setAttribute('content', resolved === 'dark' ? '#111318' : '#F8F9FF');
      } else if (isHarmonyDesignPlatform()) {
        meta.setAttribute('content', resolved === 'dark' ? '#000000' : '#F1F3F5');
      } else {
        meta.setAttribute('content', resolved === 'dark' ? '#000000' : '#F2F2F7');
      }
    }
  }
  // HarmonyOS / Android 端同步系统状态栏与手势条图标明暗，仅在实际变更时调用原生桥接
  if (isNativeHarmonyPlatform() && lastAppliedNativeTheme !== resolved) {
    lastAppliedNativeTheme = resolved;
    harmonySetSystemBarStyle(resolved === 'dark');
  } else {
    syncAndroidSystemBars(resolved);
  }
  return resolved;
}

const initialThemeMode = getStoredThemeMode();
let themeSnapshot: ThemeSnapshot = {
  mode: initialThemeMode,
  resolvedTheme: resolveTheme(initialThemeMode),
};

const themeListeners = new Set<() => void>();
let themeBridgeRefCount = 0;
let teardownThemeBridge: (() => void) | null = null;

function commitThemeMode(nextMode: ThemeMode, persist: boolean): ResolvedTheme {
  if (persist) {
    try {
      window.localStorage.setItem(STORAGE_KEY, nextMode);
    } catch {
      // 忽略存储写入异常
    }
  }
  const resolved = applyThemeMode(nextMode);
  if (
    themeSnapshot.mode === nextMode &&
    themeSnapshot.resolvedTheme === resolved
  ) {
    return resolved;
  }
  themeSnapshot = { mode: nextMode, resolvedTheme: resolved };
  themeListeners.forEach((listener) => listener());
  return resolved;
}

/**
 * 设置并持久化外观模式，通过模块级单例统一通知所有订阅组件
 */
export function setThemeModePreference(mode: ThemeMode): void {
  commitThemeMode(mode, true);
}

function startThemeBridge(): () => void {
  commitThemeMode(getStoredThemeMode(), false);

  const media =
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-color-scheme: dark)')
      : null;

  const handleMediaChange = () => {
    if (themeSnapshot.mode === 'system') {
      commitThemeMode('system', false);
    }
  };

  const handleVisibilityChange = () => {
    if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
      const resolved = resolveTheme(themeSnapshot.mode);
      if (isNativeHarmonyPlatform()) {
        harmonySetSystemBarStyle(resolved === 'dark');
      } else {
        syncAndroidSystemBars(resolved, true);
      }
    }
  };

  const unsubPlatform = subscribePlatform(() => {
    applyThemeMode(themeSnapshot.mode);
    applyGlassPreferencesToDom(glassSnapshot);
  });

  media?.addEventListener?.('change', handleMediaChange);
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', handleVisibilityChange);
  }
  return () => {
    unsubPlatform();
    media?.removeEventListener?.('change', handleMediaChange);
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    }
  };
}

function subscribeThemeMode(listener: () => void): () => void {
  themeListeners.add(listener);
  return () => {
    themeListeners.delete(listener);
  };
}

function getThemeSnapshot(): ThemeSnapshot {
  return themeSnapshot;
}

const SERVER_THEME_SNAPSHOT: ThemeSnapshot = {
  mode: 'system',
  resolvedTheme: 'light',
};

function getServerThemeSnapshot(): ThemeSnapshot {
  return SERVER_THEME_SNAPSHOT;
}

/**
 * 响应式主题管理 Hook（模块级单例，单次切主题仅触发一次 DOM 同步与原生桥接）
 */
export function useThemeMode() {
  const snapshot = useSyncExternalStore(
    subscribeThemeMode,
    getThemeSnapshot,
    getServerThemeSnapshot,
  );

  useEffect(() => {
    themeBridgeRefCount += 1;
    if (themeBridgeRefCount === 1) {
      teardownThemeBridge = startThemeBridge();
    }
    return () => {
      themeBridgeRefCount = Math.max(0, themeBridgeRefCount - 1);
      if (themeBridgeRefCount === 0 && teardownThemeBridge) {
        teardownThemeBridge();
        teardownThemeBridge = null;
      }
    };
  }, []);

  return {
    mode: snapshot.mode,
    resolvedTheme: snapshot.resolvedTheme,
    isDark: snapshot.resolvedTheme === 'dark',
    setMode: setThemeModePreference,
  };
}

// ==================== 液态玻璃质感 & 系统透明度无障碍联动 ====================

export interface GlassPreferencesSnapshot {
  glassStyle: GlassStyle;
  reduceTransparency: boolean;
  increaseContrast: boolean;
}

function getStoredGlassStyle(): GlassStyle {
  try {
    const raw = window.localStorage.getItem(GLASS_STYLE_STORAGE_KEY);
    if (raw === 'regular' || raw === 'clear') {
      return raw;
    }
  } catch {
    // 忽略隐私模式或存储受限
  }
  return 'clear';
}

function readCssReduceTransparency(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-transparency: reduce)').matches
  );
}

function readCssIncreaseContrast(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-contrast: more)').matches
  );
}

let cssReduceTransparency = readCssReduceTransparency();
let cssIncreaseContrast = readCssIncreaseContrast();
let nativeReduceTransparency = false;
let nativeIncreaseContrast = false;

let glassSnapshot: GlassPreferencesSnapshot = {
  glassStyle: getStoredGlassStyle(),
  reduceTransparency: cssReduceTransparency,
  increaseContrast: cssIncreaseContrast,
};

const glassListeners = new Set<() => void>();
let glassBridgeRefCount = 0;
let teardownGlassBridge: (() => void) | null = null;

function applyGlassPreferencesToDom(snapshot: GlassPreferencesSnapshot): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  if (!isAndroidDesignPlatform() && !isHarmonyDesignPlatform()) {
    root.dataset.glassStyle = snapshot.glassStyle;
  } else {
    delete root.dataset.glassStyle;
  }
  root.classList.toggle('reduce-transparency', snapshot.reduceTransparency);
  root.classList.toggle('increase-contrast', snapshot.increaseContrast);
}

function updateGlassSnapshot(nextPartial?: { glassStyle?: GlassStyle }): void {
  const nextStyle = nextPartial?.glassStyle ?? glassSnapshot.glassStyle;
  const nextReduce = cssReduceTransparency || nativeReduceTransparency;
  const nextContrast = cssIncreaseContrast || nativeIncreaseContrast;

  if (
    glassSnapshot.glassStyle === nextStyle &&
    glassSnapshot.reduceTransparency === nextReduce &&
    glassSnapshot.increaseContrast === nextContrast
  ) {
    applyGlassPreferencesToDom(glassSnapshot);
    return;
  }

  glassSnapshot = {
    glassStyle: nextStyle,
    reduceTransparency: nextReduce,
    increaseContrast: nextContrast,
  };
  applyGlassPreferencesToDom(glassSnapshot);
  glassListeners.forEach((listener) => listener());
}

/**
 * 切换并持久化液态玻璃质感（'clear' 极致通透 / 'regular' 标准），同步给 CSS 与原生 iOS 底栏
 */
export function setGlassStylePreference(nextStyle: GlassStyle): void {
  const normalized: GlassStyle = nextStyle === 'regular' ? 'regular' : 'clear';
  try {
    window.localStorage.setItem(GLASS_STYLE_STORAGE_KEY, normalized);
  } catch {
    // 忽略存储写入异常
  }

  updateGlassSnapshot({ glassStyle: normalized });

  if (isNativeIOSPlatform()) {
    void NativeIOSKit.setGlassStyle({ style: normalized }).catch(() => undefined);
  }
}

function startGlassBridge(): () => void {
  cssReduceTransparency = readCssReduceTransparency();
  cssIncreaseContrast = readCssIncreaseContrast();
  updateGlassSnapshot({ glassStyle: getStoredGlassStyle() });

  const reduceMedia =
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-reduced-transparency: reduce)')
      : null;
  const contrastMedia =
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-contrast: more)')
      : null;

  const handleReduceMedia = () => {
    cssReduceTransparency = Boolean(reduceMedia?.matches);
    updateGlassSnapshot();
  };
  const handleContrastMedia = () => {
    cssIncreaseContrast = Boolean(contrastMedia?.matches);
    updateGlassSnapshot();
  };

  reduceMedia?.addEventListener?.('change', handleReduceMedia);
  contrastMedia?.addEventListener?.('change', handleContrastMedia);

  let disposed = false;
  let removeNativeListener: (() => Promise<void>) | null = null;

  if (isNativeIOSPlatform()) {
    const applyNativePrefs = (prefs?: Partial<SystemGlassPreferences>) => {
      if (disposed || !prefs) return;
      if (typeof prefs.reduceTransparency === 'boolean') {
        nativeReduceTransparency = prefs.reduceTransparency;
      }
      if (typeof prefs.increaseContrast === 'boolean') {
        nativeIncreaseContrast = prefs.increaseContrast;
      }
      updateGlassSnapshot();
    };

    void NativeIOSKit.setGlassStyle({ style: glassSnapshot.glassStyle }).catch(
      () => undefined,
    );

    void NativeIOSKit.getSystemGlassPreferences()
      .then((prefs) => applyNativePrefs(prefs))
      .catch(() => undefined);

    void NativeIOSKit.addListener('systemGlassPreferencesChanged', (prefs) => {
      applyNativePrefs(prefs);
    })
      .then((handle) => {
        if (disposed) {
          void handle.remove();
        } else {
          removeNativeListener = () => handle.remove();
        }
      })
      .catch(() => undefined);
  }

  return () => {
    disposed = true;
    reduceMedia?.removeEventListener?.('change', handleReduceMedia);
    contrastMedia?.removeEventListener?.('change', handleContrastMedia);
    if (removeNativeListener) {
      void removeNativeListener().catch(() => undefined);
      removeNativeListener = null;
    }
  };
}

function subscribeGlassPreferences(listener: () => void): () => void {
  glassListeners.add(listener);
  return () => {
    glassListeners.delete(listener);
  };
}

function getGlassPreferencesSnapshot(): GlassPreferencesSnapshot {
  return glassSnapshot;
}

const SERVER_GLASS_SNAPSHOT: GlassPreferencesSnapshot = {
  glassStyle: 'clear',
  reduceTransparency: false,
  increaseContrast: false,
};

function getServerGlassPreferencesSnapshot(): GlassPreferencesSnapshot {
  return SERVER_GLASS_SNAPSHOT;
}

/**
 * 响应式液态玻璃偏好 Hook：
 * - 使用稳定快照引用（状态未变时返回完全相同引用），杜绝 useSyncExternalStore 重渲染循环
 * - 自动联动系统「降低透明度 / 增强对比度」（原生 UIAccessibility 桥接 + CSS 媒体查询双保险）
 */
export function useGlassPreferences() {
  const snapshot = useSyncExternalStore(
    subscribeGlassPreferences,
    getGlassPreferencesSnapshot,
    getServerGlassPreferencesSnapshot,
  );

  useEffect(() => {
    glassBridgeRefCount += 1;
    if (glassBridgeRefCount === 1) {
      teardownGlassBridge = startGlassBridge();
    }
    return () => {
      glassBridgeRefCount = Math.max(0, glassBridgeRefCount - 1);
      if (glassBridgeRefCount === 0 && teardownGlassBridge) {
        teardownGlassBridge();
        teardownGlassBridge = null;
      }
    };
  }, []);

  return {
    glassStyle: snapshot.glassStyle,
    reduceTransparency: snapshot.reduceTransparency,
    increaseContrast: snapshot.increaseContrast,
    setGlassStyle: setGlassStylePreference,
  };
}
