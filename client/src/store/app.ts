import { create } from 'zustand';
import { GatewayClient } from '../api/gateway';
import type { AppConfig } from '../types';

interface AppState {
  config: AppConfig;
  client: GatewayClient;
  setConfig: (patch: Partial<AppConfig>) => void;
}

const DEFAULT_CONFIG: AppConfig = {
  gatewayUrl: 'http://127.0.0.1:8088',
  adminToken: '',
  apiKey: '',
};

export const useAppStore = create<AppState>((set, get) => ({
  config: { ...DEFAULT_CONFIG },
  client: new GatewayClient(DEFAULT_CONFIG.gatewayUrl, '', ''),

  setConfig: (patch) => {
    const next = { ...get().config, ...patch };
    set({
      config: next,
      client: new GatewayClient(next.gatewayUrl, next.adminToken, next.apiKey),
    });
    // 持久化到 localStorage
    localStorage.setItem('app-config', JSON.stringify(next));
  },
}));

// 启动时恢复配置
try {
  const saved = localStorage.getItem('app-config');
  if (saved) {
    const parsed = JSON.parse(saved) as Partial<AppConfig>;
    const config = { ...DEFAULT_CONFIG, ...parsed };
    useAppStore.setState({
      config,
      client: new GatewayClient(config.gatewayUrl, config.adminToken, config.apiKey),
    });
  }
} catch {
  /* ignore */
}

// URL 参数一次性注入配置，便于浏览器预览与调试：
//   ?admin=<管理令牌>&key=<API Key>&port=8088#keys
// 参数优先级高于 localStorage，注入后从地址栏抹掉，避免令牌留在历史记录里。
try {
  const url = new URL(window.location.href);
  const fromUrl = url.searchParams.get('admin');
  const apiKey = url.searchParams.get('key');
  const port = url.searchParams.get('port');
  if (fromUrl || apiKey || port) {
    const current = useAppStore.getState().config;
    const patch: Partial<AppConfig> = {};
    if (fromUrl) patch.adminToken = fromUrl;
    if (apiKey) patch.apiKey = apiKey;
    if (port) patch.gatewayUrl = `http://127.0.0.1:${port}`;
    const next = { ...current, ...patch };
    useAppStore.setState({
      config: next,
      client: new GatewayClient(next.gatewayUrl, next.adminToken, next.apiKey),
    });
    localStorage.setItem('app-config', JSON.stringify(next));
    url.searchParams.delete('admin');
    url.searchParams.delete('key');
    url.searchParams.delete('port');
    window.history.replaceState({}, '', url.toString());
  }
} catch {
  /* ignore */
}
