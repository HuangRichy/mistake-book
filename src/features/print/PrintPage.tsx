import { useEffect, useMemo, useRef, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import {
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  ChevronDown,
  ChevronUp,
  Columns2,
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
import { haptics } from '../../utils/haptics';
import { renderMistakeHtml } from '../../utils/markdown';
import { executePrint, isNativePrintPlatform } from './printAdapter';
import { usePrintBlobUrls } from './usePrintBlobUrls';
import './print.css';

type PaperType = 'a4' | 'b5' | 'thermal58' | 'thermal80';
type ColumnLayout = 'single' | 'double';
type FontSizeLevel = 'sm' | 'md' | 'lg';
type SpaceMode = 'per_question' | 'global';
type SpaceStyle = 'blank' | 'dotted';
type AnalysisPosition = 'hidden' | 'inline' | 'end';

interface PaperSpec {
  id: PaperType;
  label: string;
  subLabel: string;
  widthMm: number;
  pageSizeCss: string;
  pageMarginCss: string;
  isThermal: boolean;
  cssClass: string;
}

const PAPER_SPECS: Record<PaperType, PaperSpec> = {
  a4: {
    id: 'a4',
    label: 'A4',
    subLabel: '210mm',
    widthMm: 210,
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
    pageSizeCss: '58mm auto',
    pageMarginCss: '2mm',
    isThermal: true,
    cssClass: 'paper-thermal58',
  },
};

const PAPER_OPTIONS = [
  { value: 'a4' as const, label: 'A4', subLabel: '210mm' },
  { value: 'b5' as const, label: 'B5', subLabel: '176mm' },
  { value: 'thermal80' as const, label: '热敏80', subLabel: '80mm' },
  { value: 'thermal58' as const, label: '热敏58', subLabel: '58mm' },
];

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

export interface PrintPageProps {
  questionIds: string[];
  onBack: () => void;
}

export function PrintPage({ questionIds, onBack }: PrintPageProps) {
  // 排版与打印配置状态
  const [paperType, setPaperType] = useState<PaperType>('a4');
  const [columnLayout, setColumnLayout] = useState<ColumnLayout>('single');
  const [fontSize, setFontSize] = useState<FontSizeLevel>('md');
  const [spaceMode, setSpaceMode] = useState<SpaceMode>('per_question');
  const [spaceStyle, setSpaceStyle] = useState<SpaceStyle>('dotted');
  const [globalSpaceMm, setGlobalSpaceMm] = useState<number>(30);
  const [analysisPosition, setAnalysisPosition] = useState<AnalysisPosition>('end');
  const [showUserNote, setShowUserNote] = useState<boolean>(true);
  const [docTitle, setDocTitle] = useState<string>('错题巩固练习卷');
  const [docDate, setDocDate] = useState<string>(getTodayDateString);

  // 悬浮参数浮层默认收起，让洁白纸张预览始终作为主角
  const [controlsOpen, setControlsOpen] = useState<boolean>(false);
  const [orderPanelOpen, setOrderPanelOpen] = useState<boolean>(false);
  const [isPrinting, setIsPrinting] = useState<boolean>(false);
  const [printError, setPrintError] = useState<string | null>(null);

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
  const activeQuestions = allQuestions ?? [];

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

  const blobUrlMap = usePrintBlobUrls(neededBlobKeys);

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

  // 手机屏幕响应式等比缩放测量
  const stageRef = useRef<HTMLDivElement | null>(null);
  const sheetRef = useRef<HTMLDivElement | null>(null);
  const [stageWidth, setStageWidth] = useState<number>(375);
  const [sheetSize, setSheetSize] = useState<{ width: number; height: number }>({
    width: 794,
    height: 1123,
  });

  useEffect(() => {
    const stageEl = stageRef.current;
    if (!stageEl || typeof ResizeObserver === 'undefined') return;

    const updateStage = () => {
      setStageWidth(stageEl.clientWidth);
    };
    updateStage();

    const observer = new ResizeObserver(updateStage);
    observer.observe(stageEl);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const sheetEl = sheetRef.current;
    if (!sheetEl || typeof ResizeObserver === 'undefined') return;

    const updateSheet = () => {
      const w = sheetEl.offsetWidth;
      const h = sheetEl.offsetHeight;
      if (w > 0 && h > 0) {
        setSheetSize((prev) =>
          prev.width === w && prev.height === h ? prev : { width: w, height: h },
        );
      }
    };
    updateSheet();

    const observer = new ResizeObserver(updateSheet);
    observer.observe(sheetEl);
    return () => observer.disconnect();
  }, [
    isLoading,
    paperType,
    effectiveColumns,
    fontSize,
    spaceMode,
    spaceStyle,
    globalSpaceMm,
    analysisPosition,
    showUserNote,
    printQuestions.length,
    docTitle,
    docDate,
  ]);

  const previewScale = useMemo(() => {
    if (sheetSize.width <= 0 || stageWidth <= 0) return 1;
    const available = Math.max(200, stageWidth - 24);
    return Math.min(1, available / sheetSize.width);
  }, [stageWidth, sheetSize.width]);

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

  // 执行双端打印
  const handlePrint = async () => {
    if (printQuestions.length === 0 || isPrinting) return;
    void haptics.impactMedium();
    setControlsOpen(false);
    setPrintError(null);
    setIsPrinting(true);
    try {
      await executePrint(docTitle);
    } catch (err) {
      void haptics.notifyWarning();
      setPrintError(err instanceof Error ? err.message : '唤起打印服务失败，请重试');
    } finally {
      setIsPrinting(false);
    }
  };

  // 动态 @page 打印纸张规则
  const dynamicPageCss = `@page { size: ${paperSpec.pageSizeCss}; margin: ${paperSpec.pageMarginCss}; }`;

  return (
    <div className="print-page-root flex min-h-full flex-col">
      {/* 动态注入 @page 规则，使系统打印对话框与原生打印引擎匹配当前所选纸张 */}
      <style>{dynamicPageCss}</style>

      {/* 顶部轻量悬浮液态玻璃工具栏（打印时自动隐藏） */}
      <header
        className="no-print pointer-events-none fixed inset-x-0 top-0 z-30 flex justify-center px-3"
        style={{ paddingTop: 'calc(env(safe-area-inset-top) + 10px)' }}
      >
        <div className="pointer-events-auto flex w-full max-w-2xl items-center justify-between gap-2">
          {/* 返回胶囊 */}
          <button
            type="button"
            onClick={onBack}
            aria-label="返回"
            className="lg-pill-btn h-10 shrink-0 px-3 text-[13px] font-medium"
          >
            <ArrowLeft className="h-4 w-4" />
            <span className="hidden xs:inline sm:inline">返回</span>
          </button>

          {/* 中央紧凑标题胶囊 */}
          <div className="lg-capsule flex min-w-0 items-center gap-1.5 px-3.5 py-2">
            <span className="truncate text-[13px] font-semibold text-[var(--lg-text)]">
              {paperSpec.label}
            </span>
            <span className="text-[var(--lg-text-tertiary)]">·</span>
            <span className="shrink-0 text-[12px] font-medium text-[var(--lg-text-secondary)]">
              {printQuestions.length} 题
              {isNativePrintPlatform() ? ' · 原生' : ''}
            </span>
          </div>

          {/* 右侧参数与打印主胶囊 */}
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              onClick={() => {
                void haptics.impactLight();
                setControlsOpen((v) => !v);
              }}
              aria-expanded={controlsOpen}
              className={`lg-pill-btn h-10 px-3 text-[13px] font-medium ${
                controlsOpen ? 'text-[var(--lg-accent)] ring-1 ring-[var(--lg-accent-border)]' : ''
              }`}
            >
              <SlidersHorizontal className="h-3.5 w-3.5" />
              <span>参数</span>
            </button>

            <button
              type="button"
              disabled={printQuestions.length === 0 || isPrinting}
              onClick={handlePrint}
              className="lg-primary-pill h-10 px-3.5 text-[13px] font-semibold"
            >
              {isPrinting ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Printer className="h-4 w-4" />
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
            {/* 顶部拖拽提示条与标题 */}
            <div className="shrink-0 border-b border-[var(--lg-separator)] px-4 pb-2.5 pt-2">
              <div className="mx-auto mb-2 h-1 w-9 rounded-full bg-[var(--lg-text-tertiary)]/40" />
              <div className="flex items-center justify-between">
                <div>
                  <h3 className="text-[15px] font-semibold text-[var(--lg-text)]">
                    排版参数
                  </h3>
                  <p className="text-[11px] text-[var(--lg-text-secondary)]">
                    实时调整纸张、分栏、字号与留白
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

            {/* 参数内容区（隐藏原生滚动条） */}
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
                    <span className="lg-section-label">留白区辅助线</span>
                    <div className="w-44">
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

      {/* 纸张预览工作台（屏幕下等比缩放适配手机宽度，打印时 100% 物理尺寸输出） */}
      <div ref={stageRef} className="print-preview-stage flex-1">
        {/* 未勾选时自动载入最近 10 题的轻提示胶囊（打印时自动隐藏） */}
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

        {/* 屏幕预览缩放信息胶囊（打印时自动隐藏） */}
        {printQuestions.length > 0 && (
          <div className="no-print lg-capsule mb-3 flex items-center gap-2 px-3.5 py-1 text-[11px] font-medium text-[var(--lg-text-secondary)]">
            <span>
              {paperSpec.label} ({paperSpec.widthMm}mm)
            </span>
            <span className="opacity-40">·</span>
            <span>{effectiveColumns === 'double' ? '双栏' : '单栏'}</span>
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
              width: `${Math.ceil(sheetSize.width * previewScale)}px`,
              height: `${Math.ceil(sheetSize.height * previewScale)}px`,
            }}
          >
            <div
              className="print-preview-scaler"
              style={{
                width: `${sheetSize.width}px`,
                transform: `scale(${previewScale})`,
              }}
            >
              {/* 真实物理纸张容器 */}
              <div
                ref={sheetRef}
                className={`print-sheet ${paperSpec.cssClass} font-${fontSize}`}
              >
                {/* 试卷抬头 */}
                <div className="print-doc-header">
                  <h1 className="print-doc-title">
                    {docTitle.trim() || '错题巩固练习卷'}
                  </h1>
                  <div className="print-doc-meta">
                    {docDate && <span>日期：{docDate}</span>}
                    {subjectSummary && <span>学科：{subjectSummary}</span>}
                    <span>共 {printQuestions.length} 题</span>
                    {!paperSpec.isThermal && <span>姓名：__________</span>}
                  </div>
                </div>

                {/* 题目流式排版区 */}
                <div
                  className={`print-questions-flow ${
                    effectiveColumns === 'double' ? 'layout-double' : 'layout-single'
                  }`}
                >
                  {printQuestions.map((q, index) => {
                    const rendered = renderedContentMap.get(q.id);
                    const cropBlobKey = q.croppedQuestionBlobKey || q.sourceBlobKey;
                    const cropUrl = cropBlobKey ? blobUrlMap[cropBlobKey] : undefined;
                    const spaceHeightMm =
                      spaceMode === 'global'
                        ? globalSpaceMm
                        : Math.max(0, q.answerSpaceMm ?? 0);

                    const showDottedLines =
                      !paperSpec.isThermal && spaceStyle === 'dotted' && spaceHeightMm >= 12;
                    const dottedLineCount = showDottedLines
                      ? Math.max(1, Math.floor(spaceHeightMm / 9))
                      : 0;

                    const hasInlineAnalysis =
                      analysisPosition === 'inline' &&
                      Boolean(
                        (q.aiAnalysis && q.aiAnalysis.trim()) ||
                          (showUserNote && q.userNote && q.userNote.trim()),
                      );

                    return (
                      <article key={q.id} className="print-question-item">
                        {/* 题号、学科与屏幕快捷调序按钮 */}
                        <div className="print-question-head">
                          <div className="print-question-title-group">
                            <span className="print-question-index">
                              {paperSpec.isThermal ? `${index + 1}.` : index + 1}
                            </span>
                            {q.subject && (
                              <span className="print-question-subject">{q.subject}</span>
                            )}
                            {!paperSpec.isThermal &&
                              q.tags &&
                              q.tags.slice(0, 2).map((tag) => (
                                <span key={tag} className="print-question-tag">
                                  #{tag}
                                </span>
                              ))}
                          </div>

                          {/* 屏幕预览下的题序微调工具条（打印时自动隐藏） */}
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
                        </div>

                        {/* 题干内容 */}
                        {q.renderMode === 'crop_only' ? (
                          <div className="print-question-body">
                            {cropUrl ? (
                              <img
                                src={cropUrl}
                                alt={`第 ${index + 1} 题整题图片`}
                                className="print-crop-image"
                              />
                            ) : (
                              <p style={{ color: '#64748b' }}>（整题图片暂缺）</p>
                            )}
                          </div>
                        ) : (
                          <div
                            className="print-question-body"
                            dangerouslySetInnerHTML={{
                              __html:
                                rendered?.bodyHtml ||
                                '<p style="color:#64748b;">（暂无题干内容）</p>',
                            }}
                          />
                        )}

                        {/* 纯净作答留白区（仅保留物理空白高度或点状横线，无任何提示文字） */}
                        {spaceHeightMm > 0 && (
                          <div
                            aria-hidden="true"
                            className={`print-answer-space ${
                              showDottedLines ? 'space-dotted-lines' : ''
                            }`}
                            style={{ height: `${spaceHeightMm}mm` }}
                          >
                            {showDottedLines &&
                              Array.from({ length: dottedLineCount }).map((_, lineIdx) => (
                                <div key={lineIdx} className="print-answer-dotted-line" />
                              ))}
                          </div>
                        )}

                        {/* 紧跟每题下方的参考解析与错因笔记 */}
                        {hasInlineAnalysis && (
                          <div className="print-inline-analysis">
                            {q.aiAnalysis && q.aiAnalysis.trim() && (
                              <div>
                                <div className="print-analysis-label">参考解析：</div>
                                <div
                                  className="print-question-body"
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
                  })}
                </div>

                {/* 卷尾统一答案解析页 */}
                {analysisPosition === 'end' && questionsWithAnswers.length > 0 && (
                  <section className="print-answers-section">
                    <div className="print-answers-header">
                      <h2 className="print-answers-title">
                        {docTitle.trim() || '错题巩固练习卷'} · 参考答案与解析
                      </h2>
                    </div>

                    <div
                      className={`print-questions-flow ${
                        effectiveColumns === 'double' ? 'layout-double' : 'layout-single'
                      }`}
                    >
                      {questionsWithAnswers.map(({ question: q, index }) => {
                        const rendered = renderedContentMap.get(q.id);
                        return (
                          <div key={`ans-${q.id}`} className="print-answer-item">
                            <div className="print-analysis-label">
                              第 {index} 题{q.subject ? `（${q.subject}）` : ''}
                            </div>
                            {q.aiAnalysis && q.aiAnalysis.trim() && (
                              <div
                                className="print-question-body"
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
                      })}
                    </div>
                  </section>
                )}
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

export default PrintPage;
