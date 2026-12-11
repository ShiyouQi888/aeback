import crypto from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs';

const env = (name: string, fallback: string): string => {
  const v = process.env[name];
  return v !== undefined && v.length > 0 ? v : fallback;
};

/** 项目根目录（gateway/ 的上一级） */
export const ROOT = path.resolve(import.meta.dirname, '..', '..');

const dataDir = path.join(ROOT, 'data');
fs.mkdirSync(dataDir, { recursive: true });

/**
 * 首次启动时生成管理员令牌并落盘，避免每次重启都变。
 */
function resolveAdminToken(): string {
  const fromEnv = process.env.ADMIN_TOKEN;
  if (fromEnv && fromEnv.length > 0) return fromEnv;

  const tokenFile = path.join(dataDir, 'admin.token');
  if (fs.existsSync(tokenFile)) {
    return fs.readFileSync(tokenFile, 'utf8').trim();
  }
  const generated = 'adm-' + crypto.randomBytes(24).toString('base64url');
  fs.writeFileSync(tokenFile, generated, { encoding: 'utf8', mode: 0o600 });
  return generated;
}

/**
 * 网关转发给 llama-server 时使用的内部密钥。
 * 必须持久化：网关和 llama-server 是两个进程，要读到同一个值。
 */
function resolveUpstreamKey(): string {
  const fromEnv = process.env.UPSTREAM_KEY;
  if (fromEnv && fromEnv.length > 0) return fromEnv;

  const keyFile = path.join(dataDir, 'upstream.key');
  if (fs.existsSync(keyFile)) {
    return fs.readFileSync(keyFile, 'utf8').trim();
  }
  const generated = 'internal-' + crypto.randomBytes(16).toString('hex');
  fs.writeFileSync(keyFile, generated, { encoding: 'utf8', mode: 0o600 });
  return generated;
}

export const config = {
  /** 对外网关端口，局域网内其他设备访问这里（8080 常被 httpd 等占用，默认用 8088） */
  port: Number(env('GATEWAY_PORT', '8088')),
  /** 绑定 0.0.0.0 才能被局域网访问 */
  host: env('GATEWAY_HOST', '0.0.0.0'),
  /**
   * 上游推理后端，只要实现 OpenAI 兼容 /v1 即可。
   * 默认指向本机 Ollama（11434）；换成自己编译的 llama.cpp router 时设 UPSTREAM_URL=http://127.0.0.1:8081。
   * 无论哪种后端都必须只绑回环，外部只能经由网关访问。
   */
  upstream: env('UPSTREAM_URL', 'http://127.0.0.1:11434'),
  /** 网关转发给 llama-server 时使用的内部密钥，不对外暴露 */
  upstreamKey: resolveUpstreamKey(),
  dbPath: env('DB_PATH', path.join(dataDir, 'gateway.db')),
  adminToken: resolveAdminToken(),
  /** 单次请求允许的最大输出 token，防止误配把显存打爆 */
  maxTokensCap: Number(env('MAX_TOKENS_CAP', '8192')),
} as const;

export const isAdminTokenValid = (candidate: string | undefined): boolean => {
  if (!candidate) return false;
  const a = Buffer.from(candidate);
  const b = Buffer.from(config.adminToken);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};
