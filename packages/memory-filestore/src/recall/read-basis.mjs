import { createHash, randomUUID } from 'node:crypto';
import { refKey } from '../storage/ledger.mjs';
import { scopeMemberKey } from '../storage/state.mjs';
import { headRef } from '../domain/revisions.mjs';

const digest = text => createHash('sha256').update(text).digest('hex');

/**
 * Private Snapshot ReadBasis (A5 / T07.2): exact versions read, range-membership generations,
 * index generation/watermark, per-scope policy/authorization/deletion epochs and catalog commit.
 * The public RecallReadConsistency only exposes preparationId/readVersions/candidateSetHash/state.
 */
export function buildReadBasis(store, { execution, checked, read, readVersions, need, searchFingerprint, state, indexSensitive = false, vectorStamps = [] }) {
  return {
    preparationId: `prep-${randomUUID()}`, subjectId: execution.subjectId, scopeIds: checked, catalogCommit: store.state.sequence,
    versions: readVersions,
    versionHeads: readVersions.map(ref => headRef(store.state, store.state.records.has(refKey(ref)) ? 'record' : 'relation', ref.id)),
    vectorStamps, memberships: read.memberships(),
    indexes: store.index ? [{ providerId: 'lexical', generation: store.index.generation, watermark: store.index.watermark }] : [],
    indexSensitive, policies: read.policyEpochs(), sourceCuts: [], state,
    historical: !!need.asKnownAt, asKnownAt: need.asKnownAt, validAt: need.validAt, searchFingerprint,
    createdAt: new Date().toISOString(), digest: digest(JSON.stringify([readVersions, read.memberships(), read.policyEpochs()])),
  };
}

/**
 * Re-verify a basis immediately before delivering a prepared view / cache hit.
 * → {valid:true} | {valid:false, reason:'read_basis_invalid'|'data_changed', details}
 */
export async function verifyReadBasis(store, basis) {
  if (basis.vectorStamps?.length) {
    const stamps = await store.vectors?.stamps(store, basis.subjectId, basis.vectorStamps.map(stamp => stamp.scopeId));
    if (JSON.stringify(stamps) !== JSON.stringify(basis.vectorStamps))
      return { valid: false, reason: 'data_changed', details: { vectorIndexChanged: true } };
  }
  const s = store.state;
  for (const p of basis.policies) {
    const now = store.policyFor(basis.subjectId, p.scopeId);
    if (!now || now.revoked || now.policyVersion !== p.policyVersion || (now.authorizationEpoch ?? 0) !== p.authorizationEpoch || (now.deletionEpoch ?? 0) !== p.deletionEpoch)
      return { valid: false, reason: 'read_basis_invalid', details: { scopeChanged: true } };
  }
  for (const [i, ref] of basis.versions.entries()) {
    if (s.deletedIds.has(ref.id)) return { valid: false, reason: 'read_basis_invalid', details: { deleted: true } };
    if (!s.records.has(refKey(ref)) && !s.relations.has(refKey(ref))) return { valid: false, reason: 'read_basis_invalid', details: { missing: true } };
    if (!basis.historical) {
      const head = s.records.has(refKey(ref)) ? headRef(s, 'record', ref.id) : headRef(s, 'relation', ref.id);
      const expected = basis.versionHeads?.[i]?.version ?? ref.version;
      if (head && head.version !== expected) return { valid: false, reason: 'data_changed', details: { superseded: `${ref.id}@${expected}→${head.version}` } };
    }
  }
  if (basis.indexSensitive) {
    const was = basis.indexes.find(i => i.providerId === 'lexical');
    const now = store.index;
    if (was && (!now || now.generation !== was.generation || now.watermark !== was.watermark))
      return { valid: false, reason: 'data_changed', details: { indexChanged: { from: `${was.generation}@${was.watermark}`, to: now ? `${now.generation}@${now.watermark}` : 'none' } } };
  }
  for (const m of basis.memberships) {
    const [subjectId, scopeId] = JSON.parse(m.rangeId);
    if (String(s.membership.get(scopeMemberKey(subjectId, scopeId)) ?? 0) !== m.generation)
      return { valid: false, reason: 'data_changed', details: { membershipChanged: m.rangeId } };
  }
  return { valid: true };
}

/** A safe replacement view when a prepared result went stale: no old fragment is delivered. */
export function staleView(basis, verdict, coverageScopeId) {
  return {
    fragments: [], deliveryStatus: 'empty', deliveryOmissions: [{ reason: 'stale_read_basis' }], evidenceRefs: [], sourceRefs: [], discourseClosure: [],
    coverageRefs: basis.scopeIds, conflicts: [], missing: [verdict.reason], estimatedTokens: 0, projectionWatermark: 0,
    assessment: { status: 'not_found', evidence: 'unassessed', stopReason: verdict.reason,
      coverage: { universe: 'ledger_snapshot', scopeId: coverageScopeId, queryKind: 'hybrid', corpusClosed: false, catalogCommit: basis.catalogCommit, indexWatermark: 0,
        checkedPartitions: basis.scopeIds, excludedOrUncheckedPartitions: [], completedMethods: ['read_basis_verification'], exhaustive: false,
        budgetTruncated: false, providerUnavailable: false, accessLimited: false },
      answerable: false, unresolved: [verdict.reason], suggestedExtensions: [{ method: 'recall', reason: 'prepared view is stale; run recall again' }], searchFingerprint: basis.searchFingerprint },
    requestedCoverage: { status: 'not_found', complete: false, checkedScopeIds: basis.scopeIds, blockers: ['invalid_result'] },
    readConsistency: { preparationId: basis.preparationId, readVersions: [], state: 'stale' },
  };
}
