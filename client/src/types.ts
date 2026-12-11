/* ---------- 通用 ---------- */

export interface ApiError {
  error: { message: string; code?: string; type?: string };
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface ModelItem {
  id: string;
  object: string;
  owned_by?: string;
  created?: number;
}

export interface ModelList {
  object: 'list';
  data: ModelItem[];
}

/* ---------- Key 管理 ---------- */

export interface ApiKey {
  id: number;
  name: string;
  keyPrefix: string;
  allowedModels: string[];
  rpmLimit: number;
  dailyTokenQuota: number;
  enabled: boolean;
  createdAt: string;
  lastUsedAt: string | null;
  today: {
    requests: number;
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
  };
}

export interface CreateKeyResult {
  id: number;
  name: string;
  key: string; // 仅创建时返回一次
  notice: string;
}

export interface UpdateKeyBody {
  name?: string;
  allowedModels?: string[];
  rpmLimit?: number;
  dailyTokenQuota?: number;
  enabled?: boolean;
}

/* ---------- 用量 ---------- */

export interface UsageRow {
  key_id: number;
  day: string; // YYYY-MM-DD
  requests: number;
  prompt_tokens: number;
  completion_tokens: number;
}

export interface KeyUsage {
  id: number;
  name: string;
  days: UsageRow[];
}

/* ---------- 网关状态 ---------- */

export interface GatewayStatus {
  upstream: {
    reachable: boolean;
    url: string;
    error?: string;
  };
  models: string[];
  gateway: {
    port: number;
    uptimeSeconds: number;
  };
}

/* ---------- 对话 ---------- */

export interface ChatCompletionRequest {
  model: string;
  messages: ChatMessage[];
  stream?: boolean;
  temperature?: number;
  max_tokens?: number;
  reasoning_effort?: 'none' | 'low' | 'medium' | 'high';
  /**
   * llama.cpp 的思考开关：Qwen3 模板认 enable_thinking，
   * 与 Ollama 的 reasoning_effort 是两套机制，关思考时两个都带上。
   */
  chat_template_kwargs?: { enable_thinking?: boolean };
}

export interface ChatCompletionChunk {
  id: string;
  object: string;
  choices: Array<{
    index: number;
    delta: {
      role?: string;
      content?: string;
      /** Ollama OpenAI 兼容层 */
      reasoning?: string;
      /** llama.cpp server / DeepSeek 风格 */
      reasoning_content?: string;
    };
    finish_reason: string | null;
  }>;
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
  };
}

/* ---------- 连接配置 ---------- */

export interface AppConfig {
  gatewayUrl: string;
  adminToken: string;
  apiKey: string;
}
