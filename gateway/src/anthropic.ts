import crypto from 'node:crypto';
import type { Request, Response } from 'express';
import { config } from './config.js';
import { addUsage, getDailyUsage, logRequest } from './db.js';
import { checkRpm, modelAllowed, parseAllowedModels } from './auth.js';
import { UpstreamTimeoutError, upstreamFetch } from './upstream.js';

/**
 * Anthropic Messages API 兼容层。
 *
 * Claude Code 只会说 Anthropic Messages 协议，这里负责：
 *   Anthropic 请求 → OpenAI /v1/chat/completions → Anthropic 响应（普通 / SSE）
 * 鉴权、模型白名单、RPM、日配额与用量入库与 proxy.ts 保持同一套顺序。
 */

type JsonObject = Record<string, unknown>;

const UPSTREAM_BASE = config.upstream.replace(/\/+$/, '');

type AnthropicErrorType = 'invalid_request_error' | 'authentication_error' | 'rate_limit_error' | 'api_error';
type AnthropicStopReason = 'end_turn' | 'max_tokens' | 'stop_sequence' | 'tool_use';

interface TokenUsage {
  prompt_tokens: number;
  completion_tokens: number;
}

interface OpenAIToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
}

interface OpenAIMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content?: string | null;
  tool_calls?: OpenAIToolCall[];
  tool_call_id?: string;
}

interface OpenAITool {
  type: 'function';
  function: {
    name: string;
    description?: string;
    parameters: unknown;
  };
}

interface AnthropicTextBlock {
  type: 'text';
  text: string;
}

interface AnthropicToolUseBlock {
  type: 'tool_use';
  id: string;
  name: string;
  input: unknown;
}

type AnthropicContentBlock = AnthropicTextBlock | AnthropicToolUseBlock;

const isObject = (value: unknown): value is JsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Anthropic 风格的错误体；Claude Code 只会解析这种格式 */
function sendAnthropicError(res: Response, status: number, type: AnthropicErrorType, message: string): void {
  if (res.headersSent) return;
  res.status(status).json({ type: 'error', error: { type, message } });
}

function errorTypeForStatus(status: number): AnthropicErrorType {
  if (status === 401) return 'authentication_error';
  if (status === 429) return 'rate_limit_error';
  if (status >= 500) return 'api_error';
  return 'invalid_request_error';
}

function newMessageId(): string {
  return 'msg_' + crypto.randomBytes(12).toString('hex');
}

function newToolUseId(): string {
  return 'toolu_' + crypto.randomBytes(12).toString('hex');
}

/** 粗略 token 估算：中文按 1 字符≈0.7 token，英文按 4 字符≈1 token */
const CJK_RE = /[\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/;

function estimateTokens(text: string): number {
  if (text.length === 0) return 0;
  let cjk = 0;
  let other = 0;
  for (const ch of text) {
    if (CJK_RE.test(ch)) cjk++;
    else other++;
  }
  return Math.max(1, Math.ceil(cjk * 0.7 + other / 4));
}

/** 从 Anthropic 的 system 字段（字符串或文本块数组）提取纯文本 */
function extractSystemText(system: unknown): string {
  if (typeof system === 'string') return system;
  if (!Array.isArray(system)) return '';
  const parts: string[] = [];
  for (const block of system) {
    if (isObject(block) && block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text);
    }
  }
  return parts.join('\n');
}

/** tool_result 的 content 可能是字符串，也可能是文本块数组（图片直接忽略） */
function toolResultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (isObject(block) && block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text);
    }
  }
  return parts.join('\n');
}

function parseToolInput(raw: unknown): unknown {
  if (isObject(raw)) return raw;
  if (typeof raw !== 'string') return {};
  if (raw.trim().length === 0) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

/** 把 Anthropic messages 数组翻译成 OpenAI messages 数组 */
function translateMessages(rawMessages: unknown): OpenAIMessage[] {
  const out: OpenAIMessage[] = [];
  if (!Array.isArray(rawMessages)) return out;

  for (const raw of rawMessages) {
    if (!isObject(raw)) continue;
    const role = raw.role;
    const content = raw.content;

    if (role === 'user') {
      const textParts: string[] = [];
      const toolMessages: OpenAIMessage[] = [];

      if (typeof content === 'string') {
        textParts.push(content);
      } else if (Array.isArray(content)) {
        for (const block of content) {
          if (!isObject(block)) continue;
          switch (block.type) {
            case 'text':
              if (typeof block.text === 'string') textParts.push(block.text);
              break;
            case 'tool_result': {
              const toolUseId = typeof block.tool_use_id === 'string' ? block.tool_use_id : '';
              toolMessages.push({
                role: 'tool',
                tool_call_id: toolUseId,
                content: toolResultText(block.content),
              });
              break;
            }
            /* image：本地文本模型不支持，直接忽略且不报错 */
            default:
              break;
          }
        }
      }

      out.push(...toolMessages);
      if (textParts.length > 0 || toolMessages.length === 0) {
        out.push({ role: 'user', content: textParts.join('\n') });
      }
      continue;
    }

    if (role === 'assistant') {
      const textParts: string[] = [];
      const toolCalls: OpenAIToolCall[] = [];

      if (typeof content === 'string') {
        textParts.push(content);
      } else if (Array.isArray(content)) {
        for (const block of content) {
          if (!isObject(block)) continue;
          switch (block.type) {
            case 'text':
              if (typeof block.text === 'string') textParts.push(block.text);
              break;
            case 'tool_use': {
              const id = typeof block.id === 'string' && block.id.length > 0 ? block.id : newToolUseId();
              const name = typeof block.name === 'string' ? block.name : '';
              let args = '{}';
              try {
                args = JSON.stringify(block.input ?? {});
              } catch {
                args = '{}';
              }
              toolCalls.push({ id, type: 'function', function: { name, arguments: args } });
              break;
            }
            default:
              break;
          }
        }
      }

      const text = textParts.join('\n');
      if (toolCalls.length > 0) {
        out.push({ role: 'assistant', content: text.length > 0 ? text : null, tool_calls: toolCalls });
      } else {
        out.push({ role: 'assistant', content: text });
      }
    }
  }

  return out;
}

/** Anthropic tools → OpenAI tools */
function translateTools(tools: unknown): OpenAITool[] | undefined {
  if (!Array.isArray(tools)) return undefined;
  const out: OpenAITool[] = [];
  for (const tool of tools) {
    if (!isObject(tool)) continue;
    const name = typeof tool.name === 'string' ? tool.name : '';
    if (name.length === 0) continue;
    const fn: OpenAITool['function'] = {
      name,
      parameters: isObject(tool.input_schema) ? tool.input_schema : { type: 'object', properties: {} },
    };
    if (typeof tool.description === 'string') fn.description = tool.description;
    out.push({ type: 'function', function: fn });
  }
  return out.length > 0 ? out : undefined;
}

/** Anthropic tool_choice → OpenAI tool_choice */
function translateToolChoice(toolChoice: unknown): unknown {
  if (!isObject(toolChoice)) return undefined;
  switch (toolChoice.type) {
    case 'auto':
      return 'auto';
    case 'any':
      return 'required';
    case 'none':
      return 'none';
    case 'tool':
      return typeof toolChoice.name === 'string'
        ? { type: 'function', function: { name: toolChoice.name } }
        : undefined;
    default:
      return undefined;
  }
}

/** 收集用于 count_tokens / 兜底计量的提示文本 */
function collectPromptText(body: JsonObject): string {
  const parts: string[] = [];

  const system = extractSystemText(body.system);
  if (system.length > 0) parts.push(system);

  if (Array.isArray(body.messages)) {
    for (const message of body.messages) {
      if (!isObject(message)) continue;
      const content = message.content;
      if (typeof content === 'string') {
        parts.push(content);
        continue;
      }
      if (!Array.isArray(content)) continue;
      for (const block of content) {
        if (!isObject(block)) continue;
        switch (block.type) {
          case 'text':
            if (typeof block.text === 'string') parts.push(block.text);
            break;
          case 'tool_use': {
            const name = typeof block.name === 'string' ? block.name : '';
            let input = '';
            try {
              input = JSON.stringify(block.input ?? {});
            } catch {
              input = '';
            }
            parts.push(`${name} ${input}`);
            break;
          }
          case 'tool_result':
            parts.push(toolResultText(block.content));
            break;
          default:
            break;
        }
      }
    }
  }

  if (Array.isArray(body.tools)) {
    for (const tool of body.tools) {
      if (isObject(tool)) parts.push(JSON.stringify(tool));
    }
  }

  return parts.join('\n');
}

/** 从 OpenAI 响应里提取用量（标准 usage 优先，llama.cpp 的 timings 兜底） */
function extractUsage(payload: unknown): TokenUsage | null {
  if (!isObject(payload)) return null;

  const usage = payload.usage;
  if (isObject(usage) && typeof usage.prompt_tokens === 'number') {
    return {
      prompt_tokens: usage.prompt_tokens,
      completion_tokens: typeof usage.completion_tokens === 'number' ? usage.completion_tokens : 0,
    };
  }

  const timings = payload.timings;
  if (isObject(timings) && typeof timings.prompt_n === 'number') {
    return {
      prompt_tokens: timings.prompt_n,
      completion_tokens: typeof timings.predicted_n === 'number' ? timings.predicted_n : 0,
    };
  }
  return null;
}

function mapStopReason(finishReason: unknown, hasToolUse: boolean): AnthropicStopReason {
  if (finishReason === 'length') return 'max_tokens';
  if (finishReason === 'tool_calls' || finishReason === 'function_call' || hasToolUse) return 'tool_use';
  return 'end_turn';
}

/** OpenAI 非流式响应 → Anthropic message */
function toAnthropicMessage(
  payload: unknown,
  fallbackModel: string,
  inputTokensFallback: number,
): { message: Record<string, unknown>; usage: TokenUsage } {
  const root = isObject(payload) ? payload : {};
  const choices = Array.isArray(root.choices) ? root.choices : [];
  const choice = isObject(choices[0]) ? choices[0] : {};
  const message = isObject(choice.message) ? choice.message : {};
  const content: AnthropicContentBlock[] = [];

  const text = typeof message.content === 'string' ? message.content : '';
  if (text.length > 0) content.push({ type: 'text', text });

  const rawToolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
  for (const rawCall of rawToolCalls) {
    if (!isObject(rawCall)) continue;
    const fn = isObject(rawCall.function) ? rawCall.function : {};
    const name = typeof fn.name === 'string' ? fn.name : '';
    const id = typeof rawCall.id === 'string' && rawCall.id.length > 0 ? rawCall.id : newToolUseId();
    content.push({ type: 'tool_use', id, name, input: parseToolInput(fn.arguments) });
  }

  const hasToolUse = content.some((block) => block.type === 'tool_use');
  if (content.length === 0) content.push({ type: 'text', text: '' });

  const model = typeof root.model === 'string' && root.model.length > 0 ? root.model : fallbackModel;
  const found = extractUsage(root);
  const usage: TokenUsage = {
    prompt_tokens: found?.prompt_tokens ?? inputTokensFallback,
    completion_tokens:
      found?.completion_tokens ??
      estimateTokens(
        content.map((block) => (block.type === 'text' ? block.text : JSON.stringify(block.input))).join('\n'),
      ),
  };

  return {
    message: {
      id: newMessageId(),
      type: 'message',
      role: 'assistant',
      content,
      model,
      stop_reason: mapStopReason(choice.finish_reason, hasToolUse),
      stop_sequence: null,
      usage: { input_tokens: usage.prompt_tokens, output_tokens: usage.completion_tokens },
    },
    usage,
  };
}

/** 从上游错误响应里尽量抽出可读信息 */
function upstreamErrorMessage(text: string, status: number): string {
  try {
    const payload: unknown = JSON.parse(text);
    if (isObject(payload)) {
      const error = payload.error;
      if (typeof error === 'string' && error.length > 0) return error;
      if (isObject(error) && typeof error.message === 'string' && error.message.length > 0) return error.message;
      if (typeof payload.message === 'string' && payload.message.length > 0) return payload.message;
    }
  } catch {
    /* 非 JSON，落回原文 */
  }
  const trimmed = text.trim();
  return trimmed.length > 0 ? trimmed.slice(0, 500) : `Inference backend returned HTTP ${status}.`;
}

/** 预处理请求：翻译、参数收敛、thinking 开关、流式 usage 开关 */
function buildOpenAIRequest(body: JsonObject, req: Request): { body: JsonObject; promptText: string } {
  const promptText = collectPromptText(body);

  const messages = translateMessages(body.messages);
  const system = extractSystemText(body.system);
  if (system.length > 0) messages.unshift({ role: 'system', content: system });

  const rawMaxTokens = typeof body.max_tokens === 'number' && Number.isFinite(body.max_tokens) ? body.max_tokens : 0;
  const maxTokens = Math.min(rawMaxTokens > 0 ? Math.floor(rawMaxTokens) : config.maxTokensCap, config.maxTokensCap);

  const out: JsonObject = {
    model: body.model,
    messages,
    max_tokens: maxTokens,
  };

  if (typeof body.temperature === 'number') out.temperature = body.temperature;
  if (typeof body.top_p === 'number') out.top_p = body.top_p;
  if (Array.isArray(body.stop_sequences) && body.stop_sequences.length > 0) out.stop = body.stop_sequences;
  // 非 Anthropic 标准字段，代理层已有的 thinking 透传能力顺手保留
  if (typeof body.reasoning_effort === 'string') out.reasoning_effort = body.reasoning_effort;

  const tools = translateTools(body.tools);
  if (tools) out.tools = tools;

  const toolChoice = translateToolChoice(body.tool_choice);
  if (toolChoice !== undefined) out.tool_choice = toolChoice;

  if (body.stream === true) {
    out.stream = true;
    // 不注入这个，上游 SSE 流不会带 usage，计量永远是 0
    out.stream_options = { include_usage: true };
  }

  // 与 proxy.ts 一致：X-Thinking: off 关闭 Qwen3 思考过程
  if (req.header('x-thinking')?.toLowerCase() === 'off' && body.reasoning_effort === undefined) {
    out.reasoning_effort = 'none';
  }

  return { body: out, promptText };
}

/** /v1/messages 核心 handler */
export async function anthropicMessages(req: Request, res: Response): Promise<void> {
  const key = req.apiKey;
  if (!key) {
    sendAnthropicError(res, 401, 'authentication_error', 'API key missing.');
    return;
  }

  const body = (req.body ?? {}) as JsonObject;
  const model = typeof body.model === 'string' ? body.model : '';

  if (model.length === 0) {
    sendAnthropicError(res, 400, 'invalid_request_error', 'model is required.');
    return;
  }
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    sendAnthropicError(res, 400, 'invalid_request_error', 'messages must be a non-empty array.');
    return;
  }

  /* 1. 模型白名单 */
  const allowed = parseAllowedModels(key);
  if (!modelAllowed(allowed, model)) {
    sendAnthropicError(
      res,
      403,
      'invalid_request_error',
      `Model "${model}" is not permitted for this API key. Allowed: ${allowed.join(', ')}.`,
    );
    return;
  }

  /* 2. 每分钟请求数 */
  const rpm = checkRpm(key.id, key.rpm_limit);
  if (!rpm.ok) {
    res.setHeader('Retry-After', String(rpm.retryAfter));
    sendAnthropicError(
      res,
      429,
      'rate_limit_error',
      `Rate limit exceeded (${key.rpm_limit} req/min). Retry after ${rpm.retryAfter}s.`,
    );
    return;
  }

  /* 3. 每日 token 配额 */
  if (key.daily_token_quota > 0) {
    const used = getDailyUsage(key.id);
    const consumed = used.prompt_tokens + used.completion_tokens;
    if (consumed >= key.daily_token_quota) {
      sendAnthropicError(
        res,
        429,
        'rate_limit_error',
        `Daily token quota exhausted (${consumed}/${key.daily_token_quota}). Resets at 00:00 UTC.`,
      );
      return;
    }
  }

  const { body: openaiBody, promptText } = buildOpenAIRequest(body, req);
  const isStream = body.stream === true;
  const startedAt = Date.now();

  let upstream: globalThis.Response;
  try {
    upstream = await upstreamFetch(`${UPSTREAM_BASE}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${config.upstreamKey}`,
      },
      body: JSON.stringify(openaiBody),
    });
  } catch (err) {
    if (err instanceof UpstreamTimeoutError) {
      logRequest(key.id, model, 0, 0, 503, Date.now() - startedAt);
      sendAnthropicError(res, 503, 'api_error', err.message);
      return;
    }
    logRequest(key.id, model, 0, 0, 502, Date.now() - startedAt);
    sendAnthropicError(
      res,
      502,
      'api_error',
      `Inference backend unreachable at ${config.upstream}. Is the backend running? (${(err as Error).message})`,
    );
    return;
  }

  if (!upstream.ok) {
    const text = await upstream.text().catch(() => '');
    const message = upstreamErrorMessage(text, upstream.status);
    logRequest(key.id, model, 0, 0, upstream.status, Date.now() - startedAt);
    sendAnthropicError(res, upstream.status, errorTypeForStatus(upstream.status), message);
    return;
  }

  /* ---- 非流式 ---- */
  if (!isStream) {
    const text = await upstream.text();
    let payload: unknown;
    try {
      payload = JSON.parse(text);
    } catch {
      logRequest(key.id, model, 0, 0, 502, Date.now() - startedAt);
      sendAnthropicError(res, 502, 'api_error', 'Inference backend returned invalid JSON.');
      return;
    }

    const { message, usage } = toAnthropicMessage(payload, model, estimateTokens(promptText));
    res.status(upstream.status).json(message);
    addUsage(key.id, usage.prompt_tokens, usage.completion_tokens);
    logRequest(key.id, model, usage.prompt_tokens, usage.completion_tokens, upstream.status, Date.now() - startedAt);
    return;
  }

  /* ---- 流式：OpenAI SSE → Anthropic SSE ---- */
  if (!upstream.body) {
    logRequest(key.id, model, 0, 0, upstream.status, Date.now() - startedAt);
    sendAnthropicError(res, 502, 'api_error', 'Inference backend returned an empty stream.');
    return;
  }

  res.status(upstream.status);
  res.setHeader('content-type', 'text/event-stream; charset=utf-8');
  res.setHeader('cache-control', 'no-cache');
  res.setHeader('connection', 'keep-alive');
  res.setHeader('x-accel-buffering', 'no');
  res.flushHeaders?.();

  const sendEvent = (event: string, data: unknown): void => {
    if (res.writableEnded) return;
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  const messageId = newMessageId();
  let promptEstimate = estimateTokens(promptText);

  sendEvent('message_start', {
    type: 'message_start',
    message: {
      id: messageId,
      type: 'message',
      role: 'assistant',
      content: [],
      model,
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: promptEstimate, output_tokens: 0 },
    },
  });

  let nextBlockIndex = 0;
  let openBlock: { index: number; type: 'text' | 'thinking' | 'tool_use' } | null = null;
  let hasToolUse = false;
  let stopReason: AnthropicStopReason = 'end_turn';
  let usage: TokenUsage = { prompt_tokens: promptEstimate, completion_tokens: 0 };
  let outputText = '';
  let outputReasoning = '';
  let outputToolArgs = '';

  interface ToolBlockState {
    index: number;
    started: boolean;
    id: string;
    name: string;
    pendingArgs: string;
  }
  const toolBlocks = new Map<number, ToolBlockState>();

  const closeBlock = (): void => {
    if (!openBlock) return;
    sendEvent('content_block_stop', { type: 'content_block_stop', index: openBlock.index });
    openBlock = null;
  };

  const startBlock = (type: 'text' | 'thinking' | 'tool_use', contentBlock: unknown): number => {
    closeBlock();
    const index = nextBlockIndex++;
    sendEvent('content_block_start', { type: 'content_block_start', index, content_block: contentBlock });
    openBlock = { index, type };
    return index;
  };

  /** 同一类内容连续出现时复用当前块，类型切换则关闭旧块再开新块 */
  const ensureBlock = (type: 'text' | 'thinking', contentBlock: unknown): number => {
    if (openBlock && openBlock.type === type) return openBlock.index;
    return startBlock(type, contentBlock);
  };

  const emitToolCall = (rawCall: JsonObject): void => {
    const rawIndex = typeof rawCall.index === 'number' ? rawCall.index : toolBlocks.size;
    const fn = isObject(rawCall.function) ? rawCall.function : {};

    let state = toolBlocks.get(rawIndex);
    if (!state) {
      state = { index: -1, started: false, id: '', name: '', pendingArgs: '' };
      toolBlocks.set(rawIndex, state);
    }
    if (typeof rawCall.id === 'string' && rawCall.id.length > 0) state.id = rawCall.id;
    if (typeof fn.name === 'string' && fn.name.length > 0) state.name = fn.name;
    const args = typeof fn.arguments === 'string' ? fn.arguments : '';

    if (!state.started) {
      // 名字/ID 还没到就先把参数缓存起来，等到齐再开块
      if (state.id.length === 0 && state.name.length === 0) {
        state.pendingArgs += args;
        return;
      }
      state.started = true;
      state.index = startBlock('tool_use', {
        type: 'tool_use',
        id: state.id.length > 0 ? state.id : newToolUseId(),
        name: state.name,
        input: {},
      });
      hasToolUse = true;
      if (state.pendingArgs.length > 0) {
        outputToolArgs += state.pendingArgs;
        sendEvent('content_block_delta', {
          type: 'content_block_delta',
          index: state.index,
          delta: { type: 'input_json_delta', partial_json: state.pendingArgs },
        });
        state.pendingArgs = '';
      }
    } else if (!openBlock || openBlock.type !== 'tool_use' || openBlock.index !== state.index) {
      // 多工具参数交错时无法再回到已关闭的块，忽略迟到参数
      return;
    }

    if (args.length > 0) {
      outputToolArgs += args;
      sendEvent('content_block_delta', {
        type: 'content_block_delta',
        index: state.index,
        delta: { type: 'input_json_delta', partial_json: args },
      });
    }
  };

  const consumeChunk = (payload: JsonObject): void => {
    const foundUsage = extractUsage(payload);
    if (foundUsage) usage = foundUsage;

    const choices = Array.isArray(payload.choices) ? payload.choices : [];
    const choice = isObject(choices[0]) ? choices[0] : undefined;
    if (!choice) return;

    const delta = isObject(choice.delta) ? choice.delta : {};

    const reasoning =
      typeof delta.reasoning_content === 'string'
        ? delta.reasoning_content
        : typeof delta.reasoning === 'string'
          ? delta.reasoning
          : '';
    if (reasoning.length > 0) {
      const index = ensureBlock('thinking', { type: 'thinking', thinking: '' });
      outputReasoning += reasoning;
      sendEvent('content_block_delta', {
        type: 'content_block_delta',
        index,
        delta: { type: 'thinking_delta', thinking: reasoning },
      });
    }

    const text = typeof delta.content === 'string' ? delta.content : '';
    if (text.length > 0) {
      const index = ensureBlock('text', { type: 'text', text: '' });
      outputText += text;
      sendEvent('content_block_delta', {
        type: 'content_block_delta',
        index,
        delta: { type: 'text_delta', text },
      });
    }

    if (Array.isArray(delta.tool_calls)) {
      for (const rawCall of delta.tool_calls) {
        if (isObject(rawCall)) emitToolCall(rawCall);
      }
    }

    if (typeof choice.finish_reason === 'string') {
      stopReason = mapStopReason(choice.finish_reason, hasToolUse);
    }
  };

  const reader = upstream.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  const consumeLine = (raw: string): void => {
    const line = raw.trim();
    if (!line.startsWith('data:')) return;
    const data = line.slice(5).trim();
    if (data.length === 0 || data === '[DONE]') return;
    try {
      const payload: unknown = JSON.parse(data);
      if (isObject(payload)) consumeChunk(payload);
    } catch {
      /* 不完整或非 JSON 的块，忽略 */
    }
  };

  // 客户端提前断开时取消上游读取，避免继续空转
  req.on('close', () => {
    if (!res.writableEnded) void reader.cancel().catch(() => undefined);
  });

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let newline: number;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        consumeLine(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
      }
    }
    if (buffer.length > 0) consumeLine(buffer);

    // 兜底：如果工具块到最后都没拿到 ID/名字，也给它补一个完整块
    for (const state of toolBlocks.values()) {
      if (state.started) continue;
      const index = startBlock('tool_use', {
        type: 'tool_use',
        id: state.id.length > 0 ? state.id : newToolUseId(),
        name: state.name,
        input: {},
      });
      if (state.pendingArgs.length > 0) {
        outputToolArgs += state.pendingArgs;
        sendEvent('content_block_delta', {
          type: 'content_block_delta',
          index,
          delta: { type: 'input_json_delta', partial_json: state.pendingArgs },
        });
      }
      hasToolUse = true;
    }

    closeBlock();

    if (hasToolUse) stopReason = 'tool_use';
    if (!usage.prompt_tokens) usage.prompt_tokens = promptEstimate;
    if (!usage.completion_tokens) {
      usage.completion_tokens = estimateTokens(outputText + outputReasoning + outputToolArgs);
    }

    sendEvent('message_delta', {
      type: 'message_delta',
      delta: { stop_reason: stopReason, stop_sequence: null },
      usage: { output_tokens: usage.completion_tokens },
    });
    sendEvent('message_stop', { type: 'message_stop' });
  } catch {
    // 客户端提前断开或上游中断：尽量给客户端一个 Anthropic 错误事件
    sendEvent('error', { type: 'error', error: { type: 'api_error', message: 'Upstream stream interrupted.' } });
  } finally {
    if (!res.writableEnded) res.end();
    if (!usage.prompt_tokens) usage.prompt_tokens = promptEstimate;
    addUsage(key.id, usage.prompt_tokens, usage.completion_tokens);
    logRequest(key.id, model, usage.prompt_tokens, usage.completion_tokens, upstream.status, Date.now() - startedAt);
  }
}

/**
 * /v1/messages/count_tokens：优先用 llama.cpp 的 /tokenize，
 * 不可用（例如 Ollama）时按字符数估算。
 */
export async function anthropicCountTokens(req: Request, res: Response): Promise<void> {
  const key = req.apiKey;
  if (!key) {
    sendAnthropicError(res, 401, 'authentication_error', 'API key missing.');
    return;
  }

  const body = (req.body ?? {}) as JsonObject;
  const model = typeof body.model === 'string' ? body.model : '';

  if (model.length > 0) {
    const allowed = parseAllowedModels(key);
    if (!modelAllowed(allowed, model)) {
      sendAnthropicError(
        res,
        403,
        'invalid_request_error',
        `Model "${model}" is not permitted for this API key. Allowed: ${allowed.join(', ')}.`,
      );
      return;
    }
  }

  const text = collectPromptText(body);

  if (text.length > 0) {
    try {
      const upstream = await upstreamFetch(
        `${UPSTREAM_BASE}/tokenize`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${config.upstreamKey}`,
          },
          body: JSON.stringify({ content: text }),
          signal: AbortSignal.timeout(3000),
        },
        { retries: 0 },
      );
      if (upstream.ok) {
        const payload: unknown = await upstream.json();
        if (isObject(payload) && Array.isArray(payload.tokens) && payload.tokens.length > 0) {
          res.json({ input_tokens: payload.tokens.length });
          return;
        }
      }
    } catch {
      /* 上游没有 /tokenize（Ollama 就没），走本地估算 */
    }
  }

  res.json({ input_tokens: estimateTokens(text) });
}
