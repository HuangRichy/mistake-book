import { useEffect, useState } from 'react';
import { api, type AccountView, type AppInfo } from './api';
import { dict, type Lang } from './i18n';
import SetupScreen from './screens/Setup';
import DevicesScreen from './screens/Devices';
import SettingsScreen from './screens/Settings';

type Tab = 'setup' | 'devices' | 'settings';

export default function App() {
  const [tab, setTab] = useState<Tab>('setup');
  const [lang, setLang] = useState<Lang>(() => {
    const saved = localStorage.getItem('mb-setup-lang');
    return saved === 'en' ? 'en' : 'zh';
  });
  const [appInfo, setAppInfo] = useState<AppInfo | null>(null);
  const [account, setAccount] = useState<AccountView | null>(null);

  const t = dict[lang];

  const changeLang = (next: Lang) => {
    setLang(next);
    localStorage.setItem('mb-setup-lang', next);
  };

  const refreshAccount = async () => {
    try {
      setAccount(await api.account());
    } catch {
      // ignore in browser preview
    }
  };

  useEffect(() => {
    api.appInfo().then(setAppInfo).catch(() => {});
    refreshAccount();
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    api.onOpenDevices(() => setTab('devices')).then((fn) => {
      if (cancelled) {
        fn();
      } else {
        unlisten = fn;
      }
    });
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, []);

  return (
    <div className="shell">
      <div className="titlebar-drag" data-tauri-drag-region />
      <aside className="sidebar">
        <div className="brand" data-tauri-drag-region>
          <h1>{t.appName}</h1>
          <p>{t.appSub}{appInfo ? ` · v${appInfo.version}` : ''}</p>
        </div>

        <button className={`nav-btn ${tab === 'setup' ? 'active' : ''}`} onClick={() => setTab('setup')}>
          <span>✦</span>
          <span>{t.navSetup}</span>
        </button>
        <button className={`nav-btn ${tab === 'devices' ? 'active' : ''}`} onClick={() => setTab('devices')}>
          <span></span>
          <span>{t.navDevices}</span>
        </button>
        <button className={`nav-btn ${tab === 'settings' ? 'active' : ''}`} onClick={() => setTab('settings')}>
          <span>⚙</span>
          <span>{t.navSettings}</span>
        </button>

        <div className="sidebar-footer">{t.trayNote}</div>
      </aside>

      <main className="main">
        {tab === 'setup' && (
          <SetupScreen lang={lang} appInfo={appInfo} account={account} onAccountChange={refreshAccount} />
        )}
        {tab === 'devices' && <DevicesScreen lang={lang} account={account} />}
        {tab === 'settings' && (
          <SettingsScreen lang={lang} onLangChange={changeLang} appInfo={appInfo} />
        )}
      </main>
    </div>
  );
}
