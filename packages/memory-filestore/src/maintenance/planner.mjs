import { refKey } from '../storage/ledger.mjs';
import { scopeMemberKey, targetKey } from '../storage/state.mjs';
import { visibleVersions } from '../domain/revisions.mjs';
import { workKey, demandGroupKey, fingerprint, byRef } from './workkey.mjs';

/**
 * Plan one bounded maintenance unit on a fixed input cut (A6 / T06).
 *  L1: records/relations changed in (lastCheckpoint.basedOnSequence, currentSequence] of this target.
 *  L2: the current membership of the scope (bounded by maxItems) — deep consolidation, manual by default.
 * The cut is immutable once planned; anything committed later belongs to the next cut.
 */
export function planWork(store, { subjectId, scopeId, level, operator, targetId = `scope:${scopeId}`, maxItems = 500, triggerReason = 'explicit' }) {
  const s = store.state;
  const tKey = targetKey(subjectId, scopeId, targetId, operator.id);
  const last = s.targetCheckpoints.get(tKey);
  // Older L1 checkpoints may have advanced over a truncated batch. Replay that
  // scope once under the grouped cursor contract.
  const afterSequence = level === 'L1' && last?.cursorVersion === 1 ? last.basedOnSequence : 0;
  let throughSequence = s.sequence;
  const policy = store.policyFor(subjectId, scopeId);
  const ids = [...(s.scopeMembers.get(scopeMemberKey(subjectId, scopeId)) ?? [])].sort();
  const current = []; const context = [];
  for (const id of ids) {
    if (s.deletedIds.has(id)) continue;
    const v = visibleVersions(s, 'record', id).at(-1);
    if (!v || s.expiredBodies.has(refKey(v.ref))) continue;
    const changed = (s.recordVersions.get(id) ?? []).some(version => {
      const seq = s.records.get(refKey({ id, version }))?.commitSequence ?? 0;
      return seq > afterSequence && seq <= throughSequence;
    });
    if (level === 'L2' || changed) current.push(v.ref);
    else if (v.value.payload?.kind === 'referent') context.push(v.ref);
  }
  const relationRefs = [];
  for (const [id, versions] of s.relationVersions) {
    const head = s.relations.get(refKey({ id, version: versions[versions.length - 1] }));
    if (!head || head.scope?.subjectId !== subjectId || head.scope?.memoryScopeId !== scopeId || s.deletedIds.has(id)) continue;
    const seq = s.histories.get(refKey(head.ref))?.recordedCommit ?? 0;
    if (level === 'L2' || (seq > afterSequence && seq <= throughSequence)) relationRefs.push(head.ref);
  }
  const candidates = [...current, ...relationRefs];
  const sequenceOf = ref => s.histories.get(refKey(ref)).recordedCommit;
  if (level === 'L1') candidates.sort((a, b) => sequenceOf(a) - sequenceOf(b) || byRef(a, b));
  else candidates.sort(byRef);
  let count = Math.min(candidates.length, maxItems);
  if (level === 'L1' && count > 0 && count < candidates.length) {
    // A Ledger commit is the cursor unit. A large commit can span the soft batch size.
    const lastCommit = sequenceOf(candidates[count - 1]);
    while (count < candidates.length && sequenceOf(candidates[count]) === lastCommit) count++;
    if (count < candidates.length) throughSequence = lastCommit;
  }
  const inputRefs = candidates.slice(0, count);
  const truncated = candidates.length > count;
  if (level === 'L1' && !inputRefs.length) return { state: 'completed', reason: 'no_new_input', targetKey: tKey, afterSequence, throughSequence };
  if (level === 'L2' && !inputRefs.length) return { state: 'completed', reason: 'empty_scope', targetKey: tKey, afterSequence, throughSequence };
  const membershipVersions = [{ rangeId: scopeMemberKey(subjectId, scopeId), generation: String(s.membership.get(scopeMemberKey(subjectId, scopeId)) ?? 0) }];
  const contextReadRefs = context.sort(byRef);
  const work = { subjectId, scopeId, targetId, operatorId: operator.id, operatorVersion: operator.version,
    semanticConfigFingerprint: operator.configFingerprint ?? fingerprint(operator.config ?? {}), inputRefs, membershipVersions,
    policyVersion: policy?.policyVersion ?? 0, deletionEpoch: policy?.deletionEpoch ?? 0, semanticTimeKey: level === 'L1' ? `cursor-v1:${afterSequence}:${throughSequence}` : undefined, triggerReasons: [triggerReason] };
  const inputCut = { scopeId, afterSequence, throughSequence, ...(level === 'L1' ? { cursorVersion: 1, morePending: truncated } : {}), sourceManifestDigest: fingerprint(inputRefs), contextReadRefs,
    membershipVersions, contextDigest: fingerprint(contextReadRefs), policyVersion: work.policyVersion };
  return {
    state: 'planned', level, work, inputCut, workKey: workKey(work), demandGroupKey: demandGroupKey(subjectId, scopeId, targetId, operator.id, level),
    targetKey: tKey, expectedCheckpointVersion: last?.checkpointVersion ?? 0, readVersions: [...inputRefs, ...contextReadRefs],
    policy: { policyVersion: policy?.policyVersion ?? 0, authorizationEpoch: policy?.authorizationEpoch ?? 0, deletionEpoch: policy?.deletionEpoch ?? 0 },
    truncated,
  };
}
