import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useAppStore } from '../store/app';
import { deriveAlias, useSystemStore } from '../store/system';
import { inTauri } from '../api/tauri';
import { ReasoningBlock } from '../components/ReasoningBlock';
import { MarkdownView } from '../components/Markdown';
import { SetupNotice } from '../components/SetupNotice';
import { DeltaParser, type StreamDelta } from '../lib/reasoning';
import { useT } from '../i18n';
import type { ChatMessage, ModelItem } from '../types';

interface UIMessage {
  id: number;
  role: 'user' | 'assistant';
  content: string;
  reasoning?: string;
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

const MAX_TEXTAREA = 200;

export function ChatPage({ models }: { models: ModelItem[] }) {
  const { config, client } = useAppStore();
  const t = useT();

  const [model, setModel] = useState('');
  const { localModels, switchModel, modelSwitching } = useSystemStore();
  /** 本地有但后端还没加载的 GGUF：供「切换模型」下拉使用 */
  const switchable = localModels.filter((m) => {
    const alias = deriveAlias(m.path);
    return !models.some((x) => x.id === alias);
  });
  const [temperature, setTemperature] = useState(0.7);
  const [maxTokens, setMaxTokens] = useState(8192);
  const [thinking, setThinking] = useState(true);
  const [showParams, setShowParams] = useState(false);
  const [messages, setMessages] = useState<UIMessage[]>([]);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const nextId = useRef(1);
  const abortRef = useRef<AbortController | null>(null);
  const endRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    if (models.length > 0 && !model) setModel(models[0].id);
  }, [models, model]);

  // 新消息/流式增量时跟随到底部
  useLayoutEffect(() => {
    endRef.current?.scrollIntoView({ block: 'end' });
  }, [messages]);

  // 输入框自适应高度
  useLayoutEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, MAX_TEXTAREA)}px`;
  }, [input]);

  const update = (id: number, patch: (m: UIMessage) => UIMessage) => {
    setMessages((prev) => prev.map((m) => (m.id === id ? patch(m) : m)));
  };

  const send = async () => {
    const text = input.trim();
    if (!text || busy) return;
    if (!config.apiKey.trim()) {
      setError(t('chat.errNoApiKey'));
      return;
    }
    if (!model) {
      setError(t('chat.errNoModel'));
      return;
    }

    setError('');
    setBusy(true);

    const userMsg: UIMessage = { id: nextId.current++, role: 'user', content: text };
    const assistantId = nextId.current++;
    const assistantMsg: UIMessage = {
      id: assistantId,
      role: 'assistant',
      content: '',
      reasoning: '',
      streaming: true,
    };
    const history: ChatMessage[] = [...messages, userMsg].map((m) => ({
      role: m.role,
      content: m.content,
    }));
    setMessages((prev) => [...prev, userMsg, assistantMsg]);
    setInput('');

    const controller = new AbortController();
    abortRef.current = controller;

    const parser = new DeltaParser();
    const append = (piece: StreamDelta) => {
      if (!piece.content && !piece.reasoning) return;
      update(assistantId, (m) => ({
        ...m,
        content: m.content + piece.content,
        reasoning: (m.reasoning ?? '') + piece.reasoning,
      }));
    };

    try {
      // 关思考时两套协议都带上：Ollama 认 reasoning_effort，llama.cpp 认 chat_template_kwargs
      const noThinking = !thinking;
      for await (const chunk of client.chatStream(
        {
          model,
          messages: history,
          temperature,
          max_tokens: maxTokens,
          ...(noThinking
            ? {
                reasoning_effort: 'none' as const,
                chat_template_kwargs: { enable_thinking: false },
              }
            : {}),
        },
        controller.signal,
      )) {
        const delta = chunk.choices[0]?.delta;
        if (delta) append(parser.push(delta));
      }
      append(parser.flush());
      update(assistantId, (m) => ({ ...m, streaming: false }));
    } catch (e) {
      if ((e as Error).name !== 'AbortError') setError((e as Error).message);
      update(assistantId, (m) => ({ ...m, streaming: false }));
    } finally {
      setBusy(false);
      abortRef.current = null;
      inputRef.current?.focus();
    }
  };

  const stop = () => abortRef.current?.abort();

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      // Ctrl/Cmd+Enter 也发送；纯 Enter 发送（Shift+Enter 换行）
      e.preventDefault();
      send();
    } else if (e.key === 'Escape' && busy) {
      e.preventDefault();
      stop();
    }
  };

  const copyMessage = async (m: UIMessage) => {
    await navigator.clipboard.writeText(m.content);
  };

  const lastAssistant = [...messages].reverse().find((m) => m.role === 'assistant');
  const tokens = estimateTokens(input);

  return (
    <div className="chat-card">
      {/* 顶部：模型与操作 */}
      <div className="chat-head">
        <div className="title">
          {t('chat.title')}
          <span>
            {messages.length > 0
              ? t('chat.msgCount', { count: messages.length })
              : t('chat.newSession')}
          </span>
        </div>
        <div className="tools">
          <select value={model} onChange={(e) => setModel(e.target.value)}>
            {models.length === 0 && <option value="">{t('chat.noModels')}</option>}
            {models.map((m) => (
              <option key={m.id} value={m.id}>
                {m.id}
              </option>
            ))}
          </select>
          {/* 切换本地模型：会重启后端并加载，选完自动刷新模型列表 */}
          {inTauri && switchable.length > 0 && (
            <select
              value=""
              disabled={busy || modelSwitching}
              title={t('chat.switchHint')}
              onChange={(e) => {
                if (e.target.value) void switchModel(e.target.value);
              }}
            >
              <option value="">
                {modelSwitching ? t('chat.switching') : t('chat.switchModel')}
              </option>
              {switchable.map((m) => (
                <option key={m.path} value={m.path}>
                  {m.fileName}
                </option>
              ))}
            </select>
          )}
          <button
            className="btn btn-ghost btn-sm"
            disabled={busy || messages.length === 0}
            onClick={() => setMessages([])}
          >
            {t('chat.clear')}
          </button>
        </div>
      </div>

      {/* 消息区 */}
      <div className="messages">
        {messages.length === 0 ? (
          <div className="empty">
            <div className="icon">◈</div>
            <div className="title">{t('chat.emptyTitle')}</div>
            <div className="desc">{t('chat.emptyDesc')}</div>
            {!config.apiKey && (
              <div style={{ marginTop: 18, maxWidth: 420, marginLeft: 'auto', marginRight: 'auto' }}>
                <SetupNotice need="key" />
              </div>
            )}
          </div>
        ) : (
          messages.map((m) => (
            <div key={m.id} className={`msg ${m.role}`}>
              <div className="msg-avatar">{m.role === 'user' ? t('chat.me') : 'AI'}</div>
              <div className="msg-body">
                {m.role === 'assistant' && m.reasoning && (
                  <ReasoningBlock reasoning={m.reasoning} isStreaming={Boolean(m.streaming)} />
                )}

                {m.role === 'assistant' ? (
                  m.content ? (
                    <div className="msg-md">
                      <MarkdownView source={m.content} />
                      {m.streaming && <span className="caret-blink" />}
                    </div>
                  ) : m.streaming ? (
                    <div className="muted">
                      <span className="spin">◌</span> {t('chat.generating')}
                    </div>
                  ) : null
                ) : (
                  <div className="msg-text">{m.content}</div>
                )}

                {m.role === 'assistant' && !m.streaming && m.content && (
                  <div className="msg-tools">
                    <button className="msg-tool" onClick={() => copyMessage(m)}>
                      {t('chat.copy')}
                    </button>
                    {m.id === lastAssistant?.id && (
                      <button
                        className="msg-tool"
                        onClick={() => {
                          setInput(messages.filter((x) => x.role === 'user').at(-1)?.content ?? '');
                          inputRef.current?.focus();
                        }}
                      >
                        {t('chat.edit')}
                      </button>
                    )}
                  </div>
                )}
              </div>
            </div>
          ))
        )}
        <div ref={endRef} />
      </div>

      {/* 输入区 */}
      <div className="composer-wrap">
        {showParams && (
          <div className="composer-params">
            <div>
              <label>{t('chat.temperature')}</label>
              <input
                type="number"
                min={0}
                max={2}
                step={0.1}
                value={temperature}
                onChange={(e) => setTemperature(Number(e.target.value))}
              />
            </div>
            <div>
              <label>{t('chat.maxTokens')}</label>
              <input
                type="number"
                min={64}
                max={8192}
                step={128}
                value={maxTokens}
                onChange={(e) => setMaxTokens(Number(e.target.value))}
              />
            </div>
          </div>
        )}

        {error && <div className="error" style={{ marginBottom: 8 }}>{error}</div>}

        <div className="composer">
          <textarea
            ref={inputRef}
            rows={1}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={onKeyDown}
            placeholder={t('chat.placeholder')}
            disabled={busy}
          />

          <div className="composer-bar">
            <button
              className={`chip ${thinking ? 'on' : ''}`}
              onClick={() => setThinking((v) => !v)}
              title={t('chat.thinkingTitle')}
            >
              <span className="dot" />
              {t('chat.thinking')}
            </button>

            <button
              className={`chip ${showParams ? 'on' : ''}`}
              onClick={() => setShowParams((v) => !v)}
              title={t('chat.paramsTitle')}
            >
              {t('chat.params')}
            </button>

            <span className="spacer" />

            <span className="composer-meta">
              {input.trim()
                ? t('chat.tokenEstimate', { count: tokens })
                : t(config.apiKey ? 'chat.ready' : 'chat.notConfigured')}
            </span>

            {busy ? (
              <button className="send-btn stop" onClick={stop} title={t('chat.stopTitle')}>
                <span>■</span> {t('chat.stop')}
              </button>
            ) : (
              <button
                className="send-btn"
                onClick={send}
                disabled={!input.trim()}
                title={t('chat.sendTitle')}
              >
                <span>↑</span> {t('chat.send')}
              </button>
            )}
          </div>
        </div>

        <div className="composer-hint">
          <span>
            <span className="kbd">Enter</span> {t('chat.send')}
          </span>
          <span>
            <span className="kbd">Shift</span> + <span className="kbd">Enter</span> {t('chat.kbdNewline')}
          </span>
          {busy && (
            <span>
              <span className="kbd">Esc</span> {t('chat.stop')}
            </span>
          )}
        </div>
      </div>
    </div>
  );
}
