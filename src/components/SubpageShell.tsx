import { useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { ArrowLeft, ChevronLeft } from 'lucide-react';
import { isNativeIOSPlatform } from 'native-ios-kit';
import { useI18n } from '../i18n';
import {
  hasNativeShellChrome,
  useNativeTopBar,
  type NativeTopBarItem,
} from '../utils/nativeIOSKit';
import { useIsAndroidM3, useIsHarmonyDesign } from '../utils/platform';
import { useHideTabBarForSubpage } from '../utils/nativeTabBar';
import { SwipeBackContainer } from './SwipeBackContainer';
import { TopScrollEdge } from './TopScrollEdge';

export interface SubpageShellProps {
  title: string;
  onBack: () => void;
  backLabel?: string;
  zIndexClass?: string;
  rightAction?: ReactNode;
  nativeTopBarPriority?: number;
  allowNativeTopBarWhileTabBarHidden?: boolean;
  nativeRightItems?: NativeTopBarItem[];
  onNativeRightItemPress?: (itemId: string) => void;
  isDualPane?: boolean;
  showBackInDualPane?: boolean;
  enableSwipeBack?: boolean;
  underlayLayerRef?: RefObject<HTMLDivElement | null>;
  scrimLayerRef?: RefObject<HTMLDivElement | null>;
  children: ReactNode;
}

/**
 * 多平台二级/三级设置子页容器：
 * - iOS / HarmonyOS 原生端隐藏网页顶栏，由原生壳顶栏接管；
 * - Android 端使用 Material 3 Top App Bar（仅 Android 触发 setSubpageScrolled 状态更新）；
 * - 移动端单栏模式内置左边缘 0–28px 交互式侧滑返回手势（自动避让画布编辑态与减弱动态效果）。
 */
export function SubpageShell({
  title,
  onBack,
  backLabel,
  zIndexClass,
  rightAction,
  nativeTopBarPriority = 20,
  allowNativeTopBarWhileTabBarHidden = false,
  nativeRightItems,
  onNativeRightItemPress,
  isDualPane = false,
  showBackInDualPane = false,
  enableSwipeBack = true,
  underlayLayerRef,
  scrimLayerRef,
  children,
}: SubpageShellProps) {
  const isNativeIOS = isNativeIOSPlatform();
  const hasNativeChrome = hasNativeShellChrome();
  const isAndroidM3 = useIsAndroidM3();
  const isHarmonyDesign = useIsHarmonyDesign();
  useHideTabBarForSubpage(!isDualPane);
  const resolvedZIndexClass = zIndexClass ?? (isAndroidM3 ? 'z-[35]' : 'z-[28]');
  const [subpageScrolled, setSubpageScrolled] = useState(false);
  const subpageScrollRef = useRef<HTMLDivElement | null>(null);
  const subpageTopEdgeRef = useRef<HTMLDivElement | null>(null);
  const { t: tr } = useI18n();
  const resolvedBackLabel = backLabel ?? tr('settings.title');

  useEffect(() => {
    if (subpageScrollRef.current) {
      subpageScrollRef.current.scrollTop = 0;
    }
    if (subpageTopEdgeRef.current) {
      subpageTopEdgeRef.current.style.opacity = '0';
    }
  }, []);

  const nativeTopBarConfig = useMemo(() => {
    if (!hasNativeChrome || isDualPane) return null;
    return {
      priority: nativeTopBarPriority,
      allowWhileTabBarHidden: allowNativeTopBarWhileTabBarHidden,
      leftItems: [{ id: 'back', icon: 'chevron.left' }],
      centerTitle: title,
      rightItems: nativeRightItems,
      onItemPress: (itemId: string) => {
        if (itemId === 'back') {
          onBack();
          return;
        }
        onNativeRightItemPress?.(itemId);
      },
    };
  }, [
    hasNativeChrome,
    isDualPane,
    nativeTopBarPriority,
    allowNativeTopBarWhileTabBarHidden,
    title,
    nativeRightItems,
    onBack,
    onNativeRightItemPress,
  ]);

  useNativeTopBar(nativeTopBarConfig);

  if (isDualPane) {
    return (
      <div
        className="settings-detail relative w-full overflow-hidden rounded-2xl border border-[var(--lg-separator)] bg-[var(--lg-bg)] pb-6"
        role="region"
        aria-label={title}
      >
        <div className="flex items-center justify-between gap-2 border-b border-[var(--lg-separator)] px-4 py-3">
          <div className="flex min-w-0 items-center gap-2">
            {showBackInDualPane && (
              <button
                type="button"
                onClick={onBack}
                aria-label={tr('common.back')}
                className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-[var(--lg-accent)] transition hover:bg-[var(--lg-surface-secondary)] active:opacity-70"
              >
                <ChevronLeft className="h-5 w-5" strokeWidth={2.2} />
              </button>
            )}
            <h2 className="truncate text-[17px] font-semibold tracking-[-0.015em] text-[var(--lg-text)]">
              {title}
            </h2>
          </div>
          {rightAction && <div className="flex shrink-0 items-center">{rightAction}</div>}
        </div>
        <div className="space-y-6 px-4 pt-4">{children}</div>
      </div>
    );
  }

  if (isAndroidM3) {
    return (
      <div
        className={`settings-detail fixed inset-0 ${resolvedZIndexClass} overflow-y-auto bg-[var(--md-sys-color-surface)] pb-[calc(44px+var(--safe-bottom))]`}
        role="region"
        aria-label={title}
        onScroll={(e) => {
          const scrolled = e.currentTarget.scrollTop > 4;
          setSubpageScrolled((prev) => (prev === scrolled ? prev : scrolled));
        }}
      >
        <header
          className="m3-top-app-bar"
          data-scrolled={subpageScrolled ? 'true' : 'false'}
        >
          <div className="m3-top-app-bar-row" data-has-leading="true">
            <button
              type="button"
              onClick={onBack}
              aria-label={tr('common.back')}
              className="m3-icon-btn text-[var(--md-sys-color-on-surface)]"
            >
              <ArrowLeft className="h-6 w-6" strokeWidth={2} />
            </button>

            <h2 className="m3-top-app-bar-title">{title}</h2>

            {rightAction && (
              <div className="flex shrink-0 items-center justify-end">
                {rightAction}
              </div>
            )}
          </div>
        </header>

        <div className="relative z-0 mx-auto w-full max-w-[720px] space-y-6 px-4 pt-3">
          {children}
        </div>
      </div>
    );
  }

  return (
    <div
      className={`settings-detail absolute inset-0 ${resolvedZIndexClass} mx-auto w-full overflow-hidden bg-transparent ${
        isHarmonyDesign ? 'hm-subpage-shell' : 'max-w-md md:max-w-[720px]'
      }`}
      role="region"
      aria-label={title}
    >
      <SwipeBackContainer
        enabled={enableSwipeBack}
        onBack={onBack}
        foregroundClassName="bg-[var(--lg-page-bg)]"
        underlayLayerRef={underlayLayerRef}
        scrimLayerRef={scrimLayerRef}
      >
        {hasNativeChrome && isNativeIOS && (
          <TopScrollEdge
            ref={subpageTopEdgeRef}
            position="absolute"
            zIndexClass="z-30"
            style={{ opacity: 0 }}
            className="ios-subpage-scroll-edge-top no-print"
          />
        )}

        <div
          ref={subpageScrollRef}
          className="h-full w-full overflow-y-auto overscroll-y-contain pb-[calc(44px+var(--safe-bottom))]"
          onScroll={(e) => {
            const st = e.currentTarget.scrollTop;
            if (subpageTopEdgeRef.current) {
              subpageTopEdgeRef.current.style.opacity = String(Math.min(1, Math.max(0, st / 20)));
            }
          }}
        >
          {!hasNativeChrome && (
            <header
              className="lg-subpage-header sticky top-0 z-40 grid grid-cols-[minmax(60px,1fr)_auto_minmax(60px,1fr)] items-center px-4 pb-2"
              style={{ paddingTop: 'calc(var(--safe-top) + 8px)' }}
            >
              {/* iOS 26+ 导航栏：悬浮玻璃圆形返回按钮，仅保留图标 */}
              <button
                type="button"
                onClick={onBack}
                aria-label={resolvedBackLabel}
                title={resolvedBackLabel}
                data-shape="circle"
                className="lg-glass-btn justify-self-start"
              >
                <ChevronLeft className="h-[22px] w-[22px] -translate-x-px" strokeWidth={2.2} />
              </button>

              <h2 className="lg-nav-title max-w-[56vw] truncate text-center sm:max-w-[240px]">
                {title}
              </h2>

              <div className="flex min-h-[44px] items-center justify-end justify-self-end">
                {rightAction}
              </div>
            </header>
          )}

          <div
            className={`relative z-0 space-y-6 px-4 pt-5 ${
              isHarmonyDesign ? 'mx-auto w-full max-w-[720px]' : ''
            }`}
            style={
              hasNativeChrome
                ? { paddingTop: 'calc(max(env(safe-area-inset-top, 0px), var(--safe-top)) + 68px)' }
                : undefined
            }
          >
            {children}
          </div>
        </div>
      </SwipeBackContainer>
    </div>
  );
}
