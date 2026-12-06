import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
} from 'react';
import { getRuntimePlatform } from '../../utils/harmonyBridge';
import {
  Archive,
  ChevronRight,
  Cloud,
  Palette,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Wrench,
  type LucideIcon,
} from 'lucide-react';
import { isNativeIOSPlatform } from 'native-ios-kit';
import {
  DEFAULT_ACTIVE_MODEL_BINDINGS,
  DEFAULT_ADVANCED_CAPTURE_CONFIG,
  gcOrphanBlobs,
  getAdvancedCaptureConfig,
  getModelRegistry,
  getStorageStats,
  getSyncConfig,
  resolveRegistryToLegacyConfigs,
  saveAdvancedCaptureConfig,
  saveModelRegistryAndSyncLegacy,
  saveSyncConfig,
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
import { selfSigningService } from '../../services/update/selfSigningService';
import type {
  ActiveModelBindings,
  AdvancedCaptureConfig,
  AnalysisModelConfig,
  ModelProviderProfile,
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
  DEFAULT_OPENAI_BASE_URL,
  DEFAULT_OPENAI_MODEL,
  DEFAULT_SUPABASE_FORM,
  DEFAULT_WEBDAV_FORM,
  formatBytes,
  NoticeBanner,
  type SettingsSubpageId,
  type StatusNotice,
} from './subpages/shared';
import { SigningUpdateSubpage } from './subpages/SigningUpdateSubpage';
import {
  SyncSubpage,
  type SupabaseFormState,
  type WebdavFormState,
} from './subpages/SyncSubpage';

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

function getExportSavedHint(): string {
  const platform = getRuntimePlatform();
  if (platform === 'ios') {
    return '可存入「文件」或 iCloud 云盘长期留档。';
  }
  if (platform === 'android' || platform === 'harmonyos') {
    return '可通过系统分享或文件管理器妥善保存。';
  }
  return '已触发本地文件下载，请妥善留档。';
}

interface SettingsIndexRowProps {
  title: string;
  value: string;
  icon: LucideIcon;
  /** 左侧图标方块底色（取自 --lg-icon-* 令牌，保证白色图形 >= 4.5:1） */
  iconColor: string;
  onClick: () => void;
}

/**
 * 原生 iOS 设置一级索引行：29pt 彩色圆角图标 + 标题 + 右侧短摘要 + 「›」。
 * 并行分支（安装签名与更新）合流时可直接复用本组件挂载新行。
 */
function SettingsIndexRow({
  title,
  value,
  icon: Icon,
  iconColor,
  onClick,
}: SettingsIndexRowProps) {
  return (
    <button
      type="button"
      onClick={onClick}
      data-has-icon="true"
      className="lg-list-row min-h-[50px] py-2.5"
    >
      <span
        aria-hidden="true"
        className="lg-row-icon"
        style={{ background: iconColor }}
      >
        <Icon className="h-[17px] w-[17px]" strokeWidth={2.1} />
      </span>
      <span className="lg-row-title truncate">{title}</span>
      <span className="lg-row-value">{value}</span>
      <ChevronRight
        aria-hidden="true"
        className="lg-row-chevron -mr-1 h-[18px] w-[18px]"
        strokeWidth={2.2}
      />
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

  // ---------------- 1. 多供应商 AI 模型注册表（自动同步写回 vlm_config / analysis_model_config） ----------------
  const [modelProviders, setModelProviders] = useState<ModelProviderProfile[]>([]);
  const [modelBindings, setModelBindings] = useState<ActiveModelBindings>(
    DEFAULT_ACTIVE_MODEL_BINDINGS,
  );
  const [persistedVlmConfig, setPersistedVlmConfig] =
    useState<VlmConfig>(DEFAULT_VLM_STATE);
  const [analysisConfig, setAnalysisConfig] = useState<AnalysisModelConfig>(
    DEFAULT_ANALYSIS_STATE,
  );
  const modelRegistrySaveQueueRef = useRef<Promise<void>>(Promise.resolve());
  const saveSeqRef = useRef(0);
  const lastPersistedRegistryRef = useRef<{
    providers: ModelProviderProfile[];
    bindings: ActiveModelBindings;
  }>({
    providers: [],
    bindings: DEFAULT_ACTIVE_MODEL_BINDINGS,
  });
  const [modelSaving, setModelSaving] = useState(false);
  const [modelNotice, setModelNotice] = useState<StatusNotice | null>(null);

  // ---------------- 2. 云端同步配置 ----------------
  const [activeProvider, setActiveProvider] =
    useState<SyncConfig['activeProvider']>('none');
  const [persistedSyncProvider, setPersistedSyncProvider] =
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
        const [loadedRegistry, loadedSync, loadedAdvanced] = await Promise.all([
          getModelRegistry(),
          getSyncConfig(),
          getAdvancedCaptureConfig(),
        ]);
        if (!active) return;

        const { vlmConfig: resolvedVlm, analysisConfig: resolvedAnalysis } =
          resolveRegistryToLegacyConfigs(
            loadedRegistry.providers,
            loadedRegistry.bindings,
          );
        lastPersistedRegistryRef.current = {
          providers: loadedRegistry.providers,
          bindings: loadedRegistry.bindings,
        };
        setModelProviders(loadedRegistry.providers);
        setModelBindings(loadedRegistry.bindings);
        setPersistedVlmConfig(resolvedVlm);
        setAnalysisConfig(resolvedAnalysis);
        setAdvancedConfig(loadedAdvanced);
        advancedConfigRef.current = loadedAdvanced;
        setActiveProvider(loadedSync.activeProvider);
        setPersistedSyncProvider(loadedSync.activeProvider);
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

  // ---------------- 多供应商模型注册表序列化持久化（带递增序号锁与失败回滚） ----------------
  const handleUpdateModelRegistry = useCallback(
    (
      nextProviders: ModelProviderProfile[],
      nextBindings: ActiveModelBindings,
      successText?: string,
    ) => {
      if (!configLoaded) return;
      const seq = ++saveSeqRef.current;

      setModelProviders(nextProviders);
      setModelBindings(nextBindings);
      const previewLegacy = resolveRegistryToLegacyConfigs(
        nextProviders,
        nextBindings,
      );
      setPersistedVlmConfig(previewLegacy.vlmConfig);
      setAnalysisConfig(previewLegacy.analysisConfig);
      setModelNotice(null);
      setModelSaving(true);

      modelRegistrySaveQueueRef.current = modelRegistrySaveQueueRef.current
        .then(async () => {
          const saved = await saveModelRegistryAndSyncLegacy(
            nextProviders,
            nextBindings,
          );
          lastPersistedRegistryRef.current = {
            providers: saved.providers,
            bindings: saved.bindings,
          };
          try {
            await refreshCaptureVlmConfig();
          } catch (refreshErr) {
            console.warn(
              '[SettingsPage] refreshCaptureVlmConfig failed after DB save:',
              refreshErr,
            );
          }
          if (!mountedRef.current || seq !== saveSeqRef.current) return;
          setModelProviders(saved.providers);
          setModelBindings(saved.bindings);
          setPersistedVlmConfig(saved.vlmConfig);
          setAnalysisConfig(saved.analysisConfig);
          if (successText) {
            setModelNotice({ type: 'success', text: successText });
          }
        })
        .catch((err) => {
          if (!mountedRef.current || seq !== saveSeqRef.current) return;
          // 写库失败时从最近一次已落盘快照回滚 UI 状态，防止假象生效
          const rollback = lastPersistedRegistryRef.current;
          const rolledBackLegacy = resolveRegistryToLegacyConfigs(
            rollback.providers,
            rollback.bindings,
          );
          setModelProviders(rollback.providers);
          setModelBindings(rollback.bindings);
          setPersistedVlmConfig(rolledBackLegacy.vlmConfig);
          setAnalysisConfig(rolledBackLegacy.analysisConfig);
          void haptics.notifyWarning();
          setModelNotice({
            type: 'error',
            text:
              err instanceof Error
                ? `保存模型配置失败：${err.message}`
                : '保存模型配置失败，请重试',
          });
        })
        .finally(() => {
          if (mountedRef.current && seq === saveSeqRef.current) {
            setModelSaving(false);
          }
        });
    },
    [configLoaded],
  );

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
      if (mountedRef.current) {
        setPersistedSyncProvider(cfg.activeProvider);
      }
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
        if (mountedRef.current) {
          setPersistedSyncProvider(cfg.activeProvider);
        }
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
      if (mountedRef.current) {
        setPersistedSyncProvider(cfg.activeProvider);
      }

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

  // ---------------- 5. 安装签名与更新摘要 ----------------
  const isNativeIOS = isNativeIOSPlatform();
  const [signingSummary, setSigningSummary] = useState<string>(() =>
    isNativeIOS ? '读取中…' : '版本检测',
  );

  useEffect(() => {
    if (!isNativeIOS) {
      setSigningSummary('版本检测');
      return;
    }
    if (activeSubpage === 'signing_update') return;

    let active = true;
    void selfSigningService
      .getStatus()
      .then((status) => {
        if (!active) return;
        if (status.hasPreparedPackage) {
          setSigningSummary('就绪可安装');
          return;
        }
        if (status.isProvisioned && status.expiresAtUnix) {
          const remaining = Math.max(
            0,
            status.expiresAtUnix - Math.floor(Date.now() / 1000),
          );
          if (remaining <= 0) {
            setSigningSummary('已过期');
          } else if (remaining < 86400) {
            const hours = Math.max(1, Math.ceil(remaining / 3600));
            setSigningSummary(`剩 ${hours} 小时`);
          } else {
            const days = Math.ceil(remaining / 86400);
            setSigningSummary(`已签名 · 剩 ${days} 天`);
          }
          return;
        }
        setSigningSummary(status.isProvisioned ? '已签名' : '未签名');
      })
      .catch(() => {
        if (active) {
          setSigningSummary('查看状态');
        }
      });

    return () => {
      active = false;
    };
  }, [isNativeIOS, activeSubpage]);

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
    : persistedSyncProvider === 'webdav'
      ? '坚果云'
      : persistedSyncProvider === 'supabase'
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
    <div className="space-y-6 px-4 pb-8 pt-1.5">
      {configLoadError && (
        <div className="space-y-2.5">
          <NoticeBanner notice={{ type: 'error', text: configLoadError }} />
          <button
            type="button"
            onClick={() => setReloadNonce((n) => n + 1)}
            className="lg-pill-btn min-h-[40px] w-full px-3 text-[14px] font-medium text-[var(--lg-accent)]"
          >
            <RefreshCw className="h-4 w-4" />
            <span>重新加载配置</span>
          </button>
        </div>
      )}

      {/* 分组 1：外观 */}
      <section aria-label="外观">
        <div className="lg-inset-group">
          <SettingsIndexRow
            title="外观"
            value={appearanceSummary}
            icon={Palette}
            iconColor="var(--lg-icon-blue)"
            onClick={() => handleOpenSubpage('appearance')}
          />
        </div>
      </section>

      {/* 分组 2：AI 模型 & 云端同步 */}
      <section aria-label="模型与同步">
        <div className="lg-inset-group">
          <SettingsIndexRow
            title="AI 模型"
            value={aiSummary}
            icon={Sparkles}
            iconColor="var(--lg-icon-purple)"
            onClick={() => handleOpenSubpage('ai_models')}
          />
          <SettingsIndexRow
            title="云端同步"
            value={syncSummary}
            icon={Cloud}
            iconColor="var(--lg-icon-teal)"
            onClick={() => handleOpenSubpage('sync')}
          />
        </div>
      </section>

      {/* 分组 3：数据与备份 & 高级与诊断 & 安装签名与更新 */}
      <section aria-label="数据与系统">
        <div className="lg-inset-group">
          <SettingsIndexRow
            title="数据与备份"
            value={backupSummary}
            icon={Archive}
            iconColor="var(--lg-icon-green)"
            onClick={() => handleOpenSubpage('data_backup')}
          />
          <SettingsIndexRow
            title="高级与诊断"
            value={advancedSummary}
            icon={Wrench}
            iconColor="var(--lg-icon-gray)"
            onClick={() => handleOpenSubpage('advanced')}
          />
          <SettingsIndexRow
            title="安装签名与更新"
            value={signingSummary}
            icon={ShieldCheck}
            iconColor="var(--lg-icon-indigo)"
            onClick={() => handleOpenSubpage('signing_update')}
          />
        </div>
      </section>

      {/* ==================== 6 个原生风格二级子页 ==================== */}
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
          providers={modelProviders}
          bindings={modelBindings}
          saving={modelSaving}
          notice={modelNotice}
          onUpdateRegistry={handleUpdateModelRegistry}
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

      {activeSubpage === 'signing_update' && (
        <SigningUpdateSubpage onBack={handleCloseSubpage} />
      )}
    </div>
  );
}
