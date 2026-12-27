import { useEffect, useState } from 'react';
import { NativeIOSKit } from 'native-ios-kit';

export type ViewportMode = 'portrait-phone' | 'compact-wide' | 'expanded-dual';
export type VerticalBarEdge = 'none' | 'left' | 'right';

export interface FoldCreaseRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface VerticalBarEdgePayload {
  verticalBarEdge: VerticalBarEdge;
  insetPt: number;
}

export interface ViewportState {
  mode: ViewportMode;
  width: number;
  height: number;
  aspectRatio: number;
  isFoldSquareExpanded: boolean;
  navLayout: 'bottom-tab' | 'side-rail' | 'collapsible-sidebar';
  dualPaneRatio: [number, number] | null;
  creaseGapPx: number;
  verticalBarEdge: VerticalBarEdge;
  verticalBarInsetPt: number;
  foldCreaseRect: FoldCreaseRect | null;
}

const FALLBACK_VIEWPORT_STATE: ViewportState = {
  mode: 'portrait-phone',
  width: 0,
  height: 0,
  aspectRatio: 0,
  isFoldSquareExpanded: false,
  navLayout: 'bottom-tab',
  dualPaneRatio: null,
  creaseGapPx: 0,
  verticalBarEdge: 'none',
  verticalBarInsetPt: 0,
  foldCreaseRect: null,
};

function sanitizeVerticalBarEdge(raw: unknown): VerticalBarEdge {
  if (raw === 'left' || raw === 'right') return raw;
  return 'none';
}

function sanitizeFoldCreaseRect(raw: unknown): FoldCreaseRect | null {
  if (!raw || typeof raw !== 'object') return null;
  const candidate =
    'foldCreaseRect' in (raw as Record<string, unknown>)
      ? (raw as { foldCreaseRect?: unknown }).foldCreaseRect
      : raw;
  if (!candidate || typeof candidate !== 'object') return null;
  const obj = candidate as Partial<FoldCreaseRect>;
  if (
    typeof obj.x !== 'number' ||
    typeof obj.y !== 'number' ||
    typeof obj.width !== 'number' ||
    typeof obj.height !== 'number' ||
    !Number.isFinite(obj.x) ||
    !Number.isFinite(obj.y) ||
    !Number.isFinite(obj.width) ||
    !Number.isFinite(obj.height) ||
    obj.width <= 0 ||
    obj.height <= 0
  ) {
    return null;
  }
  return {
    x: Math.round(obj.x),
    y: Math.round(obj.y),
    width: Math.round(obj.width),
    height: Math.round(obj.height),
  };
}

export function computeViewportState(
  width: number,
  height: number,
  nativeHints?: {
    verticalBarEdge?: VerticalBarEdge;
    verticalBarInsetPt?: number;
    foldCreaseRect?: FoldCreaseRect | null;
  },
): ViewportState {
  const verticalBarEdge = sanitizeVerticalBarEdge(nativeHints?.verticalBarEdge);
  const verticalBarInsetPt =
    typeof nativeHints?.verticalBarInsetPt === 'number' &&
    Number.isFinite(nativeHints.verticalBarInsetPt) &&
    nativeHints.verticalBarInsetPt > 0
      ? Math.round(nativeHints.verticalBarInsetPt)
      : 0;
  const foldCreaseRect = nativeHints?.foldCreaseRect ?? null;

  if (
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0
  ) {
    return {
      ...FALLBACK_VIEWPORT_STATE,
      verticalBarEdge,
      verticalBarInsetPt,
      foldCreaseRect,
    };
  }

  const aspectRatio = width / height;
  const heightToWidth = height / width;

  if (width < 540 && heightToWidth >= 1.6) {
    return {
      mode: 'portrait-phone',
      width,
      height,
      aspectRatio,
      isFoldSquareExpanded: false,
      navLayout: verticalBarEdge !== 'none' ? 'side-rail' : 'bottom-tab',
      dualPaneRatio: null,
      creaseGapPx: foldCreaseRect ? Math.max(16, foldCreaseRect.width) : 0,
      verticalBarEdge,
      verticalBarInsetPt,
      foldCreaseRect,
    };
  }

  if (width < 740) {
    return {
      mode: 'compact-wide',
      width,
      height,
      aspectRatio,
      isFoldSquareExpanded: false,
      navLayout: 'side-rail',
      dualPaneRatio: null,
      creaseGapPx: foldCreaseRect ? Math.max(16, foldCreaseRect.width) : 0,
      verticalBarEdge,
      verticalBarInsetPt,
      foldCreaseRect,
    };
  }

  const isFoldSquareExpanded =
    width <= 960 && aspectRatio >= 0.85 && aspectRatio <= 1.25;

  if (isFoldSquareExpanded || foldCreaseRect !== null) {
    return {
      mode: 'expanded-dual',
      width,
      height,
      aspectRatio,
      isFoldSquareExpanded: isFoldSquareExpanded || foldCreaseRect !== null,
      navLayout: 'side-rail',
      dualPaneRatio: [50, 50],
      creaseGapPx: foldCreaseRect ? Math.max(24, foldCreaseRect.width) : 28,
      verticalBarEdge,
      verticalBarInsetPt,
      foldCreaseRect,
    };
  }

  return {
    mode: 'expanded-dual',
    width,
    height,
    aspectRatio,
    isFoldSquareExpanded: false,
    navLayout: width >= 1024 ? 'collapsible-sidebar' : 'side-rail',
    dualPaneRatio: [42, 58],
    creaseGapPx: 16,
    verticalBarEdge,
    verticalBarInsetPt,
    foldCreaseRect,
  };
}

function isSameDualPaneRatio(
  a: [number, number] | null,
  b: [number, number] | null,
): boolean {
  if (a === null && b === null) return true;
  if (a === null || b === null) return false;
  return a[0] === b[0] && a[1] === b[1];
}

function isSameCreaseRect(
  a: FoldCreaseRect | null,
  b: FoldCreaseRect | null,
): boolean {
  if (a === null && b === null) return true;
  if (a === null || b === null) return false;
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

function isSameViewportState(a: ViewportState, b: ViewportState): boolean {
  return (
    a.mode === b.mode &&
    a.width === b.width &&
    a.height === b.height &&
    a.navLayout === b.navLayout &&
    a.creaseGapPx === b.creaseGapPx &&
    a.isFoldSquareExpanded === b.isFoldSquareExpanded &&
    a.verticalBarEdge === b.verticalBarEdge &&
    a.verticalBarInsetPt === b.verticalBarInsetPt &&
    isSameCreaseRect(a.foldCreaseRect, b.foldCreaseRect) &&
    isSameDualPaneRatio(a.dualPaneRatio, b.dualPaneRatio)
  );
}

// 仅读取布局视口（window.innerWidth / innerHeight），避免 iOS 软键盘弹起缩减 visualViewport.height 导致三态布局跳变
function readCurrentViewportSize(): { width: number; height: number } | null {
  if (typeof window === 'undefined') {
    return null;
  }
  const docEl = typeof document !== 'undefined' ? document.documentElement : null;
  const width =
    Number.isFinite(window.innerWidth) && window.innerWidth > 0
      ? Math.round(window.innerWidth)
      : Math.round(docEl?.clientWidth ?? 0);
  const height =
    Number.isFinite(window.innerHeight) && window.innerHeight > 0
      ? Math.round(window.innerHeight)
      : Math.round(docEl?.clientHeight ?? 0);
  return { width, height };
}

export function useViewportMode(): ViewportState {
  const [state, setState] = useState<ViewportState>(() => {
    const size = readCurrentViewportSize();
    return size
      ? computeViewportState(size.width, size.height)
      : { ...FALLBACK_VIEWPORT_STATE };
  });

  useEffect(() => {
    if (typeof window === 'undefined') {
      return;
    }

    let rafId: number | null = null;
    let verticalBarEdge: VerticalBarEdge = 'none';
    let verticalBarInsetPt = 0;
    let foldCreaseRect: FoldCreaseRect | null = null;
    let disposed = false;

    const updateNow = (): void => {
      rafId = null;
      const size = readCurrentViewportSize();
      if (!size) return;
      const next = computeViewportState(size.width, size.height, {
        verticalBarEdge,
        verticalBarInsetPt,
        foldCreaseRect,
      });
      setState((prev) => (isSameViewportState(prev, next) ? prev : next));
    };

    const scheduleUpdate = (): void => {
      if (rafId !== null) return;
      if (typeof window.requestAnimationFrame === 'function') {
        rafId = window.requestAnimationFrame(updateNow);
      } else {
        updateNow();
      }
    };

    const applyVerticalBarPayload = (payload: unknown): void => {
      if (!payload || typeof payload !== 'object') return;
      const obj = payload as Partial<VerticalBarEdgePayload>;
      verticalBarEdge = sanitizeVerticalBarEdge(obj.verticalBarEdge);
      verticalBarInsetPt =
        typeof obj.insetPt === 'number' && Number.isFinite(obj.insetPt) && obj.insetPt > 0
          ? Math.round(obj.insetPt)
          : 0;
      scheduleUpdate();
    };

    const applyFoldCreasePayload = (payload: unknown): void => {
      foldCreaseRect = sanitizeFoldCreaseRect(payload);
      scheduleUpdate();
    };

    const handleVerticalBarWindowEvent = (ev: Event): void => {
      const detail = (ev as CustomEvent<unknown>).detail;
      applyVerticalBarPayload(detail ?? ev);
    };

    const handleFoldCreaseWindowEvent = (ev: Event): void => {
      const detail = (ev as CustomEvent<unknown>).detail;
      applyFoldCreasePayload(detail ?? ev);
    };

    window.addEventListener('resize', scheduleUpdate);
    window.addEventListener('verticalBarEdgeChanged', handleVerticalBarWindowEvent);
    window.addEventListener('foldCreaseChanged', handleFoldCreaseWindowEvent);
    window.addEventListener('mistakebook:fold-crease', handleFoldCreaseWindowEvent);

    // 可选监听 NativeIOSKit 插件事件与初始查询（使用窄结构接口避免强依赖并发编辑中的 plugin definitions）
    const iosPlugin = NativeIOSKit as unknown as {
      addListener?: (
        eventName: string,
        listener: (payload: unknown) => void,
      ) => Promise<{ remove: () => Promise<void> }>;
      getVerticalBarEdge?: () => Promise<Partial<VerticalBarEdgePayload>>;
    };
    const pluginRemovers: Array<{ remove: () => Promise<void> }> = [];
    if (typeof iosPlugin?.addListener === 'function') {
      void iosPlugin
        .addListener('verticalBarEdgeChanged', applyVerticalBarPayload)
        .then((handle) => {
          if (disposed) {
            void handle.remove().catch(() => undefined);
          } else {
            pluginRemovers.push(handle);
          }
        })
        .catch(() => undefined);
      void iosPlugin
        .addListener('foldCreaseChanged', applyFoldCreasePayload)
        .then((handle) => {
          if (disposed) {
            void handle.remove().catch(() => undefined);
          } else {
            pluginRemovers.push(handle);
          }
        })
        .catch(() => undefined);
    }
    if (typeof iosPlugin?.getVerticalBarEdge === 'function') {
      void iosPlugin
        .getVerticalBarEdge()
        .then((res) => {
          if (!disposed) {
            applyVerticalBarPayload(res);
          }
        })
        .catch(() => undefined);
    }

    let observer: ResizeObserver | null = null;
    if (
      typeof ResizeObserver !== 'undefined' &&
      typeof document !== 'undefined' &&
      document.documentElement
    ) {
      observer = new ResizeObserver(scheduleUpdate);
      observer.observe(document.documentElement);
    }

    scheduleUpdate();

    return () => {
      disposed = true;
      window.removeEventListener('resize', scheduleUpdate);
      window.removeEventListener('verticalBarEdgeChanged', handleVerticalBarWindowEvent);
      window.removeEventListener('foldCreaseChanged', handleFoldCreaseWindowEvent);
      window.removeEventListener('mistakebook:fold-crease', handleFoldCreaseWindowEvent);
      for (const handle of pluginRemovers) {
        void handle.remove().catch(() => undefined);
      }
      if (observer) {
        observer.disconnect();
      }
      if (
        rafId !== null &&
        typeof window.cancelAnimationFrame === 'function'
      ) {
        window.cancelAnimationFrame(rafId);
      }
    };
  }, []);

  return state;
}
