# Aeback · 本地模型推理控制台

把一个本机 GPU 变成**带密钥管理的局域网 OpenAI / Claude Code 兼容服务**，并配一个前后端一体的 Windows 桌面客户端。

![对话界面](client/docs/screenshots/chat.png)

- **自带推理引擎**：一键下载 llama.cpp（CUDA 构建），加载本地 `.gguf`，不依赖 Ollama
- **模型广场**：按本机显存估算能不能跑、大概多快，可直接从 Hugging Face 下载
- **OpenAI + Claude Code 双协议**：`/v1/chat/completions` 与 Anthropic `/v1/messages`
- **多租户密钥**：每把密钥独立配额、限速、模型白名单，用量按天计量
- **主题与语言**：浅色 / 深色 / 跟随系统，中文 / English
- 对话支持 Qwen3 思考过程折叠（流式展开，结束自动收起）与 Markdown 渲染

## 架构

```
桌面端 client/（Tauri 2 + React）
   ├─ HTTP ──► 网关 gateway/ :8088 ──► 推理引擎 llama-server :11434
   └─ IPC  ──► Rust 进程托管（拉起/接管/停止上面两个进程）
```

推理引擎只绑 `127.0.0.1`，外部设备必须经过网关的密钥校验。

## 目录

```
├── client/            Tauri 2 + React 桌面客户端
│   ├── src/           页面、组件、i18n、设计系统
│   ├── src-tauri/     Rust：进程托管、引擎安装、模型检索与下载
│   └── scripts/       冒烟测试、版本递增、安装器资源生成
├── gateway/           Node 22 + Express 5 + node:sqlite 网关
│   ├── src/           鉴权 / 配额 / 计量 / OpenAI 与 Anthropic 转发
│   └── test/          e2e（12 项）与 Anthropic 兼容测试（8 项）
├── models/            GGUF 权重（不入库）
├── engine/            内置引擎与 llama.cpp 源码（不入库）
└── data/              SQLite、管理令牌、内部密钥（不入库）
```

## 从源码运行

需要 Node 22+；桌面端另需 Rust 1.92+（见 `client/src-tauri/rust-toolchain.toml`）。

```bash
# 1) 网关
cd gateway
npm install
npm run build
npm start                 # 首次启动会生成 data/admin.token 与管理接口

# 2) 桌面端
cd ../client
npm install
npm run tauri:dev
```

首次打开到 **推理引擎 → 下载并安装引擎**（约 630MB）→ **我的模型** 选中 `.gguf` → **概览** 点「启动」。
管理令牌由应用自动从 `data/admin.token` 读取，不需要手抄。

## 客户端接入

```
# OpenAI 兼容（Chatbox / Cherry Studio / OpenAI SDK / LangChain）
base_url = http://127.0.0.1:8088/v1
api_key  = sk-lan-...        # 在应用「API 密钥」页创建
model    = qwen3-14b

# Claude Code
ANTHROPIC_BASE_URL   = http://127.0.0.1:8088
ANTHROPIC_AUTH_TOKEN = sk-lan-...
ANTHROPIC_MODEL      = qwen3-14b
```

## 安装包

在 [Releases](https://github.com/ShiyouQi888/aeback/releases) 下载：

| 文件 | 说明 |
|---|---|
| `Aeback_<版本>_x64-setup.exe` | NSIS 安装包（简体中文 / English 可选） |
| `Aeback_<版本>_x64_zh-CN.msi` | MSI 安装包 |
| `Aeback_portable.exe` | 免安装版 |

> 安装包目前**只包含客户端**：网关与推理引擎在首次使用时由应用自行准备（引擎一键下载），
> 网关需要仓库里的 `gateway/` 目录。后续会做成安装包自带网关。

## 版本

版本号以 `client/package.json` 为源，`npm run release:patch|minor|major` 会同步 `tauri.conf.json`、`Cargo.toml`、
`package-lock.json` 与安装器条款后直接打包。详见 [client/README.md](client/README.md)。

## 已知限制

- 推理后端必须只绑回环；局域网内网关是 HTTP 明文，请勿直接暴露公网
- RPM 限流在内存里，网关重启后清零（日配额与用量是持久化的）
- 对话历史只存在内存中，切换页面会丢
- 显存占用高：14B Q4 约 15.4 / 16 GB，与浏览器或游戏共存时偏紧

## 开发文档

- [client/README.md](client/README.md)：桌面端结构、i18n、主题、打包与版本流程
- `gateway/test/e2e.mjs`、`client/scripts/*.mjs`：可直接运行的回归脚本
