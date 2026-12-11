import { useCallback, useSyncExternalStore } from 'react';
import type { NativeLocaleConfigOptions } from '../utils/nativeIOSKit';
import enUS from './locales/en-US';
import zhCN, { type TranslationKey } from './locales/zh-CN';
import zhHK from './locales/zh-HK';
import zhTW from './locales/zh-TW';
import type { LocalePreference, ResolvedLocale, TranslationParams } from './types';

export type { LocalePreference, ResolvedLocale, TranslationKey, TranslationParams };

export const LOCALE_STORAGE_KEY = 'mistake_book_locale';

export const SUPPORTED_RESOLVED_LOCALES: readonly ResolvedLocale[] = [
  'zh-CN',
  'zh-HK',
  'zh-TW',
  'en-US',
] as const;

export const LOCALE_PREFERENCES: readonly LocalePreference[] = [
  'auto',
  'zh-CN',
  'zh-HK',
  'zh-TW',
  'en-US',
] as const;

const DICTIONARIES: Record<ResolvedLocale, Record<TranslationKey, string>> = {
  'zh-CN': zhCN,
  'zh-HK': zhHK,
  'zh-TW': zhTW,
  'en-US': enUS,
};

function isValidPreference(raw: string | null): raw is LocalePreference {
  return (
    raw === 'auto' ||
    raw === 'zh-CN' ||
    raw === 'zh-HK' ||
    raw === 'zh-TW' ||
    raw === 'en-US'
  );
}

/**
 * 将浏览器 / 系统语言标签映射至受支持的 4 个语言区域；
 * 无法匹配时统一缺省回退至 `zh-CN`。
 */
export function resolveSystemLocale(): ResolvedLocale {
  if (typeof navigator === 'undefined') {
    return 'zh-CN';
  }
  const candidates: string[] = [];
  if (Array.isArray(navigator.languages)) {
    for (const item of navigator.languages) {
      if (typeof item === 'string' && item.trim()) {
        candidates.push(item.trim());
      }
    }
  }
  if (typeof navigator.language === 'string' && navigator.language.trim()) {
    candidates.push(navigator.language.trim());
  }

  for (const raw of candidates) {
    const lower = raw.toLowerCase().replace(/_/g, '-');
    if (
      lower === 'zh-hk' ||
      lower === 'zh-mo' ||
      lower.startsWith('zh-hant-hk') ||
      lower.startsWith('zh-hant-mo')
    ) {
      return 'zh-HK';
    }
    if (
      lower === 'zh-tw' ||
      lower === 'zh-hant' ||
      lower.startsWith('zh-hant-')
    ) {
      return 'zh-TW';
    }
    if (lower.startsWith('zh')) {
      return 'zh-CN';
    }
    if (lower.startsWith('en')) {
      return 'en-US';
    }
  }
  return 'zh-CN';
}

function readStoredPreference(): LocalePreference {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      const stored = window.localStorage.getItem(LOCALE_STORAGE_KEY);
      if (isValidPreference(stored)) {
        return stored;
      }
    }
  } catch {
    // 隐私模式或存储受限时安全回退
  }
  return 'auto';
}

function resolvePreference(pref: LocalePreference): ResolvedLocale {
  return pref === 'auto' ? resolveSystemLocale() : pref;
}

interface LocaleStateSnapshot {
  preference: LocalePreference;
  locale: ResolvedLocale;
}

let currentPreference: LocalePreference = readStoredPreference();
let currentLocale: ResolvedLocale = resolvePreference(currentPreference);
let currentSnapshot: LocaleStateSnapshot = {
  preference: currentPreference,
  locale: currentLocale,
};

const listeners = new Set<() => void>();
let languageListenerBound = false;

function emitLocaleChange(): void {
  currentSnapshot = {
    preference: currentPreference,
    locale: currentLocale,
  };
  applyLocaleToDocument(currentLocale);
  listeners.forEach((listener) => listener());
}

function bindSystemLanguageListener(): void {
  if (languageListenerBound || typeof window === 'undefined') return;
  languageListenerBound = true;
  window.addEventListener('languagechange', () => {
    if (currentPreference !== 'auto') return;
    const next = resolveSystemLocale();
    if (next !== currentLocale) {
      currentLocale = next;
      emitLocaleChange();
    }
  });
}

export function applyLocaleToDocument(locale: ResolvedLocale = currentLocale): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  root.lang = locale;
  root.dataset.locale = locale;
  const nextTitle = translateForLocale(locale, 'app.documentTitle');
  if (document.title !== nextTitle) {
    document.title = nextTitle;
  }
}

export function getLocalePreference(): LocalePreference {
  return currentPreference;
}

export function getResolvedLocale(): ResolvedLocale {
  return currentLocale;
}

export function setLocalePreference(nextPref: LocalePreference): void {
  if (!isValidPreference(nextPref)) return;
  const nextResolved = resolvePreference(nextPref);
  const changed = nextPref !== currentPreference || nextResolved !== currentLocale;
  currentPreference = nextPref;
  currentLocale = nextResolved;
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(LOCALE_STORAGE_KEY, nextPref);
    }
  } catch {
    // 忽略持久化配额受限
  }
  if (changed) {
    emitLocaleChange();
  } else {
    applyLocaleToDocument(currentLocale);
  }
}

function subscribeLocale(listener: () => void): () => void {
  bindSystemLanguageListener();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getLocaleSnapshot(): LocaleStateSnapshot {
  return currentSnapshot;
}

function interpolate(template: string, params?: TranslationParams): string {
  if (!params) return template;
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (match, key: string) => {
    const val = params[key];
    return val === undefined || val === null ? match : String(val);
  });
}

export function translateForLocale(
  locale: ResolvedLocale,
  key: TranslationKey,
  params?: TranslationParams,
): string {
  const dict = DICTIONARIES[locale] ?? zhCN;
  const raw = dict[key] ?? zhCN[key] ?? key;
  return interpolate(raw, params);
}

/**
 * 独立翻译函数（供 Store、Service、Adapter 等非 React 上下文使用）
 */
export function t(key: TranslationKey, params?: TranslationParams): string {
  return translateForLocale(currentLocale, key, params);
}

const CANONICAL_SUBJECT_KEYS: Record<string, TranslationKey> = {
  全部: 'subject.all',
  数学: 'subject.math',
  物理: 'subject.physics',
  化学: 'subject.chemistry',
  英语: 'subject.english',
  语文: 'subject.chinese',
  生物: 'subject.biology',
  地理: 'subject.geography',
  历史: 'subject.history',
  政治: 'subject.politics',
  其他: 'subject.other',
  未分类: 'subject.uncategorized',
};

/**
 * 将数据库持久化的标准学科名映射为当前界面语言标签；
 * 绝不改写数据库原始值，未知自定义学科原样透传。
 */
export function getSubjectLabel(
  rawSubject: string,
  locale: ResolvedLocale = currentLocale,
): string {
  const key = CANONICAL_SUBJECT_KEYS[rawSubject];
  return key ? translateForLocale(locale, key) : rawSubject;
}

export function getLocaleDisplayName(
  pref: LocalePreference,
  locale: ResolvedLocale = currentLocale,
): string {
  switch (pref) {
    case 'auto':
      return translateForLocale(locale, 'locale.auto');
    case 'zh-CN':
      return translateForLocale(locale, 'locale.zhCN');
    case 'zh-HK':
      return translateForLocale(locale, 'locale.zhHK');
    case 'zh-TW':
      return translateForLocale(locale, 'locale.zhTW');
    case 'en-US':
      return translateForLocale(locale, 'locale.enUS');
  }
}

/**
 * 构造下发至 iOS 原生插件与鸿蒙桥接的本地化配置：
 * - 更新原生 UITabBar 标签；
 * - 预置 Tab 1（错题本）基础原生顶栏缓存与 Tab 2（设置）空顶栏缓存，实现首次切 Tab 同帧零延迟展示；
 * - 更新原生 Alert 默认确认按钮、悬浮栏默认按钮、灵动岛/锁屏实时活动默认模板与到期提醒通知文案。
 */
export function buildNativeLocaleConfig(
  locale: ResolvedLocale = currentLocale,
  options?: { hasCapturePages?: boolean },
): NativeLocaleConfigOptions {
  const tr = (key: TranslationKey) => translateForLocale(locale, key);
  const tabTopBarCaches: NativeLocaleConfigOptions['tabTopBarCaches'] = {
    '1': {
      leftItems: [
        {
          id: 'folder_menu',
          title: tr('library.allQuestions'),
          icon: 'folder',
          menu: [
            {
              id: '__all__',
              title: tr('library.allQuestions'),
              icon: 'folder',
              checked: true,
            },
          ],
        },
      ],
      rightItems: [
        { id: 'select_toggle', title: tr('common.select') },
        { id: 'print', icon: 'printer' },
      ],
    },
    '2': null,
  };
  if (options && !options.hasCapturePages) {
    tabTopBarCaches['0'] = null;
  }

  return {
    locale,
    tabTitles: [
      tr('app.tab.capture'),
      tr('app.tab.library'),
      tr('app.tab.settings'),
    ],
    defaultAlertOkTitle: tr('common.ok'),
    defaultSaveButtonTitle: tr('common.saveToBook'),
    liveActivity: {
      defaultSingleTitle: tr('captureStore.liveActivity.singleTitle'),
      defaultBatchTitle: tr('captureStore.liveActivity.batchTitle'),
      runningSingleSummary: tr('captureStore.liveActivity.runningSingle'),
      runningBatchSummary: tr('captureStore.liveActivity.runningBatch'),
      progressSummary: tr('captureStore.liveActivity.progressSummary'),
      completedSummary: tr('captureStore.liveActivity.completedSummary'),
      failedSummary: tr('captureStore.liveActivity.failedSummary'),
      endedSummary: tr('captureStore.liveActivity.endedSummary'),
      badgeCompleted: tr('captureStore.liveActivity.badgeCompleted'),
      badgeFailed: tr('captureStore.liveActivity.badgeFailed'),
      badgePages: tr('captureStore.liveActivity.badgePages'),
      compactCount: tr('captureStore.liveActivity.compactCount'),
      lockScreenCount: tr('captureStore.liveActivity.lockScreenCount'),
      expandedCount: tr('captureStore.liveActivity.expandedCount'),
    },
    expiryReminders: {
      title48h: tr('signingService.reminder48hTitle'),
      body48h: tr('signingService.reminder48hBody'),
      title12h: tr('signingService.reminder12hTitle'),
      body12h: tr('signingService.reminder12hBody'),
    },
    tabTopBarCaches,
  };
}

export function useI18n() {
  const { preference, locale } = useSyncExternalStore(
    subscribeLocale,
    getLocaleSnapshot,
    getLocaleSnapshot,
  );

  const tr = useCallback(
    (key: TranslationKey, params?: TranslationParams) =>
      translateForLocale(locale, key, params),
    [locale],
  );

  const subjectLabel = useCallback(
    (rawSubject: string) => getSubjectLabel(rawSubject, locale),
    [locale],
  );

  const localeLabel = useCallback(
    (pref: LocalePreference) => getLocaleDisplayName(pref, locale),
    [locale],
  );

  return {
    preference,
    locale,
    setPreference: setLocalePreference,
    t: tr,
    getSubjectLabel: subjectLabel,
    getLocaleLabel: localeLabel,
  };
}

// 模块初始化时同步一次 <html lang> 与页面标题
applyLocaleToDocument(currentLocale);
