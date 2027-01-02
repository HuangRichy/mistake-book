import { useCallback, useEffect, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import {
  Check,
  Combine,
  ImagePlus,
  Loader2,
  PlusSquare,
  Star,
  X,
  Zap,
} from 'lucide-react';
import { useDisableSwipeBack } from '../../components/SwipeBackContainer';
import { useI18n, type TranslationKey } from '../../i18n';
import type { OnnxLayoutBlock, OnnxLayoutCategory } from '../../services/layout';
import type { BBox } from '../../types/schema';
import { formatFigureDisplayLabel } from '../../utils/figureLabel';
import { haptics } from '../../utils/haptics';
import { usePlatformCapabilities } from '../../utils/platformCapabilities';
import type { DraftQuestion } from './types';
import { clampCoord1000, normalizeBBox } from './types';

const ONNX_OVERLAY_STYLE_BY_CATEGORY: Record<
  OnnxLayoutCategory,
  { border: string; bg: string; badgeBg: string; label: string }
> = {
  figure: {
    border: 'border-emerald-500/85',
    bg: 'bg-emerald-500/10',
    badgeBg: 'bg-emerald-600/85',
    label: 'FIG',
  },
  formula: {
    border: 'border-violet-500/85',
    bg: 'bg-violet-500/10',
    badgeBg: 'bg-violet-600/85',
    label: 'EQ',
  },
  table: {
    border: 'border-cyan-500/85',
    bg: 'bg-cyan-500/10',
    badgeBg: 'bg-cyan-600/85',
    label: 'TBL',
  },
  title: {
    border: 'border-sky-500/75',
    bg: 'bg-sky-500/5',
    badgeBg: 'bg-sky-600/80',
    label: 'TTL',
  },
  text: {
    border: 'border-teal-500/65',
    bg: 'bg-teal-500/5',
    badgeBg: 'bg-teal-600/75',
    label: 'TXT',
  },
  header_footer: {
    border: 'border-rose-400/70',
    bg: 'bg-rose-400/5',
    badgeBg: 'bg-rose-500/80',
    label: 'HF',
  },
  other: {
    border: 'border-slate-400/65',
    bg: 'bg-slate-400/5',
    badgeBg: 'bg-slate-600/75',
    label: 'OTH',
  },
};

export interface BBoxEditorProps {
  imageUrl: string;
  imageWidth: number;
  imageHeight: number;
  questions: DraftQuestion[];
  selectedQuestionId: string | null;
  onnxLayoutBlocks?: OnnxLayoutBlock[];
  showOnnxLayoutOverlay?: boolean;
  streamingLayout?: boolean;
  disabled?: boolean;
  onSelectQuestion: (tempId: string) => void;
  onToggleQuestionSelected: (tempId: string) => void;
  onUpdateQuestionBBox: (tempId: string, bbox: BBox) => void;
  onDeleteQuestion: (tempId: string) => void;
  onAddManualQuestion: (bbox: BBox) => void;
  onAddDirectOcrQuestion?: (bbox: BBox) => void;
  onAddFigure: (questionTempId: string, bbox: BBox) => void;
  onUpdateFigureBBox: (questionTempId: string, figureId: string, bbox: BBox) => void;
  onDeleteFigure: (questionTempId: string, figureId: string) => void;
  onMergeSelectedQuestions?: () => void;
}

type CornerKey = 'nw' | 'ne' | 'sw' | 'se';
type EdgeKey = 'n' | 's' | 'w' | 'e';
type HandleKey = CornerKey | EdgeKey;
type DrawMode = 'none' | 'question' | 'direct_ocr' | 'figure';

interface ActiveTarget {
  kind: 'question' | 'figure';
  questionTempId: string;
  figureId?: string;
}

interface DragSession {
  pointerId: number;
  action: 'resize' | 'move' | 'draw';
  kind: 'question' | 'figure';
  targetKey: string;
  questionTempId?: string;
  figureId?: string;
  handle?: HandleKey;
  labelPrefix: string;
  startNormX: number;
  startNormY: number;
  originBBox: BBox;
  currentBBox: BBox | null;
  hasMoved: boolean;
  wasFocusedBeforeDown?: boolean;
  isDirectOcr?: boolean;
}

interface LensFrameData {
  normX: number;
  normY: number;
  bbox: BBox;
  kind: 'question' | 'figure';
  label: string;
  clientX: number;
  clientY: number;
}

interface PendingFrameUpdate {
  targetKey?: string;
  bbox?: BBox;
  isDrawPreview?: boolean;
  lens?: LensFrameData | null;
}

const MIN_BBOX_SIZE = 18;
const LENS_SIZE = 136;
const LENS_ZOOM = 2;

const HANDLE_LABEL_KEYS: Record<HandleKey, TranslationKey> = {
  nw: 'bbox.handle.nw',
  ne: 'bbox.handle.ne',
  sw: 'bbox.handle.sw',
  se: 'bbox.handle.se',
  n: 'bbox.handle.n',
  s: 'bbox.handle.s',
  w: 'bbox.handle.w',
  e: 'bbox.handle.e',
};

const CORNERS: Array<{
  key: CornerKey;
  posClass: string;
  cursorClass: string;
}> = [
  { key: 'nw', posClass: 'left-0 top-0', cursorClass: 'cursor-nwse-resize' },
  { key: 'ne', posClass: 'left-full top-0', cursorClass: 'cursor-nesw-resize' },
  { key: 'sw', posClass: 'left-0 top-full', cursorClass: 'cursor-nesw-resize' },
  { key: 'se', posClass: 'left-full top-full', cursorClass: 'cursor-nwse-resize' },
];

const EDGES: Array<{
  key: EdgeKey;
  bandClass: string;
  barClass: string;
  cursorClass: string;
}> = [
  {
    key: 'n',
    bandClass: 'left-4 right-4 -top-3 h-6',
    barClass: 'h-1 w-7 rounded-full',
    cursorClass: 'cursor-ns-resize',
  },
  {
    key: 's',
    bandClass: 'left-4 right-4 -bottom-3 h-6',
    barClass: 'h-1 w-7 rounded-full',
    cursorClass: 'cursor-ns-resize',
  },
  {
    key: 'w',
    bandClass: 'top-4 bottom-4 -left-3 w-6',
    barClass: 'h-7 w-1 rounded-full',
    cursorClass: 'cursor-ew-resize',
  },
  {
    key: 'e',
    bandClass: 'top-4 bottom-4 -right-3 w-6',
    barClass: 'h-7 w-1 rounded-full',
    cursorClass: 'cursor-ew-resize',
  },
];

function bboxToPercentStyle(bbox: BBox) {
  const [ymin, xmin, ymax, xmax] = bbox;
  return {
    top: `${ymin / 10}%`,
    left: `${xmin / 10}%`,
    height: `${Math.max(0.5, (ymax - ymin) / 10)}%`,
    width: `${Math.max(0.5, (xmax - xmin) / 10)}%`,
  };
}

function applyBBoxToElement(el: HTMLDivElement | null | undefined, bbox: BBox): void {
  if (!el) return;
  const style = bboxToPercentStyle(bbox);
  el.style.top = style.top;
  el.style.left = style.left;
  el.style.width = style.width;
  el.style.height = style.height;
}

function questionBoxKey(tempId: string): string {
  return `q:${tempId}`;
}

function figureBoxKey(questionTempId: string, figureId: string): string {
  return `f:${questionTempId}:${figureId}`;
}

function safeSetPointerCapture(el: Element, pointerId: number): void {
  try {
    el.setPointerCapture(pointerId);
  } catch {
    // 兼容合成事件或指针已失效场景，避免抛出 InvalidStateError
  }
}

function safeReleasePointerCapture(el: Element, pointerId: number): void {
  try {
    if (el.hasPointerCapture(pointerId)) {
      el.releasePointerCapture(pointerId);
    }
  } catch {
    // 忽略已释放或已卸载元素的释放异常
  }
}

export function BBoxEditor({
  imageUrl,
  imageWidth,
  imageHeight,
  questions,
  selectedQuestionId,
  onnxLayoutBlocks,
  showOnnxLayoutOverlay = false,
  streamingLayout = false,
  disabled = false,
  onSelectQuestion,
  onToggleQuestionSelected,
  onUpdateQuestionBBox,
  onDeleteQuestion,
  onAddManualQuestion,
  onAddDirectOcrQuestion,
  onAddFigure,
  onUpdateFigureBBox,
  onDeleteFigure,
  onMergeSelectedQuestions,
}: BBoxEditorProps) {
  const { t } = useI18n();
  const caps = usePlatformCapabilities();
  useDisableSwipeBack(!disabled);
  const overlayRef = useRef<HTMLDivElement | null>(null);
  const boxDomRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const drawPreviewRef = useRef<HTMLDivElement | null>(null);

  // 2x 局部放大镜全部走 DOM Ref 与 Canvas 直绘，拖拽过程 0 次 React 重渲染
  const lensWrapRef = useRef<HTMLDivElement | null>(null);
  const lensCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const lensDotRef = useRef<HTMLSpanElement | null>(null);
  const lensLabelRef = useRef<HTMLSpanElement | null>(null);
  const lensCoordRef = useRef<HTMLSpanElement | null>(null);

  const decodedImgRef = useRef<HTMLImageElement | null>(null);
  const imgReadyRef = useRef(false);
  const dragRef = useRef<DragSession | null>(null);
  const drawModeRef = useRef<DrawMode>('none');
  const rafIdRef = useRef<number | null>(null);
  const pendingFrameRef = useRef<PendingFrameUpdate | null>(null);

  const [drawMode, setDrawMode] = useState<DrawMode>('none');
  const [pencilModeEnabled, setPencilModeEnabled] = useState(false);
  const pencilModeRef = useRef(false);
  pencilModeRef.current = pencilModeEnabled;
  const [activeTarget, setActiveTarget] = useState<ActiveTarget | null>(null);
  const [naturalSize, setNaturalSize] = useState<{ width: number; height: number } | null>(null);

  drawModeRef.current = drawMode;

  // 预加载原图到内存 HTMLImageElement，供 2x 局部放大镜 Canvas 零延迟绘制（带 cancelled 守卫防快切图错位）
  useEffect(() => {
    let cancelled = false;
    imgReadyRef.current = false;
    setNaturalSize(null);
    const img = new Image();
    img.onload = () => {
      if (cancelled) return;
      decodedImgRef.current = img;
      imgReadyRef.current = true;
      if (img.naturalWidth > 0 && img.naturalHeight > 0) {
        setNaturalSize({ width: img.naturalWidth, height: img.naturalHeight });
      }
    };
    img.onerror = () => {
      if (cancelled) return;
      decodedImgRef.current = null;
      imgReadyRef.current = false;
    };
    img.src = imageUrl;
    return () => {
      cancelled = true;
      img.onload = null;
      img.onerror = null;
      decodedImgRef.current = null;
      imgReadyRef.current = false;
    };
  }, [imageUrl]);

  // 在拖拽或补画过程中通过 non-passive touchmove 拦截页面滚动与 WKWebView 选中手势；非拖拽态放行正常上下滑图
  useEffect(() => {
    const el = overlayRef.current;
    if (!el) return;

    const onTouchMove = (ev: TouchEvent) => {
      const session = dragRef.current;
      const shouldLockScroll =
        drawModeRef.current !== 'none' ||
        (session !== null &&
          (session.action !== 'move' || Boolean(session.wasFocusedBeforeDown)));
      if (shouldLockScroll && ev.cancelable) {
        ev.preventDefault();
      }
    };
    const onContextMenu = (ev: MouseEvent) => {
      ev.preventDefault();
    };

    el.addEventListener('touchmove', onTouchMove, { passive: false });
    el.addEventListener('contextmenu', onContextMenu);
    return () => {
      el.removeEventListener('touchmove', onTouchMove);
      el.removeEventListener('contextmenu', onContextMenu);
    };
  }, []);

  // 同步外部选中的题目 ID；流式逐框入场期间不强行聚焦手柄，避免满屏锚点闪烁
  const effectiveSelectedQuestionId = streamingLayout
    ? null
    : selectedQuestionId && questions.some((q) => q.tempId === selectedQuestionId)
      ? selectedQuestionId
      : questions[0]?.tempId ?? null;

  const selectedQuestionIndex = questions.findIndex(
    (q) => q.tempId === effectiveSelectedQuestionId,
  );

  // 当外部切换选中题目、进入流式定位或当前聚焦的插图被删除时，立即重置 activeTarget，防止残留 figure 聚焦态导致题框失去 4 角/4 边手柄
  const prevSelectedIdRef = useRef<string | null>(selectedQuestionId);
  useEffect(() => {
    if (prevSelectedIdRef.current !== selectedQuestionId) {
      prevSelectedIdRef.current = selectedQuestionId;
      setActiveTarget((curr) => {
        if (!curr) return null;
        if (curr.kind === 'figure' && curr.questionTempId === selectedQuestionId) {
          return curr;
        }
        return null;
      });
    }
  }, [selectedQuestionId]);

  useEffect(() => {
    if (streamingLayout) {
      setActiveTarget(null);
      return;
    }
    setActiveTarget((curr) => {
      if (!curr) return null;
      const owner = questions.find((q) => q.tempId === curr.questionTempId);
      if (!owner) return null;
      if (curr.kind === 'figure') {
        const figExists = owner.figures.some((f) => f.id === curr.figureId);
        if (!figExists) return null;
      }
      return curr;
    });
  }, [questions, streamingLayout]);

  // 隐藏放大镜与拉框预览，并取消挂起的 rAF
  const hideOverlayVisuals = useCallback(() => {
    if (rafIdRef.current !== null) {
      cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = null;
    }
    pendingFrameRef.current = null;
    if (lensWrapRef.current) {
      lensWrapRef.current.style.display = 'none';
    }
    if (drawPreviewRef.current) {
      drawPreviewRef.current.style.display = 'none';
    }
  }, []);

  const windowPointerEndRef = useRef<(ev: PointerEvent) => void>(() => undefined);
  const windowPointerCancelRef = useRef<(ev: PointerEvent | Event) => void>(() => undefined);
  const windowDragActiveRef = useRef(false);

  const detachWindowDragListeners = useCallback(() => {
    if (!windowDragActiveRef.current) return;
    windowDragActiveRef.current = false;
    window.removeEventListener('pointerup', onWindowPointerUp, false);
    window.removeEventListener('pointercancel', onWindowPointerCancel, false);
    window.removeEventListener('blur', onWindowBlur);
  }, []);

  function onWindowPointerUp(ev: PointerEvent): void {
    windowPointerEndRef.current(ev);
  }
  function onWindowPointerCancel(ev: PointerEvent): void {
    windowPointerCancelRef.current(ev);
  }
  function onWindowBlur(): void {
    windowPointerCancelRef.current(new Event('blur'));
  }

  const attachWindowDragListeners = useCallback(() => {
    if (windowDragActiveRef.current) return;
    windowDragActiveRef.current = true;
    window.addEventListener('pointerup', onWindowPointerUp, false);
    window.addEventListener('pointercancel', onWindowPointerCancel, false);
    window.addEventListener('blur', onWindowBlur);
  }, []);

  // 组件卸载时彻底回收 rAF 与 window 级拖拽兜底监听
  useEffect(() => {
    return () => {
      detachWindowDragListeners();
      if (rafIdRef.current !== null) {
        cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
      dragRef.current = null;
      pendingFrameRef.current = null;
    };
  }, [detachWindowDragListeners]);

  // 若题目清空或进入禁用态/流式定位态，自动退出补画模式并中断未完成拖拽
  useEffect(() => {
    if (disabled || streamingLayout) {
      detachWindowDragListeners();
      setDrawMode('none');
      const activeSession = dragRef.current;
      if (activeSession && activeSession.action !== 'draw') {
        applyBBoxToElement(
          boxDomRefs.current.get(activeSession.targetKey),
          activeSession.originBBox,
        );
      }
      dragRef.current = null;
      hideOverlayVisuals();
    } else if (drawMode === 'figure' && questions.length === 0) {
      setDrawMode('none');
    }
  }, [disabled, streamingLayout, drawMode, questions.length, hideOverlayVisuals, detachWindowDragListeners]);

  // 直接绘制 2 倍局部放大镜并按手指位置自动避让到对侧安全角落（零 React 重渲染、无全屏暗化遮罩）
  const paintMagnifier = useCallback((lens: LensFrameData) => {
    const wrap = lensWrapRef.current;
    const canvas = lensCanvasRef.current;
    const img = decodedImgRef.current;
    const overlayEl = overlayRef.current;
    if (!wrap || !canvas || !img || !imgReadyRef.current) return;

    const vw = window.innerWidth || 390;
    const vh = window.innerHeight || 844;
    const fingerInTopZone = lens.clientY < vh * 0.42;
    const fingerOnLeft = lens.clientX < vw * 0.5;

    wrap.style.display = 'flex';
    if (fingerInTopZone) {
      wrap.style.top = 'auto';
      wrap.style.bottom = 'calc(var(--safe-bottom) + 6.75rem)';
    } else {
      wrap.style.bottom = 'auto';
      wrap.style.top = 'calc(var(--safe-top) + 0.75rem)';
    }
    if (fingerOnLeft) {
      wrap.style.left = 'auto';
      wrap.style.right = '14px';
    } else {
      wrap.style.right = 'auto';
      wrap.style.left = '14px';
    }

    if (lensDotRef.current) {
      lensDotRef.current.style.backgroundColor =
        lens.kind === 'question' ? 'var(--lg-accent)' : 'var(--lg-orange)';
    }
    if (lensLabelRef.current) {
      lensLabelRef.current.textContent = lens.label;
    }
    if (lensCoordRef.current) {
      lensCoordRef.current.textContent = `(${lens.normX}, ${lens.normY})`;
    }

    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    const targetPx = Math.round(LENS_SIZE * dpr);
    if (canvas.width !== targetPx || canvas.height !== targetPx) {
      canvas.width = targetPx;
      canvas.height = targetPx;
    }

    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.save();
    ctx.scale(dpr, dpr);

    ctx.fillStyle = '#e2e8f0';
    ctx.fillRect(0, 0, LENS_SIZE, LENS_SIZE);

    const rect = overlayEl?.getBoundingClientRect();
    const displayW = rect && rect.width > 0 ? rect.width : 375;
    const displayH =
      rect && rect.height > 0
        ? rect.height
        : displayW * (img.naturalHeight / Math.max(1, img.naturalWidth));

    const imgPxPerDisplayX = img.naturalWidth / displayW;
    const imgPxPerDisplayY = img.naturalHeight / displayH;
    const srcW = (LENS_SIZE / LENS_ZOOM) * imgPxPerDisplayX;
    const srcH = (LENS_SIZE / LENS_ZOOM) * imgPxPerDisplayY;

    const centerImgX = (lens.normX / 1000) * img.naturalWidth;
    const centerImgY = (lens.normY / 1000) * img.naturalHeight;

    const rawSrcLeft = centerImgX - srcW / 2;
    const rawSrcTop = centerImgY - srcH / 2;
    const rawSrcRight = centerImgX + srcW / 2;
    const rawSrcBottom = centerImgY + srcH / 2;

    const clippedLeft = Math.max(0, rawSrcLeft);
    const clippedTop = Math.max(0, rawSrcTop);
    const clippedRight = Math.min(img.naturalWidth, rawSrcRight);
    const clippedBottom = Math.min(img.naturalHeight, rawSrcBottom);

    if (clippedRight > clippedLeft && clippedBottom > clippedTop) {
      const dstX = ((clippedLeft - rawSrcLeft) / srcW) * LENS_SIZE;
      const dstY = ((clippedTop - rawSrcTop) / srcH) * LENS_SIZE;
      const dstW = ((clippedRight - clippedLeft) / srcW) * LENS_SIZE;
      const dstH = ((clippedBottom - clippedTop) / srcH) * LENS_SIZE;
      ctx.drawImage(
        img,
        clippedLeft,
        clippedTop,
        clippedRight - clippedLeft,
        clippedBottom - clippedTop,
        dstX,
        dstY,
        dstW,
        dstH,
      );
    }

    // 叠加绘制选框边界线
    const [bYmin, bXmin, bYmax, bXmax] = lens.bbox;
    const boxLeft = (((bXmin / 1000) * img.naturalWidth - rawSrcLeft) / srcW) * LENS_SIZE;
    const boxTop = (((bYmin / 1000) * img.naturalHeight - rawSrcTop) / srcH) * LENS_SIZE;
    const boxRight = (((bXmax / 1000) * img.naturalWidth - rawSrcLeft) / srcW) * LENS_SIZE;
    const boxBottom = (((bYmax / 1000) * img.naturalHeight - rawSrcTop) / srcH) * LENS_SIZE;

    ctx.save();
    ctx.strokeStyle = lens.kind === 'question' ? '#007AFF' : '#FF9500';
    ctx.lineWidth = 2;
    if (lens.kind === 'figure') {
      ctx.setLineDash([6, 4]);
    }
    ctx.strokeRect(boxLeft, boxTop, boxRight - boxLeft, boxBottom - boxTop);
    ctx.restore();

    // 高对比度十字准星
    const mid = LENS_SIZE / 2;
    ctx.lineWidth = 3;
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.9)';
    ctx.beginPath();
    ctx.moveTo(mid, 14);
    ctx.lineTo(mid, mid - 6);
    ctx.moveTo(mid, mid + 6);
    ctx.lineTo(mid, LENS_SIZE - 14);
    ctx.moveTo(14, mid);
    ctx.lineTo(mid - 6, mid);
    ctx.moveTo(mid + 6, mid);
    ctx.lineTo(LENS_SIZE - 14, mid);
    ctx.stroke();

    ctx.lineWidth = 1.4;
    ctx.strokeStyle = '#FF3B30';
    ctx.beginPath();
    ctx.moveTo(mid, 14);
    ctx.lineTo(mid, mid - 6);
    ctx.moveTo(mid, mid + 6);
    ctx.lineTo(mid, LENS_SIZE - 14);
    ctx.moveTo(14, mid);
    ctx.lineTo(mid - 6, mid);
    ctx.moveTo(mid + 6, mid);
    ctx.lineTo(LENS_SIZE - 14, mid);
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(mid, mid, 4.5, 0, Math.PI * 2);
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 2.5;
    ctx.stroke();
    ctx.strokeStyle = '#FF3B30';
    ctx.lineWidth = 1.4;
    ctx.stroke();

    ctx.restore();
  }, []);

  // 将高频 pointermove 合并到每帧一次的 requestAnimationFrame，直接写 DOM style 与 Canvas
  const scheduleFrameUpdate = useCallback(
    (update: PendingFrameUpdate) => {
      pendingFrameRef.current = update;
      if (rafIdRef.current !== null) return;

      rafIdRef.current = requestAnimationFrame(() => {
        rafIdRef.current = null;
        const frame = pendingFrameRef.current;
        pendingFrameRef.current = null;
        if (!frame) return;

        if (frame.isDrawPreview && frame.bbox) {
          const previewEl = drawPreviewRef.current;
          if (previewEl) {
            previewEl.style.display = 'block';
            applyBBoxToElement(previewEl, frame.bbox);
          }
        } else if (frame.targetKey && frame.bbox) {
          applyBBoxToElement(boxDomRefs.current.get(frame.targetKey), frame.bbox);
        }

        if (frame.lens) {
          paintMagnifier(frame.lens);
        }
      });
    },
    [paintMagnifier],
  );

  // 将屏幕坐标转换为 0-1000 归一化图片坐标（实时读取 rect，防止顶部提示条消失引发纵向错位）
  const clientToNorm = (clientX: number, clientY: number): { nx: number; ny: number } => {
    const rect = overlayRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) return { nx: 0, ny: 0 };
    const nx = clampCoord1000(((clientX - rect.left) / rect.width) * 1000);
    const ny = clampCoord1000(((clientY - rect.top) / rect.height) * 1000);
    return { nx, ny };
  };

  // 角点或四边拖拽开始（单指锁定，触发原生轻触感）
  const handleResizePointerDown = (
    e: ReactPointerEvent<HTMLButtonElement>,
    kind: 'question' | 'figure',
    questionTempId: string,
    handle: HandleKey,
    originBBox: BBox,
    labelPrefix: string,
    figureId?: string,
  ) => {
    if (disabled || streamingLayout || drawMode !== 'none' || dragRef.current !== null) return;
    if (e.pointerType === 'pen' && !pencilModeRef.current) {
      pencilModeRef.current = true;
      setPencilModeEnabled(true);
    }
    if (pencilModeRef.current && e.pointerType === 'touch') return;
    e.stopPropagation();
    e.preventDefault();
    safeSetPointerCapture(e.currentTarget, e.pointerId);

    void haptics.impactLight();
    onSelectQuestion(questionTempId);
    setActiveTarget({ kind, questionTempId, figureId });

    const { nx, ny } = clientToNorm(e.clientX, e.clientY);
    const targetKey =
      kind === 'question'
        ? questionBoxKey(questionTempId)
        : figureBoxKey(questionTempId, figureId ?? '');

    dragRef.current = {
      pointerId: e.pointerId,
      action: 'resize',
      kind,
      targetKey,
      questionTempId,
      figureId,
      handle,
      labelPrefix,
      startNormX: nx,
      startNormY: ny,
      originBBox,
      currentBBox: null,
      hasMoved: false,
    };
    attachWindowDragListeners();

    const anchorX =
      handle === 'nw' || handle === 'sw' || handle === 'w'
        ? originBBox[1]
        : handle === 'ne' || handle === 'se' || handle === 'e'
          ? originBBox[3]
          : nx;
    const anchorY =
      handle === 'nw' || handle === 'ne' || handle === 'n'
        ? originBBox[0]
        : handle === 'sw' || handle === 'se' || handle === 's'
          ? originBBox[2]
          : ny;

    paintMagnifier({
      normX: anchorX,
      normY: anchorY,
      bbox: originBBox,
      kind,
      label: t('bbox.resizeLabel', {
        prefix: labelPrefix,
        handle: t(HANDLE_LABEL_KEYS[handle]),
      }),
      clientX: e.clientX,
      clientY: e.clientY,
    });
  };

  // 框体整体移动/点击聚焦开始（单指锁定）
  const handleBoxPointerDown = (
    e: ReactPointerEvent<HTMLDivElement>,
    kind: 'question' | 'figure',
    questionTempId: string,
    originBBox: BBox,
    labelPrefix: string,
    figureId?: string,
  ) => {
    if (disabled || streamingLayout || drawMode !== 'none' || dragRef.current !== null) return;
    e.stopPropagation();

    const wasFocusedBeforeDown =
      kind === 'question'
        ? questionTempId === effectiveSelectedQuestionId && activeTarget?.kind !== 'figure'
        : activeTarget?.kind === 'figure' &&
          activeTarget.questionTempId === questionTempId &&
          activeTarget.figureId === figureId;

    // 仅当已聚焦时允许直接拖动整个框体；未聚焦框体保留 touch-pan-y 以顺滑滚动，轻点抬手时聚焦/勾选
    if (wasFocusedBeforeDown) {
      safeSetPointerCapture(e.currentTarget, e.pointerId);
    }

    const { nx, ny } = clientToNorm(e.clientX, e.clientY);
    const targetKey =
      kind === 'question'
        ? questionBoxKey(questionTempId)
        : figureBoxKey(questionTempId, figureId ?? '');

    dragRef.current = {
      pointerId: e.pointerId,
      action: 'move',
      kind,
      targetKey,
      questionTempId,
      figureId,
      labelPrefix,
      startNormX: nx,
      startNormY: ny,
      originBBox,
      currentBBox: null,
      hasMoved: false,
      wasFocusedBeforeDown,
    };
    attachWindowDragListeners();
  };

  // 手动补画新框开始（单指锁定）
  const handleOverlayPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (disabled || streamingLayout || drawMode === 'none' || dragRef.current !== null) return;
    if (e.pointerType === 'pen' && !pencilModeRef.current) {
      pencilModeRef.current = true;
      setPencilModeEnabled(true);
    }
    if (pencilModeRef.current && e.pointerType === 'touch') return;
    e.preventDefault();
    safeSetPointerCapture(e.currentTarget, e.pointerId);

    void haptics.impactLight();
    const { nx, ny } = clientToNorm(e.clientX, e.clientY);
    const kind = drawMode === 'figure' ? 'figure' : 'question';
    const isDirectOcr = drawMode === 'direct_ocr';
    const initialBBox: BBox = [ny, nx, ny, nx];
    const labelPrefix =
      kind === 'question' ? t('bbox.drawQuestionPrefix') : t('bbox.drawFigurePrefix');

    dragRef.current = {
      pointerId: e.pointerId,
      action: 'draw',
      kind,
      targetKey: '__draw__',
      questionTempId: effectiveSelectedQuestionId ?? undefined,
      labelPrefix,
      startNormX: nx,
      startNormY: ny,
      originBBox: initialBBox,
      currentBBox: initialBBox,
      hasMoved: false,
      isDirectOcr,
    };
    attachWindowDragListeners();

    if (drawPreviewRef.current) {
      drawPreviewRef.current.style.display = 'block';
      applyBBoxToElement(drawPreviewRef.current, initialBBox);
    }
    paintMagnifier({
      normX: nx,
      normY: ny,
      bbox: initialBBox,
      kind,
      label: t('bbox.drawStart', { prefix: labelPrefix }),
      clientX: e.clientX,
      clientY: e.clientY,
    });
  };

  // 统一处理拖拽过程：纯 ref + requestAnimationFrame 直改 DOM，拖拽期间 0 次 React setState
  const handlePointerMove = (e: ReactPointerEvent<HTMLElement>) => {
    const session = dragRef.current;
    if (!session || session.pointerId !== e.pointerId) return;
    e.stopPropagation();

    const { nx, ny } = clientToNorm(e.clientX, e.clientY);

    if (session.action === 'resize' && session.handle && session.questionTempId) {
      const [oy1, ox1, oy2, ox2] = session.originBBox;
      let y1 = oy1;
      let x1 = ox1;
      let y2 = oy2;
      let x2 = ox2;

      switch (session.handle) {
        case 'nw':
          y1 = Math.min(ny, oy2 - MIN_BBOX_SIZE);
          x1 = Math.min(nx, ox2 - MIN_BBOX_SIZE);
          break;
        case 'ne':
          y1 = Math.min(ny, oy2 - MIN_BBOX_SIZE);
          x2 = Math.max(nx, ox1 + MIN_BBOX_SIZE);
          break;
        case 'sw':
          y2 = Math.max(ny, oy1 + MIN_BBOX_SIZE);
          x1 = Math.min(nx, ox2 - MIN_BBOX_SIZE);
          break;
        case 'se':
          y2 = Math.max(ny, oy1 + MIN_BBOX_SIZE);
          x2 = Math.max(nx, ox1 + MIN_BBOX_SIZE);
          break;
        case 'n':
          y1 = Math.min(ny, oy2 - MIN_BBOX_SIZE);
          break;
        case 's':
          y2 = Math.max(ny, oy1 + MIN_BBOX_SIZE);
          break;
        case 'w':
          x1 = Math.min(nx, ox2 - MIN_BBOX_SIZE);
          break;
        case 'e':
          x2 = Math.max(nx, ox1 + MIN_BBOX_SIZE);
          break;
      }

      const nextBBox: BBox = [
        clampCoord1000(y1),
        clampCoord1000(x1),
        clampCoord1000(y2),
        clampCoord1000(x2),
      ];
      session.hasMoved = true;
      session.currentBBox = nextBBox;

      const lensX =
        session.handle === 'nw' || session.handle === 'sw' || session.handle === 'w'
          ? nextBBox[1]
          : session.handle === 'ne' || session.handle === 'se' || session.handle === 'e'
            ? nextBBox[3]
            : nx;
      const lensY =
        session.handle === 'nw' || session.handle === 'ne' || session.handle === 'n'
          ? nextBBox[0]
          : session.handle === 'sw' || session.handle === 'se' || session.handle === 's'
            ? nextBBox[2]
            : ny;

      scheduleFrameUpdate({
        targetKey: session.targetKey,
        bbox: nextBBox,
        lens: {
          normX: lensX,
          normY: lensY,
          bbox: nextBBox,
          kind: session.kind,
          label: t('bbox.resizeLabel', {
            prefix: session.labelPrefix,
            handle: t(HANDLE_LABEL_KEYS[session.handle]),
          }),
          clientX: e.clientX,
          clientY: e.clientY,
        },
      });
      return;
    }

    if (session.action === 'move' && session.questionTempId) {
      const dx = nx - session.startNormX;
      const dy = ny - session.startNormY;
      // 未聚焦框体在滑动时不移动，交给浏览器顺滑滚动页面
      if (!session.wasFocusedBeforeDown) {
        if (Math.abs(dx) >= 8 || Math.abs(dy) >= 8) {
          session.hasMoved = true;
        }
        return;
      }

      if (!session.hasMoved && Math.abs(dx) < 5 && Math.abs(dy) < 5) {
        return;
      }
      session.hasMoved = true;

      const [oy1, ox1, oy2, ox2] = session.originBBox;
      const h = oy2 - oy1;
      const w = ox2 - ox1;

      const nextY1 = Math.min(1000 - h, Math.max(0, oy1 + dy));
      const nextX1 = Math.min(1000 - w, Math.max(0, ox1 + dx));
      const nextBBox: BBox = [
        clampCoord1000(nextY1),
        clampCoord1000(nextX1),
        clampCoord1000(nextY1 + h),
        clampCoord1000(nextX1 + w),
      ];
      session.currentBBox = nextBBox;

      scheduleFrameUpdate({
        targetKey: session.targetKey,
        bbox: nextBBox,
      });
      return;
    }

    if (session.action === 'draw') {
      session.hasMoved = true;
      const nextBBox: BBox = [
        Math.min(session.startNormY, ny),
        Math.min(session.startNormX, nx),
        Math.max(session.startNormY, ny),
        Math.max(session.startNormX, nx),
      ];
      session.currentBBox = nextBBox;
      scheduleFrameUpdate({
        bbox: nextBBox,
        isDrawPreview: true,
        lens: {
          normX: nx,
          normY: ny,
          bbox: nextBBox,
          kind: session.kind,
          label: t('bbox.drawDragging', { prefix: session.labelPrefix }),
          clientX: e.clientX,
          clientY: e.clientY,
        },
      });
    }
  };

  // 结束拖拽或完成拉框（取消挂起 rAF 后同步将最终坐标刷写到 DOM，再提交一次给父组件）
  const handlePointerEnd = (e: ReactPointerEvent<HTMLElement>) => {
    const session = dragRef.current;
    if (!session || session.pointerId !== e.pointerId) return;
    e.stopPropagation();

    safeReleasePointerCapture(e.currentTarget, e.pointerId);
    hideOverlayVisuals();

    if (!disabled && !streamingLayout) {
      if (session.action === 'draw') {
        const { nx, ny } = clientToNorm(e.clientX, e.clientY);
        const y1 = Math.min(session.startNormY, ny);
        const x1 = Math.min(session.startNormX, nx);
        const y2 = Math.max(session.startNormY, ny);
        const x2 = Math.max(session.startNormX, nx);

        if (y2 - y1 >= MIN_BBOX_SIZE && x2 - x1 >= MIN_BBOX_SIZE) {
          const finalBBox = normalizeBBox([y1, x1, y2, x2], MIN_BBOX_SIZE);
          if (session.kind === 'question') {
            if (session.isDirectOcr && onAddDirectOcrQuestion) {
              onAddDirectOcrQuestion(finalBBox);
            } else {
              onAddManualQuestion(finalBBox);
            }
          } else if (session.questionTempId) {
            onAddFigure(session.questionTempId, finalBBox);
          }
          void haptics.notifySuccess();
          setDrawMode('none');
        }
      } else if (session.hasMoved && session.currentBBox && session.questionTempId) {
        // 同步刷写最终坐标到 DOM，杜绝拖回原位松手时因取消 rAF + React 跳过相同 props 更新而停在半途
        applyBBoxToElement(boxDomRefs.current.get(session.targetKey), session.currentBBox);
        if (session.kind === 'question') {
          onUpdateQuestionBBox(session.questionTempId, session.currentBBox);
        } else if (session.figureId) {
          onUpdateFigureBBox(session.questionTempId, session.figureId, session.currentBBox);
        }
        if (session.action === 'resize') {
          void haptics.selection();
        }
      } else if (!session.hasMoved && session.action === 'move' && session.questionTempId) {
        void haptics.selection();
        onSelectQuestion(session.questionTempId);
        setActiveTarget({
          kind: session.kind,
          questionTempId: session.questionTempId,
          figureId: session.figureId,
        });

        if (session.kind === 'question') {
          // 轻点未勾选的题框本体时直接勾选存入；若按下前原本就是当前聚焦题且已勾选，再次轻点才取消勾选（防轻点已选未聚焦题框被误取消）
          const tapped = questions.find((item) => item.tempId === session.questionTempId);
          if (tapped && (!tapped.selected || Boolean(session.wasFocusedBeforeDown))) {
            onToggleQuestionSelected(tapped.tempId);
          }
        }
      }
    }

    detachWindowDragListeners();
    dragRef.current = null;
  };

  // 系统手势/浏览器滚动接管/来电中断指针：清理拖拽并复原原框位置，绝不提交半成品
  const handlePointerCancel = (e: ReactPointerEvent<HTMLElement>) => {
    const session = dragRef.current;
    if (!session || session.pointerId !== e.pointerId) return;
    e.stopPropagation();

    safeReleasePointerCapture(e.currentTarget, e.pointerId);

    if (session.action !== 'draw' && session.hasMoved) {
      applyBBoxToElement(boxDomRefs.current.get(session.targetKey), session.originBBox);
    }
    hideOverlayVisuals();
    detachWindowDragListeners();
    dragRef.current = null;
  };

  windowPointerEndRef.current = (ev: PointerEvent) => {
    const session = dragRef.current;
    if (!session || session.pointerId !== ev.pointerId) return;
    detachWindowDragListeners();
    hideOverlayVisuals();
    if (!disabled && !streamingLayout) {
      if (session.action === 'draw') {
        const { nx, ny } = clientToNorm(ev.clientX, ev.clientY);
        const y1 = Math.min(session.startNormY, ny);
        const x1 = Math.min(session.startNormX, nx);
        const y2 = Math.max(session.startNormY, ny);
        const x2 = Math.max(session.startNormX, nx);
        if (y2 - y1 >= MIN_BBOX_SIZE && x2 - x1 >= MIN_BBOX_SIZE) {
          const finalBBox = normalizeBBox([y1, x1, y2, x2], MIN_BBOX_SIZE);
          if (session.kind === 'question') {
            if (session.isDirectOcr && onAddDirectOcrQuestion) {
              onAddDirectOcrQuestion(finalBBox);
            } else {
              onAddManualQuestion(finalBBox);
            }
          } else if (session.questionTempId) {
            onAddFigure(session.questionTempId, finalBBox);
          }
          void haptics.notifySuccess();
          setDrawMode('none');
        }
      } else if (session.hasMoved && session.currentBBox && session.questionTempId) {
        applyBBoxToElement(boxDomRefs.current.get(session.targetKey), session.currentBBox);
        if (session.kind === 'question') {
          onUpdateQuestionBBox(session.questionTempId, session.currentBBox);
        } else if (session.figureId) {
          onUpdateFigureBBox(session.questionTempId, session.figureId, session.currentBBox);
        }
      }
    }
    dragRef.current = null;
  };

  windowPointerCancelRef.current = (ev: PointerEvent | Event) => {
    const session = dragRef.current;
    if (!session) return;
    if ('pointerId' in ev && ev.pointerId !== session.pointerId) return;
    detachWindowDragListeners();
    if (session.action !== 'draw' && session.hasMoved) {
      applyBBoxToElement(boxDomRefs.current.get(session.targetKey), session.originBBox);
    }
    hideOverlayVisuals();
    dragRef.current = null;
  };

  // 画布容器严格贴合图片真实 naturalWidth / naturalHeight（回退传入的归一化宽高），杜绝亚像素漂移
  const effectiveW = naturalSize?.width ?? imageWidth;
  const effectiveH = naturalSize?.height ?? imageHeight;
  const aspectRatioStyle =
    effectiveW > 0 && effectiveH > 0
      ? { aspectRatio: `${effectiveW} / ${effectiveH}` }
      : undefined;

  return (
    <section aria-label={t('bbox.editorAria')} className="w-full space-y-2.5 px-4 pt-2">
      {/* 跟随手指自动避让的 2 倍局部放大镜（DOM 直绘、零全屏暗化闪烁） */}
      <div
        ref={lensWrapRef}
        aria-hidden="true"
        style={{ display: 'none' }}
        className="pointer-events-none fixed z-50 flex-col items-center gap-1.5"
      >
        <div className="lg-capsule relative p-1.5 shadow-[0_14px_34px_rgba(0,0,0,0.28)]">
          <div className="relative overflow-hidden rounded-full ring-2 ring-white/85 dark:ring-white/30">
            <canvas
              ref={lensCanvasRef}
              style={{ width: LENS_SIZE, height: LENS_SIZE }}
              className="block rounded-full"
            />
            <span className="absolute bottom-1.5 left-1/2 -translate-x-1/2 rounded-full bg-black/70 px-2 py-0.5 text-[11px] font-semibold text-white">
              2×
            </span>
          </div>
        </div>

        <div className="lg-capsule flex items-center gap-1.5 px-2.5 py-1 text-[11px] font-semibold text-[var(--lg-text)]">
          <span ref={lensDotRef} className="h-2 w-2 rounded-full bg-[var(--lg-accent)]" />
          <span ref={lensLabelRef} />
          <span
            ref={lensCoordRef}
            className="font-mono text-[11px] text-[var(--lg-text-secondary)]"
          />
        </div>
      </div>

      {/* 单行极简画布操作栏（去除占整行的图例文字行，把空间完全让给试卷原图） */}
      <div className="relative">
        <div className="no-scrollbar flex items-center justify-between gap-1.5 overflow-x-auto px-0.5 pb-0.5 pr-7">
          <div className="flex shrink-0 items-center gap-1.5">
            {onAddDirectOcrQuestion && (
              <button
                type="button"
                aria-pressed={drawMode === 'direct_ocr'}
                disabled={disabled || streamingLayout}
                onClick={() => {
                  void haptics.selection();
                  setDrawMode((prev) => (prev === 'direct_ocr' ? 'none' : 'direct_ocr'));
                }}
                className={`inline-flex min-h-[44px] shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-3 text-[12px] font-medium transition-all active:scale-95 disabled:opacity-40 ${
                  drawMode === 'direct_ocr'
                    ? 'bg-emerald-600 text-white'
                    : 'border border-[var(--lg-separator)] bg-[var(--lg-surface-secondary)] text-[var(--lg-text)]'
                }`}
              >
                <Zap className="h-3.5 w-3.5 shrink-0" />
                {drawMode === 'direct_ocr'
                  ? t('bbox.cancelDirectOcrDraw')
                  : t('bbox.directOcrDraw')}
              </button>
            )}

            {onMergeSelectedQuestions && (
              <button
                type="button"
                disabled={
                  disabled ||
                  streamingLayout ||
                  questions.filter((q) => q.selected).length < 2
                }
                onClick={() => {
                  void haptics.selection();
                  onMergeSelectedQuestions();
                }}
                className={`inline-flex min-h-[44px] shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-3 text-[12px] font-medium transition-all active:scale-95 disabled:opacity-40 ${
                  questions.filter((q) => q.selected).length >= 2
                    ? 'bg-[var(--lg-accent-fill)] text-white'
                    : 'border border-[var(--lg-separator)] bg-[var(--lg-surface-secondary)] text-[var(--lg-text-secondary)]'
                }`}
              >
                <Combine className="h-3.5 w-3.5 shrink-0" />
                {t('bbox.mergeSelected')}
              </button>
            )}

            <button
              type="button"
              aria-pressed={drawMode === 'question'}
              disabled={disabled || streamingLayout}
              onClick={() => {
                void haptics.selection();
                setDrawMode((prev) => (prev === 'question' ? 'none' : 'question'));
              }}
              className={`inline-flex min-h-[44px] shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-3 text-[12px] font-medium transition-all active:scale-95 disabled:opacity-40 ${
                drawMode === 'question'
                  ? 'bg-[var(--lg-accent-fill)] text-white'
                  : 'border border-[var(--lg-separator)] bg-[var(--lg-surface-secondary)] text-[var(--lg-accent)]'
              }`}
            >
              <PlusSquare className="h-3.5 w-3.5 shrink-0" />
              {drawMode === 'question' ? t('bbox.cancelDrawQuestion') : t('bbox.addQuestionBox')}
            </button>

            <button
              type="button"
              aria-pressed={drawMode === 'figure'}
              disabled={disabled || streamingLayout || questions.length === 0}
              onClick={() => {
                void haptics.selection();
                setDrawMode((prev) => (prev === 'figure' ? 'none' : 'figure'));
              }}
              className={`inline-flex min-h-[44px] shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-3 text-[12px] font-medium transition-all active:scale-95 disabled:opacity-40 ${
                drawMode === 'figure'
                  ? 'bg-[var(--lg-icon-orange)] text-white'
                  : 'border border-[var(--lg-separator)] bg-[var(--lg-surface-secondary)] text-[var(--lg-orange)]'
              }`}
            >
              <ImagePlus className="h-3.5 w-3.5 shrink-0" />
              {drawMode === 'figure' ? t('bbox.cancelDrawFigure') : t('bbox.addFigureBox')}
            </button>
          </div>

          <button
            type="button"
            onClick={() => setPencilModeEnabled((v) => !v)}
            aria-pressed={pencilModeEnabled}
            title={
              pencilModeEnabled
                ? t(
                    caps.isApplePlatform
                      ? 'responsiveWorkbench.pencilMode.enabledHint'
                      : 'responsiveWorkbench.stylusMode.enabledHint',
                  )
                : t(
                    caps.isApplePlatform
                      ? 'responsiveWorkbench.pencilMode.disabledHint'
                      : 'responsiveWorkbench.stylusMode.disabledHint',
                  )
            }
            className={`inline-flex min-h-[44px] shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-3 text-[12px] font-medium transition ${
              pencilModeEnabled
                ? 'bg-[var(--lg-accent-soft)] text-[var(--lg-accent)]'
                : 'text-[var(--lg-text-secondary)] hover:bg-[var(--lg-surface-secondary)]'
            }`}
          >
            <span>
              {t(
                caps.isApplePlatform
                  ? 'responsiveWorkbench.pencilMode.title'
                  : 'responsiveWorkbench.stylusMode.title',
              )}
            </span>
          </button>
        </div>
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-y-0 right-0 w-7 bg-gradient-to-l from-[var(--lg-bg)] to-transparent"
        />
      </div>
      {showOnnxLayoutOverlay && onnxLayoutBlocks && onnxLayoutBlocks.length > 0 && (
        <div className="px-0.5 text-[11px] tabular-nums text-[var(--lg-text-tertiary)]">
          {t('bbox.legendOnnxLayout', { count: onnxLayoutBlocks.length })}
        </div>
      )}
      {drawMode !== 'none' && (
        <div
          className="lg-banner items-center"
          data-tone={
            drawMode === 'direct_ocr'
              ? 'success'
              : drawMode === 'question'
                ? 'info'
                : 'warning'
          }
          role="status"
        >
          <span className="min-w-0 flex-1 font-medium">
            {drawMode === 'direct_ocr'
              ? t('bbox.drawingDirectOcrHint')
              : drawMode === 'question'
                ? t('bbox.drawingQuestionHint')
                : t('bbox.drawingFigureHint', { index: selectedQuestionIndex + 1 })}
          </span>
          <button
            type="button"
            onClick={() => setDrawMode('none')}
            aria-label={t('bbox.exitDrawAria')}
            className="inline-flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-full text-[var(--lg-text-secondary)] active:opacity-65"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {/* 原图工作区：全局禁止文本选中/iOS 长按拷贝弹窗，未拖拽态保留顺滑纵向滚图 */}
      <div className="bbox-no-callout relative w-full overflow-hidden rounded-[18px] border border-[var(--lg-card-border)] bg-black">
        <div
          ref={overlayRef}
          style={aspectRatioStyle}
          onPointerDown={handleOverlayPointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerEnd}
          onPointerCancel={handlePointerCancel}
          className={`bbox-no-callout relative w-full ${
            drawMode !== 'none' ? 'cursor-crosshair touch-none' : 'touch-pan-y'
          }`}
        >
          <img
            src={imageUrl}
            alt={t('bbox.imageAlt')}
            draggable={false}
            onLoad={(e) => {
              const el = e.currentTarget;
              if (el.naturalWidth > 0 && el.naturalHeight > 0) {
                setNaturalSize((prev) =>
                  prev &&
                  prev.width === el.naturalWidth &&
                  prev.height === el.naturalHeight
                    ? prev
                    : { width: el.naturalWidth, height: el.naturalHeight },
                );
              }
            }}
            className="bbox-no-callout pointer-events-none block h-full w-full object-fill"
          />

          {/* 端侧 ONNX 版面参考框调试层（默认关闭，不拦截触摸/拖拽事件） */}
          {showOnnxLayoutOverlay &&
            onnxLayoutBlocks &&
            onnxLayoutBlocks.length > 0 &&
            onnxLayoutBlocks.map((block, bIdx) => {
              const palette =
                ONNX_OVERLAY_STYLE_BY_CATEGORY[block.category] ??
                ONNX_OVERLAY_STYLE_BY_CATEGORY.other;
              return (
                <div
                  key={`onnx-${bIdx}-${block.classId}`}
                  aria-hidden="true"
                  style={bboxToPercentStyle(block.bbox)}
                  className={`pointer-events-none absolute z-[8] rounded-[4px] border border-dotted ${palette.border} ${palette.bg}`}
                >
                  <span
                    className={`absolute left-0 top-0 inline-block max-w-full truncate rounded-br-[4px] px-1 py-[1px] font-mono text-[9px] font-semibold leading-none text-white ${palette.badgeBg}`}
                  >
                    {palette.label} {Math.round(block.score * 100)}%
                  </span>
                </div>
              );
            })}

          {/* 全页题目选框：仅当前聚焦题显示 4 角手柄、4 条可拖边与删除按钮，未聚焦框体极简清爽 */}
          {questions.map((q, qIdx) => {
            const displayBBox = q.questionBBox;
            const isFocusedQuestion =
              !streamingLayout &&
              q.tempId === effectiveSelectedQuestionId &&
              activeTarget?.kind !== 'figure';
            const isChecked = q.selected;
            const showControls = isFocusedQuestion && !disabled && drawMode === 'none';

            const zIndexClass = isFocusedQuestion
              ? 'z-30'
              : isChecked
                ? 'z-[15]'
                : 'z-10';

            // 贴顶或贴右时将标签与删除按钮自动内翻，防止被 overflow-hidden 容器裁切
            const nearTop = displayBBox[0] < 65;
            const nearRight = displayBBox[3] > 940;
            const qKey = questionBoxKey(q.tempId);
            const qShortLabel = t('bbox.questionShort', { index: qIdx + 1 });

            return (
              <div
                key={q.tempId}
                ref={(node) => {
                  if (node) {
                    boxDomRefs.current.set(qKey, node);
                  } else {
                    boxDomRefs.current.delete(qKey);
                  }
                }}
                style={bboxToPercentStyle(displayBBox)}
                onPointerDown={(e) =>
                  handleBoxPointerDown(e, 'question', q.tempId, q.questionBBox, qShortLabel)
                }
                onPointerMove={handlePointerMove}
                onPointerUp={handlePointerEnd}
                onPointerCancel={handlePointerCancel}
                className={`bbox-no-callout absolute border-2 ${
                  streamingLayout ? 'bbox-stream-enter' : ''
                } ${isFocusedQuestion ? 'touch-none' : 'touch-pan-y'} ${zIndexClass} ${
                  drawMode !== 'none' ? 'pointer-events-none' : ''
                } ${
                  isChecked
                    ? isFocusedQuestion
                      ? 'border-solid border-[#007AFF] bg-[#007AFF]/14 shadow-[0_0_0_2px_rgba(0,122,255,0.34)]'
                      : 'border-solid border-[#007AFF]/85 bg-[#007AFF]/7'
                    : isFocusedQuestion
                      ? 'border-dashed border-slate-400 bg-slate-500/12 opacity-90 shadow-[0_0_0_2px_rgba(148,163,184,0.35)]'
                      : 'border-dashed border-slate-400/80 bg-slate-500/8 opacity-60'
                }`}
              >
                {/* 题号与勾选徽章（点击直接切换该题勾选状态，已标记题附带星标指示） */}
                <button
                  type="button"
                  disabled={disabled || streamingLayout}
                  aria-label={
                    isChecked
                      ? t('bbox.uncheckQuestionAria', { index: qIdx + 1 })
                      : t('bbox.checkQuestionAria', { index: qIdx + 1 })
                  }
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation();
                    if (disabled || streamingLayout) return;
                    onToggleQuestionSelected(q.tempId);
                  }}
                  className={`bbox-no-callout absolute z-30 flex items-center gap-1 whitespace-nowrap px-1.5 py-0.5 text-[11px] font-semibold leading-none text-white shadow-sm active:scale-95 ${
                    nearTop ? 'left-1 top-1 rounded-md' : '-top-5 left-0 rounded-t-md'
                  } ${isChecked ? 'bg-[var(--lg-accent-fill)]' : 'bg-slate-700/95'}`}
                >
                  <span
                    className={`inline-flex h-3 w-3 items-center justify-center rounded-[3px] border ${
                      isChecked
                        ? 'border-white/90 bg-white text-[var(--lg-accent-fill)]'
                        : 'border-white/70 bg-transparent text-transparent'
                    }`}
                  >
                    <Check className="h-2.5 w-2.5" strokeWidth={3} />
                  </span>
                  <span className="tabular-nums">{qShortLabel}</span>
                  {q.recognizing && (
                    <Loader2
                      aria-label={t('bbox.recognizingAria')}
                      className="h-2.5 w-2.5 animate-spin text-white/95"
                    />
                  )}
                  {q.isMarked && (
                    <Star
                      aria-label={t('bbox.markedAria')}
                      className="h-2.5 w-2.5 fill-amber-300 text-amber-300"
                    />
                  )}
                  {q.renderMode === 'crop_only' && (
                    <span className="rounded bg-white/20 px-1 py-0.5 text-[10px] font-medium">
                      {t('bbox.cropBadge')}
                    </span>
                  )}
                </button>

                {/* 仅当前聚焦题显示：右上角删除按钮（贴顶/贴右自动内翻） */}
                {showControls && (
                  <button
                    type="button"
                    aria-label={t('bbox.deleteQuestionBoxAria', { index: qIdx + 1 })}
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={(e) => {
                      e.stopPropagation();
                      void haptics.impactLight();
                      onDeleteQuestion(q.tempId);
                    }}
                    className={`bbox-no-callout absolute z-30 flex h-6 w-6 items-center justify-center rounded-full bg-[var(--lg-red-fill)] text-white shadow-md active:scale-90 after:absolute after:-inset-2.5 after:content-[''] ${
                      nearTop ? 'top-1' : '-top-6'
                    } ${nearRight ? 'right-1' : '-right-2.5'}`}
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                )}

                {/* 仅当前聚焦题显示：4 条可拖动边（24px 透明热区，z-[15] 低于四角） */}
                {showControls &&
                  EDGES.map(({ key, bandClass, barClass, cursorClass }) => (
                    <button
                      key={key}
                      type="button"
                      aria-label={t('bbox.dragQuestionAria', {
                        index: qIdx + 1,
                        handle: t(HANDLE_LABEL_KEYS[key]),
                      })}
                      onPointerDown={(e) =>
                        handleResizePointerDown(
                          e,
                          'question',
                          q.tempId,
                          key,
                          q.questionBBox,
                          qShortLabel,
                        )
                      }
                      onPointerMove={handlePointerMove}
                      onPointerUp={handlePointerEnd}
                      onPointerCancel={handlePointerCancel}
                      className={`bbox-no-callout absolute ${bandClass} ${cursorClass} z-[15] flex touch-none items-center justify-center`}
                    >
                      <span
                        className={`${barClass} shadow-sm ${
                          isChecked ? 'bg-[#007AFF]/80' : 'bg-slate-400/85'
                        }`}
                      />
                    </button>
                  ))}

                {/* 仅当前聚焦题显示：4 个大热区角点（44×44px 透明热区 + 14px 可视圆点，z-20 优先响应） */}
                {showControls &&
                  CORNERS.map(({ key, posClass, cursorClass }) => (
                    <button
                      key={key}
                      type="button"
                      aria-label={t('bbox.dragQuestionAria', {
                        index: qIdx + 1,
                        handle: t(HANDLE_LABEL_KEYS[key]),
                      })}
                      onPointerDown={(e) =>
                        handleResizePointerDown(
                          e,
                          'question',
                          q.tempId,
                          key,
                          q.questionBBox,
                          qShortLabel,
                        )
                      }
                      onPointerMove={handlePointerMove}
                      onPointerUp={handlePointerEnd}
                      onPointerCancel={handlePointerCancel}
                      className={`bbox-no-callout absolute ${posClass} ${cursorClass} z-20 flex h-11 w-11 -translate-x-1/2 -translate-y-1/2 touch-none items-center justify-center`}
                    >
                      <span
                        className={`h-3.5 w-3.5 rounded-full border-2 bg-white shadow ${
                          isChecked
                            ? 'border-[#007AFF] ring-2 ring-[#007AFF]/30'
                            : 'border-slate-400 ring-2 ring-slate-400/30'
                        }`}
                      />
                    </button>
                  ))}
              </div>
            );
          })}

          {/* 橙色虚线插图选框（点击聚焦后显示四边 + 四角大热区手柄） */}
          {questions.map((q, qIdx) =>
            q.figures.map((fig) => {
              const displayBBox = fig.bbox;
              const isFocusedFig =
                !streamingLayout &&
                activeTarget?.kind === 'figure' &&
                activeTarget.questionTempId === q.tempId &&
                activeTarget.figureId === fig.id;
              const showFigControls = isFocusedFig && !disabled && drawMode === 'none';
              const zIndexClass = isFocusedFig ? 'z-40' : 'z-[25]';
              const figNearTop = displayBBox[0] < 65;
              const figNearBottom = displayBBox[2] > 945;
              const nearQuestionTopLeft =
                displayBBox[0] - q.questionBBox[0] < 45 &&
                displayBBox[0] - q.questionBBox[0] > -45 &&
                displayBBox[1] - q.questionBBox[1] < 180 &&
                displayBBox[1] - q.questionBBox[1] > -60;
              const figRightCrowded =
                displayBBox[3] > 900 ||
                Math.abs(displayBBox[3] - q.questionBBox[3]) < 75;
              const figBadgePosClass = !nearQuestionTopLeft
                ? figNearTop
                  ? 'left-1 top-1 rounded-md'
                  : '-top-5 left-0 rounded-t-md'
                : !figRightCrowded
                  ? figNearTop
                    ? 'right-1 top-1 rounded-md'
                    : '-top-5 right-0 rounded-t-md'
                  : figNearBottom
                    ? 'bottom-1 left-1 rounded-md'
                    : '-bottom-5 left-0 rounded-b-md';
              const fKey = figureBoxKey(q.tempId, fig.id);
              const figDisplayLabel = formatFigureDisplayLabel(
                q.figures.indexOf(fig),
                q.figures.length,
                t,
              );
              const figLabelPrefix = t('bbox.figureLabel', {
                index: qIdx + 1,
                figId: figDisplayLabel,
              });

              return (
                <div
                  key={`${q.tempId}_${fig.id}`}
                  ref={(node) => {
                    if (node) {
                      boxDomRefs.current.set(fKey, node);
                    } else {
                      boxDomRefs.current.delete(fKey);
                    }
                  }}
                  style={bboxToPercentStyle(displayBBox)}
                  onPointerDown={(e) =>
                    handleBoxPointerDown(
                      e,
                      'figure',
                      q.tempId,
                      fig.bbox,
                      figLabelPrefix,
                      fig.id,
                    )
                  }
                  onPointerMove={handlePointerMove}
                  onPointerUp={handlePointerEnd}
                  onPointerCancel={handlePointerCancel}
                  className={`bbox-no-callout absolute border-[1.5px] border-dashed border-[#FF9500] bg-[#FF9500]/12 ${
                    isFocusedFig ? 'touch-none shadow-[0_0_0_1.5px_rgba(255,149,0,0.35)]' : 'touch-pan-y'
                  } ${zIndexClass} ${drawMode !== 'none' ? 'pointer-events-none' : ''}`}
                >
                  <div
                    className={`bbox-no-callout absolute z-30 flex items-center gap-1 whitespace-nowrap bg-[var(--lg-icon-orange)] px-1.5 py-0.5 text-[10.5px] font-medium leading-none text-white tabular-nums ${figBadgePosClass}`}
                  >
                    <span className="pointer-events-none">{figDisplayLabel}</span>
                    {showFigControls && (
                      <button
                        type="button"
                        aria-label={t('bbox.deleteFigureAria', { figId: figDisplayLabel })}
                        onPointerDown={(e) => e.stopPropagation()}
                        onClick={(e) => {
                          e.stopPropagation();
                          void haptics.impactLight();
                          onDeleteFigure(q.tempId, fig.id);
                        }}
                        className="relative ml-0.5 inline-flex h-4 w-4 items-center justify-center rounded-full bg-black/25 hover:bg-black/40 after:absolute after:-inset-3.5 after:content-['']"
                      >
                        <X className="h-2.5 w-2.5" />
                      </button>
                    )}
                  </div>

                  {showFigControls &&
                    EDGES.map(({ key, bandClass, barClass, cursorClass }) => (
                      <button
                        key={key}
                        type="button"
                        aria-label={t('bbox.dragFigureAria', {
                          figId: figDisplayLabel,
                          handle: t(HANDLE_LABEL_KEYS[key]),
                        })}
                        onPointerDown={(e) =>
                          handleResizePointerDown(
                            e,
                            'figure',
                            q.tempId,
                            key,
                            fig.bbox,
                            figLabelPrefix,
                            fig.id,
                          )
                        }
                        onPointerMove={handlePointerMove}
                        onPointerUp={handlePointerEnd}
                        onPointerCancel={handlePointerCancel}
                        className={`bbox-no-callout absolute ${bandClass} ${cursorClass} z-[15] flex touch-none items-center justify-center`}
                      >
                        <span className={`${barClass} bg-[#FF9500]/85`} />
                      </button>
                    ))}

                  {showFigControls &&
                    CORNERS.map(({ key, posClass, cursorClass }) => (
                      <button
                        key={key}
                        type="button"
                        aria-label={t('bbox.dragFigureAria', {
                          figId: figDisplayLabel,
                          handle: t(HANDLE_LABEL_KEYS[key]),
                        })}
                        onPointerDown={(e) =>
                          handleResizePointerDown(
                            e,
                            'figure',
                            q.tempId,
                            key,
                            fig.bbox,
                            figLabelPrefix,
                            fig.id,
                          )
                        }
                        onPointerMove={handlePointerMove}
                        onPointerUp={handlePointerEnd}
                        onPointerCancel={handlePointerCancel}
                        className={`bbox-no-callout absolute ${posClass} ${cursorClass} z-20 flex h-11 w-11 -translate-x-1/2 -translate-y-1/2 touch-none items-center justify-center`}
                      >
                        <span className="h-3 w-3 rounded-full border-[1.5px] border-[#FF9500] bg-white shadow-sm ring-1 ring-[#FF9500]/25" />
                      </button>
                    ))}
                </div>
              );
            }),
          )}

          {/* 手动拉框实时预览层（DOM Ref 直写，0 React 重渲染） */}
          <div
            ref={drawPreviewRef}
            style={{ display: 'none' }}
            className={`pointer-events-none absolute z-40 border-2 ${
              drawMode === 'figure'
                ? 'border-dashed border-[#FF9500] bg-[#FF9500]/20'
                : 'border-solid border-[#007AFF] bg-[#007AFF]/20'
            }`}
          />
        </div>
      </div>
    </section>
  );
}
