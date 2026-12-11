import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { open } from '@tauri-apps/plugin-dialog';
import { useAppStore } from '../store/app';
import { useAgentUiStore } from '../store/agentUi';
import { inTauri, native } from '../api/tauri';
import { agentNative, type AgentArtifact, type AgentConversation, type AgentMessage, type AgentProject } from '../api/agent';
import { MarkdownView } from '../components/Markdown';
import { ReasoningBlock } from '../components/ReasoningBlock';
import { openExternal } from '../lib/openExternal';
import { useT } from '../i18n';
import type { ChatMessage, ModelItem, ToolCall, ToolDefinition } from '../types';

/** 单轮最多几步（工具调用回合） */
const MAX_STEPS = 12;

/** 只读工具定义：网关原样透传给 llama-server，模型据此发起 tool_call */
const TOOLS: ToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'list_dir',
      description:
        '列出项目内某个目录下的文件与子目录，会跳过 node_modules/.git/target/dist 等目录',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '相对项目根的目录路径，留空表示根目录' },
          depth: { type: 'integer', description: '递归深度 1-4，默认 2' },
        },
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: '按行读取项目内的文本文件，输出带行号；单个文件上限 2MB',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '相对项目根的文件路径' },
          offset: { type: 'integer', description: '起始行号，从 1 开始，默认 1' },
          limit: { type: 'integer', description: '最多返回多少行，默认 400，上限 2000' },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search',
      description: '在项目内按关键词搜索（不区分大小写），返回「文件:行号: 内容」',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: '要搜索的关键词或代码片段' },
          maxResults: { type: 'integer', description: '最多返回多少条，默认 80' },
        },
        required: ['pattern'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'write_file',
      description:
        '写入（覆盖）项目内的一个文件，会自动创建父目录。修改前应先用 read_file 看过原内容；需要精确改动时优先用 edit_file 而不是整体覆盖。' +
        '注意：单次 content 不要超过约 200 行（否则参数 JSON 可能被输出长度截断）——大文件请先写入开头骨架，再用 edit_file 分几次追加。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '相对项目根的文件路径' },
          content: { type: 'string', description: '完整的新文件内容（建议 ≤200 行）' },
        },
        required: ['path', 'content'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'edit_file',
      description:
        '把文件中的 old_string 替换成 new_string。old_string 必须在文件中唯一（否则需要更多上下文或设置 replace_all）',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '相对项目根的文件路径' },
          old_string: { type: 'string', description: '要替换的原文本（需精确匹配，含缩进）' },
          new_string: { type: 'string', description: '替换后的新文本' },
          replace_all: { type: 'boolean', description: '是否替换所有匹配，默认 false' },
        },
        required: ['path', 'old_string', 'new_string'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'run_command',
      description:
        '在项目目录内执行一个程序（如 git、npm、node、tsc）。一次只运行一个程序：不要使用管道、重定向、&&、通配符或 shell 语法，需要多步时多次调用',
      parameters: {
        type: 'object',
        properties: {
          program: { type: 'string', description: '程序名，如 git、npm、node' },
          args: {
            type: 'array',
            items: { type: 'string' },
            description: '参数数组，例如 ["status", "--short"]',
          },
          cwd: { type: 'string', description: '相对项目根的工作目录，默认项目根' },
          timeout_ms: { type: 'integer', description: '超时毫秒，默认 120000，上限 600000' },
        },
        required: ['program'],
      },
    },
  },
];

interface UiToolCall {
  id: string;
  name: string;
  args: string;
}

interface UiMessage {
  key: string;
  role: 'user' | 'assistant' | 'tool';
  content: string;
  reasoning?: string;
  toolCalls?: UiToolCall[];
  /** role=tool 时展示的工具名 */
  toolName?: string;
  toolCallId?: string;
  streaming?: boolean;
}

/** 粗略 token 估算：CJK 每字 1，拉丁每 4 字符 1 */
function estimateTokens(text: string): number {
  let cjk = 0;
  let other = 0;
  for (const ch of text) {
    if (/[\u3000-\u9fff\uff00-\uffef]/.test(ch)) cjk++;
    else other++;
  }
  return cjk + Math.ceil(other / 4);
}

function parseStoredToolCalls(raw: string | null): UiToolCall[] | undefined {
  if (!raw) return undefined;
  try {
    const arr = JSON.parse(raw) as ToolCall[];
    if (!Array.isArray(arr) || arr.length === 0) return undefined;
    return arr.map((c, i) => ({
      id: c.id || `call_${i}`,
      name: c.function?.name ?? '',
      args: c.function?.arguments ?? '{}',
    }));
  } catch {
    return undefined;
  }
}

/** 数据库行 → UI 消息（工具名从同会话的 assistant.tool_calls 反查） */
function rowsToUi(rows: AgentMessage[]): UiMessage[] {
  const nameById = new Map<string, string>();
  for (const row of rows) {
    const calls = parseStoredToolCalls(row.toolCalls);
    for (const c of calls ?? []) {
      if (c.id) nameById.set(c.id, c.name);
    }
  }
  return rows.map((row) => ({
    key: row.id,
    role: (row.role === 'tool' ? 'tool' : row.role === 'assistant' ? 'assistant' : 'user') as UiMessage['role'],
    content: row.content,
    reasoning: row.reasoning ?? undefined,
    toolCalls: parseStoredToolCalls(row.toolCalls),
    toolName: row.toolCallId ? nameById.get(row.toolCallId) : undefined,
    toolCallId: row.toolCallId ?? undefined,
  }));
}

/** UI 消息 → OpenAI 消息（保留工具调用链，供下一轮继续） */
function toApiHistory(messages: UiMessage[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (const m of messages) {
    if (m.role === 'user') {
      out.push({ role: 'user', content: m.content });
    } else if (m.role === 'assistant') {
      const calls = m.toolCalls?.map((c) => ({
        id: c.id,
        type: 'function' as const,
        function: { name: c.name, arguments: c.args },
      }));
      out.push({
        role: 'assistant',
        content: m.content,
        ...(calls && calls.length > 0 ? { tool_calls: calls } : {}),
      });
    } else if (m.role === 'tool') {
      out.push({
        role: 'tool',
        tool_call_id: m.toolCallId,
        content: m.content,
      });
    }
  }
  return out;
}

function systemPrompt(project: AgentProject): string {
  return [
    '你是一个本地代码智能体，在用户选定的项目里阅读、修改代码并执行命令，帮助用户完成任务。',
    `项目根目录：${project.rootPath}`,
    '可用工具：',
    '- list_dir：列目录；read_file：按行读文件（带行号）；search：关键词搜索；',
    '- write_file：覆盖写入整个文件；edit_file：把 old_string 替换成 new_string（推荐，改动小、可审查）；',
    '- run_command：执行一个程序（git / npm / node / tsc 等）。',
    '规则：',
    '1. 需要看代码时先调用工具，不要凭空猜测文件内容或路径；',
    '2. 所有路径都用相对项目根的路径，不要使用绝对路径，不要访问项目之外；',
    '3. 不要一次读大文件，先用 search 定位，再用 read_file 看具体行；',
    '4. 修改文件前必须先 read_file 看清原内容；小改动优先用 edit_file，不要动辄整体覆盖；',
    '5. old_string 要带足够上下文保证唯一，避免替换错位置；',
    '6. run_command 一次只运行一个程序，不要使用管道、重定向、&&、通配符等 shell 语法；需要多步时多次调用；',
    '7. 用户会审批你的写文件与执行命令操作；被拒绝时不要反复重试同一操作，应询问用户或换一种做法；',
    '8. 回答用中文，先说要做什么、做完说清改了什么，简洁可执行，不要复述整段文件内容。',
  ].join('\n');
}

const TOOL_NAME: Record<string, string> = {
  list_dir: 'list_dir',
  read_file: 'read_file',
  search: 'search',
  write_file: 'write_file',
  edit_file: 'edit_file',
  run_command: 'run_command',
};

/* ---------------- 审批策略 ---------------- */

type Policy = 'confirm-all' | 'read-auto' | 'auto';
/** 需要审批的类别：写入 / 编辑 / 命令 */
type ApprovalKind = 'write' | 'edit' | 'command';
type ApprovalDecision = 'deny' | 'once' | 'session';

const POLICY_STORAGE_KEY = 'aeback.agent.policy';

function loadPolicy(): Policy {
  try {
    const raw = localStorage.getItem(POLICY_STORAGE_KEY);
    if (raw === 'confirm-all' || raw === 'read-auto' || raw === 'auto') return raw;
  } catch {
    /* 忽略 */
  }
  return 'read-auto';
}

interface ApprovalRequest {
  kind: ApprovalKind;
  tool: string;
  /** 展示用摘要：文件相对路径或命令串 */
  summary: string;
  preview?: { relPath: string; added: number; removed: number; diff: string[]; truncated: boolean; exists: boolean };
  command?: { program: string; args: string[]; cwd?: string; dangerous: boolean; reason: string };
}

export function AgentPage({ models }: { models: ModelItem[] }) {
  const { config, client } = useAppStore();
  const t = useT();

  const [projects, setProjects] = useState<AgentProject[]>([]);
  const [projectId, setProjectId] = useState<string | null>(null);
  const [convs, setConvs] = useState<AgentConversation[]>([]);
  const [convId, setConvId] = useState<string | null>(null);
  const [messages, setMessages] = useState<UiMessage[]>([]);
  const [input, setInput] = useState('');
  const [model, setModel] = useState('');
  const [busy, setBusy] = useState(false);
  const [step, setStep] = useState(0);
  const [error, setError] = useState('');
  const [leftOpen, setLeftOpen] = useState(true);
  const [rightOpen, setRightOpen] = useState(true);
  /** 本会话写入过的文件（自动落库，来自 artifacts 表） */
  const [artifacts, setArtifacts] = useState<AgentArtifact[]>([]);
  const [browserUrl, setBrowserUrl] = useState('http://127.0.0.1:8088');
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [confirmId, setConfirmId] = useState<string | null>(null);
  /* M2：审批策略与待审批请求 */
  const [policy, setPolicy] = useState<Policy>(loadPolicy);
  const [approval, setApproval] = useState<ApprovalRequest | null>(null);
  const [notice, setNotice] = useState('');
  const approvalResolve = useRef<((d: ApprovalDecision) => void) | null>(null);
  const sessionAllowed = useRef<Set<ApprovalKind>>(new Set());

  const abortRef = useRef<AbortController | null>(null);
  const endRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);

  const project = useMemo(
    () => projects.find((p) => p.id === projectId) ?? null,
    [projects, projectId],
  );
  const conv = useMemo(() => convs.find((c) => c.id === convId) ?? null, [convs, convId]);

  useEffect(() => {
    if (models.length > 0 && !model) setModel(models[0].id);
  }, [models, model]);

  /* ---------------- 数据加载 ---------------- */

  const loadProjects = useCallback(async () => {
    if (!inTauri) return;
    try {
      const list = await agentNative.projectsList();
      // 内容没变就不要 setState：避免「拉数据 → 渲染 → 再拉数据」被放大成循环
      setProjects((prev) =>
        prev.length === list.length && prev.every((p, i) => p.id === list[i].id) ? prev : list,
      );
      setProjectId((prev) => prev ?? list[0]?.id ?? null);
    } catch (e) {
      setError(t('agent.errLoad', { detail: String(e) }));
    }
  }, [t]);

  const loadConvs = useCallback(
    async (pid: string | null) => {
      if (!inTauri) return;
      try {
        const list = await agentNative.convsList(pid);
        setConvs((prev) =>
          prev.length === list.length && prev.every((c, i) => c.id === list[i].id) ? prev : list,
        );
        setConvId((prev) => (prev && list.some((c) => c.id === prev) ? prev : list[0]?.id ?? null));
      } catch (e) {
        setError(t('agent.errLoad', { detail: String(e) }));
      }
    },
    [t],
  );

  useEffect(() => {
    void loadProjects();
  }, [loadProjects]);

  useEffect(() => {
    void loadConvs(projectId);
  }, [loadConvs, projectId]);

  useEffect(() => {
    if (!convId || !inTauri) {
      setMessages([]);
      setArtifacts([]);
      return;
    }
    void agentNative
      .artifactsList(convId)
      .then(setArtifacts)
      .catch(() => undefined);
    let cancelled = false;
    agentNative
      .messagesList(convId)
      .then((rows) => {
        if (!cancelled) setMessages(rowsToUi(rows));
      })
      .catch((e) => {
        if (!cancelled) setError(t('agent.errLoad', { detail: String(e) }));
      });
    return () => {
      cancelled = true;
    };
  }, [convId, t]);

  useLayoutEffect(() => {
    endRef.current?.scrollIntoView({ block: 'end' });
  }, [messages]);

  /* ---------------- 项目 / 会话操作 ---------------- */

  const addProject = async () => {
    if (!inTauri) {
      setError(t('agent.errBrowserMode'));
      return;
    }
    const picked = await open({ directory: true, multiple: false, title: t('agent.selectFolder') });
    const root = typeof picked === 'string' ? picked : Array.isArray(picked) ? picked[0] : null;
    if (!root) return;
    try {
      const name = root.split(/[\\/]/).filter(Boolean).pop() ?? root;
      const added = await agentNative.projectAdd(name, root);
      await loadProjects();
      setProjectId(added.id);
      setError('');
    } catch (e) {
      setError(t('agent.errLoad', { detail: String(e) }));
    }
  };

  const newConv = async () => {
    if (!inTauri) return;
    try {
      const created = await agentNative.convCreate(projectId, t('agent.newConv'), model || null);
      setConvs((prev) => [created, ...prev]);
      setConvId(created.id);
      setMessages([]);
      setError('');
    } catch (e) {
      setError(t('agent.errLoad', { detail: String(e) }));
    }
  };

  /** 主菜单「智能体 → 新建任务」发来的信号 */
  const newTaskTick = useAgentUiStore((s) => s.newTaskTick);
  const lastNewTaskTick = useRef(0);
  useEffect(() => {
    if (newTaskTick === lastNewTaskTick.current) return;
    lastNewTaskTick.current = newTaskTick;
    if (!inTauri) {
      setError(t('agent.errBrowserMode'));
      return;
    }
    if (!projectId) {
      setError(t('agent.needProjectFirst'));
      return;
    }
    void newConv();
    // newConv 依赖 projectId/model，随 tick 触发即可
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [newTaskTick]);

  const commitRename = async (target: AgentConversation) => {
    const title = renameDraft.trim();
    setRenamingId(null);
    if (!title || title === target.title) return;
    try {
      await agentNative.convRename(target.id, title);
      setConvs((prev) => prev.map((c) => (c.id === target.id ? { ...c, title } : c)));
    } catch (e) {
      setError(t('agent.errLoad', { detail: String(e) }));
    }
  };

  const removeConv = async (id: string) => {
    setConfirmId(null);
    try {
      await agentNative.convDelete(id);
      setConvs((prev) => prev.filter((c) => c.id !== id));
      if (convId === id) {
        setConvId(null);
        setMessages([]);
      }
    } catch (e) {
      setError(t('agent.errLoad', { detail: String(e) }));
    }
  };

  /* ---------------- 审批 ---------------- */

  const changePolicy = (next: Policy) => {
    setPolicy(next);
    try {
      localStorage.setItem(POLICY_STORAGE_KEY, next);
    } catch {
      /* 忽略存储失败 */
    }
  };

  const needApproval = (kind: ApprovalKind, dangerous = false): boolean => {
    if (dangerous) return true; // 危险命令不论策略都要确认
    if (policy === 'auto') return false;
    if (policy === 'confirm-all') return true;
    return !sessionAllowed.current.has(kind);
  };

  const askApproval = (req: ApprovalRequest): Promise<ApprovalDecision> =>
    new Promise((resolve) => {
      approvalResolve.current = resolve;
      setApproval(req);
    });

  const decide = (d: ApprovalDecision) => {
    const resolve = approvalResolve.current;
    const req = approval;
    approvalResolve.current = null;
    setApproval(null);
    if (d === 'session' && req) sessionAllowed.current.add(req.kind);
    resolve?.(d);
  };

  /* ---------------- 工具执行 ---------------- */

  const runTool = async (
    call: UiToolCall,
    root: string,
    conversation: string,
  ): Promise<string> => {
    let args: Record<string, unknown> = {};
    if (call.args.trim()) {
      try {
        args = JSON.parse(call.args) as Record<string, unknown>;
      } catch {
        // 常见原因：模型输出被 max_tokens 截断，JSON 停在字符串中间（"Unterminated string"）。
        // 这里必须把错误当作工具结果回填，让模型自己换个方式重试，而不是让整个循环崩掉。
        return JSON.stringify({
          error: '工具参数不是合法 JSON，通常是因为一次生成的内容太长被截断了。',
          hint: '请把内容拆小：大文件先 write_file 写骨架，再用 edit_file 分几次补全；或减少单次写入的行数。',
          receivedChars: call.args.length,
        });
      }
    }
    const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
    const str = (v: unknown) => (typeof v === 'string' ? v : '');

    switch (call.name) {
      case 'list_dir':
        return agentNative.listDir(root, str(args.path), num(args.depth));
      case 'read_file':
        return agentNative.readFile(root, str(args.path), num(args.offset), num(args.limit));
      case 'search':
        return agentNative.search(root, str(args.pattern), num(args.maxResults));

      case 'write_file': {
        const path = str(args.path);
        const content = str(args.content);
        // 先预览拿 diff，审批卡片要展示改动
        const preview = await agentNative.previewWrite(root, path, content);
        if (needApproval('write')) {
          const decision = await askApproval({
            kind: 'write',
            tool: 'write_file',
            summary: preview.relPath,
            preview: {
              relPath: preview.relPath,
              exists: preview.exists,
              added: preview.added,
              removed: preview.removed,
              diff: preview.diff,
              truncated: preview.truncated,
            },
          });
          if (decision === 'deny') return JSON.stringify({ error: '用户拒绝了该操作' });
        }
        const applied = await agentNative.applyWrite(conversation, root, path, content);
        return JSON.stringify({
          ok: true,
          tool: 'write_file',
          path: applied.relPath,
          added: preview.added,
          removed: preview.removed,
          bytes: applied.bytes,
          snapshotId: applied.snapshotId,
        });
      }

      case 'edit_file': {
        const path = str(args.path);
        const oldString = str(args.old_string);
        const newString = str(args.new_string);
        const replaceAll = args.replace_all === true;
        const preview = await agentNative.previewEdit(root, path, oldString, newString, replaceAll);
        if (needApproval('edit')) {
          const decision = await askApproval({
            kind: 'edit',
            tool: 'edit_file',
            summary: preview.relPath,
            preview: {
              relPath: preview.relPath,
              exists: preview.exists,
              added: preview.added,
              removed: preview.removed,
              diff: preview.diff,
              truncated: preview.truncated,
            },
          });
          if (decision === 'deny') return JSON.stringify({ error: '用户拒绝了该操作' });
        }
        const applied = await agentNative.applyEdit(
          conversation,
          root,
          path,
          oldString,
          newString,
          replaceAll,
        );
        return JSON.stringify({
          ok: true,
          tool: 'edit_file',
          path: applied.relPath,
          added: preview.added,
          removed: preview.removed,
          bytes: applied.bytes,
          snapshotId: applied.snapshotId,
        });
      }

      case 'run_command': {
        const program = str(args.program).trim();
        const list = Array.isArray(args.args) ? (args.args as unknown[]).map((a) => String(a)) : [];
        const cwd = str(args.cwd) || undefined;
        const timeoutMs = num(args.timeout_ms);
        const check = await agentNative.checkCommand(program, list);
        if (needApproval('command', check.dangerous)) {
          const decision = await askApproval({
            kind: 'command',
            tool: 'run_command',
            summary: [program, ...list].join(' '),
            command: {
              program,
              args: list,
              cwd,
              dangerous: check.dangerous,
              reason: check.reason,
            },
          });
          if (decision === 'deny') return JSON.stringify({ error: '用户拒绝了该操作' });
        }
        const res = await agentNative.runCommand(root, program, list, cwd, timeoutMs);
        return JSON.stringify({
          ok: res.exitCode === 0,
          tool: 'run_command',
          program,
          args: list,
          exitCode: res.exitCode,
          stdout: res.stdout,
          stderr: res.stderr,
          timedOut: res.timedOut,
          durationMs: res.durationMs,
          truncated: res.truncated,
        });
      }

      default:
        return `未知工具：${call.name}`;
    }
  };

  /* ---------------- Agent 循环 ---------------- */

  const send = async () => {
    const text = input.trim();
    if (!text || busy) return;
    if (!inTauri) {
      setError(t('agent.errBrowserMode'));
      return;
    }
    if (!config.apiKey.trim()) {
      setError(t('agent.errNoApiKey'));
      return;
    }
    if (!model) {
      setError(t('agent.errNoModel'));
      return;
    }
    if (!convId || !project) {
      setError(t('agent.errNoConv'));
      return;
    }

    setError('');
    setBusy(true);
    setStep(0);
    setInput('');

    const controller = new AbortController();
    abortRef.current = controller;

    try {
      // 1) 用户消息落库 + 上屏
      const userRow = await agentNative.messageAppend({
        convId,
        role: 'user',
        content: text,
        tokens: estimateTokens(text),
      });
      const userMsg: UiMessage = { key: userRow.id, role: 'user', content: text };
      let working: UiMessage[] = [...messages, userMsg];
      setMessages(working);

      // 1.5) 首条消息用内容当会话标题（否则列表里全是「新会话」）
      if (messages.length === 0) {
        const autoTitle = text.replace(/\s+/g, ' ').trim().slice(0, 24);
        if (autoTitle) {
          await agentNative
            .convRename(convId, autoTitle)
            .then(() => {
              setConvs((prev) =>
                prev.map((c) => (c.id === convId ? { ...c, title: autoTitle } : c)),
              );
            })
            .catch(() => undefined);
        }
      }

      // 2) 多步循环：模型 → 工具 → 观察 → 模型
      let steps = 0;
      for (let i = 1; i <= MAX_STEPS; i++) {
        if (controller.signal.aborted) break;
        steps = i;
        setStep(i);

        const streamKey = `stream-${Date.now()}-${i}`;
        setMessages((prev) => [
          ...prev,
          { key: streamKey, role: 'assistant', content: '', reasoning: '', streaming: true },
        ]);

        let content = '';
        let reasoning = '';
        const callMap = new Map<number, UiToolCall>();

        for await (const chunk of client.chatStream(
          {
            model,
            messages: [{ role: 'system', content: systemPrompt(project) }, ...toApiHistory(working)],
            tools: TOOLS,
            tool_choice: 'auto',
            temperature: 0.3,
            // 写文件时参数 JSON 可能很长；2048 容易把参数截断
            max_tokens: 4096,
          },
          controller.signal,
        )) {
          const delta = chunk.choices[0]?.delta;
          if (!delta) continue;
          if (delta.content) content += delta.content;
          const reasonPiece = delta.reasoning_content ?? delta.reasoning;
          if (reasonPiece) reasoning += reasonPiece;
          for (const piece of delta.tool_calls ?? []) {
            const idx = piece.index ?? 0;
            const current = callMap.get(idx) ?? { id: '', name: '', args: '' };
            if (piece.id) current.id = piece.id;
            if (piece.function?.name) current.name += piece.function.name;
            if (piece.function?.arguments) current.args += piece.function.arguments;
            callMap.set(idx, current);
          }
          setMessages((prev) =>
            prev.map((m) =>
              m.key === streamKey ? { ...m, content, reasoning, streaming: true } : m,
            ),
          );
        }

        const toolCalls: UiToolCall[] = [...callMap.entries()]
          .sort((a, b) => a[0] - b[0])
          .map(([idx, c]) => ({
            id: c.id || `call_${i}_${idx}`,
            name: c.name.trim(),
            args: c.args.trim() || '{}',
          }))
          .filter((c) => c.name.length > 0);

        setMessages((prev) =>
          prev.map((m) =>
            m.key === streamKey ? { ...m, content, reasoning, streaming: false, toolCalls } : m,
          ),
        );

        await agentNative.messageAppend({
          convId,
          role: 'assistant',
          content,
          reasoning: reasoning || null,
          toolCalls:
            toolCalls.length > 0
              ? JSON.stringify(
                  toolCalls.map((c) => ({
                    id: c.id,
                    type: 'function',
                    function: { name: c.name, arguments: c.args },
                  })),
                )
              : null,
          tokens: estimateTokens(content + reasoning),
        });

        const assistantMsg: UiMessage = {
          key: streamKey,
          role: 'assistant',
          content,
          reasoning,
          toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
        };
        working = [...working, assistantMsg];

        if (toolCalls.length === 0) break;

        // 3) 逐个执行工具，结果回填为 role=tool 消息
        for (const call of toolCalls) {
          if (controller.signal.aborted) break;
          let output: string;
          try {
            output = await runTool(call, project.rootPath, convId);
          } catch (e) {
            output = `工具执行失败：${e instanceof Error ? e.message : String(e)}`;
          }
          const toolRow = await agentNative.messageAppend({
            convId,
            role: 'tool',
            content: output,
            toolCallId: call.id,
            tokens: estimateTokens(output),
          });
          const toolMsg: UiMessage = {
            key: toolRow.id,
            role: 'tool',
            content: output,
            toolName: TOOL_NAME[call.name] ?? call.name,
            toolCallId: call.id,
          };
          working = [...working, toolMsg];
          setMessages(working);
        }
      }

      if (steps >= MAX_STEPS) {
        setError(t('agent.errStepLimit', { max: MAX_STEPS }));
      }
    } catch (e) {
      if ((e as Error).name !== 'AbortError') {
        setError(t('agent.errSend', { detail: e instanceof Error ? e.message : String(e) }));
      }
    } finally {
      // 中断时把还在流式的气泡收尾，避免一直显示"生成中"
      setMessages((prev) =>
        prev.some((m) => m.streaming)
          ? prev.map((m) => (m.streaming ? { ...m, streaming: false } : m))
          : prev,
      );
      setBusy(false);
      abortRef.current = null;
      void loadConvs(projectId);
      inputRef.current?.focus();
    }
  };

  const stop = () => {
    // 若正卡在审批上，先按「拒绝」放行，否则循环会永远等下去
    const pending = approvalResolve.current;
    if (pending) {
      approvalResolve.current = null;
      setApproval(null);
      pending('deny');
    }
    abortRef.current?.abort();
  };

  /** 回滚某次写入到执行前 */
  const rollback = async (snapshotId: string) => {
    try {
      const msg = await agentNative.rollback(snapshotId);
      setNotice(msg);
      setError('');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void send();
    } else if (e.key === 'Escape' && busy) {
      e.preventDefault();
      stop();
    }
  };

  const openInSystemBrowser = () => {
    const url = browserUrl.trim();
    if (url) openExternal(url);
  };

  /* ---------------- 内嵌浏览器（原生子 webview） ---------------- */

  const browserPaneRef = useRef<HTMLDivElement | null>(null);
  const [browserReady, setBrowserReady] = useState(false);
  const [browserError, setBrowserError] = useState('');

  /** 量出内容区矩形（CSS px = 逻辑像素），交给 Rust 摆位置 */
  const paneRect = useCallback(() => {
    const el = browserPaneRef.current;
    if (!el) return null;
    const r = el.getBoundingClientRect();
    if (r.width < 40 || r.height < 40) return null;
    return { x: r.left, y: r.top, w: r.width, h: r.height };
  }, []);

  const openInPane = useCallback(async () => {
    if (!inTauri) {
      setBrowserError(t('agent.errBrowserMode'));
      return;
    }
    const rect = paneRect();
    if (!rect) return;
    try {
      setBrowserError('');
      await native.browserShow(browserUrl.trim(), rect.x, rect.y, rect.w, rect.h);
      setBrowserReady(true);
    } catch (e) {
      setBrowserReady(false);
      setBrowserError(String(e));
    }
  }, [browserUrl, paneRect, t]);

  const browserAction = async (action: 'back' | 'forward' | 'reload') => {
    try {
      await native.browserAction(action);
    } catch (e) {
      setBrowserError(String(e));
    }
  };

  /* 右栏开合时创建/销毁；离开页面销毁，避免原生层浮在别的页面上 */
  useEffect(() => {
    if (!inTauri) return;
    if (!rightOpen) {
      setBrowserReady(false);
      void native.browserClose().catch(() => undefined);
      return;
    }
    // 等布局稳定后再量
    const timer = window.setTimeout(() => void openInPane(), 60);
    return () => {
      window.clearTimeout(timer);
    };
    // 只在右栏开合时触发；地址变化走 openInPane
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rightOpen]);

  useEffect(() => {
    return () => {
      // 组件卸载（切到别的 tab）时关闭原生 webview
      if (inTauri) void native.browserClose().catch(() => undefined);
    };
  }, []);

  /* 窗口/布局变化时同步矩形（原生覆盖层不会跟着 DOM 自动移动） */
  useEffect(() => {
    if (!inTauri || !rightOpen || !browserReady) return;
    let raf = 0;
    const sync = () => {
      if (raf) return;
      raf = window.requestAnimationFrame(() => {
        raf = 0;
        const rect = paneRect();
        if (rect) void native.browserBounds(rect.x, rect.y, rect.w, rect.h).catch(() => undefined);
      });
    };
    const el = browserPaneRef.current;
    const ro = el ? new ResizeObserver(sync) : null;
    if (el && ro) ro.observe(el);
    window.addEventListener('resize', sync);
    return () => {
      if (raf) window.cancelAnimationFrame(raf);
      ro?.disconnect();
      window.removeEventListener('resize', sync);
    };
  }, [rightOpen, browserReady, paneRect]);

  /* ---------------- 渲染 ---------------- */

  return (
    <div className={`agent-shell ${leftOpen ? '' : 'no-left'} ${rightOpen ? '' : 'no-right'}`}>
      {leftOpen && (
        <aside className="agent-side">
          <div className="agent-side-head">
            <span>{t('agent.projects')}</span>
            <button
              className="btn btn-primary btn-sm"
              onClick={() => void addProject()}
              disabled={!inTauri}
              title={!inTauri ? t('agent.errBrowserMode') : t('agent.selectFolder')}
            >
              ＋{t('agent.selectFolder')}
            </button>
          </div>
          {projects.length === 0 && (
            <div className="agent-side-hint muted">{t('agent.folderFirstHint')}</div>
          )}

          <select
            className="agent-select"
            value={projectId ?? ''}
            onChange={(e) => {
              setProjectId(e.target.value || null);
              setConvId(null);
            }}
          >
            <option value="">{t('agent.allProjects')}</option>
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>

          {project && (
            <button
              className="agent-project-path mono"
              onClick={() => void native.openPath(project.rootPath).catch(() => undefined)}
              title={t('agent.openFolder')}
            >
              {project.rootPath}
            </button>
          )}

          <div className="agent-side-head">
            <span>{t('agent.convs')}</span>
            <span className="muted" style={{ fontSize: 11 }}>
              {convs.length}
            </span>
          </div>

          <div className="agent-conv-list">
            {convs.length === 0 ? (
              <div className="agent-conv-empty">
                <div>{t('agent.emptyConvs')}</div>
                <div className="muted">{t('agent.emptyConvsHint')}</div>
              </div>
            ) : (
              convs.map((c) => (
                <div
                  key={c.id}
                  className={`agent-conv ${c.id === convId ? 'active' : ''}`}
                  onClick={() => setConvId(c.id)}
                >
                  {renamingId === c.id ? (
                    <input
                      className="agent-rename-input"
                      value={renameDraft}
                      autoFocus
                      onChange={(e) => setRenameDraft(e.target.value)}
                      onBlur={() => void commitRename(c)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') void commitRename(c);
                        if (e.key === 'Escape') setRenamingId(null);
                      }}
                    />
                  ) : (
                    <span
                      className="agent-conv-title"
                      onDoubleClick={() => {
                        setRenamingId(c.id);
                        setRenameDraft(c.title);
                      }}
                      title={c.title}
                    >
                      {c.title}
                    </span>
                  )}
                  <span className="agent-conv-tools">
                    <button
                      className="msg-tool"
                      title={t('agent.rename')}
                      onClick={(e) => {
                        e.stopPropagation();
                        setRenamingId(c.id);
                        setRenameDraft(c.title);
                      }}
                    >
                      ✎
                    </button>
                    <button
                      className="msg-tool"
                      title={confirmId === c.id ? t('agent.confirmDelete') : t('agent.delete')}
                      onClick={(e) => {
                        e.stopPropagation();
                        if (confirmId === c.id) void removeConv(c.id);
                        else setConfirmId(c.id);
                      }}
                    >
                      {confirmId === c.id ? '✓' : '🗑'}
                    </button>
                  </span>
                </div>
              ))
            )}
          </div>

          {/* 产物：本会话写过的代码 / Markdown 文件，自动落库 */}
          <div className="agent-side-head">
            <span>{t('agent.artifacts')}</span>
            <span className="muted" style={{ fontSize: 11 }}>
              {artifacts.length}
            </span>
          </div>
          <div className="agent-artifact-list">
            {artifacts.length === 0 ? (
              <div className="agent-side-hint muted">{t('agent.artifactsEmpty')}</div>
            ) : (
              artifacts.slice(0, 20).map((a) => (
                <div key={a.id} className="agent-artifact" title={a.path}>
                  <span className={`agent-artifact-kind ${a.kind}`}>{a.kind}</span>
                  <span className="agent-artifact-path mono">{a.path}</span>
                </div>
              ))
            )}
          </div>
        </aside>
      )}

      <section className="agent-chat">
        <div className="agent-chat-head">
          <button
            className="agent-icon-btn"
            onClick={() => setLeftOpen((v) => !v)}
            title={t('agent.collapseLeft')}
          >
            ☰
          </button>
          <div className="agent-chat-title">
            <strong>{conv?.title ?? t('agent.title')}</strong>
            {project && (
              <span className="agent-head-path muted mono" title={project.rootPath}>
                {project.rootPath}
              </span>
            )}
            {busy && (
              <span className="pill on">
                {t('agent.step', { step, max: MAX_STEPS })}
              </span>
            )}
          </div>
          <div className="agent-chat-tools">
            <select
              className="agent-policy"
              value={policy}
              onChange={(e) => changePolicy(e.target.value as Policy)}
              title={t('agent.policyHint')}
            >
              <option value="confirm-all">{t('agent.policyConfirmAll')}</option>
              <option value="read-auto">{t('agent.policyReadAuto')}</option>
              <option value="auto">{t('agent.policyAuto')}</option>
            </select>
            <select value={model} onChange={(e) => setModel(e.target.value)}>
              {models.length === 0 && <option value="">{t('agent.errNoModel')}</option>}
              {models.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.id}
                </option>
              ))}
            </select>
            <button
              className="agent-icon-btn"
              onClick={() => setRightOpen((v) => !v)}
              title={rightOpen ? t('agent.collapseRight') : t('agent.expandRight')}
            >
              ◫
            </button>
          </div>
        </div>

        {error && <div className="error agent-error">{error}</div>}
        {notice && <div className="notice ok agent-notice">{notice}</div>}

        <div className="agent-messages">
          {messages.length === 0 ? (
            <div className="empty">
              <div className="icon">◈</div>
              <div className="title">{t('agent.emptyTitle')}</div>
              <div className="desc">
                {project ? t('agent.emptyDesc') : t('agent.pickProjectFirst')}
              </div>
            </div>
          ) : (
            messages.map((m) => (
              <div key={m.key} className={`msg ${m.role}`}>
                <div className="msg-avatar">
                  {m.role === 'user' ? t('agent.you') : m.role === 'tool' ? '⚙' : 'AI'}
                </div>
                <div className="msg-body">
                  {m.role === 'assistant' && m.reasoning && (
                    <ReasoningBlock reasoning={m.reasoning} isStreaming={Boolean(m.streaming)} />
                  )}
                  {m.role === 'tool' ? (
                    <ToolOutput
                      name={m.toolName ?? 'tool'}
                      output={m.content}
                      onRollback={(id) => void rollback(id)}
                    />
                  ) : m.content ? (
                    <div className="msg-md">
                      <MarkdownView source={m.content} />
                    </div>
                  ) : m.streaming ? (
                    <div className="muted">{t('agent.streaming')}…</div>
                  ) : null}
                  {m.toolCalls && m.toolCalls.length > 0 && (
                    <div className="agent-tool-calls">
                      {m.toolCalls.map((c) => (
                        <div key={c.id} className="agent-tool-call">
                          <span className="agent-tool-call-name mono">{c.name}</span>
                          <span className="agent-tool-call-args mono" title={c.args}>
                            {c.args.length > 90 ? `${c.args.slice(0, 90)}…` : c.args}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            ))
          )}
          <div ref={endRef} />
        </div>

        {approval && <ApprovalCard req={approval} onDecide={decide} />}

        <div className="composer-wrap">
          <div className="composer">
            <textarea
              ref={inputRef}
              value={input}
              placeholder={t('agent.placeholder')}
              rows={1}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={onKeyDown}
              disabled={!convId}
            />
            <div className="composer-bar">
              <div className="composer-meta">
                <span className="muted">
                  {project ? project.rootPath.split(/[\\/]/).filter(Boolean).pop() : t('agent.noProject')}
                </span>
                {error === '' && busy && <span className="muted">{t('agent.thinking')}…</span>}
              </div>
              <div className="spacer" />
              {busy ? (
                <button className="btn btn-ghost btn-sm" onClick={stop}>
                  {t('agent.stop')}
                </button>
              ) : (
                <button
                  className="btn btn-primary btn-sm"
                  onClick={() => void send()}
                  disabled={!input.trim() || !convId}
                >
                  {t('agent.send')}
                </button>
              )}
            </div>
          </div>
        </div>
      </section>

      {rightOpen && (
        <aside className="agent-browser">
          <div className="agent-side-head">
            <span>{t('agent.browser')}</span>
            <button
              className="btn btn-ghost btn-sm"
              onClick={openInSystemBrowser}
              title={t('agent.browserOpenSystem')}
            >
              ↗
            </button>
          </div>
          <div className="agent-browser-bar">
            <button
              className="agent-icon-btn"
              onClick={() => void browserAction('back')}
              disabled={!browserReady}
              title={t('agent.browserBack')}
            >
              ←
            </button>
            <button
              className="agent-icon-btn"
              onClick={() => void browserAction('forward')}
              disabled={!browserReady}
              title={t('agent.browserForward')}
            >
              →
            </button>
            <button
              className="agent-icon-btn"
              onClick={() => void browserAction('reload')}
              disabled={!browserReady}
              title={t('agent.browserReload')}
            >
              ⟳
            </button>
            <input
              value={browserUrl}
              placeholder={t('agent.browserUrl')}
              onChange={(e) => setBrowserUrl(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void openInPane();
              }}
            />
            <button className="btn btn-ghost btn-sm" onClick={() => void openInPane()}>
              {t('agent.browserGo')}
            </button>
            <button
              className="agent-icon-btn"
              onClick={() => void native.browserDevtools().catch(() => undefined)}
              disabled={!browserReady}
              title={t('agent.devTools')}
            >
              ⚙
            </button>
          </div>

          {/* 这个 div 只用来量矩形：真正的页面由原生子 webview 盖在上面 */}
          <div ref={browserPaneRef} className="agent-browser-view" />

          {browserError && (
            <div className="agent-browser-error">
              <div className="muted">{browserError}</div>
              <button className="btn btn-ghost btn-sm" onClick={openInSystemBrowser}>
                {t('agent.browserOpenSystem')}
              </button>
            </div>
          )}
        </aside>
      )}
    </div>
  );
}

/** 审批卡片：写入/编辑显示 diff，命令显示程序与危险提示 */
function ApprovalCard({
  req,
  onDecide,
}: {
  req: ApprovalRequest;
  onDecide: (d: ApprovalDecision) => void;
}) {
  const t = useT();
  const dangerous = req.command?.dangerous === true;
  return (
    <div className={`agent-approval ${dangerous ? 'danger' : ''}`}>
      <div className="agent-approval-head">
        <span className="agent-approval-badge">
          {req.kind === 'command' ? t('agent.approvalCommand') : t('agent.approvalWrite')}
        </span>
        <span className="agent-approval-summary mono" title={req.summary}>
          {req.summary}
        </span>
        {req.preview && (
          <span className="agent-approval-meta">
            <span className="agent-add">+{req.preview.added}</span>
            <span className="agent-del">-{req.preview.removed}</span>
          </span>
        )}
      </div>

      {req.preview && (
        <div className="agent-diff">
          {req.preview.diff.length === 0 ? (
            <div className="agent-diff-line muted">{t('agent.diffEmpty')}</div>
          ) : (
            req.preview.diff.map((line, i) => (
              <div
                key={i}
                className={`agent-diff-line ${
                  line.startsWith('+') ? 'add' : line.startsWith('-') ? 'del' : ''
                }`}
              >
                {line}
              </div>
            ))
          )}
        </div>
      )}

      {req.command && (
        <div className="agent-approval-cmd">
          <pre className="agent-tool-pre">
            {req.command.program} {req.command.args.join(' ')}
          </pre>
          {req.command.cwd && (
            <div className="muted">
              cwd: <span className="mono">{req.command.cwd}</span>
            </div>
          )}
          {dangerous && (
            <div className="agent-danger">
              ⚠ {t('agent.dangerWarning')}
              {req.command.reason ? `：${req.command.reason}` : ''}
            </div>
          )}
        </div>
      )}

      <div className="agent-approval-actions">
        <button className="btn btn-ghost btn-sm" onClick={() => onDecide('deny')}>
          {t('agent.deny')}
        </button>
        <button className="btn btn-ghost btn-sm" onClick={() => onDecide('session')}>
          {t('agent.allowSession')}
        </button>
        <button className="btn btn-primary btn-sm" onClick={() => onDecide('once')}>
          {t('agent.allowOnce')}
        </button>
      </div>
    </div>
  );
}

/** 工具结果卡片：按结构化输出分流成 写入 / 命令 / 纯文本 三种 */
function ToolOutput({
  name,
  output,
  onRollback,
}: {
  name: string;
  output: string;
  onRollback?: (snapshotId: string) => void;
}) {
  const t = useT();
  const payload = useMemo<Record<string, unknown> | null>(() => {
    if (!output.startsWith('{')) return null;
    try {
      const value = JSON.parse(output) as unknown;
      return typeof value === 'object' && value !== null
        ? (value as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }, [output]);

  // 写入 / 编辑成功：文件 + 增删行 + 回滚
  if (payload && typeof payload.snapshotId === 'string') {
    return (
      <div className="agent-write-card">
        <div className="agent-write-head">
          <span className="agent-tool-call-name mono">{String(payload.path ?? name)}</span>
          <span className="agent-add">+{Number(payload.added ?? 0)}</span>
          <span className="agent-del">-{Number(payload.removed ?? 0)}</span>
          {onRollback && (
            <button
              className="btn btn-ghost btn-sm"
              onClick={() => onRollback(String(payload.snapshotId))}
            >
              {t('agent.rollback')}
            </button>
          )}
        </div>
      </div>
    );
  }

  // 命令结果：退出码 + 耗时 + stdout/stderr
  if (payload && 'exitCode' in payload) {
    const code = payload.exitCode as number | null;
    const stdout = String(payload.stdout ?? '');
    const stderr = String(payload.stderr ?? '');
    const duration = Number(payload.durationMs ?? 0);
    const timedOut = payload.timedOut === true;
    const program = String(payload.program ?? name);
    return (
      <details className="agent-tool-output" open={code !== 0 || timedOut}>
        <summary>
          <span className="agent-tool-call-name mono">{program}</span>
          <span className={code === 0 ? 'pill on' : 'pill neutral'}>
            {t('agent.exitCode', { code: code === null ? '—' : code })}
          </span>
          <span className="muted">{(duration / 1000).toFixed(1)}s</span>
          {timedOut && <span className="agent-danger">{t('agent.cmdTimeout')}</span>}
        </summary>
        {stdout && <pre className="agent-tool-pre">{stdout}</pre>}
        {stderr && <pre className="agent-tool-pre agent-stderr">{stderr}</pre>}
        {!stdout && !stderr && <div className="muted agent-tool-blank">{t('agent.toolNoOutput')}</div>}
      </details>
    );
  }

  // 纯文本（只读工具、错误信息等）
  const isError = payload && typeof payload.error === 'string';
  return (
    <details className="agent-tool-output" open={Boolean(isError)}>
      <summary>
        <span className="agent-tool-call-name mono">{name}</span>
        <span className="muted">
          {output.length > 0
            ? `${t('agent.toolOutput')} · ${output.split('\n').length} 行`
            : t('agent.toolNoOutput')}
        </span>
      </summary>
      <pre className="agent-tool-pre">{output || t('agent.toolNoOutput')}</pre>
    </details>
  );
}
