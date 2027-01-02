import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  type ReactNode,
  type RefObject,
} from 'react';
import { flushSync } from 'react-dom';
import { commitNativeSwipeBackPop, setNativeSwipeBackProgress } from '../utils/nativeIOSKit';

const EDGE_START_MAX_PX = 28;
const POP_DISTANCE_RATIO = 0.35;
const POP_VELOCITY_PX_PER_MS = 0.55;
const POP_VELOCITY_MIN_DX = 28;
const UNDERLAY_PARALLAX_PERCENT = 24;
const SCRIM_MAX_OPACITY = 0.28;
const POP_ANIMATION_MS = 220;
const CANCEL_ANIMATION_MS = 260;
const EASING = 'cubic-bezier(0.22, 1, 0.36, 1)';

interface SwipeBackDisableRegistry {
  acquire: () => () => void;
  isDisabled: () => boolean;
}

const SwipeBackDisableContext = createContext<SwipeBackDisableRegistry | null>(null);

export interface SwipeBackUnderlayRefs {
  underlayLayerRef?: RefObject<HTMLDivElement | null>;
  scrimLayerRef?: RefObject<HTMLDivElement | null>;
}

/**
 * 提供父级底层视图与暗色遮罩 DOM ref，使 SwipeBackContainer 在手势拖拽期间
 * 零 React 重渲染直接驱动父级视差（-24% -> 0%）与遮罩渐隐。
 */
export const SwipeBackUnderlayContext = createContext<SwipeBackUnderlayRefs | null>(null);

// 模块级兜底计数器，支持位于 SwipeBackContainer 外部的 Portal 弹窗（如 BBoxEditor / MaskEraserModal）禁用边缘返回
let globalDisableCount = 0;

export function acquireGlobalSwipeBackDisable(): () => void {
  globalDisableCount += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    globalDisableCount = Math.max(0, globalDisableCount - 1);
  };
}

export function isGlobalSwipeBackDisabled(): boolean {
  return globalDisableCount > 0;
}

/**
 * 在全屏画布/擦除等手势密集模态层激活时自动禁用左边缘侧滑返回
 */
export function useDisableSwipeBack(active: boolean): void {
  const ctx = useContext(SwipeBackDisableContext);
  useEffect(() => {
    if (!active) return;
    const releaseGlobal = acquireGlobalSwipeBackDisable();
    const releaseLocal = ctx?.acquire();
    return () => {
      releaseLocal?.();
      releaseGlobal();
    };
  }, [active, ctx]);
}

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

export interface SwipeBackContainerProps {
  enabled?: boolean;
  onBack: () => void;
  className?: string;
  foregroundClassName?: string;
  children: ReactNode;
  underlay?: ReactNode;
  /** 可选：外部父级底层图层 DOM ref，拖拽期间直接写入 -24% -> 0% GPU 视差位移 */
  underlayLayerRef?: RefObject<HTMLDivElement | null>;
  /** 可选：外部父级暗色遮罩 DOM ref，拖拽期间 opacity 从 0.28 渐隐至 0 */
  scrimLayerRef?: RefObject<HTMLDivElement | null>;
  /** 可选：同步告知父级边缘手势进度 (0..1) 以驱动底层页面 -24% -> 0% 视差 */
  onDragProgress?: (progress: number) => void;
}

/**
 * 交互式左边缘侧滑返回容器：
 * - 监听屏幕左缘 0–28px 横向拖拽，前景跟随右移，底层执行 -24% -> 0% 视差位移，遮罩渐隐
 * - 全程直接操作 DOM ref 与 data-swipe-dragging 属性，零 React setState 重渲染
 * - 位移超过视口宽度 35% 或快速向右轻甩时完成返回
 * - 当 BBoxEditor / MaskEraserModal 激活或 disabled 时自动暂停
 * - 严格尊重 `prefers-reduced-motion`
 */
export function SwipeBackContainer({
  enabled = true,
  onBack,
  className = '',
  foregroundClassName = '',
  children,
  underlay,
  underlayLayerRef,
  scrimLayerRef,
  onDragProgress,
}: SwipeBackContainerProps) {
  const localDisableCountRef = useRef(0);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const foregroundRef = useRef<HTMLDivElement | null>(null);
  const internalUnderlayRef = useRef<HTMLDivElement | null>(null);
  const underlayCtx = useContext(SwipeBackUnderlayContext);

  const resolvedUnderlayRef = underlayLayerRef ?? underlayCtx?.underlayLayerRef;
  const resolvedScrimRef = scrimLayerRef ?? underlayCtx?.scrimLayerRef;

  const latestExternalRefs = useRef<{
    underlay: RefObject<HTMLDivElement | null> | undefined;
    scrim: RefObject<HTMLDivElement | null> | undefined;
  }>({
    underlay: resolvedUnderlayRef,
    scrim: resolvedScrimRef,
  });
  latestExternalRefs.current = {
    underlay: resolvedUnderlayRef,
    scrim: resolvedScrimRef,
  };

  const registry = useMemo<SwipeBackDisableRegistry>(
    () => ({
      acquire: () => {
        localDisableCountRef.current += 1;
        let released = false;
        return () => {
          if (released) return;
          released = true;
          localDisableCountRef.current = Math.max(0, localDisableCountRef.current - 1);
        };
      },
      isDisabled: () => localDisableCountRef.current > 0 || globalDisableCount > 0,
    }),
    [],
  );

  const gestureRef = useRef<{
    active: boolean;
    locked: boolean;
    startX: number;
    startY: number;
    startTime: number;
    lastX: number;
    lastTime: number;
    width: number;
  }>({
    active: false,
    locked: false,
    startX: 0,
    startY: 0,
    startTime: 0,
    lastX: 0,
    lastTime: 0,
    width: 375,
  });

  const nativeSwipeActiveRef = useRef(false);
  const completeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancelTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const setDraggingAttr = useCallback((isDragging: boolean) => {
    if (containerRef.current) {
      containerRef.current.dataset.swipeDragging = isDragging ? 'true' : 'false';
    }
  }, []);

  const clearExternalInlineStyles = useCallback((resetValues: boolean) => {
    const extUl = latestExternalRefs.current.underlay?.current;
    const extScrim = latestExternalRefs.current.scrim?.current;
    if (extUl) {
      extUl.style.transition = '';
      if (resetValues) {
        extUl.style.transform = '';
      }
    }
    if (extScrim) {
      extScrim.style.transition = '';
      if (resetValues) {
        extScrim.style.opacity = '';
      }
    }
  }, []);

  const clearForegroundInlineStyles = useCallback(() => {
    const el = foregroundRef.current;
    if (el) {
      el.style.transition = '';
      el.style.transform = '';
      el.style.boxShadow = '';
      el.style.willChange = '';
    }
  }, []);

  const applyTransform = useCallback(
    (dx: number, animate: boolean, durationMs = CANCEL_ANIMATION_MS) => {
      const el = foregroundRef.current;
      const internalUl = internalUnderlayRef.current;
      const extUl = latestExternalRefs.current.underlay?.current;
      const extScrim = latestExternalRefs.current.scrim?.current;
      const reduced = prefersReducedMotion();
      const width = gestureRef.current.width || (el?.offsetWidth ?? 375);
      const clampedDx = Math.max(0, Math.min(width, dx));
      const progress = width > 0 ? clampedDx / width : 0;
      const offsetPct = -UNDERLAY_PARALLAX_PERCENT * (1 - progress);
      const scrimOpacity = (1 - progress) * SCRIM_MAX_OPACITY;

      if (el) {
        el.style.transition =
          animate && !reduced ? `transform ${durationMs}ms ${EASING}` : 'none';
        el.style.willChange = clampedDx > 0 && !reduced ? 'transform' : '';
        el.style.transform =
          clampedDx > 0 && !reduced ? `translate3d(${clampedDx}px, 0, 0)` : '';
        el.style.boxShadow =
          clampedDx > 0 && !reduced ? '-10px 0 28px rgba(0, 0, 0, 0.22)' : '';
      }
      if (extUl) {
        extUl.style.transition =
          animate && !reduced ? `transform ${durationMs}ms ${EASING}` : 'none';
        extUl.style.transform = reduced ? '' : `translate3d(${offsetPct}%, 0, 0)`;
      }
      if (extScrim) {
        extScrim.style.transition =
          animate && !reduced ? `opacity ${durationMs}ms ${EASING}` : 'none';
        extScrim.style.opacity = String(scrimOpacity);
      }
      if (internalUl) {
        internalUl.style.transition =
          animate && !reduced
            ? `transform ${durationMs}ms ${EASING}, opacity ${durationMs}ms ease`
            : 'none';
        internalUl.style.transform = reduced ? '' : `translate3d(${offsetPct}%, 0, 0)`;
        internalUl.style.opacity = clampedDx > 0 ? '1' : '0';
      }
      onDragProgress?.(progress);
      return progress;
    },
    [onDragProgress],
  );

  const clearTimers = useCallback(() => {
    if (completeTimerRef.current !== null) {
      clearTimeout(completeTimerRef.current);
      completeTimerRef.current = null;
    }
    if (cancelTimerRef.current !== null) {
      clearTimeout(cancelTimerRef.current);
      cancelTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      const wasNativeSwipeActive = nativeSwipeActiveRef.current;
      const hadActiveGesture =
        gestureRef.current.active ||
        gestureRef.current.locked ||
        wasNativeSwipeActive ||
        completeTimerRef.current !== null ||
        cancelTimerRef.current !== null;
      clearTimers();
      gestureRef.current.active = false;
      gestureRef.current.locked = false;
      setDraggingAttr(false);
      // 仅在手势中途被打断卸载时通知原生回滚；已 commitNativeSwipeBackPop() 的情况绝不覆盖
      if (wasNativeSwipeActive) {
        nativeSwipeActiveRef.current = false;
        setNativeSwipeBackProgress(0, false, false);
      }
      if (hadActiveGesture) {
        clearForegroundInlineStyles();
        clearExternalInlineStyles(true);
      }
    };
  }, [clearExternalInlineStyles, clearForegroundInlineStyles, clearTimers, setDraggingAttr]);

  const handleTouchStart = useCallback(
    (e: React.TouchEvent<HTMLDivElement>) => {
      if (!enabled || registry.isDisabled()) return;
      if (e.touches.length !== 1) return;
      const touch = e.touches[0];
      if (touch.clientX > EDGE_START_MAX_PX) return;

      clearTimers();

      const width = foregroundRef.current?.offsetWidth || window.innerWidth || 375;
      gestureRef.current = {
        active: true,
        locked: false,
        startX: touch.clientX,
        startY: touch.clientY,
        startTime: performance.now(),
        lastX: touch.clientX,
        lastTime: performance.now(),
        width,
      };
    },
    [clearTimers, enabled, registry],
  );

  const handleTouchMove = useCallback(
    (e: React.TouchEvent<HTMLDivElement>) => {
      const g = gestureRef.current;
      if (!g.active || !enabled || registry.isDisabled()) return;
      const touch = e.touches[0];
      if (!touch) return;
      const dx = touch.clientX - g.startX;
      const dy = touch.clientY - g.startY;

      if (!g.locked) {
        if (Math.abs(dy) > Math.abs(dx) * 1.2 && Math.abs(dy) > 8) {
          g.active = false;
          return;
        }
        if (dx > 8) {
          g.locked = true;
          setDraggingAttr(true);
        } else {
          return;
        }
      }

      g.lastX = touch.clientX;
      g.lastTime = performance.now();
      const progress = applyTransform(dx, false);
      nativeSwipeActiveRef.current = true;
      setNativeSwipeBackProgress(progress, true);
    },
    [applyTransform, enabled, registry, setDraggingAttr],
  );

  const handleTouchEnd = useCallback(() => {
    const g = gestureRef.current;
    if (!g.active) return;
    g.active = false;

    if (!g.locked) {
      return;
    }
    g.locked = false;
    setDraggingAttr(false);

    const dx = Math.max(0, g.lastX - g.startX);
    const dt = Math.max(16, g.lastTime - g.startTime);
    const velocity = dx / dt;
    const shouldPop =
      dx > g.width * POP_DISTANCE_RATIO ||
      (velocity >= POP_VELOCITY_PX_PER_MS && dx >= POP_VELOCITY_MIN_DX);

    if (shouldPop) {
      if (prefersReducedMotion()) {
        nativeSwipeActiveRef.current = false;
        commitNativeSwipeBackPop();
        clearForegroundInlineStyles();
        clearExternalInlineStyles(true);
        onDragProgress?.(0);
        flushSync(() => {
          onBack();
        });
        return;
      }
      applyTransform(g.width, true, POP_ANIMATION_MS);
      nativeSwipeActiveRef.current = true;
      setNativeSwipeBackProgress(1, true);
      completeTimerRef.current = setTimeout(() => {
        completeTimerRef.current = null;
        nativeSwipeActiveRef.current = false;
        commitNativeSwipeBackPop();
        clearExternalInlineStyles(true);
        flushSync(() => {
          onBack();
        });
      }, POP_ANIMATION_MS);
      return;
    }

    applyTransform(0, true, CANCEL_ANIMATION_MS);
    nativeSwipeActiveRef.current = false;
    setNativeSwipeBackProgress(0, false, false);
    cancelTimerRef.current = setTimeout(() => {
      cancelTimerRef.current = null;
      clearForegroundInlineStyles();
      const extUl = latestExternalRefs.current.underlay?.current;
      const extScrim = latestExternalRefs.current.scrim?.current;
      if (extUl) {
        extUl.style.transition = '';
        extUl.style.transform = '';
      }
      if (extScrim) {
        extScrim.style.transition = '';
      }
    }, CANCEL_ANIMATION_MS);
  }, [
    applyTransform,
    clearExternalInlineStyles,
    clearForegroundInlineStyles,
    onBack,
    onDragProgress,
    setDraggingAttr,
  ]);

  const handleTouchCancel = useCallback(() => {
    const g = gestureRef.current;
    if (!g.active && !g.locked) return;
    const wasLocked = g.locked;
    g.active = false;
    g.locked = false;
    setDraggingAttr(false);
    nativeSwipeActiveRef.current = false;
    setNativeSwipeBackProgress(0, false, false);
    if (!wasLocked) {
      return;
    }
    if (cancelTimerRef.current !== null) {
      clearTimeout(cancelTimerRef.current);
      cancelTimerRef.current = null;
    }
    if (prefersReducedMotion()) {
      clearForegroundInlineStyles();
      clearExternalInlineStyles(true);
      onDragProgress?.(0);
      return;
    }
    applyTransform(0, true, CANCEL_ANIMATION_MS);
    cancelTimerRef.current = setTimeout(() => {
      cancelTimerRef.current = null;
      clearForegroundInlineStyles();
      const extUl = latestExternalRefs.current.underlay?.current;
      const extScrim = latestExternalRefs.current.scrim?.current;
      if (extUl) {
        extUl.style.transition = '';
        extUl.style.transform = '';
      }
      if (extScrim) {
        extScrim.style.transition = '';
      }
    }, CANCEL_ANIMATION_MS);
  }, [
    applyTransform,
    clearExternalInlineStyles,
    clearForegroundInlineStyles,
    onDragProgress,
    setDraggingAttr,
  ]);

  return (
    <SwipeBackDisableContext.Provider value={registry}>
      <div
        ref={containerRef}
        className={`relative h-full w-full ${className}`}
        data-swipe-dragging="false"
        onTouchStart={handleTouchStart}
        onTouchMove={handleTouchMove}
        onTouchEnd={handleTouchEnd}
        onTouchCancel={handleTouchCancel}
      >
        {underlay && (
          <div
            ref={internalUnderlayRef}
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 overflow-hidden"
            style={{ opacity: 0, transform: `translate3d(-${UNDERLAY_PARALLAX_PERCENT}%, 0, 0)` }}
          >
            {underlay}
          </div>
        )}
        <div
          ref={foregroundRef}
          className={`relative h-full w-full bg-[var(--lg-page-bg)] ${foregroundClassName}`}
        >
          {children}
        </div>
      </div>
    </SwipeBackDisableContext.Provider>
  );
}
