import { useEffect, useState } from 'react';
import { api, type AccountView, type AppInfo } from './api';
import { dict, type Lang } from './i18n';
import SetupScreen from './screens/Setup';
import DevicesScreen from './screens/Devices';
import SettingsScreen from './screens/Settings';

type Tab = 'setup' | 'devices' | 'settings';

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

  const osClass = appInfo?.os === 'macos' ? 'os-macos' : appInfo?.os === 'windows' ? 'os-windows' : '';

  return (
    <div className={`shell ${osClass}`}>
      <div className="titlebar-drag" data-tauri-drag-region />
      <aside className="sidebar">
        <div className="brand" data-tauri-drag-region>
          <h1>{t.appName}</h1>
          <p>{t.appSub}{appInfo ? ` · v${appInfo.version}` : ''}</p>
        </div>

        <button className={`nav-btn ${tab === 'setup' ? 'active' : ''}`} onClick={() => setTab('setup')}>
          <IconInstall />
          <span>{t.navSetup}</span>
        </button>
        <button className={`nav-btn ${tab === 'devices' ? 'active' : ''}`} onClick={() => setTab('devices')}>
          <IconPhone />
          <span>{t.navDevices}</span>
        </button>
        <button className={`nav-btn ${tab === 'settings' ? 'active' : ''}`} onClick={() => setTab('settings')}>
          <IconSettings />
          <span>{t.navSettings}</span>
        </button>

        <div className="sidebar-footer">{t.trayNote}</div>
      </aside>

      <main className="main">
        {/* 保持 SetupScreen 挂载，切换标签页时不丢失安装进度、2FA 与证书撤销确认弹窗 */}
        <div style={{ display: tab === 'setup' ? undefined : 'none' }}>
          <SetupScreen lang={lang} appInfo={appInfo} account={account} onAccountChange={refreshAccount} />
        </div>
        {tab === 'devices' && <DevicesScreen lang={lang} account={account} />}
        {tab === 'settings' && (
          <SettingsScreen lang={lang} onLangChange={changeLang} appInfo={appInfo} />
        )}
      </main>
    </div>
  );
}
