// [V6 ARCH-NOTE] 原始来源捕获适配：输入进入 FileStore 的 ingest 机制。原始来源身份和版本是后续引用、去重与证据定位的基础；捕获成功不代表知识形成完成。
import { createHash } from 'node:crypto';
import { issue } from '../../memory-filestore/src/storage/fsio.mjs';
import { canonicalSourceId } from '../../memory-filestore/src/trust.mjs';

export function captureSource(profile, auth, store, event) {
  const { text, key, version = 'v1', scopeId = profile.defaultScopeId, speakerId, occurredAt, timeZone,
    conversation = 'standalone', mediaType = 'text/plain' } = event;
  if (typeof text !== 'string' || typeof key !== 'string' || !key || typeof version !== 'string' || !version)
    throw issue('ADMISSION_REJECTED', 'capture', 'capture requires text, a nonempty stable key, and a source version');
  const ingress = { ...profile.source, sourceKey: key, sourceVersion: version, subjectId: profile.subjectId,
    conversationRef: conversation, conversationKind: 'private', participation: 'participating',
    verificationRef: `local-profile:${profile.principal.id}`, speakerId, occurredAt, sourceTimeZone: timeZone };
  const contentHash = createHash('sha256').update(text).digest('hex');
  return {
    scopeId, ingress,
    request: { source: { sourceId: canonicalSourceId(ingress), sourceVersion: version, mediaType, contentHash },
      capture: { mode: 'inline_text', text, contentHash }, subjectId: profile.subjectId, scope: auth.scopeObject(store, scopeId),
      sourceSystem: ingress.sourceSystem, sourceKey: key },
  };
}
