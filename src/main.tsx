import { Component, StrictMode } from 'react';
import type { ErrorInfo, ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import './index.css';
import { App } from './App';
import { t } from './i18n';
import {
  cleanupExpiredBackupCacheFiles,
  exportBackupZip,
} from './services/sync/zipBackup';
import {
  appLogger,
  cleanupExpiredLogCacheFiles,
  redactSensitiveText,
} from './utils/appLogger';
import { initPlatform } from './utils/platform';

// 同步初始化多平台设计系统标记（<html data-platform="ios|android|harmony|web">）
initPlatform();

// 原生端启动时静默清理超过 24 小时的分享缓存文件（替代不安全的 30s 定时删文件）
void cleanupExpiredLogCacheFiles();
void cleanupExpiredBackupCacheFiles();

interface ErrorBoundaryState {
  error: Error | null;
  componentStack: string | null;
  copied: boolean;
  exporting: boolean;
  exportMessage: string | null;
}

class AppErrorBoundary extends Component<{ children: ReactNode }, ErrorBoundaryState> {
  state: ErrorBoundaryState = {
    error: null,
    componentStack: null,
    copied: false,
    exporting: false,
    exportMessage: null,
  };

  private copyResetTimer: number | null = null;

  static getDerivedStateFromError(error: Error): Partial<ErrorBoundaryState> {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    const stack = info.componentStack?.trim() || null;
    this.setState({ componentStack: stack });
    console.error('[AppErrorBoundary]', error, stack);
    appLogger.error('system', `渲染异常边界捕获：${error?.message || String(error)}`, {
      name: error?.name || 'Error',
      stack: error?.stack?.slice(0, 320),
    });
  }

  componentWillUnmount(): void {
    if (this.copyResetTimer !== null) {
      window.clearTimeout(this.copyResetTimer);
      this.copyResetTimer = null;
    }
  }

  private buildErrorDetailsText(): string {
    const { error, componentStack } = this.state;
    const lines = [
      `Time: ${new Date().toISOString()}`,
      `URL: ${typeof window !== 'undefined' ? window.location.href : 'N/A'}`,
      `UserAgent: ${typeof navigator !== 'undefined' ? navigator.userAgent : 'N/A'}`,
      `Error: ${error?.name || 'Error'}: ${error?.message || String(error)}`,
    ];
    if (error?.stack) {
      lines.push('', '--- JS Stack ---', error.stack.trim());
    }
    if (componentStack) {
      lines.push('', '--- Component Stack ---', componentStack);
    }
    return redactSensitiveText(lines.join('\n'));
  }

  private handleCopyDetails = async () => {
    const text = this.buildErrorDetailsText();
    let ok = false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        ok = true;
      }
    } catch {
      ok = false;
    }

    if (!ok && typeof document !== 'undefined') {
      try {
        const textarea = document.createElement('textarea');
        textarea.value = text;
        textarea.setAttribute('readonly', '');
        textarea.style.position = 'fixed';
        textarea.style.opacity = '0';
        document.body.appendChild(textarea);
        textarea.select();
        ok = document.execCommand('copy');
        document.body.removeChild(textarea);
      } catch {
        ok = false;
      }
    }

    if (ok) {
      this.setState({ copied: true });
      if (this.copyResetTimer !== null) {
        window.clearTimeout(this.copyResetTimer);
      }
      this.copyResetTimer = window.setTimeout(() => {
        this.setState({ copied: false });
        this.copyResetTimer = null;
      }, 2200);
    } else {
      this.setState({
        exportMessage: t('errorBoundary.copyFailed'),
      });
    }
  };

  private handleEmergencyBackup = async () => {
    if (this.state.exporting) return;
    this.setState({ exporting: true, exportMessage: t('errorBoundary.backupProgress') });
    try {
      const result = await exportBackupZip();
      this.setState({
        exporting: false,
        exportMessage: t('errorBoundary.backupDone', {
          fileName: result.fileName,
          questions: result.activeQuestions,
          blobs: result.blobCount,
        }),
      });
    } catch (err) {
      this.setState({
        exporting: false,
        exportMessage:
          err instanceof Error
            ? t('errorBoundary.backupFailed', { error: redactSensitiveText(err.message) })
            : t('errorBoundary.backupFailedGeneric'),
      });
    }
  };

  render(): ReactNode {
    const { error, componentStack, copied, exporting, exportMessage } = this.state;
    if (!error) {
      return this.props.children;
    }

    const safeErrorMessage = redactSensitiveText(error.message || String(error));
    const safeErrorStack = error.stack ? redactSensitiveText(error.stack.trim()) : null;
    const safeComponentStack = componentStack ? redactSensitiveText(componentStack) : null;

    return (
      <div className="lg-canvas flex min-h-[100dvh] items-center justify-center px-5 py-10">
        <div className="lg-card w-full max-w-sm space-y-4 p-5 text-[var(--lg-text)]">
          <div className="space-y-1">
            <h1 className="text-[17px] font-semibold">{t('errorBoundary.title')}</h1>
            <p className="text-[12px] leading-relaxed text-[var(--lg-text-secondary)]">
              {t('errorBoundary.desc')}
            </p>
          </div>

          <pre className="max-h-32 overflow-auto whitespace-pre-wrap break-all rounded-2xl border border-[var(--lg-card-border)] bg-[var(--lg-surface-secondary)] p-3 font-mono text-[11px] text-[var(--lg-red)]">
            {safeErrorMessage}
          </pre>

          {safeErrorStack && (
            <details className="rounded-2xl border border-[var(--lg-card-border)] bg-[var(--lg-surface-secondary)]">
              <summary className="cursor-pointer px-3 py-2 text-[11px] font-semibold text-[var(--lg-text-secondary)]">
                {t('errorBoundary.stackSummary')}
              </summary>
              <pre className="max-h-36 overflow-auto whitespace-pre-wrap break-all border-t border-[var(--lg-card-border)] p-3 font-mono text-[10px] leading-relaxed text-[var(--lg-text-secondary)]">
                {safeErrorStack}
              </pre>
            </details>
          )}

          {safeComponentStack && (
            <div className="space-y-1">
              <p className="text-[11px] font-semibold text-[var(--lg-text-secondary)]">
                {t('errorBoundary.componentStack')}
              </p>
              <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-all rounded-2xl border border-[var(--lg-card-border)] bg-[var(--lg-surface-secondary)] p-3 font-mono text-[10px] leading-relaxed text-[var(--lg-text-secondary)]">
                {safeComponentStack}
              </pre>
            </div>
          )}

          {exportMessage && (
            <p className="rounded-xl bg-[var(--lg-surface-secondary)] px-3 py-2 text-[12px] text-[var(--lg-text-secondary)]">
              {exportMessage}
            </p>
          )}

          <div className="flex flex-col gap-2">
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="lg-primary-pill h-11 w-full text-[14px] font-semibold"
            >
              {t('errorBoundary.reload')}
            </button>
            <button
              type="button"
              onClick={() => void this.handleCopyDetails()}
              className="lg-pill-btn h-10 w-full text-[13px] font-semibold"
            >
              {copied ? t('errorBoundary.copied') : t('errorBoundary.copy')}
            </button>
            <button
              type="button"
              disabled={exporting}
              onClick={() => void this.handleEmergencyBackup()}
              className="lg-pill-btn h-10 w-full text-[13px] font-semibold disabled:opacity-50"
            >
              {exporting ? t('errorBoundary.backingUp') : t('errorBoundary.backup')}
            </button>
          </div>
        </div>
      </div>
    );
  }
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <AppErrorBoundary>
      <App />
    </AppErrorBoundary>
  </StrictMode>,
);
