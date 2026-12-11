import { useAppStore } from '../store/app';
import { useSystemStore } from '../store/system';
import { useT } from '../i18n';
import { inTauri } from '../api/tauri';
import type { ApiKey, GatewayStatus } from '../types';

interface OverviewProps {
  online: boolean | null;
  status: GatewayStatus | null;
  keys: ApiKey[] | null;
  onRefresh: () => void;
  onGo: (tab: 'chat' | 'models' | 'keys' | 'usage' | 'settings') => void;
}

export function OverviewPage({ online, status, keys, onRefresh, onGo }: OverviewProps) {
  const t = useT();
  const { config } = useAppStore();
  const {
    gpu,
    engine,
    backendRunning,
    gatewayRunning,
    backendManaged,
    gatewayManaged,
    localModels,
    ollamaModels,
    busy,
    message,
    error,
    toggleService,
    refreshPorts,
    refreshModels,
    servingModels,
  } = useSystemStore();

  const upstreamOk = status?.upstream.reachable ?? backendRunning;
  const todayTokens = keys?.reduce((sum, k) => sum + k.today.totalTokens, 0) ?? 0;
  const todayRequests = keys?.reduce((sum, k) => sum + k.today.requests, 0) ?? 0;
  const ready = Boolean(config.adminToken && config.apiKey);

  const memPct =
    gpu && gpu.memoryTotalMb > 0 ? Math.round((gpu.memoryUsedMb / gpu.memoryTotalMb) * 100) : 0;

  const serviceRow = (
    label: string,
    running: boolean,
    managed: boolean,
    which: 'backend' | 'gateway',
    hint: string,
  ) => (
    <div
      key={which}
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 12,
        padding: '12px 0',
        borderTop: '1px solid var(--border-soft)',
      }}
    >
      <span className={`status-dot ${inTauri ? (running ? 'on' : 'off') : 'idle'}`} />
      <div style={{ minWidth: 96, fontWeight: 550 }}>{label}</div>
      <span className={`pill ${inTauri ? (running ? 'on' : 'off') : 'neutral'}`}>
        {!inTauri ? t('common.desktopOnly') : running ? t('overview.running') : t('overview.stopped')}
      </span>
      <span className="muted" style={{ flex: 1 }}>
        {hint}
        {managed && t('overview.managedNote')}
      </span>
      <button
        className={`btn btn-sm ${running ? 'btn-danger' : 'btn-primary'}`}
        disabled={!inTauri || busy !== ''}
        title={!inTauri ? t('overview.browserNoOps') : undefined}
        onClick={() => toggleService(which)}
      >
        {busy === which ? (
          <>
            <span className="spin">◌</span> {t('common.processing')}
          </>
        ) : running ? (
          t('overview.stopService')
        ) : (
          t('overview.startService')
        )}
      </button>
    </div>
  );

  return (
    <>
      <div className="page-head">
        <h1>{t('overview.title')}</h1>
        <p>{t('overview.subtitle')}</p>
      </div>

      <div className="grid-4">
        <div className="metric">
          <div className="label">{t('overview.gatewayStatus')}</div>
          <div
            className="value"
            style={{ fontSize: 20, color: gatewayRunning || online ? 'var(--success)' : 'var(--danger)' }}
          >
            {gatewayRunning || online ? t('overview.running') : t('overview.stopped')}
          </div>
          <div className="hint">
            {t('overview.gatewayHint', { port: config.gatewayUrl.split(':').pop() ?? '—' })}
          </div>
        </div>

        <div className="metric">
          <div className="label">{t('overview.backendStatus')}</div>
          <div
            className="value"
            style={{ fontSize: 20, color: upstreamOk ? 'var(--success)' : 'var(--danger)' }}
          >
            {upstreamOk ? t('overview.reachable') : t('overview.unreachable')}
          </div>
          <div className="hint">{status?.upstream.url.replace(/^https?:\/\//, '') ?? 'Ollama'}</div>
        </div>

        <div className="metric">
          <div className="label">{t('overview.localModels')}</div>
          <div className="value">
            {localModels.length}
            <small>{t('overview.ggufUnit')}</small>
          </div>
          <div className="hint">{t('overview.ollamaImported', { count: ollamaModels.length })}</div>
        </div>

        <div className="metric">
          <div className="label">{t('overview.vram')}</div>
          <div className="value">
            {gpu ? (gpu.memoryUsedMb / 1024).toFixed(1) : '—'}
            <small>/ {gpu ? (gpu.memoryTotalMb / 1024).toFixed(0) : '—'} GB</small>
          </div>
          {gpu ? (
            <div className={`bar ${memPct > 88 ? 'danger' : memPct > 70 ? 'warn' : ''}`}>
              <i style={{ width: `${memPct}%` }} />
            </div>
          ) : (
            <div className="hint">
              {inTauri ? t('overview.gpuMissing') : t('overview.desktopReadOnly')}
            </div>
          )}
        </div>
      </div>

      {!ready && (
        <div className="notice" style={{ marginTop: 18 }}>
          {t('overview.notReady')}
          {!config.adminToken && t('overview.missingAdminToken')}
          {!config.apiKey && t('overview.missingApiKey')}
          <button className="btn btn-ghost btn-sm" style={{ marginLeft: 8 }} onClick={() => onGo('settings')}>
            {t('overview.goSettings')}
          </button>
        </div>
      )}

      <div className="grid-2" style={{ marginTop: 18 }}>
        <div className="card">
          <div className="card-title">
            {t('overview.serviceControl')} <span className="sub">{t('overview.serviceControlSub')}</span>
          </div>
          {!inTauri && (
            <div className="notice">{t('overview.browserPreview')}</div>
          )}
          {error && <div className="error">{error}</div>}
          {message && <div className="notice ok">{message}</div>}

          {serviceRow(t('overview.backendStatus'), backendRunning, backendManaged, 'backend', 'Ollama · 11434')}
          {serviceRow(t('overview.gateway'), gatewayRunning, gatewayManaged, 'gateway', 'Express · 8088')}

          <div className="btn-row" style={{ marginTop: 14 }}>
            <button
              className="btn btn-ghost btn-sm"
              onClick={() => {
                refreshPorts();
                refreshModels();
                onRefresh();
              }}
            >
              {t('overview.refreshStatus')}
            </button>
            <button
              className="btn btn-ghost btn-sm"
              onClick={() => onGo('settings')}
            >
              {t('overview.interfaceSettings')}
            </button>
          </div>
        </div>

        <div className="card">
          <div className="card-title">
            {t('overview.accessInfo')} <span className="sub">{t('overview.accessInfoSub')}</span>
          </div>
          <InfoRow label={t('overview.openaiBaseUrl')} value={`${config.gatewayUrl}/v1`} />
          <InfoRow
            label={t('overview.claudeBaseUrl')}
            value={config.gatewayUrl}
            hint={t('overview.anthropicCompat')}
          />
          <InfoRow
            label={t('overview.modelId')}
            value={servingModels[0] ?? engine?.modelAlias ?? '—'}
            hint={
              servingModels[0]
                ? t('overview.thirdPartyModelHint')
                : t('overview.modelNotServing')
            }
          />
          <InfoRow
            label={t('overview.backendStatus')}
            value={
              engine?.kind === 'llama'
                ? t(
                    engine?.installed
                      ? 'overview.builtinLlamaInstalled'
                      : 'overview.builtinLlamaNotInstalled',
                  )
                : t('overview.externalOllama')
            }
          />
          <InfoRow
            label={t('overview.adminToken')}
            value={config.adminToken ? `${config.adminToken.slice(0, 16)}…` : t('overview.notConfigured')}
            hint={config.adminToken ? t('overview.adminTokenHint') : ''}
          />
          <div style={{ fontSize: 11, color: 'var(--text-3)', marginBottom: 3 }}>
            {t('overview.todayRequests', { count: todayRequests })}
          </div>
          <div style={{ fontSize: 18, fontWeight: 650 }}>{todayTokens.toLocaleString()} tokens</div>
          <div className="btn-row" style={{ marginTop: 12 }}>
            <button className="btn btn-ghost btn-sm" onClick={() => onGo('chat')}>
              {t('overview.goChat')}
            </button>
            <button className="btn btn-ghost btn-sm" onClick={() => onGo('usage')}>
              {t('overview.viewUsage')}
            </button>
          </div>
        </div>
      </div>
    </>
  );
}

function InfoRow({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div style={{ marginBottom: 12 }}>
      <div style={{ fontSize: 11, color: 'var(--text-3)', marginBottom: 3 }}>{label}</div>
      <div className="mono" style={{ color: 'var(--text)' }}>
        {value} {hint && <span className="muted">{hint}</span>}
      </div>
    </div>
  );
}
