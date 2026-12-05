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
import { DEFAULT_SELF_SIGNING_CONFIG } from '../../../db';
import type {
  InstalledThirdPartyAppRecord,
  SelfSigningConfig,
} from '../../../types/schema';
import {
  EXPIRY_URGENT_SECONDS,
  getSigningRuntimeSnapshot,
  isNewerVersion,
  normalizeVersionTag,
  selfSigningService,
  setSigningRuntime,
  subscribeSigningRuntime,
  validateAnisetteUrl,
  validateHttpsMirrorUrl,
  validateLoopbackIp,
  type AppReleaseInfo,
  type SigningRuntimeSnapshot,
} from '../../../services/update/selfSigningService';
import { haptics } from '../../../utils/haptics';
import {
  presentNativeAlert,
  subscribeSelfSigningPairingImported,
  subscribeSelfSigningTwoFactor,
  type LoopbackCheckResult,
  type PickLocalIpaResult,
  type SelfSigningTwoFactorEvent,
  type SigningStatusResult,
} from '../../../utils/nativeIOSKit';
import { formatBytes, NoticeBanner, SubpageShell, type StatusNotice } from './shared';

type StagedLocalIpaPreview = Extract<PickLocalIpaResult, { cancelled: false }>;

export interface SigningUpdateSubpageProps {
  onBack: () => void;
}

function formatExpiryDate(unixSec: number | null): string {
  if (!unixSec || unixSec <= 0) return '未检测到签名描述文件';
  const d = new Date(unixSec * 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatCountdown(remainingSec: number | null): string {
  if (remainingSec === null) return '';
  if (remainingSec <= 0) return '已过期';
  const days = Math.floor(remainingSec / 86400);
  const hours = Math.floor((remainingSec % 86400) / 3600);
  const minutes = Math.floor((remainingSec % 3600) / 60);
  if (days > 0) {
    return `剩余 ${days} 天 ${hours} 小时 ${minutes} 分`;
  }
  if (hours > 0) {
    return `剩余 ${hours} 小时 ${minutes} 分`;
  }
  return `剩余 ${Math.max(1, minutes)} 分钟`;
}

export function SigningUpdateSubpage({ onBack }: SigningUpdateSubpageProps) {
  const isNativeIOS = isNativeIOSPlatform();
  const mountedRef = useRef(true);

  const [config, setConfig] = useState<SelfSigningConfig>({ ...DEFAULT_SELF_SIGNING_CONFIG });
  const [configLoaded, setConfigLoaded] = useState(false);

  const [status, setStatus] = useState<SigningStatusResult | null>(null);
  const [statusLoading, setStatusLoading] = useState(true);
  const [nowSec, setNowSec] = useState(() => Math.floor(Date.now() / 1000));

  const [latestRelease, setLatestRelease] = useState<AppReleaseInfo | null>(null);
  const [checkingRelease, setCheckingRelease] = useState(false);
  const [releaseError, setReleaseError] = useState<string | null>(null);

  const [notice, setNotice] = useState<StatusNotice | null>(null);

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
  activeStagedPathRef.current = pickedIpa?.stagedPath ?? null;

  // Apple 账号登录与 2FA 顶层浮层状态
  const [appleIdInput, setAppleIdInput] = useState('');
  const [passwordInput, setPasswordInput] = useState('');
  const [authBusy, setAuthBusy] = useState(false);
  const [twofaEvent, setTwofaEvent] = useState<SelfSigningTwoFactorEvent | null>(null);
  const [twofaCode, setTwofaCode] = useState('');
  const [selectedSmsNumberId, setSelectedSmsNumberId] = useState<number>(1);
  const [twofaSubmitting, setTwofaSubmitting] = useState(false);
  const twofaNonceRef = useRef<number | null>(null);
  twofaNonceRef.current = twofaEvent?.nonce ?? null;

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
          text: err instanceof Error ? err.message : '读取签名状态失败',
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
    async (mirrorUrl: string, force = false) => {
      if (mountedRef.current) {
        setCheckingRelease(true);
        setReleaseError(null);
      }
      try {
        const rel = await selfSigningService.fetchLatestRelease(mirrorUrl, force);
        if (mountedRef.current) {
          setLatestRelease(rel);
        }
        return rel;
      } catch (err) {
        if (mountedRef.current) {
          setReleaseError(err instanceof Error ? err.message : '检查最新版本失败');
        }
        return null;
      } finally {
        if (mountedRef.current) {
          setCheckingRelease(false);
        }
      }
    },
    [],
  );

  // 初始加载配置、签名状态、第三方已安装应用列表与 GitHub 最新版本，并在满足到期前 3 天条件时静默自动准备（绝不自动安装）
  useEffect(() => {
    mountedRef.current = true;
    let active = true;
    selfSigningService.ensureForegroundAutoPrepareListener();

    void (async () => {
      const [loadedCfg, thirdPartyList] = await Promise.all([
        selfSigningService.getConfig(),
        selfSigningService.getInstalledThirdPartyApps(),
      ]);
      if (!active) return;
      setConfig(loadedCfg);
      setAnisetteDraft(loadedCfg.anisetteUrl);
      setMirrorDraft(loadedCfg.githubMirror);
      setLoopbackIpDraft(loadedCfg.loopbackIp);
      setInstalledThirdPartyApps(thirdPartyList);
      setConfigLoaded(true);

      const [nextStatus, nextRel] = await Promise.all([
        refreshStatus(),
        refreshLatestRelease(loadedCfg.githubMirror, false),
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
    })();

    return () => {
      active = false;
      mountedRef.current = false;
      // 卸载时自动取消未决 2FA 会话，避免后端 OpGuard 锁死 5 分钟
      const pendingNonce = twofaNonceRef.current;
      if (pendingNonce !== null) {
        void selfSigningService
          .submit2FA({ nonce: pendingNonce, action: 'cancel' })
          .catch(() => undefined);
      }
      const leftover = activeStagedPathRef.current;
      if (leftover) {
        void selfSigningService.discardStagedIpa(leftover).catch(() => undefined);
      }
    };
  }, [isNativeIOS, refreshLatestRelease, refreshStatus]);

  // 实时倒计时刷新（每 30 秒更新一次显示）
  useEffect(() => {
    const timer = setInterval(() => {
      setNowSec(Math.floor(Date.now() / 1000));
    }, 30_000);
    return () => clearInterval(timer);
  }, []);

  // 订阅原生 2FA 与 URL Scheme 配对文件导入事件（含覆盖确认保护）
  useEffect(() => {
    const unTwofa = subscribeSelfSigningTwoFactor((ev) => {
      if (!mountedRef.current) return;
      setTwofaEvent(ev);
      setTwofaCode('');
      if (ev.numbers && ev.numbers.length > 0) {
        setSelectedSmsNumberId(ev.numbers[0].id);
      }
    });
    const unPairing = subscribeSelfSigningPairingImported((ev) => {
      if (!mountedRef.current) return;
      if (ev.requiresConfirmation && ev.pendingContentBase64) {
        const pendingBase64 = ev.pendingContentBase64;
        void (async () => {
          const choice = await presentNativeAlert({
            title: '覆盖现有配对文件？',
            message: `检测到外部配对文件导入链接${ev.udid ? `（UDID: ${ev.udid.slice(0, 8)}…）` : ''}。本机已存在有效配对文件，是否确认覆盖？`,
            actions: [
              { id: 'cancel', title: '保留现有', style: 'cancel' },
              { id: 'overwrite', title: '确认覆盖', style: 'destructive' },
            ],
          });
          if (choice !== 'overwrite' || !mountedRef.current) return;
          try {
            const res = await selfSigningService.importPairingFile({
              contentBase64: pendingBase64,
            });
            if (!mountedRef.current) return;
            if (res.imported) {
              setNotice({ type: 'success', text: '已确认覆盖并更新本机设备配对文件。' });
              await refreshStatus();
            }
          } catch (err) {
            if (mountedRef.current) {
              setNotice({
                type: 'error',
                text: err instanceof Error ? err.message : '覆盖导入配对文件失败',
              });
            }
          }
        })();
        return;
      }
      if (ev.imported) {
        setNotice({ type: 'success', text: '已通过链接成功导入设备配对文件。' });
        void refreshStatus();
      } else if (ev.error) {
        setNotice({ type: 'error', text: ev.error });
      }
    });
    return () => {
      unTwofa();
      unPairing();
    };
  }, [refreshStatus]);

  const liveRemainingSeconds = useMemo(() => {
    if (!status?.isProvisioned || !status.expiresAtUnix) return null;
    return Math.max(0, status.expiresAtUnix - nowSec);
  }, [status, nowSec]);

  const isExpiryUrgent =
    liveRemainingSeconds !== null && liveRemainingSeconds <= EXPIRY_URGENT_SECONDS;

  const hasUpdate = useMemo(() => {
    if (!status || !latestRelease) return false;
    return isNewerVersion(status.appVersion, latestRelease.tag);
  }, [status, latestRelease]);

  const preparedMatchesUpdate = useMemo(() => {
    if (!status?.hasPreparedPackage || !status.preparedPackage || !latestRelease) return false;
    return (
      normalizeVersionTag(status.preparedPackage.version) ===
      normalizeVersionTag(latestRelease.tag)
    );
  }, [status, latestRelease]);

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
            ? `已排程 ${res.scheduledCount} 条签名到期本地提醒（48 小时 / 12 小时前）。`
            : '未获得系统通知权限，请在 iOS「设置 → 通知」允许错题本发送提醒。',
        });
      }
    } catch (err) {
      if (!mountedRef.current) return;
      setConfig(prev);
      setNotice({
        type: 'error',
        text: err instanceof Error ? `保存设置失败：${err.message}` : '保存设置失败，已恢复原状态。',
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
      setNotice({ type: 'error', text: '请输入完整的 Apple ID 邮箱与密码。' });
      return;
    }
    setAuthBusy(true);
    setNotice(null);
    setTwofaEvent(null);
    try {
      const res = await selfSigningService.signIn({
        appleId: trimmedEmail,
        password: passwordInput,
        anisetteUrl: config.anisetteUrl,
        saveCredentials: true,
      });
      if (!mountedRef.current) return;
      setPasswordInput('');
      setTwofaEvent(null);
      setNotice({
        type: 'success',
        text: `已登录 ${res.appleId ?? trimmedEmail}，凭据已加密保存至本机 iOS 钥匙串。`,
      });
      await refreshStatus();
    } catch (err) {
      if (mountedRef.current) {
        setNotice({
          type: 'error',
          text: err instanceof Error ? err.message : 'Apple 账号登录失败',
        });
      }
    } finally {
      if (mountedRef.current) {
        setPasswordInput('');
        setAuthBusy(false);
      }
    }
  };

  const handleSubmit2FA = async (
    action: 'submit' | 'resend' | 'devices' | 'sms' | 'cancel',
    numberId?: number,
  ) => {
    if (!twofaEvent || twofaSubmitting) return;
    setTwofaSubmitting(true);
    try {
      await selfSigningService.submit2FA({
        nonce: twofaEvent.nonce,
        action,
        code: action === 'submit' ? twofaCode.trim() : undefined,
        numberId,
      });
      if (mountedRef.current && (action === 'submit' || action === 'cancel')) {
        setTwofaEvent(null);
        setTwofaCode('');
      }
    } catch (err) {
      if (mountedRef.current) {
        setNotice({
          type: 'error',
          text: err instanceof Error ? err.message : '提交双重认证失败',
        });
      }
    } finally {
      if (mountedRef.current) {
        setTwofaSubmitting(false);
      }
    }
  };

  const handleSignOut = async () => {
    if (!isNativeIOS || isBusy) return;
    const actionId = await presentNativeAlert({
      title: '退出 Apple 账号',
      message: '退出后将清除本机 iOS 钥匙串中的签名凭据与证书私钥，暂停自动续签准备。',
      actions: [
        { id: 'cancel', title: '取消', style: 'cancel' },
        { id: 'signout', title: '退出登录', style: 'destructive' },
      ],
    });
    if (actionId !== 'signout' || !mountedRef.current) return;

    setAuthBusy(true);
    setNotice(null);
    try {
      await selfSigningService.signOut();
      if (!mountedRef.current) return;
      setNotice({ type: 'info', text: '已退出 Apple 账号并清理本机钥匙串凭据。' });
      await refreshStatus();
    } catch (err) {
      if (mountedRef.current) {
        setNotice({
          type: 'error',
          text: err instanceof Error ? err.message : '退出登录失败',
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
      title: '安装已准备的签名包',
      message: `即将通过本机回环（${config.loopbackIp}）覆盖安装${versionLabel ? ` ${versionLabel}` : ''}。安装过程中应用会短暂重启，所有错题与本地数据均会完整保留。请确认 LocalDevVPN / Karing 回环已开启。`,
      actions: [
        { id: 'cancel', title: '暂不安装', style: 'cancel' },
        { id: 'install', title: '立即安装', style: 'default' },
      ],
    });
    if (actionId !== 'install') return;

    setSigningRuntime({
      activeTask: 'install',
      progress: {
        phase: 'install',
        stage: 'connect',
        message: '正在连接本机回环安装通道…',
        percent: 4,
      },
    });
    setNotice(null);
    try {
      await selfSigningService.installPrepared(config.loopbackIp);
      if (mountedRef.current) {
        setNotice({
          type: 'success',
          text: '安装指令已提交至系统，应用刷新签名后将自动生效。',
        });
      }
      await refreshStatus();
    } catch (err) {
      if (mountedRef.current) {
        setNotice({
          type: 'error',
          text: err instanceof Error ? err.message : '本机安装失败',
        });
      }
    } finally {
      setSigningRuntime({ activeTask: 'none', progress: null });
    }
  };

  const handleDownloadAndPrepareUpdate = async () => {
    if (!isNativeIOS || isBusy || !latestRelease) return;
    if (preparedMatchesUpdate) {
      await confirmAndInstallPrepared(latestRelease.tag);
      return;
    }

    setSigningRuntime({
      activeTask: 'prepare_update',
      progress: {
        phase: 'prepare',
        stage: 'download',
        message: `正在拉取官方 ${latestRelease.tag} 安装包…`,
        percent: 3,
        targetVersion: latestRelease.tag,
      },
    });
    setNotice(null);
    try {
      const prepared = await selfSigningService.prepareUpdate(latestRelease, config);
      await refreshStatus();
      if (mountedRef.current) {
        setNotice({
          type: 'success',
          text: `版本 ${prepared.version} 已完成官方校验与离线重签名，请点按「安装」生效。`,
        });
      }
    } catch (err) {
      if (mountedRef.current) {
        setNotice({
          type: 'error',
          text: err instanceof Error ? err.message : '下载或离线重签名更新失败',
        });
      }
    } finally {
      setSigningRuntime({ activeTask: 'none', progress: null });
    }
  };

  const handlePrepareRenewal = async () => {
    if (!isNativeIOS || isBusy) return;
    setSigningRuntime({
      activeTask: 'prepare_renew',
      progress: {
        phase: 'prepare',
        stage: 'bundle',
        message: '正在准备离线续签包…',
        percent: 5,
        targetVersion: status?.appVersion ?? null,
      },
    });
    setNotice(null);
    try {
      const prepared = await selfSigningService.prepareRenewal(
        status?.appVersion ?? 'local',
        config,
      );
      await refreshStatus();
      if (mountedRef.current) {
        setNotice({
          type: 'success',
          text: `续签包（${prepared.version}）已离线重签名就绪，点按下方「安装已准备的续签」即可刷新有效期。`,
        });
      }
    } catch (err) {
      if (mountedRef.current) {
        setNotice({
          type: 'error',
          text: err instanceof Error ? err.message : '准备续签包失败',
        });
      }
    } finally {
      setSigningRuntime({ activeTask: 'none', progress: null });
    }
  };

  const handleClearPrepared = async () => {
    if (!isNativeIOS || isBusy) return;
    try {
      await selfSigningService.clearPrepared();
      await refreshStatus();
      if (mountedRef.current) {
        setNotice({ type: 'info', text: '已清理暂存的预签安装包缓存。' });
      }
    } catch (err) {
      if (mountedRef.current) {
        setNotice({
          type: 'error',
          text: err instanceof Error ? err.message : '清理缓存失败',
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
          text: err instanceof Error ? err.message : '回环通道检测失败',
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
          text: `已导入配对文件至 ${res.path ?? 'Documents/Pairing/pairingFile.plist'}。`,
        });
        await refreshStatus();
      }
    } catch (err) {
      if (mountedRef.current) {
        setNotice({
          type: 'error',
          text: err instanceof Error ? err.message : '导入配对文件失败',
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
      setNotice({ type: 'error', text: '请先粘贴 mistakebook://pairing?data=... 链接。' });
      return;
    }
    setPairingImporting(true);
    setNotice(null);
    try {
      const res = await selfSigningService.importPairingFile({ url: raw });
      if (!mountedRef.current) return;
      if (res.imported) {
        setPairingSchemeInput('');
        setNotice({ type: 'success', text: '已通过 URL Scheme 成功导入设备配对文件。' });
        await refreshStatus();
      }
    } catch (err) {
      if (mountedRef.current) {
        setNotice({
          type: 'error',
          text: err instanceof Error ? err.message : '解析配对链接失败',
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
      setNotice({ type: 'success', text: '已保存高级签名与网络配置。' });
      void refreshLatestRelease(next.githubMirror, true);
    } catch (err) {
      if (mountedRef.current) {
        setNotice({
          type: 'error',
          text: err instanceof Error ? err.message : '保存高级配置失败',
        });
      }
    } finally {
      if (mountedRef.current) {
        setSavingAdvanced(false);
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
      setPickedIpa(result);
      setRemoveExtensionsOpt(result.extensions.length > 0);
      setCacheForRenewalOpt(true);
    } catch (err) {
      if (mountedRef.current) {
        setNotice({
          type: 'error',
          text: err instanceof Error ? err.message : '读取所选 IPA 文件失败',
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
    setPickedIpa(null);
    if (staged) {
      await selfSigningService.discardStagedIpa(staged).catch(() => undefined);
    }
  };

  const handleConfirmLocalIpa = async () => {
    if (!isNativeIOS || isBusy || !pickedIpa) return;
    const target = pickedIpa;
    setSigningRuntime({
      activeTask: 'local_ipa',
      progress: {
        phase: 'local_install',
        stage: 'inspect',
        message: target.isSelfUpdate
          ? `正在离线重签名「${target.appName}」更新包…`
          : `正在签名并安装「${target.appName}」…`,
        percent: 4,
        targetVersion: target.version,
      },
    });
    setNotice(null);
    try {
      const { outcome, installedApps } = await selfSigningService.installLocalIpa({
        stagedPath: target.stagedPath,
        removeExtensions: target.isSelfUpdate ? false : removeExtensionsOpt,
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
            text: `本地更新包（v${outcome.preparedInfo.version}）已离线重签名就绪，请点按上方「安装已准备的续签」开始安装。`,
          });
        }
      } else {
        setNotice({
          type: 'success',
          text: outcome.cachedIpaPath
            ? `「${outcome.appName}」已安装到 iPhone，并已缓存原 IPA（${formatBytes(outcome.cachedSizeBytes)}）供 7 天后一键续签。`
            : `「${outcome.appName}」已签名并安装到你的 iPhone！`,
        });
      }
    } catch (err) {
      if (mountedRef.current) {
        setNotice({
          type: 'error',
          text: err instanceof Error ? err.message : '本地 IPA 处理失败',
        });
      }
    } finally {
      setSigningRuntime({ activeTask: 'none', progress: null });
    }
  };

  const handleRenewThirdPartyApp = async (record: InstalledThirdPartyAppRecord) => {
    if (!isNativeIOS || isBusy) return;
    if (!record.cachedIpaPath) {
      const actionId = await presentNativeAlert({
        title: '未缓存原 IPA 文件',
        message: `「${record.appName}」此前未开启缓存或缓存已被清理。请重新从「文件」选择该应用的 .ipa 安装包，使用同一 Apple ID 安装即可保留全部数据。`,
        actions: [
          { id: 'cancel', title: '取消', style: 'cancel' },
          { id: 'pick', title: '选择 IPA 文件', style: 'default' },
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
        message: `正在原地重签并续期「${record.appName}」…`,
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
        text: `「${outcome.appName}」已原地续签完成，有效期已刷新至 ${formatExpiryDate(outcome.expiresAt)}。`,
      });
    } catch (err) {
      if (mountedRef.current) {
        setNotice({
          type: 'error',
          text: err instanceof Error ? err.message : `续签「${record.appName}」失败`,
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
            { id: 'cancel', title: '取消', style: 'cancel' as const },
            {
              id: 'clear_cache',
              title: `仅清理缓存 (${formatBytes(record.cachedSizeBytes)})`,
              style: 'default' as const,
            },
            { id: 'remove_record', title: '清理缓存并移除记录', style: 'destructive' as const },
          ]
        : [
            { id: 'cancel', title: '取消', style: 'cancel' as const },
            { id: 'remove_record', title: '移除记录', style: 'destructive' as const },
          ];
      choice = await presentNativeAlert({
        title: `管理「${record.appName}」`,
        message: hasCache
          ? '清理缓存可释放手机存储空间（不影响已安装的应用），但下次续签需重新选择原 IPA；移除记录不会卸载桌面上的应用。'
          : '仅从本列表移除该应用的续签记录，不会卸载手机桌面上的应用。',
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
          text: `已清理「${record.appName}」的本地缓存（释放 ${formatBytes(record.cachedSizeBytes)}）。`,
        });
      } else if (choice === 'remove_record') {
        const updated = await selfSigningService.removeThirdPartyAppRecord(record);
        if (!mountedRef.current) return;
        setInstalledThirdPartyApps(updated);
        setNotice({ type: 'info', text: `已移除「${record.appName}」记录。` });
      }
    } catch (err) {
      if (mountedRef.current) {
        setNotice({
          type: 'error',
          text: err instanceof Error ? err.message : '操作失败',
        });
      }
    }
  };

  const handleRefreshAll = useCallback(() => {
    void refreshStatus();
    void refreshLatestRelease(config.githubMirror, true);
  }, [config.githubMirror, refreshLatestRelease, refreshStatus]);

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
      title="安装签名与更新"
      onBack={onBack}
      rightAction={
        <button
          type="button"
          onClick={handleRefreshAll}
          disabled={checkingRelease || statusLoading}
          className="inline-flex h-8 w-8 items-center justify-center rounded-full text-[var(--lg-accent)] active:opacity-65 disabled:opacity-40"
          aria-label="刷新签名与版本状态"
        >
          <RefreshCw className={`h-4 w-4 ${checkingRelease || statusLoading ? 'animate-spin' : ''}`} />
        </button>
      }
      nativeRightItems={nativeRightItems}
      onNativeRightItemPress={handleNativeRightItemPress}
    >
      {!isNativeIOS && (
        <div role="status" data-tone="info" className="lg-banner">
          <ShieldCheck className="lg-banner-icon h-4 w-4" />
          <span className="min-w-0 flex-1 break-words">
            当前为非 iOS 原生环境，页面仅展示版本检测与预览状态；端内离线重签名与 10.7.0.1 回环安装需在 iPhone 端运行。
          </span>
        </div>
      )}

      <NoticeBanner notice={notice} />

      {/* 组 1：版本与签名状态 */}
      <section>
        <h3 className="lg-group-header">版本与签名状态</h3>
        <div className="lg-inset-group">
          {/* 当前版本 */}
          <div className="lg-list-row justify-between py-3">
            <span className="lg-row-title">版本</span>
            <div className="text-right">
              <span className="font-mono text-[14px] font-medium text-[var(--lg-text)]">
                {status ? `v${normalizeVersionTag(status.appVersion) || status.appVersion}` : '读取中…'}
              </span>
              {status?.buildNumber && status.buildNumber !== '0' && (
                <span className="lg-meta ml-1.5">({status.buildNumber})</span>
              )}
              {status?.teamName && (
                <div className="lg-meta mt-0.5">签名团队：{status.teamName}</div>
              )}
            </div>
          </div>

          {/* 最新版本 */}
          <div className="lg-list-row justify-between py-3">
            <div className="flex min-w-0 items-center gap-2">
              <span className="lg-row-title flex-none">最新版本</span>
              {hasUpdate && latestRelease && (
                <span className="lg-tag" data-tone="accent">
                  <Sparkles className="h-3 w-3" />
                  新版本
                </span>
              )}
            </div>
            <div className="text-right">
              {checkingRelease ? (
                <span className="lg-meta inline-flex items-center gap-1">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  检测中…
                </span>
              ) : latestRelease ? (
                <div>
                  <span className="font-mono text-[14px] font-medium text-[var(--lg-text)]">
                    {latestRelease.tag}
                  </span>
                  <div className="lg-meta mt-0.5">
                    {latestRelease.sha256Official
                      ? '官方 SHA-256 已就绪'
                      : '未获取到官方 SHA-256（将直连 GitHub）'}
                  </div>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => void refreshLatestRelease(config.githubMirror, true)}
                  className="text-[13px] font-medium text-[var(--lg-accent)] active:opacity-65"
                >
                  {releaseError ? '检测失败，点此重试' : '点此检查'}
                </button>
              )}
            </div>
          </div>

          {/* 安装签名有效期至 */}
          <div className="lg-list-row justify-between py-3">
            <span className="lg-row-title">安装签名有效期至</span>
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
                  {statusLoading ? '解析中…' : '未嵌入签名描述文件'}
                </span>
              )}
            </div>
          </div>
        </div>
      </section>

      {/* 组 2：更新与续签 */}
      <section>
        <h3 className="lg-group-header">更新与续签</h3>
        <div className="lg-inset-group">
          <div className="lg-list-row flex-col items-stretch gap-3 py-3.5">
            {/* 下载并安装更新 */}
            <button
              type="button"
              disabled={!isNativeIOS || !hasUpdate || isBusy}
              onClick={() => void handleDownloadAndPrepareUpdate()}
              className="lg-primary-pill min-h-[44px] w-full px-4 text-[15px] font-semibold"
            >
              {activeTask === 'prepare_update' ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Download className="h-4 w-4" />
              )}
              <span>
                {!hasUpdate
                  ? '当前已是最新版本'
                  : preparedMatchesUpdate
                    ? `安装已准备的更新 (${latestRelease?.tag})`
                    : `下载并准备更新 (${latestRelease?.tag})`}
              </span>
            </button>

            {/* 已有就绪包时突出显示「安装已准备的续签」 */}
            {status?.hasPreparedPackage && status.preparedPackage ? (
              <div className="space-y-3 rounded-[var(--lg-radius-inner)] bg-[var(--lg-green-soft)] p-3.5">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5 text-[14px] font-semibold text-[var(--lg-green)]">
                      <CheckCircle2 className="h-4 w-4 shrink-0" />
                      <span>已准备就绪（{status.preparedPackage.version}）</span>
                    </div>
                    {status.preparedPackage.expiresAt && (
                      <p className="lg-meta mt-0.5">
                        新签名有效期至：{formatExpiryDate(status.preparedPackage.expiresAt)}
                      </p>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleClearPrepared()}
                    disabled={isBusy}
                    className="lg-icon-btn"
                    aria-label="清除已准备的暂存包"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>

                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    disabled={!isNativeIOS || isBusy}
                    onClick={() => void confirmAndInstallPrepared(status.preparedPackage?.version)}
                    className="inline-flex min-h-[40px] items-center justify-center gap-1.5 rounded-full bg-[var(--lg-icon-green)] px-3 text-[13px] font-semibold text-white transition-transform active:scale-[0.96] disabled:opacity-45"
                  >
                    {activeTask === 'install' ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <ShieldCheck className="h-3.5 w-3.5" />
                    )}
                    <span>安装已准备的续签</span>
                  </button>
                  <button
                    type="button"
                    disabled={!isNativeIOS || isBusy}
                    onClick={() => void handlePrepareRenewal()}
                    className="lg-pill-btn min-h-[40px] px-3 text-[13px] font-medium"
                  >
                    {activeTask === 'prepare_renew' ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <RefreshCw className="h-3.5 w-3.5" />
                    )}
                    <span>重新准备</span>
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
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <RefreshCw className="h-4 w-4" />
                )}
                <span>立即准备续期</span>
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
              className="lg-row-icon"
              style={{ background: 'var(--lg-icon-blue)' }}
            >
              {pickingLocalIpa ? (
                <Loader2 className="h-[17px] w-[17px] animate-spin" />
              ) : (
                <FolderOpen className="h-[17px] w-[17px]" strokeWidth={2.1} />
              )}
            </span>
            <div className="min-w-0 flex-1">
              <div className="lg-row-title truncate">从文件选择 IPA 更新 / 安装</div>
              <div className="lg-meta mt-0.5 truncate">
                {pickingLocalIpa
                  ? '正在流式读取并解析安装包信息…'
                  : '支持离线更新错题本或签名安装其他 .ipa 应用'}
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
                      {pickedIpa.isSelfUpdate ? '更新错题本' : '安装其他应用'}
                    </span>
                  </div>
                  <div className="lg-meta mt-1 space-y-0.5">
                    <div className="font-mono">
                      版本：v{normalizeVersionTag(pickedIpa.version) || pickedIpa.version}
                      {pickedIpa.buildNumber && pickedIpa.buildNumber !== '0'
                        ? ` (${pickedIpa.buildNumber})`
                        : ''}
                      {' · '}
                      {formatBytes(pickedIpa.fileSizeBytes)}
                    </div>
                    <div className="truncate font-mono">Bundle ID：{pickedIpa.bundleId}</div>
                  </div>
                </div>

                {!pickedIpa.isSelfUpdate && (
                  <div className="space-y-3 border-t border-[var(--lg-separator)] pt-3">
                    {/* 开关 1：移除应用扩展（推荐） */}
                    <div className="flex items-center justify-between gap-3">
                      <div className="min-w-0 flex-1">
                        <p className="text-[14px] font-medium text-[var(--lg-text)]">
                          移除应用扩展（推荐）
                        </p>
                        <p className="lg-meta mt-0.5">
                          {pickedIpa.extensions.length > 0
                            ? `检测到 ${pickedIpa.extensions.length} 个扩展，移除可节省免费 Apple ID 每周 10 个 App ID 额度。`
                            : '未检测到 PlugIns 应用扩展。'}
                        </p>
                      </div>
                      <button
                        type="button"
                        role="switch"
                        disabled={isBusy}
                        aria-checked={removeExtensionsOpt}
                        aria-label="切换移除应用扩展开关"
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
                          缓存 IPA 以便 7 天后一键续签
                        </p>
                        <p className="lg-meta mt-0.5">
                          将保留原包副本（约占用 {formatBytes(pickedIpa.fileSizeBytes)}），后续可一键原地续签保数据。
                        </p>
                      </div>
                      <button
                        type="button"
                        role="switch"
                        disabled={isBusy}
                        aria-checked={cacheForRenewalOpt}
                        aria-label="切换缓存 IPA 以便续签开关"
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
                  免费 Apple ID 最多同时激活 3 个自签应用（含错题本），安装与续签需开启 10.7.0.1 本机回环通道。
                </p>

                <div className="grid grid-cols-2 gap-2 pt-0.5">
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() => void handleCancelPickedIpa()}
                    className="lg-pill-btn min-h-[40px] px-3 text-[14px] font-medium"
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() => void handleConfirmLocalIpa()}
                    className="lg-primary-pill min-h-[40px] px-3 text-[14px] font-semibold"
                  >
                    {activeTask === 'local_ipa' && (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    )}
                    <span>{pickedIpa.isSelfUpdate ? '准备更新' : '签名并安装'}</span>
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
        <p className="lg-group-footer">
          应用会在安装签名到期前 3 天自动准备续期，或在有可用更新时提前准备。点一下「安装」后才会开始安装。
        </p>
      </section>

      {/* 已安装的其他自签应用列表（仅在本地有记录时展示） */}
      {installedThirdPartyApps.length > 0 && (
        <section>
          <h3 className="lg-group-header">已安装的其他应用</h3>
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
                            : '有效期未知'}
                        </span>
                      </span>
                      <span className="lg-meta">
                        {hasCachedIpa
                          ? `已缓存 ${formatBytes(app.cachedSizeBytes)}`
                          : '未缓存原包'}
                      </span>
                    </div>
                  </div>

                  <div className="flex shrink-0 items-center gap-1.5">
                    <button
                      type="button"
                      disabled={!isNativeIOS || isBusy}
                      onClick={() => void handleRenewThirdPartyApp(app)}
                      className="lg-pill-btn min-h-[32px] px-3 text-[12px] font-semibold text-[var(--lg-accent)]"
                    >
                      {isRenewingThis ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <RefreshCw className="h-3.5 w-3.5" />
                      )}
                      <span>{isRenewingThis ? '续签中' : '续签'}</span>
                    </button>
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => void handleManageThirdPartyApp(app)}
                      className="lg-icon-btn"
                      aria-label={`清理缓存或移除 ${app.appName}`}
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
        <h3 className="lg-group-header">账号与高级</h3>
        <div className="lg-inset-group">
          {/* Apple 账号 */}
          <div className="lg-list-row flex-col items-stretch gap-3 py-3.5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <KeyRound className="h-4 w-4 text-[var(--lg-accent)]" />
                <span className="text-[15px] font-medium text-[var(--lg-text)]">Apple 账号</span>
              </div>
              {status?.signedIn && (
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() => void handleSignOut()}
                  className="inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[13px] font-medium text-[var(--lg-red)] active:opacity-70 disabled:opacity-40"
                >
                  <LogOut className="h-3.5 w-3.5" />
                  <span>退出</span>
                </button>
              )}
            </div>

            {status?.signedIn ? (
              <div role="status" data-tone="success" className="lg-banner">
                <CheckCircle2 className="lg-banner-icon h-4 w-4" />
                <div className="min-w-0 flex-1">
                  <div className="font-medium break-all">{status.appleId ?? '已登录 Apple 账号'}</div>
                  <p className="lg-meta mt-0.5">
                    凭据仅加密存放在本机 iOS 钥匙串中，无需连线电脑即可自动准备续签。
                  </p>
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
                  placeholder="Apple ID 邮箱（如 name@icloud.com）"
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
                  placeholder="Apple ID 密码"
                  className="lg-input h-10 px-3 text-[15px]"
                  disabled={!isNativeIOS || isBusy}
                />
                <button
                  type="submit"
                  disabled={!isNativeIOS || isBusy}
                  className="lg-primary-pill min-h-[42px] w-full px-4 text-[14px] font-semibold"
                >
                  {authBusy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  <span>{authBusy ? '正在验证 Apple 账号…' : '登录 Apple 账号'}</span>
                </button>
                <p className="lg-meta leading-relaxed">
                  账号密码直连苹果官方 GSA 接口，仅存本机 iOS 钥匙串，严禁上传任何第三方服务器；登录后无需连线电脑即可在手机端直接续签。
                </p>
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
              <div className="lg-row-title">高级</div>
              <div className="lg-meta mt-0.5 truncate">
                配对文件 · {config.loopbackIp} 回环通道 · Anisette 与镜像设置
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
                      到期前 3 天自动准备续签
                    </p>
                    <p className="lg-meta mt-0.5">
                      回到前台时自动完成离线重签名，绝不静默强杀安装。
                    </p>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    disabled={!configLoaded}
                    aria-checked={config.autoPrepareEnabled}
                    aria-label="切换自动准备续签开关"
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
                      签名到期本地通知提醒
                    </p>
                    <p className="lg-meta mt-0.5">
                      在到期前 48 小时与 12 小时各发送一条去重本地提醒。
                    </p>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    disabled={!configLoaded}
                    aria-checked={config.expiryReminderEnabled}
                    aria-label="切换签名到期提醒开关"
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
              </div>

              {/* 配对文件状态与导入 */}
              <div className="space-y-2.5 border-t border-[var(--lg-separator)] pt-3.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 text-[14px] font-medium text-[var(--lg-text)]">
                    <FileKey2 className="h-4 w-4 text-[var(--lg-accent)]" />
                    <span>设备配对文件（Pairing File）</span>
                  </div>
                  <span
                    className="lg-tag"
                    data-tone={status?.hasPairingFile ? 'green' : 'red'}
                  >
                    {status?.hasPairingFile ? '已就绪' : '未导入'}
                  </span>
                </div>
                <p className="lg-meta leading-relaxed">
                  {status?.hasPairingFile
                    ? `已保存在沙盒：${status.pairingFilePath ?? 'Documents/Pairing/pairingFile.plist'}`
                    : '桌面安装助手首次 USB 安装时会自动写入；也可通过下方文件选择器或 URL Scheme 兜底导入。'}
                </p>
                <button
                  type="button"
                  disabled={!isNativeIOS || pairingImporting}
                  onClick={() => void handleImportPairingByPicker()}
                  className="lg-pill-btn min-h-[40px] w-full px-3 text-[13px] font-medium"
                >
                  <FileKey2 className="h-3.5 w-3.5" />
                  <span>{pairingImporting ? '正在导入…' : '从「文件」选择导入 .plist 配对文件'}</span>
                </button>
                <div className="flex gap-2">
                  <input
                    type="text"
                    value={pairingSchemeInput}
                    onChange={(e) => setPairingSchemeInput(e.target.value)}
                    placeholder="粘贴 mistakebook://pairing?data=... 链接"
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
                    <span>导入</span>
                  </button>
                </div>
              </div>

              {/* 10.7.0.1 回环通道探测与配置指引 */}
              <div className="space-y-2.5 border-t border-[var(--lg-separator)] pt-3.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 text-[14px] font-medium text-[var(--lg-text)]">
                    <Wifi className="h-4 w-4 text-[var(--lg-accent)]" />
                    <span>本机回环通道（{config.loopbackIp}）</span>
                  </div>
                  <button
                    type="button"
                    disabled={loopbackChecking}
                    onClick={() => void handleCheckLoopback()}
                    className="lg-pill-btn min-h-[32px] px-3 text-[12px] font-semibold text-[var(--lg-accent)]"
                  >
                    {loopbackChecking ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <RefreshCw className="h-3.5 w-3.5" />
                    )}
                    <span>检测连通性</span>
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
                      <span>配对文件：{loopbackResult.pairingValid ? '有效' : '异常'}</span>
                      <span>Lockdown：{loopbackResult.lockdownSessionOk ? '已连通' : '未连通'}</span>
                      <span>Misagent：{loopbackResult.misagentReachable ? '正常' : '不可达'}</span>
                      <span>安装代理：{loopbackResult.installationProxyReachable ? '就绪' : '不可达'}</span>
                    </div>
                  </div>
                )}

                <div className="rounded-[var(--lg-radius-inner)] bg-[var(--lg-surface-secondary)] p-3 text-[12px] leading-relaxed text-[var(--lg-text-secondary)]">
                  <p className="font-semibold text-[var(--lg-text)]">
                    LocalDevVPN / Karing / Shadowrocket 回环指引
                  </p>
                  <ul className="mt-1 list-disc space-y-0.5 pl-4">
                    <li>推荐直接开启 <strong>LocalDevVPN</strong>（零配置自动提供 10.7.0.1 回环，无需常驻，仅点按「安装」时开启即可）。</li>
                    <li>若使用 <strong>Karing</strong> 或 <strong>Shadowrocket</strong>，请将 10.7.0.1/32（TCP 62078）配置为直连/本机回环路由并开启本地 VPN 开关。</li>
                    <li>离线重签名准备阶段可无需开启回环 VPN；仅最终点按「安装」覆盖本机时需要回环通道。</li>
                  </ul>
                </div>
              </div>

              {/* 自定义 Anisette、回环 IP 与 GitHub 镜像 */}
              <div className="space-y-3 border-t border-[var(--lg-separator)] pt-3.5">
                <div className="space-y-1.5">
                  <label className="block text-[13px] font-medium text-[var(--lg-text-secondary)]">
                    Anisette v3 认证服务器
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
                    GitHub 下载加速镜像（仅支持 https://，留空直连）
                  </label>
                  <input
                    type="url"
                    value={mirrorDraft}
                    onChange={(e) => setMirrorDraft(e.target.value)}
                    placeholder="例如 https://gh-proxy.com/"
                    className="lg-input h-10 px-3 text-[15px]"
                  />
                </div>
                <div className="space-y-1.5">
                  <label className="block text-[13px] font-medium text-[var(--lg-text-secondary)]">
                    本机回环 IP 地址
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
                  <span>保存高级配置</span>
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

      {/* 顶层 2FA 双重认证模态浮层（无论从哪一组触发登录/续签均立即可见，支持多手机号选择） */}
      {twofaEvent && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Apple 双重认证验证码"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 px-5 backdrop-blur-sm"
        >
          <div className="lg-popover w-full max-w-sm space-y-3.5 p-5">
            <div className="space-y-1">
              <div className="text-[16px] font-semibold text-[var(--lg-text)]">
                请输入 6 位双重认证验证码
              </div>
              <p className="text-[13px] leading-relaxed text-[var(--lg-text-secondary)]">
                {twofaEvent.hint}
              </p>
              {twofaEvent.lastError && (
                <p className="text-[13px] font-medium text-[var(--lg-red)]">
                  {twofaEvent.lastError}
                </p>
              )}
            </div>

            <input
              type="text"
              inputMode="numeric"
              autoFocus
              maxLength={6}
              value={twofaCode}
              onChange={(e) => setTwofaCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
              placeholder="6 位数字验证码"
              className="lg-input h-12 px-3 text-center font-mono text-[20px] tracking-[0.28em]"
            />

            {twofaEvent.numbers && twofaEvent.numbers.length > 0 && (
              <div className="space-y-1.5">
                <p className="lg-meta">接收短信的受信任手机号</p>
                <div className="space-y-1.5">
                  {twofaEvent.numbers.map((num) => {
                    const selected = selectedSmsNumberId === num.id;
                    return (
                      <button
                        key={num.id}
                        type="button"
                        disabled={twofaSubmitting}
                        onClick={() => {
                          void haptics.selection();
                          setSelectedSmsNumberId(num.id);
                        }}
                        className={`flex w-full items-center justify-between rounded-[var(--lg-radius-control)] px-3 py-2 text-[13px] transition-colors ${
                          selected
                            ? 'bg-[var(--lg-accent-soft)] font-semibold text-[var(--lg-accent)]'
                            : 'bg-[var(--lg-surface-secondary)] text-[var(--lg-text)]'
                        }`}
                      >
                        <span className="font-mono">{num.numberWithDialCode}</span>
                        {selected && <CheckCircle2 className="h-4 w-4 shrink-0" />}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            <div className="space-y-2 pt-1">
              <button
                type="button"
                disabled={twofaSubmitting || twofaCode.trim().length < 6}
                onClick={() => void handleSubmit2FA('submit')}
                className="lg-primary-pill min-h-[44px] w-full px-4 text-[15px] font-semibold"
              >
                {twofaSubmitting && <Loader2 className="h-4 w-4 animate-spin" />}
                <span>确认验证</span>
              </button>
              <div className="grid grid-cols-3 gap-2">
                <button
                  type="button"
                  disabled={twofaSubmitting}
                  onClick={() => void handleSubmit2FA('resend')}
                  className="lg-pill-btn min-h-[38px] px-2 text-[13px] font-medium"
                >
                  重发
                </button>
                <button
                  type="button"
                  disabled={twofaSubmitting}
                  onClick={() =>
                    void handleSubmit2FA(
                      'sms',
                      selectedSmsNumberId || twofaEvent.numbers?.[0]?.id || 1,
                    )
                  }
                  className="lg-pill-btn min-h-[38px] px-2 text-[13px] font-medium"
                >
                  短信验证
                </button>
                <button
                  type="button"
                  disabled={twofaSubmitting}
                  onClick={() => void handleSubmit2FA('cancel')}
                  className="lg-pill-btn min-h-[38px] px-2 text-[13px] font-medium text-[var(--lg-red)]"
                >
                  取消
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </SubpageShell>
  );
}
