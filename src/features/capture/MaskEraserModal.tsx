import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent, WheelEvent as ReactWheelEvent } from 'react';
import {
  Check,
  Eraser,
  Loader2,
  PenTool,
  Redo2,
  RotateCcw,
  SquareDashed,
  Undo2,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { LiquidSegmented } from '../../components/LiquidSegmented';
import { useDisableSwipeBack } from '../../components/SwipeBackContainer';
import { useViewportMode } from '../../hooks/useViewportMode';
import { t as translate, useI18n, type TranslationKey } from '../../i18n';
import { useBackHandler } from '../../utils/androidBack';
import { haptics } from '../../utils/haptics';
import { canvasToBlob } from '../../utils/imageProcessor';
import { useHideNativeTabBar } from '../../utils/nativeTabBar';
import { useIsAndroidM3 } from '../../utils/platform';
import { usePlatformCapabilities } from '../../utils/platformCapabilities';
import { useIsTabActive } from '../../utils/tabActive';

export interface MaskEraserModalProps {
  open: boolean;
  title: string;
  /** 自动裁剪净化后的基准底图（点击「恢复原图」时还原此图） */
  baseBlob: Blob | null;
  /** 当前展示图（可能是之前已手擦过的图像，打开后可继续补擦） */
  initialBlob: Blob | null;
  onClose: () => void;
  /** 完成应用回调：返回涂抹后的 PNG Blob；若已重置为基准原图且未继续涂抹则返回 null */
  onApply: (erasedBlob: Blob | null) => void;
}

type ToolMode = 'brush' | 'rect';
type BrushPreset = 'small' | 'medium' | 'large';

type EraserCommand =
  | {
      kind: 'stroke';
      points: Array<[number, number]>;
      width: number;
    }
  | {
      kind: 'rect';
      x: number;
      y: number;
      width: number;
      height: number;
    };

interface HistorySnapshot {
  bgMode: 'initial' | 'base';
  commands: EraserCommand[];
}

const MIN_ZOOM = 1;
const MAX_ZOOM = 4;
const MIN_BRUSH_PX = 8;
const MAX_BRUSH_PX = 60;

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

function clampNumber(val: number, min: number, max: number): number {
  if (!Number.isFinite(val)) return min;
  return Math.min(max, Math.max(min, val));
}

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
 * 在画布上下文中绘制单条矢量擦除指令（笔刷路径或矩形框选涂白）
 */
function paintCommand(ctx: CanvasRenderingContext2D, cmd: EraserCommand): void {
  ctx.save();
  ctx.fillStyle = '#ffffff';
  ctx.strokeStyle = '#ffffff';

  if (cmd.kind === 'rect') {
    ctx.fillRect(cmd.x, cmd.y, cmd.width, cmd.height);
    ctx.restore();
    return;
  }

  const { points, width } = cmd;
  if (points.length === 0) {
    ctx.restore();
    return;
  }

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
  const caps = usePlatformCapabilities();
  const isAndroidM3 = useIsAndroidM3();
  const isTabActive = useIsTabActive();
  const effectiveOpen = open && isTabActive;
  useHideNativeTabBar(effectiveOpen);
  useDisableSwipeBack(effectiveOpen);

  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const workspaceRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const initialImgRef = useRef<HTMLImageElement | null>(null);
  const baseImgRef = useRef<HTMLImageElement | null>(null);

  // 轻量矢量历史快照栈（支持笔刷、框选涂白与恢复原图统一多步 Undo / Redo）
  const historyRef = useRef<HistorySnapshot[]>([{ bgMode: 'initial', commands: [] }]);
  const historyIndexRef = useRef(0);
  const sessionIdRef = useRef(0);

  // 单指绘图 / 框选状态与多指缩放/平移指针追踪
  const activePointersRef = useRef<
    Map<number, { clientX: number; clientY: number; pointerType: string }>
  >(new Map());
  const gestureRef = useRef<
    | {
        kind: 'brush';
        pointerId: number;
        points: Array<[number, number]>;
        width: number;
        lastX: number;
        lastY: number;
      }
    | {
        kind: 'rect';
        pointerId: number;
        startX: number;
        startY: number;
        curX: number;
        curY: number;
      }
    | {
        kind: 'pinch';
        initialDist: number;
        initialMidX: number;
        initialMidY: number;
        initialZoom: number;
        initialPanX: number;
        initialPanY: number;
      }
    | null
  >(null);

  const titleId = useId();
  const viewport = useViewportMode();
  const isDualDock = viewport.mode === 'expanded-dual';
  const [pencilModeEnabled, setPencilModeEnabled] = useState(false);
  const pencilModeRef = useRef(false);
  pencilModeRef.current = pencilModeEnabled;
  const touchPanRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    initialPanX: number;
    initialPanY: number;
  } | null>(null);

  const [toolMode, setToolMode] = useState<ToolMode>('brush');
  const [brushPreset, setBrushPreset] = useState<BrushPreset>('medium');
  const [brushWidthPx, setBrushWidthPx] = useState<number>(22);
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const zoomRef = useRef(1);
  const panRef = useRef({ x: 0, y: 0 });
  zoomRef.current = zoom;
  panRef.current = pan;

  const [loading, setLoading] = useState(false);
  const [applying, setApplying] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [canUndo, setCanUndo] = useState(false);
  const [canRedo, setCanRedo] = useState(false);
  const [undoDepth, setUndoDepth] = useState(0);
  const [imgSize, setImgSize] = useState<{ width: number; height: number } | null>(null);
  const [workspaceSize, setWorkspaceSize] = useState<{ width: number; height: number } | null>(
    null,
  );
  const [cursorOverlay, setCursorOverlay] = useState<{
    x: number;
    y: number;
    diameter: number;
  } | null>(null);
  const [rectOverlay, setRectOverlay] = useState<{
    left: number;
    top: number;
    width: number;
    height: number;
  } | null>(null);

  const getCurrentSnapshot = useCallback((): HistorySnapshot => {
    return (
      historyRef.current[historyIndexRef.current] ?? {
        bgMode: 'initial',
        commands: [],
      }
    );
  }, []);

  const syncHistoryFlags = useCallback(() => {
    const idx = historyIndexRef.current;
    const len = historyRef.current.length;
    setUndoDepth(idx);
    setCanUndo(idx > 0);
    setCanRedo(idx < len - 1);
  }, []);

  // 按底图 + 矢量命令列表全量重绘 Canvas
  const redrawCanvas = useCallback(
    (bgMode: 'initial' | 'base', commands: ReadonlyArray<EraserCommand>) => {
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

      for (const cmd of commands) {
        paintCommand(ctx, cmd);
      }
    },
    [],
  );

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

  const clampPan = useCallback(
    (rawX: number, rawY: number, nextZoom: number): { x: number; y: number } => {
      if (nextZoom <= 1.01) {
        return { x: 0, y: 0 };
      }
      const dispW = lockedDisplaySize?.width ?? 300;
      const dispH = lockedDisplaySize?.height ?? 300;
      const maxX = Math.max(40, (dispW * (nextZoom - 1)) / 2 + 48);
      const maxY = Math.max(40, (dispH * (nextZoom - 1)) / 2 + 48);
      return {
        x: clampNumber(rawX, -maxX, maxX),
        y: clampNumber(rawY, -maxY, maxY),
      };
    },
    [lockedDisplaySize],
  );

  const resetView = useCallback(() => {
    setZoom(1);
    setPan({ x: 0, y: 0 });
  }, []);

  const applyZoomStep = useCallback(
    (nextZoomRaw: number) => {
      const nextZoom = clampNumber(Number(nextZoomRaw.toFixed(2)), MIN_ZOOM, MAX_ZOOM);
      setZoom(nextZoom);
      setPan((prev) => clampPan(prev.x, prev.y, nextZoom));
    },
    [clampPan],
  );

  // 立即中断当前按住中的笔画/框选并重绘回当前已提交快照（双指进入缩放时零脏笔迹残留）
  const cancelActiveDrawGesture = useCallback(() => {
    const active = gestureRef.current;
    if (active && (active.kind === 'brush' || active.kind === 'rect')) {
      const snap = getCurrentSnapshot();
      redrawCanvas(snap.bgMode, snap.commands);
      gestureRef.current = null;
    }
    setCursorOverlay(null);
    setRectOverlay(null);
  }, [getCurrentSnapshot, redrawCanvas]);

  const commitSnapshot = useCallback(
    (nextSnap: HistorySnapshot) => {
      const nextHistory = historyRef.current.slice(0, historyIndexRef.current + 1);
      nextHistory.push(nextSnap);
      historyRef.current = nextHistory;
      historyIndexRef.current = nextHistory.length - 1;
      redrawCanvas(nextSnap.bgMode, nextSnap.commands);
      syncHistoryFlags();
      setSaveError(null);
    },
    [redrawCanvas, syncHistoryFlags],
  );

  // 控制原生 <dialog> 顶层显隐：受 useIsTabActive() 守卫，切换至后台 Tab 时立刻收起防串扰且保留历史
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
      activePointersRef.current.clear();
      cancelActiveDrawGesture();
      gestureRef.current = null;
    }
  }, [effectiveOpen, cancelActiveDrawGesture]);

  // 仅当业务态 open 真正关闭时递增 sessionId 并彻底释放矢量栈与 Canvas 显存
  useEffect(() => {
    sessionIdRef.current += 1;
    if (!open) {
      activePointersRef.current.clear();
      gestureRef.current = null;
      historyRef.current = [{ bgMode: 'initial', commands: [] }];
      historyIndexRef.current = 0;
      initialImgRef.current = null;
      baseImgRef.current = null;
      setApplying(false);
      setSaveError(null);
      setCursorOverlay(null);
      setRectOverlay(null);
      setZoom(1);
      setPan({ x: 0, y: 0 });
      syncHistoryFlags();
      const canvas = canvasRef.current;
      if (canvas) {
        canvas.width = 0;
        canvas.height = 0;
      }
    }
  }, [open, syncHistoryFlags]);

  // 监测工作区容器尺寸，用于锁死 Canvas 等比展示宽高
  useEffect(() => {
    if (!effectiveOpen) return;
    const el = workspaceRef.current;
    if (!el) return;

    const updateSize = () => {
      if (el.clientWidth === 0 || el.clientHeight === 0) return;
      const availW = Math.max(120, el.clientWidth - 28);
      const availH = Math.max(120, el.clientHeight - 136);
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
    setZoom(1);
    setPan({ x: 0, y: 0 });
    historyRef.current = [{ bgMode: 'initial', commands: [] }];
    historyIndexRef.current = 0;
    syncHistoryFlags();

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
        const maxEdge = Math.max(width, height, 600);
        const mediumPreset = BRUSH_PRESETS[1];
        setBrushPreset('medium');
        setBrushWidthPx(
          clampNumber(Math.round(maxEdge * mediumPreset.ratio), MIN_BRUSH_PX, MAX_BRUSH_PX),
        );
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
  }, [open, baseBlob, initialBlob, redrawCanvas, syncHistoryFlags]);

  const handleSelectPreset = (presetKey: BrushPreset) => {
    setBrushPreset(presetKey);
    const preset = BRUSH_PRESETS.find((item) => item.key === presetKey) ?? BRUSH_PRESETS[1];
    const maxEdge = imgSize ? Math.max(imgSize.width, imgSize.height) : 800;
    setBrushWidthPx(
      clampNumber(Math.max(preset.minPx, Math.round(maxEdge * preset.ratio)), MIN_BRUSH_PX, MAX_BRUSH_PX),
    );
  };

  // 将指针客户端坐标换算到 Canvas 真实像素坐标及未变换的展示坐标系（缩放/平移下精准 1:1 对齐）
  const mapClientToCanvas = useCallback(
    (clientX: number, clientY: number) => {
      const canvas = canvasRef.current;
      if (!canvas || canvas.width <= 0 || canvas.height <= 0) return null;
      const rect = canvas.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return null;

      const scaleX = canvas.width / rect.width;
      const scaleY = canvas.height / rect.height;
      const x = clampNumber((clientX - rect.left) * scaleX, 0, canvas.width);
      const y = clampNumber((clientY - rect.top) * scaleY, 0, canvas.height);

      const dispW = lockedDisplaySize?.width ?? rect.width / zoomRef.current;
      const dispH = lockedDisplaySize?.height ?? rect.height / zoomRef.current;
      const localX = (x / canvas.width) * dispW;
      const localY = (y / canvas.height) * dispH;
      const displayDiameter = Math.max(6, (brushWidthPx / canvas.width) * dispW);

      return { x, y, localX, localY, displayDiameter };
    },
    [brushWidthPx, lockedDisplaySize],
  );

  const getPinchTouchPointers = useCallback(() => {
    const pts = Array.from(activePointersRef.current.values());
    if (pencilModeRef.current) {
      if (pts.some((p) => p.pointerType === 'pen')) {
        return [];
      }
      return pts.filter((p) => p.pointerType === 'touch');
    }
    return pts;
  }, []);

  const beginPinchIfTwoPointers = useCallback(() => {
    const pts = getPinchTouchPointers();
    if (pts.length < 2) return;
    cancelActiveDrawGesture();
    const dx = pts[1].clientX - pts[0].clientX;
    const dy = pts[1].clientY - pts[0].clientY;
    gestureRef.current = {
      kind: 'pinch',
      initialDist: Math.max(12, Math.hypot(dx, dy)),
      initialMidX: (pts[0].clientX + pts[1].clientX) / 2,
      initialMidY: (pts[0].clientY + pts[1].clientY) / 2,
      initialZoom: zoomRef.current,
      initialPanX: panRef.current.x,
      initialPanY: panRef.current.y,
    };
  }, [cancelActiveDrawGesture, getPinchTouchPointers]);

  const handleWorkspacePointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (loading || applying || loadError) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    const targetEl = e.target as HTMLElement | null;
    if (targetEl?.closest('footer, button, input, label, [role="alert"]')) {
      return;
    }

    activePointersRef.current.set(e.pointerId, {
      clientX: e.clientX,
      clientY: e.clientY,
      pointerType: e.pointerType,
    });
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // ignore
    }

    // 检测到 Apple Pencil 自动启用「笔绘指移」模式防手掌误触
    if (e.pointerType === 'pen' && !pencilModeRef.current) {
      pencilModeRef.current = true;
      setPencilModeEnabled(true);
    }

    // 若当前已有笔正在落笔，笔绘指移模式下忽略伴随的手掌触控，绝不触发双指缩放劫持
    const hasActivePen = Array.from(activePointersRef.current.values()).some(
      (p) => p.pointerType === 'pen',
    );
    if (pencilModeRef.current && hasActivePen && e.pointerType === 'touch') {
      e.preventDefault();
      return;
    }

    // 第二根手指按下（且笔绘指移模式下无活跃 pen 指针）：立即中止当前涂抹/框选并进入双指缩放平移模式
    if (getPinchTouchPointers().length >= 2) {
      touchPanRef.current = null;
      e.preventDefault();
      beginPinchIfTwoPointers();
      return;
    }

    // 笔绘指移模式下：单指触控仅平移画布，不落笔涂白
    if (pencilModeRef.current && e.pointerType === 'touch') {
      e.preventDefault();
      touchPanRef.current = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        initialPanX: panRef.current.x,
        initialPanY: panRef.current.y,
      };
      return;
    }

    // 单指/笔仅当落点位于 Canvas 本体时启动涂抹或框选
    if (e.target !== canvasRef.current) return;
    e.preventDefault();

    const pos = mapClientToCanvas(e.clientX, e.clientY);
    const canvas = canvasRef.current;
    if (!pos || !canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    if (toolMode === 'rect') {
      gestureRef.current = {
        kind: 'rect',
        pointerId: e.pointerId,
        startX: pos.x,
        startY: pos.y,
        curX: pos.x,
        curY: pos.y,
      };
      setCursorOverlay(null);
      setRectOverlay({
        left: pos.localX,
        top: pos.localY,
        width: 0,
        height: 0,
      });
      return;
    }

    // 笔刷模式：先实时预览在当前 Canvas 上，待松手时提交完整历史快照（防止双指进入缩放留下脏点）
    paintCommand(ctx, { kind: 'stroke', points: [[pos.x, pos.y]], width: brushWidthPx });
    gestureRef.current = {
      kind: 'brush',
      pointerId: e.pointerId,
      points: [[pos.x, pos.y]],
      width: brushWidthPx,
      lastX: pos.x,
      lastY: pos.y,
    };
    setCursorOverlay({
      x: pos.localX,
      y: pos.localY,
      diameter: pos.displayDiameter,
    });
  };

  const handleWorkspacePointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (activePointersRef.current.has(e.pointerId)) {
      activePointersRef.current.set(e.pointerId, {
        clientX: e.clientX,
        clientY: e.clientY,
        pointerType: e.pointerType,
      });
    }

    if (touchPanRef.current && touchPanRef.current.pointerId === e.pointerId) {
      e.preventDefault();
      const dx = e.clientX - touchPanRef.current.startX;
      const dy = e.clientY - touchPanRef.current.startY;
      setPan(
        clampPan(
          touchPanRef.current.initialPanX + dx,
          touchPanRef.current.initialPanY + dy,
          zoomRef.current,
        ),
      );
      return;
    }

    const session = gestureRef.current;
    if (!session) {
      if (
        e.pointerType === 'mouse' &&
        toolMode === 'brush' &&
        e.target === canvasRef.current &&
        !loading &&
        !loadError
      ) {
        const pos = mapClientToCanvas(e.clientX, e.clientY);
        if (pos) {
          setCursorOverlay({
            x: pos.localX,
            y: pos.localY,
            diameter: pos.displayDiameter,
          });
        }
      }
      return;
    }

    if (session.kind === 'pinch') {
      const pts = getPinchTouchPointers();
      if (pts.length < 2) return;
      e.preventDefault();
      const dist = Math.max(12, Math.hypot(pts[1].clientX - pts[0].clientX, pts[1].clientY - pts[0].clientY));
      const midX = (pts[0].clientX + pts[1].clientX) / 2;
      const midY = (pts[0].clientY + pts[1].clientY) / 2;
      const nextZoom = clampNumber(
        session.initialZoom * (dist / session.initialDist),
        MIN_ZOOM,
        MAX_ZOOM,
      );
      const nextPan = clampPan(
        session.initialPanX + (midX - session.initialMidX),
        session.initialPanY + (midY - session.initialMidY),
        nextZoom,
      );
      setZoom(nextZoom);
      setPan(nextPan);
      return;
    }

    if (session.pointerId !== e.pointerId) return;
    e.preventDefault();

    const pos = mapClientToCanvas(e.clientX, e.clientY);
    const canvas = canvasRef.current;
    if (!pos || !canvas) return;

    if (session.kind === 'rect') {
      session.curX = pos.x;
      session.curY = pos.y;
      const dispW = lockedDisplaySize?.width ?? canvas.width;
      const dispH = lockedDisplaySize?.height ?? canvas.height;
      const x0 = Math.min(session.startX, session.curX);
      const y0 = Math.min(session.startY, session.curY);
      const x1 = Math.max(session.startX, session.curX);
      const y1 = Math.max(session.startY, session.curY);
      setRectOverlay({
        left: (x0 / canvas.width) * dispW,
        top: (y0 / canvas.height) * dispH,
        width: ((x1 - x0) / canvas.width) * dispW,
        height: ((y1 - y0) / canvas.height) * dispH,
      });
      return;
    }

    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const dx = pos.x - session.lastX;
    const dy = pos.y - session.lastY;
    if (dx * dx + dy * dy >= 1) {
      session.points.push([pos.x, pos.y]);
      ctx.save();
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = session.width;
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
      x: pos.localX,
      y: pos.localY,
      diameter: pos.displayDiameter,
    });
  };

  const handleWorkspacePointerEnd = (e: ReactPointerEvent<HTMLDivElement>) => {
    activePointersRef.current.delete(e.pointerId);
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // ignore
    }

    if (touchPanRef.current && touchPanRef.current.pointerId === e.pointerId) {
      touchPanRef.current = null;
      return;
    }

    const session = gestureRef.current;
    if (!session) return;

    if (session.kind === 'pinch') {
      if (activePointersRef.current.size < 2) {
        gestureRef.current = null;
      }
      return;
    }

    if (session.pointerId !== e.pointerId) return;
    gestureRef.current = null;

    if (session.kind === 'rect') {
      setRectOverlay(null);
      const x = Math.min(session.startX, session.curX);
      const y = Math.min(session.startY, session.curY);
      const w = Math.abs(session.curX - session.startX);
      const h = Math.abs(session.curY - session.startY);
      if (w >= 2 && h >= 2) {
        const snap = getCurrentSnapshot();
        void haptics.selection();
        commitSnapshot({
          bgMode: snap.bgMode,
          commands: [...snap.commands, { kind: 'rect', x, y, width: w, height: h }],
        });
      }
      return;
    }

    const snap = getCurrentSnapshot();
    commitSnapshot({
      bgMode: snap.bgMode,
      commands: [
        ...snap.commands,
        { kind: 'stroke', points: session.points, width: session.width },
      ],
    });
    if (e.pointerType !== 'mouse') {
      setCursorOverlay(null);
    }
  };

  const handleWorkspacePointerCancel = (e: ReactPointerEvent<HTMLDivElement>) => {
    activePointersRef.current.delete(e.pointerId);
    const session = gestureRef.current;
    if (session?.kind === 'pinch') {
      if (activePointersRef.current.size < 2) {
        gestureRef.current = null;
      }
      return;
    }
    cancelActiveDrawGesture();
  };

  const handleWheelZoom = (e: ReactWheelEvent<HTMLDivElement>) => {
    if (loading || loadError) return;
    if (!e.ctrlKey && Math.abs(e.deltaY) < 4) return;
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.15 : 0.87;
    applyZoomStep(zoomRef.current * factor);
  };

  // 多步撤销（支持笔刷、框选涂白与恢复原图统一回退）
  const handleUndo = () => {
    cancelActiveDrawGesture();
    if (historyIndexRef.current <= 0) return;
    void haptics.impactLight();
    historyIndexRef.current -= 1;
    const snap = getCurrentSnapshot();
    redrawCanvas(snap.bgMode, snap.commands);
    syncHistoryFlags();
    setSaveError(null);
  };

  // 多步重做
  const handleRedo = () => {
    cancelActiveDrawGesture();
    if (historyIndexRef.current >= historyRef.current.length - 1) return;
    void haptics.impactLight();
    historyIndexRef.current += 1;
    const snap = getCurrentSnapshot();
    redrawCanvas(snap.bgMode, snap.commands);
    syncHistoryFlags();
    setSaveError(null);
  };

  // 恢复原图（压入历史栈，支持误点后立即撤销回来！）
  const handleResetToBase = () => {
    cancelActiveDrawGesture();
    if (!baseImgRef.current) return;
    const current = getCurrentSnapshot();
    if (current.bgMode === 'base' && current.commands.length === 0) return;
    void haptics.impactLight();
    commitSnapshot({ bgMode: 'base', commands: [] });
  };

  // 完成并应用涂抹结果
  const handleApply = async () => {
    cancelActiveDrawGesture();
    if (applying || loading) return;

    const current = getCurrentSnapshot();
    if (current.bgMode === 'base' && current.commands.length === 0) {
      void haptics.notifySuccess();
      onApply(null);
      onClose();
      return;
    }

    if (current.bgMode === 'initial' && current.commands.length === 0) {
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

  const isViewTransformed = zoom > 1.01 || Math.abs(pan.x) > 1 || Math.abs(pan.y) > 1;

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      className={`${
        isAndroidM3 ? 'm3-sheet-container' : 'lg-sheet'
      } m-auto h-[94dvh] max-h-[94dvh] w-[calc(100%-0.75rem)] max-w-2xl overflow-hidden p-0 text-[var(--lg-text)] overscroll-contain backdrop:overflow-hidden backdrop:bg-black/60 backdrop:backdrop-blur-md backdrop:overscroll-contain`}
    >
      <div className="relative flex h-full flex-col">
        {/* 顶部栏：标题 + 缩放快捷控制 + 关闭 */}
        <header className="lg-bar z-10 flex shrink-0 items-center justify-between gap-2 border-x-0 border-t-0 px-3.5 py-2.5">
          <div className="flex min-w-0 items-center gap-2">
            <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[var(--lg-accent-soft)] text-[var(--lg-accent)]">
              <Eraser className="h-4 w-4" />
            </span>
            <div className="min-w-0">
              <h2 id={titleId} className="truncate text-[15px] font-semibold leading-tight text-[var(--lg-text)]">
                {title}
              </h2>
              <p className="mt-0.5 truncate text-[11px] text-[var(--lg-text-secondary)]">
                {toolMode === 'rect' ? t('eraser.rectHint') : t('eraser.subtitle')}
              </p>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-1">
            {!loading && !loadError && (
              <div className="flex items-center gap-2 rounded-full bg-[var(--lg-surface-secondary)] px-1.5 py-0.5">
                <button
                  type="button"
                  disabled={zoom <= MIN_ZOOM + 0.01}
                  onClick={() => applyZoomStep(zoom - 0.5)}
                  aria-label={t('eraser.zoomOutAria')}
                  className="relative flex h-7 w-7 items-center justify-center rounded-full text-[var(--lg-text-secondary)] active:bg-[var(--lg-surface-tertiary)] disabled:opacity-35 after:absolute after:-inset-y-2 after:-left-2 after:-right-1 after:content-['']"
                >
                  <ZoomOut className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  disabled={!isViewTransformed}
                  onClick={resetView}
                  title={t('eraser.resetView')}
                  aria-label={t('eraser.resetView')}
                  className="relative min-w-[40px] rounded-full px-1.5 py-1 text-[11px] font-semibold tabular-nums text-[var(--lg-text)] active:bg-[var(--lg-surface-tertiary)] disabled:opacity-75 after:absolute after:-inset-y-2 after:inset-x-0 after:content-['']"
                >
                  {zoom.toFixed(1)}×
                </button>
                <button
                  type="button"
                  disabled={zoom >= MAX_ZOOM - 0.01}
                  onClick={() => applyZoomStep(zoom + 0.5)}
                  aria-label={t('eraser.zoomInAria')}
                  className="relative flex h-7 w-7 items-center justify-center rounded-full text-[var(--lg-text-secondary)] active:bg-[var(--lg-surface-tertiary)] disabled:opacity-35 after:absolute after:-inset-y-2 after:-left-1 after:-right-2 after:content-['']"
                >
                  <ZoomIn className="h-3.5 w-3.5" />
                </button>
              </div>
            )}

            <button
              type="button"
              aria-label={t('eraser.closeAria')}
              onClick={() => {
                void haptics.impactLight();
                onClose();
              }}
              className={
                isAndroidM3
                  ? 'm3-icon-btn'
                  : "lg-icon-btn relative after:absolute after:-inset-1.5 after:content-['']"
              }
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </header>

        {/* 中间画布工作区（支持双指缩放 1×–4× 与平移，严格阻断系统滚动手势） */}
        <div
          ref={workspaceRef}
          onPointerDown={handleWorkspacePointerDown}
          onPointerMove={handleWorkspacePointerMove}
          onPointerUp={handleWorkspacePointerEnd}
          onPointerCancel={handleWorkspacePointerCancel}
          onWheel={handleWheelZoom}
          className="relative flex min-h-0 flex-1 touch-none items-center justify-center overflow-hidden bg-[var(--lg-print-stage-bg)] p-3 pb-32 overscroll-contain"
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
            style={{
              ...(lockedDisplaySize
                ? {
                    width: lockedDisplaySize.width,
                    height: lockedDisplaySize.height,
                  }
                : {}),
              transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${zoom})`,
              transformOrigin: 'center center',
            }}
            className={`relative flex shrink-0 items-center justify-center will-change-transform ${
              loading || loadError ? 'hidden' : ''
            }`}
          >
            <canvas
              ref={canvasRef}
              onPointerLeave={() => {
                if (!gestureRef.current) setCursorOverlay(null);
              }}
              style={
                lockedDisplaySize
                  ? {
                      width: lockedDisplaySize.width,
                      height: lockedDisplaySize.height,
                    }
                  : undefined
              }
              className="block cursor-crosshair touch-none select-none rounded-[12px] border border-[var(--lg-card-border)] bg-white shadow-[0_8px_28px_rgba(0,0,0,0.14)]"
            />

            {/* 矩形框选涂白实时虚线预览 */}
            {rectOverlay && (
              <div
                aria-hidden="true"
                style={{
                  left: rectOverlay.left,
                  top: rectOverlay.top,
                  width: rectOverlay.width,
                  height: rectOverlay.height,
                }}
                className="pointer-events-none absolute border-2 border-dashed border-[var(--lg-accent)] bg-white/70"
              />
            )}

            {/* 实时画笔范围预览圈 */}
            {toolMode === 'brush' && cursorOverlay && (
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

          {/* 独立保存错误提示条 */}
          {saveError && (
            <div className="absolute inset-x-4 bottom-[8rem] z-30 mx-auto max-w-lg">
              <div className="lg-banner items-center shadow-md" data-tone="error" role="alert">
                <span className="min-w-0 flex-1 break-words">{saveError}</span>
                <button
                  type="button"
                  onClick={() => setSaveError(null)}
                  aria-label={t('capture.toolbar.closeSaveError')}
                  className="relative shrink-0 rounded-full p-1 text-[var(--lg-text-secondary)] active:opacity-65 after:absolute after:-inset-[11px] after:content-['']"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          )}

          {/* 悬浮专业工具栏：窄屏底部横栏，展开双栏自动停靠右侧竖栏避开中央折痕；含 Apple Pencil 笔绘指移开关 */}
          <footer
            className={
              isDualDock
                ? 'pointer-events-none absolute bottom-3 right-3 top-3 z-20 flex items-center'
                : 'pointer-events-none absolute inset-x-3 bottom-3 z-20 flex justify-center'
            }
          >
            <div
              className={`lg-capsule pointer-events-auto flex flex-col gap-2 px-3 py-2.5 ${
                isDualDock ? 'w-[228px] max-h-full overflow-y-auto' : 'w-full max-w-xl'
              }`}
            >
              {/* 手写笔 / Apple Pencil 笔绘指移模式开关 */}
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
                className={`flex min-h-[44px] items-center justify-center gap-1.5 rounded-full px-3 text-[12px] font-medium transition ${
                  pencilModeEnabled
                    ? 'bg-[var(--lg-accent-soft)] text-[var(--lg-accent)]'
                    : 'bg-[var(--lg-surface-secondary)] text-[var(--lg-text-secondary)]'
                }`}
              >
                <PenTool className="h-3.5 w-3.5 shrink-0" />
                <span className="truncate">
                  {t(
                    caps.isApplePlatform
                      ? 'responsiveWorkbench.pencilMode.title'
                      : 'responsiveWorkbench.stylusMode.title',
                  )}
                </span>
              </button>
              {/* 上行：模式切换（笔刷 / 框选涂白）+ 粗细预设与滑块 */}
              <div className={`flex flex-wrap items-center justify-between gap-2 ${isDualDock ? 'flex-col items-stretch' : ''}`}>
                <div className={isDualDock ? 'w-full' : 'w-[168px] shrink-0'}>
                  <LiquidSegmented<ToolMode>
                    ariaLabel={t('eraser.toolModeAria')}
                    size="xs"
                    value={toolMode}
                    onChange={(nextMode) => {
                      cancelActiveDrawGesture();
                      setToolMode(nextMode);
                    }}
                    options={[
                      {
                        value: 'brush',
                        label: t('eraser.modeBrush'),
                        icon: <Eraser className="h-3 w-3" />,
                      },
                      {
                        value: 'rect',
                        label: t('eraser.modeRect'),
                        icon: <SquareDashed className="h-3 w-3" />,
                      },
                    ]}
                  />
                </div>

                {toolMode === 'brush' ? (
                  <div className="flex min-w-0 flex-1 items-center justify-end gap-2">
                    <div className="hidden w-[128px] shrink-0 sm:block">
                      <LiquidSegmented<BrushPreset>
                        ariaLabel={t('eraser.brushAria')}
                        size="xs"
                        value={brushPreset}
                        onChange={handleSelectPreset}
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
                    <label className="flex min-w-[120px] max-w-[180px] flex-1 items-center gap-1.5 text-[11px] font-medium text-[var(--lg-text-secondary)]">
                      <span className="shrink-0 tabular-nums">{brushWidthPx}px</span>
                      <input
                        type="range"
                        min={MIN_BRUSH_PX}
                        max={MAX_BRUSH_PX}
                        step={1}
                        value={brushWidthPx}
                        aria-label={t('eraser.brushSize')}
                        onChange={(e) => setBrushWidthPx(Number(e.target.value))}
                        className="h-1.5 w-full cursor-pointer accent-[var(--lg-accent)]"
                      />
                    </label>
                  </div>
                ) : (
                  <span className="min-w-0 flex-1 truncate text-right text-[11px] font-medium text-[var(--lg-text-secondary)]">
                    {t('eraser.rectHintShort')}
                  </span>
                )}
              </div>

              {/* 下行：撤销 / 重做 / 恢复原图 / 完成 */}
              <div className="flex items-center justify-between gap-1.5 border-t border-[var(--lg-separator)] pt-2">
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={!canUndo || loading || applying}
                    onClick={handleUndo}
                    title={t('eraser.undoTitle')}
                    aria-label={t('eraser.undoShort')}
                    className="lg-pill-btn relative h-8 px-2.5 text-[12px] font-medium tabular-nums after:absolute after:-inset-y-1.5 after:inset-x-0 after:content-['']"
                  >
                    <Undo2 className="h-3.5 w-3.5" />
                    <span>{undoDepth > 0 ? undoDepth : t('eraser.undoShort')}</span>
                  </button>

                  <button
                    type="button"
                    disabled={!canRedo || loading || applying}
                    onClick={handleRedo}
                    title={t('eraser.redo')}
                    aria-label={t('eraser.redo')}
                    className="lg-pill-btn relative h-8 px-2.5 text-[12px] font-medium after:absolute after:-inset-y-1.5 after:inset-x-0 after:content-['']"
                  >
                    <Redo2 className="h-3.5 w-3.5" />
                    <span className="hidden sm:inline">{t('eraser.redo')}</span>
                  </button>

                  <button
                    type="button"
                    disabled={loading || applying || Boolean(loadError)}
                    onClick={handleResetToBase}
                    title={t('eraser.resetTitle')}
                    aria-label={t('eraser.resetAria')}
                    className="lg-pill-btn relative h-8 px-2.5 text-[12px] font-medium after:absolute after:-inset-y-1.5 after:inset-x-0 after:content-['']"
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    <span>{t('eraser.restoreOriginal')}</span>
                  </button>
                </div>

                <button
                  type="button"
                  disabled={loading || applying || Boolean(loadError)}
                  onClick={() => void handleApply()}
                  className={
                    isAndroidM3
                      ? "m3-btn-filled relative min-h-[34px] px-4 text-[13px] after:absolute after:-inset-y-[5px] after:inset-x-0 after:content-['']"
                      : "lg-primary-pill relative h-8 px-4 text-[13px] font-semibold after:absolute after:-inset-y-1.5 after:inset-x-0 after:content-['']"
                  }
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
