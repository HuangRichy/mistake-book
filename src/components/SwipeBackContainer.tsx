import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';

const EDGE_START_MAX_PX = 28;
const POP_DISTANCE_RATIO = 0.35;
const POP_VELOCITY_PX_PER_MS = 0.55;
const POP_VELOCITY_MIN_DX = 28;
const UNDERLAY_PARALLAX_PERCENT = 24;

interface SwipeBackDisableRegistry {
  acquire: () => () => void;
  isDisabled: () => boolean;
}

const SwipeBackDisableContext = createContext<SwipeBackDisableRegistry | null>(null);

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
  children: ReactNode;
  underlay?: ReactNode;
  /** 可选：同步告知父级边缘手势进度 (0..1) 以驱动底层页面 -24% -> 0% 视差 */
  onDragProgress?: (progress: number) => void;
}

/**
 * 交互式左边缘侧滑返回容器：
 * - 监听屏幕左缘 0–28px 横向拖拽，前景跟随右移，底层执行 -24% -> 0% 视差位移
 * - 位移超过视口宽度 35% 或快速向右轻甩时完成返回
 * - 当 BBoxEditor / MaskEraserModal 激活或 disabled 时自动暂停
 * - 严格尊重 `prefers-reduced-motion`
 */
export function SwipeBackContainer({
  enabled = true,
  onBack,
  className = '',
  children,
  underlay,
  onDragProgress,
}: SwipeBackContainerProps) {
  const localDisableCountRef = useRef(0);
  const foregroundRef = useRef<HTMLDivElement | null>(null);
  const underlayRef = useRef<HTMLDivElement | null>(null);
  const [dragging, setDragging] = useState(false);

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

  const applyTransform = useCallback(
    (dx: number, animate: boolean) => {
      const el = foregroundRef.current;
      const ul = underlayRef.current;
      const reduced = prefersReducedMotion();
      const width = gestureRef.current.width || (el?.offsetWidth ?? 375);
      const clampedDx = Math.max(0, Math.min(width, dx));
      const progress = width > 0 ? clampedDx / width : 0;

      if (el) {
        el.style.transition =
          animate && !reduced ? 'transform 260ms cubic-bezier(0.22, 1, 0.36, 1)' : 'none';
        el.style.transform =
          clampedDx > 0 && !reduced ? `translate3d(${clampedDx}px, 0, 0)` : '';
        el.style.boxShadow =
          clampedDx > 0 && !reduced ? '-8px 0 28px rgba(0, 0, 0, 0.14)' : '';
      }
      if (ul) {
        const offsetPct = -UNDERLAY_PARALLAX_PERCENT * (1 - progress);
        ul.style.transition =
          animate && !reduced ? 'transform 260ms cubic-bezier(0.22, 1, 0.36, 1), opacity 260ms ease' : 'none';
        ul.style.transform = reduced ? '' : `translate3d(${offsetPct}%, 0, 0)`;
        ul.style.opacity = clampedDx > 0 ? '1' : '0';
      }
      onDragProgress?.(progress);
    },
    [onDragProgress],
  );

  const completeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    return () => {
      if (completeTimerRef.current !== null) {
        clearTimeout(completeTimerRef.current);
      }
    };
  }, []);

  const handleTouchStart = useCallback(
    (e: React.TouchEvent<HTMLDivElement>) => {
      if (!enabled || registry.isDisabled()) return;
      if (e.touches.length !== 1) return;
      const touch = e.touches[0];
      if (touch.clientX > EDGE_START_MAX_PX) return;

      if (completeTimerRef.current !== null) {
        clearTimeout(completeTimerRef.current);
        completeTimerRef.current = null;
      }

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
    [enabled, registry],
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
          setDragging(true);
        } else {
          return;
        }
      }

      g.lastX = touch.clientX;
      g.lastTime = performance.now();
      applyTransform(dx, false);
    },
    [applyTransform, enabled, registry],
  );

  const handleTouchEnd = useCallback(() => {
    const g = gestureRef.current;
    if (!g.active) return;
    g.active = false;

    if (!g.locked) {
      return;
    }
    g.locked = false;
    setDragging(false);

    const dx = Math.max(0, g.lastX - g.startX);
    const dt = Math.max(16, g.lastTime - g.startTime);
    const velocity = dx / dt;
    const shouldPop =
      dx > g.width * POP_DISTANCE_RATIO ||
      (velocity >= POP_VELOCITY_PX_PER_MS && dx >= POP_VELOCITY_MIN_DX);

    if (shouldPop) {
      if (prefersReducedMotion()) {
        applyTransform(0, false);
        onBack();
        return;
      }
      applyTransform(g.width, true);
      completeTimerRef.current = setTimeout(() => {
        completeTimerRef.current = null;
        onBack();
      }, 240);
      return;
    }

    applyTransform(0, true);
  }, [applyTransform, onBack]);

  return (
    <SwipeBackDisableContext.Provider value={registry}>
      <div
        className={`relative h-full w-full ${className}`}
        data-swipe-dragging={dragging ? 'true' : 'false'}
        onTouchStart={handleTouchStart}
        onTouchMove={handleTouchMove}
        onTouchEnd={handleTouchEnd}
        onTouchCancel={handleTouchEnd}
      >
        {underlay && (
          <div
            ref={underlayRef}
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 overflow-hidden"
            style={{ opacity: 0, transform: `translate3d(-${UNDERLAY_PARALLAX_PERCENT}%, 0, 0)` }}
          >
            {underlay}
          </div>
        )}
        <div ref={foregroundRef} className="relative h-full w-full will-change-transform">
          {children}
        </div>
      </div>
    </SwipeBackDisableContext.Provider>
  );
}
