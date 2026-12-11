/**
 * 端到端回归测试
 * 用法：node test/e2e.mjs
 * 前置：网关已启动（默认 8088），推理后端可用，data/admin.token 存在
 */
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const BASE = process.env.GATEWAY_URL ?? 'http://127.0.0.1:8088';
const ADMIN = fs.readFileSync(path.join(ROOT, 'data', 'admin.token'), 'utf8').trim();
const MODEL = process.env.TEST_MODEL ?? 'qwen3-14b:latest';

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
const keyHeaders = (k) => ({ authorization: `Bearer ${k}`, 'content-type': 'application/json' });

async function createKey(body) {
  const r = await fetch(`${BASE}/admin/keys`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify(body),
  });
  return r.json();
}

async function chat(key, body) {
  return fetch(`${BASE}/v1/chat/completions`, {
    method: 'POST',
    headers: keyHeaders(key),
    body: JSON.stringify(body),
  });
}

console.log(`\n网关端到端测试  ${BASE}\n${'─'.repeat(50)}`);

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

/* 2. 缺少密钥 */
{
  const r = await fetch(`${BASE}/v1/models`);
  r.status === 401 ? ok('无密钥访问被拒 (401)') : bad('无密钥访问被拒', `got ${r.status}`);
}

/* 3. 伪造密钥 */
{
  const r = await fetch(`${BASE}/v1/models`, { headers: { authorization: 'Bearer sk-lan-deadbeef' } });
  r.status === 401 ? ok('伪造密钥被拒 (401)') : bad('伪造密钥被拒', `got ${r.status}`);
}

/* 4. 创建正常密钥 */
const normal = await createKey({ name: 'e2e-normal', rpmLimit: 100, dailyTokenQuota: 0 });
normal.key?.startsWith('sk-lan-') ? ok('创建密钥', normal.key.slice(0, 14) + '…') : bad('创建密钥', JSON.stringify(normal));
const NORMAL_KEY = normal.key;

/* 5. 模型列表 */
{
  const r = await fetch(`${BASE}/v1/models`, { headers: keyHeaders(NORMAL_KEY) });
  const j = await r.json();
  const ids = (j.data ?? []).map((m) => m.id);
  r.status === 200 && ids.length > 0 ? ok('模型列表', ids.join(', ')) : bad('模型列表', JSON.stringify(j));
}

/* 6. 非流式对话 */
{
  const r = await chat(NORMAL_KEY, {
    model: MODEL,
    messages: [{ role: 'user', content: '只回答两个字：收到' }],
    max_tokens: 200,
    reasoning_effort: 'none',
  });
  const j = await r.json();
  const content = j.choices?.[0]?.message?.content ?? '';
  r.status === 200 && content.length > 0
    ? ok('非流式对话', `content="${content.slice(0, 20)}" usage=${j.usage?.total_tokens ?? '?'}`)
    : bad('非流式对话', JSON.stringify(j).slice(0, 300));
}

/* 6b. X-Thinking: off 请求头 */
{
  const r = await fetch(`${BASE}/v1/chat/completions`, {
    method: 'POST',
    headers: { ...keyHeaders(NORMAL_KEY), 'x-thinking': 'off' },
    body: JSON.stringify({
      model: MODEL,
      messages: [{ role: 'user', content: '只回答两个字：收到' }],
      max_tokens: 120,
    }),
  });
  const j = await r.json();
  const content = j.choices?.[0]?.message?.content ?? '';
  content.length > 0
    ? ok('X-Thinking: off 生效', `content="${content.slice(0, 20)}"`)
    : bad('X-Thinking: off 生效', JSON.stringify(j).slice(0, 250));
}

/* 7. 流式对话 + usage 计量 */
{
  const r = await chat(NORMAL_KEY, {
    model: MODEL,
    messages: [{ role: 'user', content: '数到三' }],
    max_tokens: 80,
    stream: true,
    reasoning_effort: 'none',
  });
  const text = await r.text();
  const hasDone = text.includes('[DONE]');
  const usageLine = text.split('\n').find((l) => l.includes('"usage"') && l.includes('completion_tokens'));
  hasDone && usageLine ? ok('流式对话含 usage') : bad('流式对话含 usage', `DONE=${hasDone} usageChunk=${!!usageLine}`);
}

/* 8. 用量已累加 */
{
  const r = await fetch(`${BASE}/admin/keys`, { headers: adminHeaders });
  const j = await r.json();
  const me = j.data?.find((k) => k.name === 'e2e-normal');
  me && me.today.totalTokens > 0
    ? ok('用量已入库', `requests=${me.today.requests} tokens=${me.today.totalTokens}`)
    : bad('用量已入库', JSON.stringify(me?.today));
}

/* 9. 模型白名单 */
{
  const restricted = await createKey({ name: 'e2e-whitelist', allowedModels: ['not-a-real-model'], rpmLimit: 0 });
  const r = await chat(restricted.key, {
    model: MODEL,
    messages: [{ role: 'user', content: 'hi' }],
    max_tokens: 10,
  });
  const j = await r.json();
  r.status === 403 && j.error?.code === 'model_not_allowed'
    ? ok('模型白名单拦截 (403)')
    : bad('模型白名单拦截', `got ${r.status} ${JSON.stringify(j).slice(0, 200)}`);
  await fetch(`${BASE}/admin/keys/${restricted.id}`, { method: 'DELETE', headers: adminHeaders });
}

/* 10. 日配额 */
{
  // 配额设 1：任何一次请求的 prompt+completion 都会超过它，
  // 否则阈值 30 依赖模型回答长度，回答短了会假阴性。
  const q = await createKey({ name: 'e2e-quota', allowedModels: ['*'], dailyTokenQuota: 1 });
  await chat(q.key, { model: MODEL, messages: [{ role: 'user', content: '数到五' }], max_tokens: 60, reasoning_effort: 'none' });
  const r = await chat(q.key, { model: MODEL, messages: [{ role: 'user', content: '再来' }], max_tokens: 20 });
  const j = await r.json();
  r.status === 429 && j.error?.code === 'quota_exceeded'
    ? ok('日配额拦截 (429)')
    : bad('日配额拦截', `got ${r.status} ${JSON.stringify(j).slice(0, 200)}`);
  await fetch(`${BASE}/admin/keys/${q.id}`, { method: 'DELETE', headers: adminHeaders });
}

/* 11. 吊销后失效 */
{
  const temp = await createKey({ name: 'e2e-revoke' });
  await fetch(`${BASE}/admin/keys/${temp.id}`, { method: 'DELETE', headers: adminHeaders });
  const r = await fetch(`${BASE}/v1/models`, { headers: keyHeaders(temp.key) });
  r.status === 401 ? ok('吊销后立即失效 (401)') : bad('吊销后立即失效', `got ${r.status}`);
}

/* 12. 管理端模型清单（不受密钥白名单裁剪） */
{
  const r = await fetch(`${BASE}/admin/models`, { headers: adminHeaders });
  const j = await r.json();
  Array.isArray(j.data) && j.data.length > 0 && j.data[0].id
    ? ok('管理端模型清单 /admin/models')
    : bad('管理端模型清单', `got ${r.status} ${JSON.stringify(j).slice(0, 200)}`);
}

/* 清理主测试密钥 */
await fetch(`${BASE}/admin/keys/${normal.id}`, { method: 'DELETE', headers: adminHeaders });

console.log(`${'─'.repeat(50)}`);
console.log(`结果：${passed} 通过，${failed} 失败\n`);
process.exit(failed === 0 ? 0 : 1);
