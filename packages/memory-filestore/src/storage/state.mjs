// [V6 ARCH-NOTE] 权威提交的内存重放投影：newState 初始化记录/关系/来源/策略等映射，applyCommit 更新同一状态。
// 这是底层物理记录投影，不是 semantic-projection 的认知投影。两者的版本与可见性不得混用。
import { refKey } from './ledger.mjs';
import { specKey, activationKey } from '../r31-domain.mjs';

/**
 * Authoritative in-memory state rebuilt ONLY from verified commits (A1/A2 seam).
 * applyCommit() is the single fold used by recovery and by live commits, so a restart
 * reproduces exactly the state that was visible before it.
 */
export const policyKey = (subjectId, scopeId) => JSON.stringify([subjectId ?? null, scopeId]);
export const scopeMemberKey = policyKey;
export const sourceKey = (source, subjectId, scopeId) => JSON.stringify([subjectId, scopeId, source.sourceId, source.sourceVersion]);
export const physicalKey = source => JSON.stringify([source.sourceId, source.sourceVersion]);
export const targetKey = (subjectId, scopeId, targetId, operatorId) => JSON.stringify([subjectId, scopeId, targetId, operatorId]);

export function newState() {
  return {
    sequence: 0, projectionWatermark: 0, lastCommittedAt: undefined,
    records: new Map(), recordVersions: new Map(), bodies: new Map(), referentClassRefs:new Map(),
    relations: new Map(), relationVersions: new Map(),
    histories: new Map(), sources: new Map(), physicalSources: new Map(), drafts: new Map(), agentJobs: new Map(), agentReviews: new Map(),
    policies: new Map(), deleted: new Set(), deletedIds: new Map(), deletions: new Map(),
    outbox: new Map(), checkpoints: new Map(), targetCheckpoints: new Map(), projections: new Map(),
    definitions: new Map(), activations: new Map(), settings: {},
    owner: { state: 'active', ownerEpoch: 1, history: [] },
    observations: new Map(), trials: new Map(),
    membership: new Map(), scopeMembers: new Map(), relationEndpoints: new Map(),
    expiredBodies: new Map(), retentionRequests: new Map(), commitIndex: new Map(),
    physicalBodies: new Set(), // refKeys whose body bytes physically exist in the current generation
  };
}

const pushVersion = (map, id, version) => {
  const list = map.get(id) ?? [];
  if (!list.includes(version)) { list.push(version); list.sort((a, b) => a - b); }
  map.set(id, list);
};
const parseJSON = (files, p) => JSON.parse(files.get(p).toString('utf8'));
const roleRefs = roles => Object.values(roles ?? {}).flatMap(v => Array.isArray(v) ? v : [v])
  .filter(v => v && typeof v === 'object' && typeof v.id === 'string');

function inferPolicySubject(s, m, p) {
  if (p.subjectId !== undefined) return p.subjectId;
  if (m.sourceBinding?.subjectId) return m.sourceBinding.subjectId;
  const owners = [...s.policies.values()].filter(x => x.scopeId === p.scopeId);
  if (owners.length === 1) return owners[0].subjectId;
  return null; // legacy P3 policy that cannot be attributed: applies to the scopeId for any subject
}

function touchMembership(s, subjectId, scopeId, recordId, sequence) {
  const key = scopeMemberKey(subjectId, scopeId);
  const set = s.scopeMembers.get(key) ?? new Set();
  if (!set.has(recordId)) { set.add(recordId); s.membership.set(key, sequence); }
  s.scopeMembers.set(key, set);
}

// Derived, in-memory class directory. Rebuilt by the ordinary verified-commit fold;
// not persisted separately. Candidate transaction shadows use the same insertion path.
export function putStateRecord(s,r){
 const key=refKey(r.ref),old=s.records.get(key);s.records.set(key,r);
 if(!s.referentClassRefs)return;
 if(old?.payload?.kind==='referent'&&(r.payload?.kind!=='referent'||old.payload.class!==r.payload?.class))s.referentClassRefs.get(old.payload.class)?.delete(key);
 if(r.payload?.kind==='referent'&&typeof r.payload.class==='string'){
  let keys=s.referentClassRefs.get(r.payload.class);if(!keys){keys=new Set();s.referentClassRefs.set(r.payload.class,keys);}keys.add(key);
 }
}
export function* referentClassRecords(s,kind,{full=false}={}){
 if(full||!s.referentClassRefs){for(const r of s.records.values())if(r.payload?.kind==='referent'&&r.payload.class===kind)yield r;return;}
 for(const key of s.referentClassRefs.get(kind)??[]){const r=s.records.get(key);if(r?.payload?.kind==='referent'&&r.payload.class===kind)yield r;}
}

/** Fold one verified commit (manifest + object bytes) into the state. */
export function applyCommit(s, m, files) {
  const histBase = { recordedAt: m.committedAt, recordedCommit: m.sequence,
    occurredAt: m.sourceBinding?.occurredAt, sourceTimeZone: m.sourceBinding?.sourceTimeZone };
  const revisionFor = ref => (m.revisions ?? []).find(r => r.ref.id === ref.id && r.ref.version === ref.version);
  for (const rec of m.records ?? []) {
    const r = parseJSON(files, rec.path);
    const key = refKey(r.ref);
    putStateRecord(s,r);
    pushVersion(s.recordVersions, r.ref.id, r.ref.version);
    const rev = revisionFor(r.ref);
    s.histories.set(key, { ...histBase, kind: 'record',
      revision: rev ? { kind: rev.kind, supersedes: rev.supersedes } : { kind: r.ref.version === 1 ? 'create' : 'change', legacy: !m.revisions } });
    if (rec.bodyPath) { s.bodies.set(key, files.get(rec.bodyPath)); s.physicalBodies.add(key); }
    if (r.redacted) s.bodies.delete(key);
    touchMembership(s, r.subjectId, r.scope?.memoryScopeId, r.ref.id, m.sequence);
  }
  for (const rel of m.relations ?? []) {
    const r = parseJSON(files, rel.path);
    const key = refKey(r.ref);
    s.relations.set(key, r);
    pushVersion(s.relationVersions, r.ref.id, r.ref.version);
    const rev = revisionFor(r.ref);
    s.histories.set(key, { ...histBase, kind: 'relation',
      revision: rev ? { kind: rev.kind, supersedes: rev.supersedes } : { kind: r.ref.version === 1 ? 'create' : 'change', legacy: !m.revisions } });
    for (const endpoint of roleRefs(r.roles)) {
      const set = s.relationEndpoints.get(endpoint.id) ?? new Set();
      set.add(r.ref.id); s.relationEndpoints.set(endpoint.id, set);
    }
    s.membership.set(scopeMemberKey(r.scope?.subjectId, r.scope?.memoryScopeId), m.sequence);
  }
  if (m.sourceBinding) {
    const first = m.records?.[0] ? parseJSON(files, m.records[0].path) : undefined;
    const subjectId = m.sourceBinding.subjectId ?? first?.subjectId;
    const scopeId = m.sourceBinding.scopeId ?? first?.scope.memoryScopeId;
    const binding = { ...m.sourceBinding, subjectId, scopeId, receivedAt: m.sourceBinding.receivedAt ?? m.committedAt, recordedCommit: m.sequence };
    s.sources.set(sourceKey(m.sourceBinding.source, subjectId, scopeId), binding);
    const pk = physicalKey(m.sourceBinding.source);
    const contentHash = m.sourceBinding.contentHash ?? m.sourceBinding.source.contentHash ?? m.sourceBinding.result?.contentHash;
    if (!s.physicalSources.has(pk) && contentHash) s.physicalSources.set(pk, { contentHash, firstSequence: m.sequence });
  }
  if (m.agentResult) s.agentJobs.set(m.agentResult.jobId, m.agentResult);
  if (m.agentReview) s.agentReviews.set(m.agentReview.candidateId, m.agentReview);
  if (m.draftId) s.drafts.set(m.draftId, { receipt: m.receipt, digest: m.draftDigest });
  for (const item of m.definitions ?? []) {
    const snapshot = parseJSON(files, item.path);
    s.definitions.set(specKey(snapshot.ref), snapshot);
  }
  for (const a of m.activations ?? []) s.activations.set(activationKey(a.subjectId, a.scopeId, a.definitionRef.id), a);
  for (const p of m.policyChanges ?? []) {
    const subjectId = inferPolicySubject(s, m, p);
    const prev = s.policies.get(policyKey(subjectId, p.scopeId));
    s.policies.set(policyKey(subjectId, p.scopeId), { subjectId, scopeId: p.scopeId, policyVersion: p.policyVersion,
      authorizationEpoch: p.authorizationEpoch ?? prev?.authorizationEpoch ?? 0,
      deletionEpoch: p.deletionEpoch ?? prev?.deletionEpoch ?? 0, revoked: p.revoked === true, legacy: p.subjectId === undefined });
  }
  for (const ref of m.deletedRefs ?? []) {
    s.deleted.add(refKey(ref));
    if (!s.deletedIds.has(ref.id)) s.deletedIds.set(ref.id, { sequence: m.sequence, legacy: true });
  }
  for (const d of m.deletions ?? []) {
    for (const id of [...(d.recordIds ?? []), ...(d.relationIds ?? [])])
      s.deletedIds.set(id, { requestId: d.requestId, sequence: m.sequence, mode: d.mode, deletionEpoch: d.deletionEpoch });
    for (const id of d.recordIds ?? []) for (const v of s.recordVersions.get(id) ?? []) s.deleted.add(refKey({ id, version: v }));
    for (const key of d.sourceKeys ?? []) { const b = s.sources.get(key); if (b) b.deletedBy = d.requestId; }
    for (const pk of d.physicalKeys ?? []) s.physicalSources.delete(pk);
    s.deletions.set(d.requestId, { ...d, barrierSequence: m.sequence, barrierAt: m.committedAt, status: 'purging', completed: [], remaining: d.plannedCleanups ?? [] });
    for (const key of d.membershipKeys ?? []) s.membership.set(key, m.sequence);
  }
  for (const c of m.purgeCompletions ?? []) {
    const rr = s.retentionRequests.get(c.requestId);
    if (rr) { Object.assign(rr, { status: c.status, completed: c.completed, remaining: c.remaining, completedSequence: m.sequence }); continue; }
    const d = s.deletions.get(c.requestId);
    if (d) Object.assign(d, { status: c.status, completed: c.completed, remaining: c.remaining, completedSequence: m.sequence, generation: c.generation });
    else s.deletions.set(c.requestId, { requestId: c.requestId, status: c.status, completed: c.completed, remaining: c.remaining, completedSequence: m.sequence });
  }
  for (const r of m.retentionPurges ?? []) {
    s.expiredBodies.set(refKey(r.ref), { reason: r.reason, sequence: m.sequence, requestId: r.requestId });
    s.bodies.delete(refKey(r.ref)); // hidden at once; bytes are removed by generation compaction
    const req = s.retentionRequests.get(r.requestId) ?? { requestId: r.requestId, refs: [], status: 'purging', sequence: m.sequence };
    req.refs.push(r.ref); s.retentionRequests.set(r.requestId, req);
  }
  for (const p of m.purged ?? []) if (p.bodyRef) s.bodies.delete(refKey(p.bodyRef));
  for (const work of m.outbox ?? []) s.outbox.set(work.workKey, work);
  if (m.checkpoint) {
    const cp = m.checkpoint;
    s.checkpoints.set(cp.workKey, { ...cp, sequence: m.sequence });
    s.projectionWatermark = Math.max(s.projectionWatermark, cp.basedOnSequence ?? 0);
    s.outbox.delete(cp.workKey);
    if (cp.targetKey) s.targetCheckpoints.set(cp.targetKey, { checkpointVersion: cp.checkpointVersion, workKey: cp.workKey,
      basedOnSequence: cp.basedOnSequence, cursorVersion: cp.inputCut?.cursorVersion, morePending: cp.inputCut?.morePending === true, sequence: m.sequence });
  }
  // P3 v1 checkpoint commits wrote projections/<sha>.json without a manifest list: discover by path.
  const projectionPaths = m.projections ?? (m.objects ?? []).filter(o => o.path.startsWith('projections/')).map(o => ({ path: o.path }));
  for (const item of projectionPaths) {
    if (!files.has(item.path)) continue; // purged by compaction
    const projection = parseJSON(files, item.path);
    s.projections.set(projection.projectionId, { projection, workKey: m.checkpoint?.workKey, sequence: m.sequence,
      committedAt: m.committedAt, checkpoint: m.checkpoint });
  }
  if (m.settings) s.settings = { ...s.settings, ...m.settings };
  if (m.owner) {
    s.owner = { ...s.owner, ...m.owner, history: [...s.owner.history, { ...m.owner, sequence: m.sequence, at: m.committedAt }] };
  }
  if (files.has('effects/observations.json')) for (const o of parseJSON(files, 'effects/observations.json')) {
    if (o.memoryUse) s.observations.set(o.memoryUse.observationId, { ...o.memoryUse, sequence: m.sequence });
    if (o.trialAssessment) s.trials.set(`${o.trialAssessment.assessmentId}@${o.trialAssessment.revision}`, { ...o.trialAssessment, sequence: m.sequence });
  }
  s.commitIndex.set(m.sequence, { txId: m.txId, kind: m.kind, committedAt: m.committedAt });
  s.sequence = m.sequence;
  s.lastCommittedAt = m.committedAt;
  return s;
}

export const headVersion = (s, id) => { const list = s.recordVersions.get(id); return list ? list[list.length - 1] : 0; };
export const relationHeadVersion = (s, id) => { const list = s.relationVersions.get(id); return list ? list[list.length - 1] : 0; };
export const isDeletedId = (s, id) => s.deletedIds.has(id);
export { roleRefs };
