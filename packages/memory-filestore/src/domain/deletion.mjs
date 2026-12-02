// [V6 ARCH-NOTE] 来源删除与物理清理的计划；区分原文可访问性、普通引用和已有综合知识。正常清理不等于此前取消的强制遗忘传播机制。
import { issue } from '../storage/fsio.mjs';
import { refKey } from '../storage/ledger.mjs';
import { policyKey, scopeMemberKey, sourceKey, physicalKey, roleRefs } from '../storage/state.mjs';
import { headVersion, relationHeadVersion } from '../storage/state.mjs';

/**
 * Managed deletion planning (A1/A2, T04.4). Barrier first (deletion epoch++, tombstones, reads blocked),
 * then a purge plan the storage layer executes. Source-bound originals are external: they are reported
 * as remaining work, never claimed as deleted.
 */
export function planDeletion(store, request, execution) {
  const s = store.state;
  const privilege = store.checked(execution, execution.authorizedScope, 'delete', true);
  if (request.subjectId !== execution.subjectId) throw issue('SCOPE_MISMATCH', 'delete', 'delete subject differs from trusted subject');
  for (const scopeId of request.scopeIds) if (!privilege.scopes.has(scopeId)) throw issue('SCOPE_MISMATCH', 'delete', `scope ${scopeId} not granted`);
  const inScope = rec => rec && rec.subjectId === execution.subjectId && request.scopeIds.includes(rec.scope?.memoryScopeId);
  const head = id => s.records.get(refKey({ id, version: headVersion(s, id) }));
  let recordIds = [];
  const t = request.target;
  if (t.kind === 'record') {
    if (!inScope(head(t.record.id))) throw issue('SCOPE_MISMATCH', 'delete', `record ${t.record.id} not in the requested authorized scopes`);
    recordIds = [t.record.id];
  } else if (t.kind === 'source') {
    for (const b of s.sources.values())
      if (b.source.sourceId === t.source.sourceId && b.source.sourceVersion === t.source.sourceVersion && b.subjectId === execution.subjectId && request.scopeIds.includes(b.scopeId))
        recordIds.push(b.result.ref.id);
    // records citing the source as evidence are removed too in semantic_forget mode
    if (request.mode === 'semantic_forget') for (const [id] of s.recordVersions) {
      const r = head(id);
      if (inScope(r) && (r.sourceRefs ?? []).some(x => x.sourceId === t.source.sourceId && x.sourceVersion === t.source.sourceVersion)) recordIds.push(id);
    }
  } else {
    if (!request.scopeIds.includes(t.scopeId)) throw issue('SCOPE_MISMATCH', 'delete', 'scope target must be listed in scopeIds');
    recordIds = [...(s.scopeMembers.get(scopeMemberKey(execution.subjectId, t.scopeId)) ?? [])];
  }
  recordIds = [...new Set(recordIds)].filter(id => !s.deletedIds.has(id)).sort();
  if (!recordIds.length) throw issue('ADMISSION_REJECTED', 'delete', 'delete target resolves to no live record in the authorized scopes');
  for (const e of request.expectedVersions) {
    const current = Math.max(headVersion(s, e.id), relationHeadVersion(s, e.id));
    if (current !== e.version) throw issue('VERSION_CONFLICT', 'delete', `expected ${e.id}@${e.version}, holds ${current}`, e.id, { ref: e });
  }
  const historical = request.mode === 'original_history';
  if (historical && (t.kind === 'scope' || recordIds.some(id => head(id)?.payload?.kind !== 'source')))
    throw issue('ADMISSION_REJECTED', 'cleanup', 'original history cleanup requires a source record');
  const targets = new Set(recordIds);
  const relationIds = [];
  for (const [id, versions] of s.relationVersions) {
    const rel = s.relations.get(refKey({ id, version: versions[versions.length - 1] }));
    if (!rel || s.deletedIds.has(id)) continue;
    if (roleRefs(rel.roles).some(r => targets.has(r.id)) && (request.mode === 'semantic_forget' || historical || t.kind === 'scope')) relationIds.push(id);
  }
  const sourceKeys = []; const physicalKeys = []; const external = [];
  for (const b of s.sources.values()) {
    if (!targets.has(b.result?.ref?.id)) continue;
    sourceKeys.push(sourceKey(b.source, b.subjectId, b.scopeId));
    // physical identity freed only when no other live scope still holds this source version
    const others = [...s.sources.values()].filter(o => o !== b && o.source.sourceId === b.source.sourceId && o.source.sourceVersion === b.source.sourceVersion && !targets.has(o.result?.ref?.id) && !o.deletedBy);
    if (!others.length) physicalKeys.push(physicalKey(b.source));
    if (b.captureMode !== 'inline_text') external.push(`external_source:${b.source.sourceId}@${b.source.sourceVersion} (${b.captureMode === 'source_reference_only' ? 'source_bound' : 'provider_artifact'}; ask the source owner to delete)`);
  }
  const affectedScopes = [...new Set(recordIds.map(id => head(id)?.scope.memoryScopeId))];
  const policyChanges = affectedScopes.map(scopeId => {
    const p = store.policyFor(execution.subjectId, scopeId);
    return { subjectId: execution.subjectId, scopeId, policyVersion: p?.policyVersion ?? 1, authorizationEpoch: p?.authorizationEpoch ?? 0,
      deletionEpoch: (p?.deletionEpoch ?? 0) + 1, revoked: p?.revoked === true };
  });
  const versionKeys = id => (s.recordVersions.get(id) ?? []).map(v => refKey({ id, version: v }));
  const relVersionKeys = id => (s.relationVersions.get(id) ?? []).map(v => refKey({ id, version: v }));
  const dropProjections = new Set();
  const targetSources = new Set([...s.sources.values()].filter(b => targets.has(b.result?.ref?.id)).map(b => `${b.source.sourceId}@${b.source.sourceVersion}`));
  for (const [pid, entry] of s.projections) {
    const p = entry.projection;
    if (historical && p.level !== 'L1') continue;
    const deps = [...(p.derivedFrom ?? []), ...(p.supportingRefs ?? []), ...(p.topicRefs ?? []), ...(entry.checkpoint?.readVersions ?? [])];
    const unitSources = (p.payload?.units ?? []).map(u => `${u.sourceRef.sourceId}@${u.sourceRef.sourceVersion}`);
    if (deps.some(r => targets.has(r.id)) || unitSources.some(x => targetSources.has(x))) dropProjections.add(pid);
  }
  const purgeBodies = new Set(recordIds.flatMap(versionKeys));
  const redactRecords = new Set(request.mode === 'semantic_forget' || t.kind === 'scope' ? recordIds.flatMap(versionKeys) : []);
  const redactRelations = new Set(relationIds.flatMap(relVersionKeys));
  const stripSourceKeys = new Set(recordIds.flatMap(versionKeys));
  const deletion = { requestId: request.requestId, subjectId: execution.subjectId, scopeIds: request.scopeIds, target: t, mode: request.mode,
    recordIds, relationIds, sourceKeys, physicalKeys, membershipKeys: affectedScopes.map(id => scopeMemberKey(execution.subjectId, id)),
    deletionEpoch: Math.max(...policyChanges.map(p => p.deletionEpoch)), cleanups: request.cleanups, externalRemaining: external,
    plannedCleanups: ['owned_bytes', 'derived_index', 'projections', 'prepared_views', ...(!historical ? ['registered_backups'] : []), ...external] };
  const deletedRefs = recordIds.map(id => ({ id, version: headVersion(s, id) }));
  const purgePlan = { requestId: request.requestId, reason: request.mode, purgeBodies, redactRecords, redactRelations, dropProjections, stripSourceKeys, ...(historical ? { detachSources: new Set(sourceKeys) } : {}) };
  return { deletion, policyChanges, deletedRefs, purgePlan, external, policyKeys: affectedScopes.map(id => policyKey(execution.subjectId, id)) };
}

/** Rebuild the purge plan of a pending (crash-interrupted) deletion from the committed barrier. */
export function purgePlanFromDeletion(store, d) {
  const s = store.state;
  const versionKeys = id => (s.recordVersions.get(id) ?? []).map(v => refKey({ id, version: v }));
  const relVersionKeys = id => (s.relationVersions.get(id) ?? []).map(v => refKey({ id, version: v }));
  const targets = new Set(d.recordIds ?? []);
  const targetSources = new Set([...s.sources.values()].filter(b => targets.has(b.result?.ref?.id)).map(b => `${b.source.sourceId}@${b.source.sourceVersion}`));
  const dropProjections = new Set();
  for (const [pid, entry] of s.projections) {
    const p = entry.projection;
    if (d.mode === 'original_history' && p.level !== 'L1') continue;
    const deps = [...(p.derivedFrom ?? []), ...(p.supportingRefs ?? []), ...(p.topicRefs ?? []), ...(entry.checkpoint?.readVersions ?? [])];
    if (deps.some(r => targets.has(r.id)) || (p.payload?.units ?? []).some(u => targetSources.has(`${u.sourceRef.sourceId}@${u.sourceRef.sourceVersion}`))) dropProjections.add(pid);
  }
  const redact = d.mode === 'semantic_forget' || d.target?.kind === 'scope';
  return { requestId: d.requestId, reason: d.mode, purgeBodies: new Set((d.recordIds ?? []).flatMap(versionKeys)),
    redactRecords: new Set(redact ? (d.recordIds ?? []).flatMap(versionKeys) : []), redactRelations: new Set((d.relationIds ?? []).flatMap(relVersionKeys)),
    dropProjections, stripSourceKeys: new Set((d.recordIds ?? []).flatMap(versionKeys)),
    ...(d.mode === 'original_history' ? { detachSources: new Set(d.sourceKeys ?? []) } : {}) };
}
