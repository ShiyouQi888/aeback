/**
 * 客户端契约冒烟测试。
 *
 * 验证 Tauri 客户端依赖的网关接口，并确认 Qwen3 思考过程到底落在哪个字段：
 *   delta.reasoning / delta.reasoning_content / content 内联 <think>
 * 这决定 Chat 页的流式解析是否正确。
 *
 * 用法：node scripts/smoke.mjs
 * 前置：网关已启动（默认 8088），推理后端可用
 */
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const BASE = process.env.GATEWAY_URL ?? 'http://127.0.0.1:8088';
const ADMIN =
  process.env.ADMIN_TOKEN ??
  fs.readFileSync(path.join(ROOT, 'data', 'admin.token'), 'utf8').trim();

let pass = 0;
let fail = 0;
const ok = (n, x = '') => { pass++; console.log(`  PASS  ${n}${x ? '  ' + x : ''}`); };
const bad = (n, d) => { fail++; console.log(`  FAIL  ${n}\n        ${d}`); };

const adminHeaders = { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' };

/* ---------- 1. /health 与 CORS ---------- */

const healthRes = await fetch(`${BASE}/health`, {
  headers: { origin: 'http://tauri.localhost' },
});
const cors = healthRes.headers.get('access-control-allow-origin');
if (healthRes.ok) ok('/health 可用');
else bad('/health 可用', `status ${healthRes.status}`);
if (cors === '*') ok('/health 带 CORS 头', `allow-origin=${cors}`);
else bad('/health 带 CORS 头', `客户端 webview 跨域会被浏览器拦截，实际 allow-origin=${cors}`);

/* ---------- 2. /admin/status ---------- */

const statusRes = await fetch(`${BASE}/admin/status`, { headers: adminHeaders });
const status = await statusRes.json();
if (statusRes.ok) ok('/admin/status 可用');
else bad('/admin/status 可用', JSON.stringify(status));

const model = status.models?.[0];
if (model) ok('后端可用模型', model);
else bad('后端可用模型', `上游 reachable=${status.upstream?.reachable} err=${status.upstream?.error ?? '-'}`);

/* ---------- 3. 建 key → /v1/models → 删除 ---------- */

const createRes = await fetch(`${BASE}/admin/keys`, {
  method: 'POST',
  headers: adminHeaders,
  body: JSON.stringify({ name: 'smoke-test', allowedModels: ['*'] }),
});
const created = await createRes.json();
if (createRes.ok && created.key?.startsWith('sk-lan-')) ok('创建 key', created.key.slice(0, 14) + '…');
else bad('创建 key', JSON.stringify(created));

const keyHeaders = { authorization: `Bearer ${created.key}`, 'content-type': 'application/json' };

const modelsRes = await fetch(`${BASE}/v1/models`, { headers: keyHeaders });
const models = await modelsRes.json();
if (modelsRes.ok && Array.isArray(models.data)) ok('/v1/models 可用', `${models.data.length} 个模型`);
else bad('/v1/models 可用', JSON.stringify(models));

/* ---------- 4. 流式对话：观察 reasoning 字段 ---------- */

async function streamChat(body) {
  const res = await fetch(`${BASE}/v1/chat/completions`, {
    method: 'POST',
    headers: keyHeaders,
    body: JSON.stringify({ model, stream: true, ...body }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${await res.text()}`);

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  const chunks = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    const lines = buf.split('\n');
    buf = lines.pop() ?? '';
    for (const line of lines) {
      const t = line.trim();
      if (!t.startsWith('data:')) continue;
      const p = t.slice(5).trim();
      if (!p || p === '[DONE]') continue;
      try { chunks.push(JSON.parse(p)); } catch { /* 忽略残缺块 */ }
    }
  }
  return chunks;
}

function summarize(chunks) {
  let content = '';
  let reasoningField = null;
  let reasoning = '';
  for (const c of chunks) {
    const d = c.choices?.[0]?.delta;
    if (!d) continue;
    if (d.reasoning) { reasoningField = 'reasoning'; reasoning += d.reasoning; }
    if (d.reasoning_content) { reasoningField = 'reasoning_content'; reasoning += d.reasoning_content; }
    if (d.content) content += d.content;
  }
  return { content, reasoning, reasoningField };
}

/* 4a. 关闭思考：应只有 content */
try {
  const chunks = await streamChat({
    messages: [{ role: 'user', content: '只回答两个字：你好' }],
    reasoning_effort: 'none',
    max_tokens: 64,
  });
  const { content, reasoning, reasoningField } = summarize(chunks);
  if (content.length > 0) ok('X-Thinking off 时 content 非空', `${content.length} 字符`);
  else bad('X-Thinking off 时 content 非空', `content 为空，reasoning=${reasoning.length} 字段=${reasoningField}`);
  if (!reasoning) ok('X-Thinking off 时无 reasoning');
  else bad('X-Thinking off 时无 reasoning', `仍收到 ${reasoning.length} 字符思考过程`);
} catch (e) {
  bad('非思考模式对话', e.message);
}

/* 4b. 开启思考：观察 reasoning 落在哪个字段 */
try {
  const chunks = await streamChat({
    messages: [{ role: 'user', content: '9.11 和 9.9 哪个大？简短回答。' }],
    // 思考过程的 token 也算在 max_tokens 里，给小了正文会被吃光（实测 512 就会空）
    max_tokens: 2048,
  });
  const { content, reasoning, reasoningField } = summarize(chunks);

  if (reasoningField) {
    ok('思考过程走独立字段', `delta.${reasoningField}，${reasoning.length} 字符`);
    if (reasoning.length > 0) ok('思考内容非空', `样例: ${JSON.stringify(reasoning.slice(0, 40))}`);
  } else if (content.includes('<think>') || chunks.some((c) => c.choices?.[0]?.delta?.content?.includes('<think>'))) {
    ok('思考内容内联在 content', '由 DeltaParser 的 <think> 分支处理');
  } else {
    bad('思考过程字段识别', `既无独立字段也无 <think> 标签；首块样例: ${JSON.stringify(JSON.stringify(chunks[0]).slice(0, 200))}`);
  }

  if (content.length > 0) ok('思考模式下 content 非空', `${content.length} 字符`);
  else bad('思考模式下 content 非空', '正文为空——max_tokens 可能被思考过程吃光');
} catch (e) {
  bad('思考模式对话', e.message);
}

/* ---------- 5. 清理 ---------- */

const delRes = await fetch(`${BASE}/admin/keys/${created.id}`, {
  method: 'DELETE',
  headers: adminHeaders,
});
if (delRes.ok) ok('删除测试 key');
else bad('删除测试 key', `status ${delRes.status}`);

/* ---------- 汇总 ---------- */

console.log(`\n  ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
