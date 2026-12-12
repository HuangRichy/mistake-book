import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import { Check, Eraser, Loader2, RotateCcw, Undo2, X } from 'lucide-react';
import { LiquidSegmented } from '../../components/LiquidSegmented';
import { t as translate, useI18n, type TranslationKey } from '../../i18n';
import { useBackHandler } from '../../utils/androidBack';
import { haptics } from '../../utils/haptics';
import { canvasToBlob } from '../../utils/imageProcessor';
import { useHideNativeTabBar } from '../../utils/nativeTabBar';
import { useIsTabActive } from '../../utils/tabActive';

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

interface StrokeCommand {
  points: Array<[number, number]>;
  width: number;
}

const BRUSH_PRESETS: ReadonlyArray<{
  key: BrushPreset;
  labelKey: TranslationKey;
  dotClass: string;
  ratio: number;
  minPx: number;
}> = [
  { key: 'small', labelKey: 'eraser.brush.small', dotClass: 'h-2 w-2', ratio: 0.018, minPx: 8 },
  { key: 'medium', labelKey: 'eraser.brush.medium', dotClass: 'h-3 w-3', ratio: 0.036, minPx: 18 },
  { key: 'large', labelKey: 'eraser.brush.large', dotClass: 'h-4 w-4', ratio: 0.068, minPx: 34 },
];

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
      reject(new Error(translate('eraser.loadError')));
    };
    img.src = url;
  });
}

/**
 * 在画布上下文中绘制单条矢量白色擦除笔画
 */
function paintStroke(ctx: CanvasRenderingContext2D, stroke: StrokeCommand): void {
  const { points, width } = stroke;
  if (points.length === 0) return;

  ctx.save();
  ctx.fillStyle = '#ffffff';
  ctx.strokeStyle = '#ffffff';
  ctx.lineWidth = width;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  if (points.length === 1) {
    ctx.beginPath();
    ctx.arc(points[0][0], points[0][1], width / 2, 0, Math.PI * 2);
    ctx.fill();
  } else {
    ctx.beginPath();
    ctx.moveTo(points[0][0], points[0][1]);
    for (let i = 1; i < points.length; i += 1) {
      ctx.lineTo(points[i][0], points[i][1]);
    }
    ctx.stroke();
  }
  ctx.restore();
}

export function MaskEraserModal({
  open,
  title,
  baseBlob,
  initialBlob,
  onClose,
  onApply,
}: MaskEraserModalProps) {
  const { t } = useI18n();
  const isTabActive = useIsTabActive();
  const effectiveOpen = open && isTabActive;
  useHideNativeTabBar(effectiveOpen);
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const workspaceRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const initialImgRef = useRef<HTMLImageElement | null>(null);
  const baseImgRef = useRef<HTMLImageElement | null>(null);

  // 轻量矢量笔画指令栈（< 50KB，支持无限步撤销，彻底替代 246MB 位图 ImageData 栈）
  const strokesRef = useRef<StrokeCommand[]>([]);
  const bgModeRef = useRef<'initial' | 'base'>('initial');
  const sessionIdRef = useRef(0);
  const drawingRef = useRef<{
    pointerId: number;
    stroke: StrokeCommand;
    lastX: number;
    lastY: number;
  } | null>(null);

  const titleId = useId();
  const [brushPreset, setBrushPreset] = useState<BrushPreset>('medium');
  const [loading, setLoading] = useState(false);
  const [applying, setApplying] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [undoCount, setUndoCount] = useState(0);
  const [hasEdits, setHasEdits] = useState(false);
  const [resetToBase, setResetToBase] = useState(false);
  const [imgSize, setImgSize] = useState<{ width: number; height: number } | null>(null);
  const [workspaceSize, setWorkspaceSize] = useState<{ width: number; height: number } | null>(
    null,
  );
  const [cursorOverlay, setCursorOverlay] = useState<{
    x: number;
    y: number;
    diameter: number;
  } | null>(null);

  // 立即中断当前按住中的笔画并释放指针捕获，防止多指边画边点撤销/重置/完成产生幽灵笔画
  const cancelActiveStroke = useCallback(() => {
    const active = drawingRef.current;
    if (active) {
      const canvas = canvasRef.current;
      if (canvas) {
        try {
          if (canvas.hasPointerCapture(active.pointerId)) {
            canvas.releasePointerCapture(active.pointerId);
          }
        } catch {
          // 忽略已失效的 pointerId
        }
      }
      drawingRef.current = null;
    }
    setCursorOverlay(null);
  }, []);

  // 按底图 + 矢量笔画栈全量重绘 Canvas（用于初始化、撤销与重置）
  const redrawCanvas = useCallback(
    (bgMode: 'initial' | 'base', strokes: ReadonlyArray<StrokeCommand>) => {
      const canvas = canvasRef.current;
      const activeBg = bgMode === 'base' ? baseImgRef.current : initialImgRef.current;
      if (!canvas || !activeBg) return;

      const width = activeBg.naturalWidth || activeBg.width;
      const height = activeBg.naturalHeight || activeBg.height;
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
        setImgSize({ width, height });
      }

      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, width, height);
      ctx.drawImage(activeBg, 0, 0, width, height);

      for (const stroke of strokes) {
        paintStroke(ctx, stroke);
      }
    },
    [],
  );

  // 控制原生 <dialog> 顶层显隐：受 useIsTabActive() 守卫，切换至后台 Tab 时立刻收起防串扰且不丢失已画笔迹
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    if (effectiveOpen) {
      if (!dialog.open) {
        dialog.showModal();
      }
    } else {
      if (dialog.open) {
        dialog.close();
      }
      cancelActiveStroke();
    }
  }, [effectiveOpen, cancelActiveStroke]);

  // 仅当业务态 open 真正关闭时递增 sessionId 并彻底释放矢量栈与 Canvas 显存
  useEffect(() => {
    sessionIdRef.current += 1;
    if (!open) {
      cancelActiveStroke();
      strokesRef.current = [];
      bgModeRef.current = 'initial';
      initialImgRef.current = null;
      baseImgRef.current = null;
      setApplying(false);
      setUndoCount(0);
      setSaveError(null);
      const canvas = canvasRef.current;
      if (canvas) {
        canvas.width = 0;
        canvas.height = 0;
      }
    }
  }, [open, cancelActiveStroke]);

  // 监测工作区容器尺寸，用于锁死 Canvas 等比展示宽高，防止非等比拉伸导致圆笔变椭圆与光标偏移
  useEffect(() => {
    if (!effectiveOpen) return;
    const el = workspaceRef.current;
    if (!el) return;

    const updateSize = () => {
      if (el.clientWidth === 0 || el.clientHeight === 0) return;
      // 预留四周内边距（p-4）及底部悬浮画笔栏空间（pb-24）
      const availW = Math.max(120, el.clientWidth - 32);
      const availH = Math.max(120, el.clientHeight - 112);
      setWorkspaceSize((prev) =>
        prev && prev.width === availW && prev.height === availH
          ? prev
          : { width: availW, height: availH },
      );
    };

    updateSize();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(updateSize);
    observer.observe(el);
    return () => observer.disconnect();
  }, [effectiveOpen]);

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

  useBackHandler(effectiveOpen, () => {
    if (!applying) {
      void haptics.impactLight();
      onClose();
    }
    return true;
  });

  // 打开弹窗时异步加载基准底图与初始图并渲染到原始分辨率 Canvas
  useEffect(() => {
    if (!open) return;
    const activeInitial = initialBlob ?? baseBlob;
    if (!activeInitial) {
      setLoadError(translate('eraser.noEditableImage'));
      return;
    }

    let cancelled = false;
    setLoading(true);
    setLoadError(null);
    setSaveError(null);
    setHasEdits(false);
    setResetToBase(false);
    strokesRef.current = [];
    bgModeRef.current = 'initial';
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

        initialImgRef.current = loadedInitial;
        baseImgRef.current = loadedBase ?? loadedInitial;

        const width = loadedInitial.naturalWidth || loadedInitial.width;
        const height = loadedInitial.naturalHeight || loadedInitial.height;
        setImgSize({ width, height });
        redrawCanvas('initial', []);
        setLoading(false);
      } catch (err) {
        if (cancelled) return;
        setLoading(false);
        setLoadError(err instanceof Error ? err.message : translate('eraser.loadFailedGeneric'));
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [open, baseBlob, initialBlob, redrawCanvas]);

  // 计算严格等比锁定的 Canvas 展示尺寸（保证 scaleX === scaleY，杜绝椭圆笔刷与偏移）
  const lockedDisplaySize =
    imgSize && workspaceSize
      ? (() => {
          const scale = Math.min(
            workspaceSize.width / imgSize.width,
            workspaceSize.height / imgSize.height,
          );
          return {
            width: Math.max(1, Math.floor(imgSize.width * scale)),
            height: Math.max(1, Math.floor(imgSize.height * scale)),
          };
        })()
      : null;

  // 计算当前画笔在原图像素坐标系下的直径
  const getBrushWidthPx = useCallback((): number => {
    const preset =
      BRUSH_PRESETS.find((item) => item.key === brushPreset) ?? BRUSH_PRESETS[1];
    const maxEdge = imgSize ? Math.max(imgSize.width, imgSize.height) : 800;
    return Math.max(preset.minPx, Math.round(maxEdge * preset.ratio));
  }, [brushPreset, imgSize]);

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
    const displayDiameter = getBrushWidthPx() / ((scaleX + scaleY) / 2);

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
    // 单指 pointerId 锁定：已有手指在绘制时忽略其他触控点，防止多指错乱
    if (drawingRef.current !== null) return;

    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);

    const pos = mapPointerToCanvas(e);
    const canvas = canvasRef.current;
    if (!pos || !canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const brushWidth = getBrushWidthPx();
    const stroke: StrokeCommand = {
      points: [[pos.x, pos.y]],
      width: brushWidth,
    };
    strokesRef.current.push(stroke);
    paintStroke(ctx, stroke);

    drawingRef.current = {
      pointerId: e.pointerId,
      stroke,
      lastX: pos.x,
      lastY: pos.y,
    };

    setSaveError(null);
    setUndoCount(strokesRef.current.length);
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
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    // 增量绘制最新线段并将点压入矢量栈
    const dx = pos.x - session.lastX;
    const dy = pos.y - session.lastY;
    if (dx * dx + dy * dy >= 1) {
      session.stroke.points.push([pos.x, pos.y]);
      ctx.save();
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = session.stroke.width;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.beginPath();
      ctx.moveTo(session.lastX, session.lastY);
      ctx.lineTo(pos.x, pos.y);
      ctx.stroke();
      ctx.restore();

      session.lastX = pos.x;
      session.lastY = pos.y;
    }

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

  // 无限步撤销：中断按住中的笔画后弹出最后一条矢量笔画并按底图 + 剩余笔画重绘
  const handleUndo = () => {
    cancelActiveStroke();
    const stack = strokesRef.current;
    if (stack.length === 0) return;

    void haptics.impactLight();
    setSaveError(null);
    stack.pop();
    redrawCanvas(bgModeRef.current, stack);
    setUndoCount(stack.length);

    if (stack.length === 0) {
      if (bgModeRef.current === 'base') {
        setResetToBase(true);
        setHasEdits(true);
      } else {
        setResetToBase(false);
        setHasEdits(false);
      }
    }
  };

  // 重置为自动净化基准原图（中断按住中的笔画、清空笔画栈并重绘基准底图）
  const handleResetToBase = () => {
    cancelActiveStroke();
    if (!baseImgRef.current) return;

    void haptics.impactLight();
    setSaveError(null);
    bgModeRef.current = 'base';
    strokesRef.current = [];
    redrawCanvas('base', []);
    setUndoCount(0);
    setHasEdits(true);
    setResetToBase(true);
  };

  // 完成并应用涂抹结果（复用 imageProcessor.ts 的 canvasToBlob，并通过 sessionId 防止关闭/重开后的过期回调回写）
  const handleApply = async () => {
    cancelActiveStroke();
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

    const currentSessionId = sessionIdRef.current;
    setApplying(true);
    setSaveError(null);
    try {
      const pngBlob = await canvasToBlob(canvas, 'image/png');
      if (sessionIdRef.current !== currentSessionId) return;
      void haptics.notifySuccess();
      onApply(pngBlob);
      onClose();
    } catch (err) {
      if (sessionIdRef.current !== currentSessionId) return;
      void haptics.notifyWarning();
      setSaveError(err instanceof Error ? err.message : t('eraser.saveFailedGeneric'));
    } finally {
      if (sessionIdRef.current === currentSessionId) {
        setApplying(false);
      }
    }
  };

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      className="lg-sheet m-auto h-[92dvh] max-h-[92dvh] w-[calc(100%-1rem)] max-w-2xl overflow-hidden p-0 text-[var(--lg-text)] overscroll-contain backdrop:overflow-hidden backdrop:bg-black/60 backdrop:backdrop-blur-md backdrop:overscroll-contain"
    >
      <div className="relative flex h-full flex-col">
        {/* 顶部克制标注栏 */}
        <header className="lg-bar z-10 flex shrink-0 items-center justify-between gap-3 border-x-0 border-t-0 px-4 py-3">
          <div className="flex min-w-0 items-center gap-2.5">
            <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[var(--lg-accent-soft)] text-[var(--lg-accent)]">
              <Eraser className="h-4 w-4" />
            </span>
            <div className="min-w-0">
              <h2 id={titleId} className="truncate text-[16px] font-semibold leading-tight text-[var(--lg-text)]">
                {title}
              </h2>
              <p className="mt-0.5 truncate text-[12px] text-[var(--lg-text-secondary)]">
                {t('eraser.subtitle')}
              </p>
            </div>
          </div>

          <button
            type="button"
            aria-label={t('eraser.closeAria')}
            onClick={() => {
              void haptics.impactLight();
              onClose();
            }}
            className="lg-icon-btn"
          >
            <X className="h-4 w-4" />
          </button>
        </header>

        {/* 中间画布工作区（使用统一舞台背景令牌 + 极淡点阵辨别纯白纸边） */}
        <div
          ref={workspaceRef}
          className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden bg-[var(--lg-print-stage-bg)] p-4 pb-24"
          style={{
            backgroundImage:
              'radial-gradient(circle, var(--lg-text-quaternary) 1px, transparent 1px)',
            backgroundSize: '16px 16px',
          }}
        >
          {loading && (
            <div className="flex flex-col items-center gap-2 text-[13px] text-[var(--lg-text-secondary)]">
              <Loader2 className="h-5 w-5 animate-spin text-[var(--lg-accent)]" />
              <span>{t('eraser.loadingImage')}</span>
            </div>
          )}

          {loadError && !loading && (
            <div className="lg-banner max-w-sm" data-tone="error" role="alert">
              <span className="min-w-0 flex-1 break-words">{loadError}</span>
            </div>
          )}

          <div
            style={
              lockedDisplaySize
                ? {
                    width: lockedDisplaySize.width,
                    height: lockedDisplaySize.height,
                  }
                : undefined
            }
            className={`relative flex shrink-0 items-center justify-center ${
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
              style={
                lockedDisplaySize
                  ? {
                      width: lockedDisplaySize.width,
                      height: lockedDisplaySize.height,
                    }
                  : undefined
              }
              className="block cursor-crosshair touch-none select-none rounded-[14px] border border-[var(--lg-card-border)] bg-white shadow-[0_8px_28px_rgba(0,0,0,0.14)]"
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

          {/* 独立保存错误提示条（浮于底栏上方，不隐藏画布） */}
          {saveError && (
            <div className="absolute inset-x-4 bottom-[5rem] z-30 mx-auto max-w-lg">
              <div className="lg-banner items-center shadow-md" data-tone="error" role="alert">
                <span className="min-w-0 flex-1 break-words">{saveError}</span>
                <button
                  type="button"
                  onClick={() => setSaveError(null)}
                  aria-label={t('capture.toolbar.closeSaveError')}
                  className="shrink-0 rounded-full p-1 text-[var(--lg-text-secondary)] active:opacity-65"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          )}

          {/* 底部 iOS 标注风格悬浮胶囊 */}
          <footer className="pointer-events-none absolute inset-x-3 bottom-3 z-20 flex justify-center">
            <div className="lg-capsule pointer-events-auto flex w-full max-w-lg flex-wrap items-center justify-between gap-2 px-2.5 py-2">
              <div className="w-[152px] shrink-0">
                <LiquidSegmented<BrushPreset>
                  ariaLabel={t('eraser.brushAria')}
                  size="xs"
                  value={brushPreset}
                  onChange={setBrushPreset}
                  options={BRUSH_PRESETS.map((preset) => ({
                    value: preset.key,
                    label: t(preset.labelKey),
                    icon: (
                      <span
                        className={`inline-block rounded-full border border-current bg-white ${preset.dotClass}`}
                      />
                    ),
                  }))}
                />
              </div>

              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={undoCount === 0 || loading || applying}
                  onClick={handleUndo}
                  title={t('eraser.undoTitle')}
                  aria-label={t('eraser.undoShort')}
                  className="lg-pill-btn h-9 px-3 text-[12px] font-medium tabular-nums"
                >
                  <Undo2 className="h-3.5 w-3.5" />
                  <span>{undoCount > 0 ? undoCount : t('eraser.undoShort')}</span>
                </button>

                <button
                  type="button"
                  disabled={loading || applying || Boolean(loadError)}
                  onClick={handleResetToBase}
                  title={t('eraser.resetTitle')}
                  aria-label={t('eraser.resetAria')}
                  className="lg-pill-btn h-9 px-3 text-[12px] font-medium"
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                  <span>{t('common.reset')}</span>
                </button>

                <button
                  type="button"
                  disabled={loading || applying || Boolean(loadError)}
                  onClick={() => void handleApply()}
                  className="lg-primary-pill h-9 px-4 text-[13px] font-semibold"
                >
                  {applying ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Check className="h-3.5 w-3.5" />
                  )}
                  <span>{applying ? t('capture.saveBar.savingShort') : t('common.done')}</span>
                </button>
              </div>
            </div>
          </footer>
        </div>
      </div>
    </dialog>
  );
}
