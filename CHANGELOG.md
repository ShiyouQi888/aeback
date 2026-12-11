# 更新日志

格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循语义化版本。

## [0.2.0] - 2026-12-11

首个公开版本。

### 新增

- **桌面端**（Tauri 2 + React，Windows）
  - 内置 llama.cpp 推理引擎：自动检测 / 下载（CUDA 13.5 构建）/ 启停，可切换外部 Ollama
  - 模型广场：22 条精选目录 + Hugging Face 在线检索，按本机显存给出可用性与速度估算，支持应用内下载（进度、取消、完成后刷新）
  - 对话：Markdown 渲染（代码块可复制）、Qwen3 思考过程折叠、输入框支持自适应高度 / token 估算 / 快捷键
  - API 密钥管理、用量统计、概览页服务控制与显存占用
  - 浅色 / 深色 / 跟随系统主题；中文 / English；侧边栏折叠
  - 安装器品牌化：自定义向导图片、双语与语言选择、安装范围选择
- **网关**（Node 22 + Express 5 + node:sqlite）
  - Anthropic `/v1/messages` 兼容层（Claude Code 可直接接入），支持流式、工具调用与思考块
  - 多租户密钥、RPM 限流、日 token 配额、按天计量与请求日志
- 工程
  - `bump-version.mjs` 同步五处版本号，`npm run release:patch|minor|major` 一键发版
  - 回归脚本：网关 e2e（12）、Anthropic 兼容（10）、客户端契约（12）、Markdown（25）、Rust 单元测试（5）

### 修复

- 启动时弹出命令行窗口、关掉它会退出应用（release 未声明 `windows_subsystem`）
- 未配置凭据时页面直接抛英文错误，改为引导到设置
- 页头 / 代码块 / 用量图在特定数据下的排版问题
- 模型广场首次实现会选错仓库（下到蒸馏版或变体），改为为每条目录钉死仓库

## 更早

0.1.0 为内部迭代版本，主要完成网关（OpenAI 兼容、密钥、配额、计量）与客户端骨架。
