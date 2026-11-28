import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  ChevronDown,
  ChevronUp,
  Crop,
  Eraser,
  FileText,
  Loader2,
  Plus,
  Sparkles,
  Star,
  Trash2,
  X,
} from 'lucide-react';
import { LiquidSegmented } from '../../components/LiquidSegmented';
import type { CleanMode } from '../../types/schema';
import { useBackHandler } from '../../utils/androidBack';
import { haptics } from '../../utils/haptics';
import { cropAndCleanBBox } from '../../utils/imageProcessor';
import { renderMistakeHtml } from '../../utils/markdown';
import { useHideNativeTabBar } from '../../utils/nativeTabBar';
import { MaskEraserModal } from './MaskEraserModal';
import {
  CLEAN_MODE_OPTIONS,
  COMMON_SUBJECTS,
  type DraftQuestion,
} from './types';

interface EraserTargetState {
  kind: 'crop' | 'figure';
  figureId?: string;
  title: string;
  baseBlob: Blob | null;
  initialBlob: Blob | null;
}

export interface QuestionReviewCardProps {
  index: number;
  question: DraftQuestion;
  sourceBlob: Blob;
  isSelected: boolean;
  disabled?: boolean;
  onSelect: () => void;
  onToggleSelected: () => void;
  onChange: (updater: (prev: DraftQuestion) => DraftQuestion) => void;
  onDelete: () => void;
  onDeleteFigure: (figureId: string) => void;
  onReRecognize: () => void;
}

// 为手擦 Blob 分配稳定标识，避免相同字节大小的不同 Blob 被误判未变更
const blobIdentityMap = new WeakMap<Blob, number>();
let nextBlobIdentity = 1;
function getBlobIdentity(blob?: Blob): number {
  if (!blob) return 0;
  let id = blobIdentityMap.get(blob);
  if (!id) {
    id = nextBlobIdentity++;
    blobIdentityMap.set(blob, id);
  }
  return id;
}

function deferRevokeUrl(url: string): void {
  if (!url) return;
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(() => URL.revokeObjectURL(url));
  } else {
    window.setTimeout(() => URL.revokeObjectURL(url), 16);
  }
}

export function QuestionReviewCard({
  index,
  question,
  sourceBlob,
  isSelected,
  disabled = false,
  onSelect,
  onToggleSelected,
  onChange,
  onDelete,
  onDeleteFigure,
  onReRecognize,
}: QuestionReviewCardProps) {
  const [figureUrlMap, setFigureUrlMap] = useState<Record<string, string>>({});
  const [figureLoading, setFigureLoading] = useState(false);
  const [questionCropUrl, setQuestionCropUrl] = useState<string>('');
  const [questionCropLoading, setQuestionCropLoading] = useState(false);
  const [cropError, setCropError] = useState<string | null>(null);
  const [editorExpanded, setEditorExpanded] = useState(
    () =>
      !question.markdownContent &&
      question.renderMode === 'hybrid' &&
      question.ocrStatus !== 'recognizing' &&
      question.ocrStatus !== 'idle',
  );
  const [tagInput, setTagInput] = useState('');
  const [activeFigureId, setActiveFigureId] = useState<string | null>(null);
  const [eraserTarget, setEraserTarget] = useState<EraserTargetState | null>(null);
  const [preparingEraserKey, setPreparingEraserKey] = useState<string | null>(null);

  const activeFigure = useMemo(
    () =>
      activeFigureId
        ? question.figures.find((item) => item.id === activeFigureId) ?? null
        : null,
    [activeFigureId, question.figures],
  );

  useEffect(() => {
    if (activeFigureId && !activeFigure) {
      setActiveFigureId(null);
    }
  }, [activeFigureId, activeFigure]);

  useHideNativeTabBar(Boolean(activeFigure));
  useBackHandler(Boolean(activeFigure) && !eraserTarget, () => {
    void haptics.impactLight();
    setActiveFigureId(null);
    return true;
  });

  // 记录当前已分配的 Object URL，用于精确释放内存
  const figureUrlsRef = useRef<string[]>([]);
  const questionCropUrlRef = useRef<string>('');
  // 缓存自动裁剪净化后的基准 Blob，便于打开「擦笔迹」画板和「重置原图」
  const baseFigureBlobsRef = useRef<Record<string, { sig: string; blob: Blob }>>({});
  const baseQuestionCropBlobRef = useRef<{ sig: string; blob: Blob } | null>(null);

  // 用 Ref 持有最新草稿引用，使裁剪 Effect 仅在坐标/净化模式/自定义图真正变化时触发，编辑文字零闪烁
  const figuresRef = useRef(question.figures);
  figuresRef.current = question.figures;
  const questionBBoxRef = useRef(question.questionBBox);
  questionBBoxRef.current = question.questionBBox;
  const cropCleanModeRef = useRef(question.cropCleanMode);
  cropCleanModeRef.current = question.cropCleanMode;
  const customCropBlobRef = useRef(question.customCropBlob);
  customCropBlobRef.current = question.customCropBlob;

  // 生成用于触发防抖裁剪的稳定指纹（使用 Blob 引用身份，编辑文字不触发重算）
  const figuresSignature = useMemo(
    () =>
      question.figures
        .map(
          (f) =>
            `${f.id}:${f.bbox.join(',')}:${f.cleanMode}:${getBlobIdentity(f.customBlob)}`,
        )
        .join('|'),
    [question.figures],
  );

  const questionBBoxSignature = useMemo(
    () =>
      `${question.questionBBox.join(',')}:${question.cropCleanMode}:${getBlobIdentity(
        question.customCropBlob,
      )}`,
    [question.questionBBox, question.cropCleanMode, question.customCropBlob],
  );

  // 实时防抖裁剪与净化本题所有插图（若已有手擦 customBlob 则优先使用）
  useEffect(() => {
    const currentFigures = figuresRef.current;
    if (currentFigures.length === 0) {
      figureUrlsRef.current.forEach(deferRevokeUrl);
      figureUrlsRef.current = [];
      baseFigureBlobsRef.current = {};
      setFigureUrlMap((prev) => (Object.keys(prev).length === 0 ? prev : {}));
      setFigureLoading(false);
      return;
    }

    let cancelled = false;
    setFigureLoading(true);
    setCropError(null);

    const timer = window.setTimeout(() => {
      void (async () => {
        const nextMap: Record<string, string> = {};
        const createdUrls: string[] = [];

        try {
          for (const fig of figuresRef.current) {
            const sig = `${fig.bbox.join(',')}:${fig.cleanMode}`;
            let blob: Blob;
            if (fig.customBlob) {
              blob = fig.customBlob;
            } else {
              const cached = baseFigureBlobsRef.current[fig.id];
              if (cached && cached.sig === sig) {
                blob = cached.blob;
              } else {
                blob = await cropAndCleanBBox(sourceBlob, fig.bbox, fig.cleanMode);
                baseFigureBlobsRef.current[fig.id] = { sig, blob };
              }
            }
            if (cancelled) {
              createdUrls.forEach((u) => URL.revokeObjectURL(u));
              return;
            }
            const url = URL.createObjectURL(blob);
            createdUrls.push(url);
            nextMap[fig.id] = url;
          }

          if (cancelled) {
            createdUrls.forEach((u) => URL.revokeObjectURL(u));
            return;
          }

          const oldUrls = figureUrlsRef.current;
          figureUrlsRef.current = createdUrls;
          setFigureUrlMap(nextMap);
          oldUrls.forEach(deferRevokeUrl);
        } catch (err) {
          createdUrls.forEach((u) => URL.revokeObjectURL(u));
          if (!cancelled) {
            setCropError(err instanceof Error ? err.message : '裁剪插图失败，请重试');
          }
        } finally {
          if (!cancelled) {
            setFigureLoading(false);
          }
        }
      })();
    }, 180);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [sourceBlob, figuresSignature]);

  // 仅裁剪模式下实时防抖裁剪并净化整道原题（若已有手擦 customCropBlob 则优先使用）
  useEffect(() => {
    if (question.renderMode !== 'crop_only') {
      setQuestionCropLoading(false);
      return;
    }

    let cancelled = false;
    setQuestionCropLoading(true);
    setCropError(null);

    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const bbox = questionBBoxRef.current;
          const cleanMode = cropCleanModeRef.current;
          const customCropBlob = customCropBlobRef.current;
          const baseSig = `${bbox.join(',')}:${cleanMode}`;
          let blob: Blob;
          if (customCropBlob) {
            blob = customCropBlob;
          } else {
            const cached = baseQuestionCropBlobRef.current;
            if (cached && cached.sig === baseSig) {
              blob = cached.blob;
            } else {
              blob = await cropAndCleanBBox(sourceBlob, bbox, cleanMode);
              baseQuestionCropBlobRef.current = { sig: baseSig, blob };
            }
          }
          if (cancelled) return;
          const nextUrl = URL.createObjectURL(blob);
          const prevUrl = questionCropUrlRef.current;
          questionCropUrlRef.current = nextUrl;
          setQuestionCropUrl(nextUrl);
          if (prevUrl) {
            deferRevokeUrl(prevUrl);
          }
        } catch (err) {
          if (!cancelled) {
            setCropError(err instanceof Error ? err.message : '生成原题裁剪图失败，请重试');
          }
        } finally {
          if (!cancelled) {
            setQuestionCropLoading(false);
          }
        }
      })();
    }, 180);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [sourceBlob, question.renderMode, questionBBoxSignature]);

  // 切换源图时清空基准 Blob 缓存
  useEffect(() => {
    baseFigureBlobsRef.current = {};
    baseQuestionCropBlobRef.current = null;
  }, [sourceBlob]);

  // 组件卸载时彻底释放所有 Object URL
  useEffect(() => {
    return () => {
      figureUrlsRef.current.forEach(deferRevokeUrl);
      figureUrlsRef.current = [];
      if (questionCropUrlRef.current) {
        deferRevokeUrl(questionCropUrlRef.current);
        questionCropUrlRef.current = '';
      }
    };
  }, []);

  // 使用仓库统一的 renderMistakeHtml 渲染题干（含 KaTeX / mhchem / 内嵌插图）
  const renderedHtml = useMemo(() => {
    if (question.renderMode !== 'hybrid') return '';
    return renderMistakeHtml(question.markdownContent, figureUrlMap);
  }, [question.renderMode, question.markdownContent, figureUrlMap]);

  const handleSetFigureCleanMode = (figureId: string, cleanMode: CleanMode) => {
    onChange((prev) => ({
      ...prev,
      figures: prev.figures.map((fig) =>
        fig.id === figureId ? { ...fig, cleanMode, customBlob: undefined } : fig,
      ),
    }));
  };

  // 打开原题裁剪图的「擦笔迹」画板（补齐 catch，绝不永久转圈）
  const handleOpenCropEraser = async () => {
    if (preparingEraserKey) return;
    void haptics.impactLight();
    setPreparingEraserKey('crop');
    setCropError(null);
    try {
      const baseSig = `${question.questionBBox.join(',')}:${question.cropCleanMode}`;
      let baseBlob =
        baseQuestionCropBlobRef.current?.sig === baseSig
          ? baseQuestionCropBlobRef.current.blob
          : null;
      if (!baseBlob) {
        baseBlob = await cropAndCleanBBox(
          sourceBlob,
          question.questionBBox,
          question.cropCleanMode,
        );
        baseQuestionCropBlobRef.current = { sig: baseSig, blob: baseBlob };
      }
      setEraserTarget({
        kind: 'crop',
        title: `擦笔迹 · 题 ${index + 1}`,
        baseBlob,
        initialBlob: question.customCropBlob ?? baseBlob,
      });
    } catch (err) {
      void haptics.notifyWarning();
      setCropError(err instanceof Error ? err.message : '打开擦笔迹画板失败，请重试');
    } finally {
      setPreparingEraserKey(null);
    }
  };

  // 打开单张插图的「擦笔迹」画板（补齐 catch，绝不永久转圈）
  const handleOpenFigureEraser = async (figureId: string) => {
    if (preparingEraserKey) return;
    const fig = question.figures.find((item) => item.id === figureId);
    if (!fig) return;

    void haptics.impactLight();
    setPreparingEraserKey(`fig_${figureId}`);
    setCropError(null);
    try {
      const sig = `${fig.bbox.join(',')}:${fig.cleanMode}`;
      let baseBlob =
        baseFigureBlobsRef.current[figureId]?.sig === sig
          ? baseFigureBlobsRef.current[figureId].blob
          : null;
      if (!baseBlob) {
        baseBlob = await cropAndCleanBBox(sourceBlob, fig.bbox, fig.cleanMode);
        baseFigureBlobsRef.current[figureId] = { sig, blob: baseBlob };
      }
      setActiveFigureId(null);
      setEraserTarget({
        kind: 'figure',
        figureId,
        title: `擦笔迹 · ${figureId}`,
        baseBlob,
        initialBlob: fig.customBlob ?? baseBlob,
      });
    } catch (err) {
      void haptics.notifyWarning();
      setCropError(err instanceof Error ? err.message : '打开插图擦除画板失败，请重试');
    } finally {
      setPreparingEraserKey(null);
    }
  };

  // 应用「擦笔迹」画板结果到草稿状态
  const handleApplyEraserResult = (erasedBlob: Blob | null) => {
    if (!eraserTarget) return;
    if (eraserTarget.kind === 'crop') {
      onChange((prev) => ({
        ...prev,
        customCropBlob: erasedBlob ?? undefined,
      }));
    } else if (eraserTarget.figureId) {
      const targetFigId = eraserTarget.figureId;
      onChange((prev) => ({
        ...prev,
        figures: prev.figures.map((fig) =>
          fig.id === targetFigId ? { ...fig, customBlob: erasedBlob ?? undefined } : fig,
        ),
      }));
    }
  };

  const handleInsertPlaceholder = (figureId: string) => {
    void haptics.selection();
    const token = `{{${figureId}}}`;
    onChange((prev) => {
      if (prev.markdownContent.includes(token)) {
        return prev;
      }
      const nextMd = prev.markdownContent.trim()
        ? `${prev.markdownContent.trim()}\n\n${token}`
        : token;
      return { ...prev, markdownContent: nextMd };
    });
    setActiveFigureId(null);
    setEditorExpanded(true);
  };

  const handleAddTag = () => {
    const parts = tagInput
      .split(/[,，、\s]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (parts.length === 0) return;

    void haptics.selection();
    onChange((prev) => {
      const merged = Array.from(new Set([...prev.tags, ...parts]));
      return { ...prev, tags: merged };
    });
    setTagInput('');
  };

  const handleRemoveTag = (target: string) => {
    void haptics.selection();
    onChange((prev) => ({
      ...prev,
      tags: prev.tags.filter((t) => t !== target),
    }));
  };

  return (
    <>
      <article
        onClick={onSelect}
        className={`lg-card overflow-hidden transition-all duration-200 ${
          isSelected ? 'ring-2 ring-[var(--lg-accent)]' : ''
        } ${question.selected ? '' : 'opacity-60'}`}
      >
        {/* 单层卡片头部：勾选框 + 题号 + 学科 + 模式切换 + 删除 */}
        <div className="flex items-center justify-between gap-2 border-b border-[var(--lg-separator)] px-3.5 py-2.5">
          <div className="flex min-w-0 items-center gap-2">
            <button
              type="button"
              disabled={disabled}
              role="checkbox"
              aria-checked={question.selected}
              aria-label={`${question.selected ? '取消勾选' : '勾选'}第 ${index + 1} 题`}
              onClick={(e) => {
                e.stopPropagation();
                if (disabled) return;
                onToggleSelected();
              }}
              className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-full border-2 transition-colors active:scale-90 disabled:opacity-40 ${
                question.selected
                  ? 'border-[var(--lg-accent)] bg-[var(--lg-accent)] text-white'
                  : 'border-[var(--lg-text-tertiary)]/60 bg-transparent text-transparent'
              }`}
            >
              <Check className="h-3 w-3" strokeWidth={3} />
            </button>

            <span className="shrink-0 text-[13px] font-semibold text-[var(--lg-text)]">
              题 {index + 1}
            </span>

            {question.subject && (
              <span className="truncate rounded-md bg-[var(--lg-surface-secondary)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--lg-text-secondary)]">
                {question.subject}
              </span>
            )}

            {question.isMarked && !question.isManual && (
              <Star
                aria-label="已圈画"
                className="h-3 w-3 shrink-0 fill-[var(--lg-orange)] text-[var(--lg-orange)]"
              />
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1">
            <div className="w-[116px]" onClick={(e) => e.stopPropagation()}>
              <LiquidSegmented<'hybrid' | 'crop_only'>
                ariaLabel={`第 ${index + 1} 题呈现模式`}
                size="xs"
                value={question.renderMode}
                onChange={(mode) => {
                  if (disabled) return;
                  onChange((prev) => ({ ...prev, renderMode: mode }));
                }}
                options={[
                  {
                    value: 'hybrid',
                    label: '图文',
                    icon: <FileText className="h-3 w-3" />,
                    disabled,
                  },
                  {
                    value: 'crop_only',
                    label: '裁剪',
                    icon: <Crop className="h-3 w-3" />,
                    disabled,
                  },
                ]}
              />
            </div>

            <button
              type="button"
              disabled={disabled}
              aria-label={`删除第 ${index + 1} 题`}
              onClick={(e) => {
                e.stopPropagation();
                if (disabled) return;
                void haptics.impactLight();
                onDelete();
              }}
              className="flex h-7 w-7 items-center justify-center rounded-full text-[var(--lg-text-tertiary)] active:bg-[var(--lg-red-soft)] active:text-[var(--lg-red)] disabled:opacity-40"
            >
              <Trash2 className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>

        {/* 单层卡片主体：直接承载题干与插图，零套娃边框 */}
        <div className="px-3.5 py-3">
          {question.renderMode === 'crop_only' ? (
            <div className="space-y-2.5">
              <div className="relative min-h-[4.5rem] overflow-hidden rounded-xl bg-white p-1.5">
                {questionCropUrl ? (
                  <img
                    src={questionCropUrl}
                    alt={`第 ${index + 1} 题裁剪预览`}
                    className="mx-auto max-h-72 w-auto object-contain"
                  />
                ) : (
                  <div className="flex h-20 items-center justify-center text-[12px] text-slate-400">
                    正在生成裁剪图…
                  </div>
                )}
                {questionCropLoading && (
                  <div className="absolute right-2 top-2 inline-flex items-center gap-1 rounded-full bg-black/65 px-2 py-0.5 text-[10px] text-white">
                    <Loader2 className="h-3 w-3 animate-spin" />
                    处理中
                  </div>
                )}
              </div>

              {/* 简洁净化/擦笔迹/AI识别操作行 */}
              <div
                className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--lg-separator)] pt-2.5"
                onClick={(e) => e.stopPropagation()}
              >
                <div className="w-[164px]">
                  <LiquidSegmented<CleanMode>
                    ariaLabel="原题净化方式"
                    size="xs"
                    value={question.cropCleanMode}
                    onChange={(mode) => {
                      if (disabled) return;
                      onChange((prev) => ({
                        ...prev,
                        cropCleanMode: mode,
                        customCropBlob: undefined,
                      }));
                    }}
                    options={CLEAN_MODE_OPTIONS.map((opt) => ({
                      value: opt.value,
                      label: opt.shortLabel,
                      disabled,
                    }))}
                  />
                </div>

                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={disabled || preparingEraserKey !== null}
                    onClick={() => void handleOpenCropEraser()}
                    className="inline-flex h-7 items-center gap-1 rounded-full bg-[var(--lg-surface-secondary)] px-2.5 text-[11px] font-medium text-[var(--lg-text)] active:scale-95 disabled:opacity-50"
                  >
                    {preparingEraserKey === 'crop' ? (
                      <Loader2 className="h-3 w-3 animate-spin" />
                    ) : (
                      <Eraser className="h-3 w-3 text-[var(--lg-accent)]" />
                    )}
                    <span>{question.customCropBlob ? '已擦' : '擦笔迹'}</span>
                  </button>

                  <button
                    type="button"
                    disabled={disabled || Boolean(question.recognizing)}
                    onClick={() => {
                      void haptics.impactMedium();
                      onReRecognize();
                    }}
                    className="inline-flex h-7 items-center gap-1 rounded-full bg-[var(--lg-accent-soft)] px-2.5 text-[11px] font-semibold text-[var(--lg-accent)] active:scale-95 disabled:opacity-50"
                  >
                    {question.recognizing ? (
                      <Loader2 className="h-3 w-3 animate-spin" />
                    ) : (
                      <Sparkles className="h-3 w-3" />
                    )}
                    <span>{question.recognizing ? '识别中' : '转文字'}</span>
                  </button>
                </div>
              </div>
            </div>
          ) : (
            <div>
              {/* 题干正文预览 */}
              <div className="relative">
                {question.markdownContent.trim() ? (
                  <div
                    className="no-scrollbar max-w-none overflow-x-auto break-words text-[14px] leading-relaxed text-[var(--lg-text)] [&_.katex-display]:my-2 [&_.katex-display]:overflow-x-auto [&_ol]:list-decimal [&_ol]:pl-5 [&_p]:my-1.5 [&_ul]:list-disc [&_ul]:pl-5"
                    dangerouslySetInnerHTML={{ __html: renderedHtml }}
                  />
                ) : question.recognizing ? (
                  <div className="flex items-center justify-center gap-2 py-4 text-[12px] text-[var(--lg-text-secondary)]">
                    <Loader2 className="h-4 w-4 animate-spin text-[var(--lg-accent)]" />
                    <span>正在识别题干…</span>
                  </div>
                ) : (
                  <div className="flex items-center justify-between gap-2 py-2">
                    <span className="text-[12px] text-[var(--lg-text-secondary)]">
                      {!question.selected && question.ocrStatus === 'idle'
                        ? '勾选后自动识别，或手动触发'
                        : '暂无题干内容'}
                    </span>
                    <button
                      type="button"
                      disabled={disabled || Boolean(question.recognizing)}
                      onClick={(e) => {
                        e.stopPropagation();
                        void haptics.impactMedium();
                        onReRecognize();
                      }}
                      className="inline-flex h-7 shrink-0 items-center gap-1 rounded-full bg-[var(--lg-accent-soft)] px-3 text-[11px] font-semibold text-[var(--lg-accent)] active:scale-95 disabled:opacity-50"
                    >
                      <Sparkles className="h-3 w-3" />
                      AI 识别
                    </button>
                  </div>
                )}

                {figureLoading && (
                  <div className="mt-1 inline-flex items-center gap-1 text-[11px] text-[var(--lg-text-tertiary)]">
                    <Loader2 className="h-3 w-3 animate-spin" />
                    正在处理插图…
                  </div>
                )}
              </div>

              {/* 插图缩略图行（细分隔线承载，轻点缩略图弹出净化/擦笔迹操作） */}
              {question.figures.length > 0 && (
                <div
                  className="mt-3 border-t border-[var(--lg-separator)] pt-2.5"
                  onClick={(e) => e.stopPropagation()}
                >
                  <div className="no-scrollbar flex items-center gap-2 overflow-x-auto py-0.5">
                    {question.figures.map((fig) => {
                      const previewUrl = figureUrlMap[fig.id];
                      return (
                        <button
                          key={fig.id}
                          type="button"
                          disabled={disabled}
                          onClick={() => {
                            void haptics.impactLight();
                            setActiveFigureId(fig.id);
                          }}
                          className="group relative flex h-14 w-20 shrink-0 items-center justify-center overflow-hidden rounded-xl border border-[var(--lg-card-border)] bg-white p-1 transition active:scale-95 disabled:opacity-60"
                        >
                          {previewUrl ? (
                            <img
                              src={previewUrl}
                              alt={fig.id}
                              className="max-h-full max-w-full object-contain"
                            />
                          ) : (
                            <Loader2 className="h-3.5 w-3.5 animate-spin text-slate-400" />
                          )}
                          <span className="absolute bottom-0.5 left-0.5 rounded bg-black/60 px-1 py-px text-[9px] font-medium text-white">
                            {fig.id}
                          </span>
                          {fig.customBlob && (
                            <span
                              aria-label="已擦笔迹"
                              className="absolute right-1 top-1 h-2 w-2 rounded-full bg-[var(--lg-green)] ring-1 ring-white"
                            />
                          )}
                        </button>
                      );
                    })}
                    <span className="shrink-0 pl-1 text-[11px] text-[var(--lg-text-tertiary)]">
                      点图净化或擦笔迹
                    </span>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* 错误提示 */}
          {cropError && (
            <div className="mt-2.5 flex items-center justify-between gap-2 rounded-xl bg-[var(--lg-red-soft)] px-3 py-2 text-[12px] text-[var(--lg-red)]">
              <span className="min-w-0 flex-1 break-words">{cropError}</span>
              <button
                type="button"
                aria-label="关闭错误提示"
                onClick={(e) => {
                  e.stopPropagation();
                  setCropError(null);
                }}
                className="shrink-0 rounded-full p-0.5"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}

          {question.recognizeError && (
            <div className="mt-2.5 space-y-2 rounded-xl bg-[var(--lg-red-soft)] px-3 py-2 text-[12px] text-[var(--lg-red)]">
              <p className="font-medium">{question.recognizeError}</p>
              {question.recognizeRawOutput && (
                <details className="rounded-lg bg-[var(--lg-surface)]">
                  <summary className="cursor-pointer px-2.5 py-1.5 text-[11px] font-medium text-[var(--lg-red)]">
                    查看模型原始返回
                  </summary>
                  <pre className="no-scrollbar max-h-40 overflow-auto whitespace-pre-wrap break-all border-t border-[var(--lg-separator)] bg-[#0D111A] p-2.5 font-mono text-[11px] text-slate-100">
                    {question.recognizeRawOutput}
                  </pre>
                </details>
              )}
            </div>
          )}

          {/* 微调/编辑折叠区（细分隔线分隔，无嵌套卡片盒） */}
          <div className="mt-3 border-t border-[var(--lg-separator)] pt-2">
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                void haptics.selection();
                setEditorExpanded((prev) => !prev);
              }}
              className="flex w-full items-center justify-between py-0.5 text-[12px] font-medium text-[var(--lg-text-secondary)] active:text-[var(--lg-text)]"
            >
              <span>微调 / 编辑</span>
              {editorExpanded ? (
                <ChevronUp className="h-4 w-4" />
              ) : (
                <ChevronDown className="h-4 w-4" />
              )}
            </button>

            {editorExpanded && (
              <div
                onClick={(e) => e.stopPropagation()}
                className="mt-3 space-y-3"
              >
                {/* 学科选择 */}
                <div className="space-y-1.5">
                  <label className="lg-section-label block">学科</label>
                  <div className="flex flex-wrap gap-1.5">
                    {COMMON_SUBJECTS.map((subj) => {
                      const active = question.subject === subj;
                      return (
                        <button
                          key={subj}
                          type="button"
                          disabled={disabled}
                          data-active={active}
                          onClick={() => {
                            void haptics.selection();
                            onChange((prev) => ({ ...prev, subject: subj }));
                          }}
                          className="lg-chip px-2.5 py-1 text-[11px] font-medium disabled:opacity-50"
                        >
                          {subj}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* 标签 */}
                <div className="space-y-1.5">
                  <label className="lg-section-label block">标签</label>
                  {question.tags.length > 0 && (
                    <div className="flex flex-wrap gap-1.5">
                      {Array.from(new Set(question.tags)).map((tag) => (
                        <span
                          key={tag}
                          className="inline-flex items-center gap-1 rounded-full bg-[var(--lg-surface-secondary)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--lg-text-secondary)]"
                        >
                          #{tag}
                          <button
                            type="button"
                            disabled={disabled}
                            aria-label={`删除标签 ${tag}`}
                            onClick={() => handleRemoveTag(tag)}
                            className="rounded-full p-0.5 active:opacity-70 disabled:opacity-40"
                          >
                            <X className="h-3 w-3" />
                          </button>
                        </span>
                      ))}
                    </div>
                  )}
                  <div className="flex gap-1.5">
                    <input
                      type="text"
                      disabled={disabled}
                      value={tagInput}
                      onChange={(e) => setTagInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          handleAddTag();
                        }
                      }}
                      placeholder="添加知识点标签"
                      className="lg-input min-w-0 flex-1 px-2.5 py-1.5 text-[12px] disabled:opacity-60"
                    />
                    <button
                      type="button"
                      disabled={disabled}
                      onClick={handleAddTag}
                      className="lg-pill-btn shrink-0 px-3 py-1.5 text-[12px] font-medium"
                    >
                      <Plus className="h-3.5 w-3.5" />
                      添加
                    </button>
                  </div>
                </div>

                {/* 题干 Markdown / LaTeX 编辑框 */}
                {question.renderMode === 'hybrid' && (
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between">
                      <label
                        htmlFor={`md-editor-${question.tempId}`}
                        className="lg-section-label"
                      >
                        题干文本
                      </label>
                      <button
                        type="button"
                        disabled={disabled || Boolean(question.recognizing)}
                        onClick={() => {
                          void haptics.impactMedium();
                          onReRecognize();
                        }}
                        className="inline-flex items-center gap-1 text-[11px] font-semibold text-[var(--lg-accent)] active:opacity-75 disabled:opacity-50"
                      >
                        <Sparkles className="h-3 w-3" />
                        重新识别
                      </button>
                    </div>
                    <textarea
                      id={`md-editor-${question.tempId}`}
                      disabled={disabled}
                      rows={5}
                      value={question.markdownContent}
                      onChange={(e) =>
                        onChange((prev) => ({
                          ...prev,
                          markdownContent: e.target.value,
                        }))
                      }
                      placeholder="编辑题干或公式…"
                      className="lg-input p-2.5 font-mono text-[12px] leading-relaxed disabled:opacity-60"
                    />
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      </article>

      {/* 插图操作 Sheet（点击缩略图弹出：净化模式 / 擦笔迹 / 插入题干 / 移除） */}
      {activeFigure && (
        <div
          className="no-print lg-animate-backdrop fixed inset-0 z-50 flex items-end justify-center bg-black/45 p-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] backdrop-blur-[3px]"
          role="dialog"
          aria-modal="true"
          aria-label={`编辑插图 ${activeFigure.id}`}
          onClick={(e) => {
            if (e.target === e.currentTarget) {
              void haptics.impactLight();
              setActiveFigureId(null);
            }
          }}
        >
          <div className="lg-sheet lg-animate-sheet w-full max-w-md overflow-hidden">
            <div className="flex items-center justify-between border-b border-[var(--lg-separator)] px-4 py-3">
              <div className="flex items-center gap-2">
                <h3 className="lg-nav-title">{activeFigure.id}</h3>
                {activeFigure.customBlob && (
                  <span className="rounded-full bg-[var(--lg-green-soft)] px-2 py-0.5 text-[10px] font-semibold text-[var(--lg-green)]">
                    已擦笔迹
                  </span>
                )}
              </div>
              <button
                type="button"
                onClick={() => {
                  void haptics.impactLight();
                  setActiveFigureId(null);
                }}
                aria-label="关闭插图操作"
                className="lg-pill-btn h-8 w-8 p-0"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="space-y-4 p-4">
              <div className="flex min-h-[120px] items-center justify-center overflow-hidden rounded-2xl border border-[var(--lg-card-border)] bg-white p-3">
                {figureUrlMap[activeFigure.id] ? (
                  <img
                    src={figureUrlMap[activeFigure.id]}
                    alt={activeFigure.id}
                    className="max-h-56 max-w-full object-contain"
                  />
                ) : (
                  <Loader2 className="h-5 w-5 animate-spin text-slate-400" />
                )}
              </div>

              <div className="space-y-1.5">
                <span className="lg-section-label block">图像净化</span>
                <LiquidSegmented<CleanMode>
                  ariaLabel={`${activeFigure.id} 净化模式`}
                  size="sm"
                  value={activeFigure.cleanMode}
                  onChange={(mode) => {
                    if (disabled) return;
                    handleSetFigureCleanMode(activeFigure.id, mode);
                  }}
                  options={CLEAN_MODE_OPTIONS.map((opt) => ({
                    value: opt.value,
                    label: opt.shortLabel,
                    disabled,
                  }))}
                />
              </div>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={disabled || preparingEraserKey !== null}
                  onClick={() => void handleOpenFigureEraser(activeFigure.id)}
                  className="lg-primary-pill h-10 flex-1 text-[13px] font-semibold"
                >
                  {preparingEraserKey === `fig_${activeFigure.id}` ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <Eraser className="h-4 w-4" />
                  )}
                  擦笔迹
                </button>

                {!question.markdownContent.includes(`{{${activeFigure.id}}}`) && (
                  <button
                    type="button"
                    disabled={disabled}
                    onClick={() => handleInsertPlaceholder(activeFigure.id)}
                    className="lg-pill-btn h-10 px-3.5 text-[12px] font-semibold text-[var(--lg-accent)]"
                  >
                    插入题干
                  </button>
                )}

                <button
                  type="button"
                  disabled={disabled}
                  onClick={() => {
                    void haptics.impactLight();
                    const targetId = activeFigure.id;
                    setActiveFigureId(null);
                    onDeleteFigure(targetId);
                  }}
                  aria-label={`移除插图 ${activeFigure.id}`}
                  className="inline-flex h-10 items-center justify-center rounded-full bg-[var(--lg-red-soft)] px-3.5 text-[12px] font-semibold text-[var(--lg-red)] active:scale-95 disabled:opacity-40"
                >
                  <Trash2 className="h-4 w-4" />
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      <MaskEraserModal
        open={Boolean(eraserTarget)}
        title={eraserTarget?.title ?? '擦笔迹'}
        baseBlob={eraserTarget?.baseBlob ?? null}
        initialBlob={eraserTarget?.initialBlob ?? null}
        onClose={() => setEraserTarget(null)}
        onApply={handleApplyEraserResult}
      />
    </>
  );
}
