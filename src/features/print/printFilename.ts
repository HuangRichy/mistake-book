import { getResolvedLocale, translateForLocale, type ResolvedLocale } from '../../i18n';

export const PDF_FILENAME_TEMPLATE_STORAGE_KEY = 'mistake_book_pdf_filename_template_v1';
export const DEFAULT_PDF_FILENAME_TEMPLATE = '{folder}-{title}-{date}';

export type PdfFilenameTokenKey =
  | 'folder'
  | 'title'
  | 'subject'
  | 'date'
  | 'dateCompact'
  | 'count';

export interface PdfFilenameTokenDef {
  key: PdfFilenameTokenKey;
  token: string;
}

export const PDF_FILENAME_TOKENS: readonly PdfFilenameTokenDef[] = [
  { key: 'folder', token: '{folder}' },
  { key: 'title', token: '{title}' },
  { key: 'subject', token: '{subject}' },
  { key: 'date', token: '{date}' },
  { key: 'dateCompact', token: '{dateCompact}' },
  { key: 'count', token: '{count}' },
] as const;

export interface PdfFilenamePresetDef {
  id: 'default' | 'subjectDate' | 'compactCount' | 'underscoreFull';
  template: string;
}

export const PDF_FILENAME_PRESETS: readonly PdfFilenamePresetDef[] = [
  { id: 'default', template: '{folder}-{title}-{date}' },
  { id: 'subjectDate', template: '{title}-{subject}-{date}' },
  { id: 'compactCount', template: '{dateCompact}-{folder}-{title}-{count}' },
  { id: 'underscoreFull', template: '{folder}_{subject}_{count}_{date}' },
] as const;

export interface PdfFilenameContext {
  /** 单一文件夹名（未分类或跨文件夹时传空字符串或 undefined） */
  folder?: string | null;
  /** 卷面标题或练习集类型词 */
  title?: string | null;
  /** 单一本地化学科名（多学科或未分类时传空字符串或 undefined） */
  subject?: string | null;
  /** 日期字符串（YYYY-MM-DD）；未传时自动使用今天 */
  date?: string | null;
  /** 题目数量 */
  count?: number;
  /** 界面语言（用于格式化题数与回退标题） */
  locale?: ResolvedLocale;
}

export interface BuildPdfFilenameOptions {
  /** 是否自动确保以 `.pdf` 结尾（默认 true；用于浏览器 window.print / Android 打印任务名时可传 false 避免 .pdf.pdf） */
  includeExtension?: boolean;
  /** 自定义回退名称（当模板渲染与 title 均为空时使用） */
  fallbackName?: string;
}

const templateListeners = new Set<() => void>();

export function loadPdfFilenameTemplate(): string {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      const stored = window.localStorage.getItem(PDF_FILENAME_TEMPLATE_STORAGE_KEY);
      if (typeof stored === 'string' && stored.trim().length > 0) {
        return stored;
      }
    }
  } catch {
    // 忽略隐私模式或存储受限
  }
  return DEFAULT_PDF_FILENAME_TEMPLATE;
}

export function savePdfFilenameTemplate(template: string): string {
  const normalized = template.trim().length > 0 ? template : DEFAULT_PDF_FILENAME_TEMPLATE;
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(PDF_FILENAME_TEMPLATE_STORAGE_KEY, normalized);
    }
  } catch {
    // 忽略隐私模式或存储受限
  }
  templateListeners.forEach((listener) => listener());
  return normalized;
}

export function subscribePdfFilenameTemplate(listener: () => void): () => void {
  templateListeners.add(listener);
  return () => {
    templateListeners.delete(listener);
  };
}

function getLocalTodayIsoDate(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function normalizeDateToken(rawDate?: string | null): { iso: string; compact: string } {
  const trimmed = (rawDate ?? '').trim();
  const match = trimmed.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/);
  if (match) {
    const y = match[1];
    const m = match[2].padStart(2, '0');
    const d = match[3].padStart(2, '0');
    return { iso: `${y}-${m}-${d}`, compact: `${y}${m}${d}` };
  }
  const compactMatch = trimmed.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (compactMatch) {
    const [, y, m, d] = compactMatch;
    return { iso: `${y}-${m}-${d}`, compact: `${y}${m}${d}` };
  }
  const today = getLocalTodayIsoDate();
  return { iso: today, compact: today.replace(/-/g, '') };
}

/**
 * 净化单个片段中的文件系统非法字符与控制字符
 */
function sanitizeFilenameFragment(raw: string): string {
  return raw
    .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 格式化导出 PDF 文件名：
 * 1. 支持 `{folder}`、`{title}`、`{subject}`、`{date}`、`{dateCompact}`、`{count}` 占位符与自由字面量；
 * 2. 当 `{folder}` 或 `{subject}` 为空时智能折叠相邻的 `-` / `_` / 空格与空括号，并剔除首尾残留分隔符；
 * 3. 净化文件系统非法字符（`/ \ : * ? " < > |`）并规范 `.pdf` 后缀。
 */
export function buildPdfExportFilename(
  template: string | null | undefined,
  context: PdfFilenameContext,
  options: BuildPdfFilenameOptions = {},
): string {
  const includeExtension = options.includeExtension ?? true;
  const locale = context.locale ?? getResolvedLocale();
  const activeTemplate =
    typeof template === 'string' && template.trim().length > 0
      ? template.trim()
      : DEFAULT_PDF_FILENAME_TEMPLATE;

  const { iso: dateIso, compact: dateCompact } = normalizeDateToken(context.date);
  const safeCount =
    typeof context.count === 'number' && Number.isFinite(context.count) && context.count >= 0
      ? Math.round(context.count)
      : 0;
  const countLabel =
    safeCount > 0
      ? translateForLocale(locale, 'print.filename.countValue', { count: safeCount })
      : '';

  const fallbackTitle =
    sanitizeFilenameFragment(context.title ?? '') ||
    sanitizeFilenameFragment(options.fallbackName ?? '') ||
    sanitizeFilenameFragment(translateForLocale(locale, 'print.defaultDocTitle')) ||
    'mistake-book';

  const tokenValues: Record<PdfFilenameTokenKey, string> = {
    folder: sanitizeFilenameFragment(context.folder ?? ''),
    title: fallbackTitle,
    subject: sanitizeFilenameFragment(context.subject ?? ''),
    date: dateIso,
    dateCompact,
    count: sanitizeFilenameFragment(countLabel),
  };

  // 先去掉用户误手写的末尾 .pdf，方便统一清理分隔符后再规范补齐
  const strippedTemplate = activeTemplate.replace(/\.pdf$/i, '');

  // 使用哨兵标记记录空变量位置，便于精准折叠紧邻空变量的重复分隔符而不破坏用户有意书写的文字
  const EMPTY_SENTINEL = '\uE000';
  let rendered = strippedTemplate.replace(
    /\{(folder|title|subject|date|dateCompact|count)\}/g,
    (_match, key: PdfFilenameTokenKey) => {
      const val = tokenValues[key];
      return val.length > 0 ? val : EMPTY_SENTINEL;
    },
  );

  // 清除仅包裹空变量的空括号（如 `[{folder}]`、`({subject})`、`【{folder}】`）
  rendered = rendered
    .replace(/\[\s*\uE000+\s*\]/g, EMPTY_SENTINEL)
    .replace(/\(\s*\uE000+\s*\)/g, EMPTY_SENTINEL)
    .replace(/（\s*\uE000+\s*）/g, EMPTY_SENTINEL)
    .replace(/【\s*\uE000+\s*】/g, EMPTY_SENTINEL);

  // 合并空变量两侧相邻分隔符：如 `A - <empty> - B` -> `A - B`，`<empty>-B` -> `B`，`A-<empty>` -> `A`
  const SEP_CLASS = '[\\-_\\s·—–]';
  rendered = rendered
    .replace(new RegExp(`(${SEP_CLASS}+)\\uE000+(${SEP_CLASS}+)`, 'g'), '$1')
    .replace(new RegExp(`^${SEP_CLASS}*\\uE000+${SEP_CLASS}*`, 'g'), '')
    .replace(new RegExp(`${SEP_CLASS}*\\uE000+${SEP_CLASS}*$`, 'g'), '')
    .replace(/\uE000+/g, '');

  // 净化非法文件系统字符并折叠连续分隔符与连续点号
  let cleaned = rendered
    .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, ' ')
    .replace(/-{2,}/g, '-')
    .replace(/_{2,}/g, '_')
    .replace(/\s{2,}/g, ' ')
    .replace(/\s*-\s*-\s*/g, '-')
    .replace(/\s*_\s*_\s*/g, '_')
    .replace(/[-_]+\s*[-_]+/g, (m) => (m.includes('_') && !m.includes('-') ? '_' : '-'))
    .replace(/\.{2,}/g, '.')
    .replace(/^[\s\-_·—–.]+|[\s\-_·—–.]+$/g, '')
    .trim();

  if (!cleaned) {
    cleaned = fallbackTitle;
  }

  // 控制最大基础文件名长度，兼容各端文件系统与分享面板
  if (cleaned.length > 96) {
    cleaned = cleaned.slice(0, 96).replace(/[\s\-_·—–.]+$/g, '') || fallbackTitle;
  }

  return includeExtension ? `${cleaned}.pdf` : cleaned;
}
