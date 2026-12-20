import { useEffect, useMemo, useRef, useState } from 'react';
import { useI18n } from '../i18n';
import { formatFriendlyError } from '../utils/friendlyError';

export interface FriendlyErrorBannerProps {
  error: unknown;
  context?: string;
  className?: string;
  compact?: boolean;
  onDismiss?: () => void;
  action?: {
    label: string;
    onClick: () => void;
  };
}

export function FriendlyErrorBanner({
  error,
  context,
  className = '',
  compact = false,
  onDismiss,
  action,
}: FriendlyErrorBannerProps) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  const info = useMemo(() => formatFriendlyError(error, context), [error, context]);

  if (error === null || error === undefined || error === '') {
    return null;
  }

  const resolveI18nText = (key: string, fallback: string): string => {
    const value = t(key as Parameters<typeof t>[0]);
    return value && value !== key ? value : fallback;
  };

  const title = info.i18nKey
    ? resolveI18nText(`${info.i18nKey}.title`, info.title)
    : info.title;
  const message = info.i18nKey
    ? resolveI18nText(`${info.i18nKey}.message`, info.message)
    : info.message;

  const diagnosticPayload = [
    `[MistakeBook Diagnostics]`,
    `Category: ${info.category}`,
    context ? `Context: ${context}` : null,
    `Title: ${title}`,
    `Detail: ${info.technicalDetail || '(empty)'}`,
  ]
    .filter(Boolean)
    .join('\n');

  const handleCopy = async () => {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(diagnosticPayload);
      } else {
        const ta = document.createElement('textarea');
        ta.value = diagnosticPayload;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
      }
      setCopied(true);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        setCopied(false);
      }, 2000);
    } catch {
      setCopied(false);
    }
  };

  return (
    <div
      role="alert"
      className={`rounded-2xl border border-rose-200/80 bg-rose-50/90 text-rose-950 dark:border-rose-500/35 dark:bg-rose-950/35 dark:text-rose-100 ${
        compact ? 'px-3 py-2.5 text-xs' : 'px-4 py-3 text-sm'
      } ${className}`}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <p className="font-semibold leading-snug text-rose-900 dark:text-rose-100">
            {title}
          </p>
          <p className="mt-1 leading-relaxed text-rose-800/95 dark:text-rose-200/90">
            {message}
          </p>
        </div>
        {onDismiss && (
          <button
            type="button"
            onClick={onDismiss}
            aria-label={t('common.close')}
            className="shrink-0 rounded-lg px-1.5 py-0.5 text-xs text-rose-700 hover:bg-rose-100 dark:text-rose-300 dark:hover:bg-rose-900/50"
          >
            ×
          </button>
        )}
      </div>

      <div className="mt-2.5 flex flex-wrap items-center gap-2">
        {action && (
          <button
            type="button"
            onClick={action.onClick}
            className="rounded-lg bg-rose-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-rose-700"
          >
            {action.label}
          </button>
        )}
        {info.technicalDetail && (
          <>
            <button
              type="button"
              onClick={() => setExpanded((prev) => !prev)}
              className="rounded-lg border border-rose-300/80 bg-white/70 px-2.5 py-1 text-xs font-medium text-rose-800 hover:bg-white dark:border-rose-500/40 dark:bg-rose-900/30 dark:text-rose-200 dark:hover:bg-rose-900/50"
            >
              {expanded ? t('friendlyError.hideDetail') : t('friendlyError.viewDetail')}
            </button>
            <button
              type="button"
              onClick={() => void handleCopy()}
              className="rounded-lg border border-rose-300/80 bg-white/70 px-2.5 py-1 text-xs font-medium text-rose-800 hover:bg-white dark:border-rose-500/40 dark:bg-rose-900/30 dark:text-rose-200 dark:hover:bg-rose-900/50"
            >
              {copied
                ? t('friendlyError.copiedDiagnostics')
                : t('friendlyError.copyDiagnostics')}
            </button>
          </>
        )}
      </div>

      {expanded && info.technicalDetail && (
        <pre className="mt-2.5 max-h-44 overflow-auto whitespace-pre-wrap break-all rounded-xl border border-rose-200/70 bg-white/80 p-2.5 font-mono text-[11px] leading-relaxed text-rose-900/90 dark:border-rose-500/30 dark:bg-black/30 dark:text-rose-200/90">
          {info.technicalDetail}
        </pre>
      )}
    </div>
  );
}

export default FriendlyErrorBanner;
