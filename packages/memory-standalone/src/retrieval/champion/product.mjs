// [V6 ARCH-NOTE] Champion 产品适配器：从 Session 获得授权快照，映射候选 ID/源引用，提供模型和检索 RPC，执行共享 pipeline，并组装预算内的最终交付。
// B09：Session 已按引擎解析默认重建配置；显式不支持的请求仍拒绝。活动引用和整角色拼接文本存在 B03 粒度冲突。
// branch-retrieval 负责输入范围投影，不是另一套 Champion；最终引用必须来自同一真实快照。
import {boundedOrganizationSections} from '../../cognition/experience-recall.mjs';
// Product adapter for the shared Champion pipeline. No secondary store or background writes.
import {createChampionRuntime} from './pipeline.mjs';
import {CONTRACT as B} from './cognition_v54.mjs';
import {championSnapshot} from '../../cognition/tiered-ledger.mjs';
import {reconstructMemory} from '../../cognition/reconstructor.mjs';
import {championVectors} from './semantic-vectors.mjs';
import {branchChampionSnapshot,branchTurnDocuments} from './branch-retrieval.mjs';
import {prioritizeCatalogue,scoreCatalogue,aggregateCatalogueHits} from './semantic-catalog.mjs';
import {bindDeliveryLine,sourceIdentity} from '../../cognition/source-evidence.mjs';
import {safeName,issue} from '../../../../memory-filestore/src/storage/fsio.mjs';

// [V6 ARCH-NOTE] 把产品快照/模型能力转换为共享算法输入，最终把 turn/index 还原成来源；B09 默认配置冲突已处理；显式重建能力及原文交付粒度仍待后续收口。
export async function productChampion({store,execution,session,profile,features,semanticOpts,options,chat,rerank,runtime,guard}){
 const fail=message=>{throw issue('ADMISSION_REJECTED','champion.product',message);};
 const {scopeId,question,signal}=options,now=options.now??new Date().toISOString();
 const level=options.level??'L1',maxBytes=options.maxBytes??24000,poolLimit=Math.min(options.candidatesLimit??B.pool,B.pool);
 if(typeof question!=='string'||!question.trim()||!Number.isFinite(Date.parse(now))||!Number.isSafeInteger(maxBytes)||maxBytes<1||maxBytes>512000||!Number.isSafeInteger(poolLimit)||poolLimit<1||!['L0','L1','L2'].includes(level))fail('invalid retrieval input');
 // Explicitly reject unsupported delivery modes rather than silently relaxing their constraints.
 if((options.baseScope??scopeId)!==scopeId||options.sourceCatalog||options.visibility||options.ranking?.deliveryMode==='hooks'||options.semantic===true||options.recent?.length||options.maxRounds!==undefined||options.ranking&&Object.keys(options.ranking).length>0||options.reconstructionPath==='precomputed'||options.seenDeliveryKeys?.length||options.threadId||options.includeSynthesis)fail('Champion preview supports single-scope live retrieval only; use lite for these options');
 if(semanticOpts&&semanticOpts.timeZone!=='Asia/Shanghai')fail('Champion calendar currently requires Asia/Shanghai');
 let snap=championSnapshot(store,execution,{now,through:options.throughSequence,queryMode:options.queryMode,timeZone:semanticOpts?.timeZone,selfNames:semanticOpts?.selfNames??[]});
 const semantic=!!semanticOpts&&features['knowledge.formation']===true;
 const cfgFeatures={...features};
 // Product reads committed knowledge only, even when the legacy benchmark preset specifies inline formation.
 cfgFeatures['knowledge.formationTiming']='ingest';
 const xactivation=features['retrieval.crossActivation'];
 const config={version:B.version,previewBytes:B.previewBytes,candidateBytes:B.candidateBytes,deliveryBytes:maxBytes<128?128:maxBytes,cosMin:B.cosMin,compact:true,dateproof:true,organize:false,replay:false,arithmetic:true,objectvectors:false,objectaudit:false,semanticdemand:xactivation,objectVectorBudget:96,valuedream:false,objectIndexRamMiB:0,tiereddream:false,xactivation,sufficiency:features['retrieval.sufficiency']==='broad',encyclopedia:false,semantic:features['knowledge.formation'],features:cfgFeatures};
 // The registry and contract require the feature/config binding. If no native ledger is configured, use a
 // raw snapshot and no ledger object, not an invented semantic store.
 const branchRequested=options.worldId!==undefined||options.noteBranch!==undefined;
 const cut=store.state.sequence;
 if(branchRequested){if(!semantic)fail('branch knowledge is disabled');snap=branchChampionSnapshot(snap,options.worldId,options.noteBranch);}
 const refs=snap.refs,scope=execution.authorizedScope.memoryScopeId;
 const allowed=new Set(snap.turns.filter(t=>t.time!==null).map(t=>t.turn-1));
 const userSource=n=>refs.get(n)?.find(r=>r.role==='user')??{sourceId:'unavailable:'+n,sourceVersion:'v1'};
 const catalog=new Map([...refs.values()].flat().map(r=>[JSON.stringify([r.sourceId,r.sourceVersion]),r]));
 const meter=runtime.budget('che.memory.retrieve/v3',{tokenBudget:options.tokenBudget});
 const check=async()=>{signal?.throwIfAborted?.();await guard();if(branchRequested&&store.state.sequence!==cut)throw Error('branch snapshot changed');};
 const queryCache=new Map(),branchVectorCoverage=[];
 const semanticVectors=championVectors({store,subject:execution.subjectId,scope,authority:execution.grantRef,check,signal});

 const vectorSearch=async (q,indices=null)=>{
  if(!store.vectors||!store.vectors.scopeIds.has(scope))return [];
  const subset=indices?new Set(indices.filter(i=>allowed.has(i))):null;
  const cacheKey=subset?JSON.stringify([q,[...subset].sort((a,b)=>a-b)]):q;
  if(queryCache.has(cacheKey))return queryCache.get(cacheKey);
  if(branchRequested){const candidates=prioritizeCatalogue(branchTurnDocuments(snap).filter(r=>!subset||subset.has(Number(r.handle))),q);const {ranked,coverage}=await scoreCatalogue(candidates,{query:q,scoreBatch:p=>semanticVectors.score(p),batchSize:64});branchVectorCoverage.push(coverage);const hits=aggregateCatalogueHits(ranked,'turn',-1).map(r=>Number(r.handle)).slice(0,B.pool);queryCache.set(cacheKey,hits);return hits;}
  await check();const queryVector=await semanticVectors.query(q);const r=await store.vectors.search(store,execution.subjectId,[scope],q,performance.now()+Math.max(2000,store.vectors.queryTimeoutMs*2),{queryVector,...(subset?{eligibleKeys:new Set([...snap.recordTurns].filter(([,i])=>subset.has(i)).map(([k])=>k))}:{})});await check();
  const hits=[...new Set(r.keys.map(k=>snap.recordTurns.get(k)).filter(i=>allowed.has(i)&&(!subset||subset.has(i))))].slice(0,B.pool);queryCache.set(cacheKey,hits);return hits;
 };
 let rerankCalls=0,rerankFailed=false,rerankSucceeded=false;
 const hostRerank=async p=>{
  if(!rerank||p.docs.length<2)throw Error('reranker unavailable or fewer than two documents');
  if(p.docs.length>(profile.reranker?.maxDocuments??16)){rerankFailed=true;throw Error('rerank pool exceeds authorized document bound');}
  await check();const result=await rerank(p.query,p.docs.map((text,index)=>({text,index})),{signal});await check();rerankCalls+=result.calls??0;
  if(result.status!=='completed'||result.scores?.length!==p.docs.length){rerankFailed=true;throw Error('reranker unavailable or incomplete');}
  rerankSucceeded=true;return result.scores;
 };
 const callHost=async (rpc,p)=>{
  await check();
  if(rpc==='rerank')return hostRerank(p);
  if(rpc==='rerank_many'){const results=[];for(const req of p.requests){try{results.push({ok:true,result:await hostRerank(req)});}catch(e){results.push({ok:false,error:e.message});}}return results;}
  if(rpc==='need_vectors'){const out={};for(const [i,q] of p.queries.entries())out[i]=(await vectorSearch(q,features['retrieval.deepExploration']?p.eligible:null)).filter(n=>p.eligible.includes(n)).slice(0,12);return out;}
  if(rpc==='associate_vectors_v52'){
   if(branchRequested){if(!semanticVectors.enabled)return {};const out={};for(const a of p.anchors){if(!allowed.has(a))continue;const q=[snap.turns[a].user,snap.turns[a].assistant].filter(Boolean).join('\n');const views=prioritizeCatalogue(branchTurnDocuments(snap).filter(r=>Number(r.handle)!==a&&p.eligible.includes(Number(r.handle))),q);const {ranked,coverage}=await scoreCatalogue(views,{query:q,scoreBatch:p=>semanticVectors.score(p),batchSize:64});branchVectorCoverage.push(coverage);out[a]=aggregateCatalogueHits(ranked,'turn',-1).map(r=>({idx:Number(r.handle),score:r.score})).slice(0,32);}return out;}
   if(!store.vectors||!store.vectors.scopeIds.has(scope))return {};
   const part=await store.vectors.partition(execution.subjectId,scope,store.generation),byTurn=new Map();
   for(const [k,d] of part.docs){const i=snap.recordTurns.get(k);if(allowed.has(i)&&!byTurn.has(i))byTurn.set(i,d.vector);}
   const out={};for(const a of p.anchors){const av=byTurn.get(a);if(!av)continue;const rows=[];for(const i of p.eligible){const v=byTurn.get(i);if(!v||v.length!==av.length||i===a)continue;let score=0;for(let j=0;j<v.length;j++)score+=v[j]*av[j];rows.push({idx:i,score});}out[a]=rows.sort((x,y)=>y.score-x.score||x.idx-y.idx).slice(0,32);}return out;
  }
  if(rpc==='semantic_vectors')return semanticVectors.score(p);
  if(rpc==='demand'||rpc==='chat'){
   if(!chat)throw Error('no authorized retrieval model');
   const c=runtime.contract(rpc==='demand'?(config.semantic?'che.memory.demand/v2':'che.memory.demand/v1'):'che.memory.cognition/v1');
   const data=await meter.call({messages:p.messages,signal,temperature:0,response_format:{type:'json_object'}},req=>chat({...req,max_tokens:Math.min(req.max_tokens,p.max_tokens)}),c);await check();
   return data.choices?.[0]?.message?.content;
  }
  throw Error('unsupported Champion RPC '+rpc);
 };
 const engine=createChampionRuntime(callHost);
 // Use a read-only presentation adapter; benchmark source numbering never becomes product authority.
 engine.useSnapshot({config,root:store.root,opened:{session:{recallPresentationSnapshot:({now})=>branchRequested?{keys:[]}:session.recallPresentationSnapshot({scopeId,now,throughSequence:snap.read.throughSequence})}},profile,turns:snap.turns,catalog,userSource,ledger:semantic?snap.read.ledger:null,project:semantic?snap.read.project:null,topics:semantic?snap.read.view.topics??[]:[],identityEvents:semantic?snap.read.identityEvents??[]:[],organizationEvents:semantic?snap.read.organizationEvents??[]:[],activitySubjects:options.activitySubjects,activityConditions:options.activityConditions});
 const started=performance.now();
 const prep=await engine.dispatch({op:'prepare',question,now,cutoff:snap.turns.length,poolLimit});
 const preparedAt=performance.now();
 const vecTop=await vectorSearch(prep.query.ranking??question).catch(()=>[]);
 const result=await engine.dispatch({op:'retrieve',token:prep.token,vecTop:vecTop.filter(i=>prep.historyIndices.includes(i))});await check();
 const retrievedAt=performance.now();
 const plan=result.deliveryPlan,usage=new Map(plan.usage??[]),entries=[];
 for(const row of plan.selected){const t=snap.turns[row.turn-1],sources=refs.get(row.turn);if(!t?.time||!sources?.length)continue;
  // Ordinary raw material is delivered per source, not per concatenated role.
  // Branch material remains restricted to its already classified excerpts.
  const dates=(row.dates??[]).map(d=>d.matchedDay).filter(Boolean);
  if(branchRequested){for(const x of snap.branchExcerpts.get(row.turn)??[])entries.push({kind:'raw',focused:true,text:x.text,sources:[x.source],sourceSpan:x.span,spanUnit:'utf16',role:x.source.role,usage:'branch_excerpt',dates});}
  else for(const source of sources){const text=snap.sourceTexts.get(sourceIdentity(source));if(text)entries.push({kind:'raw',text,sources:[source],sourceSpan:[0,text.length],spanUnit:'utf16',role:source.role,usage:usage.get(row.turn),dates});}
 }
 // Activity references are revalidated against this very snapshot; never copy stored text.
 const activityKeys=new Set((branchRequested?[]:options.activityEvidence??[]).map(r=>JSON.stringify([r.sourceId,r.sourceVersion]))),activityEntries=[];
 for(const rs of refs.values())for(const source of rs){if(!activityKeys.has(sourceIdentity(source)))continue;const text=snap.sourceTexts.get(sourceIdentity(source));if(text)activityEntries.push({kind:'raw',text,sources:[source],sourceSpan:[0,text.length],spanUnit:'utf16',role:source.role,usage:'activity'});}
 // Protect the actual bounded excerpts, not the full length of the original source.
 const protectedActivity=reconstructMemory(activityEntries,{level,question,maxBytes:Math.floor(maxBytes/3)}),activityBytes=protectedActivity.bytes;
 const protectedKeys=new Set(protectedActivity.entries.flatMap(x=>x.sources.map(sourceIdentity)));
 const rawCandidateKeys=new Set([...entries,...activityEntries].map(e=>JSON.stringify([sourceIdentity(e.sources[0]),e.sourceSpan])));
 for(let i=entries.length-1;i>=0;i--)if(entries[i].sources.some(r=>protectedKeys.has(sourceIdentity(r))))entries.splice(i,1);
 const checkpointIdentity=safeName(JSON.stringify([profile.subjectId,profile.instanceId,scope,store.generation,store.state.sequence,snap.branch??null]));
 // Reserve a bounded budget for independently protected, verified recent evidence, even when raw candidates fill the budget.
 const objectsById=new Map((snap.read.view.objects??[]).map(o=>[o.id,o]));
 const bindLine=l=>bindDeliveryLine(snap,l,objectsById),verifyLine=l=>!!bindLine(l);
 const recentSec=features['knowledge.recentProtection']?plan.knowledgePack?.sections?.find(s=>s.kind==='recent'):null;
 const recentLimit=Math.floor(maxBytes/3);let recentReserve=0;
 if(recentSec){const head=Buffer.byteLength(`〔${recentSec.title}〕`)+2;for(const l of recentSec.lines.filter(verifyLine)){const add=Buffer.byteLength(l.text)+1;if((recentReserve||head)+add>recentLimit)continue;recentReserve=(recentReserve||head)+add;}}
 const organizationSections=[];let organizationBytes=0;const organizationLimit=Math.max(0,Math.floor(maxBytes/3)-activityBytes);
 // Reserve once for the organization candidates selected by the shared pipeline, with all evidence intact.
 for(const sec of boundedOrganizationSections((plan.knowledgePack?.sections??[]).filter(s=>['group','experience'].includes(s.kind)&&s.lines?.length&&s.lines.every(verifyLine)),{budget:organizationLimit,visible:n=>refs.has(n),question})){
  const size=Buffer.byteLength([`〔${sec.title}〕`,...(sec.notes??[]),...sec.lines.map(l=>l.text)].join('\n'))+2;
  organizationBytes+=size;organizationSections.push({...sec,lines:sec.lines.map(bindLine)});
 }
 const ordinary=reconstructMemory(entries,{level,question,maxBytes:Math.max(0,maxBytes-recentReserve-organizationBytes-activityBytes)});
 let reconstructed={...ordinary,snippets:[...protectedActivity.snippets,...ordinary.snippets],entries:[...protectedActivity.entries,...ordinary.entries],bytes:protectedActivity.bytes+ordinary.bytes,truncated:protectedActivity.truncated||ordinary.truncated};
 const delivered=reconstructed.entries.map((entry,i)=>({...entry,deliveryKey:safeName(JSON.stringify([checkpointIdentity,level,entry.sources,reconstructed.snippets[i]]))}));
 reconstructed={...reconstructed,entries:delivered};
 // Same sealed knowledge selection; verify each line against authorized raw evidence, dropping invalid sections.
 const kp=plan.knowledgePack,wanted=new Set(kp?.selectedCards??[]),sections=[...organizationSections];let knowledgeBytes=organizationBytes;
 for(const sec of [...(kp?.sections??[])].sort((a,b)=>Number(b.kind==='recent')-Number(a.kind==='recent')||Number(!!(b.kind==='conflicts'||b.kind==='date'||b.kind==='recent'))-Number(!!(a.kind==='conflicts'||a.kind==='date'||a.kind==='recent'))||Number(wanted.has(b.id)||b.aggregate)-Number(wanted.has(a.id)||a.aggregate))){
  if(['group','experience'].includes(sec.kind))continue;
  let lines=(sec.lines??[]).map(bindLine).filter(Boolean);
  if(sec.kind==='recent'){let used=Buffer.byteLength(`〔${sec.title}〕`)+2;lines=lines.filter(l=>{const cost=Buffer.byteLength(l.text)+1;if(used+cost>maxBytes-reconstructed.bytes-knowledgeBytes)return false;used+=cost;return true;});}
  if(!lines.length)continue;const notes=lines.length===sec.lines.length?sec.notes:[];
  const text=[`〔${sec.title}〕`,...(notes??[]),...lines.map(l=>l.text)].join('\n');const size=Buffer.byteLength(text)+2;
  if(knowledgeBytes+size+reconstructed.bytes>maxBytes)continue;knowledgeBytes+=size;sections.push({...sec,notes,lines,coverage:{unit:'evidence_line',shown:lines.length,total:sec.coverage?.total??sec.lines.length,complete:lines.length===sec.lines.length&&sec.coverage?.complete!==false,semanticCompleteness:'unknown'}});
 }
 const knowledge=sections.length?{status:'ok',sections,text:sections.map(s=>[`〔${s.title}〕`,...(s.notes??[]),...s.lines.map(l=>l.text)].join('\n')).join('\n'),sourceTurns:[...new Set(sections.flatMap(s=>s.lines.flatMap(l=>l.turns)))],selectedCards:[...wanted]}:null;
 const materials=delivered.map(({kind,sources,sourceSpan,spanUnit,incomplete})=>({kind,sources,...(sourceSpan?{sourceSpan,spanUnit,incomplete}: {})}));
 const deliveryCoverage={...(kp?.coverage?{knowledgePreparation:kp.coverage}:{}),...(result.v52?.xactivation?.semantic?.organizationCoverage?{organizationPreparation:result.v52.xactivation.semantic.organizationCoverage}:{}),activity:{unit:'source',eligible:activityKeys.size,available:activityEntries.length,delivered:protectedActivity.entries.length,complete:protectedActivity.entries.length===activityKeys.size&&!protectedActivity.entries.some(e=>e.incomplete)},raw:{unit:'source_excerpt',eligible:rawCandidateKeys.size,delivered:delivered.length,complete:delivered.length===rawCandidateKeys.size&&!delivered.some(e=>e.incomplete)},knowledge:{unit:'section',eligible:(kp?.sections??[]).length,delivered:sections.length,complete:sections.length===(kp?.sections??[]).length&&sections.every(s=>s.coverage?.complete!==false)&&kp?.coverage?.complete!==false&&result.v52?.xactivation?.semantic?.organizationCoverage?.complete!==false,semanticCompleteness:'unknown'},...(branchRequested?{branchVectors:branchVectorCoverage}:{})};
 return {deliveryCoverage,readRevision:snap.read.throughSequence,queryMode:snap.read.queryMode,snippets:reconstructed.snippets,reconstructed,usedTurns:[...new Set(materials.flatMap(m=>m.sources.map(s=>s.turn)))].sort((a,b)=>a-b),...(knowledge?{knowledge}:{}),materials,materialCounts:{raw:{candidates:rawCandidateKeys.size,delivered:delivered.length}},retrievalMode:chat?'agentic':'programmatic',retrievalEngine:'champion',assessment:plan.mode,queries:[question,...(result.v52?.xactivation?.followupQueries??[])],modelCalls:meter.calls,tokensUsed:meter.tokensUsed,deliveryKeys:delivered.map(e=>e.deliveryKey),semanticStatus:'disabled',reconstructionPath:'live',precomputedHits:0,semanticPrecomputedHits:0,lazySummaryHits:0,rerankStatus:!rerank?'disabled':rerankFailed?(rerankSucceeded?'partial':'fallback'):rerankSucceeded?'completed':'skipped',rerankCalls,suppressedDeliveryCount:0,deliveryMode:'snippets',graphSteps:2,stoppedBy:'champion_complete',graphTrace:[{node:'prepare',next:'retrieve',step:1,elapsedMs:preparedAt-started},{node:'retrieve',next:'end',step:2,elapsedMs:retrievedAt-preparedAt}],champion:{...(snap.branch?{branch:snap.branch}:{}),candidateTurns:result.v52?.candidateTurns,selectedTurns:result.selectedTurns,collectionDecision:result.v52?.collectionDecision,knowledgeFeedback:result.v52?.knowledgeFeedback,followupQueries:result.v52?.xactivation?.followupQueries,deepExploration:result.v52?.xactivation?.deepExploration,sufficiency:result.v52?.xactivation?.sufficiency,semanticVectors:result.v52?.xactivation?.semantic?.vectors,fallback:result.v52?.fallback}};
}
