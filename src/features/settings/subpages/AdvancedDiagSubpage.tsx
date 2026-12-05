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
      <section>
        <h3 className="lg-group-header">识图性能</h3>
        <div className="lg-inset-group">
          {/* 1. 识图思考模式 */}
          <div className="lg-list-row flex-col items-stretch gap-2.5 py-3.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[15px] font-medium text-[var(--lg-text)]">
                模型思考能力
              </span>
              <span className="lg-meta truncate">{detectedDialectLabel}</span>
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
          </div>

          {/* 2. 拍题流水线 */}
          <div className="lg-list-row flex-col items-stretch gap-2.5 py-3.5">
            <span className="text-[15px] font-medium text-[var(--lg-text)]">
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
          </div>

          {/* 3. 识图送图清晰度 */}
          <div className="lg-list-row flex-col items-stretch gap-2.5 py-3.5">
            <span className="text-[15px] font-medium text-[var(--lg-text)]">
              送图清晰度
            </span>
            <LiquidSegmented<VlmImageQuality>
              ariaLabel="识图送图清晰度"
              size="sm"
              value={advancedConfig.vlmImageQuality}
              onChange={(quality) =>
                onUpdateAdvancedConfig({ vlmImageQuality: quality })
              }
              options={[
                { value: 'fast', label: '极速 1280', disabled: !configLoaded },
                { value: 'balanced', label: '均衡 1440', disabled: !configLoaded },
                { value: 'hd', label: '高清 1920', disabled: !configLoaded },
              ]}
            />
          </div>
        </div>
        <p className="lg-group-footer">
          轻思考可提升小字圈画召回；送图清晰度不影响本地高清原图与打印裁剪。
        </p>
      </section>

      <section>
        <h3 className="lg-group-header">诊断日志</h3>
        <div className="lg-inset-group">
          <div className="lg-list-row justify-between gap-3 py-3">
            <span className="lg-row-title">记录详细诊断日志</span>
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
              className={`relative inline-flex h-[28px] w-[48px] shrink-0 items-center rounded-full transition-colors duration-200 disabled:opacity-45 ${
                advancedConfig.enableVerboseLog
                  ? 'bg-[var(--lg-accent-fill)]'
                  : 'bg-[var(--lg-surface-tertiary)]'
              }`}
            >
              <span
                className={`inline-block h-[22px] w-[22px] transform rounded-full bg-white shadow transition-transform duration-200 ${
                  advancedConfig.enableVerboseLog
                    ? 'translate-x-[23px]'
                    : 'translate-x-[3px]'
                }`}
              />
            </button>
          </div>

          <div className="lg-list-row justify-between">
            <span className="lg-row-title">本地日志缓存</span>
            <span className="lg-row-value font-mono tabular-nums">
              {logEntries.length} / 150 条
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
                <span>{exportingLogs ? '导出中…' : '导出日志'}</span>
              </button>

              <button
                type="button"
                onClick={onCopyLogs}
                className="lg-pill-btn min-h-[44px] px-3 text-[14px] font-medium"
              >
                <Copy className="h-4 w-4 text-[var(--lg-accent)]" />
                <span>复制日志</span>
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
                  className="flex min-h-[32px] min-w-0 flex-1 items-center gap-1.5 text-left text-[14px] font-medium text-[var(--lg-text)]"
                >
                  <span className="truncate tabular-nums">
                    最近日志（最新 {Math.min(logEntries.length, 20)} 条）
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
                  className="ml-2 inline-flex h-8 shrink-0 items-center gap-1 rounded-full px-2.5 text-[12px] font-medium text-[var(--lg-red)] active:bg-[var(--lg-red-soft)]"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  <span>清空</span>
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

        <p className="lg-group-footer">
          记录耗时与模型响应状态，所有 API 密钥与访问令牌自动脱敏。
        </p>

        {advancedNotice && (
          <div className="mt-3">
            <NoticeBanner notice={advancedNotice} />
          </div>
        )}
      </section>
    </SubpageShell>
  );
}
