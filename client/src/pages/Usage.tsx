import { useEffect, useState } from 'react';
import { useAppStore } from '../store/app';
import { SetupNotice } from '../components/SetupNotice';
import { useT } from '../i18n';
import type { ApiKey } from '../types';

interface DayUsage {
  day: string;
  requests: number;
  prompt_tokens: number;
  completion_tokens: number;
}

export function UsagePage() {
  const { client, config } = useAppStore();
  const t = useT();
  const hasToken = Boolean(config.adminToken);
  const [keys, setKeys] = useState<ApiKey[]>([]);
  const [selected, setSelected] = useState<number | null>(null);
  const [usage, setUsage] = useState<DayUsage[]>([]);
  const [days, setDays] = useState(7);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!hasToken) return;
    client
      .listKeys()
      .then((rows) => {
        setKeys(rows);
        if (rows.length > 0) setSelected((prev) => prev ?? rows[0].id);
      })
      .catch((e) => setError(String(e)));
  }, [client, hasToken]);

  useEffect(() => {
    if (selected === null || !hasToken) return;
    client
      .keyUsage(selected, days)
      .then((res) => setUsage(res.days))
      .catch((e) => setError(String(e)));
  }, [client, selected, days, hasToken]);

  const totalRequests = usage.reduce((a, b) => a + b.requests, 0);
  const totalTokens = usage.reduce((a, b) => a + b.prompt_tokens + b.completion_tokens, 0);
  const maxTokens = Math.max(1, ...usage.map((d) => d.prompt_tokens + d.completion_tokens));
  const current = keys.find((k) => k.id === selected);

  if (!hasToken) {
    return (
      <>
        <div className="page-head">
          <h1>{t('usage.title')}</h1>
          <p>{t('usage.subtitle')}</p>
        </div>
        <SetupNotice need="admin" />
        <div className="card">
          <div className="card-title">{t('usage.dailyTitle')}</div>
          <div className="empty">
            <div className="icon">▤</div>
            <div>{t('usage.emptyNoToken')}</div>
          </div>
        </div>
      </>
    );
  }

  return (
    <>
      <div className="page-head">
        <h1>{t('usage.title')}</h1>
        <p>{t('usage.subtitle')}</p>
      </div>

      {error && <div className="error">{error}</div>}

      <div className="card">
        <div className="card-title">{t('usage.filter')}</div>
        <div className="field-row">
          <div className="field">
            <label>{t('usage.keyLabel')}</label>
            <select value={selected ?? ''} onChange={(e) => setSelected(Number(e.target.value))}>
              {keys.length === 0 && <option value="">{t('usage.noKeys')}</option>}
              {keys.map((k) => (
                <option key={k.id} value={k.id}>
                  {k.name} ({k.keyPrefix})
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label>{t('usage.rangeLabel')}</label>
            <select value={days} onChange={(e) => setDays(Number(e.target.value))}>
              <option value={7}>{t('usage.lastDays', { days: 7 })}</option>
              <option value={14}>{t('usage.lastDays', { days: 14 })}</option>
              <option value={30}>{t('usage.lastDays', { days: 30 })}</option>
            </select>
          </div>
        </div>
      </div>

      <div className="grid-3">
        <div className="metric">
          <div className="label">{t('usage.totalRequests')}</div>
          <div className="value">{totalRequests.toLocaleString()}</div>
          <div className="hint">
            {t('usage.requestsHint', { name: current?.name ?? '—', days })}
          </div>
        </div>
        <div className="metric">
          <div className="label">{t('usage.totalTokens')}</div>
          <div className="value">{totalTokens.toLocaleString()}</div>
          <div className="hint">{t('usage.promptCompletion')}</div>
        </div>
        <div className="metric">
          <div className="label">{t('usage.avgPerRequest')}</div>
          <div className="value">
            {totalRequests > 0 ? Math.round(totalTokens / totalRequests).toLocaleString() : '0'}
            <small>tokens</small>
          </div>
          <div className="hint">{t('usage.avgHint')}</div>
        </div>
      </div>

      <div className="card" style={{ marginTop: 18 }}>
        <div className="card-title">
          {t('usage.dailyTitle')} <span className="sub">{t('usage.utcDate')}</span>
        </div>
        {usage.length === 0 ? (
          <div className="empty">
            <div className="icon">▤</div>
            <div>{t('usage.emptyTitle')}</div>
            <div style={{ fontSize: 12, marginTop: 6 }}>{t('usage.emptyDesc')}</div>
          </div>
        ) : (
          <div className="chart">
            {[...usage].reverse().map((d) => {
              const tokens = d.prompt_tokens + d.completion_tokens;
              return (
                <div
                  className="col"
                  key={d.day}
                  title={t('usage.colTitle', { day: d.day, tokens, requests: d.requests })}
                >
                  <span style={{ fontSize: 10 }}>{tokens.toLocaleString()}</span>
                  <i style={{ height: `${Math.max(2, (tokens / maxTokens) * 90)}px` }} />
                  <span>{d.day.slice(5)}</span>
                </div>
              );
            })}
          </div>
        )}
      </div>

      <div className="card">
        <div className="card-title">{t('usage.detail')}</div>
        <table>
          <thead>
            <tr>
              <th>{t('usage.thDate')}</th>
              <th>{t('usage.thRequests')}</th>
              <th>{t('usage.thPrompt')}</th>
              <th>{t('usage.thCompletion')}</th>
              <th>{t('usage.thTotal')}</th>
            </tr>
          </thead>
          <tbody>
            {usage.length === 0 ? (
              <tr>
                <td colSpan={5} className="muted" style={{ textAlign: 'center' }}>
                  {t('usage.noRecords')}
                </td>
              </tr>
            ) : (
              usage.map((d) => (
                <tr key={d.day}>
                  <td className="mono">{d.day}</td>
                  <td>{d.requests}</td>
                  <td>{d.prompt_tokens.toLocaleString()}</td>
                  <td>{d.completion_tokens.toLocaleString()}</td>
                  <td style={{ fontWeight: 550 }}>
                    {(d.prompt_tokens + d.completion_tokens).toLocaleString()}
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </>
  );
}
