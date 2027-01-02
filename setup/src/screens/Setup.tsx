import { useCallback, useEffect, useRef, useState } from 'react';
import {
  api,
  parseError,
  type AccountView,
  type ApiError,
  type AppInfo,
  type DeviceRecord,
  type PhoneView,
  type ProgressEvent,
  type ReleaseInfo,
} from '../api';
import FriendlyErrorBox from '../components/FriendlyErrorBox';
import { dict, type Lang } from '../i18n';
import { evaluateSetupDualUpdate } from '../utils/autoUpdatePolicy';

import type { InstallSource } from '../App';

interface Props {
  lang: Lang;
  appInfo: AppInfo | null;
  account: AccountView | null;
  settingsVersion: number;
  activeInstallSource: InstallSource | null;
  onAcquireInstallSource: (source: InstallSource) => boolean;
  onReleaseInstallSource: (source: InstallSource) => void;
  onAccountChange: () => Promise<void>;
  onInstallSuccess: () => void;
  onClearTwofa: () => void;
}

export default function SetupScreen({
  lang,
  appInfo,
  account,
  settingsVersion,
  activeInstallSource,
  onAcquireInstallSource,
  onReleaseInstallSource,
  onAccountChange,
  onInstallSuccess,
  onClearTwofa,
}: Props) {
  const t = dict[lang];

  const [phones, setPhones] = useState<PhoneView[]>([]);
  const [selectedUdid, setSelectedUdid] = useState<string | null>(null);
  const [phoneError, setPhoneError] = useState<ApiError | null>(null);
  const [busyPhone, setBusyPhone] = useState(false);
  const [pairingUdid, setPairingUdid] = useState<string | null>(null);
  const [pairError, setPairError] = useState<string | null>(null);
  const phonePollBusyRef = useRef(false);

  const [appleId, setAppleId] = useState('');
  const [password, setPassword] = useState('');
  const [authBusy, setAuthBusy] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);

  const [release, setRelease] = useState<ReleaseInfo | null>(null);
  const [releaseLoading, setReleaseLoading] = useState(true);
  const [localIpa, setLocalIpa] = useState<string | null>(null);

  const [installing, setInstalling] = useState(false);
  const [progress, setProgress] = useState<ProgressEvent | null>(null);
  const [installError, setInstallError] = useState<ApiError | null>(null);
  const [installedRec, setInstalledRec] = useState<DeviceRecord | null>(null);
  const [pairingActionBusy, setPairingActionBusy] = useState(false);
  const [pairingNotice, setPairingNotice] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const [mobileUpdatePrompt, setMobileUpdatePrompt] = useState<{
    currentTag: string;
    remoteTag: string;
  } | null>(null);

  useEffect(() => {
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    api
      .onPairingClipboardCleared((ev) => {
        if (ev.cleared) {
          setPairingNotice({ kind: 'ok', text: t.pairingClipboardCleared });
        }
      })
      .then((fn) => {
        if (cancelled) fn();
        else unlisten = fn;
      });
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [t.pairingClipboardCleared]);

  const loadPhones = useCallback(async (manual = false) => {
    if (phonePollBusyRef.current) return;
    phonePollBusyRef.current = true;
    if (manual) setBusyPhone(true);
    try {
      const list = await api.phones();
      setPhones(list);
      setPhoneError(null);
      setSelectedUdid((prev) =>
        list.length > 0 && prev && list.some((p) => p.udid === prev) ? prev : (list[0]?.udid ?? null)
      );
    } catch (err) {
      setPhoneError(parseError(err));
      setPhones([]);
    } finally {
      phonePollBusyRef.current = false;
      if (manual) setBusyPhone(false);
    }
  }, []);

  const loadRelease = useCallback(async () => {
    setReleaseLoading(true);
    try {
      setRelease(await api.latestRelease());
    } catch {
      setRelease(null);
    } finally {
      setReleaseLoading(false);
    }
  }, []);

  useEffect(() => {
    loadPhones(false);
    const timer = setInterval(() => loadPhones(false), 5000);
    return () => clearInterval(timer);
  }, [loadPhones]);

  // 镜像或设置变更后自动重新检测 GitHub 最新 Release
  useEffect(() => {
    loadRelease();
  }, [loadRelease, settingsVersion]);

  // 按任务源隔离进度条，避免「我的设备」页续签进度串扰到安装页
  useEffect(() => {
    let cancelled = false;
    let unProg: (() => void) | undefined;

    api
      .onProgress((ev) => {
        if (!ev.source || ev.source === 'setup') {
          setProgress(ev);
        }
      })
      .then((fn) => {
        if (cancelled) fn();
        else unProg = fn;
      });

    return () => {
      cancelled = true;
      unProg?.();
    };
  }, []);

  const anyInstallBusy = activeInstallSource !== null || installing;

  const handlePair = async (udid: string) => {
    if (anyInstallBusy || pairingUdid !== null || pairingActionBusy) return;
    setPairingUdid(udid);
    setPairError(null);
    try {
      await api.pairPhone(udid);
      await loadPhones(true);
    } catch (err) {
      setPairError(parseError(err).message);
    } finally {
      setPairingUdid(null);
    }
  };

  const handleSignIn = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!appleId.trim() || !password || authBusy || activeInstallSource !== null) return;
    setAuthBusy(true);
    setAuthError(null);
    onClearTwofa();
    try {
      await api.signIn(appleId.trim(), password);
      await onAccountChange();
    } catch (err) {
      setAuthError(parseError(err).message);
    } finally {
      setPassword('');
      setAuthBusy(false);
      onClearTwofa();
    }
  };

  const handleSignOut = async () => {
    if (activeInstallSource !== null || installing) return;
    setAuthError(null);
    try {
      await api.signOut();
      await onAccountChange();
    } catch (err) {
      setAuthError(parseError(err).message);
    }
  };

  const handlePickIpa = async () => {
    const picked = await api.pickIpaFile();
    if (picked) setLocalIpa(picked);
  };

  const executeInstall = async (refreshFirst = false, targetTag: string | null = null) => {
    if (pairingActionBusy || pairingUdid !== null) return;
    if (!onAcquireInstallSource('setup')) return;
    setInstalling(true);
    setInstallError(null);
    setInstalledRec(null);
    setPairingNotice(null);
    setProgress({ source: 'setup', text: t.installing, pct: 8 });
    try {
      if (refreshFirst) {
        await loadRelease();
      }
      const rec = await api.install(selectedUdid, localIpa, 'setup', targetTag);
      setInstalledRec(rec);
      onInstallSuccess();
    } catch (err) {
      setInstallError(parseError(err));
    } finally {
      setInstalling(false);
      onReleaseInstallSource('setup');
    }
  };

  const runInstall = async () => {
    if (pairingActionBusy || pairingUdid !== null || anyInstallBusy) return;
    if (!localIpa && selectedUdid) {
      try {
        const timeoutPromise = new Promise<null>((resolve) => {
          window.setTimeout(() => resolve(null), 3000);
        });
        const checkPromise = (async () => {
          const [settings, records, updates] = await Promise.all([
            api.getSettings(),
            api.records(),
            api.checkUpdates(undefined, 3000),
          ]);
          const rec = records.find((r) => r.udid === selectedUdid);
          const currentTag = rec?.release_tag ?? release?.tag ?? null;
          if (!currentTag || !updates.mobile?.tag) return null;
          const evalRes = evaluateSetupDualUpdate({
            currentSetupVersion: appInfo?.version ?? '0.0.0',
            remoteSetupVersion: updates.setup?.tag ?? null,
            ignoredSetupVersion: settings.ignored_setup_version ?? null,
            deviceOrCachedMobileVersion: currentTag,
            remoteMobileVersion: updates.mobile.tag,
            channel: settings.update_channel,
          });
          if (evalRes.mobileUpdate.shouldPrompt) {
            return { currentTag, remoteTag: updates.mobile.tag };
          }
          return null;
        })().catch(() => null);

        const promptInfo = await Promise.race([checkPromise, timeoutPromise]);
        if (promptInfo) {
          setMobileUpdatePrompt(promptInfo);
          return;
        }
      } catch {
        // 静默放行，绝不阻塞正常签名
      }
    }
    await executeInstall(false);
  };

  const handleInjectPairing = async (udid: string) => {
    if (anyInstallBusy || pairingActionBusy || pairingUdid !== null) return;
    setPairingActionBusy(true);
    setPairingNotice(null);
    try {
      const res = await api.injectPairingFile(udid);
      setInstalledRec((prev) =>
        prev && prev.udid === udid
          ? { ...prev, pairing_injected: true, installed_bundle_id: res.bundle_id, pairing_error: null }
          : prev
      );
      setPairingNotice({ kind: 'ok', text: t.pairingInjectedSuccess(res.sandbox_path) });
      onInstallSuccess();
    } catch (err) {
      setPairingNotice({ kind: 'err', text: parseError(err).message });
    } finally {
      setPairingActionBusy(false);
    }
  };

  const handleExportPairing = async (udid: string) => {
    if (anyInstallBusy || pairingActionBusy || pairingUdid !== null) return;
    setPairingActionBusy(true);
    setPairingNotice(null);
    try {
      const savePath = await api.pickPairingSavePath();
      if (!savePath) return;
      const res = await api.exportPairingFile(udid, savePath);
      setPairingNotice({ kind: 'ok', text: t.pairingExportSuccess(res.path) });
    } catch (err) {
      setPairingNotice({ kind: 'err', text: parseError(err).message });
    } finally {
      setPairingActionBusy(false);
    }
  };

  const handleCopyPairingUrl = async (udid: string) => {
    if (anyInstallBusy || pairingActionBusy || pairingUdid !== null) return;
    setPairingActionBusy(true);
    setPairingNotice(null);
    try {
      await api.copyPairingSchemeUrl(udid);
      setPairingNotice({ kind: 'ok', text: t.pairingUrlCopied });
    } catch (err) {
      setPairingNotice({ kind: 'err', text: parseError(err).message });
    } finally {
      setPairingActionBusy(false);
    }
  };

  const isWindows = appInfo?.os === 'windows';
  const selectedPhone = phones.find((p) => p.udid === selectedUdid) ?? phones[0] ?? null;
  const canInstall = Boolean(
    account?.signed_in &&
      selectedPhone?.paired &&
      !selectedPhone?.locked &&
      !anyInstallBusy &&
      !pairingUdid &&
      !pairingActionBusy
  );

  return (
    <div className="stack">
      <section className="card">
        <div className="card-head">
          <h2>{t.step1Title}</h2>
          <button className="btn" onClick={() => loadPhones(true)} disabled={busyPhone}>
            {t.refresh}
          </button>
        </div>
        <p className="muted">{t.step1Desc}</p>

        {phoneError && phoneError.kind === 'usbmuxd' && (
          <div className="banner banner-warn">
            <strong>{t.winDriverTitle}</strong>
            <p style={{ marginTop: 4 }}>{phoneError.message}</p>
            {isWindows && (
              <>
                <p className="muted" style={{ marginTop: 6 }}>{t.winDriverNote}</p>
                <div className="row" style={{ marginTop: 10 }}>
                  <button
                    className="btn btn-primary"
                    onClick={() => void api.openExternal('https://apps.microsoft.com/detail/9np83lwlpz9k').catch(() => undefined)}
                  >
                    {t.openMsStore}
                  </button>
                  <button
                    className="btn"
                    onClick={() => void api.openExternal('https://www.apple.com/itunes/download/win64').catch(() => undefined)}
                  >
                    {t.openItunes}
                  </button>
                </div>
              </>
            )}
          </div>
        )}

        {phoneError && phoneError.kind !== 'usbmuxd' && (
          <FriendlyErrorBox error={phoneError.message} lang={lang} />
        )}

        {pairError && <FriendlyErrorBox error={pairError} lang={lang} />}

        {phones.length === 0 && !phoneError && (
          <div className="banner" style={{ background: 'rgba(20, 28, 47, 0.04)' }}>
            <strong>{t.noPhone}</strong>
            <p className="muted" style={{ marginTop: 2 }}>{t.noPhoneHint}</p>
          </div>
        )}

        {phones.map((p) => (
          <div
            key={p.udid}
            className={`phone-item ${selectedUdid === p.udid ? 'selected' : ''}`}
            onClick={() => setSelectedUdid(p.udid)}
          >
            <div>
              <div className="row">
                <strong>{p.name}</strong>
                {p.ios && <span className="badge badge-info">iOS {p.ios}</span>}
                {p.locked ? (
                  <span className="badge badge-warn">{t.lockedBadge}</span>
                ) : (
                  <span className={`badge ${p.paired ? 'badge-ok' : 'badge-warn'}`}>
                    {p.paired ? t.pairedBadge : t.unpairedBadge}
                  </span>
                )}
              </div>
              <div className="muted mono" style={{ marginTop: 3 }}>
                {p.connection} · {p.udid}
              </div>
            </div>
            {!p.paired && !p.locked && (
              <button
                className="btn btn-primary"
                disabled={anyInstallBusy || pairingUdid !== null || pairingActionBusy}
                onClick={(e) => {
                  e.stopPropagation();
                  handlePair(p.udid);
                }}
              >
                {pairingUdid === p.udid ? t.pairingBtn : t.pairBtn}
              </button>
            )}
          </div>
        ))}
      </section>

      <section className="card">
        <div className="card-head">
          <h2>{t.step2Title}</h2>
          {account?.signed_in && (
            <button className="btn" onClick={handleSignOut} disabled={anyInstallBusy}>
              {t.signOutBtn}
            </button>
          )}
        </div>
        <p className="muted">{t.step2Desc}</p>

        {account?.signed_in ? (
          <>
            <div className="banner banner-ok">
              <strong>{t.signedInAs}：</strong>
              <span>{account.apple_id}</span>
            </div>
            {authError && <FriendlyErrorBox error={authError} lang={lang} />}
          </>
        ) : (
          <form onSubmit={handleSignIn} autoComplete="off">
            <div className="form-grid">
              <input
                className="input"
                type="email"
                autoComplete="off"
                placeholder={t.appleIdPlaceholder}
                value={appleId}
                onChange={(e) => setAppleId(e.target.value)}
                required
              />
              <input
                className="input"
                type="password"
                autoComplete="off"
                placeholder={t.passwordPlaceholder}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required
              />
            </div>
            {authError && <FriendlyErrorBox error={authError} lang={lang} />}
            <div style={{ marginTop: 12 }}>
              <button className="btn btn-primary" type="submit" disabled={authBusy || anyInstallBusy}>
                {authBusy ? t.signingIn : t.signInBtn}
              </button>
            </div>
          </form>
        )}
      </section>

      <section className="card">
        <div className="card-head">
          <h2>{t.step3Title}</h2>
          <div className="row">
            {localIpa ? (
              <button className="btn" onClick={() => setLocalIpa(null)} disabled={anyInstallBusy}>
                {t.useOnlineIpa}
              </button>
            ) : null}
            <button className="btn" onClick={handlePickIpa} disabled={anyInstallBusy}>
              {t.pickLocalIpa}
            </button>
          </div>
        </div>
        <p className="muted">{t.step3Desc}</p>

        <div className="banner" style={{ background: 'rgba(39, 71, 153, 0.05)' }}>
          {localIpa ? (
            <div>
              <strong>{t.localIpaLabel}：</strong>
              <span className="mono">{localIpa}</span>
            </div>
          ) : releaseLoading ? (
            <span className="muted">{t.loadingRelease}</span>
          ) : release ? (
            <div>
              <div className="between">
                <div>
                  <strong>{t.latestRelease}：</strong>
                  <span>{release.asset_name}</span>
                  <span className="muted"> ({release.tag})</span>
                </div>
                <div className="row">
                  {release.sha256_official ? (
                    <span className="badge badge-ok">{t.sha256VerifiedBadge}</span>
                  ) : null}
                  {release.size > 0 && (
                    <span className="badge badge-info">{(release.size / 1024 / 1024).toFixed(1)} MB</span>
                  )}
                </div>
              </div>
              {!release.sha256_official && (
                <div className="muted" style={{ marginTop: 5, fontSize: 12 }}>
                  {t.sha256MissingHint}
                </div>
              )}
            </div>
          ) : (
            <div className="between">
              <span className="muted">{t.releaseFailed}</span>
              <button className="btn" onClick={loadRelease} disabled={releaseLoading}>
                {t.retryRelease}
              </button>
            </div>
          )}
        </div>

        <div style={{ marginTop: 14 }}>
          <button className="btn btn-primary btn-lg" disabled={!canInstall} onClick={runInstall}>
            {installing ? t.installing : t.installBtn}
          </button>
        </div>

        {progress && (installing || installedRec) && (
          <div>
            <div className="between" style={{ marginTop: 12, fontSize: 13 }}>
              <span>{progress.text}</span>
              <span className="muted">{progress.pct}%</span>
            </div>
            <div className="progress-wrap">
              <div className="progress-bar" style={{ width: `${progress.pct}%` }} />
            </div>
          </div>
        )}

        {installError && <FriendlyErrorBox error={installError.message} lang={lang} />}

        {installedRec && (
          <div className="banner banner-ok">
            <strong>{t.successTitle}</strong>
            <p style={{ marginTop: 6, fontWeight: 600 }}>
              {installedRec.pairing_injected ? t.pairingInjectedNote : t.pairingPendingNote}
            </p>
            {installedRec.pairing_error && !installedRec.pairing_injected && (
              <p className="muted" style={{ marginTop: 4, fontSize: 12 }}>
                {installedRec.pairing_error}
              </p>
            )}
            <div className="row" style={{ marginTop: 10, flexWrap: 'wrap' }}>
              <button
                className="btn btn-primary"
                disabled={anyInstallBusy || pairingActionBusy || pairingUdid !== null}
                onClick={() => handleExportPairing(installedRec.udid)}
              >
                {t.exportPairingBtn}
              </button>
              {!installedRec.pairing_injected && (
                <button
                  className="btn"
                  disabled={anyInstallBusy || pairingActionBusy || pairingUdid !== null}
                  onClick={() => handleInjectPairing(installedRec.udid)}
                >
                  {pairingActionBusy ? t.injectingPairingBtn : t.injectPairingBtn}
                </button>
              )}
            </div>
            <details style={{ marginTop: 8 }}>
              <summary className="muted" style={{ cursor: 'pointer', fontSize: 12.5 }}>
                {t.pairingUrlAdvancedSummary}
              </summary>
              <div className="banner banner-warn" style={{ marginTop: 6, fontSize: 12 }}>
                <p>{t.pairingUrlSecurityWarning}</p>
                <div style={{ marginTop: 8 }}>
                  <button
                    className="btn"
                    disabled={anyInstallBusy || pairingActionBusy || pairingUdid !== null}
                    onClick={() => handleCopyPairingUrl(installedRec.udid)}
                  >
                    {t.copyPairingUrlBtn}
                  </button>
                </div>
              </div>
            </details>
            {pairingNotice && (
              pairingNotice.kind === 'ok' ? (
                <div className="banner banner-ok" style={{ marginTop: 8 }}>
                  {pairingNotice.text}
                </div>
              ) : (
                <FriendlyErrorBox error={pairingNotice.text} lang={lang} style={{ marginTop: 8 }} />
              )
            )}
            <p style={{ marginTop: 10, fontWeight: 600 }}>{t.trustGuideTitle}</p>
            <ol className="trust-list">
              <li>{t.trustStep1}</li>
              <li>{t.trustStep2}</li>
              <li>{t.trustStep3}</li>
            </ol>
          </div>
        )}
      </section>

      {mobileUpdatePrompt && (
        <div className="modal-backdrop">
          <div className="modal">
            <h3>{t.autoUpdatePromptTitle}</h3>
            <p className="muted">
              {t.autoUpdatePromptMessage(mobileUpdatePrompt.remoteTag, mobileUpdatePrompt.currentTag)}
            </p>
            <div className="row" style={{ marginTop: 14, justifyContent: 'flex-end' }}>
              <button
                type="button"
                className="btn"
                onClick={() => {
                  setMobileUpdatePrompt(null);
                  void executeInstall(false, mobileUpdatePrompt.currentTag);
                }}
              >
                {t.autoUpdateKeepCurrent}
              </button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => {
                  setMobileUpdatePrompt(null);
                  void executeInstall(true);
                }}
              >
                {t.autoUpdateInstallNew}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
