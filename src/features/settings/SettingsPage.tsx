import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
} from 'react';
import { Capacitor } from '@capacitor/core';
import { ChevronRight, RefreshCw } from 'lucide-react';
import {
  DEFAULT_ADVANCED_CAPTURE_CONFIG,
  gcOrphanBlobs,
  getAdvancedCaptureConfig,
  getAnalysisModelConfig,
  getStorageStats,
  getSyncConfig,
  getVlmConfig,
  saveAdvancedCaptureConfig,
  saveAnalysisModelConfig,
  saveSyncConfig,
  saveVlmConfig,
  type StorageStats,
} from '../../db';
import { detectThinkingDialect } from '../../services/ai/thinkingDialect';
import {
  createSyncProvider,
  exportBackupZip,
  importBackupZip,
  runSyncWithConfig,
  type SyncLogEntry,
} from '../../services/sync';
import type {
  AdvancedCaptureConfig,
  AnalysisModelConfig,
  SyncConfig,
  VlmConfig,
} from '../../types/schema';
import { useBackHandler } from '../../utils/androidBack';
import {
  appLogger,
  copyDiagnosticLogs,
  shareOrDownloadDiagnosticLogs,
  type AppLogEntry,
} from '../../utils/appLogger';
import { useBodyScrollLock } from '../../utils/bodyScrollLock';
import { haptics } from '../../utils/haptics';
import { useGlassPreferences, useThemeMode } from '../../utils/theme';
import { refreshCaptureVlmConfig } from '../capture/captureStore';
import { AdvancedDiagSubpage } from './subpages/AdvancedDiagSubpage';
import { AiModelsSubpage } from './subpages/AiModelsSubpage';
import { AppearanceSubpage } from './subpages/AppearanceSubpage';
import { DataBackupSubpage } from './subpages/DataBackupSubpage';
import {
  DEFAULT_GEMINI_BASE_URL,
  DEFAULT_GEMINI_MODEL,
  DEFAULT_OPENAI_BASE_URL,
  DEFAULT_OPENAI_MODEL,
  DEFAULT_SUPABASE_FORM,
  DEFAULT_WEBDAV_FORM,
  formatBytes,
  NoticeBanner,
  type SettingsSubpageId,
  type StatusNotice,
} from './subpages/shared';
import {
  SyncSubpage,
  type SupabaseFormState,
  type WebdavFormState,
} from './subpages/SyncSubpage';
import { testVlmConnection } from './vlmTester';

// 轻量模块级同步运行态：切换底部 Tab 导致 SettingsPage 卸载/重挂时不丢失同步进度与日志
interface SyncRuntimeState {
  syncing: boolean;
  notice: StatusNotice | null;
  logs: SyncLogEntry[];
  lastSyncAt?: number;
}

let syncRuntime: SyncRuntimeState = {
  syncing: false,
  notice: null,
  logs: [],
  lastSyncAt: undefined,
};
const syncRuntimeListeners = new Set<() => void>();

function updateSyncRuntime(
  updater: (prev: SyncRuntimeState) => SyncRuntimeState,
): void {
  syncRuntime = updater(syncRuntime);
  syncRuntimeListeners.forEach((listener) => listener());
}

const DEFAULT_VLM_STATE: VlmConfig = {
  provider: 'openai',
  baseUrl: DEFAULT_OPENAI_BASE_URL,
  apiKey: '',
  model: DEFAULT_OPENAI_MODEL,
};

const DEFAULT_ANALYSIS_STATE: AnalysisModelConfig = {
  mode: 'reuse_vlm',
  provider: 'openai',
  baseUrl: '',
  apiKey: '',
  model: '',
  includeImages: true,
};

function isCustomAnalysisComplete(cfg: AnalysisModelConfig): boolean {
  return Boolean(cfg.baseUrl.trim() && cfg.apiKey.trim() && cfg.model.trim());
}

function getExportSavedHint(): string {
  const platform = Capacitor.isNativePlatform() ? Capacitor.getPlatform() : 'web';
  if (platform === 'ios') {
    return '可存入「文件」或 iCloud 云盘长期留档。';
  }
  if (platform === 'android') {
    return '可通过系统分享或文件管理器妥善保存。';
  }
  return '已触发本地文件下载，请妥善留档。';
}

interface SettingsIndexRowProps {
  title: string;
  value: string;
  onClick: () => void;
}

function SettingsIndexRow({ title, value, onClick }: SettingsIndexRowProps) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex min-h-[48px] w-full items-center justify-between gap-3 px-4 py-3 text-left transition-colors active:bg-[var(--lg-surface-secondary)]"
    >
      <span className="text-[15px] font-medium text-[var(--lg-text)]">
        {title}
      </span>
      <span className="flex min-w-0 items-center gap-1.5">
        <span className="max-w-[168px] truncate text-[14px] text-[var(--lg-text-secondary)]">
          {value}
        </span>
        <ChevronRight
          className="h-4 w-4 shrink-0 text-[var(--lg-text-tertiary)]"
          strokeWidth={2}
        />
      </span>
    </button>
  );
}

export function SettingsPage() {
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // 二级子页路由栈 + Android 返回键拦截 + 背景滚动锁
  const [activeSubpage, setActiveSubpage] = useState<SettingsSubpageId | null>(null);
  const handleCloseSubpage = useCallback(() => {
    void haptics.impactLight();
    setActiveSubpage(null);
  }, []);
  const handleOpenSubpage = useCallback((id: SettingsSubpageId) => {
    void haptics.selection();
    setActiveSubpage(id);
  }, []);

  useBackHandler(activeSubpage !== null, () => {
    handleCloseSubpage();
    return true;
  });
  useBodyScrollLock(activeSubpage !== null);

  // ---------------- 0. 外观模式与液态玻璃质感 ----------------
  const { mode: themeMode, setMode: setThemeMode } = useThemeMode();
  const { glassStyle, setGlassStyle, reduceTransparency } = useGlassPreferences();

  // ---------------- 配置加载完成门禁（防止加载前/失败时默认值覆盖 IndexedDB） ----------------
  const [configLoaded, setConfigLoaded] = useState(false);
  const [configLoadError, setConfigLoadError] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);

  // ---------------- 1. AI 视觉模型配置 ----------------
  const [vlmConfig, setVlmConfig] = useState<VlmConfig>(DEFAULT_VLM_STATE);
  const [persistedVlmConfig, setPersistedVlmConfig] =
    useState<VlmConfig>(DEFAULT_VLM_STATE);
  const [vlmSaving, setVlmSaving] = useState(false);
  const [vlmTesting, setVlmTesting] = useState(false);
  const [vlmNotice, setVlmNotice] = useState<StatusNotice | null>(null);

  // ---------------- 1.5 AI 错题详解模型配置 ----------------
  const [analysisConfig, setAnalysisConfig] = useState<AnalysisModelConfig>(
    DEFAULT_ANALYSIS_STATE,
  );
  const analysisConfigRef = useRef<AnalysisModelConfig>(DEFAULT_ANALYSIS_STATE);
  const analysisSaveQueueRef = useRef<Promise<void>>(Promise.resolve());
  const [analysisDirty, setAnalysisDirty] = useState(false);
  const [analysisSaving, setAnalysisSaving] = useState(false);
  const [analysisTesting, setAnalysisTesting] = useState(false);
  const [analysisNotice, setAnalysisNotice] = useState<StatusNotice | null>(null);

  // ---------------- 2. 云端同步配置 ----------------
  const [activeProvider, setActiveProvider] =
    useState<SyncConfig['activeProvider']>('none');
  const [webdavForm, setWebdavForm] =
    useState<WebdavFormState>(DEFAULT_WEBDAV_FORM);
  const [supabaseForm, setSupabaseForm] =
    useState<SupabaseFormState>(DEFAULT_SUPABASE_FORM);
  const [syncSaving, setSyncSaving] = useState(false);
  const [syncTesting, setSyncTesting] = useState(false);

  const [runtimeSnap, setRuntimeSnap] = useState<SyncRuntimeState>(syncRuntime);
  useEffect(() => {
    const listener = () => setRuntimeSnap(syncRuntime);
    syncRuntimeListeners.add(listener);
    setRuntimeSnap(syncRuntime);
    return () => {
      syncRuntimeListeners.delete(listener);
    };
  }, []);

  const { syncing, notice: syncNotice, logs: syncLogs, lastSyncAt } = runtimeSnap;

  // ---------------- 3. 离线备份与存储统计 ----------------
  const [storageStats, setStorageStats] = useState<StorageStats | null>(null);
  const [statsLoading, setStatsLoading] = useState(false);
  const [cleaningBlobs, setCleaningBlobs] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [importing, setImporting] = useState(false);
  const [backupNotice, setBackupNotice] = useState<StatusNotice | null>(null);
  const backupOpLockRef = useRef(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // ---------------- 4. 高级设置与诊断日志 ----------------
  const [advancedConfig, setAdvancedConfig] = useState<AdvancedCaptureConfig>({
    ...DEFAULT_ADVANCED_CAPTURE_CONFIG,
  });
  const advancedConfigRef = useRef<AdvancedCaptureConfig>({
    ...DEFAULT_ADVANCED_CAPTURE_CONFIG,
  });
  const advancedSaveQueueRef = useRef<Promise<void>>(Promise.resolve());
  const [logEntries, setLogEntries] = useState<AppLogEntry[]>(() =>
    appLogger.getLogs(),
  );
  const [exportingLogs, setExportingLogs] = useState(false);
  const [advancedNotice, setAdvancedNotice] = useState<StatusNotice | null>(null);

  useEffect(() => {
    const syncLogsState = () => setLogEntries(appLogger.getLogs());
    const unsubscribe = appLogger.subscribe(syncLogsState);
    syncLogsState();
    return unsubscribe;
  }, []);

  const detectedDialect = useMemo(
    () =>
      detectThinkingDialect(
        persistedVlmConfig.provider,
        persistedVlmConfig.baseUrl,
        persistedVlmConfig.model,
      ),
    [
      persistedVlmConfig.provider,
      persistedVlmConfig.baseUrl,
      persistedVlmConfig.model,
    ],
  );

  // 高级配置序列化持久化（移出 setState updater，避免并发写乱序与未捕获异常）
  const updateAdvancedConfig = useCallback(
    (patch: Partial<AdvancedCaptureConfig>) => {
      if (!configLoaded) return;
      const next: AdvancedCaptureConfig = {
        ...advancedConfigRef.current,
        ...patch,
      };
      advancedConfigRef.current = next;
      setAdvancedConfig(next);
      setAdvancedNotice(null);

      advancedSaveQueueRef.current = advancedSaveQueueRef.current
        .then(async () => {
          await saveAdvancedCaptureConfig(next);
          await refreshCaptureVlmConfig();
        })
        .catch((err) => {
          if (!mountedRef.current) return;
          setAdvancedNotice({
            type: 'error',
            text:
              err instanceof Error
                ? `保存高级配置失败：${err.message}`
                : '保存高级配置失败，请重试',
          });
        });
    },
    [configLoaded],
  );

  const buildDiagnosticEnv = useCallback(
    () => ({
      vlmConfig: {
        provider: persistedVlmConfig.provider,
        baseUrl: persistedVlmConfig.baseUrl,
        model: persistedVlmConfig.model,
      },
      analysisConfig: {
        mode: analysisConfig.mode,
        provider: analysisConfig.provider,
        baseUrl: analysisConfig.baseUrl,
        model: analysisConfig.model,
        includeImages: analysisConfig.includeImages,
      },
      advancedConfig,
      dialectLabel: `${detectedDialect.label} (${detectedDialect.dialectId})`,
    }),
    [
      persistedVlmConfig.provider,
      persistedVlmConfig.baseUrl,
      persistedVlmConfig.model,
      analysisConfig.mode,
      analysisConfig.provider,
      analysisConfig.baseUrl,
      analysisConfig.model,
      analysisConfig.includeImages,
      advancedConfig,
      detectedDialect,
    ],
  );

  const handleExportDiagnosticLogs = async () => {
    if (exportingLogs) return;
    void haptics.impactLight();
    setExportingLogs(true);
    setAdvancedNotice(null);
    try {
      const res = await shareOrDownloadDiagnosticLogs(buildDiagnosticEnv());
      if (!mountedRef.current) return;
      void haptics.notifySuccess();
      setAdvancedNotice({
        type: 'success',
        text: `已导出脱敏诊断日志 ${res.fileName}（共 ${res.entryCount} 条）`,
      });
    } catch (err) {
      if (!mountedRef.current) return;
      const msg = err instanceof Error ? err.message : String(err);
      if (/cancel/i.test(msg)) {
        setAdvancedNotice({ type: 'info', text: '已取消分享诊断日志' });
      } else {
        void haptics.notifyWarning();
        setAdvancedNotice({
          type: 'error',
          text: `导出失败：${msg || '请稍后重试或点击「复制日志」'}`,
        });
      }
    } finally {
      if (mountedRef.current) {
        setExportingLogs(false);
      }
    }
  };

  const handleCopyDiagnosticLogs = async () => {
    void haptics.impactLight();
    const ok = await copyDiagnosticLogs(buildDiagnosticEnv());
    if (!mountedRef.current) return;
    if (ok) {
      void haptics.notifySuccess();
      setAdvancedNotice({
        type: 'success',
        text: `已复制脱敏诊断日志（共 ${logEntries.length} 条）`,
      });
    } else {
      void haptics.notifyWarning();
      setAdvancedNotice({
        type: 'error',
        text: '复制失败，请使用「导出日志」',
      });
    }
  };

  const handleClearDiagnosticLogs = () => {
    void haptics.impactLight();
    appLogger.clearLogs();
    setAdvancedNotice({ type: 'info', text: '已清空本地诊断日志' });
  };

  const refreshStorageStats = useCallback(async () => {
    setStatsLoading(true);
    try {
      const next = await getStorageStats();
      if (mountedRef.current) {
        setStorageStats(next);
      }
    } catch {
      // 统计失败不阻断页面交互
    } finally {
      if (mountedRef.current) {
        setStatsLoading(false);
      }
    }
  }, []);

  // 从 IndexedDB 初始化已保存的配置（包裹 try/catch，加载成功前禁止写入覆盖）
  useEffect(() => {
    let active = true;
    setConfigLoadError(null);
    (async () => {
      try {
        const [loadedVlm, loadedAnalysis, loadedSync, loadedAdvanced] =
          await Promise.all([
            getVlmConfig(),
            getAnalysisModelConfig(),
            getSyncConfig(),
            getAdvancedCaptureConfig(),
          ]);
        if (!active) return;

        setVlmConfig(loadedVlm);
        setPersistedVlmConfig(loadedVlm);
        setAnalysisConfig(loadedAnalysis);
        analysisConfigRef.current = loadedAnalysis;
        setAnalysisDirty(false);
        setAdvancedConfig(loadedAdvanced);
        advancedConfigRef.current = loadedAdvanced;
        setActiveProvider(loadedSync.activeProvider);
        setWebdavForm({
          ...DEFAULT_WEBDAV_FORM,
          ...(loadedSync.webdav ?? {}),
        });
        setSupabaseForm({
          ...DEFAULT_SUPABASE_FORM,
          ...(loadedSync.supabase ?? {}),
        });
        if (
          loadedSync.lastSyncAt &&
          (!syncRuntime.lastSyncAt ||
            loadedSync.lastSyncAt > syncRuntime.lastSyncAt)
        ) {
          updateSyncRuntime((prev) => ({
            ...prev,
            lastSyncAt: loadedSync.lastSyncAt,
          }));
        }
        setConfigLoaded(true);
      } catch (err) {
        if (!active) return;
        setConfigLoaded(false);
        setConfigLoadError(
          err instanceof Error
            ? `读取本地配置失败：${err.message}`
            : '读取本地配置失败，请重试',
        );
      }
    })();

    void refreshStorageStats();

    return () => {
      active = false;
    };
  }, [refreshStorageStats, reloadNonce]);

  // 同步结束后自动刷新存储统计
  const prevSyncingRef = useRef(syncing);
  useEffect(() => {
    if (prevSyncingRef.current && !syncing) {
      void refreshStorageStats();
    }
    prevSyncingRef.current = syncing;
  }, [syncing, refreshStorageStats]);

  const buildCurrentSyncConfig = (): SyncConfig => ({
    activeProvider,
    webdav: {
      url: webdavForm.url.trim(),
      username: webdavForm.username.trim(),
      password: webdavForm.password,
      remoteDir: webdavForm.remoteDir.trim() || '/MistakeBook',
    },
    supabase: {
      url: supabaseForm.url.trim(),
      anonKey: supabaseForm.anonKey.trim(),
      bucket: supabaseForm.bucket.trim(),
    },
    lastSyncAt,
  });

  // ---------------- VLM 配置交互 ----------------
  const handleVlmProviderChange = (nextProvider: VlmConfig['provider']) => {
    if (!configLoaded) return;
    setVlmNotice(null);
    setVlmConfig((prev) => {
      if (prev.provider === nextProvider) return prev;
      const isDefaultOrEmptyBase =
        !prev.baseUrl.trim() ||
        prev.baseUrl === DEFAULT_OPENAI_BASE_URL ||
        prev.baseUrl === DEFAULT_GEMINI_BASE_URL;
      const isDefaultOrEmptyModel =
        !prev.model.trim() ||
        prev.model === DEFAULT_OPENAI_MODEL ||
        prev.model === DEFAULT_GEMINI_MODEL;

      return {
        ...prev,
        provider: nextProvider,
        baseUrl: isDefaultOrEmptyBase
          ? nextProvider === 'gemini'
            ? DEFAULT_GEMINI_BASE_URL
            : DEFAULT_OPENAI_BASE_URL
          : prev.baseUrl,
        model: isDefaultOrEmptyModel
          ? nextProvider === 'gemini'
            ? DEFAULT_GEMINI_MODEL
            : DEFAULT_OPENAI_MODEL
          : prev.model,
      };
    });
  };

  // 保存 VLM 配置：立即刷新拍题页内存缓存（P1-1）
  const handleSaveVlm = async () => {
    if (!configLoaded) return;
    setVlmSaving(true);
    setVlmNotice(null);
    try {
      const normalized: VlmConfig = {
        provider: vlmConfig.provider,
        baseUrl: vlmConfig.baseUrl.trim(),
        apiKey: vlmConfig.apiKey.trim(),
        model: vlmConfig.model.trim(),
      };
      await saveVlmConfig(normalized);
      await refreshCaptureVlmConfig();
      if (!mountedRef.current) return;
      setVlmConfig(normalized);
      setPersistedVlmConfig(normalized);
      void haptics.notifySuccess();
      setVlmNotice({ type: 'success', text: '拍题识图模型配置已保存。' });
    } catch (err) {
      if (!mountedRef.current) return;
      void haptics.notifyWarning();
      setVlmNotice({
        type: 'error',
        text: err instanceof Error ? err.message : '保存配置失败',
      });
    } finally {
      if (mountedRef.current) {
        setVlmSaving(false);
      }
    }
  };

  // 测试 VLM 连通性：先测试，仅测试通过时落盘并刷新缓存（P1-1）
  const handleTestVlm = async () => {
    if (!configLoaded) return;
    void haptics.impactLight();
    setVlmTesting(true);
    setVlmNotice(null);
    try {
      const normalized: VlmConfig = {
        provider: vlmConfig.provider,
        baseUrl: vlmConfig.baseUrl.trim(),
        apiKey: vlmConfig.apiKey.trim(),
        model: vlmConfig.model.trim(),
      };
      const res = await testVlmConnection(normalized);
      if (res.ok) {
        await saveVlmConfig(normalized);
        await refreshCaptureVlmConfig();
        if (!mountedRef.current) return;
        setVlmConfig(normalized);
        setPersistedVlmConfig(normalized);
        void haptics.notifySuccess();
        setVlmNotice({ type: 'success', text: `${res.message}（已自动保存）` });
      } else {
        if (!mountedRef.current) return;
        void haptics.notifyWarning();
        setVlmNotice({
          type: 'error',
          text: `${res.message}（未覆盖原有已保存配置）`,
        });
      }
    } catch (err) {
      if (!mountedRef.current) return;
      void haptics.notifyWarning();
      setVlmNotice({
        type: 'error',
        text: err instanceof Error ? err.message : '测试连通性失败，请重试',
      });
    } finally {
      if (mountedRef.current) {
        setVlmTesting(false);
      }
    }
  };

  // ---------------- AI 详解模型配置交互（P1-2 序列化持久化 + 脏态提示） ----------------
  const enqueueAnalysisSave = useCallback(
    (next: AnalysisModelConfig, successText?: string) => {
      const normalized: AnalysisModelConfig = {
        mode: next.mode,
        provider: next.provider,
        baseUrl: next.baseUrl.trim(),
        apiKey: next.apiKey.trim(),
        model: next.model.trim(),
        includeImages: next.includeImages,
      };
      analysisSaveQueueRef.current = analysisSaveQueueRef.current
        .then(async () => {
          await saveAnalysisModelConfig(normalized);
          if (!mountedRef.current) return;
          setAnalysisDirty(false);
          if (successText) {
            setAnalysisNotice({ type: 'success', text: successText });
          }
        })
        .catch((err) => {
          if (!mountedRef.current) return;
          setAnalysisNotice({
            type: 'error',
            text: err instanceof Error ? err.message : '保存详解模型配置失败',
          });
        });
    },
    [],
  );

  const handleAnalysisModeChange = (nextMode: AnalysisModelConfig['mode']) => {
    if (!configLoaded) return;
    setAnalysisNotice(null);
    const current = analysisConfigRef.current;
    const nextConfig: AnalysisModelConfig = {
      ...current,
      mode: nextMode,
      baseUrl:
        nextMode === 'custom' && !current.baseUrl.trim()
          ? current.provider === 'gemini'
            ? DEFAULT_GEMINI_BASE_URL
            : DEFAULT_OPENAI_BASE_URL
          : current.baseUrl,
    };
    analysisConfigRef.current = nextConfig;
    setAnalysisConfig(nextConfig);

    if (nextMode === 'reuse_vlm') {
      enqueueAnalysisSave(nextConfig, '已切换为复用拍题识图模型。');
      return;
    }

    if (isCustomAnalysisComplete(nextConfig)) {
      enqueueAnalysisSave(nextConfig, '已切换为专用详解模型。');
    } else {
      setAnalysisDirty(true);
      setAnalysisNotice({
        type: 'info',
        text: '请填写完整的 Base URL、API Key 与 Model Name 后点击「保存配置」。',
      });
    }
  };

  const handleToggleAnalysisIncludeImages = (nextVal: boolean) => {
    if (!configLoaded) return;
    const nextConfig: AnalysisModelConfig = {
      ...analysisConfigRef.current,
      includeImages: nextVal,
    };
    analysisConfigRef.current = nextConfig;
    setAnalysisConfig(nextConfig);

    if (nextConfig.mode === 'reuse_vlm' || isCustomAnalysisComplete(nextConfig)) {
      enqueueAnalysisSave(
        nextConfig,
        nextVal ? '已开启附带题目图片。' : '已关闭附带题目图片。',
      );
    } else {
      setAnalysisDirty(true);
      setAnalysisNotice({
        type: 'info',
        text: '请补全专用模型必填项后点击「保存配置」使设置生效。',
      });
    }
  };

  const handleAnalysisProviderChange = (
    nextProvider: AnalysisModelConfig['provider'],
  ) => {
    if (!configLoaded) return;
    setAnalysisNotice(null);
    const prev = analysisConfigRef.current;
    if (prev.provider === nextProvider) return;
    const isDefaultOrEmptyBase =
      !prev.baseUrl.trim() ||
      prev.baseUrl === DEFAULT_OPENAI_BASE_URL ||
      prev.baseUrl === DEFAULT_GEMINI_BASE_URL;
    const next: AnalysisModelConfig = {
      ...prev,
      provider: nextProvider,
      baseUrl: isDefaultOrEmptyBase
        ? nextProvider === 'gemini'
          ? DEFAULT_GEMINI_BASE_URL
          : DEFAULT_OPENAI_BASE_URL
        : prev.baseUrl,
    };
    analysisConfigRef.current = next;
    setAnalysisConfig(next);
    setAnalysisDirty(true);
  };

  const handleChangeAnalysisConfig = (
    updater: (prev: AnalysisModelConfig) => AnalysisModelConfig,
  ) => {
    setAnalysisConfig((prev) => {
      const next = updater(prev);
      analysisConfigRef.current = next;
      return next;
    });
    setAnalysisDirty(true);
  };

  const handleSaveAnalysis = async () => {
    if (!configLoaded) return;
    setAnalysisSaving(true);
    setAnalysisNotice(null);
    try {
      const current = analysisConfigRef.current;
      const normalized: AnalysisModelConfig = {
        mode: current.mode,
        provider: current.provider,
        baseUrl: current.baseUrl.trim(),
        apiKey: current.apiKey.trim(),
        model: current.model.trim(),
        includeImages: current.includeImages,
      };
      await analysisSaveQueueRef.current;
      await saveAnalysisModelConfig(normalized);
      if (!mountedRef.current) return;
      analysisConfigRef.current = normalized;
      setAnalysisConfig(normalized);
      setAnalysisDirty(false);
      void haptics.notifySuccess();
      setAnalysisNotice({ type: 'success', text: '错题详解模型配置已保存。' });
    } catch (err) {
      if (!mountedRef.current) return;
      void haptics.notifyWarning();
      setAnalysisNotice({
        type: 'error',
        text: err instanceof Error ? err.message : '保存详解模型配置失败',
      });
    } finally {
      if (mountedRef.current) {
        setAnalysisSaving(false);
      }
    }
  };

  // 测试专用详解模型：先测试，仅测试通过时保存（P1-1）
  const handleTestAnalysis = async () => {
    if (!configLoaded) return;
    void haptics.impactLight();
    setAnalysisTesting(true);
    setAnalysisNotice(null);
    try {
      const current = analysisConfigRef.current;
      const normalized: AnalysisModelConfig = {
        mode: current.mode,
        provider: current.provider,
        baseUrl: current.baseUrl.trim(),
        apiKey: current.apiKey.trim(),
        model: current.model.trim(),
        includeImages: current.includeImages,
      };
      const res = await testVlmConnection({
        provider: normalized.provider,
        baseUrl: normalized.baseUrl,
        apiKey: normalized.apiKey,
        model: normalized.model,
      });
      if (res.ok) {
        await analysisSaveQueueRef.current;
        await saveAnalysisModelConfig(normalized);
        if (!mountedRef.current) return;
        analysisConfigRef.current = normalized;
        setAnalysisConfig(normalized);
        setAnalysisDirty(false);
        void haptics.notifySuccess();
        setAnalysisNotice({
          type: 'success',
          text: `${res.message}（已自动保存）`,
        });
      } else {
        if (!mountedRef.current) return;
        void haptics.notifyWarning();
        setAnalysisNotice({
          type: 'error',
          text: `${res.message}（未覆盖原有已保存配置）`,
        });
      }
    } catch (err) {
      if (!mountedRef.current) return;
      void haptics.notifyWarning();
      setAnalysisNotice({
        type: 'error',
        text: err instanceof Error ? err.message : '测试连通性失败，请重试',
      });
    } finally {
      if (mountedRef.current) {
        setAnalysisTesting(false);
      }
    }
  };

  // ---------------- 云端同步交互 ----------------
  const handleChangeSyncProvider = (next: SyncConfig['activeProvider']) => {
    if (!configLoaded || syncing) return;
    setActiveProvider(next);
    updateSyncRuntime((prev) => ({ ...prev, notice: null }));
  };

  const handleSaveSync = async () => {
    if (!configLoaded || syncing) return;
    setSyncSaving(true);
    updateSyncRuntime((prev) => ({ ...prev, notice: null }));
    try {
      const cfg = buildCurrentSyncConfig();
      await saveSyncConfig(cfg);
      void haptics.notifySuccess();
      updateSyncRuntime((prev) => ({
        ...prev,
        notice: { type: 'success', text: '云端同步配置已保存。' },
      }));
    } catch (err) {
      void haptics.notifyWarning();
      updateSyncRuntime((prev) => ({
        ...prev,
        notice: {
          type: 'error',
          text: err instanceof Error ? err.message : '保存同步配置失败',
        },
      }));
    } finally {
      if (mountedRef.current) {
        setSyncSaving(false);
      }
    }
  };

  const handleTestSync = async () => {
    if (!configLoaded || syncing) return;
    void haptics.impactLight();
    setSyncTesting(true);
    updateSyncRuntime((prev) => ({ ...prev, notice: null }));
    try {
      const cfg = buildCurrentSyncConfig();
      const provider = createSyncProvider(cfg);
      if (!provider) {
        updateSyncRuntime((prev) => ({
          ...prev,
          notice: {
            type: 'info',
            text: '当前为「仅本地」模式，无需连接云端。',
          },
        }));
        return;
      }

      const result = await provider.testConnection();
      if (result.ok) {
        await saveSyncConfig(cfg);
        void haptics.notifySuccess();
        updateSyncRuntime((prev) => ({
          ...prev,
          notice: {
            type: 'success',
            text: `${result.message}（已自动保存）`,
          },
        }));
      } else {
        void haptics.notifyWarning();
        updateSyncRuntime((prev) => ({
          ...prev,
          notice: {
            type: 'error',
            text: result.message,
          },
        }));
      }
    } catch (err) {
      void haptics.notifyWarning();
      updateSyncRuntime((prev) => ({
        ...prev,
        notice: {
          type: 'error',
          text: err instanceof Error ? err.message : '连接测试出现异常',
        },
      }));
    } finally {
      if (mountedRef.current) {
        setSyncTesting(false);
      }
    }
  };

  const handleSyncNow = async () => {
    if (!configLoaded || syncRuntime.syncing) return;
    void haptics.impactMedium();
    updateSyncRuntime((prev) => ({
      ...prev,
      syncing: true,
      notice: null,
      logs: [],
    }));

    const cfg = buildCurrentSyncConfig();
    try {
      await saveSyncConfig(cfg);

      const result = await runSyncWithConfig(cfg, (entry) => {
        updateSyncRuntime((prev) => ({
          ...prev,
          logs: [...prev.logs, entry],
        }));
      });

      void haptics.notifySuccess();
      updateSyncRuntime((prev) => ({
        ...prev,
        lastSyncAt: result.syncedAt,
        notice: {
          type: 'success',
          text: `同步完成：拉取 ${result.addedFromRemote + result.updatedFromRemote} 题，推送 ${result.pushedToRemote} 题，下载 ${result.downloadedBlobs} 图，上传 ${result.uploadedBlobs} 图。`,
        },
      }));
    } catch (err) {
      void haptics.notifyWarning();
      const message = err instanceof Error ? err.message : '同步失败';
      updateSyncRuntime((prev) => ({
        ...prev,
        logs: [
          ...prev.logs,
          { time: Date.now(), level: 'error', message: `同步中止：${message}` },
        ],
        notice: { type: 'error', text: message },
      }));
    } finally {
      updateSyncRuntime((prev) => ({
        ...prev,
        syncing: false,
      }));
    }
  };

  // ---------------- 数据与备份交互（P1-4 同步互斥 + 并发锁 + 卸载守卫） ----------------
  const handleCleanOrphanBlobs = async () => {
    if (!configLoaded || syncRuntime.syncing || backupOpLockRef.current) return;
    backupOpLockRef.current = true;
    void haptics.impactLight();
    setCleaningBlobs(true);
    setBackupNotice({ type: 'info', text: '正在扫描并清理冗余图片缓存…' });
    try {
      const res = await gcOrphanBlobs();
      await refreshStorageStats();
      if (!mountedRef.current) return;
      void haptics.notifySuccess();
      if (res.deletedCount > 0) {
        setBackupNotice({
          type: 'success',
          text: `已清理 ${res.deletedCount} 份冗余图片缓存，释放约 ${formatBytes(res.freedBytes)}。`,
        });
      } else {
        setBackupNotice({
          type: 'info',
          text: '暂无可清理的冗余图片缓存。',
        });
      }
    } catch (err) {
      if (!mountedRef.current) return;
      void haptics.notifyWarning();
      setBackupNotice({
        type: 'error',
        text: err instanceof Error ? err.message : '清理冗余图片缓存失败',
      });
    } finally {
      backupOpLockRef.current = false;
      if (mountedRef.current) {
        setCleaningBlobs(false);
      }
    }
  };

  const handleExportZip = async () => {
    if (!configLoaded || syncRuntime.syncing || backupOpLockRef.current) return;
    backupOpLockRef.current = true;
    void haptics.impactMedium();
    setExporting(true);
    setBackupNotice({ type: 'info', text: '正在打包本地错题与图片…' });
    try {
      const res = await exportBackupZip((msg) => {
        if (mountedRef.current) {
          setBackupNotice({ type: 'info', text: msg });
        }
      });
      if (!mountedRef.current) return;
      void haptics.notifySuccess();
      setBackupNotice({
        type: 'success',
        text: `已生成 ${res.fileName}（${formatBytes(res.sizeBytes)}，${res.activeQuestions} 题 / ${res.blobCount} 图），${getExportSavedHint()}`,
      });
    } catch (err) {
      if (!mountedRef.current) return;
      void haptics.notifyWarning();
      setBackupNotice({
        type: 'error',
        text: err instanceof Error ? err.message : '导出备份包失败',
      });
    } finally {
      backupOpLockRef.current = false;
      if (mountedRef.current) {
        setExporting(false);
      }
    }
  };

  const handleSelectImportFile = () => {
    if (!configLoaded || syncRuntime.syncing || backupOpLockRef.current) return;
    void haptics.impactLight();
    fileInputRef.current?.click();
  };

  const handleImportZipChange = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (!configLoaded || syncRuntime.syncing || backupOpLockRef.current) return;

    backupOpLockRef.current = true;
    setImporting(true);
    setBackupNotice({ type: 'info', text: `正在解析 ${file.name}…` });
    try {
      const res = await importBackupZip(file, (msg) => {
        if (mountedRef.current) {
          setBackupNotice({ type: 'info', text: msg });
        }
      });
      await refreshStorageStats();
      if (!mountedRef.current) return;
      void haptics.notifySuccess();
      setBackupNotice({
        type: 'success',
        text: `恢复完成：新增 ${res.addedQuestions} 题，更新 ${res.updatedQuestions} 题，跳过 ${res.skippedQuestions} 题，导入 ${res.importedBlobs} 图。`,
      });
    } catch (err) {
      if (!mountedRef.current) return;
      void haptics.notifyWarning();
      setBackupNotice({
        type: 'error',
        text: err instanceof Error ? err.message : '导入恢复失败',
      });
    } finally {
      backupOpLockRef.current = false;
      if (mountedRef.current) {
        setImporting(false);
      }
    }
  };

  // ---------------- 一级索引右侧精简摘要 ----------------
  const appearanceSummary =
    themeMode === 'system' ? '跟随系统' : themeMode === 'dark' ? '深色' : '浅色';

  const aiSummary = !configLoaded
    ? '读取中…'
    : persistedVlmConfig.apiKey.trim()
      ? persistedVlmConfig.model.trim() || '已配置'
      : '未配置';

  const syncSummary = syncing
    ? '同步中…'
    : activeProvider === 'webdav'
      ? '坚果云'
      : activeProvider === 'supabase'
        ? 'Supabase'
        : '仅本地';

  const backupSummary = storageStats
    ? `${storageStats.activeCount} 题 · ${formatBytes(storageStats.totalBlobBytes)}`
    : statsLoading
      ? '统计中…'
      : '—';

  const advancedSummary =
    advancedConfig.capturePipelineMode === 'two_stage' ? '两段极速' : '单次整页';

  return (
    <div className="space-y-5 px-4 pb-6 pt-2">
      {configLoadError && (
        <div className="space-y-2">
          <NoticeBanner notice={{ type: 'error', text: configLoadError }} />
          <button
            type="button"
            onClick={() => setReloadNonce((n) => n + 1)}
            className="lg-pill-btn min-h-[38px] w-full px-3 text-[13px] font-medium"
          >
            <RefreshCw className="h-3.5 w-3.5 text-[var(--lg-accent)]" />
            <span>重新加载配置</span>
          </button>
        </div>
      )}

      {/* 分组 1：外观 */}
      <section>
        <div className="lg-inset-group divide-y lg-inset-divider">
          <SettingsIndexRow
            title="外观"
            value={appearanceSummary}
            onClick={() => handleOpenSubpage('appearance')}
          />
        </div>
      </section>

      {/* 分组 2：AI 模型 & 云端同步 */}
      <section>
        <div className="lg-inset-group divide-y lg-inset-divider">
          <SettingsIndexRow
            title="AI 模型"
            value={aiSummary}
            onClick={() => handleOpenSubpage('ai_models')}
          />
          <SettingsIndexRow
            title="云端同步"
            value={syncSummary}
            onClick={() => handleOpenSubpage('sync')}
          />
        </div>
      </section>

      {/* 分组 3：数据与备份 & 高级与诊断 */}
      <section>
        <div className="lg-inset-group divide-y lg-inset-divider">
          <SettingsIndexRow
            title="数据与备份"
            value={backupSummary}
            onClick={() => handleOpenSubpage('data_backup')}
          />
          <SettingsIndexRow
            title="高级与诊断"
            value={advancedSummary}
            onClick={() => handleOpenSubpage('advanced')}
          />
        </div>
      </section>

      {/* ==================== 5 个原生风格二级子页 ==================== */}
      {activeSubpage === 'appearance' && (
        <AppearanceSubpage
          themeMode={themeMode}
          onChangeThemeMode={setThemeMode}
          glassStyle={glassStyle}
          onChangeGlassStyle={setGlassStyle}
          reduceTransparency={reduceTransparency}
          onBack={handleCloseSubpage}
        />
      )}

      {activeSubpage === 'ai_models' && (
        <AiModelsSubpage
          configLoaded={configLoaded}
          vlmConfig={vlmConfig}
          persistedVlmConfig={persistedVlmConfig}
          onChangeVlmConfig={setVlmConfig}
          onChangeVlmProvider={handleVlmProviderChange}
          onSaveVlm={() => void handleSaveVlm()}
          onTestVlm={() => void handleTestVlm()}
          vlmSaving={vlmSaving}
          vlmTesting={vlmTesting}
          vlmNotice={vlmNotice}
          analysisConfig={analysisConfig}
          analysisDirty={analysisDirty}
          onChangeAnalysisConfig={handleChangeAnalysisConfig}
          onChangeAnalysisMode={handleAnalysisModeChange}
          onChangeAnalysisProvider={handleAnalysisProviderChange}
          onToggleAnalysisIncludeImages={handleToggleAnalysisIncludeImages}
          onSaveAnalysis={() => void handleSaveAnalysis()}
          onTestAnalysis={() => void handleTestAnalysis()}
          analysisSaving={analysisSaving}
          analysisTesting={analysisTesting}
          analysisNotice={analysisNotice}
          onBack={handleCloseSubpage}
        />
      )}

      {activeSubpage === 'sync' && (
        <SyncSubpage
          configLoaded={configLoaded}
          activeProvider={activeProvider}
          onChangeProvider={handleChangeSyncProvider}
          webdavForm={webdavForm}
          onChangeWebdavForm={setWebdavForm}
          supabaseForm={supabaseForm}
          onChangeSupabaseForm={setSupabaseForm}
          syncSaving={syncSaving}
          syncTesting={syncTesting}
          syncing={syncing}
          syncNotice={syncNotice}
          syncLogs={syncLogs}
          lastSyncAt={lastSyncAt}
          onSaveSync={() => void handleSaveSync()}
          onTestSync={() => void handleTestSync()}
          onSyncNow={() => void handleSyncNow()}
          onClearSyncLogs={() => {
            void haptics.impactLight();
            updateSyncRuntime((prev) => ({ ...prev, logs: [] }));
          }}
          onBack={handleCloseSubpage}
        />
      )}

      {activeSubpage === 'data_backup' && (
        <DataBackupSubpage
          configLoaded={configLoaded}
          storageStats={storageStats}
          statsLoading={statsLoading}
          syncing={syncing}
          exporting={exporting}
          importing={importing}
          cleaningBlobs={cleaningBlobs}
          backupNotice={backupNotice}
          fileInputRef={fileInputRef}
          onRefreshStats={() => void refreshStorageStats()}
          onExportZip={() => void handleExportZip()}
          onSelectImportFile={handleSelectImportFile}
          onImportZipChange={(e) => void handleImportZipChange(e)}
          onCleanOrphanBlobs={() => void handleCleanOrphanBlobs()}
          onBack={handleCloseSubpage}
        />
      )}

      {activeSubpage === 'advanced' && (
        <AdvancedDiagSubpage
          configLoaded={configLoaded}
          advancedConfig={advancedConfig}
          detectedDialectLabel={detectedDialect.label}
          onUpdateAdvancedConfig={updateAdvancedConfig}
          logEntries={logEntries}
          exportingLogs={exportingLogs}
          advancedNotice={advancedNotice}
          onExportLogs={() => void handleExportDiagnosticLogs()}
          onCopyLogs={() => void handleCopyDiagnosticLogs()}
          onClearLogs={handleClearDiagnosticLogs}
          onBack={handleCloseSubpage}
        />
      )}
    </div>
  );
}
