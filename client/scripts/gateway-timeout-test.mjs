/**
 * 网关并发/超时验证：
 * 1) 上游「接受连接但永不应答」时，网关应在设定时间内快速失败（503），而不是挂 5 分钟
 * 2) 上游端口关闭时应立即 502
 *
 * 用法：node scripts/gateway-timeout-test.mjs
 * 需要 gateway 已构建（dist/）
 */
import net from 'node:net';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const GATEWAY = path.resolve(ROOT, '..', 'gateway');
const TOKEN = fs.readFileSync(path.resolve(ROOT, '..', 'data', 'admin.token'), 'utf8').trim();
const DEAD_PORT = 11499;
const HANG_PORT = 11498;
const GW_PORT = 8097;
const TIMEOUT_MS = 3000;

let pass = 0;
let fail = 0;
const ok = (m) => {
  pass++;
  console.log(`  PASS  ${m}`);
};
const bad = (m, d) => {
  fail++;
  console.log(`  FAIL  ${m}\n        ${d}`);
};

/** 接受连接但永不回响应 */
const hangServer = net.createServer((socket) => {
  socket.on('data', () => {});
  socket.on('error', () => {});
});
await new Promise((r) => hangServer.listen(HANG_PORT, '127.0.0.1', r));

function startGateway(upstream) {
  const child = spawn(process.execPath, ['dist/index.js'], {
    cwd: GATEWAY,
    env: {
      ...process.env,
      GATEWAY_PORT: String(GW_PORT),
      ADMIN_TOKEN: TOKEN,
      UPSTREAM_URL: upstream,
      UPSTREAM_HEADERS_TIMEOUT_MS: String(TIMEOUT_MS),
    },
    stdio: 'ignore',
  });
  return child;
}

async function waitUp() {
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${GW_PORT}/health`);
      if (r.ok) return true;
    } catch {
      /* 继续等 */
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

async function key() {
  const r = await fetch(`http://127.0.0.1:${GW_PORT}/admin/keys`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'timeout-test' }),
  });
  return (await r.json()).key;
}

/* ---- 场景 1：上游挂住不应答 ---- */
console.log(`网关超时验证（headers 上限设为 ${TIMEOUT_MS}ms）\n`);
let gw = startGateway(`http://127.0.0.1:${HANG_PORT}`);
await waitUp();
{
  const k = await key();
  const t0 = Date.now();
  const r = await fetch(`http://127.0.0.1:${GW_PORT}/v1/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${k}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'x',
      messages: [{ role: 'user', content: 'hi' }],
      max_tokens: 4,
    }),
  });
  const ms = Date.now() - t0;
  const body = await r.text();
  if (r.status === 503 && /backend_busy/.test(body)) ok(`上游卡住 → ${ms}ms 内返回 503 backend_busy`);
  else bad('上游卡住应快速失败', `status=${r.status} ${ms}ms ${body.slice(0, 160)}`);
  if (ms < TIMEOUT_MS + 5000) ok(`耗时 ${ms}ms 在超时上限附近，没有挂住`);
  else bad('耗时过长', `${ms}ms`);
}
gw.kill();
await new Promise((r) => setTimeout(r, 500));

/* ---- 场景 2：上游端口关闭 ---- */
gw = startGateway(`http://127.0.0.1:${DEAD_PORT}`);
await waitUp();
{
  const k = await key();
  const t0 = Date.now();
  const r = await fetch(`http://127.0.0.1:${GW_PORT}/v1/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${k}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'x', messages: [{ role: 'user', content: 'hi' }] }),
  });
  const ms = Date.now() - t0;
  const body = await r.text();
  if (r.status === 502 && /upstream_unavailable/.test(body)) ok(`端口关闭 → ${ms}ms 内返回 502 upstream_unavailable`);
  else bad('端口关闭应返回 502', `status=${r.status} ${ms}ms ${body.slice(0, 160)}`);
}
gw.kill();
hangServer.close();

console.log(`\n结果：${pass} 通过，${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
