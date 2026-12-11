/**
 * Anthropic Messages API 兼容层测试
 * 用法：node test/anthropic.mjs
 * 前置：网关已启动（默认 8088），推理后端可用，data/admin.token 存在
 *
 * 建议用独立端口跑，避免影响正在使用的 8088：
 *   $env:GATEWAY_PORT='8099'; npm run dev
 *   $env:GATEWAY_URL='http://127.0.0.1:8099'; node test/anthropic.mjs
 */
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const BASE = process.env.GATEWAY_URL ?? 'http://127.0.0.1:8088';
const ADMIN = fs.readFileSync(path.join(ROOT, 'data', 'admin.token'), 'utf8').trim();
const MODEL = process.env.TEST_MODEL ?? 'qwen3-14b:latest';
const TIMEOUT_MS = Number(process.env.TEST_TIMEOUT_MS ?? 120_000);

let passed = 0;
let failed = 0;

const ok = (name, extra = '') => {
  passed++;
  console.log(`  PASS  ${name}${extra ? '  ' + extra : ''}`);
};
const bad = (name, detail) => {
  failed++;
  console.log(`  FAIL  ${name}\n        ${detail}`);
};

const adminHeaders = { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' };
/** Claude Code 用的是 x-api-key，这里故意配合它一起测鉴权 */
const anthropicHeaders = (key, extra = {}) => ({ 'x-api-key': key, 'content-type': 'application/json', ...extra });
const bearerHeaders = (key, extra = {}) => ({ authorization: `Bearer ${key}`, 'content-type': 'application/json', ...extra });

async function createKey(body) {
  const r = await fetch(`${BASE}/admin/keys`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify(body),
  });
  return r.json();
}

async function deleteKey(id) {
  if (!id) return;
  await fetch(`${BASE}/admin/keys/${id}`, { method: 'DELETE', headers: adminHeaders });
}

function postMessages(key, body, useBearer = false) {
  // 测试统一关闭 Qwen3 的思考过程，保证 128 token 内能拿到正文
  const extra = { 'x-thinking': 'off' };
  const headers = useBearer ? bearerHeaders(key, extra) : anthropicHeaders(key, extra);
  return fetch(`${BASE}/v1/messages`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
}

console.log(`\nAnthropic Messages API 兼容测试  ${BASE}\n${'─'.repeat(54)}`);

/* 1. 健康检查 */
try {
  const r = await fetch(`${BASE}/health`);
  const j = await r.json();
  j.ok === true ? ok('健康检查') : bad('健康检查', JSON.stringify(j));
} catch (e) {
  bad('健康检查', e.message);
  console.log('\n网关未启动，测试终止。');
  process.exit(1);
}

/* 2. 未带密钥时返回 Anthropic 错误格式 (401) */
{
  const r = await fetch(`${BASE}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: MODEL, max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] }),
  });
  const j = await r.json().catch(() => ({}));
  r.status === 401 && j.type === 'error' && j.error?.type === 'authentication_error'
    ? ok('无密钥返回 Anthropic 错误体 (401)')
    : bad('无密钥返回 Anthropic 错误体', `got ${r.status} ${JSON.stringify(j).slice(0, 200)}`);
}

const created = await createKey({ name: `anthropic-test-${Date.now()}`, rpmLimit: 100, dailyTokenQuota: 0 });
if (!created.key?.startsWith('sk-lan-')) {
  bad('创建测试密钥', JSON.stringify(created).slice(0, 300));
  console.log(`\n结果：${passed} 通过，${failed} 失败\n`);
  process.exit(1);
}
const KEY = created.key;
ok('创建测试密钥', KEY.slice(0, 14) + '…');

try {
  /* 3. 非流式请求 + x-api-key 鉴权 */
  {
    const r = await postMessages(KEY, {
      model: MODEL,
      max_tokens: 128,
      system: '你是一个简洁的助手，只回答用户要求的内容。',
      messages: [{ role: 'user', content: '只回答两个字：收到' }],
    });
    const j = await r.json().catch(() => ({}));
    const first = Array.isArray(j.content) ? j.content[0] : undefined;
    r.status === 200 && j.type === 'message' && j.role === 'assistant' && first?.type === 'text'
      ? ok('非流式请求 (x-api-key)', `content="${String(first.text).slice(0, 20)}" stop_reason=${j.stop_reason}`)
      : bad('非流式请求 (x-api-key)', `got ${r.status} ${JSON.stringify(j).slice(0, 400)}`);
  }

  /* 4. 流式请求：SSE 事件齐全 */
  {
    const r = await postMessages(KEY, {
      model: MODEL,
      max_tokens: 80,
      stream: true,
      messages: [{ role: 'user', content: '数到三' }],
    }, true);
    const contentType = r.headers.get('content-type') ?? '';
    const text = await r.text();
    const hasStart = text.includes('event: message_start');
    const hasDelta = text.includes('event: content_block_delta');
    const hasDeltaEnd = text.includes('event: message_delta');
    const hasStop = text.includes('event: message_stop');
    r.status === 200 && contentType.includes('text/event-stream') && hasStart && hasDelta && hasDeltaEnd && hasStop
      ? ok('流式请求 SSE 事件', 'message_start / content_block_delta / message_delta / message_stop')
      : bad(
          '流式请求 SSE 事件',
          `status=${r.status} ct=${contentType} start=${hasStart} delta=${hasDelta} deltaEnd=${hasDeltaEnd} stop=${hasStop}\n        ${text.slice(0, 400)}`,
        );
  }

  /* 5. count_tokens */
  {
    const r = await fetch(`${BASE}/v1/messages/count_tokens`, {
      method: 'POST',
      headers: anthropicHeaders(KEY),
      body: JSON.stringify({
        model: MODEL,
        system: '你是本地助手。',
        messages: [{ role: 'user', content: '你好，世界！请数一数这句话有多少 token。' }],
      }),
    });
    const j = await r.json().catch(() => ({}));
    Number.isInteger(j.input_tokens) && j.input_tokens > 0
      ? ok('count_tokens 返回正整数', `input_tokens=${j.input_tokens}`)
      : bad('count_tokens 返回正整数', `got ${r.status} ${JSON.stringify(j).slice(0, 300)}`);
  }

  /* 6. 工具调用：只验证请求被接受，不强制模型真的调用 */
  {
    const r = await postMessages(KEY, {
      model: MODEL,
      max_tokens: 256,
      tools: [
        {
          name: 'get_weather',
          description: '查询指定城市的天气',
          input_schema: {
            type: 'object',
            properties: { city: { type: 'string', description: '城市名' } },
            required: ['city'],
          },
        },
      ],
      tool_choice: { type: 'auto' },
      messages: [{ role: 'user', content: '杭州天气怎么样？请调用 get_weather 工具。' }],
    });
    const j = await r.json().catch(() => ({}));
    const toolUse = Array.isArray(j.content) ? j.content.find((b) => b.type === 'tool_use') : undefined;
    r.status === 200 && j.type === 'message'
      ? ok('工具调用请求被接受', toolUse ? `模型返回 tool_use(${toolUse.name})` : '模型未调用工具（允许）')
      : bad('工具调用请求被接受', `got ${r.status} ${JSON.stringify(j).slice(0, 400)}`);
  }

  /* 7. 用量计量已入库（非流式/流式请求会写 daily_usage） */
  {
    const r = await fetch(`${BASE}/admin/keys`, { headers: adminHeaders });
    const j = await r.json();
    const me = j.data?.find((k) => k.id === created.id);
    me && me.today.totalTokens > 0
      ? ok('用量已入库', `requests=${me.today.requests} tokens=${me.today.totalTokens}`)
      : bad('用量已入库', JSON.stringify(me?.today));
  }
} finally {
  await deleteKey(created.id);
}

console.log(`${'─'.repeat(54)}`);
console.log(`结果：${passed} 通过，${failed} 失败\n`);
process.exit(failed === 0 ? 0 : 1);
