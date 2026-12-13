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

const pluralRulesCache = new Map<ResolvedLocale, Intl.PluralRules>();

function getPluralRules(locale: ResolvedLocale): Intl.PluralRules | null {
  if (typeof Intl === 'undefined' || typeof Intl.PluralRules !== 'function') {
    return null;
  }
  let cached = pluralRulesCache.get(locale);
  if (!cached) {
    try {
      cached = new Intl.PluralRules(locale);
      pluralRulesCache.set(locale, cached);
    } catch {
      return null;
    }
  }
  return cached;
}

/**
 * 基于 `Intl.PluralRules` 返回数值在目标语言下的复数类别（zero / one / two / few / many / other）
 */
export function selectPluralCategory(
  count: number,
  locale: ResolvedLocale = currentLocale,
): Intl.LDMLPluralRule {
  const safeCount = Number.isFinite(count) ? count : 0;
  const rules = getPluralRules(locale);
  if (rules) {
    return rules.select(safeCount);
  }
  if (locale.toLowerCase().startsWith('zh')) {
    return 'other';
  }
  return Math.abs(safeCount) === 1 ? 'one' : 'other';
}

export type PluralForms = Partial<Record<Intl.LDMLPluralRule, string>> & {
  '=0'?: string;
  '=1'?: string;
  other: string;
};

/**
 * 基于 `Intl.PluralRules` 选择单复数文案（支持 `=0` / `=1` / `one` / `other` 等分支，并将 `#` 替换为数量）
 */
export function formatPlural(
  count: number,
  forms: PluralForms,
  locale: ResolvedLocale = currentLocale,
): string {
  const exactKey = `=${count}` as keyof PluralForms;
  const exactBranch = forms[exactKey];
  const category = selectPluralCategory(count, locale);
  const selected = exactBranch ?? forms[category] ?? forms.other;
  return selected.replace(/#/g, String(count));
}

function findMatchingBrace(input: string, openIndex: number): number {
  let depth = 0;
  for (let i = openIndex; i < input.length; i += 1) {
    const ch = input[i];
    if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        return i;
      }
    }
  }
  return -1;
}

function parsePluralBranches(body: string): Record<string, string> | null {
  const branches: Record<string, string> = {};
  let cursor = 0;
  const len = body.length;

  while (cursor < len) {
    while (cursor < len && /\s/.test(body[cursor])) {
      cursor += 1;
    }
    if (cursor >= len) break;

    const selectorStart = cursor;
    while (cursor < len && !/\s|\{/.test(body[cursor])) {
      cursor += 1;
    }
    const selector = body.slice(selectorStart, cursor);
    if (!selector) return null;

    while (cursor < len && /\s/.test(body[cursor])) {
      cursor += 1;
    }
    if (cursor >= len || body[cursor] !== '{') {
      return null;
    }

    const closeIdx = findMatchingBrace(body, cursor);
    if (closeIdx === -1) {
      return null;
    }
    branches[selector] = body.slice(cursor + 1, closeIdx);
    cursor = closeIdx + 1;
  }

  return typeof branches.other === 'string' ? branches : null;
}

function parseStrictFiniteNumber(rawVal: string | number | boolean | null | undefined): number | null {
  if (typeof rawVal === 'number') {
    return Number.isFinite(rawVal) ? rawVal : null;
  }
  if (typeof rawVal === 'string') {
    const trimmed = rawVal.trim();
    if (!trimmed) return null;
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/**
 * 单遍渲染模板片段：
 * - 对参数值仅输出字面量，绝不再送回模板解析器（杜绝二次递归插值注入）；
 * - 在 ICU plural 分支内将未转义的 `#` 直接替换为当前复数参数值，不再二次扫描其结果。
 */
function interpolate(
  template: string,
  params: TranslationParams | undefined,
  locale: ResolvedLocale,
  hashReplacement?: string,
): string {
  if (!template.includes('{') && (hashReplacement === undefined || !template.includes('#'))) {
    return template;
  }

  let out = '';
  let i = 0;
  while (i < template.length) {
    const ch = template[i];
    if (ch === '#' && hashReplacement !== undefined) {
      out += hashReplacement;
      i += 1;
      continue;
    }
    if (ch !== '{') {
      out += ch;
      i += 1;
      continue;
    }

    const closeIdx = findMatchingBrace(template, i);
    if (closeIdx === -1) {
      out += template.slice(i);
      break;
    }

    const expr = template.slice(i + 1, closeIdx);
    const trimmed = expr.trim();

    if (/^[a-zA-Z0-9_]+$/.test(trimmed)) {
      const val = params ? params[trimmed] : undefined;
      out += val === undefined || val === null ? template.slice(i, closeIdx + 1) : String(val);
      i = closeIdx + 1;
      continue;
    }

    const pluralMatch = trimmed.match(/^([a-zA-Z0-9_]+)\s*,\s*plural\s*,\s*([\s\S]+)$/);
    if (pluralMatch) {
      const paramName = pluralMatch[1];
      const branches = parsePluralBranches(pluralMatch[2]);
      if (branches) {
        const rawVal = params ? params[paramName] : undefined;
        const numericVal = parseStrictFiniteNumber(rawVal);
        let chosen: string;
        if (numericVal !== null) {
          const exactBranch = branches[`=${numericVal}`];
          const category = selectPluralCategory(numericVal, locale);
          chosen = exactBranch ?? branches[category] ?? branches.other;
        } else {
          chosen = branches.other;
        }
        const replacement = rawVal === undefined || rawVal === null ? '' : String(rawVal);
        out += interpolate(chosen, params, locale, replacement);
        i = closeIdx + 1;
        continue;
      }
    }

    out += template.slice(i, closeIdx + 1);
    i = closeIdx + 1;
  }

  return out;
}

export function translateForLocale(
  locale: ResolvedLocale,
  key: TranslationKey,
  params?: TranslationParams,
): string {
  const dict = DICTIONARIES[locale] ?? zhCN;
  const raw = dict[key] ?? zhCN[key] ?? key;
  return interpolate(raw, params, locale);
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
  // 仅声明明确无原生顶栏的主 Tab（设置页与空态拍题页）；
  // 错题本（Tab 1）由常驻预热的 LibraryPage 在真实首帧后通过 cacheOnly: true 写入准确的多语言与文件夹缓存，
  // 避免未渲染前原生提前弹出占位顶栏导致重影。
  const tabTopBarCaches: NativeLocaleConfigOptions['tabTopBarCaches'] = {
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

  const plural = useCallback(
    (count: number, forms: PluralForms) => formatPlural(count, forms, locale),
    [locale],
  );

  return {
    preference,
    locale,
    setPreference: setLocalePreference,
    t: tr,
    plural,
    getSubjectLabel: subjectLabel,
    getLocaleLabel: localeLabel,
  };
}

// 模块初始化时同步一次 <html lang> 与页面标题
applyLocaleToDocument(currentLocale);
