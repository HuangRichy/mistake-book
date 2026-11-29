import { useCallback, useMemo, type ChangeEvent, type RefObject } from 'react';
import { Capacitor } from '@capacitor/core';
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
  const platform = Capacitor.isNativePlatform() ? Capacitor.getPlatform() : 'web';
  if (platform === 'ios') {
    return '导出的 .zip 备份包可存入「文件」或 iCloud 云盘长期留档，跨设备导入按修改时间自动合并。';
  }
  if (platform === 'android') {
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
      <section className="space-y-2">
        <h3 className="lg-section-label px-2">本机存储</h3>
        <div className="lg-inset-group divide-y lg-inset-divider">
          <div className="flex items-center justify-between px-4 py-3 text-[14px]">
            <span className="text-[var(--lg-text)]">本地错题</span>
            <span className="font-medium text-[var(--lg-text-secondary)]">
              {storageStats ? `${storageStats.activeCount} 题` : '—'}
              {storageStats && storageStats.deletedCount > 0
                ? `（含 ${storageStats.deletedCount} 条已删）`
                : ''}
            </span>
          </div>
          <div className="flex items-center justify-between px-4 py-3 text-[14px]">
            <span className="text-[var(--lg-text)]">图片缓存</span>
            <span className="font-medium text-[var(--lg-text-secondary)]">
              {storageStats
                ? `${formatBytes(storageStats.totalBlobBytes)} · ${storageStats.blobCount} 份`
                : '—'}
            </span>
          </div>
        </div>
      </section>

      <section className="space-y-2">
        <h3 className="lg-section-label px-2">离线备份包</h3>
        <div className="lg-inset-group space-y-3 p-4">
          {syncing && (
            <p className="text-[12px] text-[var(--lg-orange)]">
              云端同步进行中，暂不可导出、导入或清理图片缓存。
            </p>
          )}

          <div className="grid grid-cols-2 gap-2.5">
            <button
              type="button"
              disabled={actionDisabled}
              onClick={onExportZip}
              className="lg-primary-pill min-h-[42px] px-3 text-[13px] font-semibold"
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
              className="lg-pill-btn min-h-[42px] px-3 text-[13px] font-medium"
            >
              {importing ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Upload className="h-4 w-4 text-[var(--lg-accent)]" />
              )}
              <span>{importing ? '恢复中…' : '导入恢复'}</span>
            </button>
          </div>

          <button
            type="button"
            disabled={actionDisabled}
            onClick={onCleanOrphanBlobs}
            className="flex min-h-[38px] w-full items-center justify-center gap-1.5 rounded-full bg-[var(--lg-surface-secondary)] px-3 text-[12px] font-medium text-[var(--lg-text-secondary)] transition active:opacity-75 disabled:opacity-45"
          >
            {cleaningBlobs ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Trash2 className="h-3.5 w-3.5" />
            )}
            <span>{cleaningBlobs ? '正在清理…' : '清理冗余图片缓存'}</span>
          </button>

          <p className="text-[12px] leading-relaxed text-[var(--lg-text-tertiary)]">
            {getPlatformBackupHint()}
          </p>

          <input
            ref={fileInputRef}
            type="file"
            accept=".zip,application/zip,application/x-zip-compressed"
            onChange={onImportZipChange}
            className="hidden"
          />

          <NoticeBanner notice={backupNotice} />
        </div>
      </section>
    </SubpageShell>
  );
}
