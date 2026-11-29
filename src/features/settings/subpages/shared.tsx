import { useMemo, type ReactNode } from 'react';
import { AlertCircle, CheckCircle2, ChevronLeft, Info } from 'lucide-react';
import { isNativeIOSPlatform } from 'native-ios-kit';
import {
  useNativeTopBar,
  type NativeTopBarItem,
} from '../../../utils/nativeIOSKit';

export type SettingsSubpageId =
  | 'appearance'
  | 'ai_models'
  | 'sync'
  | 'data_backup'
  | 'advanced';

export interface StatusNotice {
  type: 'success' | 'error' | 'info';
  text: string;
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
  if (!ts) return '尚未同步';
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

  const styles =
    notice.type === 'success'
      ? 'border-[var(--lg-green)]/30 bg-[var(--lg-green-soft)] text-[var(--lg-green)]'
      : notice.type === 'error'
        ? 'border-[var(--lg-red)]/30 bg-[var(--lg-red-soft)] text-[var(--lg-red)]'
        : 'border-[var(--lg-accent-border)] bg-[var(--lg-accent-soft)] text-[var(--lg-accent)]';

  const Icon =
    notice.type === 'success'
      ? CheckCircle2
      : notice.type === 'error'
        ? AlertCircle
        : Info;

  return (
    <div
      role="status"
      className={`flex items-start gap-2 rounded-xl border px-3 py-2.5 text-[12px] leading-relaxed ${styles}`}
    >
      <Icon className="mt-0.5 h-4 w-4 shrink-0" />
      <span className="break-all font-medium">{notice.text}</span>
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
 * 原生 iOS 二级/三级设置子页容器：
 * - iOS 原生端隐藏网页顶栏，由 NativeIOSKit 真原生液态玻璃顶栏接管 + 顶部边缘柔化，彻底杜绝滚动穿模；
 * - Android / Web 保留吸顶网页导航栏。
 */
export function SubpageShell({
  title,
  onBack,
  backLabel = '设置',
  zIndexClass = 'z-[28]',
  rightAction,
  nativeTopBarPriority = 20,
  allowNativeTopBarWhileTabBarHidden = false,
  nativeRightItems,
  onNativeRightItemPress,
  children,
}: SubpageShellProps) {
  const isNativeIOS = isNativeIOSPlatform();

  const nativeTopBarConfig = useMemo(() => {
    if (!isNativeIOS) return null;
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
    isNativeIOS,
    nativeTopBarPriority,
    allowNativeTopBarWhileTabBarHidden,
    title,
    nativeRightItems,
    onBack,
    onNativeRightItemPress,
  ]);

  useNativeTopBar(nativeTopBarConfig);

  return (
    <div
      className={`fixed inset-x-0 bottom-0 top-0 ${zIndexClass} mx-auto w-full max-w-md overflow-y-auto bg-[var(--lg-bg)] pb-[calc(6.5rem+env(safe-area-inset-bottom))]`}
      role="region"
      aria-label={title}
    >
      {isNativeIOS ? (
        <div aria-hidden="true" className="ios-scroll-edge-top no-print" />
      ) : (
        <header
          className="lg-subpage-header sticky top-0 z-40 flex items-center justify-between px-2 pb-2.5"
          style={{ paddingTop: 'calc(env(safe-area-inset-top) + 10px)' }}
        >
          <button
            type="button"
            onClick={onBack}
            className="inline-flex min-h-[36px] min-w-[68px] items-center gap-0.5 rounded-full px-2 text-[15px] font-medium text-[var(--lg-accent)] active:opacity-65"
          >
            <ChevronLeft className="h-5 w-5 -ml-1" strokeWidth={2.2} />
            <span>{backLabel}</span>
          </button>

          <h2 className="lg-nav-title truncate px-2 text-center">{title}</h2>

          <div className="flex min-w-[68px] items-center justify-end pr-2">
            {rightAction}
          </div>
        </header>
      )}

      <div
        className="relative z-0 space-y-5 px-4 pt-4"
        style={
          isNativeIOS
            ? { paddingTop: 'calc(env(safe-area-inset-top) + 56px)' }
            : undefined
        }
      >
        {children}
      </div>
    </div>
  );
}
