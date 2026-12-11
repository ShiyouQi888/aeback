import { DatabaseSync } from 'node:sqlite';
import { config } from './config.js';

export const db = new DatabaseSync(config.dbPath);

db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS api_keys (
    id                INTEGER PRIMARY KEY AUTOINCREMENT,
    name              TEXT    NOT NULL,
    key_hash          TEXT    NOT NULL UNIQUE,
    key_prefix        TEXT    NOT NULL,
    allowed_models    TEXT    NOT NULL DEFAULT '["*"]',
    rpm_limit         INTEGER NOT NULL DEFAULT 0,
    daily_token_quota INTEGER NOT NULL DEFAULT 0,
    enabled           INTEGER NOT NULL DEFAULT 1,
    created_at        TEXT    NOT NULL,
    last_used_at      TEXT
  );

  CREATE TABLE IF NOT EXISTS daily_usage (
    key_id            INTEGER NOT NULL,
    day               TEXT    NOT NULL,
    requests          INTEGER NOT NULL DEFAULT 0,
    prompt_tokens     INTEGER NOT NULL DEFAULT 0,
    completion_tokens INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (key_id, day)
  );

  CREATE TABLE IF NOT EXISTS request_log (
    id                INTEGER PRIMARY KEY AUTOINCREMENT,
    key_id            INTEGER NOT NULL,
    model             TEXT    NOT NULL DEFAULT '',
    prompt_tokens     INTEGER NOT NULL DEFAULT 0,
    completion_tokens INTEGER NOT NULL DEFAULT 0,
    status            INTEGER NOT NULL DEFAULT 200,
    latency_ms        INTEGER NOT NULL DEFAULT 0,
    created_at        TEXT    NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_keys_hash   ON api_keys(key_hash);
  CREATE INDEX IF NOT EXISTS idx_log_created ON request_log(created_at);
`);

export interface ApiKeyRow {
  id: number;
  name: string;
  key_hash: string;
  key_prefix: string;
  allowed_models: string;
  rpm_limit: number;
  daily_token_quota: number;
  enabled: number;
  created_at: string;
  last_used_at: string | null;
}

export interface UsageRow {
  key_id: number;
  day: string;
  requests: number;
  prompt_tokens: number;
  completion_tokens: number;
}

const n = (v: number | bigint): number => Number(v);

export const today = (): string => new Date().toISOString().slice(0, 10);

export function findKeyByHash(hash: string): ApiKeyRow | undefined {
  return db.prepare('SELECT * FROM api_keys WHERE key_hash = ?').get(hash) as ApiKeyRow | undefined;
}

export function getKeyById(id: number): ApiKeyRow | undefined {
  return db.prepare('SELECT * FROM api_keys WHERE id = ?').get(id) as ApiKeyRow | undefined;
}

export interface CreateKeyInput {
  name: string;
  keyHash: string;
  keyPrefix: string;
  allowedModels: string[];
  rpmLimit: number;
  dailyTokenQuota: number;
}

export function createKey(input: CreateKeyInput): number {
  const r = db
    .prepare(
      `INSERT INTO api_keys (name, key_hash, key_prefix, allowed_models, rpm_limit, daily_token_quota, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.name,
      input.keyHash,
      input.keyPrefix,
      JSON.stringify(input.allowedModels),
      input.rpmLimit,
      input.dailyTokenQuota,
      new Date().toISOString(),
    );
  return n(r.lastInsertRowid);
}

export function listKeys(): ApiKeyRow[] {
  return db.prepare('SELECT * FROM api_keys ORDER BY id DESC').all() as unknown as ApiKeyRow[];
}

export interface UpdateKeyInput {
  name?: string;
  allowedModels?: string[];
  rpmLimit?: number;
  dailyTokenQuota?: number;
  enabled?: boolean;
}

export function updateKey(id: number, patch: UpdateKeyInput): boolean {
  const sets: string[] = [];
  const args: (string | number)[] = [];

  if (patch.name !== undefined) {
    sets.push('name = ?');
    args.push(patch.name);
  }
  if (patch.allowedModels !== undefined) {
    sets.push('allowed_models = ?');
    args.push(JSON.stringify(patch.allowedModels));
  }
  if (patch.rpmLimit !== undefined) {
    sets.push('rpm_limit = ?');
    args.push(patch.rpmLimit);
  }
  if (patch.dailyTokenQuota !== undefined) {
    sets.push('daily_token_quota = ?');
    args.push(patch.dailyTokenQuota);
  }
  if (patch.enabled !== undefined) {
    sets.push('enabled = ?');
    args.push(patch.enabled ? 1 : 0);
  }
  if (sets.length === 0) return false;

  args.push(id);
  const r = db.prepare(`UPDATE api_keys SET ${sets.join(', ')} WHERE id = ?`).run(...args);
  return n(r.changes) > 0;
}

export function deleteKey(id: number): boolean {
  const r = db.prepare('DELETE FROM api_keys WHERE id = ?').run(id);
  return n(r.changes) > 0;
}

export function touchKey(id: number): void {
  db.prepare('UPDATE api_keys SET last_used_at = ? WHERE id = ?').run(new Date().toISOString(), id);
}

export function getDailyUsage(keyId: number, day = today()): UsageRow {
  const row = db
    .prepare('SELECT * FROM daily_usage WHERE key_id = ? AND day = ?')
    .get(keyId, day) as UsageRow | undefined;
  return row ?? { key_id: keyId, day, requests: 0, prompt_tokens: 0, completion_tokens: 0 };
}

export function addUsage(keyId: number, promptTokens: number, completionTokens: number): void {
  db.prepare(
    `INSERT INTO daily_usage (key_id, day, requests, prompt_tokens, completion_tokens)
     VALUES (?, ?, 1, ?, ?)
     ON CONFLICT(key_id, day) DO UPDATE SET
       requests          = requests + 1,
       prompt_tokens     = prompt_tokens + excluded.prompt_tokens,
       completion_tokens = completion_tokens + excluded.completion_tokens`,
  ).run(keyId, today(), promptTokens, completionTokens);
}

export function logRequest(
  keyId: number,
  model: string,
  promptTokens: number,
  completionTokens: number,
  status: number,
  latencyMs: number,
): void {
  db.prepare(
    `INSERT INTO request_log (key_id, model, prompt_tokens, completion_tokens, status, latency_ms, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(keyId, model, promptTokens, completionTokens, status, latencyMs, new Date().toISOString());
}

export function usageSummary(keyId: number, days = 7): UsageRow[] {
  const since = new Date(Date.now() - days * 86400_000).toISOString().slice(0, 10);
  return db
    .prepare('SELECT * FROM daily_usage WHERE key_id = ? AND day >= ? ORDER BY day DESC')
    .all(keyId, since) as unknown as UsageRow[];
}

/** 清理 30 天前的请求明细，避免日志表无限膨胀 */
export function pruneLogs(retainDays = 30): number {
  const cutoff = new Date(Date.now() - retainDays * 86400_000).toISOString();
  const r = db.prepare('DELETE FROM request_log WHERE created_at < ?').run(cutoff);
  return n(r.changes);
}
