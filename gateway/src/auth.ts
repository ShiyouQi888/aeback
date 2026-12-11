import crypto from 'node:crypto';
import type { Request, Response, NextFunction } from 'express';
import { findKeyByHash, touchKey, type ApiKeyRow } from './db.js';
import { isAdminTokenValid } from './config.js';

export const KEY_PREFIX = 'sk-lan-';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      apiKey?: ApiKeyRow;
    }
  }
}

/** 生成 128 位熵的密钥，形如 sk-lan-3f9a... */
export function generateKey(): string {
  return KEY_PREFIX + crypto.randomBytes(16).toString('hex');
}

/** 只存哈希，明文仅创建时返回一次 */
export function hashKey(raw: string): string {
  return crypto.createHash('sha256').update(raw, 'utf8').digest('hex');
}

/** 列表页展示用，不泄露完整密钥 */
export function displayPrefix(raw: string): string {
  return `${raw.slice(0, KEY_PREFIX.length + 6)}…${raw.slice(-4)}`;
}

export function parseAllowedModels(row: ApiKeyRow): string[] {
  try {
    const parsed: unknown = JSON.parse(row.allowed_models);
    if (Array.isArray(parsed) && parsed.every((x) => typeof x === 'string')) {
      return parsed as string[];
    }
  } catch {
    /* 落回全放行 */
  }
  return ['*'];
}

export function modelAllowed(allowed: string[], model: string): boolean {
  if (allowed.includes('*')) return true;
  return allowed.some((m) => m === model || model.endsWith('/' + m) || model.startsWith(m));
}

/* ---------- RPM 滑动窗口（内存，重启清零可接受） ---------- */

const buckets = new Map<number, number[]>();
const WINDOW_MS = 60_000;

export interface RpmResult {
  ok: boolean;
  retryAfter: number;
  remaining: number;
}

export function checkRpm(keyId: number, limit: number): RpmResult {
  if (limit <= 0) return { ok: true, retryAfter: 0, remaining: -1 };

  const now = Date.now();
  const hits = (buckets.get(keyId) ?? []).filter((t) => now - t < WINDOW_MS);

  if (hits.length >= limit) {
    buckets.set(keyId, hits);
    const retryAfter = Math.max(1, Math.ceil((WINDOW_MS - (now - hits[0])) / 1000));
    return { ok: false, retryAfter, remaining: 0 };
  }

  hits.push(now);
  buckets.set(keyId, hits);
  return { ok: true, retryAfter: 0, remaining: limit - hits.length };
}

/** 周期性回收空桶，避免长期运行内存缓慢增长 */
setInterval(() => {
  const now = Date.now();
  for (const [id, hits] of buckets) {
    const alive = hits.filter((t) => now - t < WINDOW_MS);
    if (alive.length === 0) buckets.delete(id);
    else buckets.set(id, alive);
  }
}, 5 * 60_000).unref();

/* ---------- 鉴权中间件 ---------- */

export function requireApiKey(req: Request, res: Response, next: NextFunction): void {
  // Anthropic 兼容端点（/v1/messages*）必须返回 Anthropic 风格的错误体，Claude Code 才认
  const isAnthropic = req.path.startsWith('/v1/messages');
  const fail = (status: number, message: string, code: string): void => {
    if (isAnthropic) {
      res.status(status).json({ type: 'error', error: { type: 'authentication_error', message } });
      return;
    }
    res.status(status).json({ error: { message, type: 'invalid_request_error', code } });
  };

  // 优先级：Authorization: Bearer → x-api-key（Claude Code 用后者）
  const header = req.header('authorization') ?? '';
  const bearer = /^Bearer\s+(.+)$/i.exec(header.trim())?.[1]?.trim();
  const xApiKey = (req.header('x-api-key') ?? '').trim();
  const raw = bearer !== undefined && bearer.length > 0 ? bearer : xApiKey;

  if (raw.length === 0) {
    fail(401, 'Missing API key. Send it as: Authorization: Bearer sk-lan-... or x-api-key: sk-lan-...', 'missing_api_key');
    return;
  }

  const row = findKeyByHash(hashKey(raw));
  if (!row) {
    fail(401, 'Invalid API key provided.', 'invalid_api_key');
    return;
  }
  if (row.enabled !== 1) {
    fail(403, 'This API key has been disabled.', 'key_disabled');
    return;
  }

  req.apiKey = row;
  touchKey(row.id);
  next();
}

export function requireAdmin(req: Request, res: Response, next: NextFunction): void {
  const header = req.header('authorization') ?? '';
  const token = /^Bearer\s+(.+)$/i.exec(header.trim())?.[1]?.trim() ?? req.header('x-admin-token') ?? '';
  if (!isAdminTokenValid(token)) {
    res.status(401).json({ error: { message: 'Admin token invalid.', code: 'invalid_admin_token' } });
    return;
  }
  next();
}
