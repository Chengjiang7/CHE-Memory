import {TIERED_CLASS,tieredReadable} from '../domain/tiered-dream.mjs';
import {SEMANTIC_CLASS,semanticReadable,semanticIndexRaw} from '../domain/semantic-record.mjs';
import {CONTROL_CLASS} from '../domain/cognition-control.mjs';
import { refKey } from '../storage/ledger.mjs';
import { policyKey, scopeMemberKey, sourceKey } from '../storage/state.mjs';
import { visibleVersions } from '../domain/revisions.mjs';
import { sliceBySelector } from '../semantics/discourse.mjs';
import { issue } from '../storage/fsio.mjs';

/**
 * Authorized, time-sliced read view (A5). Built AFTER the trusted scope intersection, so nothing
 * outside the granted (subjectId, scopeId) partitions is ever enumerated, scored or counted.
 */
export function authorizedScopes(store, need, execution, privilege) {
  const requested = need.scopeSelection?.mode === 'only_selected' ? [...need.scopeSelection.scopeIds]
    : [need.scope.memoryScopeId, ...(need.additionalScopeIds ?? [])];
  const unique = [...new Set(requested)];
  const checked = unique.filter(scopeId => {
    if (!privilege.scopes.has(scopeId)) return false;
    const p = store.policyFor(execution.subjectId, scopeId);
    if (!p) return true; // scope without a policy record yet (nothing committed) — empty but authorized
    if (p.revoked) return false;
    return scopeId !== need.scope.memoryScopeId || p.policyVersion === need.scope.policyVersion;
  });
  return { requested: unique, checked, denied: unique.length - checked.length };
}

/** DeliveryPurpose authorization: read is the default; compute/publish need an explicit destination grant. */
export function assertPurpose(execution, scope, privilege, purpose = execution.deliveryPurpose) {
  if (!purpose || purpose.kind === 'read') return;
  const allowed = privilege.purposes?.has?.(purpose.kind);
  const listed = purpose.kind === 'compute' ? scope.computeDestinations.includes(purpose.destinationId) : scope.publishAudiences.includes(purpose.destinationId);
  if (!allowed || !listed) throw issue('AUTHORITY_REJECTED', 'delivery-purpose', `${purpose.kind} to ${purpose.destinationId} is not granted (read grant is not a ${purpose.kind} grant)`);
}

export function makeReadView(store, execution, checked, { asKnownAt, validAt, now = Date.now() } = {}) {
  const s = store.state;
  const allowed = new Set(checked);
  const opts = { asKnownAt, validAt, now };
  const readable = rec => rec && rec.payload?.class!==CONTROL_CLASS && (rec.payload?.class!==TIERED_CLASS||tieredReadable(s,rec,validAt??asKnownAt)) && (rec.payload?.class!==SEMANTIC_CLASS||(semanticIndexRaw(s)&&semanticReadable(s,rec,validAt??asKnownAt))) && rec.subjectId === execution.subjectId && rec.scope?.subjectId === execution.subjectId &&
    allowed.has(rec.scope.memoryScopeId) && !s.deletedIds.has(rec.ref.id);
  const cache = new Map();
  const current = id => {
    if (cache.has(id)) return cache.get(id);
    const v = visibleVersions(s, 'record', id, opts).filter(x => readable(x.value));
    cache.set(id, v);
    return v;
  };
  const relationsOf = id => {
    const out = [];
    for (const relId of s.relationEndpoints.get(id) ?? []) {
      if (s.deletedIds.has(relId)) continue;
      for (const v of visibleVersions(s, 'relation', relId, opts)) {
        const rel = v.value;
        if (rel.scope?.subjectId === execution.subjectId && allowed.has(rel.scope.memoryScopeId)) out.push(rel);
      }
    }
    return out;
  };
  const universe = (within = () => true) => {
    const out = [];
    for (const scopeId of checked) {
      for (const id of s.scopeMembers.get(scopeMemberKey(execution.subjectId, scopeId)) ?? []) {
        if (!within()) return out;
        for (const v of current(id)) out.push(v);
      }
    }
    return out;
  };
  const sourceAvailable = source => checked.some(scopeId => {
    const binding = s.sources.get(sourceKey(source, execution.subjectId, scopeId));
    if (!binding || binding.deletedBy || s.deletedIds.has(binding.result.ref.id)) return false;
    const history = s.histories.get(refKey(binding.result.ref));
    if (asKnownAt && Date.parse(history?.recordedAt) > Date.parse(asKnownAt)) return false;
    const hash = binding.contentHash ?? binding.source.contentHash;
    if (source.contentHash && source.contentHash !== hash) return false;
    const body = s.bodies.get(refKey(binding.result.ref));
    if (body) return !source.selector || sliceBySelector(body.toString('utf8'), source.selector) !== undefined;
    return binding.captureMode === 'durable_artifact' && binding.result.durability === 'verified_persistent_artifact';
  });
  return {
    opts, readable, versionsOf: current, relationsOf, universe, sourceAvailable,
    current: id => current(id)[0]?.value,
    body: ref => s.bodies.get(refKey(ref)),
    history: ref => s.histories.get(refKey(ref)),
    policyEpochs: () => checked.map(scopeId => {
      const p = store.policyFor(execution.subjectId, scopeId);
      return { scopeId, policyVersion: p?.policyVersion ?? 0, authorizationEpoch: p?.authorizationEpoch ?? 0, deletionEpoch: p?.deletionEpoch ?? 0 };
    }),
    memberships: () => checked.map(scopeId => ({ rangeId: policyKey(execution.subjectId, scopeId), generation: String(s.membership.get(scopeMemberKey(execution.subjectId, scopeId)) ?? 0) })),
  };
}
