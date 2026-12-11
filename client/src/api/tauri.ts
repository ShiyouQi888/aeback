import { invoke } from '@tauri-apps/api/core';

/** 浏览器里跑（npm run dev）时没有 Tauri 运行时，相关功能要优雅降级 */
export const inTauri =
  typeof window !== 'undefined' && '__TAURI_INTERNALS__' in (window as unknown as Record<string, unknown>);

export interface Settings {
  root: string;
  modelsDir: string;
  ollamaModelsDir: string;
  ollamaPath: string;
  gatewayPort: number;
  backendPort: number;
  /** "llama" = 应用自带 llama-server；"ollama" = 外部 Ollama */
  engine: 'llama' | 'ollama';
  engineDir: string;
  modelFile: string;
  modelAlias: string;
  ctxSize: number;
  /** 并发数（llama-server slot 数），上下文会平均分给每个 slot */
  parallel: number;
  /** KV 缓存精度：f16 / q8_0 / q4_0 */
  kvType: string;
  /** 是否开启 Flash Attention */
  flashAttn: boolean;
  gpuLayers: number;
}

export interface EngineStatus {
  kind: string;
  installed: boolean;
  exePath: string;
  version: string;
  modelFile: string;
  modelAlias: string;
  /** ggml-cuda.dll 是否存在 */
  cudaBackend: boolean;
  /** 引擎目录占用 GB */
  sizeGb: number;
}

/** 引擎变体：auto 自动挑选 */
export type EngineVariant = 'auto' | 'cuda13' | 'cuda12' | 'vulkan' | 'cpu';

/** 模型广场：Hugging Face 检索结果（已选好量化文件） */
export interface HubResult {
  repo: string;
  downloads: number;
  likes: number;
  file: string;
  sizeGb: number;
  quant: string;
  url: string;
}

export interface DownloadProgress {
  active: boolean;
  fileName: string;
  receivedBytes: number;
  totalBytes: number;
  error: string;
  /** 当前第几次尝试（从 1 开始） */
  attempt: number;
  maxAttempts: number;
  /** running | retrying | done | error | cancelled | idle */
  status: string;
}

/** GitHub Releases 的更新信息 */
export interface UpdateInfo {
  current: string;
  latest: string;
  hasUpdate: boolean;
  name: string;
  notes: string;
  publishedAt: string;
  htmlUrl: string;
  downloadUrl: string;
}

export interface Bootstrap {
  settings: Settings;
  adminToken: string;
  lanIp: string;
  gatewayRunning: boolean;
  backendRunning: boolean;
  gatewayManaged: boolean;
  backendManaged: boolean;
  gatewayMode: 'dist' | 'tsx' | 'missing';
  gatewayUrl: string;
  upstreamUrl: string;
}

export interface Ports {
  gateway: boolean;
  backend: boolean;
}

export interface LocalModel {
  name: string;
  fileName: string;
  sizeGb: number;
  path: string;
}

export interface OllamaModel {
  name: string;
  sizeGb: number;
  digest: string;
}

export interface GpuInfo {
  name: string;
  memoryTotalMb: number;
  memoryUsedMb: number;
  utilization: number;
  driver: string;
}

export interface ActionReport {
  ok: boolean;
  message: string;
}

async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  if (!inTauri) throw new Error('浏览器预览模式不支持本地操作，请在桌面端使用');
  return invoke<T>(cmd, args);
}

export const native = {
  bootstrap: () => call<Bootstrap>('bootstrap'),
  loadSettings: () => call<Settings>('load_settings'),
  saveSettings: (settings: Settings) => call<Settings>('save_settings', { settings }),
  readAdminToken: (root: string) => call<string>('read_admin_token', { root }),
  probePorts: (settings: Settings) => call<Ports>('probe_ports', { settings }),
  listLocalModels: (modelsDir: string) => call<LocalModel[]>('list_local_models', { modelsDir }),
  listOllamaModels: (ollamaModelsDir: string) =>
    call<OllamaModel[]>('list_ollama_models', { ollamaModelsDir }),
  gpu: () => call<GpuInfo>('gpu_info'),
  engineStatus: (settings: Settings) => call<EngineStatus>('engine_status', { settings }),
  installEngine: (settings: Settings, variant: EngineVariant) =>
    call<ActionReport>('install_engine', { settings, variant }),

  /* 模型广场在线检索与下载 */
  hubSearch: (query: string, limit?: number) => call<HubResult[]>('hub_search', { query, limit }),
  /** 按钉死的仓库 + 量化取精确文件（精选目录一键下载用） */
  hubRepoFile: (repo: string, quant: string) =>
    call<HubResult>('hub_repo_file', { repo, quant }),
  downloadModel: (settings: Settings, url: string, fileName: string, totalBytes: number) =>
    call<ActionReport>('download_model', { settings, url, fileName, totalBytes }),
  downloadProgress: () => call<DownloadProgress>('download_progress'),
  cancelDownload: () => call<ActionReport>('cancel_download'),

  /* 更新检查 */
  checkUpdate: (current: string) => call<UpdateInfo>('check_update', { current }),
  startBackend: (settings: Settings) => call<ActionReport>('start_backend', { settings }),
  stopBackend: (settings: Settings) => call<ActionReport>('stop_backend', { settings }),
  /** 读推理后端当前实际提供的模型 ID（未加载完会抛错） */
  backendModels: (port: number) => call<string[]>('backend_models', { port }),
  startGateway: (settings: Settings) => call<ActionReport>('start_gateway', { settings }),
  stopGateway: (settings: Settings) => call<ActionReport>('stop_gateway', { settings }),
  openPath: (path: string) => call<void>('open_path', { path }),
  /** 用系统浏览器打开外链（webview 会拦截 window.open，必须走这里） */
  openUrl: (url: string) => call<void>('open_url', { url }),
  /** 应用内下载更新包到「下载」目录，返回本地路径 */
  downloadUpdate: (url: string, fileName: string) =>
    call<string>('download_update', { url, fileName }),
  /** 运行刚下载好的安装包 */
  launchInstaller: (path: string) => call<void>('launch_installer', { path }),

  /* 右栏内嵌浏览器（原生子 webview） */
  browserShow: (url: string, x: number, y: number, w: number, h: number) =>
    call<void>('browser_show', { url, x, y, w, h }),
  browserBounds: (x: number, y: number, w: number, h: number) =>
    call<void>('browser_bounds', { x, y, w, h }),
  browserNavigate: (url: string) => call<void>('browser_navigate', { url }),
  browserAction: (action: 'back' | 'forward' | 'reload') =>
    call<void>('browser_action', { action }),
  browserHide: () => call<void>('browser_hide'),
  browserClose: () => call<void>('browser_close'),
  browserDevtools: () => call<void>('browser_devtools'),
  pathExists: (path: string) => call<boolean>('path_exists', { path }),
};
