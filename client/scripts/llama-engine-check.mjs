// 临时密钥 + 全链路验证（llama.cpp 引擎）
import fs from 'node:fs';

const ADMIN = fs.readFileSync('E:\\本地AI模型\\data\\admin.token', 'utf8').trim();
const BASE = 'http://127.0.0.1:8088';
const A = { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' };

let pass = 0, fail = 0;
const ok = (n, x = '') => { pass++; console.log(`  PASS  ${n}${x ? '  ' + x : ''}`); };
const bad = (n, d) => { fail++; console.log(`  FAIL  ${n}\n        ${d}`); };

// 临时 key
const created = await (await fetch(`${BASE}/admin/keys`, {
  method: 'POST', headers: A,
  body: JSON.stringify({ name: '验证-临时', allowedModels: ['*'] }),
})).json();
const K = { authorization: `Bearer ${created.key}`, 'content-type': 'application/json' };
console.log(`临时 key: ${created.key.slice(0, 14)}…`);

try {
  /* 1) 第三方看到的模型 ID */
  const models = await (await fetch(`${BASE}/v1/models`, { headers: K })).json();
  const ids = (models.data ?? []).map((m) => m.id);
  ids.length ? ok('/v1/models 返回模型 ID', ids.join(', ')) : bad('/v1/models 返回模型 ID', JSON.stringify(models));
  ids.includes('qwen3-14b') ? ok('模型 ID 是干净的 qwen3-14b') : bad('模型 ID 是干净的 qwen3-14b', ids.join(','));

  /* 2) OpenAI 接口：关思考 → 直接出正文 */
  const r1 = await fetch(`${BASE}/v1/chat/completions`, {
    method: 'POST', headers: K,
    body: JSON.stringify({
      model: 'qwen3-14b',
      messages: [{ role: 'user', content: '17 乘以 23 等于多少？只给数字' }],
      max_tokens: 128,
      stream: false,
      chat_template_kwargs: { enable_thinking: false },
    }),
  });
  const j1 = await r1.json();
  const c1 = j1.choices?.[0]?.message?.content ?? '';
  r1.ok && c1.length > 0 ? ok('OpenAI 非流式（关思考）有正文', JSON.stringify(c1.slice(0, 40))) : bad('OpenAI 非流式（关思考）有正文', JSON.stringify(j1).slice(0, 300));
  j1.usage?.completion_tokens > 0 ? ok('返回 usage', `in=${j1.usage.prompt_tokens} out=${j1.usage.completion_tokens}`) : bad('返回 usage', JSON.stringify(j1.usage));

  /* 3) 流式：思考模式 → reasoning_content 分片（客户端的 DeltaParser 靠这个） */
  const r2 = await fetch(`${BASE}/v1/chat/completions`, {
    method: 'POST', headers: K,
    body: JSON.stringify({
      model: 'qwen3-14b',
      messages: [{ role: 'user', content: '9.11 和 9.9 哪个大？' }],
      // 思考过程的 token 也计在 max_tokens 里，给少了正文会被吃光（512 就会空）
      max_tokens: 2048,
      stream: true,
    }),
  });
  const reader = r2.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  let content = '', reasoning = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    const lines = buf.split('\n');
    buf = lines.pop() ?? '';
    for (const line of lines) {
      const t = line.trim();
      if (!t.startsWith('data:')) continue;
      const p = t.slice(5).trim();
      if (!p || p === '[DONE]') continue;
      try {
        const d = JSON.parse(p).choices?.[0]?.delta;
        if (!d) continue;
        if (d.content) content += d.content;
        if (d.reasoning_content) reasoning += d.reasoning_content;
        if (d.reasoning) reasoning += d.reasoning;
      } catch { /* 跳过残块 */ }
    }
  }
  reasoning.length > 0 ? ok('流式返回思考内容（reasoning_content）', `${reasoning.length} 字符`) : bad('流式返回思考内容', '没有收到 reasoning');
  content.length > 0 ? ok('流式正文非空', JSON.stringify(content.slice(0, 30))) : bad('流式正文非空', '正文为空');

  /* 4) Anthropic 接口 */
  const r3 = await fetch(`${BASE}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': created.key, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model: 'qwen3-14b', max_tokens: 64, messages: [{ role: 'user', content: '只回答两个字：收到' }] }),
  });
  const j3 = await r3.json();
  r3.ok && j3.type === 'message' ? ok('Anthropic /v1/messages 可用', `stop_reason=${j3.stop_reason}`) : bad('Anthropic /v1/messages 可用', JSON.stringify(j3).slice(0, 300));

  /* 5) 用量是否记账 */
  const keys = await (await fetch(`${BASE}/admin/keys`, { headers: A })).json();
  const me = keys.data.find((k) => k.id === created.id);
  me?.today?.requests > 0 ? ok('用量已记账', `${me.today.requests} 次 / ${me.today.totalTokens} tokens`) : bad('用量已记账', JSON.stringify(me?.today));
} finally {
  await fetch(`${BASE}/admin/keys/${created.id}`, { method: 'DELETE', headers: A });
  console.log('临时 key 已删除');
}

console.log(`\n  ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
