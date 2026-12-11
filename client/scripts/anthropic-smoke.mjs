/**
 * 独立验证：Anthropic Messages 兼容层（不依赖子代理的测试）
 * 用管理面板里的真实 key，直接打受管网关 8088。
 */
const BASE = process.env.GATEWAY_URL ?? 'http://127.0.0.1:8088';
const KEY = process.env.API_KEY;
if (!KEY) {
  console.error('需要设置 API_KEY 环境变量');
  process.exit(2);
}

// 模型 ID 从网关实际返回里取，切引擎（ollama / llama.cpp）后不用改脚本
const modelList = await (
  await fetch(`${BASE}/v1/models`, { headers: { authorization: `Bearer ${KEY}` } })
).json();
const MODEL = modelList.data?.[0]?.id;
if (!MODEL) {
  console.error('网关没有返回可用模型');
  process.exit(2);
}
console.log(`模型 ID: ${MODEL}`);

let pass = 0;
let fail = 0;
const ok = (n, x = '') => { pass++; console.log(`  PASS  ${n}${x ? '  ' + x : ''}`); };
const bad = (n, d) => { fail++; console.log(`  FAIL  ${n}\n        ${d}`); };

const H = {
  'content-type': 'application/json',
  'anthropic-version': '2023-06-01',
  'x-api-key': KEY,
};

/* 1) 非流式 + x-api-key 鉴权 */
try {
  const res = await fetch(`${BASE}/v1/messages`, {
    method: 'POST',
    headers: H,
    body: JSON.stringify({
      model: MODEL,
      max_tokens: 256,
      messages: [{ role: 'user', content: '只回答两个字：收到' }],
    }),
  });
  const body = await res.json();
  if (res.ok && body.type === 'message') ok('非流式返回 Anthropic message', `stop_reason=${body.stop_reason}`);
  else bad('非流式返回 Anthropic message', JSON.stringify(body).slice(0, 300));

  const text = body.content?.find((b) => b.type === 'text')?.text ?? '';
  if (text.length > 0) ok('正文非空', JSON.stringify(text.slice(0, 20)));
  else bad('正文非空', JSON.stringify(body.content));

  if (body.usage?.input_tokens > 0 && body.usage?.output_tokens > 0)
    ok('usage 字段完整', `in=${body.usage.input_tokens} out=${body.usage.output_tokens}`);
  else bad('usage 字段完整', JSON.stringify(body.usage));
} catch (e) {
  bad('非流式请求', e.message);
}

/* 2) 流式事件序列 */
try {
  const res = await fetch(`${BASE}/v1/messages`, {
    method: 'POST',
    headers: H,
    body: JSON.stringify({
      model: MODEL,
      max_tokens: 256,
      stream: true,
      messages: [{ role: 'user', content: '数一下 1 到 3' }],
    }),
  });

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  const events = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    const lines = buf.split('\n');
    buf = lines.pop() ?? '';
    for (const line of lines) {
      if (line.startsWith('event:')) events.push(line.slice(6).trim());
    }
  }

  if (events[0] === 'message_start') ok('首个事件是 message_start');
  else bad('首个事件是 message_start', events.slice(0, 3).join(','));

  if (events.at(-1) === 'message_stop') ok('最后事件是 message_stop');
  else bad('最后事件是 message_stop', events.slice(-3).join(','));

  if (events.includes('content_block_delta')) ok('收到 content_block_delta', `共 ${events.length} 个事件`);
  else bad('收到 content_block_delta', events.join(','));

  if (events.includes('message_delta')) ok('收到 message_delta');
  else bad('收到 message_delta', events.join(','));
} catch (e) {
  bad('流式请求', e.message);
}

/* 3) Bearer 鉴权（Claude Code 的 ANTHROPIC_AUTH_TOKEN 走这条） */
try {
  const res = await fetch(`${BASE}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` },
    body: JSON.stringify({
      model: MODEL,
      max_tokens: 64,
      messages: [{ role: 'user', content: 'hi' }],
    }),
  });
  if (res.ok) ok('Authorization: Bearer 也被接受');
  else bad('Authorization: Bearer 也被接受', `status ${res.status}: ${await res.text()}`);
} catch (e) {
  bad('Bearer 鉴权', e.message);
}

/* 4) count_tokens */
try {
  const res = await fetch(`${BASE}/v1/messages/count_tokens`, {
    method: 'POST',
    headers: H,
    body: JSON.stringify({
      model: MODEL,
      messages: [{ role: 'user', content: '你好，请介绍一下你自己。' }],
    }),
  });
  const body = await res.json();
  if (res.ok && body.input_tokens > 0) ok('count_tokens 返回正整数', `input_tokens=${body.input_tokens}`);
  else bad('count_tokens 返回正整数', JSON.stringify(body));
} catch (e) {
  bad('count_tokens', e.message);
}

/* 5) 无密钥时返回 Anthropic 错误体 */
try {
  const res = await fetch(`${BASE}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'x', max_tokens: 8, messages: [] }),
  });
  const body = await res.json();
  if (res.status === 401 && body.type === 'error') ok('无密钥返回 Anthropic 错误体', `status=${res.status}`);
  else bad('无密钥返回 Anthropic 错误体', `${res.status} ${JSON.stringify(body)}`);
} catch (e) {
  bad('无密钥鉴权', e.message);
}

console.log(`\n  ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
