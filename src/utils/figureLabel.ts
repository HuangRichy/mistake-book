import type { TranslationKey } from '../i18n';

/**
 * 将底层技术插图 ID（如 FIG_0 / FIG_1）映射为面向用户的自然语言显示标签：
 * - 单图：题目配图 / Figure
 * - 多图：配图 1 / 配图 2 …
 * 底层 Markdown `{{FIG_0}}` 数据存储与替换逻辑保持不变。
 */
export function formatFigureDisplayLabel(
  index: number,
  total: number,
  t: (key: TranslationKey, params?: Record<string, string | number>) => string,
): string {
  if (total <= 1) {
    return t('figure.labelSingle');
  }
  return t('figure.labelIndexed', { index: Math.max(1, index + 1) });
}
