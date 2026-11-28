import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { Capacitor, SystemBars, SystemBarsStyle } from '@capacitor/core';
import {
  isNativeIOSPlatform,
  NativeIOSKit,
  type NativeGlassStyle,
  type SystemGlassPreferences,
} from 'native-ios-kit';

export type ThemeMode = 'system' | 'light' | 'dark';
export type ResolvedTheme = 'light' | 'dark';
export type GlassStyle = NativeGlassStyle;

const STORAGE_KEY = 'mistake_book_theme_mode';
const THEME_EVENT = 'mistake-book-theme-change';
const GLASS_STYLE_STORAGE_KEY = 'mistake_book_glass_style';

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

/**
 * 将主题状态无闪烁同步至根节点与状态栏 meta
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
      meta.setAttribute('content', resolved === 'dark' ? '#05070B' : '#F2F4F8');
    }
  }
  // Android 端同步系统状态栏与手势条图标明暗，避免应用内手动切主题后图标与背景同色
  if (Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android') {
    void SystemBars.setStyle({
      style: resolved === 'dark' ? SystemBarsStyle.Dark : SystemBarsStyle.Light,
    }).catch(() => undefined);
  }
  return resolved;
}

/**
 * 设置并持久化外观模式，同时通知全局监听者
 */
function setThemeMode(mode: ThemeMode): ResolvedTheme {
  try {
    window.localStorage.setItem(STORAGE_KEY, mode);
  } catch {
    // 忽略存储写入异常
  }
  const resolved = applyThemeMode(mode);
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent<ThemeMode>(THEME_EVENT, { detail: mode }));
  }
  return resolved;
}

/**
 * 响应式主题管理 Hook：支持跟随系统变化及多组件实时同步
 */
export function useThemeMode() {
  const [mode, setModeState] = useState<ThemeMode>(() => getStoredThemeMode());
  const [resolvedTheme, setResolvedTheme] = useState<ResolvedTheme>(() =>
    resolveTheme(getStoredThemeMode()),
  );

  useEffect(() => {
    const sync = (nextMode: ThemeMode) => {
      setModeState(nextMode);
      setResolvedTheme(applyThemeMode(nextMode));
    };

    sync(getStoredThemeMode());

    const handleThemeEvent = (e: Event) => {
      const custom = e as CustomEvent<ThemeMode>;
      if (custom.detail) {
        sync(custom.detail);
      }
    };

    const media = window.matchMedia?.('(prefers-color-scheme: dark)');
    const handleMediaChange = () => {
      const currentMode = getStoredThemeMode();
      if (currentMode === 'system') {
        setResolvedTheme(applyThemeMode('system'));
      }
    };

    window.addEventListener(THEME_EVENT, handleThemeEvent);
    media?.addEventListener?.('change', handleMediaChange);

    return () => {
      window.removeEventListener(THEME_EVENT, handleThemeEvent);
      media?.removeEventListener?.('change', handleMediaChange);
    };
  }, []);

  const updateMode = useCallback((nextMode: ThemeMode) => {
    const resolved = setThemeMode(nextMode);
    setModeState(nextMode);
    setResolvedTheme(resolved);
  }, []);

  return {
    mode,
    resolvedTheme,
    isDark: resolvedTheme === 'dark',
    setMode: updateMode,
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
  root.dataset.glassStyle = snapshot.glassStyle;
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
