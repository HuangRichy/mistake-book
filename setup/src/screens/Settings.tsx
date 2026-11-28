import { useEffect, useState } from 'react';
import { api, parseError, type AppInfo } from '../api';
import { dict, type Lang } from '../i18n';

interface Props {
  lang: Lang;
  onLangChange: (lang: Lang) => void;
  appInfo: AppInfo | null;
}

export default function SettingsScreen({ lang, onLangChange, appInfo }: Props) {
  const t = dict[lang];
  const [mirror, setMirror] = useState('');
  const [anisetteUrl, setAnisetteUrl] = useState('https://ani.iloader.app');
  const [savedMsg, setSavedMsg] = useState<string | null>(null);
  const [errMsg, setErrMsg] = useState<string | null>(null);

  useEffect(() => {
    api
      .getSettings()
      .then((s) => {
        setMirror(s.github_mirror || '');
        if (s.anisette_url) setAnisetteUrl(s.anisette_url);
      })
      .catch(() => {});
  }, []);

  const handleSave = async () => {
    setErrMsg(null);
    setSavedMsg(null);
    try {
      await api.updateSettings({
        github_mirror: mirror.trim(),
        anisette_url: anisetteUrl.trim() || 'https://ani.iloader.app',
      });
      setSavedMsg(t.saved);
      setTimeout(() => setSavedMsg(null), 2000);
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
          <p className="muted" style={{ marginTop: 4 }}>{t.anisetteHint}</p>
          <input
            className="input"
            style={{ marginTop: 10 }}
            placeholder="https://ani.iloader.app"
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
