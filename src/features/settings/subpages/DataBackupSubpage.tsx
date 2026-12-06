import { useCallback, useMemo, type ChangeEvent, type RefObject } from 'react';
import { getRuntimePlatform } from '../../../utils/harmonyBridge';
import { Download, Loader2, RefreshCw, Trash2, Upload } from 'lucide-react';
import type { NativeTopBarItem } from 'native-ios-kit';
import type { StorageStats } from '../../../db';
import { haptics } from '../../../utils/haptics';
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

function getPlatformBackupHint(): string {
  const platform = getRuntimePlatform();
  if (platform === 'ios') {
    return '导出的 .zip 备份包可存入「文件」或 iCloud 云盘长期留档，跨设备导入按修改时间自动合并。';
  }
  if (platform === 'android' || platform === 'harmonyos') {
    return '导出的 .zip 备份包可通过系统分享或文件管理器保存，跨设备导入按修改时间自动合并。';
  }
  return '导出的 .zip 备份包将下载到本地，跨设备导入按修改时间自动合并。';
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
      title="数据与备份"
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
          aria-label="刷新存储统计"
          className="inline-flex h-8 w-8 items-center justify-center rounded-full text-[var(--lg-accent)] active:opacity-65 disabled:opacity-45"
        >
          <RefreshCw className={`h-4 w-4 ${statsLoading ? 'animate-spin' : ''}`} />
        </button>
      }
    >
      <section>
        <h3 className="lg-group-header">本机存储</h3>
        <div className="lg-inset-group">
          <div className="lg-list-row justify-between">
            <span className="lg-row-title">本地错题</span>
            <span className="lg-row-value tabular-nums">
              {storageStats ? `${storageStats.activeCount} 题` : '—'}
              {storageStats && storageStats.deletedCount > 0
                ? ` · 含 ${storageStats.deletedCount} 已删`
                : ''}
            </span>
          </div>
          <div className="lg-list-row justify-between">
            <span className="lg-row-title">图片缓存</span>
            <span className="lg-row-value tabular-nums">
              {storageStats
                ? `${formatBytes(storageStats.totalBlobBytes)} · ${storageStats.blobCount} 份`
                : '—'}
            </span>
          </div>
        </div>
      </section>

      <section>
        <h3 className="lg-group-header">离线备份</h3>
        <div className="lg-inset-group">
          {syncing && (
            <div className="lg-list-row py-3">
              <div className="lg-banner w-full" data-tone="warning" role="status">
                <span className="min-w-0 flex-1">
                  云端同步进行中，暂不可导出、导入或清理图片缓存。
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
                <span>{exporting ? '打包中…' : '导出 .zip'}</span>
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
                <span>{importing ? '恢复中…' : '导入恢复'}</span>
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
            <span>{cleaningBlobs ? '正在清理…' : '清理冗余图片缓存'}</span>
          </button>
        </div>

        <p className="lg-group-footer">{getPlatformBackupHint()}</p>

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
