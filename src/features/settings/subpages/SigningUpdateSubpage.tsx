import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Download,
  FileKey2,
  FolderOpen,
  KeyRound,
  Link2,
  Loader2,
  LogOut,
  Package,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Trash2,
  Wifi,
} from 'lucide-react';
import { isNativeIOSPlatform } from 'native-ios-kit';
import { FriendlyErrorBanner } from '../../../components/FriendlyErrorBanner';
import { LiquidSegmented } from '../../../components/LiquidSegmented';
import { PlatformSwitch } from '../../../components/PlatformSwitch';
import { DEFAULT_SELF_SIGNING_CONFIG } from '../../../db';
import {
  resetAutoUpdateOnChannelChange,
  setAutoCheckOnLaunch,
  useAutoUpdateState,
} from '../../../services/update/autoUpdateChecker';
import { t as i18nT, useI18n } from '../../../i18n';
import type {
  InstalledThirdPartyAppRecord,
  SelfSigningConfig,
  UpdateChannel,
} from '../../../types/schema';
import {
  EXPIRY_URGENT_SECONDS,
  getCurrentAppVersion,
  getSigningRuntimeSnapshot,
  isAppIdLimitError,
  isNewerVersion,
  isPrereleaseVersion,
  normalizeVersionTag,
  resolveEffectiveInstalledVersion,
  selfSigningService,
  setSigningRuntime,
  subscribeSigningRuntime,
  validateAnisetteUrl,
  validateHttpsMirrorUrl,
  validateLoopbackIp,
  type AppReleaseInfo,
  type SigningRuntimeSnapshot,
} from '../../../services/update/selfSigningService';
import {
  SIGNING_STATUS_CHANGED_EVENT,
  type SigningStatusChangedDetail,
} from '../../../components/SelfSigningGlobalOverlays';
import { haptics } from '../../../utils/haptics';
import { useIsTabActive } from '../../../utils/tabActive';
import {
  presentNativeAlert,
  type LoopbackCheckResult,
  type PickLocalIpaResult,
  type SigningStatusResult,
} from '../../../utils/nativeIOSKit';
import { formatBytes, NoticeBanner, SubpageShell, type StatusNotice } from './shared';

type StagedLocalIpaPreview = Extract<PickLocalIpaResult, { cancelled: false }>;

export interface SigningUpdateSubpageProps {
  onBack: () => void;
}

function formatExpiryDate(unixSec: number | null): string {
  if (!unixSec || unixSec <= 0) return i18nT('signing.noProfileDetected');
  const d = new Date(unixSec * 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatCountdown(remainingSec: number | null): string {
  if (remainingSec === null) return '';
  if (remainingSec <= 0) return i18nT('signing.expired');
  const days = Math.floor(remainingSec / 86400);
  const hours = Math.floor((remainingSec % 86400) / 3600);
  const minutes = Math.floor((remainingSec % 3600) / 60);
  if (days > 0) {
    return i18nT('signing.countdownDaysHoursMin', { days, hours, minutes });
  }
  if (hours > 0) {
    return i18nT('signing.countdownHours', { hours, minutes });
  }
  return i18nT('signing.countdownMinutes', { minutes: Math.max(1, minutes) });
}

export function SigningUpdateSubpage({ onBack }: SigningUpdateSubpageProps) {
  const { t } = useI18n();
  const isNativeIOS = isNativeIOSPlatform();
  const isTabActive = useIsTabActive();
  const mountedRef = useRef(true);

  const [config, setConfig] = useState<SelfSigningConfig>({ ...DEFAULT_SELF_SIGNING_CONFIG });
  const [configLoaded, setConfigLoaded] = useState(false);

  const [status, setStatus] = useState<SigningStatusResult | null>(null);
  const [statusLoading, setStatusLoading] = useState(true);
  const [nowSec, setNowSec] = useState(() => Math.floor(Date.now() / 1000));

  const [updateChannel, setUpdateChannel] = useState<UpdateChannel>(() =>
    isPrereleaseVersion(getCurrentAppVersion()) ? 'snapshot' : 'stable',
  );
  const [latestRelease, setLatestRelease] = useState<AppReleaseInfo | null>(null);
  const [checkingRelease, setCheckingRelease] = useState(false);
  const [releaseError, setReleaseError] = useState<string | null>(null);
  const releaseReqIdRef = useRef(0);
  const autoUpdateState = useAutoUpdateState();

  const [notice, setNotice] = useState<StatusNotice | null>(null);
  const [appIdLimitFallback, setAppIdLimitFallback] = useState<
    'update' | 'renew' | 'local_self' | null
  >(null);

  // 模块级共享任务运行态（退出再进入子页仍可实时同步进度与互斥状态）
  const [runtimeSnap, setRuntimeSnap] = useState<SigningRuntimeSnapshot>(() =>
    getSigningRuntimeSnapshot(),
  );
  useEffect(() => {
    const sync = () => setRuntimeSnap(getSigningRuntimeSnapshot());
    const unsub = subscribeSigningRuntime(sync);
    sync();
    return unsub;
  }, []);
  const { activeTask, renewingAppId, progress } = runtimeSnap;

  // 本地 IPA 选择与第三方已安装应用管理状态
  const [pickingLocalIpa, setPickingLocalIpa] = useState(false);
  const [pickedIpa, setPickedIpa] = useState<StagedLocalIpaPreview | null>(null);
  const [removeExtensionsOpt, setRemoveExtensionsOpt] = useState(true);
  const [cacheForRenewalOpt, setCacheForRenewalOpt] = useState(true);
  const [installedThirdPartyApps, setInstalledThirdPartyApps] = useState<
    InstalledThirdPartyAppRecord[]
  >([]);
  const activeStagedPathRef = useRef<string | null>(null);

  // Apple 账号登录状态（2FA 与 DeepLink 配对确认已提升至 App.tsx 根级浮层）
  const [appleIdInput, setAppleIdInput] = useState('');
  const [passwordInput, setPasswordInput] = useState('');
  const [authBusy, setAuthBusy] = useState(false);

  // 高级设置状态
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [loopbackChecking, setLoopbackChecking] = useState(false);
  const [loopbackResult, setLoopbackResult] = useState<LoopbackCheckResult | null>(null);
  const [pairingSchemeInput, setPairingSchemeInput] = useState('');
  const [pairingImporting, setPairingImporting] = useState(false);
  const [anisetteDraft, setAnisetteDraft] = useState(DEFAULT_SELF_SIGNING_CONFIG.anisetteUrl);
  const [mirrorDraft, setMirrorDraft] = useState('');
  const [loopbackIpDraft, setLoopbackIpDraft] = useState(DEFAULT_SELF_SIGNING_CONFIG.loopbackIp);
  const [savingAdvanced, setSavingAdvanced] = useState(false);
  const [resettingAnisetteCache, setResettingAnisetteCache] = useState(false);

  const refreshStatus = useCallback(async () => {
    if (mountedRef.current) {
      setStatusLoading(true);
    }
    try {
      const next = await selfSigningService.getStatus();
      if (mountedRef.current) {
        setStatus(next);
      }
      return next;
    } catch (err) {
      if (mountedRef.current) {
        setNotice({
          type: 'error',
          text: err instanceof Error ? err.message : i18nT('signing.notice.statusLoadFailed'),
        });
      }
      return null;
    } finally {
      if (mountedRef.current) {
        setStatusLoading(false);
      }
    }
  }, []);

  const refreshLatestRelease = useCallback(
    async (mirrorUrl: string, force = false, channelOverride?: UpdateChannel) => {
      const reqId = ++releaseReqIdRef.current;
      if (mountedRef.current) {
        setCheckingRelease(true);
        setReleaseError(null);
      }
      try {
        const rel = await selfSigningService.fetchLatestRelease(mirrorUrl, force, {
          channel: channelOverride,
          platform: 'ios',
        });
        if (mountedRef.current && releaseReqIdRef.current === reqId) {
          setLatestRelease(rel);
        }
        return rel;
      } catch (err) {
        if (mountedRef.current && releaseReqIdRef.current === reqId) {
          setLatestRelease(null);
          setReleaseError(
            err instanceof Error ? err.message : i18nT('signing.notice.releaseCheckFailed'),
          );
        }
        return null;
      } finally {
        if (mountedRef.current && releaseReqIdRef.current === reqId) {
          setCheckingRelease(false);
        }
      }
    },
    [],
  );

  // 初始加载配置、更新通道、签名状态、第三方已安装应用列表与 GitHub 最新版本，并在满足到期前 3 天条件时静默自动准备（绝不自动安装）
  useEffect(() => {
    mountedRef.current = true;
    let active = true;
    selfSigningService.ensureForegroundAutoPrepareListener();

    void (async () => {
      try {
        const [loadedCfg, loadedChannel, thirdPartyList] = await Promise.all([
          selfSigningService.getConfig(),
          selfSigningService.getUpdateChannel(),
          selfSigningService.getInstalledThirdPartyApps(),
        ]);
        if (!active) return;
        setConfig(loadedCfg);
        setUpdateChannel(loadedChannel);
        setAnisetteDraft(loadedCfg.anisetteUrl);
        setMirrorDraft(loadedCfg.githubMirror);
        setLoopbackIpDraft(loadedCfg.loopbackIp);
        setInstalledThirdPartyApps(thirdPartyList);
        setConfigLoaded(true);

        const [nextStatus, nextRel] = await Promise.all([
          refreshStatus(),
          refreshLatestRelease(loadedCfg.githubMirror, false, loadedChannel),
        ]);
        if (!active) return;

        if (isNativeIOS && nextStatus) {
          if (loadedCfg.expiryReminderEnabled && nextStatus.expiresAtUnix) {
            void selfSigningService.scheduleExpiryReminder(nextStatus.expiresAtUnix).catch(() => undefined);
          }
          if (loadedCfg.autoPrepareEnabled) {
            const prepared = await selfSigningService.maybeRunAutoPrepareOnForeground({
              latestRelease: nextRel,
            });
            if (active && prepared) {
              await refreshStatus();
            }
          }
        }
      } catch (err) {
        if (!active) return;
        setConfigLoaded(true);
        setNotice({
          type: 'error',
          text: err instanceof Error ? err.message : i18nT('signing.notice.statusLoadFailed'),
        });
      }
    })();

    return () => {
      active = false;
      mountedRef.current = false;
      // 仅在未进入 local_ipa 签名安装流程时清理未使用的暂存 IPA，避免离开子页误删正在签名的本地包
      const leftover = activeStagedPathRef.current;
      if (leftover && getSigningRuntimeSnapshot().activeTask !== 'local_ipa') {
        void selfSigningService.discardStagedIpa(leftover).catch(() => undefined);
      }
    };
  }, [isNativeIOS, refreshLatestRelease, refreshStatus]);

  // 实时倒计时刷新（每 30 秒更新一次显示，仅在当前 Tab 激活时运行）
  useEffect(() => {
    if (!isTabActive) return;
    setNowSec(Math.floor(Date.now() / 1000));
    const timer = setInterval(() => {
      setNowSec(Math.floor(Date.now() / 1000));
    }, 30_000);
    return () => clearInterval(timer);
  }, [isTabActive]);

  // 监听 App 根级浮层完成的配对文件导入事件，实时刷新当前子页状态
  useEffect(() => {
    const handleStatusChanged = (event: Event) => {
      if (!mountedRef.current) return;
      const custom = event as CustomEvent<SigningStatusChangedDetail | undefined>;
      if (custom.detail?.notice) {
        setNotice(custom.detail.notice);
      }
      void refreshStatus();
    };
    window.addEventListener(SIGNING_STATUS_CHANGED_EVENT, handleStatusChanged);
    return () => {
      window.removeEventListener(SIGNING_STATUS_CHANGED_EVENT, handleStatusChanged);
    };
  }, [refreshStatus]);

  const liveRemainingSeconds = useMemo(() => {
    if (!status?.isProvisioned || !status.expiresAtUnix) return null;
    return Math.max(0, status.expiresAtUnix - nowSec);
  }, [status, nowSec]);

  const isExpiryUrgent =
    liveRemainingSeconds !== null && liveRemainingSeconds <= EXPIRY_URGENT_SECONDS;

  const effectiveInstalledVersion = useMemo(
    () => resolveEffectiveInstalledVersion(status?.appVersion),
    [status?.appVersion],
  );
  const isInstalledPrerelease = useMemo(
    () => isPrereleaseVersion(effectiveInstalledVersion),
    [effectiveInstalledVersion],
  );

  const hasUpdate = useMemo(() => {
    if (!latestRelease) return false;
    return isNewerVersion(effectiveInstalledVersion, latestRelease.tag);
  }, [effectiveInstalledVersion, latestRelease]);

  const snapshotWaitingForStable = useMemo(
    () =>
      isInstalledPrerelease &&
      updateChannel === 'stable' &&
      !hasUpdate &&
      Boolean(latestRelease),
    [isInstalledPrerelease, updateChannel, hasUpdate, latestRelease],
  );

  const preparedMatchesUpdate = useMemo(() => {
    if (!status?.hasPreparedPackage || !status.preparedPackage || !latestRelease) return false;
    return (
      normalizeVersionTag(status.preparedPackage.version) ===
      normalizeVersionTag(latestRelease.tag)
    );
  }, [status, latestRelease]);

  const handleChangeUpdateChannel = async (nextChannel: UpdateChannel) => {
    if (nextChannel === updateChannel) return;
    void haptics.selection();
    releaseReqIdRef.current += 1;
    setUpdateChannel(nextChannel);
    setLatestRelease(null);
    setReleaseError(null);
    setNotice(null);
    try {
      await selfSigningService.saveUpdateChannel(nextChannel);
    } catch {
      // 忽略持久化异常，仍按新通道即时检查
    }
    await resetAutoUpdateOnChannelChange();
    void refreshLatestRelease(config.githubMirror, true, nextChannel);
  };

  const isBusy = activeTask !== 'none' || authBusy;

  const handleToggleConfigFlag = async (patch: Partial<SelfSigningConfig>) => {
    void haptics.selection();
    const prev = config;
    const next: SelfSigningConfig = { ...prev, ...patch };
    setConfig(next);
    try {
      await selfSigningService.saveConfig(next);
      if (patch.expiryReminderEnabled && isNativeIOS && status?.expiresAtUnix) {
        const res = await selfSigningService.scheduleExpiryReminder(status.expiresAtUnix);
        if (!mountedRef.current) return;
        setNotice({
          type: res.authorized ? 'success' : 'info',
          text: res.authorized
            ? i18nT('signing.notice.reminderScheduled', { count: res.scheduledCount })
            : i18nT('signing.notice.reminderDenied'),
        });
      }
    } catch (err) {
      if (!mountedRef.current) return;
      setConfig(prev);
      setNotice({
        type: 'error',
        text:
          err instanceof Error
            ? i18nT('signing.notice.flagSaveFailed', { error: err.message })
            : i18nT('signing.notice.flagSaveFailedGeneric'),
      });
    }
  };

  const handleSignIn = async (e: FormEvent) => {
    e.preventDefault();
    if (!isNativeIOS || isBusy) return;
    const trimmedEmail = appleIdInput.trim();
    if (trimmedEmail !== appleIdInput) {
      setAppleIdInput(trimmedEmail);
    }
    if (!trimmedEmail || !passwordInput) {
      setNotice({ type: 'error', text: i18nT('signing.notice.needAppleIdPass') });
      return;
    }
    setAuthBusy(true);
    setNotice(null);
    try {
      const res = await selfSigningService.signIn({
        appleId: trimmedEmail,
        password: passwordInput,
        anisetteUrl: config.anisetteUrl,
        saveCredentials: true,
      });
      if (!mountedRef.current) return;
      setPasswordInput('');
      setNotice({
        type: 'success',
        text: i18nT('signing.notice.signedInKeychain', {
          appleId: res.appleId ?? trimmedEmail,
        }),
      });
      await refreshStatus();
    } catch (err) {
      if (mountedRef.current) {
        setNotice({
          type: 'error',
          text: err instanceof Error ? err.message : i18nT('signing.notice.signInFailed'),
        });
      }
    } finally {
      if (mountedRef.current) {
        setPasswordInput('');
        setAuthBusy(false);
      }
    }
  };

  const handleSignOut = async () => {
    if (!isNativeIOS || isBusy) return;
    const actionId = await presentNativeAlert({
      title: i18nT('signing.notice.signOutConfirmTitle'),
      message: i18nT('signing.notice.signOutConfirmMsg'),
      actions: [
        { id: 'cancel', title: i18nT('common.cancel'), style: 'cancel' },
        { id: 'signout', title: i18nT('signing.notice.signOutBtn'), style: 'destructive' },
      ],
    });
    if (actionId !== 'signout' || !mountedRef.current) return;

    setAuthBusy(true);
    setNotice(null);
    try {
      await selfSigningService.signOut();
      if (!mountedRef.current) return;
      setNotice({ type: 'info', text: i18nT('signing.notice.signedOut') });
      await refreshStatus();
    } catch (err) {
      if (mountedRef.current) {
        setNotice({
          type: 'error',
          text: err instanceof Error ? err.message : i18nT('signing.notice.signOutFailed'),
        });
      }
    } finally {
      if (mountedRef.current) {
        setAuthBusy(false);
      }
    }
  };

  const confirmAndInstallPrepared = async (versionLabel?: string) => {
    if (!isNativeIOS || isBusy) return;
    const actionId = await presentNativeAlert({
      title: i18nT('signing.notice.installAlertTitle'),
      message: i18nT('signing.notice.installAlertMsg', {
        ip: config.loopbackIp,
        versionPart: versionLabel ? ` ${versionLabel}` : '',
      }),
      actions: [
        { id: 'cancel', title: i18nT('signing.notice.installLater'), style: 'cancel' },
        { id: 'install', title: i18nT('signing.notice.installNow'), style: 'default' },
      ],
    });
    if (actionId !== 'install') return;

    setSigningRuntime({
      activeTask: 'install',
      progress: {
        phase: 'install',
        stage: 'connect',
        message: i18nT('signing.progress.connectingLoopback'),
        percent: 4,
      },
    });
    setNotice(null);
    try {
      await selfSigningService.installPrepared(config.loopbackIp);
      if (mountedRef.current) {
        setNotice({
          type: 'success',
          text: i18nT('signing.notice.installSubmitted'),
        });
      }
      await refreshStatus();
    } catch (err) {
      if (mountedRef.current) {
        setNotice({
          type: 'error',
          text: err instanceof Error ? err.message : i18nT('signing.notice.installFailed'),
        });
      }
    } finally {
      setSigningRuntime({ activeTask: 'none', progress: null });
    }
  };

  const handleDownloadAndPrepareUpdate = async (overrideRemoveExtensions?: boolean) => {
    if (!isNativeIOS || isBusy || !latestRelease) return;
    if (preparedMatchesUpdate && overrideRemoveExtensions === undefined) {
      await confirmAndInstallPrepared(latestRelease.tag);
      return;
    }

    const useRemoveExtensions = overrideRemoveExtensions ?? config.removeExtensionsOnSelfRenew;
    setAppIdLimitFallback(null);
    setSigningRuntime({
      activeTask: 'prepare_update',
      progress: {
        phase: 'prepare',
        stage: 'download',
        message: i18nT('signing.progress.fetchingRelease', { tag: latestRelease.tag }),
        percent: 3,
        targetVersion: latestRelease.tag,
      },
    });
    setNotice(null);
    try {
      const prepared = await selfSigningService.prepareUpdate(latestRelease, config, {
        removeExtensions: useRemoveExtensions,
      });
      await refreshStatus();
      if (mountedRef.current) {
        setNotice({
          type: 'success',
          text: i18nT('signing.notice.updateVerifiedReady', { version: prepared.version }),
        });
      }
    } catch (err) {
      if (mountedRef.current) {
        if (!useRemoveExtensions && isAppIdLimitError(err)) {
          setAppIdLimitFallback('update');
        }
        setNotice({
          type: 'error',
          text: err instanceof Error ? err.message : i18nT('signing.notice.updateFailed'),
        });
      }
    } finally {
      setSigningRuntime({ activeTask: 'none', progress: null });
    }
  };

  const handlePrepareRenewal = async (overrideRemoveExtensions?: boolean) => {
    if (!isNativeIOS || isBusy) return;
    const useRemoveExtensions = overrideRemoveExtensions ?? config.removeExtensionsOnSelfRenew;
    setAppIdLimitFallback(null);
    setSigningRuntime({
      activeTask: 'prepare_renew',
      progress: {
        phase: 'prepare',
        stage: 'bundle',
        message: i18nT('signing.progress.preparingRenew'),
        percent: 5,
        targetVersion: effectiveInstalledVersion || null,
      },
    });
    setNotice(null);
    try {
      const prepared = await selfSigningService.prepareRenewal(
        effectiveInstalledVersion || 'local',
        config,
        { removeExtensions: useRemoveExtensions },
      );
      await refreshStatus();
      if (mountedRef.current) {
        setNotice({
          type: 'success',
          text: i18nT('signing.notice.renewPrepared', { version: prepared.version }),
        });
      }
    } catch (err) {
      if (mountedRef.current) {
        if (!useRemoveExtensions && isAppIdLimitError(err)) {
          setAppIdLimitFallback('renew');
        }
        setNotice({
          type: 'error',
          text: err instanceof Error ? err.message : i18nT('signing.notice.renewFailed'),
        });
      }
    } finally {
      setSigningRuntime({ activeTask: 'none', progress: null });
    }
  };

  const handleRetryWithoutExtensions = async () => {
    if (!appIdLimitFallback || !isNativeIOS || isBusy) return;
    const retryKind = appIdLimitFallback;
    void haptics.impactMedium();
    setAppIdLimitFallback(null);
    if (!config.removeExtensionsOnSelfRenew) {
      const next: SelfSigningConfig = {
        ...config,
        removeExtensionsOnSelfRenew: true,
      };
      setConfig(next);
      try {
        await selfSigningService.saveConfig(next);
      } catch {
        // 即使持久化失败，也继续按降级参数执行本次重试
      }
    }
    if (retryKind === 'update') {
      await handleDownloadAndPrepareUpdate(true);
    } else if (retryKind === 'local_self') {
      await handleConfirmLocalIpa(true);
    } else {
      await handlePrepareRenewal(true);
    }
  };

  const handleClearPrepared = async () => {
    if (!isNativeIOS || isBusy) return;
    try {
      await selfSigningService.clearPrepared();
      await refreshStatus();
      if (mountedRef.current) {
        setNotice({ type: 'info', text: i18nT('signing.notice.preparedCleared') });
      }
    } catch (err) {
      if (mountedRef.current) {
        setNotice({
          type: 'error',
          text: err instanceof Error ? err.message : i18nT('signing.notice.clearPreparedFailed'),
        });
      }
    }
  };

  const handleCheckLoopback = async () => {
    if (loopbackChecking) return;
    setLoopbackChecking(true);
    setNotice(null);
    try {
      const res = await selfSigningService.checkLoopback(config.loopbackIp);
      if (mountedRef.current) {
        setLoopbackResult(res);
      }
    } catch (err) {
      if (mountedRef.current) {
        setNotice({
          type: 'error',
          text: err instanceof Error ? err.message : i18nT('signing.notice.loopbackCheckFailed'),
        });
      }
    } finally {
      if (mountedRef.current) {
        setLoopbackChecking(false);
      }
    }
  };

  const handleImportPairingByPicker = async () => {
    if (!isNativeIOS || pairingImporting) return;
    setPairingImporting(true);
    setNotice(null);
    try {
      const res = await selfSigningService.importPairingFile();
      if (!mountedRef.current) return;
      if (res.imported) {
        setNotice({
          type: 'success',
          text: i18nT('signing.notice.pairingImportedPath', {
            path: res.path ?? 'Documents/Pairing/pairingFile.plist',
          }),
        });
        await refreshStatus();
      }
    } catch (err) {
      if (mountedRef.current) {
        setNotice({
          type: 'error',
          text: err instanceof Error ? err.message : i18nT('signingOverlay.pairingImportFailed'),
        });
      }
    } finally {
      if (mountedRef.current) {
        setPairingImporting(false);
      }
    }
  };

  const handleImportPairingByScheme = async () => {
    if (!isNativeIOS || pairingImporting) return;
    const raw = pairingSchemeInput.trim();
    if (!raw) {
      setNotice({ type: 'error', text: i18nT('signing.notice.pairingSchemeEmpty') });
      return;
    }
    setPairingImporting(true);
    setNotice(null);
    try {
      const res = await selfSigningService.importPairingFile({ url: raw });
      if (!mountedRef.current) return;
      if (res.imported) {
        setPairingSchemeInput('');
        setNotice({ type: 'success', text: i18nT('signing.notice.pairingImportedScheme') });
        await refreshStatus();
      }
    } catch (err) {
      if (mountedRef.current) {
        setNotice({
          type: 'error',
          text: err instanceof Error ? err.message : i18nT('signing.notice.pairingSchemeFailed'),
        });
      }
    } finally {
      if (mountedRef.current) {
        setPairingImporting(false);
      }
    }
  };

  const handleSaveAdvancedConfig = async () => {
    const mirrorCheck = validateHttpsMirrorUrl(mirrorDraft);
    if (!mirrorCheck.ok) {
      setNotice({ type: 'error', text: mirrorCheck.error });
      return;
    }
    const aniCheck = validateAnisetteUrl(anisetteDraft);
    if (!aniCheck.ok) {
      setNotice({ type: 'error', text: aniCheck.error });
      return;
    }
    const ipCheck = validateLoopbackIp(loopbackIpDraft);
    if (!ipCheck.ok) {
      setNotice({ type: 'error', text: ipCheck.error });
      return;
    }

    setSavingAdvanced(true);
    setNotice(null);
    try {
      const next: SelfSigningConfig = {
        ...config,
        githubMirror: mirrorCheck.value,
        anisetteUrl: aniCheck.value,
        loopbackIp: ipCheck.value,
      };
      await selfSigningService.saveConfig(next);
      if (!mountedRef.current) return;
      setConfig(next);
      setAnisetteDraft(next.anisetteUrl);
      setMirrorDraft(next.githubMirror);
      setLoopbackIpDraft(next.loopbackIp);
      setNotice({ type: 'success', text: i18nT('signing.notice.advancedSaved') });
      void refreshLatestRelease(next.githubMirror, true, updateChannel);
    } catch (err) {
      if (mountedRef.current) {
        setNotice({
          type: 'error',
          text: err instanceof Error ? err.message : i18nT('signing.notice.advancedSaveFailed'),
        });
      }
    } finally {
      if (mountedRef.current) {
        setSavingAdvanced(false);
      }
    }
  };

  const handleResetAnisetteCache = async () => {
    if (!isNativeIOS || resettingAnisetteCache) return;
    setResettingAnisetteCache(true);
    setNotice(null);
    try {
      await selfSigningService.resetAnisetteCache();
      if (!mountedRef.current) return;
      setNotice({ type: 'success', text: i18nT('signing.notice.anisetteResetOk') });
    } catch (err) {
      if (mountedRef.current) {
        setNotice({
          type: 'error',
          text:
            err instanceof Error
              ? err.message
              : i18nT('signing.notice.anisetteResetFailed'),
        });
      }
    } finally {
      if (mountedRef.current) {
        setResettingAnisetteCache(false);
      }
    }
  };

  const handlePickLocalIpa = async () => {
    if (!isNativeIOS || isBusy || pickingLocalIpa) return;
    setPickingLocalIpa(true);
    setNotice(null);
    try {
      const prevStaged = pickedIpa?.stagedPath ?? null;
      const result = await selfSigningService.pickLocalIpa();
      if (result.cancelled) {
        return;
      }
      // 若页面已在选包返回前卸载，立即清理新暂存的大文件防止磁盘泄漏
      if (!mountedRef.current) {
        void selfSigningService.discardStagedIpa(result.stagedPath).catch(() => undefined);
        return;
      }
      if (prevStaged && prevStaged !== result.stagedPath) {
        void selfSigningService.discardStagedIpa(prevStaged).catch(() => undefined);
      }
      activeStagedPathRef.current = result.stagedPath;
      setPickedIpa(result);
      setRemoveExtensionsOpt(result.extensions.length > 0);
      setCacheForRenewalOpt(true);
    } catch (err) {
      if (mountedRef.current) {
        setNotice({
          type: 'error',
          text: err instanceof Error ? err.message : i18nT('signing.notice.pickLocalFailed'),
        });
      }
    } finally {
      if (mountedRef.current) {
        setPickingLocalIpa(false);
      }
    }
  };

  const handleCancelPickedIpa = async () => {
    const staged = pickedIpa?.stagedPath;
    activeStagedPathRef.current = null;
    setPickedIpa(null);
    if (appIdLimitFallback === 'local_self') {
      setAppIdLimitFallback(null);
    }
    if (staged) {
      await selfSigningService.discardStagedIpa(staged).catch(() => undefined);
    }
  };

  const handleConfirmLocalIpa = async (overrideRemoveExtensions?: boolean) => {
    if (!isNativeIOS || isBusy || !pickedIpa) return;
    const target = pickedIpa;
    const useRemoveExtensions = target.isSelfUpdate
      ? (overrideRemoveExtensions ?? config.removeExtensionsOnSelfRenew)
      : removeExtensionsOpt;
    // 进入 local_ipa 签名安装前清零暂存路径引用，杜绝离开子页卸载清理误删正在签名的本地包
    activeStagedPathRef.current = null;
    setAppIdLimitFallback(null);
    setSigningRuntime({
      activeTask: 'local_ipa',
      progress: {
        phase: 'local_install',
        stage: 'inspect',
        message: target.isSelfUpdate
          ? i18nT('signing.progress.resigningLocalSelf', { name: target.appName })
          : i18nT('signing.progress.signingLocalOther', { name: target.appName }),
        percent: 4,
        targetVersion: target.version,
      },
    });
    setNotice(null);
    try {
      const { outcome, installedApps } = await selfSigningService.installLocalIpa({
        stagedPath: target.stagedPath,
        removeExtensions: useRemoveExtensions,
        cacheForRenewal: target.isSelfUpdate ? false : cacheForRenewalOpt,
        config,
      });
      if (!mountedRef.current) return;
      setPickedIpa(null);
      setInstalledThirdPartyApps(installedApps);

      if (outcome.mode === 'self_prepared') {
        await refreshStatus();
        if (mountedRef.current) {
          setNotice({
            type: 'success',
            text: i18nT('signing.notice.localSelfPrepared', {
              version: `v${outcome.preparedInfo.version}`,
            }),
          });
        }
      } else {
        setNotice({
          type: 'success',
          text: outcome.cachedIpaPath
            ? i18nT('signing.notice.localOtherInstalledCached', {
                name: outcome.appName,
                size: formatBytes(outcome.cachedSizeBytes),
              })
            : i18nT('signing.notice.localOtherInstalledPlain', {
                name: outcome.appName,
              }),
        });
      }
    } catch (err) {
      if (mountedRef.current) {
        // 安装失败且页面仍在挂起状态时恢复暂存路径引用，确保取消或离开子页时及时清理不泄漏
        activeStagedPathRef.current = target.stagedPath;
        if (target.isSelfUpdate && !useRemoveExtensions && isAppIdLimitError(err)) {
          setAppIdLimitFallback('local_self');
        }
        setNotice({
          type: 'error',
          text: err instanceof Error ? err.message : i18nT('signing.notice.localIpaFailed'),
        });
      } else {
        void selfSigningService.discardStagedIpa(target.stagedPath).catch(() => undefined);
      }
    } finally {
      setSigningRuntime({ activeTask: 'none', progress: null });
    }
  };

  const handleRenewThirdPartyApp = async (record: InstalledThirdPartyAppRecord) => {
    if (!isNativeIOS || isBusy) return;
    if (!record.cachedIpaPath) {
      const actionId = await presentNativeAlert({
        title: i18nT('signing.notice.noCachedAlertTitle'),
        message: i18nT('signing.notice.noCachedAlertMsg', { name: record.appName }),
        actions: [
          { id: 'cancel', title: i18nT('common.cancel'), style: 'cancel' },
          { id: 'pick', title: i18nT('signing.notice.pickIpaFileBtn'), style: 'default' },
        ],
      });
      if (actionId === 'pick' && mountedRef.current) {
        void handlePickLocalIpa();
      }
      return;
    }

    setSigningRuntime({
      activeTask: 'renew_third_party',
      renewingAppId: record.id,
      progress: {
        phase: 'local_renew',
        stage: 'sign',
        message: i18nT('signing.progress.renewingThirdParty', { name: record.appName }),
        percent: 5,
        targetVersion: record.version,
      },
    });
    setNotice(null);
    try {
      const { outcome, installedApps } = await selfSigningService.renewThirdPartyApp(
        record,
        config,
      );
      if (!mountedRef.current) return;
      setInstalledThirdPartyApps(installedApps);
      setNotice({
        type: 'success',
        text: i18nT('signing.notice.renewThirdPartyExpiry', {
          name: outcome.appName,
          date: formatExpiryDate(outcome.expiresAt),
        }),
      });
    } catch (err) {
      if (mountedRef.current) {
        setNotice({
          type: 'error',
          text:
            err instanceof Error
              ? err.message
              : i18nT('signing.notice.renewThirdPartyFailed', { name: record.appName }),
        });
      }
    } finally {
      setSigningRuntime({ activeTask: 'none', renewingAppId: null, progress: null });
    }
  };

  const handleManageThirdPartyApp = async (record: InstalledThirdPartyAppRecord) => {
    if (isBusy) return;
    const hasCache = Boolean(record.cachedIpaPath && record.cachedSizeBytes > 0);
    let choice: string | null = null;

    if (isNativeIOS) {
      const actions = hasCache
        ? [
            { id: 'cancel', title: i18nT('common.cancel'), style: 'cancel' as const },
            {
              id: 'clear_cache',
              title: i18nT('signing.notice.clearCacheOnly', {
                size: formatBytes(record.cachedSizeBytes),
              }),
              style: 'default' as const,
            },
            {
              id: 'remove_record',
              title: i18nT('signing.notice.clearCacheAndRemove'),
              style: 'destructive' as const,
            },
          ]
        : [
            { id: 'cancel', title: i18nT('common.cancel'), style: 'cancel' as const },
            {
              id: 'remove_record',
              title: i18nT('signing.notice.removeRecordOnly'),
              style: 'destructive' as const,
            },
          ];
      choice = await presentNativeAlert({
        title: i18nT('signing.notice.manageAppTitle', { name: record.appName }),
        message: hasCache
          ? i18nT('signing.notice.manageAppMsgWithCache')
          : i18nT('signing.notice.manageAppMsgNoCache'),
        actions,
      });
    } else {
      choice = 'remove_record';
    }

    if (!choice || choice === 'cancel' || !mountedRef.current) return;
    setNotice(null);
    try {
      if (choice === 'clear_cache') {
        const updated = await selfSigningService.clearThirdPartyAppCache(record);
        if (!mountedRef.current) return;
        setInstalledThirdPartyApps(updated);
        setNotice({
          type: 'info',
          text: i18nT('signing.notice.cacheCleared', {
            name: record.appName,
            size: formatBytes(record.cachedSizeBytes),
          }),
        });
      } else if (choice === 'remove_record') {
        const updated = await selfSigningService.removeThirdPartyAppRecord(record);
        if (!mountedRef.current) return;
        setInstalledThirdPartyApps(updated);
        setNotice({
          type: 'info',
          text: i18nT('signing.notice.recordRemoved', { name: record.appName }),
        });
      }
    } catch (err) {
      if (mountedRef.current) {
        setNotice({
          type: 'error',
          text: err instanceof Error ? err.message : i18nT('common.failed'),
        });
      }
    }
  };

  const handleRefreshAll = useCallback(() => {
    void refreshStatus();
    void refreshLatestRelease(config.githubMirror, true, updateChannel);
  }, [config.githubMirror, refreshLatestRelease, refreshStatus, updateChannel]);

  const nativeRightItems = useMemo(
    () => [
      {
        id: 'refresh',
        icon: 'arrow.clockwise',
        loading: checkingRelease || statusLoading,
      },
    ],
    [checkingRelease, statusLoading],
  );

  const handleNativeRightItemPress = useCallback(
    (itemId: string) => {
      if (itemId === 'refresh') {
        handleRefreshAll();
      }
    },
    [handleRefreshAll],
  );

  return (
    <SubpageShell
      title={t('signing.title')}
      onBack={onBack}
      rightAction={
        <button
          type="button"
          onClick={handleRefreshAll}
          disabled={checkingRelease || statusLoading}
          data-shape="circle"
          className="lg-glass-btn"
          aria-label={t('signing.refreshAria')}
        >
          <RefreshCw className={`h-[18px] w-[18px] ${checkingRelease || statusLoading ? 'animate-spin' : ''}`} />
        </button>
      }
      nativeRightItems={nativeRightItems}
      onNativeRightItemPress={handleNativeRightItemPress}
    >
      {!isNativeIOS && (
        <div role="status" data-tone="info" className="lg-banner">
          <ShieldCheck className="lg-banner-icon h-4 w-4" />
          <span className="min-w-0 flex-1 break-words">
            {t('signing.nonIosBanner')}
          </span>
        </div>
      )}

      <NoticeBanner notice={notice} />

      {appIdLimitFallback && (
        <div role="alert" data-tone="info" className="lg-banner flex-col items-stretch gap-2.5">
          <div className="flex items-start gap-2">
            <AlertTriangle className="lg-banner-icon mt-0.5 h-4 w-4 shrink-0" />
            <div className="min-w-0 flex-1 space-y-1">
              <p className="text-[13.5px] font-semibold text-[var(--lg-text)]">
                {t('signing.appIdFallbackTitle')}
              </p>
              <p className="lg-meta leading-relaxed">
                {t('signing.appIdFallbackDesc')}
              </p>
            </div>
          </div>
          <div className="flex items-center justify-end gap-2">
            <button
              type="button"
              disabled={isBusy}
              onClick={() => setAppIdLimitFallback(null)}
              className="lg-pill-btn min-h-[44px] px-3.5 text-[12.5px] font-medium"
            >
              {t('common.cancel')}
            </button>
            <button
              type="button"
              disabled={isBusy}
              onClick={() => void handleRetryWithoutExtensions()}
              className="lg-primary-pill min-h-[44px] px-4 text-[12.5px] font-semibold"
            >
              <RefreshCw className="h-3.5 w-3.5 shrink-0" />
              <span>{t('signing.appIdFallbackRetryBtn')}</span>
            </button>
          </div>
        </div>
      )}

      {/* 组 1：版本与签名状态 */}
      <section>
        <h3 className="lg-group-header">{t('signing.section.status')}</h3>
        <div className="lg-inset-group">
          {/* 当前版本 */}
          <div className="lg-list-row justify-between py-3">
            <div className="flex min-w-0 items-center gap-2">
              <span className="lg-row-title flex-none">{t('signing.row.version')}</span>
              {isInstalledPrerelease && (
                <span
                  className="inline-flex items-center rounded-full bg-[var(--lg-orange-soft)] px-2 py-0.5 text-[11px] font-semibold text-[var(--lg-orange)]"
                >
                  {t('updateChannel.snapshotBadge')}
                </span>
              )}
            </div>
            <div className="text-right">
              <span className="font-mono text-[14px] font-medium text-[var(--lg-text)]">
                {effectiveInstalledVersion
                  ? `v${effectiveInstalledVersion}`
                  : t('signing.reading')}
              </span>
              {status?.buildNumber && status.buildNumber !== '0' && (
                <span className="lg-meta ml-1.5">({status.buildNumber})</span>
              )}
              {status?.teamName && (
                <div className="lg-meta mt-0.5">
                  {t('signing.teamName', { team: status.teamName })}
                </div>
              )}
            </div>
          </div>

          {/* 更新通道：正式版 / 快照版 */}
          <div className="lg-list-row flex-col items-stretch gap-2 py-3.5">
            <span className="text-[15px] font-medium text-[var(--lg-text)]">
              {t('updateChannel.label')}
            </span>
            <LiquidSegmented<UpdateChannel>
              ariaLabel={t('updateChannel.aria')}
              size="sm"
              value={updateChannel}
              onChange={(next) => void handleChangeUpdateChannel(next)}
              options={[
                {
                  value: 'stable',
                  label: t('updateChannel.stable'),
                  disabled: !configLoaded || checkingRelease,
                },
                {
                  value: 'snapshot',
                  label: t('updateChannel.snapshot'),
                  disabled: !configLoaded || checkingRelease,
                },
              ]}
            />
            <p className="text-[12px] leading-snug text-[var(--lg-text-secondary)]">
              {t('updateChannel.desc')}
            </p>
          </div>

          {/* 最新版本 */}
          <div className="lg-list-row justify-between py-3">
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
              <span className="lg-row-title flex-none">{t('signing.row.latest')}</span>
              {hasUpdate && latestRelease && (
                <span className="lg-tag" data-tone="accent">
                  <Sparkles className="h-3 w-3" />
                  {t('signing.tagNew')}
                </span>
              )}
              {latestRelease?.isPrerelease && (
                <span className="inline-flex items-center rounded-full bg-[var(--lg-orange-soft)] px-2 py-0.5 text-[11px] font-semibold text-[var(--lg-orange)]">
                  {t('updateChannel.snapshotBadge')}
                </span>
              )}
            </div>
            <div className="text-right">
              {checkingRelease ? (
                <span className="lg-meta inline-flex items-center gap-1">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  {t('signing.checking')}
                </span>
              ) : latestRelease ? (
                <div>
                  <span className="font-mono text-[14px] font-medium text-[var(--lg-text)]">
                    {latestRelease.tag}
                  </span>
                  <div className="lg-meta mt-0.5">
                    {latestRelease.sha256Official
                      ? t('signing.shaReady')
                      : t('signing.shaFallback')}
                  </div>
                </div>
              ) : (
                <div className="flex flex-col items-end">
                  <button
                    type="button"
                    onClick={() =>
                      void refreshLatestRelease(config.githubMirror, true, updateChannel)
                    }
                    className="text-[13px] font-medium text-[var(--lg-accent)] active:opacity-65"
                  >
                  {releaseError ? t('signing.checkFailedRetry') : t('signing.checkNow')}
                  </button>
                </div>
              )}
            </div>
          </div>

          {releaseError && (
            <div className="px-4 py-2.5">
              <FriendlyErrorBanner error={releaseError} context="signing" compact />
            </div>
          )}

          {/* 启动时自动静默检查更新 */}
          <div className="lg-list-row justify-between gap-3 py-3">
            <span className="lg-row-title">{t('autoUpdate.settings.autoCheckOnLaunch')}</span>
            <PlatformSwitch
              checked={autoUpdateState.autoCheckOnLaunch}
              onChange={(checked) => void setAutoCheckOnLaunch(checked)}
              ariaLabel={t('autoUpdate.settings.autoCheckOnLaunch')}
            />
          </div>

          {/* 运行快照版并切回正式版通道且尚无更高正式版时的明确说明（不触发降级） */}
          {snapshotWaitingForStable && (
            <div className="lg-list-row py-2.5">
              <p className="text-[12.5px] leading-relaxed text-[var(--lg-text-secondary)]">
                {t('updateChannel.snapshotWaitingStable', {
                  current: effectiveInstalledVersion,
                })}
              </p>
            </div>
          )}

          {/* 安装签名有效期至 */}
          <div className="lg-list-row justify-between py-3">
            <span className="lg-row-title">{t('signing.row.expiry')}</span>
            <div className="text-right">
              {status?.isProvisioned && status.expiresAtUnix ? (
                <>
                  <div
                    className={`font-mono text-[14px] font-medium ${
                      isExpiryUrgent ? 'text-[var(--lg-red)]' : 'text-[var(--lg-text)]'
                    }`}
                  >
                    {formatExpiryDate(status.expiresAtUnix)}
                  </div>
                  <div
                    className={`mt-0.5 inline-flex items-center gap-1 text-[12px] font-medium ${
                      isExpiryUrgent
                        ? 'text-[var(--lg-red)]'
                        : 'text-[var(--lg-text-secondary)]'
                    }`}
                  >
                    {isExpiryUrgent && <AlertTriangle className="h-3 w-3 shrink-0" />}
                    <span>{formatCountdown(liveRemainingSeconds)}</span>
                  </div>
                </>
              ) : (
                <span className="lg-meta">
                  {statusLoading ? t('signing.parsing') : t('signing.notProvisioned')}
                </span>
              )}
            </div>
          </div>
        </div>
      </section>

      {/* 组 2：更新与续签 */}
      <section>
        <h3 className="lg-group-header">{t('signing.section.actions')}</h3>
        <div className="lg-inset-group">
          <div className="lg-list-row flex-col items-stretch gap-3 py-3.5">
            {/* 下载并安装更新 */}
            <button
              type="button"
              disabled={!isNativeIOS || !hasUpdate || isBusy || checkingRelease}
              onClick={() => void handleDownloadAndPrepareUpdate()}
              className="lg-primary-pill min-h-[44px] w-full px-4 text-[15px] font-semibold"
            >
              {activeTask === 'prepare_update' ? (
                <Loader2 className="h-4 w-4 shrink-0 animate-spin" />
              ) : (
                <Download className="h-4 w-4 shrink-0" />
              )}
              <span className="truncate">
                {!hasUpdate
                  ? t('signing.alreadyLatest')
                  : preparedMatchesUpdate
                    ? t('signing.installPreparedUpdate', { tag: latestRelease?.tag ?? '' })
                    : t('signing.downloadPrepareUpdate', { tag: latestRelease?.tag ?? '' })}
              </span>
            </button>

            {/* 已有就绪包时突出显示「安装已准备的续签」 */}
            {status?.hasPreparedPackage && status.preparedPackage ? (
              <div className="space-y-3 rounded-[var(--lg-radius-inner)] bg-[var(--lg-green-soft)] p-3.5">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5 text-[14px] font-semibold text-[var(--lg-green)]">
                      <CheckCircle2 className="h-4 w-4 shrink-0" />
                      <span>
                        {t('signing.preparedReady', {
                          version: status.preparedPackage.version,
                        })}
                      </span>
                    </div>
                    {status.preparedPackage.expiresAt && (
                      <p className="lg-meta mt-0.5">
                        {t('signing.newExpiry', {
                          date: formatExpiryDate(status.preparedPackage.expiresAt),
                        })}
                      </p>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleClearPrepared()}
                    disabled={isBusy}
                    className="lg-icon-btn"
                    aria-label={t('signing.clearPreparedAria')}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>

                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    disabled={!isNativeIOS || isBusy}
                    onClick={() => void confirmAndInstallPrepared(status.preparedPackage?.version)}
                    className="inline-flex min-h-[40px] min-w-0 items-center justify-center gap-1.5 rounded-full bg-[#1F7A35] px-3 text-[13px] font-semibold text-white transition-transform active:scale-[0.96] disabled:opacity-45"
                  >
                    {activeTask === 'install' ? (
                      <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
                    ) : (
                      <ShieldCheck className="h-3.5 w-3.5 shrink-0" />
                    )}
                    <span className="truncate">{t('signing.installPreparedRenew')}</span>
                  </button>
                  <button
                    type="button"
                    disabled={!isNativeIOS || isBusy}
                    onClick={() => void handlePrepareRenewal()}
                    className="lg-pill-btn min-h-[40px] min-w-0 px-3 text-[13px] font-medium"
                  >
                    {activeTask === 'prepare_renew' ? (
                      <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
                    ) : (
                      <RefreshCw className="h-3.5 w-3.5 shrink-0" />
                    )}
                    <span className="truncate">{t('signing.reprepare')}</span>
                  </button>
                </div>
              </div>
            ) : (
              <button
                type="button"
                disabled={!isNativeIOS || isBusy}
                onClick={() => void handlePrepareRenewal()}
                className="lg-pill-btn min-h-[44px] w-full px-4 text-[15px] font-semibold text-[var(--lg-accent)] disabled:text-[var(--lg-text-secondary)]"
              >
                {activeTask === 'prepare_renew' ? (
                  <Loader2 className="h-4 w-4 shrink-0 animate-spin" />
                ) : (
                  <RefreshCw className="h-4 w-4 shrink-0" />
                )}
                <span className="truncate">{t('signing.prepareRenewNow')}</span>
              </button>
            )}
          </div>

          {/* 从 iPhone「文件」选择本地 IPA 更新本应用或安装其他 App */}
          <button
            type="button"
            disabled={!isNativeIOS || isBusy || pickingLocalIpa}
            onClick={() => void handlePickLocalIpa()}
            className="lg-list-row min-h-[52px] py-3"
          >
            <span
              aria-hidden="true"
              data-tone="tinted"
              className="lg-row-icon"
              style={{ color: 'var(--lg-icon-blue)' }}
            >
              {pickingLocalIpa ? (
                <Loader2 className="h-[17px] w-[17px] animate-spin" />
              ) : (
                <FolderOpen className="h-[17px] w-[17px]" strokeWidth={2.1} />
              )}
            </span>
            <div className="min-w-0 flex-1">
              <div className="lg-row-title truncate">{t('signing.pickLocalTitle')}</div>
              <div className="lg-meta mt-0.5 truncate">
                {pickingLocalIpa
                  ? t('signing.pickLocalReading')
                  : t('signing.pickLocalDesc')}
              </div>
            </div>
            <ChevronRight
              aria-hidden="true"
              className="lg-row-chevron -mr-1 h-[18px] w-[18px]"
              strokeWidth={2.2}
            />
          </button>

          {/* 选定本地 IPA 后的信息预览与确认面板 */}
          {pickedIpa && (
            <div className="lg-list-row flex-col items-stretch gap-3 py-3.5">
              <div className="space-y-3 rounded-[var(--lg-radius-inner)] bg-[var(--lg-surface-secondary)] p-3.5">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="truncate text-[15px] font-semibold text-[var(--lg-text)]">
                      {pickedIpa.appName}
                    </span>
                    <span
                      className="lg-tag"
                      data-tone={pickedIpa.isSelfUpdate ? 'green' : 'accent'}
                    >
                      {pickedIpa.isSelfUpdate
                        ? t('signing.pickedSelfTag')
                        : t('signing.pickedOtherTag')}
                    </span>
                  </div>
                  <div className="lg-meta mt-1 space-y-0.5">
                    <div className="font-mono">
                      {t('signing.pickedVersion', {
                        version:
                          normalizeVersionTag(pickedIpa.version) || pickedIpa.version,
                      })}
                      {pickedIpa.buildNumber && pickedIpa.buildNumber !== '0'
                        ? ` (${pickedIpa.buildNumber})`
                        : ''}
                      {' · '}
                      {formatBytes(pickedIpa.fileSizeBytes)}
                    </div>
                    <div className="truncate font-mono">
                      {t('signing.pickedBundleId', { bundleId: pickedIpa.bundleId })}
                    </div>
                  </div>
                </div>

                {!pickedIpa.isSelfUpdate && (
                  <div className="space-y-3 border-t border-[var(--lg-separator)] pt-3">
                    {/* 开关 1：移除应用扩展（推荐） */}
                    <div className="flex items-center justify-between gap-3">
                      <div className="min-w-0 flex-1">
                        <p className="text-[14px] font-medium text-[var(--lg-text)]">
                          {t('signing.removeExtTitle')}
                        </p>
                        <p className="lg-meta mt-0.5">
                          {pickedIpa.extensions.length > 0
                            ? t('signing.removeExtDetected', {
                                count: pickedIpa.extensions.length,
                              })
                            : t('signing.removeExtNone')}
                        </p>
                      </div>
                      <button
                        type="button"
                        role="switch"
                        disabled={isBusy}
                        aria-checked={removeExtensionsOpt}
                        aria-label={t('signing.removeExtAria')}
                        onClick={() => {
                          void haptics.selection();
                          setRemoveExtensionsOpt((v) => !v);
                        }}
                        className={`relative inline-flex h-[31px] w-[51px] shrink-0 items-center rounded-full transition-colors disabled:opacity-45 ${
                          removeExtensionsOpt
                            ? 'bg-[var(--lg-green)]'
                            : 'bg-[var(--lg-surface-tertiary)]'
                        }`}
                      >
                        <span
                          className={`inline-block h-[27px] w-[27px] transform rounded-full bg-white shadow transition-transform ${
                            removeExtensionsOpt ? 'translate-x-[22px]' : 'translate-x-[2px]'
                          }`}
                        />
                      </button>
                    </div>

                    {/* 开关 2：缓存 IPA 以便 7 天后一键续签 */}
                    <div className="flex items-center justify-between gap-3">
                      <div className="min-w-0 flex-1">
                        <p className="text-[14px] font-medium text-[var(--lg-text)]">
                          {t('signing.cacheIpaTitle')}
                        </p>
                        <p className="lg-meta mt-0.5">
                          {t('signing.cacheIpaDesc', {
                            size: formatBytes(pickedIpa.fileSizeBytes),
                          })}
                        </p>
                      </div>
                      <button
                        type="button"
                        role="switch"
                        disabled={isBusy}
                        aria-checked={cacheForRenewalOpt}
                        aria-label={t('signing.cacheIpaAria')}
                        onClick={() => {
                          void haptics.selection();
                          setCacheForRenewalOpt((v) => !v);
                        }}
                        className={`relative inline-flex h-[31px] w-[51px] shrink-0 items-center rounded-full transition-colors disabled:opacity-45 ${
                          cacheForRenewalOpt
                            ? 'bg-[var(--lg-green)]'
                            : 'bg-[var(--lg-surface-tertiary)]'
                        }`}
                      >
                        <span
                          className={`inline-block h-[27px] w-[27px] transform rounded-full bg-white shadow transition-transform ${
                            cacheForRenewalOpt ? 'translate-x-[22px]' : 'translate-x-[2px]'
                          }`}
                        />
                      </button>
                    </div>
                  </div>
                )}

                <p className="lg-meta leading-relaxed">
                  {t('signing.freeAccountLimit')}
                </p>

                <div className="grid grid-cols-2 gap-2 pt-0.5">
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() => void handleCancelPickedIpa()}
                    className="lg-pill-btn min-h-[40px] min-w-0 px-3 text-[14px] font-medium"
                  >
                    <span className="truncate">{t('common.cancel')}</span>
                  </button>
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() => void handleConfirmLocalIpa()}
                    className="lg-primary-pill min-h-[40px] min-w-0 px-3 text-[14px] font-semibold"
                  >
                    {activeTask === 'local_ipa' && (
                      <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
                    )}
                    <span className="truncate">
                      {pickedIpa.isSelfUpdate
                        ? t('signing.prepareUpdateBtn')
                        : t('signing.signAndInstallBtn')}
                    </span>
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
        <p className="lg-group-footer">{t('signing.actionsFooter')}</p>
      </section>

      {/* 已安装的其他自签应用列表（仅在本地有记录时展示） */}
      {installedThirdPartyApps.length > 0 && (
        <section>
          <h3 className="lg-group-header">{t('signing.section.otherApps')}</h3>
          <div className="lg-inset-group">
            {installedThirdPartyApps.map((app) => {
              const appRemainingSec =
                typeof app.expiresAt === 'number' && app.expiresAt > 0
                  ? Math.max(0, app.expiresAt - nowSec)
                  : null;
              const appUrgent =
                appRemainingSec !== null && appRemainingSec <= EXPIRY_URGENT_SECONDS;
              const isRenewingThis =
                activeTask === 'renew_third_party' && renewingAppId === app.id;
              const hasCachedIpa = Boolean(app.cachedIpaPath && app.cachedSizeBytes > 0);

              return (
                <div key={app.id} className="lg-list-row justify-between py-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <Package className="h-4 w-4 shrink-0 text-[var(--lg-accent)]" />
                      <span className="truncate text-[15px] font-medium text-[var(--lg-text)]">
                        {app.appName}
                      </span>
                      <span className="lg-meta shrink-0 font-mono">
                        v{normalizeVersionTag(app.version) || app.version}
                      </span>
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[12px]">
                      <span
                        className={`inline-flex items-center gap-1 font-medium ${
                          appUrgent
                            ? 'text-[var(--lg-red)]'
                            : 'text-[var(--lg-text-secondary)]'
                        }`}
                      >
                        {appUrgent && <AlertTriangle className="h-3 w-3 shrink-0" />}
                        <span>
                          {appRemainingSec !== null
                            ? formatCountdown(appRemainingSec)
                            : t('signing.expiryUnknown')}
                        </span>
                      </span>
                      <span className="lg-meta">
                        {hasCachedIpa
                          ? t('signing.cachedSize', {
                              size: formatBytes(app.cachedSizeBytes),
                            })
                          : t('signing.notCached')}
                      </span>
                    </div>
                  </div>

                  <div className="flex shrink-0 items-center gap-1.5">
                    <button
                      type="button"
                      disabled={!isNativeIOS || isBusy}
                      onClick={() => void handleRenewThirdPartyApp(app)}
                      className="lg-pill-btn min-h-[44px] px-3.5 text-[12px] font-semibold text-[var(--lg-accent)]"
                    >
                      {isRenewingThis ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <RefreshCw className="h-3.5 w-3.5" />
                      )}
                      <span>
                        {isRenewingThis ? t('signing.renewing') : t('signing.renew')}
                      </span>
                    </button>
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => void handleManageThirdPartyApp(app)}
                      className="lg-icon-btn"
                      aria-label={t('signing.manageAppAria', { name: app.appName })}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      )}

      {/* 组 3：账号与高级 */}
      <section>
        <h3 className="lg-group-header">{t('signing.section.account')}</h3>
        <div className="lg-inset-group">
          {/* Apple 账号 */}
          <div className="lg-list-row flex-col items-stretch gap-3 py-3.5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <KeyRound className="h-4 w-4 text-[var(--lg-accent)]" />
                <span className="text-[15px] font-medium text-[var(--lg-text)]">
                  {t('signing.appleAccount')}
                </span>
              </div>
              {status?.signedIn && (
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() => void handleSignOut()}
                  className="inline-flex min-h-[44px] items-center gap-1 rounded-full px-3 text-[13px] font-medium text-[var(--lg-red)] active:opacity-70 disabled:opacity-40"
                >
                  <LogOut className="h-3.5 w-3.5" />
                  <span>{t('signing.signOut')}</span>
                </button>
              )}
            </div>

            {status?.signedIn ? (
              <div role="status" data-tone="success" className="lg-banner">
                <CheckCircle2 className="lg-banner-icon h-4 w-4" />
                <div className="min-w-0 flex-1">
                  <div className="font-medium break-all">
                    {status.appleId ?? t('signing.signedInFallback')}
                  </div>
                  <p className="lg-meta mt-0.5">{t('signing.keychainSafeDesc')}</p>
                </div>
              </div>
            ) : (
              <form onSubmit={(e) => void handleSignIn(e)} className="space-y-2.5">
                <input
                  type="email"
                  inputMode="email"
                  autoComplete="username"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  value={appleIdInput}
                  onChange={(e) => setAppleIdInput(e.target.value)}
                  placeholder={t('signing.appleIdPlaceholder')}
                  className="lg-input h-10 px-3 text-[15px]"
                  disabled={!isNativeIOS || isBusy}
                />
                <input
                  type="password"
                  autoComplete="off"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  value={passwordInput}
                  onChange={(e) => setPasswordInput(e.target.value)}
                  placeholder={t('signing.passwordPlaceholder')}
                  className="lg-input h-10 px-3 text-[15px]"
                  disabled={!isNativeIOS || isBusy}
                />
                <button
                  type="submit"
                  disabled={!isNativeIOS || isBusy}
                  className="lg-primary-pill min-h-[42px] w-full px-4 text-[14px] font-semibold"
                >
                  {authBusy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  <span>
                    {authBusy ? t('signing.verifyingApple') : t('signing.signInApple')}
                  </span>
                </button>
                <p className="lg-meta leading-relaxed">{t('signing.gsaPrivacyNote')}</p>
              </form>
            )}
          </div>

          {/* 高级折叠入口 */}
          <button
            type="button"
            onClick={() => {
              void haptics.selection();
              setAdvancedOpen((v) => !v);
            }}
            className="lg-list-row justify-between py-3"
          >
            <div className="min-w-0 flex-1">
              <div className="lg-row-title">{t('signing.advancedTitle')}</div>
              <div className="lg-meta mt-0.5 truncate">
                {t('signing.advancedSummary', { ip: config.loopbackIp })}
              </div>
            </div>
            {advancedOpen ? (
              <ChevronUp className="lg-row-chevron h-[18px] w-[18px]" />
            ) : (
              <ChevronDown className="lg-row-chevron h-[18px] w-[18px]" />
            )}
          </button>

          {advancedOpen && (
            <div className="lg-list-row flex-col items-stretch gap-4 py-4">
              {/* 自动准备与到期提醒开关 */}
              <div className="space-y-3">
                <div className="flex items-center justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <p className="text-[14px] font-medium text-[var(--lg-text)]">
                      {t('signing.autoPrepareTitle')}
                    </p>
                    <p className="lg-meta mt-0.5">{t('signing.autoPrepareDesc')}</p>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    disabled={!configLoaded}
                    aria-checked={config.autoPrepareEnabled}
                    aria-label={t('signing.autoPrepareAria')}
                    onClick={() =>
                      void handleToggleConfigFlag({
                        autoPrepareEnabled: !config.autoPrepareEnabled,
                      })
                    }
                    className={`relative inline-flex h-[31px] w-[51px] shrink-0 items-center rounded-full transition-colors disabled:opacity-45 ${
                      config.autoPrepareEnabled
                        ? 'bg-[var(--lg-green)]'
                        : 'bg-[var(--lg-surface-tertiary)]'
                    }`}
                  >
                    <span
                      className={`inline-block h-[27px] w-[27px] transform rounded-full bg-white shadow transition-transform ${
                        config.autoPrepareEnabled ? 'translate-x-[22px]' : 'translate-x-[2px]'
                      }`}
                    />
                  </button>
                </div>

                <div className="flex items-center justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <p className="text-[14px] font-medium text-[var(--lg-text)]">
                      {t('signing.reminderTitle')}
                    </p>
                    <p className="lg-meta mt-0.5">{t('signing.reminderDesc')}</p>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    disabled={!configLoaded}
                    aria-checked={config.expiryReminderEnabled}
                    aria-label={t('signing.reminderAria')}
                    onClick={() =>
                      void handleToggleConfigFlag({
                        expiryReminderEnabled: !config.expiryReminderEnabled,
                      })
                    }
                    className={`relative inline-flex h-[31px] w-[51px] shrink-0 items-center rounded-full transition-colors disabled:opacity-45 ${
                      config.expiryReminderEnabled
                        ? 'bg-[var(--lg-green)]'
                        : 'bg-[var(--lg-surface-tertiary)]'
                    }`}
                  >
                    <span
                      className={`inline-block h-[27px] w-[27px] transform rounded-full bg-white shadow transition-transform ${
                        config.expiryReminderEnabled ? 'translate-x-[22px]' : 'translate-x-[2px]'
                      }`}
                    />
                  </button>
                </div>

                <div className="flex items-center justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <p className="text-[14px] font-medium text-[var(--lg-text)]">
                      {t('signing.selfRemoveExtTitle')}
                    </p>
                    <p className="lg-meta mt-0.5">{t('signing.selfRemoveExtDesc')}</p>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    disabled={!configLoaded}
                    aria-checked={config.removeExtensionsOnSelfRenew}
                    aria-label={t('signing.selfRemoveExtAria')}
                    onClick={() =>
                      void handleToggleConfigFlag({
                        removeExtensionsOnSelfRenew: !config.removeExtensionsOnSelfRenew,
                      })
                    }
                    className={`relative inline-flex h-[31px] w-[51px] shrink-0 items-center rounded-full transition-colors disabled:opacity-45 ${
                      config.removeExtensionsOnSelfRenew
                        ? 'bg-[var(--lg-green)]'
                        : 'bg-[var(--lg-surface-tertiary)]'
                    }`}
                  >
                    <span
                      className={`inline-block h-[27px] w-[27px] transform rounded-full bg-white shadow transition-transform ${
                        config.removeExtensionsOnSelfRenew
                          ? 'translate-x-[22px]'
                          : 'translate-x-[2px]'
                      }`}
                    />
                  </button>
                </div>
              </div>

              {/* 配对文件状态与导入 */}
              <div className="space-y-2.5 border-t border-[var(--lg-separator)] pt-3.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 text-[14px] font-medium text-[var(--lg-text)]">
                    <FileKey2 className="h-4 w-4 text-[var(--lg-accent)]" />
                    <span>{t('signing.pairingTitle')}</span>
                  </div>
                  <span
                    className="lg-tag"
                    data-tone={status?.hasPairingFile ? 'green' : 'red'}
                  >
                    {status?.hasPairingFile
                      ? t('signing.pairingReady')
                      : t('signing.pairingMissing')}
                  </span>
                </div>
                <p className="lg-meta leading-relaxed">
                  {status?.hasPairingFile
                    ? t('signing.pairingPath', {
                        path: status.pairingFilePath ?? 'Documents/Pairing/pairingFile.plist',
                      })
                    : t('signing.pairingHint')}
                </p>
                <button
                  type="button"
                  disabled={!isNativeIOS || pairingImporting}
                  onClick={() => void handleImportPairingByPicker()}
                  className="lg-pill-btn min-h-[40px] w-full px-3 text-[13px] font-medium"
                >
                  <FileKey2 className="h-3.5 w-3.5" />
                  <span>
                    {pairingImporting
                      ? t('signing.pairingImporting')
                      : t('signing.pairingPickBtn')}
                  </span>
                </button>
                <div className="flex gap-2">
                  <input
                    type="text"
                    value={pairingSchemeInput}
                    onChange={(e) => setPairingSchemeInput(e.target.value)}
                    placeholder={t('signing.pairingSchemePlaceholder')}
                    className="lg-input h-10 min-w-0 flex-1 px-3 text-[14px]"
                    disabled={!isNativeIOS || pairingImporting}
                  />
                  <button
                    type="button"
                    disabled={!isNativeIOS || pairingImporting || !pairingSchemeInput.trim()}
                    onClick={() => void handleImportPairingByScheme()}
                    className="lg-primary-pill min-h-[40px] shrink-0 px-3.5 text-[13px] font-semibold"
                  >
                    <Link2 className="h-3.5 w-3.5" />
                    <span>{t('common.import')}</span>
                  </button>
                </div>
              </div>

              {/* 10.7.0.1 回环通道探测与配置指引 */}
              <div className="space-y-2.5 border-t border-[var(--lg-separator)] pt-3.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 text-[14px] font-medium text-[var(--lg-text)]">
                    <Wifi className="h-4 w-4 text-[var(--lg-accent)]" />
                    <span>{t('signing.loopbackTitle', { ip: config.loopbackIp })}</span>
                  </div>
                  <button
                    type="button"
                    disabled={loopbackChecking}
                    onClick={() => void handleCheckLoopback()}
                    className="lg-pill-btn min-h-[44px] px-3.5 text-[12px] font-semibold text-[var(--lg-accent)]"
                  >
                    {loopbackChecking ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <RefreshCw className="h-3.5 w-3.5" />
                    )}
                    <span>{t('signing.loopbackCheckBtn')}</span>
                  </button>
                </div>

                {loopbackResult && (
                  <div
                    role="status"
                    data-tone={
                      loopbackResult.lockdownSessionOk && loopbackResult.installationProxyReachable
                        ? 'success'
                        : 'info'
                    }
                    className="lg-banner flex-col gap-1.5"
                  >
                    <p className="font-medium">{loopbackResult.message}</p>
                    <div className="lg-meta flex flex-wrap gap-x-3 gap-y-1">
                      <span>
                        {t('signing.loopbackPairing', {
                          state: loopbackResult.pairingValid
                            ? t('signing.loopbackValid')
                            : t('signing.loopbackInvalid'),
                        })}
                      </span>
                      <span>
                        {t('signing.loopbackLockdown', {
                          state: loopbackResult.lockdownSessionOk
                            ? t('signing.loopbackConnected')
                            : t('signing.loopbackDisconnected'),
                        })}
                      </span>
                      <span>
                        {t('signing.loopbackMisagent', {
                          state: loopbackResult.misagentReachable
                            ? t('signing.loopbackOk')
                            : t('signing.loopbackUnreachable'),
                        })}
                      </span>
                      <span>
                        {t('signing.loopbackInstallProxy', {
                          state: loopbackResult.installationProxyReachable
                            ? t('signing.loopbackReady')
                            : t('signing.loopbackUnreachable'),
                        })}
                      </span>
                    </div>
                  </div>
                )}

                <div className="rounded-[var(--lg-radius-inner)] bg-[var(--lg-surface-secondary)] p-3 text-[14px] leading-relaxed text-[var(--lg-text-secondary)]">
                  <p className="font-semibold text-[var(--lg-text)]">
                    {t('signing.vpnGuideTitle')}
                  </p>
                  <ul className="mt-1 list-disc space-y-0.5 pl-4">
                    <li>{t('signing.vpnGuide1')}</li>
                    <li>{t('signing.vpnGuide2')}</li>
                    <li>{t('signing.vpnGuide3')}</li>
                  </ul>
                </div>
              </div>

              {/* 自定义 Anisette、回环 IP 与 GitHub 镜像 */}
              <div className="space-y-3 border-t border-[var(--lg-separator)] pt-3.5">
                <div className="space-y-1.5">
                  <label className="block text-[13px] font-medium text-[var(--lg-text-secondary)]">
                    {t('signing.anisetteLabel')}
                  </label>
                  <input
                    type="url"
                    value={anisetteDraft}
                    onChange={(e) => setAnisetteDraft(e.target.value)}
                    placeholder={DEFAULT_SELF_SIGNING_CONFIG.anisetteUrl}
                    className="lg-input h-10 px-3 text-[15px]"
                  />
                </div>
                <div className="space-y-1.5">
                  <label className="block text-[13px] font-medium text-[var(--lg-text-secondary)]">
                    {t('signing.mirrorLabel')}
                  </label>
                  <input
                    type="url"
                    value={mirrorDraft}
                    onChange={(e) => setMirrorDraft(e.target.value)}
                    placeholder={t('signing.mirrorPlaceholder')}
                    className="lg-input h-10 px-3 text-[15px]"
                  />
                </div>
                <div className="space-y-1.5">
                  <label className="block text-[13px] font-medium text-[var(--lg-text-secondary)]">
                    {t('signing.loopbackIpLabel')}
                  </label>
                  <input
                    type="text"
                    value={loopbackIpDraft}
                    onChange={(e) => setLoopbackIpDraft(e.target.value)}
                    placeholder="10.7.0.1"
                    className="lg-input h-10 px-3 font-mono text-[15px]"
                  />
                </div>
                <button
                  type="button"
                  disabled={savingAdvanced}
                  onClick={() => void handleSaveAdvancedConfig()}
                  className="lg-primary-pill min-h-[42px] w-full px-4 text-[14px] font-semibold"
                >
                  {savingAdvanced && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  <span>{t('signing.saveAdvancedBtn')}</span>
                </button>
                <button
                  type="button"
                  disabled={!isNativeIOS || isBusy || resettingAnisetteCache}
                  onClick={() => void handleResetAnisetteCache()}
                  className="lg-pill-btn min-h-[40px] w-full px-4 text-[13.5px] font-medium"
                >
                  {resettingAnisetteCache ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <RefreshCw className="h-3.5 w-3.5" />
                  )}
                  <span>
                    {resettingAnisetteCache
                      ? t('signing.resetAnisetteResetting')
                      : t('signing.resetAnisetteBtn')}
                  </span>
                </button>
              </div>
            </div>
          )}
        </div>
      </section>

      {/* 底部实时进度条（自动避让 iOS 原生 Tab Bar 与底部安全区） */}
      {progress && (
        <div
          role="progressbar"
          aria-valuenow={progress.percent}
          aria-valuemin={0}
          aria-valuemax={100}
          className="lg-popover sticky z-20 p-3.5"
          style={{
            bottom: isNativeIOS
              ? 'calc(5.25rem + env(safe-area-inset-bottom))'
              : 'calc(1rem + env(safe-area-inset-bottom))',
          }}
        >
          <div className="flex items-center justify-between gap-2 text-[13px]">
            <span className="truncate font-medium text-[var(--lg-text)]">
              {progress.message}
            </span>
            <span className="shrink-0 font-mono font-semibold text-[var(--lg-accent)]">
              {Math.max(0, Math.min(100, progress.percent))}%
            </span>
          </div>
          <div className="lg-progress mt-2">
            <span
              style={{ width: `${Math.max(2, Math.min(100, progress.percent))}%` }}
            />
          </div>
        </div>
      )}
    </SubpageShell>
  );
}
