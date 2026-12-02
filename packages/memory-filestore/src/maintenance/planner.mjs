import {CONTROL_CLASS} from '../domain/cognition-control.mjs';
import {IMPRESSION_CLASS} from '../domain/impression.mjs';
import { refKey } from '../storage/ledger.mjs';
import { scopeMemberKey, targetKey } from '../storage/state.mjs';
import { visibleVersions } from '../domain/revisions.mjs';
import { workKey, demandGroupKey, fingerprint, byRef } from './workkey.mjs';

export const DEFAULT_MAX_CHARS = 64000;

/**
 * Plan one bounded maintenance unit on a fixed input cut (A6 / T06 / D18).
 *  L1: records/relations changed in (lastCheckpoint.basedOnSequence, currentSequence] of this target,
 *      sliced strictly at record granularity by both maxItems and maxChars (character budget), with a
 *      record-level cursor + processed-ref tracking so large atomic commits never force oversized batches.
 *  L2: the current membership of the scope (bounded by maxItems and maxChars) — deep consolidation.
 * The cut is immutable once planned; anything committed later belongs to the next cut.
 */
export function planWork(store, { subjectId, scopeId, level, operator, targetId = `scope:${scopeId}`, maxItems = 500, maxChars = DEFAULT_MAX_CHARS, triggerReason = 'explicit' }) {
  const s = store.state;
  const tKey = targetKey(subjectId, scopeId, targetId, operator.id);
  const last = s.targetCheckpoints.get(tKey);
  const lastCp = last?.workKey ? s.checkpoints.get(last.workKey) : undefined;
  // Older L1 checkpoints may have advanced over a truncated batch. Replay that
  // scope once under the grouped cursor contract.
  const afterSequence = level === 'L1' && last?.cursorVersion === 1 ? last.basedOnSequence : 0;
  const recordCursor = level === 'L1' && last?.cursorVersion === 1 ? lastCp?.inputCut?.recordCursor : undefined;
  const processedRefs = new Set();
  if (level === 'L1') {
    for (const cp of s.checkpoints.values()) {
      if (cp.targetKey !== tKey || cp.level !== 'L1' || cp.inputCut?.cursorVersion !== 1) continue;
      if ((cp.basedOnSequence ?? 0) < afterSequence) continue;
      for (const ref of cp.inputCut?.partialCommitRefs ?? []) processedRefs.add(refKey(ref));
    }
  }
  const insertOrder = new Map();
  let insertIdx = 0;
  for (const k of s.records.keys()) insertOrder.set(k, insertIdx++);
  const orderOf = ref => insertOrder.get(refKey(ref)) ?? Number.MAX_SAFE_INTEGER;
  const isProcessed = (ref, seq) => {
    if (level !== 'L1') return false;
    if (processedRefs.has(refKey(ref))) return true;
    if (recordCursor && seq < recordCursor.sequence) return true;
    return false;
  };
  let throughSequence = s.sequence;
  const policy = store.policyFor(subjectId, scopeId);
  const ids = [...(s.scopeMembers.get(scopeMemberKey(subjectId, scopeId)) ?? [])].sort();
  const current = []; const context = [];
  for (const id of ids) {
    if (s.deletedIds.has(id)) continue;
    const v = visibleVersions(s, 'record', id).at(-1);
    if (!v || v.value.payload?.class===CONTROL_CLASS || v.value.payload?.class===IMPRESSION_CLASS || s.expiredBodies.has(refKey(v.ref))) continue;
    const headSeq = s.histories.get(refKey(v.ref))?.recordedCommit ?? v.value.commitSequence ?? 0;
    const changed = (s.recordVersions.get(id) ?? []).some(version => {
      const seq = s.records.get(refKey({ id, version }))?.commitSequence ?? 0;
      return seq > afterSequence && seq <= throughSequence;
    });
    if (level === 'L2' || (changed && !isProcessed(v.ref, headSeq))) current.push(v.ref);
    else if (v.value.payload?.kind === 'referent') context.push(v.ref);
  }
  const relationRefs = [];
  for (const [id, versions] of s.relationVersions) {
    const head = s.relations.get(refKey({ id, version: versions[versions.length - 1] }));
    if (!head || head.scope?.subjectId !== subjectId || head.scope?.memoryScopeId !== scopeId || s.deletedIds.has(id)) continue;
    const seq = s.histories.get(refKey(head.ref))?.recordedCommit ?? 0;
    if (level === 'L2' || (seq > afterSequence && seq <= throughSequence && !isProcessed(head.ref, seq))) relationRefs.push(head.ref);
  }
  const candidates = [...current, ...relationRefs];
  const sequenceOf = ref => s.histories.get(refKey(ref)).recordedCommit;
  if (level === 'L1') candidates.sort((a, b) => sequenceOf(a) - sequenceOf(b) || orderOf(a) - orderOf(b) || byRef(a, b));
  else candidates.sort(byRef);

  const charSizeOf = ref => {
    const key = refKey(ref);
    const body = s.bodies.get(key);
    if (body) return body.toString('utf8').length;
    const rec = s.records.get(key);
    if (rec) return JSON.stringify(rec.payload ?? {}).length;
    const rel = s.relations.get(key);
    if (rel) return JSON.stringify(rel).length;
    return 0;
  };
  const itemLimit = Math.max(1, maxItems);
  const charLimit = Number.isFinite(maxChars) && maxChars > 0 ? maxChars : Infinity;
  let count = 0;
  let batchChars = 0;
  for (let i = 0; i < candidates.length && count < itemLimit; i++) {
    const sz = charSizeOf(candidates[i]);
    if (count > 0 && batchChars + sz > charLimit) break;
    batchChars += sz;
    count++;
  }

  const inputRefs = candidates.slice(0, count);
  const truncated = candidates.length > count;
  let nextRecordCursor;
  let partialCommitRefs;
  if (level === 'L1' && inputRefs.length && truncated) {
    const lastIncludedRef = inputRefs[inputRefs.length - 1];
    const lastIncludedSeq = sequenceOf(lastIncludedRef);
    const nextRemainingSeq = sequenceOf(candidates[count]);
    if (nextRemainingSeq > lastIncludedSeq) {
      throughSequence = lastIncludedSeq;
    } else {
      throughSequence = Math.max(afterSequence, lastIncludedSeq - 1);
      nextRecordCursor = { sequence: lastIncludedSeq, afterRef: { id: lastIncludedRef.id, version: lastIncludedRef.version } };
      partialCommitRefs = inputRefs.filter(r => sequenceOf(r) === lastIncludedSeq).map(r => ({ id: r.id, version: r.version }));
    }
  }
  if (level === 'L1' && !inputRefs.length) return { state: 'completed', reason: 'no_new_input', targetKey: tKey, afterSequence, throughSequence };
  if (level === 'L2' && !inputRefs.length) return { state: 'completed', reason: 'empty_scope', targetKey: tKey, afterSequence, throughSequence };
  const membershipVersions = [{ rangeId: scopeMemberKey(subjectId, scopeId), generation: String(s.membership.get(scopeMemberKey(subjectId, scopeId)) ?? 0) }];
  const contextReadRefs = context.sort(byRef);
  const cursorSpan = level === 'L1' && (recordCursor || nextRecordCursor)
    ? `:${recordCursor ? `${recordCursor.sequence}:${recordCursor.afterRef.id}@${recordCursor.afterRef.version}` : 'start'}->${nextRecordCursor ? `${nextRecordCursor.sequence}:${nextRecordCursor.afterRef.id}@${nextRecordCursor.afterRef.version}` : 'end'}`
    : '';
  const work = { subjectId, scopeId, targetId, operatorId: operator.id, operatorVersion: operator.version,
    semanticConfigFingerprint: operator.configFingerprint ?? fingerprint(operator.config ?? {}), inputRefs, membershipVersions,
    policyVersion: policy?.policyVersion ?? 0, deletionEpoch: policy?.deletionEpoch ?? 0,
    semanticTimeKey: level === 'L1' ? `cursor-v1:${afterSequence}:${throughSequence}${cursorSpan}` : undefined, triggerReasons: [triggerReason] };
  const inputCut = { scopeId, afterSequence, throughSequence,
    ...(level === 'L1' ? { cursorVersion: 1, morePending: truncated, ...(nextRecordCursor ? { recordCursor: nextRecordCursor, partialCommitRefs } : {}) } : {}),
    sourceManifestDigest: fingerprint(inputRefs), contextReadRefs,
    membershipVersions, contextDigest: fingerprint(contextReadRefs), policyVersion: work.policyVersion };
  return {
    state: 'planned', level, work, inputCut, workKey: workKey(work), demandGroupKey: demandGroupKey(subjectId, scopeId, targetId, operator.id, level),
    targetKey: tKey, expectedCheckpointVersion: last?.checkpointVersion ?? 0, readVersions: [...inputRefs, ...contextReadRefs],
    policy: { policyVersion: policy?.policyVersion ?? 0, authorizationEpoch: policy?.authorizationEpoch ?? 0, deletionEpoch: policy?.deletionEpoch ?? 0 },
    truncated, batchChars,
  };
}
