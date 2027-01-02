import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Copy,
  Download,
  Loader2,
  Trash2,
  X,
} from 'lucide-react';
import { LiquidSegmented } from '../../../components/LiquidSegmented';
import { ModalShell } from '../../../components/ModalShell';
import { PlatformSwitch } from '../../../components/PlatformSwitch';
import { useI18n } from '../../../i18n';
import {
  cancelOnnxModelDownload,
  clearAllStoredOnnxModels,
  downloadOnnxLayoutModel,
  getOnnxDownloadRuntimeState,
  getOnnxLayoutRuntimeStats,
  getOnnxModelStorageStats,
  ONNX_LAYOUT_MODEL_SPECS,
  releaseOnnxLayoutEngine,
  subscribeOnnxDownloadRuntimeState,
  subscribeOnnxLayoutRuntimeStats,
  type OnnxDownloadRuntimeState,
  type OnnxLayoutRuntimeStats,
  type OnnxModelStorageStats,
} from '../../../services/layout';
import {
  isNarrowPhoneViewport,
  ONNX_LAYOUT_MODEL_ORDER,
  recommendOnnxLayoutModel,
} from '../../../services/layout/layoutTypes';
import type {
  AdvancedCaptureConfig,
  CapturePipelineMode,
  DualPageSplitMode,
  OnnxLayoutDownloadSource,
  OnnxLayoutModelId,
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

function formatBytesMb(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 MB';
  const mb = bytes / (1024 * 1024);
  return mb >= 10 ? `${mb.toFixed(1)} MB` : `${mb.toFixed(2)} MB`;
}

function formatConciseMb(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 MB';
  const mb = bytes / (1024 * 1024);
  return mb >= 10 ? `${Math.round(mb)} MB` : `${mb.toFixed(1)} MB`;
}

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

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // 端侧 ONNX 版面模型下载、缓存与运行遥测状态（下载进度提升至模块级 store，切页返回不丢失进度与取消句柄）
  const [onnxStorage, setOnnxStorage] = useState<OnnxModelStorageStats>({
    totalBytes: 0,
    models: {},
  });
  const [onnxRuntime, setOnnxRuntime] = useState<OnnxLayoutRuntimeStats>(() =>
    getOnnxLayoutRuntimeStats(),
  );
  const [onnxDownloadState, setOnnxDownloadState] = useState<OnnxDownloadRuntimeState>(() =>
    getOnnxDownloadRuntimeState(),
  );
  const onnxDownloading = onnxDownloadState.activeModelId !== null;
  const onnxProgress = onnxDownloadState.progress;
  const lastCompletedAtRef = useRef<number | null>(onnxDownloadState.lastCompletedAt);
  const [onnxNotice, setOnnxNotice] = useState<StatusNotice | null>(null);
  const [onnxDetailsOpen, setOnnxDetailsOpen] = useState(false);
  const [clearingOnnxCache, setClearingOnnxCache] = useState(false);
  const [pendingConfirm, setPendingConfirm] = useState<'onnx' | 'logs' | null>(null);
  const [customUrlInput, setCustomUrlInput] = useState(
    () => advancedConfig.onnxLayoutCustomUrl ?? '',
  );

  useEffect(() => {
    setCustomUrlInput(advancedConfig.onnxLayoutCustomUrl ?? '');
  }, [advancedConfig.onnxLayoutCustomUrl]);

  const refreshOnnxStorage = useCallback(async () => {
    const stats = await getOnnxModelStorageStats();
    if (!mountedRef.current) return;
    setOnnxStorage(stats);
  }, []);

  useEffect(() => {
    void refreshOnnxStorage();
    const unsubRuntime = subscribeOnnxLayoutRuntimeStats(() => {
      if (!mountedRef.current) return;
      setOnnxRuntime(getOnnxLayoutRuntimeStats());
    });
    const unsubDownload = subscribeOnnxDownloadRuntimeState(() => {
      if (!mountedRef.current) return;
      const next = getOnnxDownloadRuntimeState();
      setOnnxDownloadState(next);
      if (next.lastCompletedAt !== lastCompletedAtRef.current) {
        lastCompletedAtRef.current = next.lastCompletedAt;
        void refreshOnnxStorage();
      }
    });
    return () => {
      unsubRuntime();
      unsubDownload();
    };
  }, [refreshOnnxStorage]);

  const selectedModelId = advancedConfig.onnxLayoutModelId ?? 'pp_doclayout_s';
  const selectedModelSpec = ONNX_LAYOUT_MODEL_SPECS[selectedModelId];
  const selectedModelMeta = onnxStorage.models[selectedModelId];

  const handleDownloadOnnxModel = async () => {
    if (onnxDownloading || clearingOnnxCache) return;
    setOnnxNotice(null);
    const source = advancedConfig.onnxLayoutDownloadSource ?? 'huggingface';
    const trimmedCustomUrl = customUrlInput.trim();
    if (source === 'custom' && trimmedCustomUrl !== advancedConfig.onnxLayoutCustomUrl) {
      onUpdateAdvancedConfig({ onnxLayoutCustomUrl: trimmedCustomUrl });
    }
    try {
      const meta = await downloadOnnxLayoutModel({
        modelId: selectedModelId,
        source,
        customUrl: trimmedCustomUrl,
      });
      if (!mountedRef.current) return;
      await refreshOnnxStorage();
      if (!mountedRef.current) return;
      if (!advancedConfig.enableOnnxLayout) {
        onUpdateAdvancedConfig({ enableOnnxLayout: true });
      }
      void haptics.notifySuccess();
      setOnnxNotice({
        type: 'success',
        text: t('advanced.onnx.downloadSuccess', {
          name: meta.name,
          size: formatBytesMb(meta.sizeBytes),
        }),
      });
    } catch (err) {
      if (!mountedRef.current) return;
      const isAbort =
        err instanceof DOMException
          ? err.name === 'AbortError'
          : err instanceof Error && err.name === 'AbortError';
      if (isAbort) {
        setOnnxNotice({ type: 'info', text: t('advanced.onnx.downloadCancelled') });
      } else {
        void haptics.notifyWarning();
        setOnnxDetailsOpen(true);
        setOnnxNotice({
          type: 'error',
          text: err instanceof Error ? err.message : t('advanced.onnx.downloadFailed'),
        });
      }
    }
  };

  const handleCancelOnnxDownload = () => {
    cancelOnnxModelDownload(onnxDownloadState.activeModelId ?? selectedModelId);
    void haptics.impactLight();
  };

  const performClearOnnxCache = async () => {
    if (clearingOnnxCache || onnxDownloading || onnxStorage.totalBytes <= 0) return;
    setClearingOnnxCache(true);
    setOnnxNotice(null);
    try {
      await clearAllStoredOnnxModels();
      await releaseOnnxLayoutEngine();
      if (!mountedRef.current) return;
      await refreshOnnxStorage();
      if (!mountedRef.current) return;
      void haptics.notifySuccess();
      setOnnxNotice({ type: 'info', text: t('advanced.onnx.cacheCleared') });
    } catch (err) {
      if (!mountedRef.current) return;
      void haptics.notifyWarning();
      setOnnxNotice({
        type: 'error',
        text: err instanceof Error ? err.message : t('advanced.onnx.clearFailed'),
      });
    } finally {
      if (mountedRef.current) {
        setClearingOnnxCache(false);
      }
    }
  };

  const handleClearOnnxCache = async () => {
    if (clearingOnnxCache || onnxDownloading || onnxStorage.totalBytes <= 0) return;
    if (hasNativeShellChrome()) {
      const actionId = await presentNativeAlert({
        title: t('advanced.onnx.clearConfirmTitle'),
        message: t('advanced.onnx.clearConfirmMsg', {
          size: formatBytesMb(onnxStorage.totalBytes),
        }),
        actions: [
          { id: 'cancel', title: t('common.cancel'), style: 'cancel' },
          { id: 'clear', title: t('common.clear'), style: 'destructive' },
        ],
      });
      if (actionId !== 'clear' || !mountedRef.current) return;
      await performClearOnnxCache();
      return;
    }
    setPendingConfirm('onnx');
  };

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
    setPendingConfirm('logs');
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

      <section className="space-y-3">
        <h3 className="lg-group-header">{t('advanced.onnx.sectionHeader')}</h3>

        {/* 1. 主开关 */}
        <div className="lg-inset-group">
          <div className="lg-list-row justify-between gap-3 py-3">
            <div className="min-w-0 flex-1">
              <div className="lg-row-title">{t('advanced.onnx.enableLabel')}</div>
              <p className="mt-0.5 text-[13px] leading-snug text-[var(--lg-text-secondary)]">
                {t('advanced.onnx.enableDesc')}
              </p>
            </div>
            <PlatformSwitch
              checked={Boolean(advancedConfig.enableOnnxLayout)}
              disabled={!configLoaded}
              ariaLabel={t('advanced.onnx.enableAria')}
              onChange={(next) => {
                void haptics.selection();
                onUpdateAdvancedConfig({ enableOnnxLayout: next });
              }}
            />
          </div>
        </div>

        {/* 2. 四档单选列表（标准 iOS Inset Grouped，发丝线分隔 + 右侧系统蓝 ✓，零硬边框嵌套） */}
        {(() => {
          const viewportW =
            typeof window !== 'undefined' ? window.innerWidth : 1024;
          const navWithMem =
            typeof navigator !== 'undefined'
              ? (navigator as Navigator & { deviceMemory?: number })
              : undefined;
          const recommendedId = recommendOnnxLayoutModel({
            viewportWidth: viewportW,
            deviceMemoryGb: navWithMem?.deviceMemory,
            userAgent: navWithMem?.userAgent,
            maxTouchPoints: navWithMem?.maxTouchPoints,
          });
          const showNarrowFlagshipWarning =
            selectedModelId === 'pp_doclayout_plus_l' &&
            isNarrowPhoneViewport(viewportW);
          const tierMeta: Record<
            OnnxLayoutModelId,
            { label: string; desc: string }
          > = {
            pp_doclayout_s: {
              label: t('advanced.onnx.tierSmall'),
              desc: t('layoutModels.lite.desc'),
            },
            pp_doclayout_m: {
              label: t('advanced.onnx.tierMedium'),
              desc: t('layoutModels.balanced.desc'),
            },
            pp_doclayout_l_int8: {
              label: t('layoutModels.advanced.name'),
              desc: t('layoutModels.advanced.desc'),
            },
            pp_doclayout_plus_l: {
              label: t('layoutModels.flagship.name'),
              desc: t('layoutModels.flagship.desc'),
            },
          };
          return (
            <>
              <div
                className="lg-inset-group"
                role="radiogroup"
                aria-label={t('advanced.onnx.tierAria')}
              >
                {ONNX_LAYOUT_MODEL_ORDER.map((modelId) => {
                  const spec = ONNX_LAYOUT_MODEL_SPECS[modelId];
                  const active = selectedModelId === modelId;
                  const isRecommended = recommendedId === modelId;
                  const isCached = Boolean(onnxStorage?.models[modelId]);
                  return (
                    <button
                      key={modelId}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      disabled={!configLoaded || onnxDownloading}
                      onClick={() => {
                        void haptics.selection();
                        onUpdateAdvancedConfig({ onnxLayoutModelId: modelId });
                        setOnnxNotice(null);
                      }}
                      className="lg-list-row min-h-[60px] justify-between gap-3 py-3"
                    >
                      <div className="min-w-0 flex-1 text-left">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="text-[15.5px] font-medium text-[var(--lg-text)]">
                            {tierMeta[modelId].label}
                          </span>
                          <span className="text-[13px] tabular-nums text-[var(--lg-text-secondary)]">
                            · {formatConciseMb(spec.expectedBytes)}
                          </span>
                          {isRecommended && (
                            <span className="rounded-full bg-[var(--lg-accent-soft)] px-2 py-0.5 text-[11px] font-medium text-[var(--lg-accent)]">
                              {t('layoutModels.recommendedBadge')}
                            </span>
                          )}
                          {isCached && (
                            <CheckCircle2
                              aria-hidden="true"
                              className="h-3.5 w-3.5 shrink-0 text-[var(--lg-green)]"
                            />
                          )}
                        </div>
                        <p className="mt-0.5 text-[13px] leading-snug text-[var(--lg-text-secondary)]">
                          {tierMeta[modelId].desc}
                        </p>
                      </div>
                      {active && (
                        <Check
                          aria-hidden="true"
                          className="h-[18px] w-[18px] shrink-0 text-[var(--lg-accent)]"
                          strokeWidth={2.5}
                        />
                      )}
                    </button>
                  );
                })}
              </div>

              {showNarrowFlagshipWarning && (
                <div className="rounded-[var(--lg-radius-inner)] bg-[var(--lg-orange-soft)] px-3.5 py-2.5 text-[13px] leading-relaxed text-[var(--lg-orange)]">
                  {t('layoutModels.narrowScreenHighMemoryWarning')}
                </div>
              )}
            </>
          );
        })()}

        {/* 3. 下载状态、进度与操作按钮 */}
        <div className="lg-inset-group">
          <div className="lg-list-row flex-col items-stretch gap-3 py-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2 text-[13px]">
              <span className="inline-flex items-center gap-1.5 font-medium text-[var(--lg-text)] tabular-nums">
                {selectedModelMeta ? (
                  <>
                    <CheckCircle2 className="h-4 w-4 shrink-0 text-[var(--lg-green)]" />
                    <span>
                      {t('advanced.onnx.statusReady', {
                        size: formatConciseMb(selectedModelMeta.sizeBytes),
                      })}
                    </span>
                  </>
                ) : (
                  <span className="text-[var(--lg-text-secondary)]">
                    {t('advanced.onnx.statusNotDownloaded', {
                      size: formatConciseMb(selectedModelSpec.expectedBytes),
                    })}
                  </span>
                )}
              </span>
              {onnxStorage.totalBytes > 0 && (
                <span className="lg-meta tabular-nums">
                  {t('advanced.onnx.storageUsed', {
                    size: formatConciseMb(onnxStorage.totalBytes),
                  })}
                </span>
              )}
            </div>

            {onnxProgress && (
              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-[12px] text-[var(--lg-text-secondary)] tabular-nums">
                  <span>
                    {onnxProgress.phase === 'verifying'
                      ? t('advanced.onnx.phaseVerifying')
                      : onnxProgress.phase === 'saving'
                        ? t('advanced.onnx.phaseSaving')
                        : t('advanced.onnx.phaseDownloading', {
                            loaded: formatBytesMb(onnxProgress.loadedBytes),
                            total: formatBytesMb(onnxProgress.totalBytes),
                          })}
                  </span>
                  <span className="font-semibold text-[var(--lg-accent)] tabular-nums">
                    {onnxProgress.percent}%
                  </span>
                </div>
                <div className="h-2 w-full overflow-hidden rounded-full bg-[var(--lg-surface-secondary)]">
                  <div
                    className="h-full rounded-full bg-[var(--lg-accent-fill)] transition-[width] duration-150"
                    style={{ width: `${Math.max(4, onnxProgress.percent)}%` }}
                  />
                </div>
              </div>
            )}

            <div className="grid w-full grid-cols-2 gap-2.5">
              {onnxDownloading ? (
                <button
                  type="button"
                  onClick={handleCancelOnnxDownload}
                  className="lg-pill-btn col-span-2 min-h-[44px] px-3 text-[14px] font-medium text-[var(--lg-red)]"
                >
                  <X className="h-4 w-4" />
                  <span>{t('advanced.onnx.cancelDownload')}</span>
                </button>
              ) : (
                <>
                  <button
                    type="button"
                    disabled={!configLoaded || clearingOnnxCache}
                    onClick={() => void handleDownloadOnnxModel()}
                    className={`lg-primary-pill min-h-[44px] px-3 text-[14px] font-semibold ${
                      onnxStorage.totalBytes > 0 ? '' : 'col-span-2'
                    }`}
                  >
                    <Download className="h-4 w-4" />
                    <span>
                      {selectedModelMeta
                        ? t('advanced.onnx.redownloadBtn')
                        : t('advanced.onnx.downloadBtn')}
                    </span>
                  </button>

                  {onnxStorage.totalBytes > 0 && (
                    <button
                      type="button"
                      disabled={clearingOnnxCache}
                      onClick={() => void handleClearOnnxCache()}
                      className="lg-pill-btn min-h-[44px] px-3 text-[14px] font-medium text-[var(--lg-red)]"
                    >
                      {clearingOnnxCache ? (
                        <Loader2 className="h-4 w-4 animate-spin" />
                      ) : (
                        <Trash2 className="h-4 w-4" />
                      )}
                      <span>{t('advanced.onnx.clearCacheBtn')}</span>
                    </button>
                  )}
                </>
              )}
            </div>
          </div>
        </div>

        {onnxNotice && (
          <div>
            <NoticeBanner notice={onnxNotice} />
          </div>
        )}

        {/* 4. 默认收起：高级下载源、技术参数与调试辅助 */}
        <details
          className="lg-inset-group group"
          open={onnxDetailsOpen}
          onToggle={(e) => setOnnxDetailsOpen(e.currentTarget.open)}
        >
          <summary className="lg-list-row cursor-pointer list-none justify-between gap-2 py-3 text-[14px] font-medium text-[var(--lg-text-secondary)] [&::-webkit-details-marker]:hidden">
            <span>{t('advanced.onnx.techDetailsTitle')}</span>
            <ChevronDown
              aria-hidden="true"
              className="h-4 w-4 shrink-0 text-[var(--lg-text-tertiary)] transition-transform duration-200 group-open:rotate-180"
            />
          </summary>

          <div className="border-t border-[var(--lg-separator)]">
            <div className="lg-list-row justify-between gap-3 py-3">
              <span className="text-[14px] text-[var(--lg-text-secondary)]">
                {t('advanced.onnx.techModelSpecLabel')}
              </span>
              <span className="text-right font-mono text-[12.5px] tabular-nums text-[var(--lg-text-secondary)]">
                {selectedModelSpec.name} · {selectedModelSpec.license} · {selectedModelSpec.inputSize}×{selectedModelSpec.inputSize}px
              </span>
            </div>

            <div className="lg-list-row flex-col items-stretch gap-2.5 py-3.5">
              <span className="text-[14px] font-medium text-[var(--lg-text)]">
                {t('advanced.onnx.sourceLabel')}
              </span>
              <LiquidSegmented<OnnxLayoutDownloadSource>
                ariaLabel={t('advanced.onnx.sourceAria')}
                size="sm"
                value={advancedConfig.onnxLayoutDownloadSource ?? 'huggingface'}
                onChange={(source) =>
                  onUpdateAdvancedConfig({ onnxLayoutDownloadSource: source })
                }
                options={[
                  {
                    value: 'huggingface',
                    label: t('advanced.onnx.sourceOfficial'),
                    disabled: !configLoaded || onnxDownloading,
                  },
                  {
                    value: 'hf_mirror',
                    label: t('advanced.onnx.sourceMirror'),
                    disabled: !configLoaded || onnxDownloading,
                  },
                  {
                    value: 'custom',
                    label: t('advanced.onnx.sourceCustom'),
                    disabled: !configLoaded || onnxDownloading,
                  },
                ]}
              />
              {advancedConfig.onnxLayoutDownloadSource === 'custom' && (
                <input
                  type="url"
                  value={customUrlInput}
                  disabled={onnxDownloading}
                  onChange={(e) => setCustomUrlInput(e.target.value)}
                  onBlur={() =>
                    onUpdateAdvancedConfig({ onnxLayoutCustomUrl: customUrlInput.trim() })
                  }
                  placeholder={t('advanced.onnx.customUrlPlaceholder')}
                  className="lg-input mt-0.5 w-full font-mono text-[12.5px]"
                />
              )}
            </div>

            <div className="lg-list-row flex-col items-stretch gap-1.5 py-3">
              <div className="flex flex-wrap items-center justify-between gap-2 text-[12.5px] text-[var(--lg-text-secondary)] tabular-nums">
                <span>
                  {onnxRuntime.loadedModelId
                    ? t('advanced.onnx.runtimeLoaded', {
                        model: ONNX_LAYOUT_MODEL_SPECS[onnxRuntime.loadedModelId].name,
                      })
                    : t('advanced.onnx.runtimeIdle')}
                </span>
                {onnxRuntime.lastDurationMs !== null && (
                  <span className="font-mono">
                    {t('advanced.onnx.lastRunStats', {
                      ms: onnxRuntime.lastDurationMs,
                      blocks: onnxRuntime.lastBlockCount ?? 0,
                    })}
                  </span>
                )}
              </div>
              {onnxRuntime.lastError && (
                <p className="text-[12.5px] text-[var(--lg-orange)]">
                  {t('advanced.onnx.lastFallbackError', { error: onnxRuntime.lastError })}
                </p>
              )}
            </div>

            <div className="lg-list-row justify-between gap-3 py-3">
              <div className="min-w-0 flex-1">
                <div className="text-[14.5px] font-medium text-[var(--lg-text)]">
                  {t('advanced.onnx.overlayLabel')}
                </div>
                <p className="mt-0.5 text-[12.5px] leading-snug text-[var(--lg-text-secondary)]">
                  {t('advanced.onnx.overlayDesc')}
                </p>
              </div>
              <PlatformSwitch
                checked={Boolean(advancedConfig.showOnnxLayoutOverlay)}
                disabled={!configLoaded}
                ariaLabel={t('advanced.onnx.overlayAria')}
                onChange={(next) => {
                  void haptics.selection();
                  onUpdateAdvancedConfig({ showOnnxLayoutOverlay: next });
                }}
              />
            </div>

            <div className="lg-list-row py-3">
              <p className="text-[12.5px] leading-relaxed text-[var(--lg-text-secondary)]">
                {t('advanced.onnx.footer')}
              </p>
            </div>
          </div>
        </details>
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
                <div className="no-scrollbar max-h-56 space-y-1.5 overflow-y-auto border-t border-[var(--lg-separator)] bg-[var(--lg-surface-secondary)] px-4 py-3 font-mono text-[13px] leading-relaxed text-[var(--lg-text)]">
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

      <ModalShell
        open={pendingConfirm !== null}
        role="alertdialog"
        ariaLabelledBy="advanced-diag-confirm-title"
        usePortal
        backdropClassName={`no-print fixed inset-0 z-[70] flex items-center justify-center p-4 ${
          isAndroidM3 ? 'bg-[var(--md-sys-color-scrim)]' : 'bg-black/45 backdrop-blur-sm'
        }`}
        className={
          isAndroidM3
            ? 'lg-popover w-full max-w-[340px] overflow-hidden p-6'
            : 'lg-popover lg-alert w-full max-w-[320px] overflow-hidden'
        }
        onClose={() => setPendingConfirm(null)}
      >
        {pendingConfirm && (
          <div className={isAndroidM3 ? '' : 'px-5 pb-4 pt-5 text-center'}>
            <h3
              id="advanced-diag-confirm-title"
              className={
                isAndroidM3
                  ? 'text-[20px] font-medium leading-7 text-[var(--md-sys-color-on-surface)]'
                  : 'text-[17px] font-semibold text-[var(--lg-text)]'
              }
            >
              {pendingConfirm === 'onnx'
                ? t('advanced.onnx.clearConfirmTitle')
                : t('advanced.clearLogsConfirmTitle')}
            </h3>
            <p
              className={
                isAndroidM3
                  ? 'mt-3 text-[14px] leading-5 text-[var(--md-sys-color-on-surface-variant)]'
                  : 'mt-2 text-[13.5px] leading-relaxed text-[var(--lg-text-secondary)]'
              }
            >
              {pendingConfirm === 'onnx'
                ? t('advanced.onnx.clearConfirmMsg', {
                    size: formatBytesMb(onnxStorage.totalBytes),
                  })
                : t('advanced.clearLogsConfirmMsg', { count: logEntries.length })}
            </p>
            {isAndroidM3 ? (
              <div className="mt-6 flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setPendingConfirm(null)}
                  className="m3-text-btn"
                >
                  {t('common.cancel')}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const kind = pendingConfirm;
                    setPendingConfirm(null);
                    if (kind === 'onnx') {
                      void performClearOnnxCache();
                    } else {
                      onClearLogs();
                    }
                  }}
                  className="m3-filled-btn bg-[var(--md-sys-color-error)] text-[var(--md-sys-color-on-error)]"
                >
                  {t('common.clear')}
                </button>
              </div>
            ) : (
              <div className="lg-alert-actions -mx-5 -mb-4 mt-5">
                <button
                  type="button"
                  onClick={() => setPendingConfirm(null)}
                  className="lg-alert-btn"
                >
                  {t('common.cancel')}
                </button>
                <button
                  type="button"
                  data-tone="destructive"
                  onClick={() => {
                    const kind = pendingConfirm;
                    setPendingConfirm(null);
                    if (kind === 'onnx') {
                      void performClearOnnxCache();
                    } else {
                      onClearLogs();
                    }
                  }}
                  className="lg-alert-btn"
                >
                  {t('common.clear')}
                </button>
              </div>
            )}
          </div>
        )}
      </ModalShell>
    </SubpageShell>
  );
}
