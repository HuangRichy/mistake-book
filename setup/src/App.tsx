import { useCallback, useEffect, useRef, useState } from 'react';
import {
  api,
  parseError,
  type AccountView,
  type AppInfo,
  type AppSettings,
  type CertRevokeEvent,
  type DualUpdateTarget,
  type TwoFactorEvent,
} from './api';
import FriendlyErrorBox from './components/FriendlyErrorBox';
import { dict, type Lang } from './i18n';
import { evaluateSetupDualUpdate } from './utils/autoUpdatePolicy';
import { openOfficialReleaseUrl, resolveOfficialReleaseUrl } from './utils/openReleaseLink';
import SetupScreen from './screens/Setup';
import DevicesScreen from './screens/Devices';
import SettingsScreen from './screens/Settings';

type Tab = 'setup' | 'devices' | 'settings';
export type InstallSource = 'setup' | 'devices';

function formatCertExpiry(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(trimmed);
  return match ? match[1] : trimmed;
}

function IconInstall() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 3v12" />
      <path d="m7 10 5 5 5-5" />
      <path d="M5 20h14" />
    </svg>
  );
}

function IconPhone() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="6" y="2" width="12" height="20" rx="2.5" />
      <line x1="12" y1="18" x2="12.01" y2="18" />
    </svg>
  );
}

function IconSettings() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.01a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.01a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z" />
    </svg>
  );
}

export default function App() {
  const [tab, setTab] = useState<Tab>('setup');
  const [lang, setLang] = useState<Lang>(() => {
    const saved = localStorage.getItem('mb-setup-lang');
    return saved === 'en' ? 'en' : 'zh';
  });
  const [appInfo, setAppInfo] = useState<AppInfo | null>(null);
  const [account, setAccount] = useState<AccountView | null>(null);
  const [minimizeToTray, setMinimizeToTray] = useState(false);
  const [settingsVersion, setSettingsVersion] = useState(0);
  const [recordsVersion, setRecordsVersion] = useState(0);

  // 顶层互斥安装/续签源锁：任一页面处于安装/续签时禁用另一页面按钮，且仅持锁方允许清理证书撤销弹窗
  const [activeInstallSource, setActiveInstallSource] = useState<InstallSource | null>(null);
  const activeInstallSourceRef = useRef<InstallSource | null>(null);

  // 顶层全局 2FA 与证书撤销确认弹窗状态（确保无论停留在「一键安装」还是「我的设备」页都能即时弹出）
  const [twofa, setTwofa] = useState<TwoFactorEvent | null>(null);
  const [twofaBusy, setTwofaBusy] = useState(false);
  const [twofaResending, setTwofaResending] = useState(false);
  const [twofaCanceling, setTwofaCanceling] = useState(false);
  const [twofaError, setTwofaError] = useState<string | null>(null);
  const [code, setCode] = useState('');
  const cancelPending2faRef = useRef(false);

  const [certRevoke, setCertRevoke] = useState<CertRevokeEvent | null>(null);
  const [selectedCerts, setSelectedCerts] = useState<string[]>([]);
  const [certBusy, setCertBusy] = useState(false);
  const [certError, setCertError] = useState<string | null>(null);
  const [setupUpdateBanner, setSetupUpdateBanner] = useState<{
    target: DualUpdateTarget;
    settings: AppSettings;
  } | null>(null);
  const [updateBannerNotice, setUpdateBannerNotice] = useState<{
    kind: 'ok' | 'err';
    text: string;
  } | null>(null);

  const t = dict[lang];

  const changeLang = (next: Lang) => {
    setLang(next);
    localStorage.setItem('mb-setup-lang', next);
  };

  const refreshAccount = useCallback(async () => {
    try {
      setAccount(await api.account());
    } catch {
      // ignore in browser preview
    }
  }, []);

  const clearTwofa = useCallback(() => {
    cancelPending2faRef.current = false;
    setTwofa(null);
    setTwofaBusy(false);
    setTwofaResending(false);
    setTwofaCanceling(false);
    setTwofaError(null);
    setCode('');
  }, []);

  const clearCertRevoke = useCallback(() => {
    setCertRevoke(null);
    setCertBusy(false);
    setCertError(null);
  }, []);

  const acquireInstallSource = useCallback((source: InstallSource): boolean => {
    if (activeInstallSourceRef.current !== null) {
      return false;
    }
    activeInstallSourceRef.current = source;
    setActiveInstallSource(source);
    return true;
  }, []);

  const releaseInstallSource = useCallback(
    (source: InstallSource) => {
      if (activeInstallSourceRef.current !== source) {
        return;
      }
      activeInstallSourceRef.current = null;
      setActiveInstallSource(null);
      clearCertRevoke();
    },
    [clearCertRevoke]
  );

  useEffect(() => {
    let active = true;
    api
      .getSettings()
      .then((s) => {
        if (active) {
          setMinimizeToTray(Boolean(s.minimize_to_tray));
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [settingsVersion]);

  useEffect(() => {
    api.appInfo().then(setAppInfo).catch(() => {});
    refreshAccount();
    let cancelled = false;
    let unOpenDevices: (() => void) | undefined;
    let un2fa: (() => void) | undefined;
    let unCert: (() => void) | undefined;

    api.onOpenDevices(() => setTab('devices')).then((fn) => {
      if (cancelled) fn();
      else unOpenDevices = fn;
    });
    api
      .onTwoFactor((ev) => {
        if (cancelPending2faRef.current) {
          cancelPending2faRef.current = false;
          void api.submit2fa(ev.nonce, 'cancel').catch(() => {});
          return;
        }
        setTwofa(ev);
        setCode('');
        setTwofaBusy(false);
        setTwofaResending(false);
        setTwofaCanceling(false);
        setTwofaError(null);
      })
      .then((fn) => {
        if (cancelled) fn();
        else un2fa = fn;
      });
    api
      .onCertRevoke((ev) => {
        setCertRevoke(ev);
        setSelectedCerts(ev.certs[0] ? [ev.certs[0].serial_number] : []);
        setCertBusy(false);
        setCertError(null);
      })
      .then((fn) => {
        if (cancelled) fn();
        else unCert = fn;
      });

    return () => {
      cancelled = true;
      unOpenDevices?.();
      un2fa?.();
      unCert?.();
    };
  }, [refreshAccount]);

  useEffect(() => {
    if (!appInfo?.version) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const settings = await api.getSettings();
          if (cancelled || !settings.auto_check_updates) return;
          const res = await api.checkUpdates(settings.update_channel, 8000);
          if (cancelled || !res.setup) return;
          const safeUrl = resolveOfficialReleaseUrl(res.setup.release_url);
          const evalRes = evaluateSetupDualUpdate({
            currentSetupVersion: appInfo.version,
            remoteSetupVersion: res.setup.tag,
            ignoredSetupVersion: settings.ignored_setup_version ?? null,
            deviceOrCachedMobileVersion: null,
            remoteMobileVersion: res.mobile?.tag ?? null,
            channel: settings.update_channel,
          });
          if (evalRes.setupUpdate.shouldPrompt) {
            setSetupUpdateBanner({
              target: { ...res.setup, release_url: safeUrl },
              settings,
            });
            setUpdateBannerNotice(null);
          }
        } catch {
          // 静默不打扰原则：断网、超时或限流时绝不弹窗或报错
        }
      })();
    }, 1500);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [appInfo?.version]);

  const handleIgnoreSetupUpdate = async () => {
    const current = setupUpdateBanner;
    setSetupUpdateBanner(null);
    setUpdateBannerNotice(null);
    if (!current) return;
    try {
      const latest = await api.getSettings().catch(() => current.settings);
      await api.updateSettings({
        ...latest,
        ignored_setup_version: current.target.tag,
      });
    } catch {
      // ignore
    }
  };

  const handleDownloadSetupUpdate = async () => {
    if (!setupUpdateBanner) return;
    const result = await openOfficialReleaseUrl(setupUpdateBanner.target.release_url);
    if (result.status === 'opened') {
      setUpdateBannerNotice(null);
    } else if (result.status === 'copied') {
      setUpdateBannerNotice({
        kind: 'ok',
        text: t.autoUpdateOpenFallbackCopied(result.url),
      });
    } else {
      setUpdateBannerNotice({
        kind: 'err',
        text: t.autoUpdateOpenFallbackFailed(result.url),
      });
    }
  };

  const handleSubmit2fa = async (
    action: 'submit' | 'resend' | 'devices' | 'sms' | 'cancel',
    numberId?: number
  ) => {
    if (!twofa) return;
    if (action === 'cancel') {
      if (twofaCanceling) return;
      setTwofaCanceling(true);
      setTwofaError(null);
      const wasResending = twofaResending;
      if (wasResending) {
        // 若正在重发验证码期间用户取消，标记待到达的下一轮 nonce 自动中止，绝不锁死取消按钮 5 分钟
        cancelPending2faRef.current = true;
      }
      try {
        await api.submit2fa(twofa.nonce, 'cancel');
      } catch (err) {
        if (!wasResending) {
          setTwofaError(parseError(err).message);
          setTwofaCanceling(false);
          return;
        }
      }
      setTwofa(null);
      setTwofaBusy(false);
      setTwofaResending(false);
      setTwofaCanceling(false);
      return;
    }

    if (twofaBusy || twofaResending || twofaCanceling) return;
    setTwofaError(null);
    if (action === 'submit') {
      setTwofaBusy(true);
    } else {
      setTwofaResending(true);
    }
    try {
      await api.submit2fa(twofa.nonce, action, code, numberId);
      if (action === 'submit') {
        setTwofa(null);
        setTwofaBusy(false);
      }
      // resend / devices / sms 仅锁定重发与提交，保持取消按钮独立可用，直至后端推送新 nonce 事件
    } catch (err) {
      setTwofaError(parseError(err).message);
      setTwofaBusy(false);
      setTwofaResending(false);
    }
  };

  const handleToggleCert = (serial: string) => {
    setSelectedCerts((prev) =>
      prev.includes(serial) ? prev.filter((s) => s !== serial) : [...prev, serial]
    );
  };

  const handleCertDecision = async (confirm: boolean) => {
    if (!certRevoke || certBusy) return;
    setCertBusy(true);
    setCertError(null);
    try {
      await api.submitCertRevoke(certRevoke.nonce, confirm ? selectedCerts : null);
      setCertRevoke(null);
    } catch (err) {
      setCertError(parseError(err).message);
    } finally {
      setCertBusy(false);
    }
  };

  const osClass = appInfo?.os === 'macos' ? 'os-macos' : appInfo?.os === 'windows' ? 'os-windows' : '';
  const twofaActionLocked = twofaBusy || twofaResending || twofaCanceling;

  return (
    <div className={`shell ${osClass}`}>
      <div className="titlebar-drag" data-tauri-drag-region />
      <aside className="sidebar">
        <div className="brand" data-tauri-drag-region>
          <h1>{t.appName}</h1>
          <p>{t.appSub}{appInfo ? ` · v${appInfo.version}` : ''}</p>
        </div>

        <button
          type="button"
          className={`nav-btn ${tab === 'setup' ? 'active' : ''}`}
          onClick={() => setTab('setup')}
        >
          <IconInstall />
          <span>{t.navSetup}</span>
        </button>
        <button
          type="button"
          className={`nav-btn ${tab === 'devices' ? 'active' : ''}`}
          onClick={() => setTab('devices')}
        >
          <IconPhone />
          <span>{t.navDevices}</span>
        </button>
        <button
          type="button"
          className={`nav-btn ${tab === 'settings' ? 'active' : ''}`}
          onClick={() => setTab('settings')}
        >
          <IconSettings />
          <span>{t.navSettings}</span>
        </button>

        {minimizeToTray && <div className="sidebar-footer">{t.trayNote}</div>}
      </aside>

      <main className="main">
        {setupUpdateBanner && (
          <div className="update-banner" role="status">
            <div className="row" style={{ gap: 8 }}>
              <strong>{t.autoUpdateBannerNew(setupUpdateBanner.target.tag)}</strong>
              {setupUpdateBanner.target.is_prerelease && (
                <span className="badge badge-warn">{t.autoUpdateSnapshotBadge}</span>
              )}
            </div>
            <div className="row" style={{ gap: 8 }}>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => void handleDownloadSetupUpdate()}
              >
                {t.autoUpdateDownload}
              </button>
              <button
                type="button"
                className="btn"
                onClick={() => void handleIgnoreSetupUpdate()}
              >
                {t.autoUpdateIgnore}
              </button>
            </div>
            {updateBannerNotice && (
              <div
                className={`update-fallback-note ${updateBannerNotice.kind === 'err' ? 'is-error' : ''}`}
              >
                {updateBannerNotice.text}
              </div>
            )}
          </div>
        )}
        {/* 同时保持 SetupScreen 与 DevicesScreen 挂载，切换标签页时不丢失安装与续签进度 */}
        <div style={{ display: tab === 'setup' ? undefined : 'none' }}>
          <SetupScreen
            lang={lang}
            appInfo={appInfo}
            account={account}
            settingsVersion={settingsVersion}
            activeInstallSource={activeInstallSource}
            onAcquireInstallSource={acquireInstallSource}
            onReleaseInstallSource={releaseInstallSource}
            onAccountChange={refreshAccount}
            onInstallSuccess={() => setRecordsVersion((v) => v + 1)}
            onClearTwofa={clearTwofa}
          />
        </div>
        <div style={{ display: tab === 'devices' ? undefined : 'none' }}>
          <DevicesScreen
            lang={lang}
            account={account}
            active={tab === 'devices'}
            recordsVersion={recordsVersion}
            activeInstallSource={activeInstallSource}
            onAcquireInstallSource={acquireInstallSource}
            onReleaseInstallSource={releaseInstallSource}
          />
        </div>
        {tab === 'settings' && (
          <SettingsScreen
            lang={lang}
            onLangChange={changeLang}
            appInfo={appInfo}
            onMinimizeToTrayChange={setMinimizeToTray}
            onSettingsSaved={() => setSettingsVersion((v) => v + 1)}
          />
        )}
      </main>

      {/* 顶层 2FA 验证码弹窗 */}
      {twofa && (
        <div className="modal-backdrop">
          <form
            className="modal"
            onSubmit={(e) => {
              e.preventDefault();
              handleSubmit2fa('submit');
            }}
          >
            <h3>{t.codeTitle}</h3>
            <p className="muted">{twofa.hint}</p>
            {twofa.last_error && <FriendlyErrorBox error={twofa.last_error} lang={lang} />}
            {twofaError && <FriendlyErrorBox error={twofaError} lang={lang} />}
            <input
              className="input"
              style={{ marginTop: 12, textAlign: 'center', fontSize: 18, letterSpacing: '0.25em' }}
              placeholder={t.codePlaceholder}
              autoComplete="one-time-code"
              disabled={twofaActionLocked}
              value={code}
              onChange={(e) => setCode(e.target.value)}
              maxLength={6}
              autoFocus
            />
            <div className="row" style={{ marginTop: 14, justifyContent: 'flex-end' }}>
              <button
                className="btn"
                type="button"
                disabled={twofaCanceling}
                onClick={() => handleSubmit2fa('cancel')}
              >
                {t.cancelBtn}
              </button>
              {twofa.unknown || twofa.sms ? (
                <button
                  className="btn"
                  type="button"
                  disabled={twofaActionLocked}
                  onClick={() => handleSubmit2fa('devices')}
                >
                  {t.sendDevicesBtn}
                </button>
              ) : null}
              {!twofa.sms && twofa.numbers && twofa.numbers.length > 0 ? (
                <button
                  className="btn"
                  type="button"
                  disabled={twofaActionLocked}
                  onClick={() => handleSubmit2fa('sms', twofa.numbers![0].id)}
                >
                  {t.sendSmsBtn}
                </button>
              ) : null}
              <button
                className="btn"
                type="button"
                disabled={twofaActionLocked}
                onClick={() => handleSubmit2fa('resend')}
              >
                {t.resendBtn}
              </button>
              <button
                className="btn btn-primary"
                type="submit"
                disabled={twofaActionLocked || code.trim().length < 6}
              >
                {twofaBusy ? t.verifyingBtn : t.verifyBtn}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* 顶层证书撤销确认弹窗（展示旧证书到期日期，在任意标签页续签均可即时响应） */}
      {certRevoke && (
        <div className="modal-backdrop">
          <div className="modal">
            <h3>{t.certModalTitle}</h3>
            <p className="muted">{t.certModalDesc}</p>
            {certError && <FriendlyErrorBox error={certError} lang={lang} />}
            <div style={{ marginTop: 12, display: 'flex', flexDirection: 'column', gap: 8 }}>
              {certRevoke.certs.map((cert) => {
                const checked = selectedCerts.includes(cert.serial_number);
                const expiryText = formatCertExpiry(cert.expiration_date);
                return (
                  <label
                    key={cert.serial_number}
                    className={`phone-item ${checked ? 'selected' : ''}`}
                    style={{ marginTop: 0 }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={certBusy}
                        onChange={() => handleToggleCert(cert.serial_number)}
                      />
                      <div>
                        <strong>{cert.machine_name}</strong>
                        <div className="muted mono" style={{ marginTop: 2 }}>
                          {cert.name} · {cert.serial_number}
                        </div>
                        {expiryText && (
                          <div className="muted" style={{ marginTop: 2, fontSize: 12 }}>
                            {t.certExpiresLabel}：{expiryText}
                          </div>
                        )}
                      </div>
                    </div>
                  </label>
                );
              })}
            </div>
            <div className="row" style={{ marginTop: 14, justifyContent: 'flex-end' }}>
              <button
                className="btn"
                type="button"
                disabled={certBusy}
                onClick={() => handleCertDecision(false)}
              >
                {t.cancelBtn}
              </button>
              <button
                className="btn btn-primary"
                type="button"
                disabled={certBusy || selectedCerts.length === 0}
                onClick={() => handleCertDecision(true)}
              >
                {certBusy ? t.certConfirmingBtn : t.certConfirmBtn}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
