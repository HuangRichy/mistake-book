import { createContext, useContext, type ReactNode, type RefObject } from 'react';
import { AlertCircle, CheckCircle2, Info } from 'lucide-react';
import { SubpageShell as BaseSubpageShell } from '../../../components/SubpageShell';
import { t } from '../../../i18n';
import type { NativeTopBarItem } from '../../../utils/nativeIOSKit';
import { FriendlyErrorBanner } from '../../../components/FriendlyErrorBanner';
import { formatFriendlyError, redactSensitiveErrorText } from '../../../utils/friendlyError';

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
export const DEFAULT_GEMINI_MODEL = 'gemini-helium';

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
      <span className="min-w-0 flex-1 break-words">
        {notice.type === 'error' ? redactSensitiveErrorText(notice.text) : notice.text}
      </span>
    </div>
  );
}

interface SubpageShellProps {
  title: string;
  onBack: () => void;
  backLabel?: string;
  zIndexClass?: string;
  rightAction?: ReactNode;
  showBackInDualPane?: boolean;
  nativeTopBarPriority?: number;
  allowNativeTopBarWhileTabBarHidden?: boolean;
  nativeRightItems?: NativeTopBarItem[];
  onNativeRightItemPress?: (itemId: string) => void;
  underlayLayerRef?: RefObject<HTMLDivElement | null>;
  scrimLayerRef?: RefObject<HTMLDivElement | null>;
  children: ReactNode;
}

/**
 * 设置子页壳组件（透传双栏上下文到通用 `src/components/SubpageShell.tsx`）
 */
export function SubpageShell(props: SubpageShellProps) {
  const isDualPane = useContext(SettingsDualPaneContext);
  return <BaseSubpageShell {...props} isDualPane={isDualPane} />;
}
