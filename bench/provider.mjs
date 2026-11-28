import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

export const DEFAULT_URL = 'https://opencode.ai/inference/go/openai/v1/chat/completions';
export const DEFAULT_MODEL = 'deepseek-v4.1-flash';
export const sha = text => createHash('sha256').update(text).digest('hex');

export async function providerConfig() {
  const url = new URL(process.env.OPENCODE_GO_CHAT_URL || DEFAULT_URL);
  const override = url.href !== DEFAULT_URL;
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (url.username || url.password || url.search || url.hash ||
      (url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')))
    throw new Error('API 地址须为 HTTPS 或本机 HTTP，且使用完整的 chat/completions 路径');
  if (override && !process.env.OPENCODE_GO_API_KEY)
    throw new Error('自定义 API 地址须配套指定 OPENCODE_GO_API_KEY');
  const key = process.env.OPENCODE_GO_API_KEY;
  if (!key?.trim()) throw new Error('请通过环境变量 OPENCODE_GO_API_KEY 配置 API 密钥。');
  return { url, key };
}

class ProviderError extends Error {
  constructor(message, status, retryAt) {
    super(message);
    this.code = status ? 'HTTP_' + status : 'PROVIDER_ERROR';
    this.status = status;
    this.retryAt = retryAt;
  }
}

export function provider({ url, key }, signal, logError, logUsage, active) {
  const redact = text => String(text ?? '').replaceAll(key, '[redacted]').replace(/oc_sk_[A-Za-z0-9_-]+/g, '[redacted]');
  async function chat({ model, messages, tools, phase, tag, suite, session, persona, max_tokens, maxAttempts = 6 }) {
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      signal.throwIfAborted();
      const started = performance.now();
      active({ suite, phase, id: tag, attempt });
      try {
        const request = { model, messages, temperature: 0, ...(Number.isInteger(max_tokens)?{max_tokens}:{}), ...(tools?.length ? { tools } : {}) };
        if (model.startsWith('deepseek-') || model === 'deepseekv4.1f') request.thinking = { type: 'disabled' };
        if (model.startsWith('qwen3.')) { request.enable_thinking = false; request.thinking = { type: 'disabled' }; }
        const response = await fetch(url, {
          method: 'POST', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(180000)]),
          headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key,
            'user-agent': 'CHE-Memory-Benchmark/1.0', 'x-opencode-session': sha(session).slice(0, 32) },
          body: JSON.stringify(request),
        });
        if (!response.ok) {
          const body = await response.text();
          let message = response.statusText;
          try {
            const data = JSON.parse(body);
            message = data.error?.message ?? data.message ?? message;
          } catch { /* Some upstream proxies return HTML. Status is sufficient. */ }
          const raw = response.headers.get('retry-after');
          const retryAt = raw ? (/^\d+$/.test(raw) ? Date.now() + Number(raw) * 1000 : Date.parse(raw)) : undefined;
          throw new ProviderError(redact(message).slice(0, 500), response.status, Number.isFinite(retryAt) ? retryAt : undefined);
        }
        const data = await response.json();
        const usage = data.usage ?? {};
        logUsage({ suite, phase, persona, id: tag, model: redact(data.model ?? model), requested_model: model,
          prompt_tokens: usage.prompt_tokens ?? null, completion_tokens: usage.completion_tokens ?? null,
          elapsed_ms: Math.round(performance.now() - started) });
        const msg = data.choices?.[0]?.message;
        const hasTools = Array.isArray(msg?.tool_calls) && msg.tool_calls.length > 0;
        if (!hasTools && (typeof msg?.content !== 'string' || !msg.content.trim()))
          throw new ProviderError('模型返回了空文本');
        if (typeof msg?.content === 'string') msg.content = redact(msg.content);
        if (data.model) data.model = redact(data.model);
        return data;
      } catch (error) {
        signal.throwIfAborted();
        logError(error, { suite, phase, persona, id: tag, model, attempt });
        const retry = !error.status || [408, 425, 429, 500, 502, 503, 504].includes(error.status);
        const jitter = Math.floor(Math.random() * 1000);
        const backoff = Math.min(20000, 1000 * (2 ** (attempt - 1))) + jitter;
        const waitMs = error.retryAt === undefined ? backoff : Math.max(jitter, error.retryAt - Date.now() + jitter);
        const limit = error.status === 429 ? maxAttempts : Math.min(maxAttempts, 3);
        if (!retry || attempt >= limit || waitMs > 60000) throw error;
        await delay(waitMs, undefined, { signal });
      }
    }
  }
  return { chat, redact };
}
