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
  RefreshCw,
  RotateCcw,
  SlidersHorizontal,
  Sparkles,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import { isNativeIOSPlatform } from 'native-ios-kit';
import { FriendlyErrorBanner } from '../../components/FriendlyErrorBanner';
import { LiquidSegmented } from '../../components/LiquidSegmented';
import { ModalShell } from '../../components/ModalShell';
import { PlatformSwitch } from '../../components/PlatformSwitch';
import { TopScrollEdge } from '../../components/TopScrollEdge';
import { db, resolveEffectiveAnalysisConfig } from '../../db';
import { getSubjectLabel, t as translate, useI18n } from '../../i18n';
import type { MistakeQuestion } from '../../types/schema';
import { useBlobUrls } from '../../utils/blobUrlPool';
import { useBackHandler } from '../../utils/androidBack';
import { useBodyScrollLock } from '../../utils/bodyScrollLock';
import { haptics } from '../../utils/haptics';
import { isCompactFigureBBox } from '../../utils/inkAwareCrop';
import { renderMistakeHtml, type FigureRenderMeta } from '../../utils/markdown';
import { validateAndRenderSmilesSvg } from '../../utils/smilesRenderer';
import { hasNativeShellChrome, useNativeTopBar } from '../../utils/nativeIOSKit';
import { useHideNativeTabBar } from '../../utils/nativeTabBar';
import { useIsAndroidM3 } from '../../utils/platform';
import { usePlatformCapabilities } from '../../utils/platformCapabilities';
import { generateQuestionAnalysis } from './analysisService';
import {
  executePrint,
  exportMistakePdf,
  isNativeAndroidPlatform,
} from './printAdapter';
import {
  buildExplicitPrintSheets,
  fitOverflowingKatex,
  FONT_SIZE_OPTIONS,
  loadPrintSettings,
  mmToPx,
  PAPER_SPECS,
  savePrintSettings,
  serializePrintSheets,
  type AnalysisPosition,
  type ColumnLayout,
  type FontSizeLevel,
  type PaperType,
  type PrintPageSheet,
  type PrintSplitSlice,
  type SpaceMode,
  type SpaceStyle,
  type SplittableItemSpec,
} from './printLayout';
import {
  buildPdfExportFilename,
  loadPdfFilenameTemplate,
  savePdfFilenameTemplate,
  subscribePdfFilenameTemplate,
} from './printFilename';
import { PdfFilenameTemplateEditor } from './PdfFilenameTemplateEditor';
import './print.css';

const DOTTED_LINE_PITCH_MM = 8.5;
const PREVIEW_STAGE_HORIZONTAL_PADDING_PX = 28; // 左右各留 14px 呼吸边距（12px–16px）
const THERMAL_PREVIEW_MAX_SCALE = 1.8;
const ANALYSIS_CONCURRENCY = 2;
const EMPTY_QUESTIONS: MistakeQuestion[] = [];
const EMPTY_PRINT_SHEETS: PrintPageSheet[] = [];

interface AnalysisBatchError {
  questionIndex: number;
  message: string;
}

interface AnalysisBatchState {
  running: boolean;
  total: number;
  completed: number;
  succeeded: number;
  failed: number;
  cancelled: boolean;
  errors: AnalysisBatchError[];
  configError: string | null;
}

const INITIAL_ANALYSIS_BATCH: AnalysisBatchState = {
  running: false,
  total: 0,
  completed: 0,
  succeeded: 0,
  failed: 0,
  cancelled: false,
  errors: [],
  configError: null,
};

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
  const figureToken = translate('print.summary.figureToken');
  const formulaToken = translate('print.summary.formulaToken');
  const cleaned = (q.markdownContent || '')
    .replace(/\{\{[A-Za-z0-9_-]+\}\}/g, figureToken)
    .replace(/\$\$[\s\S]*?\$\$/g, formulaToken)
    .replace(/\$[^$\n]+\$/g, formulaToken)
    .replace(/[#*_>`~-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (cleaned) {
    return cleaned.length > 28 ? `${cleaned.slice(0, 28)}…` : cleaned;
  }
  return q.renderMode === 'crop_only'
    ? translate('print.summary.cropOnly')
    : translate('print.summary.untitled');
}

function measureElementOuterHeightPx(el: HTMLElement | null): number {
  if (!el) return 0;
  const rect = el.getBoundingClientRect();
  const style = window.getComputedStyle(el);
  const marginTop = parseFloat(style.marginTop) || 0;
  const marginBottom = parseFloat(style.marginBottom) || 0;
  return Math.ceil(rect.height + marginTop + marginBottom);
}

/**
 * 测量元素自身高度（含 marginTop，不含末项会被移除的 marginBottom）与其尾距 gapPx，
 * 消除测量沙箱内普通 <div> 未触发 :last-child 而凭空多算 4.5mm 的偏差。
 */
function measureElementBoxAndGapPx(el: HTMLElement | null): {
  boxHeightPx: number;
  gapPx: number;
} {
  if (!el) return { boxHeightPx: 0, gapPx: 0 };
  const rect = el.getBoundingClientRect();
  const style = window.getComputedStyle(el);
  const marginTop = parseFloat(style.marginTop) || 0;
  const marginBottom = parseFloat(style.marginBottom) || 0;
  return {
    boxHeightPx: Math.ceil(rect.height + marginTop),
    gapPx: Math.ceil(marginBottom),
  };
}

/**
 * 将已通过 DOMPurify 净化的 HTML 拆分为顶层元素块数组，供超长单题跨页拆分渲染。
 * 若存在非空白顶层纯文本节点则安全返回空数组（不拆分），保证 DOM 与块列表 1:1 严格一致。
 */
function splitHtmlTopLevelBlocks(html: string): string[] {
  if (!html || typeof document === 'undefined') return [];
  const template = document.createElement('template');
  template.innerHTML = html;
  const blocks: string[] = [];
  for (const node of Array.from(template.content.childNodes)) {
    if (node.nodeType === Node.ELEMENT_NODE) {
      blocks.push((node as HTMLElement).outerHTML);
    } else if (node.nodeType === Node.TEXT_NODE) {
      if ((node.nodeValue ?? '').trim().length > 0) {
        return [];
      }
    }
  }
  return blocks;
}

/**
 * 仅在单题/单条解析超出首页可用栏高时测量其可拆分子块真实高度，
 * 确保普通短题保持零额外 DOM 测量开销。
 */
function measureSplittableSpec(
  cardEl: HTMLElement | null,
  expectedBlockCount: number,
  kind: 'question' | 'answer',
): SplittableItemSpec | undefined {
  if (!cardEl) return undefined;
  const style = window.getComputedStyle(cardEl);
  const cardChromeHeightPx = Math.ceil(
    (parseFloat(style.paddingTop) || 0) +
      (parseFloat(style.paddingBottom) || 0) +
      (parseFloat(style.borderTopWidth) || 0) +
      (parseFloat(style.borderBottomWidth) || 0),
  );

  const headEl = cardEl.querySelector<HTMLElement>(
    kind === 'question' ? ':scope > .print-question-head' : ':scope > .print-analysis-label',
  );
  const bodyEl = cardEl.querySelector<HTMLElement>(':scope > .print-question-body');
  const answerSpaceEl =
    kind === 'question'
      ? cardEl.querySelector<HTMLElement>(':scope > .print-answer-space')
      : null;
  const trailingBoxEl = cardEl.querySelector<HTMLElement>(
    kind === 'question' ? ':scope > .print-inline-analysis' : ':scope > .print-note-box',
  );

  const bodyChildren = bodyEl ? Array.from(bodyEl.children) as HTMLElement[] : [];
  if (expectedBlockCount > 0 && bodyChildren.length !== expectedBlockCount) {
    return undefined;
  }

  const bodyElHeightPx = bodyEl ? measureElementOuterHeightPx(bodyEl) : 0;
  const blockHeightsPx =
    expectedBlockCount > 0
      ? bodyChildren.map((child) => measureElementOuterHeightPx(child))
      : bodyElHeightPx > 0
        ? [bodyElHeightPx]
        : [];

  return {
    headHeightPx: measureElementOuterHeightPx(headEl),
    cardChromeHeightPx,
    blockHeightsPx,
    answerSpaceHeightPx: measureElementOuterHeightPx(answerSpaceEl),
    inlineAnalysisHeightPx: measureElementOuterHeightPx(trailingBoxEl),
  };
}

export interface PrintPageProps {
  questionIds: string[];
  initialFolderId?: string | null;
  viewport?: import('../../hooks/useViewportMode').ViewportState;
  onBack: () => void;
}

export function PrintPage({
  questionIds,
  initialFolderId = null,
  viewport,
  onBack,
}: PrintPageProps) {
  const isDualPrint = viewport?.mode === 'expanded-dual';
  const { t, locale } = useI18n();
  const isAndroidM3 = useIsAndroidM3();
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
  // 记住上次开启详解时的排布位置，方便开关自由切换
  const [preferredAnalysisPos, setPreferredAnalysisPos] = useState<'inline' | 'end'>(
    initialSettings.analysisPosition === 'inline' ? 'inline' : 'end',
  );
  const [showUserNote, setShowUserNote] = useState<boolean>(initialSettings.showUserNote);
  const [docTitle, setDocTitle] = useState<string>(initialSettings.docTitle);
  const [docDate, setDocDate] = useState<string>(getTodayDateString);
  const [filenameTemplate, setFilenameTemplate] = useState<string>(() =>
    loadPdfFilenameTemplate(),
  );
  useEffect(() => {
    return subscribePdfFilenameTemplate(() => {
      setFilenameTemplate(loadPdfFilenameTemplate());
    });
  }, []);
  const handleFilenameTemplateChange = useCallback((next: string) => {
    setFilenameTemplate(next);
    if (next.trim().length > 0) {
      savePdfFilenameTemplate(next);
    }
  }, []);
  const handleFilenameTemplateBlur = useCallback(() => {
    setFilenameTemplate((prev) => {
      if (prev.trim().length === 0) {
        return savePdfFilenameTemplate('');
      }
      return prev;
    });
  }, []);
  const effectiveDocTitle = docTitle.trim() || t('print.defaultDocTitle');

  const paperOptions = useMemo(
    () => [
      { value: 'a4' as const, label: 'A4', subLabel: '210mm' },
      { value: 'b5' as const, label: 'B5', subLabel: '176mm' },
      { value: 'thermal80' as const, label: t('print.paper.thermal80Short'), subLabel: '80mm' },
      { value: 'thermal58' as const, label: t('print.paper.thermal58Short'), subLabel: '58mm' },
    ],
    [t],
  );

  const fontSizeOptions = useMemo(
    () =>
      FONT_SIZE_OPTIONS.map((opt) => ({
        ...opt,
        label:
          opt.value === 'small'
            ? t('print.fontSize.small')
            : opt.value === 'normal'
              ? t('print.fontSize.normal')
              : opt.value === 'large'
                ? t('print.fontSize.large')
                : opt.label,
      })),
    [t],
  );

  // AI 详解批量生成状态、同步重入锁、卸载守卫与取消控制器
  const [analysisBatch, setAnalysisBatch] =
    useState<AnalysisBatchState>(INITIAL_ANALYSIS_BATCH);
  const [analysisFailureDismissed, setAnalysisFailureDismissed] = useState(false);
  const analysisAbortRef = useRef<AbortController | null>(null);
  const analysisRunningRef = useRef(false);
  const isUnmountedRef = useRef(false);

  useEffect(() => {
    isUnmountedRef.current = false;
    return () => {
      isUnmountedRef.current = true;
      analysisAbortRef.current?.abort();
    };
  }, []);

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
  const [drawerTab, setDrawerTab] = useState<'layout' | 'content'>('layout');
  const [orderPanelOpen, setOrderPanelOpen] = useState<boolean>(false);
  const [isPrinting, setIsPrinting] = useState<boolean>(false);
  const [isExportingPdf, setIsExportingPdf] = useState<boolean>(false);
  const [printError, setPrintError] = useState<string | null>(null);
  const [pdfNotice, setPdfNotice] = useState<string | null>(null);

  const caps = usePlatformCapabilities();
  const isNativeIOS = isNativeIOSPlatform();
  const hasNativeChrome = hasNativeShellChrome();
  const printTopEdgeRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!hasNativeChrome || !isNativeIOS) return;
    const handleScroll = () => {
      if (printTopEdgeRef.current) {
        printTopEdgeRef.current.style.opacity = String(
          Math.min(1, Math.max(0, window.scrollY / 28)),
        );
      }
    };
    handleScroll();
    window.addEventListener('scroll', handleScroll, { passive: true });
    return () => {
      window.removeEventListener('scroll', handleScroll);
    };
  }, [hasNativeChrome, isNativeIOS]);

  useHideNativeTabBar(controlsOpen);
  useBodyScrollLock(controlsOpen);
  useBackHandler(controlsOpen, () => {
    void haptics.impactLight();
    setControlsOpen(false);
    return true;
  });

  // 读取全部未删除错题（按 createdAt 倒序）与未删除文件夹（供自定义 PDF 文件名 {folder} 解析）
  const allQuestions = useLiveQuery(
    async () => {
      const list = await db.questions.orderBy('createdAt').reverse().toArray();
      return list.filter((q) => q.deleted !== true);
    },
    [],
    undefined as MistakeQuestion[] | undefined,
  );

  const activeFolders = useLiveQuery(
    async () => {
      const list = await db.folders.toArray();
      return list.filter((f) => f.deleted !== true);
    },
    [],
    [] as Array<{ id: string; name: string }>,
  );

  const folderNameMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const f of activeFolders) {
      map.set(f.id, f.name);
    }
    return map;
  }, [activeFolders]);

  const isLoading = allQuestions === undefined;
  const activeQuestions = allQuestions ?? EMPTY_QUESTIONS;

  const questionMap = useMemo(() => {
    const map = new Map<string, MistakeQuestion>();
    for (const q of activeQuestions) {
      map.set(q.id, q);
    }
    return map;
  }, [activeQuestions]);

  // 根据传入 questionIds 或自动回退最近 10 题（若按指定文件夹进入则优先该文件夹内最近 10 题）计算默认组卷列表
  const defaultIds = useMemo(() => {
    if (questionIds.length > 0) {
      return questionIds.filter((id) => questionMap.has(id));
    }
    if (initialFolderId) {
      const inFolder = activeQuestions.filter((q) => q.folderId === initialFolderId);
      if (inFolder.length > 0) {
        return inFolder.slice(0, 10).map((q) => q.id);
      }
    }
    return activeQuestions.slice(0, 10).map((q) => q.id);
  }, [questionIds, questionMap, activeQuestions, initialFolderId]);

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

  // 解析 {folder}：全部待打印题目同属同一非空文件夹时填充；否则留空（由模板引擎自动折叠分隔符）
  const resolvedFolderName = useMemo(() => {
    if (printQuestions.length === 0) {
      return initialFolderId ? (folderNameMap.get(initialFolderId) ?? '') : '';
    }
    const folderIds = new Set(printQuestions.map((q) => (q.folderId ?? '').trim()));
    if (folderIds.size === 1) {
      const soleId = Array.from(folderIds)[0];
      if (soleId) {
        return folderNameMap.get(soleId) ?? '';
      }
    }
    return '';
  }, [printQuestions, initialFolderId, folderNameMap]);

  // 解析 {subject}：仅当所有题目属于同一非「未分类」学科时填充本地化学科名；跨多学科或未分类时留空
  const resolvedSingleSubject = useMemo(() => {
    if (printQuestions.length === 0) return '';
    const uniqueSubjects = new Set(
      printQuestions
        .map((q) => (q.subject ?? '').trim())
        .filter((s) => s.length > 0 && s !== '未分类'),
    );
    if (uniqueSubjects.size === 1) {
      return getSubjectLabel(Array.from(uniqueSubjects)[0], locale);
    }
    return '';
  }, [printQuestions, locale]);

  // 按自定义文件名模板生成导出与打印使用的安全基础文件名（不含 .pdf 后缀，原生层自动补齐 .pdf，打印层避免 .pdf.pdf）
  const exportFilenameBase = useMemo(
    () =>
      buildPdfExportFilename(
        filenameTemplate,
        {
          folder: resolvedFolderName,
          title: effectiveDocTitle,
          subject: resolvedSingleSubject,
          date: docDate,
          count: printQuestions.length,
          locale,
        },
        { includeExtension: false, fallbackName: effectiveDocTitle },
      ),
    [
      filenameTemplate,
      resolvedFolderName,
      effectiveDocTitle,
      resolvedSingleSubject,
      docDate,
      printQuestions.length,
      locale,
    ],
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

  // 预渲染启用「矢量」模式的单分子 SMILES SVG，保证 PDF 导出与纸质打印均为真矢量线条
  const vectorFigureTargets = useMemo(() => {
    const targets: Array<{ key: string; smiles: string }> = [];
    for (const q of printQuestions) {
      if (q.renderMode !== 'hybrid') continue;
      for (const fig of q.figures ?? []) {
        if (fig.renderMode === 'vector' && fig.smiles?.trim()) {
          targets.push({ key: `${q.id}:${fig.id}`, smiles: fig.smiles.trim() });
        }
      }
    }
    return targets;
  }, [printQuestions]);

  const vectorSig = useMemo(
    () => vectorFigureTargets.map((item) => `${item.key}:${item.smiles}`).join('|'),
    [vectorFigureTargets],
  );
  const [vectorSvgMap, setVectorSvgMap] = useState<Record<string, string>>({});
  const vectorSvgResolvedSigRef = useRef<string>('');
  const vectorSvgWaitersRef = useRef<Array<() => void>>([]);

  const notifyVectorSvgWaiters = useCallback(() => {
    const waiters = vectorSvgWaitersRef.current;
    vectorSvgWaitersRef.current = [];
    waiters.forEach((resolve) => resolve());
  }, []);

  useEffect(() => {
    if (vectorFigureTargets.length === 0) {
      vectorSvgResolvedSigRef.current = vectorSig;
      setVectorSvgMap((prev) => (Object.keys(prev).length === 0 ? prev : {}));
      notifyVectorSvgWaiters();
      return;
    }
    let cancelled = false;
    void (async () => {
      const next: Record<string, string> = {};
      for (const item of vectorFigureTargets) {
        const svg = await validateAndRenderSmilesSvg(item.smiles);
        if (cancelled) return;
        if (svg) next[item.key] = svg;
      }
      if (!cancelled) {
        vectorSvgResolvedSigRef.current = vectorSig;
        setVectorSvgMap(next);
        notifyVectorSvgWaiters();
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [vectorSig, vectorFigureTargets, notifyVectorSvgWaiters]);

  const vectorSigRef = useRef<string>(vectorSig);
  vectorSigRef.current = vectorSig;

  const waitForVectorSvgsReady = useCallback(async () => {
    if (vectorSvgResolvedSigRef.current !== vectorSigRef.current) {
      await new Promise<void>((resolve) => {
        const timer = window.setTimeout(resolve, 8000);
        vectorSvgWaitersRef.current.push(() => {
          window.clearTimeout(timer);
          resolve();
        });
      });
    }
    await new Promise<void>((resolve) => {
      window.requestAnimationFrame(() => {
        window.requestAnimationFrame(() => resolve());
      });
    });
  }, []);

  // 预渲染题干与解析 HTML 及顶层块列表，避免操作面板交互时重复运行 KaTeX
  const renderedContentMap = useMemo(() => {
    const map = new Map<
      string,
      {
        bodyHtml: string;
        analysisHtml: string;
        bodyBlocks: string[];
        analysisBlocks: string[];
      }
    >();
    for (const q of printQuestions) {
      const figUrlMap: Record<string, string> = {};
      const figMetaMap: Record<string, FigureRenderMeta> = {};
      for (const fig of q.figures ?? []) {
        const url = blobUrlMap[fig.blobKey];
        if (url) {
          figUrlMap[fig.id] = url;
        }
        const compact = isCompactFigureBBox(fig.bbox);
        const vectorSvg =
          fig.smiles && fig.renderMode === 'vector'
            ? vectorSvgMap[`${q.id}:${fig.id}`]
            : undefined;
        if (compact || vectorSvg) {
          figMetaMap[fig.id] = {
            ...(compact ? { compact: true } : {}),
            ...(vectorSvg ? { vectorSvg } : {}),
          };
        }
      }
      const bodyHtml =
        q.renderMode === 'hybrid'
          ? renderMistakeHtml(q.markdownContent, figUrlMap, figMetaMap)
          : '';
      const analysisHtml = q.aiAnalysis
        ? renderMistakeHtml(q.aiAnalysis, figUrlMap, figMetaMap)
        : '';
      const bodyBlocks = bodyHtml ? splitHtmlTopLevelBlocks(bodyHtml) : [];
      const analysisBlocks = analysisHtml ? splitHtmlTopLevelBlocks(analysisHtml) : [];
      map.set(q.id, {
        bodyHtml: bodyBlocks.length > 0 ? bodyBlocks.join('') : bodyHtml,
        analysisHtml: analysisBlocks.length > 0 ? analysisBlocks.join('') : analysisHtml,
        bodyBlocks,
        analysisBlocks,
      });
    }
    return map;
  }, [printQuestions, blobUrlMap, vectorSvgMap, locale]);

  // 纸张规格与有效分栏（热敏纸强制单栏）
  const paperSpec = PAPER_SPECS[paperType];
  const localizedPaperLabel =
    paperType === 'thermal80'
      ? t('print.paper.thermal80Short')
      : paperType === 'thermal58'
        ? t('print.paper.thermal58Short')
        : paperSpec.label;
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
    // 纸张切换后立即触发重新测量分页与高度
    bumpMeasureVersion();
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

  // 实时统计当前待打印题目中缺失 AI 详解的题目列表（保留原始 1-based 题号）
  const missingAnalysisEntries = useMemo(() => {
    return printQuestions
      .map((q, idx) => ({ question: q, index: idx + 1 }))
      .filter(({ question }) => !question.aiAnalysis || !question.aiAnalysis.trim());
  }, [printQuestions]);

  const includeAnalysis = analysisPosition !== 'hidden';

  const handleToggleIncludeAnalysis = (checked: boolean) => {
    void haptics.selection();
    if (checked) {
      setAnalysisPosition(preferredAnalysisPos);
    } else {
      setAnalysisPosition('hidden');
    }
  };

  const handleSelectAnalysisPosition = (nextPos: 'inline' | 'end') => {
    setPreferredAnalysisPos(nextPos);
    setAnalysisPosition(nextPos);
  };

  // 一键并发批量生成 AI 错题详解（2 并发、同步 ref 防重入、支持实时进度、取消与单题失败容错）
  const handleBatchGenerateAnalysis = useCallback(
    async (mode: 'missing' | 'all') => {
      if (analysisRunningRef.current || analysisBatch.running) return;
      const targets =
        mode === 'missing'
          ? missingAnalysisEntries
          : printQuestions.map((q, idx) => ({ question: q, index: idx + 1 }));

      if (targets.length === 0) return;

      analysisRunningRef.current = true;
      setAnalysisFailureDismissed(false);
      let controller: AbortController | null = null;
      try {
        void haptics.impactMedium();

        // 先校验有效详解模型配置，避免缺少 API Key 时空转
        let effectiveConfig;
        try {
          effectiveConfig = await resolveEffectiveAnalysisConfig();
        } catch (err) {
          if (isUnmountedRef.current) return;
          void haptics.notifyWarning();
          setAnalysisBatch({
            ...INITIAL_ANALYSIS_BATCH,
            configError:
              err instanceof Error ? err.message : t('print.aiBatchConfigErrorRead'),
          });
          return;
        }

        if (isUnmountedRef.current) return;

        if (!effectiveConfig.apiKey?.trim()) {
          void haptics.notifyWarning();
          setAnalysisBatch({
            ...INITIAL_ANALYSIS_BATCH,
            configError:
              effectiveConfig.mode === 'custom'
                ? t('print.aiBatchMissingKeyCustom')
                : t('print.aiBatchMissingKeyVision'),
          });
          return;
        }

        if (!effectiveConfig.model?.trim()) {
          void haptics.notifyWarning();
          setAnalysisBatch({
            ...INITIAL_ANALYSIS_BATCH,
            configError:
              effectiveConfig.mode === 'custom'
                ? t('print.aiBatchMissingModelCustom')
                : t('print.aiBatchMissingModelVision'),
          });
          return;
        }

        if (isUnmountedRef.current) return;

        controller = new AbortController();
        analysisAbortRef.current = controller;

        setAnalysisBatch({
          running: true,
          total: targets.length,
          completed: 0,
          succeeded: 0,
          failed: 0,
          cancelled: false,
          errors: [],
          configError: null,
        });

        let nextCursor = 0;
        let succeededCount = 0;
        let failedCount = 0;

        const runWorker = async () => {
          while (controller && !controller.signal.aborted && !isUnmountedRef.current) {
            const currentIdx = nextCursor;
            nextCursor += 1;
            if (currentIdx >= targets.length) break;

            const item = targets[currentIdx];
            try {
              await generateQuestionAnalysis(
                item.question,
                effectiveConfig,
                controller.signal,
              );
              if (controller.signal.aborted || isUnmountedRef.current) break;
              succeededCount += 1;
              setAnalysisBatch((prev) => ({
                ...prev,
                completed: prev.completed + 1,
                succeeded: prev.succeeded + 1,
              }));
            } catch (err) {
              const isAbortError =
                controller.signal.aborted ||
                isUnmountedRef.current ||
                (err instanceof DOMException && err.name === 'AbortError') ||
                (err instanceof Error && err.name === 'AbortError');
              if (isAbortError) {
                break;
              }
              failedCount += 1;
              const message = err instanceof Error ? err.message : t('print.aiBatchGenFailed');
              setAnalysisBatch((prev) => ({
                ...prev,
                completed: prev.completed + 1,
                failed: prev.failed + 1,
                errors: [...prev.errors, { questionIndex: item.index, message }],
              }));
            }
          }
        };

        if (isUnmountedRef.current) return;
        const workerCount = Math.min(ANALYSIS_CONCURRENCY, targets.length);
        await Promise.all(Array.from({ length: workerCount }, () => runWorker()));

        if (isUnmountedRef.current) return;
        const wasCancelled = controller.signal.aborted;
        setAnalysisBatch((prev) => ({
          ...prev,
          running: false,
          cancelled: wasCancelled,
        }));

        if (wasCancelled) {
          void haptics.impactLight();
        } else if (failedCount === 0 && succeededCount > 0) {
          void haptics.notifySuccess();
        } else if (failedCount > 0) {
          void haptics.notifyWarning();
        }
      } finally {
        if (controller && analysisAbortRef.current === controller) {
          analysisAbortRef.current = null;
        }
        analysisRunningRef.current = false;
      }
    },
    [analysisBatch.running, missingAnalysisEntries, printQuestions, t],
  );

  const handleCancelBatchAnalysis = useCallback(() => {
    void haptics.impactLight();
    analysisAbortRef.current?.abort();
  }, []);

  // 学科汇总文本（显示在试卷抬头副标题中）
  const subjectSummary = useMemo(() => {
    const set = new Set<string>();
    for (const q of printQuestions) {
      if (q.subject) set.add(getSubjectLabel(q.subject, locale));
    }
    return Array.from(set).join(' / ');
  }, [printQuestions, locale]);

  // ===== 显式双栏分页测量与装箱（仅 A4 / B5，热敏纸走连续卷纸流） =====
  const measureRef = useRef<HTMLDivElement | null>(null);
  const previewStackRef = useRef<HTMLDivElement | null>(null);
  // 导出/打印期间冻结分页快照：阻止 .native-pdf-export 隐藏测量沙箱触发 ResizeObserver -> 0px 重分页塌缩
  const exportFrozenRef = useRef<boolean>(false);
  const [measureVersion, setMeasureVersion] = useState(0);
  const [oversizedTipDismissed, setOversizedTipDismissed] = useState(false);
  const bumpMeasureVersion = useCallback(() => {
    if (
      exportFrozenRef.current ||
      (typeof document !== 'undefined' &&
        document.documentElement.classList.contains('native-pdf-export'))
    ) {
      return;
    }
    setMeasureVersion((v) => v + 1);
  }, []);

  // 首帧未测量前的兜底分页结构，避免初始闪空（双栏均分至左右栏防止全挤左栏）
  const fallbackSheets = useMemo<PrintPageSheet[]>(() => {
    if (paperSpec.isThermal || printQuestions.length === 0) return EMPTY_PRINT_SHEETS;
    const splitColumns = (count: number): number[][] => {
      const indices = Array.from({ length: count }, (_, i) => i);
      if (numericColumnCount !== 2) return [indices];
      const leftCount = Math.ceil(count / 2);
      return [indices.slice(0, leftCount), indices.slice(leftCount)];
    };
    const sheets: PrintPageSheet[] = [
      {
        kind: 'questions',
        showHeader: true,
        columns: splitColumns(printQuestions.length),
      },
    ];
    if (analysisPosition === 'end' && questionsWithAnswers.length > 0) {
      sheets.push({
        kind: 'answers',
        showHeader: true,
        columns: splitColumns(questionsWithAnswers.length),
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
      if (
        exportFrozenRef.current ||
        document.documentElement.classList.contains('native-pdf-export') ||
        el.offsetWidth <= 0 ||
        el.offsetHeight <= 0
      ) {
        return;
      }
      if (rafId) window.cancelAnimationFrame(rafId);
      rafId = window.requestAnimationFrame(() => {
        if (
          exportFrozenRef.current ||
          document.documentElement.classList.contains('native-pdf-export') ||
          el.offsetWidth <= 0 ||
          el.offsetHeight <= 0
        ) {
          return;
        }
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
    // 导出/打印期间严格冻结分页快照，防止 .native-pdf-export 隐藏沙箱触发 0px 塌缩重分页
    if (
      exportFrozenRef.current ||
      (typeof document !== 'undefined' &&
        document.documentElement.classList.contains('native-pdf-export'))
    ) {
      return;
    }

    if (paperSpec.isThermal || printQuestions.length === 0) {
      lastSheetsSigRef.current = '';
      setPaginatedSheets((prev) => (prev.length === 0 ? prev : EMPTY_PRINT_SHEETS));
      return;
    }

    const sandbox = measureRef.current;
    if (!sandbox || sandbox.offsetWidth <= 0 || sandbox.offsetHeight <= 0) return;

    const ruler = sandbox.querySelector<HTMLElement>('[data-measure-ruler]');
    const rulerHeight = ruler?.getBoundingClientRect().height ?? 0;
    // 标尺高度异常（如沙箱被隐藏/display:none）时直接跳过，绝不用 0px 污染已稳定分页
    if (rulerHeight <= 10) return;
    const pxPerMm = rulerHeight / 100;

    // 先对测量沙箱内的超长 KaTeX 施加等比缩放，确保实测高度与最终渲染高度一致
    fitOverflowingKatex(sandbox);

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

    const questionMetrics = printQuestions.map((_, idx) =>
      measureElementBoxAndGapPx(
        sandbox.querySelector<HTMLElement>(`[data-measure-q="${idx}"]`),
      ),
    );
    const questionHeightsPx: number[] = questionMetrics.map((m) => m.boxHeightPx);
    const questionGapsPx: number[] = questionMetrics.map((m) => m.gapPx);

    const answerMetrics =
      analysisPosition === 'end'
        ? questionsWithAnswers.map((_, idx) =>
            measureElementBoxAndGapPx(
              sandbox.querySelector<HTMLElement>(`[data-measure-a="${idx}"]`),
            ),
          )
        : [];
    const answerHeightsPx: number[] = answerMetrics.map((m) => m.boxHeightPx);
    const answerGapsPx: number[] = answerMetrics.map((m) => m.gapPx);

    // 若任意题卡/解析实测为 0px（通常说明沙箱处于不可见折叠态），保留上一次稳定分页快照
    if (
      questionHeightsPx.some((h) => !Number.isFinite(h) || h <= 0) ||
      answerHeightsPx.some((h) => !Number.isFinite(h) || h <= 0)
    ) {
      return;
    }

    // 与 @media print 的 296.5mm / 249.5mm 硬高度严格对齐（扣除 0.5mm），并预留 2.5mm 页脚安全缓冲
    const contentHeightPx = (paperSpec.contentHeightMm - 0.5) * pxPerMm;
    const safetyMarginPx = Math.ceil(2.5 * pxPerMm);
    const normalBodyPx = Math.max(120, contentHeightPx - footerHeightPx - safetyMarginPx);
    const firstQuestionBodyPx = Math.max(100, normalBodyPx - docHeaderHeightPx);
    const firstAnswerBodyPx = Math.max(100, normalBodyPx - answersHeaderHeightPx);

    const questionSplitSpecs: Record<number, SplittableItemSpec> = {};
    printQuestions.forEach((q, idx) => {
      if (questionHeightsPx[idx] <= firstQuestionBodyPx) return;
      const rendered = renderedContentMap.get(q.id);
      const spec = measureSplittableSpec(
        sandbox.querySelector<HTMLElement>(`[data-measure-q="${idx}"]`),
        q.renderMode === 'hybrid' ? (rendered?.bodyBlocks.length ?? 0) : 0,
        'question',
      );
      if (spec) {
        questionSplitSpecs[idx] = spec;
      }
    });

    const answerSplitSpecs: Record<number, SplittableItemSpec> = {};
    if (analysisPosition === 'end') {
      questionsWithAnswers.forEach((entry, idx) => {
        if (answerHeightsPx[idx] <= firstAnswerBodyPx) return;
        const rendered = renderedContentMap.get(entry.question.id);
        const spec = measureSplittableSpec(
          sandbox.querySelector<HTMLElement>(`[data-measure-a="${idx}"]`),
          rendered?.analysisBlocks.length ?? 0,
          'answer',
        );
        if (spec) {
          answerSplitSpecs[idx] = spec;
        }
      });
    }

    const nextSheets = buildExplicitPrintSheets({
      questionHeightsPx,
      answerHeightsPx,
      questionGapsPx,
      answerGapsPx,
      questionSplitSpecs,
      answerSplitSpecs,
      columnCount: numericColumnCount,
      contentHeightPx,
      docHeaderHeightPx,
      answersHeaderHeightPx,
      footerHeightPx,
      safetyMarginPx,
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

  // 手机/平板屏幕响应式等比缩放：严格基于当前所选纸张的真实物理宽度像素计算
  const stageRef = useRef<HTMLDivElement | null>(null);
  const [stageWidth, setStageWidth] = useState<number>(() =>
    typeof window !== 'undefined' ? window.innerWidth : 375,
  );
  const [measuredStackHeightPx, setMeasuredStackHeightPx] = useState<number>(0);

  // 当前纸张真实物理宽度（CSS px）与估算默认高度
  const paperWidthPx = useMemo(() => mmToPx(paperSpec.widthMm), [paperSpec.widthMm]);
  const estimatedStackHeightPx = useMemo(() => {
    if (paperSpec.isThermal) {
      return mmToPx(paperSpec.id === 'thermal58' ? 90 : 110);
    }
    const pageCount = Math.max(1, effectiveSheets.length);
    return pageCount * mmToPx(paperSpec.heightMm) + (pageCount - 1) * 16;
  }, [paperSpec, effectiveSheets.length]);

  useEffect(() => {
    const stageEl = stageRef.current;
    if (!stageEl || typeof ResizeObserver === 'undefined') return;

    const updateStage = () => {
      const nextWidth = stageEl.clientWidth;
      if (nextWidth > 0) {
        setStageWidth((prev) => (prev === nextWidth ? prev : nextWidth));
      }
    };
    updateStage();

    const observer = new ResizeObserver(updateStage);
    observer.observe(stageEl);
    return () => observer.disconnect();
  }, []);

  // 纸张或分页变动时同步重测预览区物理高度（未缩放态 offsetHeight）
  useLayoutEffect(() => {
    const stackEl = previewStackRef.current;
    if (!stackEl) {
      setMeasuredStackHeightPx(0);
      return;
    }

    const updateHeight = () => {
      const h = stackEl.offsetHeight;
      if (h > 0) {
        setMeasuredStackHeightPx((prev) => (prev === h ? prev : h));
      }
    };
    updateHeight();

    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(updateHeight);
    observer.observe(stackEl);
    return () => observer.disconnect();
  }, [
    isLoading,
    paperType,
    effectiveColumns,
    fontSize,
    effectiveSheets,
    printQuestions.length,
    renderedContentMap,
    measureVersion,
  ]);

  const paperHeightPx =
    measuredStackHeightPx > 0 ? measuredStackHeightPx : estimatedStackHeightPx;

  // 严格按当前纸张物理宽度计算缩放：A4/B5 铺满可用宽度（左右各留 14px），热敏纸允许放大至 1.8x
  const previewScale = useMemo(() => {
    if (paperWidthPx <= 0 || stageWidth <= 0) return 1;
    const availableWidth = Math.max(180, stageWidth - PREVIEW_STAGE_HORIZONTAL_PADDING_PX);
    const maxScale = paperSpec.isThermal ? THERMAL_PREVIEW_MAX_SCALE : 1;
    return Math.min(maxScale, availableWidth / paperWidthPx);
  }, [stageWidth, paperWidthPx, paperSpec.isThermal]);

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

  // 实测热敏卷纸真实物理总高度（含内部 4mm 上下留白，外部边距恒为 0），供原生 PDF 动态生成无切段单页长图
  const measureThermalContentHeightMm = useCallback((): number | undefined => {
    if (!paperSpec.isThermal) return undefined;
    const el = previewStackRef.current;
    if (!el) return undefined;
    const widthPx = el.offsetWidth;
    if (widthPx <= 0 || paperSpec.widthMm <= 0) return undefined;

    const pxPerMm = widthPx / paperSpec.widthMm;
    const totalHeightPx = Math.max(0, el.scrollHeight);
    if (totalHeightPx <= 0) return undefined;
    return Math.ceil(totalHeightPx / pxPerMm);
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
      await waitForVectorSvgsReady();
      await waitForBlobsMounted();
      // 等待图片挂载并提交最后一次有效测量后再冻结分页快照，防止 .native-pdf-export 隐藏沙箱触发 0px 塌缩
      exportFrozenRef.current = true;
      await executePrint({
        title: exportFilenameBase,
        paperSize: paperType,
        measureContentHeightMm: paperSpec.isThermal
          ? measureThermalContentHeightMm
          : undefined,
        onBeforeCapture: () => fitOverflowingKatex(previewStackRef.current),
        expectedQuestionCount: printQuestions.length,
      });
    } catch (err) {
      void haptics.notifyWarning();
      setPrintError(err instanceof Error ? err.message : t('print.errPrintService'));
    } finally {
      exportFrozenRef.current = false;
      setIsPrinting(false);
    }
  };

  // 一键导出无损多页矢量 PDF（iOS 原生走逐页 WKWebView.createPDF + UIGraphicsPDFRenderer，Android 走系统打印服务，Web 端回退系统打印面板）
  const handleExportPdf = async () => {
    if (printQuestions.length === 0 || isPrinting || isExportingPdf) return;
    void haptics.impactMedium();
    setControlsOpen(false);
    setPrintError(null);
    setPdfNotice(isNativeAndroidPlatform() ? t('print.adapter.androidHint') : null);
    setIsExportingPdf(true);
    try {
      await waitForVectorSvgsReady();
      await waitForBlobsMounted();
      // 等待图片挂载并提交最后一次有效测量后再冻结分页快照，防止 .native-pdf-export 隐藏沙箱触发 0px 塌缩
      exportFrozenRef.current = true;
      const res = await exportMistakePdf({
        title: exportFilenameBase,
        paperSize: paperType,
        onBeforeCapture: () => fitOverflowingKatex(previewStackRef.current),
        measureContentHeightMm: paperSpec.isThermal
          ? measureThermalContentHeightMm
          : undefined,
        expectedQuestionCount: printQuestions.length,
      });
      if (res.message) {
        setPdfNotice(res.message);
      }
      if (res.mode === 'native' || res.mode === 'android_print') {
        void haptics.notifySuccess();
      }
    } catch (err) {
      void haptics.notifyWarning();
      setPrintError(err instanceof Error ? err.message : t('print.errExportPdf'));
    } finally {
      exportFrozenRef.current = false;
      setIsExportingPdf(false);
    }
  };

  // iOS 原生液态玻璃顶栏：返回 | 纸张·页数 | 排版 + 导出 PDF + 打印（参数抽屉打开时自动隐藏）
  const printCenterLabel = `${localizedPaperLabel} · ${
    !paperSpec.isThermal && effectiveSheets.length > 0
      ? t('print.pagesUnit', { count: effectiveSheets.length })
      : t('print.questionsUnit', { count: printQuestions.length })
  }`;

  const printTopBarHandlersRef = useRef({
    onBack,
    openControls: () => setControlsOpen(true),
    onExportPdf: () => void handleExportPdf(),
    onPrint: () => void handlePrint(),
  });
  printTopBarHandlersRef.current = {
    onBack,
    openControls: () => setControlsOpen(true),
    onExportPdf: () => void handleExportPdf(),
    onPrint: () => void handlePrint(),
  };

  const viewportWidth =
    viewport?.width ?? (typeof window !== 'undefined' ? window.innerWidth : 0);
  const showPrintCenterTitle = viewportWidth >= 540;

  const nativePrintTopBar = useMemo(() => {
    if (!hasNativeChrome) return null;
    const actionDisabled = printQuestions.length === 0 || isPrinting || isExportingPdf;
    return {
      priority: 25,
      leftItems: [{ id: 'back', icon: 'chevron.left' }],
      centerTitle: showPrintCenterTitle ? printCenterLabel : undefined,
      rightItems: [
        { id: 'layout', icon: 'slider.horizontal.3' },
        {
          id: 'export_pdf',
          icon: 'square.and.arrow.up',
          disabled: actionDisabled,
          loading: isExportingPdf,
        },
        {
          id: 'print',
          icon: 'printer',
          role: 'primary' as const,
          disabled: actionDisabled,
          loading: isPrinting,
        },
      ],
      onItemPress: (itemId: string) => {
        if (itemId === 'back') {
          printTopBarHandlersRef.current.onBack();
        } else if (itemId === 'layout') {
          printTopBarHandlersRef.current.openControls();
        } else if (itemId === 'export_pdf') {
          printTopBarHandlersRef.current.onExportPdf();
        } else if (itemId === 'print') {
          printTopBarHandlersRef.current.onPrint();
        }
      },
    };
  }, [
    hasNativeChrome,
    showPrintCenterTitle,
    printCenterLabel,
    printQuestions.length,
    isPrinting,
    isExportingPdf,
  ]);

  useNativeTopBar(nativePrintTopBar);

  // 渲染单道错题（供离屏测量沙箱、显式分页纸张与热敏卷纸复用，确保 100% DOM 一致；超长题支持按块续页）
  const renderQuestionCard = (
    q: MistakeQuestion,
    index: number,
    options: { isMeasuring: boolean; slice?: PrintSplitSlice | null },
  ) => {
    const slice = options.slice ?? null;
    const isContinuation = slice !== null && slice.partIndex > 0;
    const includeHead = slice ? slice.includeHead : true;
    const includeAnswerSpace = slice ? slice.includeAnswerSpace : true;
    const includeInlineAnalysis = slice ? slice.includeInlineAnalysis : true;
    const rendered = renderedContentMap.get(q.id);
    const bodyHtmlForRender = slice
      ? rendered?.bodyBlocks && rendered.bodyBlocks.length > 0
        ? rendered.bodyBlocks.slice(slice.blockStart, slice.blockEnd).join('')
        : slice.blockStart === 0 && slice.blockEnd > 0
          ? (rendered?.bodyHtml ?? '')
          : ''
      : (rendered?.bodyHtml ?? '');
    const showBodyBlock = slice
      ? q.renderMode === 'crop_only'
        ? slice.blockStart === 0 && slice.blockEnd > 0
        : slice.blockEnd > slice.blockStart
      : true;
    const cropBlobKey = q.croppedQuestionBlobKey || q.sourceBlobKey;
    const cropUrl = cropBlobKey ? blobUrlMap[cropBlobKey] : undefined;
    const spaceHeightMm =
      spaceMode === 'global'
        ? Math.max(0, Math.min(200, globalSpaceMm))
        : Math.max(0, Math.min(200, Number.isFinite(q.answerSpaceMm) ? q.answerSpaceMm : 0));

    // 固定 8.5mm 物理行距（即使留白 < 12mm 也完整保留 min-height 物理空白）
    const useDottedStyle = !paperSpec.isThermal && spaceStyle === 'dotted';
    const dottedLineCount = useDottedStyle
      ? Math.floor(spaceHeightMm / DOTTED_LINE_PITCH_MM)
      : 0;

    const hasInlineAnalysis =
      includeInlineAnalysis &&
      analysisPosition === 'inline' &&
      Boolean(
        (q.aiAnalysis && q.aiAnalysis.trim()) ||
          (showUserNote && q.userNote && q.userNote.trim()),
      );

    return (
      <article
        key={
          options.isMeasuring
            ? `m-q-${q.id}`
            : slice
              ? `${q.id}-p${slice.partIndex}`
              : q.id
        }
        data-measure-q={options.isMeasuring ? index : undefined}
        className={
          isContinuation
            ? 'print-question-continuation'
            : slice
              ? 'print-question-item is-split-part'
              : 'print-question-item'
        }
      >
        {includeHead && (
          <div className="print-question-head">
            <div className="print-question-title-group">
              <span className="print-question-index">
                {paperSpec.isThermal ? `${index + 1}.` : index + 1}
              </span>
              {q.subject && (
                <span className="print-question-subject">
                  {getSubjectLabel(q.subject, locale)}
                </span>
              )}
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
                  title={t('print.quickMoveUpTitle')}
                  aria-label={t('print.orderMoveUp', { index: index + 1 })}
                  className="rounded border border-slate-200 bg-white px-1.5 py-0.5 text-[11px] text-slate-600 hover:bg-slate-100 disabled:opacity-30"
                >
                  ↑
                </button>
                <button
                  type="button"
                  disabled={index === printQuestions.length - 1}
                  onClick={() => handleMoveDown(index)}
                  title={t('print.quickMoveDownTitle')}
                  aria-label={t('print.orderMoveDown', { index: index + 1 })}
                  className="rounded border border-slate-200 bg-white px-1.5 py-0.5 text-[11px] text-slate-600 hover:bg-slate-100 disabled:opacity-30"
                >
                  ↓
                </button>
                <button
                  type="button"
                  onClick={() => handleRemoveQuestion(q.id)}
                  title={t('print.quickRemoveTitle')}
                  aria-label={t('print.orderRemove', { index: index + 1 })}
                  className="rounded border border-rose-200 bg-rose-50 px-1.5 py-0.5 text-[11px] text-rose-600 hover:bg-rose-100"
                >
                  ×
                </button>
              </div>
            )}
          </div>
        )}

        {showBodyBlock &&
          (q.renderMode === 'crop_only' ? (
            <div className="print-question-body">
              {cropUrl ? (
                <img
                  src={cropUrl}
                  alt={t('print.cropImageAlt', { index: index + 1 })}
                  onLoad={options.isMeasuring ? bumpMeasureVersion : undefined}
                  className="print-crop-image"
                />
              ) : (
                <p style={{ color: '#64748b' }}>{t('print.cropImageMissing')}</p>
              )}
            </div>
          ) : bodyHtmlForRender ? (
            <div
              className="print-question-body"
              onLoadCapture={options.isMeasuring ? bumpMeasureVersion : undefined}
              dangerouslySetInnerHTML={{ __html: bodyHtmlForRender }}
            />
          ) : (
            <div className="print-question-body">
              <p style={{ color: '#64748b' }}>{t('print.emptyStemPrint')}</p>
            </div>
          ))}

        {/* 纯净作答留白区（固定 8.5mm 物理行距，始终完整保留 min-height 物理留白） */}
        {includeAnswerSpace && spaceHeightMm > 0 && (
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
                <div className="print-analysis-label">{t('print.inlineAnalysisLabel')}</div>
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
                <strong>{t('print.inlineNoteLabel')}</strong>
                {q.userNote}
              </div>
            )}
          </div>
        )}
      </article>
    );
  };

  // 渲染单条卷尾参考解析（支持超长解析按块续页）
  const renderAnswerItem = (
    entry: { question: MistakeQuestion; index: number },
    answerIdx: number,
    options: { isMeasuring: boolean; slice?: PrintSplitSlice | null },
  ) => {
    const { question: q, index } = entry;
    const slice = options.slice ?? null;
    const isContinuation = slice !== null && slice.partIndex > 0;
    const includeHead = slice ? slice.includeHead : true;
    const includeNote = slice ? slice.includeInlineAnalysis : true;
    const rendered = renderedContentMap.get(q.id);
    const analysisHtmlForRender = slice
      ? rendered?.analysisBlocks && rendered.analysisBlocks.length > 0
        ? rendered.analysisBlocks.slice(slice.blockStart, slice.blockEnd).join('')
        : slice.blockStart === 0 && slice.blockEnd > 0
          ? (rendered?.analysisHtml ?? '')
          : ''
      : (rendered?.analysisHtml ?? '');
    const showBodyBlock =
      Boolean(q.aiAnalysis && q.aiAnalysis.trim()) &&
      (slice ? slice.blockEnd > slice.blockStart : true);

    return (
      <div
        key={
          options.isMeasuring
            ? `m-a-${q.id}`
            : slice
              ? `ans-${q.id}-p${slice.partIndex}`
              : `ans-${q.id}`
        }
        data-measure-a={options.isMeasuring ? answerIdx : undefined}
        className={
          isContinuation
            ? 'print-answer-continuation'
            : slice
              ? 'print-answer-item is-split-part'
              : 'print-answer-item'
        }
      >
        {includeHead && (
          <div className="print-analysis-label">
            {q.subject
              ? t('print.answerItemHeaderWithSubject', {
                  index,
                  subject: getSubjectLabel(q.subject, locale),
                })
              : t('print.answerItemHeader', { index })}
          </div>
        )}
        {showBodyBlock && analysisHtmlForRender && (
          <div
            className="print-question-body"
            onLoadCapture={options.isMeasuring ? bumpMeasureVersion : undefined}
            dangerouslySetInnerHTML={{
              __html: analysisHtmlForRender,
            }}
          />
        )}
        {includeNote && showUserNote && q.userNote && q.userNote.trim() && (
          <div className="print-note-box">
            <strong>{t('print.inlineNoteLabel')}</strong>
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
      <h1 className="print-doc-title">{effectiveDocTitle}</h1>
      <div className="print-doc-meta">
        {docDate && <span>{t('print.docMetaDate', { date: docDate })}</span>}
        {subjectSummary && (
          <span>{t('print.docMetaSubject', { subject: subjectSummary })}</span>
        )}
        <span>{t('print.docMetaCount', { count: printQuestions.length })}</span>
        {!paperSpec.isThermal && <span>{t('print.docMetaName')}</span>}
      </div>
    </div>
  );

  const renderAnswersHeader = (isMeasuring = false) => (
    <div
      data-measure-answers-header={isMeasuring ? 'true' : undefined}
      className="print-answers-header"
    >
      <h2 className="print-answers-title">
        {effectiveDocTitle}
        {t('print.docAnswersSuffix')}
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
            <span>{effectiveDocTitle}</span>
            <span>{t('print.docPageFooterFull', { page: 1, total: 1 })}</span>
          </footer>
        </div>
      )}

      {/* 顶部导航栏：iOS / HarmonyOS 原生端由原生顶栏接管，Android 采用精简 M3 Top App Bar，Web 沿用悬浮工具条 */}
      {hasNativeChrome ? (
        isNativeIOS ? (
          <TopScrollEdge
            ref={printTopEdgeRef}
            className="ios-scroll-edge-top no-print"
            style={{ opacity: 0 }}
          />
        ) : null
      ) : isAndroidM3 ? (
        <header
          className="no-print m3-top-app-bar fixed inset-x-0 top-0 z-30"
          data-position="fixed"
          data-scrolled="true"
        >
          <div className="m3-top-app-bar-row" data-has-leading="true">
            <button
              type="button"
              onClick={onBack}
              aria-label={t('common.back')}
              className="m3-icon-btn"
            >
              <ArrowLeft className="h-6 w-6" />
            </button>

            <div className="min-w-0 flex-1 pr-2">
              <div className="truncate text-[18px] font-medium leading-6 text-[var(--md-sys-color-on-surface)]">
                {localizedPaperLabel}
              </div>
              <div className="truncate text-[12px] leading-4 tabular-nums text-[var(--md-sys-color-on-surface-variant)]">
                {!paperSpec.isThermal && effectiveSheets.length > 0
                  ? t('print.pagesUnit', { count: effectiveSheets.length })
                  : t('print.questionsUnit', { count: printQuestions.length })}
              </div>
            </div>

            <div className="flex shrink-0 items-center gap-0.5">
              <button
                type="button"
                onClick={() => {
                  void haptics.impactLight();
                  setControlsOpen((v) => !v);
                }}
                aria-expanded={controlsOpen}
                aria-label={t('print.settingsBtn')}
                title={t('print.settingsBtn')}
                data-tone={controlsOpen ? 'tonal' : undefined}
                className="m3-icon-btn"
              >
                <SlidersHorizontal className="h-5 w-5" />
              </button>

              <button
                type="button"
                disabled={printQuestions.length === 0 || isPrinting || isExportingPdf}
                onClick={handleExportPdf}
                title={
                  isNativeAndroidPlatform()
                    ? t('print.adapter.androidHint')
                    : t('print.exportPdf')
                }
                aria-label={t('print.exportPdf')}
                className="m3-icon-btn"
                data-tone="primary"
              >
                {isExportingPdf ? (
                  <Loader2 className="h-5 w-5 animate-spin" />
                ) : (
                  <FileDown className="h-5 w-5" />
                )}
              </button>

              <button
                type="button"
                disabled={printQuestions.length === 0 || isPrinting || isExportingPdf}
                onClick={handlePrint}
                className="m3-btn-filled ml-1 whitespace-nowrap px-4"
              >
                {isPrinting ? (
                  <Loader2 className="h-4 w-4 shrink-0 animate-spin" />
                ) : (
                  <Printer className="h-4 w-4 shrink-0" />
                )}
                <span>{t('common.print')}</span>
              </button>
            </div>
          </div>
        </header>
      ) : (
        <header
          className="no-print pointer-events-none fixed inset-x-0 top-0 z-30 flex justify-center px-2.5 sm:px-3"
          style={{ paddingTop: 'calc(var(--safe-top) + 10px)' }}
        >
          <div className="lg-bar pointer-events-auto flex w-full max-w-2xl items-center justify-between gap-1.5 rounded-full px-1.5 py-1.5 sm:gap-2 sm:px-2">
            <button
              type="button"
              onClick={onBack}
              aria-label={t('common.back')}
              className="lg-pill-btn h-9 shrink-0 px-2.5 text-[13px] font-medium sm:px-3"
            >
              <ArrowLeft className="h-4 w-4" />
              <span className="inline">{t('common.back')}</span>
            </button>

            <div className="flex min-w-0 items-center gap-1.5 px-1 text-[13px] text-[var(--lg-text)]">
              <span className="shrink-0 font-semibold">{localizedPaperLabel}</span>
              <span className="text-[var(--lg-text-tertiary)]" aria-hidden="true">·</span>
              <span className="shrink-0 tabular-nums text-[var(--lg-text-secondary)]">
                {!paperSpec.isThermal && effectiveSheets.length > 0
                  ? t('print.pagesUnit', { count: effectiveSheets.length })
                  : t('print.questionsUnit', { count: printQuestions.length })}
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
                className={`lg-pill-btn h-9 whitespace-nowrap px-2.5 text-[13px] font-medium sm:px-3 ${
                  controlsOpen
                    ? 'bg-[var(--lg-accent-soft)] text-[var(--lg-accent)]'
                    : ''
                }`}
              >
                <SlidersHorizontal className="h-3.5 w-3.5 shrink-0" />
                <span>{t('print.layoutBtnShort')}</span>
              </button>

              {caps.supportsNativePdfExport ? (
                <>
                  <button
                    type="button"
                    disabled={printQuestions.length === 0 || isPrinting || isExportingPdf}
                    onClick={handleExportPdf}
                    title={
                      isNativeAndroidPlatform()
                        ? t('print.adapter.androidHint')
                        : t('print.exportPdf')
                    }
                    aria-label={t('print.exportPdf')}
                    className="lg-pill-btn h-9 whitespace-nowrap px-2.5 text-[13px] font-medium text-[var(--lg-accent)] sm:px-3"
                  >
                    {isExportingPdf ? (
                      <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
                    ) : (
                      <FileDown className="h-3.5 w-3.5 shrink-0" />
                    )}
                    <span className="hidden sm:inline">
                      {isExportingPdf ? t('print.exportingShort') : 'PDF'}
                    </span>
                  </button>

                  <button
                    type="button"
                    disabled={printQuestions.length === 0 || isPrinting || isExportingPdf}
                    onClick={handlePrint}
                    className="lg-primary-pill h-9 whitespace-nowrap px-3.5 text-[13px] font-semibold"
                  >
                    {isPrinting ? (
                      <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
                    ) : (
                      <Printer className="h-3.5 w-3.5 shrink-0" />
                    )}
                    <span>{t('common.print')}</span>
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  disabled={printQuestions.length === 0 || isPrinting || isExportingPdf}
                  onClick={handlePrint}
                  title={t('print.webPrintOrSavePdf')}
                  aria-label={t('print.webPrintOrSavePdf')}
                  className="lg-primary-pill h-9 whitespace-nowrap px-3 text-[13px] font-semibold sm:px-3.5"
                >
                  {isPrinting ? (
                    <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
                  ) : (
                    <Printer className="h-3.5 w-3.5 shrink-0" />
                  )}
                  <span className="min-[480px]:hidden">{t('common.print')}</span>
                  <span className="hidden min-[480px]:inline">{t('print.webPrintOrSavePdf')}</span>
                </button>
              )}
            </div>
          </div>
        </header>
      )}

      <div
        className={isDualPrint ? 'workbench-dual-grid flex-1 px-4 pt-[calc(var(--safe-top)+72px)]' : 'flex flex-1 flex-col'}
        style={
          isDualPrint
            ? {
                gridTemplateColumns: viewport?.isFoldSquareExpanded
                  ? 'minmax(0, 1fr) minmax(0, 1fr)'
                  : 'minmax(300px, 38fr) minmax(0, 62fr)',
                gap: `${viewport?.creaseGapPx ?? 16}px`,
              }
            : undefined
        }
      >
      {/* 双 Tab 排版参数：expanded-dual 下常驻左栏，窄屏下为底部抽屉 */}
      {(() => {
        if (!isDualPrint && !controlsOpen) return null;
        const panelContent = (
          <>
            <div className="shrink-0 space-y-3 border-b border-[var(--lg-separator)] px-4 pb-3 pt-2.5">
              {!isDualPrint && <span className="lg-sheet-grabber" aria-hidden="true" />}
              <div className="flex min-w-0 items-center justify-between gap-2">
                <h3 className="lg-nav-title truncate">{t('print.settingsBtn')}</h3>
                {!isDualPrint && (
                  <button
                    type="button"
                    onClick={() => {
                      void haptics.impactLight();
                      setControlsOpen(false);
                    }}
                    aria-label={t('print.closeSettingsAria')}
                    className={
                      isAndroidM3
                        ? 'm3-btn-text -mr-2 shrink-0 font-semibold'
                        : 'inline-flex h-8 shrink-0 items-center rounded-full bg-[var(--lg-accent-soft)] px-3.5 text-[13px] font-semibold text-[var(--lg-accent)] active:opacity-70'
                    }
                  >
                    {t('common.done')}
                  </button>
                )}
              </div>

              <LiquidSegmented<'layout' | 'content'>
                ariaLabel={t('print.settingsTabAria')}
                size="sm"
                className="w-full min-w-0 max-w-full"
                value={drawerTab}
                onChange={setDrawerTab}
                options={[
                  { value: 'layout', label: t('print.tabLayout') },
                  { value: 'content', label: t('print.tabContent') },
                ]}
              />
            </div>

            <div className="no-scrollbar print-params-scroll min-w-0 max-w-full flex-1 space-y-5 overflow-x-hidden overflow-y-auto overscroll-contain px-4 py-4 pb-[max(1.25rem,var(--safe-bottom))]">
              {drawerTab === 'layout' ? (
                <>
                  {/* 分组 1：纸张、分栏与字号 */}
                  <section>
                    <div className="lg-group-header">{t('print.groupPageAndFont')}</div>
                    <div className="lg-inset-group">
                      <div className="lg-list-row flex-col items-stretch gap-2 py-3">
                        <span className="text-[13px] font-medium text-[var(--lg-text-secondary)]">
                          {t('print.paperLabel')}
                        </span>
                        <LiquidSegmented
                          ariaLabel={t('print.paperAria')}
                          size="sm"
                          className="w-full min-w-0 max-w-full"
                          options={paperOptions}
                          value={paperType}
                          onChange={handleSelectPaper}
                        />
                      </div>

                      <div className="lg-list-row flex-col items-stretch gap-2 py-3">
                        <div className="flex min-w-0 items-center justify-between gap-2">
                          <span className="text-[13px] font-medium text-[var(--lg-text-secondary)]">
                            {t('print.columnsLabel')}
                          </span>
                          {paperSpec.isThermal && (
                            <span className="lg-meta shrink-0">
                              {t('print.thermalSingleOnly')}
                            </span>
                          )}
                        </div>
                        <LiquidSegmented
                          ariaLabel={t('print.columnsAria')}
                          size="sm"
                          className="w-full min-w-0 max-w-full"
                          value={effectiveColumns}
                          onChange={setColumnLayout}
                          options={[
                            {
                              value: 'single',
                              label: t('print.columns.single'),
                              icon: <FileText className="h-3.5 w-3.5" />,
                            },
                            {
                              value: 'double',
                              label: t('print.columnsDoubleShort'),
                              icon: <Columns2 className="h-3.5 w-3.5" />,
                              disabled: paperSpec.isThermal,
                            },
                          ]}
                        />
                      </div>

                      <div className="lg-list-row flex-col items-stretch gap-2 py-3">
                        <span className="text-[13px] font-medium text-[var(--lg-text-secondary)]">
                          {t('print.fontSizeLabel')}
                        </span>
                        <LiquidSegmented<FontSizeLevel>
                          ariaLabel={t('print.fontSizeAria')}
                          size="xs"
                          className="w-full min-w-0 max-w-full"
                          value={fontSize}
                          onChange={setFontSize}
                          options={fontSizeOptions}
                        />
                      </div>
                    </div>
                  </section>

                  {/* 分组 2：作答留白 */}
                  <section>
                    <div className="lg-group-header">{t('print.spaceSection')}</div>
                    <div className="lg-inset-group">
                      <div className="lg-list-row flex-col items-stretch gap-2.5 py-3">
                        <div className="flex min-w-0 items-center justify-between gap-3">
                          <span className="text-[15px] text-[var(--lg-text)]">
                            {t('print.spaceModeLabel')}
                          </span>
                          <div className={isAndroidM3 ? 'w-[186px] shrink-0' : 'w-[172px] shrink-0'}>
                            <LiquidSegmented
                              ariaLabel={t('print.spaceModeAria')}
                              size="xs"
                              className="w-full min-w-0 max-w-full"
                              value={spaceMode}
                              onChange={setSpaceMode}
                              options={[
                                { value: 'per_question', label: t('print.spaceModePerQuestion') },
                                { value: 'global', label: t('print.spaceModeGlobal') },
                              ]}
                            />
                          </div>
                        </div>

                        {spaceMode === 'global' && (
                          <div className="flex min-w-0 items-center gap-3 pt-1">
                            <input
                              type="range"
                              min={0}
                              max={100}
                              step={5}
                              value={globalSpaceMm}
                              onChange={(e) => setGlobalSpaceMm(Number(e.target.value))}
                              aria-label={t('print.globalSpaceAria')}
                              className="h-1.5 min-w-0 flex-1 cursor-pointer accent-[var(--lg-accent)]"
                            />
                            <span className="w-12 shrink-0 text-right font-mono text-[13px] font-semibold tabular-nums text-[var(--lg-accent)]">
                              {globalSpaceMm}mm
                            </span>
                          </div>
                        )}
                      </div>

                      {!paperSpec.isThermal && (
                        <div className="lg-list-row justify-between gap-3 py-3">
                          <span className="text-[15px] text-[var(--lg-text)]">
                            {t('print.spaceStyleLabel')}
                          </span>
                          <div className={isAndroidM3 ? 'w-[180px] shrink-0' : 'w-[164px] shrink-0'}>
                            <LiquidSegmented
                              ariaLabel={t('print.spaceStyleAria')}
                              size="xs"
                              className="w-full min-w-0 max-w-full"
                              value={spaceStyle}
                              onChange={setSpaceStyle}
                              options={[
                                { value: 'dotted', label: t('print.spaceStyleDotted') },
                                { value: 'blank', label: t('print.spaceStyleBlankShort') },
                              ]}
                            />
                          </div>
                        </div>
                      )}
                    </div>
                  </section>
                </>
              ) : (
                <>
                  {/* 分组 1：AI 错题详解与排布位置 */}
                  <section>
                    <div className="lg-group-header">{t('print.groupAnalysis')}</div>
                    <div className="lg-inset-group">
                      <div className="lg-list-row justify-between gap-3 py-3">
                        <div className="min-w-0 flex-1">
                          <span className="flex items-center gap-1.5 text-[15px] font-medium text-[var(--lg-text)]">
                            <Sparkles className="h-4 w-4 shrink-0 text-[var(--lg-accent)]" />
                            <span className="truncate">{t('print.includeAiAnalysis')}</span>
                          </span>
                          <p className="mt-0.5 text-[12px] tabular-nums text-[var(--lg-text-secondary)]">
                            {includeAnalysis
                              ? missingAnalysisEntries.length > 0
                                ? t('print.analysisStatusMissing', {
                                    missing: missingAnalysisEntries.length,
                                    total: printQuestions.length,
                                  })
                                : printQuestions.length > 0
                                  ? t('print.analysisStatusAllReady', {
                                      total: printQuestions.length,
                                    })
                                  : t('print.analysisStatusEnabled')
                              : t('print.analysisStatusDisabled')}
                          </p>
                        </div>
                        <PlatformSwitch
                          checked={includeAnalysis}
                          ariaLabel={t('print.includeAiAnalysisAria')}
                          onChange={handleToggleIncludeAnalysis}
                        />
                      </div>

                      {includeAnalysis && (
                        <>
                          <div className="lg-list-row flex-col items-stretch gap-2 py-3">
                            <span className="text-[13px] font-medium text-[var(--lg-text-secondary)]">
                              {t('print.analysisPosLabel')}
                            </span>
                            <LiquidSegmented<'inline' | 'end'>
                              ariaLabel={t('print.analysisPosAria')}
                              size="sm"
                              className="w-full min-w-0 max-w-full"
                              value={preferredAnalysisPos}
                              onChange={handleSelectAnalysisPosition}
                              options={[
                                { value: 'inline', label: t('print.analysisPosInlineShort') },
                                { value: 'end', label: t('print.analysisPosEndShort') },
                              ]}
                            />
                          </div>

                          <div className="lg-list-row justify-between gap-3 py-3">
                            <span className="text-[15px] text-[var(--lg-text)]">
                              {t('print.showUserNote')}
                            </span>
                            <PlatformSwitch
                              checked={showUserNote}
                              ariaLabel={t('print.showUserNote')}
                              onChange={(next) => {
                                void haptics.selection();
                                setShowUserNote(next);
                              }}
                            />
                          </div>

                          {printQuestions.length > 0 && (
                            <div className="lg-list-row flex-col items-stretch gap-2.5 py-3">
                              {analysisBatch.running ? (
                                <div className="space-y-2">
                                  <div className="flex min-w-0 items-center justify-between gap-2">
                                    <div className="flex min-w-0 items-center gap-2 text-[13px] font-medium tabular-nums text-[var(--lg-text)]">
                                      <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[var(--lg-accent)]" />
                                      <span className="truncate">
                                        {t('print.generatingProgress', {
                                          current: Math.min(
                                            analysisBatch.completed + 1,
                                            analysisBatch.total,
                                          ),
                                          total: analysisBatch.total,
                                        })}
                                      </span>
                                    </div>
                                    <button
                                      type="button"
                                      onClick={handleCancelBatchAnalysis}
                                      data-tone={isAndroidM3 ? 'error' : undefined}
                                      className={
                                        isAndroidM3
                                          ? 'm3-btn-tonal min-h-[40px] shrink-0 px-3.5 text-[12px]'
                                          : 'inline-flex h-7 shrink-0 items-center gap-1 rounded-full bg-[var(--lg-red-soft)] px-2.5 text-[12px] font-semibold text-[var(--lg-red)] active:opacity-70'
                                      }
                                    >
                                      <Square className="h-2.5 w-2.5 fill-current" />
                                      <span>{t('common.cancel')}</span>
                                    </button>
                                  </div>
                                  <div className="lg-progress">
                                    <span
                                      style={{
                                        width: `${
                                          analysisBatch.total > 0
                                            ? Math.min(
                                                100,
                                                Math.max(
                                                  8,
                                                  Math.round(
                                                    (analysisBatch.completed / analysisBatch.total) *
                                                      100,
                                                  ),
                                                ),
                                              )
                                            : 12
                                        }%`,
                                      }}
                                    />
                                  </div>
                                </div>
                              ) : missingAnalysisEntries.length > 0 ? (
                                <button
                                  type="button"
                                  onClick={() => void handleBatchGenerateAnalysis('missing')}
                                  className={
                                    isAndroidM3
                                      ? 'm3-btn-filled w-full max-w-full tabular-nums'
                                      : 'lg-primary-pill min-h-[42px] w-full max-w-full px-4 text-[14px] font-semibold tabular-nums'
                                  }
                                >
                                  <Sparkles className="h-4 w-4 shrink-0" />
                                  <span className="truncate">
                                    {t('print.genMissingBtn', {
                                      count: missingAnalysisEntries.length,
                                    })}
                                  </span>
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  onClick={() => void handleBatchGenerateAnalysis('all')}
                                  className={
                                    isAndroidM3
                                      ? 'm3-btn-tonal w-full max-w-full'
                                      : 'lg-pill-btn min-h-[40px] w-full max-w-full px-4 text-[13px] font-medium text-[var(--lg-text-secondary)]'
                                  }
                                >
                                  <RefreshCw className="h-3.5 w-3.5 shrink-0" />
                                  <span className="truncate">{t('print.regenAllBtn')}</span>
                                </button>
                              )}

                              {analysisBatch.cancelled && !analysisBatch.running && (
                                <p className="lg-meta text-[var(--lg-orange)]">
                                  {t('print.cancelledWithCached', {
                                    count: analysisBatch.succeeded,
                                  })}
                                </p>
                              )}

                              {analysisBatch.configError && (
                                <div className="lg-banner" data-tone="error" role="alert">
                                  <span className="min-w-0 flex-1 break-words">
                                    {analysisBatch.configError}
                                  </span>
                                </div>
                              )}

                              {analysisBatch.errors.length > 0 && (
                                <div className="lg-banner flex-col gap-1" data-tone="warning" role="status">
                                  <div className="font-semibold">
                                    {t('print.partialFailedHeader', {
                                      count: analysisBatch.errors.length,
                                    })}
                                  </div>
                                  {analysisBatch.errors.map((errItem, idx) => (
                                    <div key={`${errItem.questionIndex}-${idx}`} className="break-words text-[12px] text-[var(--lg-text-secondary)]">
                                      ·{' '}
                                      {t('print.aiBatchFailedItem', {
                                        index: errItem.questionIndex,
                                        message: errItem.message,
                                      })}
                                    </div>
                                  ))}
                                </div>
                              )}
                            </div>
                          )}
                        </>
                      )}
                    </div>
                  </section>

                  {/* 分组 2：试卷抬头与日期 */}
                  <section>
                    <div className="lg-group-header">{t('print.groupDocInfo')}</div>
                    <div className="lg-inset-group">
                      <div className="lg-list-row flex-col items-stretch gap-1.5 py-3">
                        <label
                          htmlFor="print-doc-title"
                          className="text-[13px] font-medium text-[var(--lg-text-secondary)]"
                        >
                          {t('print.docHeaderLabel')}
                        </label>
                        <input
                          id="print-doc-title"
                          type="text"
                          value={docTitle}
                          onChange={(e) => setDocTitle(e.target.value)}
                          placeholder={t('print.docTitlePlaceholder')}
                          className="lg-input block h-10 w-full min-w-0 max-w-full px-3 text-[15px]"
                        />
                      </div>
                      <div className="lg-list-row justify-between gap-3 py-2.5">
                        <label
                          htmlFor="print-doc-date"
                          className="shrink-0 text-[15px] text-[var(--lg-text)]"
                        >
                          {t('print.docDateShort')}
                        </label>
                        <input
                          id="print-doc-date"
                          type="date"
                          value={docDate}
                          onChange={(e) => setDocDate(e.target.value)}
                          className="lg-input h-9 w-[164px] shrink-0 px-2.5 text-[14px]"
                        />
                      </div>
                    </div>
                  </section>

                  {/* 分组 2.5：自定义 PDF 导出文件名格式 */}
                  <section>
                    <div className="lg-group-header">{t('print.filename.sectionTitle')}</div>
                    <div className="lg-inset-group">
                      <div className="lg-list-row flex-col items-stretch py-3.5">
                        <PdfFilenameTemplateEditor
                          value={filenameTemplate}
                          onChange={handleFilenameTemplateChange}
                          onBlur={handleFilenameTemplateBlur}
                          inputId="print-pdf-filename-template"
                          previewContext={{
                            folder: resolvedFolderName,
                            title: effectiveDocTitle,
                            subject: resolvedSingleSubject,
                            date: docDate,
                            count: printQuestions.length,
                          }}
                        />
                      </div>
                    </div>
                  </section>

                  {/* 分组 3：组卷题序调整 */}
                  <section>
                    <div className="lg-inset-group">
                      <button
                        type="button"
                        onClick={() => {
                          void haptics.selection();
                          setOrderPanelOpen((v) => !v);
                        }}
                        className="lg-list-row py-3"
                      >
                        <ListOrdered className="h-4 w-4 shrink-0 text-[var(--lg-text-secondary)]" />
                        <span className="lg-row-title truncate tabular-nums">
                          {t('print.orderRowTitle', { count: printQuestions.length })}
                        </span>
                        {orderPanelOpen ? (
                          <ChevronUp className="h-4 w-4 shrink-0 text-[var(--lg-text-tertiary)]" />
                        ) : (
                          <ChevronDown className="h-4 w-4 shrink-0 text-[var(--lg-text-tertiary)]" />
                        )}
                      </button>

                      {orderPanelOpen && (
                        <div className="min-w-0 max-w-full border-t border-[var(--lg-separator)] p-3">
                          {printQuestions.length === 0 ? (
                            <div className="flex min-w-0 items-center justify-between gap-2 px-1 py-1 text-[13px] text-[var(--lg-text-secondary)]">
                              <span className="truncate">{t('print.orderEmpty')}</span>
                              {defaultIds.length > 0 && (
                                <button
                                  type="button"
                                  onClick={handleResetOrder}
                                  className={
                                    isAndroidM3
                                      ? 'm3-btn-tonal shrink-0'
                                      : 'inline-flex shrink-0 items-center gap-1 rounded-full bg-[var(--lg-accent-soft)] px-3 py-1 text-[12px] font-semibold text-[var(--lg-accent)]'
                                  }
                                >
                                  <RotateCcw className="h-3.5 w-3.5" />
                                  {t('print.reloadOrder')}
                                </button>
                              )}
                            </div>
                          ) : (
                            <div className="min-w-0 max-w-full space-y-1.5">
                              {printQuestions.map((q, index) => (
                                <div
                                  key={q.id}
                                  className="flex min-w-0 max-w-full items-center justify-between gap-2 rounded-[10px] bg-[var(--lg-surface-secondary)] px-2.5 py-2 text-[13px]"
                                >
                                  <div className="flex min-w-0 flex-1 items-center gap-2">
                                    <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-[var(--lg-surface-tertiary)] font-mono text-[11px] font-semibold tabular-nums text-[var(--lg-text-secondary)]">
                                      {index + 1}
                                    </span>
                                    <span className="min-w-0 flex-1 truncate text-[var(--lg-text)]">
                                      {summarizeQuestionText(q)}
                                    </span>
                                  </div>
                                  <div className="flex shrink-0 items-center gap-0.5">
                                    <button
                                      type="button"
                                      disabled={index === 0}
                                      onClick={() => handleMoveUp(index)}
                                      aria-label={t('print.orderMoveUp', { index: index + 1 })}
                                      className={
                                        isAndroidM3
                                          ? 'm3-icon-btn'
                                          : 'flex h-8 w-8 items-center justify-center rounded-full text-[var(--lg-text-secondary)] active:bg-[var(--lg-surface-tertiary)] disabled:opacity-30'
                                      }
                                    >
                                      <ArrowUp className={isAndroidM3 ? 'h-4 w-4' : 'h-3.5 w-3.5'} />
                                    </button>
                                    <button
                                      type="button"
                                      disabled={index === printQuestions.length - 1}
                                      onClick={() => handleMoveDown(index)}
                                      aria-label={t('print.orderMoveDown', { index: index + 1 })}
                                      className={
                                        isAndroidM3
                                          ? 'm3-icon-btn'
                                          : 'flex h-8 w-8 items-center justify-center rounded-full text-[var(--lg-text-secondary)] active:bg-[var(--lg-surface-tertiary)] disabled:opacity-30'
                                      }
                                    >
                                      <ArrowDown className={isAndroidM3 ? 'h-4 w-4' : 'h-3.5 w-3.5'} />
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => handleRemoveQuestion(q.id)}
                                      aria-label={t('print.orderRemove', { index: index + 1 })}
                                      data-tone={isAndroidM3 ? 'error' : undefined}
                                      className={
                                        isAndroidM3
                                          ? 'm3-icon-btn'
                                          : 'flex h-8 w-8 items-center justify-center rounded-full text-[var(--lg-red)] active:bg-[var(--lg-red-soft)]'
                                      }
                                    >
                                      <Trash2 className={isAndroidM3 ? 'h-4 w-4' : 'h-3.5 w-3.5'} />
                                    </button>
                                  </div>
                                </div>
                              ))}

                              {orderedIds.join(',') !== defaultIdsKey && defaultIds.length > 0 && (
                                <div className="flex justify-end pt-1">
                                  <button
                                    type="button"
                                    onClick={handleResetOrder}
                                    className={
                                      isAndroidM3
                                        ? 'm3-btn-text'
                                        : 'inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[12px] font-medium text-[var(--lg-accent)] active:bg-[var(--lg-accent-soft)]'
                                    }
                                  >
                                    <RotateCcw className="h-3.5 w-3.5" />
                                    {t('print.resetOrder')}
                                  </button>
                                </div>
                              )}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  </section>
                </>
              )}
            </div>
          </>
        );
        if (isDualPrint) {
          return (
            <div
              className="no-print workbench-dual-pane workbench-dual-pane-sticky pb-6"
              role="region"
              aria-label={t('print.settingsBtn')}
            >
              <div className="lg-card flex max-h-[calc(100dvh-100px)] w-full flex-col overflow-hidden">
                {panelContent}
              </div>
            </div>
          );
        }
        return (
          <ModalShell
            open={controlsOpen}
            onClose={() => {
              void haptics.impactLight();
              setControlsOpen(false);
            }}
            role="dialog"
            ariaLabel={t('print.settingsBtn')}
            backdropClassName={`no-print print-params-backdrop lg-animate-backdrop fixed inset-0 z-40 ${
              isAndroidM3
                ? 'm3-sheet-backdrop flex items-end justify-center'
                : 'bg-black/35 backdrop-blur-[2px]'
            }`}
            className={
              isAndroidM3
                ? 'lg-sheet print-params-sheet m3-sheet-container lg-animate-sheet flex max-h-[85dvh] w-full flex-col overflow-hidden'
                : 'lg-sheet print-params-sheet lg-animate-sheet fixed inset-x-3 bottom-[max(0.75rem,var(--safe-bottom))] mx-auto flex max-h-[82dvh] w-auto max-w-md flex-col overflow-hidden sm:bottom-auto sm:top-[calc(var(--safe-top)+66px)]'
            }
          >
            {panelContent}
          </ModalShell>
        );
      })()}

      {/* 全屏纸张预览工作台（将最大视野还给纸张，提示条全部克制收束） */}
      <div
        ref={stageRef}
        className={`print-preview-stage flex-1 ${isDualPrint ? 'workbench-dual-pane rounded-2xl !pt-4' : ''}`}
      >
        {!isLoading && isFallbackMode && activeQuestions.length > 0 && (
          <div className="no-print lg-bar mb-3 flex w-full max-w-md items-center justify-between gap-2 rounded-full py-1.5 pl-4 pr-2 text-[12px] text-[var(--lg-text-secondary)]">
            <span className="truncate tabular-nums">
              {t('print.fallbackLoaded', { count: Math.min(10, activeQuestions.length) })}
            </span>
            <button
              type="button"
              onClick={onBack}
              className={
                isAndroidM3
                  ? 'm3-btn-text min-h-[40px] shrink-0'
                  : 'shrink-0 rounded-full bg-[var(--lg-accent-soft)] px-3 py-1 text-[12px] font-semibold text-[var(--lg-accent)] active:opacity-70'
              }
            >
              {t('print.goSelect')}
            </button>
          </div>
        )}

        {printError && (
          <FriendlyErrorBanner
            error={printError}
            context="print"
            compact
            className="no-print mb-3 w-full max-w-md"
            onDismiss={() => setPrintError(null)}
          />
        )}

        {pdfNotice && (
          <div className="no-print lg-banner mb-3 w-full max-w-md items-center" data-tone="info" role="status">
            <span className="min-w-0 flex-1 break-words">{pdfNotice}</span>
            <button
              type="button"
              onClick={() => setPdfNotice(null)}
              aria-label={t('print.closeExportNoticeAria')}
              className={
                isAndroidM3
                  ? 'm3-icon-btn -mr-2'
                  : 'shrink-0 rounded-full p-1 text-[var(--lg-text-secondary)] active:opacity-65'
              }
            >
              <X className={isAndroidM3 ? 'h-4 w-4' : 'h-3.5 w-3.5'} />
            </button>
          </div>
        )}

        {oversizedPageCount > 0 && !oversizedTipDismissed && (
          <div className="no-print lg-banner mb-3 w-full max-w-md" data-tone="warning" role="status">
            <AlertTriangle className="lg-banner-icon h-4 w-4" />
            <span className="min-w-0 flex-1 leading-relaxed">
              {effectiveColumns === 'double'
                ? t('print.oversizedNoticeDouble', { count: oversizedPageCount })
                : t('print.oversizedNotice', { count: oversizedPageCount })}
            </span>
            <button
              type="button"
              onClick={() => setOversizedTipDismissed(true)}
              aria-label={t('common.closeNotice')}
              className={
                isAndroidM3
                  ? 'm3-icon-btn -mr-2'
                  : 'shrink-0 rounded-full p-1 text-[var(--lg-text-secondary)] active:opacity-65'
              }
            >
              <X className={isAndroidM3 ? 'h-4 w-4' : 'h-3.5 w-3.5'} />
            </button>
          </div>
        )}

        {/* 后台批量生成 AI 详解进行中且参数抽屉收起时：克制单行胶囊 + 细进度条 */}
        {analysisBatch.running && !controlsOpen && (
          <div className="no-print lg-bar mb-3 w-full max-w-sm space-y-2 rounded-[16px] px-3.5 py-2.5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2 text-[12px] font-medium tabular-nums text-[var(--lg-text)]">
                <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[var(--lg-accent)]" />
                <span className="truncate">
                  {t('print.generatingProgress', {
                    current: Math.min(analysisBatch.completed + 1, analysisBatch.total),
                    total: analysisBatch.total,
                  })}
                </span>
              </div>
              <button
                type="button"
                onClick={handleCancelBatchAnalysis}
                data-tone={isAndroidM3 ? 'error' : undefined}
                className={
                  isAndroidM3
                    ? 'm3-btn-text min-h-[40px] shrink-0'
                    : 'shrink-0 rounded-full bg-[var(--lg-red-soft)] px-2.5 py-0.5 text-[12px] font-medium text-[var(--lg-red)] active:opacity-70'
                }
              >
                {t('common.cancel')}
              </button>
            </div>
            <div className="lg-progress">
              <span
                style={{
                  width: `${
                    analysisBatch.total > 0
                      ? Math.min(
                          100,
                          Math.max(
                            8,
                            Math.round((analysisBatch.completed / analysisBatch.total) * 100),
                          ),
                        )
                      : 12
                  }%`,
                }}
              />
            </div>
          </div>
        )}

        {/* 参数抽屉收起时，若详解批量生成失败或配置报错，显示克制可关闭提示条 */}
        {!controlsOpen &&
          !analysisBatch.running &&
          !analysisFailureDismissed &&
          (analysisBatch.configError || analysisBatch.failed > 0) && (
            <div className="no-print lg-banner mb-3 w-full max-w-md items-center" data-tone="error" role="alert">
              <AlertTriangle className="lg-banner-icon h-4 w-4" />
              <span className="min-w-0 flex-1 truncate">
                {analysisBatch.configError
                  ? analysisBatch.configError
                  : analysisBatch.errors[0]?.message
                    ? t('print.analysisFailedBannerWithMsg', {
                        count: analysisBatch.failed,
                        message: analysisBatch.errors[0].message,
                      })
                    : t('print.analysisFailedBanner', { count: analysisBatch.failed })}
              </span>
              <div className="flex shrink-0 items-center gap-1">
                <button
                  type="button"
                  onClick={() => {
                    void haptics.impactLight();
                    setDrawerTab('content');
                    setControlsOpen(true);
                  }}
                  className={
                    isAndroidM3
                      ? 'm3-btn-text min-h-[40px]'
                      : 'rounded-full bg-[var(--lg-surface-secondary)] px-2.5 py-1 text-[12px] font-semibold text-[var(--lg-accent)] active:opacity-70'
                  }
                >
                  {t('print.viewBtn')}
                </button>
                <button
                  type="button"
                  onClick={() => setAnalysisFailureDismissed(true)}
                  aria-label={t('print.closeAnalysisFailAria')}
                  className={
                    isAndroidM3
                      ? 'm3-icon-btn -mr-2'
                      : 'rounded-full p-1 text-[var(--lg-text-secondary)] active:opacity-65'
                  }
                >
                  <X className={isAndroidM3 ? 'h-4 w-4' : 'h-3.5 w-3.5'} />
                </button>
              </div>
            </div>
          )}

        {isLoading ? (
          <div className="no-print mt-12 flex items-center gap-2 text-[14px] text-[var(--lg-text-secondary)]">
            <Loader2 className="h-4 w-4 animate-spin text-[var(--lg-accent)]" />
            {t('print.loadingQuestions')}
          </div>
        ) : printQuestions.length === 0 ? (
          <div className="no-print lg-card mt-10 w-full max-w-sm px-6 py-10 text-center">
            <p className="text-[16px] font-semibold text-[var(--lg-text)]">
              {t('print.emptyTitle')}
            </p>
            <p className="mt-1.5 text-[13px] leading-relaxed text-[var(--lg-text-secondary)]">
              {activeQuestions.length > 0
                ? t('print.emptyRemovedDesc')
                : t('print.emptyNoDataDesc')}
            </p>
            <div className="mt-5 flex items-center justify-center gap-2.5">
              {defaultIds.length > 0 && (
                <button
                  type="button"
                  onClick={handleResetOrder}
                  className={
                    isAndroidM3
                      ? 'm3-btn-tonal'
                      : 'lg-pill-btn h-10 px-4 text-[13px] font-medium'
                  }
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                  {t('print.reloadOrder')}
                </button>
              )}
              <button
                type="button"
                onClick={onBack}
                className={
                  isAndroidM3
                    ? 'm3-btn-filled'
                    : 'lg-primary-pill h-10 px-4 text-[13px] font-semibold'
                }
              >
                {t('print.returnLibrary')}
              </button>
            </div>
          </div>
        ) : (
          <div
            className="print-preview-frame mx-auto"
            style={{
              width: `${paperWidthPx * previewScale}px`,
              height: `${paperHeightPx * previewScale}px`,
            }}
          >
            <div
              className="print-preview-scaler"
              style={{
                width: `${paperWidthPx}px`,
                transform: `scale(${previewScale})`,
              }}
            >
              {paperSpec.isThermal ? (
                /* 80mm / 58mm 热敏卷纸：连续单栏流式输出 */
                <div
                  ref={previewStackRef}
                  className={`print-sheet print-page ${paperSpec.cssClass} font-${fontSize}`}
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
                      className={`print-sheet print-sheet-page print-page ${paperSpec.cssClass} font-${fontSize}${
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
                                {(sheet.columns[colIndex] ?? []).map((itemIndex, idx) => {
                                  const slice = sheet.columnSlices?.[colIndex]?.[idx] ?? null;
                                  return sheet.kind === 'questions'
                                    ? renderQuestionCard(
                                        printQuestions[itemIndex],
                                        itemIndex,
                                        { isMeasuring: false, slice },
                                      )
                                    : renderAnswerItem(
                                        questionsWithAnswers[itemIndex],
                                        itemIndex,
                                        { isMeasuring: false, slice },
                                      );
                                })}
                              </div>
                            ))}
                          </div>
                        ) : (
                          <div className="print-explicit-single">
                            {(sheet.columns[0] ?? []).map((itemIndex, idx) => {
                              const slice = sheet.columnSlices?.[0]?.[idx] ?? null;
                              return sheet.kind === 'questions'
                                ? renderQuestionCard(
                                    printQuestions[itemIndex],
                                    itemIndex,
                                    { isMeasuring: false, slice },
                                  )
                                : renderAnswerItem(
                                    questionsWithAnswers[itemIndex],
                                    itemIndex,
                                    { isMeasuring: false, slice },
                                  );
                            })}
                          </div>
                        )}
                      </div>

                      <footer className="print-page-footer">
                        <span className="truncate">
                          {effectiveDocTitle}
                          {sheet.kind === 'answers' ? t('print.docAnswersSuffix') : ''}
                        </span>
                        <span className="shrink-0">
                          {t('print.docPageFooterFull', {
                            page: sheetIdx + 1,
                            total: effectiveSheets.length,
                          })}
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
    </div>
  );
}
