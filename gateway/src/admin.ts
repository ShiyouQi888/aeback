import { Router } from 'express';
import { config } from './config.js';
import { upstreamFetch } from './upstream.js';
import {
  createKey,
  deleteKey,
  getDailyUsage,
  getKeyById,
  listKeys,
  pruneLogs,
  updateKey,
  usageSummary,
} from './db.js';
import { displayPrefix, generateKey, hashKey, parseAllowedModels } from './auth.js';

export const adminRouter = Router();

interface CreateBody {
  name?: unknown;
  allowedModels?: unknown;
  rpmLimit?: unknown;
  dailyTokenQuota?: unknown;
}

function normalizeModels(value: unknown): string[] {
  if (value === undefined) return ['*'];
  if (Array.isArray(value) && value.every((x) => typeof x === 'string')) {
    return value.length > 0 ? (value as string[]) : ['*'];
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    return value
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return ['*'];
}

function normalizeInt(value: unknown, fallback: number): number {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

/** 创建密钥 —— 明文只在这一次响应里出现 */
adminRouter.post('/keys', (req, res) => {
  const body = (req.body ?? {}) as CreateBody;
  const name = typeof body.name === 'string' && body.name.trim().length > 0 ? body.name.trim() : '未命名密钥';

  const raw = generateKey();
  const id = createKey({
    name,
    keyHash: hashKey(raw),
    keyPrefix: displayPrefix(raw),
    allowedModels: normalizeModels(body.allowedModels),
    rpmLimit: normalizeInt(body.rpmLimit, 0),
    dailyTokenQuota: normalizeInt(body.dailyTokenQuota, 0),
  });

  res.status(201).json({
    id,
    name,
    key: raw,
    notice: '这串密钥仅显示这一次，请立即复制保存。服务端只存哈希，无法再次找回。',
  });
});

adminRouter.get('/keys', (_req, res) => {
  const rows = listKeys().map((row) => {
    const used = getDailyUsage(row.id);
    return {
      id: row.id,
      name: row.name,
      keyPrefix: row.key_prefix,
      allowedModels: parseAllowedModels(row),
      rpmLimit: row.rpm_limit,
      dailyTokenQuota: row.daily_token_quota,
      enabled: row.enabled === 1,
      createdAt: row.created_at,
      lastUsedAt: row.last_used_at,
      today: {
        requests: used.requests,
        promptTokens: used.prompt_tokens,
        completionTokens: used.completion_tokens,
        totalTokens: used.prompt_tokens + used.completion_tokens,
      },
    };
  });
  res.json({ data: rows });
});

adminRouter.patch('/keys/:id', (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) {
    res.status(400).json({ error: { message: 'Invalid key id.' } });
    return;
  }
  const body = (req.body ?? {}) as Record<string, unknown>;

  const patch: Parameters<typeof updateKey>[1] = {};
  if (typeof body.name === 'string') patch.name = body.name.trim();
  if (body.allowedModels !== undefined) patch.allowedModels = normalizeModels(body.allowedModels);
  if (body.rpmLimit !== undefined) patch.rpmLimit = normalizeInt(body.rpmLimit, 0);
  if (body.dailyTokenQuota !== undefined) patch.dailyTokenQuota = normalizeInt(body.dailyTokenQuota, 0);
  if (typeof body.enabled === 'boolean') patch.enabled = body.enabled;

  if (!updateKey(id, patch)) {
    res.status(404).json({ error: { message: 'Key not found or nothing to update.' } });
    return;
  }
  res.json({ ok: true });
});

adminRouter.delete('/keys/:id', (req, res) => {
  const id = Number(req.params.id);
  if (!deleteKey(id)) {
    res.status(404).json({ error: { message: 'Key not found.' } });
    return;
  }
  res.json({ ok: true });
});

adminRouter.get('/keys/:id/usage', (req, res) => {
  const id = Number(req.params.id);
  const row = getKeyById(id);
  if (!row) {
    res.status(404).json({ error: { message: 'Key not found.' } });
    return;
  }
  const days = Math.min(90, Math.max(1, Number(req.query.days) || 7));
  res.json({ id, name: row.name, days: usageSummary(id, days) });
});

/** 上游健康检查 + 可用模型清单 */
adminRouter.get('/status', async (_req, res) => {
  try {
    const r = await upstreamFetch(`${config.upstream}/v1/models`, {
      headers: { authorization: `Bearer ${config.upstreamKey}` },
      signal: AbortSignal.timeout(4000),
    });
    const payload = (await r.json()) as { data?: Array<{ id?: string }> };
    res.json({
      upstream: { reachable: true, url: config.upstream },
      models: (payload.data ?? []).map((m) => m.id).filter(Boolean),
      gateway: { port: config.port, uptimeSeconds: Math.floor(process.uptime()) },
    });
  } catch (err) {
    res.json({
      upstream: { reachable: false, url: config.upstream, error: (err as Error).message },
      models: [],
      gateway: { port: config.port, uptimeSeconds: Math.floor(process.uptime()) },
    });
  }
});

/** 管理端模型清单：不按密钥白名单裁剪，用于客户端「我的模型 / 密钥」等管理页面 */
adminRouter.get('/models', async (_req, res) => {
  try {
    const r = await upstreamFetch(`${config.upstream}/v1/models`, {
      headers: { authorization: `Bearer ${config.upstreamKey}` },
      signal: AbortSignal.timeout(5000),
    });
    if (!r.ok) {
      res.status(502).json({ error: { message: `上游返回 ${r.status}` } });
      return;
    }
    res.json(await r.json());
  } catch (err) {
    res.status(502).json({ error: { message: (err as Error).message } });
  }
});

adminRouter.post('/prune', (_req, res) => {
  res.json({ deleted: pruneLogs(30) });
});
