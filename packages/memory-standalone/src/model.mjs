// [V6 ARCH-NOTE] 外部模型 HTTP 基础设施。端点、请求、凭据与超时属于传输层；资源准入和使用量合同由上层 router/Session 接入。不要把模型响应直接当权威认知。
import { setTimeout as delay } from 'node:timers/promises';
import { issue } from '../../memory-filestore/src/storage/fsio.mjs';

export function endpointFor(value, operation, { local = false } = {}) {
  const base = new URL(value);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname);
  if (base.username || base.password || base.search || base.hash ||
      (base.protocol !== 'https:' && !(base.protocol === 'http:' && loopback)) || (local && !loopback))
    throw issue('ADMISSION_REJECTED', 'model.config', 'use HTTPS for a remote API and a loopback URL for local models');
  const prefix = base.pathname.replace(/\/+$/, '');
  base.pathname = prefix.endsWith('/' + operation) ? prefix : prefix + '/' + operation;
  return base;
}

const RETRYABLE_HTTP = new Set([408, 425, 429, 500, 502, 503, 504]);

export async function modelPost(url, payload, { keyEnv, timeoutMs = 20000, maxAttempts = 3, signal }  = {}) {
  const key = keyEnv && process.env[keyEnv];
  if (keyEnv && !key) throw issue('MODEL_KEY_MISSING', 'model.request', `environment variable ${keyEnv} is empty`);

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const response = await fetch(url, {
      method: 'POST',
      redirect: 'error',
      signal: signal?AbortSignal.any([signal,AbortSignal.timeout(Math.max(1,Math.ceil(timeoutMs)))]):AbortSignal.timeout(Math.max(1, Math.ceil(timeoutMs))),
      headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) },
      body: JSON.stringify(payload),
    });
    if (!response.ok) {
      const retryAfter = response.headers.get('retry-after');
      await response.body?.cancel();
      if (RETRYABLE_HTTP.has(response.status) && attempt < maxAttempts) {
        const parsedWait = retryAfter
          ? (/^\d+$/.test(retryAfter.trim()) ? Number(retryAfter.trim()) * 1000 : Math.max(0, Date.parse(retryAfter) - Date.now()))
          : 1200 * attempt;
        const waitMs = Number.isFinite(parsedWait) ? Math.min(Math.max(parsedWait, 200), 15000) : 1200 * attempt;
        await delay(waitMs);
        continue;
      }
      throw issue('MODEL_HTTP_ERROR', 'model.request', `provider HTTP ${response.status}`);
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > 2 * 1024 * 1024) throw issue('MODEL_OUTPUT_LIMIT', 'model.response', 'provider response exceeds 2 MiB');
      chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  }
}
