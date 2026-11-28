import { useEffect, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import {
  Check,
  Crop,
  ImagePlus,
  Loader2,
  PlusSquare,
  Sparkles,
  Star,
  Trash2,
  X,
} from 'lucide-react';
import type { BBox } from '../../types/schema';
import { haptics } from '../../utils/haptics';
import type { DraftQuestion } from './types';
import { clampCoord1000, normalizeBBox } from './types';

export interface BBoxEditorProps {
  imageUrl: string;
  imageWidth: number;
  imageHeight: number;
  questions: DraftQuestion[];
  selectedQuestionId: string | null;
  disabled?: boolean;
  onSelectQuestion: (tempId: string) => void;
  onToggleQuestionSelected: (tempId: string) => void;
  onUpdateQuestionBBox: (tempId: string, bbox: BBox) => void;
  onDeleteQuestion: (tempId: string) => void;
  onAddManualQuestion: (bbox: BBox) => void;
  onAddFigure: (questionTempId: string, bbox: BBox) => void;
  onUpdateFigureBBox: (questionTempId: string, figureId: string, bbox: BBox) => void;
  onDeleteFigure: (questionTempId: string, figureId: string) => void;
  onSetRenderMode: (tempId: string, mode: 'hybrid' | 'crop_only') => void;
  onReRecognizeQuestion: (tempId: string) => void;
}

type CornerKey = 'nw' | 'ne' | 'sw' | 'se';
type DrawMode = 'none' | 'question' | 'figure';

interface ActiveTarget {
  kind: 'question' | 'figure';
  questionTempId: string;
  figureId?: string;
}

interface DragSession {
  pointerId: number;
  action: 'resize' | 'move' | 'draw';
  kind: 'question' | 'figure';
  questionTempId?: string;
  figureId?: string;
  corner?: CornerKey;
  labelPrefix: string;
  startNormX: number;
  startNormY: number;
  originBBox: BBox;
  currentBBox: BBox | null;
  hasMoved: boolean;
}

interface DraftEditState {
  kind: 'question' | 'figure';
  questionTempId: string;
  figureId?: string;
  bbox: BBox;
}

interface MagnifierState {
  normX: number;
  normY: number;
  bbox: BBox;
  kind: 'question' | 'figure';
  label: string;
}

const MIN_BBOX_SIZE = 18;
const LENS_SIZE = 144;
const LENS_ZOOM = 2;

const CORNER_LABELS: Record<CornerKey, string> = {
  nw: '左上角',
  ne: '右上角',
  sw: '左下角',
  se: '右下角',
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

function bboxToPercentStyle(bbox: BBox) {
  const [ymin, xmin, ymax, xmax] = bbox;
  return {
    top: `${ymin / 10}%`,
    left: `${xmin / 10}%`,
    height: `${Math.max(0.5, (ymax - ymin) / 10)}%`,
    width: `${Math.max(0.5, (xmax - xmin) / 10)}%`,
  };
}

export function BBoxEditor({
  imageUrl,
  imageWidth,
  imageHeight,
  questions,
  selectedQuestionId,
  disabled = false,
  onSelectQuestion,
  onToggleQuestionSelected,
  onUpdateQuestionBBox,
  onDeleteQuestion,
  onAddManualQuestion,
  onAddFigure,
  onUpdateFigureBBox,
  onDeleteFigure,
  onSetRenderMode,
  onReRecognizeQuestion,
}: BBoxEditorProps) {
  const overlayRef = useRef<HTMLDivElement | null>(null);
  const lensCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const decodedImgRef = useRef<HTMLImageElement | null>(null);
  const dragRef = useRef<DragSession | null>(null);

  const [drawMode, setDrawMode] = useState<DrawMode>('none');
  const [drawingBBox, setDrawingBBox] = useState<BBox | null>(null);
  // 拖拽/缩放期间仅更新本地 draftEdit，松手再回调父组件，消除 60Hz 重渲染卡顿
  const [draftEdit, setDraftEdit] = useState<DraftEditState | null>(null);
  const [activeTarget, setActiveTarget] = useState<ActiveTarget | null>(null);
  const [magnifier, setMagnifier] = useState<MagnifierState | null>(null);
  const [imgReady, setImgReady] = useState(false);
  const [naturalSize, setNaturalSize] = useState<{ width: number; height: number } | null>(null);

  // 预加载原图到内存 HTMLImageElement，供 2x 局部放大镜 Canvas 零延迟绘制
  useEffect(() => {
    setImgReady(false);
    setNaturalSize(null);
    const img = new Image();
    img.onload = () => {
      decodedImgRef.current = img;
      if (img.naturalWidth > 0 && img.naturalHeight > 0) {
        setNaturalSize({ width: img.naturalWidth, height: img.naturalHeight });
      }
      setImgReady(true);
    };
    img.src = imageUrl;
    return () => {
      decodedImgRef.current = null;
    };
  }, [imageUrl]);

  // 同步外部选中的题目 ID
  const effectiveSelectedQuestionId =
    selectedQuestionId && questions.some((q) => q.tempId === selectedQuestionId)
      ? selectedQuestionId
      : questions[0]?.tempId ?? null;

  const selectedQuestionIndex = questions.findIndex(
    (q) => q.tempId === effectiveSelectedQuestionId,
  );
  const selectedQuestion =
    selectedQuestionIndex >= 0 ? questions[selectedQuestionIndex] : null;

  // 若题目清空或进入禁用态，自动退出补画模式并中断未完成拖拽
  useEffect(() => {
    if (disabled) {
      setDrawMode('none');
      dragRef.current = null;
      setDraftEdit(null);
      setDrawingBBox(null);
      setMagnifier(null);
    } else if (drawMode === 'figure' && questions.length === 0) {
      setDrawMode('none');
    }
  }, [disabled, drawMode, questions.length]);

  // 将屏幕坐标转换为 0-1000 归一化图片坐标
  const clientToNorm = (clientX: number, clientY: number): { nx: number; ny: number } => {
    const el = overlayRef.current;
    if (!el) return { nx: 0, ny: 0 };
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return { nx: 0, ny: 0 };
    const nx = clampCoord1000(((clientX - rect.left) / rect.width) * 1000);
    const ny = clampCoord1000(((clientY - rect.top) / rect.height) * 1000);
    return { nx, ny };
  };

  // 实时绘制顶部 2 倍局部放大镜与十字准星
  useEffect(() => {
    if (!magnifier || !imgReady) return;
    const canvas = lensCanvasRef.current;
    const img = decodedImgRef.current;
    const overlayEl = overlayRef.current;
    if (!canvas || !img) return;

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

    // 绘制浅灰底色，边缘外区域清晰可辨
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

    const centerImgX = (magnifier.normX / 1000) * img.naturalWidth;
    const centerImgY = (magnifier.normY / 1000) * img.naturalHeight;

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

    // 叠加绘制当前拖拽选框的真实边界线
    const [bYmin, bXmin, bYmax, bXmax] = magnifier.bbox;
    const boxLeft = (((bXmin / 1000) * img.naturalWidth - rawSrcLeft) / srcW) * LENS_SIZE;
    const boxTop = (((bYmin / 1000) * img.naturalHeight - rawSrcTop) / srcH) * LENS_SIZE;
    const boxRight = (((bXmax / 1000) * img.naturalWidth - rawSrcLeft) / srcW) * LENS_SIZE;
    const boxBottom = (((bYmax / 1000) * img.naturalHeight - rawSrcTop) / srcH) * LENS_SIZE;

    ctx.save();
    ctx.strokeStyle = magnifier.kind === 'question' ? '#007AFF' : '#FF9500';
    ctx.lineWidth = 2;
    if (magnifier.kind === 'figure') {
      ctx.setLineDash([6, 4]);
    }
    ctx.strokeRect(boxLeft, boxTop, boxRight - boxLeft, boxBottom - boxTop);
    ctx.restore();

    // 高对比度中心十字准星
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
  }, [magnifier, imgReady]);

  // 角点拖拽开始（单指锁定，触发原生轻触感）
  const handleCornerPointerDown = (
    e: ReactPointerEvent<HTMLButtonElement>,
    kind: 'question' | 'figure',
    questionTempId: string,
    corner: CornerKey,
    originBBox: BBox,
    labelPrefix: string,
    figureId?: string,
  ) => {
    if (disabled || drawMode !== 'none' || dragRef.current !== null) return;
    e.stopPropagation();
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);

    void haptics.impactLight();
    onSelectQuestion(questionTempId);
    setActiveTarget({ kind, questionTempId, figureId });

    const { nx, ny } = clientToNorm(e.clientX, e.clientY);
    dragRef.current = {
      pointerId: e.pointerId,
      action: 'resize',
      kind,
      questionTempId,
      figureId,
      corner,
      labelPrefix,
      startNormX: nx,
      startNormY: ny,
      originBBox,
      currentBBox: null,
      hasMoved: false,
    };

    const anchorY = corner === 'nw' || corner === 'ne' ? originBBox[0] : originBBox[2];
    const anchorX = corner === 'nw' || corner === 'sw' ? originBBox[1] : originBBox[3];
    setMagnifier({
      normX: anchorX,
      normY: anchorY,
      bbox: originBBox,
      kind,
      label: `${labelPrefix} · ${CORNER_LABELS[corner]}`,
    });
  };

  // 框体整体移动开始（单指锁定）
  const handleBoxPointerDown = (
    e: ReactPointerEvent<HTMLDivElement>,
    kind: 'question' | 'figure',
    questionTempId: string,
    originBBox: BBox,
    labelPrefix: string,
    figureId?: string,
  ) => {
    if (disabled || drawMode !== 'none' || dragRef.current !== null) return;
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);

    void haptics.selection();
    onSelectQuestion(questionTempId);
    setActiveTarget({ kind, questionTempId, figureId });

    const { nx, ny } = clientToNorm(e.clientX, e.clientY);
    dragRef.current = {
      pointerId: e.pointerId,
      action: 'move',
      kind,
      questionTempId,
      figureId,
      labelPrefix,
      startNormX: nx,
      startNormY: ny,
      originBBox,
      currentBBox: null,
      hasMoved: false,
    };
  };

  // 手动补画新框开始（单指锁定）
  const handleOverlayPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (disabled || drawMode === 'none' || dragRef.current !== null) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);

    void haptics.impactLight();
    const { nx, ny } = clientToNorm(e.clientX, e.clientY);
    const kind = drawMode === 'figure' ? 'figure' : 'question';
    const initialBBox: BBox = [ny, nx, ny, nx];
    const labelPrefix = kind === 'question' ? '补画题框' : '补画插图框';

    dragRef.current = {
      pointerId: e.pointerId,
      action: 'draw',
      kind,
      questionTempId: effectiveSelectedQuestionId ?? undefined,
      labelPrefix,
      startNormX: nx,
      startNormY: ny,
      originBBox: initialBBox,
      currentBBox: initialBBox,
      hasMoved: false,
    };

    setDrawingBBox(initialBBox);
    setMagnifier({
      normX: nx,
      normY: ny,
      bbox: initialBBox,
      kind,
      label: `${labelPrefix} · 起点`,
    });
  };

  // 统一处理拖拽过程（仅更新本地 draftEdit，松手再通知父组件）
  const handlePointerMove = (e: ReactPointerEvent<HTMLElement>) => {
    const session = dragRef.current;
    if (!session || session.pointerId !== e.pointerId) return;
    e.stopPropagation();

    const { nx, ny } = clientToNorm(e.clientX, e.clientY);

    if (session.action === 'resize' && session.corner && session.questionTempId) {
      const [oy1, ox1, oy2, ox2] = session.originBBox;
      let y1 = oy1;
      let x1 = ox1;
      let y2 = oy2;
      let x2 = ox2;

      switch (session.corner) {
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
      }

      const nextBBox: BBox = [
        clampCoord1000(y1),
        clampCoord1000(x1),
        clampCoord1000(y2),
        clampCoord1000(x2),
      ];
      session.hasMoved = true;
      session.currentBBox = nextBBox;

      setDraftEdit({
        kind: session.kind,
        questionTempId: session.questionTempId,
        figureId: session.figureId,
        bbox: nextBBox,
      });

      const lensY = session.corner === 'nw' || session.corner === 'ne' ? nextBBox[0] : nextBBox[2];
      const lensX = session.corner === 'nw' || session.corner === 'sw' ? nextBBox[1] : nextBBox[3];
      setMagnifier({
        normX: lensX,
        normY: lensY,
        bbox: nextBBox,
        kind: session.kind,
        label: `${session.labelPrefix} · ${CORNER_LABELS[session.corner]}`,
      });
      return;
    }

    if (session.action === 'move' && session.questionTempId) {
      const dx = nx - session.startNormX;
      const dy = ny - session.startNormY;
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

      setDraftEdit({
        kind: session.kind,
        questionTempId: session.questionTempId,
        figureId: session.figureId,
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
      setDrawingBBox(nextBBox);
      setMagnifier({
        normX: nx,
        normY: ny,
        bbox: nextBBox,
        kind: session.kind,
        label: `${session.labelPrefix} · 拖拉框选`,
      });
    }
  };

  // 结束拖拽或完成拉框（松手时统一将最终坐标提交给父组件）
  const handlePointerEnd = (e: ReactPointerEvent<HTMLElement>) => {
    const session = dragRef.current;
    if (!session || session.pointerId !== e.pointerId) return;
    e.stopPropagation();

    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }

    if (!disabled) {
      if (session.action === 'draw') {
        const { nx, ny } = clientToNorm(e.clientX, e.clientY);
        const y1 = Math.min(session.startNormY, ny);
        const x1 = Math.min(session.startNormX, nx);
        const y2 = Math.max(session.startNormY, ny);
        const x2 = Math.max(session.startNormX, nx);

        if (y2 - y1 >= MIN_BBOX_SIZE && x2 - x1 >= MIN_BBOX_SIZE) {
          const finalBBox = normalizeBBox([y1, x1, y2, x2], MIN_BBOX_SIZE);
          if (session.kind === 'question') {
            onAddManualQuestion(finalBBox);
          } else if (session.questionTempId) {
            onAddFigure(session.questionTempId, finalBBox);
          }
          void haptics.notifySuccess();
          setDrawMode('none');
        }
        setDrawingBBox(null);
      } else if (session.hasMoved && session.currentBBox && session.questionTempId) {
        if (session.kind === 'question') {
          onUpdateQuestionBBox(session.questionTempId, session.currentBBox);
        } else if (session.figureId) {
          onUpdateFigureBBox(session.questionTempId, session.figureId, session.currentBBox);
        }
        if (session.action === 'resize') {
          void haptics.selection();
        }
      } else if (
        !session.hasMoved &&
        session.action === 'move' &&
        session.kind === 'question' &&
        session.questionTempId
      ) {
        // 轻点未勾选的题框本体时直接勾选存入；若原本已是当前聚焦题且已勾选，轻点切换勾选态
        const tapped = questions.find((item) => item.tempId === session.questionTempId);
        if (tapped && (!tapped.selected || tapped.tempId === effectiveSelectedQuestionId)) {
          onToggleQuestionSelected(tapped.tempId);
        }
      }
    } else {
      setDrawingBBox(null);
    }

    dragRef.current = null;
    setDraftEdit(null);
    setMagnifier(null);
  };

  // 系统手势/来电/浏览器中断指针：仅清理拖拽与预览状态，绝不将半成品框体提交给父组件
  const handlePointerCancel = (e: ReactPointerEvent<HTMLElement>) => {
    const session = dragRef.current;
    if (!session || session.pointerId !== e.pointerId) return;
    e.stopPropagation();

    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }

    dragRef.current = null;
    setDraftEdit(null);
    setDrawingBBox(null);
    setMagnifier(null);
  };

  // 画布容器严格贴合图片真实 naturalWidth / naturalHeight（回退传入的归一化宽高），杜绝亚像素漂移
  const effectiveW = naturalSize?.width ?? imageWidth;
  const effectiveH = naturalSize?.height ?? imageHeight;
  const aspectRatioStyle =
    effectiveW > 0 && effectiveH > 0
      ? { aspectRatio: `${effectiveW} / ${effectiveH}` }
      : undefined;

  return (
    <section aria-label="原图选框编辑器" className="w-full space-y-2.5 px-3.5 pt-2">
      {/* 顶部悬浮 2 倍圆形液态玻璃局部放大镜（拖动角点或手动拉框时实时显示） */}
      {magnifier && (
        <div
          aria-hidden="true"
          className="pointer-events-none fixed left-1/2 top-[calc(env(safe-area-inset-top)+0.75rem)] z-50 flex -translate-x-1/2 flex-col items-center gap-2"
        >
          {/* 圆形光学液态玻璃镜框 */}
          <div className="lg-capsule relative p-1.5 shadow-[0_18px_42px_rgba(0,0,0,0.34)]">
            <div className="relative overflow-hidden rounded-full ring-2 ring-white/85 dark:ring-white/30">
              <canvas
                ref={lensCanvasRef}
                style={{ width: LENS_SIZE, height: LENS_SIZE }}
                className="block rounded-full"
              />
              {/* 顶部镜面玻璃弧形反光 */}
              <div
                className="pointer-events-none absolute inset-0 rounded-full"
                style={{
                  background:
                    'linear-gradient(155deg, rgba(255,255,255,0.38) 0%, rgba(255,255,255,0.04) 36%, transparent 60%)',
                }}
              />
              <span className="absolute bottom-2 left-1/2 -translate-x-1/2 rounded-full bg-black/65 px-2 py-0.5 text-[10px] font-semibold text-white backdrop-blur-sm">
                2×
              </span>
            </div>
          </div>

          {/* 坐标与角点液态玻璃信息胶囊 */}
          <div className="lg-capsule flex items-center gap-1.5 px-3 py-1 text-[11px] font-semibold text-[var(--lg-text)]">
            <span
              className={`h-2 w-2 rounded-full ${
                magnifier.kind === 'question'
                  ? 'bg-[var(--lg-accent)]'
                  : 'bg-[var(--lg-orange)]'
              }`}
            />
            <span>{magnifier.label}</span>
            <span className="font-mono text-[10px] text-[var(--lg-text-secondary)]">
              ({magnifier.normX}, {magnifier.normY})
            </span>
          </div>
        </div>
      )}

      {/* 顶部图例 + 补画题框 / 补画插图框液态玻璃条 */}
      <div className="lg-bar flex flex-wrap items-center justify-between gap-2 rounded-full px-3.5 py-2">
        <div className="flex flex-wrap items-center gap-2.5 text-[11px] font-medium text-[var(--lg-text-secondary)]">
          <span className="inline-flex items-center gap-1">
            <span className="inline-block h-2.5 w-3.5 rounded-[4px] border-2 border-[#007AFF] bg-[#007AFF]/15" />
            已选
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="inline-block h-2.5 w-3.5 rounded-[4px] border-2 border-dashed border-slate-400 bg-slate-400/10" />
            未选
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="inline-block h-2.5 w-3.5 rounded-[4px] border-2 border-dashed border-[#FF9500] bg-[#FF9500]/15" />
            插图
          </span>
        </div>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            disabled={disabled}
            onClick={() => {
              void haptics.selection();
              setDrawMode((prev) => (prev === 'question' ? 'none' : 'question'));
            }}
            className={`inline-flex h-7 items-center gap-1 rounded-full px-2.5 text-[11px] font-semibold transition-all active:scale-95 disabled:opacity-40 ${
              drawMode === 'question'
                ? 'bg-[var(--lg-accent)] text-white shadow-sm'
                : 'bg-[var(--lg-accent-soft)] text-[var(--lg-accent)]'
            }`}
          >
            <PlusSquare className="h-3.5 w-3.5" />
            {drawMode === 'question' ? '取消补画' : '+ 题框'}
          </button>

          <button
            type="button"
            disabled={disabled || questions.length === 0}
            onClick={() => {
              void haptics.selection();
              setDrawMode((prev) => (prev === 'figure' ? 'none' : 'figure'));
            }}
            className={`inline-flex h-7 items-center gap-1 rounded-full px-2.5 text-[11px] font-semibold transition-all active:scale-95 disabled:opacity-40 ${
              drawMode === 'figure'
                ? 'bg-[var(--lg-orange)] text-white shadow-sm'
                : 'bg-[var(--lg-orange-soft)] text-[var(--lg-orange)]'
            }`}
          >
            <ImagePlus className="h-3.5 w-3.5" />
            {drawMode === 'figure' ? '取消插图' : '+ 插图框'}
          </button>
        </div>
      </div>

      {/* 手动补画提示胶囊 */}
      {drawMode !== 'none' && (
        <div
          className={`flex items-center justify-between rounded-2xl px-3.5 py-2 text-[12px] font-medium text-white shadow-sm ${
            drawMode === 'question' ? 'bg-[var(--lg-accent)]' : 'bg-[var(--lg-orange)]'
          }`}
        >
          <span>
            {drawMode === 'question'
              ? '请在下方原图上按住拖动，拉出新的错题蓝色框'
              : `请在下方原图上按住拖动，为「题 ${selectedQuestionIndex + 1}」补画橙色插图框`}
          </span>
          <button
            type="button"
            onClick={() => setDrawMode('none')}
            aria-label="退出补画模式"
            className="rounded-full p-1 hover:bg-white/20"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {/* 原图工作区（普通浏览默认 touch-pan-y 允许按住照片顺滑上下滚动；仅补画态启用 touch-none） */}
      <div className="relative w-full overflow-hidden rounded-[24px] border border-[var(--lg-card-border)] bg-slate-950 shadow-md">
        <div
          ref={overlayRef}
          style={aspectRatioStyle}
          onPointerDown={handleOverlayPointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerEnd}
          onPointerCancel={handlePointerCancel}
          className={`relative w-full select-none ${
            drawMode !== 'none' ? 'cursor-crosshair touch-none' : 'touch-pan-y'
          }`}
        >
          <img
            src={imageUrl}
            alt="拍摄的归一化原图"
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
            className="pointer-events-none block h-full w-full object-fill select-none"
          />

          {/* 全页题目选框：已勾选实线蓝框 vs 未勾选低透明度虚线灰框 */}
          {questions.map((q, qIdx) => {
            const displayBBox =
              draftEdit?.kind === 'question' && draftEdit.questionTempId === q.tempId
                ? draftEdit.bbox
                : q.questionBBox;
            const isFocusedQuestion = q.tempId === effectiveSelectedQuestionId;
            const isChecked = q.selected;
            const isFocusedBox =
              activeTarget?.kind === 'question' && activeTarget.questionTempId === q.tempId;
            const zIndexClass = isFocusedBox
              ? 'z-30'
              : isFocusedQuestion
                ? 'z-20'
                : isChecked
                  ? 'z-[15]'
                  : 'z-10';

            // 贴顶或贴右时将标签与删除按钮自动内翻，防止被 overflow-hidden 容器裁切
            const nearTop = displayBBox[0] < 65;
            const nearRight = displayBBox[3] > 940;

            return (
              <div
                key={q.tempId}
                style={bboxToPercentStyle(displayBBox)}
                onPointerDown={(e) =>
                  handleBoxPointerDown(e, 'question', q.tempId, q.questionBBox, `题 ${qIdx + 1}`)
                }
                onPointerMove={handlePointerMove}
                onPointerUp={handlePointerEnd}
                onPointerCancel={handlePointerCancel}
                className={`absolute touch-none select-none border-2 transition-all ${zIndexClass} ${
                  drawMode !== 'none' ? 'pointer-events-none' : ''
                } ${
                  isChecked
                    ? isFocusedQuestion
                      ? 'border-solid border-[#007AFF] bg-[#007AFF]/14 shadow-[0_0_0_2px_rgba(0,122,255,0.34)]'
                      : 'border-solid border-[#007AFF]/85 bg-[#007AFF]/7'
                    : isFocusedQuestion
                      ? 'border-dashed border-slate-400 bg-slate-500/12 opacity-85 shadow-[0_0_0_2px_rgba(148,163,184,0.35)]'
                      : 'border-dashed border-slate-400/80 bg-slate-500/8 opacity-60'
                }`}
              >
                {/* 题号与勾选徽章（点击直接切换该题勾选状态，已标记题附带星标指示） */}
                <button
                  type="button"
                  disabled={disabled}
                  aria-label={`${isChecked ? '取消勾选' : '勾选'}第 ${qIdx + 1} 题`}
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation();
                    if (disabled) return;
                    onToggleQuestionSelected(q.tempId);
                  }}
                  className={`absolute flex items-center gap-1 whitespace-nowrap px-1.5 py-0.5 text-[11px] font-semibold leading-none text-white shadow-sm active:scale-95 ${
                    nearTop ? 'left-1 top-1 rounded-md' : '-top-5 left-0 rounded-t-md'
                  } ${isChecked ? 'bg-[#007AFF]' : 'bg-slate-600/90'}`}
                >
                  <span
                    className={`inline-flex h-3 w-3 items-center justify-center rounded-[3px] border ${
                      isChecked
                        ? 'border-white/90 bg-white text-[#007AFF]'
                        : 'border-white/70 bg-transparent text-transparent'
                    }`}
                  >
                    <Check className="h-2.5 w-2.5" strokeWidth={3} />
                  </span>
                  <span>题 {qIdx + 1}</span>
                  {q.recognizing && (
                    <Loader2
                      aria-label="正在识字"
                      className="h-2.5 w-2.5 animate-spin text-white/95"
                    />
                  )}
                  {q.isMarked && (
                    <Star
                      aria-label="已检测圈画标记"
                      className="h-2.5 w-2.5 fill-amber-300 text-amber-300"
                    />
                  )}
                  {q.renderMode === 'crop_only' && (
                    <span className="rounded bg-white/20 px-1 py-0.5 text-[9px] font-normal">
                      裁剪
                    </span>
                  )}
                </button>

                {/* 右上角题框删除按钮（贴顶/贴右自动内翻） */}
                {drawMode === 'none' && !disabled && (
                  <button
                    type="button"
                    aria-label={`删除第 ${qIdx + 1} 题选框`}
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={(e) => {
                      e.stopPropagation();
                      void haptics.impactLight();
                      onDeleteQuestion(q.tempId);
                    }}
                    className={`absolute flex h-6 w-6 items-center justify-center rounded-full bg-[#FF3B30] text-white shadow-md active:scale-90 ${
                      nearTop ? 'top-1' : '-top-6'
                    } ${nearRight ? 'right-1' : '-right-2.5'}`}
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                )}

                {/* 四角拖拽手柄：32px × 32px 热区 */}
                {drawMode === 'none' &&
                  !disabled &&
                  CORNERS.map(({ key, posClass, cursorClass }) => (
                    <button
                      key={key}
                      type="button"
                      aria-label={`拖动题 ${qIdx + 1} ${CORNER_LABELS[key]}`}
                      onPointerDown={(e) =>
                        handleCornerPointerDown(
                          e,
                          'question',
                          q.tempId,
                          key,
                          q.questionBBox,
                          `题 ${qIdx + 1}`,
                        )
                      }
                      onPointerMove={handlePointerMove}
                      onPointerUp={handlePointerEnd}
                      onPointerCancel={handlePointerCancel}
                      className={`absolute ${posClass} ${cursorClass} z-10 flex h-8 w-8 -translate-x-1/2 -translate-y-1/2 touch-none items-center justify-center`}
                    >
                      <span
                        className={`h-3.5 w-3.5 rounded-full border-2 bg-white shadow ${
                          isChecked ? 'border-[#007AFF]' : 'border-slate-400'
                        } ${
                          isFocusedQuestion
                            ? isChecked
                              ? 'scale-110 ring-2 ring-[#007AFF]/35'
                              : 'scale-110 ring-2 ring-slate-400/35'
                            : ''
                        }`}
                      />
                    </button>
                  ))}
              </div>
            );
          })}

          {/* 橙色虚线插图选框 */}
          {questions.map((q, qIdx) =>
            q.figures.map((fig) => {
              const displayBBox =
                draftEdit?.kind === 'figure' &&
                draftEdit.questionTempId === q.tempId &&
                draftEdit.figureId === fig.id
                  ? draftEdit.bbox
                  : fig.bbox;
              const isFocusedFig =
                activeTarget?.kind === 'figure' &&
                activeTarget.questionTempId === q.tempId &&
                activeTarget.figureId === fig.id;
              const zIndexClass = isFocusedFig ? 'z-40' : 'z-[25]';
              const figNearTop = displayBBox[0] < 65;

              return (
                <div
                  key={`${q.tempId}_${fig.id}`}
                  style={bboxToPercentStyle(displayBBox)}
                  onPointerDown={(e) =>
                    handleBoxPointerDown(
                      e,
                      'figure',
                      q.tempId,
                      fig.bbox,
                      `题${qIdx + 1} ${fig.id}`,
                      fig.id,
                    )
                  }
                  onPointerMove={handlePointerMove}
                  onPointerUp={handlePointerEnd}
                  onPointerCancel={handlePointerCancel}
                  className={`absolute touch-none select-none border-2 border-dashed border-[#FF9500] bg-[#FF9500]/15 ${zIndexClass} ${
                    drawMode !== 'none' ? 'pointer-events-none' : ''
                  } ${isFocusedFig ? 'shadow-[0_0_0_2px_rgba(255,149,0,0.35)]' : ''}`}
                >
                  <div
                    className={`absolute flex items-center gap-1 whitespace-nowrap bg-[#FF9500] px-1.5 py-0.5 text-[10px] font-semibold leading-none text-white shadow-sm ${
                      figNearTop ? 'left-1 top-1 rounded-md' : '-top-5 left-0 rounded-t-md'
                    }`}
                  >
                    <span className="pointer-events-none">{fig.id}</span>
                    {drawMode === 'none' && !disabled && (
                      <button
                        type="button"
                        aria-label={`删除插图 ${fig.id}`}
                        onPointerDown={(e) => e.stopPropagation()}
                        onClick={(e) => {
                          e.stopPropagation();
                          void haptics.impactLight();
                          onDeleteFigure(q.tempId, fig.id);
                        }}
                        className="ml-0.5 inline-flex h-3.5 w-3.5 items-center justify-center rounded-full bg-black/20 hover:bg-black/35"
                      >
                        <X className="h-2.5 w-2.5" />
                      </button>
                    )}
                  </div>

                  {drawMode === 'none' &&
                    !disabled &&
                    CORNERS.map(({ key, posClass, cursorClass }) => (
                      <button
                        key={key}
                        type="button"
                        aria-label={`拖动插图 ${fig.id} ${CORNER_LABELS[key]}`}
                        onPointerDown={(e) =>
                          handleCornerPointerDown(
                            e,
                            'figure',
                            q.tempId,
                            key,
                            fig.bbox,
                            `题${qIdx + 1} ${fig.id}`,
                            fig.id,
                          )
                        }
                        onPointerMove={handlePointerMove}
                        onPointerUp={handlePointerEnd}
                        onPointerCancel={handlePointerCancel}
                        className={`absolute ${posClass} ${cursorClass} z-10 flex h-8 w-8 -translate-x-1/2 -translate-y-1/2 touch-none items-center justify-center`}
                      >
                        <span className="h-3 w-3 rounded-full border-2 border-[#FF9500] bg-white shadow" />
                      </button>
                    ))}
                </div>
              );
            }),
          )}

          {/* 手动拉框实时预览层 */}
          {drawingBBox && (
            <div
              style={bboxToPercentStyle(drawingBBox)}
              className={`pointer-events-none absolute z-40 border-2 ${
                drawMode === 'figure'
                  ? 'border-dashed border-[#FF9500] bg-[#FF9500]/20'
                  : 'border-solid border-[#007AFF] bg-[#007AFF]/20'
              }`}
            />
          )}
        </div>
      </div>

      {/* 底部选中题框悬浮液态玻璃工具胶囊 */}
      <div className="lg-bar rounded-[24px] px-3.5 py-2.5">
        {selectedQuestion ? (
          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 text-[12px] font-medium text-[var(--lg-text)]">
                <span className="inline-flex h-5 items-center rounded-full bg-[var(--lg-accent)] px-2 text-[11px] font-semibold text-white">
                  题 {selectedQuestionIndex + 1}
                </span>
                {selectedQuestion.isManual && (
                  <span className="rounded-full bg-[var(--lg-orange-soft)] px-2 py-0.5 text-[10px] font-semibold text-[var(--lg-orange)]">
                    手动补画
                  </span>
                )}
                <span className="text-[11px] text-[var(--lg-text-secondary)]">
                  拖动四角可微调边界
                </span>
              </div>

              <button
                type="button"
                disabled={disabled}
                onClick={() => {
                  void haptics.impactLight();
                  onDeleteQuestion(selectedQuestion.tempId);
                }}
                className="inline-flex items-center gap-1 rounded-full px-2 py-1 text-[11px] font-semibold text-[var(--lg-red)] active:bg-[var(--lg-red-soft)] disabled:opacity-40"
              >
                <Trash2 className="h-3.5 w-3.5" />
                删除
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={disabled}
                onClick={() => {
                  void haptics.selection();
                  onSetRenderMode(
                    selectedQuestion.tempId,
                    selectedQuestion.renderMode === 'crop_only' ? 'hybrid' : 'crop_only',
                  );
                }}
                className={`lg-pill-btn h-8 px-3 text-[11px] font-semibold ${
                  selectedQuestion.renderMode === 'crop_only'
                    ? 'text-[var(--lg-orange)]'
                    : 'text-[var(--lg-text)]'
                }`}
              >
                <Crop className="h-3.5 w-3.5" />
                {selectedQuestion.renderMode === 'crop_only'
                  ? '仅裁剪（点此切图文）'
                  : '切为仅裁剪'}
              </button>

              <button
                type="button"
                disabled={disabled || Boolean(selectedQuestion.recognizing)}
                onClick={() => {
                  void haptics.impactMedium();
                  onReRecognizeQuestion(selectedQuestion.tempId);
                }}
                className="lg-primary-pill h-8 px-3.5 text-[11px] font-semibold"
              >
                {selectedQuestion.recognizing ? (
                  <>
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    识别中...
                  </>
                ) : (
                  <>
                    <Sparkles className="h-3.5 w-3.5" />
                    AI 识别此题
                  </>
                )}
              </button>
            </div>

            {selectedQuestion.recognizeError && (
              <p className="rounded-xl bg-[var(--lg-red-soft)] px-2.5 py-1.5 text-[11px] font-medium text-[var(--lg-red)]">
                {selectedQuestion.recognizeError}
              </p>
            )}
          </div>
        ) : (
          <p className="py-0.5 text-center text-[12px] text-[var(--lg-text-secondary)]">
            暂无题框，点击上方「+ 题框」可在图上手动框选错题
          </p>
        )}
      </div>
    </section>
  );
}
