// [V6 ARCH-NOTE] 纯文件权威存储的协调入口。FileMemory 维护实例、串行写入、内存状态、索引和管理端口；语义业务校验由可选钩子注入。
// 写入责任：planIngest/planApply 等构造 change，persist 写物理提交并应用内存状态；索引是派生数据。
// FileStore 独立运行时没有 Session 注入的全局语义验证。正常 Memory 业务不能借此绕过语义事务。
// 哈希完整性专项已暂停；保留当前实际实现和恢复格式，不将逻辑身份 digest 当作文件封印。
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { checkedOperation } from './trust.mjs';
import { openFromLedger, recallFromLedger } from './access.mjs';
import { definitionHash, specKey, activationKey, validDefinitionShape } from './r31-domain.mjs';
import { json, issue, storageError, writeAtomic, writeSynced, copySynced, syncTree, syncDirectory, renameAtomic, readJSONIfExists } from './storage/fsio.mjs';
import { acquireWriterLock } from './storage/lock.mjs';
import { coordinationDir, ownerFenceFile, validInstanceId } from './storage/coordination.mjs';
import { reconcileOwnerFence, prepareOwnerChange, finishOwnerChange, checkOwnerFence, readOwnerFence } from './storage/owner-fence.mjs';
import { refKey, COMMIT_V2, PACK_FORMAT_NDJSON_V1, encodePackBody, generationDir, commitsDirFor, resolveGeneration, listCommitDirs, readVerifiedCommit, writeCommit, quarantineStaging } from './storage/ledger.mjs';
import { newState, applyCommit, policyKey, targetKey, sourceKey, physicalKey } from './storage/state.mjs';
import { readAnchor, checkAnchor, publishAnchor } from './storage/anchor.mjs';
import { ensureFormat, updateFormat } from './storage/format.mjs';
import { cleanupGenerations, compactGeneration, planHasWork } from './storage/generation.mjs';
import { createBackup, recoverInterruptedRestore } from './storage/backup.mjs';
import { exportOwner, setOwnerState } from './storage/owner.mjs';
import { planIngest } from './domain/ingest.mjs';
import { impressionDraft } from './domain/impression.mjs';
import { planApply } from './domain/apply.mjs';
import { planDeletion, purgePlanFromDeletion } from './domain/deletion.mjs';
import { assertValid, ingestRequest, changeDraft, recallNeed, openRequest, definition as definitionSchema, managedDelete,
  memoryUseObservation, trialAssessment } from './domain/schema.mjs';
import { builtinDefinitions, legacyPredicateSpecs, specRefOf } from './domain/definitions.mjs';
import { queryView, compileViewEdit } from './domain/views.mjs';
import { retentionDecision, DEFAULT_RETENTION } from './domain/retention.mjs';
import { resolveRelative } from './domain/temporal.mjs';
import { headRef } from './domain/revisions.mjs';
import { VectorIndex } from './index/vector.mjs';
import { LexicalIndex } from './index/lexical.mjs';
import { verifyReadBasis, staleView } from './recall/read-basis.mjs';
import { WorkQueue } from './maintenance/queue.mjs';
import { runMaintenance, acceptPrepared } from './maintenance/runner.mjs';
import { methodEvidenceView, useState } from './semantics/trial.mjs';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const OWNER_ACTOR = { instanceId: 'memory-owner', portId: 'internal' };

/** Fold a verified commit into state, including batch sourceBindings and per-record timestamps. */
function applyCommitWithBatch(s, manifest, files) {
  applyCommit(s, manifest, files);
  if (Array.isArray(manifest.sourceBindings) && manifest.sourceBindings.length) {
    for (const sb of manifest.sourceBindings) {
      const ref = sb.result?.ref;
      const rec = ref ? s.records.get(refKey(ref)) : undefined;
      const subjectId = sb.subjectId ?? rec?.subjectId;
      const scopeId = sb.scopeId ?? rec?.scope?.memoryScopeId;
      const binding = { ...sb, subjectId, scopeId, receivedAt: sb.receivedAt ?? manifest.committedAt, recordedCommit: manifest.sequence };
      s.sources.set(sourceKey(sb.source, subjectId, scopeId), binding);
      const pk = physicalKey(sb.source);
      const contentHash = sb.contentHash ?? sb.source.contentHash ?? sb.result?.contentHash;
      if (!s.physicalSources.has(pk) && contentHash) s.physicalSources.set(pk, { contentHash, firstSequence: manifest.sequence });
      if (ref) {
        const hist = s.histories.get(refKey(ref));
        if (hist) s.histories.set(refKey(ref), { ...hist, occurredAt: sb.occurredAt, sourceTimeZone: sb.sourceTimeZone });
      }
    }
  }
  return s;
}

const stripHashes = sourceRefs => (sourceRefs ?? []).map(({ contentHash, ...rest }) => rest);
const redactStub = (value, requestId, reason) => ({
  ref: value.ref, subjectId: value.subjectId ?? value.scope?.subjectId, scope: value.scope, world: value.world,
  payload: value.payload ? { kind: value.payload.kind } : undefined, predicate: value.predicate, family: value.family,
  sourceRefs: [], valid: {}, commitSequence: value.commitSequence, redacted: { requestId, reason },
});

/** Pack-aware generation compaction used when the ledger contains compact ndjson/v1 batch commits. */
async function compactGenerationWithPack(store, plan) {
  const pad = g => String(g).padStart(6, '0');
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
    const srcDir = path.join(store.commitsDir, directory), dstDir = path.join(building, 'commits', directory);
    const purged = []; const out = new Map(files);
    const records = (m.records ?? []).map(entry => {
      const value = JSON.parse(files.get(entry.path).toString('utf8'));
      const key = refKey(value.ref);
      let next = { ...entry };
      if (entry.bodyPath && (plan.purgeBodies.has(key) || plan.redactRecords.has(key))) {
        out.delete(entry.bodyPath); delete next.bodyPath;
        purged.push({ path: entry.bodyPath, requestId: plan.requestId, reason: plan.reason, bodyRef: value.ref });
      }
      if (plan.redactRecords.has(key)) {
        out.set(entry.path, json(redactStub(value, plan.requestId, plan.reason)));
        purged.push({ path: entry.path, requestId: plan.requestId, reason: 'record_redacted' });
      } else if (plan.stripSourceKeys.has(key)) {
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
      if (plan.redactRelations.has(refKey(value.ref))) {
        out.set(entry.path, json(redactStub(value, plan.requestId, plan.reason)));
        purged.push({ path: entry.path, requestId: plan.requestId, reason: 'relation_redacted' });
      } else if (plan.detachSources && value.evidenceRefs?.some(ref => plan.detachSources.has(sourceKey(ref, value.scope.subjectId, value.scope.memoryScopeId)) && (ref.selector || ref.contentHash))) {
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
    const stripBinding = (sb, pathLabel) => {
      const ref = sb?.result?.ref;
      if (!ref || (!plan.stripSourceKeys.has(refKey(ref)) && !plan.redactRecords.has(refKey(ref)))) return sb;
      const { contentHash, ...rest } = sb;
      const { contentHash: _r, ...result } = sb.result;
      purged.push({ path: pathLabel, requestId: plan.requestId, reason: 'content_hash_stripped' });
      return { ...rest, source: stripHashes([sb.source])[0], result };
    };
    const sourceBinding = m.sourceBinding ? stripBinding(m.sourceBinding, 'manifest.sourceBinding.contentHash') : m.sourceBinding;
    const sourceBindings = Array.isArray(m.sourceBindings)
      ? m.sourceBindings.map((sb, i) => stripBinding(sb, `manifest.sourceBindings[${i}].contentHash`))
      : m.sourceBindings;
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
    if (!purged.length) {
      for (const name of ['manifest.json', ...(m.objects ?? []).map(o => o.path)]) {
        await copySynced(path.join(srcDir, name), path.join(dstDir, name));
      }
    } else {
      const physicalOut = new Map();
      let nextPack;
      if (m.pack?.format === PACK_FORMAT_NDJSON_V1) {
        const recordLines = [];
        const bodyLines = [];
        const packedPaths = new Set();
        for (const entry of records) {
          packedPaths.add(entry.path);
          recordLines.push(JSON.stringify({ path: entry.path, record: JSON.parse(out.get(entry.path).toString('utf8')) }));
          if (entry.bodyPath && out.has(entry.bodyPath)) {
            packedPaths.add(entry.bodyPath);
            bodyLines.push(JSON.stringify(encodePackBody(entry.bodyPath, out.get(entry.bodyPath))));
          }
        }
        physicalOut.set('pack/records.ndjson', Buffer.from(recordLines.join('\n') + '\n', 'utf8'));
        nextPack = { format: PACK_FORMAT_NDJSON_V1, records: 'pack/records.ndjson' };
        if (bodyLines.length) {
          physicalOut.set('pack/bodies.ndjson', Buffer.from(bodyLines.join('\n') + '\n', 'utf8'));
          nextPack.bodies = 'pack/bodies.ndjson';
        }
        for (const [p, bytes] of out) if (!packedPaths.has(p)) physicalOut.set(p, bytes);
      } else {
        for (const [p, bytes] of out) physicalOut.set(p, bytes);
      }
      const objects = [...physicalOut].map(([p, bytes]) => ({ path: p, length: bytes.length }));
      for (const [p, bytes] of physicalOut) await writeSynced(path.join(dstDir, p), bytes);
      const next = { ...m, fileFormat: COMMIT_V2, records, relations, sourceBinding, agentResult, objects,
        rewrittenFrom: { generation: from, manifestSha256: manifestSha, fileFormat: m.fileFormat }, purged: [...(m.purged ?? []), ...purged] };
      if (sourceBindings !== undefined) next.sourceBindings = sourceBindings;
      if (nextPack) next.pack = nextPack; else delete next.pack;
      if (m.projections || projectionEntries.length) next.projections = keptProjections;
      const sealed = json(next);
      await writeSynced(path.join(dstDir, 'manifest.json'), sealed);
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
  await writeAtomic(path.join(root, 'ledger', 'CURRENT.json'), json({
    generation: to, commitsDir: path.relative(path.join(root, 'ledger'), commitsDirFor(root, to)).split(path.sep).join('/'),
    previous: from, requestId: plan.requestId, switchedAt: new Date().toISOString(),
  }));
  if (store.faultAt) await store.faultAt('purge:after-switch');
  const cleaned = await cleanupGenerations(root);
  await updateFormat(root, { ledgerGeneration: to });
  return { generation: to, previous: from, rewrittenCommits: rewritten, removedObjects, cleanedDirectories: cleaned.removed };
}

/**
 * FileMemory — the single Owner/Writer of one Memory instance (composition root, MAIN).
 * Public surface: `port` = R2.5.2 MemoryPort (ingest/apply/recall/open), unchanged shapes.
 * Private surface: `admin` (policy, definitions, delete/purge, backup, index, maintenance, views,
 * observations, owner migration) — never a fifth MemoryPort operation.
 */
export class FileMemory {
  /** The current ledger state; every replacement inherits the host configuration (see `config`). */
  get state() { return this._state; }
  set state(s) { if (s && typeof s === 'object') s.features = this.config?.features ?? {}; this._state = s; }
  /** Replace the host configuration (re-attached to the current and every later state). A change of the raw-record indexing
   *  switch rebuilds the lexical index, so its persisted docs always match the switch. */
  async configure({features} = {}) {
    const before = this.config?.features?.['knowledge.indexRawRecords'] === true;
    this.config = Object.freeze({features: Object.freeze({...(features ?? {})})});
    this.state = this._state;
    if (this.index && before !== (this.config.features['knowledge.indexRawRecords'] === true)) await this.rebuildIndex();
    return this.config;
  }
  constructor(options) {
    if (!options?.trust?.verify || !validInstanceId(options.instanceId) ||
        !options.dataRoot) throw new Error('Memory startup requires Host trust, dataRoot and safe instanceId');
    this.trust=options.trust;
    this.sourceProvider=options.sourceProvider;
    this.sourceProviders=options.sourceProviders instanceof Map ? options.sourceProviders : new Map(Object.entries(options.sourceProviders??{}));
    this.processors=options.processors instanceof Map ? options.processors : new Map(Object.entries(options.processors??{}));
    this.verifyArtifact=options.verifyArtifact;
    this.faultAt=options.faultAt;
    this.strictPredicates=options.strictPredicates===true; // Opt-in until legacy relations are migrated (ledger setting can enable it too)
    this.instanceId=options.instanceId;
    this.dataRoot=path.resolve(options.dataRoot);
    this.root=path.join(this.dataRoot,'memory',options.instanceId);
    this.controlDir=coordinationDir(this.dataRoot,options.instanceId);
    this.ownerFencePath=ownerFenceFile(this.dataRoot,options.instanceId);
    this.anchorPath=options.anchorPath ? path.resolve(options.anchorPath) : undefined;
    this.lockWaitMs=options.lockWaitMs??0;
    this.autoIndex=options.autoIndex!==false;
    this.persistPrepared=options.persistPrepared===true;
    this.retentionPolicy={...DEFAULT_RETENTION,...(options.retentionPolicy??{})};
    this.resumePurgesOnOpen=options.resumePurges!==false;
    // Host configuration (the resolved feature switches) is session configuration, not ledger state: it lives in this
    // config slot, set once at open (before load and index catch-up) and re-attached to EVERY state object the store
    // installs (initial, recover after a purge or restore), so readers such as semanticIndexRaw(state) never depend on
    // the order of state replacements.
    this.config=Object.freeze({features:Object.freeze({...(options.features??{})})});
    this.state=newState();
    this.hasPackedCommits=false;
    this.tail=Promise.resolve();
    this.activeOperations=new Set();
    this.lock=undefined;
    this.prepared=new Map();
    this.workQueue=new WorkQueue(this.root);
    if (options.embeddings) this.vectors=new VectorIndex(this.root,options.embeddings);
    this.port=Object.freeze({
      // Structural DTO validation happens exactly once, here at the public entry.
      ingest:(input,ctx)=>this.runOpen(()=>this.enqueue(()=>this.ingest(assertValid('IngestRequest',ingestRequest,input,'ingest'),ctx))),
      apply:(draft,ctx)=>this.runOpen(()=>this.enqueue(()=>this.apply(assertValid('ChangeDraft',changeDraft,draft,'apply'),ctx))),
      recall:(need,ctx)=>this.runOpen(()=>this.tail.then(()=>recallFromLedger(this,assertValid('RecallNeed',recallNeed,need,'recall'),ctx))),
      open:(request,ctx)=>this.runOpen(()=>this.tail.then(()=>openFromLedger(this,assertValid('OpenRequest',openRequest,request,'open'),ctx))),
    });
    const q=fn=>(...args)=>this.runOpen(()=>this.enqueue(()=>fn(...args)));
    this.admin=Object.freeze({
      inspect:()=>this.inspect(),
      status:()=>this.status(),
      ingestBatch:(items,ctx)=>this.ingestBatch(items,ctx),
      updatePolicy:q((change,ctx)=>this.updatePolicy(change,ctx)),
      openScope:q((change,ctx)=>this.openScope(change,ctx)),
      checkpoint:q((work,ctx)=>this.checkpoint(work,ctx)),
      registerDefinition:q((spec,ctx)=>this.registerDefinition(spec,ctx)),
      activateDefinition:q((change,ctx)=>this.activateDefinition(change,ctx)),
      installBuiltins:q((ctx,opts)=>this.installBuiltins(ctx,opts)),
      setStrictPredicates:q((enabled,ctx)=>this.setStrictPredicates(enabled,ctx)),
      deleteManaged:q((request,ctx)=>this.deleteManaged(request,ctx)),
      commitAgentResult:q((draft,effect,ctx)=>this.commitAgentResult(draft,effect,ctx)),
      resumePurges:q(ctx=>this.resumePurges(ctx)),
      deletionStatus:requestId=>this.deletionStatus(requestId),
      backup:q((opts,ctx)=>{this.checked(ctx,ctx.authorizedScope,'backup',true);return createBackup(this,opts);}),
      verify:()=>this.tail.then(()=>this.verifyLedger()),
      rebuildIndex:q(ctx=>{this.checked(ctx,ctx.authorizedScope,'rebuild-index',true);return this.rebuildIndex();}),
      indexStatus:()=>this.index?.status(),
      refreshVectors:q((limit,ctx,options)=>{
        this.checked(ctx,ctx.authorizedScope,'index.vectors',true);
        this.validateScope(ctx.authorizedScope,ctx,'index.vectors');
        return this.vectors?.refresh(this,ctx.subjectId,ctx.authorizedScope.memoryScopeId,limit,options) ?? {status:'disabled',indexed:0};
      }),
      catchUpIndex:q(ctx=>{this.checked(ctx,ctx.authorizedScope,'index',true);return this.catchUpIndex(true);}),
      maintain:(request,ctx)=>this.runOpen(()=>this.maintain(request,ctx)),
      acceptPrepared:(workKey,ctx)=>{this.checked(ctx,ctx.authorizedScope,'maintain',true);return acceptPrepared(this,workKey,ctx);},
      acceptProjection:q((input,ctx)=>this.acceptProjection(input,ctx)),
      listWork:()=>this.workQueue.list(),
      listProjections:()=>[...this.state.projections.entries()].map(([id,e])=>({projectionId:id,projectionKind:e.projection.projectionKind,
        sequence:e.sequence,workKey:e.workKey,freshness:this.projectionFreshness(e),projection:e.projection})),
      queryView:(viewId,ctx,opts)=>this.tail.then(()=>queryView(this,viewId,ctx,opts)),
      editView:q((edit,ctx)=>this.apply(assertValid('ChangeDraft',changeDraft,compileViewEdit(this,edit,ctx),'view.edit'),ctx).then(receipt=>({receipt}))),
      compileViewEdit:(edit,ctx)=>compileViewEdit(this,edit,ctx),
      observe:q((observation,ctx)=>this.observe(observation,ctx)),
      methodEvidence:(methodRef,opts,ctx)=>{this.checked(ctx,ctx.authorizedScope,'method-evidence');
        return methodEvidenceView(methodRef,[...this.state.trials.values()],opts);},
      useState:(memoryRef,ctx)=>{this.checked(ctx,ctx.authorizedScope,'use-state');return useState(memoryRef,[...this.state.observations.values()]);},
      resolveTime:(request,ctx)=>this.resolveTime(request,ctx),
      deliverPrepared:(preparationId,ctx)=>this.runOpen(()=>this.tail.then(()=>this.deliverPrepared(preparationId,ctx))),
      exportOwner:q((opts,ctx)=>exportOwner(this,opts,ctx)),
      setOwnerState:q((change,ctx)=>setOwnerState(this,change,ctx)),
      activateImportedOwner:q((info,ctx)=>this.activateImportedOwner(info,ctx)),
      applyRetention:q((opts,ctx)=>this.applyRetention(opts,ctx)),
    });
  }
  enqueue(task) { const next=this.tail.then(task);this.tail=next.then(()=>{},()=>{});return next; }

  static async open(options) {
    const value=new FileMemory(options);
    try { await value.initialize(options.recoverStaleLock===true);return value; }
    catch(error) {
      // Concrete failure: failed hash/format recovery must release a lock acquired by this startup.
      if(value.lock) { await value.lock.release(); value.lock=undefined; }
      throw error;
    }
  }
  async initialize(recoverStale) {
    // The stable lock and pending directory-swap journal must be recovered BEFORE creating
    // anything under the mutable instance directory (which may currently be renamed away).
    this.lock=await acquireWriterLock(this.controlDir,{recoverStale,waitMs:this.lockWaitMs});
    await recoverInterruptedRestore({dataRoot:this.dataRoot,instanceId:this.instanceId,anchorPath:this.anchorPath});
    await fs.mkdir(path.join(this.root,'ledger','staging'),{recursive:true});
    this.formatInfo=await ensureFormat(this.root,this.instanceId);
    this.generationCleanup=await cleanupGenerations(this.root);
    await this.recover();
    await reconcileOwnerFence(this.ownerFencePath,this.state.owner);
    this.index=await LexicalIndex.open(this.root,{ledgerGeneration:this.generation,semanticRaw:this.config.features['knowledge.indexRawRecords']===true});
    if(this.autoIndex) await this.catchUpIndex(false);
    this.workRecovery=await this.workQueue.recover();
    if(this.resumePurgesOnOpen && this.pendingPurges().length) this.resumedPurges=await this.resumePurges();
  }
  async close() {
    if (!this.closing) this.closing=this.finishClose();
    return this.closing;
  }
  async finishClose() {
    await Promise.allSettled(this.activeOperations);
    await this.tail;
    await this.preparedWrite;
    await this.flushIndex();
    if(this.lock){await this.lock.release();this.lock=undefined;}
  }
  runOpen(action) {
    if (this.closing || !this.lock) return Promise.reject(storageError('WRITER_CLOSED','filestore.lifecycle','store is closed'));
    const operation=Promise.resolve().then(action);
    this.activeOperations.add(operation);
    const settle=()=>this.activeOperations.delete(operation);
    operation.then(settle,settle);
    return operation;
  }

  // ---------------------------------------------------------------- state & authority helpers
  inspect() { return {sequence:this.state.sequence,projectionWatermark:this.state.projectionWatermark,
    records:this.state.records.size,relations:this.state.relations.size,
    outbox:[...this.state.outbox.values()],policies:[...this.state.policies.values()],
    definitions:this.state.definitions.size,activations:this.state.activations.size}; }
  status() {
    const s=this.state;
    return {instanceId:this.instanceId,root:this.root,format:this.formatInfo?.format,ledgerGeneration:this.generation,sequence:s.sequence,
      lastCommittedAt:s.lastCommittedAt,records:s.records.size,relations:s.relations.size,sources:s.sources.size,
      policies:[...s.policies.values()],owner:{state:s.owner.state,ownerEpoch:s.owner.ownerEpoch,migrationId:s.owner.migrationId},
      settings:s.settings,strictPredicates:this.strictPredicates||s.settings.strictPredicates===true,
      definitions:s.definitions.size,activations:s.activations.size,projections:s.projections.size,checkpoints:s.checkpoints.size,
      projectionWatermark:s.projectionWatermark,index:this.index?.status(),indexError:this.indexError,vectorError:this.vectorError,
      deletions:[...s.deletions.values()].map(d=>({requestId:d.requestId,status:d.status,barrierSequence:d.barrierSequence,
        completed:d.completed?.length??0,remaining:d.remaining})),
      retention:[...s.retentionRequests.values()].map(r=>({requestId:r.requestId,status:r.status,refs:r.refs.length})),
      anchorPath:this.anchorPath,databaseDependency:false};
  }
  checked(execution,scope,operation,requireAdmin=false) { return checkedOperation(this.trust,execution,scope,operation,requireAdmin); }
  /** Owner fence: a frozen/exported/finalized owner (migration in progress or done) never writes. */
  assertWritable(operation) {
    const state=this.state.owner.state;
    if(state!=='active') throw issue('AUTHORITY_REJECTED',`owner-${state}`,
      `${operation}: this Memory owner is ${state}${this.state.owner.migrationId?` (migration ${this.state.owner.migrationId})`:''}; writes are fenced`);
  }
  /** Policy lookup by (subjectId, scopeId); falls back to an unattributable legacy P3 entry. */
  policyFor(subjectId,scopeId) {
    return this.state.policies.get(policyKey(subjectId,scopeId)) ?? this.state.policies.get(policyKey(null,scopeId));
  }
  activeScope(scopeId,execution) {
    const p=this.policyFor(execution.subjectId,scopeId);
    return !p || (!p.revoked && p.policyVersion===execution.authorizedScope.policyVersion);
  }
  canReadRecord(record,execution,requestedScope) {
    return record.subjectId===execution.subjectId && record.scope.subjectId===execution.subjectId &&
      this.trust.verify(execution)?.scopes.has(record.scope.memoryScopeId) &&
      record.scope.memoryScopeId===requestedScope.memoryScopeId &&
      this.activeScope(record.scope.memoryScopeId,execution) &&
      !this.state.deleted.has(refKey(record.ref)) && !this.state.deletedIds.has(record.ref.id);
  }
  validateScope(scope,execution,operation) {
    checkedOperation(this.trust,execution,scope,operation);
    const existing=this.policyFor(execution.subjectId,scope.memoryScopeId);
    if (existing && (existing.revoked || existing.policyVersion!==scope.policyVersion))
      throw issue('SCOPE_MISMATCH',operation,`scope policy revoked or stale: ${scope.memoryScopeId}`);
  }

  // An authority change updates its external fence before the Ledger commit. The
  // recovery path settles the pending transition against the verified Ledger state.
  async commitOwner(owner, execution) {
    const next = await prepareOwnerChange(this.ownerFencePath, this.state.owner, owner);
    if(this.faultAt) await this.faultAt('owner:after-fence-prepared');
    await this.persist({kind:'owner',actor:execution.caller,owner:next,outbox:[]});
    if(this.faultAt) await this.faultAt('owner:after-ledger-commit');
    await finishOwnerChange(this.ownerFencePath,this.state.owner);
    return this.state.owner;
  }

  // ---------------------------------------------------------------- ledger
  async recover() {
    const {generation,commitsDir}=await resolveGeneration(this.root);
    this.generation=generation; this.commitsDir=commitsDir;
    await fs.mkdir(commitsDir,{recursive:true});
    const s=newState();
    this.hasPackedCommits=false;
    const directories=await listCommitDirs(commitsDir);
    for(let start=0;start<directories.length;start+=8){
      const batch=directories.slice(start,start+8);
      const loaded=await Promise.allSettled(batch.map((directory,i)=>readVerifiedCommit(commitsDir,directory,start+i+1)));
      for(const item of loaded){if(item.status==='rejected')throw item.reason;const {manifest,files}=item.value;if(manifest.pack||manifest.sourceBindings)this.hasPackedCommits=true;applyCommitWithBatch(s,manifest,files);}
    }
    // A stale restored backup cannot bypass a deletion/revocation barrier held outside the backup domain.
    if(this.anchorPath) {
      const anchor=await readAnchor(this.anchorPath);
      if(checkAnchor(s,anchor)) await publishAnchor(this.anchorPath,s.policies);
    }
    this.state=s;
    // Staging is never public; uncommitted artifacts are quarantined for diagnostics.
    await quarantineStaging(this.root);
  }
  async verifyLedger() {
    const s=newState(); const commits=[];
    for(const directory of await listCommitDirs(this.commitsDir)) {
      const {manifest,manifestSha,files}=await readVerifiedCommit(this.commitsDir,directory,s.sequence+1);
      applyCommitWithBatch(s,manifest,files); commits.push({sequence:manifest.sequence,manifestSha,objects:files.size,format:manifest.fileFormat});
    }
    const anchor=this.anchorPath?await readAnchor(this.anchorPath):undefined;
    if(anchor) checkAnchor(s,anchor);
    checkOwnerFence(s.owner,await readOwnerFence(this.ownerFencePath),'filestore.verify');
    return {ok:true,generation:this.generation,commits:commits.length,sequence:s.sequence,
      digest:sha(Buffer.from(commits.map(c=>c.manifestSha).join('\n'))),anchorChecked:!!anchor};
  }
  // [V6 ARCH-NOTE] 物理事务提交后更新底层内存状态与派生索引；与 planApply 的语义准入是不同职责。
  async persist(change) {
    if(!this.lock)throw storageError('WRITER_CLOSED','filestore.commit','store is closed');
    const sequence=this.state.sequence+1;
    const written=await writeCommit({root:this.root,commitsDir:this.commitsDir,sequence,change,faultAt:this.faultAt});
    // Single Writer: committed state becomes visible only after durable publication.
    if(written.manifest.pack||written.manifest.sourceBindings)this.hasPackedCommits=true;
    applyCommitWithBatch(this.state,written.manifest,written.files);
    try {
      // The fence advances after the barrier is durable; a crash in between is repaired at the
      // next open (recover() republishes when the ledger is ahead of the fence).
      if(change.policyChanges?.length && this.anchorPath) await publishAnchor(this.anchorPath,this.state.policies);
    } catch(error) {
      throw Object.assign(new Error(`FILESTORE_POST_COMMIT_FAILED tx=${written.txId} sequence=${sequence}: ${error.message}`,{cause:error}),
        {txId:written.txId,sequence,phase:'filestore.post-commit',code:'FILESTORE_POST_COMMIT_FAILED'});
    }
    if(this.autoIndex && this.index) this.index.foldCommit(this.state,change);
    return sequence;
  }
  /** L0 deterministic index maintenance. Index failure never fails a durable commit; it is reported. */
  async catchUpIndex(strict) {
    if(!this.index) return undefined;
    const result=this.index.catchUp(this.state);
    await this.flushIndex(strict);
    return { ...result,status:this.index.status() };
  }
  async flushIndex(strict=false) {
    if (!this.index?.dirty.size) return;
    try {
      await this.index.save();
      this.indexError=undefined;
    } catch(error) {
      this.indexError={code:error.code??'INDEX_UPDATE_FAILED',message:error.message};
      if(strict) throw error;
    }
  }
  async rebuildIndex() {
    const before=this.index?.status();
    this.index=new LexicalIndex(this.root,this.generation,this.config.features['knowledge.indexRawRecords']===true);
    const after=await this.index.rebuild(this.state);
    return {before,after};
  }

  // ---------------------------------------------------------------- MemoryPort
  async ingest(input,execution) {
    const planned=await planIngest(this,input,execution);
    if(planned.change) await this.persist(planned.change);
    return planned.result;
  }
  ingestBatch(items,execution) {
    return this.runOpen(()=>this.enqueue(()=>this._ingestBatch(items,execution)));
  }
  async _ingestBatch(items,defaultExecution) {
    if(!Array.isArray(items)) throw issue('ADMISSION_REJECTED','ingest','ingestBatch requires an array of items');
    if(!items.length) return [];
    const results=[];
    const changes=[];
    const seenSources=new Map();
    const seenPhysical=new Map();
    const seenRefs=new Set();
    for(const raw of items) {
      const hasWrapper=raw&&typeof raw==='object'&&('input' in raw||'request' in raw)&&!('capture' in raw&&'source' in raw);
      const rawInput=hasWrapper?(raw.input??raw.request):raw;
      const itemExecution=hasWrapper?(raw.execution??defaultExecution):defaultExecution;
      const input=assertValid('IngestRequest',ingestRequest,rawInput,'ingest');
      const planned=await planIngest(this,input,itemExecution);
      if(!planned.change) { results.push(planned.result); continue; }
      const contentHash=input.capture.contentHash??input.source.contentHash;
      const sKey=sourceKey(input.source,input.subjectId,input.scope.memoryScopeId);
      const prevSame=seenSources.get(sKey);
      if(prevSame) {
        if(prevSame.contentHash!==contentHash)
          throw issue('VERSION_CONFLICT','ingest',`same source version has different contentHash in batch (stored ${prevSame.contentHash}, got ${contentHash})`);
        results.push(prevSame.result.status==='stored_reference_only'?prevSame.result:{...prevSame.result,status:'duplicate'});
        continue;
      }
      const pKey=physicalKey(input.source);
      const prevPhys=seenPhysical.get(pKey);
      if(prevPhys&&contentHash&&prevPhys.contentHash!==contentHash)
        throw issue('VERSION_CONFLICT','ingest',`source ${input.source.sourceId}@${input.source.sourceVersion} already admitted in batch with contentHash ${prevPhys.contentHash}; got ${contentHash}`);
      const rKey=refKey(planned.result.ref);
      if(seenRefs.has(rKey)) throw issue('VERSION_CONFLICT','ingest',`record already exists in batch ${planned.result.ref.id}`);
      seenSources.set(sKey,{contentHash,result:planned.result});
      if(contentHash&&!prevPhys) seenPhysical.set(pKey,{contentHash});
      seenRefs.add(rKey);
      changes.push(planned.change);
      results.push(planned.result);
    }
    if(!changes.length) return results;
    if(changes.length===1) {
      await this.persist(changes[0]);
      return results;
    }
    const policyMap=new Map();
    const readSetMap=new Map();
    for(const c of changes) {
      for(const p of c.policyChanges??[]) policyMap.set(policyKey(p.subjectId,p.scopeId),p);
      for(const r of c.readSet??[]) readSetMap.set(JSON.stringify(r),r);
    }
    const batchChange={
      kind:'ingest',
      actor:changes[0].actor,
      records:changes.flatMap(c=>c.records??[]),
      bodies:changes.flatMap(c=>c.bodies??[]),
      revisions:changes.flatMap(c=>c.revisions??[]),
      sourceBindings:changes.map(c=>c.sourceBinding).filter(Boolean),
      policyChanges:[...policyMap.values()],
      outbox:[],
      readSet:[...readSetMap.values()],
      compact:true,
    };
    await this.persist(batchChange);
    return results;
  }
  // [V6 ARCH-NOTE] 业务 change 在 writer 中经 planApply；验证钩子必须在计划阶段读取当时的 store.state。
  async apply(draft,execution) {
    const planned=planApply(this,draft,execution);
    if(planned.change) await this.persist(planned.change);
    return planned.receipt;
  }
  async commitAgentResult(draft, effect, execution) {
    const scope=execution.authorizedScope;
    this.checked(execution,scope,'agent.commit',true);
    this.validateScope(scope,execution,'agent.commit');
    this.assertWritable('agent.commit');
    const { agentResult, agentReview }=effect;
    if (agentResult && this.state.agentJobs.has(agentResult.jobId)) return this.state.agentJobs.get(agentResult.jobId);
    if (agentReview && this.state.agentReviews.get(agentReview.candidateId)?.action === agentReview.action)
      return this.state.agentReviews.get(agentReview.candidateId);
    const planned=draft && planApply(this,assertValid('ChangeDraft',changeDraft,draft,'agent.apply'),execution);
    await this.persist({ kind:'apply', actor:execution.caller, outbox:[], ...planned?.change, agentResult, agentReview });
    return { ...(agentResult??agentReview), receipt:planned?.receipt };
  }
  /** Retain private ReadBasis + view for later delivery re-verification (bounded LRU, optional disk). */
  rememberPrepared(result) {
    this.prepared.set(result.readBasis.preparationId,{basis:result.readBasis,view:result.view,coverageFive:result.coverageFive});
    while(this.prepared.size>256) this.prepared.delete(this.prepared.keys().next().value);
    this.lastRecall=result;
    if(this.persistPrepared) this.preparedWrite=fs.mkdir(path.join(this.root,'runtime','prepared'),{recursive:true})
      .then(()=>writeAtomic(path.join(this.root,'runtime','prepared',`${result.readBasis.preparationId}.json`),
        json({basis:result.readBasis,view:result.view,coverageFive:result.coverageFive}))).catch(()=>{});
  }
  async deliverPrepared(preparationId,execution) {
    if(!/^prep-[0-9a-f-]+$/.test(preparationId)) throw issue('ADMISSION_REJECTED','deliver','invalid preparationId');
    let entry=this.prepared.get(preparationId);
    if(!entry) entry=await readJSONIfExists(path.join(this.root,'runtime','prepared',`${preparationId}.json`));
    if(!entry) return {status:'unknown_preparation',preparationId};
    const privilege=this.checked(execution,execution.authorizedScope,'deliver');
    if(entry.basis.subjectId!==execution.subjectId || entry.basis.scopeIds.some(id=>!privilege.scopes.has(id)))
      throw issue('SCOPE_MISMATCH','deliver','prepared view belongs to another subject/scope');
    const verdict=await verifyReadBasis(this,entry.basis);
    if(!verdict.valid) return {status:'stale',verdict,view:staleView(entry.basis,verdict,execution.authorizedScope.memoryScopeId)};
    return {status:'valid',view:entry.view};
  }

  // ---------------------------------------------------------------- definitions & policy
  async registerDefinition(spec,execution) {
    this.checked(execution,execution.authorizedScope,'definition',true);
    assertValid('Definition',definitionSchema,spec,'definition');
    if(!validDefinitionShape(spec) || definitionHash(spec)!==spec.contentHash)
      throw issue('ADMISSION_REJECTED','definition','invalid spec kind, reference or contentHash');
    const ref={id:spec.id,version:spec.version,contentHash:spec.contentHash};
    const current=this.state.definitions.get(specKey(ref));
    if(current && current.ref.contentHash!==spec.contentHash)
      throw issue('VERSION_CONFLICT','definition',`immutable spec ${spec.id}@${spec.version} changed`);
    if(current)return current.ref;
    const snapshot={ref,definition:spec,registeredAt:new Date().toISOString(),
      originProviderId:execution.caller.instanceId,retired:false};
    await this.persist({kind:'definition',actor:execution.caller,definitions:[snapshot],outbox:[]});
    return ref;
  }
  async activateDefinition(change,execution) {
    this.checked(execution,execution.authorizedScope,'activation',true);
    if(change.subjectId!==execution.subjectId ||
      change.scopeId!==execution.authorizedScope.memoryScopeId)
      throw issue('SCOPE_MISMATCH','activation','activation target differs from trusted scope');
    const snapshot=this.state.definitions.get(specKey(change.definitionRef));
    if(!snapshot || snapshot.ref.contentHash!==change.definitionRef.contentHash)
      throw issue('ADMISSION_REJECTED','activation','definition snapshot is not registered');
    const activation={subjectId:change.subjectId,scopeId:change.scopeId,
      definitionRef:snapshot.ref,enabled:change.enabled===true,
      policyVersion:execution.authorizedScope.policyVersion};
    const current=this.state.activations.get(activationKey(change.subjectId,change.scopeId,
      snapshot.ref.id));
    if(current && JSON.stringify(current)===JSON.stringify(activation))return current;
    await this.persist({kind:'activation',actor:execution.caller,activations:[activation],outbox:[]});
    return activation;
  }
  /** Register + activate built-in specs (idempotent: a restart adds no commit). */
  async ensureDefinition(spec,execution,activate=true) {
    const ref=await this.registerDefinition(spec,execution);
    if(activate) await this.activateDefinition({subjectId:execution.subjectId,scopeId:execution.authorizedScope.memoryScopeId,definitionRef:ref,enabled:true},execution);
    return ref;
  }
  /** Register + activate all built-in specs in ONE commit; idempotent (a restart adds no commit). */
  async installBuiltins(execution,{activate=true}={}) {
    this.checked(execution,execution.authorizedScope,'definition',true);
    const before=this.state.sequence;
    const definitions=[]; const activations=[];
    for(const spec of builtinDefinitions()) {
      if(!validDefinitionShape(spec)||definitionHash(spec)!==spec.contentHash) throw issue('ADMISSION_REJECTED','definition',`builtin ${spec.id} invalid`);
      const ref=specRefOf(spec);
      const current=this.state.definitions.get(specKey(ref));
      if(current && current.ref.contentHash!==ref.contentHash) throw issue('VERSION_CONFLICT','definition',`immutable spec ${spec.id}@${spec.version} changed`);
      if(!current) definitions.push({ref,definition:spec,registeredAt:new Date().toISOString(),originProviderId:'che.memory.builtin',retired:false});
      if(activate) {
        const activation={subjectId:execution.subjectId,scopeId:execution.authorizedScope.memoryScopeId,definitionRef:ref,enabled:true,
          policyVersion:execution.authorizedScope.policyVersion};
        const cur=this.state.activations.get(activationKey(execution.subjectId,execution.authorizedScope.memoryScopeId,ref.id));
        if(!cur || JSON.stringify(cur)!==JSON.stringify(activation)) activations.push(activation);
      }
    }
    if(definitions.length||activations.length) await this.persist({kind:'definition',actor:execution.caller,definitions,activations,outbox:[]});
    return {definitions:builtinDefinitions().length,registered:definitions.length,activated:activations.length,newCommits:this.state.sequence-before};
  }
  async setStrictPredicates(enabled,execution) {
    this.checked(execution,execution.authorizedScope,'settings',true);
    if((this.state.settings.strictPredicates===true)===(enabled===true)) return {strictPredicates:enabled===true,changed:false};
    if(enabled) {
      const pending=legacyPredicateSpecs(this.state,execution.subjectId,execution.authorizedScope.memoryScopeId);
      if(pending.length) throw issue('ADMISSION_REJECTED','settings',`strict mode requires registered definitions for: ${pending.map(p=>p.spec.id).join(', ')}`);
    }
    await this.persist({kind:'settings',actor:execution.caller,settings:{strictPredicates:enabled===true},outbox:[]});
    return {strictPredicates:enabled===true,changed:true};
  }
  async openScope(change,execution) {
    this.checked(execution,execution.authorizedScope,'policy',true);
    const subjectId=execution.subjectId;
    if(!this.trust.verify(execution).scopes.has(change.scopeId)) throw issue('SCOPE_MISMATCH','policy',`scope ${change.scopeId} not granted to this principal`);
    const prev=this.policyFor(subjectId,change.scopeId);
    if(prev && !prev.legacy) return {policy:prev,changed:false};
    const next={subjectId,scopeId:change.scopeId,policyVersion:change.policyVersion??1,authorizationEpoch:0,deletionEpoch:0,revoked:false};
    await this.persist({kind:'policy',actor:execution.caller,policyChanges:[next],outbox:[]});
    return {policy:next,changed:true};
  }
  async updatePolicy(change,execution) {
    this.checked(execution,execution.authorizedScope,'policy',true);
    if(!this.anchorPath)throw storageError('POLICY_ANCHOR_REQUIRED','policy','configure an independently preserved anchorPath');
    const subjectId=change.subjectId??execution.subjectId;
    const prev=this.policyFor(subjectId,change.scopeId);
    if(!prev)throw issue('SCOPE_MISMATCH','policy',`unknown scope ${change.scopeId}`);
    if(change.policyVersion<=prev.policyVersion || change.deletionEpoch<prev.deletionEpoch)
      throw issue('VERSION_CONFLICT','policy','policyVersion must advance, deletionEpoch may not regress');
    const next={subjectId,scopeId:change.scopeId,policyVersion:change.policyVersion,
      authorizationEpoch:(prev.authorizationEpoch??0)+1,
      deletionEpoch:change.deletionEpoch,revoked:change.revoked===true};
    await this.persist({kind:'policy',actor:execution.caller,policyChanges:[next],
      deletedRefs:change.deletedRefs??[],outbox:[],readSet:[prev]});
    return {sequence:this.state.sequence,policy:next};
  }

  // ---------------------------------------------------------------- Dreaming / projections
  /** P3 compatibility: accept a projection for a ledger outbox item (projection@seq). */
  async checkpoint(work,execution) {
    this.checked(execution,execution.authorizedScope,'checkpoint',true);
    const prior=this.state.checkpoints.get(work.workKey);
    if(prior)return prior;
    const pending=this.state.outbox.get(work.workKey);
    if(!pending || pending.basedOnSequence!==work.basedOnSequence)
      throw issue('VERSION_CONFLICT','checkpoint',`missing or changed WorkKey ${work.workKey}`);
    for(const scoped of pending.scopeVersions??[]) {
      const current=this.policyFor(scoped.subjectId??execution.subjectId,scoped.scopeId);
      if(!current || current.revoked || current.policyVersion!==scoped.policyVersion)
        throw issue('STALE_CUT_POLICY','checkpoint',`Cut ${work.workKey} stale scope=${scoped.scopeId}`);
    }
    const cp={workKey:work.workKey,basedOnSequence:work.basedOnSequence,
      processorVersion:work.processorVersion,projectionHash:sha(json(work.projection))};
    await this.persist({kind:'checkpoint',actor:execution.caller,checkpoint:cp,
      projection:work.projection,outbox:[],readSet:[pending]});
    return cp;
  }
  maintain(request,execution) {
    this.checked(execution,execution.authorizedScope,'maintain',true);
    this.validateScope({...execution.authorizedScope, memoryScopeId:request.scopeId??execution.authorizedScope.memoryScopeId},execution,'maintain');
    return runMaintenance(this,request,execution);
  }
  /**
   * Owner CAS acceptance of a projection (T06): exact read versions, range membership, policy/authz/deletion
   * epochs, processor definition hash, expected checkpoint version. Idempotent per WorkKey.
   */
  async acceptProjection(input,execution) {
    this.checked(execution,execution.authorizedScope,'accept-projection',true);
    this.validateScope(execution.authorizedScope,execution,'accept-projection');
    if(input.subjectId!==execution.subjectId || input.scopeId!==execution.authorizedScope.memoryScopeId) throw issue('SCOPE_MISMATCH','maintenance.accept','projection scope mismatch');
    const s=this.state;
    const prior=s.checkpoints.get(input.workKey);
    if(prior) return {...prior,alreadyAccepted:true};
    this.assertWritable('accept-projection');
    const stale=(code,why,details)=>issue(code,'maintenance.accept',`${why} (WorkKey ${input.workKey.slice(0,16)})`,undefined,{details});
    for(const ref of input.actualReadVersions) {
      if(s.deletedIds.has(ref.id)) throw stale('STALE_CUT','input deleted behind a barrier',{ref});
      const head=headRef(s,'record',ref.id)??headRef(s,'relation',ref.id);
      if(!head || head.version!==ref.version) throw stale('STALE_CUT','input superseded by a newer version',{ref,head});
    }
    for(const m of input.actualMemberships) {
      if(String(s.membership.get(m.rangeId)??0)!==m.generation) throw stale('STALE_CUT','scope membership changed',{rangeId:m.rangeId,expected:m.generation});
    }
    const p=this.policyFor(input.subjectId,input.scopeId);
    if(!p || p.revoked || p.policyVersion!==input.policy.policyVersion || (p.authorizationEpoch??0)!==input.policy.authorizationEpoch || (p.deletionEpoch??0)!==input.policy.deletionEpoch)
      throw stale('STALE_CUT_POLICY','policy/authorization/deletion epoch changed',{scopeId:input.scopeId});
    for(const ref of input.definitionRefs) {
      const snap=s.definitions.get(specKey(ref));
      if(!snap || snap.ref.contentHash!==ref.contentHash) throw stale('STALE_CUT','processor definition changed or unregistered',{ref});
    }
    const tKey=input.targetKey??targetKey(input.subjectId,input.scopeId,`scope:${input.scopeId}`,input.definitionRefs[0]?.id);
    const currentVersion=s.targetCheckpoints.get(tKey)?.checkpointVersion??0;
    if(currentVersion!==input.expectedCheckpointVersion) throw stale('STALE_CUT','checkpoint version moved',{expected:input.expectedCheckpointVersion,current:currentVersion});
    const checkpoint={workKey:input.workKey,demandGroupKey:input.demandGroupKey,targetKey:tKey,level:input.level,checkpointVersion:currentVersion+1,
      basedOnSequence:input.inputCut.throughSequence,inputCut:input.inputCut,readVersions:input.actualReadVersions,memberships:input.actualMemberships,
      policy:input.policy,processor:input.definitionRefs[0],algorithmFingerprint:input.algorithmFingerprint,
      projectionIds:input.projections.map(x=>x.projectionId),projectionHashes:input.projections.map(x=>sha(json(x)))};
    const updates=input.projections.flatMap(p=>p.payload?.impressionUpdates??[]);
    const planned=updates.length ? planApply(this,assertValid('ChangeDraft',changeDraft,impressionDraft(this,execution,updates,`impressions:${input.workKey}`).draft,'impression.apply'),execution) : undefined;
    const sequence=await this.persist({...planned?.change,kind:'projection',actor:execution.caller,checkpoint,projections:input.projections,outbox:planned?.change?.outbox??[],readSet:[...input.actualReadVersions,...(planned?.change?.readSet??[])]});
    return {...checkpoint,sequence};
  }
  /**
   * Freshness of a derived projection (T06, acceptance A-04):
   *  - every exact read version must still be the head and not behind a deletion barrier;
   *  - L2 full-scope consolidation also depends on the scope MEMBERSHIP generation: a new/removed member
   *    makes it stale. L1 incremental batches depend only on their own exact inputs, so a later member
   *    does not invalidate an earlier batch;
   *  - policyVersion / authorizationEpoch / deletionEpoch / revoked must be unchanged.
   */
  projectionFreshness(entry) {
    const s=this.state;
    const cp=entry.checkpoint;
    const deps=cp?.readVersions ?? entry.projection.derivedFrom ?? [];
    for(const ref of deps) {
      if(s.deletedIds.has(ref.id)) return 'stale';
      const head=headRef(s,'record',ref.id)??headRef(s,'relation',ref.id);
      if(head && head.version!==ref.version) {
        const rec=s.records.get(refKey(head));
        if(rec?.payload?.class==='che.impression') continue;
        return 'stale';
      }
    }
    const level=cp?.level ?? entry.projection.level;
    if(level==='L2') for(const m of cp?.memberships ?? cp?.inputCut?.membershipVersions ?? [])
      if(String(s.membership.get(m.rangeId)??0)!==m.generation) return 'stale';
    const pol=cp?.policy;
    if(pol && entry.projection.scopeId) {
      const p=this.policyFor(entry.projection.subjectId,entry.projection.scopeId);
      if(!p || p.revoked || p.policyVersion!==pol.policyVersion || (p.authorizationEpoch??0)!==pol.authorizationEpoch ||
         (p.deletionEpoch??0)!==pol.deletionEpoch) return 'stale';
    }
    return 'fresh';
  }

  // ---------------------------------------------------------------- deletion & purge
  pendingPurges() {
    return [...[...this.state.deletions.values()].filter(d=>d.status==='purging').map(d=>({kind:'delete',d})),
      ...[...this.state.retentionRequests.values()].filter(r=>r.status==='purging').map(r=>({kind:'retention',d:r}))];
  }
  deletionStatus(requestId) {
    const d=this.state.deletions.get(requestId)??this.state.retentionRequests.get(requestId);
    if(!d) return undefined;
    return {requestId,status:d.status,barrierCommit:d.barrierSequence??d.sequence,deletionEpoch:d.deletionEpoch,completed:d.completed??[],remaining:d.remaining??[]};
  }
  // [V6 ARCH-NOTE] 语义维护钩子用于候选/实际状态协调；来源删除与认知推断的否决不可混为一谈。
  async deleteManaged(request,execution) {
    assertValid('ManagedDeleteRequest',managedDelete,request,'delete');
    this.assertWritable('delete');
    this.checked(execution,execution.authorizedScope,'delete',true);
    if(this.state.deletions.has(request.requestId)) return this.deletionStatus(request.requestId);
    const plan=planDeletion(this,request,execution);
    // 1) barrier: reads/opens/old cuts are blocked as soon as this commit is durable
    const change={kind:'delete',actor:execution.caller,deletions:[plan.deletion],policyChanges:plan.policyChanges,deletedRefs:plan.deletedRefs,outbox:[],readSet:request.expectedVersions};
    const verifySemantic=this.validateMaintenance?.({change,execution});
    await this.persist(change);
    verifySemantic?.();
    if(this.faultAt) await this.faultAt('delete:after-barrier');
    // 2) purge owned bytes + derived data; 3) completion commit enumerating completed/remaining work
    const result=await this.purge(plan.purgePlan,{external:plan.external});
    verifySemantic?.();return result;
  }
  async resumePurges(execution) {
    if(execution) this.checked(execution,execution.authorizedScope,'purge',true);
    const out=[];
    for(const {kind,d} of this.pendingPurges()) {
      const plan=kind==='delete'?purgePlanFromDeletion(this,d):{requestId:d.requestId,reason:'media_retention',
        purgeBodies:new Set(d.refs.map(refKey)),redactRecords:new Set(),redactRelations:new Set(),dropProjections:new Set(),stripSourceKeys:new Set()};
      out.push(await this.purge(plan,{external:d.externalRemaining??[],retention:kind==='retention'}));
    }
    return out;
  }
  async purge(plan,{external=[],retention=false}={}) {
    const completed=[];
    if(planHasWork(this,plan)) {
      const g=await (this.hasPackedCommits?compactGenerationWithPack(this,plan):compactGeneration(this,plan));
      await this.recover(); // re-read the purged generation: no purged byte remains in memory
      completed.push(`ledger_generation:${g.previous}->${g.generation}`,...g.removedObjects.map(p=>`owned_object:${p}`),...g.cleanedDirectories.map(p=>`removed:${p}`));
    } else completed.push('ledger_generation:already_purged');
    // derived data: index rebuilt from the purged ledger; prepared views, work rows, views export, orphaned staging
    const rebuilt=await this.rebuildIndex();
    if (this.vectors) this.vectors.partitions.clear();
    await fs.rm(path.join(this.root,'indexes','vectors'),{recursive:true,force:true});
    this.lastRecall=undefined;
    // Standalone R3 derived caches can contain excerpts and completed model responses.
    // Purge them together with the authoritative history barrier; retain numeric usage totals.
    for(const dir of ['prepared-summaries','model-journal/responses','checkpoints','long-text'])await fs.rm(path.join(this.dataRoot,'indexes',dir),{recursive:true,force:true});
    await this.preparedWrite;
    completed.push(`index:rebuilt:${rebuilt.after.generation}`);
    this.prepared.clear();
    for(const dir of ['prepared','orphaned-staging']) { await fs.rm(path.join(this.root,'runtime',dir),{recursive:true,force:true}); completed.push(`runtime/${dir}:cleared`); }
    await fs.rm(path.join(this.root,'views'),{recursive:true,force:true}); completed.push('views:cleared(derived)');
    for(const row of await this.workQueue.list()) await this.workQueue.remove(row.workKey); // rows may carry prepared text
    completed.push('runtime/work:rows_cleared');
    const remaining=[...external];
    if(!retention && plan.reason!=='original_history') {
      const registry=path.join(this.root,'runtime','backups.json');
      const list=(await readJSONIfExists(registry))??[];
      // Registered backups predate this barrier and still hold the purged bytes; restoring them is already
      // refused by the fence, and they are removed so no Memory-managed copy keeps the content.
      for(const b of list) { await fs.rm(b.path,{recursive:true,force:true}); completed.push(`backup_removed:${b.backupId}(predates barrier)`); }
      await fs.mkdir(path.dirname(registry),{recursive:true});
      await writeAtomic(registry,json([]));
    }
    const status=remaining.length?'partial':'completed';
    await this.persist({kind:'purge',actor:OWNER_ACTOR,purgeCompletions:[{requestId:plan.requestId,status,completed,remaining,generation:this.generation}],outbox:[]});
    return {requestId:plan.requestId,status,...(this.deletionStatus(plan.requestId)??{}),completed,remaining};
  }
  /** FIX-12: expire owned media originals after TTL (image 7d, audio/video 3d); records stay. */
  async applyRetention({now=Date.now(),holds=[]}={},execution) {
    this.checked(execution,execution.authorizedScope,'retention',true);
    this.validateScope(execution.authorizedScope,execution,'retention');
    this.assertWritable('retention');
    const decisions=[]; const expire=[];
    for(const b of this.state.sources.values()) {
      if(b.subjectId!==execution.subjectId || b.scopeId!==execution.authorizedScope.memoryScopeId || b.deletedBy || !b.result?.ref || this.state.deletedIds.has(b.result.ref.id)) continue;
      const decision=retentionDecision(b,typeof now==='string'?Date.parse(now):now,this.retentionPolicy,new Set(holds));
      decisions.push({ref:b.result.ref,mediaType:b.mediaType??b.source.mediaType,...decision});
      if(decision.action==='expire' && this.state.bodies.has(refKey(b.result.ref))) expire.push({ref:b.result.ref,reason:decision.reason});
    }
    if(!expire.length) return {decisions,expired:[],status:'nothing_to_expire'};
    const requestId=`retention-${this.state.sequence+1}`;
    const change={kind:'retention',actor:execution.caller,retentionPurges:expire.map(e=>({...e,requestId})),outbox:[]};
    const verifySemantic=this.validateMaintenance?.({change,execution});
    await this.persist(change);verifySemantic?.();
    const result=await this.purge({requestId,reason:'media_retention',purgeBodies:new Set(expire.map(e=>refKey(e.ref))),redactRecords:new Set(),
      redactRelations:new Set(),dropProjections:new Set(),stripSourceKeys:new Set()},{retention:true});
    verifySemantic?.();return {decisions,expired:expire,status:result.status,purge:result};
  }

  // ---------------------------------------------------------------- observations, time, owner
  async observe(observation,execution) {
    this.checked(execution,execution.authorizedScope,'observe');
    const entries=[];
    if(observation.memoryUse) entries.push({memoryUse:assertValid('MemoryUseObservation',memoryUseObservation,observation.memoryUse,'observe')});
    if(observation.trialAssessment) {
      const a=assertValid('TrialAssessment',trialAssessment,observation.trialAssessment,'observe');
      const key=`${a.assessmentId}@${a.revision}`;
      if(this.state.trials.has(key)) {
        const prev=this.state.trials.get(key); const {sequence,...rest}=prev;
        if(JSON.stringify(rest)!==JSON.stringify(a)) throw issue('VERSION_CONFLICT','observe',`assessment ${key} already recorded with different content`);
        return {duplicate:true,key};
      }
      if(a.basis==='receipt' && a.executionConfirmed && a.effectWorld==='actual' && !a.sourceRefs.length)
        throw issue('ADMISSION_REJECTED','observe','receipt-based executionConfirmed requires the receipt source');
      entries.push({trialAssessment:a});
    }
    if(entries.length!==1) throw issue('ADMISSION_REJECTED','observe','provide exactly one of memoryUse | trialAssessment');
    if(entries[0].memoryUse && this.state.observations.has(entries[0].memoryUse.observationId)) return {duplicate:true,key:entries[0].memoryUse.observationId};
    const sequence=await this.persist({kind:'observation',actor:execution.caller,observations:entries,outbox:[]});
    return {sequence};
  }
  resolveTime({ref,expression,occurredAt,timeZone},execution) {
    this.checked(execution,execution.authorizedScope,'resolve-time');
    if(ref) {
      const b=[...this.state.sources.values()].find(x=>x.result?.ref?.id===ref.id && x.subjectId===execution.subjectId);
      if(!b || !this.trust.verify(execution).scopes.has(b.scopeId)) throw issue('SCOPE_MISMATCH','resolve-time','source not readable');
      return {source:b.source,occurredAt:b.occurredAt,timeZone:b.sourceTimeZone,...resolveRelative(expression,{occurredAt:b.occurredAt,timeZone:b.sourceTimeZone})};
    }
    return resolveRelative(expression,{occurredAt,timeZone});
  }
  async activateImportedOwner(info,execution) {
    this.checked(execution,execution.authorizedScope,'owner.import',true);
    if(this.state.owner.importedFrom?.migrationId===info.migrationId && this.state.owner.state==='active') return this.state.owner;
    if(this.state.owner.state!=='frozen' || this.state.owner.migrationId!==info.migrationId || !this.state.owner.exportIntent)
      throw issue('AUTHORITY_REJECTED','owner.import',`import activation requires the matching frozen export snapshot (${info.migrationId})`);
    return this.commitOwner({state:'active',ownerEpoch:(this.state.owner.ownerEpoch??1)+1,
      migrationId:info.migrationId,exportIntent:false,importedFrom:info},execution);
  }
}
export const openFileMemory = options => FileMemory.open(options);
