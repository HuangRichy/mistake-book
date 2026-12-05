import { useState } from 'react';
import {
  ChevronDown,
  ChevronUp,
  Eye,
  EyeOff,
  Loader2,
  PlugZap,
  RefreshCw,
  Save,
  Trash2,
} from 'lucide-react';
import { LiquidSegmented } from '../../../components/LiquidSegmented';
import type { SyncLogEntry } from '../../../services/sync';
import type { SyncConfig } from '../../../types/schema';
import { haptics } from '../../../utils/haptics';
import {
  DEFAULT_WEBDAV_FORM,
  formatDateTime,
  formatLogTime,
  NoticeBanner,
  SubpageShell,
  type StatusNotice,
} from './shared';

export interface WebdavFormState {
  url: string;
  username: string;
  password: string;
  remoteDir: string;
}

export interface SupabaseFormState {
  url: string;
  anonKey: string;
  bucket: string;
}

interface SyncSubpageProps {
  configLoaded: boolean;
  activeProvider: SyncConfig['activeProvider'];
  onChangeProvider: (next: SyncConfig['activeProvider']) => void;
  webdavForm: WebdavFormState;
  onChangeWebdavForm: (updater: (prev: WebdavFormState) => WebdavFormState) => void;
  supabaseForm: SupabaseFormState;
  onChangeSupabaseForm: (
    updater: (prev: SupabaseFormState) => SupabaseFormState,
  ) => void;
  syncSaving: boolean;
  syncTesting: boolean;
  syncing: boolean;
  syncNotice: StatusNotice | null;
  syncLogs: SyncLogEntry[];
  lastSyncAt?: number;
  onSaveSync: () => void;
  onTestSync: () => void;
  onSyncNow: () => void;
  onClearSyncLogs: () => void;
  onBack: () => void;
}

export function SyncSubpage({
  configLoaded,
  activeProvider,
  onChangeProvider,
  webdavForm,
  onChangeWebdavForm,
  supabaseForm,
  onChangeSupabaseForm,
  syncSaving,
  syncTesting,
  syncing,
  syncNotice,
  syncLogs,
  lastSyncAt,
  onSaveSync,
  onTestSync,
  onSyncNow,
  onClearSyncLogs,
  onBack,
}: SyncSubpageProps) {
  const [showWebdavPass, setShowWebdavPass] = useState(false);
  const [showSupabaseKey, setShowSupabaseKey] = useState(false);
  const [logsExpanded, setLogsExpanded] = useState(false);

  const providerDisabled = !configLoaded || syncing;
  const showLogsBody = syncing || logsExpanded;

  return (
    <SubpageShell title="云端同步" onBack={onBack}>
      {/* 分组 1：同步方式与连接参数 */}
      <section>
        <h3 className="lg-group-header">同步方式</h3>

        <div className="lg-inset-group">
          <div className="lg-list-row py-3.5">
            <LiquidSegmented<SyncConfig['activeProvider']>
              ariaLabel="云端同步引擎"
              size="sm"
              className="w-full"
              value={activeProvider}
              onChange={onChangeProvider}
              options={[
                { value: 'none', label: '仅本地', disabled: providerDisabled },
                { value: 'webdav', label: '坚果云', disabled: providerDisabled },
                { value: 'supabase', label: 'Supabase', disabled: providerDisabled },
              ]}
            />
          </div>

          {activeProvider === 'webdav' && (
            <>
              <div className="lg-list-row flex-col items-stretch gap-1.5 py-3">
                <div className="flex items-center justify-between gap-2">
                  <label
                    htmlFor="webdav-url"
                    className="text-[13px] font-medium text-[var(--lg-text-secondary)]"
                  >
                    WebDAV 地址
                  </label>
                  <button
                    type="button"
                    disabled={providerDisabled}
                    onClick={() => {
                      void haptics.selection();
                      onChangeWebdavForm((prev) => ({
                        ...prev,
                        url: DEFAULT_WEBDAV_FORM.url,
                      }));
                    }}
                    className="text-[12px] font-medium text-[var(--lg-accent)] active:opacity-65 disabled:opacity-45"
                  >
                    填入坚果云地址
                  </button>
                </div>
                <input
                  id="webdav-url"
                  type="url"
                  inputMode="url"
                  autoComplete="off"
                  spellCheck={false}
                  disabled={providerDisabled}
                  value={webdavForm.url}
                  onChange={(e) =>
                    onChangeWebdavForm((prev) => ({ ...prev, url: e.target.value }))
                  }
                  placeholder="https://dav.jianguoyun.com/dav/"
                  className="lg-input h-10 px-3 text-[15px]"
                />
              </div>

              <div className="lg-list-row flex-col items-stretch gap-1.5 py-3">
                <label
                  htmlFor="webdav-username"
                  className="text-[13px] font-medium text-[var(--lg-text-secondary)]"
                >
                  账号（邮箱）
                </label>
                <input
                  id="webdav-username"
                  type="text"
                  autoComplete="off"
                  spellCheck={false}
                  disabled={providerDisabled}
                  value={webdavForm.username}
                  onChange={(e) =>
                    onChangeWebdavForm((prev) => ({
                      ...prev,
                      username: e.target.value,
                    }))
                  }
                  placeholder="example@email.com"
                  className="lg-input h-10 px-3 text-[15px]"
                />
              </div>

              <div className="lg-list-row flex-col items-stretch gap-1.5 py-3">
                <label
                  htmlFor="webdav-password"
                  className="text-[13px] font-medium text-[var(--lg-text-secondary)]"
                >
                  应用密码
                </label>
                <div className="relative">
                  <input
                    id="webdav-password"
                    type={showWebdavPass ? 'text' : 'password'}
                    autoComplete="off"
                    spellCheck={false}
                    disabled={providerDisabled}
                    value={webdavForm.password}
                    onChange={(e) =>
                      onChangeWebdavForm((prev) => ({
                        ...prev,
                        password: e.target.value,
                      }))
                    }
                    placeholder="第三方应用专用密码"
                    className="lg-input h-10 pl-3 pr-10 text-[15px]"
                  />
                  <button
                    type="button"
                    aria-label={showWebdavPass ? '隐藏应用密码' : '显示应用密码'}
                    onClick={() => {
                      void haptics.selection();
                      setShowWebdavPass((v) => !v);
                    }}
                    className="absolute right-2 top-1/2 -translate-y-1/2 rounded-full p-1.5 text-[var(--lg-text-secondary)] active:bg-[var(--lg-surface-tertiary)]"
                  >
                    {showWebdavPass ? (
                      <EyeOff className="h-4 w-4" />
                    ) : (
                      <Eye className="h-4 w-4" />
                    )}
                  </button>
                </div>
              </div>

              <div className="lg-list-row flex-col items-stretch gap-1.5 py-3">
                <label
                  htmlFor="webdav-dir"
                  className="text-[13px] font-medium text-[var(--lg-text-secondary)]"
                >
                  远端目录
                </label>
                <input
                  id="webdav-dir"
                  type="text"
                  autoComplete="off"
                  spellCheck={false}
                  disabled={providerDisabled}
                  value={webdavForm.remoteDir}
                  onChange={(e) =>
                    onChangeWebdavForm((prev) => ({
                      ...prev,
                      remoteDir: e.target.value,
                    }))
                  }
                  placeholder="/MistakeBook"
                  className="lg-input h-10 px-3 text-[15px]"
                />
              </div>
            </>
          )}

          {activeProvider === 'supabase' && (
            <>
              <div className="lg-list-row flex-col items-stretch gap-1.5 py-3">
                <label
                  htmlFor="supabase-url"
                  className="text-[13px] font-medium text-[var(--lg-text-secondary)]"
                >
                  Project URL
                </label>
                <input
                  id="supabase-url"
                  type="url"
                  inputMode="url"
                  autoComplete="off"
                  spellCheck={false}
                  disabled={providerDisabled}
                  value={supabaseForm.url}
                  onChange={(e) =>
                    onChangeSupabaseForm((prev) => ({ ...prev, url: e.target.value }))
                  }
                  placeholder="https://your-project.supabase.co"
                  className="lg-input h-10 px-3 text-[15px]"
                />
              </div>

              <div className="lg-list-row flex-col items-stretch gap-1.5 py-3">
                <label
                  htmlFor="supabase-anon-key"
                  className="text-[13px] font-medium text-[var(--lg-text-secondary)]"
                >
                  Anon Key
                </label>
                <div className="relative">
                  <input
                    id="supabase-anon-key"
                    type={showSupabaseKey ? 'text' : 'password'}
                    autoComplete="off"
                    spellCheck={false}
                    disabled={providerDisabled}
                    value={supabaseForm.anonKey}
                    onChange={(e) =>
                      onChangeSupabaseForm((prev) => ({
                        ...prev,
                        anonKey: e.target.value,
                      }))
                    }
                    placeholder="eyJhbGciOi..."
                    className="lg-input h-10 pl-3 pr-10 text-[15px]"
                  />
                  <button
                    type="button"
                    aria-label={showSupabaseKey ? '隐藏 Anon Key' : '显示 Anon Key'}
                    onClick={() => {
                      void haptics.selection();
                      setShowSupabaseKey((v) => !v);
                    }}
                    className="absolute right-2 top-1/2 -translate-y-1/2 rounded-full p-1.5 text-[var(--lg-text-secondary)] active:bg-[var(--lg-surface-tertiary)]"
                  >
                    {showSupabaseKey ? (
                      <EyeOff className="h-4 w-4" />
                    ) : (
                      <Eye className="h-4 w-4" />
                    )}
                  </button>
                </div>
              </div>

              <div className="lg-list-row flex-col items-stretch gap-1.5 py-3">
                <label
                  htmlFor="supabase-bucket"
                  className="text-[13px] font-medium text-[var(--lg-text-secondary)]"
                >
                  Storage Bucket 名称
                </label>
                <input
                  id="supabase-bucket"
                  type="text"
                  autoComplete="off"
                  spellCheck={false}
                  disabled={providerDisabled}
                  value={supabaseForm.bucket}
                  onChange={(e) =>
                    onChangeSupabaseForm((prev) => ({
                      ...prev,
                      bucket: e.target.value,
                    }))
                  }
                  placeholder="mistake-book"
                  className="lg-input h-10 px-3 text-[15px]"
                />
              </div>
            </>
          )}
        </div>

        <p className="lg-group-footer">
          {activeProvider === 'none'
            ? '错题与图片仅保存于本机，也可通过「数据与备份」导出 ZIP 归档。'
            : activeProvider === 'webdav'
              ? '坚果云请在「账户信息 → 安全选项 → 第三方应用管理」生成应用密码。'
              : '兼容 Supabase 与 MemFire Cloud，需创建 Storage Bucket 并开启读写权限。'}
        </p>
      </section>

      {/* 分组 2：同步操作与状态 */}
      <section>
        <div className="lg-inset-group">
          <div className="lg-list-row justify-between">
            <span className="lg-row-title">上次同步</span>
            <span className="lg-row-value font-mono text-[13px] tabular-nums">
              {formatDateTime(lastSyncAt)}
            </span>
          </div>

          {activeProvider === 'none' ? (
            <div className="lg-list-row py-3.5">
              <button
                type="button"
                disabled={!configLoaded || syncSaving || syncing}
                onClick={onSaveSync}
                className="lg-pill-btn min-h-[44px] w-full px-4 text-[15px] font-medium text-[var(--lg-accent)]"
              >
                {syncSaving ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Save className="h-4 w-4" />
                )}
                <span>保存为仅本地模式</span>
              </button>
            </div>
          ) : (
            <>
              <div className="lg-list-row py-3.5">
                <div className="grid w-full grid-cols-2 gap-2.5">
                  <button
                    type="button"
                    disabled={!configLoaded || syncSaving || syncTesting || syncing}
                    onClick={onTestSync}
                    className="lg-pill-btn min-h-[44px] px-3 text-[14px] font-medium"
                  >
                    {syncTesting ? (
                      <Loader2 className="h-4 w-4 animate-spin" />
                    ) : (
                      <PlugZap className="h-4 w-4 text-[var(--lg-accent)]" />
                    )}
                    <span>测试连接</span>
                  </button>
                  <button
                    type="button"
                    disabled={!configLoaded || syncSaving || syncTesting || syncing}
                    onClick={onSyncNow}
                    className="lg-primary-pill min-h-[44px] px-3 text-[14px] font-semibold"
                  >
                    {syncing ? (
                      <Loader2 className="h-4 w-4 animate-spin" />
                    ) : (
                      <RefreshCw className="h-4 w-4" />
                    )}
                    <span>{syncing ? '同步中…' : '立即同步'}</span>
                  </button>
                </div>
              </div>

              <button
                type="button"
                disabled={!configLoaded || syncSaving || syncTesting || syncing}
                onClick={onSaveSync}
                className="lg-list-row justify-center text-[15px] font-medium text-[var(--lg-accent)]"
              >
                {syncSaving ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Save className="h-4 w-4" />
                )}
                <span>仅保存配置</span>
              </button>
            </>
          )}
        </div>

        {syncNotice && (
          <div className="mt-3">
            <NoticeBanner notice={syncNotice} />
          </div>
        )}
      </section>

      {syncLogs.length > 0 && (
        <section>
          <div className="lg-inset-group overflow-hidden">
            <div className="flex items-center justify-between px-4 py-2.5">
              <button
                type="button"
                aria-expanded={showLogsBody}
                onClick={() => {
                  if (!syncing) setLogsExpanded((v) => !v);
                }}
                className="flex min-h-[32px] min-w-0 flex-1 items-center gap-1.5 text-left text-[14px] font-medium text-[var(--lg-text)]"
              >
                <span className="tabular-nums">同步日志（{syncLogs.length}）</span>
                {!syncing &&
                  (showLogsBody ? (
                    <ChevronUp className="h-4 w-4 text-[var(--lg-text-tertiary)]" />
                  ) : (
                    <ChevronDown className="h-4 w-4 text-[var(--lg-text-tertiary)]" />
                  ))}
              </button>
              {!syncing && (
                <button
                  type="button"
                  onClick={onClearSyncLogs}
                  className="inline-flex h-8 items-center gap-1 rounded-full px-2.5 text-[12px] font-medium text-[var(--lg-red)] active:bg-[var(--lg-red-soft)]"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  <span>清空</span>
                </button>
              )}
            </div>

            {showLogsBody && (
              <div className="no-scrollbar max-h-52 space-y-1.5 overflow-y-auto border-t border-[var(--lg-separator)] bg-[var(--lg-surface-secondary)] px-4 py-3 font-mono text-[11px] leading-relaxed">
                {syncLogs.map((entry, idx) => {
                  const colorClass =
                    entry.level === 'success'
                      ? 'text-[var(--lg-green)]'
                      : entry.level === 'warn'
                        ? 'text-[var(--lg-orange)]'
                        : entry.level === 'error'
                          ? 'text-[var(--lg-red)]'
                          : 'text-[var(--lg-text)]';
                  return (
                    <div
                      key={`${entry.time}-${idx}`}
                      className={`break-all ${colorClass}`}
                    >
                      <span className="mr-1.5 tabular-nums text-[var(--lg-text-secondary)]">
                        [{formatLogTime(entry.time)}]
                      </span>
                      <span>{entry.message}</span>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </section>
      )}
    </SubpageShell>
  );
}
