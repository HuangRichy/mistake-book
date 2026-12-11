import { Check, Folder, Layers, Loader2, Save } from 'lucide-react';
import { useI18n } from '../../i18n';
import type { PageTask } from './types';

export interface CaptureSaveBarProps {
  pageCount: number;
  activePage: PageTask;
  activePageSelectedCount: number;
  activePageCanSave: boolean;
  unsavedQuestionCount: number;
  saving: boolean;
  saveProgress: string;
  targetFolderName: string;
  targetFolderColor?: string;
  onOpenFolderPicker?: () => void;
  onSaveCurrent: () => void;
  onSaveAll: () => void;
}

/**
 * 底部悬浮液态玻璃保存栏（Web / Android 端展示，iOS 原生端由 NativeIOSKit 接管）：
 * 降低背景白雾浓度更通透；严格限定 left-3 right-3 mx-auto max-w-md，确保小屏不溢出裁切
 */
export function CaptureSaveBar({
  pageCount,
  activePage,
  activePageSelectedCount,
  activePageCanSave,
  unsavedQuestionCount,
  saving,
  saveProgress,
  targetFolderName,
  targetFolderColor,
  onOpenFolderPicker,
  onSaveCurrent,
  onSaveAll,
}: CaptureSaveBarProps) {
  const { t } = useI18n();
  const isStreamingLayout = Boolean(activePage.streamingLayout);
  const discoveredCount = activePage.streamedCount ?? activePage.questions.length;

  return (
    <div
      className="no-print lg-animate-spring-up fixed left-3 right-3 z-30 mx-auto max-w-md"
      style={{ bottom: 'calc(84px + env(safe-area-inset-bottom))' }}
    >
      {pageCount === 1 ? (
        <div className="lg-capsule flex items-center justify-between gap-3 py-1.5 pl-4 pr-1.5">
          <div className="min-w-0 flex-1">
            <p className="truncate text-[13px] font-semibold tabular-nums leading-tight text-[var(--lg-text)]">
              {saving
                ? saveProgress || t('capture.saveBar.saving')
                : isStreamingLayout
                  ? discoveredCount > 0
                    ? t('capture.saveBar.locatingFoundCompact', { count: discoveredCount })
                    : t('capture.saveBar.locating')
                  : activePage.saved
                    ? t('capture.saveBar.pageSavedTitle', { count: activePage.savedIds.length })
                    : t('capture.saveBar.selectedCompact', {
                        selected: activePageSelectedCount,
                        total: activePage.questions.length,
                      })}
            </p>
            <button
              type="button"
              disabled={saving}
              onClick={onOpenFolderPicker}
              className="mt-0.5 inline-flex max-w-full items-center gap-1 text-[12px] text-[var(--lg-text-secondary)] active:opacity-65 disabled:opacity-45"
            >
              <Folder
                className="h-3 w-3 shrink-0"
                style={targetFolderColor ? { color: targetFolderColor } : undefined}
              />
              <span className="truncate">
                {t('capture.saveBar.saveToFolder', { folder: targetFolderName })}
              </span>
            </button>
          </div>

          <button
            type="button"
            disabled={!activePageCanSave || saving || isStreamingLayout}
            onClick={onSaveCurrent}
            className="lg-primary-pill h-10 shrink-0 whitespace-nowrap px-4 text-[14px] font-semibold"
          >
            {saving ? (
              <>
                <Loader2 className="h-4 w-4 shrink-0 animate-spin" />
                <span>{t('capture.saveBar.savingShort')}</span>
              </>
            ) : isStreamingLayout ? (
              <>
                <Loader2 className="h-4 w-4 shrink-0 animate-spin" />
                <span>{t('capture.saveBar.locatingShort')}</span>
              </>
            ) : activePage.saved ? (
              <>
                <Check className="h-4 w-4 shrink-0" />
                <span>{t('capture.saveBar.savedBtn')}</span>
              </>
            ) : (
              <>
                <Save className="h-4 w-4 shrink-0" />
                <span>{t('capture.saveBar.saveSelected')}</span>
              </>
            )}
          </button>
        </div>
      ) : (
        <div className="lg-bar rounded-[22px] p-2.5">
          <div className="mb-2 flex items-center justify-between gap-2 px-1">
            {saving && saveProgress ? (
              <p className="min-w-0 flex-1 truncate text-[12px] font-medium text-[var(--lg-accent)]">
                {saveProgress}
              </p>
            ) : (
              <button
                type="button"
                disabled={saving}
                onClick={onOpenFolderPicker}
                className="inline-flex min-w-0 items-center gap-1.5 rounded-full bg-[var(--lg-surface-secondary)] px-2.5 py-1 text-[12px] font-medium text-[var(--lg-text-secondary)] active:opacity-70 disabled:opacity-45"
              >
                <Folder
                  className="h-3.5 w-3.5 shrink-0"
                  style={targetFolderColor ? { color: targetFolderColor } : undefined}
                />
                <span className="truncate">
                  {t('capture.saveBar.saveToFolder', { folder: targetFolderName })}
                </span>
              </button>
            )}
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={!activePageCanSave || saving || isStreamingLayout}
              onClick={onSaveCurrent}
              className="lg-pill-btn h-10 min-w-0 flex-1 whitespace-nowrap px-3 text-[13px] font-semibold tabular-nums"
            >
              {isStreamingLayout ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[var(--lg-accent)]" />
                  <span className="truncate">{t('capture.saveBar.locatingShortEllipsis')}</span>
                </>
              ) : activePage.saved ? (
                <>
                  <Check className="h-3.5 w-3.5 shrink-0 text-[var(--lg-green)]" />
                  <span className="truncate">{t('capture.saveBar.pageSavedShort')}</span>
                </>
              ) : (
                <>
                  <Save className="h-3.5 w-3.5 shrink-0" />
                  <span className="truncate">
                    {t('capture.saveBar.saveCurrentCount', {
                      selected: activePageSelectedCount,
                      total: activePage.questions.length,
                    })}
                  </span>
                </>
              )}
            </button>

            <button
              type="button"
              disabled={unsavedQuestionCount === 0 || saving}
              onClick={onSaveAll}
              className="lg-primary-pill h-10 shrink-0 whitespace-nowrap px-4 text-[13px] font-semibold tabular-nums"
            >
              {saving ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
                  <span>{t('capture.saveBar.savingBtn')}</span>
                </>
              ) : (
                <>
                  <Layers className="h-3.5 w-3.5 shrink-0" />
                  <span>
                    {t('capture.saveBar.saveAllCount', { count: unsavedQuestionCount })}
                  </span>
                </>
              )}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
