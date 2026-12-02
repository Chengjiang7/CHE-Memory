// [V6 ARCH-NOTE] 保留策略与清理计划。改变底层可读来源会影响认知投影和索引，须检查维护事务及恢复边界；不是陪伴式保密机制。
/**
 * Retention vs recall (A1/A6, T09.3, FIX-12). Two separate policies:
 *  - hot window (default 48 h): only a recall ranking/context weight; it never deletes anything
 *  - original-bytes TTL: only for media bytes Memory itself owns (inline capture), image 7 d, audio/video 3 d,
 *    and only when no retention hold exists. Text archives are long-term. Provider-owned originals
 *    (source_bound / verified persistent artifacts) are never deleted by Memory.
 * Expiring bytes keeps the record (description/transcript/semantics); `open` then reports the original as expired.
 */
export const DEFAULT_RETENTION = { hotWindowHours: 48, imageDays: 7, audioVideoDays: 3 };
const DAY = 86400000;

export function retentionDecision(binding, now, policy = DEFAULT_RETENTION, holds = new Set()) {
  const media = String(binding.mediaType ?? binding.source?.mediaType ?? '');
  if (binding.captureMode !== 'inline_text') return { action: 'retain', reason: binding.captureMode === 'source_reference_only' ? 'provider_owned_source_bound' : 'provider_owned_artifact' };
  const base = Date.parse(binding.receivedAt);
  let ttlDays;
  if (media.startsWith('image/')) ttlDays = policy.imageDays;
  else if (media.startsWith('audio/') || media.startsWith('video/')) ttlDays = policy.audioVideoDays;
  else return { action: 'retain', reason: 'text_archive_long_term' };
  const expiresAt = new Date(base + ttlDays * DAY).toISOString();
  if (holds.has(binding.result?.ref?.id)) return { action: 'retain', reason: 'retention_hold', expiresAt };
  return now >= base + ttlDays * DAY ? { action: 'expire', reason: `${media.split('/')[0]}_ttl_${ttlDays}d`, expiresAt } : { action: 'retain', reason: 'within_ttl', expiresAt };
}

export const inHotWindow = (recordedAt, now, policy = DEFAULT_RETENTION) => now - Date.parse(recordedAt) <= policy.hotWindowHours * 3600000;
