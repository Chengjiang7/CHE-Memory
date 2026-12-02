import { createHash } from 'node:crypto';
import { stableJSON } from '../r31-domain.mjs';

const H = value => createHash('sha256').update(stableJSON(value)).digest('hex');
const byRef = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : a.version - b.version);

/**
 * WorkKey = H(subject, scope, target, operator@version, semantic config fingerprint, sorted input refs,
 * sorted membership generations, policyVersion, deletionEpoch, semanticTimeKey?) — T06.
 * triggerReasons, attempt counters and wall-clock time are audit-only and never part of the key.
 */
export function workKey(work) {
  return H({
    subjectId: work.subjectId, scopeId: work.scopeId, targetId: work.targetId, operatorId: work.operatorId, operatorVersion: work.operatorVersion,
    semanticConfigFingerprint: work.semanticConfigFingerprint, inputRefs: [...work.inputRefs].sort(byRef).map(r => [r.id, r.version]),
    membershipVersions: [...work.membershipVersions].sort((a, b) => (a.rangeId < b.rangeId ? -1 : 1)).map(m => [m.rangeId, m.generation]),
    policyVersion: work.policyVersion, deletionEpoch: work.deletionEpoch, semanticTimeKey: work.semanticTimeKey ?? null,
  });
}
/** DemandGroupKey coalesces not-yet-leased demand for the same target/operator/level. */
export const demandGroupKey = (subjectId, scopeId, targetId, operatorId, level) => H({ subjectId, scopeId, targetId, operatorId, level });

/**
 * LogicalBatchId (D05) identifies the logical input batch independently of volatile execution
 * versions (scopeMembershipVersion, deleteVersion/deletionEpoch, policyVersion, etc.).
 * Accepts either string record IDs or ref objects ({ id, version }).
 */
export function logicalBatchId(groupKey, inputRecordIds = []) {
  const normalizedIds = [...new Set(
    (Array.isArray(inputRecordIds) ? inputRecordIds : [])
      .map(item => (typeof item === 'string' ? item : item?.id))
      .filter(id => typeof id === 'string' && id.length > 0)
  )].sort();
  return H({ demandGroupKey: groupKey, inputRecordIds: normalizedIds });
}

export const fingerprint = value => H(value);
export { byRef };
