import { useEffect, useRef, useState } from 'react';
import { api, parseError, type AppInfo } from '../api';
import { dict, type Lang } from '../i18n';

interface Props {
  lang: Lang;
  onLangChange: (lang: Lang) => void;
  appInfo: AppInfo | null;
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

export default function SettingsScreen({ lang, onLangChange, appInfo, onSettingsSaved }: Props) {
  const t = dict[lang];
  const defaultAnisette = appInfo?.default_anisette_url || 'https://ani.iloader.app';
  const [mirror, setMirror] = useState('');
  const [anisetteUrl, setAnisetteUrl] = useState(defaultAnisette);
  const [savedMsg, setSavedMsg] = useState<string | null>(null);
  const [errMsg, setErrMsg] = useState<string | null>(null);
  const savedTimerRef = useRef<number | null>(null);

  useEffect(() => {
    let active = true;
    api
      .getSettings()
      .then((s) => {
        if (!active) return;
        setMirror(s.github_mirror || '');
        setAnisetteUrl(s.anisette_url || defaultAnisette);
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
    };
  }, []);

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
      await api.updateSettings({
        github_mirror: mirror.trim(),
        anisette_url: anisetteUrl.trim() || defaultAnisette,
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
    } catch (err) {
      setErrMsg(parseError(err).message);
    }
  };

  return (
    <div className="stack">
      <h2 style={{ fontSize: 18 }}>{t.settingsTitle}</h2>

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
        </div>

        {errMsg && <div className="banner banner-err">{errMsg}</div>}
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
