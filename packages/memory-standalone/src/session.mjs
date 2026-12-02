import {operationSignal,withOperationSignal} from './runtime/operation-signal.mjs';
// [V6 ARCH-NOTE] 产品组合根：openSession 组装 Profile、FileStore、模型路由、认知读写、后台队列及公共 API。
// 它才是实际运行实例的入口；runtime/runtime.mjs 的 MemoryRuntime 只是提示词/预算执行辅助。
// 本文件跨越读写、资源、调度边界，修改时同时检查 CLI、SDK、Benchmark 和 Host 的实际接入。
// 现状：Champion 与 Lite 等仍有条件分流；SDK 默认差异及外部 chat 回调仍待统一；阶段4首批已增加显式原文补调度和读侧关闭等待。
import {ResourceControl,bindResourceControl,backgroundWork} from './runtime/resource-control.mjs';
import {backgroundBatch} from './runtime/background-feedback.mjs';
import {organizationUnits,organizationUnitObservation} from './cognition/cognitive-change.mjs';
import {branchChampionSnapshot,branchTurnDocuments} from './retrieval/champion/branch-retrieval.mjs';
import {cognitiveQuery} from './cognition/cognitive-query.mjs';
import {knowledgeQuery} from './cognition/knowledge-query.mjs';
import {semanticCatalogue,situationKeysOf,catalogueProjection} from './retrieval/champion/semantic-catalog.mjs';
import {championVectors} from './retrieval/champion/semantic-vectors.mjs';
import {ActivityWorkspace} from './cognition/activity-workspace.mjs';
import {readCut} from './cognition/source-evidence.mjs';
import {decodeSemanticCursor} from './cognition/semantic-page.mjs';
import {nativeTieredOptions,runNativeTiered,readNativeIntentions,nativeSemanticOptions,runNativeSemantic,planNativeCognition,observeNativeCognition,planTieredDaily,observeTieredDaily,readNativeSemantic,semanticSnapshot,semanticAuditSnapshot,semanticReform,productDiscover,recordSemanticTopic,recordSemanticIdentity,recordSemanticOrganization,runSemanticOrganization,championSnapshot,semanticTransactionGuard,semanticMaintenanceGuard} from './cognition/tiered-ledger.mjs';
import {tieredDay} from './cognition/tiered-dream.mjs';
import {renderVault} from './cognition/encyclopedia.mjs';
import {writeVault,exportMetaOf,exportDirName} from './cognition/vault-export.mjs';
import {verifyExport} from './cognition/export-verify.mjs';
import {actionableOccurrences,presentationObservations,occurrenceKey} from './cognition/presentation.mjs';
import {rankSnapshotSources} from './cognition/snapshot-sources.mjs';
import {RecallSessions} from './runtime/recall-session.mjs';
import {collectionView} from './cognition/collection-view.mjs';
import {CONTROL_CLASS,controlKey,controlEntry,sourceIdentity} from '../../memory-filestore/src/domain/cognition-control.mjs';
import {lifecycleView,intentEligibility} from './cognition/lifecycle.mjs';
import {objectVersions,objectView} from './cognition/object-identity.mjs';
import {claimCatalog,claimPage} from './cognition/claim-catalog.mjs';
import {rankObjectCatalog,catalogPage,validDay} from './cognition/object-recall.mjs';
import {previewRuleCandidates} from './cognition/structured-r4.mjs';
import {configuredReranker} from './runtime/reranker.mjs';
import {resolveRanking} from './runtime/config-r4.mjs';
import {explainFeatures} from './runtime/feature-registry.mjs';
import {refKey} from '../../memory-filestore/src/storage/ledger.mjs';
import {SummaryStore,validateSemanticLevels} from './cognition/summary-store.mjs';
import {ModelJournal} from './runtime/journal.mjs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { openFileMemory } from '../../memory-filestore/src/file-store.mjs';
import { safeName, issue } from '../../memory-filestore/src/storage/fsio.mjs';
import { authorityFor, loadProfile, authorityIdentity } from './profile.mjs';
import { directoryProvider } from './providers.mjs';
import { MemoryAgent } from './agent.mjs';
import { runDreaming,organizationValueHint } from './dreaming.mjs';
import { endpointFor, modelPost } from './model.mjs';
import { captureSource } from './capture.mjs';
import { FileCheckpointer } from './runtime/graph.mjs';
import { FileTaskQueue } from './runtime/queue.mjs';
import { MemoryRuntime } from './runtime/runtime.mjs';
import { modelRouter,externalModelProvider } from './runtime/router.mjs';
import { createModelDreaming, parseMemoryJson, DREAMING_INSTRUCTIONS } from './model-dreaming.mjs';
import { readFile } from 'node:fs/promises';
import fs from 'node:fs/promises';
import {AsyncLocalStorage} from 'node:async_hooks';
import { ImpressionStore } from './cognition/impressions.mjs';
import { MemoryRetriever } from './cognition/retriever.mjs';
import { reconstructMemory } from './cognition/reconstructor.mjs';

function configuredEmbeddings(profile,resources,getStore,auth,onUsage) {
  const config = profile.embeddings;
  if (config?.enabled !== true) return undefined;
  const url = endpointFor(config.endpoint, 'embeddings'),journal=new ModelJournal(profile.dataRootAbs);
  const configuredTimeout = Number.isFinite(config.timeoutMs) ? config.timeoutMs : 2000;
  return {
    fingerprint: safeName(JSON.stringify([url.href, config.model])),
    scopeIds: profile.grants.filter(grant => grant.embeddings === true).map(grant => grant.scopeId),
    queryTimeoutMs: Math.min(Math.max(configuredTimeout, 200), 15000),
    refreshTimeoutMs: Math.max(configuredTimeout, 15000),
    async embed(input, timeoutMs, scopes,{signal}={}) {
      signal=operationSignal(signal);
      const store=getStore(),stamp=()=>JSON.stringify(scopes.map(s=>store.policyFor(profile.subjectId,s))),original=stamp();let current;
      const authorize=async()=>{
        signal?.throwIfAborted();current=await loadProfile(profile.file);
        if(authorityIdentity(current)!==authorityIdentity(profile)||JSON.stringify(current.embeddings)!==JSON.stringify(config)||stamp()!==original||scopes.some(scope=>!current.grants.some(g=>g.scopeId===scope&&g.embeddings===true)))throw issue('AUTHORITY_REJECTED','model.embeddings','embedding profile or scope changed');
        for(const scopeId of scopes){const e=authorityFor(current,auth.trust).context(store,{scopeId});store.validateScope(e.authorizedScope,e,'runtime.embeddings');}
      };
      await authorize();return resources.run(async()=>{
        await authorize();const request={model:config.model,input};
        const result=await journal.invoke({identity:[profile.subjectId,profile.instanceId,scopes,original,profile.grantRef],request,model:config.model,config,limits:current.modelBudget??{},contractId:'che.memory.embedding/v1',reservationInput:Buffer.byteLength(JSON.stringify(request)),reservationOutput:0,signal,authorize,generate:async()=>{
          const start=performance.now();let data;try{data=await modelPost(url,request,{keyEnv:config.apiKeyEnv,timeoutMs,maxAttempts:1,signal});return data;}
          finally{try{onUsage?.({phase:'embedding',contractId:'che.memory.embedding/v1',requested_model:config.model,model:data?.model??config.model,prompt_tokens:data?.usage?.prompt_tokens??data?.usage?.total_tokens??null,completion_tokens:0,elapsed_ms:Math.round(performance.now()-start),ok:!!data});}catch{/* observers do not invalidate a response */}}
        },validate:r=>{if(!Array.isArray(r?.data)||r.data.length!==input.length||new Set(r.data.map(v=>v.index)).size!==input.length||r.data.some(v=>!Number.isSafeInteger(v.index)||v.index<0||v.index>=input.length||!Array.isArray(v.embedding)||!v.embedding.length||v.embedding.some(x=>!Number.isFinite(x))))throw issue('MODEL_OUTPUT_INVALID','model.embeddings','invalid embedding batch');}});
        return result.data.slice().sort((a,b)=>a.index-b.index).map(item=>item.embedding);
      },{signal});
    },
  };
}

// [V6 ARCH-NOTE] 组合根：先解析功能/授权，再创建唯一 FileMemory，条件注入语义校验，绑定资源与队列。关注启动失败清理和跨入口默认值。
export async function openSession(profile, { autoIndex, faultAt, persistPrepared = false, lockWaitMs, dreamingProcessor, dreamingEnabled = true, onModelUsage } = {}) {
  if(profile.background?.enabled===true&&(!Number.isSafeInteger(profile.background.intervalMs??5000)||(profile.background.intervalMs??5000)<100||!Number.isSafeInteger(profile.background.maxTasks??8)||(profile.background.maxTasks??8)<1||(profile.background.maxTasks??8)>64))throw issue('ADMISSION_REJECTED','runtime.background','invalid scheduler settings');
  const tieredOpts=nativeTieredOptions(profile);
  // Semantic Ledger (encyclopedia plan S7) and Tiered Dream are mutually exclusive native dreaming engines.
  const semanticOpts=nativeSemanticOptions(profile);
  // F1-B3: the resolved feature switches of this session (diagnostics: features.digest).
  const featureState=explainFeatures({profile});
  const providers = new Map((profile.sourceProviders ?? []).filter(p => p.type === 'directory')
    .map(p => [p.sourceSystem, directoryProvider({ sourceSystem: p.sourceSystem, root: profile.abs(p.root) })]));
  const processors = new Map();
  for (const p of profile.processors ?? []) {
    const mod = await import(pathToFileURL(profile.abs(p.module)).href);
    const proc = mod.default ?? mod.processor;
    processors.set(p.id ?? proc.spec.id, proc);
  }
  const runtime = new MemoryRuntime();
  const summaryStore=new SummaryStore(profile.dataRootAbs,{mode:profile.summaryCache??'lazy'});
  const externalDreaming=!!dreamingProcessor;
  const dreamAllowed=scopeId=>externalDreaming||profile.dreamingModel?.enabled!==true||profile.grants.some(g=>g.scopeId===scopeId&&g.dreamingModel===true);
  // R3 contracts are now loaded directly by the versioned registry.
  if (!dreamingProcessor && dreamingEnabled && profile.dreamingModel?.enabled === true) {
    const config=profile.dreamingModel;
    dreamingProcessor=createModelDreaming(async ({messages,scopeId,validate,max_tokens,modelTier,contractId,checkpointKey})=>{
      const generate=route('dreamingModel',[scopeId]);
      if(!generate)throw issue('AUTHORITY_REJECTED','dreaming.model','dreaming scope not granted');
      const response=await generate({messages,max_tokens,modelTier,contractId,checkpointKey,validateResponse:r=>validate(parseMemoryJson(r.choices?.[0]?.message?.content))});
      const value=validate(parseMemoryJson(response.choices?.[0]?.message?.content));
      Object.defineProperty(value,'usage',{value:response.usage,enumerable:false});return value;
    },{runtime,deepRounds:config.deepRounds??2,audit:config.audit===true,objectAudit:config.audit===true});
  }
  let impressions;
  let boundDreaming = dreamingProcessor;
  if (dreamingProcessor) {
    boundDreaming = dreamingProcessor.forSession ? dreamingProcessor.forSession({ runtime }) : dreamingProcessor;
    processors.set(boundDreaming.spec.id, boundDreaming);
  }
  const deepProcessor=boundDreaming?.deepVariant?.();
  if(deepProcessor)processors.set(deepProcessor.spec.id,deepProcessor);
  const dreamingOptions = { processorId: dreamingProcessor?.spec.id };
  const runDream = async (scopeId,options={}) => {
    await assertLiveProfile(scopeId);
    const e=auth.context(store,{scopeId});
    store.checked(e,e.authorizedScope,'maintain',true);store.validateScope(e.authorizedScope,e,'maintain');
    if(!dreamingEnabled||!dreamAllowed(scopeId))return {status:'disabled'};
    if(tieredOpts&&options.mode!=='deep')return runTiered(scopeId,options);
    if(semanticOpts&&options.mode!=='deep')return runSemantic(scopeId,options); // options.retryFailed: F1-A1
    if(options.mode==='deep'&&!deepProcessor)throw issue('ADMISSION_REJECTED','dreaming','deep mode requires a model-backed processor');
    return runtime.run('che.memory.dreaming/v3',()=>runDreaming(store,e,{...dreamingOptions,valueDriven:profile.dreamingPolicy?.valueDriven===true,...options,...(options.mode==='deep'?{processorId:deepProcessor.spec.id}:{})}));
  };
  const auth = authorityFor(profile);
  const resources=new ResourceControl();
  const store = await openFileMemory({ trust: auth.trust, instanceId: profile.instanceId, dataRoot: profile.dataRootAbs,
    anchorPath: profile.anchorPathAbs, recoverStaleLock: true, lockWaitMs: lockWaitMs ?? profile.lockWaitMs ?? 5000,
    autoIndex: autoIndex ?? profile.index?.auto !== false, strictPredicates: profile.strictPredicates === true,
    sourceProviders: providers, processors, persistPrepared, faultAt, embeddings: configuredEmbeddings(profile,resources,()=>store,auth,onModelUsage),
    features: featureState.features }); // F2: host configuration, re-attached by the store to every state it installs

  bindResourceControl(store,resources);
  if(semanticOpts)Object.defineProperties(store,{validateTransaction:{value:input=>semanticTransactionGuard(store,semanticOpts,input)},validateMaintenance:{value:input=>semanticMaintenanceGuard(store,semanticOpts,input)}});
  impressions = new ImpressionStore(profile.dataRootAbs, profile.subjectId, store, auth);
  const agent = new MemoryAgent(store, profile, auth, runtime,onModelUsage);
  boundDreaming?.bindContext?.({ store, impressionsStore: impressions });
  deepProcessor?.bindContext?.({store,impressionsStore:impressions});
  const runEncode=async(scopeId,opts)=>{await checkCognitiveAuthority(scopeId,true);return runtime.run('che.memory.extract/v4',()=>agent.run(scopeId,opts));};
  const checkpointer = new FileCheckpointer(path.join(store.root, 'runtime', 'checkpoints'));
  const eligibleTask=t=>auth.scopes.includes(t.payload.scopeId??profile.defaultScopeId)&&!store.policyFor(profile.subjectId,t.payload.scopeId??profile.defaultScopeId)?.revoked;
  const taskQueue = new FileTaskQueue(path.join(store.root, 'runtime', 'task-queue.json'));
  let pending = Promise.resolve();
  let closing;
  // Root operations hold the runtime until completion. Nested calls made by an
  // admitted operation may finish during close; detached tasks cannot reuse its lease.
  const operationContext=new AsyncLocalStorage(),activeOperations=new Set();
  const closedForCaller=()=>!!closing&&!operationContext.getStore()?.active;
  function admit(action){
    if(closedForCaller())return Promise.reject(issue('WRITER_CLOSED','session','memory session is closed'));
    const lease={active:true};let operation;
    operation=Promise.resolve().then(()=>operationContext.run(lease,action));
    activeOperations.add(operation);
    const finish=()=>{lease.active=false;activeOperations.delete(operation);};operation.then(finish,finish);return operation;
  }
  const schedulingFailure=(receipt,error)=>receipt?.ref&&['stored','duplicate'].includes(receipt.status)?{...receipt,scheduling:'retry_required',schedulingReason:String(error?.code??error?.message??error).slice(0,160)}:receipt;

  let timer, tick, backgroundError, activeDrain, feedback;
  const tieredRunning=new Map();
  const route=modelRouter(profile,store,auth,onModelUsage);

  const tieredAllowed=scopeId=>!!tieredOpts&&dreamingEnabled&&profile.dreamingModel?.enabled===true&&profile.grants.some(g=>g.scopeId===scopeId&&g.dreamingModel===true);
  const semanticAllowed=scopeId=>!!semanticOpts&&dreamingEnabled&&profile.dreamingModel?.enabled===true&&profile.grants.some(g=>g.scopeId===scopeId&&g.dreamingModel===true);
  const nativeAllowed=scopeId=>tieredAllowed(scopeId)||semanticAllowed(scopeId);
  // Recoverable review/organization work from the authoritative catalogue.
  const organizationAllowed=scopeId=>semanticAllowed(scopeId)&&featureState.features['knowledge.autonomousOrganization']===true;
  const organizationRead=(scopeId,now)=>readNativeSemantic(store,impressions.authorize(scopeId,true),{now,timeZone:semanticOpts.timeZone,selfNames:semanticOpts.selfNames??[]});
  async function reconcileCognition(scopeId){
    if(!organizationAllowed(scopeId))return {status:'disabled',discovered:0,queued:[]};
    await checkCognitiveAuthority(scopeId,true);
    const read=organizationRead(scopeId);if(read.status==='needs_reform')return {status:'needs_reform',discovered:0,queued:[]};
    const units=organizationUnits(read),jobs=await taskQueue.admitDerived('semantic-organization',scopeId,units);
    return {status:'completed',discovered:units.length,queued:jobs.map(j=>j.id)};
  }
  async function scheduleCognitiveReview(scopeId,receipt){
    if(receipt.status!=='recorded'||featureState.features['knowledge.autonomousOrganization']!==true)return receipt;
    if(store.vectors?.scopeIds.has(scopeId)){try{await taskQueue.enqueue('knowledge-maintenance',{scopeId},{coalesceKey:`knowledge-maintenance:${scopeId}`,priority:0});}catch(error){receipt={...receipt,indexScheduling:'retry_required'};}}
    try{const r=await reconcileCognition(scopeId);return {...receipt,reviewScheduling:r.status,reviewQueued:r.queued};}catch(error){return {...receipt,reviewScheduling:'retry_required',reviewSchedulingReason:String(error?.code??error?.message??error).slice(0,160)};}
  }
  async function runSemantic(scopeId,options={}){
    if(tieredRunning.has(scopeId))return {status:'retryable',reason:'semantic_worker_busy'};
    const job=backgroundWork(()=>runSemanticOnce(scopeId,options));tieredRunning.set(scopeId,job);
    try{let result=await job;if(organizationAllowed(scopeId)){try{const r=await reconcileCognition(scopeId);result={...result,organizationScheduling:r.status,organizationQueued:r.queued};}catch{result={...result,organizationScheduling:'retry_required'};}}if(featureState.features['knowledge.autonomousOrganization']===true&&store.vectors?.scopeIds.has(scopeId)){try{await taskQueue.enqueue('knowledge-maintenance',{scopeId},{coalesceKey:`knowledge-maintenance:${scopeId}`,priority:0});}catch{ return {...result,indexScheduling:'retry_required'}; }}return result;}finally{tieredRunning.delete(scopeId);}
  }
  // [V6 ARCH-NOTE] 模型调用在写入锁之外；提交前重新检查配置/权限。认知形成与组织失败需要独立结算。
  async function runSemanticOnce(scopeId,{now,retryFailed=false,throughSequence,deferOrganization=false}={}){
    if(!semanticAllowed(scopeId))return {status:'disabled'};
    operationSignal()?.throwIfAborted();
    const same=p=>JSON.stringify(p.semanticLedger)===JSON.stringify(profile.semanticLedger)&&JSON.stringify(p.tieredDream)===JSON.stringify(profile.tieredDream);
    const current=await assertLiveProfile(scopeId);if(!same(current))return {status:'configuration_changed'};
    const e=await checkCognitiveAuthority(scopeId,true),generate=route('dreamingModel',[scopeId]);if(!generate)return {status:'disabled'};
    // Model calls run outside the session workflow and the Ledger writer; one CAS apply commits the pass.
    return runNativeSemantic({store,execution:e,opts:semanticOpts,now,retryFailed,throughSequence,deferOrganization,features:featureState.features,discoverFactory:productDiscover /* F3-A3: used only when a discovery key is on */,authorize:async()=>{operationSignal()?.throwIfAborted();const p=await assertLiveProfile(scopeId);if(!same(p))throw issue('AUTHORITY_REJECTED','semantic.config','semantic ledger settings changed');await checkCognitiveAuthority(scopeId,true);},callModel:async req=>{
      const response=await generate({messages:req.messages,max_tokens:req.max_tokens,response_format:null,modelTier:'fast',contractId:'che.memory.semantic-ledger/v1'});const choice=response?.choices?.[0];if(typeof choice?.message?.content!=='string')throw new Error('invalid semantic model response');return {content:choice.message.content,finish_reason:choice.finish_reason??'stop'};
    }});
  }
  async function runOrganizationUnit(scopeId,unit,now){
    if(!organizationAllowed(scopeId))return {status:'disabled'};
    if(tieredRunning.has(scopeId))return {status:'retryable',reason:'semantic_worker_busy'};
    const job=backgroundWork(async()=>{
      const e=await checkCognitiveAuthority(scopeId,true),generate=route('dreamingModel',[scopeId]);
      if(!generate)return {status:'disabled'};
      const before=organizationUnitObservation(organizationRead(scopeId,now),unit);
      if(before.status!=='pending')return {status:'completed',settlement:before.status};
      const out=await runSemanticOrganization({store,execution:e,opts:semanticOpts,unit,now,authorize:async()=>{operationSignal()?.throwIfAborted();const p=await assertLiveProfile(scopeId);if(JSON.stringify(p.semanticLedger)!==JSON.stringify(profile.semanticLedger)||JSON.stringify(p.features)!==JSON.stringify(profile.features))throw issue('AUTHORITY_REJECTED','semantic.config','semantic settings changed');await checkCognitiveAuthority(scopeId,true);},callModel:async req=>{const response=await generate({messages:req.messages,max_tokens:req.max_tokens,response_format:null,modelTier:'fast',contractId:'che.memory.semantic-ledger/v1'});const choice=response?.choices?.[0];if(typeof choice?.message?.content!=='string')throw Error('invalid semantic model response');return {content:choice.message.content,finish_reason:choice.finish_reason??'stop'};}});
      const after=organizationUnitObservation(organizationRead(scopeId,now),unit);
      if(after.status==='pending'&&['completed','idle'].includes(out.status))return {...out,status:'partial',reason:'remaining_review_steps'};
      return out;
    });tieredRunning.set(scopeId,job);
    try{let out=await job;try{const r=await reconcileCognition(scopeId);out={...out,organizationScheduling:r.status,organizationQueued:r.queued};}catch{out={...out,organizationScheduling:'retry_required'};}if(store.vectors?.scopeIds.has(scopeId))try{await taskQueue.enqueue('knowledge-maintenance',{scopeId},{coalesceKey:`knowledge-maintenance:${scopeId}`,priority:0});}catch{out={...out,indexScheduling:'retry_required'};}return out;}finally{tieredRunning.delete(scopeId);}
  }
  async function runTiered(scopeId,options={}){
    if(tieredRunning.has(scopeId))return {status:'retryable',reason:'tiered_worker_busy'};
    const job=backgroundWork(()=>runTieredOnce(scopeId,options));tieredRunning.set(scopeId,job);
    try{return await job;}finally{tieredRunning.delete(scopeId);}
  }
  async function runTieredOnce(scopeId,{now,throughSequence}={}){
    if(!tieredAllowed(scopeId))return {status:'disabled'};
    const current=await assertLiveProfile(scopeId);if(JSON.stringify(current.tieredDream)!==JSON.stringify(profile.tieredDream))return {status:'configuration_changed'};
    const e=await checkCognitiveAuthority(scopeId,true),generate=route('dreamingModel',[scopeId]);if(!generate)return {status:'disabled'};
    return runNativeTiered({store,execution:e,opts:tieredOpts,now,throughSequence,authorize:async()=>{operationSignal()?.throwIfAborted();const p=await assertLiveProfile(scopeId);if(JSON.stringify(p.tieredDream)!==JSON.stringify(profile.tieredDream))throw issue('AUTHORITY_REJECTED','tiered.config','tiered settings changed');await checkCognitiveAuthority(scopeId,true);},callModel:async req=>{
      const audit=req.tag.includes('#td_audit');const response=await generate({messages:req.messages,max_tokens:req.max_tokens,response_format:audit?{type:'json_object'}:null,modelTier:audit?'audit':'fast',contractId:audit?'che.memory.tiered.audit/v1':'che.memory.tiered.dream/v1'});const choice=response?.choices?.[0];if(choice?.finish_reason==='length'||typeof choice?.message?.content!=='string')throw new Error('invalid/truncated tiered model response');return choice.message.content;
    }});
  }
  // [V6 ARCH-NOTE] 进程内 Session 串行边界，不覆盖所有后台工作，也不等同于 FileStore writer 或工作区跨进程 CAS。
  function workflow(action) {
    if (closedForCaller()) return Promise.reject(issue('WRITER_CLOSED', 'session', 'memory session is closed'));
    const operation = pending.then(action);
    pending = operation.then(() => {}, () => {});
    return operation;
  }

  // Runtime workspaces and derived vectors live under the instance directory. Restoring the
  // authority replaces that directory; derived state never survives an authority rollback.
  const activityWorkspace=(scopeId,e)=>new ActivityWorkspace(path.join(store.root,'runtime'),[profile.subjectId,profile.instanceId,scopeId,e.grantRef]);
  // Shared catalogue preparation: foreground and maintenance use the same authorized
  // projection. A queued generation owns compact content keys, never copied raw text.
  function catalogueWork(scopeId,e,now){
    if(!semanticOpts||!store.vectors?.scopeIds.has(scopeId)||featureState.features['knowledge.autonomousOrganization']!==true)return null;
    const read=readNativeSemantic(store,e,{now,timeZone:semanticOpts.timeZone,selfNames:semanticOpts.selfNames??[]});
    if(read.status==='needs_reform')return {blocked:true};
    const view=catalogueProjection(read.view),rows=semanticCatalogue(view,{situations:situationKeysOf(view),includeOrganization:true});
    if(view.noteBranches?.length){const snap=championSnapshot(store,e,{now,timeZone:semanticOpts.timeZone,selfNames:semanticOpts.selfNames??[]});for(const b of view.noteBranches){try{const branch=branchChampionSnapshot(snap,b.world,b.branch);rows.push(...semanticCatalogue(branch.read.view,{includeOrganization:true}),...branchTurnDocuments(branch));}catch(error){if(error.message!=='knowledge branch unavailable')throw error;}}}
    const uniqueRows=[...new Map(rows.map(r=>[r.id,r])).values()];
    const vectors=championVectors({store,subject:e.subjectId,scope:scopeId,authority:e.grantRef,check:async()=>{},maintenance:true});
    const units=vectors.plan(uniqueRows);return {rows:uniqueRows,units,id:safeName(JSON.stringify([vectors.namespace,units.map(u=>u.key)])),vectors};
  }
  async function reconcileMaintenance(scopeId){
    const e=await checkCognitiveAuthority(scopeId,true),now=new Date().toISOString(),work=catalogueWork(scopeId,e,now);
    if(!work||work.blocked)return {status:work?.blocked?'needs_reform':'disabled',queued:[]};
    const observed=await work.vectors.observe(work.units);if([...observed.values()].every(s=>s==='completed'))return {status:'completed',queued:[]};
    // Avoid duplicating an existing unfrozen/manual maintenance request. A different
    // frozen generation must not suppress the newly discovered obligation.
    const pending=await taskQueue.pending();if(pending.some(t=>t.kind==='knowledge-maintenance'&&(t.payload.scopeId??profile.defaultScopeId)===scopeId&&(!t.generation&&!t.payload.unit||t.generation?.catalogueId===work.id||t.payload.unit?.id===work.id)))return {status:'completed',queued:[]};
    const jobs=await taskQueue.admitDerived('knowledge-maintenance',scopeId,[{id:work.id,units:work.units}],{priority:0});return {status:'completed',queued:jobs.map(j=>j.id)};
  }
  // [V6 ARCH-NOTE] Derived index work is frozen by namespace + complete content set.
  // A changed projection supersedes a queued generation; it must not prune using
  // the old set or expand its denominator. Daily maintenance also collects workspaces.
  async function maintainKnowledge(scopeId,{limit=128,now=new Date().toISOString(),generation}={}){
    if(!Number.isSafeInteger(limit)||limit<1||limit>10000||!Number.isFinite(Date.parse(now)))throw issue('ADMISSION_REJECTED','knowledge.maintenance','invalid limit/time');
    const e=await checkCognitiveAuthority(scopeId,true),stamp=scopeStamp([scopeId]);
    const work=catalogueWork(scopeId,e,now),original=work?.id;let checkedSequence=store.state.sequence;
    if(generation?.unitKind==='catalogue_vector'&&generation.catalogueId!==original)return {status:'completed',settlement:'superseded',reason:'catalogue_generation_changed'};
    const guard=async()=>{operationSignal()?.throwIfAborted();await checkCognitiveAuthority(scopeId,true);if(scopeStamp([scopeId])!==stamp)throw Error('knowledge maintenance scope changed');if(store.state.sequence!==checkedSequence){const current=catalogueWork(scopeId,e,now);if(current?.id!==original)throw Error('knowledge maintenance snapshot changed');checkedSequence=store.state.sequence;}};
    const collected=await activityWorkspace(scopeId,e).collect(Date.parse(now));
    if(!work)return {status:'completed',activity:collected,semanticIndex:{status:'disabled'}};
    if(work.blocked)return {status:'needs_reform',activity:collected,semanticIndex:{status:'blocked'}};
    const vectors=championVectors({store,subject:e.subjectId,scope:scopeId,authority:e.grantRef,check:guard,maintenance:true,documentBudget:limit,signal:operationSignal()});
    const semanticIndex=await vectors.warm(work.rows);return {...semanticIndex,activity:collected,semanticIndex};
  }
  async function refreshRecentVectors(scopeId) {
    if (!store.vectors?.scopeIds.has(scopeId) || profile.principal.admin !== true) return;
    await checkCognitiveAuthority(scopeId,true);
    return store.admin.refreshVectors(16, auth.context(store, { scopeId })).catch(error =>
      ({ status: 'retryable', error: error.code ?? error.name }));
  }

  async function prepareSummary(scopeId,sourceRef){
    const current=await assertLiveProfile(scopeId);impressions.authorize(scopeId,true);
    if(current.semanticPrecompute!==true||current.reconstructionModel?.enabled!==true||!current.grants.some(g=>g.scopeId===scopeId&&g.reconstructionModel===true))return {status:'disabled'};
    if(!sourceRef?.id||!Number.isSafeInteger(sourceRef.version))return {status:'skipped',reason:'invalid_source_ref'};
    const record=store.state.records.get(refKey(sourceRef));const body=store.state.bodies.get(refKey(sourceRef));
    const execution=auth.context(store,{scopeId});
    if(!record||!body||record.payload.kind!=='source'||!store.canReadRecord(record,execution,execution.authorizedScope))return {status:'skipped',reason:'source_unavailable'};
    const text=body.toString('utf8');if(Buffer.byteLength(text)>12000||Buffer.byteLength(text)<120)return {status:'skipped',reason:'outside_summary_size'};
    if(await summaryStore.getSemantic(sourceRef,text))return {status:'completed',reused:true};
    const generate=route('reconstructionModel',[scopeId]);if(!generate)return {status:'disabled'};
    try{
      const value=await runtime.structured('che.memory.summary/v1',{passage:text},generate,{metadata:{phase:'summary',checkpointKey:JSON.stringify([scopeId,sourceRef,safeName(text)])},validate:v=>validateSemanticLevels(v,text)});
      const after=await assertLiveProfile(scopeId);impressions.authorize(scopeId,true);
      if(after.semanticPrecompute!==true||!store.canReadRecord(record,execution,execution.authorizedScope)||store.state.bodies.get(refKey(sourceRef))!==body)return {status:'retryable',error:'source_changed'};
      await summaryStore.saveSemantic(sourceRef,text,value);return {status:'completed'};
    }catch(error){return {status:'retryable',error:error.code??error.name};}
  }

  // Source admission is a derived, durable execution-directory operation. Every
  // deferred capture and recovery uses the same unit and same atomic queue update.
  function captureUnit(receipt,scopeId){
    const body=store.state.bodies.get(refKey(receipt.ref)),jobs=[],key=JSON.stringify([scopeId,receipt.ref]);
    const job=(kind,payload,options)=>jobs.push({kind,payload,options});
    if(profile.memoryAgent?.enabled&&profile.grants.some(g=>g.scopeId===scopeId&&g.memoryAgent))job('extract',{scopeId,sourceRef:receipt.ref,limit:8},{idempotencyKey:`extract:${key}`});
    if(dreamingEnabled&&(dreamingProcessor||nativeAllowed(scopeId))&&dreamAllowed(scopeId)){
      const hint=profile.dreamingPolicy?.valueDriven===true?organizationValueHint(body?.toString('utf8'),store.state.records.get(refKey(receipt.ref))?.payload?.speakerId,profile.subjectId):{priority:0};
      job('dreaming',{scopeId},{coalesceKey:`dreaming:${scopeId}`,priority:hint.priority});
    }
    if(profile.semanticPrecompute===true&&profile.reconstructionModel?.enabled===true&&profile.grants.some(g=>g.scopeId===scopeId&&g.reconstructionModel===true))job('summary',{scopeId,sourceRef:receipt.ref},{idempotencyKey:`summary:${key}`});
    if(store.vectors?.scopeIds.has(scopeId))job('vectors',{scopeId},{coalesceKey:`vectors:${scopeId}`});
    // Different enabled job sets may be admitted on a new configuration, but unchanged
    // sources never create another scope job merely because reconciliation ran again.
    return {key:safeName(JSON.stringify([profile.subjectId,scopeId,receipt.ref,jobs])),jobs};
  }
  async function afterCapture(receipt, scopeId, { defer = true } = {}) {
    if (!receipt.ref || (receipt.status !== 'stored' && receipt.status !== 'duplicate')) return receipt;
    if (profile.principal.admin !== true || profile.principal.readOnly === true) return receipt;
    if(defer)return (await afterCaptureBatch([receipt],[scopeId],{defer:true}))[0];
    const body=store.state.bodies.get(refKey(receipt.ref));if(body)try{await summaryStore.save(receipt.ref,body.toString('utf8'));}catch{receipt={...receipt,preparedSummary:'unavailable'};}
    const agentStatus = await runEncode(scopeId, { sourceRef: receipt.ref }).catch(error =>
      ({ status: 'retryable', error: error.code ?? error.name }));
    const dreaming = dreamingEnabled ? await runDream(scopeId).catch(error =>
      ({ status: 'retryable', error: { code: error.code ?? error.name, message: error.message } })) : { status: 'idle' };
    const prepared=profile.semanticPrecompute===true?await prepareSummary(scopeId,receipt.ref):undefined;
    const vectors = await refreshRecentVectors(scopeId);
    return { ...receipt,
      ...(prepared?{semanticSummary:prepared}:{}),
      ...(vectors?.status === 'retryable' ? { vectors } : {}),
      ...(agentStatus.status !== 'disabled' ? { agent: agentStatus } : {}),
      ...(dreaming.status !== 'idle' ? { dreaming } : {}) };
  }

  // [V6 ARCH-NOTE] 批量捕获按 scope 合并后续 Dreaming；每条原始引用仍须独立保存和可追踪。
  async function afterCaptureBatch(receipts, scopeIds, { defer = true, checkpoint } = {}) {
    if (profile.principal.admin !== true || profile.principal.readOnly === true) return receipts;
    const out = [];
    const units=[],unitIndices=[];
    const touchedScopes = new Set();
    for (let i = 0; i < receipts.length; i++) {
      let receipt = receipts[i];
      const scopeId = scopeIds[i];
      if (!receipt?.ref || (receipt.status !== 'stored' && receipt.status !== 'duplicate')) { out.push(receipt); continue; }
      touchedScopes.add(scopeId);
      const body = store.state.bodies.get(refKey(receipt.ref));
      if (body) try { await summaryStore.save(receipt.ref, body.toString('utf8')); } catch { receipt = { ...receipt, preparedSummary: 'unavailable' }; }
      if (defer) {
        const unit=captureUnit(receipt,scopeId);if(unit.jobs.length){unitIndices.push(out.length);units.push(unit);}out.push(receipt);
      } else {
        const agentStatus = await runEncode(scopeId, { sourceRef: receipt.ref }).catch(error =>
          ({ status: 'retryable', error: error.code ?? error.name }));
        const prepared = profile.semanticPrecompute === true ? await prepareSummary(scopeId, receipt.ref) : undefined;
        out.push({ ...receipt, ...(prepared ? { semanticSummary: prepared } : {}), ...(agentStatus.status !== 'disabled' ? { agent: agentStatus } : {}) });
      }
    }
    if (defer) {
      if(units.length||checkpoint){const admitted=await taskQueue.admitCaptures(units,checkpoint);for(let i=0;i<admitted.length;i++){const ids=admitted[i].map(j=>j.id).filter(Boolean);if(ids.length)out[unitIndices[i]]={...out[unitIndices[i]],queued:[...new Set(ids)]};}}
    } else {
      for (const scopeId of touchedScopes) {
        const dreaming = dreamingEnabled ? await runDream(scopeId).catch(error =>
          ({ status: 'retryable', error: { code: error.code ?? error.name, message: error.message } })) : { status: 'idle' };
        const vectors = await refreshRecentVectors(scopeId);
        for (let i = out.length - 1; i >= 0; i--) {
          if (scopeIds[i] === scopeId && out[i]?.ref) {
            out[i] = { ...out[i], ...(vectors?.status === 'retryable' ? { vectors } : {}), ...(dreaming.status !== 'idle' ? { dreaming } : {}) };
            break;
          }
        }
      }
    }
    return out;
  }

  // A live profile change requires a fresh session. In particular, a downgraded
  // principal or read grant must not keep an earlier privileged toolkit alive.
  const baseAuthorityIdentity=authorityIdentity(profile);
  let liveProfileCache=null;
  async function assertLiveProfile(scopeId){
    try{
      const st=await fs.stat(profile.file,{bigint:true});
      const sig=`${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}:${st.mode}:${st.uid}`;
      if(liveProfileCache&&liveProfileCache.sig===sig&&(BigInt(Date.now())*1_000_000n-st.mtimeNs)>10_000_000n){
        if(!liveProfileCache.scopes.has(scopeId))throw issue('AUTHORITY_REJECTED','cognition.authority','profile identity or authority changed; reopen session');
        return liveProfileCache.current;
      }
      const current=await loadProfile(profile.file);
      if(authorityIdentity(current)!==baseAuthorityIdentity||!current.grants.some(g=>g.scopeId===scopeId))throw issue('AUTHORITY_REJECTED','cognition.authority','profile identity or authority changed; reopen session');
      liveProfileCache={sig,current,scopes:new Set(current.grants.map(g=>g.scopeId))};
      return current;
    }catch(err){
      if(err?.code==='AUTHORITY_REJECTED')throw err;
      liveProfileCache=null;
      const current=await loadProfile(profile.file);
      if(authorityIdentity(current)!==baseAuthorityIdentity||!current.grants.some(g=>g.scopeId===scopeId))throw issue('AUTHORITY_REJECTED','cognition.authority','profile identity or authority changed; reopen session');
      return current;
    }
  }
  async function checkCognitiveAuthority(scopeId,write=false){await assertLiveProfile(scopeId);return impressions.authorize(scopeId,write);}
  // Use the same protected-profile lease for public ports and cognitive tools.
  // Reads recheck after asynchronous work; mutations check inside their serialized
  // workflow immediately before submission. The Ledger remains the final authority.
  const scopeStamp=scopes=>JSON.stringify([store.generation,...scopes.map(s=>[s,store.policyFor(profile.subjectId,s)??null])]);
  async function guardedRead(scopeId,action,extraScopes=[]){
    return admit(async()=>{
    const scopes=[...new Set([scopeId,...extraScopes])];
    for(const sc of scopes)await checkCognitiveAuthority(sc);
    const before=scopeStamp(scopes);
    const result=await action();
    for(const sc of scopes)await checkCognitiveAuthority(sc);
    if(scopeStamp(scopes)!==before)throw issue('AUTHORITY_REJECTED','cognition.authority','scope changed during read');
    return result;
    });
  }
  function guardedWrite(scopeId,action){return workflow(async()=>{await checkCognitiveAuthority(scopeId,true);return action();});}

  async function readCognitiveCatalog(options={}){
        const {scopeId=profile.defaultScopeId,query='',limit=16,offset=0,validAt,onlyPending=false,now,throughSequence,sourceCatalog,visibility}=options;
        const e=await checkCognitiveAuthority(scopeId);
        const before=scopeStamp([scopeId]);
        if(typeof query!=='string'||!Number.isSafeInteger(limit)||limit<1||limit>128||now!==undefined&&!Number.isFinite(Date.parse(now))||throughSequence!==undefined&&(!Number.isSafeInteger(throughSequence)||throughSequence<0||throughSequence>store.state.sequence))throw issue('ADMISSION_REJECTED','objects','invalid object query');
        if(!Number.isSafeInteger(offset)||offset<0||offset>0&&throughSequence===undefined||typeof onlyPending!=='boolean')throw issue('ADMISSION_REJECTED','objects','invalid pagination; continuation requires committed sequence');
        if(validAt!==undefined)validDay(validAt);
        if(Boolean(sourceCatalog)!==Boolean(visibility))throw issue('ADMISSION_REJECTED','objects','incomplete visibility context');
        if(visibility&&(!(sourceCatalog instanceof Map)||!(visibility.allowedScopes instanceof Set)||!Number.isSafeInteger(visibility.visibleUntil)||visibility.visibleUntil<0||!Number.isFinite(Date.parse(visibility.now))))throw issue('ADMISSION_REJECTED','objects','invalid visibility context');
        if(now!==undefined&&throughSequence===undefined)throw issue('ADMISSION_REJECTED','objects','as-of query requires a committed sequence');
        const cut=throughSequence??store.state.sequence;
        const allowed=new Map();
        for(const b of store.state.sources.values()){
          if(b.subjectId!==profile.subjectId||b.scopeId!==scopeId||b.deletedBy)continue;
          const r=store.state.records.get(refKey(b.result.ref));if(!r||!store.canReadRecord(r,e,e.authorizedScope)||(r.commitSequence??0)>cut||(b.recordedCommit??Infinity)>cut)continue;
          const t=Date.parse(b.occurredAt??b.receivedAt);
          if(now!==undefined&&(!Number.isFinite(t)||t>Date.parse(now)))continue;
          if(sourceCatalog&&visibility){const entry=sourceCatalog.get(JSON.stringify([b.source.sourceId,b.source.sourceVersion]));if(!entry||!visibility.allowedScopes.has(entry.scopeId)||entry.scopeId!==scopeId||!Number.isSafeInteger(entry.turn)||entry.turn<1||entry.turn>visibility.visibleUntil||!Number.isFinite(t)||t>Date.parse(visibility.now)||!Number.isFinite(Date.parse(entry.time))||Date.parse(entry.time)>Date.parse(visibility.now))continue;}
          allowed.set(JSON.stringify([b.source.sourceId,b.source.sourceVersion]),b);
        }
        const projections=[...store.state.projections].filter(([,v])=>v.projection.subjectId===profile.subjectId&&v.projection.scopeId===scopeId&&store.projectionFreshness(v)==='fresh');
        const rows=objectVersions(projections,{now,throughSequence:cut,visibleSource:r=>allowed.has(JSON.stringify([r.sourceId,r.sourceVersion]))});
        const verifyClaim=c=>{
          const binding=allowed.get(JSON.stringify([c.sourceRef?.sourceId,c.sourceRef?.sourceVersion]));
          if(!binding||c.spanUnit!=='utf16'||!Array.isArray(c.span)||c.span.length!==2||!c.span.every(Number.isSafeInteger)||c.span[0]<0||c.span[1]<=c.span[0])return false;
          const text=store.state.bodies.get(refKey(binding.result.ref))?.toString('utf8');
          const record=store.state.records.get(refKey(binding.result.ref));
          return typeof text==='string'&&typeof c.quote==='string'&&c.span[1]<=text.length&&text.slice(...c.span)===c.quote&&c.id==='cl-'+createHash('sha256').update(JSON.stringify([sourceIdentity(c.sourceRef),c.span[0],c.quote])).digest('hex').slice(0,32)&&c.speaker===(record?.payload?.speakerId??'unknown')&&(c.recordedAt??null)===(binding.occurredAt??null);
        };
        const events=[...store.state.records.values()].filter(r=>r.payload?.class===CONTROL_CLASS&&!['semantic_topic','semantic_identity','semantic_organization'].includes(r.payload.attributes?.kind)&&r.commitSequence<=cut&&r.subjectId===profile.subjectId&&r.scope.memoryScopeId===scopeId&&!store.state.deletedIds.has(r.ref.id)&&store.canReadRecord(r,e,e.authorizedScope)&&r.sourceRefs.every(ref=>allowed.has(sourceIdentity(ref)))).map(controlEntry).filter(a=>a&&(!now||Date.parse(a.at)<=Date.parse(now))&&(!visibility||Date.parse(a.at)<=Date.parse(visibility.now)));
        await checkCognitiveAuthority(scopeId);
        if(scopeStamp([scopeId])!==before)throw issue('AUTHORITY_REJECTED','cognition.authority','scope changed during catalog read');
        const objects=lifecycleView(objectView(rows.map(r=>({...r,claims:(r.claims??[]).filter(verifyClaim)}))),events);
        // Transfer a source presentation to an object only when its current claim
        // contains exactly one actionable occurrence. Never merge by text similarity.
        const observations=presentationObservations(events);
        const occurrencesFor=(version,at)=>{const occurrences=new Map();for(const c of version.claims??[]){const b=allowed.get(sourceIdentity(c.sourceRef));if(!b||!verifyClaim(c))continue;const text=store.state.bodies.get(refKey(b.result.ref))?.toString('utf8')??'';for(const d of actionableOccurrences(text,b.occurredAt,b.sourceTimeZone,at)){if(d.span[0]<c.span[0]||d.span[1]>c.span[1])continue;const k=occurrenceKey(c.sourceRef,d.span,d.day);occurrences.set(k,d);}}return occurrences;};
        for(const ev of events.filter(e=>e.kind==='intent_presented')){const v=objects.flatMap(o=>o.versions).find(v=>v.revision===ev.revision);if(!v)continue;const hits=occurrencesFor(v,ev.at);if(hits.size===1){const k=hits.keys().next().value,old=observations.get(k);if(!old||Date.parse(ev.at)>Date.parse(old.at))observations.set(k,ev);}}
        const observedAt=now??new Date().toISOString();
        for(const o of objects){if(!o.prospective||!observations.size)continue;const hits=occurrencesFor(o.current,observedAt);if(hits.size!==1)continue;const ev=observations.get(hits.keys().next().value);if(!ev||Date.parse(ev.at)>Date.parse(observedAt))continue;const changed=o.current.sourceRefs.some(ref=>{const b=allowed.get(sourceIdentity(ref));return !b||b.recordedCommit>ev.sequence||Date.parse(b.occurredAt??b.receivedAt)>Date.parse(ev.at);});if(!changed&&(!o.prospective.lastPresentedAt||Date.parse(ev.at)>Date.parse(o.prospective.lastPresentedAt)))o.prospective={...o.prospective,lastPresentedAt:ev.at};}
        return {objects,cut,verifyClaim,hasSource:ref=>allowed.has(sourceIdentity(ref)),sourceBindings:[...allowed.values()],presentationKeys:new Set(observations.keys())};
  }

  function captureEntries(scopeId,e,cut,after){
    return [...store.state.sources.values()].filter(b=>b.subjectId===profile.subjectId&&b.scopeId===scopeId&&!b.deletedBy&&b.recordedCommit<=cut&&b.result?.status==='stored'&&store.state.bodies.has(refKey(b.result.ref))&&store.canReadRecord(store.state.records.get(refKey(b.result.ref)),e,e.authorizedScope)).map(b=>({b,ref:refKey(b.result.ref),sequence:b.recordedCommit})).filter(x=>!after||x.sequence>after.sequence||x.sequence===after.sequence&&x.ref>after.ref).sort((a,b)=>a.sequence-b.sequence||(a.ref<b.ref?-1:a.ref>b.ref?1:0));
  }
  // Persist a fixed cut and exact (commit,ref) position in the same transaction
  // as the queued work. Missing execution state can be reconstructed from sources.
  async function reconcileObligations(scopeId,limit){
    const e=await checkCognitiveAuthority(scopeId,true);
    const checkpointKey=safeName(JSON.stringify([profile.instanceId,profile.subjectId,scopeId,e.grantRef,scopeStamp([scopeId]),featureState.digest,profile.memoryAgent,profile.dreamingModel,profile.semanticPrecompute,profile.reconstructionModel,profile.embeddings,dreamingEnabled,!!dreamingProcessor]));
    const prior=await taskQueue.reconciliationCheckpoint(checkpointKey),live=store.state.sequence;
    if(prior?.complete&&prior.cut===live)return {status:'completed',cut:live,scanned:0};
    if(prior&&prior.cut>live)throw Error('capture reconciliation cut is newer than authority');
    const cut=prior&&!prior.complete?prior.cut:live;
    const after=prior?.complete?{sequence:prior.cut,ref:'\uffff'}:prior;
    const entries=captureEntries(scopeId,e,cut,after),page=entries.slice(0,limit),last=page.at(-1),complete=page.length===entries.length;
    const next={cut,sequence:complete?cut:last.sequence,ref:complete?'':last.ref,complete};
    const receipts=await afterCaptureBatch(page.map(x=>({...x.b.result,status:'duplicate'})),page.map(()=>scopeId),{defer:true,checkpoint:{checkpointKey,expectedCheckpoint:prior,nextCheckpoint:next}});
    return {status:complete?'completed':'partial',cut,scanned:page.length,queued:[...new Set(receipts.flatMap(r=>r.queued??[]))]};
  }

  const session = {
    ingest(input, { scopeId = input?.scope?.memoryScopeId ?? profile.defaultScopeId, ingress, defer = true } = {}) {
      return workflow(async () => {
        await assertLiveProfile(scopeId);
        const receipt = await store.port.ingest(input, auth.context(store, { scopeId, ingress }));
        try{return await afterCapture(receipt,scopeId,{defer});}catch(error){return schedulingFailure(receipt,error);}
      });
    },
    capture(event, { defer = true } = {}) {
      const { request, ingress, scopeId } = captureSource(profile, auth, store, event);
      return session.ingest(request, { scopeId, ingress, defer });
    },
    ingestBatch(items, { scopeId: defaultScopeId, ingress: defaultIngress, defer = true } = {}) {
      return workflow(async () => {
        if (!Array.isArray(items)) throw issue('ADMISSION_REJECTED', 'ingest', 'ingestBatch requires an array of items');
        if (!items.length) return [];
        const prepared = [];
        const scopes = new Set();
        for (const item of items) {
          const hasWrapper = item && typeof item === 'object' && ('input' in item || 'request' in item) && !('capture' in item && 'source' in item);
          const input = hasWrapper ? (item.input ?? item.request) : item;
          const itemScopeId = (hasWrapper ? item.scopeId : undefined) ?? input?.scope?.memoryScopeId ?? defaultScopeId ?? profile.defaultScopeId;
          const itemIngress = (hasWrapper ? item.ingress : undefined) ?? defaultIngress;
          scopes.add(itemScopeId);
          prepared.push({ input, scopeId: itemScopeId, ingress: itemIngress });
        }
        for (const sc of scopes) await assertLiveProfile(sc);
        const receipts = await store.ingestBatch(prepared.map(p => ({
          input: p.input,
          execution: auth.context(store, { scopeId: p.scopeId, ingress: p.ingress }),
        })));
        try{return await afterCaptureBatch(receipts,prepared.map(p=>p.scopeId),{defer});}catch(error){return receipts.map(r=>schedulingFailure(r,error));}
      });
    },
    captureBatch(events, { defer = true } = {}) {
      if (!Array.isArray(events)) return Promise.reject(issue('ADMISSION_REJECTED', 'capture', 'captureBatch requires an array of events'));
      const prepared = events.map(event => {
        const { request, ingress, scopeId } = captureSource(profile, auth, store, event);
        return { input: request, ingress, scopeId };
      });
      return session.ingestBatch(prepared, { defer });
    },
    apply(draft, { scopeId = draft?.recordChanges?.[0]?.scope?.memoryScopeId ?? draft?.relationChanges?.[0]?.scope?.memoryScopeId ?? profile.defaultScopeId } = {}) {
      return workflow(async () => {
        await assertLiveProfile(scopeId);
        const receipt = await store.port.apply(draft, auth.context(store, { scopeId }));
        await refreshRecentVectors(scopeId);
        return receipt;
      });
    },
    recall(need, { scopeId = need.scope?.memoryScopeId ?? profile.defaultScopeId } = {}) {
      if (closedForCaller()) return Promise.reject(issue('WRITER_CLOSED', 'session', 'memory session is closed'));
      return guardedRead(scopeId,()=>store.port.recall({ ...need, scope: need.scope ?? auth.scopeObject(store, scopeId) }, auth.context(store, { scopeId })),need.additionalScopeIds??[]);
    },
    open(request, { scopeId = request.scope?.memoryScopeId ?? profile.defaultScopeId } = {}) {
      if (closedForCaller()) return Promise.reject(issue('WRITER_CLOSED', 'session', 'memory session is closed'));
      return guardedRead(scopeId,()=>store.port.open({ ...request, scope: request.scope ?? auth.scopeObject(store, scopeId) }, auth.context(store, { scopeId })));
    },
    async retrieve(options = {}) {
      if (closedForCaller()) throw issue('WRITER_CLOSED', 'session', 'memory session is closed');
      const scopeId = options.scopeId ?? options.branchId ?? profile.defaultScopeId;
      const creative=options.worldId!==undefined||options.noteBranch!==undefined;
      if(creative&&(featureState.features['retrieval.engine']!=='champion'||!semanticOpts||options.rawOnly||options.activityId||options.autoActivity||options.baseScope&&options.baseScope!==scopeId||options.semantic===true||options.reconstructionPath==='precomputed'))throw issue('ADMISSION_REJECTED','knowledge.branch','creative branch retrieval requires committed Champion knowledge and no scope-wide activity or reconstruction');
      if(options.branchId!==undefined&&options.branchId!==scopeId)throw issue('AUTHORITY_REJECTED','knowledge.branch','branch must match authorized scope');
      const scopes=[scopeId,options.baseScope??scopeId];
      if(options.branchId&&scopes.some(s=>s!==scopeId))throw issue('AUTHORITY_REJECTED','knowledge.branch','branch retrieval cannot mix base scopes');
      const current=await assertLiveProfile(scopeId);
      for(const s of new Set(scopes))await checkCognitiveAuthority(s);
      const before=scopeStamp(scopes);
      if((options.queryMode==='known'||options.throughSequence!==undefined)&&(options.activityId||options.autoActivity||options.flushPending))throw issue('ADMISSION_REJECTED','retrieval.snapshot','historical retrieval cannot mutate or use live activity');
      if (options.flushPending === true) await session.queue.drain({ maxTasks: 32 });
      const rawRag=featureState.features['retrieval.rawRag']===true;
      if(rawRag) options={...options,rawOnly:true,programmatic:true,reconstructionPath:'live',level:'L2',maxRounds:1,includeSynthesis:false,ranking:{mode:'legacy',rawRag:true}};
      const external=(kind,callback)=>externalModelProvider({profile,store,kind,scopes:[...new Set(scopes)],callback,onUsage:onModelUsage,signal:options.signal,authorize:async()=>{for(const sc of new Set(scopes))await checkCognitiveAuthority(sc);if(scopeStamp(scopes)!==before)throw issue('AUTHORITY_REJECTED','runtime.router','scope changed during retrieval');}});
      const chat=options.rawOnly||options.programmatic===true?undefined:(options.chat?external('retrieve',options.chat):route('retrievalModel',scopes));
      const useChampion=featureState.features['retrieval.engine']==='champion'&&!options.rawOnly&&!rawRag;
      // [V6 ARCH-NOTE] B09: choose the engine before resolving engine-specific defaults.
      // A configured Lite reconstruction provider is not a request to use it in Champion.
      // Explicit unsupported options still fail; never silently switch retrieval engines.
      if(!useChampion&&(options.queryMode!==undefined&&options.queryMode!=='reconstruct'||options.throughSequence!==undefined))throw issue('ADMISSION_REJECTED','retrieval.snapshot','historical known/cut retrieval requires Champion');
      const reconstructionPath=options.reconstructionPath??(useChampion?'live':profile.reconstructionPath??'live');
      if(useChampion&&options.semantic===true)throw issue('ADMISSION_REJECTED','champion.product','Champion does not support explicit model reconstruction');
      const configuredReconstruction=useChampion?undefined:route('reconstructionModel',scopes);
      const semantic=useChampion||creative||options.rawOnly||resolveRanking(current,options.ranking).deliveryMode==='hooks'?false:(options.semantic??(reconstructionPath==='live'&&!!configuredReconstruction));
      const reconstructionChat=semantic?(options.reconstructionChat?external('reconstruct',options.reconstructionChat):(profile.reconstructionModel?.enabled===true?configuredReconstruction:chat)):undefined;
      // Explicitly enabled Lite semantic reconstruction must have an authorized model path.
      if(semantic&&!reconstructionChat)throw issue('AUTHORITY_REJECTED','runtime.reconstruct','no authorized reconstruction model');
      let automaticActivity=null;
      const result=useChampion?await runtime.run('che.memory.retrieve/v3',async()=>{
        const {productChampion}=await import('./retrieval/champion/product.mjs');
        let activity=options.activityId?await session.readActivityWorkspace({id:options.activityId,scopeId,now:options.now}):null;
        if(options.autoActivity===true&&!options.activityId&&!options.now&&current.principal.admin===true&&current.principal.readOnly!==true){
          const e=impressions.authorize(scopeId),snap=championSnapshot(store,e,{now:new Date().toISOString(),timeZone:semanticOpts?.timeZone,selfNames:semanticOpts?.selfNames??[]});
          const workspace=activityWorkspace(scopeId,e);
          automaticActivity={workspace,offer:await workspace.autoRead(snap,options.question)};activity=automaticActivity.offer;
        }
        return productChampion({store,execution:impressions.authorize(scopeId),session,profile:current,features:featureState.features,semanticOpts,options:{...options,scopeId,semantic,reconstructionPath,activityEvidence:activity?.sourceRefs??[]},chat,rerank:options.rerank===false?undefined:configuredReranker(current,store,auth,scopes,onModelUsage),runtime,guard:async()=>{for(const s of new Set(scopes))await checkCognitiveAuthority(s);if(scopeStamp(scopes)!==before)throw issue('AUTHORITY_REJECTED','champion.authority','scope changed during retrieval');}});
      }):await runtime.run('che.memory.retrieve/v3',()=>retriever.retrieve({ autoFastPath: options.chat ? false : true, maxRounds: chat ? (resolveRanking(current,options.ranking).sceneActivation?4:2) : 1, ...options, reconstructionPath, ranking:resolveRanking(current,options.ranking), checkpointIdentity:safeName(JSON.stringify([current.subjectId,current.instanceId,current.principal,current.grantRef,scopes.map(s=>[s,current.grants.find(g=>g.scopeId===s),store.policyFor(current.subjectId,s)]),store.generation,current.retrievalModel,current.reconstructionModel,current.reranker,current.taskModels])), useSemanticPrecomputed:!options.rawOnly&&current.semanticPrecompute===true, rerank:(!rawRag&&options.rawOnly)||options.rerank===false?undefined:configuredReranker(current,store,auth,scopes,onModelUsage), scopeId, chat, semantic, reconstructionChat, checkpointer: options.checkpointer ?? checkpointer }));
      for(const s of new Set(scopes))await checkCognitiveAuthority(s);
      if(scopeStamp(scopes)!==before)throw issue('AUTHORITY_REJECTED','cognition.authority','scope changed during retrieval');
      if(automaticActivity){const {workspace,offer}=automaticActivity;
        result.activity=await guardedWrite(scopeId,async()=>{
          const e=await checkCognitiveAuthority(scopeId,true);if(scopeStamp(scopes)!==before)throw issue('AUTHORITY_REJECTED','activity.authority','scope changed');
          const now=new Date().toISOString(),snap=championSnapshot(store,e,{now,timeZone:semanticOpts?.timeZone,selfNames:semanticOpts?.selfNames??[]});
          const protectedKeys=new Set(offer.sourceRefs.map(r=>JSON.stringify([r.sourceId,r.sourceVersion])));
          const selected=[...(result.materials??[]).flatMap(m=>m.sources??[]),...(result.knowledge?.sections??[]).flatMap(s=>(s.lines??[]).flatMap(l=>l.sourceRefs??[]))].filter(r=>!protectedKeys.has(JSON.stringify([r.sourceId,r.sourceVersion])));
          if(!selected.length&&offer.id)selected.push(...offer.sourceRefs);
          return workspace.autoCommit(snap,offer,selected,Date.parse(now),options.question);
        });
      }
      return result;
    },
    // Read the derived identity history from the same committed projections as Dreaming.
    // No arbitrary caller-supplied source catalog can grant access to a source.
    recallObjects(options={}){
      return session.queryKnowledge({...options,catalog:'cognitive',objectKind:options.kind,kind:'objects',operation:'query',format:'legacy'});
    },
    // Trusted host-only batch view: one authorized catalog projection per request.
    // No caller-provided rows, no persistence of stale authorization snapshots.
    // Host-only read, guarded by the same scope authority as raw recall.
    recallTieredIntentions({scopeId=profile.defaultScopeId,now=new Date().toISOString()}={}){
      return guardedRead(scopeId,async()=>{if(!Number.isFinite(Date.parse(now)))throw issue('ADMISSION_REJECTED','tiered.intention','invalid time');const e=impressions.authorize(scopeId);return structuredClone(readNativeIntentions(store,e,now));});
    },
    // Host-only read of the committed Semantic Ledger (rebuilt from Ledger records, cached per sequence/policy).
    recallSemantic({scopeId=profile.defaultScopeId,now=new Date().toISOString(),throughSequence,queryMode='reconstruct'}={}){
      return guardedRead(scopeId,async()=>{if(!Number.isFinite(Date.parse(now)))throw issue('ADMISSION_REJECTED','semantic.read','invalid time');const e=impressions.authorize(scopeId);return structuredClone(semanticSnapshot(readNativeSemantic(store,e,{now,through:throughSequence,queryMode,timeZone:semanticOpts?.timeZone,selfNames:semanticOpts?.selfNames??[]})));});
    },
    // D01: bounded catalog of the actual committed semantic view, not the parallel cognitive-object catalog.
    recallSemanticPage(options={}){
      // Legacy host entry now delegates to the same bounded query contract.
      return session.queryKnowledge({...options,operation:'query'});
    },
    queryKnowledge(options={}){
      // Branches are independently authorized memory scopes; caller cannot supply a source allowlist.
      const scopeId=options.scopeId??options.branchId??profile.defaultScopeId,cursor=options.cursor;
      if(options.branchId!==undefined&&options.branchId!==scopeId)throw issue('AUTHORITY_REJECTED','knowledge.branch','branch must match authorized scope');
      if(options.catalog!==undefined&&!['semantic','cognitive'].includes(options.catalog))throw issue('ADMISSION_REJECTED','knowledge.catalog','unknown catalog');
      if(options.catalog==='cognitive'){
        if(options.worldId!==undefined||options.noteBranch!==undefined)throw issue('ADMISSION_REJECTED','knowledge.branch','cognitive catalog has no creative-world classification');
        return workflow(async()=>{
          const legacy=options.format==='legacy',decoded=decodeSemanticCursor(cursor),now=options.now??decoded?.now??new Date().toISOString();
          const queryMode=options.queryMode??decoded?.queryMode??'reconstruct';
          const cut=readCut(store.state,{now,through:options.throughSequence??decoded?.cut,queryMode})??store.state.sequence;
          if(legacy&&queryMode!=='reconstruct')throw issue('ADMISSION_REJECTED','knowledge.catalog','known mode requires bounded cognitive query');
          if(legacy&&cursor)throw issue('ADMISSION_REJECTED','knowledge.catalog','legacy pagination uses offset');
          const read=await readCognitiveCatalog({...options,scopeId,...(legacy?{}:{now,throughSequence:cut,offset:decoded?.offset??options.offset??0}),...(options.kind==='snapshot'&&legacy?{offset:0,limit:128}:{})});
          return structuredClone(cognitiveQuery(read,{...options,queryMode},{now,scopeStamp:[profile.subjectId,profile.instanceId,scopeId,scopeStamp([scopeId])],legacy}));
        });
      }
      return guardedRead(scopeId,async()=>{
        const decoded=decodeSemanticCursor(cursor),now=options.now??decoded?.now??new Date().toISOString(),e=impressions.authorize(scopeId);
        const through=options.throughSequence??decoded?.cut,queryMode=options.queryMode??decoded?.queryMode??'reconstruct';
        if(!Number.isFinite(Date.parse(now))||through!==undefined&&(!Number.isSafeInteger(through)||through<0||through>store.state.sequence))throw issue('ADMISSION_REJECTED','knowledge.snapshot','invalid time or commit cut');
        const read=readNativeSemantic(store,e,{now,through,queryMode,timeZone:semanticOpts?.timeZone,selfNames:semanticOpts?.selfNames??[]});
        return structuredClone({...knowledgeQuery(read,{...options,now,scopeStamp:[profile.subjectId,profile.instanceId,e.grantRef,scopeId,scopeStamp([scopeId])]}),branchId:scopeId});
      });
    },
    saveActivityWorkspace(input,{scopeId=profile.defaultScopeId}={}){
      return guardedWrite(scopeId,async()=>{
        const e=await checkCognitiveAuthority(scopeId,true),now=new Date().toISOString();
        const snap=championSnapshot(store,e,{now,timeZone:semanticOpts?.timeZone,selfNames:semanticOpts?.selfNames??[]});
        return activityWorkspace(scopeId,e).save(snap,input,Date.parse(now));
      });
    },
    readActivityWorkspace({id,scopeId=profile.defaultScopeId,now=new Date().toISOString()}={}){
      return guardedRead(scopeId,async()=>{
        if(!Number.isFinite(Date.parse(now)))throw Error('activity: invalid time');
        const e=impressions.authorize(scopeId),snap=championSnapshot(store,e,{now,timeZone:semanticOpts?.timeZone,selfNames:semanticOpts?.selfNames??[]});
        return activityWorkspace(scopeId,e).read(snap,id,Date.parse(now));
      });
    },
    recordSemanticOrganization(input,{scopeId=profile.defaultScopeId}={}){
      return guardedWrite(scopeId,async()=>{
        const current=await assertLiveProfile(scopeId);if(current.principal.admin!==true||current.principal.readOnly===true||!semanticOpts)throw issue('AUTHORITY_REJECTED','semantic.organization','owner and semantic ledger required');
        return scheduleCognitiveReview(scopeId,await recordSemanticOrganization({store,execution:impressions.authorize(scopeId,true),input,opts:semanticOpts,authorize:()=>checkCognitiveAuthority(scopeId,true)}));
      });
    },
    // D04: explicit host-owner topic control, not a Mind tool or model-generated fact.
    recordSemanticTopic(input,{scopeId=profile.defaultScopeId}={}){
      return guardedWrite(scopeId,async()=>{
        const current=await assertLiveProfile(scopeId);if(current.principal.admin!==true||current.principal.readOnly===true||!semanticOpts)throw issue('AUTHORITY_REJECTED','semantic.topic','owner and semantic ledger required');
        return scheduleCognitiveReview(scopeId,await recordSemanticTopic({store,execution:impressions.authorize(scopeId,true),input,opts:semanticOpts,authorize:()=>checkCognitiveAuthority(scopeId,true)}));
      });
    },
    confirmSemanticIdentityCandidate({id,eventId,cut,reason},{scopeId=profile.defaultScopeId}={}){
      return guardedWrite(scopeId,async()=>{
        const current=await assertLiveProfile(scopeId);if(current.principal.admin!==true||current.principal.readOnly===true||!semanticOpts)throw issue('AUTHORITY_REJECTED','semantic.identity','owner and semantic ledger required');
        if(cut!==store.state.sequence)throw Error('identity: catalog cut changed');
        const execution=impressions.authorize(scopeId,true),read=readNativeSemantic(store,execution,{timeZone:semanticOpts.timeZone,selfNames:semanticOpts.selfNames??[]});
        const candidate=read.view.identityCandidates?.find(c=>c.id===id);if(!candidate||candidate.reviewReason)throw Error('identity: candidate unavailable or needs review');
        if(read.identities.rows.some(r=>r.surface===candidate.surface&&!r.candidateOnly))throw Error('identity: existing decision requires explicit member migration');
        return scheduleCognitiveReview(scopeId,await recordSemanticIdentity({store,execution,input:{eventId,cut,reason,operation:{surface:candidate.surface,identities:candidate.identities}},opts:semanticOpts,authorize:()=>checkCognitiveAuthority(scopeId,true)}));
      });
    },
    recordSemanticIdentity(input,{scopeId=profile.defaultScopeId}={}){
      return guardedWrite(scopeId,async()=>{
        const current=await assertLiveProfile(scopeId);if(current.principal.admin!==true||current.principal.readOnly===true||!semanticOpts)throw issue('AUTHORITY_REJECTED','semantic.identity','owner and semantic ledger required');
        return scheduleCognitiveReview(scopeId,await recordSemanticIdentity({store,execution:impressions.authorize(scopeId,true),input,opts:semanticOpts,authorize:()=>checkCognitiveAuthority(scopeId,true)}));
      });
    },
    // D07: explicit owner-only evidence export to an external evaluator, never to Mind tools.
    recallSemanticAuditSnapshot({scopeId=profile.defaultScopeId,now=new Date().toISOString(),throughSequence,queryMode='reconstruct'}={}){
      return guardedRead(scopeId,async()=>{
        const current=await assertLiveProfile(scopeId);
        if(current.principal.admin!==true||current.principal.readOnly===true)throw issue('AUTHORITY_REJECTED','semantic.audit','owner required');
        if(!Number.isFinite(Date.parse(now)))throw issue('ADMISSION_REJECTED','semantic.audit','invalid time');
        return structuredClone(semanticAuditSnapshot(store,impressions.authorize(scopeId),{now,through:throughSequence,queryMode,timeZone:semanticOpts?.timeZone,selfNames:semanticOpts?.selfNames??[]}));
      });
    },
    // Obsidian export (encyclopedia plan S9): render the committed Semantic Ledger snapshot and move it into
    // <dataRoot>/exports/obsidian/<instance>/seq-<n>/ in one rename. Export only; never read back.
    // F4-B (D06): mode current|evolution|diagnostic; _data/manifest.json from exportMetaOf(read); the rendered files are
    async exportEncyclopedia({scopeId=profile.defaultScopeId,throughSequence,now=new Date().toISOString(),mode='current',queryMode='reconstruct'}={}){
      if(profile.principal.admin!==true||profile.principal.readOnly===true)throw issue('AUTHORITY_REJECTED','encyclopedia.export','owner required');
      if(!Number.isFinite(Date.parse(now))||throughSequence!==undefined&&(!Number.isSafeInteger(throughSequence)||throughSequence<0||throughSequence>store.state.sequence))throw issue('ADMISSION_REJECTED','encyclopedia.export','invalid time or sequence');
      if(!['current','evolution','diagnostic'].includes(mode))throw issue('ADMISSION_REJECTED','encyclopedia.export','invalid export mode');
      const rendered=await guardedRead(scopeId,async()=>{const e=impressions.authorize(scopeId);const read=readNativeSemantic(store,e,{now,through:throughSequence,queryMode,timeZone:semanticOpts?.timeZone,selfNames:semanticOpts?.selfNames??[]});if(read.status==='unavailable'||read.status==='needs_reform')return {status:read.status,reason:read.reason??null};const meta=exportMetaOf(read,{scopeId,featureDigest:featureState.digest,generatedAt:now});const files=renderVault(read.view,{...meta,sequence:read.throughSequence,mode});return {sequence:read.throughSequence,files,verify:verifyExport(files)};});
      if(!rendered||rendered.status)return {status:rendered?.status??'unavailable',...(rendered?.reason?{reason:rendered.reason}:{})};
      const verify={ok:rendered.verify.ok,failed:rendered.verify.failed};

      const manifest=JSON.parse(rendered.files.get('manifest.json')),vault=scopeId===profile.defaultScopeId?profile.instanceId:`${profile.instanceId}~${String(scopeId).replace(/[^\w.-]/gu,'_')}`;
      const out=await writeVault(path.join(profile.dataRootAbs,'exports','obsidian',vault),exportDirName(rendered.sequence,mode),rendered.files);
      return {status:'exported',mode,path:out.path,manifest:path.join(out.path,'_data','manifest.json'),ledgerSequence:rendered.sequence,stateHash:manifest.stateHash,pages:manifest.pages.length,objects:manifest.objects,verify,removed:out.removed,...(out.cleaned?{cleaned:out.cleaned}:{}),...(out.warnings?{warnings:out.warnings}:{})};
    },
    recallObjectSnapshot(options={}){
      return session.queryKnowledge({...options,catalog:'cognitive',kind:'snapshot',operation:'query',format:'legacy'});
    },
    recallCollection(options={}){
      return session.queryKnowledge({...options,catalog:'cognitive',objectKind:options.kind,kind:'collection',operation:'query',format:'legacy'});
    },
    // Explicit host action, intentionally NOT exposed to model-facing mindTools.
    // Uses the original apply transaction and immutable, scoped evidence refs.
    recordCognitionEvent(input,{scopeId=profile.defaultScopeId}={}){
      return workflow(async()=>{
        if(!input||typeof input!=='object'||typeof input.eventId!=='string'||typeof input.kind!=='string'||!Number.isSafeInteger(input.cut))throw issue('ADMISSION_REJECTED','cognition.control','committed catalog cut required');
        const {objects,cut,sourceBindings}=await readCognitiveCatalog({scopeId});
        const current=await loadProfile(profile.file);
        if(current.principal.admin!==true||current.principal.readOnly===true)throw issue('AUTHORITY_REJECTED','cognition.control','current owner required');
        const e=impressions.authorize(scopeId,true);
        const event={...input,at:input.at??new Date().toISOString()};
        const id=controlKey(profile.subjectId,scopeId,event.eventId);
        const existing=store.state.records.get(refKey({id,version:1}));
        if(existing){const prior=existing.payload.attributes;const supplied={...event,at:input.at??prior.at};if(JSON.stringify(Object.keys(prior).sort().map(k=>[k,prior[k]]))!==JSON.stringify(Object.keys(supplied).sort().map(k=>[k,supplied[k]])))throw issue('VERSION_CONFLICT','cognition.control','event ID already used');return {status:'duplicate',sequence:existing.commitSequence};}
        if(input.cut!==cut)throw issue('VERSION_CONFLICT','cognition.control','catalog cut changed');
        let sourceRefs;
        if(input.kind==='source_presented'){
          const b=sourceBindings.find(b=>sourceIdentity(b.source)===sourceIdentity(input));
          const raw=b&&store.state.bodies.get(refKey(b.result.ref))?.toString('utf8');
          if(!b||typeof raw!=='string'||!actionableOccurrences(raw,b.occurredAt,b.sourceTimeZone,event.at).some(d=>d.span[0]===input.start&&d.span[1]===input.end&&d.quote===input.quote&&d.day===input.day))throw issue('ADMISSION_REJECTED','cognition.presentation','no matching actionable occurrence');
          sourceRefs=[b.source];
        }else{
        const revs=input.kind==='identity_review'?[input.fromRevision,input.toRevision]:[input.revision];
        const versions=revs.map(revision=>objects.flatMap(o=>o.versions).find(v=>v.revision===revision));
        if(versions.some(v=>!v))throw issue('ADMISSION_REJECTED','cognition.control','revision not visible');
        if(input.kind.startsWith('intent_')&&!objects.some(o=>o.current.revision===input.revision&&o.prospective))throw issue('ADMISSION_REJECTED','cognition.control','intention not currently eligible for review');
        sourceRefs=[...new Map(versions.flatMap(v=>v.sourceRefs).map(r=>[sourceIdentity(r),r])).values()];
        }
        const record={ref:{id,version:1},subjectId:profile.subjectId,scope:e.authorizedScope,world:'internal',sourceRefs,payload:{kind:'referent',class:CONTROL_CLASS,stableEntityId:id,displayNames:[],attributes:event},valid:{},commitSequence:0};
        const receipt=await store.port.apply({draftId:id,actorId:e.caller.instanceId,authorityRef:e.grantRef,expectedVersions:[{id,version:0}],sourceEvidence:sourceRefs,recordChanges:[record],relationChanges:[],purpose:'cognition control event'},e);
        return {status:'recorded',sequence:receipt.sequence};
      });
    },
    async recallPresentationSnapshot({scopeId=profile.defaultScopeId,now,throughSequence,...options}={}){
      return guardedRead(scopeId,async()=>{
        if(!Number.isFinite(Date.parse(now)))throw issue('ADMISSION_REJECTED','cognition.presentation','valid observation time required');
        const cut=throughSequence??store.state.sequence;
        if(!Number.isSafeInteger(cut)||cut<0||cut>store.state.sequence)throw issue('ADMISSION_REJECTED','cognition.presentation','invalid cut');
        let hasReceipts=false;for(const r of store.state.records.values())if(r.payload?.class===CONTROL_CLASS&&['source_presented','intent_presented'].includes(r.payload.attributes?.kind)){hasReceipts=true;break;}if(!hasReceipts)return {cut,keys:[]};
        const view=await readCognitiveCatalog({...options,scopeId,now,throughSequence:cut});return {cut:view.cut,keys:[...view.presentationKeys]};
      });
    },
    recallClaims(options={}){
      return session.queryKnowledge({...options,catalog:'cognitive',kind:'claims',operation:'query',format:'legacy'});
    },
    previewRules(sourceRef,{scopeId=profile.defaultScopeId}={}){
      return workflow(async()=>{
        const current=await assertLiveProfile(scopeId);
        const e=authorityFor(current,auth.trust).context(store,{scopeId});store.checked(e,e.authorizedScope,'recall');store.validateScope(e.authorizedScope,e,'recall');
        if(!sourceRef?.id||!Number.isSafeInteger(sourceRef.version))throw issue('ADMISSION_REJECTED','rules.preview','invalid source ref');
        const r=store.state.records.get(refKey(sourceRef));const body=store.state.bodies.get(refKey(sourceRef));
        if(!r||!body||r.payload.kind!=='source'||!store.canReadRecord(r,e,e.authorizedScope))return {status:'unavailable',candidates:[]};
        const b=[...store.state.sources.values()].find(b=>b.subjectId===profile.subjectId&&b.scopeId===scopeId&&!b.deletedBy&&refKey(b.result.ref)===refKey(sourceRef));
        return b?{status:'preview',candidates:previewRuleCandidates(body.toString('utf8'),b)}:{status:'unavailable',candidates:[]};
      });
    },
    prepareSummary(scopeId,sourceRef){return workflow(()=>prepareSummary(scopeId,sourceRef));},
    flushPending() {
      return session.queue.drain({ maxTasks: 64 });
    },
    reconstruct(entries, options) {
      return runtime.reconstruct(entries, options);
    },
    impressions: {
      list: (scopeId = profile.defaultScopeId, filter) => guardedRead(scopeId,()=>impressions.list(scopeId, filter)),
      history: (id, scopeId = profile.defaultScopeId) => guardedRead(scopeId,()=>impressions.history(scopeId, id)),
      rebuild: (scopeId = profile.defaultScopeId) => guardedRead(scopeId,()=>impressions.rebuild(scopeId)),
      upsert: (entry, scopeId = profile.defaultScopeId) => guardedWrite(scopeId,() => impressions.upsert(scopeId, entry)),
      query: (queryText, scopeId = profile.defaultScopeId, limit = 5) => guardedRead(scopeId,()=>impressions.query(scopeId, queryText, limit)),
    },
    prompts: runtime.prompts,
    modelUsage:()=>guardedRead(profile.defaultScopeId,async()=>{await checkCognitiveAuthority(profile.defaultScopeId,true);return new ModelJournal(profile.dataRootAbs).usage();}),
    queue: {
      list: ()=>guardedRead(profile.defaultScopeId,()=>taskQueue.list(eligibleTask)),
      progress: ()=>guardedRead(profile.defaultScopeId,()=>taskQueue.progress(eligibleTask)),
      retry: id=>guardedWrite(profile.defaultScopeId,()=>{return taskQueue.retry(id,t=>{if(!eligibleTask(t))return false;impressions.authorize(t.payload.scopeId??profile.defaultScopeId,true);return true;});}),
      enqueue: (kind, payload = {}, opts) => guardedWrite(payload.scopeId??profile.defaultScopeId,() => {
        if(Object.hasOwn(payload,'unit')||!['extract','dreaming','vectors','summary','knowledge-maintenance'].includes(kind)) throw issue('ADMISSION_REJECTED','queue','unknown task');
        return taskQueue.enqueue(kind,{...payload,scopeId:payload.scopeId??profile.defaultScopeId},opts);
      }),
      // Explicit recovery derives missing capture scheduling from committed source bindings.
      // A stable sequence/ref cursor includes all sources from a single batch commit.
      // It is deliberately a replay of capture obligations, not a claim that every
      // previously completed scope-wide maintenance generation must run again.
      reconcileCaptures: ({scopeId=profile.defaultScopeId,limit=128,cursor}={})=>guardedWrite(scopeId,async()=>{
        if(!Number.isSafeInteger(limit)||limit<1||limit>1000)throw issue('ADMISSION_REJECTED','queue.reconcile','invalid reconciliation limit');
        const e=await checkCognitiveAuthority(scopeId,true),stamp=JSON.stringify([profile.instanceId,profile.subjectId,e.grantRef,scopeStamp([scopeId])]),cut=cursor?.cut??store.state.sequence;
        if(!Number.isSafeInteger(cut)||cut<0||cut>store.state.sequence||cursor&&(cursor.scopeId!==scopeId||cursor.stamp!==stamp||!Number.isSafeInteger(cursor.sequence)||cursor.sequence<0||cursor.sequence>cut||typeof cursor.ref!=='string'))throw issue('ADMISSION_REJECTED','queue.reconcile','invalid reconciliation cursor');
        const entries=captureEntries(scopeId,e,cut,cursor);
        const page=entries.slice(0,limit),last=page.at(-1);
        const receipts=await afterCaptureBatch(page.map(x=>({...x.b.result,status:'duplicate'})),page.map(()=>scopeId),{defer:true});
        return {status:entries.length>page.length?'partial':'completed',cut,scanned:page.length,queued:[...new Set(receipts.flatMap(r=>r.queued??[]))],nextCursor:entries.length>page.length?{scopeId,stamp,cut,sequence:last.sequence,ref:last.ref}:null};
      }),
      reconcileObligations:({scopeId=profile.defaultScopeId,limit=128}={})=>guardedWrite(scopeId,()=>{
        if(!Number.isSafeInteger(limit)||limit<1||limit>1000)throw issue('ADMISSION_REJECTED','queue.reconcile','invalid reconciliation limit');
        return reconcileObligations(scopeId,limit);
      }),
      reconcileCognition:({scopeId=profile.defaultScopeId}={})=>guardedWrite(scopeId,()=>reconcileCognition(scopeId)),
      reconcileMaintenance:({scopeId=profile.defaultScopeId}={})=>guardedWrite(scopeId,()=>reconcileMaintenance(scopeId)),
      generationProgress:()=>guardedRead(profile.defaultScopeId,()=>taskQueue.generationProgress(eligibleTask)),
      pending: () => guardedRead(profile.defaultScopeId,async()=> (await taskQueue.pending()).filter(eligibleTask)),
      drain: (options) => {
        if(closedForCaller())return Promise.reject(issue('WRITER_CLOSED','session','memory session is closed'));
        const drain=async(independent)=>{
          await checkCognitiveAuthority(profile.defaultScopeId,true);
          const inWorkflow=fn=>independent?workflow(()=>backgroundWork(fn)):backgroundWork(fn);
          return taskQueue.drain({
            extract:({scopeId=profile.defaultScopeId,limit=1,sourceRef},task)=>inWorkflow(()=>runEncode(scopeId,{limit,sourceRef,throughSequence:task.generation?.inputCut,unitIds:task.generation?.units?.map(u=>u.id)})),
            dreaming:({scopeId=profile.defaultScopeId,mode,force},task)=>{const opts={mode,force,retryFailed:!!task?.retryCount&&task.attempts===1,...(nativeAllowed(scopeId)&&mode!=='deep'&&task.generation?{now:task.generation.now,throughSequence:task.generation.inputCut,deferOrganization:true}:{})};return independent&&nativeAllowed(scopeId)&&mode!=='deep'?runDream(scopeId,opts):inWorkflow(()=>runDream(scopeId,opts));},
            'semantic-organization':({scopeId=profile.defaultScopeId,unit},task)=>independent?runOrganizationUnit(scopeId,unit,task.generation?.now):inWorkflow(()=>runOrganizationUnit(scopeId,unit,task.generation?.now)),
            summary:({scopeId=profile.defaultScopeId,sourceRef})=>inWorkflow(()=>prepareSummary(scopeId,sourceRef)),
            'knowledge-maintenance':({scopeId=profile.defaultScopeId,limit=128},task)=>independent?backgroundWork(()=>maintainKnowledge(scopeId,{limit,now:task.generation?.now,generation:task.generation})):inWorkflow(()=>maintainKnowledge(scopeId,{limit,now:task.generation?.now,generation:task.generation})),
            vectors:({scopeId=profile.defaultScopeId,limit=16},task)=>inWorkflow(async()=>{await checkCognitiveAuthority(scopeId,true);const units=task.generation?.unitKind==='record_vector'?task.generation.units:null;const r=await store.admin.refreshVectors(limit,auth.context(store,{scopeId}),units?{keys:units.map(u=>u.key),generation:units[0]?.generation,model:units[0]?.model}:undefined);return {...r,...(Number.isSafeInteger(r?.total)&&Number.isSafeInteger(r?.eligible)?{taskProgress:`${r.total}:${r.eligible}`}:{})};}),
          },{...options,eligible:eligibleTask,planGeneration:task=>{
            const inputCut=store.state.sequence,scopeId=task.payload.scopeId??profile.defaultScopeId,now=new Date().toISOString();
            if(task.kind==='semantic-organization')return {inputCut,now,unitKind:'organization_revision',units:[task.payload.unit]};
            if(task.kind==='knowledge-maintenance'){const work=task.payload.unit?{id:task.payload.unit.id,units:task.payload.unit.units}:catalogueWork(scopeId,impressions.authorize(scopeId,true),now);if(work&&!work.blocked)return {inputCut,now,unitKind:'catalogue_vector',catalogueId:work.id,units:work.units};}
            if(task.kind==='vectors'&&store.vectors?.scopeIds.has(scopeId))return {inputCut,now,unitKind:'record_vector',units:store.vectors.planRefresh(store,profile.subjectId,scopeId)};
            if(task.kind==='extract')return {inputCut,now,unitKind:'extraction_chunk',units:agent.plan(scopeId,{sourceRef:task.payload.sourceRef,throughSequence:inputCut})};
            if(task.kind==='dreaming'&&semanticAllowed(scopeId)&&task.payload.mode!=='deep')return {inputCut,now,unitKind:'semantic_window_wave',units:planNativeCognition({store,execution:impressions.authorize(scopeId,true),opts:semanticOpts,features:featureState.features,now,throughSequence:inputCut,retryFailed:!!task.retryCount})};
            if(task.kind==='dreaming'&&tieredAllowed(scopeId)&&task.payload.mode!=='deep')return {inputCut,now,unitKind:'tiered_daily',units:planTieredDaily({store,execution:impressions.authorize(scopeId,true),opts:tieredOpts,now,throughSequence:inputCut})};
            if(task.kind==='summary'&&task.payload.sourceRef){const ref=task.payload.sourceRef,body=store.state.bodies.get(refKey(ref));return {inputCut,now,unitKind:'semantic_summary',units:body&&body.length>=120&&body.length<=12000?[{id:safeName(JSON.stringify(['summary',scopeId,ref])),sourceRef:ref}]:[]};}
            return {inputCut,now,unitKind:null,units:null};
          },observeGeneration:async (task,output)=>{
            const scopeId=task.payload.scopeId??profile.defaultScopeId,units=task.generation?.units??[],results=new Map();
            if(task.generation?.unitKind==='organization_revision'){const read=organizationRead(scopeId,task.generation.now);for(const u of units)results.set(u.id,organizationUnitObservation(read,u));}
            else if(task.generation?.unitKind==='catalogue_vector'){const work=catalogueWork(scopeId,impressions.authorize(scopeId,true),task.generation.now);if(work?.id!==task.generation.catalogueId)return new Map(units.map(u=>[u.id,'superseded']));return work.vectors.observe(units);}
            else if(task.generation?.unitKind==='record_vector')return store.vectors.observeRefresh(store,profile.subjectId,scopeId,units);
            else if(task.generation?.unitKind==='semantic_window_wave')return output?.settlement==='superseded'?new Map(units.map(u=>[u.id,'superseded'])):observeNativeCognition(store,impressions.authorize(scopeId,true),units);
            else if(task.generation?.unitKind==='tiered_daily')return output?.settlement==='superseded'?new Map(units.map(u=>[u.id,'superseded'])):observeTieredDaily(store,impressions.authorize(scopeId,true),units);
            else if(task.generation?.unitKind==='extraction_chunk'){for(const u of units)results.set(u.id,store.state.agentJobs.has(u.id)?'completed':!store.state.bodies.has(refKey(u.sourceRef))?'superseded':'pending');}
            else if(task.generation?.unitKind==='semantic_summary'){for(const u of units){const body=store.state.bodies.get(refKey(u.sourceRef));results.set(u.id,!body?'superseded':await summaryStore.getSemantic(u.sourceRef,body.toString('utf8'))?'completed':'pending');}}
            return results;
          }});
        };
        if(!tieredOpts&&!semanticOpts)return workflow(()=>drain(false));
        // Native Tiered model work must not hold the conversation workflow lock.
        // Ledger apply remains serialized and guarded by CAS. Legacy workers keep
        // their original serialized behavior. Only one queue worker per session.
        if(activeDrain)return activeDrain;
        const promise=drain(true);activeDrain=promise;
        promise.then(()=>{if(activeDrain===promise)activeDrain=undefined;},()=>{if(activeDrain===promise)activeDrain=undefined;});
        return promise;
      },
    },
    mindTools(scopeId = profile.defaultScopeId, {extended=false,cooperative=false}={}) {
      const issued=new Map();const key=r=>JSON.stringify([r?.sourceId,r?.sourceVersion]);
      const requestsFor=()=>{const policy=store.policyFor(profile.subjectId,scopeId);return new RecallSessions(profile.dataRootAbs,[authorityIdentity(profile),scopeId,policy?.policyVersion??1,policy?.authorizationEpoch??0,policy?.deletionEpoch??0,store.generation]);};
      const issueSources=refs=>{for(const ref of refs)issued.set(key(ref),ref);while(issued.size>128)issued.delete(issued.keys().next().value);};
      return {
        definitions: [
          {
            type: 'function',
            function: {
              name: 'memory_update_self_block',
              description: 'Update a self-editable persistent memory block or peer impression.',
              parameters: {
                type: 'object',
                properties: {
                  id: { type: 'string' },
                  kind: { type: 'string', enum: ['self_block', 'peer_card', 'mental_model'] },
                  topic: { type: 'string' },
                  summary: { type: 'string' },
                  links: { type: 'array', items: { type: 'string' } },
                },
                required: ['topic', 'summary'],
              },
            },
          },
          ...(extended&&cooperative?[{type:'function',function:{name:'memory_begin_recall',description:'Start a bounded cognition request at a fixed knowledge cut. Return source-backed objects, raw history matches and a continuation ID.',parameters:{type:'object',properties:{query:{type:'string'}},required:['query']}}},{type:'function',function:{name:'memory_continue_recall',description:'Resolve a specific remaining evidence need at the same cut. At most three distinct follow-up searches per request.',parameters:{type:'object',properties:{requestId:{type:'string'},query:{type:'string'}},required:['requestId','query']}}}]:[]),
          ...(extended&&cooperative?[{type:'function',function:{name:'memory_collection',description:'Enumerate derived identity groups at a fixed catalog cut, not a real-world total.',parameters:{type:'object',properties:{query:{type:'string'},kind:{type:'string'},offset:{type:'integer'},throughSequence:{type:'integer'},validAt:{type:'string'}},required:['query']}}}]:[]),
          ...(extended&&semanticOpts?[{type:'function',function:{name:'memory_knowledge',description:'Bounded source-backed knowledge lookup, search, relation traversal and aggregate at the authorized current snapshot. Inferences are not facts.',parameters:{type:'object',properties:{operation:{type:'string',enum:['resolve','lookup','query','expand','traverse','history','search','open','aggregate','members']},kind:{type:'string'},query:{type:'string'},id:{type:'string'},cursor:{type:'string'},depth:{type:'integer'},worldId:{type:'string'},noteBranch:{type:'string'}},required:['operation']}}}]:[]),
          ...(extended?[{type:'function' ,function:{name:'memory_objects',description:'Find persisted source-backed object hypotheses and their revisions. Coverage is limited to the derived catalog.',parameters:{type:'object',properties:{query:{type:'string'},objectId:{type:'string'},kind:{type:'string'},validAt:{type:'string'},onlyPending:{type:'boolean'},offset:{type:'integer'},throughSequence:{type:'integer'}},required:['query']}}},
          {type:'function',function:{name:'memory_claims',description:'Find original source spans and their current/historical/contested object memberships; not an assertion of truth.',parameters:{type:'object',properties:{query:{type:'string'},claimId:{type:'string'},objectId:{type:'string'},speaker:{type:'string'},offset:{type:'integer'},throughSequence:{type:'integer'}},required:['query']}}},
          {type:'function',function:{name:'memory_open_source',description:'Open one previously returned source in this authorized scope.',parameters:{type:'object',properties:{source:{type:'object'},requestId:{type:'string'}},required:['source']}}}]:[]),
          {
            type: 'function',
            function: {
              name: 'memory_search',
              description: 'Search long-term memory across history, dreaming notes, and impressions.',
              parameters: {
                type: 'object',
                properties: {
                  question: { type: 'string' },
                  level: { type: 'string', enum: ['L0', 'L1', 'L2'] },
                },
                required: ['question'],
              },
            },
          },
        ],
        async execute(name, args = {}) {
          await checkCognitiveAuthority(scopeId,name==='memory_update_self_block');
          if (name === 'memory_update_self_block') {
            return session.impressions.upsert({ kind: 'self_block', ...args }, scopeId);
          }
          if(extended&&cooperative&&['memory_begin_recall','memory_continue_recall'].includes(name)){
            return workflow(async()=>{
              await checkCognitiveAuthority(scopeId);
              const start=name==='memory_begin_recall';
              if(!start&&typeof args.requestId!=='string')throw issue('ADMISSION_REJECTED','mind.tools','continuation ID required');
              const requests=requestsFor();
              const req=await requests.reserve({id:start?undefined:args.requestId,query:args.query,cut:store.state.sequence});
              const {objects,cut,sourceBindings}=await readCognitiveCatalog({scopeId,throughSequence:req.cut});
              const result=catalogPage(rankObjectCatalog(objects,args.query.trim()),{limit:16,cut,query:args.query.trim()});
              const rawSources=rankSnapshotSources(sourceBindings.map(b=>({source:b.source,recordedAt:b.occurredAt??b.receivedAt,speaker:store.state.records.get(refKey(b.result.ref))?.payload?.speakerId??'unknown',text:store.state.bodies.get(refKey(b.result.ref))?.toString('utf8')??''})),args.query.trim());
              const refs=[...result.objects.flatMap(o=>o.evidenceSourceRefs??[]),...rawSources.map(r=>r.source)];
              const saved=await requests.issue(req.id,refs);issueSources(refs);
              return {...result,rawSources,requestId:req.id,remainingSearches:4-saved.queries.length};
            });
          }
          if(extended&&cooperative&&name==='memory_collection'){const result=await session.recallCollection({scopeId,query:args.query??'',kind:args.kind,validAt:args.validAt,offset:args.offset??0,throughSequence:args.throughSequence,limit:16});issueSources(result.items.flatMap(o=>o.sourceRefs??[]));return result;}
          if(extended&&name==='memory_objects'){const result=await session.recallObjects({scopeId,query:args.query??'',objectId:args.objectId,kind:args.kind,validAt:args.validAt,onlyPending:args.onlyPending??false,offset:args.offset??0,throughSequence:args.throughSequence,limit:16});for(const obj of result.objects)for(const ref of (obj.evidenceSourceRefs??obj.versions.flatMap(v=>v.sourceRefs)))issued.set(key(ref),ref);while(issued.size>128)issued.delete(issued.keys().next().value);return result;}
          if(extended&&name==='memory_claims'){const result=await session.recallClaims({scopeId,query:args.query??'',objectId:args.objectId,claimId:args.claimId,speaker:args.speaker,offset:args.offset??0,throughSequence:args.throughSequence,limit:16});for(const c of result.claims)issued.set(key(c.sourceRef),c.sourceRef);while(issued.size>128)issued.delete(issued.keys().next().value);return result;}
          if(extended&&name==='memory_open_source')return workflow(async()=>{
            const persistent=cooperative&&args.requestId!==undefined?await requestsFor().source(args.requestId,args.source):null;
            const source=persistent?.source??issued.get(key(args.source));
            if(!source)throw issue('ADMISSION_REJECTED','mind.tools','source was not issued by this toolkit');
            const view=await readCognitiveCatalog({scopeId,...(persistent?{throughSequence:persistent.cut}:{})});
            if(!view.hasSource(source))throw issue('AUTHORITY_REJECTED','mind.tools','issued source no longer visible');
            return session.open({requestId:'mind-open-'+randomUUID(),source,operation:'source.read',maxBytes:12000},{scopeId});
          });
          if(extended&&semanticOpts&&name==='memory_knowledge'){const result=await session.queryKnowledge({operation:args.operation,kind:args.kind,query:args.query,id:args.id,cursor:args.cursor,depth:args.depth,worldId:args.worldId,noteBranch:args.noteBranch,scopeId,publicOnly:true,limit:16,maxBytes:12000});issueSources(result.items.flatMap(r=>r.evidenceRefs??[]));return result;}
          if (name === 'memory_search') {
            return session.retrieve({ question: args.question, level: args.level ?? 'L1', scopeId });
          }
          throw issue('ADMISSION_REJECTED', 'mind.tools', `unknown memory tool: ${name}`);
        },
      };
    },
    runAgent(scopeId = profile.defaultScopeId, options) {
      return workflow(async () => {
        const result = await runEncode(scopeId, options);
        if (result.completed) await refreshRecentVectors(scopeId);
        return result;
      });
    },
    agentStatus(scopeId = profile.defaultScopeId) { return guardedRead(scopeId,()=>agent.status(scopeId)); },
    review(candidateId, { scopeId = profile.defaultScopeId, ...decision }) {
      return guardedWrite(scopeId,()=>agent.decide(scopeId, candidateId, decision));
    },
    dreaming(scopeId = profile.defaultScopeId, options = {}) {
      // F1-A7: the native engines (semantic ledger / tiered) run their model calls outside workflow(), exactly like the
      // queue handler; their single Ledger apply is CAS-guarded. Legacy dreaming keeps the serialized workflow.
      if(closedForCaller())return Promise.reject(issue('WRITER_CLOSED','session','memory session is closed'));
      if(nativeAllowed(scopeId)&&options.mode!=='deep')return runDream(scopeId,options);
      return workflow(() => runDream(scopeId,options));
    },
    // F1-A3: discard the derived semantic state of a scope (soft delete + new epoch); the next pass re-forms from history.
    async semanticReform({scopeId=profile.defaultScopeId,requestId=`semantic-reform-${randomUUID()}`}={}){
      if(profile.principal.admin!==true||profile.principal.readOnly===true)throw issue('AUTHORITY_REJECTED','semantic.reform','owner required');
      return guardedWrite(scopeId,async()=>{const e=impressions.authorize(scopeId,true);return semanticReform({store,execution:e,deleteRecord:ref=>store.admin.deleteManaged({requestId,subjectId:profile.subjectId,scopeIds:[scopeId],target:{kind:'record',record:ref},mode:'source_only',expectedVersions:[],cleanups:['projection','index']},auth.context(store,{scopeId}))});});
    },
    // F1-A1: retry failed and abandoned formation windows now (one pass).
    semanticRetry({scopeId=profile.defaultScopeId,now}={}){
      if(!semanticOpts)return Promise.resolve({status:'disabled'});
      return runDream(scopeId,{now,retryFailed:true});
    },
    maintainKnowledge({scopeId=profile.defaultScopeId,limit=128}={}){return guardedWrite(scopeId,()=>maintainKnowledge(scopeId,{limit}));},
    refreshVectors(scopeId = profile.defaultScopeId, limit = 128) {
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10000)
        throw issue('ADMISSION_REJECTED', 'index.vectors', 'limit must be an integer from 1 to 10000');
      return guardedWrite(scopeId,()=>store.admin.refreshVectors(limit, auth.context(store, { scopeId })));
    },
    cleanupOriginal(target, { scopeId = profile.defaultScopeId, requestId = `cleanup-${randomUUID()}`, expectedVersions = [] } = {}) {
      return guardedWrite(scopeId,()=>store.admin.deleteManaged({ requestId, subjectId: profile.subjectId, scopeIds: [scopeId],
        target, mode: 'original_history', expectedVersions, cleanups: ['owned_source', 'projection', 'index'] }, auth.context(store, { scopeId })));
    },
    startBackground({intervalMs=profile.background?.intervalMs??5000,maxTasks=profile.background?.maxTasks??8}={}) {
      if(closing)throw issue('WRITER_CLOSED','session','memory session is closed');
      if(profile.principal.admin!==true||profile.principal.readOnly===true)throw issue('AUTHORITY_REJECTED','runtime.background','owner required');
      if(!Number.isSafeInteger(intervalMs)||intervalMs<100||!Number.isSafeInteger(maxTasks)||maxTasks<1||maxTasks>64)throw issue('ADMISSION_REJECTED','runtime.background','invalid scheduler settings');
      if(timer)return;
      const launch=()=>{if(!tick&&!closing){tick=(async()=>{
        const native=tieredOpts??semanticOpts,day=native?tieredDay(Date.now(),native.timeZone):new Date().toISOString().slice(0,10);
        for(const sc of auth.scopes){if(closing)break;try{
          await session.queue.reconcileObligations({scopeId:sc,limit:128});await session.queue.reconcileCognition({scopeId:sc});await session.queue.reconcileMaintenance({scopeId:sc});await assertLiveProfile(sc);
          const jobs=[];if(nativeAllowed(sc))jobs.push({kind:'dreaming',payload:{scopeId:sc},options:{coalesceKey:`dreaming:${sc}`,priority:0}});
          jobs.push({kind:'knowledge-maintenance',payload:{scopeId:sc},options:{coalesceKey:`knowledge-maintenance:${sc}`,priority:0}});
          await taskQueue.admitCaptures([{key:safeName(JSON.stringify(['daily',profile.subjectId,sc,day,jobs])),jobs}]);
        }catch(error){backgroundError=error.code??error.message;}}
        if(!closing){const progress=await taskQueue.progress(eligibleTask),usage=await new ModelJournal(profile.dataRootAbs).usage();
          feedback=backgroundBatch({maxTasks,progress,resources:resources.snapshot(),usage,limits:profile.modelBudget??{},previous:feedback});
          if(feedback.maxTasks)return session.queue.drain({maxTasks:feedback.maxTasks});}

      })().catch(error=>{backgroundError=error.code??error.message;}).finally(()=>{tick=undefined;});}};
      timer=setInterval(launch,intervalMs);launch();
      timer.unref?.();
    },
    backgroundStatus(){return {resources:resources.snapshot(),running:!!timer,busy:!!tick,lastError:backgroundError,feedback:feedback?{...feedback}:null,features:{preset:featureState.preset,digest:featureState.digest,optedIn:profile.features!==undefined}};},
    features(){return {preset:featureState.preset,digest:featureState.digest,optedIn:profile.features!==undefined,features:featureState.features};},
    stopBackground(){if(timer)clearInterval(timer);timer=undefined;return tick??Promise.resolve();},
    close() {
      if(operationContext.getStore()?.active)return Promise.reject(issue('ADMISSION_REJECTED','session.close','cannot close from inside an active runtime operation'));
      const stopped=session.stopBackground();
      if (!closing) closing = Promise.allSettled([stopped,activeDrain,pending,...tieredRunning.values(),...activeOperations]).then(async()=>{while(activeOperations.size)await Promise.allSettled([...activeOperations]);await pending;await Promise.allSettled([activeDrain,...tieredRunning.values()]);return store.close();});
      return closing;
    },
  };

  // Register root operations synchronously before the first await, including read-only retrieval.
  for(const name of ['retrieve','dreaming','semanticRetry','exportEncyclopedia']){const fn=session[name];session[name]=(...args)=>admit(()=>withOperationSignal((name==='dreaming'?args[1]:args[0])?.signal,()=>fn(...args)));}
  const drain=session.queue.drain;session.queue.drain=(...args)=>admit(()=>withOperationSignal(args[0]?.signal,()=>drain(...args)));

  // F3-A2 (W9): with knowledge.access on (and a semantic ledger), the retriever gets the committed ledger read.
  const knowledgeRead=semanticOpts&&featureState.features['knowledge.access']===true?(scopeId,now)=>readNativeSemantic(store,impressions.authorize(scopeId),{now,timeZone:semanticOpts.timeZone,selfNames:semanticOpts.selfNames??[]}):null;
  // The product feedback points honour the same registry keys as the bridge (absent key = on).
  const fb=k=>featureState.features[k]!==false;
  const knowledgeFeedback={alias:fb('knowledge.aliasExpansion'),relations:fb('knowledge.relationAnchors'),state:fb('knowledge.stateView'),collection:fb('knowledge.collectionAccounts'),exactDateMembers:fb('knowledge.exactDateMembers')};
  const retriever = new MemoryRetriever(session, store, {summaryStore, impressions, runtime, knowledge: knowledgeRead, knowledgeFeedback });
  session.retriever = retriever;
  if(profile.background?.enabled===true && profile.principal.admin===true && !profile.principal.readOnly)session.startBackground();

  return { store, auth, session, impressions, retriever, checkpointer, runtime };
}

export async function openMemoryPlugin(profilePath) {
  const { session } = await openSession(await loadProfile(profilePath));
  return Object.freeze(session);
}
