import { useState } from 'react';
import { useAppStore } from '../store/app';
import { useSystemStore } from '../store/system';
import { useT } from '../i18n';
import { inTauri, native } from '../api/tauri';
import { SetupNotice } from '../components/SetupNotice';
import type { GatewayStatus, ModelItem } from '../types';

interface ModelsProps {
  models: ModelItem[];
  status: GatewayStatus | null;
  onRefresh: () => void;
}

export function ModelsPage({ models, status, onRefresh }: ModelsProps) {
  const t = useT();
  const { config } = useAppStore();
  const {
    settings,
    engine,
    localModels,
    ollamaModels,
    backendRunning,
    refreshModels,
    switchModel,
    modelSwitching,
    message,
    error,
  } = useSystemStore();
  const [busy, setBusy] = useState(false);

  const upstreamOk = status?.upstream.reachable ?? backendRunning;
  /** 网关实际返回的模型 ID；没启动时退回配置里的别名 */
  const modelIds = models.map((m) => m.id);
  const shownIds = modelIds.length > 0 ? modelIds : engine?.modelAlias ? [engine.modelAlias] : [];

  const refreshAll = async () => {
    setBusy(true);
    try {
      await refreshModels();
      onRefresh();
    } finally {
      setBusy(false);
    }
  };

  /** 把某个 GGUF 设为当前加载的模型：保存配置 + 重启后端 + 等模型加载完 */
  const useModel = async (filePath: string) => {
    await switchModel(filePath);
    onRefresh();
  };

  /**
   * GGUF 文件名是否已导入 Ollama。
   * 文件名通常带量化后缀（Qwen3-14B-Q4_K_M），Ollama 里是 qwen3-14b，所以做包含匹配。
   */
  const imported = (localName: string) => {
    const local = localName.toLowerCase();
    return ollamaModels.some((m) => {
      const base = m.name.split(':')[0].toLowerCase();
      return local === base || local.includes(base) || base.includes(local);
    });
  };

  return (
    <>
      <div className="page-head">
        <h1>{t('models.title')}</h1>
        <p>{t('models.subtitle')}</p>
      </div>

      {error && <div className="error">{error}</div>}
      {message && <div className="notice ok">{message}</div>}

      {/* 对外模型 ID：第三方调用时的唯一入口 */}
      <div className="card">
        <div className="card-title">
          {t('models.publicId')} <span className="sub">{t('models.publicIdSub')}</span>
          {modelSwitching && (
            <span className="pill neutral" style={{ marginLeft: 12 }}>
              <span className="spin">◌</span> {t('models.switching')}
            </span>
          )}
        </div>
        <div style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
          <span className="key-box" style={{ flex: 1 }}>
            {shownIds.length > 0 ? shownIds.join(', ') : t('models.backendDown')}
          </span>
          <button
            className="btn btn-primary btn-sm"
            disabled={shownIds.length === 0}
            onClick={() => navigator.clipboard.writeText(shownIds[0])}
          >
            {t('common.copy')}
          </button>
        </div>

        {/* 配置值与后端实际值不一致时，给出「应用」入口 */}
        {engine?.modelAlias && !shownIds.includes(engine.modelAlias) && (
          <div className="notice" style={{ marginTop: 12 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
              <span>{t('models.mismatch')}</span>
              <span className="pill neutral">
                {t('models.configured')}: <span className="mono">{engine.modelAlias}</span>
              </span>
              <span className="pill neutral">
                {t('models.serving')}: <span className="mono">{shownIds.join(', ') || '—'}</span>
              </span>
              <button
                className="btn btn-primary btn-sm"
                disabled={modelSwitching || !settings?.modelFile}
                onClick={() => void useModel(settings!.modelFile)}
              >
                {t('models.apply')}
              </button>
            </div>
          </div>
        )}

        <div className="muted" style={{ marginTop: 8 }}>
          {t('models.actualReturnPre')}
          <span className="mono">/v1/models</span>
          {t('models.actualReturnPost')}
          {t('models.loadedFile')}
          <span className="mono">{settings?.modelFile || t('models.notChosen')}</span>
        </div>
      </div>

      <div className="card">
        <div className="card-title">
          {t('models.inferenceBackend')}
          <span className="sub">
            <span className={`status-dot ${upstreamOk ? 'on' : 'off'}`} />
            {upstreamOk ? t('models.reachable') : t('models.unreachable')}
          </span>
          <button className="btn btn-ghost btn-sm" style={{ marginLeft: 14 }} onClick={refreshAll}>
            {busy ? <span className="spin">◌</span> : null} {t('common.refresh')}
          </button>
        </div>

        {!config.adminToken ? (
          <SetupNotice need="admin" />
        ) : (
          <div className="muted">
            {t('models.backendAddr')}
            <span className="mono">{status?.upstream.url ?? `http://127.0.0.1:${settings?.backendPort ?? 11434}`}</span>
            {status?.upstream.error ? ` · ${status.upstream.error}` : ''}
          </div>
        )}
      </div>

      <div className="card">
        <div className="card-title">
          {t('models.localFiles')} <span className="sub">{t('models.fileCount', { count: localModels.length })}</span>
          {inTauri && settings && (
            <button
              className="btn btn-ghost btn-sm"
              style={{ marginLeft: 14 }}
              onClick={() => native.openPath(settings.modelsDir).catch(() => undefined)}
            >
              {t('models.openDir')}
            </button>
          )}
        </div>
        <div className="muted mono" style={{ marginBottom: 12 }}>
          {settings?.modelsDir ?? '—'}
        </div>

        {!inTauri ? (
          <div className="muted">{t('models.browserNoDisk')}</div>
        ) : localModels.length === 0 ? (
          <div className="empty">
            <div className="icon">◫</div>
            <div>{t('models.noGguf')}</div>
            <div style={{ fontSize: 12, marginTop: 6 }}>{t('models.changeDirHint')}</div>
          </div>
        ) : (
          <table>
            <thead>
              <tr>
                <th>{t('models.colModel')}</th>
                <th>{t('models.colFile')}</th>
                <th>{t('models.colSize')}</th>
                <th>{t('models.colStatus')}</th>
                <th>{t('models.colAction')}</th>
              </tr>
            </thead>
            <tbody>
              {localModels.map((m) => {
                const ok = imported(m.name);
                const active = settings?.modelFile === m.path;
                return (
                  <tr key={m.path}>
                    <td style={{ fontWeight: 550 }}>{m.name}</td>
                    <td className="mono muted">{m.fileName}</td>
                    <td>{m.sizeGb.toFixed(2)} GB</td>
                    <td>
                      <span className={`pill ${active ? 'on' : ok ? 'neutral' : 'neutral'}`}>
                        {active ? t('models.active') : ok ? t('models.imported') : t('models.localOnly')}
                      </span>
                    </td>
                    <td>
                      <button
                        className="btn btn-ghost btn-sm"
                        disabled={active || modelSwitching}
                        onClick={() => void useModel(m.path)}
                        title={active ? undefined : t('models.loadAndRestart')}
                      >
                        {active ? t('models.selected') : t('models.loadModel')}
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>

      <div className="card">
        <div className="card-title">
          {t('models.ollamaImportedTitle')} <span className="sub">{t('models.modelCount', { count: ollamaModels.length })}</span>
        </div>
        {ollamaModels.length === 0 ? (
          <div className="muted">{t('models.ollamaEmpty')}</div>
        ) : (
          <table>
            <thead>
              <tr>
                <th>{t('models.colModelName')}</th>
                <th>{t('models.colVolume')}</th>
              </tr>
            </thead>
            <tbody>
              {ollamaModels.map((m) => (
                <tr key={m.name}>
                  <td className="mono" style={{ fontWeight: 550 }}>{m.name}</td>
                  <td>{m.sizeGb.toFixed(2)} GB</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      <div className="card">
        <div className="card-title">
          {t('models.gatewayModels')} <span className="sub">{t('models.visibleCount', { count: models.length })}</span>
        </div>
        {!config.apiKey ? (
          <SetupNotice need="key" />
        ) : models.length === 0 ? (
          <div className="empty">
            <div className="icon">◫</div>
            <div>{t('models.noModels')}</div>
            <div style={{ fontSize: 12, marginTop: 6 }}>{t('models.noModelsHint')}</div>
          </div>
        ) : (
          <table>
            <thead>
              <tr>
                <th>{t('models.colModelId')}</th>
                <th>{t('models.colOwner')}</th>
                <th>{t('models.colStatus')}</th>
              </tr>
            </thead>
            <tbody>
              {models.map((m) => (
                <tr key={m.id}>
                  <td className="mono" style={{ fontWeight: 550 }}>{m.id}</td>
                  <td className="muted">{m.owned_by ?? '—'}</td>
                  <td>
                    <span className="pill on">{t('models.available')}</span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      <div className="card">
        <div className="card-title">{t('models.howTitle')}</div>
        <div className="muted" style={{ lineHeight: 1.9 }}>
          {t('models.howPre')}
          <span className="mono">.gguf</span>
          {t('models.howMid')}
          <span className="mono">{t('models.ollamaCreateCmd')}</span>
          {t('models.howPost')}
          <br />
          {t('models.envNotePre')}
          <span className="mono">OLLAMA_MODELS</span>
          {t('models.envNotePost')}
        </div>
      </div>
    </>
  );
}
