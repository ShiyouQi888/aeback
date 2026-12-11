import { useEffect, useState } from 'react';
import { open } from '@tauri-apps/plugin-dialog';
import { useSystemStore } from '../store/system';
import { useT } from '../i18n';
import { inTauri, native } from '../api/tauri';
import type { EngineVariant, Settings } from '../api/tauri';

const VARIANTS: Array<{ id: EngineVariant; labelKey: string; hintKey: string }> = [
  { id: 'auto', labelKey: 'engine.variant.auto.label', hintKey: 'engine.variant.auto.hint' },
  { id: 'cuda13', labelKey: 'engine.variant.cuda13.label', hintKey: 'engine.variant.cuda13.hint' },
  { id: 'cuda12', labelKey: 'engine.variant.cuda12.label', hintKey: 'engine.variant.cuda12.hint' },
  { id: 'vulkan', labelKey: 'engine.variant.vulkan.label', hintKey: 'engine.variant.vulkan.hint' },
  { id: 'cpu', labelKey: 'engine.variant.cpu.label', hintKey: 'engine.variant.cpu.hint' },
];

export function EnginePage() {
  const t = useT();
  const {
    settings,
    engine,
    gpu,
    localModels,
    backendRunning,
    busy,
    message,
    error,
    saveSettings,
    installEngine,
    refreshEngine,
    toggleService,
    refreshPorts,
  } = useSystemStore();

  const [paths, setPaths] = useState<Settings | null>(settings);
  const [variant, setVariant] = useState<EngineVariant>('auto');

  useEffect(() => {
    if (settings) setPaths(settings);
  }, [settings]);

  const save = async () => {
    if (paths) await saveSettings(paths);
  };

  const pickDir = async () => {
    if (!inTauri || !paths) return;
    const picked = await open({ directory: true, defaultPath: paths.engineDir });
    if (typeof picked === 'string') setPaths({ ...paths, engineDir: picked });
  };

  const installed = engine?.installed ?? false;
  const isLlama = (paths?.engine ?? 'llama') === 'llama';

  return (
    <>
      <div className="page-head">
        <h1>{t('engine.title')}</h1>
        <p>{t('engine.subtitle')}</p>
      </div>

      {error && <div className="error">{error}</div>}
      {message && <div className="notice ok">{message}</div>}

      {/* 检测 */}
      <div className="card">
        <div className="card-title">
          {t('engine.detect')}
          <span className="sub">
            <span className={`status-dot ${installed ? 'on' : 'off'}`} />
            {installed ? t('engine.installed') : t('engine.notInstalled')}
          </span>
          <button
            className="btn btn-ghost btn-sm"
            style={{ marginLeft: 14 }}
            onClick={() => {
              refreshEngine();
              refreshPorts();
            }}
          >
            {t('engine.redetect')}
          </button>
        </div>

        <div className="grid-4">
          <div className="metric">
            <div className="label">{t('engine.inferenceBackend')}</div>
            <div
              className="value"
              style={{ fontSize: 18, color: backendRunning ? 'var(--success)' : 'var(--danger)' }}
            >
              {backendRunning ? t('engine.running') : t('engine.stopped')}
            </div>
            <div className="hint">{isLlama ? t('engine.builtinLlama') : t('engine.externalOllama')}</div>
          </div>
          <div className="metric">
            <div className="label">{t('engine.version')}</div>
            <div className="value" style={{ fontSize: 15, wordBreak: 'break-all' }}>
              {engine?.version || (installed ? t('engine.installed') : '—')}
            </div>
            <div className="hint">
              {engine?.sizeGb
                ? t('engine.sizeUsed', { size: engine.sizeGb })
                : t('engine.noDiskUsage')}
            </div>
          </div>
          <div className="metric">
            <div className="label">{t('engine.gpuBackend')}</div>
            <div
              className="value"
              style={{ fontSize: 18, color: engine?.cudaBackend ? 'var(--success)' : 'var(--warn)' }}
            >
              {engine?.cudaBackend ? 'CUDA' : installed ? 'CPU/Vulkan' : '—'}
            </div>
            <div className="hint">{gpu?.name ?? t('engine.gpuMissing')}</div>
          </div>
          <div className="metric">
            <div className="label">{t('engine.vram')}</div>
            <div className="value">
              {gpu ? (gpu.memoryUsedMb / 1024).toFixed(1) : '—'}
              <small>/ {gpu ? (gpu.memoryTotalMb / 1024).toFixed(0) : '—'} GB</small>
            </div>
            <div className="hint">
              {gpu ? t('engine.utilization', { pct: gpu.utilization }) : t('engine.desktopReadOnly')}
            </div>
          </div>
        </div>

        <div className="muted mono" style={{ marginTop: 12 }}>
          {engine?.exePath || '—'}
        </div>
      </div>

      {/* 安装 / 启用 */}
      <div className="card">
        <div className="card-title">
          {t('engine.installEnable')} <span className="sub">{t('engine.installEnableSub')}</span>
        </div>

        {!inTauri || !paths ? (
          <div className="muted">{t('common.browserMode')}</div>
        ) : (
          <>
            <div className="field-row">
              <div className="field">
                <label>{t('engine.whichEngine')}</label>
                <select
                  value={paths.engine}
                  onChange={(e) =>
                    setPaths({ ...paths, engine: e.target.value as Settings['engine'] })
                  }
                >
                  <option value="llama">{t('engine.optionLlama')}</option>
                  <option value="ollama">{t('engine.optionOllama')}</option>
                </select>
                <div className="muted" style={{ marginTop: 6 }}>
                  {t('engine.switchHint')}
                </div>
              </div>

              <div className="field">
                <label>{t('engine.downloadVariant')}</label>
                <select value={variant} onChange={(e) => setVariant(e.target.value as EngineVariant)}>
                  {VARIANTS.map((v) => (
                    <option key={v.id} value={v.id}>
                      {t(v.labelKey)} —— {t(v.hintKey)}
                    </option>
                  ))}
                </select>
                <div className="muted" style={{ marginTop: 6 }}>
                  {installed ? t('engine.reinstallOverwrite') : t('engine.firstInstallSize')}
                </div>
              </div>
            </div>

            <div className="field">
              <label>{t('engine.engineDir')}</label>
              <div style={{ display: 'flex', gap: 8 }}>
                <input
                  value={paths.engineDir}
                  onChange={(e) => setPaths({ ...paths, engineDir: e.target.value })}
                />
                <button className="btn btn-ghost btn-sm" onClick={pickDir}>
                  {t('common.browse')}
                </button>
                <button
                  className="btn btn-ghost btn-sm"
                  onClick={() => native.openPath(paths.engineDir).catch(() => undefined)}
                >
                  {t('common.open')}
                </button>
              </div>
            </div>

            <div className="btn-row">
              <button
                className="btn btn-primary"
                disabled={busy === 'engine'}
                onClick={() => installEngine(variant)}
              >
                {busy === 'engine' ? (
                  <>
                    <span className="spin">◌</span> {t('engine.installing')}
                  </>
                ) : installed ? (
                  t('engine.reinstall')
                ) : (
                  t('engine.downloadInstall')
                )}
              </button>
              <button className="btn btn-ghost" onClick={save}>
                {t('engine.saveApply')}
              </button>
              <button
                className={`btn ${backendRunning ? 'btn-danger' : 'btn-primary'}`}
                disabled={busy !== ''}
                onClick={() => toggleService('backend')}
              >
                {busy === 'backend' ? (
                  <>
                    <span className="spin">◌</span> {t('common.processing')}
                  </>
                ) : backendRunning ? (
                  t('engine.stopBackend')
                ) : (
                  t('engine.startBackend')
                )}
              </button>
            </div>
          </>
        )}
      </div>

      {/* 模型与参数 */}
      {inTauri && paths && (
        <div className="card">
          <div className="card-title">
            {t('engine.modelParams')} <span className="sub">{t('engine.modelParamsSub')}</span>
          </div>

          <div className="field">
            <label>{t('engine.modelFileLabel')}</label>
            <div style={{ display: 'flex', gap: 8 }}>
              <select
                value={paths.modelFile}
                onChange={(e) => {
                  const file = e.target.value;
                  const base = file.split(/[\\/]/).pop() ?? '';
                  const alias = base
                    .replace(/\.gguf$/i, '')
                    .toLowerCase()
                    .replace(/([-_](?:i?q\d+[a-z0-9_]*|f16|bf16|f32|fp16))+$/i, '');
                  setPaths({ ...paths, modelFile: file, modelAlias: alias });
                }}
              >
                <option value="">{t('engine.notChosen')}</option>
                {localModels.map((m) => (
                  <option key={m.path} value={m.path}>
                    {t('engine.modelOption', { name: m.fileName, size: m.sizeGb.toFixed(2) })}
                  </option>
                ))}
                {paths.modelFile && !localModels.some((m) => m.path === paths.modelFile) && (
                  <option value={paths.modelFile}>{paths.modelFile}</option>
                )}
              </select>
            </div>
          </div>

          <div className="field">
            <label>{t('engine.aliasLabel')}</label>
            <div style={{ display: 'flex', gap: 8 }}>
              <input
                value={paths.modelAlias}
                onChange={(e) => setPaths({ ...paths, modelAlias: e.target.value })}
                placeholder="qwen3-14b"
              />
              <button
                className="btn btn-ghost btn-sm"
                onClick={() => navigator.clipboard.writeText(paths.modelAlias)}
              >
                {t('common.copy')}
              </button>
            </div>
          </div>

          <div className="field-row">
            <div className="field">
              <label>{t('engine.ctxLabel')}</label>
              <input
                type="number"
                step={1024}
                value={paths.ctxSize}
                onChange={(e) => setPaths({ ...paths, ctxSize: Number(e.target.value) })}
              />
            </div>
            <div className="field">
              <label>{t('engine.parallelLabel')}</label>
              <select
                value={paths.parallel ?? 4}
                onChange={(e) => setPaths({ ...paths, parallel: Number(e.target.value) })}
              >
                {[1, 2, 4, 8].map((n) => (
                  <option key={n} value={n}>
                    {n}
                  </option>
                ))}
              </select>
              <div className="muted" style={{ fontSize: 11, marginTop: 4 }}>
                {t('engine.parallelHint', {
                  ctx: Math.max(1, Math.round((paths.ctxSize || 0) / (paths.parallel || 1))),
                })}
              </div>
            </div>
            <div className="field">
              <label>{t('engine.gpuLayersLabel')}</label>
              <input
                type="number"
                value={paths.gpuLayers}
                onChange={(e) => setPaths({ ...paths, gpuLayers: Number(e.target.value) })}
              />
            </div>
          </div>

          <div className="field-row">
            <div className="field">
              <label>{t('engine.kvLabel')}</label>
              <select
                value={paths.kvType ?? 'q8_0'}
                onChange={(e) => setPaths({ ...paths, kvType: e.target.value })}
              >
                <option value="f16">{t('engine.kvF16')}</option>
                <option value="q8_0">{t('engine.kvQ8')}</option>
                <option value="q4_0">{t('engine.kvQ4')}</option>
              </select>
              <div className="muted" style={{ fontSize: 11, marginTop: 4 }}>
                {t('engine.kvHint')}
              </div>
            </div>
            <div className="field">
              <label>{t('engine.flashAttnLabel')}</label>
              <label style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 6 }}>
                <input
                  type="checkbox"
                  checked={paths.flashAttn ?? true}
                  onChange={(e) => setPaths({ ...paths, flashAttn: e.target.checked })}
                  style={{ width: 'auto', minWidth: 0 }}
                />
                <span className="muted" style={{ fontSize: 12 }}>
                  {t('engine.flashAttnHint')}
                </span>
              </label>
            </div>
          </div>

          {(paths.ctxSize ?? 0) >= 49152 && (paths.kvType ?? 'q8_0') === 'f16' && (
            <div className="notice" style={{ marginTop: 12 }}>
              {t('engine.ctxWarn')}
            </div>
          )}

          <div className="btn-row">
            <button className="btn btn-primary" onClick={save}>
              {t('engine.saveParams')}
            </button>
            <span className="muted">
              {t('engine.currentLoaded', {
                name: paths.modelFile
                  ? paths.modelFile.split(/[\\/]/).pop() ?? t('engine.noneSelected')
                  : t('engine.noneSelected'),
              })}
            </span>
          </div>
        </div>
      )}

      <div className="notice">{t('engine.notice')}</div>
    </>
  );
}
