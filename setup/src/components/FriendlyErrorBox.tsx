import { useEffect, useMemo, useRef, useState } from 'react';
import { dict, type Lang } from '../i18n';
import { formatSetupFriendlyError } from '../utils/friendlyError';

interface FriendlyErrorBoxProps {
  error: unknown;
  lang: Lang;
  style?: React.CSSProperties;
}

export default function FriendlyErrorBox({ error, lang, style }: FriendlyErrorBoxProps) {
  const t = dict[lang];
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

  const info = useMemo(() => formatSetupFriendlyError(error), [error]);

  if (error === null || error === undefined || error === '') {
    return null;
  }

  const localizedEntry = info.i18nKey
    ? (t.friendlyErrorErrors as Record<string, { title: string; message: string } | undefined>)[
        info.i18nKey
      ]
    : undefined;

  const title = localizedEntry?.title ?? info.title;
  const message = localizedEntry?.message ?? info.message;

  const diagnostics = [
    '[MistakeBook Setup Diagnostics]',
    `Category: ${info.category}`,
    `Title: ${title}`,
    `Detail: ${info.technicalDetail || '(empty)'}`,
  ].join('\n');

  const handleCopy = async () => {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(diagnostics);
      } else {
        const ta = document.createElement('textarea');
        ta.value = diagnostics;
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
    <div className="banner banner-err friendly-error-box" style={style} role="alert">
      <strong>{title}</strong>
      <p style={{ marginTop: 4 }}>{message}</p>
      {info.technicalDetail && (
        <>
          <div className="row" style={{ marginTop: 8, gap: 8 }}>
            <button
              type="button"
              className="btn friendly-error-btn"
              onClick={() => setExpanded((prev) => !prev)}
            >
              {expanded ? t.friendlyErrorHideDetail : t.friendlyErrorViewDetail}
            </button>
            <button
              type="button"
              className="btn friendly-error-btn"
              onClick={() => void handleCopy()}
            >
              {copied ? t.friendlyErrorCopiedDiagnostics : t.friendlyErrorCopyDiagnostics}
            </button>
          </div>
          {expanded && (
            <pre className="friendly-error-detail mono">{info.technicalDetail}</pre>
          )}
        </>
      )}
    </div>
  );
}
