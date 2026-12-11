import type {
  ApiError,
  ApiKey,
  ChatCompletionChunk,
  ChatCompletionRequest,
  CreateKeyResult,
  GatewayStatus,
  KeyUsage,
  ModelList,
  UpdateKeyBody,
} from '../types';

/** 网关错误码 → 面向用户的中文提示 */
const ERROR_TEXT: Record<string, string> = {
  invalid_admin_token: '管理令牌无效，请到「设置」页检查',
  missing_api_key: '缺少 API Key，请到「设置」页填写',
  invalid_api_key: 'API Key 无效或已被吊销',
  key_disabled: '这把 API Key 已被停用',
  model_not_allowed: '当前密钥无权使用该模型',
  rate_limit_exceeded: '请求过于频繁，请稍后再试',
  quota_exceeded: '今日 token 配额已用完',
  upstream_unavailable: '推理后端不可达，请确认 Ollama 在运行',
  not_found: '接口不存在',
};

function toFriendlyError(code?: string, message?: string): string {
  if (code && ERROR_TEXT[code]) return ERROR_TEXT[code];
  return message ?? '请求失败';
}

export class GatewayClient {
  constructor(
    private baseUrl: string,
    private adminToken: string,
    private apiKey: string,
  ) {}

  private url(path: string): string {
    return `${this.baseUrl.replace(/\/+$/, '')}${path}`;
  }

  private adminHeaders(): HeadersInit {
    return { Authorization: `Bearer ${this.adminToken}` };
  }

  private apiHeaders(): HeadersInit {
    return {
      Authorization: `Bearer ${this.apiKey}`,
      'Content-Type': 'application/json',
    };
  }

  private async request<T>(url: string, init: RequestInit): Promise<T> {
    let res: Response;
    try {
      res = await fetch(url, init);
    } catch {
      throw new Error(`连不上网关 ${this.baseUrl}，请确认它已启动`);
    }

    const text = await res.text();
    let body: unknown = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      /* 上游返回了非 JSON，下面统一按状态码处理 */
    }

    if (!res.ok) {
      const err = (body as ApiError | null)?.error;
      throw new Error(toFriendlyError(err?.code, err?.message));
    }
    return body as T;
  }

  /* ---- 状态 ---- */

  async health(): Promise<{ ok: boolean; uptimeSeconds: number }> {
    return this.request(this.url('/health'), {});
  }

  async status(): Promise<GatewayStatus> {
    return this.request(this.url('/admin/status'), { headers: this.adminHeaders() });
  }

  /* ---- 模型 ---- */

  async listModels(): Promise<ModelList> {
    return this.request(this.url('/v1/models'), { headers: this.apiHeaders() });
  }

  /** 管理端模型清单：不按密钥白名单裁剪（客户端管理页面用） */
  async adminModels(): Promise<ModelList> {
    return this.request(this.url('/admin/models'), { headers: this.adminHeaders() });
  }

  /* ---- 对话（流式） ---- */

  async *chatStream(req: ChatCompletionRequest, signal?: AbortSignal): AsyncGenerator<ChatCompletionChunk> {
    let res: Response;
    try {
      res = await fetch(this.url('/v1/chat/completions'), {
        method: 'POST',
        headers: this.apiHeaders(),
        body: JSON.stringify({ ...req, stream: true }),
        signal,
      });
    } catch (e) {
      if ((e as Error).name === 'AbortError') throw e;
      throw new Error(`连不上网关 ${this.baseUrl}，请确认它已启动`);
    }

    if (!res.ok) {
      let err: ApiError['error'] | undefined;
      try {
        err = ((await res.json()) as ApiError).error;
      } catch {
        /* 非 JSON 错误体 */
      }
      throw new Error(toFriendlyError(err?.code, err?.message));
    }
    if (!res.body) throw new Error('后端没有返回内容');

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith('data:')) continue;
          const payload = trimmed.slice(5).trim();
          if (!payload || payload === '[DONE]') continue;
          try {
            yield JSON.parse(payload) as ChatCompletionChunk;
          } catch {
            // 不完整块跳过
          }
        }
      }
      // 处理剩余 buffer
      if (buffer.trim().startsWith('data:')) {
        const payload = buffer.trim().slice(5).trim();
        if (payload && payload !== '[DONE]') {
          try {
            yield JSON.parse(payload) as ChatCompletionChunk;
          } catch {
            /* ignore */
          }
        }
      }
    } finally {
      reader.releaseLock();
    }
  }

  /* ---- Key 管理 ---- */

  async listKeys(): Promise<ApiKey[]> {
    const res = await this.request<{ data: ApiKey[] }>(this.url('/admin/keys'), {
      headers: this.adminHeaders(),
    });
    return res.data;
  }

  async createKey(body: {
    name?: string;
    allowedModels?: string[];
    rpmLimit?: number;
    dailyTokenQuota?: number;
  }): Promise<CreateKeyResult> {
    return this.request(this.url('/admin/keys'), {
      method: 'POST',
      headers: { ...this.adminHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  async updateKey(id: number, patch: UpdateKeyBody): Promise<void> {
    await this.request(this.url(`/admin/keys/${id}`), {
      method: 'PATCH',
      headers: { ...this.adminHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    });
  }

  async deleteKey(id: number): Promise<void> {
    await this.request(this.url(`/admin/keys/${id}`), {
      method: 'DELETE',
      headers: this.adminHeaders(),
    });
  }

  /* ---- 用量 ---- */

  async keyUsage(id: number, days = 7): Promise<KeyUsage> {
    return this.request(this.url(`/admin/keys/${id}/usage?days=${days}`), {
      headers: this.adminHeaders(),
    });
  }

  async pruneLogs(): Promise<{ deleted: number }> {
    return this.request(this.url('/admin/prune'), {
      method: 'POST',
      headers: this.adminHeaders(),
    });
  }
}
