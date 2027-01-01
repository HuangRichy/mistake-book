import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type MutableRefObject,
  type Ref,
  type UIEventHandler,
} from 'react';
import {
  getRuntimePlatform,
  harmonyShowToast,
  isNativeHarmonyPlatform,
} from '../../utils/harmonyBridge';
import {
  Archive,
  ChevronRight,
  Cloud,
  Copy,
  Download,
  ExternalLink,
  Loader2,
  Palette,
  Printer,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Wrench,
  type LucideIcon,
} from 'lucide-react';
import { isNativeIOSPlatform } from 'native-ios-kit';
import { LiquidSegmented } from '../../components/LiquidSegmented';
import { ModalShell } from '../../components/ModalShell';
import { PlatformSwitch } from '../../components/PlatformSwitch';
import { SwipeBackUnderlayContext } from '../../components/SwipeBackContainer';
import {
  cancelAndroidUpdate,
  isNativeAndroidUpdaterAvailable,
  isReleaseReadyForAndroidInAppUpdate,
  requestUnknownSourcesAndInstall,
  resetAndroidUpdateState,
  retryAndroidUpdate,
  startAndroidInAppUpdate,
  useAndroidUpdateState,
} from '../../services/update/androidAutoUpdater';
import {
  resetAutoUpdateOnChannelChange,
  setAutoCheckOnLaunch,
  useAutoUpdateState,
} from '../../services/update/autoUpdateChecker';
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
import { t as i18nT, useI18n, type TranslationKey } from '../../i18n';
import { detectThinkingDialect } from '../../services/ai/thinkingDialect';
import {
  createSyncProvider,
  runSyncWithConfig,
  type SyncLogEntry,
  type ZipBackupPreflightReport,
} from '../../services/sync';
import { isOfficialGitHubUrl } from '../../services/update/githubUrlGuards';
import {
  GITHUB_REPO,
  getCurrentAppVersion,
  isNewerVersion,
  isOfficialGitHubReleasePageUrl,
  isPrereleaseVersion,
  selfSigningService,
  type AppReleaseInfo,
} from '../../services/update/selfSigningService';
import type {
  ActiveModelBindings,
  AdvancedCaptureConfig,
  AnalysisModelConfig,
  ModelProviderProfile,
  SyncConfig,
  UpdateChannel,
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
import { hasNativeShellChrome, presentNativeAlert } from '../../utils/nativeIOSKit';
import { useIsAndroidM3, useIsHarmonyDesign } from '../../utils/platform';
import { usePlatformCapabilities } from '../../utils/platformCapabilities';
import { useIsTabActive } from '../../utils/tabActive';
import { useGlassPreferences, useThemeMode } from '../../utils/theme';
import { refreshCaptureVlmConfig } from '../capture/captureStore';
import {
  loadPdfFilenameTemplate,
  subscribePdfFilenameTemplate,
} from '../print/printFilename';
import { AdvancedDiagSubpage } from './subpages/AdvancedDiagSubpage';
import { AiModelsSubpage } from './subpages/AiModelsSubpage';
import { AppearanceSubpage } from './subpages/AppearanceSubpage';
import { DataBackupSubpage } from './subpages/DataBackupSubpage';
import { PrintExportSubpage } from './subpages/PrintExportSubpage';
import {
  DEFAULT_OPENAI_BASE_URL,
  DEFAULT_OPENAI_MODEL,
  DEFAULT_SUPABASE_FORM,
  DEFAULT_WEBDAV_FORM,
  formatBytes,
  NoticeBanner,
  SettingsDualPaneContext,
  type SettingsSubpageId,
  type StatusNotice,
} from './subpages/shared';
import {
  SyncSubpage,
  type SupabaseFormState,
  type WebdavFormState,
} from './subpages/SyncSubpage';

const SigningUpdateSubpage = lazy(() =>
  import('./subpages/SigningUpdateSubpage').then((m) => ({
    default: m.SigningUpdateSubpage,
  })),
);

// 轻量模块级同步运行态：切换底部 Tab 导致 SettingsPage 卸载/重挂时不丢失同步进度与日志
interface SyncRuntimeState {
  syncing: boolean;
  notice: StatusNotice | null;
  logs: SyncLogEntry[];
  lastSyncAt?: number;
}

type SigningSummaryState =
  | { kind: 'loading' }
  | { kind: 'non_ios' }
  | { kind: 'ready' }
  | { kind: 'expired' }
  | { kind: 'hours'; hours: number }
  | { kind: 'days'; days: number }
  | { kind: 'signed' }
  | { kind: 'unsigned' }
  | { kind: 'error' };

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

function getExportSavedHintKey(): TranslationKey {
  const platform = getRuntimePlatform();
  if (platform === 'ios') {
    return 'settings.exportSavedHint.ios';
  }
  if (platform === 'android' || platform === 'harmonyos') {
    return 'settings.exportSavedHint.mobile';
  }
  return 'settings.exportSavedHint.web';
}

interface SettingsIndexRowProps {
  title: string;
  value: string;
  icon: LucideIcon;
  /** 左侧图标方块底色（取自 --lg-icon-* 令牌，保证白色图形 >= 4.5:1） */
  iconColor: string;
  onClick: () => void;
}

/** 设置首页「打印与导出」摘要使用的占位符本地化词 */
const PDF_TOKEN_SUMMARY_KEYS = {
  folder: 'print.filename.token.folder',
  title: 'print.filename.token.title',
  subject: 'print.filename.token.subject',
  date: 'print.filename.token.date',
  dateCompact: 'print.filename.token.dateCompact',
  count: 'print.filename.token.count',
} as const satisfies Record<string, TranslationKey>;

/**
 * 设置一级索引行：
 * - Android 端呈现 Material 3 两行列表项（40dp 色调圆标 + 主标题 + 副标题摘要 + 轻指引箭头）
 * - iOS / Web 端：着色浅底圆角图标 + 标题 + 右侧短摘要 + 「›」
 * - 鸿蒙端保持实心彩色圆角图标
 */
function SettingsIndexRow({
  title,
  value,
  icon: Icon,
  iconColor,
  onClick,
}: SettingsIndexRowProps) {
  const isAndroidM3 = useIsAndroidM3();
  const isHarmonyDesign = useIsHarmonyDesign();

  if (isAndroidM3) {
    return (
      <button
        type="button"
        onClick={onClick}
        className="m3-list-item m3-state-layer flex min-h-[68px] w-full items-center gap-4 px-4 py-3 text-left"
      >
        <span
          aria-hidden="true"
          className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-[var(--md-sys-color-secondary-container)] text-[var(--md-sys-color-on-secondary-container)]"
        >
          <Icon className="h-5 w-5" strokeWidth={2} />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[16px] font-medium leading-6 text-[var(--md-sys-color-on-surface)]">
            {title}
          </span>
          <span className="block truncate text-[14px] leading-5 text-[var(--md-sys-color-on-surface-variant)]">
            {value}
          </span>
        </span>
        <ChevronRight
          aria-hidden="true"
          className="h-5 w-5 shrink-0 text-[var(--md-sys-color-on-surface-variant)]"
          strokeWidth={2}
        />
      </button>
    );
  }

  return (
    <button
      type="button"
      onClick={onClick}
      data-has-icon="true"
      className="lg-list-row lg-settings-index-row min-h-[52px] py-2.5"
    >
      {/* iOS / Web：着色浅底图标（克制、不抢标题）；鸿蒙保留实心彩色图标 */}
      <span
        aria-hidden="true"
        className="lg-row-icon"
        data-tone={isHarmonyDesign ? undefined : 'tinted'}
        style={isHarmonyDesign ? { background: iconColor } : { color: iconColor }}
      >
        <Icon className="h-[17px] w-[17px]" strokeWidth={2.1} />
      </span>
      <span className="lg-row-title lg-settings-index-title">{title}</span>
      <span className="lg-row-value">{value}</span>
      <ChevronRight
        aria-hidden="true"
        className="lg-row-chevron h-[18px] w-[18px]"
        strokeWidth={2}
      />
    </button>
  );
}

export interface SettingsPageProps {
  viewport?: import('../../hooks/useViewportMode').ViewportState;
  showLargeTitle?: boolean;
  isScrolled?: boolean;
  scrollContainerRef?: Ref<HTMLDivElement>;
  onOverviewScroll?: UIEventHandler<HTMLDivElement>;
  onSubpageOpenChange?: (open: boolean) => void;
}

export function SettingsPage({
  viewport,
  showLargeTitle = false,
  isScrolled = false,
  scrollContainerRef,
  onOverviewScroll,
  onSubpageOpenChange,
}: SettingsPageProps = {}) {
  const { t } = useI18n();
  const isAndroidM3 = useIsAndroidM3();
  const isHarmonyDesign = useIsHarmonyDesign();
  const caps = usePlatformCapabilities();
  const isTabActive = useIsTabActive();
  const isDualSettings = viewport?.mode === 'expanded-dual';
  const overviewLayerRef = useRef<HTMLDivElement | null>(null);
  const overviewScrimRef = useRef<HTMLDivElement | null>(null);
  const assignScrollRef = useCallback(
    (node: HTMLDivElement | null) => {
      if (typeof scrollContainerRef === 'function') {
        scrollContainerRef(node);
      } else if (scrollContainerRef && 'current' in scrollContainerRef) {
        (scrollContainerRef as MutableRefObject<HTMLDivElement | null>).current = node;
      }
    },
    [scrollContainerRef],
  );
  const setOverviewNode = useCallback(
    (node: HTMLDivElement | null) => {
      overviewLayerRef.current = node;
      assignScrollRef(node);
    },
    [assignScrollRef],
  );
  const swipeBackUnderlayCtx = useMemo(
    () => ({
      underlayLayerRef: overviewLayerRef,
      scrimLayerRef: overviewScrimRef,
    }),
    [],
  );
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // 二级子页路由栈（拆分大屏右侧默认选中项与用户主动进入的子页，消除双栏返回死循环与缩窄误弹）
  const [enteredSubpage, setEnteredSubpage] = useState<SettingsSubpageId | null>(null);
  const [dualPaneSelection, setDualPaneSelection] = useState<SettingsSubpageId>('appearance');
  const activeSubpage: SettingsSubpageId | null = isDualSettings
    ? dualPaneSelection
    : enteredSubpage;
  const isSinglePaneSubpageOpen = !isDualSettings && enteredSubpage !== null;

  useLayoutEffect(() => {
    onSubpageOpenChange?.(isSinglePaneSubpageOpen);
  }, [isSinglePaneSubpageOpen, onSubpageOpenChange]);

  const handleCloseSubpage = useCallback(() => {
    void haptics.impactLight();
    setEnteredSubpage(null);
  }, []);
  const handleOpenSubpage = useCallback(
    (id: SettingsSubpageId) => {
      void haptics.selection();
      if (isDualSettings) {
        setDualPaneSelection(id);
      } else {
        setEnteredSubpage(id);
      }
    },
    [isDualSettings],
  );

  useBackHandler(isSinglePaneSubpageOpen, () => {
    handleCloseSubpage();
    return true;
  });
  useBodyScrollLock(isSinglePaneSubpageOpen);

  // ---------------- 0. 外观模式与液态玻璃质感 & PDF 导出文件名模板 ----------------
  const { mode: themeMode, setMode: setThemeMode } = useThemeMode();
  const { glassStyle, setGlassStyle, reduceTransparency } = useGlassPreferences();
  const [pdfFilenameTemplate, setPdfFilenameTemplate] = useState<string>(() =>
    loadPdfFilenameTemplate(),
  );
  useEffect(() => {
    return subscribePdfFilenameTemplate(() => {
      setPdfFilenameTemplate(loadPdfFilenameTemplate());
    });
  }, []);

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
  const [pendingZipConfirm, setPendingZipConfirm] = useState<{
    file: File;
    preflight: ZipBackupPreflightReport;
    message: string;
  } | null>(null);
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
                ? i18nT('settings.saveAdvancedFailed', { error: err.message })
                : i18nT('settings.saveAdvancedFailedGeneric'),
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
        text: i18nT('settings.logsExported', {
          fileName: res.fileName,
          count: res.entryCount,
        }),
      });
    } catch (err) {
      if (!mountedRef.current) return;
      const msg = err instanceof Error ? err.message : String(err);
      if (/cancel/i.test(msg)) {
        setAdvancedNotice({ type: 'info', text: i18nT('settings.logsExportCancelled') });
      } else {
        void haptics.notifyWarning();
        setAdvancedNotice({
          type: 'error',
          text: i18nT('settings.logsExportFailed', {
            error: msg || i18nT('settings.logsExportFailedHint'),
          }),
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
        text: i18nT('settings.logsCopied', { count: logEntries.length }),
      });
    } else {
      void haptics.notifyWarning();
      setAdvancedNotice({
        type: 'error',
        text: i18nT('settings.logsCopyFailed'),
      });
    }
  };

  const handleClearDiagnosticLogs = () => {
    void haptics.impactLight();
    appLogger.clearLogs();
    setAdvancedNotice({ type: 'info', text: i18nT('settings.logsCleared') });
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
          allowLanHttp: Boolean(loadedSync.webdav?.allowLanHttp),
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
            ? i18nT('settings.loadErrorWithMsg', { error: err.message })
            : i18nT('settings.loadErrorFallback'),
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
      allowLanHttp: Boolean(webdavForm.allowLanHttp),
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
                ? i18nT('settings.saveModelFailed', { error: err.message })
                : i18nT('settings.saveModelFailedGeneric'),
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
        notice: { type: 'success', text: i18nT('settings.syncSaved') },
      }));
    } catch (err) {
      void haptics.notifyWarning();
      updateSyncRuntime((prev) => ({
        ...prev,
        notice: {
          type: 'error',
          text: err instanceof Error ? err.message : i18nT('settings.syncSaveFailed'),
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
            text: i18nT('settings.syncLocalInfo'),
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
            text: i18nT('settings.syncTestSaved', { message: result.message }),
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
          text: err instanceof Error ? err.message : i18nT('settings.syncTestError'),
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

      if (result.status === 'partial') {
        void haptics.notifyWarning();
        const missingCount =
          result.failedUploadBlobs.length +
          result.failedDownloadBlobs.length +
          result.missingRemoteBlobs.length;
        updateSyncRuntime((prev) => ({
          ...prev,
          notice: {
            type: 'info',
            text: `部分同步完成（${missingCount} 张图片未完成：上传失败 ${result.failedUploadBlobs.length}，下载失败 ${result.failedDownloadBlobs.length}，远端缺失 ${result.missingRemoteBlobs.length}），请稍后重新同步补传。`,
          },
        }));
      } else {
        void haptics.notifySuccess();
        updateSyncRuntime((prev) => ({
          ...prev,
          lastSyncAt: result.syncedAt,
          notice: {
            type: 'success',
            text: i18nT('settings.syncDone', {
              pulled: result.addedFromRemote + result.updatedFromRemote,
              pushed: result.pushedToRemote,
              downloaded: result.downloadedBlobs,
              uploaded: result.uploadedBlobs,
            }),
          },
        }));
      }
    } catch (err) {
      void haptics.notifyWarning();
      const message = err instanceof Error ? err.message : i18nT('settings.syncFailed');
      updateSyncRuntime((prev) => ({
        ...prev,
        logs: [
          ...prev.logs,
          {
            time: Date.now(),
            level: 'error',
            message: i18nT('settings.syncAborted', { message }),
          },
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
    setBackupNotice({ type: 'info', text: i18nT('settings.cleanBlobsScanning') });
    try {
      const res = await gcOrphanBlobs();
      await refreshStorageStats();
      if (!mountedRef.current) return;
      if (res.skippedBecauseBusy) {
        setBackupNotice({
          type: 'info',
          text: '当前正在执行同步或备份恢复，已安全跳过孤儿图片清理。',
        });
      } else if (res.deletedCount > 0) {
        void haptics.notifySuccess();
        setBackupNotice({
          type: 'success',
          text: i18nT('settings.cleanBlobsDone', {
            count: res.deletedCount,
            size: formatBytes(res.freedBytes),
          }),
        });
      } else {
        void haptics.notifySuccess();
        setBackupNotice({
          type: 'info',
          text: i18nT('settings.cleanBlobsNone'),
        });
      }
    } catch (err) {
      if (!mountedRef.current) return;
      void haptics.notifyWarning();
      setBackupNotice({
        type: 'error',
        text: err instanceof Error ? err.message : i18nT('settings.cleanBlobsFailedGeneric'),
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
    setBackupNotice({ type: 'info', text: i18nT('settings.backupPacking') });
    try {
      const { exportBackupZip } = await import('../../services/sync/zipBackup');
      const res = await exportBackupZip((msg) => {
        if (mountedRef.current) {
          setBackupNotice({ type: 'info', text: msg });
        }
      });
      if (!mountedRef.current) return;
      void haptics.notifySuccess();
      setBackupNotice({
        type: 'success',
        text: i18nT('settings.backupExportedFull', {
          fileName: res.fileName,
          size: formatBytes(res.sizeBytes),
          questions: res.activeQuestions,
          blobs: res.blobCount,
          hint: i18nT(getExportSavedHintKey()),
        }),
      });
    } catch (err) {
      if (!mountedRef.current) return;
      void haptics.notifyWarning();
      setBackupNotice({
        type: 'error',
        text: err instanceof Error ? err.message : i18nT('settings.backupExportFailedGeneric'),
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

  const formatMissingBlobMessage = (preflight: ZipBackupPreflightReport): string => {
    const indices = preflight.affectedQuestions
      .map((item) => (item.questionIndex > 0 ? `#${item.questionIndex}` : item.questionId.slice(0, 6)));
    const maxPreview = 6;
    const previewList = indices.slice(0, maxPreview).join('、');
    const indicesText =
      indices.length > maxPreview
        ? `${previewList}${i18nT('dataBackup.missingBlobs.moreSuffix', { total: indices.length })}`
        : previewList;
    return i18nT('dataBackup.missingBlobs.message', {
      questions: preflight.affectedQuestions.length,
      blobs: preflight.totalMissingBlobCount,
      indices: indicesText,
    });
  };

  const executeZipImport = async (file: File, allowPartialMissingBlobs: boolean) => {
    if (!configLoaded || syncRuntime.syncing || backupOpLockRef.current) return;
    backupOpLockRef.current = true;
    setImporting(true);
    setBackupNotice({
      type: 'info',
      text: i18nT('settings.backupParsing', { fileName: file.name }),
    });
    let pendingNativePrompt: { preflight: ZipBackupPreflightReport; message: string } | null = null;
    try {
      const { importBackupZip } = await import('../../services/sync/zipBackup');
      const res = await importBackupZip(file, {
        allowPartialMissingBlobs,
        onProgress: (msg) => {
          if (mountedRef.current) {
            setBackupNotice({ type: 'info', text: msg });
          }
        },
      });
      if (!mountedRef.current) return;
      if (res.status === 'needs_confirmation' && res.preflight) {
        const message = formatMissingBlobMessage(res.preflight);
        if (isNativeIOSPlatform()) {
          pendingNativePrompt = { preflight: res.preflight, message };
        } else {
          void haptics.notifyWarning();
          setPendingZipConfirm({ file, preflight: res.preflight, message });
          setBackupNotice({ type: 'info', text: message });
        }
        return;
      }
      await refreshStorageStats();
      if (!mountedRef.current) return;
      if (res.missingReferencedBlobs.length > 0) {
        void haptics.notifyWarning();
        setBackupNotice({
          type: 'success',
          text: i18nT('dataBackup.missingBlobs.partialDone', {
            added: res.addedQuestions,
            updated: res.updatedQuestions,
            skipped: res.skippedQuestions,
            blobs: res.importedBlobs,
            missing: res.missingReferencedBlobs.length,
          }),
        });
      } else {
        void haptics.notifySuccess();
        setBackupNotice({
          type: 'success',
          text: i18nT('settings.backupImportedFull', {
            added: res.addedQuestions,
            updated: res.updatedQuestions,
            skipped: res.skippedQuestions,
            blobs: res.importedBlobs,
          }),
        });
      }
    } catch (err) {
      if (!mountedRef.current) return;
      void haptics.notifyWarning();
      setBackupNotice({
        type: 'error',
        text: err instanceof Error ? err.message : i18nT('settings.backupImportFailedGeneric'),
      });
    } finally {
      backupOpLockRef.current = false;
      if (mountedRef.current) {
        setImporting(false);
      }
    }

    if (pendingNativePrompt && mountedRef.current) {
      const actionId = await presentNativeAlert({
        title: i18nT('dataBackup.missingBlobs.title'),
        message: pendingNativePrompt.message,
        actions: [
          {
            id: 'cancel',
            title: i18nT('dataBackup.missingBlobs.cancel'),
            style: 'cancel',
          },
          {
            id: 'proceed',
            title: i18nT('dataBackup.missingBlobs.proceed'),
            style: 'default',
          },
        ],
      });
      if (!mountedRef.current) return;
      if (actionId === 'proceed') {
        await executeZipImport(file, true);
      } else {
        setBackupNotice({
          type: 'info',
          text: i18nT('dataBackup.missingBlobs.cancelled'),
        });
      }
    }
  };

  const handleImportZipChange = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    await executeZipImport(file, false);
  };

  // ---------------- 5. 安装签名与更新摘要 ----------------
  const isNativeIOS = isNativeIOSPlatform();
  const isWebPlatform = caps.platform === 'web';
  const hideIosSigning = !caps.supportsIosSelfSigning;
  const [signingSummaryState, setSigningSummaryState] = useState<SigningSummaryState>(
    () => (caps.supportsIosSelfSigning ? { kind: 'loading' } : { kind: 'non_ios' }),
  );

  useEffect(() => {
    if (!isTabActive || (!isDualSettings && enteredSubpage !== null)) return;
    let innerRafId: number | null = null;
    const outerRafId = window.requestAnimationFrame(() => {
      innerRafId = window.requestAnimationFrame(() => {
        void refreshStorageStats();
      });
    });
    return () => {
      window.cancelAnimationFrame(outerRafId);
      if (innerRafId !== null) {
        window.cancelAnimationFrame(innerRafId);
      }
    };
  }, [isTabActive, isDualSettings, enteredSubpage, refreshStorageStats]);

  useEffect(() => {
    if (!caps.supportsIosSelfSigning) {
      setSigningSummaryState({ kind: 'non_ios' });
      return;
    }
    if (!isTabActive || activeSubpage === 'signing_update') return;

    let active = true;
    void selfSigningService
      .getStatus()
      .then((status) => {
        if (!active) return;
        if (status.hasPreparedPackage) {
          setSigningSummaryState({ kind: 'ready' });
          return;
        }
        if (status.isProvisioned && status.expiresAtUnix) {
          const remaining = Math.max(
            0,
            status.expiresAtUnix - Math.floor(Date.now() / 1000),
          );
          if (remaining <= 0) {
            setSigningSummaryState({ kind: 'expired' });
          } else if (remaining < 86400) {
            const hours = Math.max(1, Math.ceil(remaining / 3600));
            setSigningSummaryState({ kind: 'hours', hours });
          } else {
            const days = Math.ceil(remaining / 86400);
            setSigningSummaryState({ kind: 'days', days });
          }
          return;
        }
        setSigningSummaryState({ kind: status.isProvisioned ? 'signed' : 'unsigned' });
      })
      .catch(() => {
        if (active) {
          setSigningSummaryState({ kind: 'error' });
        }
      });

    return () => {
      active = false;
    };
  }, [caps.supportsIosSelfSigning, isTabActive, activeSubpage]);

  const signingSummary = useMemo(() => {
    if (!caps.supportsIosSelfSigning) {
      return t('settings.signing.versionCheck');
    }
    switch (signingSummaryState.kind) {
      case 'loading':
        return t('settings.signing.reading');
      case 'non_ios':
        return t('settings.signing.versionCheck');
      case 'ready':
        return t('settings.signing.readyToInstall');
      case 'expired':
        return t('settings.signing.expired');
      case 'hours':
        return t('settings.signing.remainingHours', { hours: signingSummaryState.hours });
      case 'days':
        return t('settings.signing.signedRemainingDays', { days: signingSummaryState.days });
      case 'signed':
        return t('settings.signing.signed');
      case 'unsigned':
        return t('settings.signing.unsigned');
      case 'error':
        return t('settings.signing.viewStatus');
    }
  }, [caps.supportsIosSelfSigning, signingSummaryState, t]);

  // ---------------- 一级索引右侧精简摘要 ----------------
  const themeLabel =
    themeMode === 'system'
      ? t('appearance.theme.system')
      : themeMode === 'dark'
        ? t('appearance.theme.dark')
        : t('appearance.theme.light');
  const appearanceSummary = `${themeLabel} · ${t('locale.short')}`;

  const aiSummary = !configLoaded
    ? t('settings.signing.reading')
    : persistedVlmConfig.apiKey.trim()
      ? persistedVlmConfig.model.trim() || t('common.configured')
      : t('common.unconfigured');

  const syncSummary = syncing
    ? t('settings.row.syncSyncing')
    : persistedSyncProvider === 'webdav'
      ? t('settings.row.syncWebdav')
      : persistedSyncProvider === 'supabase'
        ? t('settings.row.syncSupabase')
        : t('settings.row.syncLocal');

  const backupSummary = storageStats
    ? t('settings.row.backupSummary', {
        count: storageStats.activeCount,
        size: formatBytes(storageStats.totalBlobBytes),
      })
    : statsLoading
      ? t('settings.row.backupLoading')
      : '—';

  const advancedSummary =
    advancedConfig.capturePipelineMode === 'two_stage'
      ? t('advanced.pipeline.twoStage')
      : t('advanced.pipeline.singlePass');

  const currentAppVersion = getCurrentAppVersion();
  const isInstalledPrerelease = isPrereleaseVersion(currentAppVersion);
  const [updateChannel, setUpdateChannel] = useState<UpdateChannel>(() =>
    isInstalledPrerelease ? 'snapshot' : 'stable',
  );
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [latestReleaseInfo, setLatestReleaseInfo] = useState<AppReleaseInfo | null>(null);
  const [platformUpdateNotice, setPlatformUpdateNotice] = useState<StatusNotice | null>(null);
  const releaseReqIdRef = useRef(0);
  const autoUpdateState = useAutoUpdateState();
  const androidUpdateState = useAndroidUpdateState();
  const hasNativeAndroidUpdater = isNativeAndroidUpdaterAvailable();

  useEffect(() => {
    const handleOpenUpdateTarget = () => {
      if (isNativeIOS) {
        handleOpenSubpage('signing_update');
        return;
      }
      window.setTimeout(() => {
        const el = document.getElementById('settings-version-update-section');
        el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }, 60);
    };
    window.addEventListener('mistake-book:open-update-target', handleOpenUpdateTarget);
    return () => {
      window.removeEventListener('mistake-book:open-update-target', handleOpenUpdateTarget);
    };
  }, [isNativeIOS, handleOpenSubpage]);

  useEffect(() => {
    if (isNativeIOS || isWebPlatform) return;
    let active = true;
    void selfSigningService.getUpdateChannel().then((ch) => {
      if (active) setUpdateChannel(ch);
    });
    return () => {
      active = false;
    };
  }, [isNativeIOS, isWebPlatform]);

  const handleOpenReleaseDownload = useCallback((release: AppReleaseInfo) => {
    if (!isOfficialGitHubReleasePageUrl(release.releaseUrl)) {
      appLogger.warn('system', '已拦截非官方 GitHub Release 下载页链接', {
        releaseUrl: release.releaseUrl,
      });
      return;
    }
    void haptics.selection();
    if (isNativeHarmonyPlatform()) {
      window.location.href = release.releaseUrl;
      return;
    }
    const opened = window.open(release.releaseUrl, '_blank', 'noopener,noreferrer');
    if (!opened) {
      window.location.href = release.releaseUrl;
    }
  }, []);

  const handleOpenHarmonyHapDownload = useCallback((release: AppReleaseInfo) => {
    const url = release.downloadUrl?.trim() ?? '';
    if (!url || !isOfficialGitHubUrl(url)) {
      handleOpenReleaseDownload(release);
      return;
    }
    void haptics.selection();
    if (isNativeHarmonyPlatform()) {
      window.location.href = url;
      return;
    }
    const opened = window.open(url, '_blank', 'noopener,noreferrer');
    if (!opened) {
      window.location.href = url;
    }
  }, [handleOpenReleaseDownload]);

  const handleCopyReleaseSha256 = useCallback(async (sha256: string) => {
    const cleaned = sha256.trim();
    if (!cleaned) return;
    void haptics.selection();
    let copied = false;
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(cleaned);
        copied = true;
      }
    } catch {
      copied = false;
    }
    if (!copied) {
      let ta: HTMLTextAreaElement | null = null;
      try {
        ta = document.createElement('textarea');
        ta.value = cleaned;
        ta.setAttribute('readonly', '');
        ta.style.cssText = 'position:fixed;opacity:0;pointer-events:none;';
        document.body.appendChild(ta);
        ta.select();
        copied = document.execCommand('copy') === true;
      } catch {
        copied = false;
      } finally {
        ta?.remove();
      }
    }
    if (!copied) {
      setPlatformUpdateNotice({
        type: 'error',
        text: i18nT('settings.harmonyUpdate.sha256CopyFailed'),
      });
      return;
    }
    const copiedMsg = i18nT('settings.harmonyUpdate.sha256Copied');
    if (!(isNativeHarmonyPlatform() && harmonyShowToast(copiedMsg, 2000))) {
      setPlatformUpdateNotice({ type: 'success', text: copiedMsg });
    }
  }, []);

  const handleCheckPlatformUpdate = useCallback(
    async (channelOverride?: UpdateChannel) => {
      if (!channelOverride && checkingUpdate) return;
      const reqId = ++releaseReqIdRef.current;
      const targetChannel = channelOverride ?? updateChannel;
      void haptics.selection();
      setCheckingUpdate(true);
      setPlatformUpdateNotice(null);
      try {
        const runtimePlatform = getRuntimePlatform();
        const updatePlatform =
          runtimePlatform === 'android' ||
          runtimePlatform === 'harmonyos' ||
          runtimePlatform === 'ios'
            ? runtimePlatform
            : 'web';
        const release = await selfSigningService.fetchLatestRelease('', true, {
          channel: targetChannel,
          platform: updatePlatform,
        });
        if (!mountedRef.current || releaseReqIdRef.current !== reqId) return;
        setLatestReleaseInfo(release);
        if (isNewerVersion(currentAppVersion, release.tag)) {
          if (hasNativeShellChrome() && !hasNativeAndroidUpdater) {
            const actionId = await presentNativeAlert({
              title: i18nT('settings.harmonyUpdate.dialogTitle', { tag: release.tag }),
              message: i18nT('settings.harmonyUpdate.dialogMessage', {
                current: currentAppVersion,
                tag: release.tag,
              }),
              actions: [
                { id: 'cancel', title: i18nT('common.cancel'), style: 'cancel' },
                { id: 'open', title: i18nT('settings.harmonyUpdate.openReleases'), style: 'default' },
              ],
            });
            if (actionId === 'open' && releaseReqIdRef.current === reqId) {
              handleOpenReleaseDownload(release);
            }
          }
        } else if (isInstalledPrerelease && targetChannel === 'stable') {
          setPlatformUpdateNotice({
            type: 'info',
            text: i18nT('updateChannel.snapshotWaitingStable', {
              current: currentAppVersion,
            }),
          });
        } else {
          const latestMsg = i18nT('settings.harmonyUpdate.latest', {
            version: currentAppVersion,
          });
          if (!(isNativeHarmonyPlatform() && harmonyShowToast(latestMsg, 2200))) {
            setPlatformUpdateNotice({ type: 'success', text: latestMsg });
          }
        }
      } catch {
        if (!mountedRef.current || releaseReqIdRef.current !== reqId) return;
        void haptics.notifyWarning();
        const errMsg = i18nT('settings.harmonyUpdate.failed');
        if (!(isNativeHarmonyPlatform() && harmonyShowToast(errMsg, 2400))) {
          setPlatformUpdateNotice({ type: 'error', text: errMsg });
        }
      } finally {
        if (mountedRef.current && releaseReqIdRef.current === reqId) {
          setCheckingUpdate(false);
        }
      }
    },
    [
      checkingUpdate,
      updateChannel,
      currentAppVersion,
      isInstalledPrerelease,
      hasNativeAndroidUpdater,
      handleOpenReleaseDownload,
    ],
  );

  const handleChangePlatformUpdateChannel = useCallback(
    async (nextChannel: UpdateChannel) => {
      if (nextChannel === updateChannel) return;
      void haptics.selection();
      releaseReqIdRef.current += 1;
      setUpdateChannel(nextChannel);
      setLatestReleaseInfo(null);
      setPlatformUpdateNotice(null);
      if (
        androidUpdateState.phase !== 'downloading' &&
        androidUpdateState.phase !== 'verifying'
      ) {
        resetAndroidUpdateState();
      }
      try {
        await selfSigningService.saveUpdateChannel(nextChannel);
      } catch {
        // 忽略持久化异常，仍按新通道即时检查
      }
      await resetAutoUpdateOnChannelChange();
      void handleCheckPlatformUpdate(nextChannel);
    },
    [updateChannel, androidUpdateState.phase, handleCheckPlatformUpdate],
  );

  const effectivePlatformRelease = useMemo(() => {
    if (latestReleaseInfo) return latestReleaseInfo;
    if (
      autoUpdateState.availableRelease &&
      isNewerVersion(currentAppVersion, autoUpdateState.availableRelease.tag)
    ) {
      return autoUpdateState.availableRelease;
    }
    return null;
  }, [latestReleaseInfo, autoUpdateState.availableRelease, currentAppVersion]);

  const hasPlatformUpdate = useMemo(
    () =>
      Boolean(
        effectivePlatformRelease &&
          isNewerVersion(currentAppVersion, effectivePlatformRelease.tag),
      ),
    [effectivePlatformRelease, currentAppVersion],
  );

  const platformSnapshotWaitingStable = useMemo(
    () =>
      isInstalledPrerelease &&
      updateChannel === 'stable' &&
      !hasPlatformUpdate &&
      Boolean(effectivePlatformRelease),
    [isInstalledPrerelease, updateChannel, hasPlatformUpdate, effectivePlatformRelease],
  );

  useEffect(() => {
    if (hideIosSigning) {
      if (enteredSubpage === 'signing_update') {
        setEnteredSubpage(null);
      }
      if (dualPaneSelection === 'signing_update') {
        setDualPaneSelection('appearance');
      }
    }
  }, [hideIosSigning, enteredSubpage, dualPaneSelection]);

  return (
    <div
      ref={isDualSettings ? assignScrollRef : undefined}
      onScroll={isDualSettings ? onOverviewScroll : undefined}
      className={
        isDualSettings
          ? 'settings-overview workbench-dual-grid h-full w-full overflow-y-auto overflow-x-hidden overscroll-y-contain bg-[var(--lg-page-bg)] px-4 pb-8 pt-1.5'
          : 'relative h-full w-full overflow-hidden bg-[var(--lg-page-bg)]'
      }
      style={
        isDualSettings
          ? {
              gridTemplateColumns: viewport?.isFoldSquareExpanded
                ? 'minmax(0, 1fr) minmax(0, 1fr)'
                : 'minmax(0, 38fr) minmax(0, 62fr)',
              gap: `${viewport?.creaseGapPx ?? 16}px`,
            }
          : undefined
      }
    >
      <div
        ref={isDualSettings ? undefined : setOverviewNode}
        onScroll={isDualSettings ? undefined : onOverviewScroll}
        aria-hidden={isSinglePaneSubpageOpen ? 'true' : undefined}
        className={
          isDualSettings
            ? 'workbench-dual-pane space-y-6'
            : `settings-overview absolute inset-0 z-[1] overflow-y-auto overflow-x-hidden overscroll-y-contain bg-[var(--lg-page-bg)] space-y-6 px-4 ${
                isAndroidM3
                  ? 'm3-main-content pb-8'
                  : isHarmonyDesign
                    ? 'hm-main-content pb-[calc(6rem+var(--safe-bottom))]'
                    : 'pb-[calc(6.25rem+var(--safe-bottom))]'
              } ${showLargeTitle && !isAndroidM3 ? 'pt-0' : 'pt-1.5'} ${
                isSinglePaneSubpageOpen ? 'will-change-transform' : ''
              }`
        }
        style={
          isSinglePaneSubpageOpen
            ? isAndroidM3
              ? { display: 'block', opacity: 1, visibility: 'visible', pointerEvents: 'none' }
              : {
                  display: 'block',
                  opacity: 1,
                  visibility: 'visible',
                  pointerEvents: 'none',
                  transform: 'translate3d(-24%, 0, 0)',
                }
            : undefined
        }
      >
      {showLargeTitle && !isAndroidM3 && (
        <div
          className={`no-print pb-3 transition-[opacity,transform] duration-200 ${
            isDualSettings ? 'px-1' : '-mx-4 px-5'
          }`}
          style={{
            paddingTop: 'calc(var(--safe-top) + 20px)',
            opacity: isScrolled ? 0 : 1,
            transform: isScrolled ? 'translateY(-4px) scale(0.985)' : 'translateY(0) scale(1)',
            transformOrigin: 'left center',
          }}
        >
          <h1 className="lg-large-title">{t('app.tab.settings')}</h1>
        </div>
      )}
      {configLoadError && (
        <div className="space-y-2.5">
          <NoticeBanner notice={{ type: 'error', text: configLoadError }} />
          <button
            type="button"
            onClick={() => setReloadNonce((n) => n + 1)}
            className="lg-pill-btn min-h-[40px] w-full px-3 text-[14px] font-medium text-[var(--lg-accent)]"
          >
            <RefreshCw className="h-4 w-4" />
            <span>{t('settings.reloadConfig')}</span>
          </button>
        </div>
      )}

      {/* 分组 1：外观与语言 & 打印与 PDF 导出 */}
      <section aria-label={t('settings.group.appAndAppearance')}>
        <h2 className="lg-group-header">{t('settings.group.appAndAppearance')}</h2>
        <div className="lg-inset-group">
          <SettingsIndexRow
            title={t('settings.row.appearance')}
            value={appearanceSummary}
            icon={Palette}
            iconColor="var(--lg-icon-blue)"
            onClick={() => handleOpenSubpage('appearance')}
          />
          <SettingsIndexRow
            title={t('settings.row.printExport')}
            value={pdfFilenameTemplate.replace(/\{(\w+)\}/g, (raw, key: string) =>
              key in PDF_TOKEN_SUMMARY_KEYS
                ? t(PDF_TOKEN_SUMMARY_KEYS[key as keyof typeof PDF_TOKEN_SUMMARY_KEYS])
                : raw,
            )}
            icon={Printer}
            iconColor="var(--lg-icon-orange)"
            onClick={() => handleOpenSubpage('print_export')}
          />
        </div>
      </section>

      {/* 分组 2：AI 模型 & 云端同步 */}
      <section aria-label={t('settings.group.aiAndSync')}>
        <h2 className="lg-group-header">{t('settings.group.aiAndSync')}</h2>
        <div className="lg-inset-group">
          <SettingsIndexRow
            title={t('settings.row.aiModels')}
            value={aiSummary}
            icon={Sparkles}
            iconColor="var(--lg-icon-purple)"
            onClick={() => handleOpenSubpage('ai_models')}
          />
          <SettingsIndexRow
            title={t('settings.row.sync')}
            value={syncSummary}
            icon={Cloud}
            iconColor="var(--lg-icon-teal)"
            onClick={() => handleOpenSubpage('sync')}
          />
        </div>
      </section>

      {/* 分组 3：数据与备份 & 高级与诊断（iOS 端保留「安装签名与更新」） */}
      <section aria-label={t('settings.group.dataAndSystem')}>
        <h2 className="lg-group-header">{t('settings.group.dataAndSystem')}</h2>
        <div className="lg-inset-group">
          <SettingsIndexRow
            title={t('settings.row.dataBackup')}
            value={backupSummary}
            icon={Archive}
            iconColor="var(--lg-icon-green)"
            onClick={() => handleOpenSubpage('data_backup')}
          />
          <SettingsIndexRow
            title={t('settings.row.advanced')}
            value={advancedSummary}
            icon={Wrench}
            iconColor="var(--lg-icon-gray)"
            onClick={() => handleOpenSubpage('advanced')}
          />
          {!hideIosSigning && (
            <SettingsIndexRow
              title={t('settings.row.signingUpdate')}
              value={signingSummary}
              icon={ShieldCheck}
              iconColor="var(--lg-icon-indigo)"
              onClick={() => handleOpenSubpage('signing_update')}
            />
          )}
        </div>
      </section>

      {/* 分组 4（Android / HarmonyOS / Web）：版本与更新 */}
      {!isNativeIOS && (
        <section id="settings-version-update-section" aria-label={t('settings.row.versionUpdate')}>
          <h2 className="lg-group-header">{t('settings.row.versionUpdate')}</h2>
          <div className="lg-inset-group">
            {/* 当前版本 + 手动检测更新（Web 端提供官方 Releases 外链） */}
            <div className="lg-list-row justify-between gap-2 py-3">
              <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                <span className="lg-row-title flex-none">{t('signing.row.version')}</span>
                <span className="font-mono text-[13.5px] font-medium text-[var(--lg-text-secondary)]">
                  v{currentAppVersion}
                </span>
                {isInstalledPrerelease && (
                  <span className="inline-flex items-center rounded-full bg-[var(--lg-orange-soft)] px-2 py-0.5 text-[11px] font-semibold text-[var(--lg-orange)]">
                    {t('updateChannel.snapshotBadge')}
                  </span>
                )}
              </div>
              {isWebPlatform ? (
                <a
                  href={`https://github.com/${GITHUB_REPO}/releases`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="lg-pill-btn min-h-[44px] shrink-0 px-3.5 text-[13px] font-semibold text-[var(--lg-accent)]"
                >
                  <ExternalLink className="h-3.5 w-3.5" />
                  <span>{t('settings.webVersion.openReleases')}</span>
                </a>
              ) : (
                <button
                  type="button"
                  disabled={checkingUpdate}
                  onClick={() => void handleCheckPlatformUpdate()}
                  className={
                    isAndroidM3
                      ? 'm3-btn-text shrink-0'
                      : 'lg-pill-btn min-h-[44px] shrink-0 px-3 text-[12.5px] font-semibold text-[var(--lg-accent)]'
                  }
                >
                  {checkingUpdate ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <RefreshCw className="h-3.5 w-3.5" />
                  )}
                  <span>
                    {checkingUpdate
                      ? t('settings.harmonyUpdate.checking')
                      : t('updateChannel.checkUpdateBtn')}
                  </span>
                </button>
              )}
            </div>

            {!isWebPlatform && (
              <>
                {/* 更新通道：正式版 / 快照版 */}
                <div className="lg-list-row flex-col items-stretch gap-2 py-3.5">
                  <span className="text-[15px] font-medium text-[var(--lg-text)]">
                    {t('updateChannel.label')}
                  </span>
                  <LiquidSegmented<UpdateChannel>
                    ariaLabel={t('updateChannel.aria')}
                    size="sm"
                    value={updateChannel}
                    onChange={(next) => void handleChangePlatformUpdateChannel(next)}
                    options={[
                      {
                        value: 'stable',
                        label: t('updateChannel.stable'),
                        disabled: checkingUpdate,
                      },
                      {
                        value: 'snapshot',
                        label: t('updateChannel.snapshot'),
                        disabled: checkingUpdate,
                      },
                    ]}
                  />
                  <p className="text-[12px] leading-snug text-[var(--lg-text-secondary)]">
                    {t('updateChannel.desc')}
                  </p>
                </div>

                {/* 启动时自动静默检查更新 */}
                <div className="lg-list-row justify-between gap-3 py-3">
                  <span className="lg-row-title">{t('autoUpdate.settings.autoCheckOnLaunch')}</span>
                  <PlatformSwitch
                    checked={autoUpdateState.autoCheckOnLaunch}
                    onChange={(checked) => void setAutoCheckOnLaunch(checked)}
                    ariaLabel={t('autoUpdate.settings.autoCheckOnLaunch')}
                  />
                </div>

                {/* 检测到更新结果（Android 原生支持应用内安全下载安装；其他端跳转官方发布页） */}
                {effectivePlatformRelease && hasPlatformUpdate && (() => {
                  const release = effectivePlatformRelease;
                  const sizeMb = release.size > 0 ? (release.size / (1024 * 1024)).toFixed(1) : null;
                  const isActiveForRelease =
                    hasNativeAndroidUpdater &&
                    androidUpdateState.targetRelease?.tag === release.tag &&
                    androidUpdateState.phase !== 'idle';
                  const readyForInApp = isReleaseReadyForAndroidInAppUpdate(release);
                  const downloadedMb = (androidUpdateState.downloadedBytes / (1024 * 1024)).toFixed(1);
                  const totalMb =
                    androidUpdateState.totalBytes > 0
                      ? (androidUpdateState.totalBytes / (1024 * 1024)).toFixed(1)
                      : sizeMb;

                  return (
                    <div className="lg-list-row flex-col items-stretch gap-3 py-3.5">
                      <div className="flex flex-wrap items-start justify-between gap-2.5">
                        <div className="min-w-0 space-y-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="font-mono text-[14px] font-semibold text-[var(--lg-text)]">
                              {release.tag}
                            </span>
                            <span className="lg-tag" data-tone="accent">
                              <Sparkles className="h-3 w-3" />
                              {t('signing.tagNew')}
                            </span>
                            {release.isPrerelease && (
                              <span className="inline-flex items-center rounded-full bg-[var(--lg-orange-soft)] px-2 py-0.5 text-[11px] font-semibold text-[var(--lg-orange)]">
                                {t('updateChannel.snapshotBadge')}
                              </span>
                            )}
                          </div>
                          <p className="text-[12.5px] leading-snug text-[var(--lg-text-secondary)] tabular-nums">
                            {sizeMb
                              ? t('androidUpdate.releaseSummary', { tag: release.tag, size: sizeMb })
                              : t('androidUpdate.releaseSummaryNoSize', { tag: release.tag })}
                          </p>
                        </div>

                        {!hasNativeAndroidUpdater && (
                          <div className="flex flex-wrap items-center gap-2">
                            {isNativeHarmonyPlatform() &&
                            release.downloadUrl &&
                            isOfficialGitHubUrl(release.downloadUrl) &&
                            release.assetName.toLowerCase().endsWith('.hap') ? (
                              <>
                                <button
                                  type="button"
                                  disabled={checkingUpdate}
                                  onClick={() => handleOpenHarmonyHapDownload(release)}
                                  className="lg-primary-pill min-h-[44px] shrink-0 px-3.5 text-[13px] font-semibold"
                                >
                                  <Download className="h-3.5 w-3.5" />
                                  <span>{t('settings.harmonyUpdate.downloadHap')}</span>
                                </button>
                                <button
                                  type="button"
                                  disabled={checkingUpdate}
                                  onClick={() => handleOpenReleaseDownload(release)}
                                  className="lg-pill-btn min-h-[44px] shrink-0 px-3 text-[12.5px] font-medium text-[var(--lg-text-secondary)]"
                                >
                                  <ExternalLink className="h-3.5 w-3.5" />
                                  <span>{t('settings.harmonyUpdate.openReleases')}</span>
                                </button>
                              </>
                            ) : (
                              <button
                                type="button"
                                disabled={checkingUpdate}
                                onClick={() => handleOpenReleaseDownload(release)}
                                className="lg-primary-pill min-h-[44px] shrink-0 px-3.5 text-[13px] font-semibold"
                              >
                                <ExternalLink className="h-3.5 w-3.5" />
                                <span>{t('settings.harmonyUpdate.openReleases')}</span>
                              </button>
                            )}
                          </div>
                        )}
                      </div>

                      {!hasNativeAndroidUpdater &&
                        isNativeHarmonyPlatform() &&
                        (release.notes?.trim() || (release.sha256Official && release.sha256)) && (
                          <div className="space-y-2 rounded-xl bg-[var(--lg-surface-secondary)]/70 p-3 text-[12px] text-[var(--lg-text-secondary)]">
                            {release.notes?.trim() && (
                              <div className="space-y-1">
                                <div className="font-semibold text-[var(--lg-text)]">
                                  {t('settings.harmonyUpdate.releaseNotes')}
                                </div>
                                <p className="whitespace-pre-line break-words leading-relaxed">
                                  {release.notes.trim().slice(0, 600)}
                                </p>
                              </div>
                            )}
                            {release.sha256Official && release.sha256 && (
                              <div className="space-y-1">
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                  <span className="font-semibold text-[var(--lg-text)]">
                                    {t('settings.harmonyUpdate.sha256Label')}
                                  </span>
                                  <button
                                    type="button"
                                    onClick={() => void handleCopyReleaseSha256(release.sha256!)}
                                    className="inline-flex min-h-[32px] items-center gap-1 rounded-full bg-[var(--lg-accent-soft)] px-2.5 text-[11.5px] font-semibold text-[var(--lg-accent)] active:opacity-70"
                                  >
                                    <Copy className="h-3 w-3" />
                                    <span>{t('settings.harmonyUpdate.copySha256')}</span>
                                  </button>
                                </div>
                                <code className="block break-all font-mono text-[11px] leading-snug text-[var(--lg-text-secondary)]">
                                  {release.sha256}
                                </code>
                              </div>
                            )}
                          </div>
                        )}

                      {hasNativeAndroidUpdater && (
                        <div className="space-y-2.5">
                          {(!isActiveForRelease || androidUpdateState.phase === 'cancelled') && (
                            <>
                              {isActiveForRelease && androidUpdateState.phase === 'cancelled' && (
                                <p className="text-[12.5px] text-[var(--lg-text-secondary)]">
                                  {t('androidUpdate.cancelled')}
                                </p>
                              )}
                              {!readyForInApp ? (
                                <div className="space-y-2">
                                  <NoticeBanner
                                    notice={{ type: 'error', text: t('androidUpdate.missingChecksum') }}
                                  />
                                  <button
                                    type="button"
                                    onClick={() => handleOpenReleaseDownload(release)}
                                    className={
                                      isAndroidM3
                                        ? 'm3-btn-text min-h-[44px]'
                                        : 'lg-pill-btn min-h-[44px] px-3.5 text-[13px] font-semibold text-[var(--lg-accent)]'
                                    }
                                  >
                                    <ExternalLink className="h-3.5 w-3.5" />
                                    <span>{t('settings.harmonyUpdate.openReleases')}</span>
                                  </button>
                                </div>
                              ) : (
                                <div className="flex flex-wrap items-center gap-2">
                                  <button
                                    type="button"
                                    disabled={checkingUpdate}
                                    onClick={() => {
                                      void haptics.impactMedium();
                                      void startAndroidInAppUpdate(release);
                                    }}
                                    className={
                                      isAndroidM3
                                        ? 'm3-btn-filled min-h-[44px] px-4'
                                        : 'lg-primary-pill min-h-[44px] px-4 text-[13px] font-semibold'
                                    }
                                  >
                                    <Download className="h-4 w-4" />
                                    <span>{t('androidUpdate.updateNow')}</span>
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => handleOpenReleaseDownload(release)}
                                    className={
                                      isAndroidM3
                                        ? 'm3-btn-text min-h-[44px]'
                                        : 'lg-pill-btn min-h-[44px] px-3 text-[12.5px] font-medium text-[var(--lg-text-secondary)]'
                                    }
                                  >
                                    <ExternalLink className="h-3.5 w-3.5" />
                                    <span>{t('settings.harmonyUpdate.openReleases')}</span>
                                  </button>
                                </div>
                              )}
                            </>
                          )}

                          {isActiveForRelease &&
                            (androidUpdateState.phase === 'downloading' ||
                              androidUpdateState.phase === 'verifying') && (
                              <div className="space-y-2">
                                <div className="flex items-center justify-between gap-2 text-[12.5px] tabular-nums">
                                  <span className="font-medium text-[var(--lg-text)]">
                                    {androidUpdateState.phase === 'verifying'
                                      ? t('androidUpdate.verifying')
                                      : t('androidUpdate.downloading', {
                                          percent: androidUpdateState.percent,
                                        })}
                                  </span>
                                  <span className="text-[var(--lg-text-secondary)]">
                                    {totalMb
                                      ? t('androidUpdate.progressBytes', {
                                          downloaded: downloadedMb,
                                          total: totalMb,
                                        })
                                      : t('androidUpdate.downloadedOnly', {
                                          downloaded: downloadedMb,
                                        })}
                                  </span>
                                </div>
                                <div
                                  role="progressbar"
                                  aria-valuenow={androidUpdateState.percent}
                                  aria-valuemin={0}
                                  aria-valuemax={100}
                                  aria-label={t('androidUpdate.downloading', {
                                    percent: androidUpdateState.percent,
                                  })}
                                  className="h-2 w-full overflow-hidden rounded-full bg-[var(--lg-surface-secondary)]"
                                >
                                  <div
                                    className="h-full rounded-full bg-[var(--lg-accent)] transition-[width] duration-150"
                                    style={{
                                      width: `${Math.max(
                                        androidUpdateState.phase === 'verifying' ? 100 : 2,
                                        Math.min(100, androidUpdateState.percent),
                                      )}%`,
                                    }}
                                  />
                                </div>
                                <div className="flex justify-end">
                                  <button
                                    type="button"
                                    onClick={() => {
                                      void haptics.impactLight();
                                      void cancelAndroidUpdate();
                                    }}
                                    className={
                                      isAndroidM3
                                        ? 'm3-btn-text min-h-[40px]'
                                        : 'lg-pill-btn min-h-[40px] px-3 text-[12.5px] font-medium text-[var(--lg-text-secondary)]'
                                    }
                                  >
                                    {t('androidUpdate.cancel')}
                                  </button>
                                </div>
                              </div>
                            )}

                          {isActiveForRelease && androidUpdateState.phase === 'permission_required' && (
                            <div className="space-y-2.5">
                              <p className="text-[13px] font-semibold text-[var(--lg-text)]">
                                {t('androidUpdate.permissionRequiredTitle')}
                              </p>
                              <NoticeBanner
                                notice={{
                                  type: 'info',
                                  text:
                                    androidUpdateState.errorMessage ||
                                    t('androidUpdate.permissionRequiredDesc'),
                                }}
                              />
                              <div className="flex flex-wrap items-center gap-2">
                                <button
                                  type="button"
                                  onClick={() => {
                                    void haptics.impactMedium();
                                    void requestUnknownSourcesAndInstall();
                                  }}
                                  className={
                                    isAndroidM3
                                      ? 'm3-btn-filled min-h-[44px] px-4'
                                      : 'lg-primary-pill min-h-[44px] px-4 text-[13px] font-semibold'
                                  }
                                >
                                  {t('androidUpdate.authorizeAndInstall')}
                                </button>
                                <button
                                  type="button"
                                  onClick={() => {
                                    void haptics.impactLight();
                                    resetAndroidUpdateState();
                                  }}
                                  className={
                                    isAndroidM3
                                      ? 'm3-btn-text min-h-[44px]'
                                      : 'lg-pill-btn min-h-[44px] px-3 text-[12.5px] font-medium text-[var(--lg-text-secondary)]'
                                  }
                                >
                                  {t('androidUpdate.cancel')}
                                </button>
                              </div>
                            </div>
                          )}

                          {isActiveForRelease && androidUpdateState.phase === 'installing' && (
                            <div className="space-y-2.5">
                              <NoticeBanner
                                notice={{ type: 'success', text: t('androidUpdate.installing') }}
                              />
                              <div className="flex flex-wrap items-center gap-2">
                                <button
                                  type="button"
                                  onClick={() => {
                                    void haptics.impactLight();
                                    void requestUnknownSourcesAndInstall();
                                  }}
                                  className={
                                    isAndroidM3
                                      ? 'm3-btn-text min-h-[44px]'
                                      : 'lg-pill-btn min-h-[44px] px-3.5 text-[13px] font-semibold text-[var(--lg-accent)]'
                                  }
                                >
                                  {t('androidUpdate.openInstallerAgain')}
                                </button>
                                <button
                                  type="button"
                                  onClick={() => handleOpenReleaseDownload(release)}
                                  className={
                                    isAndroidM3
                                      ? 'm3-btn-text min-h-[44px]'
                                      : 'lg-pill-btn min-h-[44px] px-3 text-[12.5px] font-medium text-[var(--lg-text-secondary)]'
                                  }
                                >
                                  <ExternalLink className="h-3.5 w-3.5" />
                                  <span>{t('settings.harmonyUpdate.openReleases')}</span>
                                </button>
                              </div>
                            </div>
                          )}

                          {isActiveForRelease && androidUpdateState.phase === 'error' && (
                            <div className="space-y-2.5">
                              <NoticeBanner
                                notice={{
                                  type: 'error',
                                  text:
                                    androidUpdateState.errorMessage ||
                                    t('androidUpdate.downloadFailed'),
                                }}
                              />
                              <div className="flex flex-wrap items-center gap-2">
                                {readyForInApp && (
                                  <button
                                    type="button"
                                    onClick={() => {
                                      void haptics.impactMedium();
                                      void retryAndroidUpdate();
                                    }}
                                    className={
                                      isAndroidM3
                                        ? 'm3-btn-filled min-h-[44px] px-4'
                                        : 'lg-primary-pill min-h-[44px] px-4 text-[13px] font-semibold'
                                    }
                                  >
                                    <RefreshCw className="h-3.5 w-3.5" />
                                    <span>{t('androidUpdate.retry')}</span>
                                  </button>
                                )}
                                <button
                                  type="button"
                                  onClick={() => handleOpenReleaseDownload(release)}
                                  className={
                                    isAndroidM3
                                      ? 'm3-btn-text min-h-[44px]'
                                      : 'lg-pill-btn min-h-[44px] px-3 text-[12.5px] font-medium text-[var(--lg-text-secondary)]'
                                  }
                                >
                                  <ExternalLink className="h-3.5 w-3.5" />
                                  <span>{t('settings.harmonyUpdate.openReleases')}</span>
                                </button>
                              </div>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })()}

                {/* 当前运行快照版且切回正式版通道、暂无更高正式版时的明确提示 */}
                {platformSnapshotWaitingStable && (
                  <div className="lg-list-row py-2.5">
                    <p className="text-[12.5px] leading-relaxed text-[var(--lg-text-secondary)]">
                      {t('updateChannel.snapshotWaitingStable', {
                        current: currentAppVersion,
                      })}
                    </p>
                  </div>
                )}
              </>
            )}
          </div>

          {!isWebPlatform && platformUpdateNotice && !platformSnapshotWaitingStable && (
            <div className="mt-2.5">
              <NoticeBanner notice={platformUpdateNotice} />
            </div>
          )}
        </section>
      )}

      {/* 页脚：应用名与版本号，安静收尾 */}
      {!isAndroidM3 && (
        <p className="lg-meta pt-2 text-center text-[var(--lg-text-tertiary)]">
          {t('app.name')} · v{currentAppVersion}
        </p>
      )}
      </div>

      {isSinglePaneSubpageOpen && !isAndroidM3 && (
        <div
          ref={overviewScrimRef}
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 z-[27] bg-black will-change-[opacity]"
          style={{ opacity: 0.28 }}
        />
      )}

      <SettingsDualPaneContext.Provider value={isDualSettings}>
      <SwipeBackUnderlayContext.Provider value={isDualSettings ? null : swipeBackUnderlayCtx}>
      <div className={isDualSettings ? 'workbench-dual-pane workbench-dual-pane-sticky' : ''}>
      {/* ==================== 原生风格二级子页 ==================== */}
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

      {activeSubpage === 'print_export' && (
        <PrintExportSubpage onBack={handleCloseSubpage} />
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

      {!hideIosSigning && activeSubpage === 'signing_update' && (
        <Suspense fallback={null}>
          <SigningUpdateSubpage onBack={handleCloseSubpage} />
        </Suspense>
      )}
      </div>

      <ModalShell
        open={Boolean(pendingZipConfirm)}
        role="alertdialog"
        ariaLabelledBy="zip-missing-blobs-title"
        usePortal
        backdropClassName={`no-print fixed inset-0 z-[70] flex items-center justify-center p-4 ${
          isAndroidM3 ? 'm3-sheet-backdrop' : 'bg-black/45 backdrop-blur-sm'
        }`}
        className={
          isAndroidM3
            ? 'm3-dialog w-full max-w-[340px] p-6'
            : 'lg-popover w-full max-w-[330px] overflow-hidden'
        }
        onClose={() => {
          setPendingZipConfirm(null);
          setBackupNotice({
            type: 'info',
            text: i18nT('dataBackup.missingBlobs.cancelled'),
          });
        }}
      >
        {pendingZipConfirm &&
          (isAndroidM3 ? (
            <>
              <h3
                id="zip-missing-blobs-title"
                className="text-[20px] font-medium leading-7 text-[var(--md-sys-color-on-surface)]"
              >
                {t('dataBackup.missingBlobs.title')}
              </h3>
              <p className="mt-3 text-[14px] leading-5 text-[var(--md-sys-color-on-surface-variant)] tabular-nums">
                {pendingZipConfirm.message}
              </p>
              <div className="mt-6 flex flex-wrap items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => {
                    void haptics.impactLight();
                    setPendingZipConfirm(null);
                    setBackupNotice({
                      type: 'info',
                      text: i18nT('dataBackup.missingBlobs.cancelled'),
                    });
                  }}
                  className="m3-btn-text"
                >
                  {t('dataBackup.missingBlobs.cancel')}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    void haptics.impactMedium();
                    const file = pendingZipConfirm.file;
                    setPendingZipConfirm(null);
                    void executeZipImport(file, true);
                  }}
                  className="m3-btn-filled px-4"
                >
                  {t('dataBackup.missingBlobs.proceed')}
                </button>
              </div>
            </>
          ) : (
            <>
              <div className="space-y-2 px-5 pb-4 pt-5 text-center">
                <h3
                  id="zip-missing-blobs-title"
                  className="text-[17px] font-semibold text-[var(--lg-text)]"
                >
                  {t('dataBackup.missingBlobs.title')}
                </h3>
                <p className="text-[13px] leading-relaxed text-[var(--lg-text-secondary)] tabular-nums">
                  {pendingZipConfirm.message}
                </p>
              </div>
              <div className="flex flex-col border-t border-[var(--lg-separator)]">
                <button
                  type="button"
                  onClick={() => {
                    void haptics.impactMedium();
                    const file = pendingZipConfirm.file;
                    setPendingZipConfirm(null);
                    void executeZipImport(file, true);
                  }}
                  className="min-h-[46px] border-b border-[var(--lg-separator)] px-4 text-[15px] font-semibold text-[var(--lg-accent)] active:bg-[var(--lg-surface-secondary)]"
                >
                  {t('dataBackup.missingBlobs.proceed')}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    void haptics.impactLight();
                    setPendingZipConfirm(null);
                    setBackupNotice({
                      type: 'info',
                      text: i18nT('dataBackup.missingBlobs.cancelled'),
                    });
                  }}
                  className="min-h-[46px] px-4 text-[15px] font-medium text-[var(--lg-text-secondary)] active:bg-[var(--lg-surface-secondary)]"
                >
                  {t('dataBackup.missingBlobs.cancel')}
                </button>
              </div>
            </>
          ))}
      </ModalShell>
      </SwipeBackUnderlayContext.Provider>
      </SettingsDualPaneContext.Provider>
    </div>
  );
}
