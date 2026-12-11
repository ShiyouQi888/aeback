import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { open } from '@tauri-apps/plugin-dialog';
import { useAppStore } from '../store/app';
import { inTauri, native } from '../api/tauri';
import { agentNative, type AgentConversation, type AgentMessage, type AgentProject } from '../api/agent';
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
    '你是一个本地代码智能体，在用户选定的项目里阅读和理解代码，帮助用户完成任务。',
    `项目根目录：${project.rootPath}`,
    '可用工具（只读）：list_dir（列目录）、read_file（按行读文件，输出带行号）、search（关键词搜索）。',
    '规则：',
    '1. 需要看代码时先调用工具，不要凭空猜测文件内容或路径；',
    '2. 所有路径都使用相对项目根的路径，不要使用绝对路径，不要访问项目之外；',
    '3. 不要一次读大文件，先用 search 定位再用 read_file 看具体行；',
    '4. 本版本工具只读：不能修改文件。若需要修改，请给出文件名 + 具体改动位置与内容。',
    '5. 回答用中文，简洁、可执行，避免复述整段文件内容。',
  ].join('\n');
}

const TOOL_NAME: Record<string, string> = {
  list_dir: 'list_dir',
  read_file: 'read_file',
  search: 'search',
};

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
  const [browserUrl, setBrowserUrl] = useState('http://127.0.0.1:8088');
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [confirmId, setConfirmId] = useState<string | null>(null);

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
      setProjects(list);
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
        setConvs(list);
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
      return;
    }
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

  /* ---------------- 工具执行 ---------------- */

  const runTool = async (call: UiToolCall, root: string): Promise<string> => {
    let args: Record<string, unknown> = {};
    if (call.args.trim()) {
      args = JSON.parse(call.args) as Record<string, unknown>;
    }
    const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
    switch (call.name) {
      case 'list_dir':
        return agentNative.listDir(root, String(args.path ?? ''), num(args.depth));
      case 'read_file':
        return agentNative.readFile(
          root,
          String(args.path ?? ''),
          num(args.offset),
          num(args.limit),
        );
      case 'search':
        return agentNative.search(root, String(args.pattern ?? ''), num(args.maxResults));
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
            max_tokens: 2048,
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
            output = await runTool(call, project.rootPath);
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

  const stop = () => abortRef.current?.abort();

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void send();
    } else if (e.key === 'Escape' && busy) {
      e.preventDefault();
      stop();
    }
  };

  const openBrowser = () => {
    const url = browserUrl.trim();
    if (url) openExternal(url);
  };

  /* ---------------- 渲染 ---------------- */

  return (
    <div className={`agent-shell ${leftOpen ? '' : 'no-left'} ${rightOpen ? '' : 'no-right'}`}>
      {leftOpen && (
        <aside className="agent-side">
          <div className="agent-side-head">
            <span>{t('agent.projects')}</span>
            <button
              className="btn btn-ghost btn-sm"
              onClick={() => void addProject()}
              disabled={!inTauri}
              title={!inTauri ? t('agent.errBrowserMode') : t('agent.selectFolder')}
            >
              ＋{t('agent.selectFolder')}
            </button>
          </div>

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
            <button
              className="btn btn-ghost btn-sm"
              onClick={() => void newConv()}
              disabled={!inTauri || !projectId}
            >
              ＋{t('agent.newConv')}
            </button>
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
            {busy && (
              <span className="pill on">
                {t('agent.step', { step, max: MAX_STEPS })}
              </span>
            )}
          </div>
          <div className="agent-chat-tools">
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
                    <ToolOutput name={m.toolName ?? 'tool'} output={m.content} />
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
          </div>
          <div className="agent-browser-bar">
            <input
              value={browserUrl}
              placeholder={t('agent.browserUrl')}
              onChange={(e) => setBrowserUrl(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') openBrowser();
              }}
            />
            <button className="btn btn-ghost btn-sm" onClick={openBrowser}>
              {t('agent.openInWindow')}
            </button>
          </div>
          <div className="agent-browser-placeholder">
            <div className="agent-browser-frame" />
            <div className="muted">{t('agent.browserHint')}</div>
          </div>
        </aside>
      )}
    </div>
  );
}

/** 工具结果卡片：名称 + 可折叠输出 */
function ToolOutput({ name, output }: { name: string; output: string }) {
  const t = useT();
  return (
    <details className="agent-tool-output">
      <summary>
        <span className="agent-tool-call-name mono">{name}</span>
        <span className="muted">
          {output.length > 0 ? `${t('agent.toolOutput')} · ${output.split('\n').length} 行` : t('agent.toolNoOutput')}
        </span>
      </summary>
      <pre className="agent-tool-pre">{output || t('agent.toolNoOutput')}</pre>
    </details>
  );
}
