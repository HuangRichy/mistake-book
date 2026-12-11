export type ResolvedLocale = 'zh-CN' | 'zh-HK' | 'zh-TW' | 'en-US';

export type LocalePreference = 'auto' | ResolvedLocale;

export type TranslationParams = Record<string, string | number>;
