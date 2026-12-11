import { useCallback, useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { useAppStore } from './store/app';
import { useSystemStore } from './store/system';
import { useUiStore } from './store/ui';
import { useAgentUiStore } from './store/agentUi';
import { useT } from './i18n';
import { icons } from './components/icons';
import logo from './assets/logo.png';
import { OverviewPage } from './pages/Overview';
import { ChatPage } from './pages/Chat';
import { AgentPage } from './pages/Agent';
import { HubPage } from './pages/Hub';
import { ModelsPage } from './pages/Models';
import { EnginePage } from './pages/Engine';
import { KeysPage } from './pages/Keys';
import { UsagePage } from './pages/Usage';
import { SettingsPage } from './pages/Settings';
import type { ApiKey, GatewayStatus, ModelItem } from './types';

type Tab = 'overview' | 'chat' | 'agent' | 'hub' | 'models' | 'engine' | 'keys' | 'usage' | 'settings';

const TAB_IDS: Tab[] = [
  'overview',
  'chat',
  'agent',
  'hub',
  'models',
  'engine',
  'keys',
  'usage',
  'settings',
];

/** 允许用 #keys 之类的 hash 直接跳转，便于浏览器预览与调试 */
function initialTab(): Tab {
  const h = window.location.hash.replace('#', '');
  return (TAB_IDS as string[]).includes(h) ? (h as Tab) : 'overview';
}

const NAV: Array<{ id: Tab; labelKey: string; icon: ReactNode }> = [
  { id: 'overview', labelKey: 'nav.overview', icon: icons.overview },
  { id: 'chat', labelKey: 'nav.chat', icon: icons.chat },
  { id: 'agent', labelKey: 'nav.agent', icon: icons.agent },
  { id: 'hub', labelKey: 'nav.hub', icon: icons.hub },
  { id: 'models', labelKey: 'nav.models', icon: icons.models },
  { id: 'engine', labelKey: 'nav.engine', icon: icons.engine },
  { id: 'keys', labelKey: 'nav.keys', icon: icons.keys },
  { id: 'usage', labelKey: 'nav.usage', icon: icons.usage },
  { id: 'settings', labelKey: 'nav.settings', icon: icons.settings },
];

export default function App() {
  const [tab, setTab] = useState<Tab>(initialTab);
  const [collapsed, setCollapsed] = useState<boolean>(() => {
    try {
      // ?collapsed=1 便于预览折叠态
      if (new URL(window.location.href).searchParams.get('collapsed') === '1') return true;
      return localStorage.getItem('sidebar-collapsed') === '1';
    } catch {
      return false;
    }
  });
  const { config, client } = useAppStore();
  const { init: initSystem, refreshPorts, gatewayRunning, update } = useSystemStore();
  const requestNewTask = useAgentUiStore((s) => s.requestNewTask);
  const { resolved, toggleTheme } = useUiStore();
  const t = useT();

  const [online, setOnline] = useState<boolean | null>(null);
  const [status, setStatus] = useState<GatewayStatus | null>(null);
  /** 当前 API Key 实际可用的模型（/v1/models，按白名单裁剪） */
  const [models, setModels] = useState<ModelItem[]>([]);
  /** 管理端全量模型（/admin/models），供「我的模型 / 密钥」使用 */
  const [allModels, setAllModels] = useState<ModelItem[]>([]);
  const [keys, setKeys] = useState<ApiKey[] | null>(null);

  /** 管理页面用全量清单；拿不到时退回当前 Key 可见的清单 */
  const managedModels = allModels.length > 0 ? allModels : models;

  const refresh = useCallback(async () => {
    try {
      await client.health();
      setOnline(true);
    } catch {
      setOnline(false);
    }

    // 没有凭据就别发请求：只会拿回 401，反而把用户搞糊涂
    if (config.apiKey) {
      // 管理端清单用于「我的模型 / 密钥」等管理页面，不受密钥白名单裁剪；
      // 同时保留一份「当前 Key 实际可用」的清单，供对话页标注。
      try {
        setAllModels((await client.adminModels()).data);
      } catch {
        // 网关没升级到 /admin/models 时退回用户侧接口
        try {
          setAllModels((await client.listModels()).data);
        } catch {
          setAllModels([]);
        }
      }
      try {
        setModels((await client.listModels()).data);
      } catch {
        setModels([]);
      }
    } else if (config.adminToken) {
      try {
        setAllModels((await client.adminModels()).data);
      } catch {
        setAllModels([]);
      }
      setModels([]);
    } else {
      setAllModels([]);
      setModels([]);
    }

    if (config.adminToken) {
      try {
        setStatus(await client.status());
      } catch {
        setStatus(null);
      }
      try {
        setKeys(await client.listKeys());
      } catch {
        setKeys(null);
      }
    } else {
      setStatus(null);
      setKeys(null);
    }
  }, [client, config.adminToken, config.apiKey]);

  // 桌面端启动时读取本地配置、令牌、模型清单
  useEffect(() => {
    initSystem();
  }, [initSystem]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  // 切换模型 / 重启后端后重新拉取网关模型列表（对话、密钥白名单都依赖它）
  const modelsEpoch = useSystemStore((s) => s.modelsEpoch);
  useEffect(() => {
    if (modelsEpoch > 0) void refresh();
  }, [modelsEpoch, refresh]);

  // 定时刷新侧边栏状态与大屏指标
  useEffect(() => {
    const timer = setInterval(() => {
      refresh();
      refreshPorts();
    }, 20_000);
    return () => clearInterval(timer);
  }, [refresh, refreshPorts]);

  useEffect(() => {
    const onHash = () => setTab(initialTab());
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  const go = (next: Tab) => {
    setTab(next);
    window.location.hash = next;
  };

  const toggleCollapsed = () => {
    setCollapsed((prev) => {
      localStorage.setItem('sidebar-collapsed', prev ? '0' : '1');
      return !prev;
    });
  };

  const keyCount = keys?.length ?? null;

  return (
    <div className={`app ${collapsed ? 'collapsed' : ''}`}>
      <aside className="sidebar">
        <div className="brand" title={t('app.name')}>
          <img className="brand-logo" src={logo} alt={t('app.name')} />
          <div className="brand-text">
            <strong>{t('app.name')}</strong>
            <span>{t('app.tagline')}</span>
          </div>
          <button
            className="brand-toggle"
            onClick={toggleCollapsed}
            title={collapsed ? t('app.expand') : t('app.collapse')}
            aria-label={collapsed ? t('app.expand') : t('app.collapse')}
          >
            {collapsed ? '»' : '«'}
          </button>
        </div>

        {NAV.map((n) => (
          <div key={n.id} className="nav-group">
            <button
              className={`nav-item ${tab === n.id ? 'active' : ''}`}
              onClick={() => go(n.id)}
              title={collapsed ? t(n.labelKey) : undefined}
            >
              {n.icon}
              <span>{t(n.labelKey)}</span>
              {n.id === 'models' && managedModels.length > 0 && (
                <span className="badge">{managedModels.length}</span>
              )}
              {n.id === 'keys' && keyCount !== null && keyCount > 0 && (
                <span className="badge">{keyCount}</span>
              )}
            </button>

            {/* 二级菜单：智能体下的常用动作 */}
            {n.id === 'agent' && (
              <div className={`nav-sub ${tab === 'agent' ? 'open' : ''}`}>
                <button
                  className="nav-sub-item"
                  onClick={() => {
                    requestNewTask();
                    go('agent');
                  }}
                  title={collapsed ? t('agent.newTask') : undefined}
                >
                  <span className="nav-sub-dot">＋</span>
                  <span>{t('agent.newTask')}</span>
                </button>
              </div>
            )}
          </div>
        ))}

        {update?.hasUpdate && (
          <button
            className="collapse-btn"
            onClick={() => go('settings')}
            title={t('update.available')}
            style={{ color: 'var(--accent)' }}
          >
            <span style={{ fontSize: 12 }}>⬆</span>
            <span className="collapse-label">
              {t('update.badge', { version: update.latest })}
            </span>
          </button>
        )}

        <button className="collapse-btn" onClick={toggleTheme} title={t('app.themeToggle')}>
          <span style={{ fontSize: 13 }}>{resolved === 'dark' ? '☀' : '☾'}</span>
          <span className="collapse-label">
            {t('appearance.theme')} · {resolved === 'dark' ? t('appearance.dark') : t('appearance.light')}
          </span>
        </button>

        <div className="sidebar-foot">
          <div style={{ fontSize: 12, color: 'var(--text-2)' }} title={config.gatewayUrl}>
            <span
              className={`status-dot ${online === null && !gatewayRunning ? 'idle' : online || gatewayRunning ? 'on' : 'off'}`}
            />
            <span className="status-text">
              {online || gatewayRunning
                ? t('app.gatewayOn')
                : online === null
                  ? t('app.checking')
                  : t('app.gatewayOff')}
            </span>
          </div>
          <div className="line">{config.gatewayUrl}</div>
        </div>
      </aside>

      <main className="main">
        <div className={tab === 'chat' ? 'chat-layout' : tab === 'agent' ? 'agent-layout' : 'main-inner'}>
          {tab === 'overview' && (
            <OverviewPage
              online={online}
              status={status}
              keys={keys}
              onRefresh={refresh}
              onGo={go}
            />
          )}
          {tab === 'chat' && <ChatPage models={models} />}
          {tab === 'agent' && <AgentPage models={models} />}
          {tab === 'hub' && <HubPage />}
          {tab === 'models' && (
            <ModelsPage models={managedModels} status={status} onRefresh={refresh} />
          )}
          {tab === 'engine' && <EnginePage />}
          {tab === 'keys' && <KeysPage models={managedModels} onChanged={refresh} />}
          {tab === 'usage' && <UsagePage />}
          {tab === 'settings' && <SettingsPage />}
        </div>
      </main>
    </div>
  );
}
