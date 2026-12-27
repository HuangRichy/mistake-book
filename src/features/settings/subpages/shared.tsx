import { createContext, useContext, useMemo, useRef, useState, type ReactNode } from 'react';
import { AlertCircle, ArrowLeft, CheckCircle2, ChevronLeft, Info } from 'lucide-react';
import { isNativeIOSPlatform } from 'native-ios-kit';
import { t, useI18n } from '../../../i18n';
import {
  hasNativeShellChrome,
  useNativeTopBar,
  type NativeTopBarItem,
} from '../../../utils/nativeIOSKit';
import { useIsAndroidM3, useIsHarmonyDesign } from '../../../utils/platform';
import { useHideTabBarForSubpage } from '../../../utils/nativeTabBar';
import { FriendlyErrorBanner } from '../../../components/FriendlyErrorBanner';
import { TopScrollEdge } from '../../../components/TopScrollEdge';
import { formatFriendlyError } from '../../../utils/friendlyError';

export const SettingsDualPaneContext = createContext(false);

export type SettingsSubpageId =
  | 'appearance'
  | 'print_export'
  | 'ai_models'
  | 'sync'
  | 'data_backup'
  | 'advanced'
  | 'signing_update';

export interface StatusNotice {
  type: 'success' | 'error' | 'info';
  text: string;
  rawError?: unknown;
  context?: string;
}

export const DEFAULT_OPENAI_BASE_URL = 'https://api.openai.com/v1';
export const DEFAULT_OPENAI_MODEL = 'gpt-4o';
export const DEFAULT_GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com';
export const DEFAULT_GEMINI_MODEL = 'gemini-2.5-flash';

export const DEFAULT_WEBDAV_FORM = {
  url: 'https://dav.jianguoyun.com/dav/',
  username: '',
  password: '',
  remoteDir: '/MistakeBook',
};

export const DEFAULT_SUPABASE_FORM = {
  url: '',
  anonKey: '',
  bucket: 'mistake-book',
};

export function formatBytes(bytes: number): string {
  if (bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let value = bytes;
  let unitIdx = 0;
  while (value >= 1024 && unitIdx < units.length - 1) {
    value /= 1024;
    unitIdx += 1;
  }
  return `${value >= 10 || unitIdx === 0 ? value.toFixed(0) : value.toFixed(2)} ${units[unitIdx]}`;
}

export function formatDateTime(ts?: number): string {
  if (!ts) return t('sync.neverSynced');
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function formatLogTime(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function NoticeBanner({ notice }: { notice: StatusNotice | null }) {
  if (!notice) return null;

  if (notice.type === 'error') {
    const errorInput = notice.rawError ?? notice.text;
    const classified = formatFriendlyError(errorInput, notice.context);
    if (notice.rawError !== undefined || classified.category !== 'unknown') {
      return (
        <FriendlyErrorBanner
          error={errorInput}
          context={notice.context}
          compact
        />
      );
    }
  }

  const tone =
    notice.type === 'success' ? 'success' : notice.type === 'error' ? 'error' : 'info';

  const Icon =
    notice.type === 'success'
      ? CheckCircle2
      : notice.type === 'error'
        ? AlertCircle
        : Info;

  return (
    <div
      role={notice.type === 'error' ? 'alert' : 'status'}
      data-tone={tone}
      className="lg-banner"
    >
      <Icon className="lg-banner-icon h-4 w-4" />
      <span className="min-w-0 flex-1 break-words">{notice.text}</span>
    </div>
  );
}

interface SubpageShellProps {
  title: string;
  onBack: () => void;
  backLabel?: string;
  zIndexClass?: string;
  rightAction?: ReactNode;
  nativeTopBarPriority?: number;
  allowNativeTopBarWhileTabBarHidden?: boolean;
  nativeRightItems?: NativeTopBarItem[];
  onNativeRightItemPress?: (itemId: string) => void;
  children: ReactNode;
}

/**
 * 多平台二级/三级设置子页容器：
 * - iOS / HarmonyOS 原生端隐藏网页顶栏，由原生壳顶栏接管，彻底杜绝滚动穿模与重复顶栏；
 * - Android 端使用 Material 3 Top App Bar（Material 返回箭头 + 滚动切换 surfaceContainer 提亮）；
 * - Web / 鸿蒙浏览器预览保留吸顶网页导航栏。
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
  children,
}: SubpageShellProps) {
  const isNativeIOS = isNativeIOSPlatform();
  const hasNativeChrome = hasNativeShellChrome();
  const isAndroidM3 = useIsAndroidM3();
  const isHarmonyDesign = useIsHarmonyDesign();
  const isDualPane = useContext(SettingsDualPaneContext);
  useHideTabBarForSubpage(!isDualPane);
  const resolvedZIndexClass = zIndexClass ?? (isAndroidM3 ? 'z-[35]' : 'z-[28]');
  const [subpageScrolled, setSubpageScrolled] = useState(false);
  const subpageTopEdgeRef = useRef<HTMLDivElement | null>(null);
  const { t: tr } = useI18n();
  const resolvedBackLabel = backLabel ?? tr('settings.title');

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
          <h2 className="text-[17px] font-semibold tracking-[-0.015em] text-[var(--lg-text)]">
            {title}
          </h2>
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
      className={`settings-detail fixed inset-x-0 bottom-0 top-0 ${resolvedZIndexClass} mx-auto w-full overflow-hidden bg-[var(--lg-bg)] ${
        isHarmonyDesign ? 'hm-subpage-shell' : 'max-w-md'
      }`}
      role="region"
      aria-label={title}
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
        className="h-full w-full overflow-y-auto overscroll-y-contain pb-[calc(44px+var(--safe-bottom))]"
        onScroll={(e) => {
          const st = e.currentTarget.scrollTop;
          if (subpageTopEdgeRef.current) {
            subpageTopEdgeRef.current.style.opacity = String(Math.min(1, Math.max(0, st / 28)));
          }
          const next = st > 8;
          setSubpageScrolled((prev) => (prev === next ? prev : next));
        }}
      >
        {!hasNativeChrome && (
          <header
            className="lg-subpage-header sticky top-0 z-40 grid grid-cols-[minmax(76px,1fr)_auto_minmax(76px,1fr)] items-center px-1.5 pb-2"
            style={{ paddingTop: 'calc(var(--safe-top) + 8px)' }}
          >
            <button
              type="button"
              onClick={onBack}
              className="inline-flex min-h-[44px] items-center justify-self-start gap-0.5 rounded-full pl-1 pr-2.5 text-[16px] text-[var(--lg-accent)] active:opacity-60"
            >
              <ChevronLeft className="h-[22px] w-[22px]" strokeWidth={2.4} />
              <span className="truncate">{resolvedBackLabel}</span>
            </button>

            <h2 className="lg-nav-title max-w-[56vw] truncate text-center sm:max-w-[240px]">
              {title}
            </h2>

            <div className="flex min-h-[44px] items-center justify-end justify-self-end pr-2.5">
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
              ? { paddingTop: 'calc(var(--safe-top) + 64px)' }
              : undefined
          }
        >
          {children}
        </div>
      </div>
    </div>
  );
}
