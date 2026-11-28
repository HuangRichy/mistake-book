export type PaperType = 'a4' | 'b5' | 'thermal58' | 'thermal80';
export type ColumnLayout = 'single' | 'double';
export type FontSizeLevel = 'sm' | 'md' | 'lg';
export type SpaceMode = 'per_question' | 'global';
export type SpaceStyle = 'blank' | 'dotted';
export type AnalysisPosition = 'hidden' | 'inline' | 'end';

export interface PaperSpec {
  id: PaperType;
  label: string;
  subLabel: string;
  widthMm: number;
  heightMm: number;
  marginMm: number;
  contentWidthMm: number;
  contentHeightMm: number;
  colGapMm: number;
  pageSizeCss: string;
  pageMarginCss: string;
  isThermal: boolean;
  cssClass: string;
}

export const PAPER_SPECS: Record<PaperType, PaperSpec> = {
  a4: {
    id: 'a4',
    label: 'A4',
    subLabel: '210mm',
    widthMm: 210,
    heightMm: 297,
    marginMm: 12,
    contentWidthMm: 186,
    contentHeightMm: 273,
    colGapMm: 7,
    pageSizeCss: '210mm 297mm',
    pageMarginCss: '12mm',
    isThermal: false,
    cssClass: 'paper-a4',
  },
  b5: {
    id: 'b5',
    label: 'B5',
    subLabel: '176mm',
    widthMm: 176,
    heightMm: 250,
    marginMm: 10,
    contentWidthMm: 156,
    contentHeightMm: 230,
    colGapMm: 7,
    pageSizeCss: '176mm 250mm',
    pageMarginCss: '10mm',
    isThermal: false,
    cssClass: 'paper-b5',
  },
  thermal80: {
    id: 'thermal80',
    label: '热敏 80',
    subLabel: '80mm',
    widthMm: 80,
    heightMm: 0,
    marginMm: 3,
    contentWidthMm: 74,
    contentHeightMm: 0,
    colGapMm: 0,
    pageSizeCss: '80mm auto',
    pageMarginCss: '3mm',
    isThermal: true,
    cssClass: 'paper-thermal80',
  },
  thermal58: {
    id: 'thermal58',
    label: '热敏 58',
    subLabel: '58mm',
    widthMm: 58,
    heightMm: 0,
    marginMm: 2,
    contentWidthMm: 54,
    contentHeightMm: 0,
    colGapMm: 0,
    pageSizeCss: '58mm auto',
    pageMarginCss: '2mm',
    isThermal: true,
    cssClass: 'paper-thermal58',
  },
};

export interface PersistedPrintSettings {
  paperType: PaperType;
  columnLayout: ColumnLayout;
  fontSize: FontSizeLevel;
  spaceMode: SpaceMode;
  spaceStyle: SpaceStyle;
  globalSpaceMm: number;
  analysisPosition: AnalysisPosition;
  showUserNote: boolean;
  docTitle: string;
}

const PRINT_SETTINGS_STORAGE_KEY = 'mistake_book_print_settings_v1';

const DEFAULT_PRINT_SETTINGS: PersistedPrintSettings = {
  paperType: 'a4',
  columnLayout: 'single',
  fontSize: 'md',
  spaceMode: 'per_question',
  spaceStyle: 'dotted',
  globalSpaceMm: 30,
  analysisPosition: 'end',
  showUserNote: true,
  docTitle: '错题巩固练习卷',
};

export function loadPrintSettings(): PersistedPrintSettings {
  try {
    const raw = window.localStorage.getItem(PRINT_SETTINGS_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_PRINT_SETTINGS };
    const parsed = JSON.parse(raw) as Partial<PersistedPrintSettings>;
    const paperType: PaperType =
      parsed.paperType && parsed.paperType in PAPER_SPECS
        ? parsed.paperType
        : DEFAULT_PRINT_SETTINGS.paperType;
    const columnLayout: ColumnLayout =
      parsed.columnLayout === 'double' && !PAPER_SPECS[paperType].isThermal
        ? 'double'
        : 'single';
    const fontSize: FontSizeLevel =
      parsed.fontSize === 'sm' || parsed.fontSize === 'md' || parsed.fontSize === 'lg'
        ? parsed.fontSize
        : DEFAULT_PRINT_SETTINGS.fontSize;
    const spaceMode: SpaceMode =
      parsed.spaceMode === 'global' || parsed.spaceMode === 'per_question'
        ? parsed.spaceMode
        : DEFAULT_PRINT_SETTINGS.spaceMode;
    const spaceStyle: SpaceStyle =
      parsed.spaceStyle === 'blank' || parsed.spaceStyle === 'dotted'
        ? parsed.spaceStyle
        : DEFAULT_PRINT_SETTINGS.spaceStyle;
    const globalSpaceMm =
      typeof parsed.globalSpaceMm === 'number' && Number.isFinite(parsed.globalSpaceMm)
        ? Math.min(100, Math.max(0, Math.round(parsed.globalSpaceMm)))
        : DEFAULT_PRINT_SETTINGS.globalSpaceMm;
    const analysisPosition: AnalysisPosition =
      parsed.analysisPosition === 'hidden' ||
      parsed.analysisPosition === 'inline' ||
      parsed.analysisPosition === 'end'
        ? parsed.analysisPosition
        : DEFAULT_PRINT_SETTINGS.analysisPosition;
    const showUserNote =
      typeof parsed.showUserNote === 'boolean'
        ? parsed.showUserNote
        : DEFAULT_PRINT_SETTINGS.showUserNote;
    const docTitle =
      typeof parsed.docTitle === 'string'
        ? parsed.docTitle
        : DEFAULT_PRINT_SETTINGS.docTitle;

    return {
      paperType,
      columnLayout,
      fontSize,
      spaceMode,
      spaceStyle,
      globalSpaceMm,
      analysisPosition,
      showUserNote,
      docTitle,
    };
  } catch {
    return { ...DEFAULT_PRINT_SETTINGS };
  }
}

export function savePrintSettings(settings: PersistedPrintSettings): void {
  try {
    window.localStorage.setItem(PRINT_SETTINGS_STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // 忽略隐私模式或存储受限
  }
}

export interface PrintPageSheet {
  kind: 'questions' | 'answers';
  showHeader: boolean;
  columns: number[][];
}

/**
 * 贪心装箱分页器：
 * 双栏模式下先顺序填满左栏，再填满右栏，满页自动开启下一页，彻底避免 CSS column-count 跨页乱序与截断
 */
function packSectionIntoSheets(
  kind: 'questions' | 'answers',
  itemHeightsPx: number[],
  columnCount: 1 | 2,
  firstPageBodyHeightPx: number,
  normalPageBodyHeightPx: number,
): PrintPageSheet[] {
  if (itemHeightsPx.length === 0) return [];

  const createEmptyColumns = (): number[][] =>
    columnCount === 2 ? [[], []] : [[]];

  const sheets: PrintPageSheet[] = [];
  let currentSheet: PrintPageSheet = {
    kind,
    showHeader: true,
    columns: createEmptyColumns(),
  };
  let colIdx = 0;
  let usedHeightPx = 0;
  let colCapacityPx = Math.max(80, firstPageBodyHeightPx);

  for (let i = 0; i < itemHeightsPx.length; i += 1) {
    const itemHeight = Math.max(1, itemHeightsPx[i]);

    // 当前栏已有内容且放入该题会超出栏高时，先切右栏（双栏模式），右栏满则开启下一页
    if (usedHeightPx > 0 && usedHeightPx + itemHeight > colCapacityPx) {
      if (colIdx + 1 < columnCount) {
        colIdx += 1;
        usedHeightPx = 0;
      } else {
        sheets.push(currentSheet);
        currentSheet = {
          kind,
          showHeader: false,
          columns: createEmptyColumns(),
        };
        colIdx = 0;
        usedHeightPx = 0;
        colCapacityPx = Math.max(80, normalPageBodyHeightPx);
      }
    }

    currentSheet.columns[colIdx].push(i);
    usedHeightPx += itemHeight;
  }

  sheets.push(currentSheet);
  return sheets;
}

export interface BuildSheetsInput {
  questionHeightsPx: number[];
  answerHeightsPx: number[];
  columnCount: 1 | 2;
  contentHeightPx: number;
  docHeaderHeightPx: number;
  answersHeaderHeightPx: number;
  footerHeightPx: number;
  safetyMarginPx: number;
}

/**
 * 基于真实渲染测量高度生成显式 A4 / B5 分页列表（题面页 + 独立卷尾解析页）
 */
export function buildExplicitPrintSheets(input: BuildSheetsInput): PrintPageSheet[] {
  const {
    questionHeightsPx,
    answerHeightsPx,
    columnCount,
    contentHeightPx,
    docHeaderHeightPx,
    answersHeaderHeightPx,
    footerHeightPx,
    safetyMarginPx,
  } = input;

  const normalBodyPx = Math.max(
    120,
    contentHeightPx - footerHeightPx - safetyMarginPx,
  );
  const firstQuestionBodyPx = Math.max(100, normalBodyPx - docHeaderHeightPx);

  const questionSheets = packSectionIntoSheets(
    'questions',
    questionHeightsPx,
    columnCount,
    firstQuestionBodyPx,
    normalBodyPx,
  );

  if (answerHeightsPx.length === 0) {
    return questionSheets;
  }

  const firstAnswerBodyPx = Math.max(100, normalBodyPx - answersHeaderHeightPx);
  const answerSheets = packSectionIntoSheets(
    'answers',
    answerHeightsPx,
    columnCount,
    firstAnswerBodyPx,
    normalBodyPx,
  );

  return [...questionSheets, ...answerSheets];
}

/**
 * 序列化分页结构用于去重比对，避免测量回调触发无意义的重复渲染
 */
export function serializePrintSheets(sheets: PrintPageSheet[]): string {
  return sheets
    .map(
      (s) =>
        `${s.kind}:${s.showHeader ? 1 : 0}:${s.columns.map((col) => col.join(',')).join('|')}`,
    )
    .join(';');
}

/**
 * 检测并等比缩放超出栏宽的 KaTeX 公式（含块级 .katex-display 与行内 .katex），
 * 防止双栏窄列或热敏纸下长公式右侧被裁切
 */
export function fitOverflowingKatex(rootEl: HTMLElement | null): void {
  if (!rootEl) return;

  // 先重置所有旧缩放样式，再按最新栏宽重新计算
  const displayBlocks = rootEl.querySelectorAll<HTMLElement>('.katex-display');
  displayBlocks.forEach((el) => {
    el.style.transform = '';
    el.style.transformOrigin = '';
    el.style.marginTop = '';
    el.style.marginBottom = '';
    el.style.width = '';
  });

  const inlineBlocks = rootEl.querySelectorAll<HTMLElement>('.print-question-body .katex');
  inlineBlocks.forEach((el) => {
    if (el.closest('.katex-display')) return;
    el.style.transform = '';
    el.style.transformOrigin = '';
    el.style.display = '';
  });

  // 1) 块级公式：测量内部 .katex 真实宽度与容器可用宽度
  displayBlocks.forEach((el) => {
    const body = el.closest<HTMLElement>('.print-question-body') ?? el.parentElement;
    if (!body) return;
    const availableWidth = body.clientWidth;
    if (availableWidth <= 0) return;

    const innerKatex = el.querySelector<HTMLElement>('.katex');
    const contentWidth = Math.max(
      el.scrollWidth,
      innerKatex ? innerKatex.scrollWidth : 0,
    );

    if (contentWidth > availableWidth + 1) {
      const scale = Math.max(0.42, (availableWidth - 2) / contentWidth);
      const origHeight = el.offsetHeight;
      el.style.width = `${contentWidth}px`;
      el.style.transformOrigin = 'left center';
      el.style.transform = `scale(${scale})`;
      if (origHeight > 0) {
        const halfShrinkPx = Math.floor((origHeight * (1 - scale)) / 2);
        if (halfShrinkPx > 0) {
          el.style.marginTop = `-${halfShrinkPx}px`;
          el.style.marginBottom = `-${halfShrinkPx}px`;
        }
      }
    }
  });

  // 2) 行内超长公式：仅当单个行内公式宽度超过整栏宽度时等比缩放
  inlineBlocks.forEach((el) => {
    if (el.closest('.katex-display')) return;
    const body = el.closest<HTMLElement>('.print-question-body');
    if (!body) return;
    const availableWidth = body.clientWidth;
    if (availableWidth <= 0) return;

    const contentWidth = el.scrollWidth;
    if (contentWidth > availableWidth + 1) {
      const scale = Math.max(0.45, (availableWidth - 2) / contentWidth);
      el.style.display = 'inline-block';
      el.style.transformOrigin = 'left center';
      el.style.transform = `scale(${scale})`;
    }
  });
}
