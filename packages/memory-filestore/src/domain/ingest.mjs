// [V6 ARCH-NOTE] 原始输入的物理摄取计划。来源、版本、作用域与去重结果影响所有上层证据；知识抽取与调度应发生在成功提交之后。
import { createHash } from 'node:crypto';
import { canonicalSourceId } from '../trust.mjs';
import { issue, safeName } from '../storage/fsio.mjs';
import { refKey } from '../storage/ledger.mjs';
import { sourceKey, physicalKey } from '../storage/state.mjs';
import { isValidTimeZone, offsetMinutes, timePrecision } from './temporal.mjs';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');

/**
 * Plan an ingest (A2/T03): returns {result} for idempotent/deferred outcomes, or {result, change}
 * that the Owner must persist before acknowledging. Identity rules:
 *  - (subjectId, scopeId, sourceId, sourceVersion) → one deterministic source Record (FIX-20)
 *  - same (sourceId, sourceVersion) with a different contentHash in ANY scope → VERSION_CONFLICT (FIX-15)
 *  - re-delivery after an owner deletion barrier → context_only, never resurrected
 */
export async function planIngest(store, input, execution) {
  store.assertWritable('ingest');
  store.validateScope(input.scope, execution, 'ingest');
  if (input.subjectId !== execution.subjectId) throw issue('SCOPE_MISMATCH', 'ingest', 'subjectId mismatch');
  const ingress = execution.ingress;
  if (ingress && (input.source.sourceId !== canonicalSourceId(ingress) || input.source.sourceVersion !== ingress.sourceVersion ||
      ingress.sourceSystem !== input.sourceSystem || ingress.sourceKey !== input.sourceKey))
    throw issue('ADMISSION_REJECTED', 'ingest', 'source identity differs from trusted ingress');
  const s = store.state;
  const contentHash = input.capture.contentHash ?? input.source.contentHash;
  const key = sourceKey(input.source, input.subjectId, input.scope.memoryScopeId);
  const existing = s.sources.get(key);
  if (existing?.deletedBy)
    return { result: { status: 'context_only', durability: 'not_committed', reason: `source_deleted_by_owner_barrier:${existing.deletedBy}` } };
  const physical = s.physicalSources.get(physicalKey(input.source));
  if (existing) {
    const stored = existing.contentHash ?? existing.source.contentHash ?? existing.result.contentHash;
    if (stored !== contentHash) throw issue('VERSION_CONFLICT', 'ingest', `same source version has different contentHash (stored ${stored}, got ${contentHash})`);
    const previous = existing.result;
    if (previous.status === 'stored_reference_only') return { result: previous };
    return { result: { ...previous, status: 'duplicate' } };
  }
  if (physical && contentHash && physical.contentHash !== contentHash)
    throw issue('VERSION_CONFLICT', 'ingest', `source ${input.source.sourceId}@${input.source.sourceVersion} already admitted with contentHash ${physical.contentHash}; got ${contentHash}`);
  let durability = 'owned_snapshot';
  let body;
  if (input.capture.mode === 'inline_text') {
    body = Buffer.from(input.capture.text, 'utf8');
    if (sha(body) !== input.capture.contentHash || (input.source.contentHash && input.source.contentHash !== input.capture.contentHash))
      return { result: { status: 'deferred_to_source', durability: 'not_committed', reason: 'content_hash_mismatch' } };
  } else if (input.capture.mode === 'durable_artifact') {
    if (!store.verifyArtifact || !(await store.verifyArtifact(input.capture, execution)))
      return { result: { status: 'deferred_to_source', durability: 'not_committed', reason: 'durability_evidence_missing' } };
    durability = 'verified_persistent_artifact';
  } else durability = 'source_bound';
  const ref = { id: `rec-${safeName(JSON.stringify([input.subjectId, input.scope.memoryScopeId, input.source.sourceId, input.source.sourceVersion])).slice(0, 32)}`, version: 1 };
  if (s.records.has(refKey(ref))) throw issue('VERSION_CONFLICT', 'ingest', `record already exists ${ref.id}`);
  const occurredAt = ingress?.occurredAt;
  const zone = ingress?.sourceTimeZone;
  if (zone !== undefined && !isValidTimeZone(zone)) throw issue('ADMISSION_REJECTED', 'ingest', `sourceTimeZone ${zone} is not an IANA zone`);
  if (occurredAt !== undefined && Number.isNaN(Date.parse(occurredAt))) throw issue('ADMISSION_REJECTED', 'ingest', `occurredAt ${occurredAt} is not ISO-8601`);
  const payload = { kind: 'source', sourceRef: input.source, sourceSystem: input.sourceSystem, sourceKey: input.sourceKey,
    ...(ingress?.speakerId ? { speakerId: ingress.speakerId } : {}), ...(ingress?.addresseeIds ? { addresseeIds: ingress.addresseeIds } : {}) };
  const record = { ref, subjectId: input.subjectId, world: 'reported', scope: input.scope, sourceRefs: [input.source], payload, valid: {}, commitSequence: 0 };
  const sequence = s.sequence + 1;
  const result = durability === 'source_bound'
    ? { status: 'stored_reference_only', durability, ref, sequence, ...(input.capture.availability?.proofRef ? { availabilityRef: input.capture.availability.proofRef } : {}) }
    : { status: 'stored', durability, ref, sequence, contentHash };
  const initial = !store.policyFor(input.subjectId, input.scope.memoryScopeId);
  const change = {
    kind: 'ingest', actor: execution.caller, records: [record], bodies: body ? [{ ref, bytes: body }] : [],
    revisions: [{ ref, kind: 'create' }],
    sourceBinding: {
      source: input.source, subjectId: input.subjectId, scopeId: input.scope.memoryScopeId, contentHash, result, identity: ingress ?? null,
      occurredAt, sourceTimeZone: zone,
      ...(occurredAt && zone ? { sourceUtcOffsetMinutes: offsetMinutes(Date.parse(occurredAt), zone) } : {}),
      sourceTimePrecision: occurredAt ? timePrecision(occurredAt) : 'unknown',
      sourceEventAnchor: ingress?.sourceEventAnchor ?? (ingress ? `${ingress.sourceKey}` : undefined),
      captureMode: input.capture.mode, mediaType: input.source.mediaType,
      ...(input.capture.mode === 'durable_artifact' ? { artifact: input.capture.artifact, evidenceRef: input.capture.durabilityEvidenceRef } : {}),
      ...(input.capture.mode === 'source_reference_only' ? { availability: input.capture.availability } : {}),
      intent: input.intent,
    },
    policyChanges: initial ? [{ subjectId: input.subjectId, scopeId: input.scope.memoryScopeId, policyVersion: input.scope.policyVersion,
      authorizationEpoch: 0, deletionEpoch: 0, revoked: false }] : [],
    outbox: [], readSet: [{ subjectId: input.subjectId, scopeId: input.scope.memoryScopeId, policyVersion: input.scope.policyVersion }],
  };
  return { result, change };
}
