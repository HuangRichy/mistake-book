import { useCallback, useEffect, useState } from 'react';
import {
  api,
  parseError,
  type AccountView,
  type DeviceRecord,
  type ProgressEvent,
} from '../api';
import FriendlyErrorBox from '../components/FriendlyErrorBox';
import { dict, type Lang } from '../i18n';
import { evaluateSetupDualUpdate } from '../utils/autoUpdatePolicy';

import type { InstallSource } from '../App';

interface Props {
  lang: Lang;
  account: AccountView | null;
  active: boolean;
  recordsVersion: number;
  activeInstallSource: InstallSource | null;
  onAcquireInstallSource: (source: InstallSource) => boolean;
  onReleaseInstallSource: (source: InstallSource) => void;
}

export default function DevicesScreen({
  lang,
  account,
  active,
  recordsVersion,
  activeInstallSource,
  onAcquireInstallSource,
  onReleaseInstallSource,
}: Props) {
  const t = dict[lang];
  const [records, setRecords] = useState<DeviceRecord[]>([]);
  const [busyUdid, setBusyUdid] = useState<string | null>(null);
  const [pairingBusyUdid, setPairingBusyUdid] = useState<string | null>(null);
  const [progress, setProgress] = useState<ProgressEvent | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [mobileUpdatePrompt, setMobileUpdatePrompt] = useState<{
    udid: string;
    currentTag: string;
    remoteTag: string;
  } | null>(null);

  useEffect(() => {
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    api
      .onPairingClipboardCleared((ev) => {
        if (ev.cleared) {
          setNotice(t.pairingClipboardCleared);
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

  const load = useCallback(async () => {
    try {
      setRecords(await api.records());
    } catch (err) {
      setError(parseError(err).message);
    }
  }, []);

  // 切入设备页或安装页刚完成新安装时自动刷新记录列表
  useEffect(() => {
    if (active || recordsVersion > 0) {
      void load();
    }
  }, [active, recordsVersion, load]);

  // 仅消费来自 devices 任务的进度事件，不与安装页进度条互相串扰
  useEffect(() => {
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    api
      .onProgress((ev) => {
        if (ev.source === 'devices') {
          setProgress(ev);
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
  }, []);

  const anyInstallBusy = activeInstallSource !== null || busyUdid !== null;

  const executeRenew = async (
    udid: string,
    mode: 'keep_current' | 'install_new' = 'install_new',
  ) => {
    if (anyInstallBusy || pairingBusyUdid !== null) return;
    if (!account?.signed_in) {
      setError(t.renewSignInFirst);
      return;
    }
    if (!onAcquireInstallSource('devices')) return;
    const rec = records.find((r) => r.udid === udid);
    const targetTag =
      mode === 'keep_current' && rec?.release_tag && rec.release_tag !== 'local'
        ? rec.release_tag
        : null;
    setBusyUdid(udid);
    setProgress({ source: 'devices', text: t.renewing, pct: 8 });
    setError(null);
    setNotice(null);
    try {
      await api.install(udid, null, 'devices', targetTag);
      await load();
    } catch (err) {
      setError(parseError(err).message);
    } finally {
      setBusyUdid(null);
      onReleaseInstallSource('devices');
    }
  };

  const handleRenew = async (udid: string) => {
    if (anyInstallBusy || pairingBusyUdid !== null) return;
    if (!account?.signed_in) {
      setError(t.renewSignInFirst);
      return;
    }
    const rec = records.find((r) => r.udid === udid);
    if (rec?.release_tag) {
      try {
        const timeoutPromise = new Promise<null>((resolve) => {
          window.setTimeout(() => resolve(null), 3000);
        });
        const checkPromise = (async () => {
          const [settings, updates] = await Promise.all([
            api.getSettings(),
            api.checkUpdates(undefined, 3000),
          ]);
          if (!updates.mobile?.tag) return null;
          const evalRes = evaluateSetupDualUpdate({
            currentSetupVersion: '0.0.0',
            remoteSetupVersion: null,
            ignoredSetupVersion: null,
            deviceOrCachedMobileVersion: rec.release_tag,
            remoteMobileVersion: updates.mobile.tag,
            channel: settings.update_channel,
          });
          if (evalRes.mobileUpdate.shouldPrompt) {
            return { udid, currentTag: rec.release_tag, remoteTag: updates.mobile.tag };
          }
          return null;
        })().catch(() => null);

        const promptInfo = await Promise.race([checkPromise, timeoutPromise]);
        if (promptInfo) {
          setMobileUpdatePrompt(promptInfo);
          return;
        }
      } catch {
        // 静默放行，绝不阻塞续签
      }
    }
    await executeRenew(udid);
  };

  const handleInjectPairing = async (udid: string) => {
    if (anyInstallBusy || pairingBusyUdid !== null) return;
    setPairingBusyUdid(udid);
    setError(null);
    setNotice(null);
    try {
      const res = await api.injectPairingFile(udid);
      setNotice(t.pairingInjectedSuccess(res.sandbox_path));
      await load();
    } catch (err) {
      setError(parseError(err).message);
    } finally {
      setPairingBusyUdid(null);
    }
  };

  const handleExportPairing = async (udid: string) => {
    if (anyInstallBusy || pairingBusyUdid !== null) return;
    setPairingBusyUdid(udid);
    setError(null);
    setNotice(null);
    try {
      const savePath = await api.pickPairingSavePath();
      if (!savePath) return;
      const res = await api.exportPairingFile(udid, savePath);
      setNotice(t.pairingExportSuccess(res.path));
    } catch (err) {
      setError(parseError(err).message);
    } finally {
      setPairingBusyUdid(null);
    }
  };

  const handleCopyPairingUrl = async (udid: string) => {
    if (anyInstallBusy || pairingBusyUdid !== null) return;
    setPairingBusyUdid(udid);
    setError(null);
    setNotice(null);
    try {
      await api.copyPairingSchemeUrl(udid);
      setNotice(t.pairingUrlCopied);
    } catch (err) {
      setError(parseError(err).message);
    } finally {
      setPairingBusyUdid(null);
    }
  };

  const handleForget = async (udid: string) => {
    if (anyInstallBusy || pairingBusyUdid !== null) return;
    setError(null);
    setNotice(null);
    try {
      await api.forgetPhone(udid);
      await load();
    } catch (err) {
      setError(parseError(err).message);
    }
  };

  const nowSec = Math.floor(Date.now() / 1000);

  return (
    <div className="stack">
      <section className="card stack-head">
        <div className="card-head">
          <h2 className="page-title">{t.devicesTitle}</h2>
          <button className="btn" onClick={() => void load()} disabled={anyInstallBusy}>
            {t.refresh}
          </button>
        </div>
        {error && <FriendlyErrorBox error={error} lang={lang} />}
        {notice && <div className="banner banner-ok">{notice}</div>}
      </section>

      {records.length === 0 ? (
        <section className="card">
          <p className="muted">{t.devicesEmpty}</p>
        </section>
      ) : (
        records.map((rec) => {
          const totalDays = rec.paid_team ? 365 : 7;
          const remainingSec = rec.expires_at - nowSec;
          const isExpired = remainingSec <= 0;
          const daysLeft = isExpired ? 0 : Math.ceil(remainingSec / 86400);
          const expiryPct = isExpired
            ? 0
            : Math.max(0, Math.min(100, Math.round((daysLeft / totalDays) * 100)));
          const warnDays = rec.paid_team ? 30 : 2;
          const badgeClass = isExpired
            ? 'badge-err'
            : daysLeft <= warnDays
              ? 'badge-warn'
              : 'badge-ok';
          const isRenewingThis = busyUdid === rec.udid;
          const isPairingBusyThis = pairingBusyUdid === rec.udid;

          return (
            <div key={rec.udid} className="card">
              <div className="between">
                <div>
                  <div className="row" style={{ flexWrap: 'wrap' }}>
                    <strong>{rec.phone_name}</strong>
                    {rec.ios && <span className="badge badge-info">iOS {rec.ios}</span>}
                    {rec.paid_team && <span className="badge badge-info">{t.paidBadge}</span>}
                    <span className={`badge ${badgeClass}`}>{t.daysLeft(daysLeft)}</span>
                    <span className={`badge ${rec.pairing_injected ? 'badge-ok' : 'badge-warn'}`}>
                      {rec.pairing_injected ? t.pairingInjectedBadge : t.pairingMissingBadge}
                    </span>
                  </div>
                  <div className="muted mono" style={{ marginTop: 4 }}>
                    {rec.release_tag} · {rec.apple_id}
                  </div>
                </div>
                <div className="row">
                  <button
                    className="btn btn-primary"
                    disabled={anyInstallBusy || pairingBusyUdid !== null}
                    onClick={() => handleRenew(rec.udid)}
                  >
                    {isRenewingThis ? t.renewing : t.renewNow}
                  </button>
                  <button
                    className="btn btn-danger"
                    disabled={anyInstallBusy || pairingBusyUdid !== null}
                    onClick={() => handleForget(rec.udid)}
                  >
                    {t.forget}
                  </button>
                </div>
              </div>

              <div className="row" style={{ marginTop: 10, flexWrap: 'wrap' }}>
                <button
                  className="btn btn-primary"
                  disabled={anyInstallBusy || pairingBusyUdid !== null}
                  onClick={() => handleExportPairing(rec.udid)}
                >
                  {t.exportPairingBtn}
                </button>
                <button
                  className="btn"
                  disabled={anyInstallBusy || pairingBusyUdid !== null}
                  onClick={() => handleInjectPairing(rec.udid)}
                >
                  {isPairingBusyThis ? t.injectingPairingBtn : t.injectPairingBtn}
                </button>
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
                      disabled={anyInstallBusy || pairingBusyUdid !== null}
                      onClick={() => handleCopyPairingUrl(rec.udid)}
                    >
                      {t.copyPairingUrlBtn}
                    </button>
                  </div>
                </div>
              </details>

              {isRenewingThis && progress ? (
                <div>
                  <div className="between" style={{ marginTop: 10, fontSize: 12.5 }}>
                    <span>{progress.text}</span>
                    <span className="muted">{progress.pct}%</span>
                  </div>
                  <div className="progress-wrap">
                    <div className="progress-bar" style={{ width: `${progress.pct}%` }} />
                  </div>
                </div>
              ) : (
                <div className="progress-wrap">
                  <div className="progress-bar" style={{ width: `${expiryPct}%` }} />
                </div>
              )}
            </div>
          );
        })
      )}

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
                  const target = mobileUpdatePrompt.udid;
                  setMobileUpdatePrompt(null);
                  void executeRenew(target, 'keep_current');
                }}
              >
                {t.autoUpdateKeepCurrent}
              </button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => {
                  const target = mobileUpdatePrompt.udid;
                  setMobileUpdatePrompt(null);
                  void executeRenew(target, 'install_new');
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
