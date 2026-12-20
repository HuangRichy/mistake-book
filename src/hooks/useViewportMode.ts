import { useEffect, useState } from 'react';

export type ViewportMode = 'portrait-phone' | 'compact-wide' | 'expanded-dual';

export interface ViewportState {
  mode: ViewportMode;
  width: number;
  height: number;
  aspectRatio: number;
  isFoldSquareExpanded: boolean;
  navLayout: 'bottom-tab' | 'side-rail' | 'collapsible-sidebar';
  dualPaneRatio: [number, number] | null;
  creaseGapPx: number;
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
};

export function computeViewportState(
  width: number,
  height: number,
): ViewportState {
  if (
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0
  ) {
    return { ...FALLBACK_VIEWPORT_STATE };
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
      navLayout: 'bottom-tab',
      dualPaneRatio: null,
      creaseGapPx: 0,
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
      creaseGapPx: 0,
    };
  }

  const isFoldSquareExpanded =
    width <= 960 && aspectRatio >= 0.85 && aspectRatio <= 1.25;

  if (isFoldSquareExpanded) {
    return {
      mode: 'expanded-dual',
      width,
      height,
      aspectRatio,
      isFoldSquareExpanded: true,
      navLayout: 'side-rail',
      dualPaneRatio: [50, 50],
      creaseGapPx: 28,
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

function isSameViewportState(a: ViewportState, b: ViewportState): boolean {
  return (
    a.mode === b.mode &&
    a.width === b.width &&
    a.height === b.height &&
    a.navLayout === b.navLayout &&
    a.creaseGapPx === b.creaseGapPx &&
    a.isFoldSquareExpanded === b.isFoldSquareExpanded &&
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

    const updateNow = (): void => {
      rafId = null;
      const size = readCurrentViewportSize();
      if (!size) return;
      const next = computeViewportState(size.width, size.height);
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

    window.addEventListener('resize', scheduleUpdate);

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
      window.removeEventListener('resize', scheduleUpdate);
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
