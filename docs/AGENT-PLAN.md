# Aeback 智能体改造规划（Codex 式工作台）

> 目标：把现在的「对话」页升级成能**真正改代码**的本地智能体工作台：
> 左侧会话、中间对话与工具调用、右侧内置浏览器；可选择本地项目目录；全部数据本地存储。

## 0. 范围

**做**：会话管理、项目目录选择、工具调用（读写文件/搜索/执行命令）、内置浏览器分栏、变更预览与回滚、本地持久化。
**不做**（本轮）：多人协作、云端同步、插件市场、训练/微调。

## 1. 整体架构

```
┌──────────────────────────────────────────────────────────────┐
│ React 工作台                                                  │
│  ┌─────────┬───────────────────────┬──────────────────────┐  │
│  │ 会话列表 │ 对话 + 工具调用卡片     │ 内置浏览器（webview） │  │
│  └─────────┴───────────────────────┴──────────────────────┘  │
└──────────────┬───────────────────────────────┬───────────────┘
               │ IPC（Tauri command）           │ HTTP（网关 8088）
┌──────────────▼───────────────┐   ┌───────────▼──────────────┐
│ Rust Agent Runtime            │   │ 网关 → llama-server       │
│  · 工作区沙箱 / 文件读写       │   │  · 工具调用透传            │
│  · 命令执行 + 审批             │   │  · token 计量              │
│  · 快照与回滚                  │   │  · 多 slot 并发            │
│  · 搜索（ripgrep）             │   └──────────────────────────┘
│  · SQLite（会话/消息/工具记录）│
└──────────────────────────────┘
```

关键原则：**模型只负责决策，所有副作用（写文件、跑命令）都经过 Rust 侧的统一入口**，
这样权限、审计、回滚都有唯一实现点。

## 2. 本地存储

### 2.1 位置

| 数据 | 位置 | 说明 |
|---|---|---|
| 会话/消息/工具记录 | `%APPDATA%\com.lan-llm.client\agent.db` | 应用级 SQLite，用户卸载才会清 |
| 项目列表 | 同上 `projects` 表 | 只存路径，不复制代码 |
| 文件快照 | `%APPDATA%\com.lan-llm.client\snapshots\<convId>\<step>\` | 可回滚，定期清理（保留最近 50 步） |
| 项目约定文件 | `<项目根>\.aeback\AGENTS.md`（可选） | 项目级规则，随代码进 git |

> 不把会话塞进项目目录：同一个人可能在多个项目间切换，会话属于「用户」而非「项目」。
> 若项目需要团队共享规则，用 `.aeback/AGENTS.md`。

### 2.2 表结构

```sql
-- 项目（工作区）
CREATE TABLE projects (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  root_path   TEXT NOT NULL UNIQUE,
  created_at  INTEGER NOT NULL,
  last_opened INTEGER NOT NULL
);

-- 会话
CREATE TABLE conversations (
  id          TEXT PRIMARY KEY,
  project_id  TEXT REFERENCES projects(id) ON DELETE CASCADE,
  title       TEXT NOT NULL,
  model       TEXT,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  archived    INTEGER NOT NULL DEFAULT 0,
  total_tokens INTEGER NOT NULL DEFAULT 0
);

-- 消息（含工具调用与结果）
CREATE TABLE messages (
  id          TEXT PRIMARY KEY,
  conv_id     TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  role        TEXT NOT NULL,          -- system | user | assistant | tool
  content     TEXT NOT NULL,          -- 正文（markdown）
  reasoning   TEXT,                   -- 思考过程（Qwen3 reasoning_content）
  tool_calls  TEXT,                   -- JSON: [{id,name,arguments}]
  tool_call_id TEXT,                  -- role=tool 时对应调用
  tokens      INTEGER NOT NULL DEFAULT 0,
  created_at  INTEGER NOT NULL,
  seq         INTEGER NOT NULL
);
CREATE INDEX idx_messages_conv ON messages(conv_id, seq);

-- 工具执行审计（与 messages 分开，便于统计/回溯）
CREATE TABLE tool_runs (
  id          TEXT PRIMARY KEY,
  conv_id     TEXT NOT NULL,
  message_id  TEXT,
  tool        TEXT NOT NULL,
  arguments   TEXT NOT NULL,
  ok          INTEGER NOT NULL,
  output      TEXT,                   -- 截断后的输出（前 32KB）
  duration_ms INTEGER,
  approved_by TEXT,                   -- user / auto-policy
  started_at  INTEGER NOT NULL
);

-- 文件快照（用于回滚）
CREATE TABLE snapshots (
  id          TEXT PRIMARY KEY,
  conv_id     TEXT NOT NULL,
  step        INTEGER NOT NULL,
  path        TEXT NOT NULL,          -- 相对项目根
  before_hash TEXT,                   -- 写入前的 SHA-256，NULL = 新文件
  backup_path TEXT,                   -- 备份副本路径
  created_at  INTEGER NOT NULL
);
```

- 用 `node:sqlite`（网关已有）还是 Rust？**放 Rust**：会话读写不该经过网关，且 Rust 已有
  `rusqlite` 以外的选择——直接用 Windows 自带的 SQLite 动态库成本高，
  建议引入 `rusqlite`（bundled，~1MB）。备选：继续用 JSONL 文件（简单但查询差）。
- WAL 模式 + 单写连接；每次写操作在事务里，避免半条消息。
- 令牌类敏感数据（管理令牌）继续留在 `data/`，**不写进 agent.db**。

## 3. Agent 循环

### 3.1 协议

llama-server 已带 `--jinja`，支持 OpenAI 风格 `tools` + 流式 `delta.tool_calls`。
网关只需**透传** `tools`/`tool_choice`（当前会过滤未知字段，需要放行）。

```
用户输入 → 组装 messages(+系统提示) → POST /v1/chat/completions(tools=...)
   ↑                                        │
   │                             流式：正文 / reasoning / tool_calls
   │                                        ▼
   └── tool 结果回填 ◄── 执行工具（Rust，带审批）◄── 解析出一次或多次调用
```

- 单轮最多 `max_steps = 25`，超出提示用户「达到步数上限」。
- 每次工具执行后检查取消标记（用户点停止）。
- 工具结果统一截断（单次输出 ≤ 32KB，超出提示「已截断，用搜索缩小范围」）。

### 3.2 工具清单（第一版）

| 工具 | 参数 | 权限 |
|---|---|---|
| `list_dir` | path, depth | 自动 |
| `read_file` | path, offset?, limit? | 自动 |
| `search` | pattern, glob?, maxResults | 自动 |
| `write_file` | path, content | 需确认（可设自动） |
| `edit_file` | path, old_string, new_string | 需确认 |
| `apply_patch` | unified diff | 需确认 |
| `run_command` | command, args[], cwd?, timeoutMs | 需确认（危险命令强制确认） |
| `browser_open` | url | 自动（在右侧浏览器打开） |

> 刻意不做：任意脚本解释器、网络抓取（第一版先不开，避免数据外发）。

### 3.3 系统提示要点

- 项目根路径与目录树（限深 2 层，避免吃掉上下文）
- `.aeback/AGENTS.md` 若存在则注入
- 规则：改文件前先读；不要一次改太多；命令要可复现；不确定就问

## 4. 工具实现要点（Rust）

- **工作区沙箱**：所有路径 `canonicalize` 后必须以项目根为前缀；拒绝 `..` 逃逸、符号链接指向外部。
- **编码与换行**：读写保持 UTF-8，保留原文件换行风格（CRLF/LF）与 BOM 状态。
- **大文件保护**：>2MB 拒绝直接读，提示用 `search`。
- **搜索**：捆绑 `rg.exe`（~2.5MB）随安装包分发；找不到时退回纯 Rust 简单匹配。
- **命令执行**：`CREATE_NO_WINDOW`、超时（默认 120s）、输出上限、`cwd` 必须在项目内；
  维护「危险命令」名单（`format` `del /s` `rm -rf /` `reg delete` `shutdown` 等）强制二次确认。
- **快照**：写文件前复制原文件到 snapshots，记录 hash；提供「回滚到本步之前」。

## 5. 内置浏览器

| 方案 | 可行性 | 取舍 |
|---|---|---|
| **A. Tauri 多 webview 分栏**（`unstable` 特性） | 高 | 真实浏览器体验，可与 agent 联动（取 URL/截图/DOM）；需开启 unstable API，分栏尺寸由 Rust 控制 |
| B. 独立窗口 | 最高 | 实现最简单，但「分栏」体验差，需手动摆放 |
| C. `<iframe>` | 低 | 大多数站点用 `X-Frame-Options`/CSP 拒绝嵌入，基本不可用 |

**推荐 A**，Rust 侧创建第二个 webview 并定位在右侧面板，前端通过事件同步分割条位置。

功能：地址栏、前进/后退/刷新/DevTools、当前 URL 暴露给 agent（写进系统提示或按需注入）、
可选「把当前页面截图/DOM 给模型看」。

风险：多 webview 在部分机器上有渲染合成问题；需保留「退回独立窗口」开关。

## 6. 界面与交互

```
┌──────────┬─────────────────────────────┬──────────────────┐
│ 会话      │ 对话                         │ 浏览器            │
│ ＋新建    │  · 消息流（markdown+代码块）  │ [地址栏]          │
│ ▸ 项目名  │  · 工具调用卡片（可展开）     │ ┌──────────────┐ │
│   - 会话1 │  · diff 预览（红绿）          │ │  页面          │ │
│   - 会话2 │  · 审批条（允许/拒绝/总是）   │ └──────────────┘ │
│ 👁 浏览器  │ [输入框] @文件 / #命令        │                  │
└──────────┴─────────────────────────────┴──────────────────┘
```

- 会话列表按项目分组，支持重命名/归档/搜索。
- 「新建对话」默认沿用当前项目与模型。
- 工具卡片：名称、参数摘要、耗时、状态、输出折叠；写文件显示 diff。
- 审批：`允许一次 / 允许本会话内同类 / 拒绝`，可配置全局「自动批准只读」。
- 快捷键：`Ctrl+Enter` 发送、`Ctrl+K` 命令面板、`Ctrl+B` 收起浏览器、`Ctrl+Shift+N` 新会话。

## 7. 上下文管理

- 每轮记录 `tokens`；超过预算（默认上下文 60%）时：
  1. 保留系统提示 + 最近 6 轮；
  2. 更早的对话生成摘要（用小模型或同模型低温度）；
- 文件内容按需读取，不整目录塞进上下文；工具输出截断。
- 提供「压缩上下文」按钮与「已用 x% 」指示。

## 8. 里程碑

| 阶段 | 内容 | 预估 |
|---|---|---|
| **M1 骨架** | 三栏布局、会话 CRUD、项目选择、SQLite 落地、消息渲染复用现有 Markdown | 2–3 天 |
| **M2 工具** | 读写/搜索/命令 4 类工具、审批 UI、工具卡片、审计落库 | 3–4 天 |
| **M3 浏览器** | 多 webview 分栏、地址栏与导航、URL 共享给 agent | 2 天 |
| **M4 安全与回滚** | 快照/回滚、diff 预览、危险命令拦截、上下文压缩 | 2 天 |
| **M5 打磨** | 快捷键、批量审批、失败重试、导出会话 | 2 天 |

## 9. 依赖与风险

1. **模型能力**：工具调用依赖模型本身。Qwen3-14B 可用但多步规划偏弱；
   写代码建议 **Qwen3-Coder-30B-A3B**（MoE，Q4 约 17GB，需 32k 上下文 + q8 KV，16GB 卡偏紧）
   或 **Qwen3-14B** 起步验证链路。
2. **上下文**：多步工具调用很吃 token，建议 ctx ≥ 32768（q8 KV），并发降到 1–2。
3. **Tauri 多 webview**：处于 unstable API，需要评估当前版本稳定性，保留降级方案。
4. **命令执行安全**：默认全部需确认；自动批准必须显式开启并写明风险。
5. **磁盘**：快照会累积，需要定期清理策略（按会话保留最近 50 步）。

## 10. 附：现状核实（已实测）

| 项 | 结论 | 依据 |
|---|---|---|
| 引擎工具调用能力 | ✅ 原生支持 | `/props` 的 `chat_template_caps`：`supports_tools / supports_tool_calls / supports_parallel_tool_calls / supports_object_arguments` 全为 true |
| 引擎版本 | `b13146`，`--jinja` 已启用，模板内置 `<tool_call>` 处理 | `/props.chat_template` |
| 当前后端参数 | `n_ctx = 16384`，`total_slots = 2` | `/props.default_generation_settings` |
| 网关透传 `tools` | ✅ 已验证 | 实测请求带 `tools` + `tool_choice:auto`，响应 `finish_reason: tool_calls`，`message.tool_calls` 结构标准（`{id, type:function, function:{name, arguments}}`） |
| Rust 依赖 | 目前仅 `tauri` + `tauri-plugin-dialog` | 需新增 `rusqlite`（bundled）与捆绑 `rg.exe`（约 2.5MB） |

> 上下文提醒：当前 16384 / 2 slot 对多步工具调用偏小（每请求 8192）。
> 上 M2 前建议把上下文提到 32768 并配 q8 KV，并发降到 1–2。

## 11. 需要决策的点

1. **代码模型**：先用现有 Qwen3-14B 跑通，还是一起把 Qwen3-Coder-30B-A3B 加进模型广场并作为默认？
2. **命令执行默认策略**：全部需确认（安全）／ 只读自动（平衡）／ 全自动（快但危险）？
3. **浏览器形态**：接受开 unstable 多 webview 分栏，还是先做独立窗口保稳？
