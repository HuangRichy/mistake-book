import { useCallback, useEffect, useRef, useState } from 'react';
import {
  api,
  parseError,
  type AccountView,
  type ApiError,
  type AppInfo,
  type CertRevokeEvent,
  type DeviceRecord,
  type PhoneView,
  type ProgressEvent,
  type ReleaseInfo,
  type TwoFactorEvent,
} from '../api';
import { dict, type Lang } from '../i18n';

interface Props {
  lang: Lang;
  appInfo: AppInfo | null;
  account: AccountView | null;
  onAccountChange: () => Promise<void>;
}

export default function SetupScreen({ lang, appInfo, account, onAccountChange }: Props) {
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
  const [twofa, setTwofa] = useState<TwoFactorEvent | null>(null);
  const [twofaBusy, setTwofaBusy] = useState(false);
  const [twofaError, setTwofaError] = useState<string | null>(null);
  const [code, setCode] = useState('');

  const [certRevoke, setCertRevoke] = useState<CertRevokeEvent | null>(null);
  const [selectedCerts, setSelectedCerts] = useState<string[]>([]);
  const [certBusy, setCertBusy] = useState(false);
  const [certError, setCertError] = useState<string | null>(null);

  const [release, setRelease] = useState<ReleaseInfo | null>(null);
  const [releaseLoading, setReleaseLoading] = useState(true);
  const [localIpa, setLocalIpa] = useState<string | null>(null);

  const [installing, setInstalling] = useState(false);
  const [progress, setProgress] = useState<ProgressEvent | null>(null);
  const [installError, setInstallError] = useState<ApiError | null>(null);
  const [installedRec, setInstalledRec] = useState<DeviceRecord | null>(null);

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

  useEffect(() => {
    loadRelease();
  }, [loadRelease]);

  useEffect(() => {
    let cancelled = false;
    let unProg: (() => void) | undefined;
    let un2fa: (() => void) | undefined;
    let unCert: (() => void) | undefined;

    api.onProgress(setProgress).then((fn) => {
      if (cancelled) fn();
      else unProg = fn;
    });
    api
      .onTwoFactor((ev) => {
        setTwofa(ev);
        setCode('');
        setTwofaBusy(false);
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
      unProg?.();
      un2fa?.();
      unCert?.();
    };
  }, []);

  const handlePair = async (udid: string) => {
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
    if (!appleId.trim() || !password || authBusy) return;
    setAuthBusy(true);
    setAuthError(null);
    try {
      await api.signIn(appleId.trim(), password);
      setTwofa(null);
      await onAccountChange();
    } catch (err) {
      setAuthError(parseError(err).message);
      setTwofa(null);
    } finally {
      setPassword('');
      setAuthBusy(false);
      setTwofaBusy(false);
    }
  };

  const handleSubmit2fa = async (
    action: 'submit' | 'resend' | 'devices' | 'sms' | 'cancel',
    numberId?: number
  ) => {
    if (!twofa || twofaBusy) return;
    setTwofaBusy(true);
    setTwofaError(null);
    try {
      await api.submit2fa(twofa.nonce, action, code, numberId);
      if (action === 'submit' || action === 'cancel') {
        setTwofa(null);
      }
    } catch (err) {
      setTwofaError(parseError(err).message);
    } finally {
      setTwofaBusy(false);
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

  const handleSignOut = async () => {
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

  const runInstall = async () => {
    setInstalling(true);
    setInstallError(null);
    setInstalledRec(null);
    setProgress({ text: t.installing, pct: 8 });
    try {
      const rec = await api.install(selectedUdid, localIpa);
      setInstalledRec(rec);
    } catch (err) {
      setInstallError(parseError(err));
    } finally {
      setInstalling(false);
      setCertRevoke(null);
    }
  };

  const isWindows = appInfo?.os === 'windows';
  const selectedPhone = phones.find((p) => p.udid === selectedUdid) ?? phones[0] ?? null;
  const canInstall = Boolean(
    account?.signed_in && selectedPhone?.paired && !selectedPhone?.locked && !installing && !pairingUdid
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
                    onClick={() => api.openExternal('https://apps.microsoft.com/detail/9np83lwlpz9k')}
                  >
                    {t.openMsStore}
                  </button>
                  <button
                    className="btn"
                    onClick={() => api.openExternal('https://www.apple.com/itunes/download/win64')}
                  >
                    {t.openItunes}
                  </button>
                </div>
              </>
            )}
          </div>
        )}

        {phoneError && phoneError.kind !== 'usbmuxd' && (
          <div className="banner banner-err">{phoneError.message}</div>
        )}

        {pairError && <div className="banner banner-err">{pairError}</div>}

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
                disabled={pairingUdid === p.udid}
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
            <button className="btn" onClick={handleSignOut} disabled={installing}>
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
            {authError && <div className="banner banner-err">{authError}</div>}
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
            {authError && <div className="banner banner-err">{authError}</div>}
            <div style={{ marginTop: 12 }}>
              <button className="btn btn-primary" type="submit" disabled={authBusy}>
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
              <button className="btn" onClick={() => setLocalIpa(null)} disabled={installing}>
                {t.useOnlineIpa}
              </button>
            ) : null}
            <button className="btn" onClick={handlePickIpa} disabled={installing}>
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
            <div className="between">
              <div>
                <strong>{t.latestRelease}：</strong>
                <span>{release.asset_name}</span>
                <span className="muted"> ({release.tag})</span>
              </div>
              <span className="badge badge-info">{(release.size / 1024 / 1024).toFixed(1)} MB</span>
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

        {installError && <div className="banner banner-err">{installError.message}</div>}

        {installedRec && (
          <div className="banner banner-ok">
            <strong>{t.successTitle}</strong>
            <p style={{ marginTop: 6, fontWeight: 600 }}>{t.trustGuideTitle}</p>
            <ol className="trust-list">
              <li>{t.trustStep1}</li>
              <li>{t.trustStep2}</li>
              <li>{t.trustStep3}</li>
            </ol>
          </div>
        )}
      </section>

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
            {twofa.last_error && <div className="banner banner-err">{twofa.last_error}</div>}
            {twofaError && <div className="banner banner-err">{twofaError}</div>}
            <input
              className="input"
              style={{ marginTop: 12, textAlign: 'center', fontSize: 18, letterSpacing: '0.25em' }}
              placeholder={t.codePlaceholder}
              autoComplete="one-time-code"
              disabled={twofaBusy}
              value={code}
              onChange={(e) => setCode(e.target.value)}
              maxLength={6}
              autoFocus
            />
            <div className="row" style={{ marginTop: 14, justifyContent: 'flex-end' }}>
              <button
                className="btn"
                type="button"
                disabled={twofaBusy}
                onClick={() => handleSubmit2fa('cancel')}
              >
                {t.cancelBtn}
              </button>
              {twofa.unknown || twofa.sms ? (
                <button
                  className="btn"
                  type="button"
                  disabled={twofaBusy}
                  onClick={() => handleSubmit2fa('devices')}
                >
                  {t.sendDevicesBtn}
                </button>
              ) : null}
              {!twofa.sms && twofa.numbers && twofa.numbers.length > 0 ? (
                <button
                  className="btn"
                  type="button"
                  disabled={twofaBusy}
                  onClick={() => handleSubmit2fa('sms', twofa.numbers![0].id)}
                >
                  {t.sendSmsBtn}
                </button>
              ) : null}
              <button
                className="btn"
                type="button"
                disabled={twofaBusy}
                onClick={() => handleSubmit2fa('resend')}
              >
                {t.resendBtn}
              </button>
              <button
                className="btn btn-primary"
                type="submit"
                disabled={twofaBusy || code.trim().length < 6}
              >
                {twofaBusy ? t.verifyingBtn : t.verifyBtn}
              </button>
            </div>
          </form>
        </div>
      )}

      {certRevoke && (
        <div className="modal-backdrop">
          <div className="modal">
            <h3>{t.certModalTitle}</h3>
            <p className="muted">{t.certModalDesc}</p>
            {certError && <div className="banner banner-err">{certError}</div>}
            <div style={{ marginTop: 12, display: 'flex', flexDirection: 'column', gap: 8 }}>
              {certRevoke.certs.map((cert) => {
                const checked = selectedCerts.includes(cert.serial_number);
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
