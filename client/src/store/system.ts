import { create } from 'zustand';
import { inTauri, native } from '../api/tauri';
import type {
  EngineStatus,
  EngineVariant,
  GpuInfo,
  LocalModel,
  OllamaModel,
  Settings,
  UpdateInfo,
} from '../api/tauri';
import { useAppStore } from './app';
import { currentLang, translate } from '../i18n';

interface SystemState {
  ready: boolean;
  settings: Settings | null;
  adminToken: string;
  lanIp: string;
  gatewayMode: 'dist' | 'tsx' | 'missing';
  gatewayRunning: boolean;
  backendRunning: boolean;
  gatewayManaged: boolean;
  backendManaged: boolean;
  localModels: LocalModel[];
  ollamaModels: OllamaModel[];
  engine: EngineStatus | null;
  gpu: GpuInfo | null;
  update: UpdateInfo | null;
  checkingUpdate: boolean;
  updateError: string;
  busy: string;
  message: string;
  /** Rust 侧返回的原始说明（中文），作为补充信息展示 */
  detail: string;
  error: string;

  init: () => Promise<void>;
  refreshPorts: () => Promise<void>;
  refreshModels: () => Promise<void>;
  refreshEngine: () => Promise<void>;
  saveSettings: (patch: Partial<Settings>) => Promise<void>;
  autoFillToken: () => Promise<void>;
  toggleService: (which: 'gateway' | 'backend') => Promise<void>;
  installEngine: (variant?: EngineVariant) => Promise<void>;
  /** 检查更新；silent=true 时不弹错误（启动时静默检查用） */
  checkUpdate: (silent?: boolean) => Promise<void>;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 用当前语言取词（store 里不能用 hook） */
const tr = (key: string, vars?: Record<string, string | number>) =>
  translate(currentLang(), key, vars);

/** 浏览器预览用：GitHub API 允许跨域，直接 fetch（桌面端走 Rust 的 curl） */
async function fetchUpdateInfo(current: string): Promise<UpdateInfo> {
  const res = await fetch(
    'https://api.github.com/repos/ShiyouQi888/aeback/releases/latest',
    { headers: { Accept: 'application/vnd.github+json' } },
  );
  if (!res.ok) throw new Error(`GitHub 返回 ${res.status}`);
  const json = (await res.json()) as {
    tag_name?: string;
    name?: string;
    body?: string;
    published_at?: string;
    html_url?: string;
    assets?: Array<{ name?: string; browser_download_url?: string }>;
  };
  const latest = (json.tag_name ?? '').replace(/^v/i, '');
  const parse = (v: string) => {
    const m = /^(\d+)\.(\d+)\.(\d+)/.exec(v.replace(/^v/i, ''));
    return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
  };
  const cur = parse(current);
  const nxt = parse(latest);
  const hasUpdate = cur && nxt ? (nxt[0] - cur[0] || nxt[1] - cur[1] || nxt[2] - cur[2]) > 0 : latest !== current;

  const assets = json.assets ?? [];
  const pick = (needle: string) =>
    assets.find((a) => a.name?.toLowerCase().includes(needle))?.browser_download_url ?? '';
  return {
    current,
    latest,
    hasUpdate,
    name: json.name ?? latest,
    notes: json.body ?? '',
    publishedAt: json.published_at ?? '',
    htmlUrl: json.html_url ?? 'https://github.com/ShiyouQi888/aeback/releases',
    downloadUrl: pick('-setup.exe') || pick('.msi') || pick('portable'),
  };
}

export const useSystemStore = create<SystemState>((set, get) => ({
  ready: false,
  settings: null,
  adminToken: '',
  lanIp: '127.0.0.1',
  gatewayMode: 'missing',
  gatewayRunning: false,
  backendRunning: false,
  gatewayManaged: false,
  backendManaged: false,
  localModels: [],
  ollamaModels: [],
  engine: null,
  gpu: null,
  update: null,
  checkingUpdate: false,
  updateError: '',
  busy: '',
  message: '',
  detail: '',
  error: '',

  /** 启动时一次性拉齐：设置、令牌、端口状态、模型清单、GPU */
  init: async () => {
    if (!inTauri) {
      set({ ready: true });
      void get().checkUpdate(true);
      return;
    }
    try {
      const boot = await native.bootstrap();
      set({
        ready: true,
        settings: boot.settings,
        adminToken: boot.adminToken,
        lanIp: boot.lanIp,
        gatewayMode: boot.gatewayMode,
        gatewayRunning: boot.gatewayRunning,
        backendRunning: boot.backendRunning,
        gatewayManaged: boot.gatewayManaged,
        backendManaged: boot.backendManaged,
      });

      // 自动填配置：本地令牌优先，端口跟随后端设置
      const { config, setConfig } = useAppStore.getState();
      const patch: Record<string, string> = {};
      if (!config.adminToken && boot.adminToken) patch.adminToken = boot.adminToken;
      if (config.gatewayUrl !== boot.gatewayUrl) patch.gatewayUrl = boot.gatewayUrl;
      if (Object.keys(patch).length > 0) setConfig(patch);

      await get().refreshModels();
      await get().refreshEngine();
      native.gpu().then((gpu) => set({ gpu })).catch(() => set({ gpu: null }));
      // 启动时静默检查更新（失败不打扰用户）
      void get().checkUpdate(true);
    } catch (e) {
      set({ ready: true, error: tr('msg.failed', { detail: String(e) }) });
    }
  },

  refreshPorts: async () => {
    const settings = get().settings;
    if (!inTauri || !settings) return;
    try {
      const ports = await native.probePorts(settings);
      set({ gatewayRunning: ports.gateway, backendRunning: ports.backend });
    } catch (e) {
      set({ error: tr('msg.failed', { detail: String(e) }) });
    }
  },

  refreshModels: async () => {
    const settings = get().settings;
    if (!inTauri || !settings) return;
    try {
      const [local, ollama] = await Promise.all([
        native.listLocalModels(settings.modelsDir),
        native.listOllamaModels(settings.ollamaModelsDir).catch(() => []),
      ]);
      set({ localModels: local, ollamaModels: ollama });
    } catch (e) {
      set({ error: tr('msg.failed', { detail: String(e) }) });
    }
  },

  refreshEngine: async () => {
    const settings = get().settings;
    if (!inTauri || !settings) return;
    try {
      set({ engine: await native.engineStatus(settings) });
    } catch (e) {
      set({ error: tr('msg.failed', { detail: String(e) }) });
    }
  },

  /** 首次安装内置引擎：下载约 630MB，耗时几分钟 */
  installEngine: async (variant: EngineVariant = 'auto') => {
    const settings = get().settings;
    if (!settings) return;
    set({
      busy: 'engine',
      error: '',
      message: tr('msg.engineInstalling'),
      detail: '',
    });
    try {
      const report = await native.installEngine(settings, variant);
      set({ message: tr('msg.engineInstalled'), detail: report.message });
      await get().refreshEngine();
    } catch (e) {
      set({ error: tr('msg.failed', { detail: String(e) }), message: '' });
    } finally {
      set({ busy: '' });
    }
  },

  saveSettings: async (patch) => {
    const current = get().settings;
    if (!current) return;
    const next = { ...current, ...patch };
    try {
      await native.saveSettings(next);
      set({ settings: next, message: tr('msg.settingsSaved'), detail: '' });
      await get().refreshPorts();
      await get().refreshModels();
      await get().refreshEngine();
      // 端口改动要同步到 HTTP 客户端
      useAppStore.getState().setConfig({ gatewayUrl: `http://127.0.0.1:${next.gatewayPort}` });
    } catch (e) {
      set({ error: tr('msg.failed', { detail: String(e) }) });
    }
  },

  /** 一键从 data/admin.token 读取 */
  autoFillToken: async () => {
    const settings = get().settings;
    if (!settings) return;
    try {
      const token = await native.readAdminToken(settings.root);
      if (!token) throw new Error('empty token file');
      useAppStore.getState().setConfig({ adminToken: token });
      set({ adminToken: token, message: tr('msg.tokenAutoFilled'), detail: '' });
    } catch (e) {
      set({ error: tr('msg.tokenReadFailed', { detail: String(e) }) });
    }
  },

  /** 检查 GitHub Releases 是否有新版本 */
  checkUpdate: async (silent = false) => {
    if (get().checkingUpdate) return;
    set({ checkingUpdate: true, updateError: '' });
    try {
      const info = inTauri
        ? await native.checkUpdate(__APP_VERSION__)
        : await fetchUpdateInfo(__APP_VERSION__);
      set({ update: info });
    } catch (e) {
      if (silent) set({ updateError: '' });
      else set({ updateError: tr('update.failed', { detail: String(e) }) });
    } finally {
      set({ checkingUpdate: false });
    }
  },

  toggleService: async (which) => {
    const { settings, gatewayRunning, backendRunning } = get();
    if (!settings) return;
    const running = which === 'gateway' ? gatewayRunning : backendRunning;
    set({ busy: which, error: '', message: '', detail: '' });

    try {
      if (running) {
        const report =
          which === 'gateway'
            ? await native.stopGateway(settings)
            : await native.stopBackend(settings);
        set({
          message: tr(which === 'gateway' ? 'msg.gatewayStopped' : 'msg.backendStopped'),
          detail: report.message,
        });
        await sleep(800);
      } else {
        const report =
          which === 'gateway'
            ? await native.startGateway(settings)
            : await native.startBackend(settings);
        set({
          message: tr(which === 'gateway' ? 'msg.gatewayStarted' : 'msg.backendStarted'),
          detail: report.message,
        });

        // 后端要把 8.4G 模型读进显存，机械盘冷启动实测约 113 秒，这里给足 190 秒
        const budget = which === 'backend' ? 190_000 : 25_000;
        const startedAt = Date.now();
        let ready = false;
        while (Date.now() - startedAt < budget) {
          await sleep(1500);
          const ports = await native.probePorts(settings);
          if (which === 'gateway' ? ports.gateway : ports.backend) {
            ready = true;
            break;
          }
          if (which === 'backend') {
            const secs = Math.round((Date.now() - startedAt) / 1000);
            set({
              message: `${tr('msg.backendStarted')} · ${tr('msg.loadingModel', { secs })}`,
            });
          }
        }
        if (ready) {
          set({ message: `${get().message} · ${tr('msg.ready')}` });
        } else {
          set({
            error: tr('msg.startTimeout', {
              name: tr(which === 'backend' ? 'msg.backend' : 'msg.gateway'),
              secs: Math.round(budget / 1000),
            }),
          });
        }
      }
      await get().refreshPorts();
    } catch (e) {
      set({ error: tr('msg.failed', { detail: String(e) }) });
    } finally {
      set({ busy: '' });
    }
  },
}));
