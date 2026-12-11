/**
 * 并发压测：同时发 N 个对话请求，看它们是真的并行还是排队。
 *
 * 用法：node scripts/concurrency-test.mjs [并发数]
 * 依赖：网关在跑、后端已加载模型、data/admin.token 可读
 */
import fs from 'node:fs';

const BASE = process.env.GATEWAY_URL ?? 'http://127.0.0.1:8088';
const TOKEN = process.env.ADMIN_TOKEN ?? readToken();
const N = Number(process.argv[2] ?? 4);

function readToken() {
  for (const p of ['../data/admin.token', 'data/admin.token']) {
    try {
      return fs.readFileSync(p, 'utf8').trim();
    } catch {
      /* 继续找 */
    }
  }
  throw new Error('读不到 admin.token，请设 ADMIN_TOKEN 环境变量');
}

const admin = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' };

/* 建一把临时 key */
const created = await fetch(`${BASE}/admin/keys`, {
  method: 'POST',
  headers: admin,
  body: JSON.stringify({ name: `concurrency-${Date.now()}` }),
});
if (!created.ok) {
  console.error(`创建密钥失败: ${created.status} ${await created.text()}`);
  process.exit(1);
}
const createdBody = await created.json();
const key = createdBody.key;
const keyId = createdBody.id;
const apiHeaders = { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' };
/* 取模型 ID */
const models = await (await fetch(`${BASE}/v1/models`, { headers: apiHeaders })).json();
const model = models.data?.[0]?.id;
if (!model) {
  console.error('没有可用模型，先在应用里加载一个');
  process.exit(1);
}

/** 单个请求：要求生成约 80 token，便于观察重叠 */
async function one(i, stream) {
  const started = Date.now();
  const r = await fetch(`${BASE}/v1/chat/completions`, {
    method: 'POST',
    headers: apiHeaders,
    body: JSON.stringify({
      model,
      stream,
      max_tokens: 80,
      messages: [{ role: 'user', content: `用中文数数字，从 ${i * 10} 开始，每次加一，数到 ${i * 10 + 20}。只输出数字。` }],
    }),
  });
  const text = await r.text();
  return { i, ok: r.ok, status: r.status, ms: Date.now() - started, bytes: text.length, snippet: text.slice(0, 60) };
}

console.log(`并发测试：模型 ${model}，并发 ${N}（非流式）\n`);

/* 先单发一次，拿到「单请求耗时」基准 */
const solo = await one(0, false);
console.log(`基准：单请求 ${solo.ms} ms  status=${solo.status}`);
if (!solo.ok) {
  console.log(`  响应: ${solo.snippet}`);
}

/* 再并发 N 个 */
const t0 = Date.now();
const results = await Promise.all(Array.from({ length: N }, (_, i) => one(i + 1, false)));
const wall = Date.now() - t0;

console.log(`\n并发 ${N} 个请求的墙钟时间：${wall} ms`);
for (const r of results) {
  console.log(`  #${r.i}  status=${r.status}  ${r.ms} ms  ${r.ok ? '' : r.snippet}`);
}

const sum = results.reduce((s, r) => s + r.ms, 0);
const avg = Math.round(sum / results.length);
const speedup = sum / wall;

console.log(`\n单请求平均 ${avg} ms，串行预计 ${sum} ms，实际 ${wall} ms`);
console.log(`加速比 ${speedup.toFixed(2)}x  ${speedup > 1.5 ? '→ ✅ 存在真实并行' : '→ ❌ 基本在排队（后端 slot 数可能只有 1）'}`);

/* 清理 */
await fetch(`${BASE}/admin/keys/${keyId}`, { method: 'DELETE', headers: admin }).catch(() => {});
process.exit(0);
