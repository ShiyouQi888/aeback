<div align="center">

<img src="docs/logo.png" width="120" alt="Aeback" />

# Aeback

**把本机 GPU 变成带密钥管理的局域网推理服务**

自带推理引擎 · OpenAI / Claude Code 双协议 · 多租户密钥与用量计量

[![version](https://img.shields.io/badge/version-0.3.0-4a9eff?style=flat-square)](https://github.com/ShiyouQi888/aeback/releases)
[![platform](https://img.shields.io/badge/platform-Windows%2010%2B-4a9eff?style=flat-square)](#安装)
[![engine](https://img.shields.io/badge/engine-llama.cpp-a371f7?style=flat-square)](#架构)
[![api](https://img.shields.io/badge/API-OpenAI%20%7C%20Anthropic-3fb950?style=flat-square)](#客户端接入)
[![i18n](https://img.shields.io/badge/i18n-中文%20%7C%20English-d29922?style=flat-square)](#界面)

[功能](#功能特性) · [截图](#界面预览) · [安装](#安装) · [从源码运行](#从源码运行) · [接入方式](#客户端接入) · [更新日志](CHANGELOG.md)

</div>

<img src="docs/banner.png" alt="Aeback" />

---

## 为什么是 Aeback

自己跑本地大模型，通常要面对三件麻烦事：找个能用的推理引擎、让别的客户端能连上、控制谁能用多少。

Aeback 把这三件事打包成一个 Windows 桌面应用：

- **不用装 Ollama** —— 应用自己下载 llama.cpp（CUDA 构建），加载本地 `.gguf`
- **不用记令牌** —— 管理令牌从 `data/admin.token` 自动读取，端口自动探测
- **不怕别人乱用** —— 每把密钥独立配额、限速、模型白名单，用量按天记账

## 功能特性

| | 能力 | 说明 |
|---|---|---|
| 🧠 | **内置推理引擎** | 一键下载 llama.cpp（CUDA 13.5 / Vulkan / CPU 可选），检测、安装、启停都在应用里 |
| 🏪 | **模型广场** | 22 条精选目录 + Hugging Face 在线检索；按本机显存判断能不能跑、预计 tok/s，支持应用内下载 |
| 💬 | **专业对话界面** | Markdown 渲染、代码块复制、Qwen3 思考过程折叠、自适应输入框与快捷键 |
| 🔑 | **多租户密钥** | SHA-256 存哈希、明文仅显示一次；RPM 限速、日 token 配额、模型白名单 |
| 📊 | **用量统计** | 按密钥与日期查看请求数与 token 消耗，柱状图 + 明细 |
| ⚙️ | **服务托管** | 概览页一键启停引擎与网关，自动接管外部已占用的端口 |
| 🎨 | **界面** | 浅色 / 深色 / 跟随系统；中文 / English；侧边栏可折叠 |
| ⬆️ | **更新检查** | 自动比对 GitHub Releases，展示更新内容并可一键下载安装包 |

## 界面预览

<table>
  <tr>
    <td width="50%"><img src="client/docs/screenshots/overview.png" alt="概览" /><br /><sub><b>概览</b>：状态、显存、服务启停</sub></td>
    <td width="50%"><img src="client/docs/screenshots/chat.png" alt="对话" /><br /><sub><b>对话</b>：Markdown 与思考过程折叠</sub></td>
  </tr>
  <tr>
    <td><img src="client/docs/screenshots/hub-catalog-download.png" alt="模型广场" /><br /><sub><b>模型广场</b>：可用性与速度估算、一键下载</sub></td>
    <td><img src="client/docs/screenshots/engine.png" alt="推理引擎" /><br /><sub><b>推理引擎</b>：检测、下载、启用</sub></td>
  </tr>
  <tr>
    <td><img src="client/docs/screenshots/theme-light.png" alt="浅色主题" /><br /><sub><b>浅色主题</b>：语义 token 全量适配</sub></td>
    <td><img src="client/docs/screenshots/update-available.png" alt="检查更新" /><br /><sub><b>更新检查</b>：直接展示 Release 更新内容</sub></td>
  </tr>
</table>

## 架构

```
┌───────────────────────────────────────────────────────────┐
│  桌面端 client/（Tauri 2 + React）                          │
│    React UI ──┬── HTTP ──► 网关 :8088                       │
│               │              ├─ /v1/chat/completions（OpenAI）│
│               │              └─ /v1/messages（Anthropic）    │
│               └── IPC  ──► Rust 进程托管                     │
│                            ├─ llama-server :11434           │
│                            └─ node gateway/dist             │
└───────────────────────────────────────────────────────────┘
```

推理引擎只监听 `127.0.0.1`，外部设备必须经过网关的密钥校验才能调用。

## 安装

从 [Releases](https://github.com/ShiyouQi888/aeback/releases) 下载最新版本：

| 文件 | 说明 |
|---|---|
| `Aeback_<版本>_x64-setup.exe` | **推荐**。NSIS 安装包，可选简体中文 / English，可选仅当前用户或所有用户 |
| `Aeback_<版本>_x64_zh-CN.msi` | MSI 安装包 |
| `Aeback_portable.exe` | 免安装，解压即用 |

安装包未做代码签名，首次运行 Windows 会提示 SmartScreen —— 选「更多信息 → 仍要运行」。

**首次使用三步：**

1. **推理引擎 → 下载并安装引擎**（约 630MB，只需一次）
2. **我的模型** 里选中 `.gguf`，或去 **模型广场** 下载一个
3. **概览** 点「启动」，等模型加载（机械盘冷启动约 1–2 分钟）

> 当前安装包只包含客户端：推理引擎由应用下载，网关需要仓库里的 `gateway/` 目录并已构建。
> 详见[已知限制](#已知限制)。

## 从源码运行

需要 Node 22+；桌面端另需 Rust 1.92+（`client/src-tauri/rust-toolchain.toml` 已锁定）。

```bash
# 网关
cd gateway
npm install && npm run build && npm start

# 桌面端（另开一个终端）
cd client
npm install
npm run tauri:dev
```

## 客户端接入

在应用的「API 密钥」页创建密钥（明文只显示一次），然后：

**OpenAI 兼容**（Chatbox / Cherry Studio / OpenAI SDK / LangChain）

```python
from openai import OpenAI

client = OpenAI(
    base_url="http://127.0.0.1:8088/v1",
    api_key="sk-lan-你的密钥",
)

resp = client.chat.completions.create(
    model="qwen3-14b",
    messages=[{"role": "user", "content": "你好"}],
    stream=True,
)
```

**Claude Code**

```bash
export ANTHROPIC_BASE_URL=http://127.0.0.1:8088
export ANTHROPIC_AUTH_TOKEN=sk-lan-你的密钥
export ANTHROPIC_MODEL=qwen3-14b
claude
```

模型 ID 由推理引擎的 `--alias` 决定，默认取模型文件名（`Qwen3-14B-Q4_K_M.gguf` → `qwen3-14b`），可在**
推理引擎**页修改和复制。

## 更新

应用启动时自动检查 GitHub Releases；侧边栏出现「vX.Y.Z 可用」时点进**设置 → 关于**，
可以看到该版本的更新内容（直接渲染 Release Notes）并下载安装包。

## 并发

内置引擎按 **slot** 处理并发请求，默认 4 个 slot，可在「推理引擎 → 并发数」调整（1 / 2 / 4 / 8）。

- 上下文总数（`-c`）会被**平均分给每个 slot**：例如 `-c 32768` + 4 slot → 每请求 8192 token
- slot 数不影响 KV 显存总量（同样的总上下文），所以提高并发基本不额外吃显存
- 网关在上游迟迟不响应时（后端加载中 / slot 占满）会返回 **503 `backend_busy`**，不会长时间挂住；
  超时上限可用环境变量 `UPSTREAM_HEADERS_TIMEOUT_MS` 调整

压测自检：

```bash
cd client
node scripts/concurrency-test.mjs 4     # 输出加速比，>1.5x 说明是真并行
```

## 上下文与显存

`-c` 是**总上下文池**，每个请求分到 `-c / 并发数`。想让单个请求独占 65536，把并发数设为 1。

KV 缓存占用（Qwen3-14B，每 token ≈ 160 KiB fp16）大致是：

| 上下文 | f16 KV | q8_0 KV | 14B Q4 总占用（f16 / q8_0） |
|---|---|---|---|
| 32768 | ~5 GB | ~2.5 GB | ~15 GB / ~12 GB |
| 49152 | ~7.5 GB | ~3.8 GB | ~18 GB ❌ / ~14 GB ✅ |
| 65536 | ~10 GB | ~5 GB | ~20 GB ❌ / ~15 GB ✅ |

所以 16GB 卡上跑长上下文，**把 KV 缓存精度改成 q8_0**（「推理引擎 → KV 缓存精度」），精度几乎无损。

## 版本与发版

版本号以 `client/package.json` 为源，一条命令同步五处并打包：

```bash
cd client
npm run release:patch   # 0.3.0 → 0.3.1（修 bug）
npm run release:minor   # 0.3.0 → 0.4.0（加功能）
npm run release:major   # 0.3.0 → 1.0.0（不兼容变更）
```

会同步 `tauri.conf.json`、`Cargo.toml`、`package-lock.json` 与安装器条款，然后直接产出安装包。
发版后在 GitHub 创建对应 tag 的 Release 即可，应用端会自动发现。

## 目录结构

```
├── client/                 桌面端（Tauri 2 + React）
│   ├── src/                页面、组件、i18n、设计系统
│   ├── src-tauri/          Rust：进程托管、引擎安装、模型检索与下载、更新检查
│   └── scripts/            冒烟测试、版本递增、安装器与 README 素材生成
├── gateway/                网关（Node 22 + Express 5 + node:sqlite）
│   ├── src/                鉴权 / 配额 / 计量 / OpenAI 与 Anthropic 转发
│   └── test/               e2e 与 Anthropic 兼容测试
├── docs/                   README 品牌素材
├── models/                 GGUF 权重（不入库）
├── engine/                 内置引擎与 llama.cpp 源码（不入库）
└── data/                   SQLite、管理令牌、内部密钥（不入库）
```

## 开发与测试

```bash
# 网关 e2e（12 项）
cd gateway && node test/e2e.mjs

# Anthropic 兼容（10 项，需 API_KEY 环境变量）
cd client && node scripts/anthropic-smoke.mjs

# 客户端接口契约（12 项）
node scripts/smoke.mjs

# Markdown 解析（25 项）
node scripts/markdown-test.mjs

# 并发压测（4 并发，输出加速比）
node scripts/concurrency-test.mjs 4

# 网关超时/快速失败（不起真实后端，用假上游）
node scripts/gateway-timeout-test.mjs

# Rust 单元测试（9 项，含真实访问 Hugging Face 与 GitHub）
cd client/src-tauri && cargo test --lib
```

## 已知限制

- **安装包只含客户端**：网关需仓库中的 `gateway/` 且目标机已装 Node；后续会做成自带网关与运行时的独立安装包
- 推理后端必须只绑回环；局域网内网关是 HTTP 明文，请勿直接暴露公网
- RPM 限流计数在内存中，网关重启清零（日配额与用量是持久化的）
- 对话历史只保存在内存里，切换页面会丢失
- 显存占用较高：14B Q4 约 15.4 / 16 GB，与浏览器或游戏共存时偏紧
- 更新为「检查 + 下载安装包」，不做静默自动安装（需要代码签名与 updater 签名密钥）

## 致谢

内置推理引擎来自 [llama.cpp](https://github.com/ggml-org/llama.cpp)（MIT），模型文件版权归各自作者所有。

---

<div align="center"><sub>Aeback · 本地推理控制台</sub></div>
