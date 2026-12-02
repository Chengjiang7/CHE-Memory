// [V6 ARCH-NOTE] ChangeDraft 的底层写入准入。检查记录/关系和版本，调用 store.validateTransaction 可选语义钩子。
// 必须在 FileMemory 的串行写入边界内执行，避免验证通过后被并发操作改变前提。
import { issue } from '../storage/fsio.mjs';
import { refKey } from '../storage/ledger.mjs';
import { headVersion, relationHeadVersion } from '../storage/state.mjs';
import { draftHash, specKey, activationKey, validateRelationRoles } from '../r31-domain.mjs';
import { revisionKind } from './revisions.mjs';
import { validateImpression, IMPRESSION_CLASS } from './impression.mjs';
import { CONTROL_CLASS, CONTROL_PREFIX, validateControl } from './cognition-control.mjs';
import {TIERED_CLASS,TIERED_PREFIX,validateTieredRecord} from './tiered-dream.mjs';
import {SEMANTIC_CLASS,SEMANTIC_PREFIX,validateSemanticRecord} from './semantic-record.mjs';
import { categoryViolations } from './definitions.mjs';

const roleValues = roles => Object.values(roles ?? {}).flatMap(v => Array.isArray(v) ? v : [v]);

/**
 * Plan an apply (A2/T04). All validation happens BEFORE the commit is written:
 * owner state, draft idempotency (draftId + canonical digest), expectedVersions CAS, exact role refs
 * (activated PredicateSpec or legacy exact-ref rule), category required fields, subject/scope ownership,
 * monotonic versions, world promotion authority. Returns {receipt} for an idempotent replay or
 * {receipt, change} for the Owner to persist atomically (records + relations + revisions + outbox).
 */
// [V6 ARCH-NOTE] 所有经此路径的 change draft 共用底层检查；Session 注入的语义钩子不能依靠调用者自愿执行。
export function planApply(store, draft, execution) {
  const s = store.state;
  const privilege = store.checked(execution, execution.authorizedScope, 'apply');
  store.assertWritable('apply');
  if (draft.actorId !== execution.caller.instanceId && draft.actorId !== execution.subjectId)
    throw issue('AUTHORITY_REJECTED', 'apply', 'draft.actorId not verified caller/subject');
  const digest = draftHash(draft);
  const existing = s.drafts.get(draft.draftId);
  if (existing) {
    if (existing.digest && existing.digest !== digest)
      throw issue('VERSION_CONFLICT', 'apply', `draftId ${draft.draftId} reused with changed content`);
    return { receipt: existing.receipt };
  }
  const readable = item => item && item.subjectId === execution.subjectId && privilege.scopes.has(item.scope.memoryScopeId);
  for (const e of draft.expectedVersions) {
    const recVersions = s.recordVersions.get(e.id) ?? [], relVersions = s.relationVersions.get(e.id) ?? [];
    const recHead = recVersions.length ? s.records.get(refKey({ id: e.id, version: recVersions[recVersions.length - 1] })) : undefined;
    const relHead = relVersions.length ? s.relations.get(refKey({ id: e.id, version: relVersions[relVersions.length - 1] })) : undefined;
    if ((recHead && !readable(recHead)) || (relHead && (relHead.scope.subjectId !== execution.subjectId || !privilege.scopes.has(relHead.scope.memoryScopeId))))
      throw issue('SCOPE_MISMATCH', 'apply', 'expectedVersions contains inaccessible history');
    const current = Math.max(headVersion(s, e.id), relationHeadVersion(s, e.id));
    if (current !== e.version) throw issue('VERSION_CONFLICT', 'apply', `expected ${e.id}@${e.version}, holds ${current}`, e.id, { ref: e });
    if (s.deletedIds.has(e.id)) throw issue('VERSION_CONFLICT', 'apply', `${e.id} is behind a deletion barrier`, e.id, { ref: e });
  }
  const draftRecords = new Map(draft.recordChanges.map(r => [refKey(r.ref), r]));
  const lookup = ref => draftRecords.get(refKey(ref)) ?? s.records.get(refKey(ref));
  const strict = store.strictPredicates || s.settings.strictPredicates === true;
  for (const rel of draft.relationChanges) {
    const active = s.activations.get(activationKey(execution.subjectId, rel.scope.memoryScopeId, rel.predicate));
    const spec = active?.enabled ? s.definitions.get(specKey(active.definitionRef))?.definition : undefined;
    if (spec || strict) {
      const failures = validateRelationRoles(rel, spec, ref => {
        const item = lookup(ref);
        return readable(item) && !s.deletedIds.has(ref.id) ? item.payload : undefined;
      });
      if (spec && spec.family !== rel.family) failures.push({ error: 'ROLE_SIGNATURE', role: '*', explanation: `family ${rel.family} differs from spec ${spec.family}` });
      if (failures.length) throw issue(failures.some(x => x.error === 'ROLE_DANGLING') ? 'DANGLING_RELATION' : 'ADMISSION_REJECTED', 'apply',
        `Predicate ${rel.predicate} invalid: ${JSON.stringify(failures)}`, failures, { details: failures });
    } else for (const item of roleValues(rel.roles)) {
      if (item && typeof item === 'object') {
        const target = lookup(item);
        if (!readable(target) || s.deletedIds.has(item.id))
          throw issue('DANGLING_RELATION', 'apply', `inaccessible role ${item.id}@${item.version}`, item.id, { ref: item });
      }
    }
  }
  const revisions = [];
  for (const record of draft.recordChanges) {
    store.validateScope(record.scope, execution, 'apply');
    if (record.subjectId !== execution.subjectId || record.scope.subjectId !== execution.subjectId)
      throw issue('SCOPE_MISMATCH', 'apply', 'record subject differs from authorized subject');
    const head = headVersion(s, record.ref.id);
    const prev = head ? s.records.get(refKey({ id: record.ref.id, version: head })) : undefined;
    if (prev?.payload?.class === IMPRESSION_CLASS || record.payload?.class === IMPRESSION_CLASS || record.ref.id.startsWith('impression:')) {
      validateImpression(store, record, prev, execution);
      if (!draft.expectedVersions.some(v => v.id === record.ref.id && v.version === head))
        throw issue('VERSION_CONFLICT', 'apply', 'impression update requires expected version');
    }
    if(prev?.payload?.class===TIERED_CLASS||record.payload?.class===TIERED_CLASS||record.ref.id.startsWith(TIERED_PREFIX)){
      validateTieredRecord(store,record,prev,execution);
      if(!draft.expectedVersions.some(v=>v.id===record.ref.id&&v.version===head))throw issue('VERSION_CONFLICT','apply','tiered update requires CAS');
    }
    if(prev?.payload?.class===SEMANTIC_CLASS||record.payload?.class===SEMANTIC_CLASS||record.ref.id.startsWith(SEMANTIC_PREFIX)){
      validateSemanticRecord(store,record,prev,execution);
      if(!draft.expectedVersions.some(v=>v.id===record.ref.id&&v.version===head))throw issue('VERSION_CONFLICT','apply','semantic ledger update requires CAS');
    }
    if(prev?.payload?.class===CONTROL_CLASS||record.payload?.class===CONTROL_CLASS||record.ref.id.startsWith(CONTROL_PREFIX)){
      validateControl(store,record,prev,execution);
      if(!draft.expectedVersions.some(v=>v.id===record.ref.id&&v.version===0))throw issue('VERSION_CONFLICT','apply','control event requires new identity CAS');
    }
    if (prev && (prev.subjectId !== record.subjectId || prev.scope.memoryScopeId !== record.scope.memoryScopeId))
      throw issue('SCOPE_MISMATCH', 'apply', 'record revision cannot change subject/scope ownership');
    if (s.deletedIds.has(record.ref.id)) throw issue('VERSION_CONFLICT', 'apply', `record ${record.ref.id} is behind a deletion barrier`);
    if (record.ref.version !== head + 1) throw issue('VERSION_CONFLICT', 'apply', `nonmonotonic record ${record.ref.id}@${record.ref.version}`);
    if (prev && prev.world !== 'actual' && record.world === 'actual') {
      // Promotion into the actual world needs a verified authority, not free text (T04, P04).
      const grant = execution.admissionGrant;
      const granted = privilege.admin || privilege.promote || (grant?.purpose === 'promotion' && grant.subjectId === execution.subjectId &&
        grant.targetScopeId === record.scope.memoryScopeId && grant.grantId === draft.authorityRef);
      if (!draft.authorityRef.trim() || !granted)
        throw issue('WORLD_PROMOTION_DENIED', 'apply', `record ${record.ref.id} ${prev.world}→actual requires a verified promotion authority`, undefined, { ref: record.ref });
    }
    const violations = categoryViolations(record, s, execution.subjectId);
    if (violations.length) throw issue('ADMISSION_REJECTED', 'apply', `CategorySpec violation: ${violations.join('; ')}`, undefined, { details: violations });
    revisions.push({ ref: record.ref, kind: revisionKind(draft.purpose, prev), ...(prev ? { supersedes: prev.ref } : {}) });
  }
  for (const rel of draft.relationChanges) {
    store.validateScope(rel.scope, execution, 'apply');
    const head = relationHeadVersion(s, rel.ref.id);
    const prev = head ? s.relations.get(refKey({ id: rel.ref.id, version: head })) : undefined;
    if (prev && (prev.scope.subjectId !== rel.scope.subjectId || prev.scope.memoryScopeId !== rel.scope.memoryScopeId))
      throw issue('SCOPE_MISMATCH', 'apply', 'relation revision cannot change scope ownership');
    if (rel.ref.version !== head + 1) throw issue('VERSION_CONFLICT', 'apply', `nonmonotonic relation ${rel.ref.id}@${rel.ref.version}`);
    revisions.push({ ref: rel.ref, kind: revisionKind(draft.purpose, prev), ...(prev ? { supersedes: prev.ref } : {}) });
  }
  // Host-supplied semantic admission runs under the same serialized writer as CAS.
  store.validateTransaction?.({draft,execution});
  const sequence = s.sequence + 1;
  const receipt = { sequence, writtenRefs: [...draft.recordChanges.map(r => r.ref), ...draft.relationChanges.map(r => r.ref)],
    projectionWatermark: s.projectionWatermark };
  const outbox = [{ workKey: `projection@${sequence}`, kind: 'rebuild_derived_indexes', basedOnSequence: sequence,
    scopeVersions: [...new Map([...draft.recordChanges, ...draft.relationChanges]
      .map(r => [r.scope.memoryScopeId, { scopeId: r.scope.memoryScopeId, subjectId: execution.subjectId, policyVersion: r.scope.policyVersion }])).values()] }];
  return { receipt, change: { kind: 'apply', actor: execution.caller, records: draft.recordChanges, relations: draft.relationChanges,
    revisions, outbox, draftId: draft.draftId, draftDigest: digest, receipt, readSet: draft.expectedVersions,
    purpose: draft.purpose, authorityRef: draft.authorityRef } };
}
