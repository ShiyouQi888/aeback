import type { Request, Response } from 'express';
import { config } from './config.js';
import { addUsage, getDailyUsage, logRequest } from './db.js';
import { checkRpm, modelAllowed, parseAllowedModels } from './auth.js';
import { UpstreamTimeoutError, upstreamFetch } from './upstream.js';

interface TokenUsage {
  prompt_tokens: number;
  completion_tokens: number;
}

const EMPTY_USAGE: TokenUsage = { prompt_tokens: 0, completion_tokens: 0 };

function sendError(
  res: Response,
  status: number,
  message: string,
  code: string,
  type = 'invalid_request_error',
): void {
  res.status(status).json({ error: { message, type, code } });
}

/**
 * 从单个 SSE data 载荷里提取用量。
 * 优先用标准 usage；llama.cpp 若未回 usage，则退化到其特有的 timings 字段。
 */
function extractUsage(payload: unknown): TokenUsage | null {
  if (typeof payload !== 'object' || payload === null) return null;
  const obj = payload as Record<string, unknown>;

  const usage = obj.usage as Record<string, unknown> | undefined;
  if (usage && typeof usage.prompt_tokens === 'number') {
    return {
      prompt_tokens: usage.prompt_tokens,
      completion_tokens: typeof usage.completion_tokens === 'number' ? usage.completion_tokens : 0,
    };
  }

  const timings = obj.timings as Record<string, unknown> | undefined;
  if (timings && typeof timings.prompt_n === 'number') {
    return {
      prompt_tokens: timings.prompt_n,
      completion_tokens: typeof timings.predicted_n === 'number' ? timings.predicted_n : 0,
    };
  }
  return null;
}

/** 核心转发：鉴权已在中间件完成，这里做配额校验与用量计量 */
export async function proxyToUpstream(req: Request, res: Response): Promise<void> {
  const key = req.apiKey;
  if (!key) {
    sendError(res, 401, 'API key missing.', 'missing_api_key');
    return;
  }

  const body = (req.body ?? {}) as Record<string, unknown>;
  const model = typeof body.model === 'string' ? body.model : '';

  /* 1. 模型白名单 */
  const allowed = parseAllowedModels(key);
  if (model.length > 0 && !modelAllowed(allowed, model)) {
    sendError(
      res,
      403,
      `Model "${model}" is not permitted for this API key. Allowed: ${allowed.join(', ')}.`,
      'model_not_allowed',
    );
    return;
  }

  /* 2. 每分钟请求数 */
  const rpm = checkRpm(key.id, key.rpm_limit);
  if (!rpm.ok) {
    res.setHeader('Retry-After', String(rpm.retryAfter));
    sendError(
      res,
      429,
      `Rate limit exceeded (${key.rpm_limit} req/min). Retry after ${rpm.retryAfter}s.`,
      'rate_limit_exceeded',
    );
    return;
  }

  /* 3. 每日 token 配额 */
  if (key.daily_token_quota > 0) {
    const used = getDailyUsage(key.id);
    const consumed = used.prompt_tokens + used.completion_tokens;
    if (consumed >= key.daily_token_quota) {
      sendError(
        res,
        429,
        `Daily token quota exhausted (${consumed}/${key.daily_token_quota}). Resets at 00:00 UTC.`,
        'quota_exceeded',
      );
      return;
    }
  }

  /* 4. 收敛输出长度，避免单次请求吃满显存 */
  if (typeof body.max_tokens === 'number' && body.max_tokens > config.maxTokensCap) {
    body.max_tokens = config.maxTokensCap;
  }

  /*
   * 便捷开关：客户端传 X-Thinking: off 即可关闭 Qwen3 的思考过程。
   * 注意不是 think:false —— Ollama 的 /v1 兼容层只认 reasoning_effort。
   */
  if (req.header('x-thinking')?.toLowerCase() === 'off' && body.reasoning_effort === undefined) {
    body.reasoning_effort = 'none';
  }

  const isStream = body.stream === true;
  if (isStream) {
    // 关键：不注入这个，上游 SSE 流不会带 usage，计量永远是 0
    const opts = (body.stream_options ?? {}) as Record<string, unknown>;
    body.stream_options = { ...opts, include_usage: true };
  }

  const startedAt = Date.now();
  const target = config.upstream + req.originalUrl;

  let upstream: globalThis.Response;
  try {
    upstream = await upstreamFetch(target, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${config.upstreamKey}`,
      },
      body: JSON.stringify(body),
    });
  } catch (err) {
    logRequest(key.id, model, 0, 0, 503, Date.now() - startedAt);
    if (err instanceof UpstreamTimeoutError) {
      sendError(
        res,
        503,
        `${err.message}。可以在「推理引擎」页调高并发数（slot），或稍后重试。`,
        'backend_busy',
        'api_error',
      );
      return;
    }
    sendError(
      res,
      502,
      `Inference backend unreachable at ${config.upstream}. Is llama-server running? (${(err as Error).message})`,
      'upstream_unavailable',
      'api_error',
    );
    return;
  }

  res.status(upstream.status);
  const contentType = upstream.headers.get('content-type');
  if (contentType) res.setHeader('content-type', contentType);

  if (!upstream.body) {
    res.end();
    logRequest(key.id, model, 0, 0, upstream.status, Date.now() - startedAt);
    return;
  }

  /* ---- 非流式：一次性读取并解析 ---- */
  if (!isStream) {
    const text = await upstream.text();
    let usage: TokenUsage = EMPTY_USAGE;
    try {
      usage = extractUsage(JSON.parse(text)) ?? EMPTY_USAGE;
    } catch {
      /* 上游返回了非 JSON，原样透传 */
    }
    res.send(text);
    addUsage(key.id, usage.prompt_tokens, usage.completion_tokens);
    logRequest(key.id, model, usage.prompt_tokens, usage.completion_tokens, upstream.status, Date.now() - startedAt);
    return;
  }

  /* ---- 流式：边转发边解析用量 ---- */
  res.setHeader('cache-control', 'no-cache');
  res.setHeader('connection', 'keep-alive');
  res.setHeader('x-accel-buffering', 'no');
  res.flushHeaders?.();

  const controller = new AbortController();
  req.on('close', () => {
    if (!res.writableEnded) controller.abort();
  });

  const reader = upstream.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let usage: TokenUsage = EMPTY_USAGE;

  const consumeLine = (raw: string): void => {
    const line = raw.trim();
    if (!line.startsWith('data:')) return;
    const payload = line.slice(5).trim();
    if (payload.length === 0 || payload === '[DONE]') return;
    try {
      const found = extractUsage(JSON.parse(payload));
      if (found) usage = found;
    } catch {
      /* 不完整或非 JSON 的块，忽略 */
    }
  };

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      res.write(value);
      buffer += decoder.decode(value, { stream: true });

      let newline: number;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        consumeLine(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
      }
    }
    if (buffer.length > 0) consumeLine(buffer);
  } catch {
    /* 客户端提前断开，或上游中断 */
  } finally {
    if (!res.writableEnded) res.end();
    addUsage(key.id, usage.prompt_tokens, usage.completion_tokens);
    logRequest(key.id, model, usage.prompt_tokens, usage.completion_tokens, upstream.status, Date.now() - startedAt);
  }
}

/**
 * /v1/models：按该 key 的白名单裁剪结果，客户端只能看见自己有权用的模型。
 */
export async function listModels(req: Request, res: Response): Promise<void> {
  const key = req.apiKey;
  if (!key) {
    sendError(res, 401, 'API key missing.', 'missing_api_key');
    return;
  }

  try {
    const upstream = await upstreamFetch(
      `${config.upstream}/v1/models`,
      { headers: { authorization: `Bearer ${config.upstreamKey}` } },
      { headersTimeoutMs: 8000 },
    );
    const payload = (await upstream.json()) as { data?: Array<{ id?: string }> };

    const allowed = parseAllowedModels(key);
    const data = (payload.data ?? []).filter((m) => typeof m.id === 'string' && modelAllowed(allowed, m.id));

    res.json({ object: 'list', data });
  } catch (err) {
    sendError(res, 502, `Cannot reach inference backend: ${(err as Error).message}`, 'upstream_unavailable', 'api_error');
  }
}
