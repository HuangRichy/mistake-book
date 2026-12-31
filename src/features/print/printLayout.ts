export type PaperType = 'a4' | 'b5' | 'thermal58' | 'thermal80';
export type ColumnLayout = 'single' | 'double';
export type FontSizeLevel = 'mini' | 'small' | 'normal' | 'large' | 'max';
export type SpaceMode = 'per_question' | 'global';
export type SpaceStyle = 'blank' | 'dotted';
export type AnalysisPosition = 'hidden' | 'inline' | 'end';

/** CSS 标准物理换算系数：96 CSS px = 25.4 mm */
export const CSS_PX_PER_MM = 96 / 25.4;

/** 将物理毫米尺寸转换为 CSS 像素宽度/高度 */
export function mmToPx(mm: number): number {
  return mm * CSS_PX_PER_MM;
}

/** 5 档大跨度打印字号选项（用于排版参数分段器展示） */
export const FONT_SIZE_OPTIONS = [
  { value: 'mini' as const, label: 'Mini', subLabel: '7.5pt' },
  { value: 'small' as const, label: '小', subLabel: '8.5pt' },
  { value: 'normal' as const, label: '标准', subLabel: '9.5pt' },
  { value: 'large' as const, label: '大', subLabel: '11pt' },
  { value: 'max' as const, label: 'Max', subLabel: '12.5pt' },
] as const;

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
    pageMarginCss: '0',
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
    pageMarginCss: '0',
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
    pageMarginCss: '0',
    isThermal: true,
    cssClass: 'paper-thermal80',
  },
  thermal58: {
    id: 'thermal58',
    label: '热敏 58',
    subLabel: '58mm',
    widthMm: 58,
    heightMm: 0,
    marginMm: 3,
    contentWidthMm: 52,
    contentHeightMm: 0,
    colGapMm: 0,
    pageSizeCss: '58mm auto',
    pageMarginCss: '0',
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
  fontSize: 'normal',
  spaceMode: 'per_question',
  spaceStyle: 'dotted',
  globalSpaceMm: 30,
  analysisPosition: 'end',
  showUserNote: true,
  docTitle: '',
};

/**
 * 兼容旧版 localStorage 中 3 档字号（sm/md/lg）与新版 5 档字号
 */
function normalizeFontSizeLevel(raw: unknown): FontSizeLevel {
  switch (raw) {
    case 'mini':
    case 'small':
    case 'normal':
    case 'large':
    case 'max':
      return raw;
    case 'sm':
      return 'small';
    case 'md':
      return 'normal';
    case 'lg':
      return 'large';
    default:
      return DEFAULT_PRINT_SETTINGS.fontSize;
  }
}

export function loadPrintSettings(): PersistedPrintSettings {
  try {
    const raw = window.localStorage.getItem(PRINT_SETTINGS_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_PRINT_SETTINGS };
    const parsed = JSON.parse(raw) as Partial<PersistedPrintSettings> & {
      fontSize?: unknown;
    };
    const paperType: PaperType =
      parsed.paperType && parsed.paperType in PAPER_SPECS
        ? parsed.paperType
        : DEFAULT_PRINT_SETTINGS.paperType;
    const columnLayout: ColumnLayout =
      parsed.columnLayout === 'double' && !PAPER_SPECS[paperType].isThermal
        ? 'double'
        : 'single';
    const fontSize: FontSizeLevel = normalizeFontSizeLevel(parsed.fontSize);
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
    const rawTitle =
      typeof parsed.docTitle === 'string'
        ? parsed.docTitle
        : DEFAULT_PRINT_SETTINGS.docTitle;
    const defaultPrintTitles = new Set([
      '错题巩固练习卷',
      '錯題鞏固練習卷',
      'Mistake Practice Sheet',
    ]);
    const docTitle = defaultPrintTitles.has(rawTitle) ? '' : rawTitle;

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

export interface PrintSplitSlice {
  itemIndex: number;
  partIndex: number;
  blockStart: number;
  blockEnd: number;
  includeHead: boolean;
  includeAnswerSpace: boolean;
  includeInlineAnalysis: boolean;
}

export interface SplittableItemSpec {
  headHeightPx: number;
  cardChromeHeightPx: number;
  blockHeightsPx: number[];
  answerSpaceHeightPx: number;
  inlineAnalysisHeightPx: number;
}

export interface PrintPageSheet {
  kind: 'questions' | 'answers';
  showHeader: boolean;
  columns: number[][];
  /** 当单页内包含被拆分的超长题/解析片段时，按列与 columns 1:1 对应存储切片元数据 */
  columnSlices?: Array<Array<PrintSplitSlice | null>>;
  /** 当单题真实高度（或不可再拆分的单个子块）超过整个普通页单栏可用高度时标记为 true */
  isOversized?: boolean;
}

/**
 * 贪心装箱分页器：
 * - 双栏模式下先顺序填满左栏，再填满右栏，满页自动开启下一页，彻底避免 CSS column-count 跨页乱序与截断；
 * - 尾距精确对齐：放置当前题时仅校验题身高度（不含自身作为末题会被移除的 margin-bottom），放置后仅在后面还有题时累加 gapPx；
 * - 若单题真实高度超过可用栏高且具备可拆分子块 spec（>= 2 个单元），按块贪心拆分为真实固定高度多页（isOversized: false），避免预览 1 页、导出 PDF 把页脚挤到第 2 页；
 * - 若无 spec 或单个不可拆分单元仍超页高，则退回 isOversized: true。
 */
function packSectionIntoSheets(
  kind: 'questions' | 'answers',
  itemHeightsPx: number[],
  columnCount: 1 | 2,
  firstPageBodyHeightPx: number,
  normalPageBodyHeightPx: number,
  itemGapsPx?: number[],
  splitSpecs?: Record<number, SplittableItemSpec>,
): PrintPageSheet[] {
  if (itemHeightsPx.length === 0) return [];

  const createEmptyColumns = (): number[][] =>
    columnCount === 2 ? [[], []] : [[]];
  const createEmptySlices = (): Array<Array<PrintSplitSlice | null>> =>
    columnCount === 2 ? [[], []] : [[]];
  const hasAnyItem = (sheet: PrintPageSheet): boolean =>
    sheet.columns.some((col) => col.length > 0);

  const firstCap = Math.max(80, firstPageBodyHeightPx);
  const normalCap = Math.max(80, normalPageBodyHeightPx);
  // 异常 0px / NaN 测量兜底高度：防止沙箱意外折叠（如导出态 display:none）时将全部题目当成 1px 挤入第 1 页左栏
  const invalidHeightFallbackPx = Math.max(96, Math.round(normalCap * 0.36));

  const sheets: PrintPageSheet[] = [];
  let currentSheet: PrintPageSheet = {
    kind,
    showHeader: true,
    columns: createEmptyColumns(),
  };
  let currentSlices = createEmptySlices();
  let currentSheetHasSplit = false;
  let colIdx = 0;
  let usedHeightPx = 0;
  let colCapacityPx = firstCap;

  const finalizeCurrentSheet = () => {
    if (currentSheetHasSplit) {
      currentSheet.columnSlices = currentSlices;
    }
    sheets.push(currentSheet);
  };

  const openNextSheet = () => {
    if (hasAnyItem(currentSheet)) {
      finalizeCurrentSheet();
    }
    currentSheet = {
      kind,
      showHeader: false,
      columns: createEmptyColumns(),
    };
    currentSlices = createEmptySlices();
    currentSheetHasSplit = false;
    colIdx = 0;
    usedHeightPx = 0;
    colCapacityPx = normalCap;
  };

  const advanceColumnOrSheet = () => {
    if (colIdx + 1 < columnCount) {
      colIdx += 1;
      usedHeightPx = 0;
    } else {
      openNextSheet();
    }
  };

  const pushWholeItem = (idx: number, heightPx: number, gapPx: number) => {
    currentSheet.columns[colIdx].push(idx);
    currentSlices[colIdx].push(null);
    usedHeightPx += heightPx + gapPx;
  };

  const pushSplitSlice = (slice: PrintSplitSlice, sliceHeightPx: number, gapAfterPx: number) => {
    currentSheet.columns[colIdx].push(slice.itemIndex);
    currentSlices[colIdx].push(slice);
    currentSheetHasSplit = true;
    usedHeightPx += sliceHeightPx + gapAfterPx;
  };

  const countSplittableUnits = (spec: SplittableItemSpec | undefined): number => {
    if (!spec) return 0;
    return (
      spec.blockHeightsPx.length +
      (spec.answerSpaceHeightPx > 0 ? 1 : 0) +
      (spec.inlineAnalysisHeightPx > 0 ? 1 : 0)
    );
  };

  const packSplittableItem = (
    itemIndex: number,
    spec: SplittableItemSpec,
    gapPx: number,
  ) => {
    type Unit =
      | { kind: 'block'; blockIdx: number; heightPx: number }
      | { kind: 'answerSpace'; heightPx: number }
      | { kind: 'inlineAnalysis'; heightPx: number };

    const units: Unit[] = [];
    for (let b = 0; b < spec.blockHeightsPx.length; b += 1) {
      const bh = spec.blockHeightsPx[b];
      units.push({
        kind: 'block',
        blockIdx: b,
        heightPx: Number.isFinite(bh) && bh > 0 ? bh : 0,
      });
    }
    if (spec.answerSpaceHeightPx > 0) {
      units.push({ kind: 'answerSpace', heightPx: spec.answerSpaceHeightPx });
    }
    if (spec.inlineAnalysisHeightPx > 0) {
      units.push({ kind: 'inlineAnalysis', heightPx: spec.inlineAnalysisHeightPx });
    }

    const headH = Math.max(0, spec.headHeightPx);
    const chromeH = Math.max(0, spec.cardChromeHeightPx);

    // 若当前栏已有题，且连首段（标题 + 第一个子块 + 卡片底衬）都放不下，先换栏/换页
    if (
      usedHeightPx > 0 &&
      usedHeightPx + headH + units[0].heightPx + chromeH > colCapacityPx
    ) {
      advanceColumnOrSheet();
    }

    let unitCursor = 0;
    let partIndex = 0;

    while (unitCursor < units.length) {
      const includeHead = partIndex === 0;
      const baseOverhead = (includeHead ? headH : 0) + chromeH;
      const firstUnit = units[unitCursor];

      // 首页空栏若首段最小单元仍超首页容量但不超普通页容量，且首页已有其他题，则顺延到下一页
      if (
        usedHeightPx === 0 &&
        currentSheet.showHeader &&
        baseOverhead + firstUnit.heightPx > colCapacityPx &&
        baseOverhead + firstUnit.heightPx <= normalCap &&
        hasAnyItem(currentSheet)
      ) {
        openNextSheet();
      }

      const available = Math.max(0, colCapacityPx - usedHeightPx);
      let sliceHeight = baseOverhead;
      let blockStart = spec.blockHeightsPx.length;
      let blockEnd = spec.blockHeightsPx.length;
      let hasBlock = false;
      let includeAnswerSpace = false;
      let includeInlineAnalysis = false;
      let sliceUnitCount = 0;
      let singleUnitOversized = false;

      while (unitCursor < units.length) {
        const unit = units[unitCursor];
        const nextHeight = sliceHeight + unit.heightPx;
        if (sliceUnitCount > 0 && nextHeight > available) {
          break;
        }
        if (sliceUnitCount === 0 && nextHeight > available) {
          // 单个不可再拆分的子块超过整栏可用高度 -> 允许该页退化为 isOversized
          singleUnitOversized = true;
        }

        sliceHeight = nextHeight;
        sliceUnitCount += 1;
        if (unit.kind === 'block') {
          if (!hasBlock) {
            blockStart = unit.blockIdx;
            hasBlock = true;
          }
          blockEnd = unit.blockIdx + 1;
        } else if (unit.kind === 'answerSpace') {
          includeAnswerSpace = true;
        } else if (unit.kind === 'inlineAnalysis') {
          includeInlineAnalysis = true;
        }
        unitCursor += 1;

        if (singleUnitOversized) {
          break;
        }
      }

      if (singleUnitOversized) {
        currentSheet.isOversized = true;
      }

      const isLastSlice = unitCursor >= units.length;
      pushSplitSlice(
        {
          itemIndex,
          partIndex,
          blockStart: hasBlock ? blockStart : spec.blockHeightsPx.length,
          blockEnd: hasBlock ? blockEnd : spec.blockHeightsPx.length,
          includeHead,
          includeAnswerSpace,
          includeInlineAnalysis,
        },
        sliceHeight,
        isLastSlice ? gapPx : 0,
      );

      partIndex += 1;
      if (!isLastSlice) {
        advanceColumnOrSheet();
      }
    }
  };

  for (let i = 0; i < itemHeightsPx.length; i += 1) {
    const rawHeight = itemHeightsPx[i];
    const itemHeight =
      Number.isFinite(rawHeight) && rawHeight > 0
        ? Math.max(1, rawHeight)
        : invalidHeightFallbackPx;
    const rawGap = itemGapsPx?.[i] ?? 0;
    const gapPx = Number.isFinite(rawGap) && rawGap > 0 ? rawGap : 0;
    const spec = splitSpecs?.[i];
    const canSplit = countSplittableUnits(spec) >= 2;

    // 情况 1：单题真实高度超过整个普通页单栏可用高度
    if (itemHeight > normalCap) {
      if (canSplit && spec) {
        packSplittableItem(i, spec, gapPx);
        continue;
      }

      const isBlankFirstPage =
        sheets.length === 0 && currentSheet.showHeader && !hasAnyItem(currentSheet);
      if (isBlankFirstPage) {
        pushWholeItem(i, itemHeight, gapPx);
        currentSheet.isOversized = true;
        finalizeCurrentSheet();
      } else {
        if (hasAnyItem(currentSheet)) {
          finalizeCurrentSheet();
        }
        const oversizedColumns = createEmptyColumns();
        oversizedColumns[0].push(i);
        sheets.push({
          kind,
          showHeader: false,
          columns: oversizedColumns,
          isOversized: true,
        });
      }

      currentSheet = {
        kind,
        showHeader: false,
        columns: createEmptyColumns(),
      };
      currentSlices = createEmptySlices();
      currentSheetHasSplit = false;
      colIdx = 0;
      usedHeightPx = 0;
      colCapacityPx = normalCap;
      continue;
    }

    // 情况 2：当前栏已有内容且放入该题会超出栏高 -> 先切右栏（双栏模式），右栏满则开启新普通页
    if (usedHeightPx > 0 && usedHeightPx + itemHeight > colCapacityPx) {
      advanceColumnOrSheet();
    }

    // 情况 3：首页空栏（含刚切到首页右栏）时，若单题大于首页可用栏高但可放入普通页：
    // 优先按块拆分为固定高度多页；若无拆块信息且首页已有题则顺延至第 2 页；若首页完全为空则标记 isOversized 避免产出 0 题空首页
    if (usedHeightPx === 0 && currentSheet.showHeader && itemHeight > colCapacityPx) {
      if (hasAnyItem(currentSheet)) {
        openNextSheet();
      } else if (canSplit && spec) {
        packSplittableItem(i, spec, gapPx);
        continue;
      } else {
        currentSheet.isOversized = true;
      }
    }

    pushWholeItem(i, itemHeight, gapPx);
  }

  if (hasAnyItem(currentSheet)) {
    finalizeCurrentSheet();
  }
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
  /** 可选：每题后的间距（px，仅在后面还有题目时计入） */
  questionGapsPx?: number[];
  /** 可选：每条解析后的间距（px，仅在后面还有解析时计入） */
  answerGapsPx?: number[];
  /** 可选：超长单题块级拆分测量规格 */
  questionSplitSpecs?: Record<number, SplittableItemSpec>;
  /** 可选：超长单条解析块级拆分测量规格 */
  answerSplitSpecs?: Record<number, SplittableItemSpec>;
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
    questionGapsPx,
    answerGapsPx,
    questionSplitSpecs,
    answerSplitSpecs,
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
    questionGapsPx,
    questionSplitSpecs,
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
    answerGapsPx,
    answerSplitSpecs,
  );

  return [...questionSheets, ...answerSheets];
}

/**
 * 序列化分页结构用于去重比对，避免测量回调触发无意义的重复渲染
 */
export function serializePrintSheets(sheets: PrintPageSheet[]): string {
  return sheets
    .map((s) => {
      const colSig = s.columns
        .map((col, colIdx) => {
          const sliceCol = s.columnSlices?.[colIdx];
          if (!sliceCol) return col.join(',');
          return col
            .map((itemIdx, idx) => {
              const sl = sliceCol[idx];
              if (!sl) return String(itemIdx);
              return `${itemIdx}@p${sl.partIndex}[${sl.blockStart}-${sl.blockEnd}:${sl.includeHead ? 1 : 0}${sl.includeAnswerSpace ? 1 : 0}${sl.includeInlineAnalysis ? 1 : 0}]`;
            })
            .join(',');
        })
        .join('|');
      return `${s.kind}:${s.showHeader ? 1 : 0}:${s.isOversized ? 1 : 0}:${colSig}`;
    })
    .join(';');
}

function getInnerBlockContentWidth(blockEl: HTMLElement): number {
  const style = typeof window !== 'undefined' ? window.getComputedStyle(blockEl) : null;
  const padL = style ? parseFloat(style.paddingLeft) || 0 : 0;
  const padR = style ? parseFloat(style.paddingRight) || 0 : 0;
  return Math.max(0, blockEl.clientWidth - padL - padR);
}

/**
 * 检测并等比缩放超出栏宽的 KaTeX 公式（覆盖题干、题内解析、卷尾答案中的块级 .katex-display 与行内 .katex）：
 * - 按真实所在块（li / p / td / .print-inline-analysis / .print-question-body）可用内宽计算，避免列表缩进漏缩；
 * - 块级公式强制左对齐防左侧裁切，并扣除缩放垂直空白；
 * - 行内超宽公式同时检测自身宽度与同行右侧越界（如选项前缀 `A. ` + 长化学方程式），缩放后以负 marginRight 抵消幽灵宽度。
 */
export function fitOverflowingKatex(rootEl: HTMLElement | null): void {
  if (!rootEl) return;

  const PRINT_MATH_CONTAINER_SEL =
    '.print-question-body, .print-inline-analysis, .print-answer-item';

  // 先重置所有旧缩放样式，再按最新栏宽重新计算
  const displayBlocks = rootEl.querySelectorAll<HTMLElement>('.katex-display');
  displayBlocks.forEach((el) => {
    el.style.transform = '';
    el.style.transformOrigin = '';
    el.style.marginTop = '';
    el.style.marginBottom = '';
    el.style.width = '';
    el.style.minWidth = '';
    el.style.overflow = '';
    el.style.textAlign = '';
    const innerKatex = el.querySelector<HTMLElement>('.katex');
    if (innerKatex) {
      innerKatex.style.transform = '';
      innerKatex.style.transformOrigin = '';
      innerKatex.style.display = '';
      innerKatex.style.width = '';
    }
  });

  const inlineBlocks = rootEl.querySelectorAll<HTMLElement>(
    '.print-question-body .katex, .print-inline-analysis .katex, .print-answer-item .katex',
  );
  inlineBlocks.forEach((el) => {
    if (el.closest('.katex-display')) return;
    el.style.transform = '';
    el.style.transformOrigin = '';
    el.style.display = '';
    el.style.marginRight = '';
  });

  // 1) 块级公式：测量内部 .katex 真实宽度与真实父块可用内宽
  displayBlocks.forEach((el) => {
    const block =
      el.closest<HTMLElement>('li, td, .print-inline-analysis, .print-answer-item, .print-question-body') ??
      el.parentElement;
    if (!block) return;
    const availableWidth = getInnerBlockContentWidth(block);
    if (availableWidth <= 0) return;

    const innerKatex = el.querySelector<HTMLElement>('.katex');
    const contentWidth = Math.max(
      el.scrollWidth,
      innerKatex ? innerKatex.scrollWidth : 0,
    );

    if (contentWidth > availableWidth + 1) {
      const scale = Math.max(0.42, (availableWidth - 2) / contentWidth);
      const origHeight = el.offsetHeight;
      el.style.overflow = 'hidden';
      el.style.textAlign = 'left';
      el.style.width = `${availableWidth}px`;
      el.style.minWidth = '0';

      if (innerKatex) {
        innerKatex.style.display = 'inline-block';
        innerKatex.style.width = `${contentWidth}px`;
        innerKatex.style.transformOrigin = 'left center';
        innerKatex.style.transform = `scale(${scale})`;
      } else {
        el.style.width = `${contentWidth}px`;
        el.style.transformOrigin = 'left center';
        el.style.transform = `scale(${scale})`;
      }

      if (origHeight > 0) {
        const halfShrinkPx = Math.floor((origHeight * (1 - scale)) / 2);
        if (halfShrinkPx > 0) {
          el.style.marginTop = `calc(2mm - ${halfShrinkPx}px)`;
          el.style.marginBottom = `calc(2mm - ${halfShrinkPx}px)`;
        }
      }
    }
  });

  // 2) 行内超长公式：兼顾列表缩进与同行选项前缀（如 `A. `），按真实可用行宽等比缩放并抵消幽灵宽度
  inlineBlocks.forEach((el) => {
    if (el.closest('.katex-display')) return;
    const body = el.closest<HTMLElement>(PRINT_MATH_CONTAINER_SEL);
    if (!body) return;
    const innerBlock = el.closest<HTMLElement>('li, p, td') ?? body;
    const blockAvailableWidth = Math.min(
      getInnerBlockContentWidth(body),
      getInnerBlockContentWidth(innerBlock) || getInnerBlockContentWidth(body),
    );
    if (blockAvailableWidth <= 0) return;

    const contentWidth = el.scrollWidth;
    if (contentWidth <= 0) return;

    let targetWidth = blockAvailableWidth;
    const blockRect = innerBlock.getBoundingClientRect();
    const elRect = el.getBoundingClientRect();
    if (blockRect.width > 0 && elRect.width > 0) {
      const style = typeof window !== 'undefined' ? window.getComputedStyle(innerBlock) : null;
      const padR = style ? parseFloat(style.paddingRight) || 0 : 0;
      const rightEdge = blockRect.right - padR;
      const remainingOnLine = rightEdge - elRect.left;
      // 若公式与前导短前缀（如 `A. `）同处一行且仅略微超出右边界，按同行剩余宽度缩放避免折行或溢出
      if (remainingOnLine >= blockAvailableWidth * 0.65 && remainingOnLine < blockAvailableWidth) {
        targetWidth = Math.min(targetWidth, remainingOnLine);
      }
    }

    if (contentWidth > targetWidth + 1) {
      const scale = Math.max(0.42, (targetWidth - 2) / contentWidth);
      const ghostWidthPx = contentWidth * (1 - scale);
      el.style.display = 'inline-block';
      el.style.transformOrigin = 'left center';
      el.style.transform = `scale(${scale})`;
      el.style.marginRight = `-${ghostWidthPx.toFixed(2)}px`;
    }
  });
}

export interface ExportPageRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * 将超出 A4/B5 单页物理高度的 `.is-oversized` 页面矩形按单页纵横比纵向切片为多页连续矩形，
 * 避免被 `renderDeterministicVectorPdfToDisk` 整体等比缩小至 0.57× 造成左右大片留白。
 */
export function sliceExportPageRect(
  rect: ExportPageRect,
  paperSize: PaperType,
  isOversized: boolean,
): ExportPageRect[] {
  if (!isOversized || (paperSize !== 'a4' && paperSize !== 'b5')) {
    return [rect];
  }
  const spec = PAPER_SPECS[paperSize];
  if (!spec || spec.widthMm <= 0 || spec.heightMm <= 0) {
    return [rect];
  }
  const singlePageHeight = rect.width * (spec.heightMm / spec.widthMm);
  if (
    !Number.isFinite(singlePageHeight) ||
    singlePageHeight <= 1 ||
    rect.height <= singlePageHeight + 2
  ) {
    return [rect];
  }

  const slices: ExportPageRect[] = [];
  let offsetY = 0;
  while (offsetY < rect.height) {
    const remaining = rect.height - offsetY;
    if (slices.length > 0 && remaining <= 2) {
      break;
    }
    const sliceH = Math.min(singlePageHeight, remaining);
    slices.push({
      x: rect.x,
      y: Number((rect.y + offsetY).toFixed(2)),
      width: rect.width,
      height: Number(sliceH.toFixed(2)),
    });
    offsetY += sliceH;
  }
  return slices.length > 0 ? slices : [rect];
}
