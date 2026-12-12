import { useCallback, useMemo, type ChangeEvent, type RefObject } from 'react';
import { getRuntimePlatform } from '../../../utils/harmonyBridge';
import { Download, Loader2, RefreshCw, Trash2, Upload } from 'lucide-react';
import type { NativeTopBarItem } from 'native-ios-kit';
import type { StorageStats } from '../../../db';
import { useI18n, type TranslationKey } from '../../../i18n';
import { haptics } from '../../../utils/haptics';
import { useIsAndroidM3 } from '../../../utils/platform';
import {
  formatBytes,
  NoticeBanner,
  SubpageShell,
  type StatusNotice,
} from './shared';

interface DataBackupSubpageProps {
  configLoaded: boolean;
  storageStats: StorageStats | null;
  statsLoading: boolean;
  syncing: boolean;
  exporting: boolean;
  importing: boolean;
  cleaningBlobs: boolean;
  backupNotice: StatusNotice | null;
  fileInputRef: RefObject<HTMLInputElement>;
  onRefreshStats: () => void;
  onExportZip: () => void;
  onSelectImportFile: () => void;
  onImportZipChange: (e: ChangeEvent<HTMLInputElement>) => void;
  onCleanOrphanBlobs: () => void;
  onBack: () => void;
}

function getPlatformBackupHintKey(): TranslationKey {
  const platform = getRuntimePlatform();
  if (platform === 'ios') {
    return 'dataBackup.hintIos';
  }
  if (platform === 'android' || platform === 'harmonyos') {
    return 'dataBackup.hintMobile';
  }
  return 'dataBackup.hintWeb';
}

export function DataBackupSubpage({
  configLoaded,
  storageStats,
  statsLoading,
  syncing,
  exporting,
  importing,
  cleaningBlobs,
  backupNotice,
  fileInputRef,
  onRefreshStats,
  onExportZip,
  onSelectImportFile,
  onImportZipChange,
  onCleanOrphanBlobs,
  onBack,
}: DataBackupSubpageProps) {
  const { t } = useI18n();
  const isAndroidM3 = useIsAndroidM3();
  const actionDisabled =
    !configLoaded || syncing || exporting || importing || cleaningBlobs;

  const nativeRightItems = useMemo<NativeTopBarItem[]>(
    () => [
      {
        id: 'refresh',
        icon: 'arrow.clockwise',
        disabled: statsLoading,
        loading: statsLoading,
      },
    ],
    [statsLoading],
  );

  const handleNativeRightItemPress = useCallback(
    (itemId: string) => {
      if (itemId === 'refresh') {
        onRefreshStats();
      }
    },
    [onRefreshStats],
  );

  return (
    <SubpageShell
      title={t('dataBackup.title')}
      onBack={onBack}
      nativeRightItems={nativeRightItems}
      onNativeRightItemPress={handleNativeRightItemPress}
      rightAction={
        <button
          type="button"
          disabled={statsLoading}
          onClick={() => {
            void haptics.impactLight();
            onRefreshStats();
          }}
          aria-label={t('dataBackup.refreshStatsAria')}
          data-tone={isAndroidM3 ? 'primary' : undefined}
          className={
            isAndroidM3
              ? 'm3-icon-btn'
              : 'inline-flex h-8 w-8 items-center justify-center rounded-full text-[var(--lg-accent)] active:opacity-65 disabled:opacity-45'
          }
        >
          <RefreshCw
            className={`${isAndroidM3 ? 'h-5 w-5' : 'h-4 w-4'} ${statsLoading ? 'animate-spin' : ''}`}
          />
        </button>
      }
    >
      <section>
        <h3 className="lg-group-header">{t('dataBackup.localStorageHeader')}</h3>
        <div className="lg-inset-group">
          <div className="lg-list-row justify-between">
            <span className="lg-row-title">{t('dataBackup.localQuestionsLabel')}</span>
            <span className="lg-row-value tabular-nums">
              {storageStats
                ? t('dataBackup.localQuestionsCount', { count: storageStats.activeCount })
                : '—'}
              {storageStats && storageStats.deletedCount > 0
                ? t('dataBackup.deletedCountSuffix', { count: storageStats.deletedCount })
                : ''}
            </span>
          </div>
          <div className="lg-list-row justify-between">
            <span className="lg-row-title">{t('dataBackup.imageCacheLabel')}</span>
            <span className="lg-row-value tabular-nums">
              {storageStats
                ? t('dataBackup.imageCacheVal', {
                    size: formatBytes(storageStats.totalBlobBytes),
                    count: storageStats.blobCount,
                  })
                : '—'}
            </span>
          </div>
        </div>
      </section>

      <section>
        <h3 className="lg-group-header">{t('dataBackup.offlineBackupHeader')}</h3>
        <div className="lg-inset-group">
          {syncing && (
            <div className="lg-list-row py-3">
              <div className="lg-banner w-full" data-tone="warning" role="status">
                <span className="min-w-0 flex-1">
                  {t('dataBackup.syncingWarning')}
                </span>
              </div>
            </div>
          )}

          <div className="lg-list-row py-3.5">
            <div className="grid w-full grid-cols-2 gap-2.5">
              <button
                type="button"
                disabled={actionDisabled}
                onClick={onExportZip}
                className="lg-primary-pill min-h-[44px] px-3 text-[14px] font-semibold"
              >
                {exporting ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Download className="h-4 w-4" />
                )}
                <span>
                  {exporting ? t('dataBackup.packingBtn') : t('dataBackup.exportShortBtn')}
                </span>
              </button>

              <button
                type="button"
                disabled={actionDisabled}
                onClick={onSelectImportFile}
                className="lg-pill-btn min-h-[44px] px-3 text-[14px] font-medium"
              >
                {importing ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Upload className="h-4 w-4 text-[var(--lg-accent)]" />
                )}
                <span>
                  {importing ? t('dataBackup.restoringBtn') : t('dataBackup.importShortBtn')}
                </span>
              </button>
            </div>
          </div>

          <button
            type="button"
            disabled={actionDisabled}
            onClick={onCleanOrphanBlobs}
            className="lg-list-row justify-center text-[15px] font-medium text-[var(--lg-accent)]"
          >
            {cleaningBlobs ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <Trash2 className="h-4 w-4" />
            )}
            <span>
              {cleaningBlobs
                ? t('dataBackup.cleaningShortBtn')
                : t('dataBackup.cleanRedundantBtn')}
            </span>
          </button>
        </div>

        <p className="lg-group-footer">{t(getPlatformBackupHintKey())}</p>

        <input
          ref={fileInputRef}
          type="file"
          accept=".zip,application/zip,application/x-zip-compressed"
          onChange={onImportZipChange}
          className="hidden"
        />

        {backupNotice && (
          <div className="mt-3">
            <NoticeBanner notice={backupNotice} />
          </div>
        )}
      </section>
    </SubpageShell>
  );
}
