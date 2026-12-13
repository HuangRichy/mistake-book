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

const MAX_TEMPLATE_INPUT_CHARS = 512;
const MAX_FILENAME_UTF8_BYTES = 200;
const PDF_EXT_BYTES = 4; // ".pdf"
const MAX_BASE_FILENAME_UTF8_BYTES = MAX_FILENAME_UTF8_BYTES - PDF_EXT_BYTES;

// C0/C1 控制字符与 Unicode Bidi 双向控制符（含 RLO \u202E 等防文件名欺骗）
const CONTROL_AND_BIDI_RE =
  /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

// Windows 保留设备名（大小写无关，包含带扩展名的 CON.txt / lpt1.pdf）
const WINDOWS_RESERVED_NAME_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i;

function utf8ByteLengthOfCodePoint(cp: number): number {
  if (cp <= 0x7f) return 1;
  if (cp <= 0x7ff) return 2;
  if (cp <= 0xffff) return 3;
  return 4;
}

/**
 * 按 UTF-8 字节预算在 Unicode 码点边界安全截断，绝不劈断 UTF-16 代理对，避免 POSIX ENAMETOOLONG
 */
export function truncateUtf8Safe(input: string, maxBytes: number): string {
  if (maxBytes <= 0 || !input) return '';
  let used = 0;
  let out = '';
  for (const ch of input) {
    const cp = ch.codePointAt(0) ?? 0;
    const bytes = utf8ByteLengthOfCodePoint(cp);
    if (used + bytes > maxBytes) {
      break;
    }
    out += ch;
    used += bytes;
  }
  return out;
}

/**
 * 净化单个片段中的文件系统非法字符、控制字符与 Bidi 控制符
 */
function sanitizeFilenameFragment(raw: string): string {
  return raw
    .slice(0, MAX_TEMPLATE_INPUT_CHARS)
    .replace(CONTROL_AND_BIDI_RE, '')
    .replace(/[\\/:*?"<>|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function guardWindowsReservedName(baseName: string): string {
  if (!baseName) return baseName;
  if (WINDOWS_RESERVED_NAME_RE.test(baseName)) {
    return `_${baseName}`;
  }
  return baseName;
}

/**
 * 格式化导出 PDF 文件名：
 * 1. 支持 `{folder}`、`{title}`、`{subject}`、`{date}`、`{dateCompact}`、`{count}` 占位符与自由字面量；
 * 2. 当 `{folder}` 或 `{subject}` 为空时智能折叠相邻的 `-` / `_` / 空格与空括号，并剔除首尾残留分隔符；
 * 3. 过滤 `\0`、C0/C1 及 Bidi 控制符与非法字符，屏蔽 Windows 保留设备名，按 UTF-8 字节预算（≤ 200 字节）在码点边界安全截断并规范 `.pdf` 后缀。
 */
export function buildPdfExportFilename(
  template: string | null | undefined,
  context: PdfFilenameContext,
  options: BuildPdfFilenameOptions = {},
): string {
  const includeExtension = options.includeExtension ?? true;
  const locale = context.locale ?? getResolvedLocale();
  const boundedRaw =
    typeof template === 'string'
      ? template.slice(0, MAX_TEMPLATE_INPUT_CHARS).replace(CONTROL_AND_BIDI_RE, '')
      : '';
  const activeTemplate =
    boundedRaw.trim().length > 0 ? boundedRaw.trim() : DEFAULT_PDF_FILENAME_TEMPLATE;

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

  // 净化非法文件系统字符、控制符并折叠连续分隔符与连续点号
  let cleaned = rendered
    .replace(CONTROL_AND_BIDI_RE, '')
    .replace(/[\\/:*?"<>|]/g, ' ')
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

  cleaned = guardWindowsReservedName(cleaned);

  // 按 UTF-8 字节预算在码点边界安全截断（总长度含 `.pdf` 严格 ≤ 200 UTF-8 字节）
  cleaned = truncateUtf8Safe(cleaned, MAX_BASE_FILENAME_UTF8_BYTES)
    .replace(/[\s\-_·—–.]+$/g, '')
    .trim();

  if (!cleaned) {
    cleaned = truncateUtf8Safe(guardWindowsReservedName(fallbackTitle), MAX_BASE_FILENAME_UTF8_BYTES) || 'mistake-book';
  } else {
    cleaned = guardWindowsReservedName(cleaned);
    cleaned = truncateUtf8Safe(cleaned, MAX_BASE_FILENAME_UTF8_BYTES).replace(/[\s\-_·—–.]+$/g, '').trim() || 'mistake-book';
  }

  return includeExtension ? `${cleaned}.pdf` : cleaned;
}
