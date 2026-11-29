import { useState } from 'react';
import {
  ChevronDown,
  ChevronUp,
  Copy,
  Download,
  Loader2,
  Trash2,
} from 'lucide-react';
import { isNativeIOSPlatform } from 'native-ios-kit';
import { LiquidSegmented } from '../../../components/LiquidSegmented';
import type {
  AdvancedCaptureConfig,
  CapturePipelineMode,
  ThinkingPreference,
  VlmImageQuality,
} from '../../../types/schema';
import type { AppLogEntry } from '../../../utils/appLogger';
import { haptics } from '../../../utils/haptics';
import { presentNativeAlert } from '../../../utils/nativeIOSKit';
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
  const [logPreviewOpen, setLogPreviewOpen] = useState(false);

  const handleRequestClearLogs = async () => {
    if (isNativeIOSPlatform()) {
      const actionId = await presentNativeAlert({
        title: '清空诊断日志',
        message: `确定清空本地全部 ${logEntries.length} 条诊断日志记录吗？此操作无法撤销。`,
        actions: [
          { id: 'cancel', title: '取消', style: 'cancel' },
          { id: 'clear', title: '清空', style: 'destructive' },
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
    <SubpageShell title="高级与诊断" onBack={onBack}>
      <section className="space-y-2">
        <h3 className="lg-section-label px-2">识图性能</h3>
        <div className="lg-inset-group divide-y lg-inset-divider">
          {/* 1. 识图思考模式 */}
          <div className="space-y-2 p-4">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[14px] font-medium text-[var(--lg-text)]">
                识图模型思考能力
              </span>
              <span className="truncate text-[11px] text-[var(--lg-text-tertiary)]">
                {detectedDialectLabel}
              </span>
            </div>
            <LiquidSegmented<ThinkingPreference>
              ariaLabel="识图模型思考能力"
              size="sm"
              value={advancedConfig.vlmThinkingMode}
              onChange={(mode) => onUpdateAdvancedConfig({ vlmThinkingMode: mode })}
              options={[
                { value: 'off', label: '关闭', disabled: !configLoaded },
                { value: 'low', label: '轻思考', disabled: !configLoaded },
                { value: 'default', label: '默认', disabled: !configLoaded },
                { value: 'on', label: '开启', disabled: !configLoaded },
              ]}
            />
            <p className="text-[12px] text-[var(--lg-text-tertiary)]">
              关闭最快；轻思考可提升小字圈画召回，仅多耗约 1–2 秒。
            </p>
          </div>

          {/* 2. 拍题流水线 */}
          <div className="space-y-2 p-4">
            <span className="block text-[14px] font-medium text-[var(--lg-text)]">
              拍题识图流水线
            </span>
            <LiquidSegmented<CapturePipelineMode>
              ariaLabel="拍题识图流水线"
              size="sm"
              value={advancedConfig.capturePipelineMode}
              onChange={(mode) =>
                onUpdateAdvancedConfig({ capturePipelineMode: mode })
              }
              options={[
                { value: 'two_stage', label: '两段极速', disabled: !configLoaded },
                { value: 'single_pass', label: '单次整页', disabled: !configLoaded },
              ]}
            />
            <p className="text-[12px] text-[var(--lg-text-tertiary)]">
              两段模式先快速标框再识别选中题；单次模式一次返回整页结果。
            </p>
          </div>

          {/* 3. 识图送图清晰度 */}
          <div className="space-y-2 p-4">
            <span className="block text-[14px] font-medium text-[var(--lg-text)]">
              识图送图清晰度
            </span>
            <LiquidSegmented<VlmImageQuality>
              ariaLabel="识图送图清晰度"
              size="sm"
              value={advancedConfig.vlmImageQuality}
              onChange={(quality) =>
                onUpdateAdvancedConfig({ vlmImageQuality: quality })
              }
              options={[
                { value: 'fast', label: '极速 (1280)', disabled: !configLoaded },
                { value: 'balanced', label: '均衡 (1440)', disabled: !configLoaded },
                { value: 'hd', label: '高清 (1920)', disabled: !configLoaded },
              ]}
            />
            <p className="text-[12px] text-[var(--lg-text-tertiary)]">
              仅影响上传识图的压缩尺寸，本地原图始终保留高清用于打印裁剪。
            </p>
          </div>
        </div>
      </section>

      <section className="space-y-2">
        <h3 className="lg-section-label px-2">诊断日志</h3>
        <div className="lg-inset-group space-y-3 p-4">
          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0 flex-1">
              <p className="text-[14px] font-medium text-[var(--lg-text)]">
                记录详细诊断日志
              </p>
              <p className="mt-0.5 text-[12px] text-[var(--lg-text-tertiary)]">
                记录耗时与模型响应状态，所有密钥与令牌均自动脱敏。
              </p>
            </div>
            <button
              type="button"
              role="switch"
              disabled={!configLoaded}
              aria-checked={advancedConfig.enableVerboseLog}
              aria-label="切换详细诊断日志开关"
              onClick={() => {
                void haptics.selection();
                onUpdateAdvancedConfig({
                  enableVerboseLog: !advancedConfig.enableVerboseLog,
                });
              }}
              className={`relative inline-flex h-7 w-12 shrink-0 items-center rounded-full transition-colors disabled:opacity-45 ${
                advancedConfig.enableVerboseLog
                  ? 'bg-[var(--lg-green)]'
                  : 'bg-[var(--lg-surface-tertiary)]'
              }`}
            >
              <span
                className={`inline-block h-[22px] w-[22px] transform rounded-full bg-white shadow transition-transform ${
                  advancedConfig.enableVerboseLog
                    ? 'translate-x-[22px]'
                    : 'translate-x-1'
                }`}
              />
            </button>
          </div>

          <div className="flex items-center justify-between border-t border-[var(--lg-separator)] pt-3 text-[13px] text-[var(--lg-text-secondary)]">
            <span>本地日志缓存</span>
            <span className="font-mono text-[12px] font-medium text-[var(--lg-text)]">
              {logEntries.length} / 150 条
            </span>
          </div>

          <div className="grid grid-cols-2 gap-2.5">
            <button
              type="button"
              disabled={exportingLogs}
              onClick={onExportLogs}
              className="lg-primary-pill min-h-[40px] px-3 text-[13px] font-semibold"
            >
              {exportingLogs ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Download className="h-4 w-4" />
              )}
              <span>{exportingLogs ? '导出中…' : '导出日志'}</span>
            </button>

            <button
              type="button"
              onClick={onCopyLogs}
              className="lg-pill-btn min-h-[40px] px-3 text-[13px] font-medium"
            >
              <Copy className="h-4 w-4 text-[var(--lg-accent)]" />
              <span>复制日志</span>
            </button>
          </div>

          {/* 独立标题行：折叠切换按钮与清空按钮为平级兄弟元素，消除 <summary> 内嵌套 button 的无障碍缺陷 */}
          {logEntries.length > 0 && (
            <div className="overflow-hidden rounded-xl border border-[var(--lg-card-border)] bg-[var(--lg-surface-secondary)]">
              <div className="flex items-center justify-between px-3 py-2">
                <button
                  type="button"
                  aria-expanded={logPreviewOpen}
                  onClick={() => setLogPreviewOpen((v) => !v)}
                  className="flex min-w-0 flex-1 items-center gap-1.5 text-left text-[12px] font-medium text-[var(--lg-text-secondary)]"
                >
                  <span className="truncate">
                    查看最近日志（最新 {Math.min(logEntries.length, 20)} 条）
                  </span>
                  {logPreviewOpen ? (
                    <ChevronUp className="h-3.5 w-3.5 shrink-0" />
                  ) : (
                    <ChevronDown className="h-3.5 w-3.5 shrink-0" />
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => void handleRequestClearLogs()}
                  className="ml-2 inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium text-[var(--lg-red)] active:bg-[var(--lg-red-soft)]"
                >
                  <Trash2 className="h-3 w-3" />
                  <span>清空</span>
                </button>
              </div>

              {logPreviewOpen && (
                <div className="no-scrollbar max-h-52 space-y-1.5 overflow-y-auto border-t border-[var(--lg-separator)] p-3 font-mono text-[10.5px] leading-relaxed text-[var(--lg-text)]">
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
                          <span className="mr-1.5 text-[var(--lg-text-tertiary)]">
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

          <NoticeBanner notice={advancedNotice} />
        </div>
      </section>
    </SubpageShell>
  );
}
