import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import { Check, Eraser, Loader2, RotateCcw, Undo2, X } from 'lucide-react';
import { LiquidSegmented } from '../../components/LiquidSegmented';
import { haptics } from '../../utils/haptics';

export interface MaskEraserModalProps {
  open: boolean;
  title: string;
  /** 自动裁剪净化后的基准底图（点击「重置原图」时还原此图） */
  baseBlob: Blob | null;
  /** 当前展示图（可能是之前已手擦过的图像，打开后可继续补擦） */
  initialBlob: Blob | null;
  onClose: () => void;
  /** 完成应用回调：返回涂抹后的 PNG Blob；若已重置为基准原图且未继续涂抹则返回 null */
  onApply: (erasedBlob: Blob | null) => void;
}

type BrushPreset = 'small' | 'medium' | 'large';

const BRUSH_PRESETS: ReadonlyArray<{
  key: BrushPreset;
  label: string;
  dotClass: string;
  ratio: number;
  minPx: number;
}> = [
  { key: 'small', label: '细', dotClass: 'h-2 w-2', ratio: 0.018, minPx: 8 },
  { key: 'medium', label: '中', dotClass: 'h-3 w-3', ratio: 0.036, minPx: 18 },
  { key: 'large', label: '粗', dotClass: 'h-4 w-4', ratio: 0.068, minPx: 34 },
];

const MAX_UNDO_STEPS = 20;

/**
 * 将 Blob 解码为 HTMLImageElement（加载完成立即释放临时 ObjectURL）
 */
function loadBlobAsImage(blob: Blob): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('画板加载图片失败'));
    };
    img.src = url;
  });
}

/**
 * 将 Canvas 导出为无损 PNG Blob
 */
function exportCanvasPng(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (blob && blob.size > 0) {
          resolve(blob);
        } else {
          reject(new Error('导出擦除图片失败'));
        }
      },
      'image/png',
    );
  });
}

export function MaskEraserModal({
  open,
  title,
  baseBlob,
  initialBlob,
  onClose,
  onApply,
}: MaskEraserModalProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const baseImgRef = useRef<HTMLImageElement | null>(null);
  const historyRef = useRef<ImageData[]>([]);
  const drawingRef = useRef<{
    pointerId: number;
    lastX: number;
    lastY: number;
  } | null>(null);

  const titleId = useId();
  const [brushPreset, setBrushPreset] = useState<BrushPreset>('medium');
  const [loading, setLoading] = useState(false);
  const [applying, setApplying] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [undoCount, setUndoCount] = useState(0);
  const [hasEdits, setHasEdits] = useState(false);
  const [resetToBase, setResetToBase] = useState(false);
  const [imgSize, setImgSize] = useState<{ width: number; height: number } | null>(null);
  const [cursorOverlay, setCursorOverlay] = useState<{
    x: number;
    y: number;
    diameter: number;
  } | null>(null);

  // 控制原生 <dialog> 打开与关闭，并在关闭时释放撤销栈与 Canvas 显存
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    if (open) {
      if (!dialog.open) {
        dialog.showModal();
      }
    } else {
      if (dialog.open) {
        dialog.close();
      }
      historyRef.current = [];
      baseImgRef.current = null;
      drawingRef.current = null;
      setUndoCount(0);
      setCursorOverlay(null);
      const canvas = canvasRef.current;
      if (canvas) {
        canvas.width = 0;
        canvas.height = 0;
      }
    }
  }, [open]);

  // 同步原生 Escape 关闭事件
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    const handleCancel = (e: Event) => {
      e.preventDefault();
      onClose();
    };

    dialog.addEventListener('cancel', handleCancel);
    return () => {
      dialog.removeEventListener('cancel', handleCancel);
    };
  }, [onClose]);

  // 打开弹窗时异步加载基准底图与初始图并渲染到原始分辨率 Canvas
  useEffect(() => {
    if (!open) return;
    const activeInitial = initialBlob ?? baseBlob;
    if (!activeInitial) {
      setLoadError('暂无可编辑图片，请稍候重试');
      return;
    }

    let cancelled = false;
    setLoading(true);
    setLoadError(null);
    setHasEdits(false);
    setResetToBase(false);
    historyRef.current = [];
    setUndoCount(0);

    void (async () => {
      try {
        const [loadedInitial, loadedBase] = await Promise.all([
          loadBlobAsImage(activeInitial),
          baseBlob && baseBlob !== activeInitial
            ? loadBlobAsImage(baseBlob)
            : Promise.resolve(null),
        ]);

        if (cancelled) return;

        const baseImage = loadedBase ?? loadedInitial;
        baseImgRef.current = baseImage;

        const canvas = canvasRef.current;
        if (!canvas) return;

        const width = loadedInitial.naturalWidth || loadedInitial.width;
        const height = loadedInitial.naturalHeight || loadedInitial.height;
        canvas.width = width;
        canvas.height = height;

        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        if (!ctx) {
          throw new Error('无法初始化画板上下文');
        }

        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, width, height);
        ctx.drawImage(loadedInitial, 0, 0, width, height);

        setImgSize({ width, height });
        setLoading(false);
      } catch (err) {
        if (cancelled) return;
        setLoading(false);
        setLoadError(err instanceof Error ? err.message : '加载图片失败');
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [open, baseBlob, initialBlob]);

  // 计算当前画笔在原图像素坐标系下的直径
  const getBrushWidthPx = useCallback((): number => {
    const preset =
      BRUSH_PRESETS.find((item) => item.key === brushPreset) ?? BRUSH_PRESETS[1];
    const maxEdge = imgSize ? Math.max(imgSize.width, imgSize.height) : 800;
    return Math.max(preset.minPx, Math.round(maxEdge * preset.ratio));
  }, [brushPreset, imgSize]);

  // 压入当前画布快照到撤销栈（上限 MAX_UNDO_STEPS 步）
  const pushUndoSnapshot = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas || canvas.width <= 0 || canvas.height <= 0) return;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return;

    const snapshot = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const nextStack = historyRef.current;
    nextStack.push(snapshot);
    if (nextStack.length > MAX_UNDO_STEPS) {
      nextStack.shift();
    }
    setUndoCount(nextStack.length);
  }, []);

  // 将指针客户端坐标换算到 Canvas 真实像素坐标及视觉预览坐标
  const mapPointerToCanvas = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas) return null;
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;

    const scaleX = canvas.width / rect.width;
    const scaleY = canvas.height / rect.height;
    const x = (e.clientX - rect.left) * scaleX;
    const y = (e.clientY - rect.top) * scaleY;
    const displayDiameter = getBrushWidthPx() / scaleX;

    return {
      x,
      y,
      displayX: e.clientX - rect.left,
      displayY: e.clientY - rect.top,
      displayDiameter: Math.max(6, displayDiameter),
    };
  };

  const handlePointerDown = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    if (loading || applying || loadError) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);

    const pos = mapPointerToCanvas(e);
    const canvas = canvasRef.current;
    if (!pos || !canvas) return;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return;

    pushUndoSnapshot();

    const brushWidth = getBrushWidthPx();
    ctx.save();
    ctx.fillStyle = '#ffffff';
    ctx.beginPath();
    ctx.arc(pos.x, pos.y, brushWidth / 2, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();

    drawingRef.current = {
      pointerId: e.pointerId,
      lastX: pos.x,
      lastY: pos.y,
    };
    setHasEdits(true);
    setResetToBase(false);
    setCursorOverlay({
      x: pos.displayX,
      y: pos.displayY,
      diameter: pos.displayDiameter,
    });
  };

  const handlePointerMove = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    const pos = mapPointerToCanvas(e);
    if (!pos) return;

    const session = drawingRef.current;
    if (!session) {
      if (e.pointerType === 'mouse' && !loading && !loadError) {
        setCursorOverlay({
          x: pos.displayX,
          y: pos.displayY,
          diameter: pos.displayDiameter,
        });
      }
      return;
    }

    if (session.pointerId !== e.pointerId) return;
    e.preventDefault();

    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return;

    ctx.save();
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = getBrushWidthPx();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.beginPath();
    ctx.moveTo(session.lastX, session.lastY);
    ctx.lineTo(pos.x, pos.y);
    ctx.stroke();
    ctx.restore();

    session.lastX = pos.x;
    session.lastY = pos.y;
    setCursorOverlay({
      x: pos.displayX,
      y: pos.displayY,
      diameter: pos.displayDiameter,
    });
  };

  const handlePointerEnd = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    const session = drawingRef.current;
    if (!session || session.pointerId !== e.pointerId) return;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    drawingRef.current = null;
    if (e.pointerType !== 'mouse') {
      setCursorOverlay(null);
    }
  };

  // 撤销上一步
  const handleUndo = () => {
    const stack = historyRef.current;
    const canvas = canvasRef.current;
    if (stack.length === 0 || !canvas) return;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return;

    void haptics.impactLight();
    const prevSnapshot = stack.pop();
    if (prevSnapshot) {
      ctx.putImageData(prevSnapshot, 0, 0);
    }
    setUndoCount(stack.length);
    setResetToBase(false);
    if (stack.length === 0) {
      setHasEdits(false);
    }
  };

  // 重置为自动净化基准原图（支持通过撤销恢复）
  const handleResetToBase = () => {
    const canvas = canvasRef.current;
    const baseImg = baseImgRef.current;
    if (!canvas || !baseImg) return;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return;

    void haptics.impactLight();
    pushUndoSnapshot();
    const width = baseImg.naturalWidth || baseImg.width;
    const height = baseImg.naturalHeight || baseImg.height;
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
      setImgSize({ width, height });
    }
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(baseImg, 0, 0, width, height);

    setHasEdits(true);
    setResetToBase(true);
  };

  // 完成并应用涂抹结果
  const handleApply = async () => {
    if (applying || loading) return;

    if (resetToBase) {
      void haptics.notifySuccess();
      onApply(null);
      onClose();
      return;
    }

    if (!hasEdits) {
      onClose();
      return;
    }

    const canvas = canvasRef.current;
    if (!canvas || canvas.width <= 0 || canvas.height <= 0) {
      onClose();
      return;
    }

    setApplying(true);
    try {
      const pngBlob = await exportCanvasPng(canvas);
      void haptics.notifySuccess();
      onApply(pngBlob);
      onClose();
    } catch (err) {
      void haptics.notifyWarning();
      setLoadError(err instanceof Error ? err.message : '保存擦除结果失败，请重试');
    } finally {
      setApplying(false);
    }
  };

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      className="lg-sheet m-auto h-[92dvh] max-h-[92dvh] w-[calc(100%-1rem)] max-w-2xl overflow-hidden p-0 text-[var(--lg-text)] overscroll-contain backdrop:overflow-hidden backdrop:bg-black/65 backdrop:backdrop-blur-md backdrop:overscroll-contain"
    >
      <div className="relative flex h-full flex-col">
        {/* 顶部悬浮液态玻璃标注顶栏 */}
        <header className="lg-bar z-10 flex shrink-0 items-center justify-between gap-2 border-x-0 border-t-0 px-4 py-3">
          <div className="flex min-w-0 items-center gap-2.5">
            <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[var(--lg-accent-soft)] text-[var(--lg-accent)]">
              <Eraser className="h-4 w-4" />
            </span>
            <div className="min-w-0">
              <h2 id={titleId} className="truncate text-[14px] font-semibold text-[var(--lg-text)]">
                {title}
              </h2>
              <p className="text-[11px] text-[var(--lg-text-secondary)]">
                手指涂抹即可用纯白遮盖残留黑笔/铅笔字迹
              </p>
            </div>
          </div>

          <button
            type="button"
            aria-label="关闭擦笔迹画板"
            onClick={() => {
              void haptics.impactLight();
              onClose();
            }}
            className="lg-pill-btn h-8 w-8 shrink-0 p-0"
          >
            <X className="h-4 w-4" />
          </button>
        </header>

        {/* 中间画布工作区（柔和点阵底色，清晰辨别纯白纸面边界） */}
        <div
          className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden bg-[#DDE3EE] p-4 pb-24 dark:bg-[#0B0E15]"
          style={{
            backgroundImage:
              'radial-gradient(circle, rgba(100,116,139,0.28) 1px, transparent 1px)',
            backgroundSize: '14px 14px',
          }}
        >
          {loading && (
            <div className="flex flex-col items-center gap-2 text-[12px] text-[var(--lg-text-secondary)]">
              <Loader2 className="h-5 w-5 animate-spin text-[var(--lg-accent)]" />
              <span>正在加载高清裁剪图...</span>
            </div>
          )}

          {loadError && !loading && (
            <div className="rounded-2xl border border-[var(--lg-red)]/30 bg-[var(--lg-red-soft)] px-4 py-3 text-[12px] font-medium text-[var(--lg-red)]">
              {loadError}
            </div>
          )}

          <div
            className={`relative flex max-h-full max-w-full items-center justify-center ${
              loading || loadError ? 'hidden' : ''
            }`}
          >
            <canvas
              ref={canvasRef}
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={handlePointerEnd}
              onPointerCancel={handlePointerEnd}
              onPointerLeave={() => {
                if (!drawingRef.current) setCursorOverlay(null);
              }}
              className="block max-h-[calc(92dvh-13.5rem)] max-w-full cursor-crosshair touch-none select-none rounded-2xl border border-slate-300/80 bg-white shadow-xl"
            />

            {/* 实时画笔范围预览圈 */}
            {cursorOverlay && (
              <div
                aria-hidden="true"
                style={{
                  left: cursorOverlay.x,
                  top: cursorOverlay.y,
                  width: cursorOverlay.diameter,
                  height: cursorOverlay.diameter,
                }}
                className="pointer-events-none absolute -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-[var(--lg-accent)] bg-white/75 shadow-sm"
              />
            )}
          </div>

          {/* 底部 iOS 标注意风格悬浮液态玻璃画笔胶囊 */}
          <footer className="pointer-events-none absolute inset-x-3 bottom-3 z-20 flex justify-center">
            <div className="lg-capsule pointer-events-auto flex w-full max-w-lg flex-wrap items-center justify-between gap-2 px-2.5 py-2">
              {/* 纯白画笔粗细滑动分段器 */}
              <div className="w-[152px] shrink-0">
                <LiquidSegmented<BrushPreset>
                  ariaLabel="选择白笔粗细"
                  size="xs"
                  value={brushPreset}
                  onChange={setBrushPreset}
                  options={BRUSH_PRESETS.map((preset) => ({
                    value: preset.key,
                    label: preset.label,
                    icon: (
                      <span
                        className={`inline-block rounded-full border border-current bg-white ${preset.dotClass}`}
                      />
                    ),
                  }))}
                />
              </div>

              {/* 撤销 + 重置原图 + 完成应用 */}
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={undoCount === 0 || loading || applying}
                  onClick={handleUndo}
                  title="撤销上一步"
                  aria-label="撤销"
                  className="lg-pill-btn h-8 px-2.5 text-[11px] font-medium"
                >
                  <Undo2 className="h-3.5 w-3.5" />
                  <span>{undoCount > 0 ? undoCount : '撤销'}</span>
                </button>

                <button
                  type="button"
                  disabled={loading || applying || Boolean(loadError)}
                  onClick={handleResetToBase}
                  title="重置为基准原图"
                  aria-label="重置原图"
                  className="lg-pill-btn h-8 px-2.5 text-[11px] font-medium"
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                  <span>重置</span>
                </button>

                <button
                  type="button"
                  disabled={loading || applying || Boolean(loadError)}
                  onClick={() => void handleApply()}
                  className="lg-primary-pill h-8 px-3.5 text-[12px] font-semibold"
                >
                  {applying ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Check className="h-3.5 w-3.5" />
                  )}
                  <span>{applying ? '保存中' : '完成'}</span>
                </button>
              </div>
            </div>
          </footer>
        </div>
      </div>
    </dialog>
  );
}
