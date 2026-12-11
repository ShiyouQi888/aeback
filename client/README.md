# Aeback

本地 AI 模型的**前后端一体**桌面客户端：自带 llama.cpp 推理引擎，自己托管引擎与网关两个进程。

- **推理引擎**：检测 / 下载 / 启用内置 llama.cpp（CUDA 13.5），不依赖 Ollama
- **模型广场**：按本机显卡算每个模型能不能跑、预计 tok/s；可切换「精选目录 / 在线搜索」，在线模式直接查 Hugging Face 并应用内下载
- **我的模型**：本地 GGUF / 引擎已加载 / 网关可见三层，模型 ID 可复制
- **对话**：Markdown 渲染 + Qwen3 思考过程折叠 + 专业输入框
- **API 密钥 / 用量统计**：多租户密钥、配额、按天计量
- 网关同时兼容 **OpenAI**（`/v1/chat/completions`）与 **Claude Code**（Anthropic `/v1/messages`）

## 快速开始

```bash
cd client
npm install
npm run tauri:dev      # 桌面窗口（首次编译 Rust 需几分钟）
npm run dev            # 只在浏览器里调 UI（IPC 相关功能会降级）
npm run tauri:build    # 打安装包
```

首次使用：**推理引擎 → 下载并安装引擎**（约 630MB）→ **我的模型** 里选中 `.gguf` → **概览** 点「启动」。

---

## 界面

设计系统集中在 `src/styles.css`：分层表面（`--surface` ～ `--surface-4`）、统一圆角与阴影、`--ring` 焦点环、`prefers-reduced-motion` 降级。

### 对话页

![对话界面](docs/screenshots/chat.png)

- **AI 输入框**：自适应高度、聚焦发光；工具条含「思考模式 / 参数」chip、实时 token 估算、发送/停止按钮；下方常驻键位提示
- **键位**：`Enter` 发送 · `Shift+Enter` 换行 · `Esc` 停止生成
- **Markdown**：代码块（语言标 + 复制）、标题、列表、引用、行内代码、安全链接
- **思考过程**：紫色折叠块，流式时展开跟随滚动，结束后自动收起
- 消息悬停可复制；最后一条可「重新编辑」

> Markdown 解析器在 `src/lib/markdown.ts`，**只返回数据结构、不产出 HTML**，由 React 渲染成元素，不存在 `dangerouslySetInnerHTML` 注入面；链接只放行 `http/https/mailto`，其余降级为纯文本（`scripts/markdown-test.mjs`，25 项）。

### 其它

- 侧边栏可折叠（236 → 68px，只留图标），状态存本地
- 表格统一表头与行悬停，数字用 `tabular-nums`
- 空状态、提示条、按钮、输入框有统一状态色与过渡

### 主题与语言

![浅色主题](docs/screenshots/theme-light.png)

![English + 浅色](docs/screenshots/theme-light-en.png)

- **主题**：浅色 / 深色 / 跟随系统。侧边栏底部一键切换，设置页可精确选择；`system` 会监听 `prefers-color-scheme` 实时跟随。
- **语言**：中文 / English。首次启动跟随浏览器语言，之后记住选择。
- 两者都存在 `localStorage`（`ui-theme`、`ui-lang`），首帧之前就在 `main.tsx` 里应用，不会闪一下默认样式。
- 预览参数：`?theme=light|dark&lang=zh|en`，便于截图与调试。

实现要点：

- 主题：`styles.css` 的 `:root` 是深色 token，`[data-theme='light']` 覆盖成浅色；所有颜色都走语义 token（`--surface-*`、`--text-*`、`--user-bubble-*`、`--code-*`、`--success/warn/danger-*`），组件里没有硬编码色值。
- i18n：`src/i18n/` 下按区域拆词典（`zh.<area>.ts` / `en.<area>.ts`，各导出 `zh`/`en`），`index.ts` 用 `import.meta.glob` 自动合并，新增区域不用改入口。组件里 `const t = useT(); t('chat.send')`，缺英文回退中文。

---

## 架构

```
┌──────────────────────────────────────────────────────┐
│ 桌面端（Tauri 2）                                     │
│  React UI ──┬── HTTP ──► 网关 :8088（OpenAI / Anthropic）│
│             └── IPC  ──► Rust 进程托管                 │
│                          ├─ llama-server :11434        │
│                          └─ node dist/index.js         │
└──────────────────────────────────────────────────────┘
```

- **内置引擎**：`engine/llama-bin/` 下的 `llama-server.exe` + CUDA 后端 dll（含 cudart，不依赖系统 CUDA）
- **网关**：`gateway/dist/index.js`（Node 22），负责鉴权、配额、计量
- 进程由 Rust 的 `std::process::Command` 拉起（`CREATE_NO_WINDOW`），日志写 `data/llama-server.log`、`data/gateway.log`，退出应用时收掉自己启动的进程

### 对外模型 ID

| 引擎 | 模型 ID | 来源 |
|---|---|---|
| 内置 llama.cpp | `qwen3-14b` | `--alias`（设置页可改、可复制） |
| 外部 Ollama | `qwen3-14b:latest` | Ollama 的模型名 |

不传 `--alias` 时 llama-server 会返回完整文件路径，所以应用始终显式传别名。

### IPC 命令

| 命令 | 作用 |
|---|---|
| `bootstrap` | 一次性返回设置、令牌、端口状态、模型清单、网关启动方式 |
| `read_admin_token` | 读 `data/admin.token`（设置页「一键自动读取」） |
| `engine_status` / `install_engine` | 引擎检测；按变体下载解压（auto/cuda13/cuda12/vulkan/cpu） |
| `load_settings` / `save_settings` | 设置持久化到 `%APPDATA%\lan-llm-client\settings.json` |
| `probe_ports` | TCP 探活网关/后端端口 |
| `list_local_models` / `list_ollama_models` | 扫描 `.gguf`；解析 Ollama `manifests` 与体积 |
| `start_backend` / `stop_backend` | 启停推理引擎（内置 llama-server 或 Ollama） |
| `start_gateway` / `stop_gateway` | 启停网关（优先 `dist/index.js`） |
| `gpu_info` / `open_path` / `path_exists` | 读显存；打开目录；路径存在性 |
| `hub_search` | 查 Hugging Face（已自动挑 Q4_K_M 等量化、带回体积与下载链接） |
| `download_model` / `download_progress` / `cancel_download` | 应用内下载到模型目录（`.part` 落地、完成后改名、可取消） |

> 网络下载与检索统一走系统自带 `curl.exe`，临时文件放在 Tauri 的应用缓存目录（系统 temp 在受限环境可能不可写）。

**启动耗时**：8.4G 模型在机械盘上冷启动实测约 113 秒，页缓存热约 2 秒；界面显示「模型加载中 Ns」，超时 190 秒。

**接管语义**：启停时若端口被外部实例占用，先结束它（后端还会结束 Ollama 桌面版托盘，否则它会自动重生后端、造成两个实例各加载一份模型），再由应用托管。

## 技术栈

| 层 | 选型 |
|---|---|
| 壳 | Tauri 2（Rust 1.95，见 `src-tauri/rust-toolchain.toml`） |
| 前端 | React 18 + TypeScript + Vite 6 |
| 状态 | Zustand（连接配置存 localStorage，系统设置存 Rust 侧 JSON） |
| 通信 | 业务走 HTTP 调网关；进程/文件/目录走 Tauri IPC |
| 样式 | 单文件设计系统 `src/styles.css` |

## 目录结构

```
client/
├── docs/screenshots/          各页面截图
├── src/
│   ├── api/gateway.ts         网关 HTTP 客户端（含 SSE 流式解析）
│   ├── api/tauri.ts           IPC 封装（浏览器下自动降级）
│   ├── lib/reasoning.ts       思考过程增量解析（reasoning / reasoning_content / <think>）
│   ├── lib/markdown.ts        安全 Markdown 解析（返回数据结构）
│   ├── components/            ReasoningBlock / Markdown / SetupNotice / icons
│   ├── data/modelCatalog.ts   模型广场目录（22 个模型）
│   ├── pages/                 Overview / Chat / Hub / Models / Engine / Keys / Usage / Settings
│   ├── store/                 app（连接配置）/ system（系统设置与进程）
│   ├── styles.css             设计系统
│   └── types.ts               与网关响应对齐的类型
├── scripts/                   smoke / anthropic-smoke / llama-engine-check / markdown-test
└── src-tauri/src/lib.rs       IPC：进程托管、路径探测、模型扫描、引擎安装
```

## 页面

| 页面 | 内容 |
|---|---|
| 概览 | 网关/后端状态、本地模型数、显存、服务启停、接入信息 |
| 对话 | Markdown 渲染、思考折叠、专业输入框 |
| 模型广场 | 22 条精选目录 + Hugging Face 在线搜索，可行性与速度估算，应用内下载 |
| 我的模型 | 本地 GGUF / 已加载 / 网关可见；对外模型 ID |
| 推理引擎 | 检测、安装（多变体）、启用、模型与参数 |
| API 密钥 | 列表/新建/停用/吊销 |
| 用量统计 | 按密钥与天数筛选，柱状图 + 明细 |
| 设置 | 凭据、路径与端口、接入方式 |

## 客户端接入

```
OpenAI 兼容   base_url = http://127.0.0.1:8088/v1     api_key = sk-lan-…   model = qwen3-14b
Claude Code   ANTHROPIC_BASE_URL   = http://127.0.0.1:8088
              ANTHROPIC_AUTH_TOKEN = sk-lan-…
              ANTHROPIC_MODEL      = qwen3-14b
```

## 打包与版本

```bash
npm run tauri:build          # 只打包（版本不变）
npm run release:patch        # 0.2.0 → 0.2.1 并打包
npm run release:minor        # 0.2.0 → 0.3.0 并打包
npm run release:major        # 0.2.0 → 1.0.0 并打包
npm run version:bump -- 1.4.2   # 显式指定版本
```

版本号以 `package.json` 为源，`scripts/bump-version.mjs` 会同步：

| 文件 | 字段 |
|---|---|
| `package.json` | `version` |
| `src-tauri/tauri.conf.json` | `version`（写入 exe 的版本资源与安装包名） |
| `src-tauri/Cargo.toml` | `[package] version` |
| `package-lock.json` | 根 `version` 与 `packages[""]` |
| `src-tauri/installer/LICENSE.txt` | 条款末尾的版本行 |

构建时 Vite 会把版本与构建时间注入前端（`__APP_VERSION__` / `__BUILD_TIME__`），显示在「设置 → 关于」。

约定：**每次对外迭代都递增** —— 修 bug 用 patch，加功能用 minor，破坏性变更用 major。

### 安装界面定制

NSIS 安装包做了品牌化（资源在 `src-tauri/installer/`，由 `scripts/make-installer-assets.py` 生成）：

| 资源 | 尺寸 | 用在哪 |
|---|---|---|
| `header.bmp` | 150×57 | 安装向导顶部条 |
| `sidebar.bmp` | 164×314 | 欢迎页 / 完成页左侧 |

配置项（`tauri.conf.json → bundle.windows.nsis`）：安装/卸载图标、双语（简体中文 + English）与语言选择框、安装范围可选「仅当前用户 / 所有用户」、开始菜单文件夹 `Aeback`、LZMA 压缩。

> NSIS 对位图尺寸是硬校验，尺寸不对 `makensis` 会直接失败；WiX/`bundle.windows.wix` 在这个 Tauri 版本只支持 `language`，不支持横幅图片与 license 页。

产物整理在 `client/release/`：`Aeback_portable.exe`（免安装）、`Aeback_<版本>_x64-setup.exe`（NSIS）、`Aeback_<版本>_x64_zh-CN.msi`。


## 脚本

| 命令 | 作用 |
|---|---|
| `npm run dev` / `npm run tauri:dev` | 浏览器预览 / 桌面窗口 |
| `npm run build` | 类型检查 + 前端构建 |
| `node scripts/smoke.mjs` | 网关 OpenAI 契约 + reasoning 字段（12 项） |
| `node scripts/anthropic-smoke.mjs` | Anthropic 兼容层（需 `API_KEY`，10 项） |
| `node scripts/llama-engine-check.mjs` | 内置引擎全链路（8 项） |
| `node scripts/markdown-test.mjs` | Markdown 解析器（25 项） |

## 已知限制

- 对话历史只在内存，切换页面会丢
- 没有重试/分支对话；「重新编辑」只回填输入框
- 模型广场的速度是估算（基于本机 14B Q4 实测外推），不是基准测试
- 显存占用高：14B Q4 占约 15.4/16.3 GB，与浏览器/游戏共存时偏紧
