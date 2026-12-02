import { issue } from '../../../memory-filestore/src/storage/fsio.mjs';

/**
 * Build a concise preview preserving the first and last `edgeChars` characters
 * of a raw model response for truncation diagnostics.
 */
export function buildRawPreview(raw, edgeChars = 200) {
  const text = typeof raw === 'string' ? raw : JSON.stringify(raw ?? '');
  if (text.length <= edgeChars * 2) return text;
  const omitted = text.length - edgeChars * 2;
  return `${text.slice(0, edgeChars)}\n... [truncated ${omitted} chars] ...\n${text.slice(-edgeChars)}`;
}

/**
 * Detect whether a failed JSON string appears to be truncated / unclosed
 * (rather than completely non-JSON text or a schema-validation error).
 */
export function isLikelyTruncatedJson(content) {
  if (typeof content !== 'string') return false;
  let text = content.trim();
  if (!text) return false;
  const openFence = text.match(/^```(?:json)?\s*([\s\S]*)$/i);
  if (openFence) {
    const body = openFence[1];
    const closeIdx = body.lastIndexOf('```');
    text = (closeIdx >= 0 ? body.slice(0, closeIdx) : body).trim();
  }
  const firstObj = text.indexOf('{');
  const firstArr = text.indexOf('[');
  const start = firstObj === -1 ? firstArr : (firstArr === -1 ? firstObj : Math.min(firstObj, firstArr));
  if (start === -1) return false;
  const slice = text.slice(start);
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < slice.length; i++) {
    const ch = slice[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '{' || ch === '[') {
      depth++;
    } else if (ch === '}' || ch === ']') {
      depth--;
      if (depth < 0) return false;
    }
  }
  return inString || depth > 0;
}

/**
 * Parse an OpenAI-compatible chat completion response while preserving `finish_reason`.
 * If `finish_reason === 'length'`, throws an `OUTPUT_TRUNCATED` error with `finishReason`
 * and a head/tail 200-char `rawPreview`.
 */
export function parseOpenAICompletion(data) {
  const choice = data?.choices?.[0];
  const finishReason = choice?.finish_reason ?? null;
  const content = choice?.message?.content;
  if (finishReason === 'length') {
    const rawPreview = buildRawPreview(typeof content === 'string' ? content : data, 200);
    const err = issue(
      'OUTPUT_TRUNCATED',
      'runtime.llm-client',
      '模型输出因达到长度上限被截断 (finish_reason=length)'
    );
    err.finishReason = 'length';
    err.rawPreview = rawPreview;
    throw err;
  }
  return {
    content,
    finishReason,
    usage: data?.usage ?? null,
    model: data?.model ?? null,
    raw: data,
  };
}

/**
 * Guard helper for callers that may receive either an unwrapped value or a raw
 * OpenAI-compatible completion payload.
 */
export function assertCompletionNotTruncated(data) {
  if (data && typeof data === 'object' && Array.isArray(data.choices)) {
    return parseOpenAICompletion(data);
  }
  return null;
}
