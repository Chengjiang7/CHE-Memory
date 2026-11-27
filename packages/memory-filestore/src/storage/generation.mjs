import fs from 'node:fs/promises';
import path from 'node:path';
import { sha, json, writeSynced, writeAtomic, copySynced, syncTree, syncDirectory, readJSONIfExists, renameAtomic } from './fsio.mjs';
import { refKey, COMMIT_V2, generationDir, commitsDirFor, listCommitDirs, readVerifiedCommit } from './ledger.mjs';
import { sourceKey } from './state.mjs';
import { updateFormat } from './format.mjs';

/**
 * Physical purge by ledger generation compaction (A1 / T04):
 *  1. copy every verified commit of generation N into ledger/generations/<N+1>.building, rewriting ONLY
 *     commits that hold purged objects (body bytes removed; records/relations redacted for semantic_forget;
 *     dependent projections dropped; content hashes stripped), each rewritten manifest re-sealed (v2,
 *     rewrittenFrom + purged list). Untouched commits are copied byte-identically.
 *  2. fsync tree, rename .building → <N+1>, atomically switch ledger/CURRENT.json  (switch point)
 *  3. remove generation N.
 * A crash before the switch leaves generation N authoritative (the barrier already blocks reads) and the
 * job is resumed; a crash after the switch only leaves N's directory, which cleanupGenerations() removes.
 */
const pad = g => String(g).padStart(6, '0');

export async function cleanupGenerations(root) {
  const gens = path.join(root, 'ledger', 'generations');
  const pointer = await readJSONIfExists(path.join(root, 'ledger', 'CURRENT.json'));
  const current = pointer?.generation ?? 1;
  const removed = [];
  let entries = [];
  try { entries = await fs.readdir(gens, { withFileTypes: true }); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    if (e.name.endsWith('.building') || Number(e.name) !== current) { await fs.rm(path.join(gens, e.name), { recursive: true, force: true }); removed.push(`generations/${e.name}`); }
  }
  if (current > 1) {
    try { await fs.access(path.join(root, 'ledger', 'commits')); await fs.rm(path.join(root, 'ledger', 'commits'), { recursive: true, force: true }); removed.push('commits(gen1)'); }
    catch (e) { if (e.code !== 'ENOENT') throw e; }
  }
  return { current, removed };
}

const stripHashes = sourceRefs => (sourceRefs ?? []).map(({ contentHash, ...rest }) => rest);
const stub = (value, requestId, reason) => ({ ref: value.ref, subjectId: value.subjectId ?? value.scope?.subjectId, scope: value.scope, world: value.world,
  payload: value.payload ? { kind: value.payload.kind } : undefined, predicate: value.predicate, family: value.family,
  sourceRefs: [], valid: {}, commitSequence: value.commitSequence, redacted: { requestId, reason } });

/** plan: {requestId, reason, purgeBodies:Set<refKey>, redactRecords:Set<refKey>, redactRelations:Set<refKey>, dropProjections:Set<projectionId>, stripSourceKeys:Set<refKey>} */
export async function compactGeneration(store, plan) {
  const root = store.root;
  const from = store.generation; const to = from + 1;
  const building = path.join(root, 'ledger', 'generations', `${pad(to)}.building`);
  await fs.rm(building, { recursive: true, force: true });
  await fs.mkdir(path.join(building, 'commits'), { recursive: true });
  const removedObjects = []; const rewritten = [];
  let sequence = 0;
  for (const directory of await listCommitDirs(store.commitsDir)) {
    sequence++;
    const { manifest: m, manifestSha, files } = await readVerifiedCommit(store.commitsDir, directory, sequence);
    const src = path.join(store.commitsDir, directory), dst = path.join(building, 'commits', directory);
    const purged = []; const out = new Map(files);
    const records = (m.records ?? []).map(entry => {
      const value = JSON.parse(files.get(entry.path).toString('utf8'));
      const key = refKey(value.ref);
      let next = { ...entry };
      if (entry.bodyPath && (plan.purgeBodies.has(key) || plan.redactRecords.has(key))) {
        out.delete(entry.bodyPath); delete next.bodyPath;
        purged.push({ path: entry.bodyPath, requestId: plan.requestId, reason: plan.reason, bodyRef: value.ref });
      }
      if (plan.redactRecords.has(key)) { out.set(entry.path, json(stub(value, plan.requestId, plan.reason))); purged.push({ path: entry.path, requestId: plan.requestId, reason: 'record_redacted' }); }
      else if (plan.stripSourceKeys.has(key)) {
        const cleaned = { ...value, sourceRefs: stripHashes(value.sourceRefs), ...(value.payload?.sourceRef ? { payload: { ...value.payload, sourceRef: stripHashes([value.payload.sourceRef])[0] } } : {}) };
        out.set(entry.path, json(cleaned));
      } else if (plan.detachSources && value.sourceRefs?.some(ref => plan.detachSources.has(sourceKey(ref, value.subjectId, value.scope.memoryScopeId)) && (ref.selector || ref.contentHash))) {
        const sourceRefs = value.sourceRefs.map(ref => {
          if (!plan.detachSources.has(sourceKey(ref, value.subjectId, value.scope.memoryScopeId))) return ref;
          return { sourceId: ref.sourceId, sourceVersion: ref.sourceVersion, mediaType: ref.mediaType };
        });
        out.set(entry.path, json({ ...value, sourceRefs }));
        purged.push({ path: entry.path, requestId: plan.requestId, reason: 'source_locator_detached' });
      }
      return next;
    });
    const relations = (m.relations ?? []).map(entry => {
      const value = JSON.parse(files.get(entry.path).toString('utf8'));
      if (plan.redactRelations.has(refKey(value.ref))) { out.set(entry.path, json(stub(value, plan.requestId, plan.reason))); purged.push({ path: entry.path, requestId: plan.requestId, reason: 'relation_redacted' }); }
      else if (plan.detachSources && value.evidenceRefs?.some(ref => plan.detachSources.has(sourceKey(ref, value.scope.subjectId, value.scope.memoryScopeId)) && (ref.selector || ref.contentHash))) {
        const evidenceRefs = value.evidenceRefs.map(ref => {
          if (!plan.detachSources.has(sourceKey(ref, value.scope.subjectId, value.scope.memoryScopeId))) return ref;
          return { sourceId: ref.sourceId, sourceVersion: ref.sourceVersion, mediaType: ref.mediaType };
        });
        out.set(entry.path, json({ ...value, evidenceRefs }));
        purged.push({ path: entry.path, requestId: plan.requestId, reason: 'source_locator_detached' });
      }
      return entry;
    });
    const projectionEntries = m.projections ?? (m.objects ?? []).filter(o => o.path.startsWith('projections/')).map(o => ({ path: o.path }));
    const keptProjections = [];
    for (const entry of projectionEntries) {
      const p = JSON.parse(files.get(entry.path).toString('utf8'));
      if (plan.dropProjections.has(p.projectionId)) { out.delete(entry.path); purged.push({ path: entry.path, requestId: plan.requestId, reason: 'dependent_projection' }); }
      else keptProjections.push({ projectionId: p.projectionId, path: entry.path });
    }
    let sourceBinding = m.sourceBinding;
    const bindingRef = m.sourceBinding?.result?.ref;
    if (bindingRef && (plan.stripSourceKeys.has(refKey(bindingRef)) || plan.redactRecords.has(refKey(bindingRef)))) {
      const { contentHash, ...rest } = m.sourceBinding;
      const { contentHash: _r, ...result } = m.sourceBinding.result;
      sourceBinding = { ...rest, source: stripHashes([m.sourceBinding.source])[0], result };
      purged.push({ path: 'manifest.sourceBinding.contentHash', requestId: plan.requestId, reason: 'content_hash_stripped' });
    }
    let agentResult = m.agentResult;
    if (agentResult && plan.detachSources?.has(sourceKey(agentResult.source, agentResult.subjectId, agentResult.scopeId))) {
      const candidates = agentResult.candidates
        .filter(c => c.ref || store.state.agentReviews.get(c.candidateId)?.ref)
        .map(c => ({ ...c, evidence: { sourceId: c.evidence.sourceId, sourceVersion: c.evidence.sourceVersion, mediaType: c.evidence.mediaType } }));
      if (JSON.stringify(candidates) !== JSON.stringify(agentResult.candidates)) {
        agentResult = { ...agentResult, candidates };
        purged.push({ path: 'manifest.agentResult', requestId: plan.requestId, reason: 'source_locator_detached' });
      }
    }
    const touched = purged.length > 0;
    if (!touched) {
      for (const name of ['manifest.json', 'manifest.sha256', ...files.keys()]) await copySynced(path.join(src, name), path.join(dst, name));
    } else {
      const objects = [...out].map(([p, bytes]) => ({ path: p, sha256: sha(bytes), length: bytes.length }));
      for (const [p, bytes] of out) await writeSynced(path.join(dst, p), bytes);
      const next = { ...m, fileFormat: COMMIT_V2, records, relations, sourceBinding, agentResult, objects,
        rewrittenFrom: { generation: from, manifestSha256: manifestSha, fileFormat: m.fileFormat }, purged: [...(m.purged ?? []), ...purged] };
      if (m.projections || projectionEntries.length) next.projections = keptProjections;
      const sealed = json(next);
      await writeSynced(path.join(dst, 'manifest.json'), sealed);
      await writeSynced(path.join(dst, 'manifest.sha256'), Buffer.from(sha(sealed) + '\n', 'utf8'));
      removedObjects.push(...purged.map(p => `${directory}/${p.path}`));
      rewritten.push(directory);
    }
    if (store.faultAt) await store.faultAt('purge:commit-copied');
  }
  await syncTree(building);
  const finalDir = generationDir(root, to);
  await renameAtomic(building, finalDir);
  await syncDirectory(path.dirname(finalDir));
  if (store.faultAt) await store.faultAt('purge:before-switch');
  await writeAtomic(path.join(root, 'ledger', 'CURRENT.json'), json({ generation: to, commitsDir: path.relative(path.join(root, 'ledger'), commitsDirFor(root, to)).split(path.sep).join('/'),
    previous: from, requestId: plan.requestId, switchedAt: new Date().toISOString() }));
  if (store.faultAt) await store.faultAt('purge:after-switch');
  const cleaned = await cleanupGenerations(root);
  await updateFormat(root, { ledgerGeneration: to });
  return { generation: to, previous: from, rewrittenCommits: rewritten, removedObjects, cleanedDirectories: cleaned.removed };
}

/** True when the current generation still holds any object the plan wants removed. */
export function planHasWork(store, plan) {
  const s = store.state;
  for (const key of plan.purgeBodies) if (s.physicalBodies.has(key)) return true;
  for (const key of plan.redactRecords) { const r = s.records.get(key); if (r && !r.redacted) return true; if (s.physicalBodies.has(key)) return true; }
  for (const key of plan.redactRelations) { const r = s.relations.get(key); if (r && !r.redacted) return true; }
  for (const id of plan.dropProjections) if (s.projections.has(id)) return true;
  for (const key of plan.stripSourceKeys) {
    const b = [...s.sources.values()].find(x => x.result?.ref && refKey(x.result.ref) === key);
    if (b?.contentHash || b?.result?.contentHash) return true;
  }
  return false;
}
