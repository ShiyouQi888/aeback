/**
 * 转发到推理后端的统一入口。
 *
 * 为什么需要它：
 * 1. 后端（llama-server）会被重启，而 Node 的 fetch 走 undici 连接池。
 *    池里可能残留指向「已被杀掉的后端」的半开连接 —— 请求既不报错也不返回，
 *    一直挂到 undici 的 300s headers 超时才失败。实际表现就是「网关假死」。
 * 2. 后端 slot 满时（并发数不够），请求同样拿不到响应头。
 *
 * 因此这里做两件事：
 * - 给「拿到响应头」加一个可配置上限（默认 100s），超时立刻失败，让调用方回 503 而不是挂 5 分钟；
 * - 网络类错误自动重试一次（重试会换新连接，绕过 stale socket）。
 *
 * 注意：只限制到「响应头到达」为止，流式正文可以继续很久（生成长回复不受影响）。
 */

export class UpstreamTimeoutError extends Error {
  constructor(ms: number) {
    super(`后端在 ${Math.round(ms / 1000)}s 内没有响应（可能正在加载模型或 slot 已占满）`);
    this.name = 'UpstreamTimeoutError';
  }
}

export interface UpstreamOptions {
  /** 等响应头的上限，默认取环境变量 UPSTREAM_HEADERS_TIMEOUT_MS，再默认 100s */
  headersTimeoutMs?: number;
  /** 网络错误重试次数，默认 1 */
  retries?: number;
}

/** 默认「等响应头」上限（毫秒）：后端忙/卡住时尽快失败，而不是挂到 undici 的 300s */
export const DEFAULT_HEADERS_TIMEOUT_MS = (() => {
  const raw = Number(process.env.UPSTREAM_HEADERS_TIMEOUT_MS);
  return Number.isFinite(raw) && raw >= 1000 ? raw : 100_000;
})();

/** 只把网络类错误当成可重试；HTTP 状态码错误（res.ok=false）不重试 */
function isNetworkError(err: unknown): boolean {
  const e = err as { name?: string; message?: string; cause?: { code?: string } };
  if (e?.name === 'AbortError' || e?.name === 'UpstreamTimeoutError') return false;
  const code = e?.cause?.code ?? '';
  if (['ECONNREFUSED', 'ECONNRESET', 'EPIPE', 'ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT'].includes(code)) {
    return true;
  }
  return /fetch failed|socket hang up/i.test(e?.message ?? '');
}

export async function upstreamFetch(
  url: string,
  init: RequestInit = {},
  options: UpstreamOptions = {},
): Promise<Response> {
  const headersTimeoutMs = options.headersTimeoutMs ?? DEFAULT_HEADERS_TIMEOUT_MS;
  const retries = options.retries ?? 1;

  let lastError: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, headersTimeoutMs);

    // 调用方自己的 signal（例如客户端断开）也要能中断
    if (init.signal) {
      if (init.signal.aborted) controller.abort();
      else init.signal.addEventListener('abort', () => controller.abort(), { once: true });
    }

    try {
      // 不把 timeout 的 signal 传给正文读取：abort 只在 await fetch 期间生效
      const res = await fetch(url, { ...init, signal: controller.signal });
      return res;
    } catch (err) {
      lastError = err;
      if (timedOut) throw new UpstreamTimeoutError(headersTimeoutMs);
      if (!isNetworkError(err) || attempt === retries) throw err;
      // 重试前稍等，让连接池丢弃坏连接
      await new Promise((resolve) => setTimeout(resolve, 150));
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError;
}
