import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react';
import {
  AlertCircle,
  BrainCircuit,
  CheckCircle2,
  Cloud,
  Copy,
  Database,
  Download,
  Droplets,
  Eye,
  EyeOff,
  FileText,
  HardDrive,
  Laptop,
  Layers,
  Loader2,
  Moon,
  Palette,
  PlugZap,
  RefreshCw,
  Save,
  SlidersHorizontal,
  Sparkles,
  Sun,
  Trash2,
  Upload,
} from 'lucide-react';
import { LiquidSegmented } from '../../components/LiquidSegmented';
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
import type {
  AdvancedCaptureConfig,
  AnalysisModelConfig,
  CapturePipelineMode,
  SyncConfig,
  ThinkingPreference,
  VlmConfig,
  VlmImageQuality,
} from '../../types/schema';
import { detectThinkingDialect } from '../../services/ai/thinkingDialect';
import {
  createSyncProvider,
  exportBackupZip,
  importBackupZip,
  runSyncWithConfig,
  type SyncLogEntry,
} from '../../services/sync';
import {
  appLogger,
  copyDiagnosticLogs,
  shareOrDownloadDiagnosticLogs,
  type AppLogEntry,
} from '../../utils/appLogger';
import { haptics } from '../../utils/haptics';
import {
  useGlassPreferences,
  useThemeMode,
  type GlassStyle,
  type ThemeMode,
} from '../../utils/theme';
import { refreshCaptureVlmConfig } from '../capture/captureStore';
import { testVlmConnection } from './vlmTester';

interface StatusNotice {
  type: 'success' | 'error' | 'info';
  text: string;
}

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

const DEFAULT_OPENAI_BASE_URL = 'https://api.openai.com/v1';
const DEFAULT_OPENAI_MODEL = 'gpt-4o';
const DEFAULT_GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com';
const DEFAULT_GEMINI_MODEL = 'gemini-2.5-flash';

const DEFAULT_WEBDAV_FORM = {
  url: 'https://dav.jianguoyun.com/dav/',
  username: '',
  password: '',
  remoteDir: '/MistakeBook',
};

const DEFAULT_SUPABASE_FORM = {
  url: '',
  anonKey: '',
  bucket: 'mistake-book',
};

/**
 * 格式化字节体积为易读的 B / KB / MB / GB
 */
function formatBytes(bytes: number): string {
  if (bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let value = bytes;
  let unitIdx = 0;
  while (value >= 1024 && unitIdx < units.length - 1) {
    value /= 1024;
    unitIdx += 1;
  }
  return `${value >= 10 || unitIdx === 0 ? value.toFixed(0) : value.toFixed(2)} ${units[unitIdx]}`;
}

/**
 * 格式化时间戳为本地可读字符串
 */
function formatDateTime(ts?: number): string {
  if (!ts) return '尚未同步';
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/**
 * 格式化日志条目的时分秒
 */
function formatLogTime(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/**
 * 状态提示条组件（适配浅色/深色语义变量）
 */
function NoticeBanner({ notice }: { notice: StatusNotice | null }) {
  if (!notice) return null;

  const styles =
    notice.type === 'success'
      ? 'border-[var(--lg-green)]/30 bg-[var(--lg-green-soft)] text-[var(--lg-green)]'
      : notice.type === 'error'
        ? 'border-[var(--lg-red)]/30 bg-[var(--lg-red-soft)] text-[var(--lg-red)]'
        : 'border-[var(--lg-accent-border)] bg-[var(--lg-accent-soft)] text-[var(--lg-accent)]';

  const Icon =
    notice.type === 'success'
      ? CheckCircle2
      : notice.type === 'error'
        ? AlertCircle
        : Cloud;

  return (
    <div
      role="status"
      className={`flex items-start gap-2 rounded-2xl border px-3.5 py-2.5 text-[12px] leading-relaxed ${styles}`}
    >
      <Icon className="mt-0.5 h-4 w-4 shrink-0" />
      <span className="break-all font-medium">{notice.text}</span>
    </div>
  );
}

export function SettingsPage() {
  // ---------------- 0. 外观模式（浅色 / 深色 / 跟随系统）与液态玻璃质感 ----------------
  const { mode: themeMode, setMode: setThemeMode } = useThemeMode();
  const { glassStyle, setGlassStyle, reduceTransparency } = useGlassPreferences();

  // ---------------- 1. AI 视觉模型配置状态 ----------------
  const [vlmConfig, setVlmConfig] = useState<VlmConfig>({
    provider: 'openai',
    baseUrl: DEFAULT_OPENAI_BASE_URL,
    apiKey: '',
    model: DEFAULT_OPENAI_MODEL,
  });
  const [showVlmKey, setShowVlmKey] = useState(false);
  const [vlmSaving, setVlmSaving] = useState(false);
  const [vlmTesting, setVlmTesting] = useState(false);
  const [vlmNotice, setVlmNotice] = useState<StatusNotice | null>(null);

  // ---------------- 1.5 AI 错题详解模型配置状态 ----------------
  const [analysisConfig, setAnalysisConfig] = useState<AnalysisModelConfig>({
    mode: 'reuse_vlm',
    provider: 'openai',
    baseUrl: '',
    apiKey: '',
    model: '',
    includeImages: true,
  });
  const [showAnalysisKey, setShowAnalysisKey] = useState(false);
  const [analysisSaving, setAnalysisSaving] = useState(false);
  const [analysisTesting, setAnalysisTesting] = useState(false);
  const [analysisNotice, setAnalysisNotice] = useState<StatusNotice | null>(null);

  // ---------------- 2. 云端同步配置状态 ----------------
  const [activeProvider, setActiveProvider] =
    useState<SyncConfig['activeProvider']>('none');
  const [webdavForm, setWebdavForm] = useState(DEFAULT_WEBDAV_FORM);
  const [supabaseForm, setSupabaseForm] = useState(DEFAULT_SUPABASE_FORM);
  const [showWebdavPass, setShowWebdavPass] = useState(false);
  const [showSupabaseKey, setShowSupabaseKey] = useState(false);
  const [syncSaving, setSyncSaving] = useState(false);
  const [syncTesting, setSyncTesting] = useState(false);

  // 订阅模块级同步运行态，确保切换 Tab 回来后进度/日志/结果不丢失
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

  // ---------------- 3. 离线 / iCloud 备份与存储统计状态 ----------------
  const [storageStats, setStorageStats] = useState<StorageStats | null>(null);
  const [statsLoading, setStatsLoading] = useState(false);
  const [cleaningBlobs, setCleaningBlobs] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [importing, setImporting] = useState(false);
  const [backupNotice, setBackupNotice] = useState<StatusNotice | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // ---------------- 4. 高级设置（思考控制、两段流水线、送图清晰度与诊断日志） ----------------
  const [advancedConfig, setAdvancedConfig] = useState<AdvancedCaptureConfig>({
    ...DEFAULT_ADVANCED_CAPTURE_CONFIG,
  });
  const [logEntries, setLogEntries] = useState<AppLogEntry[]>(() => appLogger.getLogs());
  const [exportingLogs, setExportingLogs] = useState(false);
  const [advancedNotice, setAdvancedNotice] = useState<StatusNotice | null>(null);

  useEffect(() => {
    const syncLogsState = () => setLogEntries(appLogger.getLogs());
    const unsubscribe = appLogger.subscribe(syncLogsState);
    syncLogsState();
    return unsubscribe;
  }, []);

  const detectedDialect = useMemo(
    () => detectThinkingDialect(vlmConfig.provider, vlmConfig.baseUrl, vlmConfig.model),
    [vlmConfig.provider, vlmConfig.baseUrl, vlmConfig.model],
  );

  const updateAdvancedConfig = useCallback(
    (patch: Partial<AdvancedCaptureConfig>) => {
      setAdvancedConfig((prev) => {
        const next = { ...prev, ...patch };
        void saveAdvancedCaptureConfig(next)
          .then(() => refreshCaptureVlmConfig())
          .catch(() => undefined);
        return next;
      });
    },
    [],
  );

  const buildDiagnosticEnv = useCallback(
    () => ({
      vlmConfig: {
        provider: vlmConfig.provider,
        baseUrl: vlmConfig.baseUrl,
        model: vlmConfig.model,
      },
      advancedConfig,
      dialectLabel: `${detectedDialect.label} (${detectedDialect.dialectId})`,
    }),
    [vlmConfig.provider, vlmConfig.baseUrl, vlmConfig.model, advancedConfig, detectedDialect],
  );

  const handleExportDiagnosticLogs = async () => {
    if (exportingLogs) return;
    void haptics.impactLight();
    setExportingLogs(true);
    setAdvancedNotice(null);
    try {
      const res = await shareOrDownloadDiagnosticLogs(buildDiagnosticEnv());
      void haptics.notifySuccess();
      setAdvancedNotice({
        type: 'success',
        text: `已导出脱敏诊断日志 ${res.fileName}（共 ${res.entryCount} 条，已自动隐藏全部密钥与令牌）`,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/cancel/i.test(msg)) {
        setAdvancedNotice({ type: 'info', text: '已取消分享诊断日志' });
      } else {
        void haptics.notifyWarning();
        setAdvancedNotice({
          type: 'error',
          text: `导出诊断日志失败：${msg || '请稍后重试或点击「复制日志」'}`,
        });
      }
    } finally {
      setExportingLogs(false);
    }
  };

  const handleCopyDiagnosticLogs = async () => {
    void haptics.impactLight();
    const ok = await copyDiagnosticLogs(buildDiagnosticEnv());
    if (ok) {
      void haptics.notifySuccess();
      setAdvancedNotice({
        type: 'success',
        text: `已复制脱敏诊断日志（共 ${logEntries.length} 条）到剪贴板`,
      });
    } else {
      void haptics.notifyWarning();
      setAdvancedNotice({
        type: 'error',
        text: '复制失败，请使用「导出诊断日志」或展开下方列表手动查看',
      });
    }
  };

  const handleClearDiagnosticLogs = () => {
    void haptics.impactLight();
    appLogger.clearLogs();
    setAdvancedNotice({ type: 'info', text: '已清空本地诊断日志缓存' });
  };

  // 按需游标统计本地题目数量与图片占用体积（彻底避免监听 db.blobs 全表导致的 O(N²) 卡死）
  const refreshStorageStats = useCallback(async () => {
    setStatsLoading(true);
    try {
      const next = await getStorageStats();
      setStorageStats(next);
    } catch {
      // 统计失败不阻断页面交互
    } finally {
      setStatsLoading(false);
    }
  }, []);

  // 从 IndexedDB 初始化已保存的配置并按需加载存储统计
  useEffect(() => {
    let active = true;
    (async () => {
      const [loadedVlm, loadedAnalysis, loadedSync, loadedAdvanced] = await Promise.all([
        getVlmConfig(),
        getAnalysisModelConfig(),
        getSyncConfig(),
        getAdvancedCaptureConfig(),
      ]);
      if (!active) return;

      setVlmConfig(loadedVlm);
      setAnalysisConfig(loadedAnalysis);
      setAdvancedConfig(loadedAdvanced);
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
        (!syncRuntime.lastSyncAt || loadedSync.lastSyncAt > syncRuntime.lastSyncAt)
      ) {
        updateSyncRuntime((prev) => ({
          ...prev,
          lastSyncAt: loadedSync.lastSyncAt,
        }));
      }
    })();

    void refreshStorageStats();

    return () => {
      active = false;
    };
  }, [refreshStorageStats]);

  // 同步结束后（包含切 Tab 期间在后台完成的情况）自动刷新一次存储统计
  const prevSyncingRef = useRef(syncing);
  useEffect(() => {
    if (prevSyncingRef.current && !syncing) {
      void refreshStorageStats();
    }
    prevSyncingRef.current = syncing;
  }, [syncing, refreshStorageStats]);

  // 构造当前表单对应的完整 SyncConfig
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

  // 切换 VLM Provider 时，仅在当前值为默认模板或空值时自动切换推荐地址与模型
  const handleVlmProviderChange = (nextProvider: VlmConfig['provider']) => {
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

  // 保存 VLM 配置
  const handleSaveVlm = async () => {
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
      setVlmConfig(normalized);
      void haptics.notifySuccess();
      setVlmNotice({ type: 'success', text: 'AI 视觉模型配置已保存到本地。' });
    } catch (err) {
      void haptics.notifyWarning();
      setVlmNotice({
        type: 'error',
        text: err instanceof Error ? err.message : '保存配置失败',
      });
    } finally {
      setVlmSaving(false);
    }
  };

  // 测试 VLM 连通性（同时自动持久化最新输入，补齐异常捕获）
  const handleTestVlm = async () => {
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
      await saveVlmConfig(normalized);
      setVlmConfig(normalized);

      const res = await testVlmConnection(normalized);
      if (res.ok) {
        void haptics.notifySuccess();
      } else {
        void haptics.notifyWarning();
      }
      setVlmNotice({
        type: res.ok ? 'success' : 'error',
        text: res.message,
      });
    } catch (err) {
      void haptics.notifyWarning();
      setVlmNotice({
        type: 'error',
        text: err instanceof Error ? err.message : '测试模型连通性失败，请重试',
      });
    } finally {
      setVlmTesting(false);
    }
  };

  // 切换 AI 详解模型模式（复用识图模型 / 专用大语言模型）
  const handleAnalysisModeChange = async (nextMode: AnalysisModelConfig['mode']) => {
    setAnalysisNotice(null);
    const nextConfig: AnalysisModelConfig = {
      ...analysisConfig,
      mode: nextMode,
      baseUrl:
        nextMode === 'custom' && !analysisConfig.baseUrl.trim()
          ? analysisConfig.provider === 'gemini'
            ? DEFAULT_GEMINI_BASE_URL
            : DEFAULT_OPENAI_BASE_URL
          : analysisConfig.baseUrl,
    };
    setAnalysisConfig(nextConfig);

    // 切回「复用识图模型」时直接持久化，避免用户漏点保存
    if (nextMode === 'reuse_vlm') {
      try {
        await saveAnalysisModelConfig({
          ...nextConfig,
          baseUrl: nextConfig.baseUrl.trim(),
          apiKey: nextConfig.apiKey.trim(),
          model: nextConfig.model.trim(),
        });
        setAnalysisNotice({
          type: 'success',
          text: '已切换为复用 AI 视觉模型生成错题详解。',
        });
      } catch (err) {
        setAnalysisNotice({
          type: 'error',
          text: err instanceof Error ? err.message : '保存详解模型模式失败',
        });
      }
    }
  };

  // 切换详解模型附带图片开关
  const handleToggleAnalysisIncludeImages = async (nextVal: boolean) => {
    void haptics.selection();
    const nextConfig: AnalysisModelConfig = {
      ...analysisConfig,
      includeImages: nextVal,
    };
    setAnalysisConfig(nextConfig);
    if (nextConfig.mode === 'reuse_vlm') {
      try {
        await saveAnalysisModelConfig({
          ...nextConfig,
          baseUrl: nextConfig.baseUrl.trim(),
          apiKey: nextConfig.apiKey.trim(),
          model: nextConfig.model.trim(),
        });
        setAnalysisNotice({
          type: 'info',
          text: nextVal
            ? '已开启：生成详解时将附带题目图片或插图。'
            : '已关闭：生成详解时仅发送题干文字，节省 Token。',
        });
      } catch (err) {
        setAnalysisNotice({
          type: 'error',
          text: err instanceof Error ? err.message : '保存配置失败',
        });
      }
    }
  };

  // 切换专用详解模型供应商
  const handleAnalysisProviderChange = (nextProvider: AnalysisModelConfig['provider']) => {
    setAnalysisNotice(null);
    setAnalysisConfig((prev) => {
      if (prev.provider === nextProvider) return prev;
      const isDefaultOrEmptyBase =
        !prev.baseUrl.trim() ||
        prev.baseUrl === DEFAULT_OPENAI_BASE_URL ||
        prev.baseUrl === DEFAULT_GEMINI_BASE_URL;

      return {
        ...prev,
        provider: nextProvider,
        baseUrl: isDefaultOrEmptyBase
          ? nextProvider === 'gemini'
            ? DEFAULT_GEMINI_BASE_URL
            : DEFAULT_OPENAI_BASE_URL
          : prev.baseUrl,
      };
    });
  };

  // 保存专用 AI 详解模型配置
  const handleSaveAnalysis = async () => {
    setAnalysisSaving(true);
    setAnalysisNotice(null);
    try {
      const normalized: AnalysisModelConfig = {
        mode: analysisConfig.mode,
        provider: analysisConfig.provider,
        baseUrl: analysisConfig.baseUrl.trim(),
        apiKey: analysisConfig.apiKey.trim(),
        model: analysisConfig.model.trim(),
        includeImages: analysisConfig.includeImages,
      };
      await saveAnalysisModelConfig(normalized);
      setAnalysisConfig(normalized);
      void haptics.notifySuccess();
      setAnalysisNotice({ type: 'success', text: 'AI 错题详解模型配置已保存到本地。' });
    } catch (err) {
      void haptics.notifyWarning();
      setAnalysisNotice({
        type: 'error',
        text: err instanceof Error ? err.message : '保存详解模型配置失败',
      });
    } finally {
      setAnalysisSaving(false);
    }
  };

  // 测试专用 AI 详解模型连通性（复用 vlmTester）
  const handleTestAnalysis = async () => {
    void haptics.impactLight();
    setAnalysisTesting(true);
    setAnalysisNotice(null);
    try {
      const normalized: AnalysisModelConfig = {
        mode: analysisConfig.mode,
        provider: analysisConfig.provider,
        baseUrl: analysisConfig.baseUrl.trim(),
        apiKey: analysisConfig.apiKey.trim(),
        model: analysisConfig.model.trim(),
        includeImages: analysisConfig.includeImages,
      };
      await saveAnalysisModelConfig(normalized);
      setAnalysisConfig(normalized);

      const res = await testVlmConnection({
        provider: normalized.provider,
        baseUrl: normalized.baseUrl,
        apiKey: normalized.apiKey,
        model: normalized.model,
      });
      if (res.ok) {
        void haptics.notifySuccess();
      } else {
        void haptics.notifyWarning();
      }
      setAnalysisNotice({
        type: res.ok ? 'success' : 'error',
        text: res.message,
      });
    } catch (err) {
      void haptics.notifyWarning();
      setAnalysisNotice({
        type: 'error',
        text: err instanceof Error ? err.message : '测试详解模型连通性失败，请重试',
      });
    } finally {
      setAnalysisTesting(false);
    }
  };

  // 保存同步配置
  const handleSaveSync = async () => {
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
      setSyncSaving(false);
    }
  };

  // 测试云端同步连接
  const handleTestSync = async () => {
    void haptics.impactLight();
    setSyncTesting(true);
    updateSyncRuntime((prev) => ({ ...prev, notice: null }));
    try {
      const cfg = buildCurrentSyncConfig();
      await saveSyncConfig(cfg);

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
        void haptics.notifySuccess();
      } else {
        void haptics.notifyWarning();
      }
      updateSyncRuntime((prev) => ({
        ...prev,
        notice: {
          type: result.ok ? 'success' : 'error',
          text: result.message,
        },
      }));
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
      setSyncTesting(false);
    }
  };

  // 立即执行增量双向同步（运行态写入模块变量，切换 Tab 不丢进度）
  const handleSyncNow = async () => {
    if (syncRuntime.syncing) return;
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

  // 清理不再被有效题目引用的冗余图片缓存
  const handleCleanOrphanBlobs = async () => {
    if (cleaningBlobs || syncing || importing || exporting) return;
    void haptics.impactLight();
    setCleaningBlobs(true);
    setBackupNotice({ type: 'info', text: '正在扫描并清理冗余图片缓存...' });
    try {
      const res = await gcOrphanBlobs();
      await refreshStorageStats();
      void haptics.notifySuccess();
      if (res.deletedCount > 0) {
        setBackupNotice({
          type: 'success',
          text: `已清理 ${res.deletedCount} 份冗余图片缓存，释放约 ${formatBytes(res.freedBytes)} 空间。`,
        });
      } else {
        setBackupNotice({
          type: 'info',
          text: '当前本地图片均被有效错题引用，暂无可清理的冗余缓存。',
        });
      }
    } catch (err) {
      void haptics.notifyWarning();
      setBackupNotice({
        type: 'error',
        text: err instanceof Error ? err.message : '清理冗余图片缓存失败',
      });
    } finally {
      setCleaningBlobs(false);
    }
  };

  // 导出 ZIP 备份包
  const handleExportZip = async () => {
    void haptics.impactMedium();
    setExporting(true);
    setBackupNotice({ type: 'info', text: '正在打包本地错题与图片，请稍候...' });
    try {
      const res = await exportBackupZip((msg) => {
        setBackupNotice({ type: 'info', text: msg });
      });
      void haptics.notifySuccess();
      setBackupNotice({
        type: 'success',
        text: `已生成备份包 ${res.fileName}（${formatBytes(res.sizeBytes)}，含 ${res.activeQuestions} 道有效题目与 ${res.blobCount} 张图片），可在 iPhone「文件」或 iCloud 云盘中长期保存。`,
      });
    } catch (err) {
      void haptics.notifyWarning();
      setBackupNotice({
        type: 'error',
        text: err instanceof Error ? err.message : '导出备份包失败',
      });
    } finally {
      setExporting(false);
    }
  };

  // 触发文件选择器导入 ZIP
  const handleSelectImportFile = () => {
    void haptics.impactLight();
    fileInputRef.current?.click();
  };

  const handleImportZipChange = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    // 重置 input 值以允许重复选择同一文件
    e.target.value = '';
    if (!file) return;

    setImporting(true);
    setBackupNotice({ type: 'info', text: `正在解析 ${file.name}...` });
    try {
      const res = await importBackupZip(file, (msg) => {
        setBackupNotice({ type: 'info', text: msg });
      });
      await refreshStorageStats();
      void haptics.notifySuccess();
      setBackupNotice({
        type: 'success',
        text: `恢复成功：新增 ${res.addedQuestions} 题，更新 ${res.updatedQuestions} 题，跳过较旧/相同 ${res.skippedQuestions} 题，补充导入 ${res.importedBlobs} 张图片。`,
      });
    } catch (err) {
      void haptics.notifyWarning();
      setBackupNotice({
        type: 'error',
        text: err instanceof Error ? err.message : '导入恢复失败',
      });
    } finally {
      setImporting(false);
    }
  };

  return (
    <div className="space-y-6 px-4 pb-6 pt-2">
      {/* ==================== 分组 0：外观模式（iOS 27 Inset Grouped） ==================== */}
      <section className="space-y-2">
        <div className="flex items-center gap-1.5 px-2">
          <Palette className="h-3.5 w-3.5 text-[var(--lg-accent)]" />
          <h2 className="lg-section-label">外观与显示</h2>
        </div>

        <div className="lg-inset-group divide-y lg-inset-divider">
          <div className="p-3.5">
            <div className="mb-2.5 flex items-center justify-between">
              <span className="text-[14px] font-medium text-[var(--lg-text)]">
                主题模式
              </span>
              <span className="text-[12px] text-[var(--lg-text-secondary)]">
                {themeMode === 'system'
                  ? '跟随系统自动切换'
                  : themeMode === 'dark'
                    ? '深邃暗灰 OLED'
                    : '通透浅色纸感'}
              </span>
            </div>

            <LiquidSegmented<ThemeMode>
              ariaLabel="外观模式"
              size="sm"
              value={themeMode}
              onChange={setThemeMode}
              options={[
                {
                  value: 'system',
                  label: '跟随系统',
                  icon: <Laptop className="h-3.5 w-3.5" />,
                },
                {
                  value: 'light',
                  label: '浅色',
                  icon: <Sun className="h-3.5 w-3.5" />,
                },
                {
                  value: 'dark',
                  label: '深色',
                  icon: <Moon className="h-3.5 w-3.5" />,
                },
              ]}
            />
          </div>

          <div className="p-3.5">
            <div className="mb-2.5 flex items-center justify-between gap-2">
              <span className="text-[14px] font-medium text-[var(--lg-text)]">
                液态玻璃质感
              </span>
              <span className="text-[12px] text-[var(--lg-text-secondary)]">
                {reduceTransparency
                  ? '已跟随系统降低透明度'
                  : glassStyle === 'clear'
                    ? '极致通透 · 高清折射'
                    : '标准 · 柔和磨砂'}
              </span>
            </div>

            <LiquidSegmented<GlassStyle>
              ariaLabel="液态玻璃质感"
              size="sm"
              value={glassStyle}
              onChange={setGlassStyle}
              options={[
                {
                  value: 'clear',
                  label: '极致通透',
                  icon: <Droplets className="h-3.5 w-3.5" />,
                },
                {
                  value: 'regular',
                  label: '标准',
                  icon: <Layers className="h-3.5 w-3.5" />,
                },
              ]}
            />

            {reduceTransparency && (
              <p className="mt-2 rounded-xl bg-[var(--lg-surface-secondary)] px-3 py-1.5 text-[11px] leading-relaxed text-[var(--lg-text-secondary)]">
                检测到系统已开启「降低透明度」，悬浮控制层已自动切换为高对比度不透明卡片以保障可读性。
              </p>
            )}
          </div>
        </div>
      </section>

      {/* ==================== 分组 1：AI 视觉模型配置（BYOK） ==================== */}
      <section className="space-y-2">
        <div className="flex items-center justify-between px-2">
          <div className="flex items-center gap-1.5">
            <Sparkles className="h-3.5 w-3.5 text-[var(--lg-accent)]" />
            <h2 className="lg-section-label">AI 视觉模型（BYOK）</h2>
          </div>
          <span className="text-[11px] text-[var(--lg-text-tertiary)]">
            密钥仅存本机
          </span>
        </div>

        <div className="lg-inset-group space-y-3.5 p-4">
          {/* Provider 分段滑块切换 */}
          <LiquidSegmented<VlmConfig['provider']>
            ariaLabel="AI 视觉模型供应商"
            size="sm"
            value={vlmConfig.provider}
            onChange={handleVlmProviderChange}
            options={[
              { value: 'openai', label: 'OpenAI Compatible' },
              { value: 'gemini', label: 'Gemini Native' },
            ]}
          />

          <div className="space-y-3">
            <div>
              <label
                htmlFor="vlm-base-url"
                className="mb-1 block text-[12px] font-medium text-[var(--lg-text-secondary)]"
              >
                Base URL
              </label>
              <input
                id="vlm-base-url"
                type="url"
                inputMode="url"
                autoComplete="off"
                spellCheck={false}
                value={vlmConfig.baseUrl}
                onChange={(e) =>
                  setVlmConfig((prev) => ({ ...prev, baseUrl: e.target.value }))
                }
                placeholder={
                  vlmConfig.provider === 'gemini'
                    ? DEFAULT_GEMINI_BASE_URL
                    : DEFAULT_OPENAI_BASE_URL
                }
                className="lg-input px-3 py-2.5 text-[14px]"
              />
            </div>

            <div>
              <label
                htmlFor="vlm-api-key"
                className="mb-1 block text-[12px] font-medium text-[var(--lg-text-secondary)]"
              >
                API Key
              </label>
              <div className="relative">
                <input
                  id="vlm-api-key"
                  type={showVlmKey ? 'text' : 'password'}
                  autoComplete="off"
                  spellCheck={false}
                  value={vlmConfig.apiKey}
                  onChange={(e) =>
                    setVlmConfig((prev) => ({ ...prev, apiKey: e.target.value }))
                  }
                  placeholder={
                    vlmConfig.provider === 'gemini' ? 'AIzaSy...' : 'sk-...'
                  }
                  className="lg-input py-2.5 pl-3 pr-10 text-[14px]"
                />
                <button
                  type="button"
                  aria-label={showVlmKey ? '隐藏 API Key' : '显示 API Key'}
                  onClick={() => {
                    void haptics.selection();
                    setShowVlmKey((v) => !v);
                  }}
                  className="absolute right-2 top-1/2 -translate-y-1/2 rounded-full p-1.5 text-[var(--lg-text-tertiary)] active:bg-[var(--lg-surface-tertiary)]"
                >
                  {showVlmKey ? (
                    <EyeOff className="h-4 w-4" />
                  ) : (
                    <Eye className="h-4 w-4" />
                  )}
                </button>
              </div>
            </div>

            <div>
              <label
                htmlFor="vlm-model"
                className="mb-1 block text-[12px] font-medium text-[var(--lg-text-secondary)]"
              >
                Model Name
              </label>
              <input
                id="vlm-model"
                type="text"
                autoComplete="off"
                spellCheck={false}
                value={vlmConfig.model}
                onChange={(e) =>
                  setVlmConfig((prev) => ({ ...prev, model: e.target.value }))
                }
                placeholder={
                  vlmConfig.provider === 'gemini'
                    ? DEFAULT_GEMINI_MODEL
                    : DEFAULT_OPENAI_MODEL
                }
                className="lg-input px-3 py-2.5 text-[14px]"
              />
            </div>

            <div className="grid grid-cols-2 gap-2.5 pt-1">
              <button
                type="button"
                disabled={vlmSaving || vlmTesting}
                onClick={handleSaveVlm}
                className="lg-primary-pill min-h-[42px] px-3 text-[14px] font-semibold"
              >
                {vlmSaving ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Save className="h-4 w-4" />
                )}
                <span>保存配置</span>
              </button>
              <button
                type="button"
                disabled={vlmSaving || vlmTesting}
                onClick={handleTestVlm}
                className="lg-pill-btn min-h-[42px] px-3 text-[14px] font-medium"
              >
                {vlmTesting ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <PlugZap className="h-4 w-4 text-[var(--lg-accent)]" />
                )}
                <span>测试连通</span>
              </button>
            </div>

            <NoticeBanner notice={vlmNotice} />
          </div>
        </div>
      </section>

      {/* ==================== 分组 1.5：AI 错题详解模型（打印解析） ==================== */}
      <section className="space-y-2">
        <div className="flex items-center justify-between px-2">
          <div className="flex items-center gap-1.5">
            <BrainCircuit className="h-3.5 w-3.5 text-[var(--lg-accent)]" />
            <h2 className="lg-section-label">AI 错题详解模型（打印解析）</h2>
          </div>
          <span className="text-[11px] text-[var(--lg-text-tertiary)]">
            推理 / 文本 / 多模态
          </span>
        </div>

        <div className="lg-inset-group space-y-3.5 p-4">
          {/* 复用识图模型 vs 专用大语言模型 */}
          <LiquidSegmented<AnalysisModelConfig['mode']>
            ariaLabel="AI 错题详解模型来源"
            size="sm"
            value={analysisConfig.mode}
            onChange={(next) => void handleAnalysisModeChange(next)}
            options={[
              { value: 'reuse_vlm', label: '复用识图模型' },
              { value: 'custom', label: '专用大语言模型' },
            ]}
          />

          {analysisConfig.mode === 'reuse_vlm' ? (
            <div className="space-y-3">
              {/* 展示当前复用的识图模型信息 */}
              <div className="rounded-[20px] border border-[var(--lg-card-border)] bg-[var(--lg-surface-secondary)] px-3.5 py-3 text-[12px] leading-relaxed">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[var(--lg-text-secondary)]">当前复用模型</span>
                  <span className="truncate font-mono text-[12px] font-semibold text-[var(--lg-text)]">
                    {vlmConfig.model.trim() || '尚未设置模型名称'}
                  </span>
                </div>
                <div className="mt-1.5 flex items-center justify-between gap-2 text-[11px] text-[var(--lg-text-tertiary)]">
                  <span>
                    协议：{vlmConfig.provider === 'gemini' ? 'Gemini Native' : 'OpenAI Compatible'}
                  </span>
                  <span
                    className={
                      vlmConfig.apiKey.trim()
                        ? 'font-medium text-[var(--lg-green)]'
                        : 'font-medium text-[var(--lg-orange)]'
                    }
                  >
                    {vlmConfig.apiKey.trim() ? 'API Key 已配置' : '请先在上方填写 API Key'}
                  </span>
                </div>
              </div>

              {/* 附带题目图片开关 */}
              <div className="flex items-center justify-between gap-3 rounded-[20px] border border-[var(--lg-card-border)] bg-[var(--lg-surface-secondary)] px-3.5 py-3">
                <div className="min-w-0">
                  <div className="text-[13px] font-medium text-[var(--lg-text)]">
                    生成详解时附带题目图片
                  </div>
                  <p className="mt-0.5 text-[11px] leading-relaxed text-[var(--lg-text-tertiary)]">
                    开启后将附带原题裁剪图或插图以辅助理解几何/图表题（自动保存）
                  </p>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={analysisConfig.includeImages}
                  aria-label="生成详解时附带题目图片"
                  onClick={() =>
                    void handleToggleAnalysisIncludeImages(!analysisConfig.includeImages)
                  }
                  className={`relative inline-flex h-7 w-12 shrink-0 items-center rounded-full transition-colors duration-200 ${
                    analysisConfig.includeImages
                      ? 'bg-[var(--lg-accent)]'
                      : 'bg-[var(--lg-surface-tertiary)]'
                  }`}
                >
                  <span
                    className={`inline-block h-5 w-5 transform rounded-full bg-white shadow transition-transform duration-200 ${
                      analysisConfig.includeImages ? 'translate-x-6' : 'translate-x-1'
                    }`}
                  />
                </button>
              </div>
            </div>
          ) : (
            <div className="space-y-3">
              {/* 专用模型供应商切换 */}
              <LiquidSegmented<AnalysisModelConfig['provider']>
                ariaLabel="AI 详解模型供应商"
                size="sm"
                value={analysisConfig.provider}
                onChange={handleAnalysisProviderChange}
                options={[
                  { value: 'openai', label: 'OpenAI Compatible' },
                  { value: 'gemini', label: 'Gemini Native' },
                ]}
              />

              <div>
                <label
                  htmlFor="analysis-base-url"
                  className="mb-1 block text-[12px] font-medium text-[var(--lg-text-secondary)]"
                >
                  Base URL
                </label>
                <input
                  id="analysis-base-url"
                  type="url"
                  inputMode="url"
                  autoComplete="off"
                  spellCheck={false}
                  value={analysisConfig.baseUrl}
                  onChange={(e) =>
                    setAnalysisConfig((prev) => ({ ...prev, baseUrl: e.target.value }))
                  }
                  placeholder={
                    analysisConfig.provider === 'gemini'
                      ? DEFAULT_GEMINI_BASE_URL
                      : 'https://api.deepseek.com/v1 或 OpenAI 兼容地址'
                  }
                  className="lg-input px-3 py-2.5 text-[14px]"
                />
              </div>

              <div>
                <label
                  htmlFor="analysis-api-key"
                  className="mb-1 block text-[12px] font-medium text-[var(--lg-text-secondary)]"
                >
                  API Key
                </label>
                <div className="relative">
                  <input
                    id="analysis-api-key"
                    type={showAnalysisKey ? 'text' : 'password'}
                    autoComplete="off"
                    spellCheck={false}
                    value={analysisConfig.apiKey}
                    onChange={(e) =>
                      setAnalysisConfig((prev) => ({ ...prev, apiKey: e.target.value }))
                    }
                    placeholder={
                      analysisConfig.provider === 'gemini' ? 'AIzaSy...' : 'sk-...'
                    }
                    className="lg-input py-2.5 pl-3 pr-10 text-[14px]"
                  />
                  <button
                    type="button"
                    aria-label={showAnalysisKey ? '隐藏详解模型 API Key' : '显示详解模型 API Key'}
                    onClick={() => {
                      void haptics.selection();
                      setShowAnalysisKey((v) => !v);
                    }}
                    className="absolute right-2 top-1/2 -translate-y-1/2 rounded-full p-1.5 text-[var(--lg-text-tertiary)] active:bg-[var(--lg-surface-tertiary)]"
                  >
                    {showAnalysisKey ? (
                      <EyeOff className="h-4 w-4" />
                    ) : (
                      <Eye className="h-4 w-4" />
                    )}
                  </button>
                </div>
              </div>

              <div>
                <label
                  htmlFor="analysis-model"
                  className="mb-1 block text-[12px] font-medium text-[var(--lg-text-secondary)]"
                >
                  Model Name
                </label>
                <input
                  id="analysis-model"
                  type="text"
                  autoComplete="off"
                  spellCheck={false}
                  value={analysisConfig.model}
                  onChange={(e) =>
                    setAnalysisConfig((prev) => ({ ...prev, model: e.target.value }))
                  }
                  placeholder="如 deepseek-reasoner、qwen3-max、gemini-2.5-pro"
                  className="lg-input px-3 py-2.5 text-[14px]"
                />
                <p className="mt-1 text-[11px] leading-relaxed text-[var(--lg-text-tertiary)]">
                  推荐填写理科推理或旗舰模型，如 deepseek-reasoner、qwen3-max、gemini-2.5-pro 等。
                </p>
              </div>

              {/* 附带图片开关（仅多模态模型开启） */}
              <div className="flex items-center justify-between gap-3 rounded-[20px] border border-[var(--lg-card-border)] bg-[var(--lg-surface-secondary)] px-3.5 py-3">
                <div className="min-w-0">
                  <div className="text-[13px] font-medium text-[var(--lg-text)]">
                    附带图片（仅多模态模型开启）
                  </div>
                  <p className="mt-0.5 text-[11px] leading-relaxed text-[var(--lg-text-tertiary)]">
                    纯文本大模型（如 DeepSeek-R1）请保持关闭；多模态模型可开启以解析插图与仅裁剪题
                  </p>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={analysisConfig.includeImages}
                  aria-label="附带图片（仅多模态模型开启）"
                  onClick={() =>
                    void handleToggleAnalysisIncludeImages(!analysisConfig.includeImages)
                  }
                  className={`relative inline-flex h-7 w-12 shrink-0 items-center rounded-full transition-colors duration-200 ${
                    analysisConfig.includeImages
                      ? 'bg-[var(--lg-accent)]'
                      : 'bg-[var(--lg-surface-tertiary)]'
                  }`}
                >
                  <span
                    className={`inline-block h-5 w-5 transform rounded-full bg-white shadow transition-transform duration-200 ${
                      analysisConfig.includeImages ? 'translate-x-6' : 'translate-x-1'
                    }`}
                  />
                </button>
              </div>

              <div className="grid grid-cols-2 gap-2.5 pt-1">
                <button
                  type="button"
                  disabled={analysisSaving || analysisTesting}
                  onClick={handleSaveAnalysis}
                  className="lg-primary-pill min-h-[42px] px-3 text-[14px] font-semibold"
                >
                  {analysisSaving ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <Save className="h-4 w-4" />
                  )}
                  <span>保存配置</span>
                </button>
                <button
                  type="button"
                  disabled={analysisSaving || analysisTesting}
                  onClick={handleTestAnalysis}
                  className="lg-pill-btn min-h-[42px] px-3 text-[14px] font-medium"
                >
                  {analysisTesting ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <PlugZap className="h-4 w-4 text-[var(--lg-accent)]" />
                  )}
                  <span>测试连通</span>
                </button>
              </div>
            </div>
          )}

          <NoticeBanner notice={analysisNotice} />
        </div>
      </section>

      {/* ==================== 分组 2：云端同步配置 ==================== */}
      <section className="space-y-2">
        <div className="flex items-center justify-between px-2">
          <div className="flex items-center gap-1.5">
            <Cloud className="h-3.5 w-3.5 text-[var(--lg-accent)]" />
            <h2 className="lg-section-label">云端同步引擎</h2>
          </div>
          <span className="text-[11px] text-[var(--lg-text-tertiary)]">
            WebDAV / Supabase
          </span>
        </div>

        <div className="lg-inset-group space-y-3.5 p-4">
          {/* 同步引擎三选一滑块分段器 */}
          <LiquidSegmented<SyncConfig['activeProvider']>
            ariaLabel="云端同步引擎"
            size="sm"
            value={activeProvider}
            onChange={(next) => {
              setActiveProvider(next);
              updateSyncRuntime((prev) => ({ ...prev, notice: null }));
            }}
            options={[
              { value: 'none', label: '仅本地' },
              { value: 'webdav', label: '坚果云' },
              { value: 'supabase', label: 'Supabase' },
            ]}
          />

          <div className="space-y-3">
            {activeProvider === 'none' && (
              <div className="rounded-[20px] border border-[var(--lg-card-border)] bg-[var(--lg-surface-secondary)] px-3.5 py-3 text-[12px] leading-relaxed text-[var(--lg-text-secondary)]">
                当前处于「仅本地」模式，所有错题与图片仅存储在当前设备的本地数据库中。您可随时切换到云端同步，或通过下方 ZIP 备份包存入 iCloud。
              </div>
            )}

            {activeProvider === 'webdav' && (
              <div className="space-y-3">
                <div>
                  <div className="mb-1 flex items-center justify-between">
                    <label
                      htmlFor="webdav-url"
                      className="text-[12px] font-medium text-[var(--lg-text-secondary)]"
                    >
                      WebDAV 服务器地址
                    </label>
                    <button
                      type="button"
                      onClick={() => {
                        void haptics.selection();
                        setWebdavForm((prev) => ({
                          ...prev,
                          url: DEFAULT_WEBDAV_FORM.url,
                        }));
                      }}
                      className="text-[11px] font-semibold text-[var(--lg-accent)] active:opacity-70"
                    >
                      填入坚果云默认地址
                    </button>
                  </div>
                  <input
                    id="webdav-url"
                    type="url"
                    inputMode="url"
                    autoComplete="off"
                    spellCheck={false}
                    value={webdavForm.url}
                    onChange={(e) =>
                      setWebdavForm((prev) => ({ ...prev, url: e.target.value }))
                    }
                    placeholder="https://dav.jianguoyun.com/dav/"
                    className="lg-input px-3 py-2.5 text-[14px]"
                  />
                </div>

                <div>
                  <label
                    htmlFor="webdav-username"
                    className="mb-1 block text-[12px] font-medium text-[var(--lg-text-secondary)]"
                  >
                    账号（邮箱）
                  </label>
                  <input
                    id="webdav-username"
                    type="text"
                    autoComplete="off"
                    spellCheck={false}
                    value={webdavForm.username}
                    onChange={(e) =>
                      setWebdavForm((prev) => ({
                        ...prev,
                        username: e.target.value,
                      }))
                    }
                    placeholder="example@email.com"
                    className="lg-input px-3 py-2.5 text-[14px]"
                  />
                </div>

                <div>
                  <label
                    htmlFor="webdav-password"
                    className="mb-1 block text-[12px] font-medium text-[var(--lg-text-secondary)]"
                  >
                    应用密码
                  </label>
                  <div className="relative">
                    <input
                      id="webdav-password"
                      type={showWebdavPass ? 'text' : 'password'}
                      autoComplete="off"
                      spellCheck={false}
                      value={webdavForm.password}
                      onChange={(e) =>
                        setWebdavForm((prev) => ({
                          ...prev,
                          password: e.target.value,
                        }))
                      }
                      placeholder="坚果云第三方应用专用密码"
                      className="lg-input py-2.5 pl-3 pr-10 text-[14px]"
                    />
                    <button
                      type="button"
                      aria-label={showWebdavPass ? '隐藏应用密码' : '显示应用密码'}
                      onClick={() => {
                        void haptics.selection();
                        setShowWebdavPass((v) => !v);
                      }}
                      className="absolute right-2 top-1/2 -translate-y-1/2 rounded-full p-1.5 text-[var(--lg-text-tertiary)] active:bg-[var(--lg-surface-tertiary)]"
                    >
                      {showWebdavPass ? (
                        <EyeOff className="h-4 w-4" />
                      ) : (
                        <Eye className="h-4 w-4" />
                      )}
                    </button>
                  </div>
                  <p className="mt-1.5 text-[11px] leading-relaxed text-[var(--lg-text-tertiary)]">
                    坚果云请在「账户信息 → 安全选项 → 第三方应用管理」中生成专用密码；iOS App 内将自动走原生请求绕过跨域。
                  </p>
                </div>

                <div>
                  <label
                    htmlFor="webdav-dir"
                    className="mb-1 block text-[12px] font-medium text-[var(--lg-text-secondary)]"
                  >
                    远端同步目录
                  </label>
                  <input
                    id="webdav-dir"
                    type="text"
                    autoComplete="off"
                    spellCheck={false}
                    value={webdavForm.remoteDir}
                    onChange={(e) =>
                      setWebdavForm((prev) => ({
                        ...prev,
                        remoteDir: e.target.value,
                      }))
                    }
                    placeholder="/MistakeBook"
                    className="lg-input px-3 py-2.5 text-[14px]"
                  />
                </div>
              </div>
            )}

            {activeProvider === 'supabase' && (
              <div className="space-y-3">
                <div className="rounded-[20px] border border-[var(--lg-accent-border)] bg-[var(--lg-accent-soft)] px-3.5 py-2.5 text-[12px] leading-relaxed text-[var(--lg-accent)]">
                  同时兼容海外 <strong>Supabase</strong> 与国内{' '}
                  <strong>MemFire Cloud</strong>。无需建表，仅需在控制台创建一个 Storage Bucket 并配置读写权限即可存取清单与图片。
                </div>

                <div>
                  <label
                    htmlFor="supabase-url"
                    className="mb-1 block text-[12px] font-medium text-[var(--lg-text-secondary)]"
                  >
                    Project URL
                  </label>
                  <input
                    id="supabase-url"
                    type="url"
                    inputMode="url"
                    autoComplete="off"
                    spellCheck={false}
                    value={supabaseForm.url}
                    onChange={(e) =>
                      setSupabaseForm((prev) => ({
                        ...prev,
                        url: e.target.value,
                      }))
                    }
                    placeholder="https://your-project.supabase.co 或 MemFire 地址"
                    className="lg-input px-3 py-2.5 text-[14px]"
                  />
                </div>

                <div>
                  <label
                    htmlFor="supabase-anon-key"
                    className="mb-1 block text-[12px] font-medium text-[var(--lg-text-secondary)]"
                  >
                    Anon Key
                  </label>
                  <div className="relative">
                    <input
                      id="supabase-anon-key"
                      type={showSupabaseKey ? 'text' : 'password'}
                      autoComplete="off"
                      spellCheck={false}
                      value={supabaseForm.anonKey}
                      onChange={(e) =>
                        setSupabaseForm((prev) => ({
                          ...prev,
                          anonKey: e.target.value,
                        }))
                      }
                      placeholder="eyJhbGciOi..."
                      className="lg-input py-2.5 pl-3 pr-10 text-[14px]"
                    />
                    <button
                      type="button"
                      aria-label={
                        showSupabaseKey ? '隐藏 Anon Key' : '显示 Anon Key'
                      }
                      onClick={() => {
                        void haptics.selection();
                        setShowSupabaseKey((v) => !v);
                      }}
                      className="absolute right-2 top-1/2 -translate-y-1/2 rounded-full p-1.5 text-[var(--lg-text-tertiary)] active:bg-[var(--lg-surface-tertiary)]"
                    >
                      {showSupabaseKey ? (
                        <EyeOff className="h-4 w-4" />
                      ) : (
                        <Eye className="h-4 w-4" />
                      )}
                    </button>
                  </div>
                </div>

                <div>
                  <label
                    htmlFor="supabase-bucket"
                    className="mb-1 block text-[12px] font-medium text-[var(--lg-text-secondary)]"
                  >
                    Storage Bucket 名称
                  </label>
                  <input
                    id="supabase-bucket"
                    type="text"
                    autoComplete="off"
                    spellCheck={false}
                    value={supabaseForm.bucket}
                    onChange={(e) =>
                      setSupabaseForm((prev) => ({
                        ...prev,
                        bucket: e.target.value,
                      }))
                    }
                    placeholder="mistake-book"
                    className="lg-input px-3 py-2.5 text-[14px]"
                  />
                </div>
              </div>
            )}

            {/* 同步操作按钮区 */}
            {activeProvider === 'none' ? (
              <button
                type="button"
                disabled={syncSaving}
                onClick={handleSaveSync}
                className="lg-pill-btn min-h-[42px] w-full px-4 text-[14px] font-semibold"
              >
                {syncSaving ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Save className="h-4 w-4 text-[var(--lg-accent)]" />
                )}
                <span>保存为仅本地模式</span>
              </button>
            ) : (
              <div className="space-y-2.5 pt-1">
                <div className="grid grid-cols-2 gap-2.5">
                  <button
                    type="button"
                    disabled={syncSaving || syncTesting || syncing}
                    onClick={handleTestSync}
                    className="lg-pill-btn min-h-[42px] px-3 text-[14px] font-medium"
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
                    disabled={syncSaving || syncTesting || syncing}
                    onClick={handleSyncNow}
                    className="lg-primary-pill min-h-[42px] px-3 text-[14px] font-semibold"
                  >
                    {syncing ? (
                      <Loader2 className="h-4 w-4 animate-spin" />
                    ) : (
                      <RefreshCw className="h-4 w-4" />
                    )}
                    <span>{syncing ? '同步中...' : '立即同步'}</span>
                  </button>
                </div>
                <button
                  type="button"
                  disabled={syncSaving || syncTesting || syncing}
                  onClick={handleSaveSync}
                  className="flex min-h-[36px] w-full items-center justify-center gap-1.5 rounded-full bg-[var(--lg-surface-secondary)] px-3 text-[12px] font-medium text-[var(--lg-text-secondary)] transition active:opacity-75 disabled:opacity-50"
                >
                  {syncSaving ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Save className="h-3.5 w-3.5" />
                  )}
                  <span>仅保存配置</span>
                </button>
              </div>
            )}

            {/* 上次同步时间 */}
            <div className="flex items-center justify-between rounded-[16px] bg-[var(--lg-surface-secondary)] px-3.5 py-2.5 text-[12px] text-[var(--lg-text-secondary)]">
              <span>上次同步时间</span>
              <span className="font-mono text-[11px] font-semibold text-[var(--lg-text)]">
                {formatDateTime(lastSyncAt)}
              </span>
            </div>

            <NoticeBanner notice={syncNotice} />

            {/* 同步进度日志面板 */}
            {syncLogs.length > 0 && (
              <div className="rounded-[20px] border border-white/10 bg-[#0D111A] p-3.5 text-slate-100">
                <div className="mb-2 flex items-center justify-between">
                  <span className="text-[11px] font-semibold text-slate-300">
                    同步进度日志（{syncLogs.length}）
                  </span>
                  {!syncing && (
                    <button
                      type="button"
                      onClick={() => {
                        void haptics.impactLight();
                        updateSyncRuntime((prev) => ({ ...prev, logs: [] }));
                      }}
                      className="flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] text-slate-400 active:bg-white/10"
                    >
                      <Trash2 className="h-3 w-3" />
                      <span>清空</span>
                    </button>
                  )}
                </div>
                <div className="no-scrollbar max-h-44 space-y-1 overflow-y-auto font-mono text-[11px] leading-relaxed">
                  {syncLogs.map((entry, idx) => {
                    const colorClass =
                      entry.level === 'success'
                        ? 'text-emerald-400'
                        : entry.level === 'warn'
                          ? 'text-amber-300'
                          : entry.level === 'error'
                            ? 'text-rose-400'
                            : 'text-slate-200';
                    return (
                      <div
                        key={`${entry.time}-${idx}`}
                        className={`break-all ${colorClass}`}
                      >
                        <span className="mr-1.5 text-slate-500">
                          [{formatLogTime(entry.time)}]
                        </span>
                        <span>{entry.message}</span>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        </div>
      </section>

      {/* ==================== 分组 3：离线 / iCloud 备份 ==================== */}
      <section className="space-y-2">
        <div className="flex items-center justify-between px-2">
          <div className="flex items-center gap-1.5">
            <HardDrive className="h-3.5 w-3.5 text-[var(--lg-green)]" />
            <h2 className="lg-section-label">离线与 iCloud 备份</h2>
          </div>
          <button
            type="button"
            disabled={statsLoading}
            onClick={() => {
              void haptics.impactLight();
              void refreshStorageStats();
            }}
            className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--lg-accent)] active:opacity-70 disabled:opacity-50"
          >
            <RefreshCw className={`h-3 w-3 ${statsLoading ? 'animate-spin' : ''}`} />
            <span>刷新统计</span>
          </button>
        </div>

        <div className="lg-inset-group space-y-3.5 p-4">
          {/* 本地数据与图片体积统计 */}
          <div className="grid grid-cols-2 gap-2.5">
            <div className="rounded-[20px] border border-[var(--lg-card-border)] bg-[var(--lg-surface-secondary)] p-3.5">
              <div className="flex items-center gap-1.5 text-[12px] text-[var(--lg-text-secondary)]">
                <Database className="h-3.5 w-3.5 text-[var(--lg-accent)]" />
                <span>本地题目总数</span>
              </div>
              <div className="mt-1.5 flex items-baseline gap-1">
                <span className="text-[22px] font-bold tracking-tight text-[var(--lg-text)]">
                  {storageStats ? storageStats.activeCount : '—'}
                </span>
                <span className="text-[12px] text-[var(--lg-text-secondary)]">题</span>
              </div>
              {storageStats && storageStats.deletedCount > 0 && (
                <p className="mt-0.5 text-[11px] text-[var(--lg-text-tertiary)]">
                  含 {storageStats.deletedCount} 条软删除记录
                </p>
              )}
            </div>

            <div className="rounded-[20px] border border-[var(--lg-card-border)] bg-[var(--lg-surface-secondary)] p-3.5">
              <div className="flex items-center gap-1.5 text-[12px] text-[var(--lg-text-secondary)]">
                <HardDrive className="h-3.5 w-3.5 text-[var(--lg-green)]" />
                <span>图片占用估算</span>
              </div>
              <div className="mt-1.5 flex items-baseline gap-1">
                <span className="text-[22px] font-bold tracking-tight text-[var(--lg-text)]">
                  {storageStats ? formatBytes(storageStats.totalBlobBytes) : '—'}
                </span>
              </div>
              <p className="mt-0.5 text-[11px] text-[var(--lg-text-tertiary)]">
                共 {storageStats ? storageStats.blobCount : 0} 份本地图片
              </p>
            </div>
          </div>

          {/* 导出 / 导入按钮 */}
          <div className="grid grid-cols-2 gap-2.5">
            <button
              type="button"
              disabled={exporting || importing || cleaningBlobs}
              onClick={handleExportZip}
              className="lg-primary-pill min-h-[42px] px-3 text-[13px] font-semibold"
            >
              {exporting ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Download className="h-4 w-4" />
              )}
              <span>{exporting ? '打包中...' : '导出 .zip'}</span>
            </button>

            <button
              type="button"
              disabled={exporting || importing || cleaningBlobs}
              onClick={handleSelectImportFile}
              className="lg-pill-btn min-h-[42px] px-3 text-[13px] font-medium"
            >
              {importing ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Upload className="h-4 w-4 text-[var(--lg-accent)]" />
              )}
              <span>{importing ? '恢复中...' : '导入恢复'}</span>
            </button>
          </div>

          {/* 清理冗余图片缓存按钮 */}
          <button
            type="button"
            disabled={cleaningBlobs || syncing || importing || exporting}
            onClick={handleCleanOrphanBlobs}
            className="flex min-h-[38px] w-full items-center justify-center gap-1.5 rounded-full bg-[var(--lg-surface-secondary)] px-3 text-[12px] font-medium text-[var(--lg-text-secondary)] transition active:opacity-75 disabled:opacity-50"
          >
            {cleaningBlobs ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Trash2 className="h-3.5 w-3.5" />
            )}
            <span>{cleaningBlobs ? '正在清理冗余图片...' : '清理冗余图片缓存'}</span>
          </button>

          <p className="text-[11px] leading-relaxed text-[var(--lg-text-tertiary)]">
            导出的 .zip 备份包可直接存入 iPhone「文件」或 iCloud 云盘长期留档，跨设备导入会自动按修改时间增量合并。
          </p>

          <input
            ref={fileInputRef}
            type="file"
            accept=".zip,application/zip,application/x-zip-compressed"
            onChange={handleImportZipChange}
            className="hidden"
          />

          <NoticeBanner notice={backupNotice} />
        </div>
      </section>

      {/* ==================== 分组 4：高级设置（思考控制、拍题流水线与诊断日志） ==================== */}
      <section className="space-y-2">
        <div className="flex items-center justify-between px-2">
          <div className="flex items-center gap-1.5">
            <SlidersHorizontal className="h-3.5 w-3.5 text-[var(--lg-accent)]" />
            <h2 className="lg-section-label">高级设置</h2>
          </div>
          <span className="rounded-full bg-[var(--lg-surface-secondary)] px-2 py-0.5 text-[10px] font-semibold text-[var(--lg-text-secondary)]">
            实时生效
          </span>
        </div>

        <div className="lg-inset-group space-y-4 p-4">
          {/* 1. 识图思考控制 */}
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[13px] font-semibold text-[var(--lg-text)]">
                拍题识图思考模式
              </span>
              <span className="truncate rounded-full bg-[var(--lg-accent-soft)] px-2 py-0.5 text-[10px] font-semibold text-[var(--lg-accent)]">
                {detectedDialect.label}
              </span>
            </div>
            <LiquidSegmented<ThinkingPreference>
              ariaLabel="拍题识图思考模式"
              size="sm"
              value={advancedConfig.vlmThinkingMode}
              onChange={(mode) => {
                void haptics.selection();
                updateAdvancedConfig({ vlmThinkingMode: mode });
              }}
              options={[
                { value: 'off', label: '关闭（极速）' },
                { value: 'default', label: '默认' },
                { value: 'on', label: '开启' },
              ]}
            />
            <p className="text-[11px] leading-relaxed text-[var(--lg-text-tertiary)]">
              拍题识图默认关闭思考以缩短 3–5 倍响应时间；已自动适配阿里云百炼、DeepSeek、GLM、Kimi、火山方舟、MiniMax、OpenRouter 与 Gemini 2.5/3/4，遇 400/422 自动无感降级。不影响「AI 错题详解」模型。
            </p>
          </div>

          <div className="h-px bg-[var(--lg-separator)]" />

          {/* 2. 拍题流水线模式 */}
          <div className="space-y-2">
            <span className="block text-[13px] font-semibold text-[var(--lg-text)]">
              拍题识图流水线
            </span>
            <LiquidSegmented<CapturePipelineMode>
              ariaLabel="拍题识图流水线"
              size="sm"
              value={advancedConfig.capturePipelineMode}
              onChange={(mode) => {
                void haptics.selection();
                updateAdvancedConfig({ capturePipelineMode: mode });
              }}
              options={[
                { value: 'two_stage', label: '两段极速（推荐）' },
                { value: 'single_pass', label: '单次整页' },
              ]}
            />
            <p className="text-[11px] leading-relaxed text-[var(--lg-text-tertiary)]">
              两段极速：2–4 秒先出全页题框并自动预选圈画题，再仅对已选题目 3 并发局部高清识字（切「裁剪」模式直接秒存）；单次整页：一次请求直出整页题干。
            </p>
          </div>

          <div className="h-px bg-[var(--lg-separator)]" />

          {/* 3. 识图送图清晰度 */}
          <div className="space-y-2">
            <span className="block text-[13px] font-semibold text-[var(--lg-text)]">
              识图送图清晰度
            </span>
            <LiquidSegmented<VlmImageQuality>
              ariaLabel="识图送图清晰度"
              size="sm"
              value={advancedConfig.vlmImageQuality}
              onChange={(quality) => {
                void haptics.selection();
                updateAdvancedConfig({ vlmImageQuality: quality });
              }}
              options={[
                { value: 'fast', label: '极速 (1280)' },
                { value: 'balanced', label: '均衡 (1440)' },
                { value: 'hd', label: '高清 (1920)' },
              ]}
            />
            <p className="text-[11px] leading-relaxed text-[var(--lg-text-tertiary)]">
              仅控制上传给 AI 识图时的压缩边长与 JPEG 质量；本地保存用于裁剪与 PDF 打印的原图始终保持 2048 高清。
            </p>
          </div>

          <div className="h-px bg-[var(--lg-separator)]" />

          {/* 4. 详细诊断日志开关 + 脱敏日志导出 */}
          <div className="space-y-3">
            <div className="flex items-center justify-between gap-3">
              <div className="min-w-0 flex-1">
                <p className="text-[13px] font-semibold text-[var(--lg-text)]">
                  记录详细诊断日志
                </p>
                <p className="mt-0.5 text-[11px] leading-relaxed text-[var(--lg-text-tertiary)]">
                  记录模型方言、耗时、400/422 降级与 reasoning_tokens 用量；所有 API Key、令牌与密码均强制脱敏。
                </p>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={advancedConfig.enableVerboseLog}
                aria-label="切换详细诊断日志开关"
                onClick={() => {
                  void haptics.selection();
                  updateAdvancedConfig({
                    enableVerboseLog: !advancedConfig.enableVerboseLog,
                  });
                }}
                className={`relative inline-flex h-7 w-12 shrink-0 items-center rounded-full transition-colors ${
                  advancedConfig.enableVerboseLog
                    ? 'bg-[var(--lg-green)]'
                    : 'bg-[var(--lg-surface-tertiary)]'
                }`}
              >
                <span
                  className={`inline-block h-[22px] w-[22px] transform rounded-full bg-white shadow transition-transform ${
                    advancedConfig.enableVerboseLog ? 'translate-x-[22px]' : 'translate-x-1'
                  }`}
                />
              </button>
            </div>

            <div className="flex items-center justify-between rounded-[16px] bg-[var(--lg-surface-secondary)] px-3.5 py-2.5 text-[12px] text-[var(--lg-text-secondary)]">
              <span className="inline-flex items-center gap-1.5">
                <FileText className="h-3.5 w-3.5 text-[var(--lg-accent)]" />
                <span>本地环形诊断日志</span>
              </span>
              <span className="font-mono text-[11px] font-semibold text-[var(--lg-text)]">
                {logEntries.length} / 150 条
              </span>
            </div>

            <div className="grid grid-cols-2 gap-2.5">
              <button
                type="button"
                disabled={exportingLogs}
                onClick={() => void handleExportDiagnosticLogs()}
                className="lg-primary-pill min-h-[40px] px-3 text-[12px] font-semibold"
              >
                {exportingLogs ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Download className="h-4 w-4" />
                )}
                <span>{exportingLogs ? '导出中...' : '导出诊断日志'}</span>
              </button>

              <button
                type="button"
                onClick={() => void handleCopyDiagnosticLogs()}
                className="lg-pill-btn min-h-[40px] px-3 text-[12px] font-medium"
              >
                <Copy className="h-4 w-4 text-[var(--lg-accent)]" />
                <span>复制日志</span>
              </button>
            </div>

            {logEntries.length > 0 && (
              <div className="space-y-2">
                <details className="rounded-[18px] border border-[var(--lg-card-border)] bg-[var(--lg-surface-secondary)]/70">
                  <summary className="flex cursor-pointer list-none items-center justify-between px-3.5 py-2 text-[12px] font-medium text-[var(--lg-text-secondary)]">
                    <span>预览最近诊断日志（最新 {Math.min(logEntries.length, 20)} 条）</span>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        handleClearDiagnosticLogs();
                      }}
                      className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-semibold text-[var(--lg-red)] active:bg-[var(--lg-red-soft)]"
                    >
                      <Trash2 className="h-3 w-3" />
                      清空
                    </button>
                  </summary>
                  <div className="no-scrollbar max-h-52 space-y-1.5 overflow-y-auto border-t border-[var(--lg-separator)] bg-[#0D111A] p-3 font-mono text-[10.5px] leading-relaxed text-slate-200 rounded-b-[18px]">
                    {logEntries
                      .slice(-20)
                      .reverse()
                      .map((entry, idx) => {
                        const colorClass =
                          entry.level === 'error'
                            ? 'text-rose-400'
                            : entry.level === 'warn'
                              ? 'text-amber-300'
                              : 'text-emerald-300';
                        return (
                          <div key={`${entry.ts}-${idx}`} className="break-all">
                            <span className="mr-1.5 text-slate-500">
                              [{formatLogTime(entry.ts)}]
                            </span>
                            <span className={`mr-1.5 font-semibold uppercase ${colorClass}`}>
                              {entry.category}
                            </span>
                            <span>{entry.message}</span>
                            {entry.data && (
                              <span className="ml-1.5 text-slate-400">
                                {JSON.stringify(entry.data)}
                              </span>
                            )}
                          </div>
                        );
                      })}
                  </div>
                </details>
              </div>
            )}

            <NoticeBanner notice={advancedNotice} />
          </div>
        </div>
      </section>
    </div>
  );
}
