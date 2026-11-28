import {buildLevels} from '../index/summary-levels.mjs';
import { safeName, issue } from '../storage/fsio.mjs';
import { refKey } from '../storage/ledger.mjs';
import { headVersion } from '../storage/state.mjs';

export const IMPRESSION_CLASS = 'che.impression';
const kinds = new Set(['peer_card', 'mental_model', 'self_block']);
export const impressionId = (subject, scope, id) => 'impression:' + safeName(JSON.stringify([subject, scope, id]));
export const impressionEntry = record => record?.payload?.kind === 'referent' && record.payload.class === IMPRESSION_CLASS
  ? { ...record.payload.attributes, sourceRefs: record.sourceRefs, version: record.ref.version } : undefined;
export function validateImpression(store, record, prev, execution) {
  const scopeId = record.scope.memoryScopeId;
  store.checked(execution, record.scope, 'apply', true);
  const entry = impressionEntry(record);
  if (!entry || record.ref.id !== impressionId(record.subjectId, scopeId, entry.id) || !kinds.has(entry.kind) ||
      typeof entry.id !== 'string' || !entry.id || typeof entry.summary !== 'string' || !entry.summary.trim() ||
      !['topic','observer','observed','updatedAt'].every(k => typeof entry[k] === 'string') ||
      typeof entry.readOnly !== 'boolean' || !Array.isArray(entry.links) || entry.links.some(x => typeof x !== 'string') ||
      (entry.kind === 'self_block' && Array.from(entry.summary).length > 2000))
    throw issue('ADMISSION_REJECTED', 'impression', 'invalid impression record');
  if (impressionEntry(prev)?.readOnly) throw issue('ADMISSION_REJECTED', 'impression', 'read-only memory block');
  for (const source of record.sourceRefs) {
    const b = [...store.state.sources.values()].find(b => b.subjectId === record.subjectId && b.scopeId === scopeId &&
      b.source.sourceId === source.sourceId && b.source.sourceVersion === source.sourceVersion && !b.deletedBy && !store.state.deletedIds.has(b.result.ref.id));
    if (!b || (source.contentHash && source.contentHash !== b.source.contentHash))
      throw issue('ADMISSION_REJECTED', 'impression', 'source reference is not admitted in this scope');
  }
}
export function impressionDraft(store, execution, entries, draftId) {
  const subject = execution.subjectId, scope = execution.authorizedScope;
  const expectedVersions = [], recordChanges = [], result = [];
  for (const input of entries) {
    const { kind = 'peer_card', topic = 'general', observer = 'assistant', observed = subject, summary, links = [], sourceRefs, expectedVersion, readOnly } = input;
    const id = input.id ?? safeName(JSON.stringify([kind, observer, observed, topic]));
    const key = impressionId(subject, scope.memoryScopeId, id);
    const head = headVersion(store.state, key);
    const prev = impressionEntry(store.state.records.get(refKey({ id: key, version: head })));
    if (recordChanges.some(r => r.ref.id === key)) throw issue('ADMISSION_REJECTED', 'impression', 'duplicate impression in one transaction');
    if (expectedVersion !== undefined && head !== expectedVersion) throw issue('VERSION_CONFLICT', 'impression', 'impression version changed');
    if (prev?.readOnly) throw issue('ADMISSION_REJECTED', 'impression', 'read-only memory block');
    const attributes = { id, kind, topic, observer, observed, summary: typeof summary === 'string' ? summary.trim() : summary,
      preparedLevels:buildLevels(summary),links: [...new Set([...(prev?.links ?? []), ...links])], readOnly: readOnly ?? prev?.readOnly ?? false, updatedAt: new Date().toISOString() };
    const record = { ref: { id: key, version: head + 1 }, subjectId: subject, scope, world: 'internal',
      sourceRefs: sourceRefs ?? prev?.sourceRefs ?? [], payload: { kind: 'referent', class: IMPRESSION_CLASS, stableEntityId: key, displayNames: [String(topic)], attributes }, valid: {}, commitSequence: 0 };
    validateImpression(store, record, prev ? { payload: { kind: 'referent', class: IMPRESSION_CLASS, attributes: prev }, ref: { version: head } } : undefined, execution);
    expectedVersions.push({ id: key, version: head }); recordChanges.push(record); result.push(impressionEntry(record));
  }
  return { result, draft: { draftId, actorId: execution.caller.instanceId, authorityRef: execution.grantRef, expectedVersions,
    sourceEvidence: recordChanges.flatMap(r => r.sourceRefs), recordChanges, relationChanges: [], purpose: 'impression update' } };
}
