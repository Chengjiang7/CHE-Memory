import {previewRuleCandidates} from './cognition/structured-r4.mjs';
import {configuredReranker} from './runtime/reranker.mjs';
import {resolveRanking} from './runtime/config-r4.mjs';
import {refKey} from '../../memory-filestore/src/storage/ledger.mjs';
import {SummaryStore,validateSemanticLevels} from './cognition/summary-store.mjs';
import {ModelJournal} from './runtime/journal.mjs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { openFileMemory } from '../../memory-filestore/src/file-store.mjs';
import { safeName, issue } from '../../memory-filestore/src/storage/fsio.mjs';
import { authorityFor, loadProfile } from './profile.mjs';
import { directoryProvider } from './providers.mjs';
import { MemoryAgent } from './agent.mjs';
import { runDreaming } from './dreaming.mjs';
import { endpointFor, modelPost } from './model.mjs';
import { captureSource } from './capture.mjs';
import { FileCheckpointer } from './runtime/graph.mjs';
import { FileTaskQueue } from './runtime/queue.mjs';
import { MemoryRuntime } from './runtime/runtime.mjs';
import { modelRouter } from './runtime/router.mjs';
import { createModelDreaming, parseMemoryJson, DREAMING_INSTRUCTIONS } from './model-dreaming.mjs';
import { readFile } from 'node:fs/promises';
import { ImpressionStore } from './cognition/impressions.mjs';
import { MemoryRetriever } from './cognition/retriever.mjs';
import { reconstructMemory } from './cognition/reconstructor.mjs';

function configuredEmbeddings(profile) {
  const config = profile.embeddings;
  if (config?.enabled !== true) return undefined;
  const url = endpointFor(config.endpoint, 'embeddings');
  const configuredTimeout = Number.isFinite(config.timeoutMs) ? config.timeoutMs : 2000;
  return {
    fingerprint: safeName(JSON.stringify([url.href, config.model])),
    scopeIds: profile.grants.filter(grant => grant.embeddings === true).map(grant => grant.scopeId),
    queryTimeoutMs: Math.min(Math.max(configuredTimeout, 200), 15000),
    refreshTimeoutMs: Math.max(configuredTimeout, 15000),
    async embed(input, timeoutMs, scopes) {
      const current = await loadProfile(profile.file);
      const selected = current.embeddings;
      if (current.subjectId !== profile.subjectId || current.instanceId !== profile.instanceId ||
          current.dataRootAbs !== profile.dataRootAbs || selected?.enabled !== true ||
          selected.endpoint !== config.endpoint || selected.model !== config.model ||
          selected.apiKeyEnv !== config.apiKeyEnv ||
          scopes.some(scope => !current.grants.some(grant => grant.scopeId === scope && grant.embeddings === true)))
        throw issue('EMBEDDING_SCOPE_DISABLED', 'model.embeddings', 'embedding profile or scope changed');
      const result = await modelPost(url, { model: config.model, input }, { keyEnv: config.apiKeyEnv, timeoutMs });
      return result.data.slice().sort((a, b) => a.index - b.index).map(item => item.embedding);
    },
  };
}

export async function openSession(profile, { autoIndex, faultAt, persistPrepared = false, lockWaitMs, dreamingProcessor, dreamingEnabled = true, onModelUsage } = {}) {
  if(profile.background?.enabled===true&&(!Number.isSafeInteger(profile.background.intervalMs??5000)||(profile.background.intervalMs??5000)<100||!Number.isSafeInteger(profile.background.maxTasks??8)||(profile.background.maxTasks??8)<1||(profile.background.maxTasks??8)>64))throw issue('ADMISSION_REJECTED','runtime.background','invalid scheduler settings');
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
    },{runtime,deepRounds:config.deepRounds??2,audit:config.audit===true});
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
  const runDream = (scopeId,options={}) => {
    const e=auth.context(store,{scopeId});
    store.checked(e,e.authorizedScope,'maintain',true);store.validateScope(e.authorizedScope,e,'maintain');
    if(!dreamingEnabled||!dreamAllowed(scopeId))return {status:'disabled'};
    if(options.mode==='deep'&&!deepProcessor)throw issue('ADMISSION_REJECTED','dreaming','deep mode requires a model-backed processor');
    return runtime.run('che.memory.dreaming/v3',()=>runDreaming(store,e,{...dreamingOptions,...options,...(options.mode==='deep'?{processorId:deepProcessor.spec.id}:{})}));
  };
  const auth = authorityFor(profile);
  const store = await openFileMemory({ trust: auth.trust, instanceId: profile.instanceId, dataRoot: profile.dataRootAbs,
    anchorPath: profile.anchorPathAbs, recoverStaleLock: true, lockWaitMs: lockWaitMs ?? profile.lockWaitMs ?? 5000,
    autoIndex: autoIndex ?? profile.index?.auto !== false, strictPredicates: profile.strictPredicates === true,
    sourceProviders: providers, processors, persistPrepared, faultAt, embeddings: configuredEmbeddings(profile) });

  impressions = new ImpressionStore(profile.dataRootAbs, profile.subjectId, store, auth);
  const agent = new MemoryAgent(store, profile, auth, runtime,onModelUsage);
  boundDreaming?.bindContext?.({ store, impressionsStore: impressions });
  deepProcessor?.bindContext?.({store,impressionsStore:impressions});
  const runEncode=(scopeId,opts)=>runtime.run('che.memory.extract/v4',()=>agent.run(scopeId,opts));
  const checkpointer = new FileCheckpointer(path.join(profile.dataRootAbs, 'indexes', 'checkpoints'));
  const eligibleTask=t=>auth.scopes.includes(t.payload.scopeId??profile.defaultScopeId)&&!store.policyFor(profile.subjectId,t.payload.scopeId??profile.defaultScopeId)?.revoked;
  const taskQueue = new FileTaskQueue(path.join(profile.dataRootAbs, 'indexes', 'task-queue.json'));
  let pending = Promise.resolve();
  let closing;
  let timer, tick, backgroundError;
  const route=modelRouter(profile,store,auth,onModelUsage);

  function workflow(action) {
    if (closing) return Promise.reject(issue('WRITER_CLOSED', 'session', 'memory session is closed'));
    const operation = pending.then(action);
    pending = operation.then(() => {}, () => {});
    return operation;
  }

  async function refreshRecentVectors(scopeId) {
    if (!store.vectors?.scopeIds.has(scopeId) || profile.principal.admin !== true) return;
    return store.admin.refreshVectors(16, auth.context(store, { scopeId })).catch(error =>
      ({ status: 'retryable', error: error.code ?? error.name }));
  }

  async function prepareSummary(scopeId,sourceRef){
    const current=await loadProfile(profile.file);impressions.authorize(scopeId,true);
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
      const after=await loadProfile(profile.file);impressions.authorize(scopeId,true);
      if(after.semanticPrecompute!==true||!store.canReadRecord(record,execution,execution.authorizedScope)||store.state.bodies.get(refKey(sourceRef))!==body)return {status:'retryable',error:'source_changed'};
      await summaryStore.saveSemantic(sourceRef,text,value);return {status:'completed'};
    }catch(error){return {status:'retryable',error:error.code??error.name};}
  }

  async function afterCapture(receipt, scopeId, { defer = true } = {}) {
    if (!receipt.ref || (receipt.status !== 'stored' && receipt.status !== 'duplicate')) return receipt;
    const execution = auth.context(store, { scopeId });
    if (profile.principal.admin !== true || profile.principal.readOnly === true) return receipt;
    const body=store.state.bodies.get(refKey(receipt.ref));if(body)try{await summaryStore.save(receipt.ref,body.toString('utf8'));}catch{receipt={...receipt,preparedSummary:'unavailable'};}
    if (defer) {
      const jobs=[];
      const key=JSON.stringify([scopeId,receipt.ref]);
      if (profile.memoryAgent?.enabled && profile.grants.some(g=>g.scopeId===scopeId&&g.memoryAgent))
        jobs.push(await taskQueue.enqueue('extract',{scopeId,sourceRef:receipt.ref,limit:8},{idempotencyKey:`extract:${key}`}));
      if (dreamingEnabled && dreamingProcessor && dreamAllowed(scopeId)) jobs.push(await taskQueue.enqueue('dreaming',{scopeId},{idempotencyKey:`dreaming:${key}`}));
      if(profile.semanticPrecompute===true&&profile.reconstructionModel?.enabled===true&&profile.grants.some(g=>g.scopeId===scopeId&&g.reconstructionModel===true)) jobs.push(await taskQueue.enqueue('summary',{scopeId,sourceRef:receipt.ref},{idempotencyKey:`summary:${key}`}));
      if (store.vectors?.scopeIds.has(scopeId)) jobs.push(await taskQueue.enqueue('vectors',{scopeId},{idempotencyKey:`vectors:${key}`}));
      return {...receipt,...(jobs.length?{queued:jobs.map(j=>j.id).filter(Boolean)}:{})};
    }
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

  const session = {
    ingest(input, { scopeId = input?.scope?.memoryScopeId ?? profile.defaultScopeId, ingress, defer = true } = {}) {
      return workflow(async () => {
        const receipt = await store.port.ingest(input, auth.context(store, { scopeId, ingress }));
        return afterCapture(receipt, scopeId, { defer });
      });
    },
    capture(event, { defer = true } = {}) {
      const { request, ingress, scopeId } = captureSource(profile, auth, store, event);
      return session.ingest(request, { scopeId, ingress, defer });
    },
    apply(draft, { scopeId = draft?.recordChanges?.[0]?.scope?.memoryScopeId ?? draft?.relationChanges?.[0]?.scope?.memoryScopeId ?? profile.defaultScopeId } = {}) {
      return workflow(async () => {
        const receipt = await store.port.apply(draft, auth.context(store, { scopeId }));
        await refreshRecentVectors(scopeId);
        return receipt;
      });
    },
    recall(need, { scopeId = need.scope?.memoryScopeId ?? profile.defaultScopeId } = {}) {
      if (closing) return Promise.reject(issue('WRITER_CLOSED', 'session', 'memory session is closed'));
      return store.port.recall({ ...need, scope: need.scope ?? auth.scopeObject(store, scopeId) }, auth.context(store, { scopeId }));
    },
    open(request, { scopeId = request.scope?.memoryScopeId ?? profile.defaultScopeId } = {}) {
      if (closing) return Promise.reject(issue('WRITER_CLOSED', 'session', 'memory session is closed'));
      return store.port.open({ ...request, scope: request.scope ?? auth.scopeObject(store, scopeId) }, auth.context(store, { scopeId }));
    },
    async retrieve(options = {}) {
      if (closing) throw issue('WRITER_CLOSED', 'session', 'memory session is closed');
      const scopeId = options.scopeId ?? profile.defaultScopeId;
      if (options.flushPending === true) await session.queue.drain({ maxTasks: 32 });
      const scopes=[scopeId,options.baseScope??scopeId];
      const current=await loadProfile(profile.file);
      if(current.subjectId!==profile.subjectId||current.instanceId!==profile.instanceId||current.dataRootAbs!==profile.dataRootAbs||current.anchorPathAbs!==profile.anchorPathAbs||current.grantRef!==profile.grantRef||current.principal.id!==profile.principal.id||scopes.some(s=>!current.grants.some(g=>g.scopeId===s)))throw issue('AUTHORITY_REJECTED','runtime.retrieve','profile identity or scope changed');
      for(const s of new Set(scopes))impressions.authorize(s);
      const chat=options.rawOnly||options.programmatic===true?undefined:(options.chat??route('retrievalModel',scopes));
      const configuredReconstruction=route('reconstructionModel',scopes);
      const reconstructionPath=options.reconstructionPath??profile.reconstructionPath??'live';
      const semantic=options.rawOnly||resolveRanking(current,options.ranking).deliveryMode==='hooks'?false:(options.semantic??(reconstructionPath==='live'&&!!configuredReconstruction));
      const reconstructionChat=semantic?(options.reconstructionChat??(profile.reconstructionModel?.enabled===true?configuredReconstruction:chat)):undefined;
      // Explicitly enabled semantic reconstruction must have an authorized model path.
      if(semantic&&!reconstructionChat)throw issue('AUTHORITY_REJECTED','runtime.reconstruct','no authorized reconstruction model');
      return runtime.run('che.memory.retrieve/v2',()=>retriever.retrieve({ autoFastPath: options.chat ? false : true, maxRounds: options.chat ? 2 : 1, ...options, reconstructionPath, ranking:resolveRanking(current,options.ranking), checkpointIdentity:safeName(JSON.stringify([current.subjectId,current.instanceId,current.principal,current.grantRef,scopes.map(s=>[s,current.grants.find(g=>g.scopeId===s),store.policyFor(current.subjectId,s)]),store.generation,current.retrievalModel,current.reconstructionModel,current.reranker,current.taskModels])), useSemanticPrecomputed:!options.rawOnly&&current.semanticPrecompute===true, rerank:options.rawOnly||options.rerank===false?undefined:configuredReranker(current,store,auth,scopes,onModelUsage), scopeId, chat, semantic, reconstructionChat, checkpointer: options.checkpointer ?? checkpointer }));
    },
    previewRules(sourceRef,{scopeId=profile.defaultScopeId}={}){
      return workflow(async()=>{
        const current=await loadProfile(profile.file);
        if(current.subjectId!==profile.subjectId||current.instanceId!==profile.instanceId||current.dataRootAbs!==profile.dataRootAbs||current.anchorPathAbs!==profile.anchorPathAbs||current.principal.id!==profile.principal.id||current.grantRef!==profile.grantRef||!current.grants.some(g=>g.scopeId===scopeId))throw issue('AUTHORITY_REJECTED','rules.preview','profile identity or scope changed');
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
      list: (scopeId = profile.defaultScopeId, filter) => impressions.list(scopeId, filter),
      history: (id, scopeId = profile.defaultScopeId) => impressions.history(scopeId, id),
      rebuild: (scopeId = profile.defaultScopeId) => workflow(() => impressions.rebuild(scopeId)),
      upsert: (entry, scopeId = profile.defaultScopeId) => workflow(() => impressions.upsert(scopeId, entry)),
      importLegacy: (scopeId = profile.defaultScopeId) => workflow(() => impressions.importLegacy(scopeId)),
      query: (queryText, scopeId = profile.defaultScopeId, limit = 5) => impressions.query(scopeId, queryText, limit),
    },
    prompts: runtime.prompts,
    modelUsage:()=>{impressions.authorize(profile.defaultScopeId,true);return new ModelJournal(profile.dataRootAbs).usage();},
    queue: {
      list: async()=> (await taskQueue.list(eligibleTask)),
      retry: id=>workflow(()=>{impressions.authorize(profile.defaultScopeId,true);return taskQueue.retry(id,t=>{if(!eligibleTask(t))return false;impressions.authorize(t.payload.scopeId??profile.defaultScopeId,true);return true;});}),
      enqueue: (kind, payload = {}, opts) => workflow(() => {
        impressions.authorize(payload.scopeId??profile.defaultScopeId,true);
        if(!['extract','dreaming','vectors','summary'].includes(kind)) throw issue('ADMISSION_REJECTED','queue','unknown task');
        return taskQueue.enqueue(kind,payload,opts);
      }),
      pending: async () => (await taskQueue.pending()).filter(t=>auth.scopes.includes(t.payload.scopeId??profile.defaultScopeId)&&!store.policyFor(profile.subjectId,t.payload.scopeId??profile.defaultScopeId)?.revoked),
      drain: (options) => workflow(() => { impressions.authorize(profile.defaultScopeId,true); return taskQueue.drain({
        extract: ({ scopeId = profile.defaultScopeId, limit = 1, sourceRef }) => { impressions.authorize(scopeId,true); return runEncode(scopeId, { limit, sourceRef }); },
        dreaming: ({ scopeId = profile.defaultScopeId,mode,force }) => runDream(scopeId,{mode,force}),
        summary: ({scopeId=profile.defaultScopeId,sourceRef})=>prepareSummary(scopeId,sourceRef),
        vectors: ({ scopeId = profile.defaultScopeId, limit = 16 }) => store.admin.refreshVectors(limit, auth.context(store, { scopeId })),
      }, {...options,eligible:t=>auth.scopes.includes(t.payload.scopeId??profile.defaultScopeId)&&!store.policyFor(profile.subjectId,t.payload.scopeId??profile.defaultScopeId)?.revoked}); }),
    },
    mindTools(scopeId = profile.defaultScopeId) {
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
          if (name === 'memory_update_self_block') {
            return session.impressions.upsert({ kind: 'self_block', ...args }, scopeId);
          }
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
    agentStatus(scopeId = profile.defaultScopeId) { return workflow(() => agent.status(scopeId)); },
    review(candidateId, { scopeId = profile.defaultScopeId, ...decision }) {
      return workflow(() => agent.decide(scopeId, candidateId, decision));
    },
    dreaming(scopeId = profile.defaultScopeId, options = {}) {
      return workflow(() => runDream(scopeId,options));
    },
    refreshVectors(scopeId = profile.defaultScopeId, limit = 128) {
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10000)
        throw issue('ADMISSION_REJECTED', 'index.vectors', 'limit must be an integer from 1 to 10000');
      return workflow(() => store.admin.refreshVectors(limit, auth.context(store, { scopeId })));
    },
    cleanupOriginal(target, { scopeId = profile.defaultScopeId, requestId = `cleanup-${randomUUID()}`, expectedVersions = [] } = {}) {
      return workflow(() => store.admin.deleteManaged({ requestId, subjectId: profile.subjectId, scopeIds: [scopeId],
        target, mode: 'original_history', expectedVersions, cleanups: ['owned_source', 'projection', 'index'] }, auth.context(store, { scopeId })));
    },
    startBackground({intervalMs=profile.background?.intervalMs??5000,maxTasks=profile.background?.maxTasks??8}={}) {
      if(closing)throw issue('WRITER_CLOSED','session','memory session is closed');
      if(profile.principal.admin!==true||profile.principal.readOnly===true)throw issue('AUTHORITY_REJECTED','runtime.background','owner required');
      if(!Number.isSafeInteger(intervalMs)||intervalMs<100||!Number.isSafeInteger(maxTasks)||maxTasks<1||maxTasks>64)throw issue('ADMISSION_REJECTED','runtime.background','invalid scheduler settings');
      if(timer)return;
      timer=setInterval(()=>{if(!tick&&!closing){tick=session.queue.drain({maxTasks}).catch(error=>{backgroundError=error.code??error.name;}).finally(()=>{tick=undefined;});}},intervalMs);
      timer.unref?.();
    },
    backgroundStatus(){return {running:!!timer,busy:!!tick,lastError:backgroundError};},
    stopBackground(){if(timer)clearInterval(timer);timer=undefined;return tick??Promise.resolve();},
    close() {
      session.stopBackground();
      if (!closing) closing = pending.then(() => store.close());
      return closing;
    },
  };

  const retriever = new MemoryRetriever(session, store, {summaryStore, impressions, runtime });
  session.retriever = retriever;
  if(profile.background?.enabled===true && profile.principal.admin===true && !profile.principal.readOnly)session.startBackground();

  return { store, auth, session, impressions, retriever, checkpointer, runtime };
}

export async function openMemoryPlugin(profilePath) {
  const { session } = await openSession(await loadProfile(profilePath));
  return Object.freeze(session);
}
