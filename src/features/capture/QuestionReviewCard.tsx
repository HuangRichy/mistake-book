import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  ArrowUpToLine,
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
import { FriendlyErrorBanner } from '../../components/FriendlyErrorBanner';
import { LiquidSegmented } from '../../components/LiquidSegmented';
import { ModalShell } from '../../components/ModalShell';
import { getSubjectLabel, useI18n, type TranslationKey } from '../../i18n';
import type { CleanMode } from '../../types/schema';
import { useBackHandler } from '../../utils/androidBack';
import { useBodyScrollLock } from '../../utils/bodyScrollLock';
import { formatFigureDisplayLabel } from '../../utils/figureLabel';
import { redactSensitiveErrorText } from '../../utils/friendlyError';
import { haptics } from '../../utils/haptics';
import { cropAndCleanBBox } from '../../utils/imageProcessor';
import { isCompactFigureBBox } from '../../utils/inkAwareCrop';
import {
  buildFigureExclusionBoxes,
  buildNativeOcrTextExclusionBoxes,
  findSubQuestionBottomHardStopNormY,
  type NativeOcrLine,
  type OnnxLayoutBlock,
} from '../../services/layout';
import {
  observeCardOverflowingKatex,
  renderMistakeHtml,
  type FigureRenderMeta,
} from '../../utils/markdown';
import { useSmilesSvgMap } from '../../utils/smilesRenderer';
import { useHideNativeTabBar } from '../../utils/nativeTabBar';
import { useIsAndroidM3 } from '../../utils/platform';
import { MaskEraserModal } from './MaskEraserModal';
import {
  CLEAN_MODE_OPTIONS,
  COMMON_SUBJECTS,
  type DraftQuestion,
} from './types';

const CLEAN_MODE_LABEL_KEYS: Record<CleanMode, TranslationKey> = {
  remove_red_blue: 'editSheet.cleanMode.removeRedBlue',
  bw_enhance: 'editSheet.cleanMode.bwEnhance',
  original: 'editSheet.cleanMode.original',
};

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
  onnxLayoutBlocks?: OnnxLayoutBlock[];
  nativeOcrLines?: NativeOcrLine[];
  isSelected: boolean;
  disabled?: boolean;
  canMergeIntoPrev?: boolean;
  mergePrevIsCrossPage?: boolean;
  mergePrevPageNumber?: number;
  showCrossPageContinuationHint?: boolean;
  onSelect: () => void;
  onToggleSelected: () => void;
  onChange: (updater: (prev: DraftQuestion) => DraftQuestion) => void;
  onDelete: () => void;
  onDeleteFigure: (figureId: string) => void;
  onReRecognize: () => void;
  onMergeIntoPrev?: () => void;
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
  onnxLayoutBlocks,
  nativeOcrLines,
  isSelected,
  disabled = false,
  canMergeIntoPrev = false,
  mergePrevIsCrossPage = false,
  mergePrevPageNumber,
  showCrossPageContinuationHint = false,
  onSelect,
  onToggleSelected,
  onChange,
  onDelete,
  onDeleteFigure,
  onReRecognize,
  onMergeIntoPrev,
}: QuestionReviewCardProps) {
  const { t, locale } = useI18n();
  const isAndroidM3 = useIsAndroidM3();
  const [figureUrlMap, setFigureUrlMap] = useState<Record<string, string>>(
    () => Object.create(null) as Record<string, string>,
  );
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
  useBodyScrollLock(Boolean(activeFigure));
  useBackHandler(Boolean(activeFigure) && !eraserTarget, () => {
    void haptics.impactLight();
    setActiveFigureId(null);
    return true;
  });

  // 记录当前已分配的 Object URL，用于精确释放内存
  const figureUrlsRef = useRef<string[]>([]);
  const questionCropUrlRef = useRef<string>('');
  // 缓存自动裁剪净化后的基准 Blob，便于打开「擦笔迹」画板和「重置原图」
  const baseFigureBlobsRef = useRef<Record<string, { sig: string; blob: Blob }>>(
    Object.create(null) as Record<string, { sig: string; blob: Blob }>,
  );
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
  const onnxLayoutBlocksRef = useRef(onnxLayoutBlocks);
  onnxLayoutBlocksRef.current = onnxLayoutBlocks;
  const nativeOcrLinesRef = useRef(nativeOcrLines);
  nativeOcrLinesRef.current = nativeOcrLines;

  const layoutKey = useMemo(
    () =>
      `${onnxLayoutBlocks?.length ? `onnx:${onnxLayoutBlocks.length}` : 'none'}:${
        nativeOcrLines?.length ? `ocr:${nativeOcrLines.length}` : 'noocr'
      }`,
    [onnxLayoutBlocks, nativeOcrLines],
  );

  // 生成用于触发防抖裁剪的稳定指纹（使用 Blob 引用身份，编辑文字不触发重算）
  const figuresSignature = useMemo(
    () =>
      question.figures
        .map(
          (f) =>
            `${f.id}:${f.bbox.join(',')}:${f.cleanMode}:${getBlobIdentity(f.customBlob)}:${getBlobIdentity(f.sourceImageBlob)}:${f.sourceClampBBox?.join(',') ?? ''}:${f.sourceOnnxLayoutBlocks?.length ?? 0}:${f.sourceNativeOcrLines?.length ?? 0}`,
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

  const questionBBoxKey = useMemo(
    () => question.questionBBox.join(','),
    [question.questionBBox],
  );

  // 实时防抖裁剪与净化本题所有插图（若已有手擦 customBlob 则优先使用；跨页合并插图自动从原源页裁剪）
  useEffect(() => {
    const currentFigures = figuresRef.current;
    if (currentFigures.length === 0) {
      figureUrlsRef.current.forEach(deferRevokeUrl);
      figureUrlsRef.current = [];
      baseFigureBlobsRef.current = Object.create(null) as Record<string, { sig: string; blob: Blob }>;
      setFigureUrlMap((prev) =>
        Object.keys(prev).length === 0 ? prev : (Object.create(null) as Record<string, string>),
      );
      setFigureLoading(false);
      return;
    }

    let cancelled = false;
    setFigureLoading(true);
    setCropError(null);

    const timer = window.setTimeout(() => {
      void (async () => {
        const nextMap = Object.create(null) as Record<string, string>;
        const createdUrls: string[] = [];

        try {
          for (const fig of figuresRef.current) {
            const figSourceBlob = fig.sourceImageBlob ?? sourceBlob;
            const figClampBBox = fig.sourceClampBBox ?? questionBBoxRef.current;
            const figOnnxBlocks = fig.sourceImageBlob
              ? fig.sourceOnnxLayoutBlocks
              : onnxLayoutBlocksRef.current;
            const figOcrLines = fig.sourceImageBlob
              ? fig.sourceNativeOcrLines
              : nativeOcrLinesRef.current;
            const figLayoutKey = `${figOnnxBlocks?.length ? `onnx:${figOnnxBlocks.length}` : 'none'}:${figOcrLines?.length ? `ocr:${figOcrLines.length}` : 'noocr'}`;
            const sig = `${fig.bbox.join(',')}:${fig.cleanMode}:${getBlobIdentity(figSourceBlob)}:${figClampBBox.join(',')}:${figLayoutKey}`;
            let blob: Blob;
            if (fig.customBlob) {
              blob = fig.customBlob;
            } else {
              const cached = Object.prototype.hasOwnProperty.call(baseFigureBlobsRef.current, fig.id)
                ? baseFigureBlobsRef.current[fig.id]
                : undefined;
              if (cached && cached.sig === sig) {
                blob = cached.blob;
              } else {
                const onnxExclusions = buildFigureExclusionBoxes(
                  fig.bbox,
                  figClampBBox,
                  figOnnxBlocks,
                );
                const ocrExclusions = buildNativeOcrTextExclusionBoxes(
                  fig.bbox,
                  figClampBBox,
                  figOcrLines,
                );
                const bottomHardStopNormY = findSubQuestionBottomHardStopNormY(
                  fig.bbox,
                  figClampBBox,
                  figOcrLines,
                );
                const exclusionBBoxes = [...onnxExclusions, ...ocrExclusions];
                const onnxFigureBBoxes = figOnnxBlocks
                  ?.filter((b) => b.category === 'figure')
                  .map((b) => b.bbox);
                blob = await cropAndCleanBBox(figSourceBlob, fig.bbox, fig.cleanMode, {
                  inkAwarePadding: true,
                  clampBoundsBBox: figClampBBox,
                  exclusionBBoxes,
                  ...(onnxFigureBBoxes && onnxFigureBBoxes.length > 0
                    ? { onnxFigureBBoxes }
                    : {}),
                  ...(bottomHardStopNormY !== undefined ? { bottomHardStopNormY } : {}),
                });
                if (fig.id !== '__proto__' && fig.id !== 'constructor' && fig.id !== 'prototype') {
                  baseFigureBlobsRef.current[fig.id] = { sig, blob };
                }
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
            setCropError(err instanceof Error ? err.message : t('reviewCard.errCropFigure'));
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
  }, [sourceBlob, figuresSignature, questionBBoxKey, layoutKey, t]);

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
            setCropError(err instanceof Error ? err.message : t('reviewCard.errCropQuestion'));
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
  }, [sourceBlob, question.renderMode, questionBBoxSignature, t]);

  // 切换源图时清空基准 Blob 缓存
  useEffect(() => {
    baseFigureBlobsRef.current = Object.create(null) as Record<string, { sig: string; blob: Blob }>;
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

  const smilesSvgMap = useSmilesSvgMap(question.figures);
  const anyVectorMode = useMemo(
    () =>
      question.figures.some(
        (fig) => Boolean(fig.smiles?.trim()) && fig.renderMode === 'vector',
      ),
    [question.figures],
  );

  const figureLabelMap = useMemo(() => {
    const map = Object.create(null) as Record<string, string>;
    const total = question.figures.length;
    question.figures.forEach((fig, idx) => {
      map[fig.id] = formatFigureDisplayLabel(idx, total, t);
    });
    return map;
  }, [question.figures, t]);

  const figureMetaMap = useMemo(() => {
    const map = Object.create(null) as Record<string, FigureRenderMeta>;
    for (const fig of question.figures) {
      const compact = isCompactFigureBBox(fig.bbox);
      const vectorSvg =
        fig.smiles &&
        fig.renderMode === 'vector' &&
        Object.prototype.hasOwnProperty.call(smilesSvgMap, fig.id)
          ? smilesSvgMap[fig.id]
          : undefined;
      map[fig.id] = {
        label: Object.prototype.hasOwnProperty.call(figureLabelMap, fig.id)
          ? figureLabelMap[fig.id]
          : t('figure.labelSingle'),
        ...(compact ? { compact: true } : {}),
        ...(vectorSvg ? { vectorSvg } : {}),
      };
    }
    return map;
  }, [question.figures, smilesSvgMap, figureLabelMap, t]);

  // 使用仓库统一的 renderMistakeHtml 渲染题干（核对卡启用内联插图微栏槽位）
  const renderedHtml = useMemo(() => {
    if (question.renderMode !== 'hybrid') return '';
    return renderMistakeHtml(question.markdownContent, figureUrlMap, figureMetaMap, {
      figureActionSlots: true,
    });
  }, [question.renderMode, question.markdownContent, figureUrlMap, figureMetaMap, locale]);

  const readingRef = useRef<HTMLDivElement | null>(null);
  const [inlineSlotEls, setInlineSlotEls] = useState<Record<string, HTMLElement>>(() => Object.create(null) as Record<string, HTMLElement>);

  useEffect(() => {
    if (question.renderMode !== 'hybrid' || !renderedHtml) {
      setInlineSlotEls(Object.create(null) as Record<string, HTMLElement>);
      return;
    }
    const root = readingRef.current;
    if (root) {
      const next = Object.create(null) as Record<string, HTMLElement>;
      root.querySelectorAll<HTMLElement>('.mistake-fig-microbar-slot[data-fig-slot]').forEach((el) => {
        const fid = el.getAttribute('data-fig-slot');
        if (fid && fid !== '__proto__' && fid !== 'constructor' && fid !== 'prototype') {
          next[fid] = el;
        }
      });
      setInlineSlotEls(next);
    } else {
      setInlineSlotEls(Object.create(null) as Record<string, HTMLElement>);
    }
    return observeCardOverflowingKatex(root);
  }, [question.renderMode, renderedHtml]);

  const nonInlineFigures = useMemo(() => {
    if (question.renderMode !== 'hybrid') return [];
    if (!question.markdownContent.trim()) return question.figures;
    return question.figures.filter((fig) => !question.markdownContent.includes(`{{${fig.id}}}`));
  }, [question.renderMode, question.markdownContent, question.figures]);

  const handleSetFigureCleanMode = (figureId: string, cleanMode: CleanMode) => {
    onChange((prev) => ({
      ...prev,
      figures: prev.figures.map((fig) =>
        fig.id === figureId ? { ...fig, cleanMode, customBlob: undefined } : fig,
      ),
    }));
  };

  const handleSetFigureRenderMode = (figureId: string, renderMode: 'image' | 'vector') => {
    void haptics.selection();
    onChange((prev) => ({
      ...prev,
      figures: prev.figures.map((fig) =>
        fig.id === figureId ? { ...fig, renderMode } : fig,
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
        title: t('reviewCard.eraserCropTitle', { index: index + 1 }),
        baseBlob,
        initialBlob: question.customCropBlob ?? baseBlob,
      });
    } catch (err) {
      void haptics.notifyWarning();
      setCropError(err instanceof Error ? err.message : t('reviewCard.errOpenCropEraser'));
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
      const figSourceBlob = fig.sourceImageBlob ?? sourceBlob;
      const figClampBBox = fig.sourceClampBBox ?? question.questionBBox;
      const figOnnxBlocks = fig.sourceImageBlob
        ? fig.sourceOnnxLayoutBlocks
        : onnxLayoutBlocksRef.current;
      const figOcrLines = fig.sourceImageBlob
        ? fig.sourceNativeOcrLines
        : nativeOcrLinesRef.current;
      const figLayoutKey = `${figOnnxBlocks?.length ? `onnx:${figOnnxBlocks.length}` : 'none'}:${figOcrLines?.length ? `ocr:${figOcrLines.length}` : 'noocr'}`;
      const sig = `${fig.bbox.join(',')}:${fig.cleanMode}:${getBlobIdentity(figSourceBlob)}:${figClampBBox.join(',')}:${figLayoutKey}`;
      let baseBlob =
        baseFigureBlobsRef.current[figureId]?.sig === sig
          ? baseFigureBlobsRef.current[figureId].blob
          : null;
      if (!baseBlob) {
        const onnxExclusions = buildFigureExclusionBoxes(
          fig.bbox,
          figClampBBox,
          figOnnxBlocks,
        );
        const ocrExclusions = buildNativeOcrTextExclusionBoxes(
          fig.bbox,
          figClampBBox,
          figOcrLines,
        );
        const bottomHardStopNormY = findSubQuestionBottomHardStopNormY(
          fig.bbox,
          figClampBBox,
          figOcrLines,
        );
        const exclusionBBoxes = [...onnxExclusions, ...ocrExclusions];
        const onnxFigureBBoxes = figOnnxBlocks
          ?.filter((b) => b.category === 'figure')
          .map((b) => b.bbox);
        baseBlob = await cropAndCleanBBox(figSourceBlob, fig.bbox, fig.cleanMode, {
          inkAwarePadding: true,
          clampBoundsBBox: figClampBBox,
          exclusionBBoxes,
          ...(onnxFigureBBoxes && onnxFigureBBoxes.length > 0 ? { onnxFigureBBoxes } : {}),
          ...(bottomHardStopNormY !== undefined ? { bottomHardStopNormY } : {}),
        });
        baseFigureBlobsRef.current[figureId] = { sig, blob: baseBlob };
      }
      setActiveFigureId(null);
      setEraserTarget({
        kind: 'figure',
        figureId,
        title: t('reviewCard.eraserFigureTitle', {
          figId: figureLabelMap[figureId] ?? t('figure.labelSingle'),
        }),
        baseBlob,
        initialBlob: fig.customBlob ?? baseBlob,
      });
    } catch (err) {
      void haptics.notifyWarning();
      setCropError(err instanceof Error ? err.message : t('reviewCard.errOpenFigureEraser'));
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
      tags: prev.tags.filter((item) => item !== target),
    }));
  };

  return (
    <>
      <article
        onClick={onSelect}
        data-selected-card={isSelected ? 'true' : 'false'}
        className={`${
          isAndroidM3 && isSelected ? 'm3-card-elevated' : 'lg-card'
        } review-card-shell min-w-0 w-full overflow-hidden transition-all duration-200 ${
          question.selected ? '' : 'opacity-[0.76]'
        }`}
      >
        {/* 精简单行卡片顶栏：[✓] 题 1 · 化学 ★   [图文/裁剪] [🗑] */}
        <div className="flex items-center justify-between gap-2 border-b border-[var(--lg-separator)] px-4 py-2.5">
          <div className="flex min-w-0 items-center gap-2">
            <button
              type="button"
              disabled={disabled}
              role="checkbox"
              aria-checked={question.selected}
              data-checked={question.selected}
              aria-label={
                question.selected
                  ? t('bbox.uncheckQuestionAria', { index: index + 1 })
                  : t('bbox.checkQuestionAria', { index: index + 1 })
              }
              onClick={(e) => {
                e.stopPropagation();
                if (disabled) return;
                onToggleSelected();
              }}
              className="lg-check disabled:opacity-40"
            >
              <Check className="h-3.5 w-3.5" strokeWidth={2.75} />
            </button>

            <span className="min-w-0 truncate text-[14.5px] font-semibold tabular-nums text-[var(--lg-text)]">
              {t('bbox.questionShort', { index: index + 1 })}
              {question.subject ? (
                <span className="font-normal text-[var(--lg-text-secondary)]">
                  {' · '}
                  {getSubjectLabel(question.subject, locale)}
                </span>
              ) : null}
            </span>

            {question.isMarked && !question.isManual && (
              <Star
                className="h-3.5 w-3.5 shrink-0 fill-amber-500 text-amber-500"
                aria-label={t('reviewCard.markedAria')}
              />
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            <div className={isAndroidM3 ? 'w-[128px]' : 'w-[116px]'} onClick={(e) => e.stopPropagation()}>
              <LiquidSegmented<'hybrid' | 'crop_only'>
                ariaLabel={t('reviewCard.renderModeAria', { index: index + 1 })}
                size="xs"
                value={question.renderMode}
                onChange={(mode) => {
                  if (disabled) return;
                  onChange((prev) => ({ ...prev, renderMode: mode }));
                }}
                options={[
                  {
                    value: 'hybrid',
                    label: t('reviewCard.modeHybridShort'),
                    icon: <FileText className="h-3 w-3" />,
                    disabled,
                  },
                  {
                    value: 'crop_only',
                    label: t('reviewCard.modeCropShort'),
                    icon: <Crop className="h-3 w-3" />,
                    disabled,
                  },
                ]}
              />
            </div>

            <button
              type="button"
              disabled={disabled}
              aria-label={t('reviewCard.deleteQuestionAria', { index: index + 1 })}
              onClick={(e) => {
                e.stopPropagation();
                if (disabled) return;
                void haptics.impactLight();
                onDelete();
              }}
              className={
                isAndroidM3
                  ? 'm3-icon-btn -mr-2'
                  : 'lg-icon-btn h-8 w-8 bg-transparent text-[var(--lg-text-tertiary)] active:bg-[var(--lg-red-soft)] active:text-[var(--lg-red)]'
              }
            >
              <Trash2 className={isAndroidM3 ? 'h-5 w-5' : 'h-4 w-4'} />
            </button>
          </div>
        </div>

        {/* 单层卡片主体：阅读级排版与清透分隔，零卡片套卡片 */}
        <div className="min-w-0 px-4 py-3.5">
          {showCrossPageContinuationHint && canMergeIntoPrev && onMergeIntoPrev && (
            <button
              type="button"
              disabled={disabled || question.recognizing}
              onClick={(e) => {
                e.stopPropagation();
                onMergeIntoPrev();
              }}
              className="mb-3 flex w-full items-center justify-between gap-2 rounded-[10px] border border-[var(--lg-accent)]/25 bg-[var(--lg-accent-soft)] px-3 py-2 text-left text-[12px] font-medium text-[var(--lg-accent)] transition active:scale-[0.99] disabled:opacity-45"
            >
              <span className="flex min-w-0 items-center gap-1.5">
                <ArrowUpToLine className="h-3.5 w-3.5 shrink-0" />
                <span className="truncate">
                  {t('reviewCard.crossPageContinuationHint')}
                </span>
              </span>
              <span className="shrink-0 font-semibold">
                {t('reviewCard.crossPageMergeAction')}
              </span>
            </button>
          )}
          {question.renderMode === 'crop_only' ? (
            <div className="space-y-3">
              <div className="relative min-h-[4.5rem] overflow-hidden rounded-[12px] bg-white p-2">
                {questionCropUrl ? (
                  <img
                    src={questionCropUrl}
                    alt={t('reviewCard.cropAlt', { index: index + 1 })}
                    className="mx-auto max-h-72 w-auto rounded-[6px] object-contain"
                  />
                ) : (
                  <div className="flex h-20 items-center justify-center text-[13px] text-slate-500">
                    {t('reviewCard.cropLoading')}
                  </div>
                )}
                {questionCropLoading && (
                  <div className="absolute right-2 top-2 inline-flex items-center gap-1 rounded-full bg-black/70 px-2.5 py-0.5 text-[11px] font-medium text-white">
                    <Loader2 className="h-3 w-3 animate-spin" />
                    {t('reviewCard.processingBadge')}
                  </div>
                )}
              </div>

              {/* 简洁净化 / 擦笔迹 / AI 转文字操作行 */}
              <div
                className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--lg-separator)] pt-3"
                onClick={(e) => e.stopPropagation()}
              >
                <div className={isAndroidM3 ? 'w-[184px]' : 'w-[168px]'}>
                  <LiquidSegmented<CleanMode>
                    ariaLabel={t('reviewCard.cleanModeAria')}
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
                      label: t(CLEAN_MODE_LABEL_KEYS[opt.value]),
                      disabled,
                    }))}
                  />
                </div>

                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={disabled || preparingEraserKey !== null}
                    onClick={() => void handleOpenCropEraser()}
                    className={
                      isAndroidM3
                        ? 'm3-assist-chip'
                        : 'lg-pill-btn h-8 px-3 text-[12px] font-medium'
                    }
                  >
                    {preparingEraserKey === 'crop' ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Eraser className="h-3.5 w-3.5 text-[var(--lg-accent)]" />
                    )}
                    <span>
                      {question.customCropBlob
                        ? t('reviewCard.erasedShort')
                        : t('reviewCard.eraseHandwriting')}
                    </span>
                  </button>

                  <button
                    type="button"
                    disabled={disabled || Boolean(question.recognizing)}
                    onClick={() => {
                      void haptics.impactMedium();
                      onReRecognize();
                    }}
                    className={
                      isAndroidM3
                        ? 'm3-btn-tonal px-4'
                        : 'inline-flex h-8 items-center gap-1 rounded-full bg-[var(--lg-accent-soft)] px-3 text-[12px] font-semibold text-[var(--lg-accent)] transition-transform active:scale-95 disabled:opacity-45'
                    }
                  >
                    {question.recognizing ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Sparkles className="h-3.5 w-3.5" />
                    )}
                    <span>
                      {question.recognizing
                        ? t('reviewCard.recognizingBtn')
                        : t('reviewCard.toTextBtn')}
                    </span>
                  </button>
                </div>
              </div>
            </div>
          ) : (
            <div className="min-w-0 w-full">
              {/* 题干正文预览（阅读级公式与行高排版，超宽公式由自身独立缩放/滚动，绝不裁切普通正文左侧） */}
              <div className="relative min-w-0 w-full">
                {question.markdownContent.trim() ? (
                  <div
                    ref={readingRef}
                    data-size="compact"
                    className="lg-reading min-w-0 w-full overflow-x-hidden [&_figure[data-fig-id]]:cursor-pointer"
                    onClick={(e) => {
                      const target = e.target as HTMLElement | null;
                      const figEl = target?.closest?.('.mistake-fig[data-fig-id]');
                      const figId = figEl?.getAttribute('data-fig-id');
                      if (figId && question.figures.some((f) => f.id === figId)) {
                        e.stopPropagation();
                        void haptics.selection();
                        setActiveFigureId(figId);
                      }
                    }}
                    dangerouslySetInnerHTML={{ __html: renderedHtml }}
                  />
                ) : question.recognizing ? (
                  <div className="flex items-center justify-center gap-2 py-5 text-[13px] text-[var(--lg-text-secondary)]">
                    <Loader2 className="h-4 w-4 animate-spin text-[var(--lg-accent)]" />
                    <span>{t('reviewCard.recognizingStem')}</span>
                  </div>
                ) : (
                  <div className="flex items-center justify-between gap-3 py-2">
                    <span className="text-[13px] text-[var(--lg-text-secondary)]">
                      {!question.selected && question.ocrStatus === 'idle'
                        ? t('reviewCard.idleUncheckedHint')
                        : t('reviewCard.emptyStem')}
                    </span>
                    <button
                      type="button"
                      disabled={disabled || Boolean(question.recognizing)}
                      onClick={(e) => {
                        e.stopPropagation();
                        void haptics.impactMedium();
                        onReRecognize();
                      }}
                      className={
                        isAndroidM3
                          ? 'm3-btn-tonal shrink-0 px-4'
                          : 'inline-flex h-8 shrink-0 items-center gap-1 rounded-full bg-[var(--lg-accent-soft)] px-3 text-[12px] font-semibold text-[var(--lg-accent)] transition-transform active:scale-95 disabled:opacity-45'
                      }
                    >
                      <Sparkles className="h-3.5 w-3.5" />
                      {t('reviewCard.aiRecognize')}
                    </button>
                  </div>
                )}

                {figureLoading && (
                  <div className="mt-2 inline-flex items-center gap-1.5 text-[12px] text-[var(--lg-text-secondary)]">
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--lg-accent)]" />
                    {t('reviewCard.processingFigures')}
                  </div>
                )}
              </div>

              {/* 内联插图边缘微栏（通过 Portal 直接嵌入正文每张插图下方，消除冗余 100px 缩略图嵌套条） */}
              {question.figures.map((fig) => {
                const slotEl = Object.prototype.hasOwnProperty.call(inlineSlotEls, fig.id)
                  ? inlineSlotEls[fig.id]
                  : undefined;
                if (!(slotEl instanceof HTMLElement)) return null;
                const displayLabel = Object.prototype.hasOwnProperty.call(figureLabelMap, fig.id)
                  ? figureLabelMap[fig.id]
                  : t('figure.labelSingle');
                const isVector = Boolean(fig.smiles) && fig.renderMode === 'vector';
                const isMulti = question.figures.length > 1;
                return createPortal(
                  <div
                    role="toolbar"
                    aria-label={t('reviewCard.figActionsAria', { label: displayLabel })}
                    onClick={(e) => e.stopPropagation()}
                    className="inline-flex flex-wrap items-center justify-center gap-1 rounded-full border border-[var(--lg-separator)] bg-[var(--lg-surface-secondary)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--lg-text-secondary)]"
                  >
                    {isMulti && (
                      <span className="px-1 text-[10.5px] text-[var(--lg-text-tertiary)] tabular-nums">
                        {displayLabel}
                      </span>
                    )}
                    <button
                      type="button"
                      disabled={disabled || preparingEraserKey !== null}
                      onClick={() => void handleOpenFigureEraser(fig.id)}
                      className="inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-[var(--lg-text-secondary)] transition active:bg-[var(--lg-surface)] active:text-[var(--lg-text)] disabled:opacity-45"
                    >
                      <Eraser className="h-3 w-3" />
                      <span>{t('reviewCard.eraseShort')}</span>
                    </button>
                    {fig.smiles && (
                      <span className="inline-flex items-center rounded-full bg-[var(--lg-surface)] p-px text-[10px] leading-none">
                        <button
                          type="button"
                          disabled={disabled}
                          onClick={() => handleSetFigureRenderMode(fig.id, 'image')}
                          className={`rounded-full px-1.5 py-0.5 transition ${
                            !isVector
                              ? 'bg-[var(--lg-surface-secondary)] text-[var(--lg-text)]'
                              : 'text-[var(--lg-text-tertiary)]'
                          }`}
                        >
                          {t('reviewCard.figViewOriginal')}
                        </button>
                        <button
                          type="button"
                          disabled={disabled}
                          onClick={() => handleSetFigureRenderMode(fig.id, 'vector')}
                          className={`rounded-full px-1.5 py-0.5 transition ${
                            isVector
                              ? 'bg-[var(--lg-accent-soft)] text-[var(--lg-accent)]'
                              : 'text-[var(--lg-text-tertiary)]'
                          }`}
                        >
                          {t('reviewCard.figViewVector')}
                        </button>
                      </span>
                    )}
                    <button
                      type="button"
                      disabled={disabled}
                      aria-label={t('reviewCard.deleteFigureAria', { figId: displayLabel })}
                      onClick={() => {
                        void haptics.impactLight();
                        onDeleteFigure(fig.id);
                      }}
                      className="inline-flex h-5 w-5 items-center justify-center rounded-full text-[var(--lg-text-tertiary)] transition active:bg-[var(--lg-red-soft)] active:text-[var(--lg-red)] disabled:opacity-40"
                    >
                      <X className="h-3 w-3" strokeWidth={2.2} />
                    </button>
                  </div>,
                  slotEl,
                  fig.id,
                );
              })}

              {/* 仅当存在未内联到正文中的插图时，才以单行紧凑条兜底展示 */}
              {nonInlineFigures.length > 0 && (
                <div
                  className="mt-3 flex flex-wrap items-center gap-2 border-t border-[var(--lg-separator)] pt-2.5"
                  onClick={(e) => e.stopPropagation()}
                >
                  {nonInlineFigures.map((fig) => {
                    const displayLabel = figureLabelMap[fig.id] ?? t('figure.labelSingle');
                    const previewUrl = figureUrlMap[fig.id];
                    return (
                      <div
                        key={fig.id}
                        className="inline-flex items-center gap-1.5 rounded-full border border-[var(--lg-separator)] bg-[var(--lg-surface-secondary)] py-0.5 pl-1 pr-1.5 text-[11.5px]"
                      >
                        <button
                          type="button"
                          disabled={disabled}
                          onClick={() => {
                            void haptics.impactLight();
                            setActiveFigureId(fig.id);
                          }}
                          className="inline-flex items-center gap-1.5 text-[var(--lg-text)] active:opacity-70"
                        >
                          <span className="flex h-6 w-6 items-center justify-center overflow-hidden rounded-full bg-white">
                            {previewUrl ? (
                              <img src={previewUrl} alt={displayLabel} className="h-full w-full object-contain" />
                            ) : (
                              <Loader2 className="h-3 w-3 animate-spin text-slate-400" />
                            )}
                          </span>
                          <span className="font-medium">{displayLabel}</span>
                        </button>
                        <button
                          type="button"
                          disabled={disabled}
                          aria-label={t('reviewCard.deleteFigureAria', { figId: displayLabel })}
                          onClick={() => {
                            void haptics.impactLight();
                            onDeleteFigure(fig.id);
                          }}
                          className="inline-flex h-4 w-4 items-center justify-center rounded-full text-[var(--lg-text-tertiary)] active:text-[var(--lg-red)]"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}

              {anyVectorMode && (
                <p className="mt-2 text-[11px] text-[var(--lg-text-tertiary)]">
                  {t('reviewCard.smilesVectorDisclaimer')}
                </p>
              )}
            </div>
          )}

          {/* 错误提示（友好错误文案 + 可折叠脱敏诊断详情） */}
          {cropError && (
            <FriendlyErrorBanner
              error={cropError}
              context="ocr"
              compact
              className="mt-3"
              onDismiss={() => setCropError(null)}
            />
          )}

          {question.recognizeError && (
            <div className="mt-3 space-y-2">
              <FriendlyErrorBanner
                error={question.recognizeError}
                context="ocr"
                compact
              />
              {question.recognizeRawOutput && (
                <details className="w-full overflow-hidden rounded-[10px] border border-[var(--lg-separator)] bg-[var(--lg-surface)]">
                  <summary className="cursor-pointer px-3 py-2 text-[12px] font-medium text-[var(--lg-text-secondary)]">
                    {t('capture.status.viewRawOutput')}
                  </summary>
                  <pre className="no-scrollbar max-h-40 overflow-auto whitespace-pre-wrap break-all border-t border-[var(--lg-separator)] bg-[var(--lg-surface-secondary)] p-2.5 font-mono text-[11px] leading-relaxed text-[var(--lg-text)]">
                    {redactSensitiveErrorText(question.recognizeRawOutput)}
                  </pre>
                </details>
              )}
            </div>
          )}

          {/* 底部轻量化单行无框文字操作（0.5px 顶发丝分隔） */}
          <div className="mt-3 border-t border-[var(--lg-separator)] pt-2">
            <div className="flex items-center justify-between gap-2">
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  void haptics.selection();
                  setEditorExpanded((prev) => !prev);
                }}
                className={`inline-flex min-w-0 items-center gap-1 text-[13px] font-medium text-[var(--lg-text-secondary)] active:text-[var(--lg-text)] ${
                  isAndroidM3 ? 'min-h-[44px]' : 'min-h-[30px]'
                }`}
              >
                <span>{t('reviewCard.expandEditor')}</span>
                {editorExpanded ? (
                  <ChevronUp className="h-3.5 w-3.5 text-[var(--lg-text-tertiary)]" />
                ) : (
                  <ChevronDown className="h-3.5 w-3.5 text-[var(--lg-text-tertiary)]" />
                )}
              </button>

              {canMergeIntoPrev && onMergeIntoPrev && (
                <button
                  type="button"
                  disabled={disabled || question.recognizing}
                  onClick={(e) => {
                    e.stopPropagation();
                    onMergeIntoPrev();
                  }}
                  className="inline-flex min-h-[30px] shrink-0 items-center gap-1 text-[12.5px] font-medium text-[var(--lg-accent)] transition active:opacity-65 disabled:opacity-40"
                >
                  <ArrowUpToLine className="h-3.5 w-3.5" />
                  <span>
                    {mergePrevIsCrossPage && mergePrevPageNumber
                      ? t('reviewCard.mergeIntoPrevPage', { page: mergePrevPageNumber })
                      : t('reviewCard.mergeIntoPrev')}
                  </span>
                </button>
              )}
            </div>

            {editorExpanded && (
              <div
                onClick={(e) => e.stopPropagation()}
                className="mt-3 space-y-4"
              >
                {/* 学科选择 */}
                <div className="space-y-2">
                  <label className="lg-section-label block">{t('editSheet.subject')}</label>
                  <div className="flex flex-wrap gap-2">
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
                          className={
                            isAndroidM3
                              ? 'm3-filter-chip'
                              : 'lg-chip px-3 py-1.5 text-[12px] font-medium disabled:opacity-45'
                          }
                        >
                          {isAndroidM3 && active && (
                            <Check className="h-3.5 w-3.5 shrink-0" strokeWidth={2.5} />
                          )}
                          <span>{getSubjectLabel(subj, locale)}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* 标签 */}
                <div className="space-y-2">
                  <label className="lg-section-label block">{t('reviewCard.tagsLabel')}</label>
                  {question.tags.length > 0 && (
                    <div className="flex flex-wrap gap-1.5">
                      {Array.from(new Set(question.tags)).map((tag) => (
                        <span
                          key={tag}
                          className="inline-flex items-center gap-1 rounded-full bg-[var(--lg-surface-secondary)] px-2.5 py-1 text-[12px] font-medium text-[var(--lg-text-secondary)]"
                        >
                          #{tag}
                          <button
                            type="button"
                            disabled={disabled}
                            aria-label={t('editSheet.removeTagAria', { tag })}
                            onClick={() => handleRemoveTag(tag)}
                            className="rounded-full p-0.5 active:opacity-65 disabled:opacity-40"
                          >
                            <X className="h-3 w-3" />
                          </button>
                        </span>
                      ))}
                    </div>
                  )}
                  <div className="flex gap-2">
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
                      placeholder={t('reviewCard.tagPlaceholder')}
                      className="lg-input h-9 min-w-0 flex-1 px-3 text-[13px] disabled:opacity-55"
                    />
                    <button
                      type="button"
                      disabled={disabled}
                      onClick={handleAddTag}
                      className={
                        isAndroidM3
                          ? 'm3-btn-tonal shrink-0 px-4'
                          : 'lg-pill-btn h-9 shrink-0 px-3.5 text-[13px] font-medium'
                      }
                    >
                      <Plus className="h-3.5 w-3.5" />
                      {t('common.add')}
                    </button>
                  </div>
                </div>

                {/* 题干 Markdown / LaTeX 编辑框 */}
                {question.renderMode === 'hybrid' && (
                  <div className="space-y-2">
                    <div className="flex items-center justify-between">
                      <label
                        htmlFor={`md-editor-${question.tempId}`}
                        className="lg-section-label"
                      >
                        {t('reviewCard.stemTextLabel')}
                      </label>
                      <button
                        type="button"
                        disabled={disabled || Boolean(question.recognizing)}
                        onClick={() => {
                          void haptics.impactMedium();
                          onReRecognize();
                        }}
                        className={
                          isAndroidM3
                            ? 'm3-btn-text'
                            : 'inline-flex items-center gap-1 text-[12px] font-semibold text-[var(--lg-accent)] active:opacity-65 disabled:opacity-45'
                        }
                      >
                        <Sparkles className="h-3.5 w-3.5" />
                        {t('reviewCard.reRecognize')}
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
                      placeholder={t('reviewCard.stemPlaceholder')}
                      className="lg-input p-3 font-mono text-[13px] leading-relaxed disabled:opacity-55"
                    />
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      </article>

      {/* 插图操作 Sheet（点击缩略图弹出：净化模式 / 擦笔迹 / 插入题干 / 移除） */}
      <ModalShell
        open={Boolean(activeFigure)}
        onClose={() => {
          void haptics.impactLight();
          setActiveFigureId(null);
        }}
        role="dialog"
        ariaLabel={
          activeFigure
            ? t('reviewCard.editFigureAria', {
                figId: figureLabelMap[activeFigure.id] ?? t('figure.labelSingle'),
              })
            : undefined
        }
        usePortal
        backdropClassName={`no-print lg-animate-backdrop fixed inset-0 z-50 flex items-end justify-center ${
          isAndroidM3
            ? 'm3-sheet-backdrop'
            : 'bg-black/45 p-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] backdrop-blur-[3px]'
        }`}
        className={`lg-sheet lg-animate-sheet w-full overflow-hidden ${
          isAndroidM3 ? 'm3-sheet-container' : 'max-w-md'
        }`}
      >
        {activeFigure && (
          <>
            <div className="border-b border-[var(--lg-separator)] px-4 pb-3 pt-2.5">
              <span className="lg-sheet-grabber mb-2.5" aria-hidden="true" />
              <div className="flex items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2">
                  <h3 className="lg-nav-title truncate">
                    {figureLabelMap[activeFigure.id] ?? t('figure.labelSingle')}
                  </h3>
                  {activeFigure.customBlob && (
                    <span className="lg-tag" data-tone="green">
                      {t('reviewCard.erasedBadge')}
                    </span>
                  )}
                </div>
                <button
                  type="button"
                  onClick={() => {
                    void haptics.impactLight();
                    setActiveFigureId(null);
                  }}
                  aria-label={t('reviewCard.closeFigureSheetAria')}
                  className={isAndroidM3 ? 'm3-icon-btn' : 'lg-icon-btn'}
                >
                  <X className={isAndroidM3 ? 'h-5 w-5' : 'h-4 w-4'} />
                </button>
              </div>
            </div>

            <div className="space-y-4 p-4">
              <div className="flex min-h-[128px] items-center justify-center overflow-hidden rounded-[14px] border border-[var(--lg-card-border)] bg-white p-3">
                {figureUrlMap[activeFigure.id] ? (
                  <img
                    src={figureUrlMap[activeFigure.id]}
                    alt={figureLabelMap[activeFigure.id] ?? t('figure.labelSingle')}
                    className="max-h-56 max-w-full object-contain"
                  />
                ) : (
                  <Loader2 className="h-5 w-5 animate-spin text-slate-400" />
                )}
              </div>

              <div className="space-y-2">
                <span className="lg-group-header block px-1 pb-0">
                  {t('reviewCard.figureCleanLabel')}
                </span>
                <LiquidSegmented<CleanMode>
                  ariaLabel={t('reviewCard.figureCleanAria', {
                    figId: figureLabelMap[activeFigure.id] ?? t('figure.labelSingle'),
                  })}
                  size="sm"
                  value={activeFigure.cleanMode}
                  onChange={(mode) => {
                    if (disabled) return;
                    handleSetFigureCleanMode(activeFigure.id, mode);
                  }}
                  options={CLEAN_MODE_OPTIONS.map((opt) => ({
                    value: opt.value,
                    label: t(CLEAN_MODE_LABEL_KEYS[opt.value]),
                    disabled,
                  }))}
                />
              </div>

              {activeFigure.smiles && (
                <div className="space-y-1.5">
                  <LiquidSegmented<'image' | 'vector'>
                    ariaLabel={figureLabelMap[activeFigure.id] ?? t('figure.labelSingle')}
                    size="sm"
                    value={activeFigure.renderMode === 'vector' ? 'vector' : 'image'}
                    onChange={(mode) => {
                      if (disabled) return;
                      handleSetFigureRenderMode(activeFigure.id, mode);
                    }}
                    options={[
                      { value: 'image', label: t('reviewCard.figViewOriginal'), disabled },
                      { value: 'vector', label: t('reviewCard.figViewVector'), disabled },
                    ]}
                  />
                  {activeFigure.renderMode === 'vector' && (
                    <p className="px-1 text-[11px] text-[var(--lg-text-tertiary)]">
                      {t('reviewCard.smilesVectorDisclaimer')}
                    </p>
                  )}
                </div>
              )}

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={disabled || preparingEraserKey !== null}
                  onClick={() => void handleOpenFigureEraser(activeFigure.id)}
                  className={
                    isAndroidM3
                      ? 'm3-btn-filled flex-1'
                      : 'lg-primary-pill h-11 flex-1 text-[14px] font-semibold'
                  }
                >
                  {preparingEraserKey === `fig_${activeFigure.id}` ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <Eraser className="h-4 w-4" />
                  )}
                  {t('reviewCard.eraseHandwriting')}
                </button>

                {!question.markdownContent.includes(`{{${activeFigure.id}}}`) && (
                  <button
                    type="button"
                    disabled={disabled}
                    onClick={() => handleInsertPlaceholder(activeFigure.id)}
                    className={
                      isAndroidM3
                        ? 'm3-btn-tonal px-4'
                        : 'lg-pill-btn h-11 px-4 text-[13px] font-semibold text-[var(--lg-accent)]'
                    }
                  >
                    {t('reviewCard.insertIntoStem')}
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
                  aria-label={t('editSheet.figureRemoveAria', {
                    id: figureLabelMap[activeFigure.id] ?? t('figure.labelSingle'),
                  })}
                  className={
                    isAndroidM3
                      ? 'm3-icon-btn'
                      : 'inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-[var(--lg-red-soft)] text-[var(--lg-red)] transition-transform active:scale-95 disabled:opacity-40'
                  }
                  data-tone={isAndroidM3 ? 'error' : undefined}
                >
                  <Trash2 className={isAndroidM3 ? 'h-5 w-5' : 'h-4 w-4'} />
                </button>
              </div>
            </div>
          </>
        )}
      </ModalShell>

      <MaskEraserModal
        open={Boolean(eraserTarget)}
        title={eraserTarget?.title ?? t('reviewCard.eraseHandwriting')}
        baseBlob={eraserTarget?.baseBlob ?? null}
        initialBlob={eraserTarget?.initialBlob ?? null}
        onClose={() => setEraserTarget(null)}
        onApply={handleApplyEraserResult}
      />
    </>
  );
}
