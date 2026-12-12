import { Check, Folder, Layers, Loader2, Save } from 'lucide-react';
import { useI18n } from '../../i18n';
import { useIsAndroidM3 } from '../../utils/platform';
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
 * 底部悬浮保存栏：
 * - Android 端使用 Material 3 色调悬浮容器 + Assist Chip + Filled / Tonal Button（适配底部 80dp Navigation Bar 与平板 600px+ Navigation Rail）
 * - Web / 鸿蒙保留克制液态玻璃胶囊（iOS 原生端由 NativeIOSKit 接管）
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
  const isAndroidM3 = useIsAndroidM3();
  const isStreamingLayout = Boolean(activePage.streamingLayout);
  const discoveredCount = activePage.streamedCount ?? activePage.questions.length;

  if (isAndroidM3) {
    return (
      <div className="no-print m3-floating-above-nav fixed left-3 right-3 z-30 mx-auto max-w-[688px]">
        {pageCount === 1 ? (
          <div className="flex items-center justify-between gap-3 rounded-[20px] bg-[var(--md-sys-color-surface-container-high)] py-2 pl-4 pr-2 shadow-[var(--md-sys-elevation-level3)]">
            <div className="min-w-0 flex-1">
              <p className="truncate text-[14px] font-medium tabular-nums leading-tight text-[var(--md-sys-color-on-surface)]">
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
                className="mt-0.5 inline-flex min-h-[28px] max-w-full items-center gap-1.5 text-[12px] font-medium text-[var(--md-sys-color-on-surface-variant)] active:opacity-70 disabled:opacity-40"
              >
                <Folder
                  className="h-3.5 w-3.5 shrink-0"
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
              data-emphasis="primary"
              className="m3-extended-fab min-h-[48px] shrink-0 whitespace-nowrap px-4 text-[14px]"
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
          <div className="rounded-[20px] bg-[var(--md-sys-color-surface-container-high)] p-3 shadow-[var(--md-sys-elevation-level3)]">
            <div className="mb-2.5 flex items-center justify-between gap-2">
              {saving && saveProgress ? (
                <p className="min-w-0 flex-1 truncate text-[13px] font-medium text-[var(--md-sys-color-primary)]">
                  {saveProgress}
                </p>
              ) : (
                <button
                  type="button"
                  disabled={saving}
                  onClick={onOpenFolderPicker}
                  className="m3-assist-chip max-w-full"
                >
                  <Folder
                    className="h-4 w-4 shrink-0"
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
                className="m3-btn-tonal min-w-0 flex-1 whitespace-nowrap px-3 text-[13px] tabular-nums"
              >
                {isStreamingLayout ? (
                  <>
                    <Loader2 className="h-4 w-4 shrink-0 animate-spin" />
                    <span className="truncate">{t('capture.saveBar.locatingShortEllipsis')}</span>
                  </>
                ) : activePage.saved ? (
                  <>
                    <Check className="h-4 w-4 shrink-0 text-[var(--md-sys-color-success)]" />
                    <span className="truncate">{t('capture.saveBar.pageSavedShort')}</span>
                  </>
                ) : (
                  <>
                    <Save className="h-4 w-4 shrink-0" />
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
                className="m3-btn-filled shrink-0 whitespace-nowrap px-4 text-[13px] tabular-nums"
              >
                {saving ? (
                  <>
                    <Loader2 className="h-4 w-4 shrink-0 animate-spin" />
                    <span>{t('capture.saveBar.savingBtn')}</span>
                  </>
                ) : (
                  <>
                    <Layers className="h-4 w-4 shrink-0" />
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

  return (
    <div
      className="no-print lg-animate-spring-up fixed left-3 right-3 z-30 mx-auto max-w-md"
      style={{ bottom: 'calc(84px + var(--safe-bottom))' }}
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
