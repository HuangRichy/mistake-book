import { useEffect, useRef, useState } from 'react';
import { api, parseError, type AppInfo, type DualUpdateCheckResult } from '../api';
import FriendlyErrorBox from '../components/FriendlyErrorBox';
import { dict, type Lang } from '../i18n';
import { evaluateSetupDualUpdate } from '../utils/autoUpdatePolicy';
import { openOfficialReleaseUrl, resolveOfficialReleaseUrl } from '../utils/openReleaseLink';

interface Props {
  lang: Lang;
  onLangChange: (lang: Lang) => void;
  appInfo: AppInfo | null;
  onMinimizeToTrayChange?: (enabled: boolean) => void;
  onSettingsSaved?: () => void;
}

function isValidHttpsMirror(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return true;
  try {
    const u = new URL(trimmed);
    return (
      u.protocol === 'https:' &&
      Boolean(u.hostname) &&
      !u.username &&
      !u.password &&
      !u.search &&
      !u.hash
    );
  } catch {
    return false;
  }
}

function isValidAnisetteUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return true;
  try {
    const u = new URL(trimmed);
    if (!u.hostname || u.username || u.password) return false;
    if (u.protocol === 'https:') return true;
    if (
      u.protocol === 'http:' &&
      (u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '[::1]')
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export default function SettingsScreen({
  lang,
  onLangChange,
  appInfo,
  onMinimizeToTrayChange,
  onSettingsSaved,
}: Props) {
  const t = dict[lang];
  const defaultAnisette = appInfo?.default_anisette_url || 'https://ani.iloader.app';
  const defaultChannel: 'stable' | 'snapshot' = appInfo?.version?.includes('-')
    ? 'snapshot'
    : 'stable';

  const [mirror, setMirror] = useState('');
  const [anisetteUrl, setAnisetteUrl] = useState(defaultAnisette);
  const [updateChannel, setUpdateChannel] = useState<'stable' | 'snapshot'>(defaultChannel);
  const [autoCheckUpdates, setAutoCheckUpdates] = useState(true);
  const [minimizeToTray, setMinimizeToTray] = useState(false);
  const [ignoredSetupVersion, setIgnoredSetupVersion] = useState<string | null>(null);
  const [savedMsg, setSavedMsg] = useState<string | null>(null);
  const [errMsg, setErrMsg] = useState<string | null>(null);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [updateCheckResult, setUpdateCheckResult] = useState<DualUpdateCheckResult | null>(null);
  const [setupDownloadUrl, setSetupDownloadUrl] = useState<string | null>(null);
  const [updateStatusMsg, setUpdateStatusMsg] = useState<{ kind: 'ok' | 'info' | 'err'; text: string } | null>(null);
  const [updateOpenNotice, setUpdateOpenNotice] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const [resettingAnisette, setResettingAnisette] = useState(false);
  const [anisetteResetMsg, setAnisetteResetMsg] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const savedTimerRef = useRef<number | null>(null);
  const anisetteTimerRef = useRef<number | null>(null);

  useEffect(() => {
    let active = true;
    api
      .getSettings()
      .then((s) => {
        if (!active) return;
        setMirror(s.github_mirror || '');
        setAnisetteUrl(s.anisette_url || defaultAnisette);
        setUpdateChannel(s.update_channel === 'snapshot' ? 'snapshot' : 'stable');
        setAutoCheckUpdates(typeof s.auto_check_updates === 'boolean' ? s.auto_check_updates : true);
        setMinimizeToTray(Boolean(s.minimize_to_tray));
        setIgnoredSetupVersion(s.ignored_setup_version ?? null);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [defaultAnisette]);

  useEffect(() => {
    return () => {
      if (savedTimerRef.current !== null) {
        window.clearTimeout(savedTimerRef.current);
      }
      if (anisetteTimerRef.current !== null) {
        window.clearTimeout(anisetteTimerRef.current);
      }
    };
  }, []);

  const persistSettings = async (overrides?: {
    update_channel?: 'stable' | 'snapshot';
    auto_check_updates?: boolean;
    minimize_to_tray?: boolean;
  }) => {
    const nextChannel = overrides?.update_channel ?? updateChannel;
    const nextAutoCheck = overrides?.auto_check_updates ?? autoCheckUpdates;
    const nextMinimizeToTray = overrides?.minimize_to_tray ?? minimizeToTray;
    await api.updateSettings({
      github_mirror: mirror.trim(),
      anisette_url: anisetteUrl.trim() || defaultAnisette,
      update_channel: nextChannel,
      auto_check_updates: nextAutoCheck,
      minimize_to_tray: nextMinimizeToTray,
      ignored_setup_version: ignoredSetupVersion,
    });
    onSettingsSaved?.();
    setSavedMsg(t.saved);
    if (savedTimerRef.current !== null) {
      window.clearTimeout(savedTimerRef.current);
    }
    savedTimerRef.current = window.setTimeout(() => {
      setSavedMsg(null);
      savedTimerRef.current = null;
    }, 2000);
  };

  const handleSave = async () => {
    setErrMsg(null);
    setSavedMsg(null);
    if (!isValidHttpsMirror(mirror)) {
      setErrMsg(t.mirrorInvalid);
      return;
    }
    if (!isValidAnisetteUrl(anisetteUrl)) {
      setErrMsg(t.anisetteInvalid);
      return;
    }
    try {
      await persistSettings();
    } catch (err) {
      setErrMsg(parseError(err).message);
    }
  };

  const handleResetAnisetteCache = async () => {
    if (resettingAnisette) return;
    setResettingAnisette(true);
    setAnisetteResetMsg(null);
    try {
      await api.resetAnisetteCache();
      setAnisetteResetMsg({ kind: 'ok', text: t.resetAnisetteDone });
    } catch (err) {
      setAnisetteResetMsg({
        kind: 'err',
        text: parseError(err).message || t.resetAnisetteFailed,
      });
    } finally {
      setResettingAnisette(false);
      if (anisetteTimerRef.current !== null) {
        window.clearTimeout(anisetteTimerRef.current);
      }
      anisetteTimerRef.current = window.setTimeout(() => {
        setAnisetteResetMsg(null);
        anisetteTimerRef.current = null;
      }, 2500);
    }
  };

  const handleCheckUpdates = async () => {
    if (checkingUpdate) return;
    setCheckingUpdate(true);
    setUpdateStatusMsg(null);
    setUpdateOpenNotice(null);
    setUpdateCheckResult(null);
    setSetupDownloadUrl(null);
    try {
      const res = await api.checkUpdates(updateChannel, 8000);
      setUpdateCheckResult(res);
      const currentVer = appInfo?.version ?? '0.0.0';
      const evalRes = evaluateSetupDualUpdate({
        currentSetupVersion: currentVer,
        remoteSetupVersion: res.setup?.tag ?? null,
        ignoredSetupVersion,
        deviceOrCachedMobileVersion: currentVer,
        remoteMobileVersion: res.mobile?.tag ?? null,
        isManual: true,
        channel: updateChannel,
      });
      const parts: string[] = [];
      if (evalRes.setupUpdate.hasUpdate && res.setup) {
        parts.push(t.autoUpdateSetupFound(res.setup.tag));
        setSetupDownloadUrl(resolveOfficialReleaseUrl(res.setup.release_url));
      }
      if (evalRes.mobileUpdate.hasUpdate && res.mobile) {
        parts.push(t.autoUpdateMobileFound(res.mobile.tag));
      }
      if (parts.length > 0) {
        setUpdateStatusMsg({ kind: 'info', text: parts.join(' · ') });
      } else {
        setUpdateStatusMsg({ kind: 'ok', text: t.autoUpdateUpToDate });
      }
    } catch {
      setUpdateStatusMsg({ kind: 'err', text: t.autoUpdateCheckFailed });
    } finally {
      setCheckingUpdate(false);
    }
  };

  const handleOpenSetupDownload = async () => {
    if (!setupDownloadUrl) return;
    const result = await openOfficialReleaseUrl(setupDownloadUrl);
    if (result.status === 'opened') {
      setUpdateOpenNotice(null);
    } else if (result.status === 'copied') {
      setUpdateOpenNotice({
        kind: 'ok',
        text: t.autoUpdateOpenFallbackCopied(result.url),
      });
    } else {
      setUpdateOpenNotice({
        kind: 'err',
        text: t.autoUpdateOpenFallbackFailed(result.url),
      });
    }
  };

  const hasSetupDownload = Boolean(updateCheckResult?.setup && setupDownloadUrl);

  return (
    <div className="stack">
      <section className="card stack-head">
        <div className="card-head">
          <h2 className="page-title">{t.settingsTitle}</h2>
        </div>
      </section>

      <section className="card">
        <div className="between">
          <strong>{t.langLabel}</strong>
          <div className="row">
            <button className={`btn ${lang === 'zh' ? 'btn-primary' : ''}`} onClick={() => onLangChange('zh')}>
              简体中文
            </button>
            <button className={`btn ${lang === 'en' ? 'btn-primary' : ''}`} onClick={() => onLangChange('en')}>
              English
            </button>
          </div>
        </div>

        <label className="checkbox" style={{ marginTop: 12 }}>
          <input
            type="checkbox"
            checked={minimizeToTray}
            onChange={(e) => {
              const checked = e.target.checked;
              const prev = minimizeToTray;
              setErrMsg(null);
              setMinimizeToTray(checked);
              onMinimizeToTrayChange?.(checked);
              void persistSettings({ minimize_to_tray: checked }).catch((err) => {
                setMinimizeToTray(prev);
                onMinimizeToTrayChange?.(prev);
                setErrMsg(parseError(err).message);
              });
            }}
          />
          <span>{t.minimizeToTrayLabel}</span>
        </label>
      </section>

      <section className="card">
        <div className="between">
          <strong>{t.autoUpdateChannelLabel}</strong>
          <div className="row">
            <button
              type="button"
              className={`btn ${updateChannel === 'stable' ? 'btn-primary' : ''}`}
              onClick={() => {
                setUpdateChannel('stable');
                void persistSettings({ update_channel: 'stable' }).catch((e) =>
                  setErrMsg(parseError(e).message)
                );
              }}
            >
              {t.autoUpdateChannelStable}
            </button>
            <button
              type="button"
              className={`btn ${updateChannel === 'snapshot' ? 'btn-primary' : ''}`}
              onClick={() => {
                setUpdateChannel('snapshot');
                void persistSettings({ update_channel: 'snapshot' }).catch((e) =>
                  setErrMsg(parseError(e).message)
                );
              }}
            >
              {t.autoUpdateChannelSnapshot}
            </button>
          </div>
        </div>

        <label className="checkbox" style={{ marginTop: 12 }}>
          <input
            type="checkbox"
            checked={autoCheckUpdates}
            onChange={(e) => {
              const checked = e.target.checked;
              setAutoCheckUpdates(checked);
              void persistSettings({ auto_check_updates: checked }).catch((err) =>
                setErrMsg(parseError(err).message)
              );
            }}
          />
          <span>{t.autoUpdateAutoCheck}</span>
        </label>

        <div className="row" style={{ marginTop: 12 }}>
          <button
            type="button"
            className="btn"
            disabled={checkingUpdate}
            onClick={() => void handleCheckUpdates()}
          >
            {checkingUpdate ? t.autoUpdateChecking : t.autoUpdateCheckNow}
          </button>
          {updateStatusMsg && (
            <span
              className={`badge ${
                updateStatusMsg.kind === 'ok'
                  ? 'badge-ok'
                  : updateStatusMsg.kind === 'err'
                    ? 'badge-warn'
                    : 'badge-info'
              }`}
            >
              {updateStatusMsg.text}
            </span>
          )}
          {updateStatusMsg?.kind === 'info' && hasSetupDownload && (
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => void handleOpenSetupDownload()}
            >
              {t.autoUpdateDownload}
            </button>
          )}
          {updateOpenNotice && (
            <div
              className={`update-fallback-note ${updateOpenNotice.kind === 'err' ? 'is-error' : ''}`}
            >
              {updateOpenNotice.text}
            </div>
          )}
        </div>
      </section>

      <section className="card">
        <strong>{t.mirrorLabel}</strong>
        <p className="muted" style={{ marginTop: 4 }}>{t.mirrorHint}</p>
        <input
          className="input"
          style={{ marginTop: 10 }}
          placeholder="https://gh-proxy.com/"
          value={mirror}
          onChange={(e) => setMirror(e.target.value)}
        />

        <div style={{ marginTop: 16 }}>
          <strong>{t.anisetteLabel}</strong>
          <p className="muted" style={{ marginTop: 4 }}>{t.anisetteHint(defaultAnisette)}</p>
          <input
            className="input"
            style={{ marginTop: 10 }}
            placeholder={defaultAnisette}
            value={anisetteUrl}
            onChange={(e) => setAnisetteUrl(e.target.value)}
          />
          <div className="row" style={{ marginTop: 10 }}>
            <button
              type="button"
              className="btn"
              disabled={resettingAnisette}
              onClick={() => void handleResetAnisetteCache()}
            >
              {resettingAnisette ? t.resetAnisetteResetting : t.resetAnisetteBtn}
            </button>
            {anisetteResetMsg && (
              <span className={`badge ${anisetteResetMsg.kind === 'ok' ? 'badge-ok' : 'badge-warn'}`}>
                {anisetteResetMsg.text}
              </span>
            )}
          </div>
        </div>

        {errMsg && <FriendlyErrorBox error={errMsg} lang={lang} />}
        <div className="row" style={{ marginTop: 14 }}>
          <button className="btn btn-primary" onClick={handleSave}>{t.saveBtn}</button>
          {savedMsg && <span className="badge badge-ok">{savedMsg}</span>}
        </div>
      </section>

      {appInfo && (
        <section className="card">
          <strong>{t.dataDirLabel}</strong>
          <p className="muted mono" style={{ marginTop: 6, wordBreak: 'break-all' }}>{appInfo.data_dir}</p>
        </section>
      )}
    </div>
  );
}
