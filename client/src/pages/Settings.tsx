import { useEffect, useState } from 'react';
import { open } from '@tauri-apps/plugin-dialog';
import { useAppStore } from '../store/app';
import { useSystemStore } from '../store/system';
import { useUiStore, type ThemeMode } from '../store/ui';
import { useT } from '../i18n';
import { inTauri, native } from '../api/tauri';
import { MarkdownView } from '../components/Markdown';
import { openExternal } from '../lib/openExternal';
import type { Settings } from '../api/tauri';

const THEMES: Array<{ id: ThemeMode; key: string }> = [
  { id: 'light', key: 'appearance.light' },
  { id: 'dark', key: 'appearance.dark' },
  { id: 'system', key: 'appearance.system' },
];

export function SettingsPage() {
  const { config, setConfig } = useAppStore();
  const { settings, engine, localModels, message, error, saveSettings, autoFillToken, refreshModels } =
    useSystemStore();
  const { update, checkingUpdate, updateError, checkUpdate } = useSystemStore();
  const [busyUpdate, setBusyUpdate] = useState(false);
  const [updateMessage, setUpdateMessage] = useState('');

  /** 应用内下载更新包 → 直接启动安装程序（不依赖浏览器） */
  const downloadAndRunUpdate = async () => {
    if (!update?.downloadUrl) {
      setUpdateMessage(t('update.noAsset'));
      return;
    }
    setBusyUpdate(true);
    setUpdateMessage('');
    try {
      const fileName = update.downloadUrl.split('/').pop() ?? `Aeback_${update.latest}_setup.exe`;
      const saved = await native.downloadUpdate(update.downloadUrl, fileName);
      setUpdateMessage(t('update.savedTo', { path: saved }));
      await native.launchInstaller(saved);
    } catch (e) {
      setUpdateMessage(t('update.downloadFailed', { detail: String(e) }));
    } finally {
      setBusyUpdate(false);
    }
  };
  const { theme, lang, setTheme, setLang } = useUiStore();
  const t = useT();

  const [form, setForm] = useState(config);
  const [paths, setPaths] = useState<Settings | null>(settings);
  const [saved, setSaved] = useState(false);
  const [tokenBusy, setTokenBusy] = useState(false);

  useEffect(() => {
    if (settings) setPaths(settings);
  }, [settings]);

  const saveCredentials = () => {
    setConfig(form);
    setSaved(true);
    setTimeout(() => setSaved(false), 2000);
  };

  const pickDir = async (key: keyof Settings) => {
    if (!inTauri || !paths) return;
    const picked = await open({ directory: true, defaultPath: String(paths[key] ?? '') });
    if (typeof picked === 'string') setPaths({ ...paths, [key]: picked });
  };

  const pickFile = async () => {
    if (!inTauri || !paths) return;
    const picked = await open({
      defaultPath: paths.ollamaPath,
      filters: [{ name: 'exe', extensions: ['exe'] }],
    });
    if (typeof picked === 'string') setPaths({ ...paths, ollamaPath: picked });
  };

  const savePaths = async () => {
    if (!paths) return;
    await saveSettings(paths);
    await refreshModels();
  };

  const modelId = engine?.modelAlias || t('common.notSet');

  return (
    <>
      <div className="page-head">
        <h1>{t('settings.title')}</h1>
        <p>{t('settings.desc')}</p>
      </div>

      {error && <div className="error">{error}</div>}
      {message && <div className="notice ok">{message}</div>}

      {/* 外观 */}
      <div className="card">
        <div className="card-title">
          {t('appearance.title')} <span className="sub">{t('appearance.desc')}</span>
        </div>

        <div className="field-row">
          <div className="field">
            <label>{t('appearance.theme')}</label>
            <div style={{ display: 'flex', gap: 8 }}>
              {THEMES.map((item) => (
                <button
                  key={item.id}
                  className={`btn btn-sm ${theme === item.id ? 'btn-primary' : 'btn-ghost'}`}
                  onClick={() => setTheme(item.id)}
                >
                  {t(item.key)}
                </button>
              ))}
            </div>
          </div>

          <div className="field">
            <label>{t('appearance.language')}</label>
            <select
              value={lang}
              onChange={(e) => setLang(e.target.value === 'en' ? 'en' : 'zh')}
            >
              <option value="zh">{t('appearance.langZh')}</option>
              <option value="en">{t('appearance.langEn')}</option>
            </select>
          </div>
        </div>
      </div>

      {/* 凭据 */}
      <div className="card">
        <div className="card-title">
          {t('settings.creds')}
          <span className="sub">{t('settings.credsSub')}</span>
          {inTauri && (
            <button
              className="btn btn-primary btn-sm"
              style={{ marginLeft: 14 }}
              disabled={tokenBusy}
              onClick={async () => {
                setTokenBusy(true);
                await autoFillToken();
                setForm(useAppStore.getState().config);
                setTokenBusy(false);
              }}
            >
              {tokenBusy ? t('settings.reading') : t('settings.autoToken')}
            </button>
          )}
        </div>

        <div className="field">
          <label>{t('settings.gatewayUrl')}</label>
          <input
            value={form.gatewayUrl}
            onChange={(e) => setForm({ ...form, gatewayUrl: e.target.value })}
            placeholder="http://127.0.0.1:8088"
          />
        </div>

        <div className="field">
          <label>{t('settings.adminToken')}</label>
          <input
            type="password"
            value={form.adminToken}
            onChange={(e) => setForm({ ...form, adminToken: e.target.value })}
            placeholder="adm-..."
          />
        </div>

        <div className="field">
          <label>{t('settings.apiKey')}</label>
          <input
            type="password"
            value={form.apiKey}
            onChange={(e) => setForm({ ...form, apiKey: e.target.value })}
            placeholder="sk-lan-..."
          />
          <div className="muted" style={{ marginTop: 6 }}>
            {t('settings.apiKeyHint')}
          </div>
        </div>

        <div className="btn-row">
          <button className="btn btn-primary" onClick={saveCredentials}>
            {saved ? `${t('common.saved')} ✓` : t('settings.saveCreds')}
          </button>
          <button className="btn btn-ghost" onClick={() => setForm(config)}>
            {t('settings.revert')}
          </button>
        </div>
      </div>

      {/* 路径与端口 */}
      {inTauri && paths && (
        <div className="card">
          <div className="card-title">
            {t('settings.paths')} <span className="sub">{t('settings.pathsSub')}</span>
          </div>

          <div className="field">
            <label>{t('settings.root')}</label>
            <div style={{ display: 'flex', gap: 8 }}>
              <input value={paths.root} onChange={(e) => setPaths({ ...paths, root: e.target.value })} />
              <button className="btn btn-ghost btn-sm" onClick={() => pickDir('root')}>
                {t('common.browse')}
              </button>
            </div>
          </div>

          <div className="field">
            <label>{t('settings.modelsDir')}</label>
            <div style={{ display: 'flex', gap: 8 }}>
              <input
                value={paths.modelsDir}
                onChange={(e) => setPaths({ ...paths, modelsDir: e.target.value })}
              />
              <button className="btn btn-ghost btn-sm" onClick={() => pickDir('modelsDir')}>
                {t('common.browse')}
              </button>
            </div>
            <div className="muted" style={{ marginTop: 6 }}>
              {t('settings.modelsDirHint', { count: localModels.length })}
            </div>
          </div>

          <div className="field">
            <label>{t('settings.ollamaModelsDir')}</label>
            <div style={{ display: 'flex', gap: 8 }}>
              <input
                value={paths.ollamaModelsDir}
                onChange={(e) => setPaths({ ...paths, ollamaModelsDir: e.target.value })}
              />
              <button className="btn btn-ghost btn-sm" onClick={() => pickDir('ollamaModelsDir')}>
                {t('common.browse')}
              </button>
            </div>
          </div>

          <div className="field">
            <label>{t('settings.ollamaPath')}</label>
            <div style={{ display: 'flex', gap: 8 }}>
              <input
                value={paths.ollamaPath}
                onChange={(e) => setPaths({ ...paths, ollamaPath: e.target.value })}
              />
              <button className="btn btn-ghost btn-sm" onClick={pickFile}>
                {t('common.browse')}
              </button>
            </div>
          </div>

          <div className="field-row">
            <div className="field">
              <label>{t('settings.gatewayPort')}</label>
              <input
                type="number"
                value={paths.gatewayPort}
                onChange={(e) => setPaths({ ...paths, gatewayPort: Number(e.target.value) })}
              />
            </div>
            <div className="field">
              <label>{t('settings.backendPort')}</label>
              <input
                type="number"
                value={paths.backendPort}
                onChange={(e) => setPaths({ ...paths, backendPort: Number(e.target.value) })}
              />
            </div>
          </div>

          <button className="btn btn-primary" onClick={savePaths}>
            {t('settings.savePaths')}
          </button>
        </div>
      )}

      {/* 接入方式 */}
      <div className="card">
        <div className="card-title">
          {t('settings.access')} <span className="sub">{t('settings.accessSub', { model: modelId })}</span>
        </div>
        <div className="muted" style={{ lineHeight: 1.9 }}>
          <div style={{ marginBottom: 10 }}>
            <strong>{t('settings.openaiCompat')}</strong> {t('settings.openaiClients')}：
            <br />
            <span className="mono">base_url = {config.gatewayUrl}/v1</span>
            <br />
            <span className="mono">api_key&nbsp; = sk-lan-…</span>
            <br />
            <span className="mono">model&nbsp;&nbsp;&nbsp; = {modelId}</span>
          </div>
          <div>
            <strong>{t('settings.claudeCode')}</strong>：
            <br />
            <span className="mono">ANTHROPIC_BASE_URL&nbsp;&nbsp; = {config.gatewayUrl}</span>
            <br />
            <span className="mono">ANTHROPIC_AUTH_TOKEN = sk-lan-…</span>
            <br />
            <span className="mono">ANTHROPIC_MODEL&nbsp;&nbsp;&nbsp;&nbsp;&nbsp; = {modelId}</span>
          </div>
        </div>
      </div>

      <div className="card">
        <div className="card-title">
          {t('about.title')} <span className="sub">{t('app.name')}</span>
          <button
            className="btn btn-ghost btn-sm"
            style={{ marginLeft: 14 }}
            disabled={checkingUpdate || !inTauri}
            onClick={() => void checkUpdate()}
          >
            {checkingUpdate ? t('update.checking') : t('update.check')}
          </button>
        </div>

        <div style={{ display: 'flex', gap: 32, flexWrap: 'wrap' }}>
          <div>
            <div className="muted" style={{ fontSize: 11 }}>
              {t('about.version')}
            </div>
            <div className="mono" style={{ fontSize: 15, fontWeight: 600 }}>
              v{__APP_VERSION__}
            </div>
          </div>
          <div>
            <div className="muted" style={{ fontSize: 11 }}>
              {t('about.buildTime')}
            </div>
            <div className="mono">{new Date(__BUILD_TIME__).toLocaleString()}</div>
          </div>
        </div>

        {updateError && <div className="error">{updateError}</div>}

        {update && update.hasUpdate && (
          <div className="notice" style={{ marginTop: 14 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <strong>{t('update.available')}</strong>
              <span className="pill on">v{update.latest}</span>
              {update.publishedAt && (
                <span className="muted">
                  {t('update.published', {
                    date: new Date(update.publishedAt).toLocaleDateString(),
                  })}
                </span>
              )}
            </div>

            {update.notes && (
              <div style={{ marginTop: 10 }}>
                <div className="muted" style={{ fontSize: 11, marginBottom: 4 }}>
                  {t('update.notes')}
                </div>
                <div
                  className="card"
                  style={{
                    background: 'var(--surface-2)',
                    padding: '10px 14px',
                    maxHeight: 240,
                    overflowY: 'auto',
                    marginBottom: 0,
                  }}
                >
                  <MarkdownView source={update.notes} />
                </div>
              </div>
            )}

            <div className="btn-row" style={{ marginTop: 12 }}>
              <button
                className="btn btn-primary btn-sm"
                disabled={busyUpdate || !inTauri}
                onClick={() => void downloadAndRunUpdate()}
                title={!inTauri ? t('common.browserMode') : t('update.inAppHint')}
              >
                {busyUpdate ? t('update.downloading') : t('update.inAppDownload')}
              </button>
              <button
                className="btn btn-ghost btn-sm"
                onClick={() =>
                  openExternal(update.downloadUrl || update.htmlUrl)
                }
              >
                {t('update.download')}
              </button>
              <button
                className="btn btn-ghost btn-sm"
                onClick={() => openExternal(update.htmlUrl)}
              >
                {t('update.releasePage')}
              </button>
            </div>
            {updateMessage && (
              <div className="muted" style={{ marginTop: 8 }}>
                {updateMessage}
              </div>
            )}
          </div>
        )}

        {update && !update.hasUpdate && (
          <div className="muted" style={{ marginTop: 12 }}>
            ✓ {t('update.upToDate')}（v{update.latest}）
          </div>
        )}

        <div className="muted" style={{ marginTop: 12 }}>
          {t('about.note')}
        </div>
      </div>

      <div className="notice">{t('settings.securityNotice')}</div>
    </>
  );
}
