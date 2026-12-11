import { useEffect, useState } from 'react';
import { useAppStore } from '../store/app';
import { SetupNotice } from '../components/SetupNotice';
import { useT } from '../i18n';
import type { ApiKey, ModelItem } from '../types';

interface KeysProps {
  models: ModelItem[];
  onChanged: () => void;
}

export function KeysPage({ models, onChanged }: KeysProps) {
  const { client, config } = useAppStore();
  const t = useT();
  const hasToken = Boolean(config.adminToken);
  const [keys, setKeys] = useState<ApiKey[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [showCreate, setShowCreate] = useState(false);

  const load = async () => {
    if (!hasToken) {
      setKeys([]);
      setLoading(false);
      return;
    }
    setLoading(true);
    setError('');
    try {
      setKeys(await client.listKeys());
    } catch (e) {
      setError(String(e));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, hasToken]);

  const remove = async (row: ApiKey) => {
    if (!window.confirm(t('keys.revokeConfirm', { name: row.name }))) return;
    try {
      await client.deleteKey(row.id);
      await load();
      onChanged();
    } catch (e) {
      setError(String(e));
    }
  };

  const toggle = async (row: ApiKey) => {
    try {
      await client.updateKey(row.id, { enabled: !row.enabled });
      await load();
    } catch (e) {
      setError(String(e));
    }
  };

  if (!hasToken) {
    return (
      <>
        <div className="page-head">
          <h1>{t('keys.title')}</h1>
          <p>{t('keys.subtitle')}</p>
        </div>
        <SetupNotice need="admin" />
        <div className="card">
          <div className="card-title">
            {t('keys.cardTitle')} <span className="sub">{t('keys.count', { count: 0 })}</span>
          </div>
          <div className="empty">
            <div className="icon">⚿</div>
            <div>{t('keys.emptyNoToken')}</div>
          </div>
        </div>
      </>
    );
  }

  return (
    <>
      <div className="page-head">
        <h1>{t('keys.title')}</h1>
        <p>{t('keys.subtitle')}</p>
      </div>

      {error && <div className="error">{error}</div>}

      <div className="card">
        <div className="card-title">
          {t('keys.cardTitle')}{' '}
          <span className="sub">{t('keys.count', { count: keys.length })}</span>
          <button
            className="btn btn-primary btn-sm"
            style={{ marginLeft: 14 }}
            onClick={() => setShowCreate(!showCreate)}
          >
            {showCreate ? t('common.cancel') : t('keys.newKey')}
          </button>
        </div>

        {showCreate && (
          <CreateForm
            models={models}
            onDone={() => {
              setShowCreate(false);
              load();
              onChanged();
            }}
          />
        )}

        {loading ? (
          <div className="muted">{t('common.loading')}</div>
        ) : keys.length === 0 ? (
          <div className="empty">
            <div className="icon">⚿</div>
            <div>{t('keys.emptyTitle')}</div>
            <div style={{ fontSize: 12, marginTop: 6 }}>{t('keys.emptyDesc')}</div>
          </div>
        ) : (
          <table>
            <thead>
              <tr>
                <th>{t('keys.thName')}</th>
                <th>{t('keys.thKey')}</th>
                <th>{t('keys.thUsage')}</th>
                <th>{t('keys.thLimit')}</th>
                <th>{t('keys.thStatus')}</th>
                <th>{t('keys.thActions')}</th>
              </tr>
            </thead>
            <tbody>
              {keys.map((k) => (
                <tr key={k.id}>
                  <td style={{ fontWeight: 550 }}>{k.name}</td>
                  <td className="mono muted">{k.keyPrefix}</td>
                  <td>
                    <div>{k.today.totalTokens.toLocaleString()} tokens</div>
                    <div className="muted">{t('keys.requests', { count: k.today.requests })}</div>
                  </td>
                  <td className="muted">
                    <div>
                      {k.dailyTokenQuota > 0
                        ? t('keys.perDay', { count: k.dailyTokenQuota.toLocaleString() })
                        : t('keys.unlimited')}
                    </div>
                    <div>
                      {k.rpmLimit > 0
                        ? t('keys.perMinute', { count: k.rpmLimit })
                        : t('keys.noRateLimit')}
                    </div>
                    <div>
                      {k.allowedModels.includes('*')
                        ? t('keys.allModels')
                        : k.allowedModels.join(', ')}
                    </div>
                  </td>
                  <td>
                    <button className={`pill ${k.enabled ? 'on' : 'off'}`} onClick={() => toggle(k)}>
                      {k.enabled ? t('common.enable') : t('common.disable')}
                    </button>
                  </td>
                  <td>
                    <button className="btn btn-danger btn-sm" onClick={() => remove(k)}>
                      {t('keys.revoke')}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      <div className="notice">{t('keys.notice')}</div>
    </>
  );
}

function CreateForm({ models, onDone }: { models: ModelItem[]; onDone: () => void }) {
  const { client } = useAppStore();
  const t = useT();
  const [name, setName] = useState('');
  const [rpm, setRpm] = useState(60);
  const [quota, setQuota] = useState(500000);
  const [allowAll, setAllowAll] = useState(true);
  const [selectedModels, setSelectedModels] = useState<string[]>([]);
  const [created, setCreated] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const submit = async () => {
    setBusy(true);
    setError('');
    try {
      const res = await client.createKey({
        name: name.trim() || t('keys.unnamed'),
        allowedModels: allowAll ? ['*'] : selectedModels.length ? selectedModels : ['*'],
        rpmLimit: rpm,
        dailyTokenQuota: quota,
      });
      setCreated(res.key);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  if (created) {
    return (
      <div className="card" style={{ background: 'var(--surface-2)', marginBottom: 18 }}>
        <div className="card-title">{t('keys.createdTitle')}</div>
        <div className="notice ok">{t('keys.createdNotice')}</div>
        <div className="key-box">{created}</div>
        <div className="btn-row" style={{ marginTop: 12 }}>
          <button
            className="btn btn-primary btn-sm"
            onClick={() => navigator.clipboard.writeText(created)}
          >
            {t('common.copy')}
          </button>
          <button className="btn btn-ghost btn-sm" onClick={onDone}>
            {t('keys.done')}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="card" style={{ background: 'var(--surface-2)', marginBottom: 18 }}>
      {error && <div className="error">{error}</div>}
      <div className="field">
        <label>{t('keys.nameLabel')}</label>
        <input
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder={t('keys.namePlaceholder')}
        />
      </div>
      <div className="field-row">
        <div className="field">
          <label>{t('keys.rpmLabel')}</label>
          <input type="number" min={0} value={rpm} onChange={(e) => setRpm(Number(e.target.value))} />
        </div>
        <div className="field">
          <label>{t('keys.quotaLabel')}</label>
          <input
            type="number"
            min={0}
            step={10000}
            value={quota}
            onChange={(e) => setQuota(Number(e.target.value))}
          />
        </div>
      </div>
      <div className="field">
        <label className="field-check">
          <input type="checkbox" checked={allowAll} onChange={(e) => setAllowAll(e.target.checked)} />
          {t('keys.allowAll')}
        </label>
      </div>
      {!allowAll && models.length > 0 && (
        <div className="field">
          <label>{t('keys.selectModels')}</label>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
            {models.map((m) => (
              <button
                key={m.id}
                className={`pill ${selectedModels.includes(m.id) ? 'on' : 'neutral'}`}
                onClick={() =>
                  setSelectedModels((prev) =>
                    prev.includes(m.id) ? prev.filter((x) => x !== m.id) : [...prev, m.id],
                  )
                }
              >
                {m.id}
              </button>
            ))}
          </div>
        </div>
      )}
      <button className="btn btn-primary" onClick={submit} disabled={busy}>
        {busy ? (
          <>
            <span className="spin">◌</span> {t('keys.creating')}
          </>
        ) : (
          t('keys.create')
        )}
      </button>
    </div>
  );
}
