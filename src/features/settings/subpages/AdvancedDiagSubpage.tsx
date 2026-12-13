import { useState } from 'react';
import {
  ChevronDown,
  ChevronUp,
  Copy,
  Download,
  Loader2,
  Trash2,
} from 'lucide-react';
import { LiquidSegmented } from '../../../components/LiquidSegmented';
import { PlatformSwitch } from '../../../components/PlatformSwitch';
import { useI18n } from '../../../i18n';
import type {
  AdvancedCaptureConfig,
  CapturePipelineMode,
  DualPageSplitMode,
  ThinkingPreference,
  VlmImageQuality,
} from '../../../types/schema';
import type { AppLogEntry } from '../../../utils/appLogger';
import { haptics } from '../../../utils/haptics';
import { hasNativeShellChrome, presentNativeAlert } from '../../../utils/nativeIOSKit';
import { useIsAndroidM3 } from '../../../utils/platform';
import {
  formatLogTime,
  NoticeBanner,
  SubpageShell,
  type StatusNotice,
} from './shared';

interface AdvancedDiagSubpageProps {
  configLoaded: boolean;
  advancedConfig: AdvancedCaptureConfig;
  detectedDialectLabel: string;
  onUpdateAdvancedConfig: (patch: Partial<AdvancedCaptureConfig>) => void;
  logEntries: AppLogEntry[];
  exportingLogs: boolean;
  advancedNotice: StatusNotice | null;
  onExportLogs: () => void;
  onCopyLogs: () => void;
  onClearLogs: () => void;
  onBack: () => void;
}

export function AdvancedDiagSubpage({
  configLoaded,
  advancedConfig,
  detectedDialectLabel,
  onUpdateAdvancedConfig,
  logEntries,
  exportingLogs,
  advancedNotice,
  onExportLogs,
  onCopyLogs,
  onClearLogs,
  onBack,
}: AdvancedDiagSubpageProps) {
  const { t } = useI18n();
  const isAndroidM3 = useIsAndroidM3();
  const [logPreviewOpen, setLogPreviewOpen] = useState(false);

  const handleRequestClearLogs = async () => {
    if (hasNativeShellChrome()) {
      const actionId = await presentNativeAlert({
        title: t('advanced.clearLogsConfirmTitle'),
        message: t('advanced.clearLogsConfirmMsg', { count: logEntries.length }),
        actions: [
          { id: 'cancel', title: t('common.cancel'), style: 'cancel' },
          { id: 'clear', title: t('common.clear'), style: 'destructive' },
        ],
      });
      if (actionId === 'clear') {
        onClearLogs();
      }
      return;
    }
    onClearLogs();
  };

  return (
    <SubpageShell title={t('advanced.title')} onBack={onBack}>
      <section>
        <h3 className="lg-group-header">{t('advanced.perfHeader')}</h3>
        <div className="lg-inset-group">
          {/* 1. 识图思考模式 */}
          <div className="lg-list-row flex-col items-stretch gap-2.5 py-3.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[15px] font-medium text-[var(--lg-text)]">
                {t('advanced.thinkingLabel')}
              </span>
              <span className="lg-meta truncate">{detectedDialectLabel}</span>
            </div>
            <LiquidSegmented<ThinkingPreference>
              ariaLabel={t('advanced.thinkingAria')}
              size="sm"
              value={advancedConfig.vlmThinkingMode}
              onChange={(mode) => onUpdateAdvancedConfig({ vlmThinkingMode: mode })}
              options={[
                { value: 'off', label: t('advanced.thinkingOpt.off'), disabled: !configLoaded },
                { value: 'low', label: t('advanced.thinkingOpt.low'), disabled: !configLoaded },
                { value: 'default', label: t('advanced.thinkingOpt.default'), disabled: !configLoaded },
                { value: 'on', label: t('advanced.thinkingOpt.on'), disabled: !configLoaded },
              ]}
            />
          </div>

          {/* 2. 拍题流水线 */}
          <div className="lg-list-row flex-col items-stretch gap-2.5 py-3.5">
            <span className="text-[15px] font-medium text-[var(--lg-text)]">
              {t('advanced.pipelineLabel')}
            </span>
            <LiquidSegmented<CapturePipelineMode>
              ariaLabel={t('advanced.pipelineAria')}
              size="sm"
              value={advancedConfig.capturePipelineMode}
              onChange={(mode) =>
                onUpdateAdvancedConfig({ capturePipelineMode: mode })
              }
              options={[
                { value: 'two_stage', label: t('advanced.pipeline.twoStage'), disabled: !configLoaded },
                { value: 'single_pass', label: t('advanced.pipeline.singlePass'), disabled: !configLoaded },
              ]}
            />
          </div>

          {/* 3. 识图送图清晰度 */}
          <div className="lg-list-row flex-col items-stretch gap-2.5 py-3.5">
            <span className="text-[15px] font-medium text-[var(--lg-text)]">
              {t('advanced.qualityLabel')}
            </span>
            <LiquidSegmented<VlmImageQuality>
              ariaLabel={t('advanced.qualityAria')}
              size="sm"
              value={advancedConfig.vlmImageQuality}
              onChange={(quality) =>
                onUpdateAdvancedConfig({ vlmImageQuality: quality })
              }
              options={[
                { value: 'fast', label: t('advanced.quality.fast'), disabled: !configLoaded },
                { value: 'balanced', label: t('advanced.quality.balanced'), disabled: !configLoaded },
                { value: 'hd', label: t('advanced.quality.hd'), disabled: !configLoaded },
              ]}
            />
          </div>

          {/* 4. 双页自动切分检测 */}
          <div className="lg-list-row flex-col items-stretch gap-2.5 py-3.5">
            <div className="flex flex-col gap-0.5">
              <span className="text-[15px] font-medium text-[var(--lg-text)]">
                {t('advanced.dualPageSplitLabel')}
              </span>
              <span className="text-[12.5px] leading-snug text-[var(--lg-text-secondary)]">
                {t('advanced.dualPageSplitDesc')}
              </span>
            </div>
            <LiquidSegmented<DualPageSplitMode>
              ariaLabel={t('advanced.dualPageSplitAria')}
              size="sm"
              value={advancedConfig.dualPageSplitMode}
              onChange={(mode) =>
                onUpdateAdvancedConfig({ dualPageSplitMode: mode })
              }
              options={[
                { value: 'auto', label: t('advanced.dualPageSplit.auto'), disabled: !configLoaded },
                { value: 'off', label: t('advanced.dualPageSplit.off'), disabled: !configLoaded },
              ]}
            />
          </div>
        </div>
        <p className="lg-group-footer">{t('advanced.perfFooter')}</p>
      </section>

      <section>
        <h3 className="lg-group-header">{t('advanced.diagSectionHeader')}</h3>
        <div className="lg-inset-group">
          <div className="lg-list-row justify-between gap-3 py-3">
            <span className="lg-row-title">{t('advanced.verboseLogLabel')}</span>
            <PlatformSwitch
              checked={advancedConfig.enableVerboseLog}
              disabled={!configLoaded}
              ariaLabel={t('advanced.verboseLogAria')}
              onChange={(next) => {
                void haptics.selection();
                onUpdateAdvancedConfig({ enableVerboseLog: next });
              }}
            />
          </div>

          <div className="lg-list-row justify-between">
            <span className="lg-row-title">{t('advanced.localLogCacheLabel')}</span>
            <span className="lg-row-value font-mono tabular-nums">
              {t('advanced.localLogCacheVal', { count: logEntries.length })}
            </span>
          </div>

          <div className="lg-list-row py-3.5">
            <div className="grid w-full grid-cols-2 gap-2.5">
              <button
                type="button"
                disabled={exportingLogs}
                onClick={onExportLogs}
                className="lg-primary-pill min-h-[44px] px-3 text-[14px] font-semibold"
              >
                {exportingLogs ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Download className="h-4 w-4" />
                )}
                <span>
                  {exportingLogs ? t('advanced.exportingLogs') : t('advanced.exportLogs')}
                </span>
              </button>

              <button
                type="button"
                onClick={onCopyLogs}
                className="lg-pill-btn min-h-[44px] px-3 text-[14px] font-medium"
              >
                <Copy className="h-4 w-4 text-[var(--lg-accent)]" />
                <span>{t('advanced.copyLogs')}</span>
              </button>
            </div>
          </div>

          {/* 独立标题行：折叠切换按钮与清空按钮为平级兄弟元素，消除嵌套交互缺陷 */}
          {logEntries.length > 0 && (
            <div className="lg-list-row flex-col items-stretch gap-0 p-0">
              <div className="flex items-center justify-between px-4 py-2.5">
                <button
                  type="button"
                  aria-expanded={logPreviewOpen}
                  onClick={() => setLogPreviewOpen((v) => !v)}
                  className={`flex min-w-0 flex-1 items-center gap-1.5 text-left text-[14px] font-medium text-[var(--lg-text)] ${
                    isAndroidM3 ? 'min-h-[48px]' : 'min-h-[32px]'
                  }`}
                >
                  <span className="truncate tabular-nums">
                    {t('advanced.recentLogsHeader', {
                      count: Math.min(logEntries.length, 20),
                    })}
                  </span>
                  {logPreviewOpen ? (
                    <ChevronUp className="h-4 w-4 shrink-0 text-[var(--lg-text-tertiary)]" />
                  ) : (
                    <ChevronDown className="h-4 w-4 shrink-0 text-[var(--lg-text-tertiary)]" />
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => void handleRequestClearLogs()}
                  data-tone={isAndroidM3 ? 'error' : undefined}
                  className={
                    isAndroidM3
                      ? 'm3-btn-text ml-2 shrink-0'
                      : 'ml-2 inline-flex h-8 shrink-0 items-center gap-1 rounded-full px-2.5 text-[12px] font-medium text-[var(--lg-red)] active:bg-[var(--lg-red-soft)]'
                  }
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  <span>{t('common.clear')}</span>
                </button>
              </div>

              {logPreviewOpen && (
                <div className="no-scrollbar max-h-56 space-y-1.5 overflow-y-auto border-t border-[var(--lg-separator)] bg-[var(--lg-surface-secondary)] px-4 py-3 font-mono text-[11px] leading-relaxed text-[var(--lg-text)]">
                  {logEntries
                    .slice(-20)
                    .reverse()
                    .map((entry, idx) => {
                      const colorClass =
                        entry.level === 'error'
                          ? 'text-[var(--lg-red)]'
                          : entry.level === 'warn'
                            ? 'text-[var(--lg-orange)]'
                            : 'text-[var(--lg-green)]';
                      return (
                        <div key={`${entry.ts}-${idx}`} className="break-all">
                          <span className="mr-1.5 tabular-nums text-[var(--lg-text-secondary)]">
                            [{formatLogTime(entry.ts)}]
                          </span>
                          <span
                            className={`mr-1.5 font-semibold uppercase ${colorClass}`}
                          >
                            {entry.category}
                          </span>
                          <span>{entry.message}</span>
                          {entry.data && (
                            <span className="ml-1.5 text-[var(--lg-text-secondary)]">
                              {JSON.stringify(entry.data)}
                            </span>
                          )}
                        </div>
                      );
                    })}
                </div>
              )}
            </div>
          )}
        </div>

        <p className="lg-group-footer">{t('advanced.diagFooter')}</p>

        {advancedNotice && (
          <div className="mt-3">
            <NoticeBanner notice={advancedNotice} />
          </div>
        )}
      </section>
    </SubpageShell>
  );
}
