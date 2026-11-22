import { useCallback, useEffect, useState } from 'react';

export type ThemeMode = 'system' | 'light' | 'dark';
export type ResolvedTheme = 'light' | 'dark';

const STORAGE_KEY = 'mistake_book_theme_mode';
const THEME_EVENT = 'mistake-book-theme-change';

/**
 * 读取本地持久化的外观模式
 */
export function getStoredThemeMode(): ThemeMode {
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
export function resolveTheme(mode: ThemeMode): ResolvedTheme {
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
export function applyThemeMode(mode: ThemeMode): ResolvedTheme {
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
  return resolved;
}

/**
 * 设置并持久化外观模式，同时通知全局监听者
 */
export function setThemeMode(mode: ThemeMode): ResolvedTheme {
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
