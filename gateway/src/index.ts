import express from 'express';
import os from 'node:os';
import { config } from './config.js';
import { requireAdmin, requireApiKey } from './auth.js';
import { listModels, proxyToUpstream } from './proxy.js';
import { anthropicCountTokens, anthropicMessages } from './anthropic.js';
import { adminRouter } from './admin.js';

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '32mb' }));

/**
 * 全局放开 CORS：桌面客户端（Tauri webview 的源是 http://tauri.localhost）和浏览器都要跨域访问。
 * 安全性由 API key / 管理令牌保证，与来源无关。
 */
app.use((req, res, next) => {
  res.setHeader('access-control-allow-origin', '*');
  res.setHeader('access-control-allow-headers', 'authorization, content-type, x-admin-token');
  res.setHeader('access-control-allow-methods', 'GET, POST, PATCH, DELETE, OPTIONS');
  res.setHeader('access-control-max-age', '600');
  if (req.method === 'OPTIONS') {
    res.sendStatus(204);
    return;
  }
  next();
});

app.get('/health', (_req, res) => {
  res.json({ ok: true, uptimeSeconds: Math.floor(process.uptime()) });
});

app.get('/v1/models', requireApiKey, listModels);

/** Anthropic Messages API 兼容层：必须注册在下面的 /v1 catch-all 之前，否则会被转发到上游 */
app.post('/v1/messages', requireApiKey, anthropicMessages);
app.post('/v1/messages/count_tokens', requireApiKey, anthropicCountTokens);

/** 其余 /v1 端点全部转发给 llama-server（chat/completions、completions、embeddings 等） */
app.post(/^\/v1\/.+$/, requireApiKey, proxyToUpstream);

app.use('/admin', requireAdmin, adminRouter);

app.use((_req, res) => {
  res.status(404).json({ error: { message: 'Not found. Available: /v1/models, /v1/chat/completions, /admin/*', code: 'not_found' } });
});

const lanAddresses = (): string[] => {
  const out: string[] = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const info of list ?? []) {
      if (info.family === 'IPv4' && !info.internal) out.push(info.address);
    }
  }
  return out;
};

const server = app.listen(config.port, config.host, () => {
  const line = '─'.repeat(58);
  console.log(line);
  console.log('  本地大模型 API 网关已启动');
  console.log(line);
  console.log(`  监听        http://${config.host}:${config.port}`);
  for (const ip of lanAddresses()) {
    console.log(`  局域网      http://${ip}:${config.port}/v1`);
  }
  console.log(`  推理后端    ${config.upstream}`);
  console.log(`  数据库      ${config.dbPath}`);
  console.log(`  管理令牌    ${config.adminToken}`);
  console.log(line);
  console.log('  提示：推理后端必须只绑 127.0.0.1，外部只能经由本网关访问');
  console.log(line);
});

server.on('error', (err: NodeJS.ErrnoException) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`端口 ${config.port} 已被占用。设置环境变量 GATEWAY_PORT 换一个端口。`);
  } else {
    console.error('网关启动失败：', err.message);
  }
  process.exit(1);
});

const shutdown = (signal: string): void => {
  console.log(`\n收到 ${signal}，正在关闭网关…`);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
};

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
