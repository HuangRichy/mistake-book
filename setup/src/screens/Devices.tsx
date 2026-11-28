import { useEffect, useState } from 'react';
import { api, parseError, type AccountView, type DeviceRecord } from '../api';
import { dict, type Lang } from '../i18n';

interface Props {
  lang: Lang;
  account: AccountView | null;
}

export default function DevicesScreen({ lang, account }: Props) {
  const t = dict[lang];
  const [records, setRecords] = useState<DeviceRecord[]>([]);
  const [busyUdid, setBusyUdid] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = async () => {
    try {
      setRecords(await api.records());
    } catch (err) {
      setError(parseError(err).message);
    }
  };

  useEffect(() => {
    load();
  }, []);

  const handleRenew = async (udid: string) => {
    if (!account?.signed_in) {
      setError(t.renewSignInFirst);
      return;
    }
    setBusyUdid(udid);
    setError(null);
    try {
      await api.install(udid, null);
      await load();
    } catch (err) {
      setError(parseError(err).message);
    } finally {
      setBusyUdid(null);
    }
  };

  const handleForget = async (udid: string) => {
    await api.forgetPhone(udid);
    await load();
  };

  const nowSec = Math.floor(Date.now() / 1000);

  return (
    <div className="stack">
      <div className="between">
        <h2 style={{ fontSize: 18 }}>{t.devicesTitle}</h2>
        <button className="btn" onClick={load}>{t.refresh}</button>
      </div>

      {error && <div className="banner banner-err">{error}</div>}

      {records.length === 0 ? (
        <div className="card">
          <p className="muted">{t.devicesEmpty}</p>
        </div>
      ) : (
        records.map((rec) => {
          const daysLeft = Math.floor((rec.expires_at - nowSec) / 86400);
          const pct = Math.max(0, Math.min(100, Math.round((daysLeft / 7) * 100)));
          const badgeClass = daysLeft <= 0 ? 'badge-err' : daysLeft <= 2 ? 'badge-warn' : 'badge-ok';

          return (
            <div key={rec.udid} className="card">
              <div className="between">
                <div>
                  <div className="row">
                    <strong>{rec.phone_name}</strong>
                    {rec.ios && <span className="badge badge-info">iOS {rec.ios}</span>}
                    <span className={`badge ${badgeClass}`}>{t.daysLeft(daysLeft)}</span>
                  </div>
                  <div className="muted mono" style={{ marginTop: 4 }}>
                    {rec.release_tag} · {rec.apple_id}
                  </div>
                </div>
                <div className="row">
                  <button
                    className="btn btn-primary"
                    disabled={busyUdid === rec.udid}
                    onClick={() => handleRenew(rec.udid)}
                  >
                    {busyUdid === rec.udid ? t.renewing : t.renewNow}
                  </button>
                  <button className="btn btn-danger" onClick={() => handleForget(rec.udid)}>
                    {t.forget}
                  </button>
                </div>
              </div>

              <div className="progress-wrap">
                <div className="progress-bar" style={{ width: `${pct}%` }} />
              </div>
            </div>
          );
        })
      )}
    </div>
  );
}
