import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import {
  AlertTriangle,
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  ChevronDown,
  ChevronUp,
  Columns2,
  FileDown,
  FileText,
  ListOrdered,
  Loader2,
  Printer,
  RotateCcw,
  SlidersHorizontal,
  Trash2,
  X,
} from 'lucide-react';
import { LiquidSegmented } from '../../components/LiquidSegmented';
import { db } from '../../db';
import type { MistakeQuestion } from '../../types/schema';
import { useBlobUrls } from '../../utils/blobUrlPool';
import { haptics } from '../../utils/haptics';
import { renderMistakeHtml } from '../../utils/markdown';
import {
  executePrint,
  exportMistakePdf,
  isNativePrintPlatform,
} from './printAdapter';
import {
  buildExplicitPrintSheets,
  fitOverflowingKatex,
  loadPrintSettings,
  PAPER_SPECS,
  savePrintSettings,
  serializePrintSheets,
  type AnalysisPosition,
  type ColumnLayout,
  type FontSizeLevel,
  type PaperType,
  type PrintPageSheet,
  type SpaceMode,
  type SpaceStyle,
} from './printLayout';
import './print.css';

const PAPER_OPTIONS = [
  { value: 'a4' as const, label: 'A4', subLabel: '210mm' },
  { value: 'b5' as const, label: 'B5', subLabel: '176mm' },
  { value: 'thermal80' as const, label: '热敏80', subLabel: '80mm' },
  { value: 'thermal58' as const, label: '热敏58', subLabel: '58mm' },
];

const DOTTED_LINE_PITCH_MM = 8.5;
const EMPTY_QUESTIONS: MistakeQuestion[] = [];
const EMPTY_PRINT_SHEETS: PrintPageSheet[] = [];

function getTodayDateString(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * 提取题干首行纯文本作为题序管理列表中的简略预览
 */
function summarizeQuestionText(q: MistakeQuestion): string {
  const cleaned = (q.markdownContent || '')
    .replace(/\{\{[A-Za-z0-9_-]+\}\}/g, '[插图]')
    .replace(/\$\$[\s\S]*?\$\$/g, '[公式]')
    .replace(/\$[^$\n]+\$/g, '[公式]')
    .replace(/[#*_>`~-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (cleaned) {
    return cleaned.length > 28 ? `${cleaned.slice(0, 28)}…` : cleaned;
  }
  return q.renderMode === 'crop_only' ? '整题原图裁剪题' : '未命名错题';
}

function measureElementOuterHeightPx(el: HTMLElement | null): number {
  if (!el) return 0;
  const rect = el.getBoundingClientRect();
  const style = window.getComputedStyle(el);
  const marginTop = parseFloat(style.marginTop) || 0;
  const marginBottom = parseFloat(style.marginBottom) || 0;
  return Math.ceil(rect.height + marginTop + marginBottom);
}

export interface PrintPageProps {
  questionIds: string[];
  onBack: () => void;
}

export function PrintPage({ questionIds, onBack }: PrintPageProps) {
  // 从 localStorage 恢复上次排版与打印参数，切回错题本补勾题目再回来不再清零
  const [initialSettings] = useState(loadPrintSettings);
  const [paperType, setPaperType] = useState<PaperType>(initialSettings.paperType);
  const [columnLayout, setColumnLayout] = useState<ColumnLayout>(
    initialSettings.columnLayout,
  );
  const [fontSize, setFontSize] = useState<FontSizeLevel>(initialSettings.fontSize);
  const [spaceMode, setSpaceMode] = useState<SpaceMode>(initialSettings.spaceMode);
  const [spaceStyle, setSpaceStyle] = useState<SpaceStyle>(initialSettings.spaceStyle);
  const [globalSpaceMm, setGlobalSpaceMm] = useState<number>(initialSettings.globalSpaceMm);
  const [analysisPosition, setAnalysisPosition] = useState<AnalysisPosition>(
    initialSettings.analysisPosition,
  );
  const [showUserNote, setShowUserNote] = useState<boolean>(initialSettings.showUserNote);
  const [docTitle, setDocTitle] = useState<string>(initialSettings.docTitle);
  const [docDate, setDocDate] = useState<string>(getTodayDateString);

  // 实时持久化打印参数
  useEffect(() => {
    savePrintSettings({
      paperType,
      columnLayout,
      fontSize,
      spaceMode,
      spaceStyle,
      globalSpaceMm,
      analysisPosition,
      showUserNote,
      docTitle,
    });
  }, [
    paperType,
    columnLayout,
    fontSize,
    spaceMode,
    spaceStyle,
    globalSpaceMm,
    analysisPosition,
    showUserNote,
    docTitle,
  ]);

  // 悬浮参数浮层默认收起，让洁白纸张预览始终作为主角
  const [controlsOpen, setControlsOpen] = useState<boolean>(false);
  const [orderPanelOpen, setOrderPanelOpen] = useState<boolean>(false);
  const [isPrinting, setIsPrinting] = useState<boolean>(false);
  const [isExportingPdf, setIsExportingPdf] = useState<boolean>(false);
  const [printError, setPrintError] = useState<string | null>(null);
  const [pdfNotice, setPdfNotice] = useState<string | null>(null);

  // 读取全部未删除错题（按 createdAt 倒序）
  const allQuestions = useLiveQuery(
    async () => {
      const list = await db.questions.orderBy('createdAt').reverse().toArray();
      return list.filter((q) => q.deleted !== true);
    },
    [],
    undefined as MistakeQuestion[] | undefined,
  );

  const isLoading = allQuestions === undefined;
  const activeQuestions = allQuestions ?? EMPTY_QUESTIONS;

  const questionMap = useMemo(() => {
    const map = new Map<string, MistakeQuestion>();
    for (const q of activeQuestions) {
      map.set(q.id, q);
    }
    return map;
  }, [activeQuestions]);

  // 根据传入 questionIds 或自动回退最近 10 题计算默认组卷列表
  const defaultIds = useMemo(() => {
    if (questionIds.length > 0) {
      return questionIds.filter((id) => questionMap.has(id));
    }
    return activeQuestions.slice(0, 10).map((q) => q.id);
  }, [questionIds, questionMap, activeQuestions]);

  const isFallbackMode = questionIds.length === 0;
  const defaultIdsKey = defaultIds.join(',');

  // 本地可调序、可移出的组卷顺序
  const [orderedIds, setOrderedIds] = useState<string[]>([]);
  const lastSyncKeyRef = useRef<string>('');

  useEffect(() => {
    if (isLoading) return;
    if (lastSyncKeyRef.current !== defaultIdsKey) {
      setOrderedIds(defaultIds);
      lastSyncKeyRef.current = defaultIdsKey;
    }
  }, [isLoading, defaultIds, defaultIdsKey]);

  // 当前实际参与排版的题目数组
  const printQuestions = useMemo(
    () =>
      orderedIds
        .map((id) => questionMap.get(id))
        .filter((q): q is MistakeQuestion => Boolean(q)),
    [orderedIds, questionMap],
  );

  // 收集参与排版的所有图片 blobKey
  const neededBlobKeys = useMemo(() => {
    const keys: string[] = [];
    for (const q of printQuestions) {
      if (q.renderMode === 'crop_only') {
        const key = q.croppedQuestionBlobKey || q.sourceBlobKey;
        if (key) keys.push(key);
      } else {
        for (const fig of q.figures ?? []) {
          if (fig.blobKey) keys.push(fig.blobKey);
        }
      }
    }
    return keys;
  }, [printQuestions]);

  const blobUrlMap = useBlobUrls(neededBlobKeys);
  const blobUrlMapRef = useRef(blobUrlMap);
  blobUrlMapRef.current = blobUrlMap;

  // 预渲染题干与解析 HTML，避免操作面板交互时重复运行 KaTeX
  const renderedContentMap = useMemo(() => {
    const map = new Map<string, { bodyHtml: string; analysisHtml: string }>();
    for (const q of printQuestions) {
      const figUrlMap: Record<string, string> = {};
      for (const fig of q.figures ?? []) {
        const url = blobUrlMap[fig.blobKey];
        if (url) {
          figUrlMap[fig.id] = url;
        }
      }
      const bodyHtml =
        q.renderMode === 'hybrid'
          ? renderMistakeHtml(q.markdownContent, figUrlMap)
          : '';
      const analysisHtml = q.aiAnalysis
        ? renderMistakeHtml(q.aiAnalysis, figUrlMap)
        : '';
      map.set(q.id, { bodyHtml, analysisHtml });
    }
    return map;
  }, [printQuestions, blobUrlMap]);

  // 纸张规格与有效分栏（热敏纸强制单栏）
  const paperSpec = PAPER_SPECS[paperType];
  const effectiveColumns: ColumnLayout = paperSpec.isThermal ? 'single' : columnLayout;
  const numericColumnCount: 1 | 2 = effectiveColumns === 'double' ? 2 : 1;

  // 离屏测量栏宽（与显式分页栅格列宽 100% 物理一致）
  const measureColumnWidthMm = useMemo(() => {
    if (paperSpec.isThermal) return paperSpec.contentWidthMm;
    return numericColumnCount === 2
      ? (paperSpec.contentWidthMm - paperSpec.colGapMm) / 2
      : paperSpec.contentWidthMm;
  }, [paperSpec, numericColumnCount]);

  const handleSelectPaper = (next: PaperType) => {
    setPaperType(next);
    if (PAPER_SPECS[next].isThermal) {
      setColumnLayout('single');
    }
  };

  // 题序调整操作
  const handleMoveUp = (index: number) => {
    if (index <= 0) return;
    void haptics.selection();
    setOrderedIds((prev) => {
      const next = [...prev];
      [next[index - 1], next[index]] = [next[index], next[index - 1]];
      return next;
    });
  };

  const handleMoveDown = (index: number) => {
    void haptics.selection();
    setOrderedIds((prev) => {
      if (index < 0 || index >= prev.length - 1) return prev;
      const next = [...prev];
      [next[index], next[index + 1]] = [next[index + 1], next[index]];
      return next;
    });
  };

  const handleRemoveQuestion = (id: string) => {
    void haptics.impactLight();
    setOrderedIds((prev) => prev.filter((item) => item !== id));
  };

  const handleResetOrder = () => {
    void haptics.impactLight();
    setOrderedIds(defaultIds);
  };

  // 统计卷尾答案页中实际含解析或错因笔记的题目
  const questionsWithAnswers = useMemo(() => {
    return printQuestions
      .map((q, idx) => ({ question: q, index: idx + 1 }))
      .filter(({ question }) =>
        Boolean(
          (question.aiAnalysis && question.aiAnalysis.trim()) ||
            (showUserNote && question.userNote && question.userNote.trim()),
        ),
      );
  }, [printQuestions, showUserNote]);

  // 学科汇总文本（显示在试卷抬头副标题中）
  const subjectSummary = useMemo(() => {
    const set = new Set<string>();
    for (const q of printQuestions) {
      if (q.subject) set.add(q.subject);
    }
    return Array.from(set).join(' / ');
  }, [printQuestions]);

  // ===== 显式双栏分页测量与装箱（仅 A4 / B5，热敏纸走连续卷纸流） =====
  const measureRef = useRef<HTMLDivElement | null>(null);
  const previewStackRef = useRef<HTMLDivElement | null>(null);
  const [measureVersion, setMeasureVersion] = useState(0);
  const [oversizedTipDismissed, setOversizedTipDismissed] = useState(false);
  const bumpMeasureVersion = useCallback(() => {
    setMeasureVersion((v) => v + 1);
  }, []);

  // 首帧未测量前的兜底分页结构，避免初始闪空
  const fallbackSheets = useMemo<PrintPageSheet[]>(() => {
    if (paperSpec.isThermal || printQuestions.length === 0) return EMPTY_PRINT_SHEETS;
    const sheets: PrintPageSheet[] = [
      {
        kind: 'questions',
        showHeader: true,
        columns:
          numericColumnCount === 2
            ? [printQuestions.map((_, i) => i), []]
            : [printQuestions.map((_, i) => i)],
      },
    ];
    if (analysisPosition === 'end' && questionsWithAnswers.length > 0) {
      sheets.push({
        kind: 'answers',
        showHeader: true,
        columns:
          numericColumnCount === 2
            ? [questionsWithAnswers.map((_, i) => i), []]
            : [questionsWithAnswers.map((_, i) => i)],
      });
    }
    return sheets;
  }, [
    paperSpec.isThermal,
    printQuestions,
    numericColumnCount,
    analysisPosition,
    questionsWithAnswers,
  ]);

  const [paginatedSheets, setPaginatedSheets] = useState<PrintPageSheet[]>(EMPTY_PRINT_SHEETS);
  const lastSheetsSigRef = useRef<string>('');

  // 当 KaTeX 字体就绪或动态加载新字形（loadingdone）时自动重测分页
  useEffect(() => {
    let cancelled = false;
    const fontSet = typeof document !== 'undefined' ? document.fonts : undefined;
    const handleFontsDone = () => {
      if (!cancelled) bumpMeasureVersion();
    };

    if (fontSet?.ready) {
      void fontSet.ready.then(handleFontsDone);
    }
    if (fontSet && typeof fontSet.addEventListener === 'function') {
      fontSet.addEventListener('loadingdone', handleFontsDone);
    }
    return () => {
      cancelled = true;
      if (fontSet && typeof fontSet.removeEventListener === 'function') {
        fontSet.removeEventListener('loadingdone', handleFontsDone);
      }
    };
  }, [bumpMeasureVersion]);

  useEffect(() => {
    if (paperSpec.isThermal) return;
    const el = measureRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    let rafId = 0;
    const observer = new ResizeObserver(() => {
      if (rafId) window.cancelAnimationFrame(rafId);
      rafId = window.requestAnimationFrame(() => {
        bumpMeasureVersion();
      });
    });
    observer.observe(el);
    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      observer.disconnect();
    };
  }, [paperSpec.isThermal, printQuestions.length, bumpMeasureVersion]);

  // 实测离屏容器内每题与每条解析的真实高度并执行贪心装箱
  useLayoutEffect(() => {
    if (paperSpec.isThermal || printQuestions.length === 0) {
      lastSheetsSigRef.current = '';
      setPaginatedSheets((prev) => (prev.length === 0 ? prev : EMPTY_PRINT_SHEETS));
      return;
    }

    const sandbox = measureRef.current;
    if (!sandbox) return;

    // 先对测量沙箱内的超长 KaTeX 施加等比缩放，确保实测高度与最终渲染高度一致
    fitOverflowingKatex(sandbox);

    const ruler = sandbox.querySelector<HTMLElement>('[data-measure-ruler]');
    const rulerHeight = ruler?.getBoundingClientRect().height ?? 0;
    const pxPerMm = rulerHeight > 10 ? rulerHeight / 100 : 96 / 25.4;

    const docHeaderHeightPx = measureElementOuterHeightPx(
      sandbox.querySelector<HTMLElement>('[data-measure-doc-header]'),
    );
    const answersHeaderHeightPx = measureElementOuterHeightPx(
      sandbox.querySelector<HTMLElement>('[data-measure-answers-header]'),
    );
    const footerHeightPx =
      measureElementOuterHeightPx(
        sandbox.querySelector<HTMLElement>('[data-measure-footer]'),
      ) || Math.ceil(7 * pxPerMm);

    const questionHeightsPx: number[] = printQuestions.map((_, idx) =>
      measureElementOuterHeightPx(
        sandbox.querySelector<HTMLElement>(`[data-measure-q="${idx}"]`),
      ),
    );

    const answerHeightsPx: number[] =
      analysisPosition === 'end'
        ? questionsWithAnswers.map((_, idx) =>
            measureElementOuterHeightPx(
              sandbox.querySelector<HTMLElement>(`[data-measure-a="${idx}"]`),
            ),
          )
        : [];

    const nextSheets = buildExplicitPrintSheets({
      questionHeightsPx,
      answerHeightsPx,
      columnCount: numericColumnCount,
      contentHeightPx: paperSpec.contentHeightMm * pxPerMm,
      docHeaderHeightPx,
      answersHeaderHeightPx,
      footerHeightPx,
      // 预留 2.5mm 安全冗余，防止浏览器子像素取整导致末行顶出空白页
      safetyMarginPx: Math.ceil(2.5 * pxPerMm),
    });

    const sig = serializePrintSheets(nextSheets);
    if (sig !== lastSheetsSigRef.current) {
      lastSheetsSigRef.current = sig;
      setPaginatedSheets(nextSheets);
    }
  }, [
    paperSpec,
    numericColumnCount,
    fontSize,
    spaceMode,
    spaceStyle,
    globalSpaceMm,
    analysisPosition,
    showUserNote,
    docTitle,
    docDate,
    printQuestions,
    questionsWithAnswers,
    renderedContentMap,
    blobUrlMap,
    measureVersion,
  ]);

  const effectiveSheets = useMemo(() => {
    if (paperSpec.isThermal) return EMPTY_PRINT_SHEETS;
    if (paginatedSheets.length === 0) return fallbackSheets;
    // 防御：若题目列表刚变动尚未完成最新一次测量，安全回退到 fallbackSheets 避免越界索引
    const maxQIdx = paginatedSheets
      .filter((s) => s.kind === 'questions')
      .flatMap((s) => s.columns.flat())
      .reduce((m, v) => Math.max(m, v), -1);
    const maxAIdx = paginatedSheets
      .filter((s) => s.kind === 'answers')
      .flatMap((s) => s.columns.flat())
      .reduce((m, v) => Math.max(m, v), -1);
    if (
      maxQIdx >= printQuestions.length ||
      maxAIdx >= questionsWithAnswers.length
    ) {
      return fallbackSheets;
    }
    return paginatedSheets;
  }, [
    paperSpec.isThermal,
    paginatedSheets,
    fallbackSheets,
    printQuestions.length,
    questionsWithAnswers.length,
  ]);

  const oversizedPageCount = useMemo(
    () =>
      paperSpec.isThermal
        ? 0
        : effectiveSheets.filter((sheet) => sheet.isOversized).length,
    [paperSpec.isThermal, effectiveSheets],
  );

  useEffect(() => {
    if (oversizedPageCount === 0) {
      setOversizedTipDismissed(false);
    }
  }, [oversizedPageCount]);

  // 渲染完成后对实际纸张中的超长 KaTeX 公式应用等比缩放
  useLayoutEffect(() => {
    fitOverflowingKatex(previewStackRef.current);
  }, [
    effectiveSheets,
    paperType,
    effectiveColumns,
    fontSize,
    renderedContentMap,
    measureVersion,
  ]);

  // 手机屏幕响应式等比缩放测量
  const stageRef = useRef<HTMLDivElement | null>(null);
  const [stageWidth, setStageWidth] = useState<number>(375);
  const [stackSize, setStackSize] = useState<{ width: number; height: number }>({
    width: 794,
    height: 1123,
  });

  useEffect(() => {
    const stageEl = stageRef.current;
    if (!stageEl || typeof ResizeObserver === 'undefined') return;

    const updateStage = () => {
      const nextWidth = stageEl.clientWidth;
      setStageWidth((prev) => (prev === nextWidth ? prev : nextWidth));
    };
    updateStage();

    const observer = new ResizeObserver(updateStage);
    observer.observe(stageEl);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const stackEl = previewStackRef.current;
    if (!stackEl || typeof ResizeObserver === 'undefined') return;

    const updateSize = () => {
      const w = stackEl.offsetWidth;
      const h = stackEl.offsetHeight;
      if (w > 0 && h > 0) {
        setStackSize((prev) =>
          prev.width === w && prev.height === h ? prev : { width: w, height: h },
        );
      }
    };
    updateSize();

    const observer = new ResizeObserver(updateSize);
    observer.observe(stackEl);
    return () => observer.disconnect();
  }, [
    isLoading,
    paperType,
    effectiveColumns,
    fontSize,
    effectiveSheets,
    printQuestions.length,
    measureVersion,
  ]);

  const previewScale = useMemo(() => {
    if (stackSize.width <= 0 || stageWidth <= 0) return 1;
    const available = Math.max(200, stageWidth - 24);
    return Math.min(1, available / stackSize.width);
  }, [stageWidth, stackSize.width]);

  // 导出/打印前等待 useBlobUrls 将本地存在的全部图片 ObjectURL 挂载进 DOM，防止图片空白
  const waitForBlobsMounted = useCallback(async () => {
    const uniqueKeys = Array.from(new Set(neededBlobKeys.filter(Boolean)));
    if (uniqueKeys.length === 0) return;

    const records = await db.blobs.bulkGet(uniqueKeys).catch(() => []);
    const existingKeys: string[] = [];
    for (const item of records) {
      if (item && item.blob instanceof Blob) {
        existingKeys.push(item.key);
      }
    }
    if (existingKeys.length === 0) return;

    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      const currentMap = blobUrlMapRef.current;
      if (existingKeys.every((key) => Boolean(currentMap[key]))) {
        break;
      }
      await new Promise<void>((resolve) => {
        window.requestAnimationFrame(() => resolve());
      });
    }
    // 再等一帧确保 React 提交最新 <img src={blob:...}>
    await new Promise<void>((resolve) => {
      window.requestAnimationFrame(() => resolve());
    });
  }, [neededBlobKeys]);

  // 实测热敏卷纸真实内容物理高度（mm），供 iOS 原生 PDF 动态生成无切段单页长图
  const measureThermalContentHeightMm = useCallback((): number | undefined => {
    if (!paperSpec.isThermal) return undefined;
    const el = previewStackRef.current;
    if (!el) return undefined;
    const widthPx = el.offsetWidth;
    if (widthPx <= 0 || paperSpec.widthMm <= 0) return undefined;

    const pxPerMm = widthPx / paperSpec.widthMm;
    const style = window.getComputedStyle(el);
    const padTop = parseFloat(style.paddingTop) || 0;
    const padBottom = parseFloat(style.paddingBottom) || 0;
    const contentHeightPx = Math.max(0, el.scrollHeight - padTop - padBottom);
    if (contentHeightPx <= 0) return undefined;
    return Math.ceil(contentHeightPx / pxPerMm);
  }, [paperSpec]);

  // 执行双端打印
  const handlePrint = async () => {
    if (printQuestions.length === 0 || isPrinting || isExportingPdf) return;
    void haptics.impactMedium();
    setControlsOpen(false);
    setPrintError(null);
    setPdfNotice(null);
    setIsPrinting(true);
    try {
      await waitForBlobsMounted();
      await executePrint({
        title: docTitle,
        onBeforeCapture: () => fitOverflowingKatex(previewStackRef.current),
      });
    } catch (err) {
      void haptics.notifyWarning();
      setPrintError(err instanceof Error ? err.message : '唤起打印服务失败，请重试');
    } finally {
      setIsPrinting(false);
    }
  };

  // 一键导出无损多页矢量 PDF（iOS 原生走 UIPrintPageRenderer，Web 端回退系统打印面板）
  const handleExportPdf = async () => {
    if (printQuestions.length === 0 || isPrinting || isExportingPdf) return;
    void haptics.impactMedium();
    setControlsOpen(false);
    setPrintError(null);
    setPdfNotice(null);
    setIsExportingPdf(true);
    try {
      await waitForBlobsMounted();
      const res = await exportMistakePdf({
        title: docTitle,
        paperSize: paperType,
        onBeforeCapture: () => fitOverflowingKatex(previewStackRef.current),
        measureContentHeightMm: paperSpec.isThermal
          ? measureThermalContentHeightMm
          : undefined,
      });
      if (res.message) {
        setPdfNotice(res.message);
      }
      if (res.mode === 'native') {
        void haptics.notifySuccess();
      }
    } catch (err) {
      void haptics.notifyWarning();
      setPrintError(err instanceof Error ? err.message : '导出矢量 PDF 失败，请重试');
    } finally {
      setIsExportingPdf(false);
    }
  };

  // 渲染单道错题（供离屏测量沙箱、显式分页纸张与热敏卷纸复用，确保 100% DOM 一致）
  const renderQuestionCard = (
    q: MistakeQuestion,
    index: number,
    options: { isMeasuring: boolean },
  ) => {
    const rendered = renderedContentMap.get(q.id);
    const cropBlobKey = q.croppedQuestionBlobKey || q.sourceBlobKey;
    const cropUrl = cropBlobKey ? blobUrlMap[cropBlobKey] : undefined;
    const spaceHeightMm =
      spaceMode === 'global'
        ? globalSpaceMm
        : Math.max(0, q.answerSpaceMm ?? 0);

    // 固定 8.5mm 物理行距（即使留白 < 12mm 也完整保留 min-height 物理空白）
    const useDottedStyle = !paperSpec.isThermal && spaceStyle === 'dotted';
    const dottedLineCount = useDottedStyle
      ? Math.floor(spaceHeightMm / DOTTED_LINE_PITCH_MM)
      : 0;

    const hasInlineAnalysis =
      analysisPosition === 'inline' &&
      Boolean(
        (q.aiAnalysis && q.aiAnalysis.trim()) ||
          (showUserNote && q.userNote && q.userNote.trim()),
      );

    return (
      <article
        key={options.isMeasuring ? `m-q-${q.id}` : q.id}
        data-measure-q={options.isMeasuring ? index : undefined}
        className="print-question-item"
      >
        <div className="print-question-head">
          <div className="print-question-title-group">
            <span className="print-question-index">
              {paperSpec.isThermal ? `${index + 1}.` : index + 1}
            </span>
            {q.subject && <span className="print-question-subject">{q.subject}</span>}
            {!paperSpec.isThermal &&
              q.tags &&
              q.tags.slice(0, 2).map((tag) => (
                <span key={tag} className="print-question-tag">
                  #{tag}
                </span>
              ))}
          </div>

          {!options.isMeasuring && (
            <div className="print-item-quick-actions no-print">
              <button
                type="button"
                disabled={index === 0}
                onClick={() => handleMoveUp(index)}
                title="上移一题"
                aria-label={`上移第 ${index + 1} 题`}
                className="rounded border border-slate-200 bg-white px-1.5 py-0.5 text-[11px] text-slate-600 hover:bg-slate-100 disabled:opacity-30"
              >
                ↑
              </button>
              <button
                type="button"
                disabled={index === printQuestions.length - 1}
                onClick={() => handleMoveDown(index)}
                title="下移一题"
                aria-label={`下移第 ${index + 1} 题`}
                className="rounded border border-slate-200 bg-white px-1.5 py-0.5 text-[11px] text-slate-600 hover:bg-slate-100 disabled:opacity-30"
              >
                ↓
              </button>
              <button
                type="button"
                onClick={() => handleRemoveQuestion(q.id)}
                title="移出本次组卷"
                aria-label={`移出第 ${index + 1} 题`}
                className="rounded border border-rose-200 bg-rose-50 px-1.5 py-0.5 text-[11px] text-rose-600 hover:bg-rose-100"
              >
                ×
              </button>
            </div>
          )}
        </div>

        {q.renderMode === 'crop_only' ? (
          <div className="print-question-body">
            {cropUrl ? (
              <img
                src={cropUrl}
                alt={`第 ${index + 1} 题整题图片`}
                onLoad={options.isMeasuring ? bumpMeasureVersion : undefined}
                className="print-crop-image"
              />
            ) : (
              <p style={{ color: '#64748b' }}>（整题图片暂缺）</p>
            )}
          </div>
        ) : (
          <div
            className="print-question-body"
            onLoadCapture={options.isMeasuring ? bumpMeasureVersion : undefined}
            dangerouslySetInnerHTML={{
              __html:
                rendered?.bodyHtml ||
                '<p style="color:#64748b;">（暂无题干内容）</p>',
            }}
          />
        )}

        {/* 纯净作答留白区（固定 8.5mm 物理行距，始终完整保留 min-height 物理留白） */}
        {spaceHeightMm > 0 && (
          <div
            aria-hidden="true"
            className={`print-answer-space ${
              dottedLineCount > 0 ? 'space-dotted-lines' : ''
            }`}
            style={{ minHeight: `${spaceHeightMm}mm` }}
          >
            {dottedLineCount > 0 &&
              Array.from({ length: dottedLineCount }).map((_, lineIdx) => (
                <div key={lineIdx} className="print-answer-dotted-line" />
              ))}
          </div>
        )}

        {hasInlineAnalysis && (
          <div className="print-inline-analysis">
            {q.aiAnalysis && q.aiAnalysis.trim() && (
              <div>
                <div className="print-analysis-label">参考解析：</div>
                <div
                  className="print-question-body"
                  onLoadCapture={options.isMeasuring ? bumpMeasureVersion : undefined}
                  dangerouslySetInnerHTML={{
                    __html: rendered?.analysisHtml ?? '',
                  }}
                />
              </div>
            )}
            {showUserNote && q.userNote && q.userNote.trim() && (
              <div className="print-note-box">
                <strong>错因笔记：</strong>
                {q.userNote}
              </div>
            )}
          </div>
        )}
      </article>
    );
  };

  // 渲染单条卷尾参考解析
  const renderAnswerItem = (
    entry: { question: MistakeQuestion; index: number },
    answerIdx: number,
    options: { isMeasuring: boolean },
  ) => {
    const { question: q, index } = entry;
    const rendered = renderedContentMap.get(q.id);
    return (
      <div
        key={options.isMeasuring ? `m-a-${q.id}` : `ans-${q.id}`}
        data-measure-a={options.isMeasuring ? answerIdx : undefined}
        className="print-answer-item"
      >
        <div className="print-analysis-label">
          第 {index} 题{q.subject ? `（${q.subject}）` : ''}
        </div>
        {q.aiAnalysis && q.aiAnalysis.trim() && (
          <div
            className="print-question-body"
            onLoadCapture={options.isMeasuring ? bumpMeasureVersion : undefined}
            dangerouslySetInnerHTML={{
              __html: rendered?.analysisHtml ?? '',
            }}
          />
        )}
        {showUserNote && q.userNote && q.userNote.trim() && (
          <div className="print-note-box">
            <strong>错因笔记：</strong>
            {q.userNote}
          </div>
        )}
      </div>
    );
  };

  const renderDocHeader = (isMeasuring = false) => (
    <div
      data-measure-doc-header={isMeasuring ? 'true' : undefined}
      className="print-doc-header"
    >
      <h1 className="print-doc-title">{docTitle.trim() || '错题巩固练习卷'}</h1>
      <div className="print-doc-meta">
        {docDate && <span>日期：{docDate}</span>}
        {subjectSummary && <span>学科：{subjectSummary}</span>}
        <span>共 {printQuestions.length} 题</span>
        {!paperSpec.isThermal && <span>姓名：__________</span>}
      </div>
    </div>
  );

  const renderAnswersHeader = (isMeasuring = false) => (
    <div
      data-measure-answers-header={isMeasuring ? 'true' : undefined}
      className="print-answers-header"
    >
      <h2 className="print-answers-title">
        {docTitle.trim() || '错题巩固练习卷'} · 参考答案与解析
      </h2>
    </div>
  );

  // 动态 @page 打印纸张规则（A4 统一 12mm，B5 统一 10mm）
  const dynamicPageCss = `@page { size: ${paperSpec.pageSizeCss}; margin: ${paperSpec.pageMarginCss}; }`;

  return (
    <div className="print-page-root flex min-h-full flex-col">
      {/* 动态注入 @page 规则，使系统打印对话框与原生打印引擎匹配当前所选纸张 */}
      <style>{dynamicPageCss}</style>

      {/* 离屏等宽测量沙箱（仅 A4 / B5 用于精确计算显式分页高度） */}
      {!paperSpec.isThermal && printQuestions.length > 0 && (
        <div
          ref={measureRef}
          aria-hidden="true"
          className={`no-print print-measure-sandbox print-sheet ${paperSpec.cssClass} font-${fontSize}`}
        >
          <div data-measure-ruler="true" style={{ width: '10mm', height: '100mm' }} />
          {renderDocHeader(true)}
          {analysisPosition === 'end' &&
            questionsWithAnswers.length > 0 &&
            renderAnswersHeader(true)}
          <div style={{ width: `${measureColumnWidthMm}mm` }}>
            {printQuestions.map((q, idx) =>
              renderQuestionCard(q, idx, { isMeasuring: true }),
            )}
            {analysisPosition === 'end' &&
              questionsWithAnswers.map((entry, idx) =>
                renderAnswerItem(entry, idx, { isMeasuring: true }),
              )}
          </div>
          <footer data-measure-footer="true" className="print-page-footer">
            <span>{docTitle.trim() || '错题巩固练习卷'}</span>
            <span>第 1 页 / 共 1 页</span>
          </footer>
        </div>
      )}

      {/* 顶部轻量悬浮液态玻璃工具栏（打印时自动隐藏） */}
      <header
        className="no-print pointer-events-none fixed inset-x-0 top-0 z-30 flex justify-center px-3"
        style={{ paddingTop: 'calc(env(safe-area-inset-top) + 10px)' }}
      >
        <div className="pointer-events-auto flex w-full max-w-2xl items-center justify-between gap-2">
          <button
            type="button"
            onClick={onBack}
            aria-label="返回"
            className="lg-pill-btn h-10 shrink-0 px-3 text-[13px] font-medium"
          >
            <ArrowLeft className="h-4 w-4" />
            <span className="hidden xs:inline sm:inline">返回</span>
          </button>

          <div className="lg-capsule hidden min-w-0 items-center gap-1.5 px-3.5 py-2 sm:flex">
            <span className="truncate text-[13px] font-semibold text-[var(--lg-text)]">
              {paperSpec.label}
            </span>
            <span className="text-[var(--lg-text-tertiary)]">·</span>
            <span className="shrink-0 text-[12px] font-medium text-[var(--lg-text-secondary)]">
              {printQuestions.length} 题
              {!paperSpec.isThermal && effectiveSheets.length > 0
                ? ` · ${effectiveSheets.length} 页`
                : ''}
              {isNativePrintPlatform() ? ' · 原生' : ''}
            </span>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              onClick={() => {
                void haptics.impactLight();
                setControlsOpen((v) => !v);
              }}
              aria-expanded={controlsOpen}
              className={`lg-pill-btn h-10 whitespace-nowrap px-3 text-[12px] font-medium sm:text-[13px] ${
                controlsOpen ? 'text-[var(--lg-accent)] ring-1 ring-[var(--lg-accent-border)]' : ''
              }`}
            >
              <SlidersHorizontal className="h-3.5 w-3.5 shrink-0" />
              <span>参数</span>
            </button>

            <button
              type="button"
              disabled={printQuestions.length === 0 || isPrinting || isExportingPdf}
              onClick={handleExportPdf}
              className="lg-pill-btn h-10 whitespace-nowrap px-3 text-[12px] font-semibold text-[var(--lg-accent)] sm:text-[13px]"
            >
              {isExportingPdf ? (
                <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
              ) : (
                <FileDown className="h-3.5 w-3.5 shrink-0" />
              )}
              <span>{isExportingPdf ? '生成中' : '导出 PDF'}</span>
            </button>

            <button
              type="button"
              disabled={printQuestions.length === 0 || isPrinting || isExportingPdf}
              onClick={handlePrint}
              className="lg-primary-pill h-10 whitespace-nowrap px-3.5 text-[12px] font-semibold sm:text-[13px]"
            >
              {isPrinting ? (
                <Loader2 className="h-4 w-4 shrink-0 animate-spin" />
              ) : (
                <Printer className="h-4 w-4 shrink-0" />
              )}
              <span>打印</span>
            </button>
          </div>
        </div>
      </header>

      {/* 紧凑悬浮液态玻璃参数浮层 / Bottom Sheet（打印时自动隐藏） */}
      {controlsOpen && (
        <div
          className="no-print lg-animate-backdrop fixed inset-0 z-40 flex items-end justify-center bg-black/30 p-3 backdrop-blur-[2px] sm:items-start sm:justify-end sm:pt-[calc(env(safe-area-inset-top)+60px)]"
          role="dialog"
          aria-modal="true"
          aria-label="排版打印参数"
          onClick={(e) => {
            if (e.target === e.currentTarget) {
              void haptics.impactLight();
              setControlsOpen(false);
            }
          }}
        >
          <div className="lg-sheet lg-animate-sheet flex max-h-[78dvh] w-full max-w-md flex-col overflow-hidden">
            <div className="shrink-0 border-b border-[var(--lg-separator)] px-4 pb-2.5 pt-2">
              <div className="mx-auto mb-2 h-1 w-9 rounded-full bg-[var(--lg-text-tertiary)]/40" />
              <div className="flex items-center justify-between">
                <div>
                  <h3 className="text-[15px] font-semibold text-[var(--lg-text)]">
                    排版参数
                  </h3>
                  <p className="text-[11px] text-[var(--lg-text-secondary)]">
                    实时显式分页 · 参数自动记忆不丢失
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    void haptics.impactLight();
                    setControlsOpen(false);
                  }}
                  aria-label="收起参数浮层"
                  className="lg-pill-btn h-8 px-3 text-[12px] font-semibold text-[var(--lg-accent)]"
                >
                  完成
                </button>
              </div>
            </div>

            <div className="no-scrollbar flex-1 space-y-4 overflow-y-auto px-4 py-3.5 pb-[max(1rem,env(safe-area-inset-bottom))]">
              {/* 1. 纸张规格 */}
              <div className="space-y-1.5">
                <span className="lg-section-label">纸张规格</span>
                <LiquidSegmented
                  ariaLabel="纸张规格"
                  size="sm"
                  options={PAPER_OPTIONS}
                  value={paperType}
                  onChange={handleSelectPaper}
                />
              </div>

              {/* 2. 版式栏数 + 字号大小 */}
              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between">
                    <span className="lg-section-label">版式栏数</span>
                    {paperSpec.isThermal && (
                      <span className="text-[10px] font-medium text-[var(--lg-orange)]">
                        热敏仅单栏
                      </span>
                    )}
                  </div>
                  <LiquidSegmented
                    ariaLabel="版式栏数"
                    size="sm"
                    value={effectiveColumns}
                    onChange={setColumnLayout}
                    options={[
                      {
                        value: 'single',
                        label: '单栏',
                        icon: <FileText className="h-3.5 w-3.5" />,
                      },
                      {
                        value: 'double',
                        label: '双栏',
                        icon: <Columns2 className="h-3.5 w-3.5" />,
                        disabled: paperSpec.isThermal,
                      },
                    ]}
                  />
                </div>

                <div className="space-y-1.5">
                  <span className="lg-section-label">字号大小</span>
                  <LiquidSegmented
                    ariaLabel="字号大小"
                    size="sm"
                    value={fontSize}
                    onChange={setFontSize}
                    options={[
                      { value: 'sm', label: '小' },
                      { value: 'md', label: '标准' },
                      { value: 'lg', label: '大' },
                    ]}
                  />
                </div>
              </div>

              {/* 3. 作答留白设置 */}
              <div className="space-y-2.5 rounded-[20px] border border-[var(--lg-card-border)] bg-[var(--lg-surface)]/80 p-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="lg-section-label">作答留白高度</span>
                  <div className="w-44">
                    <LiquidSegmented
                      ariaLabel="作答留白模式"
                      size="xs"
                      value={spaceMode}
                      onChange={setSpaceMode}
                      options={[
                        { value: 'per_question', label: '按单题' },
                        { value: 'global', label: '全局统一' },
                      ]}
                    />
                  </div>
                </div>

                {spaceMode === 'global' && (
                  <div className="flex items-center gap-2.5 pt-0.5">
                    <input
                      type="range"
                      min={0}
                      max={100}
                      step={5}
                      value={globalSpaceMm}
                      onChange={(e) => setGlobalSpaceMm(Number(e.target.value))}
                      aria-label="全局作答留白高度"
                      className="h-1.5 flex-1 cursor-pointer accent-[var(--lg-accent)]"
                    />
                    <span className="w-12 text-right font-mono text-[12px] font-semibold text-[var(--lg-accent)]">
                      {globalSpaceMm}mm
                    </span>
                  </div>
                )}

                {!paperSpec.isThermal && (
                  <div className="flex items-center justify-between gap-2 border-t border-[var(--lg-separator)] pt-2">
                    <span className="lg-section-label">留白区辅助线（8.5mm 固定行距）</span>
                    <div className="w-40 shrink-0">
                      <LiquidSegmented
                        ariaLabel="留白辅助线样式"
                        size="xs"
                        value={spaceStyle}
                        onChange={setSpaceStyle}
                        options={[
                          { value: 'dotted', label: '点状横线' },
                          { value: 'blank', label: '纯净空白' },
                        ]}
                      />
                    </div>
                  </div>
                )}
              </div>

              {/* 4. 答案与解析位置 */}
              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <span className="lg-section-label">解析与答案位置</span>
                  {analysisPosition !== 'hidden' && (
                    <label className="inline-flex cursor-pointer items-center gap-1.5 text-[12px] text-[var(--lg-text-secondary)]">
                      <input
                        type="checkbox"
                        checked={showUserNote}
                        onChange={(e) => {
                          void haptics.selection();
                          setShowUserNote(e.target.checked);
                        }}
                        className="h-3.5 w-3.5 rounded accent-[var(--lg-accent)]"
                      />
                      <span>附带错因笔记</span>
                    </label>
                  )}
                </div>
                <LiquidSegmented
                  ariaLabel="解析与答案位置"
                  size="sm"
                  value={analysisPosition}
                  onChange={setAnalysisPosition}
                  options={[
                    { value: 'hidden', label: '隐藏解析' },
                    { value: 'inline', label: '紧跟题下' },
                    { value: 'end', label: '附在卷尾' },
                  ]}
                />
              </div>

              {/* 5. 自定义抬头标题与日期 */}
              <div className="grid grid-cols-5 gap-2">
                <div className="col-span-3 space-y-1">
                  <label htmlFor="print-doc-title" className="lg-section-label">
                    试卷抬头标题
                  </label>
                  <input
                    id="print-doc-title"
                    type="text"
                    value={docTitle}
                    onChange={(e) => setDocTitle(e.target.value)}
                    placeholder="例如：高一数学周测错题卷"
                    className="lg-input h-9 px-3 text-[13px]"
                  />
                </div>
                <div className="col-span-2 space-y-1">
                  <label htmlFor="print-doc-date" className="lg-section-label">
                    日期
                  </label>
                  <input
                    id="print-doc-date"
                    type="date"
                    value={docDate}
                    onChange={(e) => setDocDate(e.target.value)}
                    className="lg-input h-9 px-2.5 text-[12px]"
                  />
                </div>
              </div>

              {/* 6. 题目顺序管理折叠列表 */}
              <div className="overflow-hidden rounded-[20px] border border-[var(--lg-card-border)] bg-[var(--lg-surface)]/85">
                <button
                  type="button"
                  onClick={() => {
                    void haptics.selection();
                    setOrderPanelOpen((v) => !v);
                  }}
                  className="flex w-full items-center justify-between px-3.5 py-2.5 text-left text-[13px] font-semibold text-[var(--lg-text)]"
                >
                  <span className="inline-flex items-center gap-1.5">
                    <ListOrdered className="h-4 w-4 text-[var(--lg-accent)]" />
                    组卷题序管理（{printQuestions.length} 题）
                  </span>
                  {orderPanelOpen ? (
                    <ChevronUp className="h-4 w-4 text-[var(--lg-text-tertiary)]" />
                  ) : (
                    <ChevronDown className="h-4 w-4 text-[var(--lg-text-tertiary)]" />
                  )}
                </button>

                {orderPanelOpen && (
                  <div className="border-t border-[var(--lg-separator)] p-2.5">
                    {printQuestions.length === 0 ? (
                      <div className="flex items-center justify-between px-2 py-2 text-[12px] text-[var(--lg-text-secondary)]">
                        <span>当前组卷列表为空</span>
                        {defaultIds.length > 0 && (
                          <button
                            type="button"
                            onClick={handleResetOrder}
                            className="inline-flex items-center gap-1 rounded-full bg-[var(--lg-accent-soft)] px-2.5 py-1 text-[11px] font-semibold text-[var(--lg-accent)]"
                          >
                            <RotateCcw className="h-3 w-3" />
                            重新载入
                          </button>
                        )}
                      </div>
                    ) : (
                      <div className="space-y-1.5">
                        {printQuestions.map((q, index) => (
                          <div
                            key={q.id}
                            className="flex items-center justify-between gap-2 rounded-xl bg-[var(--lg-surface-secondary)] px-2.5 py-1.5 text-[12px]"
                          >
                            <div className="flex min-w-0 items-center gap-1.5">
                              <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-[var(--lg-accent-soft)] font-mono text-[11px] font-semibold text-[var(--lg-accent)]">
                                {index + 1}
                              </span>
                              <span className="shrink-0 rounded-md bg-[var(--lg-surface-tertiary)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--lg-text-secondary)]">
                                {q.subject || '其他'}
                              </span>
                              <span className="truncate text-[var(--lg-text)]">
                                {summarizeQuestionText(q)}
                              </span>
                            </div>
                            <div className="flex shrink-0 items-center gap-0.5">
                              <button
                                type="button"
                                disabled={index === 0}
                                onClick={() => handleMoveUp(index)}
                                aria-label={`将第 ${index + 1} 题上移`}
                                className="flex h-7 w-7 items-center justify-center rounded-full text-[var(--lg-text-secondary)] active:bg-[var(--lg-surface-tertiary)] disabled:opacity-30"
                              >
                                <ArrowUp className="h-3.5 w-3.5" />
                              </button>
                              <button
                                type="button"
                                disabled={index === printQuestions.length - 1}
                                onClick={() => handleMoveDown(index)}
                                aria-label={`将第 ${index + 1} 题下移`}
                                className="flex h-7 w-7 items-center justify-center rounded-full text-[var(--lg-text-secondary)] active:bg-[var(--lg-surface-tertiary)] disabled:opacity-30"
                              >
                                <ArrowDown className="h-3.5 w-3.5" />
                              </button>
                              <button
                                type="button"
                                onClick={() => handleRemoveQuestion(q.id)}
                                aria-label={`将第 ${index + 1} 题移出本次组卷`}
                                className="flex h-7 w-7 items-center justify-center rounded-full text-[var(--lg-red)] active:bg-[var(--lg-red-soft)]"
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </button>
                            </div>
                          </div>
                        ))}

                        {orderedIds.join(',') !== defaultIdsKey && defaultIds.length > 0 && (
                          <div className="flex justify-end pt-1">
                            <button
                              type="button"
                              onClick={handleResetOrder}
                              className="inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-medium text-[var(--lg-accent)] active:bg-[var(--lg-accent-soft)]"
                            >
                              <RotateCcw className="h-3 w-3" />
                              恢复初始题序
                            </button>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* 纸张预览工作台（屏幕下等比缩放适配手机宽度，打印时 100% 物理尺寸显式分页输出） */}
      <div ref={stageRef} className="print-preview-stage flex-1">
        {!isLoading && isFallbackMode && activeQuestions.length > 0 && (
          <div className="no-print lg-bar mb-3 flex w-full max-w-md items-center justify-between gap-2 rounded-2xl px-3.5 py-2 text-[12px] text-[var(--lg-text-secondary)]">
            <span className="truncate">
              未勾选特定错题，已自动载入最近 {Math.min(10, activeQuestions.length)} 题
            </span>
            <button
              type="button"
              onClick={onBack}
              className="shrink-0 rounded-full bg-[var(--lg-accent-soft)] px-2.5 py-1 text-[11px] font-semibold text-[var(--lg-accent)] active:opacity-80"
            >
              去勾选
            </button>
          </div>
        )}

        {printError && (
          <div className="no-print mb-3 flex w-full max-w-md items-center justify-between gap-2 rounded-2xl border border-[var(--lg-red)]/30 bg-[var(--lg-red-soft)] px-3.5 py-2 text-[12px] text-[var(--lg-red)]">
            <span>{printError}</span>
            <button
              type="button"
              onClick={() => setPrintError(null)}
              aria-label="关闭错误提示"
              className="rounded-full p-1"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        {pdfNotice && (
          <div className="no-print mb-3 flex w-full max-w-md items-center justify-between gap-2 rounded-2xl border border-[var(--lg-accent-border)] bg-[var(--lg-accent-soft)] px-3.5 py-2 text-[12px] font-medium text-[var(--lg-accent)]">
            <span>{pdfNotice}</span>
            <button
              type="button"
              onClick={() => setPdfNotice(null)}
              aria-label="关闭导出提示"
              className="rounded-full p-1"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        {oversizedPageCount > 0 && !oversizedTipDismissed && (
          <div className="no-print mb-3 flex w-full max-w-md items-start justify-between gap-2 rounded-2xl border border-[var(--lg-orange)]/30 bg-[var(--lg-orange-soft)] px-3.5 py-2.5 text-[12px] text-[var(--lg-orange)]">
            <div className="flex min-w-0 items-start gap-2">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              <span className="leading-relaxed">
                有 {oversizedPageCount} 页包含超高单题，已自动放宽页高防截断与压盖页脚；建议适当调小该题留白
                {effectiveColumns === 'double' ? '或切换单栏排版' : ''}。
              </span>
            </div>
            <button
              type="button"
              onClick={() => setOversizedTipDismissed(true)}
              aria-label="忽略超高题目提示"
              className="shrink-0 rounded-full p-1"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        {/* 屏幕预览缩放与页数信息胶囊（打印时自动隐藏） */}
        {printQuestions.length > 0 && (
          <div className="no-print lg-capsule mb-3 flex items-center gap-2 px-3.5 py-1 text-[11px] font-medium text-[var(--lg-text-secondary)]">
            <span>
              {paperSpec.label} ({paperSpec.widthMm}mm · 边距 {paperSpec.marginMm}mm)
            </span>
            <span className="opacity-40">·</span>
            <span>{effectiveColumns === 'double' ? '显式双栏' : '单栏'}</span>
            {!paperSpec.isThermal && (
              <>
                <span className="opacity-40">·</span>
                <span>共 {effectiveSheets.length} 页</span>
              </>
            )}
            <span className="opacity-40">·</span>
            <span>缩放 {Math.round(previewScale * 100)}%</span>
          </div>
        )}

        {isLoading ? (
          <div className="no-print mt-12 flex items-center gap-2 text-[14px] text-[var(--lg-text-secondary)]">
            <Loader2 className="h-4 w-4 animate-spin text-[var(--lg-accent)]" />
            正在载入错题数据...
          </div>
        ) : printQuestions.length === 0 ? (
          <div className="no-print lg-card mt-8 w-full max-w-sm px-6 py-10 text-center">
            <p className="text-[15px] font-semibold text-[var(--lg-text)]">暂无可排版的错题</p>
            <p className="mt-1.5 text-[12px] leading-relaxed text-[var(--lg-text-secondary)]">
              {activeQuestions.length > 0
                ? '你已移出本次组卷的全部题目，可重新载入或返回错题本重新勾选。'
                : '错题本中还没有收录错题，请先拍照收录后再来自由排版打印。'}
            </p>
            <div className="mt-5 flex items-center justify-center gap-2.5">
              {defaultIds.length > 0 && (
                <button
                  type="button"
                  onClick={handleResetOrder}
                  className="lg-pill-btn h-9 px-3.5 text-[12px] font-medium"
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                  重新载入
                </button>
              )}
              <button
                type="button"
                onClick={onBack}
                className="lg-primary-pill h-9 px-4 text-[12px] font-semibold"
              >
                返回错题本勾选
              </button>
            </div>
          </div>
        ) : (
          <div
            className="print-preview-frame"
            style={{
              width: `${Math.ceil(stackSize.width * previewScale)}px`,
              height: `${Math.ceil(stackSize.height * previewScale)}px`,
            }}
          >
            <div
              className="print-preview-scaler"
              style={{
                width: `${stackSize.width}px`,
                transform: `scale(${previewScale})`,
              }}
            >
              {paperSpec.isThermal ? (
                /* 80mm / 58mm 热敏卷纸：连续单栏流式输出 */
                <div
                  ref={previewStackRef}
                  className={`print-sheet ${paperSpec.cssClass} font-${fontSize}`}
                >
                  {renderDocHeader()}
                  <div className="print-explicit-single">
                    {printQuestions.map((q, idx) =>
                      renderQuestionCard(q, idx, { isMeasuring: false }),
                    )}
                  </div>
                  {analysisPosition === 'end' && questionsWithAnswers.length > 0 && (
                    <section className="print-thermal-answers">
                      {renderAnswersHeader()}
                      <div className="print-explicit-single">
                        {questionsWithAnswers.map((entry, idx) =>
                          renderAnswerItem(entry, idx, { isMeasuring: false }),
                        )}
                      </div>
                    </section>
                  )}
                </div>
              ) : (
                /* A4 / B5：显式独立纸张容器，左栏填满再填右栏，满页自动开新页 */
                <div ref={previewStackRef} className="print-pages-stack">
                  {effectiveSheets.map((sheet, sheetIdx) => (
                    <section
                      key={`${sheet.kind}-${sheetIdx}`}
                      className={`print-sheet print-sheet-page ${paperSpec.cssClass} font-${fontSize}${
                        sheet.isOversized ? ' is-oversized' : ''
                      }`}
                    >
                      {sheet.showHeader &&
                        (sheet.kind === 'questions'
                          ? renderDocHeader()
                          : renderAnswersHeader())}

                      <div className="print-page-body">
                        {numericColumnCount === 2 ? (
                          <div className="print-explicit-double">
                            {[0, 1].map((colIndex) => (
                              <div key={colIndex} className="print-explicit-col">
                                {(sheet.columns[colIndex] ?? []).map((itemIndex) =>
                                  sheet.kind === 'questions'
                                    ? renderQuestionCard(
                                        printQuestions[itemIndex],
                                        itemIndex,
                                        { isMeasuring: false },
                                      )
                                    : renderAnswerItem(
                                        questionsWithAnswers[itemIndex],
                                        itemIndex,
                                        { isMeasuring: false },
                                      ),
                                )}
                              </div>
                            ))}
                          </div>
                        ) : (
                          <div className="print-explicit-single">
                            {(sheet.columns[0] ?? []).map((itemIndex) =>
                              sheet.kind === 'questions'
                                ? renderQuestionCard(
                                    printQuestions[itemIndex],
                                    itemIndex,
                                    { isMeasuring: false },
                                  )
                                : renderAnswerItem(
                                    questionsWithAnswers[itemIndex],
                                    itemIndex,
                                    { isMeasuring: false },
                                  ),
                            )}
                          </div>
                        )}
                      </div>

                      <footer className="print-page-footer">
                        <span className="truncate">
                          {docTitle.trim() || '错题巩固练习卷'}
                          {sheet.kind === 'answers' ? ' · 参考答案与解析' : ''}
                        </span>
                        <span className="shrink-0">
                          第 {sheetIdx + 1} 页 / 共 {effectiveSheets.length} 页
                        </span>
                      </footer>
                    </section>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
